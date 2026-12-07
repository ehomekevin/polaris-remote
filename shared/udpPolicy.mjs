/**
 * Zero-UDP detection (docs/architecture/networking.md D3b).
 *
 * TUN-mode proxies (Clash / mihomo / sing-box / Surge) capture the default route, hand out Fake-IP addresses from
 * 198.18.0.0/15 and usually drop or mangle UDP to the public internet. On such machines the client must not send
 * UDP (STUN, P2P, TURN/UDP) to the internet. This module turns OS facts into 'normal' | 'zero-udp' | 'uncertain';
 * the runtime side (runtime/subsystems/tunDetector.mjs) only gathers the facts.
 *
 * Interface names alone are never a signal: macOS always has utun0-3 (iCloud, Back to My Mac, ...).
 *
 * Pure: no child processes, no os module.
 */

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const v = Number(p)
    if (v > 255) return null
    n = n * 256 + v
  }
  return n
}

function inCidr(ip, base, bits) {
  const n = ipv4ToInt(ip)
  const b = ipv4ToInt(base)
  if (n === null || b === null) return false
  const size = 2 ** (32 - bits)
  return Math.floor(n / size) === Math.floor(b / size)
}

/** 198.18.0.0/15: the Fake-IP / TUN range of Clash, mihomo, Surge and sing-box. */
export const isFakeIpAddress = (ip) => inCidr(ip, '198.18.0.0', 15)
/** 100.64.0.0/10: CGNAT, used by Tailscale. A WireGuard overlay carries UDP fine. */
const isCgnatAddress = (ip) => inCidr(ip, '100.64.0.0', 10)
/** sing-box's default TUN address (172.19.0.1/30). */
const isSingBoxTunAddress = (ip) => inCidr(ip, '172.19.0.0', 30)

/** Tunnel-style interface names (a default route through one needs a closer look). */
const TUN_NAME = /^(utun|tun|wintun|clash|meta|mihomo|sing|wg|tap)/i
/** Names only proxy tools use: a default route through one is a TUN proxy. */
const PROXY_TUN_NAME = /^(clash|meta|mihomo|sing)/i

function ipv4Addresses(interfaces, name) {
  const list = Array.isArray(interfaces?.[name]) ? interfaces[name] : []
  return list
    .filter((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal)
    .map((a) => String(a.address || ''))
    .filter(Boolean)
}

/**
 * @param {{
 *   interfaces?: Record<string, Array<{ address: string, family: string | number, internal?: boolean }>>,
 *   routeIfaces?: string[] | null,
 * }} facts `interfaces` is os.networkInterfaces(); `routeIfaces` lists the interfaces carrying a default route
 *   (or the 0/1 + 128.0/1 split pair), null when the route probe failed.
 * @returns {{ detected: 'normal' | 'zero-udp' | 'uncertain', reason: string, iface?: string }}
 */
export function detectUdpPolicy({ interfaces = {}, routeIfaces = null } = {}) {
  for (const name of Object.keys(interfaces || {})) {
    if (ipv4Addresses(interfaces, name).some(isFakeIpAddress)) {
      return { detected: 'zero-udp', reason: 'fake_ip_address', iface: name }
    }
  }
  if (!Array.isArray(routeIfaces)) return { detected: 'uncertain', reason: 'route_probe_failed' }
  if (routeIfaces.length === 0) return { detected: 'normal', reason: 'no_default_route' }

  let unknownTunnel = ''
  for (const name of routeIfaces) {
    if (!TUN_NAME.test(name)) continue
    if (PROXY_TUN_NAME.test(name)) return { detected: 'zero-udp', reason: 'proxy_tun_default_route', iface: name }
    const addrs = ipv4Addresses(interfaces, name)
    if (addrs.some(isSingBoxTunAddress)) return { detected: 'zero-udp', reason: 'proxy_tun_default_route', iface: name }
    if (addrs.length > 0 && addrs.every(isCgnatAddress)) continue // Tailscale exit node
    // Some other tunnel owns the default route: a full-tunnel VPN (carries UDP) or an unrecognised proxy.
    unknownTunnel = unknownTunnel || name
  }
  if (unknownTunnel) return { detected: 'uncertain', reason: 'tunnel_default_route', iface: unknownTunnel }
  return { detected: 'normal', reason: 'physical_default_route' }
}

const DEFAULT_DESTS = new Set(['default', '0/1', '128.0/1', '0.0.0.0/1', '128.0.0.0/1', '0.0.0.0/0'])

/** macOS / BSD `netstat -rn -f inet`: Destination Gateway Flags Netif [Expire]. */
export function parseBsdNetstatRoutes(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 4 || !DEFAULT_DESTS.has(cols[0])) continue
    const iface = cols[3]
    if (iface && !out.includes(iface)) out.push(iface)
  }
  return out
}

/** Linux `ip -4 route show`: "default via 192.168.1.1 dev eth0 ...", "0.0.0.0/1 dev tun0 ...". */
export function parseLinuxIpRoutes(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    if (!DEFAULT_DESTS.has(cols[0])) continue
    const i = cols.indexOf('dev')
    const iface = i >= 0 ? cols[i + 1] : ''
    if (iface && !out.includes(iface)) out.push(iface)
  }
  return out
}

/**
 * Windows `route print -4`: "Network Destination  Netmask  Gateway  Interface  Metric" where Interface is an IP.
 * Keeps the lowest-metric 0.0.0.0/0 routes plus any 0/1 + 128.0/1 split routes, mapped back to interface names.
 */
export function parseWindowsRoutePrint(text, interfaces = {}) {
  const ipToName = new Map()
  for (const name of Object.keys(interfaces || {})) {
    for (const ip of ipv4Addresses(interfaces, name)) ipToName.set(ip, name)
  }
  const defaults = []
  const splits = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5) continue
    const [dest, mask, , ifaceIp, metricRaw] = cols
    const metric = Number(metricRaw)
    if (!Number.isFinite(metric)) continue
    if (dest === '0.0.0.0' && mask === '0.0.0.0') defaults.push({ ifaceIp, metric })
    else if ((dest === '0.0.0.0' || dest === '128.0.0.0') && mask === '128.0.0.0') splits.push({ ifaceIp, metric })
  }
  const best = defaults.length ? Math.min(...defaults.map((r) => r.metric)) : Infinity
  const out = []
  for (const r of [...defaults.filter((d) => d.metric === best), ...splits]) {
    const name = ipToName.get(r.ifaceIp) || r.ifaceIp
    if (!out.includes(name)) out.push(name)
  }
  return out
}
