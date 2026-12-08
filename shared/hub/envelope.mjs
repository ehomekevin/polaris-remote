import { WS_TYPES } from '../protocol.mjs'

/**
 * Relay envelope rules shared by every hub (signaling server and LocalLanHost): which client messages may be
 * relayed, how the relayed copy is stamped with the authenticated sender, and the offline reply for tool RPC.
 * Pure data/functions: no sockets, no I/O.
 */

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

/** Reply to a `channel:rpc` whose target is not connected to this hub. */
export function buildRpcPeerOffline(msg) {
  return {
    type: 'channel:rpc_response',
    requestId: msg.requestId,
    fromClientId: msg.toClientId,
    ok: false,
    error: '对端设备已离线',
  }
}
