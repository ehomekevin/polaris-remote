import React, { useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRight,
  Download,
  Edit3,
  ExternalLink,
  FolderSync,
  Globe,
  KeyRound,
  LogIn,
  Monitor,
  Radar,
  RefreshCw,
  Search,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { formatAccountDisplay } from '../../../shared/accountIdentity.mjs'
import { DEFAULT_RELEASE_DOWNLOAD_URL } from '../../../shared/endpoints.mjs'
import { Device } from '../../types/remote'
import { EasyRemoteLogo } from '../common/BrandIcons'
import { DeviceFanDeck } from './DeviceFanDeck'
import { DeviceDetailPanel } from './DeviceDetailPanel'
import { AirDropLanRadar } from '../network/AirDropLanRadar'

interface DeviceListViewProps {
  filterCategory: 'all' | 'mine'
}

export const DeviceListView: React.FC<DeviceListViewProps> = ({ filterCategory }) => {
  const {
    devices,
    deviceSnapshots,
    selectedDeviceId,
    setSelectedDeviceId,
    startSession,
    openDesktopInNewWindow,
    openFileTransfer,
    openTerminal,
    openChrome,
    renameDevice,
    deleteDevice,
    wakeOnLanDevice,
    takeoverDevice,
    clientId,
    pushToast,
    settings,
    setActiveTab,
    signalingConnected,
    signalingRttMs,
    tailscaleStatus,
    tailscaleLoading,
    refreshTailscaleStatus,
    connectSmartPeer,
    lanPeers,
    lanScanning,
    scanLanPeers,
  } = useApp()

  const [radarOpen, setRadarOpen] = useState(false)

  const [query, setQuery] = useState('')
  const [searchExpanded, setSearchExpanded] = useState(false)
  const [switchDir, setSwitchDir] = useState<-1 | 1>(1)
  const [launchMode, setLaunchMode] = useState<'desktop' | 'window' | 'view'>('desktop')
  const [takeoverPromptDevice, setTakeoverPromptDevice] = useState<Device | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    device: Device
  } | null>(null)
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null)

  const visibleDevices = useMemo(() => {
    return devices.filter((d) => {
      if (filterCategory === 'mine' && d.category !== 'mine') return false
      if (!query.trim()) return true
      const q = query.trim().toLowerCase()
      return d.name.toLowerCase().includes(q) || d.codeId.replace(/\s+/g, '').includes(q)
    })
  }, [devices, filterCategory, query])

  const activeDevice =
    visibleDevices.find((d) => d.id === selectedDeviceId) ?? visibleDevices[0]

  const onlineCount = useMemo(
    () => visibleDevices.filter((d) => d.status === 'online' || d.status === 'controlled').length,
    [visibleDevices]
  )

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null)
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [contextMenu])

  const handleSelectDevice = (id: string, dir?: -1 | 1) => {
    if (id === activeDevice?.id) return
    if (dir !== undefined) {
      setSwitchDir(dir)
    } else if (visibleDevices.length > 1 && activeDevice) {
      const curIdx = visibleDevices.findIndex((d) => d.id === activeDevice.id)
      const nextIdx = visibleDevices.findIndex((d) => d.id === id)
      if (curIdx >= 0 && nextIdx >= 0) {
        let diff = nextIdx - curIdx
        if (diff > visibleDevices.length / 2) diff -= visibleDevices.length
        if (diff < -visibleDevices.length / 2) diff += visibleDevices.length
        setSwitchDir(diff < 0 ? -1 : 1)
      }
    }
    setSelectedDeviceId(id)
  }

  const handleActivateDevice = (dev: Device) => {
    if (dev.status === 'sleeping') {
      wakeOnLanDevice(dev.id)
      return
    }
    if (dev.isLivePeer && dev.allowSameAccountControl === false) {
      pushToast('warning', '被控端已关闭「允许同账号免确认控制本设备」，请在对方安全设置中开启')
      return
    }
    if (dev.status === 'controlled' && dev.controlledByClientId !== clientId) {
      setTakeoverPromptDevice(dev)
      return
    }
    if (dev.status !== 'online') {
      pushToast('warning', '目标设备当前离线')
      return
    }
    if (dev.isLocal) {
      pushToast('info', '当前为本机设备，不支持远程控制自己')
      return
    }
    if (launchMode === 'window') {
      openDesktopInNewWindow(dev)
      return
    }
    if (launchMode === 'view') {
      startSession(dev, { mode: 'view' })
      return
    }
    startSession(dev, { mode: 'control' })
  }

  const activeCueLabel = useMemo(() => {
    if (!activeDevice) return undefined
    if (activeDevice.status === 'sleeping') return '点击唤醒'
    if (activeDevice.status === 'controlled' && activeDevice.controlledByClientId !== clientId) {
      return '点击接管会话'
    }
    if (activeDevice.isLocal) {
      return '当前本机（不支持自控）'
    }
    if (launchMode === 'window') return '独立窗口打开'
    if (launchMode === 'view') return '只读观看画面'
    return '点击进入桌面'
  }, [activeDevice, clientId, launchMode])

  const handleStageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    if (visibleDevices.length === 0) return

    if (
      e.key === 'ArrowRight' ||
      e.key === 'ArrowDown' ||
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowUp'
    ) {
      e.preventDefault()
      const idx = Math.max(
        0,
        visibleDevices.findIndex((d) => d.id === activeDevice?.id)
      )
      const delta: -1 | 1 = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1
      const nextIdx = (idx + delta + visibleDevices.length) % visibleDevices.length
      handleSelectDevice(visibleDevices[nextIdx].id, delta)
      return
    }

    if (e.key === 'Enter' && activeDevice) {
      e.preventDefault()
      handleActivateDevice(activeDevice)
    }
  }

  const handleOpenContextMenu = (e: React.MouseEvent, dev: Device) => {
    e.preventDefault()
    e.stopPropagation()
    handleSelectDevice(dev.id)
    const menuW = 192
    const menuH = dev.isLocal ? 236 : 276
    const x = Math.min(e.clientX, window.innerWidth - menuW - 12)
    const y = Math.min(e.clientY, window.innerHeight - menuH - 12)
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), device: dev })
  }

  return (
    <div
      tabIndex={0}
      onKeyDown={handleStageKeyDown}
      className="h-full overflow-y-auto bg-[var(--er-bg)] outline-none"
    >
      <div className="er-page-shell flex min-h-full flex-col px-6 py-3.5 xl:px-10 xl:py-5">
        {/* Compact Top Utility Row */}
        <div className="mb-1.5 flex shrink-0 flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {visibleDevices.length > 0 && (
              visibleDevices.length >= 4 || searchExpanded || query.length > 0 ? (
                <div className="er-pop-in er-input-box h-8 w-[240px] max-w-[55vw] px-2.5">
                  <Search className="h-3.5 w-3.5 shrink-0 text-[var(--er-text-3)]" />
                  <input
                    autoFocus={searchExpanded && query.length === 0}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onBlur={() => {
                      if (!query.trim() && visibleDevices.length < 4) {
                        setSearchExpanded(false)
                      }
                    }}
                    placeholder="搜索设备或 9 位 ID..."
                    className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none"
                  />
                  {(query || searchExpanded) && (
                    <button
                      type="button"
                      onClick={() => {
                        setQuery('')
                        setSearchExpanded(false)
                      }}
                      aria-label="收起搜索"
                      className="text-[var(--er-text-3)] hover:text-[var(--er-text)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setSearchExpanded(true)}
                  aria-label="搜索设备"
                  title="搜索设备或 9 位 ID"
                  className="er-circle-btn sm"
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              )
            )}

            <div className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 text-[11.5px] font-medium text-[var(--er-text-2)] shadow-[var(--er-btn-shadow)]">
              <span
                className={`er-dot ${
                  onlineCount > 0 ? 'online' : signalingConnected ? 'online' : 'offline'
                }`}
              />
              {visibleDevices.length > 0 ? (
                <>
                  <span className="font-metric">{onlineCount} 台在线</span>
                  <span className="text-[var(--er-text-3)]">/ {visibleDevices.length}</span>
                </>
              ) : (
                <span>
                  {settings.account?.loggedIn
                    ? signalingConnected
                      ? `云端已连接 · ${signalingRttMs > 0 ? `${signalingRttMs}ms` : '待绑定设备'}`
                      : '正在连接云端信令...'
                    : 'Web 控制端就绪 · 等待账号登录'}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {window.easyRemoteNative?.discoverLanSignaling && (
              <button
                type="button"
                onClick={() => {
                  const next = !radarOpen
                  setRadarOpen(next)
                  if (next) void scanLanPeers({ silent: true })
                }}
                className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition ${
                  radarOpen
                    ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                    : 'border-[var(--er-border)] bg-[var(--er-surface)] text-[var(--er-text-2)] shadow-[var(--er-btn-shadow)] hover:text-[var(--er-text)]'
                }`}
              >
                <Radar className={`h-3.5 w-3.5 ${lanScanning ? 'animate-spin' : ''}`} />
                <span>隔空发现雷达</span>
                {lanPeers.length > 0 && (
                  <span className="rounded-full bg-[var(--er-online-tint)] px-1.5 text-[10px] font-semibold text-[var(--er-online)]">
                    {lanPeers.length}
                  </span>
                )}
              </button>
            )}
            {visibleDevices.length > 1 && (
              <span className="hidden items-center gap-1 text-[11.5px] text-[var(--er-text-3)] sm:inline-flex">
                <kbd className="er-kbd">←</kbd>
                <kbd className="er-kbd">→</kbd>
                <span className="ml-0.5">滑动或点击屏幕进入</span>
              </span>
            )}
          </div>
        </div>

        {radarOpen && <AirDropLanRadar onClose={() => setRadarOpen(false)} />}

        {/* Native Tailscale Mesh Quick-Connect Strip */}
        {tailscaleStatus?.running && tailscaleStatus.peers.some((p) => p.online) && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3.5 py-2.5 shadow-[var(--er-card-shadow)]">
            <div className="flex flex-wrap items-center gap-2 text-[12px]">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--er-text)]">
                <span className="er-dot online" />
                Tailscale 异地组网直连
              </span>
              {tailscaleStatus.peers
                .filter((p) => p.online)
                .slice(0, 4)
                .map((peer) => (
                  <button
                    key={peer.id}
                    type="button"
                    onClick={() =>
                      void connectSmartPeer({
                        wsUrl: peer.wsUrl,
                        name: peer.polarisName || peer.hostName,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--er-text)] hover:border-[var(--er-accent)]/45 hover:bg-[var(--er-hover)]"
                  >
                    <span>{peer.polarisName || peer.hostName}</span>
                    <span className="font-metric text-[10.5px] text-[var(--er-text-3)]">
                      {peer.polarisReachable ? `${peer.polarisRttMs}ms` : peer.ipv4}
                    </span>
                  </button>
                ))}
            </div>
            <button
              type="button"
              disabled={tailscaleLoading}
              onClick={() => void refreshTailscaleStatus({ probePolaris: true })}
              className="inline-flex items-center gap-1 rounded-full border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${tailscaleLoading ? 'animate-spin' : ''}`} />
              <span>{tailscaleLoading ? '探测中' : '扫描'}</span>
            </button>
          </div>
        )}

        {/* Fanned 3D Perspective Screen-Snapshot Deck OR Real Onboarding Hub */}
        <div className="my-auto flex w-full flex-col py-1 xl:py-2 2xl:py-4">
        {visibleDevices.length === 0 ? (
          query.trim() ? (
            <div className="my-10 rounded-2xl border border-dashed border-[var(--er-border-strong)] bg-[var(--er-surface)]/60 py-14 text-center">
              <p className="text-[13px] text-[var(--er-text-2)]">
                暂无匹配「{query.trim()}」的设备
              </p>
              <button
                type="button"
                onClick={() => setQuery('')}
                className="mt-3 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--er-text)] shadow-[var(--er-btn-shadow)] hover:bg-[var(--er-hover)]"
              >
                清空搜索条件
              </button>
            </div>
          ) : !settings.account?.loggedIn ? (
            <div className="er-pop-in mx-auto w-full max-w-[900px] py-4">
              <div className="mb-6 flex flex-col items-center text-center">
                <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] shadow-[var(--er-card-shadow)]">
                  <EasyRemoteLogo size={34} />
                </div>
                <h1 className="er-t-entity text-[var(--er-text)]">连接你的跨屏工作站</h1>
                <p className="mt-2 max-w-[540px] text-[13px] leading-relaxed text-[var(--er-text-2)]">
                  登录同一北极星账号，即可跨网络自动发现并远控你的 macOS 电脑；也可直接下载桌面被控端，或使用 9 位设备码发起临时协作。
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="er-card flex flex-col justify-between p-5">
                  <div>
                    <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
                      <LogIn className="h-4 w-4" />
                    </div>
                    <h2 className="text-[14.5px] font-semibold text-[var(--er-text)]">登录 / 注册账号</h2>
                    <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--er-text-2)]">
                      支持邮箱或手机号注册。账号下绑定的所有在线电脑将自动实时同步至此列表。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent('polaris:open-account'))}
                    className="mt-5 inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-4 text-[12.5px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                  >
                    <span>立即登录或注册</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="er-card flex flex-col justify-between p-5">
                  <div>
                    <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--er-subtle)] text-[var(--er-text)]">
                      <Download className="h-4 w-4" />
                    </div>
                    <h2 className="text-[14.5px] font-semibold text-[var(--er-text)]">安装 macOS 桌面端</h2>
                    <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--er-text-2)]">
                      在需要被控的 Mac 上运行北极星 Polaris 桌面宿主，提供原生画面串流、远程终端与文件直传。
                    </p>
                  </div>
                  <a
                    href={DEFAULT_RELEASE_DOWNLOAD_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-5 inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-subtle)] px-4 text-[12.5px] font-semibold text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
                  >
                    <Download className="h-3.5 w-3.5 text-[var(--er-accent)]" />
                    <span>下载 macOS 版 (.dmg)</span>
                  </a>
                </div>

                <div className="er-card flex flex-col justify-between p-5">
                  <div>
                    <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--er-subtle)] text-[var(--er-text)]">
                      <KeyRound className="h-4 w-4" />
                    </div>
                    <h2 className="text-[14.5px] font-semibold text-[var(--er-text)]">
                      {window.easyRemoteNative?.discoverLanSignaling ? '局域网隔空发现 / 设备码' : '设备码快速协助'}
                    </h2>
                    <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--er-text-2)]">
                      {window.easyRemoteNative?.discoverLanSignaling
                        ? '无需登录账号，直接打开局域网隔空发现雷达扫描同 Wi-Fi 设备，或输入 9 位设备 ID 连接。'
                        : '无需注册同账号，直接输入对方桌面端显示的 9 位设备 ID 与临时验证码即可连接。'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.easyRemoteNative?.discoverLanSignaling) {
                        setRadarOpen(true)
                        void scanLanPeers({ silent: false })
                      } else {
                        setActiveTab('assist')
                      }
                    }}
                    className="mt-5 inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-subtle)] px-4 text-[12.5px] font-semibold text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
                  >
                    <span>{window.easyRemoteNative?.discoverLanSignaling ? '扫描局域网设备' : '前往远程协助'}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="er-pop-in mx-auto w-full max-w-[780px] py-4">
              <div className="er-card p-6 xl:p-8">
                <div className="flex flex-col items-center text-center">
                  <div className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--er-online-tint)] px-3 py-1 text-[11px] font-semibold text-[var(--er-online)]">
                    <span className="er-dot online" />
                    <span>
                      {signalingConnected
                        ? `云端信令已就绪 · ${signalingRttMs > 0 ? `${signalingRttMs}ms` : '等待设备上线'}`
                        : '正在同步账号设备列表...'}
                    </span>
                  </div>
                  <h2 className="er-t-entity text-[var(--er-text)]">账号已就绪，接入你的第一台电脑</h2>
                  <p className="mt-1.5 max-w-[520px] text-[12.5px] leading-relaxed text-[var(--er-text-2)]">
                    当前账号：
                    <span className="font-metric font-semibold text-[var(--er-text)]">
                      {' '}
                      {formatAccountDisplay(settings.account) || settings.account.nickname || settings.account.accountId}
                    </span>
                    。在目标电脑启动桌面端并登录同一账号，即刻在此显示真实在线主机。
                  </p>
                </div>

                <div className="mt-6 grid grid-cols-1 gap-3.5 md:grid-cols-2">
                  <div className="rounded-2xl border border-[var(--er-border)] bg-[var(--er-subtle)]/70 p-4">
                    <div className="font-metric text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--er-accent)]">
                      STEP 01 · 下载宿主客户端
                    </div>
                    <div className="mt-1 text-[13.5px] font-semibold text-[var(--er-text)]">安装北极星 Polaris 桌面版</div>
                    <p className="mt-1 text-[12px] leading-relaxed text-[var(--er-text-2)]">
                      内置原生 ScreenCaptureKit 硬件串流与 Rust PTY 终端，开机即挂载云端专线。
                    </p>
                    <a
                      href={DEFAULT_RELEASE_DOWNLOAD_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-3.5 inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--er-cta-bg)] px-3.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>下载 macOS 客户端 (.dmg)</span>
                    </a>
                  </div>

                  <div className="rounded-2xl border border-[var(--er-border)] bg-[var(--er-subtle)]/70 p-4">
                    <div className="font-metric text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[var(--er-accent)]">
                      STEP 02 · 同账号自动发现
                    </div>
                    <div className="mt-1 text-[13.5px] font-semibold text-[var(--er-text)]">登录同一账号并授权权限</div>
                    <p className="mt-1 text-[12px] leading-relaxed text-[var(--er-text-2)]">
                      桌面端登录后按提示开启「屏幕录制」与「辅助功能」，本页无需刷新将自动出现主机卡片。
                    </p>
                    <button
                      type="button"
                      onClick={() => setActiveTab('assist')}
                      className="mt-3.5 inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-3.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[var(--er-accent)]" />
                      <span>或通过 9 位设备码远控</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )
        ) : (
          <>
            <div className="mb-2.5 xl:mb-3.5 2xl:mb-5">
              <DeviceFanDeck
                devices={visibleDevices}
                activeDeviceId={activeDevice?.id || visibleDevices[0].id}
                onSelect={handleSelectDevice}
                onActivateDevice={handleActivateDevice}
                onContextMenuDevice={handleOpenContextMenu}
                deviceSnapshots={deviceSnapshots}
                activeCueLabel={activeCueLabel}
              />
            </div>

            {activeDevice && (
              <DeviceDetailPanel
                device={activeDevice}
                transitionDir={switchDir}
                launchMode={launchMode}
                onLaunchModeChange={setLaunchMode}
              />
            )}
          </>
        )}
        </div>
      </div>

      {/* Screen-Click Takeover Confirmation Modal */}
      {takeoverPromptDevice && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm">
          <div className="er-pop-in w-[380px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
            <h3 className="text-[16px] font-semibold text-[var(--er-text)]">接管当前设备</h3>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--er-text-2)]">
              当前设备正在被「{takeoverPromptDevice.controlledBy ?? '其他设备'}」控制中；选择「接管远控」将断开对方控制，或可仅以只读方式观看。
            </p>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button
                onClick={() => setTakeoverPromptDevice(null)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 py-2 text-[13px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  const target = takeoverPromptDevice
                  setTakeoverPromptDevice(null)
                  startSession(target, { mode: 'view' })
                }}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3.5 py-2 text-[13px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
              >
                仅观看模式
              </button>
              <button
                onClick={() => {
                  const target = takeoverPromptDevice
                  setTakeoverPromptDevice(null)
                  takeoverDevice(target.id)
                }}
                className="rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
              >
                确认接管控制
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Device Context Menu */}
      {contextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="er-pop-in fixed z-50 w-48 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-1.5 text-[12px] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]"
        >
          <button
            onClick={() => {
              const d = contextMenu.device
              setContextMenu(null)
              if (d.status !== 'online' && !d.isLocal) {
                pushToast('warning', '目标设备当前不在线')
                return
              }
              startSession(d, { mode: 'control' })
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <Monitor className="h-3.5 w-3.5 text-[var(--er-accent)]" /> 立即远控
          </button>
          <button
            onClick={() => {
              const d = contextMenu.device
              setContextMenu(null)
              openDesktopInNewWindow(d)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <ExternalLink className="h-3.5 w-3.5 text-[var(--er-accent)]" /> 独立新窗口
          </button>
          <div className="my-1 border-t border-[var(--er-border)]" />
          <button
            onClick={() => {
              const d = contextMenu.device
              setContextMenu(null)
              openFileTransfer(d.id)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <FolderSync className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 远程文件
          </button>
          <button
            onClick={() => {
              const d = contextMenu.device
              setContextMenu(null)
              openTerminal(d.id)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <TerminalIcon className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 远程终端
          </button>
          <button
            onClick={() => {
              const d = contextMenu.device
              setContextMenu(null)
              openChrome(d.id)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <Globe className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 远程 Chrome
          </button>
          <div className="my-1 border-t border-[var(--er-border)]" />
          <button
            onClick={() => {
              const d = contextMenu.device
              setContextMenu(null)
              setRenameTarget({ id: d.id, name: d.name })
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <Edit3 className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 重命名
          </button>
          {!contextMenu.device.isLocal && (
            <button
              onClick={() => {
                const d = contextMenu.device
                setContextMenu(null)
                void deleteDevice(d.id)
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--er-danger)] hover:bg-[var(--er-danger-tint)]"
            >
              <Trash2 className="h-3.5 w-3.5" /> 删除设备
            </button>
          )}
        </div>
      )}

      {/* Inline Rename Modal */}
      {renameTarget && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm">
          <div className="er-pop-in w-[340px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-5 shadow-[var(--er-popover-shadow)]">
            <h3 className="mb-3 text-[14px] font-semibold text-[var(--er-text)]">重命名设备</h3>
            <input
              autoFocus
              value={renameTarget.name}
              maxLength={32}
              onChange={(e) => setRenameTarget({ ...renameTarget, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && renameTarget.name.trim()) {
                  renameDevice(renameTarget.id, renameTarget.name)
                  setRenameTarget(null)
                }
                if (e.key === 'Escape') setRenameTarget(null)
              }}
              className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setRenameTarget(null)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 py-1.5 text-[12px] text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  if (renameTarget.name.trim()) {
                    renameDevice(renameTarget.id, renameTarget.name)
                    setRenameTarget(null)
                  }
                }}
                className="rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
