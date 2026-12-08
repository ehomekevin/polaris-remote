/**
 * LAN sweep for NAS control (P1). Runs on the controlled device: the targets are derived here from this machine's
 * own private interfaces, never supplied by the controller, and the port list is fixed. Two passes: a few marker
 * ports on every host, then the full NAS profile plus HTTP(S) probes on the hosts that answered. MACs come from the
 * neighbor table the sweep itself filled. One scan at a time, cancellable, results cached briefly.
 * See docs/architecture/networking.md ("NAS control").
 */
import { execFile } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import crypto from 'node:crypto'
import { isDiscoveryEligibleInterface } from './lanDiscovery.mjs'
import {
  MAX_PROFILE_PORTS,
  NAS_MARKER_PORTS,
  NAS_PROFILE_PORTS,
  NON_WEB_PORTS,
  classifyNas,
  pageMatchesBrand,
  pageTitle,
  parseArpTable,
  webSchemeForPort,
} from '../../shared/nasFingerprint.mjs'
import { sendWakeOnLan } from './wolSender.mjs'

export const MAX_SCAN_HOSTS = 1024
const CONNECT_TIMEOUT_MS = 400
const HTTP_TIMEOUT_MS = 1500
const CONCURRENCY = 64
const COOLDOWN_MS = 30_000
const CACHE_MS = 60_000

export function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map((n) => Number(n))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
}

export function intToIpv4(num) {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.')
}

/** RFC1918 only: CGNAT (100.64/10, used by Tailscale), link-local and public ranges are never swept. */
export function isPrivateLanIpv4(ip) {
  const n = ipv4ToInt(ip)
  if (n === null) return false
  const a = n >>> 24
  const b = (n >>> 16) & 255
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function maskToPrefix(mask) {
  const n = ipv4ToInt(mask)
  if (n === null) return 0
  let bits = 0
  for (let i = 31; i >= 0 && (n >>> i) & 1; i--) bits++
  return bits
}

const MESH_IFACE = /^(utun|tailscale|zt|wg|easytier|tun|tap|docker|veth|vmnet|vboxnet)/i

/**
 * The private IPv4 subnets this machine sits on, as sweepable ranges. Prefixes wider than /22 are clamped to the
 * /24 around this machine's address. `broadcast` is the interface's real directed broadcast (for Wake-on-LAN).
 */
export function listScanSubnets(ifaces = os.networkInterfaces()) {
  const out = []
  for (const [name, entries] of Object.entries(ifaces || {})) {
    if (MESH_IFACE.test(name)) continue
    for (const info of entries || []) {
      const isV4 = info.family === 'IPv4' || info.family === 4
      if (!isV4 || info.internal) continue
      if (!isDiscoveryEligibleInterface(name, info.address) || !isPrivateLanIpv4(info.address)) continue
      const ip = ipv4ToInt(info.address)
      const realPrefix = maskToPrefix(info.netmask)
      if (realPrefix < 8 || realPrefix > 30) continue
      const realMask = realPrefix === 0 ? 0 : (0xffffffff << (32 - realPrefix)) >>> 0
      const broadcast = intToIpv4(((ip & realMask) | (~realMask >>> 0)) >>> 0)
      const prefix = realPrefix < 22 ? 24 : realPrefix
      const mask = (0xffffffff << (32 - prefix)) >>> 0
      const network = (ip & mask) >>> 0
      const cidr = `${intToIpv4(network)}/${prefix}`
      if (out.some((s) => s.cidr === cidr)) continue
      out.push({
        subnetId: `${name}:${cidr}`,
        iface: name,
        cidr,
        selfIp: info.address,
        broadcast,
        clamped: prefix !== realPrefix,
        hostCount: Math.min(MAX_SCAN_HOSTS, 2 ** (32 - prefix) - 2),
      })
    }
  }
  return out
}

/** Host addresses of a subnet descriptor, without the network, broadcast and this machine; capped. */
export function subnetHosts(subnet) {
  const [base, prefixStr] = String(subnet?.cidr || '').split('/')
  const network = ipv4ToInt(base)
  const prefix = Number(prefixStr)
  if (network === null || !(prefix >= 22 && prefix <= 30)) return []
  const size = 2 ** (32 - prefix)
  const hosts = []
  for (let i = 1; i < size - 1 && hosts.length < MAX_SCAN_HOSTS; i++) {
    const ip = intToIpv4((network + i) >>> 0)
    if (ip !== subnet.selfIp) hosts.push(ip)
  }
  return hosts
}

export function tcpProbe(host, port, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port })
    let done = false
    const finish = (open) => {
      if (done) return
      done = true
      clearTimeout(timer)
      sock.destroy()
      resolve(open)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

/** One GET without following redirects; body capped at 8 KiB. Self-signed certificates are accepted (probe only). */
export function webProbe(host, port, scheme, path = '/', timeoutMs = HTTP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const lib = scheme === 'https' ? https : http
    let settled = false
    const done = (v) => {
      if (!settled) {
        settled = true
        resolve(v)
      }
    }
    const req = lib.request(
      {
        host,
        port,
        path,
        method: 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: { Accept: 'text/html,*/*', Connection: 'close', 'User-Agent': 'Polaris-LAN-Probe' },
      },
      (res) => {
        const chunks = []
        let total = 0
        const end = () =>
          done({ statusCode: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') })
        res.on('data', (c) => {
          if (total >= 8192) return
          const slice = c.subarray(0, 8192 - total)
          chunks.push(slice)
          total += slice.length
          if (total >= 8192) res.destroy()
        })
        res.on('end', end)
        res.on('close', end)
      }
    )
    req.on('timeout', () => {
      req.destroy()
      done(null)
    })
    req.on('error', () => done(null))
    req.end()
  })
}

async function runPool(items, limit, worker, shouldStop) {
  let cursor = 0
  const next = async () => {
    while (cursor < items.length && !shouldStop()) {
      const idx = cursor++
      await worker(items[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => next()))
}

/** Reads the OS neighbor table (best effort; '' when unavailable). */
export function readArpText() {
  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: 4000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout || '')))
    })
  if (process.platform === 'win32') return run('arp', ['-a'])
  if (process.platform === 'linux') return run('ip', ['neigh']).then((t) => t || run('cat', ['/proc/net/arp']))
  return run('arp', ['-an'])
}

/**
 * Sweeps `hosts`: marker ports first, then the profile ports and web probes on hosts that answered.
 * Returns devices in host order. Dependencies are injectable for tests.
 */
export async function scanHosts({
  hosts,
  markerPorts = NAS_MARKER_PORTS,
  profilePorts = NAS_PROFILE_PORTS,
  schemeForPort = webSchemeForPort,
  probe = tcpProbe,
  web = webProbe,
  readArp = readArpText,
  concurrency = CONCURRENCY,
  shouldStop = () => false,
  onProgress = () => {},
} = {}) {
  const profile = [...new Set(profilePorts.map(Number))].slice(0, MAX_PROFILE_PORTS)
  const markers = [...new Set(markerPorts.map(Number))].filter((p) => profile.includes(p))
  const alive = new Map()
  const pairs = []
  for (const h of hosts) for (const p of markers) pairs.push([h, p])
  let doneCount = 0
  const total = pairs.length
  await runPool(
    pairs,
    concurrency,
    async ([h, p]) => {
      if (await probe(h, p)) {
        if (!alive.has(h)) alive.set(h, new Set())
        alive.get(h).add(p)
      }
      doneCount++
      if (doneCount % 32 === 0 || doneCount === total) onProgress({ phase: 'sweep', done: doneCount, total })
    },
    shouldStop
  )
  if (shouldStop()) return []

  // A host on a directly attached subnet that completed a TCP handshake is in the ARP table. When it is not, the
  // handshake was answered by something on this machine: a TUN-mode proxy (Clash, sing-box, a VPN client) that
  // takes over every outgoing connection makes the whole subnet look alive with identical ports, which buried the
  // real NAS among 200+ phantom "devices" on a Windows test host. With a readable ARP table, keep only hosts it
  // knows; without one (ARP unavailable), keep everything rather than guess.
  const arp = parseArpTable(await readArp().catch(() => ''))
  const answered = hosts.filter((h) => alive.has(h))
  const liveHosts = arp.size > 0 ? answered.filter((h) => arp.has(h)) : answered
  const unverified = answered.length - liveHosts.length
  const rest = []
  for (const h of liveHosts) for (const p of profile) if (!alive.get(h).has(p)) rest.push([h, p])
  await runPool(
    rest,
    concurrency,
    async ([h, p]) => {
      if (await probe(h, p)) alive.get(h).add(p)
    },
    shouldStop
  )
  if (shouldStop()) return []
  onProgress({ phase: 'identify', done: 0, total: liveHosts.length, unverified })

  const devices = []
  let identified = 0
  await runPool(
    liveHosts,
    Math.min(8, concurrency),
    async (h) => {
      const ports = [...alive.get(h)].sort((a, b) => a - b)
      const httpRes = {}
      const webPorts = ports.filter((p) => schemeForPort(p)).slice(0, 4)
      for (const p of webPorts) {
        const res = await web(h, p, schemeForPort(p), '/')
        if (res) httpRes[p] = res
      }
      const extra = {}
      const looksQnap = Object.values(httpRes).some((r) => String(r?.headers?.location || '').includes('/cgi-bin/'))
      const qnapPort = ports.includes(8080) ? 8080 : looksQnap ? webPorts[0] : 0
      if (qnapPort) {
        const res = await web(h, qnapPort, schemeForPort(qnapPort), '/cgi-bin/authLogin.cgi')
        if (res?.body?.includes('<QDocRoot')) extra.qnapAuthLogin = res.body
      }
      const mac = arp.get(h) || ''
      const cls = classifyNas({ ports, http: httpRes, mac, extra })
      devices.push({ ip: h, mac, ...cls })
      identified++
      onProgress({ phase: 'identify', done: identified, total: liveHosts.length, unverified })
    },
    shouldStop
  )
  const order = new Map(hosts.map((h, i) => [h, i]))
  return devices.sort((a, b) => order.get(a.ip) - order.get(b.ip))
}

/** True when `ip` is a host address inside one of the subnet descriptors (and not this machine). */
export function isHostInSubnets(ip, subnets) {
  const n = ipv4ToInt(ip)
  if (n === null) return false
  return subnets.some((s) => {
    if (s.selfIp === ip) return false
    const [base, prefixStr] = String(s.cidr || '').split('/')
    const net0 = ipv4ToInt(base)
    const prefix = Number(prefixStr)
    if (net0 === null || !(prefix >= 8 && prefix <= 30)) return false
    const mask = (0xffffffff << (32 - prefix)) >>> 0
    const bcast = (net0 | (~mask >>> 0)) >>> 0
    return ((n & mask) >>> 0) === net0 && n !== net0 && n !== bcast
  })
}

const MAX_PAGE_PROBES = 400
const DEEP_CHUNK = 4096

/** Keeps the first two ports of every run of consecutive open ports (service ranges like 6000-6300 are not UIs). */
export function collapsePortRuns(ports) {
  const sorted = [...ports].sort((a, b) => a - b)
  const out = []
  let runStart = -1
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || sorted[i] !== sorted[i - 1] + 1) runStart = i
    if (i - runStart < 2) out.push(sorted[i])
  }
  return out
}

/**
 * Finds the web admin page of one NAS whose UI is on a custom port. The port range is walked in chunks, low ports
 * first: TCP-probe a chunk, then an HTTPS and an HTTP GET on its open ports that can carry a web page, ranked by how
 * much the page looks like `brand`'s UI. Candidates are reported as they are found; returns up to 12, best first.
 */
export async function findAdminPages({
  ip,
  brand = 'generic',
  portRange = [1, 65535],
  probe = (h, p) => tcpProbe(h, p, 250),
  web = (h, p, scheme) => webProbe(h, p, scheme, '/', 1200),
  concurrency = 512,
  shouldStop = () => false,
  onProgress = () => {},
} = {}) {
  const found = []
  const ranked = () =>
    [...found].sort((a, b) => b.score - a.score || Number(b.tls) - Number(a.tls) || a.port - b.port).slice(0, 12)
  const total = portRange[1] - portRange[0] + 1
  let scanned = 0
  let pageBudget = MAX_PAGE_PROBES
  for (let lo = portRange[0]; lo <= portRange[1] && !shouldStop(); lo += DEEP_CHUNK) {
    const hi = Math.min(portRange[1], lo + DEEP_CHUNK - 1)
    const chunk = []
    for (let p = lo; p <= hi; p++) chunk.push(p)
    const open = []
    await runPool(
      chunk,
      concurrency,
      async (p) => {
        if (await probe(ip, p)) open.push(p)
      },
      shouldStop
    )
    scanned += chunk.length
    const pages = collapsePortRuns(open.filter((p) => !NON_WEB_PORTS.has(p))).slice(0, Math.max(0, pageBudget))
    pageBudget -= pages.length
    await runPool(
      pages,
      32,
      async (p) => {
        const [tlsRes, plainRes] = await Promise.all([web(ip, p, 'https'), web(ip, p, 'http')])
        // A TLS port answers plain HTTP with "400 … sent to HTTPS port": the TLS answer is the real one.
        const tlsOk = Boolean(tlsRes && tlsRes.statusCode > 0)
        const res = tlsOk ? tlsRes : plainRes
        if (res && res.statusCode > 0) {
          const score = pageMatchesBrand(brand, res)
          if (score > 0) found.push({ port: p, tls: tlsOk, statusCode: res.statusCode, title: pageTitle(res), score })
        }
      },
      shouldStop
    )
    onProgress({ phase: 'ports', done: scanned, total, candidates: ranked() })
  }
  return ranked()
}

/**
 * The scan job: one at a time per machine, polled by scanId. `deps` lets tests replace the network and the clock.
 */
export function createLanScanner(deps = {}) {
  const now = deps.now || (() => Date.now())
  const listSubnets = deps.listSubnets || (() => listScanSubnets())
  const hostsOf = deps.subnetHosts || subnetHosts
  const scan = deps.scanHosts || scanHosts
  const findPages = deps.findAdminPages || findAdminPages
  let job = null
  let deep = null
  const lastBySubnet = new Map()

  const publicJob = (j) => ({
    scanId: j.scanId,
    subnet: { subnetId: j.subnet.subnetId, cidr: j.subnet.cidr, iface: j.subnet.iface },
    done: j.done,
    cancelled: j.cancelled,
    progress: j.progress,
    devices: j.devices,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt || 0,
    error: j.error || '',
  })

  const publicDeep = (d) => ({
    jobId: d.jobId,
    ip: d.ip,
    brand: d.brand,
    done: d.done,
    cancelled: d.cancelled,
    progress: d.progress,
    candidates: d.candidates,
    error: d.error || '',
  })

  return {
    subnets() {
      return listSubnets().map(({ subnetId, iface, cidr, selfIp, clamped, hostCount }) => ({
        subnetId,
        iface,
        cidr,
        selfIp,
        clamped,
        hostCount,
      }))
    },

    start({ subnetId } = {}) {
      const all = listSubnets()
      if (all.length === 0) return { ok: false, code: 'NAS_NO_LAN', error: '被控端没有可扫描的私网网卡' }
      const subnet = subnetId ? all.find((s) => s.subnetId === subnetId) : all[0]
      if (!subnet) return { ok: false, code: 'NAS_BAD_SUBNET', error: '被控端没有这个子网' }
      if (job && !job.done) {
        return { ok: true, reused: true, ...publicJob(job) }
      }
      const last = lastBySubnet.get(subnet.subnetId)
      if (last && now() - (last.finishedAt || last.startedAt) < COOLDOWN_MS) {
        return { ok: true, reused: true, ...publicJob(last) }
      }
      const hosts = hostsOf(subnet)
      const j = {
        scanId: crypto.randomBytes(8).toString('hex'),
        subnet,
        done: false,
        cancelled: false,
        progress: { phase: 'sweep', done: 0, total: hosts.length },
        devices: [],
        startedAt: now(),
      }
      job = j
      void scan({
        hosts,
        shouldStop: () => j.cancelled,
        onProgress: (p) => {
          j.progress = p
        },
      })
        .then((devices) => {
          j.devices = devices
        })
        .catch((err) => {
          j.error = err?.message || String(err)
        })
        .finally(() => {
          j.done = true
          j.finishedAt = now()
          if (!j.cancelled) lastBySubnet.set(subnet.subnetId, j)
        })
      return { ok: true, ...publicJob(j) }
    },

    status({ scanId } = {}) {
      const j =
        job && job.scanId === scanId ? job : [...lastBySubnet.values()].find((x) => x.scanId === scanId)
      if (!j) return { ok: false, code: 'NAS_SCAN_UNKNOWN', error: '扫描已过期，请重新扫描' }
      return { ok: true, ...publicJob(j) }
    },

    cancel() {
      if (job && !job.done) job.cancelled = true
      return { ok: true }
    },

    /** Admin page lookup on one host of this machine's LAN (one at a time; a new one replaces a finished one). */
    deepStart({ ip, brand } = {}) {
      const host = String(ip || '').trim()
      if (!isHostInSubnets(host, listSubnets())) {
        return { ok: false, code: 'NAS_BAD_TARGET', error: '只能查找被控端所在局域网里的设备' }
      }
      if (deep && !deep.done) {
        if (deep.ip === host) return { ok: true, reused: true, ...publicDeep(deep) }
        return { ok: false, code: 'NAS_BUSY', error: '正在查找另一台设备的管理页，请稍候' }
      }
      const d = {
        jobId: crypto.randomBytes(8).toString('hex'),
        ip: host,
        brand: String(brand || 'generic'),
        done: false,
        cancelled: false,
        progress: { phase: 'ports', done: 0, total: 65535 },
        candidates: [],
        startedAt: now(),
      }
      deep = d
      void findPages({
        ip: host,
        brand: d.brand,
        shouldStop: () => d.cancelled,
        onProgress: (p) => {
          d.progress = { phase: p.phase, done: p.done, total: p.total }
          if (Array.isArray(p.candidates)) d.candidates = p.candidates
        },
      })
        .then((c) => {
          d.candidates = c
        })
        .catch((err) => {
          d.error = err?.message || String(err)
        })
        .finally(() => {
          d.done = true
          d.finishedAt = now()
        })
      return { ok: true, ...publicDeep(d) }
    },

    deepStatus({ jobId } = {}) {
      if (!deep || deep.jobId !== jobId) return { ok: false, code: 'NAS_SCAN_UNKNOWN', error: '查找已过期，请重新查找' }
      return { ok: true, ...publicDeep(deep) }
    },

    deepCancel() {
      if (deep && !deep.done) deep.cancelled = true
      return { ok: true }
    },

    /** Latest finished result per subnet that is still fresh. */
    cached() {
      const out = []
      for (const j of lastBySubnet.values()) if (now() - j.finishedAt < CACHE_MS) out.push(publicJob(j))
      return out
    },
  }
}

/**
 * Wake-on-LAN toward a subnet this machine is on. The broadcast address is computed here; the controller only
 * names the subnet (or none: every private subnet plus the limited broadcast).
 */
export async function wakeOnLan({ mac, subnetId } = {}, { listSubnets = () => listScanSubnets(), send = sendWakeOnLan } = {}) {
  const subnets = listSubnets()
  const chosen = subnetId ? subnets.filter((s) => s.subnetId === subnetId) : subnets
  if (subnetId && chosen.length === 0) return { ok: false, code: 'NAS_BAD_SUBNET', error: '被控端没有这个子网' }
  const targets = [...new Set([...chosen.map((s) => s.broadcast), '255.255.255.255'])]
  const sent = []
  let lastErr = ''
  for (const addr of targets) {
    try {
      await send(mac, addr)
      sent.push(addr)
    } catch (err) {
      lastErr = err?.message || String(err)
    }
  }
  if (sent.length === 0) return { ok: false, code: 'NAS_WOL_FAILED', error: lastErr || '唤醒包发送失败' }
  return { ok: true, sent }
}

/**
 * Where a tunnel target address points: 'loopback' (this machine), 'private' (RFC1918, CGNAT/mesh, link-local,
 * IPv6 ULA and link-local) or 'public'. Used by the host's port tunnel destination policy.
 */
export function classifyTargetIp(address) {
  let ip = String(address || '').trim().toLowerCase().split('%')[0]
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (mapped) ip = mapped[1]
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip)
    const a = n >>> 24
    const b = (n >>> 16) & 255
    if (a === 127 || n === 0) return 'loopback'
    if (isPrivateLanIpv4(ip)) return 'private'
    if (a === 100 && b >= 64 && b <= 127) return 'private'
    if (a === 169 && b === 254) return 'private'
    return 'public'
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return 'loopback'
    if (/^f[cd]/.test(ip) || /^fe[89ab]/.test(ip)) return 'private'
    return 'public'
  }
  return 'public'
}
