import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, Loader2, Monitor, PictureInPicture2, Pin, Plus, ShieldCheck, X } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { Device } from '../../types/remote'
import { matchesShortcut } from '../../utils/shortcutMatcher'
import { FloatingControlBar } from './FloatingControlBar'
import { LiveVideoViewport } from './LiveVideoViewport'
import { PrecisionSlider } from '../common/SlidingControls'

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(bin)
}

export const RemoteSessionOverlay: React.FC<{ standaloneMode?: boolean; pipMode?: boolean }> = ({
  standaloneMode = false,
  pipMode = false,
}) => {
  const {
    activeSession,
    openSessions,
    devices,
    findDevice,
    settings,
    startSession,
    switchActiveSession,
    updateSession,
    closeSession,
    closeSessionById,
    liveMediaStream,
    sendControlInput,
    switchRemoteDisplay,
    clearAnnotations,
    openDesktopInNewWindow,
    openPipWindow,
    pushToast,
  } = useApp()
  const [handshakeDone, setHandshakeDone] = useState(false)
  const [annotateMode, setAnnotateMode] = useState(false)
  const [smallPos, setSmallPos] = useState<{ x: number; y: number } | null>(null)
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [isRecording, setIsRecording] = useState(false)
  const [recordingSec, setRecordingSec] = useState(0)
  const screenshotRef = useRef<(() => Promise<void>) | null>(null)
  const recordStreamGetterRef = useRef<(() => MediaStream | null) | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recordingIdRef = useRef<string | null>(null)
  const recordingChunksRef = useRef<Blob[]>([])
  const recordingTimerRef = useRef<number | null>(null)
  const recordingDeviceNameRef = useRef<string>('EasyRemote')
  const wasFullscreenRef = useRef(false)
  const wasTopMostRef = useRef(false)

  useEffect(() => {
    const shouldFullscreen = Boolean(
      activeSession &&
        !activeSession.minimized &&
        activeSession.windowMode !== 'small' &&
        activeSession.fullscreen
    )
    if (shouldFullscreen === wasFullscreenRef.current) return
    wasFullscreenRef.current = shouldFullscreen

    if (window.easyRemoteNative?.setWindowFullscreen) {
      window.easyRemoteNative.setWindowFullscreen(shouldFullscreen).catch(() => {})
    } else if (shouldFullscreen) {
      document.documentElement.requestFullscreen?.().catch(() => {})
    } else if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {})
    }
  }, [activeSession?.fullscreen, activeSession?.minimized, activeSession?.windowMode])

  useEffect(() => {
    const unsubNative = window.easyRemoteNative?.onFullscreenChanged?.(({ fullscreen }) => {
      wasFullscreenRef.current = fullscreen
      updateSession({ fullscreen })
    })
    const onWebFs = () => {
      if (!window.easyRemoteNative?.isElectron) {
        const isFs = Boolean(document.fullscreenElement)
        wasFullscreenRef.current = isFs
        updateSession({ fullscreen: isFs })
      }
    }
    document.addEventListener('fullscreenchange', onWebFs)
    return () => {
      unsubNative?.()
      document.removeEventListener('fullscreenchange', onWebFs)
      if (wasFullscreenRef.current) {
        wasFullscreenRef.current = false
        if (window.easyRemoteNative?.setWindowFullscreen) {
          window.easyRemoteNative.setWindowFullscreen(false).catch(() => {})
        } else if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {})
        }
      }
    }
  }, [updateSession])

  useEffect(() => {
    const shouldTopMost = Boolean(
      activeSession &&
        !activeSession.minimized &&
        (pipMode || activeSession.windowMode === 'small') &&
        activeSession.smallWindowTopMost
    )
    if (shouldTopMost === wasTopMostRef.current) return
    wasTopMostRef.current = shouldTopMost
    window.easyRemoteNative?.setWindowAlwaysOnTop?.(shouldTopMost).catch(() => {})
  }, [activeSession?.minimized, activeSession?.windowMode, activeSession?.smallWindowTopMost, pipMode])

  useEffect(() => {
    if (!pipMode || !activeSession) return
    window.easyRemoteNative?.setWindowOpacity?.(activeSession.smallWindowOpacity / 100).catch(() => {})
  }, [activeSession?.smallWindowOpacity, pipMode])

  // Global remote control function shortcuts (mirroring Setting.Keyboard.Function.*)
  const stopRecording = useCallback(() => {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current)
      recordingTimerRef.current = null
    }
    const rec = mediaRecorderRef.current
    if (rec && rec.state !== 'inactive') {
      rec.stop()
    } else {
      setIsRecording(false)
      setRecordingSec(0)
    }
  }, [])

  const toggleRecording = useCallback(async () => {
    if (isRecording) {
      stopRecording()
      return
    }
    const recStream = recordStreamGetterRef.current?.()
    if (!recStream) {
      pushToast('warning', '当前尚未接收到可录制的远程画面（请先等待画面出帧）')
      return
    }
    const candidates = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || ''
    const devLabel = (activeSession?.deviceName || 'EasyRemote').replace(/[^a-zA-Z0-9_-]/g, '_')
    recordingDeviceNameRef.current = devLabel
    const fileName = `EasyRemote_Rec_${devLabel}_${Date.now()}.webm`

    let recId: string | null = null
    if (window.easyRemoteNative?.recordingStart) {
      const startRes = await window.easyRemoteNative.recordingStart({
        fileName,
        baseDir: settings.fileReceiveDir?.trim() || '~/Downloads/EasyRemote',
      })
      if (!startRes?.ok || !startRes.recordingId) {
        pushToast('error', `启动录屏失败：${startRes?.error || '未知错误'}`)
        return
      }
      recId = startRes.recordingId
    }
    recordingIdRef.current = recId
    recordingChunksRef.current = []

    try {
      const recorder = new MediaRecorder(recStream, mimeType ? { mimeType } : undefined)
      mediaRecorderRef.current = recorder
      let pendingWrite = Promise.resolve()

      recorder.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size === 0) return
        if (recordingIdRef.current && window.easyRemoteNative?.recordingAppend) {
          const rid = recordingIdRef.current
          const blob = ev.data
          pendingWrite = pendingWrite.then(async () => {
            const bytes = new Uint8Array(await blob.arrayBuffer())
            await window.easyRemoteNative!.recordingAppend!({
              recordingId: rid,
              base64: bytesToBase64(bytes),
            })
          })
        } else {
          recordingChunksRef.current.push(ev.data)
        }
      }

      recorder.onstop = async () => {
        const rid = recordingIdRef.current
        recordingIdRef.current = null
        mediaRecorderRef.current = null
        setIsRecording(false)
        setRecordingSec(0)
        if (rid && window.easyRemoteNative?.recordingFinish) {
          await pendingWrite.catch(() => {})
          const fin = await window.easyRemoteNative.recordingFinish({ recordingId: rid }).catch(() => null)
          if (fin?.ok && fin.path) {
            pushToast('success', `录屏已保存至 ${fin.path}`)
          }
        } else if (recordingChunksRef.current.length > 0) {
          const outBlob = new Blob(recordingChunksRef.current, { type: mimeType || 'video/webm' })
          recordingChunksRef.current = []
          const url = URL.createObjectURL(outBlob)
          const a = document.createElement('a')
          a.href = url
          a.download = `EasyRemote_Rec_${recordingDeviceNameRef.current}_${Date.now()}.webm`
          a.click()
          URL.revokeObjectURL(url)
          pushToast('success', '录屏已保存并触发下载')
        }
      }

      recorder.start(1000)
      setIsRecording(true)
      setRecordingSec(0)
      recordingTimerRef.current = window.setInterval(() => {
        setRecordingSec((s) => s + 1)
      }, 1000)
      pushToast('info', '已开始录制远程桌面画面（再次点击可停止并保存）')
    } catch (err: any) {
      if (recId && window.easyRemoteNative?.recordingFinish) {
        window.easyRemoteNative.recordingFinish({ recordingId: recId }).catch(() => {})
      }
      recordingIdRef.current = null
      pushToast('error', `无法创建录屏编码器：${err?.message || '未知错误'}`)
    }
  }, [activeSession?.deviceName, isRecording, pushToast, stopRecording])

  useEffect(() => {
    if (!activeSession || activeSession.minimized) return
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (settings.toggleFullscreenShortcut && matchesShortcut(e, settings.toggleFullscreenShortcut)) {
        e.preventDefault()
        e.stopPropagation()
        updateSession({
          fullscreen: !activeSession.fullscreen,
          windowMode: activeSession.windowMode === 'small' ? 'fill' : activeSession.windowMode,
        })
        return
      }
      if (settings.unlockMouseShortcut && matchesShortcut(e, settings.unlockMouseShortcut)) {
        e.preventDefault()
        e.stopPropagation()
        if (document.pointerLockElement) {
          document.exitPointerLock?.()
        }
        updateSession({ gameMouseMode: false })
        pushToast('info', '已解锁被控端鼠标焦点')
        return
      }
      if (settings.toggleToolbarShortcut && matchesShortcut(e, settings.toggleToolbarShortcut)) {
        e.preventDefault()
        e.stopPropagation()
        const nextHidden = !activeSession.toolbarHidden
        updateSession({ toolbarHidden: nextHidden })
        pushToast(
          'info',
          nextHidden ? `已隐藏工具栏，按 ${settings.toggleToolbarShortcut} 恢复显示` : '已显示工具栏'
        )
        return
      }
      if (settings.cycleDisplayShortcut && matchesShortcut(e, settings.cycleDisplayShortcut)) {
        e.preventDefault()
        e.stopPropagation()
        const dev = findDevice(activeSession.deviceId)
        const mons = dev?.monitors || []
        if (mons.length <= 1) {
          pushToast('info', '当前远程窗口仅有 1 个屏幕，无需切换')
          return
        }
        const curIdx = Math.max(0, mons.findIndex((m) => m.id === activeSession.activeMonitorId))
        const nextIdx = (curIdx + 1) % mons.length
        updateSession({ activeMonitorId: mons[nextIdx].id })
        switchRemoteDisplay(nextIdx)
        pushToast('info', `已切换到「${mons[nextIdx].name}」`)
        return
      }
      if (!(e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey)) return
      const dev = findDevice(activeSession.deviceId)
      const mons = dev?.monitors || []

      if (e.code === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        const nextGame = !activeSession.gameMouseMode
        if (!nextGame && document.pointerLockElement) {
          document.exitPointerLock?.()
        }
        updateSession({ gameMouseMode: nextGame })
        pushToast('info', nextGame ? '已开启游戏鼠标模式（Ctrl+Opt+Enter 解锁）' : '已关闭游戏鼠标模式')
      } else if (e.code === 'KeyF') {
        e.preventDefault()
        e.stopPropagation()
        updateSession({
          fullscreen: !activeSession.fullscreen,
          windowMode: activeSession.windowMode === 'small' ? 'fill' : activeSession.windowMode,
        })
      } else if (e.code === 'KeyN') {
        e.preventDefault()
        e.stopPropagation()
        const nextHud = !(activeSession.showNetworkHud ?? true)
        updateSession({ showNetworkHud: nextHud })
        pushToast('info', nextHud ? '已常驻显示网络状态' : '已隐藏网络状态浮标')
      } else if (e.code === 'KeyV') {
        e.preventDefault()
        e.stopPropagation()
        const nextMode = activeSession.mode === 'control' ? 'view' : 'control'
        updateSession({ mode: nextMode })
        pushToast('info', nextMode === 'view' ? '已切换至观看模式（支持滚轮/缩放浏览）' : '已恢复远程操控模式')
      } else if (e.code === 'KeyS') {
        e.preventDefault()
        e.stopPropagation()
        updateSession({ windowMode: activeSession.windowMode === 'small' ? 'fill' : 'small' })
      } else if (e.code === 'KeyA') {
        e.preventDefault()
        e.stopPropagation()
        setAnnotateMode((prev) => {
          if (prev) clearAnnotations()
          return !prev
        })
      } else if (e.code === 'ArrowRight' || e.code === 'ArrowLeft') {
        e.preventDefault()
        e.stopPropagation()
        if (mons.length <= 1) {
          pushToast('info', '当前远程窗口仅有 1 个屏幕，无需切换')
          return
        }
        const curIdx = Math.max(0, mons.findIndex((m) => m.id === activeSession.activeMonitorId))
        const delta = e.code === 'ArrowRight' ? 1 : -1
        const nextIdx = (curIdx + delta + mons.length) % mons.length
        updateSession({ activeMonitorId: mons[nextIdx].id })
        switchRemoteDisplay(nextIdx)
        pushToast('info', `已切换到「${mons[nextIdx].name}」`)
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown, true)
    return () => window.removeEventListener('keydown', onGlobalKeyDown, true)
  }, [
    activeSession,
    clearAnnotations,
    findDevice,
    pushToast,
    settings.cycleDisplayShortcut,
    settings.toggleFullscreenShortcut,
    settings.toggleToolbarShortcut,
    settings.unlockMouseShortcut,
    switchRemoteDisplay,
    updateSession,
  ])

  useEffect(() => {
    if (!activeSession) {
      stopRecording()
      setHandshakeDone(false)
      setAnnotateMode(false)
      setSmallPos(null)
      if (wasTopMostRef.current) {
        wasTopMostRef.current = false
        window.easyRemoteNative?.setWindowAlwaysOnTop?.(false).catch(() => {})
      }
      return
    }
    if (activeSession.isRealStream) {
      setHandshakeDone(true)
      return
    }
    setHandshakeDone(false)
    const timer = setTimeout(() => setHandshakeDone(true), 650)
    return () => clearTimeout(timer)
  }, [activeSession?.deviceId, activeSession?.isRealStream])

  if (!activeSession || activeSession.minimized) return null

  const device: Device = findDevice(activeSession.deviceId) ?? {
    id: activeSession.deviceId,
    codeId: '412 889 310',
    name: activeSession.deviceName,
    os: activeSession.deviceOs,
    category: 'mine',
    status: 'online',
    wallpaper: 'linear-gradient(135deg, #172554 0%, #1D4ED8 60%, #06B6D4 100%)',
    specs: {
      cpu: 'AMD Ryzen 7 7700X',
      gpu: 'NVIDIA RTX 4070 12GB',
      memory: '32 GB DDR5',
      networkCard: '千兆有线网卡',
      osVersion: 'Windows 11',
    },
    monitors: [{ id: 'm1', name: '伙伴主屏幕', resolution: '2560×1440', refreshRate: 144, isPrimary: true }],
    quickApps: [],
    latencyMs: 18,
    ip: '218.76.42.19',
  }

  const isSmallWindow = !pipMode && activeSession.windowMode === 'small'
  const showTopTabBar =
    !isSmallWindow && !pipMode && !activeSession.toolbarHidden && (!activeSession.fullscreen || openSessions.length > 1)
  const openDeviceIds = new Set(openSessions.map((s) => s.deviceId))
  const switchableDevices = devices.filter(
    (d) =>
      d.id !== device.id &&
      !openDeviceIds.has(d.id) &&
      d.status === 'online' &&
      !(d.isLivePeer && d.allowSameAccountControl === false)
  )

  const startSmallWindowDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, input')) return
    e.preventDefault()
    const card = e.currentTarget.parentElement
    if (!card) return
    const rect = card.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const origX = smallPos?.x ?? rect.left
    const origY = smallPos?.y ?? rect.top
    const onMove = (ev: MouseEvent) => {
      const nextX = Math.max(8, Math.min(window.innerWidth - rect.width - 8, origX + ev.clientX - startX))
      const nextY = Math.max(8, Math.min(window.innerHeight - rect.height - 8, origY + ev.clientY - startY))
      setSmallPos({ x: nextX, y: nextY })
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div
      className={`er-no-drag fixed z-40 flex flex-col ${
        isSmallWindow
          ? 'er-pop-in h-[340px] w-[560px] overflow-hidden rounded-2xl border border-white/[0.14] bg-[#070B14] shadow-[0_24px_60px_rgba(0,0,0,0.68),inset_0_1px_0_rgba(255,255,255,0.10)]'
          : 'inset-0 bg-[#070B14] transition-opacity duration-200'
      }`}
      style={
        isSmallWindow
          ? {
              opacity: activeSession.smallWindowOpacity / 100,
              ...(smallPos ? { left: smallPos.x, top: smallPos.y } : { right: 24, bottom: 24 }),
            }
          : undefined
      }
    >
      {/* OS-Level PiP Top Bar (Frameless Always-on-Top Floating Window) */}
      {pipMode && (
        <div className="er-drag-region flex shrink-0 items-center justify-between border-b border-white/[0.10] bg-[#0B101B]/95 px-2.5 py-1.5 text-[11px] text-[#F8FAFC] backdrop-blur-xl select-none">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#10B981]" />
            <span className="truncate font-semibold">{device.name}</span>
            <span className="rounded bg-[#60A5FA]/18 px-1.5 py-0.5 text-[9px] font-semibold text-[#93C5FD]">
              PiP 置顶
            </span>
          </div>
          <div className="er-no-drag flex shrink-0 items-center gap-1.5">
            <div className="w-14">
              <PrecisionSlider
                compact
                min={40}
                max={100}
                value={activeSession.smallWindowOpacity}
                title={`小窗不透明度 ${activeSession.smallWindowOpacity}%`}
                ariaLabel="PiP 置顶小窗不透明度"
                onChange={(val) => updateSession({ smallWindowOpacity: val })}
              />
            </div>
            <button
              onClick={() => updateSession({ smallWindowTopMost: !activeSession.smallWindowTopMost })}
              title={activeSession.smallWindowTopMost ? '取消置顶' : '保持置顶'}
              className={`flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
                activeSession.smallWindowTopMost ? 'bg-[#10B981] text-[#0B0F17]' : 'bg-[#1A2336] text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]'
              }`}
            >
              <Pin className="h-3 w-3" />
            </button>
            {device.monitors.length > 1 && (
              <button
                onClick={() => {
                  const curIdx = Math.max(0, device.monitors.findIndex((m) => m.id === activeSession.activeMonitorId))
                  const nextIdx = (curIdx + 1) % device.monitors.length
                  updateSession({ activeMonitorId: device.monitors[nextIdx].id })
                  switchRemoteDisplay(nextIdx)
                }}
                title="切换屏幕"
                className="flex items-center rounded bg-[#1A2336] px-1.5 py-0.5 text-[10px] text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]"
              >
                <Monitor className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={async () => {
                await openDesktopInNewWindow(device)
                closeSession()
                window.close()
              }}
              className="rounded bg-[#F8FAFC] px-2 py-0.5 text-[10px] font-semibold text-[#0B0F17] hover:bg-white"
            >
              还原大窗
            </button>
            <button
              onClick={() => setConfirmClose(true)}
              className="rounded bg-[#EF4444]/90 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-[#EF4444]"
            >
              关闭
            </button>
          </div>
        </div>
      )}

      {/* Multi-Device WindowTab Bar */}
      {showTopTabBar && (
        <div
          className={`relative z-30 flex h-9 shrink-0 items-center justify-between gap-2 border-b border-white/[0.10] bg-[#0B101B] pr-3 text-[11px] text-[#94A3B8] select-none ${
            standaloneMode ? 'er-drag-region pl-[76px]' : 'pl-3'
          }`}
        >
          <div className="er-no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {(openSessions.length > 0 ? openSessions : [activeSession]).map((sess) => {
              const isActiveTab = sess.sessionId === activeSession.sessionId
              const tabDev = findDevice(sess.deviceId)
              const tabLatency = tabDev?.latencyMs || device.latencyMs || 11
              if (isActiveTab) {
                return (
                  <div
                    key={sess.sessionId}
                    className="flex max-w-[200px] shrink-0 items-center gap-1.5 rounded-lg border border-white/[0.14] bg-[#151D2C] px-2.5 py-1 text-[#F8FAFC]"
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[#10B981]" />
                    <span className="truncate font-semibold">{sess.deviceName || device.name}</span>
                    <span className="font-metric text-[10px] text-[#64748B]">{tabLatency}ms</span>
                    <button
                      onClick={() => setConfirmClose(true)}
                      title="断开当前设备会话"
                      className="ml-0.5 rounded p-0.5 text-[#64748B] transition hover:bg-white/[0.08] hover:text-[#EF4444]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )
              }
              return (
                <div
                  key={sess.sessionId}
                  className="group flex max-w-[180px] shrink-0 items-center rounded-lg border border-[#10B981]/30 bg-[#132234]/85 transition hover:border-[#10B981]/60 hover:bg-[#192D44]"
                >
                  <button
                    onClick={() => switchActiveSession(sess.sessionId)}
                    title={`秒切到已连接标签页「${sess.deviceName}」`}
                    className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1 text-[#CBD5E1] hover:text-[#F8FAFC]"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#34D399]" />
                    <span className="truncate font-medium">{sess.deviceName}</span>
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      closeSessionById(sess.sessionId)
                    }}
                    title={`断开「${sess.deviceName}」`}
                    className="mr-1 rounded p-0.5 text-[#64748B] transition hover:bg-white/[0.08] hover:text-[#EF4444]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )
            })}

            {switchableDevices.slice(0, 4).map((peer) => (
              <div
                key={peer.id}
                className="group flex shrink-0 items-center rounded-lg border border-white/[0.06] bg-[#151D2C]/70 transition hover:border-white/[0.14] hover:bg-[#1A2336]"
              >
                <button
                  onClick={() => startSession(peer, { mode: 'control' })}
                  title={`并行打开「${peer.name}」`}
                  className="flex max-w-[140px] items-center gap-1.5 px-2.5 py-1 text-[#94A3B8] hover:text-[#F8FAFC]"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#60A5FA]" />
                  <span className="truncate">{peer.name}</span>
                </button>
                <button
                  onClick={() => openDesktopInNewWindow(peer)}
                  title={`在新独立窗口并行打开「${peer.name}」`}
                  className="pr-1.5 text-[#64748B] opacity-70 transition hover:text-[#93C5FD] group-hover:opacity-100"
                >
                  <ExternalLink className="h-3 w-3" />
                </button>
              </div>
            ))}

            {switchableDevices.length > 0 && (
              <div className="relative shrink-0">
                <button
                  onClick={() => setTabMenuOpen((v) => !v)}
                  title="切换或并行打开其他在线设备"
                  className="flex h-6 w-6 items-center justify-center rounded-lg border border-white/[0.08] bg-[#151D2C] text-[#94A3B8] transition hover:bg-[#212C42] hover:text-[#F8FAFC]"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                {tabMenuOpen && (
                  <div className="er-pop-in absolute left-0 top-8 z-50 w-56 rounded-xl border border-white/[0.12] bg-[#111827]/95 p-1.5 shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
                      在线设备 ({switchableDevices.length})
                    </div>
                    {switchableDevices.map((peer) => (
                      <div
                        key={peer.id}
                        className="flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 hover:bg-[#1A2336]"
                      >
                        <button
                          onClick={() => {
                            setTabMenuOpen(false)
                            startSession(peer, { mode: 'control' })
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] text-[#F8FAFC]"
                        >
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#10B981]" />
                          <span className="truncate">{peer.name}</span>
                        </button>
                        <button
                          onClick={() => {
                            setTabMenuOpen(false)
                            openDesktopInNewWindow(peer)
                          }}
                          title="新窗并行打开"
                          className="rounded px-1.5 py-0.5 text-[10px] text-[#93C5FD] hover:bg-white/[0.08]"
                        >
                          新窗
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="er-no-drag flex shrink-0 items-center gap-1.5">
            <button
              onClick={async () => {
                if (isRecording) stopRecording()
                await openPipWindow(device)
              }}
              title="弹出系统级 Always-On-Top 置顶小窗（跨桌面/全屏悬浮盯屏）"
              className="flex items-center gap-1 rounded-lg border border-white/[0.10] bg-[#1A2336] px-2.5 py-1 text-[11px] font-medium text-[#F8FAFC] transition hover:border-[#60A5FA]/45 hover:bg-[#60A5FA]/18 hover:text-[#93C5FD]"
            >
              <PictureInPicture2 className="h-3.5 w-3.5 text-[#60A5FA]" />
              <span>OS 小窗</span>
            </button>
          </div>
        </div>
      )}

      {/* Floating Toolbar */}
      {!isSmallWindow && !pipMode && (
        <FloatingControlBar
          device={device}
          session={activeSession}
          annotateMode={annotateMode}
          onToggleAnnotate={() => setAnnotateMode((v) => !v)}
          isRecording={isRecording}
          recordingSec={recordingSec}
          onToggleRecording={toggleRecording}
          standaloneMode={standaloneMode}
          hasTopTabBar={showTopTabBar}
          onPopOutDesktop={async () => {
            if (isRecording) stopRecording()
            await openDesktopInNewWindow(device)
            closeSession()
          }}
          onCloseOverride={() => {
            if (isRecording) stopRecording()
            closeSession()
            if (standaloneMode) window.close()
          }}
          onLockRemote={() => {
            sendControlInput({ type: 'shortcut', combo: 'LockScreen' })
          }}
          onTriggerShortcut={(cmd) => {
            if (cmd === 'Screenshot' && screenshotRef.current) {
              screenshotRef.current()
              return
            }
            sendControlInput({ type: 'shortcut', combo: cmd })
          }}
        />
      )}

      {/* Small Window Mini Bar (Draggable + Always-on-Top + Opacity + Switch Screen) */}
      {isSmallWindow && (
        <div
          onMouseDown={startSmallWindowDrag}
          className="flex cursor-grab items-center justify-between border-b border-white/[0.10] bg-[#0B101B] px-3 py-2 text-[12px] text-[#F8FAFC] select-none active:cursor-grabbing"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#10B981]" />
            <span className="truncate font-medium">{device.name} (小窗模式)</span>
          </div>
          <div className="er-no-drag flex shrink-0 items-center gap-1.5">
            <div className="w-16">
              <PrecisionSlider
                compact
                min={40}
                max={100}
                value={activeSession.smallWindowOpacity}
                title={`小窗不透明度 ${activeSession.smallWindowOpacity}%`}
                ariaLabel="小窗不透明度"
                onChange={(val) => updateSession({ smallWindowOpacity: val })}
              />
            </div>
            <button
              onClick={() => updateSession({ smallWindowTopMost: !activeSession.smallWindowTopMost })}
              title={activeSession.smallWindowTopMost ? '取消窗口置顶' : '窗口置顶'}
              className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition ${
                activeSession.smallWindowTopMost ? 'bg-[#10B981] text-[#0B0F17]' : 'bg-[#1A2336] text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]'
              }`}
            >
              <Pin className="h-3 w-3" />
              <span>置顶</span>
            </button>
            {device.monitors.length > 1 && (
              <button
                onClick={() => {
                  const curIdx = Math.max(0, device.monitors.findIndex((m) => m.id === activeSession.activeMonitorId))
                  const nextIdx = (curIdx + 1) % device.monitors.length
                  updateSession({ activeMonitorId: device.monitors[nextIdx].id })
                  switchRemoteDisplay(nextIdx)
                }}
                title="切换屏幕"
                className="flex items-center gap-1 rounded bg-[#1A2336] px-1.5 py-0.5 text-[11px] text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]"
              >
                <Monitor className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={async () => {
                await openPipWindow(device)
                closeSession()
              }}
              title="弹出 OS 级无边框置顶小窗（支持跨桌面/全屏跟随）"
              className="flex items-center gap-1 rounded bg-[#60A5FA]/18 px-2 py-0.5 text-[11px] font-medium text-[#93C5FD] hover:bg-[#60A5FA]/30"
            >
              <PictureInPicture2 className="h-3 w-3" />
              <span>OS 小窗</span>
            </button>
            <button
              onClick={() => updateSession({ windowMode: 'fill' })}
              className="rounded bg-[#F8FAFC] px-2 py-0.5 text-[11px] font-semibold text-[#0B0F17] hover:bg-white"
            >
              退出小窗
            </button>
            <button
              onClick={closeSession}
              className="rounded bg-[#EF4444] px-2 py-0.5 text-[11px] font-semibold text-white hover:brightness-105"
            >
              断开
            </button>
          </div>
        </div>
      )}

      {/* Connection Handshake or Live Simulated Desktop */}
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        {!handshakeDone ? (
          <div className="flex h-full flex-col items-center justify-center bg-[#070B14] text-[#F8FAFC]">
            <div className="er-pop-in flex w-[360px] flex-col items-center rounded-2xl border border-white/[0.12] bg-[#111827]/90 p-6 text-center shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#60A5FA]/30 bg-[#60A5FA]/18 text-[#93C5FD]">
                <Loader2 className="h-7 w-7 animate-spin" />
              </div>
              <h3 className="font-display text-[16px] font-semibold">正在与「{device.name}」建立加密远控通道...</h3>
              <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-[#94A3B8]">
                <ShieldCheck className="h-4 w-4 text-[#10B981]" />
                协商 H.265 硬件编码与 AES-256-GCM 传输密钥
              </p>
            </div>
          </div>
        ) : activeSession.isRealStream ? (
          <LiveVideoViewport
            session={activeSession}
            stream={liveMediaStream}
            annotateMode={annotateMode}
            onScreenshotRef={screenshotRef}
            onRegisterStreamGetter={(getter) => {
              recordStreamGetterRef.current = getter
            }}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center bg-[#070B14] text-[#F8FAFC]">
            <div className="er-pop-in flex w-[360px] flex-col items-center rounded-2xl border border-white/[0.12] bg-[#111827]/90 p-6 text-center shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
              <h3 className="font-display text-[16px] font-semibold">当前设备未建立真实媒体流会话</h3>
              <p className="mt-1.5 text-[12px] text-[#94A3B8]">
                请确认「{device.name}」桌面端在线并接入同一信令节点后重试
              </p>
              <button
                onClick={closeSession}
                className="mt-5 rounded-xl bg-[#F8FAFC] px-4 py-2 text-[12px] font-semibold text-[#0B0F17] transition hover:bg-white"
              >
                关闭窗口
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Anti-Misclick Close Confirmation Modal (WindowTab / OS PiP) */}
      {confirmClose && (
        <div className="er-backdrop-in er-no-drag fixed inset-0 z-[80] flex items-center justify-center bg-black/55 backdrop-blur-sm">
          <div className="er-pop-in w-[340px] rounded-2xl border border-white/[0.12] bg-[#111827]/90 p-5 text-[#F8FAFC] shadow-[0_24px_60px_rgba(0,0,0,0.65),inset_0_1px_0_rgba(255,255,255,0.10)] backdrop-blur-xl">
            <h3 className="font-display text-[15px] font-semibold">确认退出当前远程桌面？</h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-[#94A3B8]">
              关闭与【{device.name}】的会话将断开实时音视频通道，请确认无误后继续。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setConfirmClose(false)}
                className="rounded-xl border border-white/[0.10] bg-[#1A2336] px-3.5 py-1.5 text-[12px] font-medium text-[#94A3B8] hover:bg-[#212C42] hover:text-[#F8FAFC]"
              >
                继续控制
              </button>
              <button
                onClick={() => {
                  setConfirmClose(false)
                  if (isRecording) stopRecording()
                  closeSession()
                  if (standaloneMode || pipMode) window.close()
                }}
                className="rounded-xl bg-[#EF4444] px-3.5 py-1.5 text-[12px] font-semibold text-white hover:brightness-105"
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
