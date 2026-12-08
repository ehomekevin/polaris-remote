import React, { useCallback, useEffect, useState } from 'react'
import { Copy, Network, Plus, Radar, RefreshCw, Trash2, X } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { ScannedPortService } from '../../types/native'

const FEATURED_TAGS = new Set([
  'Vite',
  'Next.js',
  'T3 Code',
  'Orca',
  'CDP',
  'Nuxt',
  'Astro',
  'Storybook',
  'Grafana',
  'FastAPI',
])

export const PortMappingModal: React.FC = () => {
  const {
    portMappingDeviceId,
    closePortMapping,
    findDevice,
    portMappings,
    addPortMapping,
    togglePortMapping,
    deletePortMapping,
    scanDevicePorts,
    pushToast,
  } = useApp()

  const [name, setName] = useState('')
  const [remoteHost, setRemoteHost] = useState('127.0.0.1')
  const [localPort, setLocalPort] = useState('18080')
  const [remotePort, setRemotePort] = useState('8080')
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  const [discovered, setDiscovered] = useState<ScannedPortService[]>([])

  const device = findDevice(portMappingDeviceId)
  const isTargetOnline = Boolean(device?.isLivePeer && device?.clientId)
  const canScanPorts = Boolean(
    isTargetOnline || (device?.isLocal && window.easyRemoteNative?.portScan)
  )

  const runScan = useCallback(
    async (forceRefresh = false) => {
      if (!device || !canScanPorts) {
        setDiscovered([])
        setScanError('')
        return
      }
      setScanning(true)
      setScanError('')
      try {
        const res = await scanDevicePorts(device.id, { forceRefresh })
        if (res?.ok) {
          setDiscovered(Array.isArray(res.services) ? res.services : [])
        } else {
          setScanError(res?.error || '扫描失败')
        }
      } catch (err: any) {
        setScanError(err?.message || '扫描超时')
      } finally {
        setScanning(false)
      }
    },
    [canScanPorts, device, scanDevicePorts]
  )

  useEffect(() => {
    if (!portMappingDeviceId || !device) {
      setDiscovered([])
      setScanError('')
      return
    }
    if (canScanPorts) {
      void runScan(false)
    } else {
      setDiscovered([])
      setScanError('')
    }
  }, [canScanPorts, device?.id, portMappingDeviceId, runScan])

  if (!portMappingDeviceId || !device) return null

  const rules = portMappings.filter((r) => r.deviceId === device.id)

  const pickFreeLocalPort = (preferredPort: number): number => {
    const used = new Set(portMappings.map((r) => r.localPort))
    if (!used.has(preferredPort) && preferredPort >= 1024) return preferredPort
    let candidate = preferredPort < 55000 ? preferredPort + 10000 : preferredPort
    while (used.has(candidate) && candidate < 65000) candidate += 1
    return candidate
  }

  const handleQuickMap = async (svc: ScannedPortService) => {
    const suggestedLocal = pickFreeLocalPort(svc.port)
    setName(svc.suggestedName)
    setRemoteHost('127.0.0.1')
    setLocalPort(String(suggestedLocal))
    setRemotePort(String(svc.port))

    if (!isTargetOnline) {
      pushToast('info', `已预填本机服务「${svc.suggestedName}」端口参数，可作为目标被控端对外映射`)
      return
    }
    await addPortMapping({
      deviceId: device.id,
      name: svc.suggestedName,
      protocol: 'TCP',
      localPort: suggestedLocal,
      remoteHost: '127.0.0.1',
      remotePort: svc.port,
      enabled: true,
    })
  }

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!isTargetOnline) {
      pushToast('warning', '目标设备当前离线，请先确保对方在线后再创建端口映射')
      return
    }
    const lp = Number(localPort)
    const rp = Number(remotePort)
    if (!lp || !rp || lp < 1 || lp > 65535 || rp < 1 || rp > 65535) {
      pushToast('error', '请输入合法的端口号 (1-65535)')
      return
    }
    await addPortMapping({
      deviceId: device.id,
      name: name.trim() || `端口转发 ${rp}`,
      protocol: 'TCP',
      localPort: lp,
      remoteHost: remoteHost.trim() || '127.0.0.1',
      remotePort: rp,
      enabled: true,
    })
    setName('')
  }

  return (
    <div className="er-backdrop-in fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm">
      <div className="er-pop-in flex max-h-[86vh] w-full max-w-[780px] flex-col overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
        <div className="flex items-center justify-between border-b border-[var(--er-border)] bg-[var(--er-sidebar)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-[var(--er-accent)]" />
            <h2 className="er-t-card text-[var(--er-text)]">
              端口映射 · {device.name}
            </h2>
          </div>
          <button
            onClick={closePortMapping}
            className="rounded-lg p-1.5 text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {!isTargetOnline && (
            <div className="mb-4 rounded-xl border border-[var(--er-warn)]/30 bg-[var(--er-warn-tint)] px-3.5 py-2.5 text-[12px] text-[var(--er-warn)]">
              目标设备当前离线，无法监听新的本地端口或开启已有 TCP 隧道；请确认对方接入同一信令节点后重试。
            </div>
          )}

          {/* Auto-Discovered Remote Dev Services Panel */}
          {canScanPorts && (
            <div className="mb-4 rounded-2xl border border-[var(--er-border)] bg-[var(--er-bg)] p-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Radar className={`h-4 w-4 text-[var(--er-accent)] ${scanning ? 'animate-spin' : ''}`} />
                  <span className="text-[13px] font-semibold text-[var(--er-text)]">自动发现远端服务</span>
                  <span className="font-metric rounded-full border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 py-0.5 text-[11px] text-[var(--er-text-2)]">
                    {discovered.length} 项
                  </span>
                </div>
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => void runScan(true)}
                  className="flex items-center gap-1.5 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 text-[var(--er-accent)] ${scanning ? 'animate-spin' : ''}`} />
                  <span>{scanning ? '扫描中...' : '刷新扫描'}</span>
                </button>
              </div>

              {scanError ? (
                <div className="rounded-xl border border-[var(--er-danger)]/25 bg-[var(--er-danger-tint)] px-3 py-2 text-[12px] text-[var(--er-danger)]">
                  扫描失败：{scanError}
                </div>
              ) : scanning && discovered.length === 0 ? (
                <div className="py-5 text-center text-[12px] text-[var(--er-text-3)]">
                  正在并发探测目标设备本地开发端口 (Vite / Next.js / T3 Code / Orca / CDP)...
                </div>
              ) : discovered.length === 0 ? (
                <div className="py-4 text-center text-[12px] text-[var(--er-text-3)]">
                  暂未发现本地监听的业务开发服务端口
                </div>
              ) : (
                <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                  {discovered.map((svc) => {
                    const existing = rules.find((r) => r.remotePort === svc.port)
                    const isFeatured = FEATURED_TAGS.has(svc.tag)
                    return (
                      <div
                        key={`${svc.port}-${svc.pid}`}
                        className="flex items-center justify-between gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] transition hover:border-[var(--er-border-strong)]"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                              isFeatured
                                ? 'border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                                : svc.protocol === 'http'
                                  ? 'border-[var(--er-online)]/30 bg-[var(--er-online-tint)] text-[var(--er-online)]'
                                  : 'border-[var(--er-border)] bg-[var(--er-subtle)] text-[var(--er-text-2)]'
                            }`}
                          >
                            {svc.tag}
                          </span>
                          <span className="font-metric shrink-0 font-semibold text-[var(--er-text)]">
                            :{svc.port}
                          </span>
                          <span className="truncate font-medium text-[var(--er-text-2)]">
                            {svc.title ? svc.title : svc.processName}
                          </span>
                          <span className="font-metric hidden shrink-0 text-[11px] text-[var(--er-text-3)] sm:inline">
                            {svc.processName} · PID {svc.pid}
                          </span>
                        </div>

                        {existing ? (
                          <span className="font-metric shrink-0 rounded-lg border border-[var(--er-online)]/30 bg-[var(--er-online-tint)] px-2 py-1 text-[11px] font-medium text-[var(--er-online)]">
                            已映射 :{existing.localPort}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleQuickMap(svc)}
                            className="shrink-0 rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                          >
                            一键映射
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Add Form */}
          <form
            onSubmit={handleAdd}
            className="mb-5 grid grid-cols-1 gap-2.5 rounded-2xl border border-[var(--er-border)] bg-[var(--er-bg)] p-4 sm:grid-cols-12"
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="规则名称（如 Web 调试）"
              className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)] sm:col-span-3"
            />
            <input
              value={remoteHost}
              onChange={(e) => setRemoteHost(e.target.value)}
              placeholder="远端目标主机"
              title="远端目标主机（默认 127.0.0.1）"
              className="font-metric rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)] sm:col-span-3"
            />
            <input
              value={localPort}
              onChange={(e) => setLocalPort(e.target.value)}
              placeholder="本地端口"
              className="font-metric rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)] sm:col-span-2"
            />
            <input
              value={remotePort}
              onChange={(e) => setRemotePort(e.target.value)}
              placeholder="远端端口"
              className="font-metric rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)] sm:col-span-2"
            />
            <button
              type="submit"
              disabled={!isTargetOnline}
              className="flex items-center justify-center gap-1 rounded-xl bg-[var(--er-cta-bg)] py-2 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-45 sm:col-span-2"
            >
              <Plus className="h-3.5 w-3.5" /> 添加 TCP
            </button>
          </form>

          {/* Rules List */}
          {rules.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--er-border-strong)] bg-[var(--er-bg)] py-12 text-center text-[13px] text-[var(--er-text-3)]">
              当前设备暂无端口映射规则，可在上方一键映射发现的服务或手动创建加密隧道
            </div>
          ) : (
            <div className="space-y-2.5">
              {rules.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center justify-between rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] px-4 py-3 shadow-[var(--er-btn-shadow)]"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold text-[var(--er-text)]">{r.name}</span>
                      <span className="rounded border border-[var(--er-accent)]/30 bg-[var(--er-accent-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--er-accent)]">
                        {r.protocol}
                      </span>
                      {r.transportMode === 'binary' && (
                        <span className="rounded border border-[var(--er-online)]/30 bg-[var(--er-online-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--er-online)]">
                          二进制直通
                        </span>
                      )}
                    </div>
                    <div className="font-metric mt-1 flex items-center gap-2 text-[12px] text-[var(--er-text-2)]">
                      <span>127.0.0.1:{r.localPort}</span>
                      <span className="text-[var(--er-text-3)]">→</span>
                      <span>
                        {r.remoteHost || '127.0.0.1'}:{r.remotePort}
                      </span>
                      <span className="text-[var(--er-text-3)]">· 实时转发 {r.bytesTransferred}</span>
                    </div>
                    {r.lastError && (
                      <div
                        className={`mt-1.5 inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] ${
                          r.lastErrorCode === 'PORT_SELF_LOOP'
                            ? 'border-[var(--er-warn)]/35 bg-[var(--er-warn-tint)] text-[var(--er-warn)]'
                            : 'border-[var(--er-danger)]/35 bg-[var(--er-danger-tint)] text-[var(--er-danger)]'
                        }`}
                      >
                        <span className="font-semibold">
                          {r.lastErrorCode === 'PORT_SELF_LOOP'
                            ? '自环保护'
                            : r.lastErrorCode === 'PORT_REFUSED'
                              ? '远端端口未监听'
                              : '连接异常'}
                        </span>
                        <span className="opacity-85">{r.lastError}</span>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        navigator.clipboard?.writeText(`127.0.0.1:${r.localPort}`)
                        pushToast('success', `已复制映射地址 127.0.0.1:${r.localPort}`)
                      }}
                      className="rounded-lg p-1.5 text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                      title="复制地址"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={!isTargetOnline && !r.enabled}
                      aria-label={`切换 ${r.name} 端口映射`}
                      onClick={() => {
                        void togglePortMapping(r.id)
                      }}
                      className={`er-switch ${r.enabled ? 'on' : ''} disabled:opacity-45`}
                    />
                    <button
                      onClick={() => deletePortMapping(r.id)}
                      className="rounded-lg p-1.5 text-[var(--er-text-3)] transition hover:bg-[var(--er-danger-tint)] hover:text-[var(--er-danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
