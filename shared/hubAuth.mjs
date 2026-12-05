import crypto from 'node:crypto'
import { normalizePublicKeyHex, verifyPeerChallenge } from './peerTrust.mjs'
import { WS_TYPES } from './protocol.mjs'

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

/**
 * Message types a hub may relay between peers via `toClientId`. Anything else (session:incoming, peers:list,
 * registered, welcome, ...) is hub-originated only and must never be forwarded verbatim from a client.
 */
export const HUB_FORWARDABLE_TYPES = new Set([
  WS_TYPES.SESSION_ACCEPT,
  WS_TYPES.SESSION_REJECT,
  WS_TYPES.SESSION_CLOSE,
  WS_TYPES.SESSION_RESUME,
  WS_TYPES.SESSION_CONTROL_MODE,
  'negotiate:info',
  'webrtc:offer',
  'webrtc:answer',
  'webrtc:ice',
  WS_TYPES.RELAY_FRAME,
  WS_TYPES.RELAY_MEDIA_PACKET,
  WS_TYPES.RELAY_CHANNEL,
  'channel:rpc',
  'channel:rpc_response',
  'channel:event',
])

/** Forwardable types that only make sense inside an accepted room between the two peers. */
export const ROOM_BOUND_TYPES = new Set([
  WS_TYPES.SESSION_CONTROL_MODE,
  'negotiate:info',
  'webrtc:offer',
  'webrtc:answer',
  'webrtc:ice',
  WS_TYPES.RELAY_FRAME,
  WS_TYPES.RELAY_MEDIA_PACKET,
  WS_TYPES.RELAY_CHANNEL,
])

/** Session lifecycle types that require the sender to be a member of the referenced room. */
export const ROOM_MEMBER_TYPES = new Set([WS_TYPES.SESSION_ACCEPT, WS_TYPES.SESSION_REJECT, WS_TYPES.SESSION_CLOSE])

/** Out-of-session tool channel (same-account / trusted-key RPC); the controlled endpoint makes the final decision. */
export const TOOL_CHANNEL_TYPES = new Set(['channel:rpc', 'channel:rpc_response', 'channel:event'])

/**
 * Builds the payload a hub relays to the target: stamps the authenticated sender identity and strips any
 * client-supplied identity fields so receivers can rely on them.
 */
export function stampForwardedMessage(msg, { fromClientId, verifiedPublicKeyHex = '' } = {}) {
  const { fromVerifiedPublicKeyHex: _dropVerified, ...rest } = msg || {}
  return {
    ...rest,
    fromClientId,
    fromVerifiedPublicKeyHex: verifiedPublicKeyHex || '',
  }
}
