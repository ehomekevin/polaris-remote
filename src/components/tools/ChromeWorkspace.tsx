import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Link2,
  Loader2,
  Plus,
  RotateCw,
  Square,
  X,
} from 'lucide-react'

export interface ChromeTabInfo {
  id: string
  title: string
  url: string
  faviconUrl?: string
}

export type ChromeRpcFn = (action: string, payload?: Record<string, any>) => Promise<any>

export interface ChromeWorkspaceProps {
  deviceName: string
  deviceIp?: string
  isLocal: boolean
  rpc: ChromeRpcFn
  onFrame: (
    cb: (payload: {
      targetId: string
      data: string
      width: number
      height: number
      ts: number
      frameSeq?: number
      droppedFrames?: number
      windowSize?: number
      inFlight?: number
      ackRttMs?: number
    }) => void
  ) => () => void
  onState: (
    cb: (payload: {
      targetId: string
      url: string
      title: string
      canGoBack: boolean
      canGoForward: boolean
      loadError?: string | null
    }) => void
  ) => () => void
  onStopped: (cb: (payload: { reason?: string; code?: number }) => void) => () => void
  onClose?: () => void
  onPopOut?: () => void
  standalone?: boolean
  cdpTunnel?: { localPort: number; remotePort: number } | null
  onToggleCdpTunnel?: (
    enabled: boolean,
    localPort: number,
    remotePort: number
  ) => Promise<{ ok: boolean; localPort?: number; error?: string }>
}

// Debounces unmount detach so React StrictMode dev double-mount cancels detach instead of killing the just-attached tab
const pendingDetachTimers = new Map<string, number>()

function modifierMask(e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) {
  let m = 0
  if (e.altKey) m |= 1
  if (e.ctrlKey) m |= 2
  if (e.metaKey) m |= 4
  if (e.shiftKey) m |= 8
  return m
}

function mouseButtonName(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'left'
}

export const ChromeWorkspace: React.FC<ChromeWorkspaceProps> = ({
  deviceName,
  deviceIp,
  isLocal,
  rpc,
  onFrame,
  onState,
  onStopped,
  onClose,
  onPopOut,
  standalone = false,
  cdpTunnel,
  onToggleCdpTunnel,
}) => {
  const [booting, setBooting] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [headless, setHeadless] = useState(true)
  const [cdpPort, setCdpPort] = useState(9229)
  const [browserVersion, setBrowserVersion] = useState('')
  const [tabs, setTabs] = useState<ChromeTabInfo[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [urlInput, setUrlInput] = useState('https://www.baidu.com')
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)
  const [frameSrc, setFrameSrc] = useState<string>('')
  const [frameSize, setFrameSize] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  })
  const [tunnelOpen, setTunnelOpen] = useState(false)
  const [tunnelPortInput, setTunnelPortInput] = useState('9222')
  const [tunnelBusy, setTunnelBusy] = useState(false)
  const [tunnelError, setTunnelError] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [frameRttMs, setFrameRttMs] = useState<number | null>(null)
  const [droppedFrames, setDroppedFrames] = useState(0)
  const [windowSize, setWindowSize] = useState(2)

  const viewportBoxRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const hiddenInputRef = useRef<HTMLInputElement>(null)
  const urlInputRef = useRef<HTMLInputElement>(null)
  const activeTabIdRef = useRef<string | null>(null)
  activeTabIdRef.current = activeTabId
  const lastMoveAtRef = useRef(0)
  const composingRef = useRef(false)
  const lastResizeRef = useRef<{ w: number; h: number }>({ w: 1280, h: 800 })
  const resizeTimerRef = useRef<number | null>(null)
  const pendingAckRafsRef = useRef<Set<number>>(new Set())
  const pendingAckTimersRef = useRef<Set<number>>(new Set())

  const refreshTabs = useCallback(async () => {
    try {
      const res = await rpc('chrome:list_tabs', {})
      if (res?.ok && Array.isArray(res.tabs)) {
        setTabs(res.tabs)
        return res.tabs as ChromeTabInfo[]
      }
    } catch {
      // ignore
    }
    return [] as ChromeTabInfo[]
  }, [rpc])

  const attachTab = useCallback(
    async (targetId: string) => {
      setActiveTabId(targetId)
      setFrameRttMs(null)
      setDroppedFrames(0)
      setWindowSize(2)
      const box = viewportBoxRef.current
      const w = box && box.clientWidth > 200 ? Math.min(1920, Math.round(box.clientWidth)) : 1280
      const h = box && box.clientHeight > 200 ? Math.min(1200, Math.round(box.clientHeight)) : 800
      lastResizeRef.current = { w, h }
      const res = await rpc('chrome:attach', { targetId, width: w, height: h, quality: 72 })
      if (res?.ok) {
        if (res.url) setUrlInput(res.url)
        setCanGoBack(Boolean(res.canGoBack))
        setCanGoForward(Boolean(res.canGoForward))
        if (res.width && res.height) setFrameSize({ width: res.width, height: res.height })
      }
      return res
    },
    [rpc]
  )

  const startOrAttachChrome = useCallback(
    async (opts?: { headless?: boolean; restart?: boolean; initialUrl?: string }) => {
      setBooting(true)
      setErrorMsg(null)
      try {
        const env = await rpc('chrome:check_env', {})
        if (env && env.hasChrome === false) {
          setErrorMsg('远端主机未检测到 Google Chrome / Chromium')
          setBooting(false)
          return
        }
        const shouldStart = !env?.running || Boolean(opts?.restart)
        const info = shouldStart
          ? await rpc('chrome:start', {
              headless: opts?.headless !== undefined ? opts.headless : true,
              restart: Boolean(opts?.restart),
              initialUrl: opts?.initialUrl || 'https://www.baidu.com',
            })
          : {
              ok: true,
              running: true,
              port: env.port || 9229,
              headless: env.headless !== false,
              browserVersion: env.browserVersion || '',
              tabs: (await rpc('chrome:list_tabs', {}))?.tabs || [],
            }

        if (!info?.ok) {
          setErrorMsg(info?.error || '启动远程 Chrome 失败')
          setBooting(false)
          return
        }

        setHeadless(info.headless !== false)
        setCdpPort(Number(info.port || 9229))
        if (info.browserVersion) setBrowserVersion(info.browserVersion)

        let tabList: ChromeTabInfo[] = Array.isArray(info.tabs) ? info.tabs : []
        if (tabList.length === 0) {
          const opened = await rpc('chrome:open_tab', { url: opts?.initialUrl || 'https://www.baidu.com' })
          tabList = opened?.tabs || []
        }
        setTabs(tabList)
        if (tabList[0]) {
          await attachTab(tabList[0].id)
        }
      } catch (err: any) {
        setErrorMsg(err?.message || '连接远程 Chrome 隧道失败')
      } finally {
        setBooting(false)
      }
    },
    [attachTab, rpc]
  )

  useEffect(() => {
    let disposed = false
    const detachKey = `${deviceName}:${isLocal ? 'local' : 'remote'}`
    const pendingTimer = pendingDetachTimers.get(detachKey)
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer)
      pendingDetachTimers.delete(detachKey)
    }

    const unsubFrame = onFrame((frame) => {
      if (disposed) return
      if (!activeTabIdRef.current || frame.targetId === activeTabIdRef.current) {
        setFrameSrc(`data:image/jpeg;base64,${frame.data}`)
        if (frame.width && frame.height) {
          setFrameSize({ width: frame.width, height: frame.height })
        }
        if (typeof frame.droppedFrames === 'number') setDroppedFrames(frame.droppedFrames)
        if (typeof frame.windowSize === 'number') setWindowSize(frame.windowSize)
        if (typeof frame.ackRttMs === 'number' && frame.ackRttMs > 0) {
          setFrameRttMs(frame.ackRttMs)
        }
        if (frame.frameSeq && frame.frameSeq > 0) {
          let ackSent = false
          let rafId: number | null = null
          let timerId: number | null = null
          const sendFrameAck = () => {
            if (ackSent) return
            ackSent = true
            if (rafId !== null) {
              window.cancelAnimationFrame(rafId)
              pendingAckRafsRef.current.delete(rafId)
            }
            if (timerId !== null) {
              window.clearTimeout(timerId)
              pendingAckTimersRef.current.delete(timerId)
            }
            if (disposed) return
            const sentAt = Date.now()
            // RPC_ACTIONS.CHROME_ACK_FRAME, the only name released hosts handle. The reversed
            // 'chrome:frame_ack' sent before was rejected, so remote screencasts stalled once the
            // host's ACK window filled.
            rpc('chrome:ack_frame', {
              targetId: frame.targetId,
              frameSeq: frame.frameSeq,
              ts: frame.ts,
            })
              .then((res: any) => {
                if (disposed) return
                const clientRtt = Math.max(1, Date.now() - sentAt)
                if (typeof res?.ackRttMs === 'number' && res.ackRttMs > 0) {
                  setFrameRttMs(res.ackRttMs)
                } else {
                  setFrameRttMs(clientRtt)
                }
                if (typeof res?.windowSize === 'number') setWindowSize(res.windowSize)
                if (typeof res?.droppedFrames === 'number') setDroppedFrames(res.droppedFrames)
              })
              .catch(() => {})
          }
          if (document.hidden) {
            timerId = window.setTimeout(sendFrameAck, 16)
            pendingAckTimersRef.current.add(timerId)
          } else {
            rafId = window.requestAnimationFrame(sendFrameAck)
            pendingAckRafsRef.current.add(rafId)
            timerId = window.setTimeout(sendFrameAck, 50)
            pendingAckTimersRef.current.add(timerId)
          }
        }
      }
    })
    const unsubState = onState((st) => {
      if (disposed) return
      if (st.targetId === activeTabIdRef.current) {
        if (st.url) setUrlInput(st.url)
        setCanGoBack(Boolean(st.canGoBack))
        setCanGoForward(Boolean(st.canGoForward))
        setLoadError(st.loadError || null)
      }
      setTabs((prev) =>
        prev.map((t) =>
          t.id === st.targetId
            ? { ...t, url: st.url || t.url, title: st.title || t.title }
            : t
        )
      )
    })
    const unsubStopped = onStopped(() => {
      if (disposed) return
      setTabs([])
      setActiveTabId(null)
      setFrameSrc('')
      setLoadError(null)
      setErrorMsg('远端 Chrome 进程已停止')
    })

    startOrAttachChrome()

    return () => {
      disposed = true
      for (const rafId of pendingAckRafsRef.current) {
        window.cancelAnimationFrame(rafId)
      }
      pendingAckRafsRef.current.clear()
      for (const timerId of pendingAckTimersRef.current) {
        window.clearTimeout(timerId)
      }
      pendingAckTimersRef.current.clear()
      unsubFrame()
      unsubState()
      unsubStopped()
      const timer = window.setTimeout(() => {
        pendingDetachTimers.delete(detachKey)
        rpc('chrome:detach', {}).catch(() => {})
      }, 150)
      pendingDetachTimers.set(detachKey, timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Dynamic viewport resize sync
  useEffect(() => {
    const el = viewportBoxRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      if (!activeTabIdRef.current) return
      const w = Math.max(640, Math.min(1920, Math.round(el.clientWidth)))
      const h = Math.max(400, Math.min(1200, Math.round(el.clientHeight)))
      if (
        Math.abs(w - lastResizeRef.current.w) < 20 &&
        Math.abs(h - lastResizeRef.current.h) < 20
      ) {
        return
      }
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current)
      resizeTimerRef.current = window.setTimeout(() => {
        lastResizeRef.current = { w, h }
        if (activeTabIdRef.current) {
          rpc('chrome:resize', { targetId: activeTabIdRef.current, width: w, height: h }).catch(() => {})
        }
      }, 280)
    })
    ro.observe(el)
    return () => {
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current)
      ro.disconnect()
    }
  }, [rpc])

  const mapPoint = (clientX: number, clientY: number) => {
    const img = imgRef.current
    if (!img) return { x: 0, y: 0 }
    const rect = img.getBoundingClientRect()
    if (!rect.width || !rect.height) return { x: 0, y: 0 }
    const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
    return {
      x: Math.round(nx * frameSize.width),
      y: Math.round(ny * frameSize.height),
    }
  }

  // Non-passive wheel listener so scrolling remote page doesn't scroll outer modal
  useEffect(() => {
    const el = viewportBoxRef.current
    if (!el) return
    let lastWheelAt = 0
    const onWheel = (e: WheelEvent) => {
      if (!activeTabIdRef.current) return
      e.preventDefault()
      const now = Date.now()
      if (now - lastWheelAt < 25) return
      lastWheelAt = now
      const { x, y } = mapPoint(e.clientX, e.clientY)
      rpc('chrome:input', {
        targetId: activeTabIdRef.current,
        event: {
          type: 'wheel',
          x,
          y,
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          modifiers: modifierMask(e),
        },
      }).catch(() => {})
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameSize.width, frameSize.height, rpc])

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!activeTabId) return
    const now = Date.now()
    if (now - lastMoveAtRef.current < 35) return
    lastMoveAtRef.current = now
    const { x, y } = mapPoint(e.clientX, e.clientY)
    rpc('chrome:input', {
      targetId: activeTabId,
      event: { type: 'mouseMove', x, y, buttons: e.buttons, modifiers: modifierMask(e) },
    }).catch(() => {})
  }

  const handleMouseDown = (e: React.MouseEvent) => {
    if (!activeTabId) return
    hiddenInputRef.current?.focus()
    const { x, y } = mapPoint(e.clientX, e.clientY)
    rpc('chrome:input', {
      targetId: activeTabId,
      event: {
        type: 'mousePressed',
        x,
        y,
        button: mouseButtonName(e.button),
        clickCount: e.detail || 1,
        buttons: e.buttons || 1,
        modifiers: modifierMask(e),
      },
    }).catch(() => {})
  }

  const handleMouseUp = (e: React.MouseEvent) => {
    if (!activeTabId) return
    const { x, y } = mapPoint(e.clientX, e.clientY)
    rpc('chrome:input', {
      targetId: activeTabId,
      event: {
        type: 'mouseReleased',
        x,
        y,
        button: mouseButtonName(e.button),
        clickCount: e.detail || 1,
        buttons: e.buttons,
        modifiers: modifierMask(e),
      },
    }).catch(() => {})
  }

  const handleHiddenKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!activeTabId || composingRef.current || e.key === 'Process') return
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
      e.preventDefault()
      urlInputRef.current?.focus()
      urlInputRef.current?.select()
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') {
      // let onPaste fire cleanly
      return
    }
    const specialKeys = new Set([
      'Enter',
      'Backspace',
      'Tab',
      'Escape',
      'Delete',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
    ])
    if (specialKeys.has(e.key) || e.ctrlKey || e.metaKey) {
      e.preventDefault()
      rpc('chrome:input', {
        targetId: activeTabId,
        event: {
          type: 'keyDown',
          key: e.key,
          code: e.code,
          modifiers: modifierMask(e),
        },
      }).catch(() => {})
    }
  }

  const handleHiddenInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (!activeTabId || composingRef.current) return
    const el = e.currentTarget
    const val = el.value
    if (val) {
      el.value = ''
      rpc('chrome:input', {
        targetId: activeTabId,
        event: { type: 'insertText', text: val },
      }).catch(() => {})
    }
  }

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false
    const el = e.currentTarget
    const val = e.data || el.value
    el.value = ''
    if (activeTabId && val) {
      rpc('chrome:input', {
        targetId: activeTabId,
        event: { type: 'insertText', text: val },
      }).catch(() => {})
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData?.getData('text/plain')
    if (activeTabId && text) {
      e.preventDefault()
      rpc('chrome:input', {
        targetId: activeTabId,
        event: { type: 'insertText', text },
      }).catch(() => {})
    }
  }

  const handleNavigate = async (raw: string) => {
    setLoadError(null)
    if (!activeTabId) {
      const opened = await rpc('chrome:open_tab', { url: raw })
      const nextTabs: ChromeTabInfo[] = opened?.tabs || []
      setTabs(nextTabs)
      if (opened?.tab?.id) await attachTab(opened.tab.id)
      return
    }
    const res = await rpc('chrome:navigate', { targetId: activeTabId, url: raw })
    if (res?.url) setUrlInput(res.url)
    if (res?.error) setLoadError(res.error)
    hiddenInputRef.current?.focus()
  }

  const handleOpenNewTab = async (url = 'https://www.baidu.com') => {
    const res = await rpc('chrome:open_tab', { url })
    const nextTabs: ChromeTabInfo[] = res?.tabs || (await refreshTabs())
    setTabs(nextTabs)
    const target = res?.tab?.id || nextTabs[nextTabs.length - 1]?.id
    if (target) await attachTab(target)
  }

  const handleCloseTab = async (tid: string) => {
    const res = await rpc('chrome:close_tab', { targetId: tid })
    const nextTabs: ChromeTabInfo[] = res?.tabs || (await refreshTabs())
    setTabs(nextTabs)
    if (activeTabId === tid && nextTabs[0]) {
      await attachTab(nextTabs[0].id)
    } else if (nextTabs.length === 0) {
      setActiveTabId(null)
      setFrameSrc('')
    }
  }

  const handleStopChrome = async () => {
    if (cdpTunnel && onToggleCdpTunnel) {
      await onToggleCdpTunnel(false, cdpTunnel.localPort, cdpPort).catch(() => {})
    }
    await rpc('chrome:stop', {}).catch(() => {})
    setTabs([])
    setActiveTabId(null)
    setFrameSrc('')
    setErrorMsg('已关闭远端 Chrome 实例（Cookie 与登录态保留在 ~/.easyremote/chrome-profile）')
  }

  const handleTunnelSubmit = async () => {
    if (!onToggleCdpTunnel) return
    setTunnelError('')
    setTunnelBusy(true)
    try {
      if (cdpTunnel) {
        await onToggleCdpTunnel(false, cdpTunnel.localPort, cdpPort)
      } else {
        const lp = Number(tunnelPortInput) || 9222
        const res = await onToggleCdpTunnel(true, lp, cdpPort)
        if (!res?.ok) {
          setTunnelError(res?.error || '开启本地 CDP 隧道失败')
        }
      }
    } finally {
      setTunnelBusy(false)
    }
  }

  const copyText = (key: string, val: string) => {
    navigator.clipboard?.writeText(val).catch(() => {})
    setCopiedKey(key)
    setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500)
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--er-surface)] text-[var(--er-text)]">
      {/* Row 1: Tabs & Mode Controls */}
      <div
        style={standalone ? ({ WebkitAppRegion: 'drag' } as React.CSSProperties) : undefined}
        className={`flex shrink-0 items-center justify-between gap-2 border-b border-[var(--er-border)] bg-[var(--er-sidebar)] px-3 py-2 ${
          standalone ? 'pl-20' : ''
        }`}
      >
        <div
          style={standalone ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties) : undefined}
          className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto"
        >
          <div className="flex shrink-0 items-center gap-1.5 px-1 text-[12px] font-semibold text-[var(--er-text)]">
            <Globe className="h-3.5 w-3.5 text-[var(--er-accent)]" />
            <span className="max-w-[130px] truncate">{deviceName}</span>
            <span className="font-metric rounded bg-[var(--er-online-tint)] px-1.5 py-0.5 text-[10px] text-[var(--er-online)]">
              {isLocal ? '本机 Chrome' : deviceIp || '远端 Chrome'}
            </span>
          </div>

          <div className="mx-0.5 h-4 w-px shrink-0 bg-[var(--er-border)]" />

          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId
            return (
              <div
                key={tab.id}
                onClick={() => attachTab(tab.id)}
                title={tab.url}
                className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11.5px] transition ${
                  isActive
                    ? 'border-[var(--er-accent)]/45 bg-[var(--er-surface)] text-[var(--er-text)] shadow-[var(--er-btn-shadow)]'
                    : 'border-transparent bg-transparent text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    isActive ? 'bg-[var(--er-online)]' : 'bg-[var(--er-text-3)]'
                  }`}
                />
                <span className="max-w-[140px] truncate">{tab.title || tab.url || '新标签页'}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    handleCloseTab(tab.id)
                  }}
                  className="rounded p-0.5 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  title="关闭标签页"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )
          })}

          <button
            onClick={() => handleOpenNewTab('https://www.baidu.com')}
            title="新建远端标签页"
            className="flex shrink-0 items-center justify-center rounded-lg bg-[var(--er-subtle)] p-1.5 text-[var(--er-text-2)] transition hover:bg-[var(--er-accent)] hover:text-white"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Right Chrome Actions */}
        <div
          style={standalone ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties) : undefined}
          className="relative flex shrink-0 items-center gap-1.5"
        >
          <div
            title="Held-ACK 滑动窗口背压遥测：按端到端确认 RTT 动态调整并发帧窗口 (W1–W3)，弱网自动丢弃旧帧防队列积压"
            className="font-metric hidden items-center gap-1.5 rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2 py-1 text-[11px] md:flex"
          >
            <span
              className={
                frameRttMs === null
                  ? 'text-[var(--er-text-3)]'
                  : frameRttMs <= 50
                    ? 'text-[var(--er-online)]'
                    : frameRttMs <= 120
                      ? 'text-[var(--er-accent)]'
                      : 'text-[var(--er-warn)]'
              }
            >
              {frameRttMs !== null ? `RTT ${frameRttMs}ms` : 'RTT —'}
            </span>
            <span className="text-[var(--er-border-strong)]">|</span>
            <span className="text-[var(--er-text-2)]">W{windowSize}</span>
            <span className="text-[var(--er-border-strong)]">|</span>
            <span className={droppedFrames > 0 ? 'text-[var(--er-warn)]' : 'text-[var(--er-text-3)]'}>
              节流 {droppedFrames}
            </span>
          </div>

          <button
            onClick={() => startOrAttachChrome({ headless: !headless, restart: true, initialUrl: urlInput })}
            title={headless ? '当前后台静默（不干扰远端桌面），点击切为远端可见窗' : '当前远端桌面可见，点击切回后台静默'}
            className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
              headless
                ? 'bg-[var(--er-online-tint)] text-[var(--er-online)] hover:opacity-85'
                : 'bg-[var(--er-warn-tint)] text-[var(--er-warn)] hover:opacity-85'
            }`}
          >
            {headless ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            <span>{headless ? '后台静默' : '远端可见窗'}</span>
          </button>

          {onToggleCdpTunnel && (
            <button
              onClick={() => setTunnelOpen((v) => !v)}
              title="将远端 Chrome CDP 调试端口映射到本地（供 Playwright / DevTools / AI Agent 直连）"
              className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                cdpTunnel
                  ? 'bg-[var(--er-online-tint)] text-[var(--er-online)] ring-1 ring-[var(--er-online)]/35'
                  : 'bg-[var(--er-subtle)] text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]'
              }`}
            >
              <Link2 className="h-3 w-3" />
              <span>{cdpTunnel ? `CDP :${cdpTunnel.localPort}` : 'CDP 隧道'}</span>
            </button>
          )}

          {onPopOut && (
            <button
              onClick={onPopOut}
              title="弹出为独立浏览器窗口"
              className="flex items-center gap-1 rounded-lg bg-[var(--er-accent-tint)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-accent)] transition hover:bg-[var(--er-accent)] hover:text-white"
            >
              <ExternalLink className="h-3 w-3" />
              <span>独立窗口</span>
            </button>
          )}

          <button
            onClick={handleStopChrome}
            title="彻底停止远端 Chrome 进程"
            className="flex items-center gap-1 rounded-lg bg-[var(--er-danger-tint)] px-2 py-1 text-[11px] font-medium text-[var(--er-danger)] transition hover:opacity-85"
          >
            <Square className="h-3 w-3" />
            <span>停止</span>
          </button>

          {onClose && (
            <button
              onClick={onClose}
              title="收起窗口（远端 Chrome 保持后台运行）"
              className="rounded-lg p-1.5 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              <X className="h-4 w-4" />
            </button>
          )}

          {/* CDP Tunnel Popover */}
          {tunnelOpen && onToggleCdpTunnel && (
            <div className="er-pop-in absolute right-0 top-10 z-50 w-80 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 text-[12px] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-semibold text-[var(--er-text)]">本地 CDP 调试隧道</span>
                <button
                  onClick={() => setTunnelOpen(false)}
                  className="rounded p-0.5 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="mb-3 text-[11px] leading-relaxed text-[var(--er-text-2)]">
                把远端 Chrome（127.0.0.1:{cdpPort}）通过 EasyRemote 加密隧道映射到本地端口，本机 Playwright / Puppeteer / Chrome DevTools 可直接接管调试。
              </p>

              <div className="flex items-center gap-2">
                <label className="text-[11px] text-[var(--er-text-2)]">本地端口:</label>
                <input
                  value={cdpTunnel ? String(cdpTunnel.localPort) : tunnelPortInput}
                  disabled={Boolean(cdpTunnel)}
                  onChange={(e) => setTunnelPortInput(e.target.value)}
                  className="font-metric w-24 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1 text-[12px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)] disabled:opacity-60"
                />
                <button
                  onClick={handleTunnelSubmit}
                  disabled={tunnelBusy}
                  className={`flex-1 rounded-lg px-3 py-1.5 text-[11.5px] font-semibold text-white transition ${
                    cdpTunnel
                      ? 'bg-[var(--er-danger)] hover:opacity-90'
                      : 'bg-[var(--er-accent)] hover:opacity-90'
                  } disabled:opacity-60`}
                >
                  {tunnelBusy ? '处理中...' : cdpTunnel ? '关闭隧道' : '开启隧道'}
                </button>
              </div>

              {tunnelError && (
                <div className="mt-2 text-[11px] text-[var(--er-danger)]">{tunnelError}</div>
              )}

              {cdpTunnel && (
                <div className="mt-3 space-y-1.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-2.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-metric truncate text-[var(--er-online)]">
                      http://127.0.0.1:{cdpTunnel.localPort}/json/list
                    </span>
                    <button
                      onClick={() =>
                        copyText('url', `http://127.0.0.1:${cdpTunnel.localPort}`)
                      }
                      className="rounded p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                      title="复制 CDP 地址"
                    >
                      {copiedKey === 'url' ? (
                        <Check className="h-3 w-3 text-[var(--er-online)]" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <code className="truncate font-mono text-[10px] text-[var(--er-text-2)]">
                      chromium.connectOverCDP(&quot;http://127.0.0.1:{cdpTunnel.localPort}&quot;)
                    </code>
                    <button
                      onClick={() =>
                        copyText(
                          'pw',
                          `chromium.connectOverCDP("http://127.0.0.1:${cdpTunnel.localPort}")`
                        )
                      }
                      className="rounded p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                      title="复制 Playwright 连接代码"
                    >
                      {copiedKey === 'pw' ? (
                        <Check className="h-3 w-3 text-[var(--er-online)]" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Row 2: Address Bar & Bookmarks */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5">
        <button
          onClick={() => activeTabId && rpc('chrome:nav_action', { targetId: activeTabId, action: 'back' })}
          disabled={!canGoBack || !activeTabId}
          title="后退"
          className="rounded-lg p-1.5 text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] disabled:opacity-30"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={() => activeTabId && rpc('chrome:nav_action', { targetId: activeTabId, action: 'forward' })}
          disabled={!canGoForward || !activeTabId}
          title="前进"
          className="rounded-lg p-1.5 text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] disabled:opacity-30"
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={() => activeTabId && rpc('chrome:nav_action', { targetId: activeTabId, action: 'reload' })}
          disabled={!activeTabId}
          title="刷新当前页"
          className="rounded-lg p-1.5 text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] disabled:opacity-30"
        >
          <RotateCw className="h-3.5 w-3.5" />
        </button>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            handleNavigate(urlInput)
          }}
          className="flex flex-1 items-center"
        >
          <input
            ref={urlInputRef}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="输入网址（如 https://github.com）或关键词回车访问..."
            className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none transition focus:border-[var(--er-accent)]"
          />
        </form>

        <div className="hidden items-center gap-1 md:flex">
          {[
            { label: 'Baidu', url: 'https://www.baidu.com' },
            { label: 'GitHub', url: 'https://github.com' },
            { label: 'Example', url: 'https://example.com' },
          ].map((bm) => (
            <button
              key={bm.url}
              onClick={() => handleNavigate(bm.url)}
              className="rounded-lg bg-[var(--er-subtle)] px-2 py-1 text-[11px] text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              {bm.label}
            </button>
          ))}
        </div>

        <button
          onClick={() => activeTabId && rpc('chrome:nav_action', { targetId: activeTabId, action: 'screenshot' })}
          disabled={!activeTabId}
          title="立即抓拍最新一帧画面"
          className="rounded-lg bg-[var(--er-subtle)] p-1.5 text-[var(--er-text-2)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] disabled:opacity-30"
        >
          <Camera className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Main CDP Screencast Viewport */}
      <div
        ref={viewportBoxRef}
        onClick={() => hiddenInputRef.current?.focus()}
        onMouseMove={handleMouseMove}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onContextMenu={(e) => e.preventDefault()}
        className="relative flex min-h-0 flex-1 cursor-default items-center justify-center overflow-hidden bg-[#070B14] select-none"
      >
        {/* Hidden keyboard & IME input proxy */}
        <input
          ref={hiddenInputRef}
          aria-label="Remote Chrome Keyboard Input"
          onKeyDown={handleHiddenKeyDown}
          onInput={handleHiddenInput}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          className="pointer-events-none absolute left-0 top-0 h-0 w-0 opacity-0"
        />

        {booting ? (
          <div className="flex flex-col items-center gap-3 text-[#94A3B8]">
            <Loader2 className="h-7 w-7 animate-spin text-[#60A5FA]" />
            <div className="text-[13px]">正在启动远端 Chrome（{headless ? '后台静默模式' : '可见窗口'}）...</div>
          </div>
        ) : errorMsg ? (
          <div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
            <Globe className="h-9 w-9 text-[#60A5FA]/80" />
            <div className="text-[13px] text-[#E2E8F0]">{errorMsg}</div>
            <button
              onClick={() => startOrAttachChrome({ headless })}
              className="rounded-xl bg-[#60A5FA] px-4 py-2 text-[12px] font-semibold text-[#0B0F17] transition hover:opacity-90"
            >
              重新启动远端 Chrome
            </button>
          </div>
        ) : frameSrc ? (
          <>
            {loadError && (
              <div className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-[#EF4444]/40 bg-[#1B1318]/95 px-3.5 py-1.5 text-[11.5px] text-[#FDA4AF] shadow-lg backdrop-blur-md">
                <span>网页加载失败 ({loadError})</span>
                <button
                  onClick={() => {
                    setLoadError(null)
                    if (activeTabId) rpc('chrome:nav_action', { targetId: activeTabId, action: 'reload' })
                  }}
                  className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-white/20"
                >
                  重试
                </button>
              </div>
            )}
            <img
              ref={imgRef}
              src={frameSrc}
              alt="Remote Chrome Viewport"
              draggable={false}
              className="max-h-full max-w-full object-contain shadow-2xl"
            />
          </>
        ) : (
          <div className="flex flex-col items-center gap-2 text-[12px] text-[#94A3B8]">
            <Loader2 className="h-5 w-5 animate-spin text-[#10B981]" />
            <span>正在同步页面渲染帧...</span>
          </div>
        )}

        {/* Bottom subtle status pill */}
        <div className="pointer-events-none absolute bottom-2.5 right-3 flex items-center gap-2 rounded-full border border-white/12 bg-[#0E1420]/80 px-3 py-1 text-[10.5px] text-[#CBD5E1] backdrop-blur-md">
          <span>{browserVersion || 'Chrome CDP'}</span>
          <span>·</span>
          <span className="font-metric">
            {frameSize.width}×{frameSize.height}
          </span>
          <span>·</span>
          <span>不抢占远端物理键鼠</span>
        </div>
      </div>
    </div>
  )
}
