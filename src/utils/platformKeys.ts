// Keyboard labels for the machine the UI runs on. Shortcut handlers already accept Ctrl wherever they accept Cmd,
// so only the hints differ: Windows and Linux users read "Ctrl", macOS users read the ⌘ glyph.
export const IS_MAC_UI =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')

/** Primary modifier label: ⌘ on macOS, Ctrl elsewhere. */
export const MOD_KEY = IS_MAC_UI ? '⌘' : 'Ctrl'

/** A primary-modifier shortcut as text, e.g. modShortcut('K') → "⌘K" or "Ctrl+K". */
export function modShortcut(key: string): string {
  return IS_MAC_UI ? `⌘${key}` : `Ctrl+${key}`
}
