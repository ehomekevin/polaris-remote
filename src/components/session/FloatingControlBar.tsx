import React, { useEffect, useRef, useState } from 'react'
import {
  Activity,
  ChevronLeft,
  Clipboard,
  Copy,
  ExternalLink,
  Eye,
  Fingerprint,
  FolderSync,
  Gamepad2,
  Globe,
  Home,
  Keyboard,
  LayoutGrid,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer,
  PenTool,
  PhoneOff,
  Radio,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Terminal,
  Video,
  Volume2,
  VolumeX,
  Wifi,
  Zap,
} from 'lucide-react'
import {
  ColorMode,
  Device,
  MouseMode,
  PrivacyMode,
  RemoteSessionConfig,
  VideoFps,
  VideoQuality,
  WindowMode,
} from '../../types/remote'
import { PRIVACY_SCREENSAVER_PRESETS } from '../../data/mockData'
import { useApp } from '../../context/AppContext'
import { PrecisionSlider } from '../common/SlidingControls'
import { compressImageToDataUrl } from '../../utils/wallpaperCompress'
import { computeMobileControllerDisplaySpec } from '../../../shared/mobileResolution.mjs'

interface FloatingControlBarProps {
  device: Device
  session: RemoteSessionConfig
  annotateMode?: boolean
  onToggleAnnotate?: () => void
  isRecording?: boolean
  recordingSec?: number
  onToggleRecording?: () => void
  onPopOutDesktop?: () => void
  standaloneMode?: boolean
  onCloseOverride?: () => void
  onLockRemote: () => void
  onTriggerShortcut: (cmd: string) => void
  hasTopTabBar?: boolean
}

type PopoverKey = null | 'network' | 'display' | 'peripheral' | 'tools' | 'security' | 'audio'

export const FloatingControlBar: React.FC<FloatingControlBarProps> = ({
  device,
  session,
  annotateMode = false,
  onToggleAnnotate,
  isRecording = false,
  recordingSec = 0,
  onToggleRecording,
  onPopOutDesktop,
  standaloneMode = false,
  onCloseOverride,
  onLockRemote,
  onTriggerShortcut,
  hasTopTabBar = false,
}) => {
  const {
    settings,
    updateSettings,
    updateSession,
    closeSession,
    minimizeSession,
    openFileTransfer,
    openTerminal,
    openChrome,
    pushToast,
    liveStats,
    remoteDisplayModes,
    reconfigureRemoteStream,
    switchTransportMode,
    toggleHostPrivacyScreen,
    toggleHostMute,
    createRemoteVirtualDisplay,
    removeRemoteVirtualDisplay,
    clearAnnotations,
    switchRemoteDisplay,
    toggleNativeMediaEngine,
    toggleControllerMic,
    sendControlInput,
  } = useApp()
  const [openPopover, setOpenPopover] = useState<PopoverKey>(null)
  const [displayTab, setDisplayTab] = useState<'quality' | 'screen'>('quality')
  const [conflictModal, setConflictModal] = useState<null | 'enableTrueColor' | 'enableHdr'>(null)
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const [syncHostDisplay, setSyncHostDisplay] = useState<boolean>(true)
  // Y1 (networking.md D7): what the session can actually claim about who is on the other end and the channel.
  const identity = (() => {
    const level = session.identityLevel || 'unverified'
    const bound = level !== 'unverified'
    const viaRelay = session.transportPath === 'relay-tcp' || Boolean(session.nativeDirectMedia)
    const encrypted = viaRelay ? bound && session.tunnelEncrypted !== false : true
    return {
      level,
      label: level === 'verified' ? '已验证身份' : level === 'session' ? '本次会话已绑定' : '未验证身份（对方版本较旧）',
      encrypted,
      channel: viaRelay
        ? encrypted
          ? 'AES-256-GCM 端到端（经中转）'
          : '中转未加密'
        : bound
          ? 'DTLS 端到端，已绑定设备密钥'
          : 'DTLS 加密，未验证对端身份',
    }
  })()
  const [liveLatency, setLiveLatency] = useState(device.latencyMs || 11)
  const [peakLatency, setPeakLatency] = useState(device.latencyMs || 11)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [toolbarOffset, setToolbarOffset] = useState({ x: 0, y: 0 })
  const [ballPos, setBallPos] = useState<{ x: number; y: number } | null>(null)
  const [ballDockSide, setBallDockSide] = useState<'left' | 'right' | 'top' | null>(null)
  const [ballHovered, setBallHovered] = useState(false)
  const [hasUnlockPassword, setHasUnlockPassword] = useState(false)
  const [unlockingTouchId, setUnlockingTouchId] = useState(false)
  const [topHoverReveal, setTopHoverReveal] = useState(false)

  const barRef = useRef<HTMLDivElement>(null)
  const hideTimerRef = useRef<number | null>(null)
  const wallpaperInputRef = useRef<HTMLInputElement>(null)

  const qualityPresets: Record<VideoQuality, { bitrate: number }> = {
    auto: { bitrate: 12 },
    speed: { bitrate: 4 },
    normal: { bitrate: 12 },
    hd: { bitrate: 16 },
    bluray: { bitrate: 40 },
    original: { bitrate: 50 },
  }

  const normalizedQualityTier: 'speed' | 'hd' | 'original' =
    session.quality === 'speed'
      ? 'speed'
      : session.quality === 'original' || session.quality === 'bluray'
        ? 'original'
        : 'hd'

  const resolutionChoices = (() => {
    const common = [
      { width: 3840, height: 2160 },
      { width: 2560, height: 1600 },
      { width: 2560, height: 1440 },
      { width: 1920, height: 1200 },
      { width: 1920, height: 1080 },
      { width: 1600, height: 900 },
      { width: 1280, height: 720 },
    ]
    const seen = new Set<string>()
    const combined: Array<{ width: number; height: number }> = []
    for (const m of [...remoteDisplayModes, ...common]) {
      const w = Math.round(Number(m.width || 0))
      const h = Math.round(Number(m.height || 0))
      if (w < 640 || h < 480) continue
      const key = `${w}×${h}`
      if (seen.has(key)) continue
      seen.add(key)
      combined.push({ width: w, height: h })
    }
    return combined
      .sort((a, b) => b.width * b.height - a.width * a.height)
      .slice(0, 9)
  })()

  useEffect(() => {
    const t = setInterval(() => {
      const nextLat = liveStats
        ? liveStats.rttMs
        : Math.max(4, (device.latencyMs || 11) + Math.round((Math.random() - 0.5) * 4))
      setLiveLatency(nextLat)
      setPeakLatency((prev) => Math.max(prev, nextLat))
      setElapsedSec(Math.floor((Date.now() - session.connectedAt) / 1000))
    }, 1000)
    return () => clearInterval(t)
  }, [device.latencyMs, liveStats, session.connectedAt])

  useEffect(() => {
    const onDocMouseDown = (e: MouseEvent) => {
      if (openPopover && barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenPopover(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (openPopover) setOpenPopover(null)
        if (confirmDisconnect) setConfirmDisconnect(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [confirmDisconnect, openPopover])

  const startToolbarDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startY = e.clientY
    const orig = { ...toolbarOffset }
    const onMove = (ev: MouseEvent) => {
      const nextX = Math.max(-window.innerWidth / 2 + 120, Math.min(window.innerWidth / 2 - 120, orig.x + ev.clientX - startX))
      const nextY = Math.max(-4, Math.min(window.innerHeight - 70, orig.y + ev.clientY - startY))
      setToolbarOffset({ x: nextX, y: nextY })
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startFloatingBallDrag = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    const rect = e.currentTarget.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const origX = ballPos?.x ?? rect.left
    const origY = ballPos?.y ?? rect.top
    let moved = false
    let latestX = origX
    let latestY = origY

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true
      latestX = Math.max(0, Math.min(window.innerWidth - rect.width, origX + dx))
      latestY = Math.max(8, Math.min(window.innerHeight - rect.height - 8, origY + dy))
      setBallDockSide(null)
      setBallPos({ x: latestX, y: latestY })
    }

    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (!moved) {
        updateSession({ toolbarExpanded: true })
        return
      }
      // Magnetic snap + half-hide edge docking
      if (latestY < 64) {
        setBallDockSide('top')
        setBallPos({ x: latestX, y: 4 })
      } else if (latestX + rect.width / 2 < window.innerWidth / 2) {
        setBallDockSide('left')
        setBallPos({ x: 0, y: latestY })
      } else {
        setBallDockSide('right')
        setBallPos({ x: Math.max(0, window.innerWidth - rect.width), y: latestY })
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const startFloatingBallTouch = (e: React.TouchEvent<HTMLButtonElement>) => {
    if (e.touches.length !== 1) return
    const rect = e.currentTarget.getBoundingClientRect()
    const startX = e.touches[0].clientX
    const startY = e.touches[0].clientY
    const origX = ballPos?.x ?? rect.left
    const origY = ballPos?.y ?? rect.top
    let moved = false
    let latestX = origX
    let latestY = origY

    const onMove = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return
      const dx = ev.touches[0].clientX - startX
      const dy = ev.touches[0].clientY - startY
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true
      if (!moved) return
      ev.preventDefault()
      latestX = Math.max(0, Math.min(window.innerWidth - rect.width, origX + dx))
      latestY = Math.max(8, Math.min(window.innerHeight - rect.height - 8, origY + dy))
      setBallDockSide(null)
      setBallPos({ x: latestX, y: latestY })
    }

    const onEnd = () => {
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onEnd)
      window.removeEventListener('touchcancel', onEnd)
      if (!moved) {
        updateSession({ toolbarExpanded: true })
        return
      }
      if (latestY < 64) {
        setBallDockSide('top')
        setBallPos({ x: latestX, y: 4 })
      } else if (latestX + rect.width / 2 < window.innerWidth / 2) {
        setBallDockSide('left')
        setBallPos({ x: 0, y: latestY })
      } else {
        setBallDockSide('right')
        setBallPos({ x: Math.max(0, window.innerWidth - rect.width), y: latestY })
      }
    }

    window.addEventListener('touchmove', onMove, { passive: false })
    window.addEventListener('touchend', onEnd)
    window.addEventListener('touchcancel', onEnd)
  }

  const deviceSecretKey = device.clientId || device.id
  useEffect(() => {
    let cancelled = false
    if (!window.easyRemoteNative?.hasDeviceUnlockPassword || !deviceSecretKey) {
      setHasUnlockPassword(false)
      return
    }
    window.easyRemoteNative
      .hasDeviceUnlockPassword(deviceSecretKey)
      .then((res) => {
        if (!cancelled) setHasUnlockPassword(Boolean(res?.hasPassword))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [deviceSecretKey])

  const hotkeyPassthrough = settings.systemShortcutPriority === 'remote'
  useEffect(() => {
    const syncHotkeyCapture = () => {
      const focused = typeof document === 'undefined' ? true : document.hasFocus()
      window.easyRemoteNative?.setSystemHotkeyCapture?.(hotkeyPassthrough && focused).catch(() => {})
    }
    const handleBlur = () => {
      window.easyRemoteNative?.setSystemHotkeyCapture?.(false).catch(() => {})
    }
    syncHotkeyCapture()
    window.addEventListener('focus', syncHotkeyCapture)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('focus', syncHotkeyCapture)
      window.removeEventListener('blur', handleBlur)
      window.easyRemoteNative?.setSystemHotkeyCapture?.(false).catch(() => {})
    }
  }, [hotkeyPassthrough])

  const toggleHotkeyPriority = () => {
    const nextPriority = hotkeyPassthrough ? 'controller' : 'remote'
    updateSettings({ systemShortcutPriority: nextPriority })
    window.easyRemoteNative?.setSystemHotkeyCapture?.(nextPriority === 'remote').catch(() => {})
    pushToast(
      'info',
      nextPriority === 'remote'
        ? '已开启系统热键透传（Cmd+Tab / Space 直达被控端）'
        : '已切回主控端热键优先'
    )
  }

  const cycleMonitorDisplay = () => {
    const mons = device.monitors || []
    if (mons.length <= 1) {
      pushToast('info', '当前仅 1 台显示器')
      return
    }
    const curIdx = Math.max(0, mons.findIndex((m) => m.id === session.activeMonitorId))
    const nextIdx = (curIdx + 1) % mons.length
    updateSession({ activeMonitorId: mons[nextIdx].id })
    switchRemoteDisplay(nextIdx)
    pushToast('info', `已切换到「${mons[nextIdx].name}」(${nextIdx + 1}/${mons.length})`)
  }

  const triggerTouchIdUnlock = async () => {
    if (!window.easyRemoteNative?.promptTouchIdUnlock || unlockingTouchId) return
    setUnlockingTouchId(true)
    try {
      const res = await window.easyRemoteNative.promptTouchIdUnlock(
        deviceSecretKey,
        `验证 Touch ID 以解锁「${device.name}」`
      )
      if (!res?.ok || !res.password) {
        if (!res?.cancelled) {
          pushToast('warning', res?.error || '未能获取锁屏密码')
        }
        return
      }
      sendControlInput({ type: 'key_tap', code: 'Space' })
      window.setTimeout(() => {
        sendControlInput({ type: 'text_input', text: res.password! })
        window.setTimeout(() => {
          sendControlInput({ type: 'key_tap', code: 'Enter' })
        }, 80)
      }, 160)
      setOpenPopover(null)
      pushToast('success', 'Touch ID 验证通过，已发送锁屏密码并解锁')
    } finally {
      setUnlockingTouchId(false)
    }
  }

  const formatDuration = (sec: number) => {
    const m = Math.floor(sec / 60)
      .toString()
      .padStart(2, '0')
    const s = (sec % 60).toString().padStart(2, '0')
    return `${m}:${s}`
  }

  const togglePopover = (key: PopoverKey) => {
    setOpenPopover((prev) => (prev === key ? null : key))
  }

  const handleSelectColorMode = (mode: ColorMode) => {
    if (mode === 'trueColor' && session.hdrEnabled) {
      setConflictModal('enableTrueColor')
      return
    }
    updateSession({ colorMode: mode })
    if (session.isRealStream && (session.nativeEngineEnabled || mode === 'trueColor')) {
      toggleNativeMediaEngine(true, mode === 'trueColor' ? 'hevc' : session.nativeCodec || 'hevc', {
        colorMode: mode,
        hdrEnabled: false,
      })
    } else {
      pushToast('info', mode === 'trueColor' ? '真彩 4:4:4 模式已开启' : '真彩模式已关闭')
    }
  }

  const handleToggleHdr = () => {
    if (!session.hdrEnabled && session.colorMode === 'trueColor') {
      setConflictModal('enableHdr')
      return
    }
    const next = !session.hdrEnabled
    updateSession({ hdrEnabled: next })
    if (session.isRealStream && (session.nativeEngineEnabled || next)) {
      toggleNativeMediaEngine(true, next ? 'hevc' : session.nativeCodec || 'hevc', {
        colorMode: 'normal',
        hdrEnabled: next,
      })
    } else {
      pushToast('info', next ? 'HDR10 高动态范围已开启' : 'HDR 已关闭')
    }
  }

  const securityProtected = session.privacyMode !== 'off' || session.autoLockOnDisconnect

  if (session.toolbarHidden) {
    return null
  }

  // Fullscreen auto-hide hotzone when hideFloatingBallInFullscreen is ON
  if (session.fullscreen && session.hideFloatingBallInFullscreen && !topHoverReveal) {
    return (
      <div
        onMouseEnter={() => {
          if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
          setTopHoverReveal(true)
        }}
        title="移入顶部边缘显示工具栏（快捷键 Ctrl+Opt+G）"
        className="er-no-drag pointer-events-auto fixed left-1/2 top-0 z-50 flex h-5 w-72 -translate-x-1/2 cursor-pointer items-start justify-center"
      >
        <span className="mt-0.5 h-1 w-14 rounded-full bg-white/35 transition hover:bg-[#34D399]" />
      </div>
    )
  }

  // Collapsed Floating Ball (Draggable & Edge-Snapping + Half-Hide Dock)
  if (!session.toolbarExpanded) {
    const dockTransform = (() => {
      if (!ballPos) return 'translateX(-50%)'
      if (ballHovered) return 'translate(0, 0)'
      if (ballDockSide === 'left') return 'translateX(-54%)'
      if (ballDockSide === 'right') return 'translateX(54%)'
      if (ballDockSide === 'top') return 'translateY(-48%)'
      return 'translate(0, 0)'
    })()

    return (
      <div
        onMouseEnter={() => setBallHovered(true)}
        onMouseLeave={() => setBallHovered(false)}
        style={{
          ...(ballPos ? { left: ballPos.x, top: ballPos.y } : { left: '50%', top: 16 }),
          transform: dockTransform,
          opacity: ballDockSide && !ballHovered ? 0.72 : 1,
        }}
        className="er-no-drag pointer-events-auto fixed z-50 cursor-default transition-all duration-150"
      >
        <button
          onMouseDown={startFloatingBallDrag}
          onTouchStart={startFloatingBallTouch}
          title="拖动可贴边半隐停靠，点击展开工具条（Ctrl+Opt+G 显隐）"
          className="er-pop-in group flex transform-gpu cursor-grab items-center gap-2 rounded-full border border-white/[0.12] bg-[#0C0D10]/95 px-3.5 py-2 text-[#F4F5F7] shadow-[0_18px_40px_rgba(0,0,0,0.65)] transition hover:border-[#5E97FF]/50 hover:bg-[#13151A] active:cursor-grabbing"
        >
          <span className="h-2.5 w-2.5 rounded-full bg-[#10B981] shadow-[0_0_8px_#10B981]" />
          <span className="font-display text-[12px] font-semibold">EasyRemote</span>
          <span className="font-metric text-[11px] text-[#10B981]">{liveLatency}ms</span>
        </button>
      </div>
    )
  }

  return (
    <div
      ref={barRef}
      onMouseEnter={() => {
        if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
      }}
      onMouseLeave={() => {
        if (session.fullscreen && session.hideFloatingBallInFullscreen && !openPopover && !confirmDisconnect) {
          hideTimerRef.current = window.setTimeout(() => setTopHoverReveal(false), 1800)
        }
      }}
      style={{
        transform: `translate(calc(-50% + ${toolbarOffset.x}px), ${toolbarOffset.y}px)`,
      }}
      className={`er-no-drag pointer-events-auto fixed left-1/2 z-50 w-max max-w-[calc(100vw-20px)] cursor-default select-none ${
        hasTopTabBar ? 'top-12' : 'top-3'
      }`}
    >
      {/* Main Streamlined Dark Glass Toolbar (3 Zones, Low Clutter) */}
      <div
        data-toolbar-layout="compact"
        onMouseDown={(e) => {
          e.stopPropagation()
          if (!(e.target as HTMLElement).closest('input, select, textarea, button, [role="slider"]')) {
            e.preventDefault()
          }
        }}
        className="flex transform-gpu flex-nowrap items-center gap-1 overflow-x-auto whitespace-nowrap rounded-full border border-white/[0.14] bg-[#0B0F19]/88 px-2 py-1.5 text-[#F4F5F7] shadow-[0_18px_44px_rgba(0,0,0,0.68),inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-2xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {/* Zone 1: Drag Handle, Home & Live Telemetry */}
        <div
          onMouseDown={startToolbarDrag}
          onDoubleClick={() => setToolbarOffset({ x: 0, y: 0 })}
          title="拖拽移动工具栏（双击回正）"
          className="flex shrink-0 cursor-grab items-center px-1 py-1.5 text-white/40 hover:text-white/80 active:cursor-grabbing"
        >
          <span className="grid grid-cols-2 gap-[2px]">
            <span className="h-1 w-1 rounded-full bg-current" />
            <span className="h-1 w-1 rounded-full bg-current" />
            <span className="h-1 w-1 rounded-full bg-current" />
            <span className="h-1 w-1 rounded-full bg-current" />
            <span className="h-1 w-1 rounded-full bg-current" />
            <span className="h-1 w-1 rounded-full bg-current" />
          </span>
        </div>

        <button
          onClick={minimizeSession}
          title="返回主界面"
          className="shrink-0 rounded-full p-1.5 text-white/80 transition hover:bg-white/10 hover:text-white"
        >
          <Home className="h-3.5 w-3.5" />
        </button>

        <button
          onClick={() => togglePopover('network')}
          title="查看实时网络质量与传输路径"
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[12px] transition ${
            openPopover === 'network' ? 'bg-white/18 text-white' : 'hover:bg-white/10'
          }`}
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#34D399] shadow-[0_0_6px_#34D399]" />
          {identity.level === 'verified' ? (
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#34D399]" aria-label={identity.label} />
          ) : identity.level === 'session' ? (
            <Shield className="h-3.5 w-3.5 shrink-0 text-[#93C5FD]" aria-label={identity.label} />
          ) : (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[#FBBF24]" aria-label={identity.label} />
          )}
          <span className="hidden max-w-[96px] truncate font-medium sm:inline">{session.deviceName}</span>
          <span className="font-metric shrink-0 text-[11px] font-semibold text-[#34D399]">
            {liveLatency}ms · {liveStats ? liveStats.fps : session.fps}fps
          </span>
        </button>

        {isRecording && onToggleRecording && (
          <button
            onClick={() => {
              setOpenPopover(null)
              onToggleRecording()
            }}
            title="点击停止并保存录屏"
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#EF4444] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:brightness-110"
          >
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
            <span className="font-metric">REC {formatDuration(recordingSec)}</span>
          </button>
        )}

        {annotateMode && onToggleAnnotate && (
          <button
            onClick={() => {
              clearAnnotations()
              onToggleAnnotate()
            }}
            title="退出并清空屏幕批注"
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[#F87171]/90 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:brightness-110"
          >
            <PenTool className="h-3 w-3" />
            <span>退出批注</span>
          </button>
        )}

        <div className="mx-0.5 h-4 w-px shrink-0 bg-white/12" />

        {/* Zone 2: 4 Core Categorized Controls */}
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            onClick={() => togglePopover('display')}
            title="画质、帧率、分辨率与显示器切换"
            className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[12px] transition ${
              openPopover === 'display' ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]' : 'text-white/85 hover:bg-white/10'
            }`}
          >
            <Sliders className="h-3.5 w-3.5 shrink-0" />
            <span>画面</span>
          </button>
          {device.monitors.length > 1 && (
            <button
              onClick={cycleMonitorDisplay}
              title={`一键循环切换显示器（${settings.cycleDisplayShortcut || 'Ctrl + Option + ArrowRight'}）`}
              className="flex shrink-0 items-center gap-0.5 rounded-full bg-white/10 px-1.5 py-1 text-[10px] font-medium text-[#93C5FD] transition hover:bg-[#60A5FA]/30 hover:text-white"
            >
              <RefreshCw className="h-2.5 w-2.5" />
              <span className="font-metric">
                {Math.max(0, device.monitors.findIndex((m) => m.id === session.activeMonitorId)) + 1}/{device.monitors.length}
              </span>
            </button>
          )}
        </div>

        <button
          onClick={() => togglePopover('peripheral')}
          title="鼠标、热键透传、移动触控与手柄"
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[12px] transition ${
            openPopover === 'peripheral' ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]' : 'text-white/85 hover:bg-white/10'
          }`}
        >
          <MousePointer className="h-3.5 w-3.5 shrink-0" />
          <span>操控</span>
          {(hotkeyPassthrough || session.gameMouseMode) && openPopover !== 'peripheral' && (
            <span className="h-1.5 w-1.5 rounded-full bg-[#34D399]" />
          )}
        </button>

        <button
          onClick={() => togglePopover('audio')}
          title="音频与麦克风控制"
          className={`shrink-0 rounded-full p-1.5 transition ${
            openPopover === 'audio' ? 'bg-[#60A5FA] text-[#0B0F17]' : 'text-white/85 hover:bg-white/10'
          }`}
        >
          {session.playRemoteAudio ? (
            <Volume2 className="h-3.5 w-3.5" />
          ) : (
            <VolumeX className="h-3.5 w-3.5 text-white/50" />
          )}
        </button>

        <button
          onClick={() => togglePopover('tools')}
          title="文件、终端、Chrome、批注、录屏与隐私安全"
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[12px] transition ${
            openPopover === 'tools' || openPopover === 'security'
              ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]'
              : 'text-white/85 hover:bg-white/10'
          }`}
        >
          <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
          <span>工具</span>
          {securityProtected && openPopover !== 'tools' && openPopover !== 'security' && (
            <span className="h-1.5 w-1.5 rounded-full bg-[#34D399]" />
          )}
        </button>

        <div className="mx-0.5 h-4 w-px shrink-0 bg-white/12" />

        {/* Zone 3: Fullscreen, Collapse & Disconnect */}
        <button
          onClick={() =>
            updateSession({
              fullscreen: !session.fullscreen,
              windowMode: session.windowMode === 'small' ? 'fill' : session.windowMode,
            })
          }
          title={session.fullscreen ? '退出全屏' : '系统全屏'}
          className="shrink-0 rounded-full p-1.5 text-white/80 transition hover:bg-white/10 hover:text-white"
        >
          {session.fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
        </button>

        <button
          onClick={() => {
            setOpenPopover(null)
            updateSession({ toolbarExpanded: false })
          }}
          title="收起为悬浮球"
          className="shrink-0 rounded-full p-1.5 text-white/75 transition hover:bg-white/10 hover:text-white"
        >
          <Radio className="h-3.5 w-3.5" />
        </button>

        <button
          onClick={() => {
            setOpenPopover(null)
            setConfirmDisconnect(true)
          }}
          title="退出远程连接"
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[#EF4444] px-2.5 py-1.5 text-[12px] font-semibold text-white transition hover:brightness-105"
        >
          <PhoneOff className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden sm:inline">断开</span>
        </button>
      </div>

      {/* Popover Panels */}
      {openPopover === 'network' && (
        <div className="er-pop-in mx-auto mt-2 w-80 max-w-[calc(100vw-24px)] rounded-2xl border border-white/[0.12] bg-[#111827]/90 p-4 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
          <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2">
            <span className="flex items-center gap-1.5 font-semibold">
              <Activity className="h-4 w-4 text-[#34D399]" /> 实时连接信息
            </span>
            <span className="font-metric text-[#34D399]">{formatDuration(elapsedSec)}</span>
          </div>
          <div className="space-y-1.5 text-white/80">
            <div className="flex justify-between">
              <span className="text-white/55">对端身份</span>
              <span className={identity.level === 'unverified' ? 'text-[#FBBF24]' : 'text-[#34D399]'}>{identity.label}</span>
            </div>
            {identity.level === 'session' && session.e2eVerificationCode && (
              <div className="flex justify-between">
                <span className="text-white/55">核验码（与对方屏幕比对）</span>
                <span className="font-metric tracking-[0.2em]">{session.e2eVerificationCode}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-white/55">加密通道</span>
              <span className={identity.encrypted ? '' : 'text-[#FBBF24]'}>{identity.channel}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">连接方式</span>
              <span className="text-[#34D399]">
                {session.highSpeedTransit || session.transportPath === 'relay-tcp'
                  ? '高速中转连接 TCP (零UDP)'
                  : '局域网直连 P2P'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">通道状态</span>
              <span className="font-metric text-[11px] text-white/90">
                {liveStats?.activeChannels?.length || 4}/4 DC Ready
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">平均 / 最高延时</span>
              <span className="font-metric">
                {liveLatency} ms / {peakLatency} ms
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">丢包率</span>
              <span className="font-metric">{liveStats?.packetsLost ?? 0}%</span>
            </div>
            <div className="flex items-center justify-between pt-1">
              <span className="text-white/75">常驻显示网络状态 (Ctrl+Opt+N)</span>
              <button
                type="button"
                onClick={() => updateSession({ showNetworkHud: !(session.showNetworkHud ?? true) })}
                className={`er-switch sm dark-track emerald ${session.showNetworkHud !== false ? 'on' : ''}`}
              />
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">带宽占用</span>
              <span className="font-metric">
                {liveStats
                  ? `${liveStats.bitrateMbps} Mbps`
                  : `${session.quality === 'original' ? '38.4' : session.quality === 'bluray' ? '22.1' : '11.6'} Mbps`}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">编解码器</span>
              <span>
                {liveStats
                  ? `${liveStats.codec} (${liveStats.resolution})`
                  : session.hdrEnabled
                    ? 'HEVC 10bit (硬解)'
                    : 'H.265 NVENC (硬解)'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-white/55">被控端 IP</span>
              <span className="font-metric">{device.ip}</span>
            </div>
          </div>
          <button
            onClick={() => {
              const info = `设备:${session.deviceName} 延时:${liveLatency}ms 帧率:${session.fps}FPS 模式:${session.highSpeedTransit ? '高速中转' : '局域网直连'}`
              navigator.clipboard?.writeText(info)
              pushToast('success', '已复制全部网络诊断信息')
            }}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-white/10 py-1.5 font-medium hover:bg-white/18"
          >
            <Copy className="h-3.5 w-3.5" /> 复制全部信息
          </button>
        </div>
      )}

      {openPopover === 'display' && (
        <div className="er-pop-in mx-auto mt-2 max-h-[75dvh] w-[360px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-2xl border border-white/[0.12] bg-[#111827]/92 p-4 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
          <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl bg-[#0B101B] p-1">
            <button
              type="button"
              onClick={() => setDisplayTab('quality')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[11px] font-medium transition ${
                displayTab === 'quality'
                  ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]'
                  : 'text-white/70 hover:text-white'
              }`}
            >
              <Sliders className="h-3 w-3" /> 画质与帧率
            </button>
            <button
              type="button"
              onClick={() => setDisplayTab('screen')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[11px] font-medium transition ${
                displayTab === 'screen'
                  ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]'
                  : 'text-white/70 hover:text-white'
              }`}
            >
              <Monitor className="h-3 w-3" /> 显示器 ({device.monitors.length})
            </button>
          </div>

          {displayTab === 'screen' ? (
            <div>
              <div className="space-y-1.5">
                {device.monitors.map((m, idx) => (
                  <button
                    key={m.id}
                    onClick={() => {
                      updateSession({ activeMonitorId: m.id })
                      switchRemoteDisplay(idx)
                      pushToast('info', `已切换到「${m.name}」`)
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left transition ${
                      session.activeMonitorId === m.id
                        ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]'
                        : 'bg-[#1A2336]/75 text-white/80 hover:bg-[#212C42]'
                    }`}
                  >
                    <div>
                      <div className="font-medium">{m.name}</div>
                      <div className="font-metric text-[11px] opacity-75">
                        {m.resolution} · {Math.round(m.refreshRate)}Hz
                      </div>
                    </div>
                    {m.isVirtual && (
                      <span className="rounded bg-black/25 px-1.5 py-0.5 text-[10px]">虚拟屏</span>
                    )}
                  </button>
                ))}
              </div>
              <div className="mt-3 flex gap-1.5 border-t border-white/10 pt-2.5">
                <button
                  onClick={async () => {
                    try {
                      const res = await createRemoteVirtualDisplay({ width: 1920, height: 1080, refreshRate: 60 })
                      if (res.ok) pushToast('success', `已创建系统虚拟屏 (ID: ${res.displayId})`)
                      else pushToast('warning', res.error || '创建虚拟屏受系统限制')
                    } catch (err: any) {
                      pushToast('error', `创建失败：${err?.message || '不支持'}`)
                    }
                  }}
                  className="flex-1 rounded-lg bg-[#60A5FA]/85 py-1.5 text-[11px] font-semibold text-[#0B0F17] hover:bg-[#60A5FA]"
                >
                  + 创建 1080P 虚拟屏
                </button>
                <button
                  onClick={async () => {
                    await removeRemoteVirtualDisplay().catch(() => {})
                    pushToast('info', '已清理虚拟屏')
                  }}
                  className="rounded-lg bg-[#1A2336] px-2.5 py-1.5 text-[11px] hover:bg-[#212C42]"
                >
                  移除
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3.5">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[#9DA3B0]">画质调节</span>
                <span className="text-[10px] text-[#5B6170]">独立调控码率，不改变分辨率</span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    ['speed', '流畅', '节流 · 4 Mbps'],
                    ['hd', '高清', '均衡 · 16 Mbps'],
                    ['original', '原画', '极清 · 50 Mbps'],
                  ] as ['speed' | 'hd' | 'original', string, string][]
                ).map(([q, label, hint]) => {
                  const active = normalizedQualityTier === q
                  return (
                    <button
                      key={q}
                      onClick={() => {
                        const preset = qualityPresets[q]
                        updateSession({
                          quality: q,
                          customBitrateMbps: preset.bitrate,
                        })
                        if (q === 'original' && device.os === 'macos' && !session.nativeEngineEnabled) {
                          void toggleNativeMediaEngine(true, session.nativeCodec || 'hevc')
                        } else {
                          reconfigureRemoteStream({
                            quality: q,
                            fps: session.fps,
                            maxBitrateMbps: preset.bitrate,
                          })
                        }
                      }}
                      className={`flex flex-col items-center justify-center rounded-xl border px-2 py-2 transition ${
                        active
                          ? 'border-[#5E97FF]/70 bg-[#5E97FF] text-[#050608] font-semibold'
                          : 'border-white/[0.08] bg-[#1C1F26]/85 text-[#F4F5F7] hover:bg-[#1C1F26]'
                      }`}
                    >
                      <span className="text-[12px] leading-tight">{label}</span>
                      <span
                        className={`font-metric mt-0.5 text-[10px] leading-tight ${
                          active ? 'text-[#050608]/80 font-medium' : 'text-[#9DA3B0]'
                        }`}
                      >
                        {hint}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="border-t border-white/[0.08] pt-3">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[#9DA3B0]">分辨率调节</span>
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[#9DA3B0]">
                  <input
                    type="checkbox"
                    checked={syncHostDisplay}
                    onChange={(e) => setSyncHostDisplay(e.target.checked)}
                    className="accent-[#5E97FF]"
                  />
                  <span>同步改被控端屏幕</span>
                </label>
              </div>
              <div className="mb-2 grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => {
                    const hostRes = device.monitors[0]?.resolution || ''
                    updateSession({ resolutionMode: 'controlled', customResolution: hostRes })
                    reconfigureRemoteStream({
                      followHost: true,
                      fps: session.fps,
                      switchHostDisplay: false,
                    })
                  }}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border py-1.5 text-[11px] font-medium transition ${
                    (session.resolutionMode ?? 'controlled') === 'controlled'
                      ? 'border-[#5E97FF]/70 bg-[#5E97FF] text-[#050608] font-semibold'
                      : 'border-white/[0.08] bg-[#1C1F26]/85 text-[#F4F5F7] hover:bg-[#1C1F26]'
                  }`}
                >
                  <span>跟随被控端</span>
                  {device.monitors[0]?.resolution && (
                    <span
                      className={`font-metric rounded px-1 py-0.2 text-[10px] ${
                        (session.resolutionMode ?? 'controlled') === 'controlled'
                          ? 'bg-[#050608]/15 text-[#050608]'
                          : 'bg-white/[0.08] text-[#9DA3B0]'
                      }`}
                    >
                      {device.monitors[0].resolution}
                    </span>
                  )}
                </button>
                <button
                  onClick={() => {
                    const dpr = Math.max(1, Number(window.devicePixelRatio || 1))
                    const coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
                    const vvW = Number(window.visualViewport?.width || window.innerWidth || 0)
                    const vvH = Number(window.visualViewport?.height || window.innerHeight || 0)
                    const spec = computeMobileControllerDisplaySpec({
                      cssWidth: vvW > 0 && (vvW < 900 || coarse) ? vvW : (window.screen?.width || vvW || 1920),
                      cssHeight: vvH > 0 && (vvH < 900 || coarse) ? vvH : (window.screen?.height || vvH || 1080),
                      dpr,
                      hiDPI: true,
                      coarsePointer: coarse,
                    })
                    const label = spec.isMobile
                      ? `${spec.logicalWidth}×${spec.logicalHeight}`
                      : `${spec.pixelWidth}×${spec.pixelHeight}`
                    updateSession({ resolutionMode: 'controller', customResolution: label })
                    reconfigureRemoteStream({
                      width: spec.pixelWidth,
                      height: spec.pixelHeight,
                      fps: session.fps,
                      switchHostDisplay: syncHostDisplay || (spec.isMobile && device.os === 'macos'),
                      useMobileVirtualDisplay: spec.isMobile,
                    })
                  }}
                  className={`rounded-lg border py-1.5 text-[11px] font-medium transition ${
                    session.resolutionMode === 'controller'
                      ? 'border-[#5E97FF]/70 bg-[#5E97FF] text-[#050608] font-semibold'
                      : 'border-white/[0.08] bg-[#1C1F26]/85 text-[#F4F5F7] hover:bg-[#1C1F26]'
                  }`}
                >
                  跟随本机屏
                </button>
              </div>
              <div className="grid max-h-24 grid-cols-3 gap-1.5 overflow-y-auto">
                {resolutionChoices.map((m) => {
                  const label = `${m.width}×${m.height}`
                  const selected =
                    session.resolutionMode === 'custom' && session.customResolution === label
                  return (
                    <button
                      key={label}
                      onClick={() => {
                        updateSession({ resolutionMode: 'custom', customResolution: label })
                        reconfigureRemoteStream({
                          width: m.width,
                          height: m.height,
                          fps: session.fps,
                          switchHostDisplay: syncHostDisplay,
                        })
                      }}
                      className={`font-metric rounded-lg py-1 text-[11px] font-medium ${
                        selected
                          ? 'bg-[#10B981] font-semibold text-[#0B0F17]'
                          : 'bg-[#1A2336]/80 text-white/80 hover:bg-[#212C42]'
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[#94A3B8]">刷新率上限</div>
              <div className="grid grid-cols-4 gap-1.5">
                {([30, 60, 120, 144] as VideoFps[]).map((fps) => (
                  <button
                    key={fps}
                    onClick={() => {
                      updateSession({ fps })
                      reconfigureRemoteStream({ fps })
                    }}
                    className={`font-metric rounded-lg py-1.5 font-semibold transition ${
                      session.fps === fps ? 'bg-[#60A5FA] text-[#0B0F17]' : 'bg-[#1A2336]/80 text-white/80 hover:bg-[#212C42]'
                    }`}
                  >
                    {fps} FPS
                  </button>
                ))}
              </div>
            </div>

            <div className="border-t border-white/10 pt-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-medium">原生硬编引擎 (ScreenCaptureKit)</div>
                  <div className="text-[11px] text-[#94A3B8]">
                    macOS VideoToolbox 零重采 H.264/HEVC + 48kHz 系统声
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    toggleNativeMediaEngine(!session.nativeEngineEnabled, session.nativeCodec || 'h264')
                  }
                  className={`er-switch sm dark-track emerald ${session.nativeEngineEnabled ? 'on' : ''}`}
                />
              </div>
              {session.nativeEngineEnabled && (
                <div className="mt-2 flex items-center justify-between rounded-lg bg-[#1A2336]/60 px-2.5 py-1.5">
                  <span className="text-[11px] text-white/75">VideoToolbox 编码格式</span>
                  <div className="flex gap-1">
                    {(['h264', 'hevc'] as const).map((c) => (
                      <button
                        key={c}
                        onClick={() => toggleNativeMediaEngine(true, c)}
                        className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase ${
                          (session.nativeCodec || 'h264') === c
                            ? 'bg-[#60A5FA] text-[#0B0F17]'
                            : 'bg-white/10 text-white/75'
                        }`}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-white/10 pt-3">
              <div>
                <div className="font-medium">色彩模式</div>
                <div className="text-[11px] text-[#94A3B8]">真彩 4:4:4 无损色度</div>
              </div>
              <div className="flex rounded-lg bg-[#1A2336] p-0.5">
                <button
                  onClick={() => handleSelectColorMode('normal')}
                  className={`rounded-md px-2.5 py-1 ${
                    session.colorMode === 'normal' ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'text-white/70'
                  }`}
                >
                  常规色彩
                </button>
                <button
                  onClick={() => handleSelectColorMode('trueColor')}
                  className={`rounded-md px-2.5 py-1 ${
                    session.colorMode === 'trueColor' ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'text-white/70'
                  }`}
                >
                  真彩
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <div>
                <div className="font-medium">HDR 高动态范围</div>
                <div className="text-[11px] text-[#94A3B8]">10-bit 广色域显示（与真彩互斥）</div>
              </div>
              <button
                type="button"
                onClick={handleToggleHdr}
                className={`er-switch sm dark-track emerald ${session.hdrEnabled ? 'on' : ''}`}
              />
            </div>

            <div className="border-t border-white/10 pt-3">
              <div className="mb-1.5 text-[#94A3B8]">窗口模式</div>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    ['adaptive', '等比适配'],
                    ['fill', '铺满拉伸'],
                    ['actual', '实际大小 1:1'],
                    ['small', '小窗模式'],
                  ] as [WindowMode, string][]
                ).map(([wm, label]) => (
                  <button
                    key={wm}
                    onClick={() => updateSession({ windowMode: wm })}
                    className={`rounded-lg py-1.5 font-medium ${
                      session.windowMode === wm ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'bg-[#1A2336]/80 text-white/80 hover:bg-[#212C42]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {session.windowMode === 'small' && (
                <div className="mt-2.5 flex items-center justify-between gap-3">
                  <span className="shrink-0 text-[11px] text-white/70">小窗不透明度</span>
                  <div className="w-36">
                    <PrecisionSlider
                      compact
                      min={40}
                      max={100}
                      value={session.smallWindowOpacity}
                      ariaLabel="小窗不透明度"
                      onChange={(val) => updateSession({ smallWindowOpacity: val })}
                    />
                  </div>
                  <span className="font-metric w-9 text-right text-[11px]">{session.smallWindowOpacity}%</span>
                </div>
              )}
            </div>

            <div className="border-t border-white/10 pt-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="font-medium">启用自定义码率</div>
                  <div className="text-[11px] text-white/55">高码率画质更优，过高可能在弱网下卡顿</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const next = !session.customBitrateEnabled
                    const targetMbps = session.customBitrateMbps ?? 16
                    updateSession({ customBitrateEnabled: next, customBitrateMbps: targetMbps })
                    if (next) reconfigureRemoteStream({ maxBitrateMbps: targetMbps })
                  }}
                  className={`er-switch sm dark-track ${session.customBitrateEnabled ? 'on' : ''}`}
                />
              </div>
              {session.customBitrateEnabled && (() => {
                const curMbps = Math.min(100, Math.max(2, session.customBitrateMbps ?? 40))
                return (
                  <div className="mt-2.5">
                    <PrecisionSlider
                      min={2}
                      max={100}
                      step={2}
                      value={curMbps}
                      showBubble
                      formatBubble={(v) => `${v} Mbps`}
                      ariaLabel="自定义目标码率"
                      onChange={(val) => {
                        updateSession({ customBitrateMbps: val })
                        reconfigureRemoteStream({ maxBitrateMbps: val })
                      }}
                    />
                    <div className="font-metric mt-1 flex justify-between text-[10px] text-[#9DA3B0]">
                      <span>2 Mbps</span>
                      <span>100 Mbps</span>
                    </div>
                  </div>
                )
              })()}
            </div>

            <div className="border-t border-white/[0.08] pt-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-medium text-[#F4F5F7]">GPU 文本锐化 (AMD CAS)</div>
                  <div className="text-[11px] text-[#9DA3B0]">WebGL2 像素级清晰度增强，降低缩放发虚</div>
                </div>
                <span className="font-metric rounded-md border border-white/[0.08] bg-[#1C1F26] px-2 py-0.5 text-[11px] text-[#9CC2FF]">
                  {session.sharpnessLevel ?? 35}%
                </span>
              </div>
              <div className="mt-2">
                <PrecisionSlider
                  compact
                  min={0}
                  max={100}
                  step={5}
                  value={session.sharpnessLevel ?? 35}
                  showBubble
                  formatBubble={(v) => `${v}%`}
                  ariaLabel="GPU 文本锐化强度"
                  onChange={(val) => updateSession({ sharpnessLevel: val })}
                />
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-white/10 pt-3">
              <div>
                <div className="font-medium">全屏状态隐藏悬浮球</div>
                <div className="text-[11px] text-white/55">移至屏幕顶部居中唤出，或按 Ctrl+Opt+G 显隐</div>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateSession({ hideFloatingBallInFullscreen: !session.hideFloatingBallInFullscreen })
                }
                className={`er-switch sm dark-track ${session.hideFloatingBallInFullscreen ? 'on' : ''}`}
              />
            </div>

            <div className="flex items-center justify-between border-t border-white/10 pt-3">
              <div>
                <div className="flex items-center gap-1 font-medium">
                  <Zap className="h-3.5 w-3.5 text-[#34D399]" /> 手动开启中继加速
                </div>
                <div className="text-[11px] text-white/55">默认关闭以走纯 P2P 直连；开启后优先走 TURN 60fps 加速，不可达自动降级 WS TCP</div>
              </div>
              <button
                type="button"
                onClick={() => switchTransportMode(!session.highSpeedTransit)}
                className={`er-switch sm dark-track ${session.highSpeedTransit ? 'on' : ''}`}
              />
            </div>
          </div>
          )}
        </div>
      )}

      {openPopover === 'peripheral' && (
        <div className="er-pop-in mx-auto mt-2 w-[340px] max-w-[calc(100vw-24px)] rounded-2xl border border-white/[0.12] bg-[#111827]/92 p-4 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded-xl border border-white/10 bg-[#0B101B]/65 px-3 py-2">
              <div>
                <div className="flex items-center gap-1.5 font-medium">
                  <Keyboard className="h-3.5 w-3.5 text-[#34D399]" /> 系统热键透传
                </div>
                <div className="text-[10px] text-white/55">开启后 Cmd+Tab / Spotlight 直接发往被控端</div>
              </div>
              <button
                type="button"
                onClick={toggleHotkeyPriority}
                className={`er-switch sm dark-track emerald ${hotkeyPassthrough ? 'on' : ''}`}
              />
            </div>
            <div>
              <div className="mb-1.5 text-[#94A3B8]">鼠标模式</div>
              <div className="space-y-1.5">
                {(
                  [
                    ['smart', '智能鼠标', '自适应软件使用场景'],
                    ['controller', '使用主控端鼠标', '更好的跟手性'],
                    ['controlled', '使用被控端鼠标', '更好的游戏兼容性'],
                  ] as [MouseMode, string, string][]
                ).map(([m, title, desc]) => (
                  <button
                    key={m}
                    onClick={() => updateSession({ mouseMode: m })}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left transition ${
                      session.mouseMode === m ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'bg-[#1A2336]/80 hover:bg-[#212C42]'
                    }`}
                  >
                    <span className="font-medium">{title}</span>
                    <span className="text-[11px] opacity-75">{desc}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2 border-t border-white/10 pt-2.5">
              <div className="flex items-center justify-between">
                <div>
                  <div>开启游戏鼠标模式（视角锁定）</div>
                  <div className="text-[10px] text-white/50">快捷键：Ctrl + Option + Enter 解锁鼠标</div>
                </div>
                <button
                  type="button"
                  onClick={() => updateSession({ gameMouseMode: !session.gameMouseMode })}
                  className={`er-switch sm dark-track ${session.gameMouseMode ? 'on' : ''}`}
                />
              </div>
              {session.gameMouseMode && (
                <div className="flex items-center gap-2.5 rounded-lg bg-white/5 px-2.5 py-1.5">
                  <span className="shrink-0 text-[11px] text-white/70">游戏鼠标速度</span>
                  <div className="flex-1">
                    <PrecisionSlider
                      compact
                      accent="emerald"
                      min={0.4}
                      max={2.5}
                      step={0.1}
                      value={session.gameMouseSpeed ?? 1}
                      ariaLabel="游戏鼠标速度"
                      onChange={(val) => updateSession({ gameMouseSpeed: val })}
                    />
                  </div>
                  <span className="font-metric w-9 text-right text-[11px] text-[#34D399]">
                    {(session.gameMouseSpeed ?? 1).toFixed(1)}x
                  </span>
                </div>
              )}
            </div>

            <div className="space-y-2 rounded-xl border border-white/10 bg-[#0B101B]/65 p-2.5">
              <div className="flex items-center justify-between text-[11px] text-[#94A3B8]">
                <span>移动端操作模式</span>
                <span className="font-metric text-[10px] text-[#93C5FD]">
                  {(session.touchInputMode || 'pointer') === 'pointer' ? '虚拟鼠标模式' : '触控模式'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {[
                  ['touch', '触控模式'],
                  ['pointer', '虚拟鼠标模式'],
                ].map(([tMode, tLabel]) => {
                  const active = (session.touchInputMode || 'pointer') === tMode
                  return (
                    <button
                      key={tMode}
                      type="button"
                      onClick={() => updateSession({ touchInputMode: tMode as 'pointer' | 'touch' })}
                      className={`rounded-lg py-1.5 text-[11px] font-medium transition ${
                        active ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]' : 'bg-[#1A2336] text-white/75 hover:bg-[#212C42]'
                      }`}
                    >
                      {tLabel}
                    </button>
                  )
                })}
              </div>
              {(session.touchInputMode || 'pointer') === 'pointer' && (
                <div className="flex items-center gap-2 pt-0.5">
                  <span className="text-[11px] text-white/65">指针灵敏度</span>
                  <div className="flex-1">
                    <PrecisionSlider
                      compact
                      accent="blue"
                      min={0.6}
                      max={2.5}
                      step={0.05}
                      value={session.touchPointerSpeed ?? 1.35}
                      ariaLabel="虚拟鼠标灵敏度"
                      onChange={(val) => updateSession({ touchPointerSpeed: val })}
                    />
                  </div>
                  <span className="font-metric w-9 text-right text-[11px] text-[#93C5FD]">
                    {(session.touchPointerSpeed ?? 1.35).toFixed(2)}x
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Gamepad2 className="h-3.5 w-3.5 text-[#34D399]" /> 虚拟游戏手柄 (Extended)
              </span>
              <button
                type="button"
                onClick={() => {
                  const next = !session.gamepadEnabled
                  updateSession({ gamepadEnabled: next })
                  pushToast('info', next ? '已映射虚拟 Xbox 手柄' : '已关闭虚拟手柄')
                }}
                className={`er-switch sm dark-track emerald ${session.gamepadEnabled ? 'on' : ''}`}
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Clipboard className="h-3.5 w-3.5 text-white/75" /> 双向剪贴板同步
              </span>
              <button
                type="button"
                onClick={() => updateSession({ clipboardSync: !session.clipboardSync })}
                className={`er-switch sm dark-track ${session.clipboardSync ? 'on' : ''}`}
              />
            </div>

            <div className="border-t border-white/10 pt-2.5">
              <div className="mb-1.5 flex items-center justify-between text-white/60">
                <span className="flex items-center gap-1">
                  <Keyboard className="h-3.5 w-3.5" /> 发送组合键
                </span>
                <button
                  onClick={toggleHotkeyPriority}
                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                    hotkeyPassthrough
                      ? 'bg-[#34D399]/20 text-[#34D399]'
                      : 'bg-white/10 text-white/70 hover:text-white'
                  }`}
                >
                  {hotkeyPassthrough ? '已开启热键透传' : '热键本机优先'}
                </button>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  ['Ctrl+Alt+Del', 'Ctrl+Alt+Del'],
                  ['Win+D', '显示桌面'],
                  ['Alt+Tab', '切换窗口'],
                  ['Screenshot', '远控截屏'],
                ].map(([cmd, label]) => (
                  <button
                    key={cmd}
                    onClick={() => onTriggerShortcut(cmd)}
                    className="rounded-lg bg-white/8 py-1.5 text-[11px] hover:bg-white/18"
                  >
                    {label}
                  </button>
                ))}
                <button
                  onClick={() => {
                    onLockRemote()
                    setOpenPopover(null)
                  }}
                  className="col-span-2 flex items-center justify-center gap-1 rounded-lg bg-white/8 py-1.5 text-[11px] hover:bg-white/18"
                >
                  <Lock className="h-3 w-3" /> 锁定被控端屏幕
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {openPopover === 'tools' && (
        <div className="er-pop-in mx-auto mt-2 w-[320px] max-w-[calc(100vw-24px)] rounded-2xl border border-white/[0.12] bg-[#111827]/92 p-4 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="font-semibold text-white/90">快捷工具箱</span>
            <button
              type="button"
              onClick={() => {
                const nextMode: WindowMode = session.windowMode === 'fill' ? 'adaptive' : 'fill'
                updateSession({ windowMode: nextMode })
                pushToast('info', nextMode === 'fill' ? '已切换为铺满画面（无黑边）' : '已切换为等比居中显示')
              }}
              className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition ${
                session.windowMode === 'fill'
                  ? 'bg-[#60A5FA] font-semibold text-[#0B0F17]'
                  : 'bg-[#1A2336] text-white/80 hover:bg-[#212C42]'
              }`}
            >
              {session.windowMode === 'fill' ? '画面：铺满' : '画面：等比'}
            </button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => {
                setOpenPopover(null)
                openFileTransfer(device.id)
              }}
              className="flex flex-col items-center gap-1.5 rounded-xl border border-white/10 bg-[#1A2336]/80 py-2.5 text-[11px] text-white/90 transition hover:bg-[#212C42]"
            >
              <FolderSync className="h-4 w-4 text-[#60A5FA]" />
              <span>文件传输</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpenPopover(null)
                openTerminal(device.id)
              }}
              className="flex flex-col items-center gap-1.5 rounded-xl border border-white/10 bg-[#1A2336]/80 py-2.5 text-[11px] text-white/90 transition hover:bg-[#212C42]"
            >
              <Terminal className="h-4 w-4 text-[#34D399]" />
              <span>远程终端</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpenPopover(null)
                openChrome(device.id)
              }}
              className="flex flex-col items-center gap-1.5 rounded-xl border border-white/10 bg-[#1A2336]/80 py-2.5 text-[11px] text-white/90 transition hover:bg-[#212C42]"
            >
              <Globe className="h-4 w-4 text-[#93C5FD]" />
              <span>远程浏览器</span>
            </button>

            {onToggleAnnotate && (
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null)
                  if (annotateMode) clearAnnotations()
                  onToggleAnnotate()
                }}
                className={`flex flex-col items-center gap-1.5 rounded-xl border py-2.5 text-[11px] transition ${
                  annotateMode
                    ? 'border-[#F87171]/60 bg-[#F87171]/25 text-white'
                    : 'border-white/10 bg-[#1A2336]/80 text-white/90 hover:bg-[#212C42]'
                }`}
              >
                <PenTool className="h-4 w-4 text-[#F87171]" />
                <span>{annotateMode ? '退出批注' : '屏幕批注'}</span>
              </button>
            )}

            {onToggleRecording && (
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null)
                  onToggleRecording()
                }}
                className={`flex flex-col items-center gap-1.5 rounded-xl border py-2.5 text-[11px] transition ${
                  isRecording
                    ? 'border-[#EF4444]/60 bg-[#EF4444]/25 text-white'
                    : 'border-white/10 bg-[#1A2336]/80 text-white/90 hover:bg-[#212C42]'
                }`}
              >
                <Video className="h-4 w-4 text-[#F472B6]" />
                <span>{isRecording ? '停止录屏' : '桌面录屏'}</span>
              </button>
            )}

            {!standaloneMode && onPopOutDesktop && (
              <button
                type="button"
                onClick={() => {
                  setOpenPopover(null)
                  onPopOutDesktop()
                }}
                className="flex flex-col items-center gap-1.5 rounded-xl border border-white/10 bg-[#1A2336]/80 py-2.5 text-[11px] text-white/90 transition hover:bg-[#212C42]"
              >
                <ExternalLink className="h-4 w-4 text-[#34D399]" />
                <span>独立新窗</span>
              </button>
            )}
          </div>

          <div className="mt-3 flex items-center gap-2 border-t border-white/10 pt-2.5">
            <button
              type="button"
              onClick={() => setOpenPopover('security')}
              className="flex flex-1 items-center justify-between rounded-xl bg-[#0B101B]/80 px-3 py-2 text-left transition hover:bg-[#1A2336]"
            >
              <span className="flex items-center gap-1.5 font-medium">
                {securityProtected ? (
                  <ShieldCheck className="h-4 w-4 text-[#10B981]" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-[#F59E0B]" />
                )}
                <span>隐私防窥与安全</span>
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  securityProtected ? 'bg-[#10B981]/20 text-[#34D399]' : 'bg-white/10 text-white/60'
                }`}
              >
                {securityProtected ? '已防护' : '设置 →'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setOpenPopover(null)
                onLockRemote()
              }}
              title="立即锁定被控端屏幕"
              className="shrink-0 rounded-xl bg-[#1A2336] p-2 text-white/85 transition hover:bg-[#212C42]"
            >
              <Lock className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {openPopover === 'security' && (
        <div className="er-pop-in mx-auto mt-2 max-h-[75dvh] w-[340px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-2xl border border-white/[0.12] bg-[#111827]/92 p-4 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setOpenPopover('tools')}
                className="flex items-center gap-0.5 rounded-lg bg-white/10 px-1.5 py-0.5 text-[11px] text-white/75 hover:bg-white/18 hover:text-white"
              >
                <ChevronLeft className="h-3 w-3" /> 工具
              </button>
              <span className="flex items-center gap-1.5 font-semibold">
                <Shield className="h-4 w-4 text-[#10B981]" /> 安全与防窥
              </span>
            </div>
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                securityProtected ? 'bg-[#10B981]/20 text-[#34D399]' : 'bg-[#F59E0B]/20 text-[#FBBF24]'
              }`}
            >
              {securityProtected ? '已防护' : '需关注'}
            </span>
          </div>

          <div className="space-y-3">
            <div>
              <div className="mb-1.5 text-[#94A3B8]">被控端防窥模式</div>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    ['off', '不启用'],
                    ['blank', '黑屏防护'],
                    ['closeScreen', '关闭显示屏'],
                    ['screensaver', '隐私屏保'],
                  ] as [PrivacyMode, string][]
                ).map(([pm, label]) => (
                  <button
                    key={pm}
                    onClick={() => {
                      toggleHostPrivacyScreen(pm, session.screensaverPreset)
                      pushToast(
                        'info',
                        pm === 'off' ? '被控端防窥模式已关闭' : `已启用被控端「${label}」防窥遮罩`
                      )
                    }}
                    className={`rounded-xl py-2 font-medium transition ${
                      session.privacyMode === pm ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'bg-[#1A2336]/80 hover:bg-[#212C42]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {session.privacyMode === 'screensaver' && (
              <div className="rounded-xl bg-[#1A2336]/60 p-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[11px] text-[#94A3B8]">
                  <span>隐私屏保预设</span>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={wallpaperInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={async (e) => {
                        const file = e.target.files?.[0]
                        e.target.value = ''
                        if (!file) return
                        try {
                          const dataUrl = await compressImageToDataUrl(file)
                          updateSettings({ customPrivacyWallpaper: dataUrl })
                          toggleHostPrivacyScreen('screensaver', 'custom', dataUrl)
                          pushToast('success', '已上传并应用自定义隐私屏保壁纸')
                        } catch (err: any) {
                          pushToast('error', err?.message || '壁纸处理失败')
                        }
                      }}
                    />
                    <button
                      onClick={() => wallpaperInputRef.current?.click()}
                      className="rounded bg-white/12 px-2 py-0.5 text-[10px] text-white/90 hover:bg-[#60A5FA] hover:text-[#0B0F17]"
                    >
                      自定义壁纸
                    </button>
                    {settings.customPrivacyWallpaper && (
                      <button
                        onClick={() => {
                          updateSettings({ customPrivacyWallpaper: '' })
                          toggleHostPrivacyScreen('screensaver', 'preset-brand', '')
                          pushToast('info', '已清除自定义壁纸')
                        }}
                        className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-[#F87171] hover:bg-white/20"
                      >
                        清除
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {PRIVACY_SCREENSAVER_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      onClick={() => toggleHostPrivacyScreen('screensaver', p.id)}
                      className={`h-10 rounded-lg border text-[10px] font-medium ${
                        session.screensaverPreset === p.id
                          ? 'border-[#34D399] ring-1 ring-[#34D399]'
                          : 'border-white/15'
                      }`}
                      style={{ background: p.bg }}
                    >
                      {p.name.slice(0, 4)}
                    </button>
                  ))}
                  {settings.customPrivacyWallpaper && (
                    <button
                      onClick={() =>
                        toggleHostPrivacyScreen('screensaver', 'custom', settings.customPrivacyWallpaper)
                      }
                      className={`h-10 rounded-lg border bg-cover bg-center text-[10px] font-semibold text-white drop-shadow ${
                        session.screensaverPreset === 'custom'
                          ? 'border-[#34D399] ring-1 ring-[#34D399]'
                          : 'border-white/15'
                      }`}
                      style={{ backgroundImage: `url("${settings.customPrivacyWallpaper}")` }}
                    >
                      自定义
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-center justify-between border-t border-white/10 pt-2.5">
              <span>被控静音（防止外放泄露）</span>
              <button
                type="button"
                onClick={() => {
                  const nextMute = !session.remoteMute
                  toggleHostMute(nextMute)
                  pushToast('info', nextMute ? '已静音被控端系统音频' : '已恢复被控端系统音频')
                }}
                className={`er-switch sm dark-track emerald ${session.remoteMute ? 'on' : ''}`}
              />
            </div>

            <div className="flex items-center justify-between">
              <span>结束远程自动锁屏</span>
              <button
                type="button"
                onClick={() => updateSession({ autoLockOnDisconnect: !session.autoLockOnDisconnect })}
                className={`er-switch sm dark-track ${session.autoLockOnDisconnect ? 'on' : ''}`}
              />
            </div>

            <div className="flex items-center justify-between border-t border-white/10 pt-2.5">
              <div>
                <div className="font-medium">Touch ID 远端解锁</div>
                <div className="text-[10px] text-white/50">
                  {hasUnlockPassword ? '验证本机指纹后自动填入开机/锁屏密码' : '请先在设备详情「锁屏密码托管」配置'}
                </div>
              </div>
              <button
                disabled={!hasUnlockPassword || unlockingTouchId}
                onClick={triggerTouchIdUnlock}
                className="inline-flex items-center gap-1 rounded-lg bg-[#60A5FA] px-2.5 py-1 text-[11px] font-semibold text-[#0B0F17] transition hover:brightness-110 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-white/40"
              >
                <Fingerprint className="h-3.5 w-3.5" />
                <span>{unlockingTouchId ? '验证中...' : '指纹解锁'}</span>
              </button>
            </div>

            <div className="flex items-center justify-between border-t border-white/10 pt-2.5">
              <span>切换操作模式</span>
              <button
                onClick={() =>
                  updateSession({ mode: session.mode === 'control' ? 'view' : 'control' })
                }
                className="inline-flex items-center gap-1 rounded-lg bg-[#1A2336] px-2.5 py-1 text-[11px] hover:bg-[#212C42]"
              >
                <Eye className="h-3 w-3" />
                {session.mode === 'control' ? '切为观看模式' : '恢复控制模式'}
              </button>
            </div>
          </div>
        </div>
      )}

      {openPopover === 'audio' && (
        <div className="er-pop-in mx-auto mt-2 w-72 max-w-[calc(100vw-24px)] rounded-2xl border border-white/[0.12] bg-[#111827]/90 p-4 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span>本机播放被控端声音</span>
              <button
                type="button"
                onClick={() => updateSession({ playRemoteAudio: !session.playRemoteAudio })}
                className={`er-switch sm dark-track ${session.playRemoteAudio ? 'on' : ''}`}
              />
            </div>

            <div className="flex items-center gap-3">
              <Volume2 className="h-4 w-4 shrink-0 text-white/70" />
              <div className="flex-1">
                <PrecisionSlider
                  compact
                  min={0}
                  max={100}
                  value={session.volume}
                  ariaLabel="远控音量"
                  onChange={(val) => updateSession({ volume: val })}
                />
              </div>
              <span className="font-metric w-8 text-right">{session.volume}%</span>
            </div>

            <div className="flex items-center justify-between border-t border-white/10 pt-2.5">
              <span className="flex items-center gap-1.5">
                <Wifi className="h-3.5 w-3.5 text-[#10B981]" /> 远程语音麦克风
              </span>
              <button
                type="button"
                onClick={() => toggleControllerMic(!session.micEnabled)}
                className={`er-switch sm dark-track emerald ${session.micEnabled ? 'on' : ''}`}
              />
            </div>
          </div>
        </div>
      )}

      {/* HDR vs TrueColor Authentic Conflict Modal */}
      {conflictModal && (
        <div className="er-backdrop-in er-no-drag fixed inset-0 z-[70] flex items-center justify-center bg-black/55 backdrop-blur-sm">
          <div className="er-pop-in w-[380px] rounded-2xl border border-white/[0.12] bg-[#111827]/95 p-6 text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
            <h3 className="font-display text-[16px] font-semibold">
              {conflictModal === 'enableTrueColor' ? '无法开启真彩' : '无法开启 HDR'}
            </h3>
            <p className="mt-2 text-[13px] leading-relaxed text-[#94A3B8]">
              被控端显卡暂时不支持同时开启 HDR 与真彩模式，我们将尽快优化。
            </p>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                onClick={() => setConflictModal(null)}
                className="rounded-xl border border-white/[0.10] bg-[#1A2336] px-4 py-2 text-[13px] font-medium text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  if (conflictModal === 'enableTrueColor') {
                    updateSession({ hdrEnabled: false, colorMode: 'trueColor' })
                    if (session.isRealStream) {
                      toggleNativeMediaEngine(true, 'hevc', { colorMode: 'trueColor', hdrEnabled: false })
                    } else {
                      pushToast('info', '已关闭 HDR 并开启真彩 4:4:4 模式')
                    }
                  } else {
                    updateSession({ colorMode: 'normal', hdrEnabled: true })
                    if (session.isRealStream) {
                      toggleNativeMediaEngine(true, 'hevc', { colorMode: 'normal', hdrEnabled: true })
                    } else {
                      pushToast('info', '已关闭真彩并开启 HDR10')
                    }
                  }
                  setConflictModal(null)
                }}
                className="rounded-xl bg-[#F8FAFC] px-4 py-2 text-[13px] font-semibold text-[#0B0F17] transition hover:bg-white"
              >
                {conflictModal === 'enableTrueColor' ? '关闭 HDR 并开启真彩' : '关闭真彩并开启 HDR'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Disconnect Confirmation Dialog (mirroring Screen.Window.Quit) */}
      {confirmDisconnect && (
        <div className="er-backdrop-in er-no-drag fixed inset-0 z-[75] flex items-center justify-center bg-black/55 backdrop-blur-sm">
          <div className="er-pop-in w-[360px] rounded-2xl border border-white/[0.12] bg-[#111827]/95 p-6 text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
            <h3 className="font-display text-[16px] font-semibold">退出远程连接</h3>
            <p className="mt-2 text-[13px] leading-relaxed text-[#94A3B8]">
              确定要退出与【{session.deviceName}】的远程连接吗？（防误触二次确认：断开后需重新握手建连）
            </p>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                onClick={() => setConfirmDisconnect(false)}
                className="rounded-xl border border-white/[0.10] bg-[#1A2336] px-4 py-2 text-[13px] font-medium text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  setConfirmDisconnect(false)
                  if (onCloseOverride) onCloseOverride()
                  else closeSession()
                }}
                className="rounded-xl bg-[#EF4444] px-4 py-2 text-[13px] font-semibold text-white hover:brightness-105"
              >
                确认断开
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
