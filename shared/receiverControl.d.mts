export type ControlMode = 'control' | 'view'
export type ControlButton = 'left' | 'right' | 'middle' | 'back' | 'forward'
export type ControlModifier = 'shift' | 'ctrl' | 'alt' | 'meta'

export type ControlEvent =
  | { t: 'm'; x: number; y: number }
  | { t: 'b'; b: ControlButton; d: 0 | 1; x: number; y: number; c?: number }
  | { t: 'w'; dx: number; dy: number }
  | { t: 'k'; code: string; d: 0 | 1; mods: ControlModifier[] }
  | { t: 'r' }

export interface ControlInputState {
  buttons: Set<string>
  keys: Set<string>
  x: number
  y: number
}

export type HelperCommand = { type: string; [k: string]: unknown }

export const CONTROL_MODES: readonly ControlMode[]
export const CONTROL_MAX_EVENTS: number
export const CONTROL_BUTTONS: readonly ControlButton[]
export const CONTROL_MODIFIERS: readonly ControlModifier[]

export function normalizeControlMode(mode: unknown, fallback?: ControlMode | ''): ControlMode | ''
export function minControlMode(a: unknown, b: unknown): ControlMode | ''
export function isDomKeyCode(code: unknown): boolean
export function sanitizeControlEvents(ev: unknown): ControlEvent[]
export function createControlInputState(): ControlInputState
export function releaseAllCommands(state: ControlInputState, opts?: { displayId?: number }): HelperCommand[]
export function translateControlEvents(
  ev: unknown,
  state: ControlInputState,
  opts?: { displayId?: number; swapCtrlCmd?: boolean }
): HelperCommand[]
export function sanitizeSecondScreenInput(payload: unknown, opts?: { allowKeyboard?: boolean }): HelperCommand | null
