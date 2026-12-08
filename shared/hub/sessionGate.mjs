/**
 * session:request gating shared by every hub: target lookup by device code, the assist-code gate and the reason
 * reported to the controlled endpoint. Pure functions over peer records (`{ clientId, codeId, workspaceId,
 * allowAssist, assistCode }`); account rules (same-account bypass, autoAccept) stay with the account authority.
 */

const GATE_MESSAGES = {
  TARGET_OFFLINE: '目标设备不在线或设备 ID 不存在',
  SELF_CONNECTION_FORBIDDEN: '不能远控当前本机设备，请选择其他在线设备',
  ASSIST_DISABLED: '被控端未开启「允许他人远程协助」',
  INVALID_CODE: '设备验证码错误，请核对后重试',
}

/** Device codes are compared without whitespace; a missing code is ''. */
export function normalizeCodeId(value) {
  return String(value || '').replace(/\s+/g, '')
}

export function isSameWorkspace(a, b) {
  return Boolean(a?.workspaceId && b?.workspaceId && a.workspaceId === b.workspaceId)
}

/** Case-insensitive match of the supplied assist code against the target's (false when the target has none). */
export function assistCodeMatches(msg, target) {
  return Boolean(target.assistCode && String(msg.assistCode || '').toUpperCase() === target.assistCode.toUpperCase())
}

/**
 * The assist-code gate. `bypass` is true when the hub already admits the request another way (same workspace with
 * a device key, or same verified account). Returns null when the request may proceed, else the error code.
 */
export function evaluateAssistGate({ msg, target, bypass }) {
  if (!msg.requireCode || bypass) return null
  if (!target.allowAssist) return 'ASSIST_DISABLED'
  if (target.assistCode && !assistCodeMatches(msg, target)) return 'INVALID_CODE'
  return null
}

/** True when the request was admitted by a correct assist code. */
export function isMatchedAssistCode({ msg, target, bypass }) {
  return Boolean(msg.requireCode && !bypass && assistCodeMatches(msg, target))
}

export function buildSessionGateError(sessionId, code) {
  return { type: 'session:error', sessionId, code, message: GATE_MESSAGES[code] || '' }
}
