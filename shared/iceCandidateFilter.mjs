import { isFakeIpAddress } from './udpPolicy.mjs'

/**
 * Filters WebRTC ICE candidates:
 * - Blocks Clash/TUN Fake-IP (198.18.0.0/15), IPv4 link-local (169.254.x.x),
 *   and IPv6 loopback/link-local/ULA (::1, fe80:, fc/fd) on WAN.
 * - Allows global unicast IPv6 (2xxx/3xxx) and Tailscale/EasyTier CGNAT (100.64.0.0/10)
 *   on WAN so dual-stack & mesh VPN P2P direct works with zero relay traffic.
 *
 * The Fake-IP and link-local blocks apply in every mode (normal and zero-UDP, LAN and WAN): a TUN proxy's own
 * interface address (e.g. 198.18.0.1 on utun / wintun) is never reachable by the peer, so a host candidate on it only
 * wastes connectivity checks. Every RTCPeerConnection that exchanges candidates must run them through this filter in
 * both directions (outgoing onicecandidate, incoming addIceCandidate and SDP).
 */

/** The connection address and candidate type of an `a=candidate:` / `candidate:` line, or null if malformed. */
export function parseCandidateLine(candLine) {
  const raw = String(candLine || '').startsWith('a=') ? String(candLine).slice(2) : String(candLine || '')
  const parts = raw.trim().split(/\s+/)
  if (parts.length < 8) return null
  const typIdx = parts.indexOf('typ')
  return {
    ip: String(parts[4] || '').trim().toLowerCase(),
    type: typIdx >= 0 ? String(parts[typIdx + 1] || '') : '',
  }
}

/** Addresses a peer can never reach: TUN proxy Fake-IP (198.18.0.0/15) and IPv4 link-local (169.254.0.0/16). */
export function isUnreachableCandidateAddress(ip) {
  const lower = String(ip || '').trim().toLowerCase()
  return isFakeIpAddress(lower) || lower.startsWith('169.254.')
}

export function isAllowedCandidateLine(candLine, lanOnly = false) {
  if (!candLine) return true
  const parsed = parseCandidateLine(candLine)
  if (!parsed) return false
  const { ip: lowerIp, type: candType } = parsed

  if (isUnreachableCandidateAddress(lowerIp)) return false

  if (lowerIp.includes(':')) {
    // Allow only global unicast IPv6 (2000::/3 -> starts with 2 or 3) on non-LAN WAN connections
    if (lanOnly) return false
    if (
      lowerIp === '::1' ||
      lowerIp.startsWith('fe80:') ||
      lowerIp.startsWith('fc') ||
      lowerIp.startsWith('fd')
    ) {
      return false
    }
    return /^[23][0-9a-f]{0,3}:/i.test(lowerIp)
  }

  // Allow 100.64.0.0/10 (Tailscale / EasyTier mesh), block non-mesh 100.x
  if (lowerIp.startsWith('100.')) {
    if (lanOnly) return false
    const second = Number(lowerIp.split('.')[1])
    if (!Number.isInteger(second) || second < 64 || second > 127) {
      return false
    }
    return true
  }

  if (!lanOnly) return true
  if (candType !== 'host') return false
  if (lowerIp === '127.0.0.1') return true
  if (/^192\.168\.\d+\.\d+$/.test(lowerIp)) return true
  if (/^10\.\d+\.\d+\.\d+$/.test(lowerIp)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(lowerIp)) return true
  if (/^[a-z0-9-]+\.local$/i.test(lowerIp)) return true
  return false
}

/** Same check for an RTCIceCandidate / RTCIceCandidateInit (an empty end-of-candidates marker passes). */
export function isAllowedIceCandidate(candidate, lanOnly = false) {
  const cand = candidate?.candidate || ''
  if (!cand) return true
  return isAllowedCandidateLine(cand, lanOnly)
}

/** Drops disallowed `a=candidate:` lines from an SDP blob; other lines are kept untouched. */
export function scrubSdpCandidates(sdp, lanOnly = false) {
  if (!sdp) return sdp
  return String(sdp)
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('a=candidate:') || isAllowedCandidateLine(line, lanOnly))
    .join('\r\n')
}
