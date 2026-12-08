import { cloudSecondScreenEnabled } from '../../data/cloudSecondScreen'
import React, { useEffect, useState } from 'react'
import {
  Check,
  Copy,
  LayoutGrid,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  QrCode,
  Settings,
  Users,
  X,
  Blocks,
} from 'lucide-react'
import AccountCapsule from '@commercial/account-capsule'
import { useApp } from '../../context/AppContext'
import { EasyRemoteLogo, PolarisBrandLockup } from '../common/BrandIcons'
import { ConnectedNavRail } from '../common/SlidingControls'
import { generateQrMatrix } from '../../utils/qrCode'

const SIDEBAR_COLLAPSE_KEY = 'easyremote_sidebar_collapsed_v1'

export const Sidebar: React.FC = () => {
  const {
    activeTab,
    setActiveTab,
    devices,
    openSettings,
    pushToast,
    secondScreen,
    settings,
    localCodeId,
    signalingRttMs,
    isElectronRuntime,
  } = useApp()
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(SIDEBAR_COLLAPSE_KEY)
      if (saved === '1') return true
      if (typeof window !== 'undefined' && window.innerWidth < 768) return true
      return saved === '1'
    } catch {
      return typeof window !== 'undefined' ? window.innerWidth < 768 : false
    }
  })
  const [qrOpen, setQrOpen] = useState(false)
  const [copiedLocalId, setCopiedLocalId] = useState(false)
  const mobileUrl = secondScreen.lanUrl || (cloudSecondScreenEnabled && secondScreen.publicUrl) || ''
  const isSecondScreenLive = Boolean(secondScreen.active && secondScreen.token && mobileUrl)
  const qrMatrix = isSecondScreenLive ? generateQrMatrix(mobileUrl) : []

  const localStation = devices.find((d) => d.isLocal) ?? devices[0]
  const displayStationId = localCodeId || localStation?.codeId || '--- --- ---'

  useEffect(() => {
    const onOpenSettingsAbout = () => openSettings('about')
    window.addEventListener('polaris:open-settings-about', onOpenSettingsAbout)
    return () => {
      window.removeEventListener('polaris:open-settings-about', onOpenSettingsAbout)
    }
  }, [openSettings])

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem(SIDEBAR_COLLAPSE_KEY, next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }

  return (
    <aside
      className={`relative z-10 flex shrink-0 select-none flex-col justify-between overflow-visible bg-[var(--er-sidebar)] py-3.5 transition-[width] duration-[220ms] ease-[cubic-bezier(0.32,0.72,0,1)] ${
        collapsed ? 'w-[68px] pl-2 pr-0' : 'w-[228px] 2xl:w-[252px] pl-3 pr-0'
      }`}
    >
      <div>
        {/* Natural Left-to-Right Brand Identity + Collapse Button */}
        {collapsed ? (
          <div className="mb-4 flex h-10 items-center justify-center pr-2">
            <button
              type="button"
              onClick={toggleCollapsed}
              title="展开侧边栏"
              aria-label="展开侧边栏"
              className="group relative flex h-9 w-9 items-center justify-center rounded-[11px] text-[var(--er-text-2)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] active:scale-95"
            >
              <span className="transition-opacity duration-150 group-hover:opacity-0">
                <EasyRemoteLogo size={32} />
              </span>
              <PanelLeftOpen className="absolute h-4 w-4 opacity-0 transition-opacity duration-150 group-hover:opacity-100" />
            </button>
          </div>
        ) : (
          <div className="mb-4 flex h-10 items-center justify-between gap-2 pl-1 pr-3">
            <div className="flex min-w-0 items-center">
              <PolarisBrandLockup variant="sidebar" />
              <span className="sr-only">北极星 Polaris</span>
            </div>
            <button
              type="button"
              onClick={toggleCollapsed}
              title="收起侧边栏"
              aria-label="收起侧边栏"
              className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] active:scale-95"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Sculpted Continuous Cut-Out Navigation Rail */}
        <nav aria-label="主导航">
          <ConnectedNavRail
            activeId={activeTab === 'mine' ? 'all' : activeTab}
            onSelect={setActiveTab}
            collapsed={collapsed}
            items={[
              {
                id: 'all',
                label: '全部设备',
                sectionLabel: '设备工作台',
                icon: <LayoutGrid className="h-4 w-4" />,
                badge: devices.length,
              },
              {
                id: 'secondScreen',
                label: '无线副屏',
                sectionLabel: '跨屏协作',
                icon: <MonitorSmartphone className="h-4 w-4" />,
                dotStatus: isSecondScreenLive ? 'online' : undefined,
              },
              {
                id: 'assist',
                label: '远程协助',
                icon: <Users className="h-4 w-4" />,
              },
              {
                id: 'plugins',
                label: '插件中心',
                sectionLabel: '扩展与万能远控',
                icon: <Blocks className="h-4 w-4" />,
              },
            ]}
          />
        </nav>
      </div>

      {/* Bottom Spatial Rail: Local Station Mini-Card + 2-Col Utility Tiles + Ceramic Account Capsule */}
      <div className={collapsed ? 'mr-2 space-y-2' : 'mr-3 space-y-2'}>
        {/* Compact Local Station Mini-Card (Expanded only) */}
        {!collapsed && (
          <div className="er-sidebar-station">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <span className="er-dot online" />
                <span className="text-[10px] font-semibold tracking-[0.04em] text-[var(--er-text-3)]">
                  本机节点
                </span>
              </span>
              <span className="font-metric rounded-full bg-[var(--er-subtle)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--er-text-2)]">
                {signalingRttMs > 0
                  ? `${signalingRttMs}ms`
                  : !isElectronRuntime && /^wss:\/\//i.test(settings.signalingUrl || '')
                    ? settings.account?.loggedIn
                      ? '云端'
                      : '待登录'
                    : '本地'}
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="font-metric truncate text-[12.5px] font-medium tracking-[0.02em] text-[var(--er-text)]">
                {displayStationId}
              </span>
              <button
                type="button"
                onClick={() => {
                  const clean = displayStationId.replace(/\s+/g, '')
                  if (clean && !clean.includes('-')) {
                    navigator.clipboard?.writeText(clean).catch(() => {})
                  }
                  setCopiedLocalId(true)
                  window.setTimeout(() => setCopiedLocalId(false), 1400)
                  pushToast('success', `已复制本机设备 ID：${displayStationId}`)
                }}
                title="复制本机设备 ID"
                aria-label="复制本机设备 ID"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] active:scale-95"
              >
                {copiedLocalId ? (
                  <Check className="h-3.5 w-3.5 text-[var(--er-online)]" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
        )}

        {/* 2-Column Utility Tiles (Expanded) / Centered Icon Buttons (Collapsed) */}
        {collapsed ? (
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => setQrOpen(true)}
              title="移动端接入"
              aria-label="移动端接入"
              className="flex h-9 w-9 items-center justify-center rounded-xl text-[var(--er-text-2)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              <QrCode className="h-4 w-4 text-[var(--er-text-3)]" />
            </button>
            <button
              type="button"
              onClick={() => openSettings('general')}
              title="偏好与安全"
              aria-label="偏好与安全"
              className="flex h-9 w-9 items-center justify-center rounded-xl text-[var(--er-text-2)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              <Settings className="h-4 w-4 text-[var(--er-text-3)]" />
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setQrOpen(true)}
              title="移动端接入"
              className="er-sidebar-tile"
            >
              <QrCode className="h-3.5 w-3.5 shrink-0 text-[var(--er-accent)]" />
              <span>扫码接入</span>
            </button>
            <button
              type="button"
              onClick={() => openSettings('general')}
              title="偏好与安全"
              className="er-sidebar-tile"
            >
              <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--er-text-3)]" />
              <span>偏好安全</span>
            </button>
          </div>
        )}

        {/* Ceramic Account Capsule / Community Edition Badge (Pluggable) */}
        <AccountCapsule collapsed={collapsed} />
      </div>

      {/* Mobile QR Popover Modal */}
      {qrOpen && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-sm">
          <div className="er-pop-in w-80 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 text-center shadow-[var(--er-popover-shadow)]">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-[var(--er-text)]">移动端 / iPad 无线接入</h3>
              <button
                onClick={() => setQrOpen(false)}
                className="rounded-lg p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {isSecondScreenLive ? (
              <>
                <div className="mx-auto my-4 flex h-44 w-44 items-center justify-center rounded-2xl border border-[var(--er-border)] bg-white p-3">
                  <svg
                    width={150}
                    height={150}
                    viewBox={`0 0 ${qrMatrix.length} ${qrMatrix.length}`}
                    shapeRendering="crispEdges"
                  >
                    <rect width="100%" height="100%" fill="#FFFFFF" />
                    {qrMatrix.map((row, rIdx) =>
                      row.map((dark, cIdx) =>
                        dark ? (
                          <rect key={`${rIdx}-${cIdx}`} x={cIdx} y={rIdx} width={1} height={1} fill="#0F172A" />
                        ) : null
                      )
                    )}
                  </svg>
                </div>
                <p className="text-[12px] leading-relaxed text-[var(--er-text-2)]">
                  无线副屏会话已就绪，请用手机/iPad 扫码直连：
                </p>
                <button
                  onClick={() => {
                    navigator.clipboard?.writeText(mobileUrl).catch(() => {})
                    pushToast('success', '已复制无线副屏接入链接')
                  }}
                  className="font-metric mt-3 w-full truncate rounded-xl bg-[var(--er-accent-tint)] px-3 py-2 text-[11px] text-[var(--er-accent)] hover:opacity-85"
                  title={mobileUrl}
                >
                  点击复制链接：{mobileUrl}
                </button>
              </>
            ) : (
              <div className="py-4">
                <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--er-subtle)] text-[var(--er-text-2)]">
                  <MonitorSmartphone className="h-7 w-7" />
                </div>
                <p className="text-[12px] leading-relaxed text-[var(--er-text-2)]">
                  {cloudSecondScreenEnabled
                    ? '当前尚未开启无线副屏会话。开启后将生成实时配对二维码与局域网 / 云端接入链接，无需安装移动端 App 即可在浏览器使用。'
                    : '请在电脑上开启无线副屏，再用同一局域网或 Tailscale 网络中的设备扫码接入。'}
                </p>
                <button
                  onClick={() => {
                    setQrOpen(false)
                    setActiveTab('secondScreen')
                  }}
                  className="mt-4 w-full rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                >
                  前往开启无线副屏
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  )
}
