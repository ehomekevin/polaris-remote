import crypto from 'node:crypto'

/**
 * LAN pairing proof (pair v2).
 *
 * The one-time pairing code never travels in clear. Both sides derive K = HKDF-SHA256(code) and exchange:
 *   claimer -> host : { devicePublicKeyHex, nonce, mac  = HMAC(K, "claim|devPub|nonce") }
 *   host -> claimer : { hostPublicKeyHex, ..., mac2 = HMAC(K, "confirm|hostPub|devPub|nonce|sha256(inviteBundle)") }
 * The host only trusts the claimer after `mac` verifies against one of its active codes; the claimer only trusts the
 * host (and imports its invite bundle) after `mac2` verifies. A passive observer still sees nonce+mac and could brute
 * force the 40-bit code offline, but codes are single use and expire after a few minutes.
 */
export const PAIR_PROOF_VERSION = 2

export function normalizePairCode(code) {
  return String(code || '').trim().toUpperCase()
}

export function derivePairKey(code) {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(normalizePairCode(code), 'utf8'), Buffer.from('polaris-pair-v2'), Buffer.from('pair-key'), 32)
  )
}

function hmacHex(key, text) {
  return crypto.createHmac('sha256', key).update(text, 'utf8').digest('hex')
}

export function createPairNonce() {
  return crypto.randomBytes(16).toString('hex')
}

export function computeClaimMac(code, devicePublicKeyHex, nonce) {
  return hmacHex(derivePairKey(code), `claim|${String(devicePublicKeyHex || '').toLowerCase()}|${String(nonce || '')}`)
}

export function computeConfirmMac(code, { hostPublicKeyHex, devicePublicKeyHex, nonce, inviteBundle = '' }) {
  const bundleHash = crypto.createHash('sha256').update(String(inviteBundle || ''), 'utf8').digest('hex')
  return hmacHex(
    derivePairKey(code),
    `confirm|${String(hostPublicKeyHex || '').toLowerCase()}|${String(devicePublicKeyHex || '').toLowerCase()}|${String(nonce || '')}|${bundleHash}`
  )
}

export function macEquals(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8')
  const y = Buffer.from(String(b || ''), 'utf8')
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y)
}
