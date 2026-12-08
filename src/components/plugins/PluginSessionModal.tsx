import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  Camera,
  Copy,
  ExternalLink,
  Laptop,
  Loader2,
  RotateCw,
  Send,
  Wifi,
  X,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { RPC_ACTIONS } from '../../../shared/protocol.mjs'

const XTERM_PLUGIN_THEME = {
  background: '#0B101B',
  foreground: '#E2E8F0',
  cursor: '#10B981',
  cursorAccent: '#0B101B',
  selectionBackground: 'rgba(96, 165, 250, 0.34)',
  black: '#1E293B',
  red: '#F87171',
  green: '#34D399',
  yellow: '#FBBF24',
  blue: '#60A5FA',
  magenta: '#C084FC',
  cyan: '#22D3EE',
  white: '#F1F5F9',
}

export const PluginSessionModal: React.FC = () => {
  const {
    activePluginSession,
    closePluginSession,
    subscribeRemotePluginFrame,
    subscribeRemotePluginTerminal,
    subscribeRemotePluginStopped,
    requestRemoteRpc,
    pushToast,
  } = useApp()

  const [frameUrl, setFrameUrl] = useState<string>('')
  const [frameDims, setFrameDims] = useState<{ width: number; height: number }>({
    width: activePluginSession?.width || 1280,
    height: activePluginSession?.height || 800,
  })
  const [fps, setFps] = useState<number>(0)
  const [quickText, setQuickText] = useState<string>('')
  const [webviewReloadKey, setWebviewReloadKey] = useState<number>(0)

  const imgRef = useRef<HTMLImageElement | null>(null)
  const canvasBoxRef = useRef<HTMLDivElement | null>(null)
  const xtermHostRef = useRef<HTMLDivElement | null>(null)
  const termInstanceRef = useRef<XTerm | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)

  const draggingButtonRef = useRef<'' | 'left' | 'right'>('')
  const lastMoveTsRef = useRef<number>(0)
  const fpsCounterRef = useRef<{ count: number; lastTs: number }>({
    count: 0,
    lastTs: Date.now(),
  })

  const sendInput = useCallback(
    async (event: Record<string, any>) => {
      const sess = activePluginSession
      if (!sess) return
      try {
        if (sess.isLocal) {
          await window.easyRemoteNative?.pluginSessionInput?.(sess.sessionId, event)
        } else if (sess.clientId) {
          await requestRemoteRpc(sess.clientId, RPC_ACTIONS.PLUGIN_SESSION_INPUT, {
            sessionId: sess.sessionId,
            event,
          })
        }
      } catch {
        // ignore transient input delivery errors
      }
    },
    [activePluginSession, requestRemoteRpc]
  )

  const sendAck = useCallback(
    (frameSeq?: number) => {
      const sess = activePluginSession
      if (!sess || !frameSeq) return
      if (sess.isLocal) {
        window.easyRemoteNative?.pluginSessionAck?.(sess.sessionId, frameSeq).catch(() => {})
      } else if (sess.clientId) {
        requestRemoteRpc(sess.clientId, RPC_ACTIONS.PLUGIN_SESSION_ACK, {
          sessionId: sess.sessionId,
          frameSeq,
        }).catch(() => {})
      }
    },
    [activePluginSession, requestRemoteRpc]
  )

  const sendResize = useCallback(
    (width: number, height: number) => {
      const sess = activePluginSession
      if (!sess) return
      if (sess.isLocal) {
        window.easyRemoteNative?.pluginSessionResize?.(sess.sessionId, width, height).catch(() => {})
      } else if (sess.clientId) {
        requestRemoteRpc(sess.clientId, RPC_ACTIONS.PLUGIN_SESSION_RESIZE, {
          sessionId: sess.sessionId,
          width,
          height,
        }).catch(() => {})
      }
    },
    [activePluginSession, requestRemoteRpc]
  )

  const handleQuickAction = useCallback(
    async (actionId: string, label: string, confirmNeeded?: boolean) => {
      const sess = activePluginSession
      if (!sess) return
      if (confirmNeeded && !window.confirm(`确定要向「${sess.targetName}」发送「${label}」吗？`)) {
        return
      }
      if (sess.streamMode === 'webview') {
        if (actionId === 'reload') {
          setWebviewReloadKey((k) => k + 1)
          return
        }
        if (actionId === 'open_external' && sess.url) {
          window.open(sess.url, '_blank', 'noopener,noreferrer')
          return
        }
        if (actionId === 'copy_url' && sess.url) {
          await navigator.clipboard.writeText(sess.url).catch(() => {})
          pushToast('success', '已复制 Web 控制台地址')
          return
        }
      }
      try {
        if (sess.isLocal) {
          await window.easyRemoteNative?.pluginSessionAction?.(sess.sessionId, actionId, {})
        } else if (sess.clientId) {
          await requestRemoteRpc(sess.clientId, RPC_ACTIONS.PLUGIN_SESSION_ACTION, {
            sessionId: sess.sessionId,
            actionId,
          })
        }
      } catch (err: any) {
        pushToast('warning', `执行快捷指令失败：${err?.message || err}`)
      }
    },
    [activePluginSession, pushToast, requestRemoteRpc]
  )

  // Reset per-session UI state and wire frames / terminal / stopped listeners
  useEffect(() => {
    const sess = activePluginSession
    if (!sess) {
      setFrameUrl('')
      setFps(0)
      return
    }
    setFrameUrl('')
    setFrameDims({ width: sess.width || 1280, height: sess.height || 800 })
    setFps(0)
    fpsCounterRef.current = { count: 0, lastTs: Date.now() }

    const onFrame = (payload: any) => {
      if (String(payload?.sessionId || '') !== sess.sessionId) return
      const nextUrl = String(payload?.dataUrl || payload?.data || '')
      if (!nextUrl) return
      setFrameUrl(nextUrl)
      if (payload?.width && payload?.height) {
        setFrameDims({ width: Number(payload.width), height: Number(payload.height) })
      }
      const now = Date.now()
      fpsCounterRef.current.count += 1
      if (now - fpsCounterRef.current.lastTs >= 1000) {
        setFps(fpsCounterRef.current.count)
        fpsCounterRef.current.count = 0
        fpsCounterRef.current.lastTs = now
      }
      if (typeof payload?.frameSeq === 'number') {
        sendAck(payload.frameSeq)
      }
    }

    const onTerminal = (payload: any) => {
      if (String(payload?.sessionId || '') !== sess.sessionId) return
      if (payload?.data && termInstanceRef.current) {
        termInstanceRef.current.write(String(payload.data))
      }
    }

    const onStopped = (payload: any) => {
      if (String(payload?.sessionId || '') !== sess.sessionId) return
      pushToast('info', `插件会话已结束 (${payload?.reason || 'closed'})`)
      void closePluginSession()
    }

    if (sess.isLocal) {
      const u1 = window.easyRemoteNative?.onPluginSessionFrame?.(onFrame)
      const u2 = window.easyRemoteNative?.onPluginSessionTerminal?.(onTerminal)
      const u3 = window.easyRemoteNative?.onPluginSessionStopped?.(onStopped)
      return () => {
        u1?.()
        u2?.()
        u3?.()
      }
    }

    const u1 = subscribeRemotePluginFrame(onFrame)
    const u2 = subscribeRemotePluginTerminal(onTerminal)
    const u3 = subscribeRemotePluginStopped(onStopped)
    return () => {
      u1()
      u2()
      u3()
    }
  }, [
    activePluginSession?.sessionId,
    activePluginSession?.isLocal,
    closePluginSession,
    pushToast,
    sendAck,
    subscribeRemotePluginFrame,
    subscribeRemotePluginStopped,
    subscribeRemotePluginTerminal,
  ])

  // Terminal mode: mount xterm.js cleanly
  useEffect(() => {
    const sess = activePluginSession
    if (!sess || sess.streamMode !== 'terminal' || !xtermHostRef.current) return

    const term = new XTerm({
      theme: XTERM_PLUGIN_THEME,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      cursorBlink: true,
      scrollback: 5000,
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(xtermHostRef.current)
    fitAddon.fit()
    term.focus()

    termInstanceRef.current = term
    fitAddonRef.current = fitAddon

    const disposable = term.onData((data) => {
      void sendInput({ data })
    })

    const ro = new ResizeObserver(() => {
      try {
        fitAddon.fit()
        sendResize(term.cols, term.rows)
      } catch {
        // ignore resize errors before unmount
      }
    })
    ro.observe(xtermHostRef.current)

    return () => {
      ro.disconnect()
      disposable.dispose()
      term.dispose()
      termInstanceRef.current = null
      fitAddonRef.current = null
    }
  }, [activePluginSession?.sessionId, activePluginSession?.streamMode, sendInput, sendResize])

  if (!activePluginSession) return null

  const computeNormCoords = (clientX: number, clientY: number) => {
    const img = imgRef.current
    if (!img) return { nx: 0.5, ny: 0.5 }
    const rect = img.getBoundingClientRect()
    if (!rect.width || !rect.height) return { nx: 0.5, ny: 0.5 }
    const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
    return { nx, ny }
  }

  const collectModifiers = (e: React.KeyboardEvent) => {
    const mods: string[] = []
    if (e.metaKey) mods.push('meta')
    if (e.ctrlKey) mods.push('ctrl')
    if (e.altKey) mods.push('alt')
    if (e.shiftKey) mods.push('shift')
    return mods
  }

  const handleSaveSnapshot = () => {
    if (!frameUrl) return
    const a = document.createElement('a')
    a.href = frameUrl
    a.download = `polaris-${activePluginSession.pluginId}-${Date.now()}.png`
    a.click()
    pushToast('success', '已保存当前插件控制画面截图')
  }

  const handleSendQuickText = async (submitEnter = false) => {
    const text = quickText
    if (text) {
      await sendInput({ kind: 'text_input', text })
      setQuickText('')
    }
    if (submitEnter) {
      await sendInput({ kind: 'key_event', action: 'down', key: 'Enter', code: 'Enter', modifiers: [] })
      await sendInput({ kind: 'key_event', action: 'up', key: 'Enter', code: 'Enter', modifiers: [] })
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-slate-950/92 text-slate-100 backdrop-blur-md">
      {/* Top Control Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-slate-900/95 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex items-center gap-1 rounded-lg bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-300">
            {activePluginSession.isLocal ? <Laptop className="h-3 w-3" /> : <Wifi className="h-3 w-3" />}
            {activePluginSession.isLocal ? '本机插件' : `${activePluginSession.deviceName} · 远程中继`}
          </span>
          <div className="min-w-0">
            <div className="truncate text-[13.5px] font-semibold text-white">
              {activePluginSession.targetName}
            </div>
            <div className="flex items-center gap-2 text-[11px] text-slate-400">
              <span>{activePluginSession.pluginName}</span>
              {activePluginSession.transport && (
                <span className="rounded bg-white/10 px-1.5 py-0.2 text-[10px] text-slate-200">
                  {activePluginSession.transport}
                </span>
              )}
              {activePluginSession.streamMode === 'frames' && (
                <span className="font-mono text-[10.5px] text-emerald-300">
                  {frameDims.width}×{frameDims.height} · {fps} FPS
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Quick Actions & Session Controls */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(activePluginSession.quickActions || []).map((act) => (
            <button
              key={act.id}
              type="button"
              onClick={() => void handleQuickAction(act.id, act.label, act.confirm)}
              title={act.shortcut ? `${act.label} (${act.shortcut})` : act.label}
              className="rounded-lg border border-white/12 bg-white/6 px-2.5 py-1 text-[11.5px] text-slate-200 transition hover:bg-white/15"
            >
              {act.label}
            </button>
          ))}

          {activePluginSession.streamMode === 'frames' && frameUrl && (
            <button
              type="button"
              onClick={handleSaveSnapshot}
              className="inline-flex items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2.5 py-1 text-[11.5px] text-slate-200 hover:bg-white/15"
            >
              <Camera className="h-3.5 w-3.5" />
              截图
            </button>
          )}

          <button
            type="button"
            onClick={() => void closePluginSession()}
            className="ml-1 inline-flex items-center gap-1 rounded-lg bg-rose-500/85 px-3 py-1 text-[12px] font-medium text-white hover:bg-rose-600"
          >
            <X className="h-3.5 w-3.5" />
            断开控制
          </button>
        </div>
      </header>

      {/* Quick Text Input Bar (for frames mode / Chinese IME / AI prompts) */}
      {activePluginSession.streamMode === 'frames' && (
        <div className="flex shrink-0 items-center gap-2 border-b border-white/10 bg-slate-900/70 px-4 py-2">
          <input
            type="text"
            value={quickText}
            onChange={(e) => setQuickText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSendQuickText(true)
              }
            }}
            placeholder="在此输入中文/英文指令或 Prompt，按 Enter 直接注入到目标软件..."
            className="flex-1 rounded-lg border border-white/12 bg-black/40 px-3 py-1.5 text-[12.5px] text-white outline-none focus:border-sky-400"
          />
          <button
            type="button"
            onClick={() => void handleSendQuickText(false)}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/10 px-3 py-1.5 text-[12px] text-slate-100 hover:bg-white/20"
          >
            <Send className="h-3.5 w-3.5" />
            仅输入
          </button>
          <button
            type="button"
            onClick={() => void handleSendQuickText(true)}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-sky-600"
          >
            输入并回车
          </button>
        </div>
      )}

      {/* Main Viewport */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3">
        {activePluginSession.streamMode === 'frames' && (
          <div
            ref={canvasBoxRef}
            tabIndex={0}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              e.preventDefault()
              void sendInput({
                kind: 'key_event',
                action: 'down',
                key: e.key,
                code: e.code,
                modifiers: collectModifiers(e),
              })
            }}
            onKeyUp={(e) => {
              if (e.nativeEvent.isComposing) return
              e.preventDefault()
              void sendInput({
                kind: 'key_event',
                action: 'up',
                key: e.key,
                code: e.code,
                modifiers: collectModifiers(e),
              })
            }}
            className="flex h-full w-full items-center justify-center rounded-xl border border-white/10 bg-black/75 outline-none focus:ring-1 focus:ring-sky-500/60"
          >
            {frameUrl ? (
              <img
                ref={imgRef}
                src={frameUrl}
                alt={activePluginSession.targetName}
                draggable={false}
                onPointerDown={(e) => {
                  canvasBoxRef.current?.focus()
                  const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left'
                  draggingButtonRef.current = button === 'right' ? 'right' : 'left'
                  const { nx, ny } = computeNormCoords(e.clientX, e.clientY)
                  void sendInput({
                    kind: 'mouse_down',
                    nx,
                    ny,
                    button,
                    clickCount: e.detail || 1,
                  })
                }}
                onPointerMove={(e) => {
                  const now = performance.now()
                  if (now - lastMoveTsRef.current < 24 && !draggingButtonRef.current) return
                  lastMoveTsRef.current = now
                  const { nx, ny } = computeNormCoords(e.clientX, e.clientY)
                  void sendInput({
                    kind: 'mouse_move',
                    nx,
                    ny,
                    dragging: draggingButtonRef.current,
                  })
                }}
                onPointerUp={(e) => {
                  const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left'
                  draggingButtonRef.current = ''
                  const { nx, ny } = computeNormCoords(e.clientX, e.clientY)
                  void sendInput({
                    kind: 'mouse_up',
                    nx,
                    ny,
                    button,
                    clickCount: e.detail || 1,
                  })
                }}
                onWheel={(e) => {
                  const { nx, ny } = computeNormCoords(e.clientX, e.clientY)
                  void sendInput({
                    kind: 'mouse_wheel',
                    nx,
                    ny,
                    dx: e.deltaX,
                    dy: e.deltaY,
                  })
                }}
                className="max-h-full max-w-full cursor-crosshair select-none object-contain shadow-2xl"
              />
            ) : (
              <div className="flex flex-col items-center gap-2 text-slate-400">
                <Loader2 className="h-6 w-6 animate-spin text-sky-400" />
                <span className="text-[12.5px]">正在拉取目标窗口 / 屏幕首帧...</span>
              </div>
            )}
          </div>
        )}

        {activePluginSession.streamMode === 'webview' && (
          <div className="flex h-full w-full flex-col overflow-hidden rounded-xl border border-white/15 bg-white">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-100 px-3 py-1.5 text-[12px] text-slate-700">
              <span className="truncate font-mono">{activePluginSession.url}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setWebviewReloadKey((k) => k + 1)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-50"
                >
                  <RotateCw className="h-3 w-3" /> 刷新
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (activePluginSession.url) {
                      void navigator.clipboard.writeText(activePluginSession.url).catch(() => {})
                      pushToast('success', '已复制地址')
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-50"
                >
                  <Copy className="h-3 w-3" /> 复制
                </button>
                {activePluginSession.url && (
                  <button
                    type="button"
                    onClick={() => window.open(activePluginSession.url, '_blank', 'noopener,noreferrer')}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-50"
                  >
                    <ExternalLink className="h-3 w-3" /> 外部打开
                  </button>
                )}
              </div>
            </div>
            <iframe
              key={`${activePluginSession.sessionId}-${webviewReloadKey}`}
              src={activePluginSession.url}
              title={activePluginSession.targetName}
              className="h-full w-full flex-1 border-0 bg-white"
              allow="clipboard-read; clipboard-write; fullscreen"
            />
          </div>
        )}

        {activePluginSession.streamMode === 'terminal' && (
          <div
            ref={xtermHostRef}
            className="h-full w-full overflow-hidden rounded-xl border border-white/15 bg-[#0B101B] p-2"
          />
        )}
      </div>
    </div>
  )
}
