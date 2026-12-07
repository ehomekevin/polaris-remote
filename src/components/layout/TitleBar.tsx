import React, { useEffect, useState } from 'react'
import { ArrowUpCircle, Globe, Lock, MonitorPlay, Moon, RefreshCw, Search, ShieldCheck, Sun, Wifi } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import type { UpdateViewModel } from '../../types/native'
import { MOD_KEY, modShortcut } from '../../utils/platformKeys'

export const TitleBar: React.FC = () => {
  const {
    serverStatus,
    signalingAuthRejected,
    reconnectServer,
    activeSession,
    restoreSession,
    settings,
    updateSettings,
    pushToast,
    signalingRttMs,
    lanIps,
    isElectronRuntime,
  } = useApp()
  const [showNetDetail, setShowNetDetail] = useState(false)
  const [updateState, setUpdateState] = useState<UpdateViewModel | null>(null)
  const isDark = settings.theme === 'dark'

  useEffect(() => {
    if (!isElectronRuntime || !window.easyRemoteNative?.updateGetState) return
    window.easyRemoteNative
      .updateGetState()
      .then((res) => {
        if (res?.ok && res.update) setUpdateState(res.update)
      })
      .catch(() => {})
    const off = window.easyRemoteNative.onUpdateStateChanged?.((next) => setUpdateState(next))
    return () => {
      off?.()
    }
  }, [isElectronRuntime])

  const hasReadyUpdate = Boolean(updateState?.download?.phase === 'ready' && updateState?.latestVersion)
  const hasAvailableUpdate = Boolean(
    !hasReadyUpdate &&
      updateState?.latestVersion &&
      (updateState.status === 'available' || updateState.status === 'required')
  )
  const isCloudUrl = /^wss:\/\//i.test(settings.signalingUrl || '') ||
    (!/^wss?:\/\/(localhost|127\.0\.0\.1|::1)(:|\/|$)/i.test(settings.signalingUrl || '') && Boolean(settings.signalingUrl))
  const awaitingCloudLogin =
    !isElectronRuntime &&
    isCloudUrl &&
    !settings.account?.loggedIn &&
    !settings.signalingToken

  // The hub refused us (4001) without any credentials: say so instead of an endless "reconnecting".
  const cloudLoginRequired = serverStatus !== 'connected' && signalingAuthRejected === 'missing_credentials'
  const cloudCredentialsRejected = serverStatus !== 'connected' && signalingAuthRejected === 'invalid_credentials'

  const statusText = awaitingCloudLogin
    ? '云端就绪 · 待登录'
    : cloudLoginRequired
      ? '云端需要登录'
      : cloudCredentialsRejected
        ? '云端凭据失效 · 请重新登录'
        : serverStatus === 'connected'
          ? isCloudUrl
            ? '云端已连接'
            : '本地节点就绪'
          : '重连中...'

  const overlayActive = Boolean(activeSession && !activeSession.minimized)

  return (
    <header
      className={`${overlayActive ? 'er-no-drag' : 'er-drag-region'} relative z-20 flex h-10 shrink-0 select-none items-center justify-between bg-[var(--er-sidebar)] pr-3.5 ${
        isElectronRuntime ? 'pl-[76px]' : 'pl-4'
      }`}
    >
      {/* Left: Quiet Environment Context */}
      <div className="flex min-w-0 items-center gap-2">
        {!isElectronRuntime && (
          <span className="er-no-drag inline-flex items-center gap-1 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--er-text-2)] shadow-[var(--er-btn-shadow)]">
            <Globe className="h-3 w-3 text-[var(--er-accent)]" />
            Web 工作台
          </span>
        )}
        <span className="font-metric truncate text-[10.5px] font-medium tracking-[0.04em] text-[var(--er-text-3)]">
          v{updateState?.currentVersion || '1.0.9'}
        </span>
        {(hasReadyUpdate || hasAvailableUpdate) && (
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('polaris:open-settings-about'))}
            className={`er-no-drag inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold transition ${
              hasReadyUpdate
                ? 'bg-[var(--er-online-tint)] text-[var(--er-online)] hover:opacity-90'
                : 'bg-[var(--er-accent-tint)] text-[var(--er-accent)] hover:opacity-90'
            }`}
          >
            <ArrowUpCircle className="h-3 w-3" />
            <span>
              {hasReadyUpdate
                ? `v${updateState?.latestVersion} 已就绪 · 重启安装`
                : `发现新版本 v${updateState?.latestVersion}`}
            </span>
          </button>
        )}
      </div>

      {/* Right: Search Command Palette, Theme Toggle, Quick Lock, Session Pill, Signal Status */}
      <div className="er-no-drag flex items-center gap-2">
        <button
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent('easyremote:open-cmd'))}
          title={`全局搜索与命令面板 (${modShortcut('K')})`}
          className="inline-flex h-7 items-center gap-2 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 text-[12px] text-[var(--er-text-2)] shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
        >
          <Search className="h-3 w-3 text-[var(--er-text-3)]" />
          <span className="hidden sm:inline">搜索与命令</span>
          <span className="inline-flex items-center gap-0.5">
            <kbd className="er-kbd">{MOD_KEY}</kbd>
            <kbd className="er-kbd">K</kbd>
          </span>
        </button>

        <button
          type="button"
          onClick={() => updateSettings({ theme: isDark ? 'light' : 'dark' })}
          title={isDark ? '切换为 Porcelain Sky 明色外观' : '切换为 Midnight Aerospace 暗色外观'}
          aria-label="切换明暗主题"
          className="er-circle-btn sm"
        >
          {isDark ? <Sun className="h-3.5 w-3.5 text-[var(--er-warn)]" /> : <Moon className="h-3.5 w-3.5" />}
        </button>

        {settings.clientSecurityLockEnabled && settings.clientSecurityLockUnlocked && (
          <button
            onClick={() => {
              updateSettings({ clientSecurityLockUnlocked: false })
              pushToast('info', '已锁定客户端界面')
            }}
            title="立即锁定客户端"
            className="flex h-7 items-center gap-1 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 text-[11px] font-medium text-[var(--er-text)] shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)]"
          >
            <Lock className="h-3 w-3 text-[var(--er-accent)]" />
            <span>锁屏</span>
          </button>
        )}

        {activeSession && activeSession.minimized && (
          <button
            onClick={restoreSession}
            className="flex h-7 items-center gap-1.5 rounded-full bg-[var(--er-accent)] px-3 text-[11.5px] font-semibold text-white shadow-sm transition hover:opacity-90"
          >
            <MonitorPlay className="h-3.5 w-3.5" />
            <span>返回：{activeSession.deviceName}</span>
          </button>
        )}

        <div className="relative">
          <button
            onClick={() => {
              if (awaitingCloudLogin) {
                window.dispatchEvent(new CustomEvent('polaris:open-account'))
              } else {
                setShowNetDetail((v) => !v)
              }
            }}
            className="flex h-7 items-center gap-1.5 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 text-[12px] text-[var(--er-text-2)] shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
          >
            <span className="relative flex h-2 w-2">
              {serverStatus === 'connected' ? (
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--er-online)] ring-2 ring-[var(--er-online)]/25" />
              ) : awaitingCloudLogin ? (
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--er-accent)]" />
              ) : (
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--er-warn)]" />
              )}
            </span>
            <span>{statusText}</span>
            {signalingRttMs > 0 && (
              <span className="font-metric text-[11px] font-semibold text-[var(--er-online)]">
                {signalingRttMs}ms
              </span>
            )}
          </button>

          {showNetDetail && (
            <div className="er-pop-in absolute right-0 top-9 z-50 w-72 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 shadow-[var(--er-popover-shadow)]">
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-[var(--er-accent)]" />
                  <span className="text-[13px] font-semibold text-[var(--er-text)]">节点连接状态</span>
                </div>
                <span
                  className={`font-metric rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                    serverStatus === 'connected'
                      ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                      : 'bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                  }`}
                >
                  {serverStatus === 'connected'
                    ? `${signalingRttMs > 0 ? `${signalingRttMs} ms` : '已连接'}`
                    : awaitingCloudLogin
                      ? '待登录'
                      : '离线'}
                </span>
              </div>
              <div className="space-y-2 text-[12px] text-[var(--er-text-2)]">
                <div className="flex justify-between gap-2">
                  <span>信令接入点</span>
                  <span className="font-metric truncate font-medium text-[var(--er-text)]">
                    {settings.signalingUrl || (lanIps[0] ? `ws://${lanIps[0]}:9446` : 'ws://127.0.0.1:9446')}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>传输加密协议</span>
                  <span className="font-metric font-medium text-[var(--er-text)]">TLS 1.3 + DTLS</span>
                </div>
                <div className="flex justify-between">
                  <span>传输策略</span>
                  <span className="flex items-center gap-1 font-medium text-[var(--er-online)]">
                    <Wifi className="h-3.5 w-3.5" /> 纯 P2P 优先
                  </span>
                </div>
              </div>
              <button
                onClick={() => {
                  reconnectServer()
                  setShowNetDetail(false)
                }}
                className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] py-1.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重新检测节点
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}
