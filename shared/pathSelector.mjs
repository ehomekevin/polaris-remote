/**
 * Media path selection (docs/architecture/networking.md D3 / D3b).
 *
 * The single owner of "which ICE servers and policy does this WebRTC session use". Which hub delivered the
 * handshake only matters as one input (`lanSignaled`); it no longer switches TURN off by itself.
 *
 * Priority (ICE races them in parallel, direct wins): LAN direct > public hole punching (STUN) > TURN over UDP >
 * TURN over TLS/TCP > WS tunnel (outside WebRTC, signalled by `skipWebRtc` / `fallbackToWsRelay`).
 *
 * Zero-UDP (TUN proxy / Fake-IP machines, see docs/uu-deep-architecture-analysis.md §4.3): never send UDP to the
 * public internet. LAN-scoped sessions keep private host candidates only (today's LAN behaviour); other sessions
 * may only use TURN over TLS/TCP, else they fall back to the WS relay.
 *
 * Pure: no DOM, no network. Fake-IP / link-local candidate filtering stays in iceCandidateFilter.mjs regardless.
 */

/** @typedef {{ urls: string | string[], username?: string, credential?: string }} IceServer */

/** True when a signaling URL points at a loopback or RFC1918 host (a LAN-scoped hub). Unparseable counts as LAN. */
export function isLanSignalingUrl(url) {
  try {
    const h = new URL(String(url || '')).hostname
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true
    if (h.startsWith('192.168.') || h.startsWith('10.')) return true
    const m = h.match(/^172\.(\d+)\./)
    if (m) {
      const second = Number(m[1])
      if (second >= 16 && second <= 31) return true
    }
    return false
  } catch {
    return true
  }
}

/**
 * Effective UDP policy. A user override wins; a positive detection is used as is; when detection is uncertain only
 * LAN-scoped sessions are treated as zero-UDP, which is exactly the pre-P3 behaviour.
 */
export function resolveUdpPolicy({ detected = 'uncertain', override = 'auto', lanSignaled = false } = {}) {
  if (override === 'normal' || override === 'zero-udp') return { udpPolicy: override, reason: 'user_override' }
  if (detected === 'normal' || detected === 'zero-udp') return { udpPolicy: detected, reason: 'detected' }
  return { udpPolicy: lanSignaled ? 'zero-udp' : 'normal', reason: 'uncertain' }
}

function urlList(server) {
  const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls]
  return urls.filter((u) => typeof u === 'string' && u.trim())
}

const isTurnUrl = (u) => /^turns?:/i.test(u)
/** TURN URLs that never put media on UDP: turns:, or turn: with transport=tcp. */
const isUdpFreeTurnUrl = (u) => /^turns:/i.test(u) || (/^turn:/i.test(u) && /[?&]transport=tcp\b/i.test(u))

/** Keeps only the URLs matching `pred` in each server; drops servers left with none. */
function keepUrls(servers, pred) {
  const out = []
  for (const s of servers || []) {
    const urls = urlList(s).filter(pred)
    if (urls.length === 0) continue
    out.push({ ...s, urls: urls.length === 1 ? urls[0] : urls })
  }
  return out
}

function dedupe(servers) {
  const seen = new Set()
  const out = []
  for (const s of servers) {
    const key = urlList(s).join(',')
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(s)
  }
  return out
}

/** Whether the caller should fetch TURN credentials from the authority cloud before selecting. */
export function needsTurnCredentials({ udpPolicy, relayPolicy = 'auto', lanSignaled = false }) {
  if (relayPolicy === 'no-relay') return false
  // A zero-UDP LAN session stays on private host candidates unless the user forces a relay.
  if (udpPolicy === 'zero-udp' && lanSignaled) return relayPolicy === 'force'
  return true
}

/**
 * @param {{
 *   udpPolicy: 'normal' | 'zero-udp',
 *   relayPolicy?: 'auto' | 'no-relay' | 'force',
 *   lanSignaled?: boolean,
 *   stunServers?: IceServer[],
 *   cloudIceServers?: IceServer[],
 *   customIceServers?: IceServer[],
 *   preferCustomFirst?: boolean,
 * }} input
 */
export function selectMediaPath({
  udpPolicy,
  relayPolicy = 'auto',
  lanSignaled = false,
  stunServers = [],
  cloudIceServers = [],
  customIceServers = [],
  preferCustomFirst = true,
}) {
  const force = relayPolicy === 'force'
  const relays =
    relayPolicy === 'no-relay'
      ? []
      : dedupe(keepUrls(preferCustomFirst ? [...customIceServers, ...cloudIceServers] : [...cloudIceServers, ...customIceServers], isTurnUrl))
  const plan = (fields) => ({
    iceServers: [],
    iceTransportPolicy: 'all',
    lanHostOnly: false,
    skipWebRtc: false,
    forceRelay: false,
    fallbackToWsRelay: false,
    initialPath: 'p2p-ice',
    udpPolicy,
    ...fields,
  })

  if (udpPolicy === 'zero-udp') {
    if (lanSignaled && !force) {
      return plan({ lanHostOnly: true, initialPath: 'p2p-lan', reason: 'zero_udp_lan_host_only' })
    }
    const safe = keepUrls(relays, isUdpFreeTurnUrl)
    if (safe.length > 0) {
      return plan({
        iceServers: safe,
        iceTransportPolicy: 'relay',
        forceRelay: true,
        fallbackToWsRelay: true,
        initialPath: 'relay-turn',
        reason: 'zero_udp_turn_tls',
      })
    }
    if (relayPolicy === 'no-relay') {
      return plan({ lanHostOnly: true, initialPath: 'p2p-lan', reason: 'zero_udp_no_relay' })
    }
    return plan({ skipWebRtc: true, initialPath: 'relay-tcp', reason: 'zero_udp_no_tls_relay' })
  }

  if (force) {
    if (relays.length === 0) return plan({ skipWebRtc: true, initialPath: 'relay-tcp', reason: 'force_relay_no_turn' })
    // iceTransportPolicy stays 'all' so LAN host and relay candidates race (an old peer may have no TURN at all).
    return plan({
      iceServers: dedupe([...stunServers, ...relays]),
      forceRelay: true,
      fallbackToWsRelay: true,
      initialPath: 'relay-turn',
      reason: 'force_relay',
    })
  }

  if (lanSignaled && relays.length === 0) {
    // Offline / not logged in / no relay: nothing would get past client isolation anyway, keep it LAN-only.
    return plan({ lanHostOnly: true, initialPath: 'p2p-lan', reason: 'lan_no_relay' })
  }
  return plan({
    iceServers: dedupe([...stunServers, ...relays]),
    initialPath: lanSignaled ? 'p2p-lan' : 'p2p-ice',
    reason: relays.length > 0 ? 'normal_with_relay' : 'normal_stun_only',
  })
}
