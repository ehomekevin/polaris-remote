/**
 * TV remote (networking.md D4b): a paired TV that the computer allowed to control it sends compact mouse and
 * keyboard events over its own sealed channel (/tv-remote-ws, server/modules/tvRemoteHub.mjs); this module is the only
 * place they become input-helper commands.
 *
 * TV → host, inside a type-2 record:
 *   {type:'tv_remote:input', sid, seq, ev:[…]}
 *     {t:'m', x, y}                     pointer at (x, y), normalised to the streamed screen, 0..1
 *     {t:'b', b, d, x, y, c?}           button b ('left'|'right'|'middle'|'back'|'forward') down (d=1) / up (d=0)
 *     {t:'w', dx, dy}                   wheel, in pixels
 *     {t:'k', code, d, mods?}           key by DOM code ('KeyA', 'Enter', …), mods ⊂ ['shift','ctrl','alt','meta']
 *     {t:'r'}                           release every pressed button and key
 *
 * The translator copies fields one by one and emits only mouse_move / mouse_down / mouse_up / mouse_wheel /
 * key_event / release_all_mouse. It keeps the pressed buttons and keys so a drop or stop can release them.
 *
 * sanitizeSecondScreenInput is the allowlist for the older second-screen input path (second_screen:input): it used to
 * pass the receiver's payload to the helper unchanged.
 */

export const CONTROL_MODES = Object.freeze(['control', 'view'])
export const CONTROL_MAX_EVENTS = 32
export const CONTROL_BUTTONS = Object.freeze(['left', 'right', 'middle', 'back', 'forward'])
export const CONTROL_MODIFIERS = Object.freeze(['shift', 'ctrl', 'alt', 'meta'])
const WHEEL_LIMIT = 2400
const DOM_CODE_RE = /^[A-Z][A-Za-z0-9]{1,23}$/

export function normalizeControlMode(mode, fallback = '') {
  return CONTROL_MODES.includes(mode) ? mode : fallback
}

/** The weaker of two modes ('view' < 'control'); '' if either is missing. */
export function minControlMode(a, b) {
  const x = normalizeControlMode(a)
  const y = normalizeControlMode(b)
  if (!x || !y) return ''
  return x === 'control' && y === 'control' ? 'control' : 'view'
}

export function isDomKeyCode(code) {
  return typeof code === 'string' && DOM_CODE_RE.test(code)
}

function unit(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.min(1, Math.max(0, Math.round(n * 10000) / 10000))
}

function wheel(v) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return 0
  return Math.min(WHEEL_LIMIT, Math.max(-WHEEL_LIMIT, n))
}

function mods(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const m of list) if (CONTROL_MODIFIERS.includes(m) && !out.includes(m)) out.push(m)
  return out
}

/** Keeps the well-formed events (at most CONTROL_MAX_EVENTS); everything else is dropped. */
export function sanitizeControlEvents(ev) {
  if (!Array.isArray(ev)) return []
  const out = []
  for (const e of ev.slice(0, CONTROL_MAX_EVENTS)) {
    if (!e || typeof e !== 'object') continue
    if (e.t === 'm') {
      const x = unit(e.x)
      const y = unit(e.y)
      if (x !== null && y !== null) out.push({ t: 'm', x, y })
    } else if (e.t === 'b') {
      const x = unit(e.x)
      const y = unit(e.y)
      if (!CONTROL_BUTTONS.includes(e.b) || x === null || y === null || (e.d !== 0 && e.d !== 1)) continue
      const c = Math.round(Number(e.c))
      out.push({ t: 'b', b: e.b, d: e.d, x, y, ...(c >= 1 && c <= 3 ? { c } : {}) })
    } else if (e.t === 'w') {
      const dx = wheel(e.dx)
      const dy = wheel(e.dy)
      if (dx || dy) out.push({ t: 'w', dx, dy })
    } else if (e.t === 'k') {
      if (!isDomKeyCode(e.code) || (e.d !== 0 && e.d !== 1)) continue
      out.push({ t: 'k', code: e.code, d: e.d, mods: mods(e.mods) })
    } else if (e.t === 'r') {
      out.push({ t: 'r' })
    }
  }
  return out
}

export function createControlInputState() {
  return { buttons: new Set(), keys: new Set(), x: 0.5, y: 0.5 }
}

const CTRL_TO_META = { ControlLeft: 'MetaLeft', ControlRight: 'MetaRight' }

function swapMods(list, swap) {
  if (!swap) return list
  return list.map((m) => (m === 'ctrl' ? 'meta' : m))
}

/**
 * TV toolbar shortcuts (macOS): the TV system eats some of these key combos, so the toolbar sends them by name. Only
 * names in this table exist; each becomes a fixed press-and-release of DOM codes, never Ctrl→Cmd swapped.
 */
export const TV_HOTKEYS = Object.freeze({
  'app-switcher': ['MetaLeft', 'Tab'],
  'mission-control': ['ControlLeft', 'ArrowUp'],
  spotlight: ['MetaLeft', 'Space'],
  'input-source': ['ControlLeft', 'Space'],
  screenshot: ['ShiftLeft', 'MetaLeft', 'Digit4'],
  'force-quit': ['AltLeft', 'MetaLeft', 'Escape'],
})

export const TV_QUALITIES = Object.freeze(['auto', '4k', '1080p'])

const MOD_OF = { MetaLeft: 'meta', ControlLeft: 'ctrl', ShiftLeft: 'shift', AltLeft: 'alt' }

/** Helper commands for one named shortcut: keys down in order, then up in reverse. [] for an unknown name. */
export function hotkeyCommands(name) {
  const codes = Object.prototype.hasOwnProperty.call(TV_HOTKEYS, name) ? TV_HOTKEYS[name] : null
  if (!codes) return []
  const cmds = []
  const held = []
  for (const code of codes) {
    cmds.push({ type: 'key_event', code, action: 'down', modifiers: [...held] })
    if (MOD_OF[code]) held.push(MOD_OF[code])
  }
  for (const code of [...codes].reverse()) {
    if (MOD_OF[code]) held.splice(held.lastIndexOf(MOD_OF[code]), 1)
    cmds.push({ type: 'key_event', code, action: 'up', modifiers: [...held] })
  }
  return cmds
}

/** A tv_remote:configure body reduced to known fields: {quality?, fps?, display?, swapCtrlCmd?} or null. */
export function sanitizeTvConfigure(msg) {
  if (!msg || typeof msg !== 'object') return null
  const out = {}
  if (TV_QUALITIES.includes(msg.quality)) out.quality = msg.quality
  if (msg.fps === 30 || msg.fps === 60) out.fps = msg.fps
  if (msg.display === 'next') out.display = 'next'
  else if (Number.isInteger(msg.display) && msg.display >= 0 && msg.display < 16) out.display = msg.display
  if (typeof msg.swapCtrlCmd === 'boolean') out.swapCtrlCmd = msg.swapCtrlCmd
  return Object.keys(out).length ? out : null
}

/** Commands that lift everything the state says is pressed. */
export function releaseAllCommands(state, { displayId = 0 } = {}) {
  const cmds = []
  for (const code of state.keys) cmds.push({ type: 'key_event', code, action: 'up', modifiers: [] })
  for (const b of state.buttons) cmds.push({ type: 'mouse_up', button: b, nx: state.x, ny: state.y, displayId })
  cmds.push({ type: 'release_all_mouse', displayId })
  state.keys.clear()
  state.buttons.clear()
  return cmds
}

/**
 * Turns sanitized events into helper commands for one display. swapCtrlCmd sends Ctrl as Cmd (a TV keyboard has no
 * usable Win key: the system takes it).
 */
export function translateControlEvents(ev, state, { displayId = 0, swapCtrlCmd = false } = {}) {
  const cmds = []
  for (const e of sanitizeControlEvents(ev)) {
    if (e.t === 'm') {
      state.x = e.x
      state.y = e.y
      const dragging = ['left', 'right', 'middle', 'back', 'forward'].find((b) => state.buttons.has(b)) || ''
      cmds.push({ type: 'mouse_move', nx: e.x, ny: e.y, displayId, ...(dragging ? { dragging } : {}) })
    } else if (e.t === 'b') {
      state.x = e.x
      state.y = e.y
      if (e.d) state.buttons.add(e.b)
      else if (!state.buttons.delete(e.b)) continue
      cmds.push({
        type: e.d ? 'mouse_down' : 'mouse_up',
        button: e.b,
        nx: e.x,
        ny: e.y,
        displayId,
        ...(e.c ? { clickCount: e.c } : {}),
      })
    } else if (e.t === 'w') {
      cmds.push({ type: 'mouse_wheel', dx: e.dx, dy: e.dy, nx: state.x, ny: state.y, displayId })
    } else if (e.t === 'k') {
      const code = swapCtrlCmd && CTRL_TO_META[e.code] ? CTRL_TO_META[e.code] : e.code
      if (e.d) state.keys.add(code)
      else if (!state.keys.delete(code)) continue
      cmds.push({ type: 'key_event', code, action: e.d ? 'down' : 'up', modifiers: swapMods(e.mods, swapCtrlCmd) })
    } else if (e.t === 'r') {
      cmds.push(...releaseAllCommands(state, { displayId }))
    }
  }
  return cmds
}

// ---- second_screen:input allowlist ----
// A second-screen connection is a display only: the hubs and the host drop second_screen:input for every receiver, so
// nothing on the host calls this allowlist now. It stays as the description of what that message could carry.

const MOUSE_INPUT = new Set(['mouse_move', 'mouse_move_relative', 'mouse_down', 'mouse_up', 'mouse_wheel'])
const KEYBOARD_INPUT = new Set(['key_event', 'text_input'])

/**
 * The commands a second-screen receiver may send, with only their own fields. Keyboard and text are for receivers
 * on the encrypted (v2) channel; a legacy plaintext receiver gets mouse only. Returns null for anything else.
 */
export function sanitizeSecondScreenInput(payload, { allowKeyboard = false } = {}) {
  if (!payload || typeof payload !== 'object') return null
  const type = payload.type
  if (!MOUSE_INPUT.has(type) && !(allowKeyboard && KEYBOARD_INPUT.has(type))) return null
  const out = { type }
  const num = (k, lo, hi) => {
    const n = Number(payload[k])
    if (Number.isFinite(n)) out[k] = Math.min(hi, Math.max(lo, n))
  }
  if (type === 'mouse_move' || type === 'mouse_down' || type === 'mouse_up') {
    num('nx', 0, 1)
    num('ny', 0, 1)
    if (payload.useCurrentPos === true) out.useCurrentPos = true
  }
  if (type === 'mouse_down' || type === 'mouse_up') {
    if (!CONTROL_BUTTONS.includes(payload.button || 'left')) return null
    out.button = payload.button || 'left'
    if (payload.clickCount !== undefined) num('clickCount', 1, 3)
  }
  if (type === 'mouse_move' && CONTROL_BUTTONS.includes(payload.dragging)) out.dragging = payload.dragging
  if (type === 'mouse_move_relative' || type === 'mouse_wheel') {
    num('dx', -WHEEL_LIMIT, WHEEL_LIMIT)
    num('dy', -WHEEL_LIMIT, WHEEL_LIMIT)
    if (type === 'mouse_wheel') {
      num('nx', 0, 1)
      num('ny', 0, 1)
    }
  }
  if (type === 'key_event') {
    if (!isDomKeyCode(payload.code)) return null
    out.code = payload.code
    out.action = payload.action === 'up' ? 'up' : 'down'
    out.modifiers = mods(payload.modifiers)
  }
  if (type === 'text_input') {
    const text = typeof payload.text === 'string' ? payload.text.slice(0, 256) : ''
    if (!text) return null
    out.text = text
  }
  return out
}
