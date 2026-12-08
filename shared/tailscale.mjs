/**
 * Pure, browser-safe Tailscale status parser & workspace blind-rendezvous URL builder.
 */

export function sanitizeWorkspaceId(workspaceId) {
  const clean = String(workspaceId || '').trim()
  return /^[a-zA-Z0-9_-]{8,64}$/.test(clean) ? clean : ''
}

export function buildTailscaleDirectWsUrl(ipOrHost, port = 9446) {
  const raw = String(ipOrHost || '').trim().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!raw) return ''
  const cleanPort = Math.max(1, Math.min(65535, Number(port) || 9446))
  const host = raw.includes(':') ? `[${raw}]` : raw
  return `ws://${host}:${cleanPort}`
}

function buildHealthUrlFromWs(wsUrl) {
  try {
    const u = new URL(wsUrl)
    const proto = u.protocol === 'wss:' ? 'https:' : 'http:'
    return `${proto}//${u.host}/health`
  } catch {
    return ''
  }
}

function pickTailscaleIps(ips) {
  const list = Array.isArray(ips) ? ips.map((ip) => String(ip || '').trim()).filter(Boolean) : []
  const ipv4 = list.find((ip) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) || ''
  const ipv6 = list.find((ip) => ip.includes(':')) || ''
  return { list, ipv4, ipv6 }
}

function stripTrailingDot(name) {
  return String(name || '').trim().replace(/\.$/, '')
}

function normalizePeerEntry(node, { polarisPort = 9446, isSelf = false } = {}) {
  if (!node || typeof node !== 'object') return null
  const { list, ipv4, ipv6 } = pickTailscaleIps(node.TailscaleIPs)
  const dnsName = stripTrailingDot(node.DNSName)
  const hostName = String(node.HostName || dnsName.split('.')[0] || node.ID || 'Tailscale Node').trim()
  const preferredHost = ipv4 || dnsName || ipv6
  const wsUrl = preferredHost ? buildTailscaleDirectWsUrl(preferredHost, polarisPort) : ''
  const polarisHealthUrl = wsUrl ? buildHealthUrlFromWs(wsUrl) : ''
  return {
    id: String(node.ID || preferredHost || hostName),
    hostName,
    dnsName,
    tailscaleIps: list,
    ipv4,
    ipv6,
    os: String(node.OS || 'unknown').toLowerCase(),
    online: isSelf ? node.Online !== false : Boolean(node.Online),
    active: Boolean(node.Active),
    curAddr: String(node.CurAddr || '').trim(),
    relay: String(node.Relay || '').trim(),
    lastSeen: String(node.LastSeen || '').trim(),
    wsUrl,
    polarisHealthUrl,
  }
}

/**
 * Parses `tailscale status --json` output into a clean runtime/UI summary.
 */
export function parseTailscaleStatusJson(rawJson, { polarisPort = 9446 } = {}) {
  let doc = rawJson
  if (typeof rawJson === 'string') {
    const trimmed = rawJson.trim()
    if (!trimmed) {
      return {
        ok: false,
        backendState: 'Unknown',
        running: false,
        tailnetName: '',
        magicDnsSuffix: '',
        self: null,
        peers: [],
      }
    }
    doc = JSON.parse(trimmed)
  }

  if (!doc || typeof doc !== 'object') {
    return {
      ok: false,
      backendState: 'Unknown',
      running: false,
      tailnetName: '',
      magicDnsSuffix: '',
      self: null,
      peers: [],
    }
  }

  const backendState = String(doc.BackendState || 'Unknown')
  const running = backendState === 'Running'
  const magicDnsSuffix = stripTrailingDot(doc.MagicDNSSuffix || doc.CurrentTailnet?.MagicDNSSuffix || '')
  const tailnetName = String(doc.CurrentTailnet?.Name || magicDnsSuffix || '').trim()
  const self = normalizePeerEntry(doc.Self, { polarisPort, isSelf: true })

  const peerMap = doc.Peer && typeof doc.Peer === 'object' ? doc.Peer : {}
  const peers = Object.values(peerMap)
    .map((node) => normalizePeerEntry(node, { polarisPort, isSelf: false }))
    .filter((p) => p && (!self || p.id !== self.id))
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      if (a.active !== b.active) return a.active ? -1 : 1
      return a.hostName.localeCompare(b.hostName)
    })

  return {
    ok: true,
    backendState,
    running,
    tailnetName,
    magicDnsSuffix,
    self,
    peers,
  }
}

/**
 * Builds an isolated accountless Cloudflare/Edge signaling WebSocket URL scoped to `workspaceId`.
 */
export function buildWorkspaceRendezvousUrl(baseSignalingUrl, workspaceId) {
  const cleanWsId = sanitizeWorkspaceId(workspaceId)
  if (!cleanWsId) {
    return { ok: false, error: 'Invalid workspaceId (must be 8-64 chars matching [a-zA-Z0-9_-])' }
  }
  const raw = String(baseSignalingUrl || '').trim()
  if (!raw) {
    return { ok: false, error: 'Missing signaling server URL' }
  }

  try {
    const withProto = /^[a-z]+:\/\//i.test(raw) ? raw : `wss://${raw}`
    const u = new URL(withProto)
    if (u.protocol === 'https:') u.protocol = 'wss:'
    else if (u.protocol === 'http:') u.protocol = 'ws:'
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      return { ok: false, error: `Unsupported protocol: ${u.protocol}` }
    }
    if (!u.hostname) {
      return { ok: false, error: 'Missing signaling host' }
    }
    if (!u.pathname || u.pathname === '/') {
      u.pathname = '/ws'
    }
    u.searchParams.set('workspaceId', cleanWsId)
    return {
      ok: true,
      wsUrl: u.toString(),
      workspaceId: cleanWsId,
    }
  } catch {
    return { ok: false, error: 'Invalid signaling URL syntax' }
  }
}
