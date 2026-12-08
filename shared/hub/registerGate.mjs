import { CLIENT_ID_IN_USE, REGISTER_AUTH_RESULT_TYPE, REGISTER_PENDING_TYPE, verifyRegisterAuth } from '../hubAuth.mjs'

/**
 * clientId ownership rules shared by every hub. A clientId held by another open socket with a verified device key
 * cannot be taken over by a plain `register`; the newcomer is parked until it proves the same key via
 * `register:auth`.
 *
 * Pure decisions only. The host owns the sockets and the peer table, so it passes a *holder view* of the socket
 * currently registered under the clientId: `{ isSelf, isOpen, verifiedPublicKeyHex }` (or null when nobody holds it).
 * `connAuth` is the per-connection auth state: `{ nonce, verifiedClientId, verifiedPublicKeyHex, pendingRegister }`.
 */

export function createConnAuth(nonce) {
  return { nonce, verifiedClientId: '', verifiedPublicKeyHex: '', pendingRegister: null }
}

/** True when a plain register for `clientId` must be parked instead of applied. */
export function shouldParkRegister({ connAuth, clientId, holder }) {
  return Boolean(
    holder &&
      !holder.isSelf &&
      holder.isOpen &&
      holder.verifiedPublicKeyHex &&
      !(connAuth.verifiedClientId === clientId && connAuth.verifiedPublicKeyHex === holder.verifiedPublicKeyHex)
  )
}

export function buildRegisterPending(clientId) {
  return {
    type: REGISTER_PENDING_TYPE,
    clientId,
    code: CLIENT_ID_IN_USE,
    message: '该设备 ID 已由已验证设备占用，请完成设备密钥验证',
  }
}

/** The clientId a `register:auth` proves: the parked register first, then the message, then the current id. */
export function resolveRegisterAuthTarget({ connAuth, msg, currentClientId }) {
  return String(connAuth.pendingRegister?.clientId || msg.clientId || currentClientId || '').trim()
}

/**
 * Checks a `register:auth` proof. Returns `{ ok, pub, reply }`; `reply` is what the host sends back.
 * On ok the host records `pub` as verified for `targetId` (see `acceptRegisterAuth`).
 */
export function evaluateRegisterAuth({ connAuth, msg, targetId, holder, nowMs }) {
  const pub = verifyRegisterAuth({ registerAuth: msg.registerAuth, nonce: connAuth.nonce, clientId: targetId, nowMs })
  if (!pub) {
    return {
      ok: false,
      pub: '',
      reply: { type: REGISTER_AUTH_RESULT_TYPE, ok: false, clientId: targetId, error: 'invalid_register_auth' },
    }
  }
  if (holder && !holder.isSelf && holder.isOpen && holder.verifiedPublicKeyHex && holder.verifiedPublicKeyHex !== pub) {
    return {
      ok: false,
      pub: '',
      reply: { type: REGISTER_AUTH_RESULT_TYPE, ok: false, clientId: targetId, code: CLIENT_ID_IN_USE },
    }
  }
  return {
    ok: true,
    pub,
    reply: { type: REGISTER_AUTH_RESULT_TYPE, ok: true, clientId: targetId, verifiedPublicKeyHex: pub },
  }
}

/** Records a verified key; returns the parked register message to replay for this clientId, or null. */
export function acceptRegisterAuth(connAuth, targetId, pub) {
  connAuth.verifiedClientId = targetId
  connAuth.verifiedPublicKeyHex = pub
  return connAuth.pendingRegister && connAuth.pendingRegister.clientId === targetId ? connAuth.pendingRegister.msg : null
}

/** The device key this connection verified for `clientId`, or ''. */
export function verifiedKeyFor(connAuth, clientId) {
  return connAuth.verifiedClientId === clientId ? connAuth.verifiedPublicKeyHex : ''
}
