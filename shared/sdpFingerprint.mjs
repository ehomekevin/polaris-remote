/**
 * Y1 / L2: DTLS certificate fingerprints in an SDP (networking.md D7). No Node or DOM dependencies, so the renderer
 * and the main process normalise the same way.
 *
 * A normalised fingerprint is "<alg lowercase> <HEX:UPPER>", e.g. "sha-256 AB:CD:…". Session-level and per-m-section
 * lines are all collected, deduplicated and sorted.
 */

const STRONG_ALGS = new Set(['sha-256', 'sha-384', 'sha-512'])
const KNOWN_ALGS = new Set(['sha-1', 'sha-224', 'sha-256', 'sha-384', 'sha-512', 'md5', 'md2'])

export function normalizeFingerprint(value) {
  const m = String(value || '')
    .trim()
    .match(/^([A-Za-z0-9-]+)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2})+)$/)
  if (!m) return ''
  const alg = m[1].toLowerCase()
  if (!KNOWN_ALGS.has(alg)) return ''
  return `${alg} ${m[2].toUpperCase()}`
}

export function normalizeFingerprints(list) {
  const out = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const fp = normalizeFingerprint(item)
    if (fp) out.add(fp)
  }
  return [...out].sort()
}

/** Every a=fingerprint line in the SDP, normalised. A malformed line yields "invalid" so it can never be covered. */
export function extractSdpFingerprints(sdp) {
  const out = new Set()
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^a=fingerprint:/i.test(line)) continue
    const fp = normalizeFingerprint(line.slice('a=fingerprint:'.length))
    out.add(fp || 'invalid')
  }
  return [...out].sort()
}

export function hasStrongFingerprint(fps) {
  return (Array.isArray(fps) ? fps : []).some((fp) => STRONG_ALGS.has(String(fp).split(' ')[0]))
}

/**
 * The SDP about to be applied is acceptable only if it carries at least one fingerprint, at least one of them is
 * SHA-256 or stronger, and every one of them is in the authenticated set.
 */
export function fingerprintsCovered(sdpFps, authenticatedFps) {
  const sdp = Array.isArray(sdpFps) ? sdpFps : []
  const allowed = new Set(normalizeFingerprints(authenticatedFps))
  if (!sdp.length) return { ok: false, reason: 'no-fingerprint' }
  if (sdp.includes('invalid')) return { ok: false, reason: 'malformed-fingerprint' }
  if (!hasStrongFingerprint(sdp)) return { ok: false, reason: 'weak-fingerprint' }
  for (const fp of sdp) {
    if (!allowed.has(fp)) return { ok: false, reason: 'fingerprint-not-bound' }
  }
  return { ok: true }
}

export function sameFingerprintSet(a, b) {
  const x = normalizeFingerprints(a)
  const y = normalizeFingerprints(b)
  return x.length === y.length && x.every((fp, i) => fp === y[i])
}

/**
 * Chromium getStats: the remote certificate of the selected transport, as normalised fingerprints. Empty when the
 * stats are not there (other engines, or DTLS not up yet); callers treat that as "cannot check", not as a failure.
 */
export function remoteFingerprintsFromStats(report) {
  const entries = []
  if (report && typeof report.forEach === 'function') report.forEach((v) => entries.push(v))
  else if (Array.isArray(report)) entries.push(...report)
  const byId = new Map(entries.filter((s) => s && s.id).map((s) => [s.id, s]))
  const out = new Set()
  for (const s of entries) {
    if (!s || s.type !== 'transport' || !s.remoteCertificateId) continue
    const cert = byId.get(s.remoteCertificateId)
    const fp = cert ? normalizeFingerprint(`${cert.fingerprintAlgorithm || ''} ${cert.fingerprint || ''}`) : ''
    if (fp) out.add(fp)
  }
  return [...out].sort()
}
