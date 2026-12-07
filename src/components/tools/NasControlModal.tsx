import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, Folder, HardDrive, Power, Radar, Save, Trash2, X } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { RPC_ACTIONS } from '../../../shared/protocol.mjs'
import type { NasDeepJob, NasDevice, NasScanJob, NasStatus } from '../../types/native'
import { NasFilesPanel } from './NasFilesPanel'

const BRAND_LABELS: Record<string, string> = {
  synology: '群晖 Synology',
  qnap: '威联通 QNAP',
  fnos: '飞牛 fnOS',
  unraid: 'Unraid',
  truenas: 'TrueNAS',
  generic: '通用 NAS',
  other: '其他设备',
}

const KIND_LABELS: Record<string, string> = {
  'web-admin': '网页',
  smb: 'SMB',
  nfs: 'NFS',
  afp: 'AFP',
  ssh: 'SSH',
  webdav: 'WebDAV',
  tcp: 'TCP',
}

const brandName = (d: { brand: string; model?: string }) =>
  `${BRAND_LABELS[d.brand] || d.brand}${d.model ? ` ${d.model}` : ''}`

/**
 * NAS control (P1): sweep the selected device's LAN for NAS boxes, open their web admin through a port tunnel,
 * wake saved ones. The scan runs on that device; this panel only asks and shows.
 */
export const NasControlModal: React.FC = () => {
  const { nasDeviceId, closeNas, findDevice, nasRequest, openNasAdmin, saveNas, removeSavedNas, settings, pushToast } =
    useApp()
  const device = findDevice(nasDeviceId)
  const [status, setStatus] = useState<NasStatus | null>(null)
  const [statusError, setStatusError] = useState('')
  const [subnetId, setSubnetId] = useState('')
  const [job, setJob] = useState<NasScanJob | null>(null)
  const [scanError, setScanError] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [busy, setBusy] = useState('')
  const pollRef = useRef<number | null>(null)
  const deepPollRef = useRef<number | null>(null)
  const [deep, setDeep] = useState<NasDeepJob | null>(null)
  const [chosen, setChosen] = useState<Record<string, { port: number; tls: boolean }>>({})
  const [manualFor, setManualFor] = useState('')
  const [manualPort, setManualPort] = useState('')
  const [manualTls, setManualTls] = useState(true)
  /** NAS P2: which card's file panel is open (`scan:<ip>` or `saved:<id>`). */
  const [filesFor, setFilesFor] = useState('')
  // nasRequest changes whenever the device list does (latency, presence); keep the latest without re-running effects.
  const requestRef = useRef(nasRequest)
  requestRef.current = nasRequest

  const stopPoll = () => {
    if (pollRef.current) window.clearTimeout(pollRef.current)
    pollRef.current = null
    if (deepPollRef.current) window.clearTimeout(deepPollRef.current)
    deepPollRef.current = null
  }

  useEffect(() => {
    stopPoll()
    setStatus(null)
    setStatusError('')
    setJob(null)
    setScanError('')
    setDeep(null)
    setChosen({})
    setManualFor('')
    setFilesFor('')
    if (!nasDeviceId) return
    let cancelled = false
    requestRef.current<NasStatus>(nasDeviceId, RPC_ACTIONS.NAS_SUBNETS)
      .then((res) => {
        if (cancelled) return
        if (!res?.ok) {
          setStatusError(res?.error || '被控端版本不支持 NAS 控制，请先更新被控端')
          return
        }
        setStatus(res)
        setSubnetId(res.subnets?.[0]?.subnetId || '')
      })
      .catch((err) => {
        if (!cancelled) setStatusError(/unknown|未知|unsupported/i.test(String(err?.message)) ? '被控端版本不支持 NAS 控制，请先更新被控端' : err?.message || '无法连接被控端')
      })
    return () => {
      cancelled = true
      stopPoll()
    }
  }, [nasDeviceId])

  const poll = useCallback(
    (scanId: string) => {
      if (!nasDeviceId) return
      pollRef.current = window.setTimeout(async () => {
        try {
          const res = await requestRef.current<NasScanJob>(nasDeviceId, RPC_ACTIONS.NAS_SCAN_STATUS, { scanId })
          if (!res?.ok) {
            setScanError(res?.error || '扫描状态获取失败')
            return
          }
          setJob(res)
          if (!res.done) poll(scanId)
        } catch (err: any) {
          setScanError(err?.message || '扫描状态获取失败')
        }
      }, 1000)
    },
    [nasDeviceId]
  )

  const pollDeep = (jobId: string) => {
    if (!nasDeviceId) return
    deepPollRef.current = window.setTimeout(async () => {
      try {
        const res = await requestRef.current<NasDeepJob>(nasDeviceId, RPC_ACTIONS.NAS_DEEP_STATUS, { jobId })
        if (!res?.ok) {
          setDeep((d) => (d ? { ...d, done: true, error: res?.error || '查找失败' } : d))
          return
        }
        setDeep(res)
        if (!res.done) pollDeep(jobId)
      } catch (err: any) {
        setDeep((d) => (d ? { ...d, done: true, error: err?.message || '查找失败' } : d))
      }
    }, 1000)
  }

  const findAdmin = async (d: NasDevice) => {
    if (!nasDeviceId) return
    if (deepPollRef.current) window.clearTimeout(deepPollRef.current)
    setDeep({ ok: true, ip: d.ip, done: false, progress: { phase: 'ports', done: 0, total: 65535 }, candidates: [] })
    try {
      const res = await requestRef.current<NasDeepJob>(nasDeviceId, RPC_ACTIONS.NAS_DEEP_START, { ip: d.ip, brand: d.brand })
      if (!res?.ok) {
        setDeep({ ok: false, ip: d.ip, done: true, error: res?.error || '查找失败' })
        return
      }
      setDeep(res)
      if (!res.done && res.jobId) pollDeep(res.jobId)
    } catch (err: any) {
      setDeep({ ok: false, ip: d.ip, done: true, error: err?.message || '查找失败' })
    }
  }

  const startScan = async () => {
    if (!nasDeviceId) return
    stopPoll()
    setScanError('')
    try {
      const res = await nasRequest<NasScanJob>(nasDeviceId, RPC_ACTIONS.NAS_SCAN_START, { subnetId })
      if (!res?.ok) {
        setScanError(res?.error || '扫描启动失败')
        return
      }
      setJob(res)
      if (!res.done && res.scanId) poll(res.scanId)
    } catch (err: any) {
      setScanError(err?.message || '扫描启动失败')
    }
  }

  const cancelScan = async () => {
    if (!nasDeviceId) return
    stopPoll()
    await nasRequest(nasDeviceId, RPC_ACTIONS.NAS_SCAN_CANCEL).catch(() => {})
    setJob((j) => (j ? { ...j, done: true, cancelled: true } : j))
  }

  if (!nasDeviceId || !device) return null

  const isRemote = !device.isLocal
  const lanBlocked = isRemote && status?.ok && status.lanAccess === false
  const scanning = Boolean(job && !job.done)
  const found = job?.devices || []
  const listed = showAll ? found : found.filter((d) => d.brand !== 'other')
  const saved = (settings.savedNas || []).filter((n) => n.hostDeviceId === device.id)

  const openAdmin = async (key: string, ip: string, port: number, tls: boolean, name: string) => {
    setBusy(key)
    try {
      const res = await openNasAdmin(device.id, { ip, port, tls, name })
      if (!res.ok) {
        pushToast('error', res.error || '打开管理页失败')
        return
      }
      setChosen((c) => ({ ...c, [ip]: { port, tls } }))
      const savedEntry = (settings.savedNas || []).find((n) => n.hostDeviceId === device.id && n.ip === ip)
      if (savedEntry && (savedEntry.adminPort !== port || savedEntry.adminTls !== tls)) {
        const { id: _id, savedAt: _at, ...rest } = savedEntry
        saveNas({ ...rest, adminPort: port, adminTls: tls }, { silent: true })
      }
    } finally {
      setBusy('')
    }
  }

  const wake = async (key: string, mac: string, sid?: string) => {
    setBusy(key)
    try {
      const res = await nasRequest<{ ok: boolean; error?: string }>(device.id, RPC_ACTIONS.NAS_WAKE, {
        mac,
        subnetId: sid,
      })
      if (res?.ok) pushToast('success', '已发送唤醒包，NAS 开机通常需要 1–3 分钟')
      else pushToast('error', res?.error || '唤醒失败')
    } catch (err: any) {
      pushToast('error', err?.message || '唤醒失败')
    } finally {
      setBusy('')
    }
  }

  const save = (d: NasDevice) => {
    const pick = chosen[d.ip]
    saveNas({
      hostDeviceId: device.id,
      hostName: device.name,
      ip: d.ip,
      mac: d.mac,
      brand: d.brand,
      name: `${brandName(d)} (${d.ip})`,
      adminPort: pick ? pick.port : d.adminPort,
      adminTls: pick ? pick.tls : Boolean(d.services.find((s) => s.port === d.adminPort)?.tls),
      subnetId: job?.subnet?.subnetId,
    })
  }

  const btn =
    'flex shrink-0 items-center gap-1 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2 py-1 text-[11px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)] disabled:opacity-50'

  return (
    <div className="er-backdrop-in fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm">
      <div className="er-pop-in flex max-h-[86vh] w-full max-w-[780px] flex-col overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
        <div className="flex items-center justify-between border-b border-[var(--er-border)] bg-[var(--er-sidebar)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 text-[var(--er-accent)]" />
            <h2 className="er-t-card text-[var(--er-text)]">NAS 控制 · {device.name} 所在局域网</h2>
          </div>
          <button
            onClick={() => {
              stopPoll()
              closeNas()
            }}
            className="rounded-lg p-1.5 text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {statusError && (
            <div className="rounded-xl border border-[var(--er-danger)]/25 bg-[var(--er-danger-tint)] px-3 py-2 text-[12px] text-[var(--er-danger)]">
              {statusError}
            </div>
          )}
          {lanBlocked && (
            <div className="rounded-xl border border-[var(--er-warn)]/30 bg-[var(--er-warn-tint)] px-3.5 py-2.5 text-[12px] text-[var(--er-warn)]">
              被控端「{device.name}」没有开启「允许远程访问局域网」。请在那台设备上打开 设置 → 安全 → 允许远程访问局域网，再回来扫描。
            </div>
          )}

          {status?.ok && (
            <div className="rounded-2xl border border-[var(--er-border)] bg-[var(--er-bg)] p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Radar className={`h-4 w-4 text-[var(--er-accent)] ${scanning ? 'animate-spin' : ''}`} />
                  <span className="text-[13px] font-semibold text-[var(--er-text)]">扫描局域网</span>
                  {(status.subnets || []).length > 0 ? (
                    <select
                      value={subnetId}
                      onChange={(e) => setSubnetId(e.target.value)}
                      disabled={scanning}
                      className="font-metric rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2 py-1 text-[11px] text-[var(--er-text)]"
                    >
                      {(status.subnets || []).map((s) => (
                        <option key={s.subnetId} value={s.subnetId}>
                          {s.cidr} · {s.iface}
                          {s.clamped ? '（仅扫描所在 /24）' : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-[11px] text-[var(--er-text-3)]">被控端没有可扫描的私网网卡</span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-1 text-[11px] text-[var(--er-text-2)]">
                    <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
                    显示非 NAS 设备
                  </label>
                  {scanning ? (
                    <button type="button" onClick={() => void cancelScan()} className={btn}>
                      停止
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={lanBlocked || !(status.subnets || []).length}
                      onClick={() => void startScan()}
                      className="rounded-lg bg-[var(--er-cta-bg)] px-3 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-40"
                    >
                      {job?.done ? '重新扫描' : '开始扫描'}
                    </button>
                  )}
                </div>
              </div>

              {job?.done && (job.progress?.unverified || 0) > 0 ? (
                <div className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[11px] text-[var(--er-text-3)]">
                  已忽略 {job.progress?.unverified} 个地址：它们不在被控端的 ARP 表里，连接是被控端上的代理（TUN 模式）代为应答的，不是真实设备
                </div>
              ) : null}
              {scanError ? (
                <div className="rounded-xl border border-[var(--er-danger)]/25 bg-[var(--er-danger-tint)] px-3 py-2 text-[12px] text-[var(--er-danger)]">
                  {scanError}
                </div>
              ) : scanning ? (
                <div className="py-4 text-center text-[12px] text-[var(--er-text-3)]">
                  {job?.progress?.phase === 'identify'
                    ? `正在识别 ${job.progress.done}/${job.progress.total} 台设备…`
                    : `正在探测端口 ${job?.progress?.done || 0}/${job?.progress?.total || 0}…`}
                </div>
              ) : job?.done && listed.length === 0 ? (
                <div className="py-4 text-center text-[12px] text-[var(--er-text-3)]">
                  {job.cancelled ? '扫描已停止' : found.length > 0 ? `发现 ${found.length} 台设备，但没有识别出 NAS（可勾选「显示非 NAS 设备」）` : '没有发现开放服务的设备'}
                </div>
              ) : !job ? (
                <div className="py-3 text-center text-[12px] text-[var(--er-text-3)]">
                  扫描在被控端执行，只扫它自己的私网网段和固定的 NAS 端口
                </div>
              ) : (
                <div className="space-y-2">
                  {listed.map((d) => {
                    const admin = d.services.find((s) => s.port === d.adminPort)
                    const key = `scan:${d.ip}`
                    return (
                      <div
                        key={d.ip}
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px]"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                                d.brand === 'other'
                                  ? 'border-[var(--er-border)] bg-[var(--er-subtle)] text-[var(--er-text-2)]'
                                  : 'border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                              }`}
                              title={d.evidence.length ? `识别依据：${d.evidence.join(', ')}` : undefined}
                            >
                              {brandName(d)}
                            </span>
                            <span className="font-metric font-semibold text-[var(--er-text)]">{d.ip}</span>
                            {d.mac && <span className="font-metric text-[11px] text-[var(--er-text-3)]">{d.mac}</span>}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {(chosen[d.ip] || admin) && (
                              <button
                                type="button"
                                disabled={busy === key}
                                onClick={() => {
                                  const pick = chosen[d.ip] || { port: admin!.port, tls: admin!.tls }
                                  void openAdmin(key, d.ip, pick.port, pick.tls, `${brandName(d)} 管理页`)
                                }}
                                className={btn}
                                title={`端口 ${(chosen[d.ip] || admin)!.port}`}
                              >
                                <ExternalLink className="h-3 w-3" />
                                打开管理页
                              </button>
                            )}
                            {d.brand !== 'other' && (
                              <button
                                type="button"
                                disabled={Boolean(deep && !deep.done)}
                                onClick={() => void findAdmin(d)}
                                className={btn}
                                title="管理页不在常见端口时，逐个端口查找这台 NAS 的网页"
                              >
                                <Radar className="h-3 w-3" />
                                查找管理页
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setManualFor(manualFor === d.ip ? '' : d.ip)
                                setManualPort('')
                              }}
                              className={btn}
                            >
                              其他端口
                            </button>
                            {d.services.some((s) => s.kind === 'smb') && (
                              <button
                                type="button"
                                disabled={lanBlocked}
                                onClick={() => setFilesFor(filesFor === key ? '' : key)}
                                className={btn}
                                title="挂载这台 NAS 的共享文件夹"
                              >
                                <Folder className="h-3 w-3" />
                                文件
                              </button>
                            )}
                            {d.brand !== 'other' && (
                              <button type="button" onClick={() => save(d)} className={btn} title="保存后关机也能唤醒">
                                <Save className="h-3 w-3" />
                                保存
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {d.services.map((s) => (
                            <span
                              key={s.port}
                              className="font-metric rounded border border-[var(--er-border)] bg-[var(--er-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--er-text-2)]"
                              title={s.title || undefined}
                            >
                              {KIND_LABELS[s.kind] || s.kind}
                              {s.tls ? 's' : ''} :{s.port}
                            </span>
                          ))}
                          {admin && !admin.tls && isRemote && !chosen[d.ip] && (
                            <span className="text-[10px] text-[var(--er-warn)]">只有 HTTP：登录密码会经中继明文传输</span>
                          )}
                          {!admin && !chosen[d.ip] && d.brand !== 'other' && (
                            <span className="text-[10px] text-[var(--er-text-3)]">常见端口上没有管理页，可点「查找管理页」</span>
                          )}
                        </div>
                        {manualFor === d.ip && (
                          <form
                            className="mt-2 flex items-center gap-2"
                            onSubmit={(e) => {
                              e.preventDefault()
                              const port = Number(manualPort)
                              if (!Number.isInteger(port) || port < 1 || port > 65535) {
                                pushToast('error', '请输入 1-65535 的端口')
                                return
                              }
                              void openAdmin(key, d.ip, port, manualTls, `${brandName(d)} 管理页`)
                            }}
                          >
                            <input
                              value={manualPort}
                              onChange={(e) => setManualPort(e.target.value.replace(/[^0-9]/g, ''))}
                              placeholder="端口，如 5001"
                              className="font-metric w-32 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-2 py-1 text-[11px] text-[var(--er-text)]"
                            />
                            <label className="flex items-center gap-1 text-[11px] text-[var(--er-text-2)]">
                              <input type="checkbox" checked={manualTls} onChange={(e) => setManualTls(e.target.checked)} />
                              HTTPS
                            </label>
                            <button type="submit" className={btn}>
                              <ExternalLink className="h-3 w-3" />
                              打开
                            </button>
                          </form>
                        )}
                        {filesFor === key && (
                          <NasFilesPanel
                            device={device}
                            ip={d.ip}
                            label={brandName(d)}
                            saved={saved.find((n) => n.ip === d.ip)}
                          />
                        )}
                        {deep && deep.ip === d.ip && (
                          <div className="mt-2 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] p-2">
                            <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--er-text-2)]">
                              <span>
                                {deep.error
                                  ? `查找失败：${deep.error}`
                                  : deep.done
                                    ? (deep.candidates || []).length
                                      ? '查找完成，选一个打开：'
                                      : '没有找到网页管理端口'
                                    : `正在查找管理页 ${deep.progress?.done || 0}/${deep.progress?.total || 65535}…`}
                              </span>
                              {!deep.done && (
                                <button
                                  type="button"
                                  className="text-[11px] text-[var(--er-text-3)] hover:text-[var(--er-text)]"
                                  onClick={() => {
                                    if (deepPollRef.current) window.clearTimeout(deepPollRef.current)
                                    void requestRef.current(device.id, RPC_ACTIONS.NAS_DEEP_CANCEL).catch(() => {})
                                    setDeep((x) => (x ? { ...x, done: true, cancelled: true } : x))
                                  }}
                                >
                                  停止
                                </button>
                              )}
                            </div>
                            <div className="space-y-1">
                              {(deep.candidates || []).map((c, i) => (
                                <div key={c.port} className="flex items-center justify-between gap-2 text-[11px]">
                                  <div className="flex min-w-0 items-center gap-2">
                                    <span className="font-metric shrink-0 font-semibold text-[var(--er-text)]">
                                      {c.tls ? 'https' : 'http'}:{c.port}
                                    </span>
                                    <span className="truncate text-[var(--er-text-2)]">{c.title.replace(/&nbsp;/g, ' ') || '（无标题）'}</span>
                                    {i === 0 && c.score >= 3 && (
                                      <span className="shrink-0 rounded border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] px-1 text-[10px] text-[var(--er-accent)]">
                                        最像管理页
                                      </span>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    disabled={busy === key}
                                    onClick={() => void openAdmin(key, d.ip, c.port, c.tls, `${brandName(d)} 管理页`)}
                                    className={btn}
                                  >
                                    打开
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          <div className="rounded-2xl border border-[var(--er-border)] bg-[var(--er-bg)] p-4">
            <div className="mb-2 text-[13px] font-semibold text-[var(--er-text)]">我的 NAS</div>
            {saved.length === 0 ? (
              <div className="py-2 text-[12px] text-[var(--er-text-3)]">扫描到 NAS 后点「保存」，NAS 关机时也能从这里唤醒</div>
            ) : (
              <div className="space-y-1.5">
                {saved.map((n) => {
                  const key = `saved:${n.id}`
                  return (
                    <div
                      key={n.id}
                      className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px]"
                    >
                      <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--er-text)]">{n.name}</div>
                        <div className="font-metric text-[11px] text-[var(--er-text-3)]">{n.mac || '无 MAC，无法唤醒'}</div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {n.adminPort > 0 && (
                          <button
                            type="button"
                            disabled={busy === key || lanBlocked}
                            onClick={() => void openAdmin(key, n.ip, n.adminPort, n.adminTls, `${n.name} 管理页`)}
                            className={btn}
                          >
                            <ExternalLink className="h-3 w-3" />
                            管理页
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={lanBlocked}
                          onClick={() => setFilesFor(filesFor === key ? '' : key)}
                          className={btn}
                        >
                          <Folder className="h-3 w-3" />
                          文件
                        </button>
                        {n.mac && (
                          <button
                            type="button"
                            disabled={busy === key || lanBlocked}
                            onClick={() => void wake(key, n.mac, n.subnetId)}
                            className={btn}
                          >
                            <Power className="h-3 w-3" />
                            唤醒
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => removeSavedNas(n.id)}
                          className="rounded-lg p-1 text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-danger)]"
                          title="删除"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      </div>
                      {filesFor === key && <NasFilesPanel device={device} ip={n.ip} label={n.name} saved={n} />}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
