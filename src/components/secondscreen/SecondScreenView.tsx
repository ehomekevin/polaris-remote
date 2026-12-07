import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, Monitor, ShieldAlert, Tv } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { SlidingSegmented } from '../common/SlidingControls'
import { generateQrMatrix } from '../../utils/qrCode'
import { SecondScreenReceiversPanel, receiverProtectionLabel } from './SecondScreenReceiversPanel'
import type { SecondScreenScaleMode } from '../../types/remote'

const LEGACY_HINT_KEY = 'er.secondScreen.legacyUpgradeHintShown'

interface FixedPreset {
  id: string
  label: string
  width: number
  height: number
  hiDPI: boolean
  /** Short spec shown on the picker button. */
  short: string
  /** Full spec shown in the menu. */
  spec: string
}

/** Fixed resolutions. "Follow the receiver" is not a preset: its size only exists once a receiver reports its screen. */
const FIXED_PRESETS: FixedPreset[] = [
  { id: '4k-hidpi', label: '4K 默认', width: 1920, height: 1080, hiDPI: true, short: '看起来像 1920×1080', spec: '看起来像 1920×1080 · HiDPI' },
  { id: '4k-2k-hidpi', label: '4K 更多空间', width: 2560, height: 1440, hiDPI: true, short: '看起来像 2560×1440', spec: '看起来像 2560×1440 · HiDPI' },
  { id: '4k-large-hidpi', label: '4K 较大文字', width: 1280, height: 720, hiDPI: true, short: '看起来像 1280×720', spec: '看起来像 1280×720 · HiDPI' },
  { id: '4k-native', label: '4K 原生', width: 3840, height: 2160, hiDPI: false, short: '3840×2160 · 1:1', spec: '3840×2160 · 1:1' },
  { id: 'fhd', label: '1080P', width: 1920, height: 1080, hiDPI: false, short: '1920×1080', spec: '1920×1080 · 低负载' },
]

/** Seed size handed to the native layer in "follow the receiver" mode; the display is resized once a receiver joins. */
const AUTO_SEED = { width: 1920, height: 1080 }

const SCALE_OPTIONS: Array<{ value: SecondScreenScaleMode; label: string; glyph: number }> = [
  { value: 'large', label: '较大', glyph: 14 },
  { value: 'balanced', label: '默认', glyph: 12 },
  { value: 'compact', label: '更多空间', glyph: 10 },
]

type Phase = 'off' | 'connecting' | 'waiting' | 'connected'

const QrCode: React.FC<{ url: string; size?: number }> = ({ url, size = 132 }) => {
  const matrix = useMemo(() => generateQrMatrix(url), [url])
  if (!matrix) return null
  return (
    <div className="shrink-0 rounded-[14px] bg-white p-2.5 shadow-[var(--er-recess-shadow)]">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${matrix.length} ${matrix.length}`}
        shapeRendering="crispEdges"
        aria-label="无线副屏接入二维码"
      >
        <rect width="100%" height="100%" fill="#FFFFFF" />
        {matrix.map((row, r) =>
          row.map((dark, c) => (dark ? <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#0F172A" /> : null))
        )}
      </svg>
    </div>
  )
}

const Steps: React.FC<{ current: 1 | 2 | 3 }> = ({ current }) => {
  const items = ['开启', '配对', current === 3 ? '使用中' : '使用']
  return (
    <div className="mb-5 flex items-center gap-1.5">
      {items.map((label, i) => {
        const n = i + 1
        const done = n < current
        const cur = n === current
        return (
          <React.Fragment key={label}>
            {i > 0 && <span className="h-[1.5px] w-5 rounded bg-[var(--er-border-strong)]" />}
            <span
              className={`flex items-center gap-1.5 text-[12px] font-semibold ${
                cur ? 'text-[var(--er-text)]' : done ? 'text-[var(--er-text-2)]' : 'text-[var(--er-text-3)]'
              }`}
            >
              <span
                className={`font-display flex h-5 w-5 items-center justify-center rounded-full text-[11px] ${
                  cur
                    ? 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)]'
                    : done
                      ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                      : 'bg-[var(--er-subtle)] text-[var(--er-text-3)]'
                }`}
              >
                {done ? <Check className="h-3 w-3" /> : n}
              </span>
              {label}
            </span>
          </React.Fragment>
        )
      })}
    </div>
  )
}

const SettingRow: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <div className="flex min-h-[52px] items-center justify-between gap-4 px-3.5 py-2.5 [&+&]:border-t [&+&]:border-[var(--er-border)]">
    <div className="min-w-0">
      <div className="text-[13px] font-semibold text-[var(--er-text)]">{label}</div>
      {hint && <div className="mt-0.5 text-[11.5px] text-[var(--er-text-3)]">{hint}</div>}
    </div>
    <div className="shrink-0">{children}</div>
  </div>
)

const PresetPicker: React.FC<{ value: string; onChange: (id: string) => void }> = ({ value, onChange }) => {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const current = FIXED_PRESETS.find((p) => p.id === value) ?? FIXED_PRESETS[0]
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-8 items-center gap-2.5 rounded-[9px] bg-[var(--er-surface)] pl-3 pr-2 shadow-[0_1px_2px_rgba(15,23,42,0.08),0_0_0_0.5px_var(--er-border-strong)]"
      >
        <span className="text-[12.5px] font-semibold text-[var(--er-text)]">{current.label}</span>
        <span className="font-metric text-[11px] text-[var(--er-text-3)]">{current.short}</span>
        <ChevronDown className="h-3.5 w-3.5 text-[var(--er-text-2)]" />
      </button>
      {open && (
        <div
          role="listbox"
          className="absolute right-0 top-[38px] z-20 w-[290px] rounded-xl bg-[var(--er-surface)] p-1.5 shadow-[var(--er-popover-shadow)]"
        >
          {FIXED_PRESETS.map((p) => {
            const active = p.id === current.id
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  onChange(p.id)
                  setOpen(false)
                }}
                className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition ${
                  active ? 'bg-[var(--er-accent-tint)]' : 'hover:bg-[var(--er-subtle)]'
                }`}
              >
                <span className={`text-[12.5px] font-semibold ${active ? 'text-[var(--er-accent)]' : 'text-[var(--er-text)]'}`}>
                  {p.label}
                </span>
                <span className="font-metric text-[11px] text-[var(--er-text-3)]">{p.spec}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

const SpecChip: React.FC<{ k?: string; children: React.ReactNode }> = ({ k, children }) => (
  <span className="font-metric inline-flex h-6 items-center gap-1.5 rounded-[7px] bg-[var(--er-subtle)] px-2.5 text-[11px] text-[var(--er-text-2)]">
    {k && <span className="text-[var(--er-text-3)]">{k}</span>}
    {children}
  </span>
)

export const SecondScreenView: React.FC = () => {
  const {
    secondScreen,
    accessibilityTrusted,
    setSecondScreen,
    startWirelessSecondScreen,
    stopWirelessSecondScreen,
    setSecondScreenScaleMode,
    pushToast,
  } = useApp()

  // Draft settings: applied when the screen is (re)started. While it runs they mirror what it was started with.
  const [resMode, setResMode] = useState<'auto' | 'manual'>(secondScreen.resolutionMode === 'manual' ? 'manual' : 'auto')
  const [presetId, setPresetId] = useState(FIXED_PRESETS[0].id)
  const [hiDPI, setHiDPI] = useState(secondScreen.active ? secondScreen.hiDPI !== false : true)
  const [codec, setCodec] = useState<'jpeg' | 'h264'>(secondScreen.active && secondScreen.codec ? secondScreen.codec : 'h264')
  const [dirty, setDirty] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const [copied, setCopied] = useState(false)

  // P7: a pre-P7 receiver streams in plaintext. Tell the user once to upgrade the TV app.
  const legacyConnected = Boolean(secondScreen.clientConnected && secondScreen.receiverSecurity?.legacy)
  useEffect(() => {
    if (!legacyConnected) return
    try {
      if (localStorage.getItem(LEGACY_HINT_KEY)) return
      localStorage.setItem(LEGACY_HINT_KEY, '1')
    } catch {
      /* storage unavailable: still show the hint this once */
    }
    pushToast('warning', '已接入旧版接收端，画面未加密。请把电视上的副屏应用升级到最新版本。')
  }, [legacyConnected, pushToast])

  // `connecting` is also set while a joined receiver's display is being created; only before the session exists is
  // it the "opening" phase.
  const phase: Phase = !secondScreen.active
    ? secondScreen.connecting
      ? 'connecting'
      : 'off'
    : secondScreen.clientConnected
        ? 'connected'
        : 'waiting'
  const isOn = phase === 'waiting' || phase === 'connected'
  /** The virtual display exists only after a receiver joins; a fresh session shows the QR code alone. */
  const displayReady = Boolean(secondScreen.displayAttached)

  useEffect(() => {
    if (phase !== 'connected') setShowQr(false)
  }, [phase])

  const preset = FIXED_PRESETS.find((p) => p.id === presetId) ?? FIXED_PRESETS[0]
  const startOpts = () => {
    const base = resMode === 'manual' ? preset : AUTO_SEED
    return {
      width: base.width,
      height: base.height,
      fps: secondScreen.frameRate,
      hiDPI,
      codec,
      resolutionMode: resMode,
    }
  }

  const start = () => {
    if (secondScreen.connecting) return
    setDirty(false)
    void startWirelessSecondScreen(startOpts())
  }
  const stop = () => {
    setDirty(false)
    void stopWirelessSecondScreen()
  }
  const apply = async () => {
    setDirty(false)
    await stopWirelessSecondScreen()
    await startWirelessSecondScreen(startOpts())
  }
  /** Record a draft change; only a running screen needs an explicit apply. */
  const touch = () => {
    if (secondScreen.active) setDirty(true)
  }

  // Real numbers only: the virtual display's actual mode once it exists, and what the receiver reported once it joins.
  const vdW = secondScreen.width || 0
  const vdH = secondScreen.height || 0
  const pxW = secondScreen.pixelWidth || 0
  const pxH = secondScreen.pixelHeight || 0
  const rd = secondScreen.receiverDevice
  const receiverName =
    secondScreen.receiverSecurity?.name || rd?.label || (secondScreen.receiverSecurity?.runtime === 'tv' ? '电视' : '接收端')
  const displayNo = secondScreen.virtualDisplayId ? ` #${secondScreen.virtualDisplayId}` : ''
  const portrait = secondScreen.direction === 'portrait'
  const security = secondScreen.receiverSecurity

  const status = {
    off: { text: '未开启', dot: 'bg-[var(--er-text-3)]' },
    connecting: { text: '正在开启…', dot: 'bg-[var(--er-warn)] animate-pulse' },
    waiting: { text: '等待接入', dot: 'bg-[var(--er-warn)] animate-pulse' },
    connected: { text: '已连接', dot: 'bg-[var(--er-online)]' },
  }[phase]

  const vdFrame = (
    <div className="flex flex-col items-center">
      <div
        className={`er-ss-vd ${portrait ? 'portrait' : ''} ${
          phase === 'connected' ? 'live' : isOn ? 'waiting' : 'off'
        }`}
      >
        {phase === 'connected' ? (
          <div className="er-ss-wall">
            <span className="er-ss-win" />
          </div>
        ) : isOn ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 rounded-md bg-[var(--er-subtle)] text-[11px] text-[var(--er-text-2)]">
            <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--er-warn)]" />
            等待接收端
            <span className="text-[10.5px] text-[var(--er-text-3)]">接入后才创建</span>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-1.5 text-[11.5px] text-[var(--er-text-3)]">
            <span className="flex h-[26px] w-[26px] items-center justify-center rounded-full border-[1.5px] border-dashed border-[var(--er-border-strong)] text-[15px]">
              +
            </span>
            {phase === 'connecting' ? '正在开启…' : '接入后出现'}
          </div>
        )}
      </div>
      <div className="h-[26px]" />
      <div className="mt-2.5 text-center">
        <div className="text-[12.5px] font-semibold text-[var(--er-text)]">
          {phase === 'connected' ? receiverName : `副屏${isOn ? displayNo : ''}`}
        </div>
        <div className="text-[11px] text-[var(--er-text-3)]">
          {phase === 'connected' ? (displayReady ? `副屏${displayNo} · 已连接` : '正在创建虚拟显示器…') : isOn ? '等待接入' : phase === 'connecting' ? '正在开启' : '未开启'}
        </div>
      </div>
    </div>
  )

  const macBlock = (
    <div className="flex flex-col items-center">
      <div className="er-ss-mac">
        <div className="er-ss-wall">
          <span className="er-ss-menubar" />
          <span className="er-ss-win main" />
          <span className="er-ss-dock" />
        </div>
      </div>
      <div className="er-ss-neck" />
      <div className="er-ss-foot" />
      <div className="mt-2.5 text-center">
        <div className="text-[12.5px] font-semibold text-[var(--er-text)]">本机</div>
        <div className="text-[11px] text-[var(--er-text-3)]">主显示器</div>
      </div>
    </div>
  )

  const copyUrl = () => {
    navigator.clipboard?.writeText(secondScreen.lanUrl || '')
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
    pushToast('success', '已复制无线副屏接入地址')
  }

  const qrPanel = secondScreen.lanUrl ? (
    <>
      <div className="flex items-center gap-5">
        <QrCode url={secondScreen.lanUrl} />
        <div className="min-w-0">
          <div className="font-display text-[17px] font-bold text-[var(--er-text)]">用相机扫码接入</div>
          <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--er-text-2)]">
            手机、平板直接在浏览器打开，无需安装。首次接入时，两边会显示同一个 6 位配对码。
          </p>
        </div>
      </div>
      <div className="mt-3.5 flex h-[34px] items-center gap-2 rounded-[10px] bg-[var(--er-subtle)] pl-3 pr-1 shadow-[var(--er-recess-shadow)]">
        <code className="font-metric min-w-0 flex-1 truncate text-[11.5px] text-[var(--er-text-2)]">{secondScreen.lanUrl}</code>
        <button
          type="button"
          onClick={copyUrl}
          className="inline-flex h-[26px] items-center gap-1 rounded-[7px] bg-[var(--er-surface)] px-2.5 text-[11.5px] font-semibold text-[var(--er-text)] shadow-[0_0_0_0.5px_var(--er-border-strong)]"
        >
          {copied ? <Check className="h-3 w-3 text-[var(--er-online)]" /> : <Copy className="h-3 w-3" />}
          {copied ? '已复制' : '复制链接'}
        </button>
      </div>
      <div className="mt-3.5 rounded-[10px] bg-[var(--er-accent-tint)] px-3 py-2.5 text-[12px] leading-relaxed text-[var(--er-accent)]">
        电视：在电视上打开 Polaris TV，或在下方「接收端」里直接点「连接」。
      </div>
    </>
  ) : (
    <p className="text-[12.5px] text-[var(--er-text-3)]">接入地址暂不可用。</p>
  )

  let panel: React.ReactNode
  if (phase === 'off' || phase === 'connecting') {
    panel = (
      <>
        <Steps current={1} />
        <div className="font-display text-[19px] font-bold leading-snug tracking-[-0.01em] text-[var(--er-text)]">
          多一块屏幕，
          <br />
          不用一根线
        </div>
        <p className="mt-2 max-w-[360px] text-[13px] leading-relaxed text-[var(--er-text-2)]">
          用手机或平板扫码，或者在电视上打开 Polaris TV。接入后 macOS 会多出一块显示器，当作扩展屏使用。
        </p>
        <button
          type="button"
          onClick={start}
          disabled={phase === 'connecting'}
          className="font-display mt-auto inline-flex h-10 items-center gap-2 self-start rounded-full bg-[var(--er-cta-bg)] px-5 text-[13.5px] font-semibold text-[var(--er-cta-text)] shadow-[0_6px_16px_-6px_rgba(17,24,39,0.5)] transition hover:-translate-y-px disabled:opacity-60"
        >
          {phase === 'connecting' ? '正在生成二维码…' : '开启无线副屏'}
          {phase !== 'connecting' && <span className="opacity-60">→</span>}
        </button>
        <div className="mt-3 text-[12px] text-[var(--er-text-3)]">开启后先生成二维码，接收端接入后才创建虚拟显示器；全部断开或关闭副屏即移除。</div>
      </>
    )
  } else if (phase === 'waiting' || showQr) {
    panel = (
      <>
        <Steps current={2} />
        {qrPanel}
        {showQr && (
          <button
            type="button"
            onClick={() => setShowQr(false)}
            className="mt-auto self-start pt-4 text-[12px] font-semibold text-[var(--er-text-2)] hover:text-[var(--er-text)]"
          >
            收起二维码
          </button>
        )}
      </>
    )
  } else {
    panel = (
      <>
        <Steps current={3} />
        <div className="flex items-center gap-3.5 rounded-[14px] bg-[var(--er-subtle)] p-3.5">
          <div className="flex h-[42px] w-[42px] items-center justify-center rounded-xl bg-[var(--er-surface)] text-[var(--er-text-2)] shadow-[0_0_0_0.5px_var(--er-border)]">
            {security?.runtime === 'tv' ? <Tv className="h-5 w-5" /> : <Monitor className="h-5 w-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] font-semibold text-[var(--er-text)]">{receiverName}</div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {security ? (
                security.legacy ? (
                  <span className="inline-flex h-5 items-center gap-1 rounded-md bg-[var(--er-warn-tint)] px-1.5 text-[11px] font-semibold text-[var(--er-warn)]">
                    <ShieldAlert className="h-3 w-3" /> 旧版接收端 · 未加密
                  </span>
                ) : (
                  <span className="inline-flex h-5 items-center gap-1 rounded-md bg-[var(--er-online-tint)] px-1.5 text-[11px] font-semibold text-[var(--er-online)]">
                    ● 已加密
                  </span>
                )
              ) : null}
              {security && !security.legacy && security.keyProtection ? (
                <span className="inline-flex h-5 items-center rounded-md bg-[var(--er-surface)] px-1.5 text-[11px] font-semibold text-[var(--er-text-2)] shadow-[0_0_0_0.5px_var(--er-border)]">
                  {receiverProtectionLabel(security.runtime, security.keyProtection)}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2">
          {[
            { k: '刷新率', v: `${secondScreen.frameRate} Hz`, mono: true },
            { k: '编码', v: (secondScreen.codec || codec) === 'h264' ? 'H.264' : 'JPEG', mono: false },
            { k: '已发送', v: `${(secondScreen.framesSent || 0).toLocaleString()} 帧`, mono: true },
          ].map((s) => (
            <div key={s.k} className="rounded-xl px-3 py-2.5 shadow-[0_0_0_0.5px_var(--er-border)]">
              <div className="text-[11px] text-[var(--er-text-3)]">{s.k}</div>
              <div className={`mt-0.5 text-[16px] font-bold text-[var(--er-text)] ${s.mono ? 'font-metric' : 'font-display'}`}>{s.v}</div>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setShowQr(true)}
          className="mt-auto self-start pt-4 text-[12px] font-semibold text-[var(--er-text-2)] hover:text-[var(--er-text)]"
        >
          显示二维码，接入其他设备
        </button>
      </>
    )
  }

  const scaleMode = secondScreen.scaleMode || 'balanced'

  return (
    <div className="h-full overflow-y-auto bg-[var(--er-bg)] px-7 py-6 xl:px-10 xl:py-8">
      <div className="er-page-shell flex flex-col">
        {/* Header */}
        <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="er-t-page text-[var(--er-text)]">无线副屏</h1>
            <p className="mt-1 text-[13px] xl:text-[13.5px] text-[var(--er-text-2)]">
              把手机、平板或电视变成这台 Mac 的扩展屏，画面端到端加密。
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            {isOn && (
              <button
                type="button"
                onClick={stop}
                className="h-8 rounded-full bg-[var(--er-surface)] px-3.5 text-[12.5px] font-semibold text-[var(--er-text-2)] shadow-[var(--er-card-shadow)] hover:text-[var(--er-text)]"
              >
                关闭副屏
              </button>
            )}
            <div
              className="inline-flex h-8 items-center gap-2 rounded-full bg-[var(--er-surface)] pl-3 pr-3.5 text-[12.5px] font-semibold text-[var(--er-text)] shadow-[var(--er-card-shadow)]"
              role="status"
            >
              <span className={`h-2 w-2 rounded-full ${status.dot}`} />
              {status.text}
            </div>
          </div>
        </div>

        {accessibilityTrusted === false && (
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--er-warn)]/30 bg-[var(--er-warn-tint)] px-4 py-2.5 text-[12px] text-[var(--er-warn)]">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>本机尚未开启「辅助功能」权限，触控点击和拖拽会被 macOS 拦截（只能看画面）</span>
            </div>
            {window.easyRemoteNative?.openAccessibilitySettings && (
              <button
                onClick={() => window.easyRemoteNative?.openAccessibilitySettings()}
                className="rounded-full bg-[var(--er-warn)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-90"
              >
                去开启辅助功能
              </button>
            )}
          </div>
        )}

        {secondScreen.lastError && (
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--er-danger)]/30 bg-[var(--er-danger-tint)] px-4 py-2.5 text-[12px] text-[var(--er-danger)]">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>{secondScreen.lastError}</span>
            </div>
            {window.easyRemoteNative?.openScreenRecordingSettings && (
              <button
                onClick={() => window.easyRemoteNative?.openScreenRecordingSettings()}
                className="rounded-full bg-[var(--er-danger)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-90"
              >
                去开启屏幕录制
              </button>
            )}
          </div>
        )}

        {/* Hero: arrangement + connection flow */}
        <section className="er-card grid min-h-[340px] grid-cols-1 overflow-hidden !rounded-[20px] lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <div className="er-ss-stage flex flex-col border-b border-[var(--er-border)] px-7 pb-5 pt-6 lg:border-b-0 lg:border-r">
            <div className="font-display text-[10.5px] font-bold tracking-[0.12em] text-[var(--er-text-3)]">显示器排列</div>
            <div
              className={`flex flex-1 items-end justify-center gap-6 pb-2 pt-4 ${
                secondScreen.position === 'left' ? 'flex-row-reverse' : ''
              }`}
            >
              {macBlock}
              {vdFrame}
            </div>
            <div className="mt-3 flex min-h-6 flex-wrap items-center justify-center gap-1.5">
              {isOn && vdW > 0 && vdH > 0 ? (
                <>
                  {phase === 'connected' && rd && rd.physWidth > 0 && rd.physHeight > 0 && (
                    <>
                      <span className="px-0.5 text-[11px] text-[var(--er-text-3)]">接收端上报</span>
                      <SpecChip>
                        {rd.physWidth}×{rd.physHeight} @{Math.round(rd.dpr * 10) / 10}x
                      </SpecChip>
                    </>
                  )}
                  <span className="ml-1 px-0.5 text-[11px] text-[var(--er-text-3)]">虚拟屏实际模式</span>
                  {pxW > vdW ? (
                    <>
                      <SpecChip k="看起来像">
                        {vdW}×{vdH}
                      </SpecChip>
                      <SpecChip k="像素">
                        {pxW}×{pxH}
                      </SpecChip>
                    </>
                  ) : (
                    <SpecChip>
                      {vdW}×{vdH} · 1:1
                    </SpecChip>
                  )}
                  <SpecChip>{secondScreen.frameRate} Hz</SpecChip>
                </>
              ) : (
                <span className="text-[11.5px] text-[var(--er-text-3)]">
                  {isOn
                    ? phase === 'connected'
                      ? '正在创建虚拟显示器…'
                      : '尚未创建虚拟显示器 · 接收端接入后创建'
                    : resMode === 'auto'
                      ? '尚未创建虚拟显示器 · 分辨率在接收端接入后确定'
                      : '尚未创建虚拟显示器'}
                </span>
              )}
            </div>
          </div>
          <div className="flex min-w-0 flex-col px-7 py-6">{panel}</div>
        </section>

        {/* Lower: settings + receivers */}
        <div className="mt-5 grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <section className="er-card !rounded-[20px] px-6 py-5" aria-label="显示设置">
            <div className="mb-3.5 flex h-7 items-center justify-between">
              <div className="font-display text-[15px] font-bold text-[var(--er-text)]">显示设置</div>
              {isOn && dirty ? (
                <button
                  type="button"
                  onClick={() => void apply()}
                  title="副屏会短暂黑屏后按新设置重建"
                  className="h-7 rounded-full bg-[var(--er-cta-bg)] px-3.5 text-[12px] font-semibold text-[var(--er-cta-text)] shadow-[0_4px_12px_-4px_rgba(17,24,39,0.45)]"
                >
                  应用改动
                </button>
              ) : !isOn ? (
                <span className="text-[11.5px] text-[var(--er-text-3)]">开启时生效</span>
              ) : null}
            </div>

            <div className="rounded-[14px] shadow-[0_0_0_0.5px_var(--er-border)]">
              <SettingRow label="排列">
                <div className="flex gap-2">
                  <SlidingSegmented
                    ariaLabel="副屏相对位置"
                    value={secondScreen.position === 'left' ? 'left' : 'right'}
                    onChange={(pos) => setSecondScreen((p) => ({ ...p, position: pos }))}
                    options={[
                      { value: 'left', label: '左侧' },
                      { value: 'right', label: '右侧' },
                    ]}
                  />
                  <SlidingSegmented
                    ariaLabel="副屏方向"
                    value={portrait ? 'portrait' : 'landscape'}
                    onChange={(dir) => {
                      setSecondScreen((p) => ({ ...p, direction: dir }))
                      touch()
                    }}
                    options={[
                      { value: 'landscape', label: '横屏' },
                      { value: 'portrait', label: '竖屏' },
                    ]}
                  />
                </div>
              </SettingRow>
              <SettingRow label="分辨率" hint={resMode === 'auto' ? '按接收端的屏幕自动匹配' : '不随接收端变化'}>
                <SlidingSegmented
                  ariaLabel="分辨率模式"
                  value={resMode}
                  onChange={(m) => {
                    setResMode(m)
                    touch()
                  }}
                  options={[
                    { value: 'auto', label: '跟随接收端' },
                    { value: 'manual', label: '固定' },
                  ]}
                />
              </SettingRow>
              {resMode === 'auto' ? (
                <SettingRow label="文字大小">
                  <SlidingSegmented
                    ariaLabel="文字大小"
                    value={scaleMode}
                    onChange={(m) => void setSecondScreenScaleMode(m)}
                    options={SCALE_OPTIONS.map((o) => ({
                      value: o.value,
                      label: o.label,
                      icon: (
                        <span
                          aria-hidden="true"
                          className="font-display mr-1 inline-block w-4 text-center font-bold"
                          style={{ fontSize: o.glyph }}
                        >
                          Aa
                        </span>
                      ),
                    }))}
                  />
                </SettingRow>
              ) : (
                <SettingRow label="预设">
                  <PresetPicker
                    value={presetId}
                    onChange={(id) => {
                      setPresetId(id)
                      const p = FIXED_PRESETS.find((x) => x.id === id)
                      if (p) setHiDPI(p.hiDPI)
                      touch()
                    }}
                  />
                </SettingRow>
              )}
            </div>

            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="mt-3 flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text-2)] hover:text-[var(--er-text)]"
            >
              <ChevronRight className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? 'rotate-90' : ''}`} />
              高级
              {!advancedOpen && (
                <span className="font-metric ml-1.5 text-[11px] font-normal text-[var(--er-text-3)]">
                  {secondScreen.frameRate} Hz · {codec === 'h264' ? 'H.264' : 'JPEG'} · HiDPI {hiDPI ? '开' : '关'}
                </span>
              )}
            </button>
            {advancedOpen && (
              <div className="mt-2.5 flex flex-wrap items-end justify-between gap-3 rounded-[14px] px-3.5 py-3 shadow-[0_0_0_0.5px_var(--er-border)]">
                <div>
                  <div className="mb-1.5 text-[11.5px] font-semibold text-[var(--er-text-2)]">刷新率</div>
                  <SlidingSegmented
                    ariaLabel="刷新率"
                    value={String(secondScreen.frameRate) as '60' | '120'}
                    onChange={(v) => {
                      setSecondScreen((p) => ({ ...p, frameRate: v === '120' ? 120 : 60 }))
                      touch()
                    }}
                    options={[
                      { value: '60', label: '60 Hz' },
                      { value: '120', label: '120 Hz' },
                    ]}
                  />
                </div>
                <div title="H.264 更省带宽；JPEG 兼容老设备">
                  <div className="mb-1.5 text-[11.5px] font-semibold text-[var(--er-text-2)]">编码</div>
                  <SlidingSegmented
                    ariaLabel="编码"
                    value={codec}
                    onChange={(v) => {
                      setCodec(v)
                      touch()
                    }}
                    options={[
                      { value: 'h264', label: 'H.264' },
                      { value: 'jpeg', label: 'JPEG' },
                    ]}
                  />
                </div>
                <div title="以 2 倍像素渲染，文字更锐利">
                  <div className="mb-1.5 text-[11.5px] font-semibold text-[var(--er-text-2)]">HiDPI</div>
                  <button
                    type="button"
                    onClick={() => {
                      setHiDPI((v) => !v)
                      touch()
                    }}
                    className={`er-switch ${hiDPI ? 'on' : ''}`}
                    aria-label="HiDPI"
                    aria-pressed={hiDPI}
                  />
                </div>
              </div>
            )}
          </section>

          <SecondScreenReceiversPanel />
        </div>
      </div>
    </div>
  )
}
