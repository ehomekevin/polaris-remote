/**
 * Trust permission levels (networking.md D2a). Pure: shared by the main process, the LAN endpoint and the renderer.
 *
 *   full          — control: input, clipboard, files, terminal, system RPC
 *   view          — watch only: the host drops every input and side-effecting channel
 *   second-screen — receive a second screen only: never the main desktop
 *
 * The host decides the permission; the controller's requested mode can only lower it.
 */

export const TRUST_PERMISSIONS = Object.freeze(['full', 'view', 'second-screen'])
export const TRUST_SOURCES = Object.freeze(['account', 'code', 'lan-pairing', 'manual', 'legacy', 'receiver-pairing'])
/** Runtimes that only ever receive a second screen (P7 receivers: the browser page and the TV app). */
export const RECEIVER_ONLY_RUNTIMES = Object.freeze(['web', 'tv'])

const RANK = { 'second-screen': 0, view: 1, full: 2 }

export function normalizePermission(value, fallback = 'full') {
  const v = String(value || '').trim().toLowerCase()
  return TRUST_PERMISSIONS.includes(v) ? v : fallback
}

export function normalizeTrustSource(value, fallback = 'manual') {
  const v = String(value || '').trim().toLowerCase()
  return TRUST_SOURCES.includes(v) ? v : fallback
}

/** The lower of two permissions. */
export function minPermission(a, b) {
  const pa = normalizePermission(a)
  const pb = normalizePermission(b)
  return RANK[pa] <= RANK[pb] ? pa : pb
}

/** Permission a session mode asks for: 'control' wants full, 'view' wants view. */
export function permissionForMode(mode) {
  return String(mode || '') === 'view' ? 'view' : 'full'
}

/** Browsers and TVs are capped at second-screen (D2a, P7): a host never grants them more. */
export function capPermissionForRuntime(permission, runtime) {
  const p = normalizePermission(permission)
  return RECEIVER_ONLY_RUNTIMES.includes(String(runtime || '').toLowerCase()) ? 'second-screen' : p
}

/**
 * P7 hard rule: a P-256 key is a receiver key (browser page / TV), whatever runtime it claims, and is capped at
 * second-screen. Enforced where records are read and where they are written.
 */
export function capPermissionForKey(permission, { alg = 'ed25519', runtime = '' } = {}) {
  if (String(alg || '').toLowerCase() === 'p256') return 'second-screen'
  return capPermissionForRuntime(permission, runtime)
}

/** Session mode a granted permission allows; null when the main desktop is not allowed at all. */
export function modeForPermission(permission) {
  const p = normalizePermission(permission)
  if (p === 'full') return 'control'
  if (p === 'view') return 'view'
  return null
}

/**
 * What a view-only grant may still send the host: picking what to watch and how it streams, never input,
 * clipboard, files, terminal, apps or system changes. Allow-lists, so anything new is denied by default.
 */
const VIEW_CONTROL_TYPES = new Set([
  'request_keyframe',
  'SimpleAction.selectDisplay',
  'SimpleAction.setHostCursorCapture',
  'transport:switch_relay',
  'stream:reconfigure',
])

const VIEW_RPC_ACTIONS = new Set([
  'streamer:negotiate',
  'streamer:qos_stats',
  'system:metrics',
  'system:cursor_info',
  'system:list_display_modes',
  'system:start_native_media',
  'system:stop_native_media',
  'system:reconfigure_native_media',
])

/** Whether a data-channel control message from a session with this permission may reach the host. */
export function isControlAllowed(permission, msg) {
  const p = normalizePermission(permission)
  if (p === 'full') return true
  if (p !== 'view') return false
  const type = String(msg?.type || '')
  if (!VIEW_CONTROL_TYPES.has(type)) return false
  // Watching may change the stream, not the host's own display mode.
  if (type === 'stream:reconfigure' && msg?.switchHostDisplay) return false
  return true
}

/** Whether a channel RPC action from a session with this permission may run on the host. */
export function isRpcAllowed(permission, action) {
  const p = normalizePermission(permission)
  if (p === 'full') return true
  if (p !== 'view') return false
  return VIEW_RPC_ACTIONS.has(String(action || ''))
}
