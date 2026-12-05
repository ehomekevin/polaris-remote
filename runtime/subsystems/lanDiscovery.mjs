import crypto from 'node:crypto'
import dgram from 'node:dgram'
import os from 'node:os'

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map((n) => Number(n))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 0
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0
}

function intToIpv4(num) {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.')
}

const IGNORED_DISCOVERY_IFACE_PREFIXES = ['awdl', 'llw', 'utun', 'anpi', 'bridge', 'p2p', 'ap', 'lo']

export function isDiscoveryEligibleInterface(ifaceName = '', ipv4Address = '') {
  const cleanName = String(ifaceName || '').trim().toLowerCase()
  if (IGNORED_DISCOVERY_IFACE_PREFIXES.some((prefix) => cleanName.startsWith(prefix))) {
    return false
  }
  const cleanIp = String(ipv4Address || '').trim()
  if (!cleanIp) return false
  if (cleanIp.startsWith('169.254.') || cleanIp.startsWith('198.18.') || cleanIp.startsWith('198.19.')) {
    return false
  }
  return true
}

export function getLocalIpv4Info(ifaces = os.networkInterfaces()) {
  const localIps = new Set()
  const subnetBroadcasts = new Set()
  for (const [ifaceName, entries] of Object.entries(ifaces || {})) {
    for (const info of entries || []) {
      const isV4 = info.family === 'IPv4' || info.family === 4
      if (!isV4 || info.internal) continue
      if (!isDiscoveryEligibleInterface(ifaceName, info.address)) continue
      localIps.add(info.address)
      const ipInt = ipv4ToInt(info.address)
      const maskInt = ipv4ToInt(info.netmask)
      if (ipInt && maskInt && maskInt !== 0xffffffff) {
        const bcast = ((ipInt & maskInt) | (~maskInt >>> 0)) >>> 0
        subnetBroadcasts.add(intToIpv4(bcast))
      }
    }
  }
  const broadcastTargets =
    subnetBroadcasts.size > 0 ? Array.from(subnetBroadcasts) : ['255.255.255.255']
  return { localIps, broadcastTargets }
}

/**
 * Salted account hash used by UDP discovery (must match LocalLanHost / server beacon responders).
 */
export function hashAccountForDiscovery(salt, accountId) {
  return crypto
    .createHash('sha256')
    .update(`polaris-discovery-v1|${String(salt || '')}|${String(accountId || '')}`)
    .digest('hex')
}

/**
 * Broadcasts UDP discovery packets on the LAN and collects EasyRemote signaling server beacons.
 */
export async function discoverLanSignalingServers({
  accountId = '',
  timeoutMs = 1500,
  discoveryPort = 9447,
  localPort = 9446,
} = {}) {
  const cleanAccount = String(accountId || '').trim()
  const accountSalt = crypto.randomBytes(12).toString('hex')
  const { localIps, broadcastTargets } = getLocalIpv4Info()
  const found = new Map()
  const startedAt = Date.now()

  const upsertServer = (entry) => {
    const key = `${entry.isLocalHost ? 'localhost' : entry.host}:${entry.port}`
    const prev = found.get(key)
    if (!prev) {
      found.set(key, entry)
      return
    }
    found.set(key, {
      ...prev,
      ...entry,
      rttMs: Math.min(prev.rttMs, entry.rttMs),
      sameAccountMatch: Boolean(prev.sameAccountMatch || entry.sameAccountMatch),
      onlineAccounts: Array.from(new Set([...(prev.onlineAccounts || []), ...(entry.onlineAccounts || [])])),
      clients: Math.max(prev.clients || 0, entry.clients || 0),
    })
  }

  const localHealthPromise = (async () => {
    const t0 = Date.now()
    try {
      const res = await fetch(`http://127.0.0.1:${localPort}/health`, {
        signal: AbortSignal.timeout(500),
      })
      if (!res.ok) return
      const body = await res.json().catch(() => ({}))
      const lanIps = Array.isArray(body.lanIps) ? body.lanIps : []
      upsertServer({
        url: `ws://127.0.0.1:${localPort}`,
        host: lanIps[0] || '127.0.0.1',
        port: Number(body.port || localPort),
        hostname: os.hostname(),
        deviceName: String(body.deviceName || os.hostname()),
        os: String(body.os || (process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux')),
        publicKeyHex: String(body.publicKeyHex || ''),
        fingerprint: String(body.fingerprint || ''),
        workspaceId: String(body.workspaceId || ''),
        accountId: String(body.accountId || ''),
        isPeerHost: Boolean(body.service === 'polaris-local-lan'),
        rttMs: Math.max(1, Date.now() - t0),
        clients: Number(body.clients || 0),
        onlineAccounts: [],
        sameAccountMatch: false,
        requiresAuth: false,
        isLocalHost: true,
      })
    } catch {
      // local signaling daemon not running
    }
  })()

  const udpPromise = new Promise((resolve) => {
    let settled = false
    const sock = dgram.createSocket('udp4')
    const finish = () => {
      if (settled) return
      settled = true
      try {
        sock.close()
      } catch {
        // ignore close error
      }
      resolve()
    }

    const timer = setTimeout(finish, Math.max(400, Number(timeoutMs) || 1500))
    let secondTimer = null

    sock.on('error', () => {
      clearTimeout(timer)
      if (secondTimer) clearTimeout(secondTimer)
      finish()
    })

    sock.on('message', (buf, rinfo) => {
      let msg
      try {
        msg = JSON.parse(buf.toString('utf8'))
      } catch {
        return
      }
      if (msg?.type !== 'easyremote:beacon') return
      const port = Number(msg.port || localPort)
      const lanIps = Array.isArray(msg.lanIps) ? msg.lanIps : []
      // "Is this our own host?" is decided only by the packet source address: a beacon's self-reported lanIps are
      // unauthenticated and could claim one of our IPs to masquerade as the local hub.
      const fromLocal = rinfo.address === '127.0.0.1' || localIps.has(rinfo.address)
      const host = rinfo.address
      const onlineAccounts = Array.isArray(msg.onlineAccounts) ? msg.onlineAccounts : []
      const sameAccountMatch = Boolean(
        msg.sameAccountMatch || (cleanAccount && onlineAccounts.includes(cleanAccount))
      )
      const rttMs = Math.max(1, Date.now() - (Number(msg.ts) || startedAt))
      upsertServer({
        url: fromLocal ? `ws://127.0.0.1:${port}` : `ws://${host}:${port}`,
        host,
        port,
        hostname: String(msg.hostname || host),
        deviceName: String(msg.deviceName || msg.hostname || host),
        os: String(msg.os || 'macos'),
        publicKeyHex: String(msg.publicKeyHex || ''),
        fingerprint: String(msg.fingerprint || ''),
        workspaceId: String(msg.workspaceId || ''),
        accountId: String(msg.accountId || ''),
        isPeerHost: Boolean(msg.isPeerHost),
        rttMs,
        clients: Number(msg.clients || 0),
        onlineAccounts,
        sameAccountMatch,
        requiresAuth: Boolean(msg.requiresAuth),
        isLocalHost: fromLocal,
      })
    })

    sock.bind(0, () => {
      try {
        sock.setBroadcast(true)
      } catch {
        // ignore
      }
      const sendBurst = () => {
        // Never broadcast the accountId itself: send a salted hash so responders can only answer "same account?".
        const pkt = Buffer.from(
          JSON.stringify({
            type: 'easyremote:discover',
            ...(cleanAccount ? { accountSalt, accountHash: hashAccountForDiscovery(accountSalt, cleanAccount) } : {}),
            ts: Date.now(),
          })
        )
        for (const target of broadcastTargets) {
          sock.send(pkt, discoveryPort, target)
        }
      }
      sendBurst()
      secondTimer = setTimeout(sendBurst, 280)
    })
  })

  await Promise.all([localHealthPromise, udpPromise])

  // Own host first. sameAccountMatch is an unauthenticated beacon claim and must not influence ranking.
  const servers = Array.from(found.values()).sort((a, b) => {
    if (Boolean(a.isLocalHost) !== Boolean(b.isLocalHost)) {
      return a.isLocalHost ? -1 : 1
    }
    if ((a.clients > 0) !== (b.clients > 0)) {
      return a.clients > 0 ? -1 : 1
    }
    return a.rttMs - b.rttMs
  })

  return { ok: true, servers }
}
