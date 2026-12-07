import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Loader2, Lock, MonitorCheck, PhoneOff, ShieldCheck } from 'lucide-react'
import { AppProvider, resolveStoredHubCredentials, StandaloneDesktopTarget, useApp } from './context/AppContext'
import { TitleBar } from './components/layout/TitleBar'
import { Sidebar } from './components/layout/Sidebar'
import { DeviceListView } from './components/devices/DeviceListView'
import { SecondScreenView } from './components/secondscreen/SecondScreenView'
import { SecondScreenPairDialog } from './components/secondscreen/SecondScreenPairDialog'
import { RemoteAssistView } from './components/assist/RemoteAssistView'
import { RemoteSessionOverlay } from './components/session/RemoteSessionOverlay'
import { FileTransferModal } from './components/tools/FileTransferModal'
import { RemoteTerminalModal } from './components/tools/RemoteTerminalModal'
import { TerminalRpcFn, TerminalWorkspace } from './components/tools/TerminalWorkspace'
import { RemoteChromeModal } from './components/tools/RemoteChromeModal'
import { ChromeRpcFn, ChromeWorkspace } from './components/tools/ChromeWorkspace'
import { PluginCenterView } from './components/plugins/PluginCenterView'
import { PluginSessionModal } from './components/plugins/PluginSessionModal'
import { PortMappingModal } from './components/tools/PortMappingModal'
import { NasControlModal } from './components/tools/NasControlModal'
import { SettingsModal } from './components/settings/SettingsModal'
import { AccountDeviceApprovalPrompt, DeviceEnrollmentPendingBanner } from './components/settings/AccountDevicePrompts'
import { ToastContainer } from './components/common/BrandIcons'
import { CommandPalette } from './components/common/CommandPalette'
import { PasteFileProcessToast } from './components/common/PasteFileProcessToast'
import { SignalingClient } from './services/signalingClient'

const POP_OUT_LOGIN_REQUIRED = '云端信令需要登录：请在主窗口登录账号后重新打开此窗口'

/**
 * Signaling client for a pop-out terminal / Chrome window. The user's authority hub gets the account credentials the
 * main window saved; any other hub gets none. With no credentials for the authority hub there is nothing to connect
 * with (it would answer 4001 forever), so this returns null and the window asks for a login instead.
 */
function createPopOutSignalingClient(signalUrl: string): SignalingClient | null {
  const creds = resolveStoredHubCredentials(signalUrl)
  if (creds.authority && !creds.hubToken && !creds.accountToken) return null
  return new SignalingClient(signalUrl, creds.hubToken, creds.accountToken)
}

const formatElapsed = (startedAt: number, nowMs: number) => {
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000))
  const mm = String(Math.floor(sec / 60)).padStart(2, '0')
  const ss = String(sec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

const ControlledStatusBanner: React.FC = () => {
  const {
    controlledSessions,
    disconnectControlledSession,
    disconnectAllControlledSessions,
  } = useApp()
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (controlledSessions.length === 0) {
      setExpanded(false)
      return
    }
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [controlledSessions.length])

  if (controlledSessions.length === 0) return null
  const primary = controlledSessions[0]

  return (
    <div className="fixed bottom-4 right-4 z-[85] flex flex-col items-end gap-2">
      {expanded && (
        <div className="w-[340px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]/95 p-3.5 text-[var(--er-text)] shadow-[var(--er-popover-shadow)] backdrop-blur-md">
          <div className="mb-2.5 flex items-center justify-between border-b border-[var(--er-border)] pb-2">
            <span className="text-[12px] font-semibold text-[var(--er-text)]">
              当前接入本机的远控端 ({controlledSessions.length})
            </span>
            <button
              type="button"
              onClick={disconnectAllControlledSessions}
              className="rounded-lg bg-[var(--er-danger-tint)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-danger)] transition hover:opacity-85"
            >
              断开所有远控
            </button>
          </div>
          <div className="max-h-56 space-y-2 overflow-y-auto">
            {controlledSessions.map((sess) => (
              <div
                key={sess.sessionId}
                className="flex items-center justify-between gap-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[12px]"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-semibold text-[var(--er-text)]">{sess.fromName}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold ${
                        sess.sameAccount
                          ? 'bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                          : 'bg-[var(--er-warn-tint)] text-[var(--er-warn)]'
                      }`}
                    >
                      {sess.kind === 'tv' ? '电视 · 键盘鼠标' : sess.sameAccount ? '同账号设备' : '外部协助设备'}
                    </span>
                  </div>
                  <div className="font-metric mt-0.5 text-[11px] text-[var(--er-text-2)]">
                    {sess.mode === 'view' ? '观看模式' : '控制模式'} · 已连接 {formatElapsed(sess.startedAt, nowMs)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => disconnectControlledSession(sess.sessionId)}
                  className="shrink-0 rounded-lg bg-[var(--er-danger-tint)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-danger)] transition hover:opacity-85"
                >
                  断开
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center gap-2.5 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]/95 px-3.5 py-2 text-[var(--er-text)] shadow-[var(--er-popover-shadow)] backdrop-blur-md">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2.5 text-left"
        >
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--er-online)] opacity-75" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[var(--er-online)]" />
          </span>
          <MonitorCheck className="h-4 w-4 shrink-0 text-[var(--er-online)]" />
          <div className="text-[12px]">
            <div className="flex items-center gap-1.5 font-semibold">
              <span>
                正被「{primary.fromName}」{primary.sameAccount ? '同账号' : '外部协助'}
                {primary.mode === 'view' ? '观看' : '控制'}
              </span>
              {controlledSessions.length > 1 && (
                <span className="font-metric rounded-full bg-[var(--er-accent-tint)] px-1.5 py-0.2 text-[10px] text-[var(--er-accent)]">
                  +{controlledSessions.length - 1}
                </span>
              )}
            </div>
            <div className="font-metric text-[11px] text-[var(--er-text-2)]">
              已连接 {formatElapsed(primary.startedAt, nowMs)} · 点击{expanded ? '收起' : '查看'}明细
            </div>
          </div>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--er-text-3)]" />
          ) : (
            <ChevronUp className="h-3.5 w-3.5 text-[var(--er-text-3)]" />
          )}
        </button>

        <button
          type="button"
          onClick={() => disconnectControlledSession(primary.sessionId)}
          className="ml-1 flex items-center gap-1 rounded-xl bg-[var(--er-danger-tint)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--er-danger)] transition hover:opacity-85"
        >
          <PhoneOff className="h-3 w-3" />
          <span>断开</span>
        </button>
      </div>
    </div>
  )
}

const IncomingAssistModal: React.FC = () => {
  const { incomingRequest, respondIncomingRequest } = useApp()
  if (!incomingRequest) return null
  const isWebGesture = incomingRequest.reason === 'web_gesture'
  if (isWebGesture) {
    return (
      <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm">
        <div className="w-[400px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
          <h3 className="text-[16px] font-semibold text-[var(--er-text)]">浏览器端需授权屏幕共享</h3>
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--er-text-2)]">
            已识别来自同账号设备 <strong className="text-[var(--er-text)]">{incomingRequest.fromName}</strong>{' '}
            的免确认连接；因当前运行在浏览器中，需点击一次以触发浏览器的屏幕共享授权（使用 Polaris 桌面客户端即可完全静默无人值守直连）。
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button
              onClick={() => respondIncomingRequest(false)}
              className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 py-2 text-[13px] font-medium text-[var(--er-text-2)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              拒绝
            </button>
            <button
              onClick={() => respondIncomingRequest(true)}
              className="rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
            >
              同意并共享屏幕
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="er-macos-banner-in fixed right-4 top-12 z-[90] w-[368px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]/95 p-4 shadow-[var(--er-popover-shadow)] backdrop-blur-xl">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
          <MonitorCheck className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-[var(--er-text)]">
              {incomingRequest.isLanDirect ? 'Polaris 隔空直连请求' : '收到远程连接请求'}
            </span>
            {incomingRequest.verifyCode && (
              <span className="font-metric rounded-md bg-[var(--er-accent-tint)] px-2 py-0.5 text-[12px] font-bold tracking-wider text-[var(--er-accent)]">
                核验码 {incomingRequest.verifyCode}
              </span>
            )}
          </div>
          <p className="text-[12px] leading-relaxed text-[var(--er-text-2)]">
            <strong className="text-[var(--er-text)]">{incomingRequest.fromName}</strong> 请求
            {incomingRequest.mode === 'view' ? '观看' : '控制'}本机桌面
          </p>
          {incomingRequest.fromFingerprint && (
            <div className="font-metric truncate text-[10.5px] text-[var(--er-text-3)]">
              指纹：{incomingRequest.fromFingerprint}
            </div>
          )}
          {!(incomingRequest.peerAuth as { e2e?: unknown } | null | undefined)?.e2e && (
            <div className="text-[10.5px] text-[var(--er-warning,#B45309)]">对方版本较旧，无法验证身份；本次连接不能传送密码等敏感信息</div>
          )}
        </div>
      </div>

      <div className="mt-3.5 space-y-1.5">
        {incomingRequest.fromPublicKeyHex && (
          <button
            onClick={() => respondIncomingRequest(true, { trustPeer: true })}
            className="w-full rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
          >
            接受并永久信任（自动交换公钥）
          </button>
        )}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={() => respondIncomingRequest(true)}
            className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
          >
            {incomingRequest.fromPublicKeyHex ? '仅本次允许' : '同意并共享屏幕'}
          </button>
          <button
            onClick={() => respondIncomingRequest(false)}
            className="rounded-xl border border-[var(--er-danger)]/35 bg-[var(--er-danger-tint)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-danger)] transition hover:opacity-90"
          >
            拒绝
          </button>
        </div>
      </div>
    </div>
  )
}

const ClientSecurityLockOverlay: React.FC = () => {
  const { settings, updateSettings, pushToast } = useApp()
  const [pwd, setPwd] = useState('')
  const [errorMsg, setErrorMsg] = useState('')

  if (!settings.clientSecurityLockEnabled || settings.clientSecurityLockUnlocked) {
    return null
  }

  const handleUnlock = (e: React.FormEvent) => {
    e.preventDefault()
    if (!settings.clientSecurityLockPassword || pwd === settings.clientSecurityLockPassword) {
      setPwd('')
      setErrorMsg('')
      updateSettings({ clientSecurityLockUnlocked: true })
      pushToast('success', '客户端安全锁已解锁')
    } else {
      setErrorMsg('密码错误，请重试')
    }
  }

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-[var(--er-bg)]/88 p-4 backdrop-blur-xl">
      <form
        onSubmit={handleUnlock}
        className="w-full max-w-[380px] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]"
      >
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
            <Lock className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-[16px] font-semibold text-[var(--er-text)]">EasyRemote 客户端已锁定</h3>
            <p className="text-[12px] text-[var(--er-text-3)]">请输入客户端安全锁密码以继续操作</p>
          </div>
        </div>
        <input
          type="password"
          autoFocus
          value={pwd}
          onChange={(e) => {
            setPwd(e.target.value)
            if (errorMsg) setErrorMsg('')
          }}
          placeholder="输入安全锁密码"
          className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3.5 py-2.5 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
        />
        {errorMsg && <div className="mt-2 text-[12px] font-medium text-[var(--er-danger)]">{errorMsg}</div>}
        <button
          type="submit"
          className="mt-4 flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] py-2.5 text-[13px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
        >
          <ShieldCheck className="h-4 w-4" />
          <span>验证并解锁客户端</span>
        </button>
      </form>
    </div>
  )
}

const MainShell: React.FC = () => {
  const { activeTab } = useApp()

  return (
    <div className="flex h-[100dvh] w-screen flex-col overflow-hidden bg-[var(--er-sidebar)] text-[var(--er-text)]">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="relative z-[1] mb-2 mr-2 min-w-0 flex-1 overflow-hidden rounded-[14px] border border-[var(--er-border-strong)] bg-[var(--er-bg)]">
          {(activeTab === 'all' || activeTab === 'mine') && (
            <DeviceListView filterCategory={activeTab} />
          )}
          {activeTab === 'secondScreen' && <SecondScreenView />}
          {activeTab === 'assist' && <RemoteAssistView />}
          {activeTab === 'plugins' && <PluginCenterView />}
        </main>
      </div>

      <RemoteSessionOverlay />
      <FileTransferModal />
      <RemoteTerminalModal />
      <RemoteChromeModal />
      <PluginSessionModal />
      <PortMappingModal />
      <NasControlModal />
      <SettingsModal />
      <CommandPalette />
      <ControlledStatusBanner />
      <IncomingAssistModal />
      <AccountDeviceApprovalPrompt />
      <DeviceEnrollmentPendingBanner />
      <SecondScreenPairDialog />
      <ClientSecurityLockOverlay />
      <PasteFileProcessToast />
      <ToastContainer />
    </div>
  )
}

const StandaloneTerminalWindow: React.FC = () => {
  const params = useMemo(() => new URLSearchParams(window.location.search), [])
  const isLocal = params.get('isLocal') === '1' && Boolean(window.easyRemoteNative?.isElectron)
  const targetClientId = params.get('clientId') || ''
  const targetName = params.get('name') || 'EasyRemote'
  const targetIp = params.get('ip') || ''
  const signalUrl = params.get('signal') || 'ws://127.0.0.1:9446'
  const initialSessionId = params.get('sessionId') || undefined

  const [ready, setReady] = useState(isLocal)
  const [loginRequired, setLoginRequired] = useState(false)
  const clientRef = useRef<SignalingClient | null>(null)
  const outListenersRef = useRef<Set<(p: { termId: string; data: string }) => void>>(new Set())
  const exitListenersRef = useRef<Set<(p: { termId: string; code: number }) => void>>(new Set())

  useEffect(() => {
    document.title = `远程终端 · ${targetName}`
    if (isLocal) return
    const client = createPopOutSignalingClient(signalUrl)
    if (!client) {
      setLoginRequired(true)
      return
    }
    clientRef.current = client
    const offAuth = client.onAuthRejected((rejection) => setLoginRequired(Boolean(rejection)))
    const ephId = `er_termwin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    client.setRegisterPayload({
      clientId: ephId,
      codeId: '000 000 000',
      name: `EasyRemote Terminal (${targetName})`,
      os: 'macos',
      runtime: 'electron',
      ephemeral: true,
      specs: { cpu: '', gpu: '', memory: '', networkCard: '', osVersion: '' },
      monitors: [],
      allowAssist: false,
      assistCode: '',
      capabilities: {
        screenCapture: false,
        inputInjection: false,
        realFs: false,
        realTerminal: false,
        realPortForward: false,
      },
    })
    const unsub = client.onMessage((msg) => {
      if (msg.type === 'registered') {
        setReady(true)
        return
      }
      if (msg.type === 'channel:event' && msg.payload) {
        if (msg.payload.type === 'term:output') {
          for (const fn of outListenersRef.current) {
            fn({ termId: msg.payload.termId, data: msg.payload.data })
          }
        } else if (msg.payload.type === 'term:exit') {
          for (const fn of exitListenersRef.current) {
            fn({ termId: msg.payload.termId, code: Number(msg.payload.code ?? 0) })
          }
        }
      }
    })
    client.connect()
    return () => {
      unsub()
      offAuth()
      client.disconnect()
      clientRef.current = null
    }
  }, [isLocal, signalUrl, targetName])

  const rpc = useCallback<TerminalRpcFn>(
    async (action, payload = {}) => {
      if (isLocal && window.easyRemoteNative) {
        switch (action) {
          case 'term:check_env':
            return window.easyRemoteNative.termCheckEnv()
          case 'term:list':
            return window.easyRemoteNative.termList()
          case 'term:open':
            return window.easyRemoteNative.termOpen(payload.termId, payload.cwd, payload.name, {
              cols: payload.cols,
              rows: payload.rows,
              useTmux: payload.useTmux,
              attachExisting: payload.attachExisting,
            })
          case 'term:attach':
            return window.easyRemoteNative.termAttach(payload.termId, {
              cols: payload.cols,
              rows: payload.rows,
              replay: payload.replay,
            })
          case 'term:resize':
            return window.easyRemoteNative.termResize(payload.termId, payload.cols, payload.rows)
          case 'term:rename':
            return window.easyRemoteNative.termRename(payload.termId, payload.name)
          case 'term:input':
            return window.easyRemoteNative.termInput(payload.termId, payload.data)
          case 'term:detach':
            return window.easyRemoteNative.termDetach(payload.termId)
          case 'term:kill':
            return window.easyRemoteNative.termKill(payload.termId)
          case 'term:close':
            return window.easyRemoteNative.termClose(payload.termId, {
              detachOnly: payload.detachOnly,
            })
          default:
            return { ok: false, error: `unsupported_local_action:${action}` }
        }
      }
      if (!clientRef.current || !targetClientId) {
        return { ok: false, error: '远端信令隧道尚未就绪' }
      }
      return clientRef.current.requestRpc(targetClientId, action, payload)
    },
    [isLocal, targetClientId]
  )

  const onOutput = useCallback((cb: (p: { termId: string; data: string }) => void) => {
    if (isLocal && window.easyRemoteNative) {
      return window.easyRemoteNative.onTermOutput(cb)
    }
    outListenersRef.current.add(cb)
    return () => outListenersRef.current.delete(cb)
  }, [isLocal])

  const onExit = useCallback((cb: (p: { termId: string; code: number }) => void) => {
    if (isLocal && window.easyRemoteNative?.onTermExit) {
      return window.easyRemoteNative.onTermExit(cb)
    }
    exitListenersRef.current.add(cb)
    return () => exitListenersRef.current.delete(cb)
  }, [isLocal])

  if (!ready) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-[#050608] text-[13px] text-white/70">
        {loginRequired ? POP_OUT_LOGIN_REQUIRED : `正在打通到「${targetName}」的独立终端 PTY 隧道...`}
      </div>
    )
  }

  return (
    <div className="h-[100dvh] w-screen overflow-hidden bg-[#050608]">
      <TerminalWorkspace
        standalone
        deviceName={targetName}
        deviceIp={targetIp}
        isLocal={isLocal}
        rpc={rpc}
        onOutput={onOutput}
        onExit={onExit}
        initialSessionId={initialSessionId}
        transportLabel={isLocal ? '本机独立 PTY' : `独立远端 PTY · ${targetIp || targetClientId.slice(0, 10)}`}
      />
    </div>
  )
}

const StandaloneChromeWindow: React.FC = () => {
  const params = useMemo(() => new URLSearchParams(window.location.search), [])
  const isLocal = params.get('isLocal') === '1' && Boolean(window.easyRemoteNative?.isElectron)
  const targetClientId = params.get('clientId') || ''
  const targetName = params.get('name') || 'EasyRemote'
  const targetIp = params.get('ip') || ''
  const signalUrl = params.get('signal') || 'ws://127.0.0.1:9446'

  const [ready, setReady] = useState(isLocal)
  const [loginRequired, setLoginRequired] = useState(false)
  const [cdpTunnel, setCdpTunnel] = useState<{ localPort: number; remotePort: number } | null>(null)
  const clientRef = useRef<SignalingClient | null>(null)
  const frameListenersRef = useRef<
    Set<
      (p: {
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
    >
  >(new Set())
  const stateListenersRef = useRef<
    Set<(p: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void>
  >(new Set())
  const stoppedListenersRef = useRef<Set<(p: { reason?: string; code?: number }) => void>>(new Set())
  const tunnelConnsRef = useRef<Map<string, { ruleId: string; ready: boolean; queue: string[] }>>(new Map())
  const tunnelRuleRef = useRef<{ ruleId: string; localPort: number; remotePort: number } | null>(null)

  useEffect(() => {
    document.title = `远程 Chrome · ${targetName}`
    const client = isLocal ? null : createPopOutSignalingClient(signalUrl)
    if (!isLocal && !client) setLoginRequired(true)
    const offAuth = client?.onAuthRejected((rejection) => setLoginRequired(Boolean(rejection)))
    if (client) {
      clientRef.current = client
      const ephId = `er_chromewin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      client.setRegisterPayload({
        clientId: ephId,
        codeId: '000 000 000',
        name: `EasyRemote Chrome (${targetName})`,
        os: 'macos',
        runtime: 'electron',
        ephemeral: true,
        specs: { cpu: '', gpu: '', memory: '', networkCard: '', osVersion: '' },
        monitors: [],
        allowAssist: false,
        assistCode: '',
        capabilities: {
          screenCapture: false,
          inputInjection: false,
          realFs: false,
          realTerminal: false,
          realPortForward: false,
        },
      })
    }

    const unsubMsg = client?.onMessage((msg) => {
      if (msg.type === 'registered') {
        setReady(true)
        return
      }
      if (msg.type === 'channel:event' && msg.payload) {
        if (msg.payload.type === 'chrome:frame') {
          for (const fn of frameListenersRef.current) fn(msg.payload as any)
        } else if (msg.payload.type === 'chrome:state') {
          for (const fn of stateListenersRef.current) fn(msg.payload as any)
        } else if (msg.payload.type === 'chrome:stopped') {
          for (const fn of stoppedListenersRef.current) fn(msg.payload as any)
        } else if (msg.payload.type === 'port:data') {
          const c = tunnelConnsRef.current.get(msg.payload.connId)
          if (c && msg.payload.base64) {
            window.easyRemoteNative?.portWriteLocal(c.ruleId, msg.payload.connId, msg.payload.base64).catch(() => {})
          }
        } else if (msg.payload.type === 'port:closed') {
          const c = tunnelConnsRef.current.get(msg.payload.connId)
          if (c) {
            tunnelConnsRef.current.delete(msg.payload.connId)
            window.easyRemoteNative?.portCloseLocal(c.ruleId, msg.payload.connId).catch(() => {})
          }
        }
      }
    })

    const unsubConn = window.easyRemoteNative?.onLocalPortConnect(({ ruleId, connId }) => {
      const rule = tunnelRuleRef.current
      if (!rule || rule.ruleId !== ruleId || !client || !targetClientId) return
      tunnelConnsRef.current.set(connId, { ruleId, ready: false, queue: [] })
      client
        .requestRpc(targetClientId, 'port:open', { connId, host: '127.0.0.1', port: rule.remotePort })
        .then((res: any) => {
          const cur = tunnelConnsRef.current.get(connId)
          if (!cur) return
          if (!res?.ok) {
            tunnelConnsRef.current.delete(connId)
            window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
            return
          }
          cur.ready = true
          while (cur.queue.length > 0) {
            const b64 = cur.queue.shift()!
            client.requestRpc(targetClientId, 'port:data', { connId, base64: b64 }).catch(() => {})
          }
        })
        .catch(() => {
          tunnelConnsRef.current.delete(connId)
          window.easyRemoteNative?.portCloseLocal(ruleId, connId).catch(() => {})
        })
    })
    const unsubData = window.easyRemoteNative?.onLocalPortData(({ connId, base64 }) => {
      const cur = tunnelConnsRef.current.get(connId)
      if (!cur || !client || !targetClientId) return
      if (!cur.ready) cur.queue.push(base64)
      else client.requestRpc(targetClientId, 'port:data', { connId, base64 }).catch(() => {})
    })
    const unsubClosed = window.easyRemoteNative?.onLocalPortClosed(({ connId }) => {
      const cur = tunnelConnsRef.current.get(connId)
      if (cur && client && targetClientId) {
        tunnelConnsRef.current.delete(connId)
        client.requestRpc(targetClientId, 'port:close', { connId }).catch(() => {})
      }
    })

    client?.connect()
    return () => {
      if (tunnelRuleRef.current) {
        window.easyRemoteNative?.portStopLocal(tunnelRuleRef.current.ruleId).catch(() => {})
      }
      unsubConn?.()
      unsubData?.()
      unsubClosed?.()
      unsubMsg?.()
      offAuth?.()
      client?.disconnect()
      clientRef.current = null
    }
  }, [isLocal, signalUrl, targetClientId, targetName])

  const rpc = useCallback<ChromeRpcFn>(
    async (action, payload = {}) => {
      if (isLocal && window.easyRemoteNative) {
        switch (action) {
          case 'chrome:check_env':
            return window.easyRemoteNative.chromeCheckEnv()
          case 'chrome:start':
            return window.easyRemoteNative.chromeStart(payload)
          case 'chrome:stop':
            return window.easyRemoteNative.chromeStop()
          case 'chrome:list_tabs':
            return window.easyRemoteNative.chromeListTabs()
          case 'chrome:open_tab':
            return window.easyRemoteNative.chromeOpenTab(payload.url)
          case 'chrome:close_tab':
            return window.easyRemoteNative.chromeCloseTab(payload.targetId)
          case 'chrome:attach':
            return window.easyRemoteNative.chromeAttachTab(payload.targetId, payload)
          case 'chrome:detach':
            return window.easyRemoteNative.chromeDetachTab()
          case 'chrome:navigate':
            return window.easyRemoteNative.chromeNavigate(payload.targetId, payload.url)
          case 'chrome:nav_action':
            return window.easyRemoteNative.chromeNavAction(payload.targetId, payload.action)
          case 'chrome:resize':
            return window.easyRemoteNative.chromeResize(payload.targetId, payload.width, payload.height)
          case 'chrome:input':
            return window.easyRemoteNative.chromeInput(payload.targetId, payload.event || payload)
          case 'chrome:ack_frame':
          case 'chrome:frame_ack':
            return (
              window.easyRemoteNative.chromeAckFrame?.(payload.targetId, payload as any) ?? {
                ok: false,
              }
            )
          default:
            return { ok: false, error: `unsupported_local_chrome:${action}` }
        }
      }
      if (!clientRef.current || !targetClientId) {
        return { ok: false, error: '远端信令隧道尚未就绪' }
      }
      return clientRef.current.requestRpc(targetClientId, action, payload)
    },
    [isLocal, targetClientId]
  )

  const onFrame = useCallback(
    (
      cb: (p: {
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
    ) => {
      if (isLocal && window.easyRemoteNative) return window.easyRemoteNative.onChromeFrame(cb)
      frameListenersRef.current.add(cb)
      return () => frameListenersRef.current.delete(cb)
    },
    [isLocal]
  )

  const onState = useCallback(
    (cb: (p: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void) => {
      if (isLocal && window.easyRemoteNative) return window.easyRemoteNative.onChromeState(cb)
      stateListenersRef.current.add(cb)
      return () => stateListenersRef.current.delete(cb)
    },
    [isLocal]
  )

  const onStopped = useCallback(
    (cb: (p: { reason?: string; code?: number }) => void) => {
      if (isLocal && window.easyRemoteNative) return window.easyRemoteNative.onChromeStopped(cb)
      stoppedListenersRef.current.add(cb)
      return () => stoppedListenersRef.current.delete(cb)
    },
    [isLocal]
  )

  const handleToggleTunnel = async (enabled: boolean, localPort: number, remotePort: number) => {
    const ruleId = `cdp_win_${targetClientId || 'local'}`
    if (!enabled) {
      await window.easyRemoteNative?.portStopLocal(ruleId).catch(() => {})
      tunnelRuleRef.current = null
      setCdpTunnel(null)
      return { ok: true }
    }
    if (!window.easyRemoteNative?.portStartLocal || isLocal || !targetClientId) {
      return { ok: false, error: '仅远端 Electron 窗支持本地 TCP 隧道' }
    }
    try {
      tunnelRuleRef.current = { ruleId, localPort, remotePort }
      const res = await window.easyRemoteNative.portStartLocal(ruleId, localPort)
      setCdpTunnel({ localPort: res.localPort || localPort, remotePort })
      return { ok: true, localPort: res.localPort || localPort }
    } catch (err: any) {
      tunnelRuleRef.current = null
      return { ok: false, error: err?.message || '监听本地端口失败' }
    }
  }

  if (!ready) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-[#050608] text-[13px] text-white/70">
        {loginRequired ? POP_OUT_LOGIN_REQUIRED : `正在打通到「${targetName}」的独立 Chrome CDP 隧道...`}
      </div>
    )
  }

  return (
    <div className="h-[100dvh] w-screen overflow-hidden bg-[#050608]">
      <ChromeWorkspace
        standalone
        deviceName={targetName}
        deviceIp={targetIp}
        isLocal={isLocal}
        rpc={rpc}
        onFrame={onFrame}
        onState={onState}
        onStopped={onStopped}
        cdpTunnel={cdpTunnel}
        onToggleCdpTunnel={!isLocal && Boolean(window.easyRemoteNative?.portStartLocal) ? handleToggleTunnel : undefined}
      />
    </div>
  )
}

const StandaloneDesktopShell: React.FC<{ targetName: string; pipMode?: boolean }> = ({
  targetName,
  pipMode = false,
}) => {
  const { activeSession } = useApp()
  useEffect(() => {
    document.title = pipMode ? `置顶小窗 · ${targetName}` : `远程桌面 · ${targetName}`
  }, [pipMode, targetName])

  return (
    <div className="relative h-[100dvh] w-screen overflow-hidden bg-[#050608]">
      {!activeSession && (
        <div className="flex h-full w-full flex-col items-center justify-center text-[#F4F5F7]">
          <Loader2 className="h-8 w-8 animate-spin text-[#5E97FF]" />
          <div className="mt-3 text-[14px] font-medium">正在连接「{targetName}」独立远程桌面...</div>
        </div>
      )}
      <RemoteSessionOverlay standaloneMode pipMode={pipMode} />
      <FileTransferModal />
      <RemoteTerminalModal />
      <RemoteChromeModal />
      <PluginSessionModal />
      <PortMappingModal />
      <NasControlModal />
      <ClientSecurityLockOverlay />
      <PasteFileProcessToast />
      <ToastContainer />
    </div>
  )
}

const StandaloneDesktopWindow: React.FC = () => {
  const target = useMemo<StandaloneDesktopTarget>(() => {
    const p = new URLSearchParams(window.location.search)
    return {
      deviceId: p.get('deviceId') || undefined,
      clientId: p.get('clientId') || undefined,
      name: p.get('name') || 'EasyRemote',
      ip: p.get('ip') || undefined,
      os: p.get('os') || undefined,
      isLocal: p.get('isLocal') === '1',
      signalUrl: p.get('signal') || undefined,
      pipMode: p.get('pip') === '1',
    }
  }, [])

  return (
    <AppProvider standaloneDesktop={target}>
      <StandaloneDesktopShell targetName={target.name} pipMode={target.pipMode} />
    </AppProvider>
  )
}

export function App() {
  const windowKind =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('window')
      : null

  if (windowKind === 'terminal') {
    return <StandaloneTerminalWindow />
  }
  if (windowKind === 'chrome') {
    return <StandaloneChromeWindow />
  }
  if (windowKind === 'desktop') {
    return <StandaloneDesktopWindow />
  }

  return (
    <AppProvider>
      <MainShell />
    </AppProvider>
  )
}

export default App
