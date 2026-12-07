/**
 * WebSocket credentials without URL query strings.
 *
 * Hub token and account token never go on the wire in a URL (request lines end up in proxy/server logs). Instead:
 *   - browser sockets (renderer) offer them as Sec-WebSocket-Protocol entries; the server selects only the plain
 *     WS_AUTH_PROTOCOL, so the tokens are never echoed back;
 *   - Node sockets (main process) send `Authorization: Bearer <hub token>` and `x-account-token: <account token>`.
 *
 * Inside the app a socket target may still be carried as an "auth URL" (credentials in `token` / `accountToken`
 * query params) between in-process layers; `splitWsAuthUrl` strips them right before the socket is opened.
 * Such a URL must never be sent to another device.
 */
export const WS_AUTH_PROTOCOL = 'polaris.v1'
const HUB_TOKEN_PREFIX = 'polaris.t.'
const ACCOUNT_TOKEN_PREFIX = 'polaris.a.'
const AUTH_QUERY_KEYS = ['token', 'accountToken']

function b64urlEncode(text) {
  const bytes = new TextEncoder().encode(String(text))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(text) {
  try {
    const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/')
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  } catch {
    return ''
  }
}

function clean(value) {
  return String(value || '').trim()
}

/** Subprotocol list for a browser WebSocket; empty when there is nothing to send. */
export function buildWsAuthProtocols({ hubToken = '', accountToken = '' } = {}) {
  const hub = clean(hubToken)
  const acc = clean(accountToken)
  if (!hub && !acc) return []
  const out = [WS_AUTH_PROTOCOL]
  if (hub) out.push(HUB_TOKEN_PREFIX + b64urlEncode(hub))
  if (acc) out.push(ACCOUNT_TOKEN_PREFIX + b64urlEncode(acc))
  return out
}

/** Request headers for a Node `ws` client. */
export function buildWsAuthHeaders({ hubToken = '', accountToken = '' } = {}) {
  const headers = {}
  const hub = clean(hubToken)
  const acc = clean(accountToken)
  if (hub) headers.Authorization = `Bearer ${hub}`
  if (acc) headers['x-account-token'] = acc
  return headers
}

/** Server side: read credentials from a Sec-WebSocket-Protocol header value. */
export function parseWsAuthProtocols(headerValue) {
  const out = { hubToken: '', accountToken: '' }
  for (const raw of String(headerValue || '').split(',')) {
    const item = raw.trim()
    if (item.startsWith(HUB_TOKEN_PREFIX) && !out.hubToken) out.hubToken = b64urlDecode(item.slice(HUB_TOKEN_PREFIX.length))
    else if (item.startsWith(ACCOUNT_TOKEN_PREFIX) && !out.accountToken) {
      out.accountToken = b64urlDecode(item.slice(ACCOUNT_TOKEN_PREFIX.length))
    }
  }
  return out
}

/** `handleProtocols` for a `ws` WebSocketServer: accept the plain protocol, never a credential-bearing entry. */
export function selectWsAuthProtocol(protocols) {
  return protocols && typeof protocols.has === 'function' && protocols.has(WS_AUTH_PROTOCOL) ? WS_AUTH_PROTOCOL : false
}

/** Strip credentials from an in-process auth URL; returns the clean URL plus the tokens it carried. */
export function splitWsAuthUrl(url) {
  const raw = String(url || '')
  try {
    const u = new URL(raw)
    const hubToken = clean(u.searchParams.get('token'))
    const accountToken = clean(u.searchParams.get('accountToken'))
    for (const key of AUTH_QUERY_KEYS) u.searchParams.delete(key)
    return { url: u.toString(), hubToken, accountToken }
  } catch {
    return { url: raw, hubToken: '', accountToken: '' }
  }
}

/** Remove any credentials from a URL (for URLs that leave this process, e.g. sent to a peer device). */
export function stripWsAuthUrl(url) {
  return splitWsAuthUrl(url).url
}
