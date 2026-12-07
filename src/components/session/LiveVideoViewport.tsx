import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  FolderDown,
  GripHorizontal,
  Hand,
  Keyboard,
  Loader2,
  Lock,
  Monitor,
  MousePointer2,
  PenTool,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  UploadCloud,
  WifiOff,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { RemoteSessionConfig } from '../../types/remote'
import { useApp } from '../../context/AppContext'
import { applyEdgeSnap, clampNormalizedPoint, transformKeyEvent } from '../../services/inputTransformer'
import {
  computeMobileControllerDisplaySpec,
  isMobileViewport,
} from '../../../shared/mobileResolution.mjs'
import { type MediaPacketPayload, NativeAudioPlayer, NativeMediaDecoder } from '../../services/nativeMediaDecoder'
import { matchesShortcut } from '../../utils/shortcutMatcher'
import {
  InteractiveGuidePayload,
  InteractiveGuideToast,
  isGuideDismissed,
  markGuideDismissed,
} from '../common/InteractiveGuideToast'
import { modShortcut } from '../../utils/platformKeys'

function extractModifiers(e: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}): string[] {
  const mods: string[] = []
  if (e.metaKey) mods.push('meta')
  if (e.ctrlKey) mods.push('ctrl')
  if (e.altKey) mods.push('alt')
  if (e.shiftKey) mods.push('shift')
  return mods
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(bin)
}

interface LiveVideoViewportProps {
  session: RemoteSessionConfig
  stream: MediaStream | null
  annotateMode?: boolean
  onScreenshotRef?: React.MutableRefObject<(() => Promise<void>) | null>
  onRegisterStreamGetter?: (getter: () => MediaStream | null) => void
}

export const LiveVideoViewport: React.FC<LiveVideoViewportProps> = ({
  session,
  stream,
  annotateMode = false,
  onScreenshotRef,
  onRegisterStreamGetter,
}) => {
  const {
    sendControlInput,
    devices,
    liveStats,
    relayFrame,
    settings,
    pushToast,
    openFileTransfer,
    createRemoteVirtualDisplay,
    remoteControlUntrusted,
    dismissRemoteUntrusted,
    requestRemoteOpenAccessibility,
    remoteCaptureUntrusted,
    dismissRemoteCaptureUntrusted,
    requestRemoteOpenScreenRecording,
    subscribeNativeMediaPackets,
    sendAnnotationStroke,
    clearAnnotations,
    connectionState,
    reconnectOverlay,
    closeSession,
    reconnectActiveSession,
    reconfigureRemoteStream,
    switchTransportMode,
    requestRemoteRpc,
    sendTransferTaskControl,
    updateSession,
    remoteCursor,
    connectStage,
    connectStartedAt,
    markFirstFrameRendered,
    updatePasteFileTransfer,
  } = useApp()

  const videoRef = useRef<HTMLVideoElement>(null)
  const relayCanvasRef = useRef<HTMLCanvasElement>(null)
  const nativeCanvasRef = useRef<HTMLCanvasElement>(null)
  const annotCanvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const imeInputRef = useRef<HTMLInputElement>(null)
  const lastMoveTsRef = useRef(0)
  const pendingMoveRef = useRef<{ nx: number; ny: number; dragging?: string; modifiers: string[] } | null>(
    null
  )
  const moveTimerRef = useRef<number | null>(null)
  const lastMouseNormRef = useRef<{ nx: number; ny: number }>({ nx: 0.5, ny: 0.5 })
  const pressedMouseButtonsRef = useRef<Set<string>>(new Set())
  const relResidualRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const pointerLockedRef = useRef(false)
  const [hasNativeFrame, setHasNativeFrame] = useState(false)
  const strokePointsRef = useRef<Array<{ nx: number; ny: number }>>([])
  const drawingRef = useRef(false)
  const pressedModifiersRef = useRef<Set<string>>(new Set())
  const viewPanDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  )

  const [pointerLocked, setPointerLocked] = useState(false)
  const [viewZoom, setViewZoom] = useState(1)
  const [viewPan, setViewPan] = useState({ x: 0, y: 0 })
  const [panFollowLocked, setPanFollowLocked] = useState(false)
  const [handPanMode, setHandPanMode] = useState(true)
  const [dragFileOver, setDragFileOver] = useState(false)
  const [pendingDropFiles, setPendingDropFiles] = useState<{ files: File[]; totalBytes: number } | null>(
    null
  )
  const [reverseDockOpen, setReverseDockOpen] = useState(false)
  const [creatingHeadlessDisplay, setCreatingHeadlessDisplay] = useState(false)
  const cursorRatioRef = useRef<{ rx: number; ry: number }>({ rx: 0.5, ry: 0.5 })
  const viewPanRef = useRef({ x: 0, y: 0 })
  const viewZoomRef = useRef(1)
  const triggerAutoPanRef = useRef<(() => void) | null>(null)
  const lastViewportSizeRef = useRef<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  })
  const [isTouchViewport, setIsTouchViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false
    const coarse = window.matchMedia?.('(pointer: coarse)')?.matches ?? false
    return isMobileViewport(window.innerWidth, window.innerHeight, coarse)
  })
  const virtualCursorPosRef = useRef<{ nx: number; ny: number }>({ nx: 0.5, ny: 0.5 })
  const virtualCursorElRef = useRef<HTMLDivElement | null>(null)
  const [dragLockActive, setDragLockActive] = useState(false)
  const dragLockRef = useRef(false)
  const [dockExpanded, setDockExpanded] = useState(true)
  const [keyboardBarOpen, setKeyboardBarOpen] = useState(false)
  const [stickyMods, setStickyMods] = useState<string[]>([])
  const stickyModsRef = useRef<string[]>([])
  const keyRepeatDelayTimerRef = useRef<number | null>(null)
  const keyRepeatTimerRef = useRef<number | null>(null)
  const orientReconfigTimerRef = useRef<number | null>(null)
  const lastOrientationRef = useRef<'portrait' | 'landscape'>(
    typeof window !== 'undefined' && window.innerHeight > window.innerWidth ? 'portrait' : 'landscape'
  )
  const wheelPadRef = useRef<{ lastY: number; lastX: number } | null>(null)
  const virtualBtnTouchIdsRef = useRef<Set<number>>(new Set())
  const [virtualLeftPressed, setVirtualLeftPressed] = useState(false)
  const [virtualRightPressed, setVirtualRightPressed] = useState(false)
  const [showVirtualMouseButtons, setShowVirtualMouseButtons] = useState(true)
  const [mousePadOffset, setMousePadOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const mousePadDragRef = useRef<{
    startX: number
    startY: number
    origX: number
    origY: number
  } | null>(null)

  const triggerHaptic = (ms = 10) => {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(ms)
      }
    } catch {
      // ignore unsupported vibrate environments
    }
  }
  const touchStateRef = useRef<{
    fingers: number
    mode: 'idle' | 'pending1' | 'drag' | 'pan' | 'pointer' | 'longpress' | 'pending2' | 'pinch' | 'scroll'
    startX: number
    startY: number
    lastX: number
    lastY: number
    startTime: number
    origPanX: number
    origPanY: number
    startDist: number
    startZoom: number
    startMidX: number
    startMidY: number
    lastMidX: number
    lastMidY: number
    longPressTimer: number | null
    lastTapTs: number
    lastTapX: number
    lastTapY: number
    pointerDragging: boolean
    pointerTapDragCandidate: boolean
    twoFingerMoved: boolean
    canvasOwnedDrag: boolean
  }>({
    fingers: 0,
    mode: 'idle',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    startTime: 0,
    origPanX: 0,
    origPanY: 0,
    startDist: 0,
    startZoom: 1,
    startMidX: 0,
    startMidY: 0,
    lastMidX: 0,
    lastMidY: 0,
    longPressTimer: null,
    lastTapTs: 0,
    lastTapX: 0,
    lastTapY: 0,
    pointerDragging: false,
    pointerTapDragCandidate: false,
    twoFingerMoved: false,
    canvasOwnedDrag: false,
  })
  const [annotColor, setAnnotColor] = useState('#FF3B30')
  const [annotWidth, setAnnotWidth] = useState(4)
  const [externalMouseActive, setExternalMouseActive] = useState(false)
  const [latencyNoticeDismissed, setLatencyNoticeDismissed] = useState(false)
  const [activeGuide, setActiveGuide] = useState<InteractiveGuidePayload | null>(null)
  const [connectElapsedSec, setConnectElapsedSec] = useState(0)
  const [nativeMetrics, setNativeMetrics] = useState<{
    res: string
    fps: number
    mbps: number
    rendererKind?: string
    route?: MediaPacketPayload['route']
    decodeRenderMs?: number
    displayP3?: boolean
  } | null>(null)

  const triggerGuide = (payload: InteractiveGuidePayload) => {
    if (isGuideDismissed(payload.id)) return
    setActiveGuide(payload)
  }

  const nativeDecoderRef = useRef<NativeMediaDecoder | null>(null)
  const audioPlayerRef = useRef<NativeAudioPlayer | null>(null)
  const nativeCountersRef = useRef<{
    frames: number
    bytes: number
    lastTs: number
    res: string
    rendererKind?: string
    route?: MediaPacketPayload['route']
    decodeRenderMs?: number
    displayP3?: boolean
    hasInitialMetric: boolean
  }>({
    frames: 0,
    bytes: 0,
    lastTs: Date.now(),
    res: '',
    hasInitialMetric: false,
  })
  const cursorCacheRef = useRef<Map<string, string>>(new Map())

  const isRelayMode = session.transportPath === 'relay-tcp' || (!stream && Boolean(relayFrame))
  const directLabel = liveStats?.iceProtocol === 'udp' ? 'P2P UDP 直连'
    : liveStats?.iceProtocol === 'tcp' ? 'P2P TCP 直连' : 'P2P 直连'
  const turn = session.transportPath === 'relay-turn' || liveStats?.transportPath === 'relay-turn'
  const nativeRouteLabel = nativeMetrics?.route === 'tunnel' ? '二进制中转'
    : nativeMetrics?.route === 'signaling' ? '信令中转' : turn ? 'TURN 中继' : directLabel
  const hasVisualFrame = Boolean(stream || (isRelayMode && relayFrame) || hasNativeFrame)

  useEffect(() => {
    if (hasVisualFrame) {
      markFirstFrameRendered()
    }
  }, [hasVisualFrame, markFirstFrameRendered])

  useEffect(() => {
    if (hasVisualFrame || !connectStartedAt) {
      setConnectElapsedSec(0)
      return
    }
    const tick = () => setConnectElapsedSec(Math.max(0, Math.floor((Date.now() - connectStartedAt) / 1000)))
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [connectStartedAt, hasVisualFrame])

  useEffect(() => {
    if (session.mouseMode === 'controlled' && session.mode === 'control') {
      triggerGuide({
        id: 'controlled_mouse',
        message: '已开启「使用被控端鼠标」：若需释放本机光标，请按',
        shortcut: settings.unlockMouseShortcut,
      })
    }
  }, [session.mode, session.mouseMode, settings.unlockMouseShortcut])

  useEffect(() => {
    if (pointerLocked && session.gameMouseMode) {
      triggerGuide({
        id: 'game_mouse_lock',
        message: '已锁定游戏视角光标，按 Esc 或',
        shortcut: settings.unlockMouseShortcut,
        suffix: '可退出锁定',
      })
    }
  }, [pointerLocked, session.gameMouseMode, settings.unlockMouseShortcut])

  useEffect(() => {
    if (session.toolbarHidden) {
      triggerGuide({
        id: 'fullscreen_toolbar_hidden',
        message: '悬浮工具栏已隐藏：移到屏幕顶部或按',
        shortcut: settings.toggleFullscreenShortcut,
        suffix: '切换窗口/工具栏',
      })
    }
  }, [session.toolbarHidden, settings.toggleFullscreenShortcut])

  useEffect(() => {
    if (!session.nativeEngineEnabled) {
      setHasNativeFrame(false)
      setNativeMetrics(null)
    }
  }, [session.nativeEngineEnabled])

  useEffect(() => {
    nativeDecoderRef.current?.setSharpness((session.sharpnessLevel ?? 35) / 100)
  }, [session.sharpnessLevel])

  // Native Hardware VideoDecoder + WebAudio PCM subscriber
  useEffect(() => {
    setHasNativeFrame(false)
    setNativeMetrics(null)
    nativeCountersRef.current = {
      frames: 0,
      bytes: 0,
      lastTs: Date.now(),
      res: '',
      hasInitialMetric: false,
    }
    const decoder = new NativeMediaDecoder((w, h, approxBytes, meta) => {
      setHasNativeFrame(true)
      const c = nativeCountersRef.current
      if (meta?.decodeRenderMs !== undefined) c.decodeRenderMs = meta.decodeRenderMs
      c.frames += 1
      c.bytes += approxBytes || 0
      c.res = `${w}×${h}`
      if (meta?.rendererKind) c.rendererKind = meta.rendererKind
      if (meta?.displayP3 !== undefined) c.displayP3 = meta.displayP3
      const now = Date.now()
      const dt = (now - c.lastTs) / 1000
      if (!c.hasInitialMetric || dt >= 1) {
        c.hasInitialMetric = true
        const safeDt = Math.max(dt, 0.25)
        setNativeMetrics({
          res: c.res,
          fps: dt >= 1 ? Math.round(c.frames / dt) : Math.min(session.fps || 60, Math.round(c.frames / safeDt)),
          mbps: Number(((c.bytes * 8) / safeDt / 1_000_000).toFixed(2)),
          route: c.route,
          decodeRenderMs: c.decodeRenderMs,
          rendererKind: c.rendererKind,
          displayP3: c.displayP3,
        })
        if (dt >= 1) {
          c.frames = 0
          c.bytes = 0
          c.lastTs = now
        }
      }
    }, () => sendControlInput({ type: 'request_keyframe' }))
    decoder.setSharpness((session.sharpnessLevel ?? 35) / 100)
    const audio = new NativeAudioPlayer()
    nativeDecoderRef.current = decoder
    audioPlayerRef.current = audio
    decoder.attachCanvas(nativeCanvasRef.current)
    audio.setConfig(Boolean(session.playRemoteAudio), session.volume)

    const unsub = subscribeNativeMediaPackets((pkt) => {
      if (pkt.packetType === 4) {
        if (pkt.codecId === 7) {
          if (pkt.bytes) audio.feedImaAdpcmBytes(pkt.bytes)
          else if (pkt.base64) audio.feedImaAdpcmBase64(pkt.base64)
        } else {
          if (pkt.bytes) audio.feedPcmInt16Bytes(pkt.bytes)
          else if (pkt.base64) audio.feedPcmInt16Base64(pkt.base64)
        }
      } else {
        const counters = nativeCountersRef.current
        if (counters.route !== pkt.route) counters.hasInitialMetric = false
        counters.route = pkt.route
        decoder.attachCanvas(nativeCanvasRef.current)
        decoder.decodeVideoPacket(pkt)
      }
    })
    return () => {
      unsub()
      decoder.dispose()
      audio.dispose()
      if (document.pointerLockElement === containerRef.current) {
        document.exitPointerLock?.()
      }
      window.easyRemoteNative?.setSystemHotkeyCapture?.(false).catch(() => {})
    }
  }, [session.sessionId, subscribeNativeMediaPackets])

  useEffect(() => {
    audioPlayerRef.current?.setConfig(
      Boolean(session.playRemoteAudio),
      session.volume
    )
  }, [session.playRemoteAudio, session.volume])

  // Game Mouse Pointer Lock sync (releasing Esc exits gameMouseMode cleanly so mouse can click toolbar)
  useEffect(() => {
    const onLockChange = () => {
      const wasLocked = pointerLockedRef.current
      const nowLocked = document.pointerLockElement === containerRef.current
      pointerLockedRef.current = nowLocked
      setPointerLocked(nowLocked)
      if (!nowLocked) {
        relResidualRef.current = { x: 0, y: 0 }
        if (wasLocked && session.gameMouseMode) {
          updateSession({ gameMouseMode: false })
        }
      }
    }
    document.addEventListener('pointerlockchange', onLockChange)
    return () => document.removeEventListener('pointerlockchange', onLockChange)
  }, [session.gameMouseMode, updateSession])

  useEffect(() => {
    if ((!session.gameMouseMode || session.mode === 'view') && document.pointerLockElement === containerRef.current) {
      document.exitPointerLock?.()
    }
  }, [session.gameMouseMode, session.mode])

  // Prevent stuck modifier keys AND stuck mouse buttons when window loses focus or button released outside viewport
  useEffect(() => {
    const releaseAllStuck = () => {
      if (moveTimerRef.current !== null) {
        window.clearTimeout(moveTimerRef.current)
        moveTimerRef.current = null
      }
      pendingMoveRef.current = null
      relResidualRef.current = { x: 0, y: 0 }
      if (document.pointerLockElement === containerRef.current) {
        document.exitPointerLock?.()
      }
      if (pressedModifiersRef.current.size > 0) {
        for (const code of pressedModifiersRef.current) {
          sendControlInput({ type: 'key_event', action: 'up', code, key: code, modifiers: [] })
        }
        pressedModifiersRef.current.clear()
      }
      if (pressedMouseButtonsRef.current.size > 0) {
        for (const button of pressedMouseButtonsRef.current) {
          sendControlInput({
            type: 'mouse_up',
            button,
            nx: lastMouseNormRef.current.nx,
            ny: lastMouseNormRef.current.ny,
            clickCount: 1,
          })
        }
        pressedMouseButtonsRef.current.clear()
        sendControlInput({ type: 'release_all_mouse' })
      }
    }
    const releaseGlobalMouseUp = (ev: MouseEvent) => {
      if (containerRef.current && containerRef.current.contains(ev.target as Node)) return
      if (pressedMouseButtonsRef.current.size === 0) return
      for (const button of pressedMouseButtonsRef.current) {
        sendControlInput({
          type: 'mouse_up',
          button,
          nx: lastMouseNormRef.current.nx,
          ny: lastMouseNormRef.current.ny,
          clickCount: 1,
        })
      }
      pressedMouseButtonsRef.current.clear()
    }
    window.addEventListener('blur', releaseAllStuck)
    window.addEventListener('mouseup', releaseGlobalMouseUp)
    return () => {
      window.removeEventListener('blur', releaseAllStuck)
      window.removeEventListener('mouseup', releaseGlobalMouseUp)
    }
  }, [sendControlInput])

  // Zoom bounds & Cursor-Follow Smooth Panning (Control + View modes, 50%–300%)
  const getPanBounds = (zoomVal = viewZoom) => {
    const container = containerRef.current
    const activeCanvas = hasNativeFrame
      ? nativeCanvasRef.current
      : isRelayMode
        ? relayCanvasRef.current
        : null
    const el: HTMLElement | null = activeCanvas || videoRef.current
    if (!container || !el) return { maxX: 0, maxY: 0 }
    const cw = container.clientWidth || 1
    const ch = container.clientHeight || 1
    const baseW = el.offsetWidth || cw
    const baseH = el.offsetHeight || ch
    return {
      maxX: Math.max(0, (baseW * zoomVal - cw) / 2),
      maxY: Math.max(0, (baseH * zoomVal - ch) / 2),
    }
  }

  const applyZoomWithAnchor = (nextZoomRaw: number, clientX?: number, clientY?: number) => {
    const nextZoom = Math.max(0.5, Math.min(3, Number(nextZoomRaw.toFixed(2))))
    const prevZoom = viewZoomRef.current || viewZoom
    const container = containerRef.current
    const { maxX, maxY } = getPanBounds(nextZoom)
    if (nextZoom <= 1 && session.windowMode !== 'actual') {
      viewPanRef.current = { x: 0, y: 0 }
      setViewPan({ x: 0, y: 0 })
      viewZoomRef.current = nextZoom
      setViewZoom(nextZoom)
      return
    }
    if (container && clientX !== undefined && clientY !== undefined && prevZoom > 0) {
      const rect = container.getBoundingClientRect()
      const cx = clientX - (rect.left + rect.width / 2)
      const cy = clientY - (rect.top + rect.height / 2)
      const ratio = nextZoom / prevZoom
      const rawX = cx - (cx - viewPanRef.current.x) * ratio
      const rawY = cy - (cy - viewPanRef.current.y) * ratio
      const clamped = {
        x: Math.max(-maxX, Math.min(maxX, rawX)),
        y: Math.max(-maxY, Math.min(maxY, rawY)),
      }
      viewPanRef.current = clamped
      setViewPan(clamped)
    } else {
      const clamped = {
        x: Math.max(-maxX, Math.min(maxX, viewPanRef.current.x)),
        y: Math.max(-maxY, Math.min(maxY, viewPanRef.current.y)),
      }
      viewPanRef.current = clamped
      setViewPan(clamped)
    }
    viewZoomRef.current = nextZoom
    setViewZoom(nextZoom)
  }

  useEffect(() => {
    viewZoomRef.current = viewZoom
  }, [viewZoom])

  const effectiveTouchMode: 'pointer' | 'touch' =
    session.touchInputMode || (isTouchViewport ? 'pointer' : 'touch')

  // Re-center / clamp pan smoothly on mobile orientation change while ignoring transient soft-keyboard shrinks
  useEffect(() => {
    const handleViewportResize = () => {
      const coarse = window.matchMedia?.('(pointer: coarse)')?.matches ?? false
      const mobileNow = isMobileViewport(window.innerWidth, window.innerHeight, coarse)
      setIsTouchViewport(mobileNow)
      const nextW = Number(window.visualViewport?.width || window.innerWidth || 0)
      const nextH = Number(window.visualViewport?.height || window.innerHeight || 0)
      const prev = lastViewportSizeRef.current
      if (prev.h > 0 && nextH < prev.h * 0.72 && Math.abs(nextW - prev.w) < 20) {
        return
      }
      lastViewportSizeRef.current = { w: nextW, h: nextH }
      const nextOrientation: 'portrait' | 'landscape' = nextH > nextW ? 'portrait' : 'landscape'
      if (
        mobileNow &&
        nextOrientation !== lastOrientationRef.current &&
        session.autoRotateMobileDisplay !== false &&
        session.isRealStream &&
        session.deviceOs === 'macos'
      ) {
        lastOrientationRef.current = nextOrientation
        if (orientReconfigTimerRef.current !== null) {
          window.clearTimeout(orientReconfigTimerRef.current)
        }
        orientReconfigTimerRef.current = window.setTimeout(() => {
          orientReconfigTimerRef.current = null
          const dpr = Math.max(1, Number(window.devicePixelRatio || 1))
          const spec = computeMobileControllerDisplaySpec({
            cssWidth: nextW || window.innerWidth,
            cssHeight: nextH || window.innerHeight,
            dpr,
            hiDPI: true,
            coarsePointer: coarse,
          })
          void reconfigureRemoteStream({
            width: spec.logicalWidth,
            height: spec.logicalHeight,
            fps: session.fps,
            maxBitrateMbps: session.customBitrateEnabled ? session.customBitrateMbps : undefined,
            followHost: false,
            useMobileVirtualDisplay: true,
            hiDPI: spec.hiDPI,
          })
        }, 550)
      } else {
        lastOrientationRef.current = nextOrientation
      }
      if (viewZoomRef.current <= 1 && session.windowMode !== 'actual') {
        viewPanRef.current = { x: 0, y: 0 }
        setViewPan({ x: 0, y: 0 })
      } else {
        const { maxX, maxY } = getPanBounds(viewZoomRef.current)
        const clamped = {
          x: Math.max(-maxX, Math.min(maxX, viewPanRef.current.x)),
          y: Math.max(-maxY, Math.min(maxY, viewPanRef.current.y)),
        }
        viewPanRef.current = clamped
        setViewPan(clamped)
      }
    }
    window.addEventListener('orientationchange', handleViewportResize)
    window.addEventListener('resize', handleViewportResize)
    window.visualViewport?.addEventListener('resize', handleViewportResize)
    return () => {
      if (orientReconfigTimerRef.current !== null) {
        window.clearTimeout(orientReconfigTimerRef.current)
        orientReconfigTimerRef.current = null
      }
      window.removeEventListener('orientationchange', handleViewportResize)
      window.removeEventListener('resize', handleViewportResize)
      window.visualViewport?.removeEventListener('resize', handleViewportResize)
    }
  }, [
    hasNativeFrame,
    isRelayMode,
    reconfigureRemoteStream,
    session.autoRotateMobileDisplay,
    session.customBitrateEnabled,
    session.customBitrateMbps,
    session.deviceOs,
    session.fps,
    session.isRealStream,
    session.windowMode,
  ])

  // Smooth cursor-follow panning loop when zoomed (>1x) or 1:1 actual viewport overflow (stops when converged)
  useEffect(() => {
    const canAutoPan =
      hasVisualFrame &&
      !panFollowLocked &&
      (viewZoom > 1 || session.windowMode === 'actual')
    if (!canAutoPan) {
      triggerAutoPanRef.current = null
      return
    }
    let rafId = 0
    let disposed = false
    const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
    const step = () => {
      rafId = 0
      if (disposed) return
      let needNext = false
      if (!viewPanDragRef.current) {
        const { maxX, maxY } = getPanBounds(viewZoom)
        if (maxX > 0.5 || maxY > 0.5) {
          const { rx, ry } = cursorRatioRef.current
          // 6% viewport edge buffer so cursor comfortably reaches screen corners
          const bx = clamp01((rx - 0.06) / 0.88)
          const by = clamp01((ry - 0.06) / 0.88)
          const targetX = (0.5 - bx) * 2 * maxX
          const targetY = (0.5 - by) * 2 * maxY
          const cur = viewPanRef.current
          const nextX = Math.abs(targetX - cur.x) < 0.35 ? targetX : cur.x + (targetX - cur.x) * 0.18
          const nextY = Math.abs(targetY - cur.y) < 0.35 ? targetY : cur.y + (targetY - cur.y) * 0.18
          if (Math.abs(nextX - cur.x) > 0.1 || Math.abs(nextY - cur.y) > 0.1) {
            viewPanRef.current = { x: nextX, y: nextY }
            setViewPan({ x: nextX, y: nextY })
            needNext = Math.abs(targetX - nextX) > 0.1 || Math.abs(targetY - nextY) > 0.1
          }
        }
      }
      if (needNext && !disposed) {
        rafId = window.requestAnimationFrame(step)
      }
    }
    const scheduleStep = () => {
      if (!disposed && rafId === 0) {
        rafId = window.requestAnimationFrame(step)
      }
    }
    triggerAutoPanRef.current = scheduleStep
    scheduleStep()
    return () => {
      disposed = true
      triggerAutoPanRef.current = null
      if (rafId !== 0) window.cancelAnimationFrame(rafId)
    }
  }, [hasVisualFrame, panFollowLocked, session.windowMode, viewZoom])

  // Non-passive native wheel listener: Zoom-to-Cursor (Meta+wheel or View mode) + trackpad pinch-zoom + 2D pixel scroll
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onNativeWheel = (e: WheelEvent) => {
      if (annotateMode || !hasVisualFrame) return
      const localZoomWheel =
        (e.metaKey && Math.abs(e.deltaY) > 0) ||
        (session.mode === 'view' && Math.abs(e.deltaY) > 0)
      if (localZoomWheel) {
        e.preventDefault()
        const deltaScale = e.deltaY < 0 ? 0.15 : -0.15
        applyZoomWithAnchor(viewZoom + deltaScale, e.clientX, e.clientY)
        return
      }
      if (session.mode === 'view') return
      e.preventDefault()
      const { nx, ny } = getNormalizedCoords(e)
      lastMouseNormRef.current = { nx, ny }
      if (e.ctrlKey && Math.abs(e.deltaY) > 0) {
        sendControlInput({
          type: 'gesture_zoom',
          delta: Number((-e.deltaY * 0.02).toFixed(3)),
          nx,
          ny,
        })
        return
      }
      const mult = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 240 : 1
      sendControlInput({
        type: 'mouse_wheel',
        dx: Math.round(-e.deltaX * mult),
        dy: Math.round(-e.deltaY * mult),
        nx,
        ny,
        modifiers: extractModifiers(e),
      })
    }
    el.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => el.removeEventListener('wheel', onNativeWheel)
  })

  // Dual-mode zoom shortcuts (Cmd/Ctrl + =/-/0)
  useEffect(() => {
    const onViewZoomKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        applyZoomWithAnchor(viewZoom + 0.25)
      } else if (e.key === '-') {
        e.preventDefault()
        applyZoomWithAnchor(viewZoom - 0.25)
      } else if (e.key === '0') {
        e.preventDefault()
        applyZoomWithAnchor(1)
      }
    }
    window.addEventListener('keydown', onViewZoomKey)
    return () => window.removeEventListener('keydown', onViewZoomKey)
  }, [viewZoom, session.windowMode])

  useEffect(() => {
    const el = videoRef.current
    if (el && stream) {
      el.srcObject = stream
      el.play().catch(() => {})
    }
  }, [stream])

  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    el.muted = !session.playRemoteAudio
    el.volume = Math.max(0, Math.min(1, (session.volume ?? 75) / 100))
  }, [session.volume, session.playRemoteAudio, stream])

  useEffect(() => {
    if (!relayFrame || !relayCanvasRef.current) return
    const canvas = relayCanvasRef.current
    const img = new Image()
    img.onload = () => {
      if (canvas.width !== img.width || canvas.height !== img.height) {
        canvas.width = img.width
        canvas.height = img.height
      }
      canvas.getContext('2d')?.drawImage(img, 0, 0)
    }
    img.src = relayFrame.dataUrl
  }, [relayFrame])

  // Real Remote Screenshot handler exposed to FloatingControlBar
  useEffect(() => {
    if (!onScreenshotRef) return
    onScreenshotRef.current = async () => {
      const cap = document.createElement('canvas')
      if (hasNativeFrame && nativeCanvasRef.current) {
        nativeDecoderRef.current?.prepareCanvasForCapture()
        cap.width = nativeCanvasRef.current.width || 1920
        cap.height = nativeCanvasRef.current.height || 1080
        cap.getContext('2d')?.drawImage(nativeCanvasRef.current, 0, 0)
      } else if (isRelayMode && relayCanvasRef.current) {
        cap.width = relayCanvasRef.current.width || 1280
        cap.height = relayCanvasRef.current.height || 720
        cap.getContext('2d')?.drawImage(relayCanvasRef.current, 0, 0)
      } else if (videoRef.current && videoRef.current.videoWidth > 0) {
        cap.width = videoRef.current.videoWidth
        cap.height = videoRef.current.videoHeight
        cap.getContext('2d')?.drawImage(videoRef.current, 0, 0)
      } else {
        pushToast('warning', '当前尚未接收到远端画面帧')
        return
      }
      const dataUrl = cap.toDataURL('image/png')
      const fileName = `EasyRemote_${session.deviceName.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}.png`
      const targetDir = settings.fileReceiveDir?.trim() || '~/Downloads/EasyRemote'
      if (window.easyRemoteNative?.saveScreenshot) {
        const res = await window.easyRemoteNative.saveScreenshot({ fileName, base64: dataUrl, targetDir })
        pushToast('success', `截图已保存至 ${res.path}`)
      } else {
        const a = document.createElement('a')
        a.href = dataUrl
        a.download = fileName
        a.click()
        pushToast('success', `截图 ${fileName} 已下载`)
      }
    }
    return () => {
      onScreenshotRef.current = null
    }
  }, [hasNativeFrame, isRelayMode, onScreenshotRef, pushToast, session.deviceName, settings.fileReceiveDir])

  useEffect(() => {
    if (!onRegisterStreamGetter) return
    onRegisterStreamGetter(() => {
      if (stream && stream.active) return stream
      const targetCanvas = hasNativeFrame
        ? nativeCanvasRef.current
        : isRelayMode
          ? relayCanvasRef.current
          : null
      if (targetCanvas && typeof (targetCanvas as any).captureStream === 'function') {
        return (targetCanvas as any).captureStream(30)
      }
      const vEl = videoRef.current as any
      if (vEl && typeof vEl.captureStream === 'function') {
        return vEl.captureStream(30)
      }
      return null
    })
  }, [hasNativeFrame, isRelayMode, onRegisterStreamGetter, stream])

  // Real Gamepad API polling when gamepadEnabled is ON
  useEffect(() => {
    if (!session.gamepadEnabled || session.mode === 'view') return
    let lastHash = ''
    const timer = window.setInterval(() => {
      const pads = navigator.getGamepads?.() || []
      const pad = pads.find((p) => p && p.connected)
      if (!pad) return
      const state = {
        axes: pad.axes.slice(0, 4).map((v) => Number(v.toFixed(2))),
        buttons: pad.buttons.slice(0, 16).map((b) => b.pressed),
      }
      const hash = JSON.stringify(state)
      if (hash !== lastHash) {
        lastHash = hash
        sendControlInput({ type: 'gamepad_state', ...state })
      }
    }, 33)
    return () => window.clearInterval(timer)
  }, [sendControlInput, session.gamepadEnabled, session.mode])

  const getVideoRenderRect = () => {
    const activeCanvas = hasNativeFrame
      ? nativeCanvasRef.current
      : isRelayMode
        ? relayCanvasRef.current
        : null
    const el: HTMLElement | null = activeCanvas || videoRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const vw = activeCanvas ? activeCanvas.width || rect.width : videoRef.current?.videoWidth || rect.width
    const vh = activeCanvas ? activeCanvas.height || rect.height : videoRef.current?.videoHeight || rect.height

    if (
      session.windowMode === 'actual' ||
      session.windowMode === 'fill' ||
      session.windowMode === 'small' ||
      vw <= 0 ||
      vh <= 0
    ) {
      return { rect, renderW: rect.width, renderH: rect.height, offsetX: 0, offsetY: 0 }
    }

    const elemRatio = rect.width / Math.max(1, rect.height)
    const videoRatio = vw / vh
    let renderW = rect.width
    let renderH = rect.height
    let offsetX = 0
    let offsetY = 0

    if (videoRatio > elemRatio) {
      renderW = rect.width
      renderH = rect.width / videoRatio
      offsetY = (rect.height - renderH) / 2
    } else {
      renderH = rect.height
      renderW = rect.height * videoRatio
      offsetX = (rect.width - renderW) / 2
    }
    return { rect, renderW, renderH, offsetX, offsetY }
  }

  const getNormalizedCoords = (e: { clientX: number; clientY: number }) => {
    const geom = getVideoRenderRect()
    if (!geom) return { nx: 0.5, ny: 0.5 }
    const { rect, renderW, renderH, offsetX, offsetY } = geom
    return applyEdgeSnap(
      (e.clientX - rect.left - offsetX) / Math.max(1, renderW),
      (e.clientY - rect.top - offsetY) / Math.max(1, renderH),
      renderW,
      renderH,
      2
    )
  }

  const drawLocalPreviewLine = (pts: Array<{ nx: number; ny: number }>) => {
    const c = annotCanvasRef.current
    if (!c || pts.length < 2) return
    if (c.width !== c.clientWidth || c.height !== c.clientHeight) {
      c.width = c.clientWidth
      c.height = c.clientHeight
    }
    const ctx = c.getContext('2d')
    if (!ctx) return
    const p0 = pts[pts.length - 2]
    const p1 = pts[pts.length - 1]
    ctx.strokeStyle = annotColor
    ctx.lineWidth = annotWidth
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(p0.nx * c.width, p0.ny * c.height)
    ctx.lineTo(p1.nx * c.width, p1.ny * c.height)
    ctx.stroke()
  }

  const mapButton = (btn: number) =>
    btn === 2 ? 'right' : btn === 1 ? 'middle' : btn === 3 ? 'back' : btn === 4 ? 'forward' : 'left'

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (containerRef.current) {
      const cRect = containerRef.current.getBoundingClientRect()
      if (cRect.width > 0 && cRect.height > 0) {
        cursorRatioRef.current = {
          rx: Math.max(0, Math.min(1, (e.clientX - cRect.left) / cRect.width)),
          ry: Math.max(0, Math.min(1, (e.clientY - cRect.top) / cRect.height)),
        }
        triggerAutoPanRef.current?.()
      }
    }
    if (session.mode === 'view' && viewPanDragRef.current) {
      const dx = e.clientX - viewPanDragRef.current.startX
      const dy = e.clientY - viewPanDragRef.current.startY
      const next = {
        x: Math.max(-1600, Math.min(1600, viewPanDragRef.current.origX + dx)),
        y: Math.max(-1200, Math.min(1200, viewPanDragRef.current.origY + dy)),
      }
      viewPanRef.current = next
      setViewPan(next)
      return
    }
    if (pointerLocked && session.gameMouseMode && session.mode === 'control' && hasVisualFrame) {
      const speed = session.gameMouseSpeed ?? 1
      const rawX = e.movementX * speed + relResidualRef.current.x
      const rawY = e.movementY * speed + relResidualRef.current.y
      const dx = Math.trunc(rawX)
      const dy = Math.trunc(rawY)
      relResidualRef.current = { x: rawX - dx, y: rawY - dy }
      if (dx !== 0 || dy !== 0) {
        sendControlInput({ type: 'mouse_move_relative', dx, dy })
      }
      return
    }
    const { nx, ny } = getNormalizedCoords(e)
    if (annotateMode && drawingRef.current) {
      strokePointsRef.current.push({ nx, ny })
      drawLocalPreviewLine(strokePointsRef.current)
      return
    }
    if (session.mode === 'view' || !hasVisualFrame) return
    lastMouseNormRef.current = { nx, ny }
    const dragging =
      e.buttons & 1
        ? 'left'
        : e.buttons & 2
          ? 'right'
          : e.buttons & 4
            ? 'middle'
            : e.buttons & 8
              ? 'back'
              : e.buttons & 16
                ? 'forward'
                : undefined
    const payload = { nx, ny, dragging, modifiers: extractModifiers(e) }
    const now = performance.now()
    if (now - lastMoveTsRef.current >= 3) {
      if (moveTimerRef.current !== null) {
        window.clearTimeout(moveTimerRef.current)
        moveTimerRef.current = null
      }
      pendingMoveRef.current = null
      lastMoveTsRef.current = now
      sendControlInput({ type: 'mouse_move', ...payload })
    } else {
      pendingMoveRef.current = payload
      if (moveTimerRef.current === null) {
        moveTimerRef.current = window.setTimeout(() => {
          moveTimerRef.current = null
          if (pendingMoveRef.current) {
            const latest = pendingMoveRef.current
            pendingMoveRef.current = null
            lastMoveTsRef.current = performance.now()
            sendControlInput({ type: 'mouse_move', ...latest })
          }
        }, Math.ceil(3 - (now - lastMoveTsRef.current)))
      }
    }
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    audioPlayerRef.current?.unlock()
    if (session.mode === 'control') {
      imeInputRef.current?.focus({ preventScroll: true })
    } else {
      containerRef.current?.focus({ preventScroll: true })
    }
    const { nx, ny } = getNormalizedCoords(e)
    lastMouseNormRef.current = { nx, ny }
    if (annotateMode) {
      drawingRef.current = true
      strokePointsRef.current = [{ nx, ny }]
      return
    }
    if (session.mode === 'view') {
      if (handPanMode && (viewZoom > 1 || session.windowMode === 'actual')) {
        viewPanDragRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          origX: viewPanRef.current.x,
          origY: viewPanRef.current.y,
        }
        return
      }
      triggerGuide({
        id: 'view_mode_click',
        message: '当前为观看模式，按',
        shortcut: 'Ctrl + Option + V',
        suffix: '切换回操控',
        actionLabel: '切回操控',
        onAction: () => updateSession({ mode: 'control' }),
      })
      return
    }
    if (!hasVisualFrame) return
    if (session.gameMouseMode && !pointerLocked) {
      containerRef.current?.requestPointerLock?.()
    }
    const btn = mapButton(e.button)
    pendingMoveRef.current = null
    pressedMouseButtonsRef.current.add(btn)
    sendControlInput({
      type: 'mouse_down',
      button: btn,
      nx,
      ny,
      clickCount: e.detail || 1,
      modifiers: extractModifiers(e),
    })
  }

  const handleMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (viewPanDragRef.current) {
      viewPanDragRef.current = null
      return
    }
    if (annotateMode && drawingRef.current) {
      drawingRef.current = false
      if (strokePointsRef.current.length >= 2) {
        sendAnnotationStroke({ color: annotColor, width: annotWidth, points: strokePointsRef.current })
      }
      strokePointsRef.current = []
      return
    }
    if (session.mode === 'view' || !hasVisualFrame) return
    const { nx, ny } = getNormalizedCoords(e)
    lastMouseNormRef.current = { nx, ny }
    const btn = mapButton(e.button)
    pendingMoveRef.current = null
    pressedMouseButtonsRef.current.delete(btn)
    sendControlInput({
      type: 'mouse_up',
      button: btn,
      nx,
      ny,
      clickCount: e.detail || 1,
      modifiers: extractModifiers(e),
    })
  }

  const syncVirtualCursorVisual = () => {
    const el = virtualCursorElRef.current
    const container = containerRef.current
    const geom = getVideoRenderRect()
    if (!container || !geom) return null
    const cRect = container.getBoundingClientRect()
    const px = geom.rect.left + geom.offsetX + virtualCursorPosRef.current.nx * geom.renderW - cRect.left
    const py = geom.rect.top + geom.offsetY + virtualCursorPosRef.current.ny * geom.renderH - cRect.top
    if (el) {
      el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`
    }
    return { px, py, cRect, geom }
  }

  useEffect(() => {
    dragLockRef.current = dragLockActive
  }, [dragLockActive])

  // Prevent mobile/tablet screen from dimming or sleeping during active remote session
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return
    let sentinel: { release: () => Promise<void> } | null = null
    let cancelled = false
    const acquireWakeLock = async () => {
      if (cancelled || document.visibilityState !== 'visible') return
      try {
        const wl = await (navigator as any).wakeLock?.request?.('screen')
        if (cancelled) {
          await wl?.release?.().catch(() => {})
          return
        }
        sentinel = wl || null
      } catch {
        // Ignore if battery saver / OS policy blocks wake lock
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void acquireWakeLock()
      }
    }
    void acquireWakeLock()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibility)
      void sentinel?.release?.().catch(() => {})
    }
  }, [session.sessionId])

  useEffect(() => {
    if (session.mode !== 'control' || effectiveTouchMode !== 'pointer' || !hasVisualFrame) {
      if (dragLockRef.current) {
        dragLockRef.current = false
        setDragLockActive(false)
        pressedMouseButtonsRef.current.delete('left')
        const { nx, ny } = virtualCursorPosRef.current
        sendControlInput({ type: 'mouse_up', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
      }
    }
  }, [effectiveTouchMode, hasVisualFrame, sendControlInput, session.mode])

  useEffect(() => {
    return () => {
      if (dragLockRef.current) {
        dragLockRef.current = false
        pressedMouseButtonsRef.current.delete('left')
        const { nx, ny } = virtualCursorPosRef.current
        sendControlInput({ type: 'mouse_up', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
      }
    }
  }, [sendControlInput])

  useEffect(() => {
    syncVirtualCursorVisual()
  })

  const emitVirtualCursorClick = (button: 'left' | 'right', clickCount = 1) => {
    if (button === 'right') triggerHaptic(14)
    const { nx, ny } = virtualCursorPosRef.current
    lastMouseNormRef.current = { nx, ny }
    sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
    sendControlInput({ type: 'mouse_down', button, nx, ny, clickCount, modifiers: [] })
    sendControlInput({ type: 'mouse_up', button, nx, ny, clickCount, modifiers: [] })
  }

  const getCanvasTouches = (touchList: React.TouchList): React.Touch[] => {
    const blocked = virtualBtnTouchIdsRef.current
    const out: React.Touch[] = []
    for (let i = 0; i < touchList.length; i += 1) {
      const t = touchList[i]
      if (t && !blocked.has(t.identifier)) out.push(t)
    }
    return out
  }

  const getVirtualButtonCoords = () =>
    effectiveTouchMode === 'pointer' ? virtualCursorPosRef.current : lastMouseNormRef.current

  const pressVirtualMouseButton = (button: 'left' | 'right', touchId?: number) => {
    triggerHaptic(button === 'right' ? 14 : 10)
    if (touchId !== undefined) virtualBtnTouchIdsRef.current.add(touchId)
    if (button === 'left') setVirtualLeftPressed(true)
    else setVirtualRightPressed(true)
    const { nx, ny } = getVirtualButtonCoords()
    lastMouseNormRef.current = { nx, ny }
    pressedMouseButtonsRef.current.add(button)
    sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
    sendControlInput({ type: 'mouse_down', button, nx, ny, clickCount: 1, modifiers: [] })
  }

  const releaseVirtualMouseButton = (button: 'left' | 'right', touchId?: number) => {
    if (touchId !== undefined) virtualBtnTouchIdsRef.current.delete(touchId)
    if (button === 'left') {
      setVirtualLeftPressed(false)
      if (dragLockRef.current) return
    } else {
      setVirtualRightPressed(false)
    }
    if (!pressedMouseButtonsRef.current.has(button)) return
    const { nx, ny } = getVirtualButtonCoords()
    lastMouseNormRef.current = { nx, ny }
    pressedMouseButtonsRef.current.delete(button)
    sendControlInput({ type: 'mouse_up', button, nx, ny, clickCount: 1, modifiers: [] })
  }

  const moveVirtualCursorByDelta = (
    dxPx: number,
    dyPx: number,
    draggingButton: 'left' | 'right' | null = null
  ) => {
    const geom = getVideoRenderRect()
    const renderW = Math.max(1, geom?.renderW || window.innerWidth || 1280)
    const renderH = Math.max(1, geom?.renderH || window.innerHeight || 720)
    const baseSpeed = session.touchPointerSpeed ?? 1.35
    const dist = Math.hypot(dxPx, dyPx)
    const accel = dist > 14 ? 1.45 : dist > 5 ? 1.15 : 0.92
    const gain = baseSpeed * accel
    const clamped = clampNormalizedPoint(
      virtualCursorPosRef.current.nx + (dxPx * gain) / renderW,
      virtualCursorPosRef.current.ny + (dyPx * gain) / renderH
    )
    const nextPt = applyEdgeSnap(clamped.nx, clamped.ny, renderW, renderH, 2)
    virtualCursorPosRef.current = nextPt
    lastMouseNormRef.current = nextPt

    const vis = syncVirtualCursorVisual()
    if (vis && viewZoomRef.current > 1 && !panFollowLocked) {
      const margin = 36
      let shiftX = 0
      let shiftY = 0
      if (vis.px < margin) shiftX = Math.min(28, margin - vis.px)
      else if (vis.px > vis.cRect.width - margin) shiftX = -Math.min(28, vis.px - (vis.cRect.width - margin))
      if (vis.py < margin) shiftY = Math.min(28, margin - vis.py)
      else if (vis.py > vis.cRect.height - 72) shiftY = -Math.min(28, vis.py - (vis.cRect.height - 72))
      if (shiftX !== 0 || shiftY !== 0) {
        const { maxX, maxY } = getPanBounds(viewZoomRef.current)
        const nextPan = {
          x: Math.max(-maxX, Math.min(maxX, viewPanRef.current.x + shiftX)),
          y: Math.max(-maxY, Math.min(maxY, viewPanRef.current.y + shiftY)),
        }
        viewPanRef.current = nextPan
        setViewPan(nextPan)
        syncVirtualCursorVisual()
      }
    }

    const now = performance.now()
    if (now - lastMoveTsRef.current >= 4) {
      lastMoveTsRef.current = now
      sendControlInput({
        type: 'mouse_move',
        nx: nextPt.nx,
        ny: nextPt.ny,
        ...(draggingButton ? { dragging: draggingButton } : {}),
        modifiers: [],
      })
    }
  }

  const toggleDragLock = () => {
    triggerHaptic(14)
    const next = !dragLockRef.current
    dragLockRef.current = next
    setDragLockActive(next)
    const { nx, ny } = virtualCursorPosRef.current
    lastMouseNormRef.current = { nx, ny }
    if (next) {
      pressedMouseButtonsRef.current.add('left')
      sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
      sendControlInput({ type: 'mouse_down', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
    } else {
      pressedMouseButtonsRef.current.delete('left')
      sendControlInput({ type: 'mouse_up', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
    }
  }

  const toggleStickyMod = (modToken: string) => {
    triggerHaptic(8)
    setStickyMods((prev) => {
      const next = prev.includes(modToken) ? prev.filter((m) => m !== modToken) : [...prev, modToken]
      stickyModsRef.current = next
      return next
    })
  }

  const stopKeyRepeat = () => {
    if (keyRepeatDelayTimerRef.current !== null) {
      window.clearTimeout(keyRepeatDelayTimerRef.current)
      keyRepeatDelayTimerRef.current = null
    }
    if (keyRepeatTimerRef.current !== null) {
      window.clearInterval(keyRepeatTimerRef.current)
      keyRepeatTimerRef.current = null
    }
  }

  useEffect(() => {
    return () => stopKeyRepeat()
  }, [])

  const triggerVirtualKey = (code: string, key: string, modifiers: string[] = [], keepSticky = false) => {
    const mergedMods = Array.from(new Set([...modifiers, ...stickyModsRef.current]))
    sendControlInput({ type: 'key_event', action: 'down', code, key, modifiers: mergedMods })
    window.setTimeout(() => {
      sendControlInput({ type: 'key_event', action: 'up', code, key, modifiers: mergedMods })
    }, 24)
    if (!keepSticky && stickyModsRef.current.length > 0) {
      stickyModsRef.current = []
      setStickyMods([])
    }
  }

  const startKeyRepeat = (code: string, key: string) => {
    stopKeyRepeat()
    triggerVirtualKey(code, key, [], true)
    keyRepeatDelayTimerRef.current = window.setTimeout(() => {
      keyRepeatDelayTimerRef.current = null
      keyRepeatTimerRef.current = window.setInterval(() => {
        triggerVirtualKey(code, key, [], true)
      }, 70)
    }, 350)
  }

  const clearTouchLongPress = () => {
    const s = touchStateRef.current
    if (s.longPressTimer !== null) {
      window.clearTimeout(s.longPressTimer)
      s.longPressTimer = null
    }
  }

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    audioPlayerRef.current?.unlock()
    if (!hasVisualFrame) return
    if (
      (e.target as HTMLElement | null)?.closest(
        'button, input, select, textarea, [role="slider"], [data-mobile-dock="true"]'
      )
    ) {
      return
    }
    const s = touchStateRef.current
    clearTouchLongPress()
    const activeTouches = getCanvasTouches(e.touches)
    if (activeTouches.length === 0) return
    const pointerActive = effectiveTouchMode === 'pointer' && session.mode === 'control' && !annotateMode

    if (activeTouches.length === 1) {
      const t = activeTouches[0]
      s.fingers = 1
      s.mode = 'pending1'
      s.startX = t.clientX
      s.startY = t.clientY
      s.lastX = t.clientX
      s.lastY = t.clientY
      s.startTime = Date.now()
      s.origPanX = viewPanRef.current.x
      s.origPanY = viewPanRef.current.y
      s.pointerDragging = false
      s.canvasOwnedDrag = false
      s.pointerTapDragCandidate = pointerActive && Date.now() - s.lastTapTs < 280

      if (session.mode === 'control' && !annotateMode && virtualBtnTouchIdsRef.current.size === 0) {
        const startClientX = t.clientX
        const startClientY = t.clientY
        s.longPressTimer = window.setTimeout(() => {
          s.longPressTimer = null
          if (touchStateRef.current.mode !== 'pending1') return
          touchStateRef.current.mode = 'longpress'
          if (pointerActive) {
            emitVirtualCursorClick('right', 1)
            return
          }
          const { nx, ny } = getNormalizedCoords({ clientX: startClientX, clientY: startClientY })
          lastMouseNormRef.current = { nx, ny }
          sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
          sendControlInput({ type: 'mouse_down', button: 'right', nx, ny, clickCount: 1, modifiers: [] })
          sendControlInput({ type: 'mouse_up', button: 'right', nx, ny, clickCount: 1, modifiers: [] })
        }, 420)
      }
      return
    }

    if (activeTouches.length >= 2) {
      if ((s.mode === 'drag' || s.pointerDragging) && s.canvasOwnedDrag) {
        const pt = s.pointerDragging
          ? virtualCursorPosRef.current
          : getNormalizedCoords({ clientX: s.lastX, clientY: s.lastY })
        s.pointerDragging = false
        s.canvasOwnedDrag = false
        pressedMouseButtonsRef.current.delete('left')
        sendControlInput({ type: 'mouse_up', button: 'left', nx: pt.nx, ny: pt.ny, clickCount: 1, modifiers: [] })
      }
      const t0 = activeTouches[0]
      const t1 = activeTouches[1]
      const midX = (t0.clientX + t1.clientX) / 2
      const midY = (t0.clientY + t1.clientY) / 2
      s.fingers = 2
      s.mode = 'pending2'
      s.startTime = Date.now()
      s.twoFingerMoved = false
      s.startDist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY))
      s.startZoom = viewZoomRef.current || 1
      s.origPanX = viewPanRef.current.x
      s.origPanY = viewPanRef.current.y
      s.startMidX = midX
      s.startMidY = midY
      s.lastMidX = midX
      s.lastMidY = midY
    }
  }

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!hasVisualFrame) return
    const s = touchStateRef.current
    const activeTouches = getCanvasTouches(e.touches)
    if (activeTouches.length === 0) return
    const pointerActive = effectiveTouchMode === 'pointer' && session.mode === 'control' && !annotateMode

    if (activeTouches.length >= 2) {
      e.preventDefault()
      clearTouchLongPress()
      const t0 = activeTouches[0]
      const t1 = activeTouches[1]
      const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY))
      const midX = (t0.clientX + t1.clientX) / 2
      const midY = (t0.clientY + t1.clientY) / 2

      if (Math.abs(dist - s.startDist) > 10 || Math.hypot(midX - s.startMidX, midY - s.startMidY) > 10) {
        s.twoFingerMoved = true
      }

      if (s.mode === 'pending2') {
        if (Math.abs(dist - s.startDist) > 12) {
          s.mode = 'pinch'
        } else if (Math.hypot(midX - s.startMidX, midY - s.startMidY) > 8) {
          s.mode = session.mode === 'control' ? 'scroll' : 'pinch'
        }
      }

      if (s.mode === 'pinch') {
        const nextZoom = Math.max(0.5, Math.min(3, s.startZoom * (dist / Math.max(10, s.startDist))))
        applyZoomWithAnchor(nextZoom, midX, midY)
        const { maxX, maxY } = getPanBounds(nextZoom)
        if (maxX > 0.5 || maxY > 0.5) {
          const nextPan = {
            x: Math.max(-maxX, Math.min(maxX, viewPanRef.current.x + (midX - s.lastMidX))),
            y: Math.max(-maxY, Math.min(maxY, viewPanRef.current.y + (midY - s.lastMidY))),
          }
          viewPanRef.current = nextPan
          setViewPan(nextPan)
        }
        syncVirtualCursorVisual()
      } else if (s.mode === 'scroll' && session.mode === 'control') {
        const dx = Math.round((midX - s.lastMidX) * 1.4)
        const dy = Math.round((midY - s.lastMidY) * 1.4)
        if (dx !== 0 || dy !== 0) {
          const pt = pointerActive ? virtualCursorPosRef.current : getNormalizedCoords({ clientX: midX, clientY: midY })
          sendControlInput({ type: 'mouse_wheel', dx, dy, nx: pt.nx, ny: pt.ny, modifiers: [] })
        }
      }
      s.lastMidX = midX
      s.lastMidY = midY
      return
    }

    if (activeTouches.length === 1) {
      const t = activeTouches[0]
      if (s.mode === 'longpress' || s.mode === 'pinch' || s.mode === 'scroll' || s.mode === 'pending2') {
        return
      }
      const moved = Math.hypot(t.clientX - s.startX, t.clientY - s.startY)
      const heldVirtualBtn: 'left' | 'right' | null =
        dragLockRef.current || s.pointerDragging || pressedMouseButtonsRef.current.has('left')
          ? 'left'
          : pressedMouseButtonsRef.current.has('right')
            ? 'right'
            : null

      if (pointerActive) {
        if (s.mode === 'pending1' && moved >= 4) {
          clearTouchLongPress()
          s.mode = 'pointer'
          if (s.pointerTapDragCandidate && !dragLockRef.current && !pressedMouseButtonsRef.current.has('left')) {
            s.pointerDragging = true
            s.canvasOwnedDrag = true
            const { nx, ny } = virtualCursorPosRef.current
            pressedMouseButtonsRef.current.add('left')
            sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
            sendControlInput({ type: 'mouse_down', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
          }
        }
        if (s.mode === 'pointer') {
          e.preventDefault()
          moveVirtualCursorByDelta(t.clientX - s.lastX, t.clientY - s.lastY, heldVirtualBtn)
        }
        s.lastX = t.clientX
        s.lastY = t.clientY
        return
      }

      if (s.mode === 'pending1' && moved >= 10) {
        clearTouchLongPress()
        if (heldVirtualBtn) {
          s.mode = 'drag'
          s.canvasOwnedDrag = false
        } else if (viewZoomRef.current > 1 || session.windowMode === 'actual' || session.mode === 'view') {
          s.mode = 'pan'
        } else if (session.mode === 'control') {
          s.mode = 'drag'
          s.canvasOwnedDrag = true
          const { nx, ny } = getNormalizedCoords({ clientX: s.startX, clientY: s.startY })
          lastMouseNormRef.current = { nx, ny }
          pressedMouseButtonsRef.current.add('left')
          sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
          sendControlInput({ type: 'mouse_down', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
        }
      }

      if (s.mode === 'pan') {
        e.preventDefault()
        const { maxX, maxY } = getPanBounds(viewZoomRef.current)
        const nextPan = {
          x: Math.max(-maxX, Math.min(maxX, s.origPanX + (t.clientX - s.startX))),
          y: Math.max(-maxY, Math.min(maxY, s.origPanY + (t.clientY - s.startY))),
        }
        viewPanRef.current = nextPan
        setViewPan(nextPan)
      } else if (s.mode === 'drag' && session.mode === 'control') {
        e.preventDefault()
        const { nx, ny } = getNormalizedCoords(t)
        lastMouseNormRef.current = { nx, ny }
        const now = performance.now()
        if (now - lastMoveTsRef.current >= 4) {
          lastMoveTsRef.current = now
          sendControlInput({
            type: 'mouse_move',
            nx,
            ny,
            dragging: heldVirtualBtn || 'left',
            modifiers: [],
          })
        }
      }
      s.lastX = t.clientX
      s.lastY = t.clientY
    }
  }

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const s = touchStateRef.current
    clearTouchLongPress()
    if (e.touches.length === 0 && virtualBtnTouchIdsRef.current.size > 0) {
      virtualBtnTouchIdsRef.current.clear()
    }
    const activeTouches = getCanvasTouches(e.touches)
    const pointerActive = effectiveTouchMode === 'pointer' && session.mode === 'control' && !annotateMode

    if (activeTouches.length === 0) {
      const changed = e.changedTouches[0]
      const endX = changed ? changed.clientX : s.lastX
      const endY = changed ? changed.clientY : s.lastY

      if (pointerActive) {
        if (s.mode === 'pending1' && Date.now() - s.startTime < 350 && hasVisualFrame) {
          const now = Date.now()
          const isDouble =
            now - s.lastTapTs < 320 && Math.hypot(endX - s.lastTapX, endY - s.lastTapY) < 28
          s.lastTapTs = now
          s.lastTapX = endX
          s.lastTapY = endY
          emitVirtualCursorClick('left', isDouble ? 2 : 1)
        } else if (s.mode === 'pointer' && s.pointerDragging && s.canvasOwnedDrag) {
          const { nx, ny } = virtualCursorPosRef.current
          lastMouseNormRef.current = { nx, ny }
          pressedMouseButtonsRef.current.delete('left')
          sendControlInput({ type: 'mouse_move', nx, ny, dragging: 'left', modifiers: [] })
          sendControlInput({ type: 'mouse_up', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
        } else if (s.mode === 'pending2' && !s.twoFingerMoved && Date.now() - s.startTime < 300) {
          emitVirtualCursorClick('right', 1)
        }
      } else {
        if (s.mode === 'pending1' && Date.now() - s.startTime < 350 && session.mode === 'control' && hasVisualFrame) {
          const now = Date.now()
          const isDouble =
            now - s.lastTapTs < 320 && Math.hypot(endX - s.lastTapX, endY - s.lastTapY) < 24
          s.lastTapTs = now
          s.lastTapX = endX
          s.lastTapY = endY
          const clickCount = isDouble ? 2 : 1
          const { nx, ny } = getNormalizedCoords({ clientX: endX, clientY: endY })
          lastMouseNormRef.current = { nx, ny }
          sendControlInput({ type: 'mouse_move', nx, ny, modifiers: [] })
          sendControlInput({ type: 'mouse_down', button: 'left', nx, ny, clickCount, modifiers: [] })
          sendControlInput({ type: 'mouse_up', button: 'left', nx, ny, clickCount, modifiers: [] })
        } else if (s.mode === 'drag' && s.canvasOwnedDrag) {
          const { nx, ny } = getNormalizedCoords({ clientX: endX, clientY: endY })
          lastMouseNormRef.current = { nx, ny }
          pressedMouseButtonsRef.current.delete('left')
          sendControlInput({ type: 'mouse_move', nx, ny, dragging: 'left', modifiers: [] })
          sendControlInput({ type: 'mouse_up', button: 'left', nx, ny, clickCount: 1, modifiers: [] })
        }
      }

      s.fingers = 0
      s.mode = 'idle'
      s.pointerDragging = false
      s.canvasOwnedDrag = false
      s.pointerTapDragCandidate = false
      s.twoFingerMoved = false
    } else {
      s.fingers = activeTouches.length
      if (s.mode === 'pinch' || s.mode === 'scroll') {
        s.mode = 'longpress'
      }
    }
  }

  const handleKeyEvent = (action: 'down' | 'up', e: React.KeyboardEvent<HTMLDivElement>) => {
    if (session.mode === 'view') {
      if (action === 'down' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        triggerGuide({
          id: 'view_mode_click',
          message: '当前为观看模式，按',
          shortcut: 'Ctrl + Option + V',
          suffix: '切换回操控',
          actionLabel: '切回操控',
          onAction: () => updateSession({ mode: 'control' }),
        })
      }
      return
    }
    if (!hasVisualFrame) return
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (settings.controllerOnlyShortcuts?.some((sc) => matchesShortcut(e.nativeEvent, sc))) {
      return
    }
    if (e.code.includes('Meta') || e.code.includes('Control') || e.code.includes('Alt') || e.code.includes('Shift')) {
      if (action === 'down') pressedModifiersRef.current.add(e.code)
      else pressedModifiersRef.current.delete(e.code)
    }
    const mapped = transformKeyEvent(e.nativeEvent, session.deviceOs, settings)
    if (!mapped.interceptLocal) return
    e.preventDefault()
    e.stopPropagation()
    sendControlInput({
      type: 'key_event',
      action,
      code: mapped.code,
      key: e.key,
      modifiers: mapped.modifiers,
    })
  }

  const uploadDroppedFiles = async (files: File[]) => {
    if (files.length === 0) return
    if (!session.isRealStream || !session.remoteClientId) {
      pushToast('warning', '当前会话未连接真实被控端文件通道')
      return
    }
    const targetDir = settings.fileReceiveDir?.trim() || '~/Downloads/EasyRemote'
    const CHUNK = 128 * 1024
    for (const file of files) {
      const txId = `drop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      try {
        await requestRemoteRpc(session.remoteClientId, 'fs:transfer_init', {
          transferId: txId,
          targetDir,
          fileName: file.name,
          totalBytes: file.size,
          conflict: 'rename',
        })
        const buf = new Uint8Array(await file.arrayBuffer())
        const started = Date.now()
        for (let offset = 0; offset < buf.length || buf.length === 0; offset += CHUNK) {
          const slice = buf.subarray(offset, offset + CHUNK)
          await requestRemoteRpc(session.remoteClientId, 'fs:transfer_chunk', {
            transferId: txId,
            offset,
            base64: uint8ToBase64(slice),
          })
          const sent = Math.min(buf.length, offset + slice.length)
          const speed = Number((sent / 1048576 / Math.max(0.05, (Date.now() - started) / 1000)).toFixed(1))
          sendTransferTaskControl('update', {
            id: txId,
            fileName: file.name,
            direction: 'upload',
            sizeBytes: file.size,
            progress: file.size > 0 ? Math.min(99, Math.round((sent / file.size) * 100)) : 99,
            speedMBps: speed,
            status: 'running',
            targetPath: targetDir,
          })
          updatePasteFileTransfer({
            id: txId,
            fileName: file.name,
            direction: 'upload',
            progress: file.size > 0 ? Math.min(99, Math.round((sent / file.size) * 100)) : 99,
            speedMBps: speed,
            totalBytes: file.size,
            status: 'running',
            targetPath: targetDir,
          })
          if (buf.length === 0) break
        }
        await requestRemoteRpc(session.remoteClientId, 'fs:transfer_complete', { transferId: txId })
        sendTransferTaskControl('update', {
          id: txId,
          fileName: file.name,
          direction: 'upload',
          sizeBytes: file.size,
          progress: 100,
          speedMBps: 0,
          status: 'done',
          targetPath: targetDir,
        })
        updatePasteFileTransfer({
          id: txId,
          fileName: file.name,
          direction: 'upload',
          progress: 100,
          speedMBps: 0,
          totalBytes: file.size,
          status: 'done',
          targetPath: targetDir,
        })
        pushToast('success', `已拖拽发送「${file.name}」到被控端 ${targetDir}`)
      } catch (err: any) {
        const rawErr = String(err?.message || '通道不可用')
        const detail = /ENOSPC|no space|disk full/i.test(rawErr)
          ? '被控端磁盘空间不足'
          : /EACCES|EPERM|permission denied/i.test(rawErr)
            ? '被控端目录无写入权限'
            : rawErr
        updatePasteFileTransfer({
          id: txId,
          fileName: file.name,
          direction: 'upload',
          progress: 0,
          speedMBps: 0,
          totalBytes: file.size,
          status: 'error',
          targetPath: targetDir,
          errorDetail: detail,
        })
        pushToast('error', `拖拽传输「${file.name}」失败：${detail}`)
      }
    }
  }

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragFileOver(false)
    if (settings.dragDropOverlay === false) return
    const files = Array.from(e.dataTransfer.files || [])
    if (files.length === 0) return
    if (!session.isRealStream || !session.remoteClientId) {
      pushToast('warning', '当前会话未连接真实被控端文件通道')
      return
    }
    const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0)
    if (files.length > 1 || totalBytes > 2 * 1024 * 1024) {
      setPendingDropFiles({ files, totalBytes })
      return
    }
    await uploadDroppedFiles(files)
  }

  const mediaClass =
    session.windowMode === 'actual'
      ? 'max-w-none shrink-0 select-none'
      : session.windowMode === 'fill' || session.windowMode === 'small'
        ? 'h-full w-full object-fill select-none'
        : 'h-full w-full object-contain select-none'

  const hideLocalCursor =
    session.mode === 'control' &&
    !annotateMode &&
    hasVisualFrame &&
    (session.mouseMode === 'controlled' ||
      pointerLocked ||
      (session.mouseMode === 'smart' && remoteCursor?.visible === false))

  const dynamicCursorCss = useMemo(() => {
    if (!remoteCursor?.pngBase64 || !remoteCursor.shapeHash) return undefined
    const cached = cursorCacheRef.current.get(remoteCursor.shapeHash)
    if (cached) return cached
    const val = `url("data:image/png;base64,${remoteCursor.pngBase64}") ${Math.max(0, Math.round(remoteCursor.hotspotX))} ${Math.max(0, Math.round(remoteCursor.hotspotY))}, auto`
    if (cursorCacheRef.current.size > 48) cursorCacheRef.current.clear()
    cursorCacheRef.current.set(remoteCursor.shapeHash, val)
    return val
  }, [remoteCursor])

  const cursorClass = annotateMode
    ? 'cursor-crosshair'
    : hideLocalCursor
      ? 'cursor-none'
      : session.mode === 'view' && handPanMode && viewZoom > 1
        ? viewPanDragRef.current
          ? 'cursor-grabbing'
          : 'cursor-grab'
        : ''

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      style={
        session.mode === 'control' && !annotateMode && !hideLocalCursor && dynamicCursorCss
          ? { cursor: dynamicCursorCss }
          : undefined
      }
      onMouseMove={handleMouseMove}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' && !externalMouseActive) setExternalMouseActive(true)
        else if (e.pointerType === 'touch' && externalMouseActive) setExternalMouseActive(false)
      }}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse' && !externalMouseActive) setExternalMouseActive(true)
        else if (e.pointerType === 'touch' && externalMouseActive) setExternalMouseActive(false)
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onAuxClick={(e) => {
        if (e.button === 3 || e.button === 4) {
          e.preventDefault()
          e.stopPropagation()
        }
      }}
      onDragOver={(e) => {
        if (settings.dragDropOverlay !== false && e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDragFileOver(true)
        }
      }}
      onDragLeave={() => setDragFileOver(false)}
      onDrop={handleDropFiles}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => handleKeyEvent('down', e)}
      onKeyUp={(e) => handleKeyEvent('up', e)}
      className={`relative flex h-full min-h-0 w-full min-w-0 touch-none items-center justify-center overflow-hidden bg-[#060910] outline-none ${cursorClass}`}
    >
      {/* Hidden IME Composition Input for Chinese/Unicode Direct Text Injection */}
      <input
        ref={imeInputRef}
        type="text"
        aria-hidden="true"
        tabIndex={-1}
        onCompositionEnd={(e) => {
          const txt = e.data || imeInputRef.current?.value || ''
          if (txt && session.mode === 'control' && hasVisualFrame) {
            sendControlInput({ type: 'text_input', text: txt })
          }
          if (imeInputRef.current) imeInputRef.current.value = ''
        }}
        onInput={(e) => {
          const el = e.currentTarget
          if (!(e.nativeEvent as InputEvent).isComposing && el.value) {
            if (isTouchViewport && session.mode === 'control' && hasVisualFrame) {
              sendControlInput({ type: 'text_input', text: el.value })
            }
            el.value = ''
          }
        }}
        className="pointer-events-none fixed -left-[9999px] top-0 h-px w-px opacity-0"
      />
      {remoteCaptureUntrusted && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="er-pop-in absolute left-1/2 top-16 z-35 flex w-max max-w-[calc(100%-32px)] -translate-x-1/2 items-center gap-3 rounded-2xl border border-[#EF4444]/50 bg-[#111827]/92 px-4 py-2.5 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl"
        >
          <ShieldAlert className="h-4 w-4 shrink-0 text-[#EF4444]" />
          <span>
            被控端 macOS 尚未授予 <strong>「录屏与系统录音」权限</strong>，系统仅采集其自身窗口（其余桌面为黑色）
          </span>
          <button
            onClick={requestRemoteOpenScreenRecording}
            className="flex shrink-0 items-center gap-1 rounded-lg bg-[#EF4444] px-3 py-1 font-semibold text-white hover:brightness-110"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            在被控端打开录屏设置
          </button>
          <button
            onClick={dismissRemoteCaptureUntrusted}
            className="rounded p-1 text-white/60 hover:bg-white/10 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {remoteControlUntrusted && !remoteCaptureUntrusted && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="er-pop-in absolute left-1/2 top-16 z-30 flex -translate-x-1/2 items-center gap-3 rounded-2xl border border-[#F59E0B]/45 bg-[#111827]/92 px-4 py-2.5 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl"
        >
          <ShieldAlert className="h-4 w-4 shrink-0 text-[#F59E0B]" />
          <span>
            被控端 macOS 尚未授予 <strong>Electron 辅助功能权限</strong>，鼠标点击与键盘输入被系统拦截
          </span>
          <button
            onClick={requestRemoteOpenAccessibility}
            className="flex shrink-0 items-center gap-1 rounded-lg bg-[#60A5FA] px-3 py-1 font-semibold text-[#0B0F17] hover:brightness-110"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            在被控端打开设置
          </button>
          <button
            onClick={dismissRemoteUntrusted}
            className="rounded p-1 text-white/60 hover:bg-white/10 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {annotateMode && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="er-pop-in pointer-events-auto absolute left-1/2 top-16 z-25 flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/[0.14] bg-[#111827]/90 px-3 py-1.5 text-[11px] font-medium text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl"
        >
          <PenTool className="h-3.5 w-3.5 text-[#EF4444]" />
          <div className="flex items-center gap-1.5">
            {['#FF3B30', '#10B981', '#60A5FA', '#FACC15', '#FFFFFF'].map((c) => (
              <button
                key={c}
                onClick={() => setAnnotColor(c)}
                title={`画笔颜色 ${c}`}
                className={`h-4 w-4 rounded-full border transition ${
                  annotColor === c ? 'scale-115 border-white ring-2 ring-white/60' : 'border-white/30'
                }`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
          <div className="h-3.5 w-px bg-white/15" />
          <div className="flex items-center gap-1">
            {[
              [2, '细'],
              [4, '中'],
              [8, '粗'],
            ].map(([w, label]) => (
              <button
                key={String(w)}
                onClick={() => setAnnotWidth(Number(w))}
                className={`rounded-full px-2 py-0.5 text-[10px] transition ${
                  annotWidth === w ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'text-white/75 hover:bg-white/10'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="h-3.5 w-px bg-white/15" />
          <button
            onClick={() => {
              clearAnnotations()
              const c = annotCanvasRef.current
              if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height)
            }}
            className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] text-white/90 hover:bg-[#EF4444]"
          >
            清空
          </button>
        </div>
      )}

      {dragFileOver && settings.dragDropOverlay !== false && (
        <div className="pointer-events-none absolute inset-4 z-30 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[#10B981] bg-[#070B14]/82 text-[#F8FAFC] backdrop-blur-md">
          <UploadCloud className="mb-2 h-10 w-10 text-[#10B981]" />
          <div className="font-display text-[15px] font-semibold">松开鼠标，直接发送文件到被控端</div>
          <div className="mt-1 text-[12px] text-[#94A3B8]">
            目标路径：{settings.fileReceiveDir?.trim() || '~/Downloads/EasyRemote'}
          </div>
        </div>
      )}

      {pointerLocked && session.gameMouseMode && (
        <div className="er-pop-in pointer-events-none absolute left-1/2 top-16 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-[#60A5FA]/40 bg-[#111827]/90 px-3.5 py-1 text-[11px] font-medium text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65)] backdrop-blur-xl">
          <span className="h-2 w-2 rounded-full bg-[#10B981]" />
          <span>游戏鼠标视角已锁定 · 按 Esc 或 Ctrl + Option + Enter 解锁鼠标</span>
        </div>
      )}

      <InteractiveGuideToast
        guide={activeGuide}
        onClose={() => setActiveGuide(null)}
        onNeverShow={(id) => {
          markGuideDismissed(id)
          setActiveGuide(null)
        }}
      />

      {liveStats && liveStats.rttMs > 120 && !latencyNoticeDismissed && hasVisualFrame && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="er-pop-in absolute left-1/2 top-16 z-25 flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-[#F59E0B]/45 bg-[#111827]/90 px-3.5 py-1.5 text-[11px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65)] backdrop-blur-xl"
        >
          <ShieldAlert className="h-3.5 w-3.5 text-[#F59E0B]" />
          <span>检测到当前 P2P 延迟较高 ({liveStats.rttMs}ms)，可手动开启中继加速</span>
          {!session.highSpeedTransit && (
            <button
              onClick={() => switchTransportMode(true)}
              className="rounded-full bg-[#60A5FA] px-2.5 py-0.5 text-[10px] font-semibold text-[#0B0F17] hover:brightness-110"
            >
              手动开启中继
            </button>
          )}
          <button
            onClick={() => setLatencyNoticeDismissed(true)}
            className="rounded-full p-0.5 text-white/60 hover:bg-white/10 hover:text-white"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div
        className="relative flex h-full w-full items-center justify-center"
        style={
          viewZoom !== 1 || viewPan.x !== 0 || viewPan.y !== 0
            ? { transform: `translate(${viewPan.x}px, ${viewPan.y}px) scale(${viewZoom})` }
            : undefined
        }
      >
        <canvas
          ref={nativeCanvasRef}
          className={`${hasNativeFrame ? 'block' : 'hidden'} ${mediaClass}`}
        />

        {hasVisualFrame && (
          <>
            {!hasNativeFrame && isRelayMode && <canvas ref={relayCanvasRef} className={mediaClass} />}
            {!hasNativeFrame && !isRelayMode && (
              <video
                ref={videoRef}
                autoPlay
                playsInline
                onLoadedData={() => markFirstFrameRendered()}
                muted={!session.playRemoteAudio}
                className={mediaClass}
              />
            )}
            <canvas
              ref={annotCanvasRef}
              className="pointer-events-none absolute inset-0 h-full w-full"
            />
          </>
        )}
      </div>

      {hasVisualFrame ? (
        <>
          {session.showNetworkHud !== false && (
            <div
              className={`pointer-events-none absolute left-4 flex transform-gpu items-center gap-2 rounded-full border border-[#34D399]/35 bg-[#0C0D10]/92 px-3 py-1 text-[11px] text-[#F4F5F7] ${
                isTouchViewport && session.mode === 'control'
                  ? dockExpanded
                    ? 'bottom-[74px] max-sm:hidden'
                    : 'bottom-[54px] max-sm:hidden'
                  : 'bottom-3'
              }`}
            >
              <Radio className="h-3.5 w-3.5 text-[#34D399]" />
              <span className="font-semibold text-[#34D399]">
                {hasNativeFrame
                  ? `ScreenCaptureKit · ${nativeRouteLabel}`
                  : isRelayMode ? 'WS TCP 应急中转' : turn ? 'TURN 60fps 加速中继' : directLabel}
              </span>
              {hasNativeFrame && nativeMetrics ? (
                <span className="font-metric text-white/85">
                  {nativeMetrics.res} · {nativeMetrics.fps} FPS · {nativeMetrics.mbps} Mbps
                  {nativeMetrics.route === 'rtc' && liveStats?.iceRttMs !== undefined ? ` · RTT ${liveStats.iceRttMs} ms` : ''}
                  {nativeMetrics.decodeRenderMs !== undefined ? ` · 解码渲染 ${nativeMetrics.decodeRenderMs.toFixed(1)} ms` : ''} ·{' '}
                  {(session.nativeCodec || 'h264').toUpperCase()} ·{' '}
                  {nativeMetrics.rendererKind === 'webgl2-cas' ? 'WebGL2 CAS' : 'Canvas2D'}
                  {nativeMetrics.displayP3 ? ' P3' : ''} + 48kHz Audio
                </span>
              ) : (
                liveStats && (
                  <span className="font-metric text-white/85">
                    {liveStats.resolution} · {liveStats.fps} FPS · {liveStats.bitrateMbps} Mbps ·{' '}
                    {liveStats.rttMs} ms
                    {liveStats.jitterMs !== undefined ? ` · Jitter ${liveStats.jitterMs}ms` : ''}
                    {liveStats.routeLabel ? ` · ${liveStats.routeLabel}` : ''}
                  </span>
                )
              )}
            </div>
          )}
          {isTouchViewport &&
            effectiveTouchMode === 'pointer' &&
            session.mode === 'control' &&
            !annotateMode &&
            !externalMouseActive &&
            remoteCursor?.visible !== false && (
            <div
              ref={virtualCursorElRef}
              aria-hidden="true"
              className="pointer-events-none absolute left-0 top-0 z-30 will-change-transform"
              style={{
                marginLeft: remoteCursor?.pngBase64 ? `-${Math.round(remoteCursor.hotspotX)}px` : '-3px',
                marginTop: remoteCursor?.pngBase64 ? `-${Math.round(remoteCursor.hotspotY)}px` : '-2px',
              }}
            >
              {remoteCursor?.pngBase64 ? (
                <img
                  src={`data:image/png;base64,${remoteCursor.pngBase64}`}
                  alt=""
                  width={remoteCursor.width || 20}
                  height={remoteCursor.height || 20}
                  className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.85)]"
                />
              ) : (
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.85)]"
                >
                  <path
                    d="M4 2.5L20 11.5L12.6 13.6L9.4 20.8L4 2.5Z"
                    fill="#FFFFFF"
                    stroke="#0B0F17"
                    strokeWidth="1.8"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
              {dragLockActive && (
                <span className="absolute -right-2 -top-1 h-2.5 w-2.5 rounded-full border border-[#0B0F17] bg-[#60A5FA] shadow" />
              )}
            </div>
          )}

          {(session.mode === 'view' || viewZoom !== 1 || session.windowMode === 'actual') && (
            <div
              data-mobile-dock="true"
              onMouseDown={(e) => e.stopPropagation()}
              onTouchStart={(e) => e.stopPropagation()}
              className={`er-pop-in absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/[0.14] bg-[#111827]/90 px-2.5 py-1 text-[11px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl ${
                isTouchViewport && session.mode === 'control'
                  ? dockExpanded
                    ? 'bottom-[74px]'
                    : 'bottom-[52px]'
                  : 'bottom-3'
              }`}
            >
              {session.mode === 'view' && (
                <button
                  onClick={() => setHandPanMode((v) => !v)}
                  title="拖拽浏览（缩放后可拖动画布）"
                  className={`flex items-center gap-1 rounded-full px-2 py-0.5 ${
                    handPanMode ? 'bg-[#60A5FA] text-[#0B0F17] font-semibold' : 'text-white/75 hover:bg-white/10'
                  }`}
                >
                  <Hand className="h-3 w-3" />
                  <span>拖拽</span>
                </button>
              )}
              <button
                onClick={() => applyZoomWithAnchor(viewZoom - 0.25)}
                title={`缩小 (${modShortcut('-')})`}
                className="rounded-full p-1 text-white/80 hover:bg-white/10"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => applyZoomWithAnchor(1)}
                title={`重置缩放 (${modShortcut('0')})`}
                className="font-metric min-w-[42px] text-center font-medium text-[#10B981]"
              >
                {Math.round(viewZoom * 100)}%
              </button>
              <button
                onClick={() => applyZoomWithAnchor(viewZoom + 0.25)}
                title={`放大 (${modShortcut('=')})`}
                className="rounded-full p-1 text-white/80 hover:bg-white/10"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              {(viewZoom > 1 || session.windowMode === 'actual') && (
                <>
                  <div className="mx-0.5 h-3.5 w-px bg-white/15" />
                  <button
                    onClick={() => setPanFollowLocked((v) => !v)}
                    title={panFollowLocked ? '恢复光标随动漫游' : '锁定当前漫游视角（暂停光标跟随）'}
                    className={`flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition ${
                      panFollowLocked
                        ? 'bg-[#F59E0B]/20 text-[#FBBF24]'
                        : 'bg-[#1A2336] text-[#93C5FD] hover:bg-[#212C42]'
                    }`}
                  >
                    {panFollowLocked ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                    <span>{panFollowLocked ? '视角已锁' : '光标漫游'}</span>
                  </button>
                </>
              )}
              {session.mode === 'view' && (
                <>
                  <div className="mx-0.5 h-3.5 w-px bg-white/15" />
                  <button
                    onClick={() => updateSession({ mode: 'control' })}
                    className="rounded-full bg-[#10B981]/20 px-2.5 py-0.5 font-medium text-[#34D399] hover:bg-[#10B981]/30"
                  >
                    切回操控
                  </button>
                </>
              )}
            </div>
          )}

          {/* In-Place Seamless Auto-Reconnect Overlay (preserves frozen video frame instead of kicking to home) */}
          {reconnectOverlay?.active && (
            <div
              data-mobile-dock="true"
              onMouseDown={(e) => e.stopPropagation()}
              onTouchStart={(e) => e.stopPropagation()}
              className="er-no-drag absolute inset-0 z-40 flex items-center justify-center bg-[#060910]/65 p-4 backdrop-blur-sm"
            >
              <div className="er-pop-in w-[360px] max-w-[calc(100vw-24px)] rounded-2xl border border-white/[0.14] bg-[#111827]/92 p-5 text-center text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.75)] backdrop-blur-xl">
                <Loader2 className="mx-auto mb-3 h-7 w-7 animate-spin text-[#60A5FA]" />
                <div className="text-[14px] font-semibold">正在无感重连桌面会话</div>
                <p className="mt-1 text-[12px] text-[#94A3B8]">{reconnectOverlay.message}</p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => switchTransportMode(true)}
                    className="rounded-xl bg-[#60A5FA] px-3.5 py-1.5 text-[12px] font-semibold text-[#0B0F17] hover:brightness-110"
                  >
                    立即切换中继
                  </button>
                  <button
                    type="button"
                    onClick={closeSession}
                    className="rounded-xl border border-white/[0.14] bg-[#1A2336] px-3.5 py-1.5 text-[12px] font-medium text-white/85 hover:bg-[#212C42]"
                  >
                    断开退出
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Ergonomic Draggable Floating Left/Right Virtual Mouse Pod (UU-style) */}
          {isTouchViewport &&
            session.mode === 'control' &&
            !annotateMode &&
            !externalMouseActive &&
            showVirtualMouseButtons && (
              <div
                data-virtual-mouse-pad="true"
                data-mobile-dock="true"
                style={{
                  transform: `translate3d(${mousePadOffset.x}px, ${mousePadOffset.y}px, 0)`,
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
                className="er-no-drag pointer-events-auto absolute bottom-[max(72px,calc(env(safe-area-inset-bottom)+62px))] right-3 z-30 flex flex-col items-center rounded-2xl border border-white/[0.16] bg-[#111827]/90 p-1.5 text-[#F8FAFC] shadow-[0_18px_42px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-xl"
              >
                <div
                  role="button"
                  tabIndex={-1}
                  title="拖动调整左右键位置"
                  onTouchStart={(e) => {
                    e.stopPropagation()
                    const t = e.touches[0]
                    if (!t) return
                    mousePadDragRef.current = {
                      startX: t.clientX,
                      startY: t.clientY,
                      origX: mousePadOffset.x,
                      origY: mousePadOffset.y,
                    }
                  }}
                  onTouchMove={(e) => {
                    e.stopPropagation()
                    e.preventDefault()
                    const drag = mousePadDragRef.current
                    const t = e.touches[0]
                    if (!drag || !t) return
                    const maxLeft = -Math.max(80, window.innerWidth - 190)
                    const maxUp = -Math.max(120, window.innerHeight - 190)
                    setMousePadOffset({
                      x: Math.max(maxLeft, Math.min(8, drag.origX + (t.clientX - drag.startX))),
                      y: Math.max(maxUp, Math.min(48, drag.origY + (t.clientY - drag.startY))),
                    })
                  }}
                  onTouchEnd={(e) => {
                    e.stopPropagation()
                    mousePadDragRef.current = null
                  }}
                  className="mb-1 flex w-full cursor-grab touch-none items-center justify-between px-1.5 py-0.5 text-[10px] text-white/50 active:cursor-grabbing"
                >
                  <span>虚拟按键</span>
                  <GripHorizontal className="h-3.5 w-3.5 text-white/60" />
                </div>

                <div className="flex items-stretch gap-1">
                  <button
                    type="button"
                    aria-label="虚拟鼠标左键"
                    onTouchStart={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const touch = e.changedTouches[0]
                      pressVirtualMouseButton('left', touch?.identifier)
                    }}
                    onTouchEnd={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const touch = e.changedTouches[0]
                      releaseVirtualMouseButton('left', touch?.identifier)
                    }}
                    onTouchCancel={(e) => {
                      e.stopPropagation()
                      const touch = e.changedTouches[0]
                      releaseVirtualMouseButton('left', touch?.identifier)
                    }}
                    onMouseDown={(e) => {
                      if (e.button !== 0) return
                      e.stopPropagation()
                      pressVirtualMouseButton('left')
                    }}
                    onMouseUp={(e) => {
                      if (e.button !== 0) return
                      e.stopPropagation()
                      releaseVirtualMouseButton('left')
                    }}
                    className={`flex h-11 min-w-[54px] touch-none select-none items-center justify-center rounded-xl border text-[12px] font-semibold transition ${
                      virtualLeftPressed || dragLockActive
                        ? 'border-[#93C5FD] bg-[#60A5FA] text-[#0B0F17] shadow-[0_0_16px_rgba(96,165,250,0.45)]'
                        : 'border-white/10 bg-[#1A2336]/95 text-white'
                    }`}
                  >
                    左键
                  </button>

                  <div
                    role="slider"
                    aria-label="中键滚轮条"
                    aria-valuenow={0}
                    onTouchStart={(e) => {
                      e.stopPropagation()
                      const t = e.touches[0]
                      if (!t) return
                      virtualBtnTouchIdsRef.current.add(t.identifier)
                      wheelPadRef.current = { lastX: t.clientX, lastY: t.clientY }
                    }}
                    onTouchMove={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const t = e.touches[0]
                      if (!t || !wheelPadRef.current) return
                      const dx = Math.round((t.clientX - wheelPadRef.current.lastX) * 1.5)
                      const dy = Math.round((t.clientY - wheelPadRef.current.lastY) * 1.8)
                      wheelPadRef.current = { lastX: t.clientX, lastY: t.clientY }
                      if (dx !== 0 || dy !== 0) {
                        const { nx, ny } = getVirtualButtonCoords()
                        sendControlInput({ type: 'mouse_wheel', dx, dy, nx, ny, modifiers: [] })
                      }
                    }}
                    onTouchEnd={(e) => {
                      e.stopPropagation()
                      const t = e.changedTouches[0]
                      if (t) virtualBtnTouchIdsRef.current.delete(t.identifier)
                      wheelPadRef.current = null
                    }}
                    onTouchCancel={(e) => {
                      e.stopPropagation()
                      const t = e.changedTouches[0]
                      if (t) virtualBtnTouchIdsRef.current.delete(t.identifier)
                      wheelPadRef.current = null
                    }}
                    className="flex h-11 w-6 touch-none select-none items-center justify-center rounded-lg border border-white/10 bg-[#0B101B] text-[11px] font-semibold text-[#93C5FD]"
                    title="上下滑动滚轮"
                  >
                    ⇅
                  </div>

                  <button
                    type="button"
                    aria-label="虚拟鼠标右键"
                    onTouchStart={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const touch = e.changedTouches[0]
                      pressVirtualMouseButton('right', touch?.identifier)
                    }}
                    onTouchEnd={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const touch = e.changedTouches[0]
                      releaseVirtualMouseButton('right', touch?.identifier)
                    }}
                    onTouchCancel={(e) => {
                      e.stopPropagation()
                      const touch = e.changedTouches[0]
                      releaseVirtualMouseButton('right', touch?.identifier)
                    }}
                    onMouseDown={(e) => {
                      if (e.button !== 0) return
                      e.stopPropagation()
                      pressVirtualMouseButton('right')
                    }}
                    onMouseUp={(e) => {
                      if (e.button !== 0) return
                      e.stopPropagation()
                      releaseVirtualMouseButton('right')
                    }}
                    className={`flex h-11 min-w-[54px] touch-none select-none items-center justify-center rounded-xl border text-[12px] font-semibold transition ${
                      virtualRightPressed
                        ? 'border-[#6EE7B7] bg-[#10B981] text-[#052E16] shadow-[0_0_16px_rgba(16,185,129,0.45)]'
                        : 'border-white/10 bg-[#1A2336]/95 text-white'
                    }`}
                  >
                    右键
                  </button>
                </div>
              </div>
            )}

          {/* Mobile Dual-Mode (Touch / Virtual Mouse) & Action Dock */}
          {isTouchViewport && session.mode === 'control' && !annotateMode && (
            <div
              data-mobile-dock="true"
              onMouseDown={(e) => e.stopPropagation()}
              onTouchStart={(e) => e.stopPropagation()}
              className="er-no-drag pointer-events-auto absolute bottom-[max(10px,env(safe-area-inset-bottom))] left-1/2 z-30 flex max-w-[calc(100vw-16px)] -translate-x-1/2 flex-col items-center gap-1.5"
            >
              {dockExpanded && keyboardBarOpen && (
                <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl border border-white/[0.12] bg-[#0B101B]/92 px-2 py-1.5 text-[11px] text-[#F8FAFC] shadow-[0_14px_34px_rgba(0,0,0,0.65)] backdrop-blur-xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {(
                    [
                      [session.deviceOs === 'macos' ? 'Cmd' : 'Ctrl', session.deviceOs === 'macos' ? 'meta' : 'ctrl'],
                      ['Shift', 'shift'],
                      ['Alt', 'alt'],
                    ] as Array<[string, string]>
                  ).map(([mLabel, mToken]) => {
                    const activeMod = stickyMods.includes(mToken)
                    return (
                      <button
                        key={mToken}
                        type="button"
                        onClick={() => toggleStickyMod(mToken)}
                        className={`shrink-0 rounded-lg px-2.5 py-1 font-semibold transition ${
                          activeMod
                            ? 'bg-[#60A5FA] text-[#0B0F17]'
                            : 'bg-[#1A2336] text-white/90 hover:bg-[#212C42]'
                        }`}
                      >
                        {mLabel}
                      </button>
                    )
                  })}
                  {(
                    [
                      ['Esc', 'Escape', 'Escape', []],
                      ['Tab', 'Tab', 'Tab', []],
                      ['复制', 'KeyC', 'c', [session.deviceOs === 'macos' ? 'meta' : 'ctrl']],
                      ['粘贴', 'KeyV', 'v', [session.deviceOs === 'macos' ? 'meta' : 'ctrl']],
                    ] as Array<[string, string, string, string[]]>
                  ).map(([label, code, key, mods]) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => triggerVirtualKey(code, key, mods)}
                      className="shrink-0 rounded-lg bg-[#1A2336] px-2.5 py-1 font-medium text-white/90 active:bg-[#60A5FA] active:text-[#0B0F17]"
                    >
                      {label}
                    </button>
                  ))}
                  {(
                    [
                      ['←', 'ArrowLeft', 'ArrowLeft'],
                      ['↑', 'ArrowUp', 'ArrowUp'],
                      ['↓', 'ArrowDown', 'ArrowDown'],
                      ['→', 'ArrowRight', 'ArrowRight'],
                      ['退格', 'Backspace', 'Backspace'],
                    ] as Array<[string, string, string]>
                  ).map(([rLabel, rCode, rKey]) => (
                    <button
                      key={rCode}
                      type="button"
                      onTouchStart={(e) => {
                        e.stopPropagation()
                        startKeyRepeat(rCode, rKey)
                      }}
                      onTouchEnd={(e) => {
                        e.stopPropagation()
                        stopKeyRepeat()
                        if (stickyModsRef.current.length > 0) {
                          stickyModsRef.current = []
                          setStickyMods([])
                        }
                      }}
                      onTouchCancel={(e) => {
                        e.stopPropagation()
                        stopKeyRepeat()
                      }}
                      className="shrink-0 rounded-lg bg-[#1A2336] px-2.5 py-1 font-medium text-white/90 active:bg-[#60A5FA] active:text-[#0B0F17]"
                    >
                      {rLabel}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => triggerVirtualKey('Enter', 'Enter', [])}
                    className="shrink-0 rounded-lg bg-[#1A2336] px-2.5 py-1 font-medium text-white/90 active:bg-[#60A5FA] active:text-[#0B0F17]"
                  >
                    回车
                  </button>
                  <button
                    type="button"
                    onClick={() => imeInputRef.current?.focus({ preventScroll: true })}
                    className="shrink-0 rounded-lg bg-[#60A5FA] px-2.5 py-1 font-semibold text-[#0B0F17]"
                  >
                    软键盘
                  </button>
                </div>
              )}

              {dockExpanded ? (
                <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-full border border-white/[0.14] bg-[#111827]/92 px-2 py-1 text-[11px] text-[#F8FAFC] shadow-[0_20px_50px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  <div className="flex shrink-0 items-center rounded-full bg-[#0B101B] p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic(8)
                        updateSession({ touchInputMode: 'touch' })
                      }}
                      className={`flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold transition ${
                        effectiveTouchMode === 'touch'
                          ? 'bg-[#10B981] text-[#052E16]'
                          : 'text-white/70 hover:text-white'
                      }`}
                    >
                      <Hand className="h-3 w-3" />
                      <span>触控模式</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic(8)
                        updateSession({ touchInputMode: 'pointer' })
                      }}
                      className={`flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold transition ${
                        effectiveTouchMode === 'pointer'
                          ? 'bg-[#60A5FA] text-[#0B0F17]'
                          : 'text-white/70 hover:text-white'
                      }`}
                    >
                      <MousePointer2 className="h-3 w-3" />
                      <span>虚拟鼠标</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic(8)
                      setShowVirtualMouseButtons((v) => !v)
                    }}
                    className={`shrink-0 rounded-full px-2.5 py-1 font-medium transition ${
                      showVirtualMouseButtons
                        ? 'bg-[#60A5FA]/25 text-[#93C5FD]'
                        : 'bg-[#1A2336] text-white/75'
                    }`}
                  >
                    左右键
                  </button>

                  {effectiveTouchMode === 'pointer' && (
                    <button
                      type="button"
                      onClick={toggleDragLock}
                      className={`flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                        dragLockActive
                          ? 'bg-[#F59E0B] font-semibold text-[#0B0F17]'
                          : 'bg-[#1A2336] text-white/85'
                      }`}
                    >
                      {dragLockActive ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                      <span>拖拽锁</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setKeyboardBarOpen((v) => !v)}
                    className={`flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 font-medium ${
                      keyboardBarOpen ? 'bg-[#60A5FA]/25 text-[#93C5FD]' : 'bg-[#1A2336] text-white/85'
                    }`}
                  >
                    <Keyboard className="h-3 w-3" />
                    <span>键盘</span>
                  </button>

                  <button
                    type="button"
                    title="收起虚拟鼠标条"
                    onClick={() => {
                      setKeyboardBarOpen(false)
                      setDockExpanded(false)
                    }}
                    className="shrink-0 rounded-full p-1 text-white/60 hover:bg-white/10 hover:text-white"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setDockExpanded(true)}
                  className="flex items-center gap-1 rounded-full border border-white/[0.14] bg-[#111827]/90 px-3 py-1 text-[11px] font-medium text-[#93C5FD] shadow-lg backdrop-blur-xl"
                >
                  <MousePointer2 className="h-3 w-3" />
                  <span>虚拟鼠标</span>
                  <ChevronUp className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {/* Multi-File / Large Drop Confirmation Bar */}
          {pendingDropFiles && (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              className="er-pop-in absolute bottom-14 left-1/2 z-35 flex -translate-x-1/2 items-center gap-3 rounded-2xl border border-[#60A5FA]/45 bg-[#111827]/92 px-4 py-2.5 text-[12px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl"
            >
              <UploadCloud className="h-4 w-4 shrink-0 text-[#60A5FA]" />
              <span>
                准备发送 <strong>{pendingDropFiles.files.length} 个文件</strong>（共{' '}
                {(pendingDropFiles.totalBytes / 1048576).toFixed(2)} MB）至被控端{' '}
                <code className="rounded bg-[#0B101B] px-1.5 py-0.5 text-[11px] text-[#93C5FD]">
                  {settings.fileReceiveDir?.trim() || '~/Downloads/EasyRemote'}
                </code>
              </span>
              <button
                onClick={async () => {
                  const batch = pendingDropFiles.files
                  setPendingDropFiles(null)
                  await uploadDroppedFiles(batch)
                }}
                className="rounded-lg bg-[#F8FAFC] px-3 py-1 text-[11px] font-semibold text-[#0B0F17] hover:bg-white"
              >
                确认发送
              </button>
              <button
                onClick={() => setPendingDropFiles(null)}
                className="rounded-lg border border-white/[0.10] bg-[#1A2336] px-2.5 py-1 text-[11px] text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]"
              >
                取消
              </button>
            </div>
          )}

          {/* Collapsible Right-Edge Reverse-Pull File Dock */}
          {session.windowMode !== 'small' && (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              onMouseEnter={() => setReverseDockOpen(true)}
              onMouseLeave={() => setReverseDockOpen(false)}
              className="absolute right-0 top-1/2 z-25 -translate-y-1/2"
            >
              {reverseDockOpen ? (
                <div className="er-pop-in flex flex-col gap-1.5 rounded-l-2xl border border-r-0 border-white/[0.14] bg-[#111827]/92 p-2.5 text-[11px] text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
                  <div className="text-[10px] font-semibold text-[#94A3B8]">反向文件传回</div>
                  <button
                    onClick={() => {
                      setReverseDockOpen(false)
                      openFileTransfer(session.deviceId)
                    }}
                    className="flex items-center gap-1.5 rounded-xl bg-[#60A5FA] px-3 py-1.5 font-semibold text-[#0B0F17] transition hover:brightness-110"
                  >
                    <FolderDown className="h-3.5 w-3.5" />
                    <span>从被控端拉取文件</span>
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setReverseDockOpen(true)}
                  title="展开反向文件传回面板"
                  className="flex transform-gpu items-center gap-0.5 rounded-l-xl border border-r-0 border-white/[0.12] bg-[#0C0D10]/92 px-1.5 py-2.5 text-[10px] font-medium text-[#9DA3B0] opacity-85 transition hover:opacity-100 hover:text-[#F4F5F7]"
                >
                  <ChevronLeft className="h-3 w-3" />
                  <span className="[writing-mode:vertical-rl]">传回</span>
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-[#F8FAFC]">
          {connectionState === 'failed' || connectionState === 'disconnected' ? (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              className="er-pop-in pointer-events-auto flex w-[360px] flex-col items-center rounded-2xl border border-white/[0.12] bg-[#111827]/92 p-6 text-center shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl"
            >
              <WifiOff className="mb-3 h-9 w-9 text-[#EF4444]" />
              <h4 className="font-display text-[15px] font-semibold">连接意外断开</h4>
              <p className="mt-1.5 text-[12px] text-[#94A3B8]">
                P2P 直连中断或当前网络受限，可重试 P2P 直连或手动开启中继加速
              </p>
              <div className="mt-4 flex gap-2.5">
                <button
                  onClick={reconnectActiveSession}
                  className="flex items-center gap-1.5 rounded-xl bg-[#60A5FA] px-4 py-2 text-[12px] font-semibold text-[#0B0F17] hover:brightness-110"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重新连接
                </button>
                <button
                  onClick={() => switchTransportMode(true)}
                  className="rounded-xl bg-[#1A2336] px-4 py-2 text-[12px] font-medium text-[#F8FAFC] hover:bg-[#212C42]"
                >
                  手动开启中继
                </button>
              </div>
            </div>
          ) : (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              className="er-pop-in pointer-events-auto w-[360px] rounded-2xl border border-white/[0.12] bg-[#111827]/92 p-5 shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <Loader2 className="h-5 w-5 animate-spin text-[#60A5FA]" />
                  <div>
                    <div className="font-display text-[14px] font-semibold text-[#F8FAFC]">
                      正在连接「{session.deviceName}」
                    </div>
                    <div className="text-[11px] text-[#94A3B8]">纯 P2P 优先（零中继流量）</div>
                  </div>
                </div>
                <span className="font-metric rounded-md border border-white/[0.10] bg-[#0B101B] px-2 py-0.5 text-[11px] font-semibold text-[#94A3B8]">
                  {connectElapsedSec}s
                </span>
              </div>

              <div className="mt-4 space-y-2">
                {(
                  [
                    ['signaling', '建立信令连接'],
                    ['ice_stun', '优选 STUN / 探测直连路径'],
                    ['negotiating', '建立加密媒体会话'],
                    ['first_frame', '等待首帧画面解码'],
                  ] as const
                ).map(([stageKey, stageLabel], idx) => {
                  const stageOrder = ['signaling', 'ice_stun', 'negotiating', 'first_frame', 'connected']
                  const curIdx = Math.max(0, stageOrder.indexOf(connectStage))
                  const isDone = idx < curIdx
                  const isActive = idx === curIdx
                  return (
                    <div
                      key={stageKey}
                      className={`flex items-center justify-between rounded-xl border px-3 py-2 text-[12px] ${
                        isActive
                          ? 'border-[#60A5FA]/45 bg-[#60A5FA]/15 text-[#F8FAFC]'
                          : isDone
                            ? 'border-[#10B981]/25 bg-[#10B981]/12 text-[#34D399]'
                            : 'border-white/[0.06] bg-[#0B101B] text-[#64748B]'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        {isDone ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#10B981]" />
                        ) : isActive ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#60A5FA]" />
                        ) : (
                          <span className="h-2 w-2 rounded-full bg-white/15" />
                        )}
                        <span className="font-medium">{stageLabel}</span>
                      </span>
                      <span className="font-metric text-[10px]">
                        {isDone ? '已完成' : isActive ? '进行中' : '等待中'}
                      </span>
                    </div>
                  )
                })}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-[#64748B]">若延迟较高或打洞受限，可切中继</span>
                <div className="flex items-center gap-2">
                  {(devices.find((d) => d.id === session.deviceId)?.monitors.length ?? 1) === 0 && (
                    <button
                      disabled={creatingHeadlessDisplay}
                      onClick={async () => {
                        setCreatingHeadlessDisplay(true)
                        try {
                          const res = await createRemoteVirtualDisplay({
                            width: 1920,
                            height: 1080,
                            refreshRate: 60,
                          })
                          if (res.ok) pushToast('success', `已为无显示器主机创建 1080P 虚拟屏 (ID: ${res.displayId})`)
                          else pushToast('warning', res.error || '创建虚拟屏受系统限制')
                        } finally {
                          setCreatingHeadlessDisplay(false)
                        }
                      }}
                      className="flex items-center gap-1 rounded-xl border border-[#10B981]/40 bg-[#10B981]/15 px-3 py-1.5 text-[11px] font-semibold text-[#34D399] transition hover:bg-[#10B981]/25 disabled:opacity-50"
                    >
                      <Monitor className="h-3.5 w-3.5" />
                      <span>{creatingHeadlessDisplay ? '创建中...' : '创建 Headless 虚拟屏'}</span>
                    </button>
                  )}
                  <button
                    onClick={() => switchTransportMode(true)}
                    className="rounded-xl border border-white/[0.12] bg-[#1A2336] px-3 py-1.5 text-[11px] font-semibold text-[#F8FAFC] transition hover:border-[#60A5FA] hover:text-[#93C5FD]"
                  >
                    手动开启中继加速
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
