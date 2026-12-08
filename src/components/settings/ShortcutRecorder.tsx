import React, { useEffect, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { IS_MAC_UI } from '../../utils/platformKeys'

// Modifier glyphs are macOS conventions; elsewhere show the names printed on the keys.
const MODIFIER_DISPLAY: Record<string, string> = IS_MAC_UI
  ? { meta: '⌘', cmdOrCtrl: '⌘', ctrl: '⌃', alt: '⌥', shift: '⇧' }
  : { meta: 'Win', cmdOrCtrl: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift' }

const TOKEN_DISPLAY_MAP: Record<string, string> = {
  command: MODIFIER_DISPLAY.meta,
  cmd: MODIFIER_DISPLAY.meta,
  meta: MODIFIER_DISPLAY.meta,
  super: MODIFIER_DISPLAY.meta,
  commandorcontrol: MODIFIER_DISPLAY.cmdOrCtrl,
  cmdorctrl: MODIFIER_DISPLAY.cmdOrCtrl,
  control: MODIFIER_DISPLAY.ctrl,
  ctrl: MODIFIER_DISPLAY.ctrl,
  option: MODIFIER_DISPLAY.alt,
  opt: MODIFIER_DISPLAY.alt,
  alt: MODIFIER_DISPLAY.alt,
  shift: MODIFIER_DISPLAY.shift,
  enter: '↵',
  return: '↵',
  escape: 'Esc',
  esc: 'Esc',
  space: 'Space',
  backspace: '⌫',
  delete: 'Del',
  del: 'Del',
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
}

export function formatShortcutChips(shortcut?: string): string[] {
  const raw = String(shortcut || '').trim()
  if (!raw) return []
  return raw
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((part) => TOKEN_DISPLAY_MAP[part.toLowerCase()] || (part.length === 1 ? part.toUpperCase() : part))
}

export const ShortcutKeyChip: React.FC<{ shortcut: string; className?: string }> = ({
  shortcut,
  className = '',
}) => {
  const tokens = formatShortcutChips(shortcut)
  if (tokens.length === 0) return null
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      {tokens.map((tok, idx) => (
        <kbd
          key={`${tok}-${idx}`}
          className="font-metric inline-flex min-w-[20px] items-center justify-center rounded-md border border-white/[0.14] bg-[var(--er-subtle)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--er-text)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
        >
          {tok}
        </kbd>
      ))}
    </span>
  )
}

function normalizeRecordedKey(e: KeyboardEvent): string | null {
  const code = String(e.code || '')
  if (
    code.startsWith('Meta') ||
    code.startsWith('Control') ||
    code.startsWith('Alt') ||
    code.startsWith('Shift')
  ) {
    return null
  }
  if (code.startsWith('Key') && code.length === 4) {
    return code.slice(3).toUpperCase()
  }
  if (code.startsWith('Digit') && code.length === 6) {
    return code.slice(5)
  }
  if (code === 'Space') return 'Space'
  if (code === 'Minus') return '-'
  if (code === 'Equal') return '='
  if (code === 'Enter' || code === 'NumpadEnter') return 'Enter'
  if (code === 'Tab') return 'Tab'
  if (code === 'Backspace') return 'Backspace'
  if (code === 'Delete') return 'Delete'
  if (code.startsWith('Arrow')) return code
  if (/^F\d{1,2}$/i.test(e.key)) return e.key.toUpperCase()
  if (e.key && e.key.length === 1) return e.key.toUpperCase()
  return e.key || null
}

function canonicalShortcutKey(shortcut?: string): string {
  return String(shortcut || '')
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .map((p) => {
      if (p === 'cmd' || p === 'meta' || p === 'super') return 'command'
      if (p === 'control') return 'ctrl'
      if (p === 'alt' || p === 'opt') return 'option'
      return p
    })
    .sort()
    .join('+')
}

interface ShortcutRecorderProps {
  value: string
  onChange: (next: string) => void
  defaultValue?: string
  existingShortcuts?: string[]
  placeholder?: string
  compact?: boolean
}

export const ShortcutRecorder: React.FC<ShortcutRecorderProps> = ({
  value,
  onChange,
  defaultValue,
  existingShortcuts = [],
  placeholder = '点击录制快捷键',
  compact = false,
}) => {
  const [recording, setRecording] = useState(false)
  const [conflictHint, setConflictHint] = useState('')
  const btnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!recording) return
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording(false)
        setConflictHint('')
        return
      }

      const mainKey = normalizeRecordedKey(e)
      if (!mainKey) return

      const mods: string[] = []
      if (e.ctrlKey) mods.push('Ctrl')
      if (e.altKey) mods.push('Option')
      if (e.shiftKey) mods.push('Shift')
      if (e.metaKey) mods.push('Command')

      if (mods.length === 0 && mainKey.length === 1) {
        setConflictHint(`请至少搭配一个修饰键（${[MODIFIER_DISPLAY.meta, MODIFIER_DISPLAY.ctrl, MODIFIER_DISPLAY.alt, MODIFIER_DISPLAY.shift].join(' / ')}）`)
        return
      }

      const next = [...mods, mainKey].join(' + ')
      const candKey = canonicalShortcutKey(next)
      const selfKey = canonicalShortcutKey(value)
      const dup = existingShortcuts.some(
        (sc) => sc && canonicalShortcutKey(sc) === candKey && canonicalShortcutKey(sc) !== selfKey
      )
      setConflictHint(dup ? `与现有快捷键「${next}」冲突，请留意区分` : '')
      onChange(next)
      setRecording(false)
    }

    const onBlur = () => setRecording(false)
    const onDocDown = (ev: MouseEvent) => {
      if (btnRef.current && !btnRef.current.contains(ev.target as Node)) {
        setRecording(false)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('mousedown', onDocDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('mousedown', onDocDown)
    }
  }, [existingShortcuts, onChange, recording, value])

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        <button
          ref={btnRef}
          type="button"
          onClick={() => {
            setConflictHint('')
            setRecording((r) => !r)
          }}
          className={`flex items-center justify-center gap-1.5 rounded-xl border px-2.5 transition ${
            compact ? 'min-w-[168px] py-1.5' : 'min-w-[208px] py-1.5'
          } ${
            recording
              ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] text-[var(--er-accent)] shadow-[var(--er-shadow-focus)]'
              : 'border-[var(--er-border)] bg-[var(--er-bg)] text-[var(--er-text)] hover:border-[var(--er-border-strong)]'
          }`}
        >
          {recording ? (
            <span className="animate-pulse text-[11px] font-medium text-[var(--er-accent)]">
              请按下组合键（Esc 取消）...
            </span>
          ) : value ? (
            <ShortcutKeyChip shortcut={value} />
          ) : (
            <span className="text-[11px] text-[var(--er-text-3)]">{placeholder}</span>
          )}
        </button>

        {defaultValue && value !== defaultValue && (
          <button
            type="button"
            onClick={() => {
              setConflictHint('')
              onChange(defaultValue)
            }}
            title={`恢复默认 (${defaultValue})`}
            className="flex h-7 items-center gap-1 rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 text-[11px] text-[var(--er-text-2)] transition hover:border-[var(--er-border-strong)] hover:text-[var(--er-text)]"
          >
            <RotateCcw className="h-3 w-3" />
            <span>恢复默认</span>
          </button>
        )}
      </div>
      {conflictHint && <span className="text-[10px] text-[var(--er-warn)]">{conflictHint}</span>}
    </div>
  )
}
