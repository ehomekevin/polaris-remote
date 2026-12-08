import crypto from 'node:crypto'
import { normalizePublicKeyHex, verifyPeerChallenge } from './peerTrust.mjs'

/**
 * Signaling hub register proof-of-possession.
 *
 * The hub sends a random `registerNonce` in its welcome message. A client that owns an Ed25519 device key signs
 * the canonical peer challenge with sessionId=`register:<nonce>`, fromClientId=<clientId> and the fixed audience
 * below, then sends `register:auth`. The audience/prefix keep these signatures disjoint from session peerAuth
 * challenges, and the per-connection nonce prevents replay against another hub or connection.
 */
export const REGISTER_AUTH_AUDIENCE = 'polaris-hub-register-v1'
export const REGISTER_AUTH_TYPE = 'register:auth'
export const REGISTER_AUTH_RESULT_TYPE = 'register:auth_result'
export const REGISTER_PENDING_TYPE = 'register:pending'
export const CLIENT_ID_IN_USE = 'CLIENT_ID_IN_USE'

export function createRegisterNonce() {
  return crypto.randomBytes(16).toString('hex')
}

export function buildRegisterChallengeSessionId(nonce) {
  return `register:${String(nonce || '')}`
}

/**
 * Verifies a `register:auth` proof for the given connection nonce and clientId.
 * Returns the normalized verified public key, or '' when the proof is missing or invalid.
 */
export function verifyRegisterAuth({ registerAuth, nonce, clientId, nowMs = Date.now() } = {}) {
  if (!registerAuth || typeof registerAuth !== 'object' || !nonce || !clientId) return ''
  const pub = normalizePublicKeyHex(registerAuth.publicKeyHex)
  if (!pub) return ''
  const res = verifyPeerChallenge({
    publicKeyHex: pub,
    signatureHex: registerAuth.signatureHex,
    sessionId: buildRegisterChallengeSessionId(nonce),
    fromClientId: String(clientId),
    targetClientId: REGISTER_AUTH_AUDIENCE,
    timestampMs: registerAuth.timestampMs,
    nowMs,
  })
  return res.ok ? pub : ''
}

// Relay envelope rules moved to shared/hub/envelope.mjs; re-exported for existing importers.
export {
  HUB_FORWARDABLE_TYPES,
  ROOM_BOUND_TYPES,
  ROOM_MEMBER_TYPES,
  TOOL_CHANNEL_TYPES,
  stampForwardedMessage,
} from './hub/envelope.mjs'
