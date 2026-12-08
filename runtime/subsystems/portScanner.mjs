import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const EXCLUDED_PORTS = new Set([9446, 9447])
const NOISE_PROCESS_PREFIXES = [
  'controlce',
  'controlcenter',
  'rapportd',
  'airplayxp',
  'sharingd',
  'mdnsrespo',
  'identitys',
  'commcente',
  'netbiosd',
  'remoted',
  'windowser',
  'loginwind',
  'cupsd',
  'launchd',
  'bluetooth',
  'systemuis',
  'siriinfer',
  'svchost',
  'system',
  'lsass',
  'services',
  'wininit',
  'spoolsv',
]

const HTTP_PROBE_CONCURRENCY = 16
const HTTP_PROBE_TIMEOUT_MS = 1000
const HTTP_PROBE_CACHE_TTL_MS = 15_000
const SCAN_CACHE_TTL_MS = 5000
const LINUX_MAX_FD_SCAN = 50_000
const WIN_PID_CACHE_TTL_MS = 60_000

const KNOWN_TAG_ORDER = new Set([
  'Vite',
  'Next.js',
  'T3 Code',
  'Orca',
  'CDP',
  'Nuxt',
  'Astro',
  'Storybook',
  'Grafana',
  'FastAPI',
])

const probeCache = new Map()
const winPidCache = { expiresAt: 0, map: new Map() }
let lastScanResult = null
let lastScanAt = 0

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout || ''))
    })
  })
}

function isNoiseProcess(name) {
  const lower = String(name || '').trim().toLowerCase()
  if (!lower) return false
  return NOISE_PROCESS_PREFIXES.some((p) => lower === p || lower.startsWith(p))
}

function normalizeHost(rawHost) {
  const h = String(rawHost || '').trim().replace(/^\[|\]$/g, '')
  if (!h || h === '*' || h === '0.0.0.0' || h === '::' || h === '::1' || h === 'localhost') {
    return h || '127.0.0.1'
  }
  return h
}

function isAllowedBindHost(rawHost) {
  const h = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  return (
    h === '127.0.0.1' ||
    h === '0.0.0.0' ||
    h === '*' ||
    h === '::' ||
    h === '::1' ||
    h === 'localhost'
  )
}

function preferIpv4Score(host) {
  if (host === '127.0.0.1') return 3
  if (host === '0.0.0.0' || host === '*') return 2
  return 1
}

function dedupeListeners(items) {
  const byPort = new Map()
  for (const item of items) {
    if (!item || !Number.isFinite(item.port) || item.port <= 0 || item.port > 65535) continue
    if (EXCLUDED_PORTS.has(item.port)) continue
    if (isNoiseProcess(item.processName)) continue
    const prev = byPort.get(item.port)
    if (!prev || preferIpv4Score(item.host) > preferIpv4Score(prev.host)) {
      byPort.set(item.port, item)
    }
  }
  return Array.from(byPort.values())
}

async function listMacListeners() {
  const stdout = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'], {
    timeout: 5000,
  })
  const raw = []
  let currentPid = 0
  let currentCmd = ''

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const tag = line[0]
    const val = line.slice(1)
    if (tag === 'p') {
      currentPid = Number(val) || 0
      currentCmd = ''
    } else if (tag === 'c') {
      currentCmd = val.trim()
    } else if (tag === 'n') {
      const idx = val.lastIndexOf(':')
      if (idx <= 0) continue
      const hostRaw = val.slice(0, idx)
      const port = Number(val.slice(idx + 1))
      if (!Number.isFinite(port) || port <= 0) continue
      if (!isAllowedBindHost(hostRaw)) continue
      raw.push({
        port,
        host: normalizeHost(hostRaw),
        pid: currentPid,
        processName: currentCmd || `pid-${currentPid}`,
      })
    }
  }
  return dedupeListeners(raw)
}

function decodeProcIp(hexIp) {
  if (hexIp.length === 8) {
    const b0 = Number.parseInt(hexIp.slice(6, 8), 16)
    const b1 = Number.parseInt(hexIp.slice(4, 6), 16)
    const b2 = Number.parseInt(hexIp.slice(2, 4), 16)
    const b3 = Number.parseInt(hexIp.slice(0, 2), 16)
    return `${b0}.${b1}.${b2}.${b3}`
  }
  if (hexIp === '00000000000000000000000000000000') return '::'
  if (hexIp === '00000000000000000000000000000001') return '::1'
  return ''
}

function parseProcTcpFile(filePath) {
  const entries = []
  let text = ''
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch {
    return entries
  }
  const lines = text.split(/\r?\n/).slice(1)
  for (const line of lines) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 10) continue
    if (parts[3] !== '0A') continue // 0A = TCP_LISTEN
    const [hexIp, hexPort] = parts[1].split(':')
    const host = decodeProcIp(hexIp)
    const port = Number.parseInt(hexPort, 16)
    const inode = parts[9]
    if (!host || !Number.isFinite(port) || !inode) continue
    if (!isAllowedBindHost(host)) continue
    entries.push({ host, port, inode })
  }
  return entries
}

async function listLinuxListeners() {
  const listeners = [
    ...parseProcTcpFile('/proc/net/tcp'),
    ...parseProcTcpFile('/proc/net/tcp6'),
  ]
  if (listeners.length === 0) return []

  const neededInodes = new Set(listeners.map((l) => l.inode))
  const inodeOwner = new Map()
  let fdCount = 0

  let procEntries = []
  try {
    procEntries = fs.readdirSync('/proc')
  } catch {
    procEntries = []
  }

  for (const dir of procEntries) {
    if (!/^\d+$/.test(dir)) continue
    if (fdCount >= LINUX_MAX_FD_SCAN || inodeOwner.size >= neededInodes.size) break
    const fdDir = path.join('/proc', dir, 'fd')
    let fds = []
    try {
      fds = fs.readdirSync(fdDir)
    } catch {
      continue
    }
    let comm = ''
    for (const fd of fds) {
      if (fdCount >= LINUX_MAX_FD_SCAN) break
      fdCount += 1
      let link = ''
      try {
        link = fs.readlinkSync(path.join(fdDir, fd))
      } catch {
        continue
      }
      const m = link.match(/^socket:\[(\d+)\]$/)
      if (!m || !neededInodes.has(m[1])) continue
      if (!comm) {
        try {
          comm = fs.readFileSync(path.join('/proc', dir, 'comm'), 'utf8').trim()
        } catch {
          comm = `pid-${dir}`
        }
      }
      inodeOwner.set(m[1], { pid: Number(dir), processName: comm })
    }
  }

  const raw = listeners.map((l) => {
    const owner = inodeOwner.get(l.inode) || { pid: 0, processName: 'unknown' }
    return {
      port: l.port,
      host: l.host,
      pid: owner.pid,
      processName: owner.processName,
    }
  })
  return dedupeListeners(raw)
}

// One Get-Process call (~0.6 s) names every pid. tasklist /FO CSV takes 5-6 s on a busy machine, which used to blow
// its 5 s timeout and fall into a per-pid PowerShell loop that pushed a scan past the 15 s RPC deadline.
async function resolveWindowsPidNames() {
  const now = Date.now()
  if (winPidCache.expiresAt >= now) return winPidCache.map
  const nextMap = new Map()
  try {
    const out = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process | ForEach-Object { "{0},{1}" -f $_.Id,$_.ProcessName }'],
      { timeout: 8000, windowsHide: true }
    )
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+),(.+)$/)
      if (m) nextMap.set(Number(m[1]), m[2])
    }
  } catch {
    try {
      const csv = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 15000, windowsHide: true })
      for (const line of csv.split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)","(\d+)"/)
        if (m) nextMap.set(Number(m[2]), m[1].replace(/\.exe$/i, ''))
      }
    } catch {
      // Names are cosmetic: listeners fall back to pid-N.
    }
  }
  winPidCache.map = nextMap
  winPidCache.expiresAt = now + WIN_PID_CACHE_TTL_MS
  return nextMap
}

async function listWindowsListeners() {
  const stdout = await execFileAsync('netstat', ['-ano', '-p', 'TCP'], { timeout: 5000 })
  const items = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('TCP')) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 5) continue
    if (!/^LISTENING$/i.test(parts[3])) continue
    const localAddr = parts[1]
    const idx = localAddr.lastIndexOf(':')
    if (idx <= 0) continue
    const hostRaw = localAddr.slice(0, idx)
    const port = Number(localAddr.slice(idx + 1))
    const pid = Number(parts[4]) || 0
    if (!isAllowedBindHost(hostRaw) || !Number.isFinite(port)) continue
    items.push({ port, host: normalizeHost(hostRaw), pid })
  }
  const pidMap = await resolveWindowsPidNames()
  return dedupeListeners(
    items.map((it) => ({
      ...it,
      processName: pidMap.get(it.pid) || `pid-${it.pid}`,
    }))
  )
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++
      results[idx] = await worker(items[idx], idx)
    }
  }
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => next())
  await Promise.all(workers)
  return results
}

function loopbackHttpGet(port, pathname, timeoutMs, hostname = '127.0.0.1') {
  return new Promise((resolve) => {
    let settled = false
    const done = (val) => {
      if (settled) return
      settled = true
      resolve(val)
    }
    const req = http.request(
      {
        hostname,
        port: Number(port),
        path: pathname,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Accept: 'text/html,application/json,*/*',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          if (total < 8192) {
            const slice = chunk.subarray(0, 8192 - total)
            chunks.push(slice)
            total += slice.length
          }
          if (total >= 8192) {
            res.destroy()
          }
        })
        res.on('end', () => {
          done({
            ok: true,
            statusCode: res.statusCode || 200,
            headers: res.headers || {},
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('close', () => {
          done({
            ok: true,
            statusCode: res.statusCode || 200,
            headers: res.headers || {},
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      done({ ok: false })
    })
    req.on('error', () => done({ ok: false }))
    req.end()
  })
}

async function loopbackHttpGetAuto(port, pathname, timeoutMs, bindHost) {
  const candidates =
    bindHost === '::1'
      ? ['::1', '127.0.0.1']
      : bindHost === '::'
        ? ['127.0.0.1', '::1']
        : ['127.0.0.1']
  for (const host of candidates) {
    const res = await loopbackHttpGet(port, pathname, timeoutMs, host)
    if (res?.ok) return res
  }
  return { ok: false }
}

function classifyHttpResult({ port, processName, rootRes, cdpRes }) {
  const procLower = String(processName || '').toLowerCase()

  if (cdpRes?.ok && cdpRes.body && cdpRes.body.includes('webSocketDebuggerUrl')) {
    let browserTitle = 'Chrome DevTools'
    try {
      const parsed = JSON.parse(cdpRes.body)
      if (parsed.Browser) browserTitle = parsed.Browser
    } catch {
      // ignore json parse failure
    }
    return {
      protocol: 'http',
      tag: 'CDP',
      title: browserTitle,
      statusCode: cdpRes.statusCode,
      suggestedName: `Chrome CDP :${port}`,
    }
  }

  if (!rootRes?.ok) {
    const inferredTag = procLower.includes('orca')
      ? 'Orca'
      : procLower.includes('t3')
        ? 'T3 Code'
        : 'TCP'
    return {
      protocol: 'tcp',
      tag: inferredTag,
      title: '',
      statusCode: undefined,
      suggestedName: `${processName || 'Service'} :${port}`,
    }
  }

  const headers = rootRes.headers || {}
  const body = rootRes.body || ''
  const titleMatch = body.match(/<title[^>]*>([^<]{1,120})<\/title>/i)
  const rawTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : ''
  const titleLower = rawTitle.toLowerCase()
  const bodyLower = body.toLowerCase()
  const serverHdr = String(headers.server || '').toLowerCase()
  const poweredBy = String(headers['x-powered-by'] || '').toLowerCase()

  let tag = 'HTTP'
  if (titleLower.includes('t3 code') || bodyLower.includes('t3code') || procLower.includes('t3')) {
    tag = 'T3 Code'
  } else if (titleLower.includes('orca') || procLower.includes('orca')) {
    tag = 'Orca'
  } else if (
    bodyLower.includes('/@vite/client') ||
    bodyLower.includes('__vite_plugin') ||
    serverHdr.includes('vite') ||
    titleLower.includes('vite')
  ) {
    tag = 'Vite'
  } else if (poweredBy.includes('next.js') || bodyLower.includes('__next_data__') || bodyLower.includes('/_next/static')) {
    tag = 'Next.js'
  } else if (bodyLower.includes('/_nuxt/') || poweredBy.includes('nuxt')) {
    tag = 'Nuxt'
  } else if (bodyLower.includes('/_astro/') || serverHdr.includes('astro')) {
    tag = 'Astro'
  } else if (titleLower.includes('storybook') || bodyLower.includes('storybook')) {
    tag = 'Storybook'
  } else if (titleLower.includes('grafana') || serverHdr.includes('grafana')) {
    tag = 'Grafana'
  } else if (serverHdr.includes('uvicorn') || serverHdr.includes('fastapi')) {
    tag = 'FastAPI'
  }

  const cleanTitle = rawTitle && !/^index of \//i.test(rawTitle) ? rawTitle.slice(0, 24) : ''
  const suggestedName = cleanTitle
    ? cleanTitle
    : tag !== 'HTTP'
      ? `${tag} :${port}`
      : `${processName || 'Web'} :${port}`

  return {
    protocol: 'http',
    tag,
    title: rawTitle,
    statusCode: rootRes.statusCode,
    suggestedName,
  }
}

async function probePortHttp(listener, forceRefresh = false) {
  const now = Date.now()
  const cached = probeCache.get(listener.port)
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return {
      ...listener,
      ...cached.meta,
    }
  }

  const procLower = String(listener.processName || '').toLowerCase()
  const mayBeCdp =
    (listener.port >= 9220 && listener.port <= 9249) ||
    procLower.includes('chrome') ||
    procLower.includes('chromium') ||
    procLower.includes('edge')

  const [rootRes, cdpRes] = await Promise.all([
    loopbackHttpGetAuto(listener.port, '/', HTTP_PROBE_TIMEOUT_MS, listener.host),
    mayBeCdp
      ? loopbackHttpGetAuto(listener.port, '/json/version', 500, listener.host)
      : Promise.resolve(null),
  ])

  const meta = classifyHttpResult({
    port: listener.port,
    processName: listener.processName,
    rootRes,
    cdpRes,
  })

  probeCache.set(listener.port, {
    expiresAt: Date.now() + HTTP_PROBE_CACHE_TTL_MS,
    meta,
  })

  return {
    ...listener,
    ...meta,
  }
}

function sortServices(services) {
  const rank = (svc) => {
    if (KNOWN_TAG_ORDER.has(svc.tag)) return 0
    if (svc.protocol === 'http') return 1
    return 2
  }
  return [...services].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    return a.port - b.port
  })
}

export async function scanListeningPorts(opts = {}) {
  const forceRefresh = Boolean(opts?.forceRefresh)
  const now = Date.now()
  if (!forceRefresh && lastScanResult && now - lastScanAt < SCAN_CACHE_TTL_MS) {
    return { ...lastScanResult, cached: true }
  }

  let listeners = []
  try {
    if (process.platform === 'darwin') {
      listeners = await listMacListeners()
    } else if (process.platform === 'linux') {
      listeners = await listLinuxListeners()
    } else if (process.platform === 'win32') {
      listeners = await listWindowsListeners()
    }
  } catch (err) {
    return {
      ok: false,
      platform: process.platform,
      scannedAt: Date.now(),
      cached: false,
      services: [],
      error: err?.message || 'port_scan_failed',
    }
  }

  const probed = await runWithConcurrency(listeners, HTTP_PROBE_CONCURRENCY, (item) =>
    probePortHttp(item, forceRefresh)
  )
  const services = sortServices(probed)
  const result = {
    ok: true,
    platform: process.platform,
    scannedAt: Date.now(),
    cached: false,
    services,
  }
  lastScanResult = result
  lastScanAt = Date.now()
  return result
}
