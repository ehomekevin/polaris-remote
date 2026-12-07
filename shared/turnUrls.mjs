/**
 * TURN over TCP / TLS URL expansion (docs/architecture/networking.md D3b).
 *
 * A zero-UDP client (TUN proxy / Fake-IP machine) may only use TURN URLs that never put media on UDP: `turns:` or
 * `turn:` with `transport=tcp` (see isUdpFreeTurnUrl in pathSelector.mjs). Operators usually configure a single
 * `turn:host:3478` URL; when the TURN server also listens for TLS, the hub adds the UDP-free variants so cross-network
 * zero-UDP sessions can relay instead of dropping to the WS tunnel.
 *
 * Pure: no env, no network.
 */

const TURN_URL_RE = /^(turns?):(\[[^\]]+\]|[^:?\s]+)(?::(\d{1,5}))?(\?.*)?$/i

/** `{ scheme, host, port, query }` of a turn:/turns: URL, or null. Port is null when the URL has none. */
export function parseTurnUrl(url) {
  const m = String(url || '').trim().match(TURN_URL_RE)
  if (!m) return null
  return { scheme: m[1].toLowerCase(), host: m[2], port: m[3] ? Number(m[3]) : null, query: m[4] || '' }
}

/** A valid TCP port number from env-style input, else null. */
export function parsePort(value) {
  const s = String(value ?? '').trim()
  if (!/^\d{1,5}$/.test(s)) return null
  const n = Number(s)
  return n >= 1 && n <= 65535 ? n : null
}

/**
 * Adds `turn:host:port?transport=tcp` and `turns:<tlsHost|host>:<tlsPort>?transport=tcp` next to every plain
 * `turn:` URL when `tlsPort` is set. Without a valid `tlsPort` the list is returned unchanged (trimmed). Existing
 * URLs keep their order and are never duplicated. `tlsHost` is the name on the TLS certificate when the TURN URL uses
 * a bare IP.
 * @param {string | string[]} urls
 * @param {{ tlsPort?: string | number | null, tlsHost?: string | null }} [opts]
 * @returns {string[]}
 */
export function withTurnTlsUrls(urls, { tlsPort = null, tlsHost = null } = {}) {
  const list = (Array.isArray(urls) ? urls : [urls]).map((u) => String(u || '').trim()).filter(Boolean)
  const port = parsePort(tlsPort)
  if (!port) return list
  const host = String(tlsHost || '').trim()
  const out = [...list]
  const seen = new Set(list.map((u) => u.toLowerCase()))
  const add = (u) => {
    if (seen.has(u.toLowerCase())) return
    seen.add(u.toLowerCase())
    out.push(u)
  }
  for (const u of list) {
    const p = parseTurnUrl(u)
    if (!p || p.scheme !== 'turn') continue
    const hostPort = p.port ? `${p.host}:${p.port}` : p.host
    add(`turn:${hostPort}?transport=tcp`)
    add(`turns:${host || p.host}:${port}?transport=tcp`)
  }
  return out
}
