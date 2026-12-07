import React, { useEffect, useId, useState } from 'react'
import {
  AppWindow,
  ArrowUpRight,
  Check,
  Copy,
  Cpu,
  Edit3,
  Eye,
  Fingerprint,
  FolderSync,
  Globe,
  Info,
  KeyRound,
  Monitor,
  MoreHorizontal,
  HardDrive,
  Network,
  Pin,
  PinOff,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Trash2,
  X,
  Blocks,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { Device } from '../../types/remote'
import { SlidingSegmented } from '../common/SlidingControls'
import { PrivacyPermissionsChecklist } from '../common/PrivacyPermissionsChecklist'

interface DeviceDetailPanelProps {
  device: Device
  transitionDir?: -1 | 1
  launchMode: 'desktop' | 'window' | 'view'
  onLaunchModeChange: (mode: 'desktop' | 'window' | 'view') => void
}

const STANDBY_CURVE = {
  line: 'M2,36 C56,36 112,35 168,36 C210,36 244,36 274,36',
  area: 'M2,36 C56,36 112,35 168,36 C210,36 244,36 274,36 L274,46 L2,46 Z',
  endY: 36,
}

function buildRealtimeSparkline(samples: number[], isOffline: boolean) {
  if (isOffline || samples.length < 2) {
    return STANDBY_CURVE
  }
  const minVal = Math.min(...samples)
  const maxVal = Math.max(...samples)
  const spread = Math.max(6, maxVal - minVal)
  const pts = samples.map((val, idx) => {
    const x = 2 + (idx / (samples.length - 1)) * 272
    // Lower RTT = higher healthier curve point (y ranges from 9 to 36)
    const ratio = (val - minVal) / spread
    const y = Number((9 + ratio * 25).toFixed(1))
    return { x: Number(x.toFixed(1)), y }
  })
  let d = `M${pts[0].x},${pts[0].y}`
  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1]
    const cur = pts[i]
    const cx = Number(((prev.x + cur.x) / 2).toFixed(1))
    d += ` C${cx},${prev.y} ${cx},${cur.y} ${cur.x},${cur.y}`
  }
  const endY = pts[pts.length - 1].y
  const area = `${d} L274,46 L2,46 Z`
  return { line: d, area, endY }
}

export const DeviceDetailPanel: React.FC<DeviceDetailPanelProps> = ({
  device,
  transitionDir = 1,
  launchMode,
  onLaunchModeChange,
}) => {
  const {
    startSession,
    openDesktopInNewWindow,
    openFileTransfer,
    openTerminal,
    openChrome,
    openPluginsForDevice,
    openPortMapping,
    openNas,
    renameDevice,
    deleteDevice,
    wakeOnLanDevice,
    wakingDeviceIds,
    takeoverDevice,
    restartOrShutdownDevice,
    togglePinQuickApp,
    addQuickApp,
    pushToast,
    refreshDeviceSnapshot,
    isElectronRuntime,
    accessibilityTrusted,
    screenRecordingGranted,
    clientId,
    localCodeId,
    kickRemoteDevice,
    rttHistory,
    signalingRttMs,
  } = useApp()

  const uid = useId().replace(/:/g, '')

  const [specsOpen, setSpecsOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const [editingName, setEditingName] = useState(false)
  const [draftName, setDraftName] = useState(device.name)
  const [confirmModal, setConfirmModal] = useState<null | 'takeover' | 'restart' | 'shutdown' | 'delete'>(null)
  const [addAppModal, setAddAppModal] = useState(false)
  const [newAppName, setNewAppName] = useState('')
  const [newAppCategory, setNewAppCategory] = useState('效率工具')
  const [hasUnlockPassword, setHasUnlockPassword] = useState(false)
  const [unlockModalOpen, setUnlockModalOpen] = useState(false)
  const [unlockPasswordDraft, setUnlockPasswordDraft] = useState('')
  const [savingUnlockPassword, setSavingUnlockPassword] = useState(false)

  const deviceSecretKey = device.clientId || device.id
  useEffect(() => {
    let cancelled = false
    if (
      !isElectronRuntime ||
      !window.easyRemoteNative?.hasDeviceUnlockPassword ||
      !deviceSecretKey
    ) {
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
  }, [deviceSecretKey, isElectronRuntime])

  useEffect(() => {
    setDraftName(device.name)
    setEditingName(false)
    setSpecsOpen(false)
    setMoreOpen(false)
  }, [device.id, device.name])

  const isWaking = wakingDeviceIds.includes(device.id)
  const canOperate = device.status === 'online'
  const isControlled = device.status === 'controlled'
  const isControlledByOther = isControlled && device.controlledByClientId !== clientId
  const sameAccountBlocked = Boolean(device.isLivePeer && device.allowSameAccountControl === false)
  const primaryMonitor = device.monitors[0]

  const handleSaveName = () => {
    renameDevice(device.id, draftName)
    setEditingName(false)
  }

  const handleCopyId = () => {
    const clean = (resolvedCodeId || '').replace(/\s+/g, '')
    if (clean) navigator.clipboard?.writeText(clean)
    setCopiedId(true)
    window.setTimeout(() => setCopiedId(false), 1400)
    pushToast('success', `已复制设备 ID：${resolvedCodeId || '本机未分配'}`)
  }

  const handleToolTrigger = (fn: () => void) => {
    if (!canOperate) {
      pushToast('warning', '请先确保设备在线')
      return
    }
    fn()
  }

  const resolvedCodeId = device.isLocal ? (localCodeId || device.codeId) : device.codeId

  const telemetryVal =
    device.status === 'sleeping' || device.status === 'offline'
      ? 'OFF'
      : device.isLocal
        ? '0ms'
        : device.latencyMs > 0
          ? `${device.latencyMs}ms`
          : 'P2P'
  const telemetrySub =
    device.status === 'sleeping'
      ? '休眠 · 支持 WoL 唤醒'
      : device.status === 'offline'
        ? '设备离线'
        : device.isLocal
          ? '本机就绪'
          : 'P2P 直连稳定'

  const modeLabels: Record<'desktop' | 'window' | 'view', string> = {
    desktop: '桌面接管',
    window: '独立窗口',
    view: '只读观看',
  }

  const curveGradId = `er-curve-fill-${uid}`
  const isOfflineState = device.status === 'sleeping' || device.status === 'offline'
  const curve = buildRealtimeSparkline(device.isLocal ? [] : rttHistory, isOfflineState)
  const avgRtt =
    rttHistory.length > 0
      ? Math.round(rttHistory.reduce((sum, n) => sum + n, 0) / rttHistory.length)
      : signalingRttMs || device.latencyMs || 0
  const slotAnimCls = transitionDir >= 0 ? 'er-slot-glide-next' : 'er-slot-glide-prev'
  const metricAnimCls = transitionDir >= 0 ? 'er-metric-roll-next' : 'er-metric-roll-prev'
  const displayLatency =
    isOfflineState
      ? '--'
      : device.isLocal
        ? '0ms'
        : signalingRttMs > 0
          ? `${signalingRttMs}ms`
          : device.latencyMs > 0
            ? `${device.latencyMs}ms`
            : '在线'

  return (
    <div className="flex flex-col pb-4">
      {/* Controlled warning banner */}
      {isControlledByOther && (
        <div className="mb-3.5 flex items-center justify-between rounded-2xl border border-[var(--er-accent)]/30 bg-[var(--er-accent-tint)] px-4 py-2.5">
          <div className="flex items-center gap-2 text-[12.5px] text-[var(--er-accent)]">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>
              正在被 <strong className="font-semibold text-[var(--er-text)]">{device.controlledBy || '其他设备'}</strong>{' '}
              远程控制中
              {device.controlledSince ? (
                <>
                  （已连接{' '}
                  <span className="font-metric">
                    {Math.max(1, Math.floor((Date.now() - device.controlledSince) / 60000))}
                  </span>{' '}
                  分钟）
                </>
              ) : null}
            </span>
          </div>
          <button
            onClick={() => setConfirmModal('takeover')}
            className="shrink-0 rounded-full bg-[var(--er-surface)] px-3.5 py-1 text-[11.5px] font-semibold text-[var(--er-text)] shadow-[var(--er-btn-shadow)] hover:bg-[var(--er-hover)]"
          >
            直接全屏接管
          </button>
        </div>
      )}

      {/* Compact Identity + Telemetry Bar */}
      <div className="mb-2.5 flex items-center justify-between gap-4 border-t border-[var(--er-border)] pt-3">
        <div key={editingName ? `${device.id}-edit` : device.id} className={`min-w-0 ${editingName ? '' : slotAnimCls}`}>
          <div className="mb-1 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--er-text-2)]">
            <span
              className={`er-dot ${
                isWaking || device.status === 'sleeping'
                  ? 'relay'
                  : canOperate || isControlled
                    ? 'online'
                    : 'offline'
              }`}
            />
            <span>
              {device.isLocal
                ? '本机工作站'
                : device.isLivePeer
                  ? `实时 WebRTC · ${device.runtime === 'electron' ? 'Electron 宿主' : 'Web 对端'}`
                  : canOperate
                    ? '同账号极速直连'
                    : isControlled
                      ? isControlledByOther
                        ? `受控中 · ${device.controlledBy || '其他设备'}`
                        : '本机正在控制'
                      : device.status === 'sleeping'
                      ? '局域网休眠待唤醒'
                      : '设备离线'}
            </span>
            {primaryMonitor && (
              <span className="font-metric text-[10.5px] text-[var(--er-text-3)]">
                · {primaryMonitor.resolution} @ {Math.round(primaryMonitor.refreshRate)}Hz
              </span>
            )}
            {device.isLivePeer && device.allowSameAccountControl === false && (
              <span className="rounded-full bg-[var(--er-warn-tint)] px-2 py-0.5 text-[10px] font-medium text-[var(--er-warn)]">
                禁止免确认控制
              </span>
            )}
          </div>

          {editingName ? (
            <div className="flex items-center gap-2 pt-0.5">
              <input
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                maxLength={32}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveName()
                  if (e.key === 'Escape') {
                    setDraftName(device.name)
                    setEditingName(false)
                  }
                }}
                className="rounded-lg border border-[var(--er-accent)] bg-[var(--er-surface)] px-2.5 py-1 text-[17px] font-medium text-[var(--er-text)] outline-none"
              />
              <button
                onClick={handleSaveName}
                className="rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--er-cta-text)]"
              >
                保存
              </button>
              <button
                onClick={() => {
                  setDraftName(device.name)
                  setEditingName(false)
                }}
                className="rounded-lg bg-[var(--er-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--er-text-2)]"
              >
                取消
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <h2 className="er-t-entity truncate text-[var(--er-text)]">
                {device.name}
              </h2>
              <button
                onClick={() => {
                  setDraftName(device.name)
                  setEditingName(true)
                }}
                title="修改设备名称"
                className="rounded-lg p-1 text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
              >
                <Edit3 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12px] text-[var(--er-text-2)]">
            <button
              type="button"
              onClick={handleCopyId}
              className="font-metric inline-flex h-6 items-center gap-1.5 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 text-[11.5px] text-[var(--er-text-2)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              {copiedId ? <Check className="h-3 w-3 text-[var(--er-online)]" /> : <Copy className="h-3 w-3" />}
              <span>{resolvedCodeId || '本机节点'}</span>
            </button>
            <span className="text-[var(--er-text-3)]">·</span>
            <span>{device.specs.osVersion}</span>
            {device.isLocal && isElectronRuntime && !screenRecordingGranted && (
              <button
                onClick={() => window.easyRemoteNative?.openScreenRecordingSettings()}
                className="rounded-full bg-[var(--er-warn-tint)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--er-warn)]"
              >
                ⚠ 开启屏幕录制
              </button>
            )}
            {device.isLocal && isElectronRuntime && !accessibilityTrusted && (
              <button
                onClick={() => window.easyRemoteNative?.openAccessibilitySettings()}
                className="rounded-full bg-[var(--er-warn-tint)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--er-warn)]"
              >
                ⚠ 开启辅助功能
              </button>
            )}
          </div>
        </div>

        {/* Right Telemetry + Info & More Circles */}
        <div className="relative flex shrink-0 items-center gap-2.5">
          <div key={device.id} className={`mr-1 text-right ${metricAnimCls}`}>
            <div className="er-t-kpi text-[var(--er-text)]">{telemetryVal}</div>
            <div
              className={`mt-0.5 text-[11.5px] font-medium ${
                canOperate || isControlled ? 'text-[var(--er-online)]' : 'text-[var(--er-text-3)]'
              }`}
            >
              {telemetrySub}
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setSpecsOpen((v) => !v)
              setMoreOpen(false)
            }}
            title="硬件详情"
            className="er-circle-btn"
          >
            <Info className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => {
              setMoreOpen((v) => !v)
              setSpecsOpen(false)
            }}
            title="更多操作"
            className="er-circle-btn"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {specsOpen && (
            <div className="er-pop-in absolute right-0 top-11 z-40 w-72 max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
              <div className="mb-3 flex items-center justify-between border-b border-[var(--er-border)] pb-2">
                <span className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                  <Cpu className="h-3.5 w-3.5 text-[var(--er-accent)]" /> 硬件规格
                </span>
                <button
                  onClick={() => setSpecsOpen(false)}
                  className="rounded p-0.5 text-[var(--er-text-3)] hover:bg-[var(--er-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <dl className="space-y-2 text-[11.5px]">
                <div className="flex justify-between gap-3">
                  <dt className="shrink-0 text-[var(--er-text-3)]">处理器</dt>
                  <dd className="text-right font-medium">{device.specs.cpu}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="shrink-0 text-[var(--er-text-3)]">显卡</dt>
                  <dd className="text-right font-medium">{device.specs.gpu}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="shrink-0 text-[var(--er-text-3)]">内存</dt>
                  <dd className="text-right font-medium">{device.specs.memory}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="shrink-0 text-[var(--er-text-3)]">网卡</dt>
                  <dd className="text-right font-medium">{device.specs.networkCard}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="shrink-0 text-[var(--er-text-3)]">内网 IP</dt>
                  <dd className="font-metric text-right font-medium">{device.ip}</dd>
                </div>
                {device.macAddress && (
                  <div className="flex justify-between gap-3">
                    <dt className="shrink-0 text-[var(--er-text-3)]">物理 MAC</dt>
                    <dd className="font-metric text-right font-medium">{device.macAddress}</dd>
                  </div>
                )}
              </dl>
            </div>
          )}

          {moreOpen && (
            <div className="er-pop-in absolute right-0 top-11 z-40 w-44 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-1.5 text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
              <button
                onClick={() => {
                  setMoreOpen(false)
                  void refreshDeviceSnapshot(device.id)
                  pushToast('success', `已刷新「${device.name}」在线状态与快照`)
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] hover:bg-[var(--er-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5 text-[var(--er-accent)]" /> 刷新状态
              </button>
              <button
                onClick={() => {
                  setMoreOpen(false)
                  setDraftName(device.name)
                  setEditingName(true)
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] hover:bg-[var(--er-hover)]"
              >
                <Edit3 className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 重命名
              </button>
              {!device.isLocal && (
                <>
                  <button
                    onClick={() => {
                      setMoreOpen(false)
                      setConfirmModal('restart')
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] hover:bg-[var(--er-hover)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5 text-[var(--er-warn)]" /> 重启电脑
                  </button>
                  <button
                    onClick={() => {
                      setMoreOpen(false)
                      setConfirmModal('shutdown')
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] hover:bg-[var(--er-hover)]"
                  >
                    <Power className="h-3.5 w-3.5 text-[var(--er-danger)]" /> 关机
                  </button>
                  {device.isLivePeer && device.clientId && (
                    <button
                      onClick={() => {
                        setMoreOpen(false)
                        kickRemoteDevice(device.clientId!)
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--er-warn)] hover:bg-[var(--er-warn-tint)]"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" /> 强制下线
                    </button>
                  )}
                  <div className="my-1 border-t border-[var(--er-border)]" />
                  <button
                    onClick={() => {
                      setMoreOpen(false)
                      setConfirmModal('delete')
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--er-danger)] hover:bg-[var(--er-danger-tint)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> 删除设备
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Balanced 2-Column Bento Grid: 7 Cols Launch Deck + 5 Cols Link Stability & Quick Apps */}
      <div className="mb-2.5 grid grid-cols-1 gap-3.5 xl:gap-5 2xl:gap-6 lg:grid-cols-12">
        {/* Left: Luminous Ceramic-Sky Acrylic Hero Session Deck */}
        <div className="er-sky-deck flex h-full flex-col gap-2.5 xl:gap-3.5 2xl:gap-4 lg:col-span-7">
          <div>
            <div className="mb-2.5 flex items-start justify-between gap-3">
              <div key={device.id} className={slotAnimCls}>
                <div className="er-sky-kicker">
                  直连通道 · {device.monitors.length || 1} 块屏幕
                </div>
                <div className="mt-1 flex items-center gap-2">
                  <span className="er-sky-badge !text-[10.5px]">
                    <span
                      className={`er-dot ${
                        device.status === 'sleeping'
                          ? 'relay'
                          : canOperate || isControlled
                            ? 'online'
                            : 'offline'
                      }`}
                    />
                    <span>
                      {device.status === 'sleeping'
                        ? 'WoL 待唤醒'
                        : sameAccountBlocked
                          ? '安全受限'
                          : isControlledByOther
                            ? '可接管'
                            : device.isLocal
                              ? '本机宿主就绪'
                              : device.runtime === 'electron'
                                ? '桌面宿主在线'
                                : 'Web 对端在线'}
                    </span>
                  </span>
                  <span className="text-[12.5px] font-medium text-[var(--er-sky-muted)]">
                    {device.status === 'sleeping'
                      ? '发送魔术包唤醒'
                      : isControlledByOther
                        ? '接管当前远控会话'
                        : modeLabels[launchMode]}
                  </span>
                </div>
              </div>

              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white/30 px-2.5 py-1 text-[11px] font-medium text-[var(--er-sky-muted)] dark:bg-white/10">
                <ArrowUpRight className="h-3 w-3" />
                <span>{device.isLocal ? '当前本机' : '点击上方屏幕进入'}</span>
              </span>
            </div>

            {device.status === 'sleeping' ? (
              <div className="er-sky-seg justify-between px-3 py-1">
                <span className="text-[11.5px] font-medium">
                  {isWaking ? '正在广播 WoL 魔术包...' : '目标 MAC 已缓存 · 点击上方屏幕立即唤醒'}
                </span>
                <button
                  type="button"
                  onClick={() => wakeOnLanDevice(device.id)}
                  disabled={isWaking}
                  className="er-sky-seg-btn active flex-none px-3.5"
                >
                  {isWaking ? '唤醒中...' : '立即唤醒'}
                </button>
              </div>
            ) : (
              <SlidingSegmented
                variant="sky"
                ariaLabel="连接方式"
                value={launchMode}
                onChange={onLaunchModeChange}
                options={[
                  { value: 'desktop', label: '桌面接管', icon: <Monitor className="h-3 w-3" /> },
                  { value: 'window', label: '独立窗口', icon: <AppWindow className="h-3 w-3" /> },
                  { value: 'view', label: '只读观看', icon: <Eye className="h-3 w-3" /> },
                ]}
              />
            )}
          </div>

          {/* 5 Single-Line Operational Triggers */}
          <div className="er-sky-triggers">
            <button
              type="button"
              onClick={() => handleToolTrigger(() => openFileTransfer(device.id))}
              className="er-sky-trig"
            >
              <FolderSync className="h-3 w-3 shrink-0" />
              <span>文件</span>
            </button>
            <button
              type="button"
              onClick={() => handleToolTrigger(() => openTerminal(device.id))}
              className="er-sky-trig"
            >
              <TerminalIcon className="h-3 w-3 shrink-0" />
              <span>终端</span>
            </button>
            <button
              type="button"
              onClick={() => handleToolTrigger(() => openChrome(device.id))}
              className="er-sky-trig"
            >
              <Globe className="h-3 w-3 shrink-0" />
              <span>Chrome</span>
            </button>
            <button
              type="button"
              onClick={() => handleToolTrigger(() => openPluginsForDevice(device.id, 'polaris.app.remote'))}
              className="er-sky-trig"
              title="远控该设备上的 AI 软件 / 任意应用 / 插件目标"
            >
              <Blocks className="h-3 w-3 shrink-0" />
              <span>应用/插件</span>
            </button>
            <button
              type="button"
              onClick={() => handleToolTrigger(() => openPortMapping(device.id))}
              className="er-sky-trig"
            >
              <Network className="h-3 w-3 shrink-0" />
              <span>端口</span>
            </button>
            <button
              type="button"
              onClick={() => handleToolTrigger(() => openNas(device.id))}
              className="er-sky-trig"
              title="扫描这台设备所在局域网的 NAS：打开管理页、唤醒"
            >
              <HardDrive className="h-3 w-3 shrink-0" />
              <span>NAS</span>
            </button>
            {isElectronRuntime && window.easyRemoteNative?.setDeviceUnlockPassword ? (
              <button
                type="button"
                onClick={() => {
                  setUnlockPasswordDraft('')
                  setUnlockModalOpen(true)
                }}
                className="er-sky-trig"
                title="锁屏开机密码加密托管 (Touch ID)"
              >
                <Fingerprint className="h-3 w-3 shrink-0" />
                <span>Touch ID</span>
                <span className={`er-dot ${hasUnlockPassword ? 'online' : 'offline'}`} />
              </button>
            ) : device.isLocal ? null : (
              <button
                type="button"
                onClick={() => openDesktopInNewWindow(device)}
                className="er-sky-trig"
              >
                <ArrowUpRight className="h-3 w-3 shrink-0" />
                <span>新窗口</span>
              </button>
            )}
          </div>
        </div>

        {/* Right: Link Stability Curve + Quick App Chips */}
        <div className="er-card flex h-full flex-col justify-between p-3.5 xl:p-5 2xl:p-6 lg:col-span-5">
          <div className="mb-1 flex items-center justify-between gap-2">
            <div key={device.id} className={`min-w-0 ${slotAnimCls}`}>
              <div className="font-display truncate text-[13.5px] xl:text-[15px] font-semibold tracking-[-0.015em] text-[var(--er-text)]">
                链路稳定性 · {primaryMonitor?.name || '主显示器'}
              </div>
              <div className="font-metric mt-0.5 text-[11px] text-[var(--er-text-3)]">
                {isOfflineState
                  ? '设备当前离线 · 暂无链路采样'
                  : device.isLocal
                    ? '本机原生采集宿主 · 实时待命'
                    : rttHistory.length >= 2
                      ? `实时信令采样 ${rttHistory.length} 次 · 均值 ${avgRtt}ms · 当前 ${displayLatency}`
                      : `实时信令已建立 · 当前延迟 ${displayLatency}`}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAddAppModal(true)}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-[var(--er-border)] bg-[var(--er-subtle)] px-2.5 text-[11.5px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
            >
              <Plus className="h-3 w-3 text-[var(--er-accent)]" />
              <span>添加应用</span>
            </button>
          </div>

          <div className="my-0.5">
            <svg
              viewBox="0 0 280 48"
              preserveAspectRatio="none"
              fill="none"
              className="h-[38px] xl:h-[46px] 2xl:h-[56px] w-full"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={curveGradId} x1="0" y1="4" x2="0" y2="46" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#3B82F6" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#3B82F6" stopOpacity="0" />
                </linearGradient>
              </defs>
              <path
                d={curve.area}
                fill={`url(#${curveGradId})`}
                className="er-curve-path"
                style={{ opacity: device.status === 'sleeping' || device.status === 'offline' ? 0.35 : 1 }}
              />
              <path
                d={curve.line}
                stroke={device.status === 'sleeping' || device.status === 'offline' ? 'var(--er-text-3)' : '#3B82F6'}
                strokeWidth="1.8"
                strokeLinecap="round"
                className="er-curve-path"
              />
              <circle
                cx="274"
                cy={curve.endY}
                r="3.5"
                fill={
                  device.status === 'sleeping'
                    ? 'var(--er-warn)'
                    : device.status === 'offline'
                      ? 'var(--er-text-3)'
                      : '#10B981'
                }
                stroke="var(--er-surface)"
                strokeWidth="1.5"
                className="er-curve-dot"
              />
            </svg>
          </div>

          <div className="min-h-[38px] content-start border-t border-[var(--er-border)] pt-2">
            <div key={device.id} className={`flex flex-wrap items-center gap-1.5 ${slotAnimCls}`}>
            {device.quickApps.length === 0 ? (
              <span className="text-[11px] text-[var(--er-text-3)]">暂无快捷应用，可点击右上角添加</span>
            ) : (
              device.quickApps.map((app) => (
                <div
                  key={app.id}
                  className="group inline-flex items-center rounded-full border border-[var(--er-border)] bg-[var(--er-bg)] py-1 pl-2.5 pr-1 shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (device.isLocal) {
                        window.easyRemoteNative
                          ?.launchApp?.(app.name)
                          .then((res) => {
                            if (res?.ok) pushToast('success', `已在本机启动「${app.name}」`)
                            else pushToast('warning', `启动「${app.name}」失败：${res?.error || '未找到应用'}`)
                          })
                          .catch(() => {})
                        return
                      }
                      if (canOperate) {
                        startSession(device, { mode: 'control', launchAppId: app.id, launchAppName: app.name })
                      } else {
                        pushToast('warning', '请先确保设备在线后再启动应用')
                      }
                    }}
                    className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--er-text)]"
                  >
                    <span className={`er-dot ${app.running ? 'online' : 'offline'}`} />
                    <span>{app.name}</span>
                    <ArrowUpRight className="h-3 w-3 text-[var(--er-text-3)]" />
                  </button>
                  <button
                    type="button"
                    onClick={() => togglePinQuickApp(device.id, app.id)}
                    title={app.pinned ? '取消置顶' : '置顶'}
                    className={`ml-1 rounded-full p-0.5 transition ${
                      app.pinned
                        ? 'text-[var(--er-accent)]'
                        : 'text-[var(--er-text-3)] opacity-0 group-hover:opacity-100'
                    }`}
                  >
                    {app.pinned ? <Pin className="h-2.5 w-2.5" /> : <PinOff className="h-2.5 w-2.5" />}
                  </button>
                </div>
              ))
            )}
            </div>
          </div>
        </div>
      </div>

      {/* Monitors Summary Strip (only render when multiple displays exist) */}
      <div className={`er-monitors-collapse shrink-0 ${device.monitors.length <= 1 ? 'empty mb-0' : 'mb-3'}`}>
        <div className="overflow-hidden">
          {device.monitors.length > 1 && (
            <div key={device.id} className={`grid grid-cols-1 gap-2.5 sm:grid-cols-3 ${slotAnimCls}`}>
              {device.monitors.map((m, idx) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 shadow-[var(--er-btn-shadow)]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium text-[var(--er-text)]">{m.name}</span>
                      {m.isVirtual && (
                        <span className="rounded-full bg-[var(--er-accent-tint)] px-1.5 py-0.2 text-[9.5px] font-medium text-[var(--er-accent)]">
                          虚拟屏
                        </span>
                      )}
                    </div>
                    <div className="font-metric mt-0.5 text-[11px] text-[var(--er-text-3)]">
                      {m.resolution} · {Math.round(m.refreshRate)}Hz · #{idx + 1}
                    </div>
                  </div>
                  <Monitor className="h-3.5 w-3.5 shrink-0 text-[var(--er-text-3)]" />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {device.isLocal && isElectronRuntime && (
        <div className="mt-1 shrink-0">
          <PrivacyPermissionsChecklist compact />
        </div>
      )}

      {/* Confirmation Modals */}
      {confirmModal && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm">
          <div className="er-pop-in w-[380px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
            <h3 className="text-[16px] font-semibold text-[var(--er-text)]">
              {confirmModal === 'takeover'
                ? '接管当前设备'
                : confirmModal === 'restart'
                  ? '重启被控端'
                  : confirmModal === 'shutdown'
                    ? '被控端关机'
                    : '删除设备'}
            </h3>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--er-text-2)]">
              {confirmModal === 'takeover'
                ? `当前设备正在被「${device.controlledBy ?? '其他设备'}」控制中；选择「接管远控」将断开对方控制，或可先以只读方式观看。`
                : confirmModal === 'restart'
                  ? '请确保已保存所有工作，确定重启被控端吗？'
                  : confirmModal === 'shutdown'
                    ? '请确保已保存所有工作，确定关机吗？'
                    : `确定从当前账号设备列表移除「${device.name}」吗？`}
            </p>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button
                onClick={() => setConfirmModal(null)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 py-2 text-[13px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              {confirmModal === 'takeover' && (
                <button
                  onClick={() => {
                    setConfirmModal(null)
                    startSession(device, { mode: 'view' })
                  }}
                  className="rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3.5 py-2 text-[13px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                >
                  仅观看模式
                </button>
              )}
              <button
                onClick={() => {
                  const action = confirmModal
                  setConfirmModal(null)
                  if (action === 'takeover') takeoverDevice(device.id)
                  else if (action === 'restart') restartOrShutdownDevice(device.id, 'restart')
                  else if (action === 'shutdown') restartOrShutdownDevice(device.id, 'shutdown')
                  else if (action === 'delete') deleteDevice(device.id)
                }}
                className={`rounded-xl px-4 py-2 text-[13px] font-semibold ${
                  confirmModal === 'delete' || confirmModal === 'shutdown'
                    ? 'bg-[var(--er-danger)] text-white hover:opacity-90'
                    : 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)] hover:opacity-90'
                }`}
              >
                {confirmModal === 'takeover' ? '接管远控' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Quick App Modal */}
      {addAppModal && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm">
          <div className="er-pop-in w-[380px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-[var(--er-text)]">添加快速启动应用</h3>
              <button
                onClick={() => setAddAppModal(false)}
                className="rounded p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--er-text-2)]">应用名称</label>
                <input
                  value={newAppName}
                  onChange={(e) => setNewAppName(e.target.value)}
                  placeholder="例如：Photoshop 2026 / Obsidian"
                  className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--er-text-2)]">分类标签</label>
                <input
                  value={newAppCategory}
                  onChange={(e) => setNewAppCategory(e.target.value)}
                  placeholder="效率工具 / 设计 / 开发"
                  className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setAddAppModal(false)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-4 py-2 text-[13px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  if (!newAppName.trim()) return
                  addQuickApp(device.id, newAppName, newAppCategory)
                  setNewAppName('')
                  setAddAppModal(false)
                }}
                className="flex items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
              >
                <Check className="h-3.5 w-3.5" /> 添加
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Touch ID Device Lockscreen Password Vault Modal */}
      {unlockModalOpen && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm">
          <div className="er-pop-in w-[400px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
                  <KeyRound className="h-4 w-4" />
                </div>
                <div>
                  <h3 className="text-[15px] font-semibold text-[var(--er-text)]">锁屏密码托管 (Touch ID)</h3>
                  <p className="text-[11px] text-[var(--er-text-3)]">设备：{device.name}</p>
                </div>
              </div>
              <button
                onClick={() => setUnlockModalOpen(false)}
                className="rounded p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-3 text-[12px] leading-relaxed text-[var(--er-text-2)]">
              密码将通过本机 AES-256-GCM 密文仓独立密封存储（绝不写入明文配置或上传云端）；远控遇到锁屏时点击工具栏「Touch ID 解锁」验证指纹后自动键入。
            </p>
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-[var(--er-text-2)]">
                {hasUnlockPassword ? '输入新密码覆盖（留空点清除即可移除）' : '目标设备系统登录/锁屏密码'}
              </label>
              <input
                type="password"
                value={unlockPasswordDraft}
                onChange={(e) => setUnlockPasswordDraft(e.target.value)}
                placeholder="输入被控端系统解锁密码..."
                className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2.5 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
              />
            </div>
            <div className="mt-5 flex items-center justify-between gap-2">
              {hasUnlockPassword ? (
                <button
                  disabled={savingUnlockPassword}
                  onClick={async () => {
                    setSavingUnlockPassword(true)
                    try {
                      await window.easyRemoteNative?.setDeviceUnlockPassword?.(deviceSecretKey, '')
                      setHasUnlockPassword(false)
                      setUnlockModalOpen(false)
                      pushToast('info', `已清除「${device.name}」的锁屏托管密码`)
                    } finally {
                      setSavingUnlockPassword(false)
                    }
                  }}
                  className="rounded-xl bg-[var(--er-danger-tint)] px-3 py-2 text-[12px] font-medium text-[var(--er-danger)] hover:opacity-85"
                >
                  清除托管
                </button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <button
                  onClick={() => setUnlockModalOpen(false)}
                  className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-4 py-2 text-[13px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
                >
                  取消
                </button>
                <button
                  disabled={savingUnlockPassword || !unlockPasswordDraft}
                  onClick={async () => {
                    if (!unlockPasswordDraft) return
                    setSavingUnlockPassword(true)
                    try {
                      const res = await window.easyRemoteNative?.setDeviceUnlockPassword?.(
                        deviceSecretKey,
                        unlockPasswordDraft
                      )
                      setHasUnlockPassword(Boolean(res?.hasPassword))
                      setUnlockPasswordDraft('')
                      setUnlockModalOpen(false)
                      pushToast('success', `已加密保存「${device.name}」锁屏密码`)
                    } finally {
                      setSavingUnlockPassword(false)
                    }
                  }}
                  className="flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--er-cta-text)] hover:opacity-90 disabled:opacity-40"
                >
                  <Check className="h-3.5 w-3.5" /> 保存加密托管
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
