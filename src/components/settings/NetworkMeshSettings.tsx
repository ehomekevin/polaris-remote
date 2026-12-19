import React, { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Globe,
  KeyRound,
  Network,
  Plus,
  QrCode,
  Radar,
  RefreshCw,
  Server,
  ShieldCheck,
  Sliders,
  Trash2,
  Wifi,
  Zap,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { apiRequest } from '../../services/apiClient'
import { API_PATHS } from '../../../shared/protocol.mjs'
import { buildDirectConnectUri } from '../../../shared/directConnect.mjs'
import {
  normalizeCustomRelayItem,
  parseCustomRelayImportJson,
  toRtcIceServers,
} from '../../../shared/customRelayParser.mjs'
import { generateQrMatrix } from '../../utils/qrCode'
import { CustomRelayServer, NetworkMode } from '../../types/remote'
import { receiverProtectionLabel } from '../secondscreen/SecondScreenReceiversPanel'

const MODE_OPTIONS: Array<{
  id: NetworkMode
  title: string
  subtitle: string
  icon: React.ReactNode
}> = [
  {
    id: 'cloud',
    title: '云端极速托管',
    subtitle: '开箱即用 · 跨网免配置',
    icon: <Cloud className="h-4 w-4" />,
  },
  {
    id: 'tailscale',
    title: 'Tailscale 专线',
    subtitle: 'WireGuard 零流量直连',
    icon: <Network className="h-4 w-4" />,
  },
  {
    id: 'zero-ca',
    title: '零服务器根 CA',
    subtitle: '6 位码配对 · 无中心账号',
    icon: <ShieldCheck className="h-4 w-4" />,
  },
  {
    id: 'self-hosted',
    title: '企业自建节点',
    subtitle: '私有 WS / 内网部署',
    icon: <Server className="h-4 w-4" />,
  },
]

const PairQrSvg: React.FC<{ value: string; size?: number }> = ({ value, size = 132 }) => {
  const matrix = useMemo(() => generateQrMatrix(value), [value])
  const n = matrix.length || 21
  return (
    <div className="inline-flex rounded-xl border border-[var(--er-border)] bg-white p-2 shadow-sm">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${n} ${n}`}
        shapeRendering="crispEdges"
        aria-label="Pair QR Code"
      >
        <rect x="0" y="0" width={n} height={n} fill="#ffffff" />
        {matrix.map((row, y) =>
          row.map((cell, x) =>
            cell ? <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="#0f172a" /> : null
          )
        )}
      </svg>
    </div>
  )
}

const TRUST_SOURCE_LABEL: Record<string, string> = {
  account: '同账号',
  code: '识别码',
  'lan-pairing': '局域网配对',
  manual: '手动确认',
  legacy: '旧版信任',
  'receiver-pairing': '副屏配对',
}

export const NetworkMeshSettings: React.FC<{ onRequestDisableProxy: () => void }> = ({
  onRequestDisableProxy,
}) => {
  const {
    settings,
    updateSettings,
    pushToast,
    closeSettings,
    isElectronRuntime,
    signalingConnected,
    signalingRttMs,
    lanIps,
    deviceIdentity,
    directEndpoints,
    workspaceCa,
    trustedPeers,
    createWorkspaceCa,
    issueWorkspaceCert,
    importWorkspaceCert,
    revokeWorkspaceDevice,
    revokeTrustedPeer,
    setTrustedPeerPermission,
    setTvControlGrant,
    tailscaleStatus,
    tailscaleLoading,
    refreshTailscaleStatus,
    knownPeerEndpoints,
    connectSmartPeer,
    connectWorkspaceBlindSignaling,
    discoverLanSignaling,
    stunProbeResults,
    probeAndSelectBestStun,
    lanHostStatus,
    lanPeers,
    lanScanning,
    scanLanPeers,
    setLanDiscoverable,
    connectLanPeer,
    switchNetworkMode,
    createLanPairCode,
    claimLanPairCode,
    runFullNetworkDiagnostics,
    peerPoolEntries,
  } = useApp()

  const [trustCenterTab, setTrustCenterTab] = useState<'pair' | 'trusted' | 'ca'>('pair')

  const activeMode: NetworkMode = settings.networkMode || 'cloud'

  // Card 1: Full-path diagnostics state
  const [diagnosing, setDiagnosing] = useState(false)
  const [diagResult, setDiagResult] = useState<{ ok: boolean; ts?: number; hops?: Record<string, any> } | null>(null)

  // Cloud mode states
  const [probingNodes, setProbingNodes] = useState(false)
  const [discoveringLan, setDiscoveringLan] = useState(false)
  const [nodeProbeResults, setNodeProbeResults] = useState<Array<Record<string, any>>>([])

  // Zero-CA mode states
  const [wsNameInput, setWsNameInput] = useState('我的 Polaris 设备组')
  const [creatingWs, setCreatingWs] = useState(false)
  const [creatingPair, setCreatingPair] = useState(false)
  const [pairInfo, setPairInfo] = useState<{
    code?: string
    expiresAt?: number
    hostIp?: string
    port?: number
    pairUri?: string
  } | null>(null)
  const [pairClaimInput, setPairClaimInput] = useState('')
  const [claimingPair, setClaimingPair] = useState(false)
  const [blindUrlInput, setBlindUrlInput] = useState(settings.zeroServerBlindUrl || '')
  const [showLegacyCertFlow, setShowLegacyCertFlow] = useState(false)
  const [issuePubInput, setIssuePubInput] = useState('')
  const [issueNameInput, setIssueNameInput] = useState('')
  const [issuedBundle, setIssuedBundle] = useState('')
  const [importBundleInput, setImportBundleInput] = useState('')
  const [revokePubInput, setRevokePubInput] = useState('')
  const [issuingCert, setIssuingCert] = useState(false)
  const [importingCert, setImportingCert] = useState(false)

  // Self-hosted mode states
  const [selfUrlInput, setSelfUrlInput] = useState(
    settings.selfHostedSignalingUrl || (!activeMode || activeMode === 'self-hosted' ? settings.signalingUrl : '')
  )
  const [selfTokInput, setSelfTokInput] = useState(settings.selfHostedSignalingToken || '')
  const [testingSelfHosted, setTestingSelfHosted] = useState(false)

  // Card 3: Collapsible advanced transport drawer
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [advancedTab, setAdvancedTab] = useState<'stun' | 'turn' | 'proxy'>('stun')
  const [probingStun, setProbingStun] = useState(false)
  const [proxyProbeMsg, setProxyProbeMsg] = useState('')
  const [customRelayName, setCustomRelayName] = useState('')
  const [customRelayUrls, setCustomRelayUrls] = useState('')
  const [customRelayUser, setCustomRelayUser] = useState('')
  const [customRelayCred, setCustomRelayCred] = useState('')
  const [customRelayJsonInput, setCustomRelayJsonInput] = useState('')
  const [showJsonImport, setShowJsonImport] = useState(false)
  const [testingRelayId, setTestingRelayId] = useState<string | null>(null)
  const [relayTestResults, setRelayTestResults] = useState<
    Record<string, { ok: boolean; kind?: string; rttMs?: number; error?: string }>
  >({})

  useEffect(() => {
    if (settings.zeroServerBlindUrl && !blindUrlInput) {
      setBlindUrlInput(settings.zeroServerBlindUrl)
    }
  }, [settings.zeroServerBlindUrl])

  useEffect(() => {
    if (typeof settings.selfHostedSignalingUrl === 'string' && settings.selfHostedSignalingUrl) {
      setSelfUrlInput(settings.selfHostedSignalingUrl)
    }
  }, [settings.selfHostedSignalingUrl])

  useEffect(() => {
    if (typeof settings.selfHostedSignalingToken === 'string') {
      setSelfTokInput(settings.selfHostedSignalingToken)
    }
  }, [settings.selfHostedSignalingToken])

  const Toggle: React.FC<{ checked: boolean; onChange: (val: boolean) => void }> = ({
    checked,
    onChange,
  }) => (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className={`er-switch ${checked ? 'on' : ''}`}
    />
  )

  const runNodeProbe = async (
    overrideToken?: string,
    overrideNodes?: Array<Record<string, any>>,
    silentToast = false
  ): Promise<Array<Record<string, any>>> => {
    const rawNodes = overrideNodes || settings.backboneNodes || []
    if (rawNodes.length === 0) return []
    const activeTok = overrideToken !== undefined ? overrideToken : settings.signalingToken || ''
    const accTok = settings.account?.loggedIn ? settings.account.token || '' : ''
    const nodes = rawNodes.map((n: any) => {
      const tok = n.kind === 'lan' ? '' : n.authToken || activeTok
      return {
        ...n,
        ...(tok ? { authToken: tok } : { authToken: undefined }),
        ...(n.kind !== 'lan' && accTok ? { accountToken: accTok } : { accountToken: undefined }),
      }
    })
    const stripEmptyNodeAuth = (list: Array<Record<string, any>>) =>
      list.map((item) => {
        const { accountToken: _dropAcc, ...withoutAcc } = item || {}
        if (withoutAcc?.kind === 'lan' || !String(withoutAcc?.authToken || '').trim()) {
          const { authToken: _drop, ...rest } = withoutAcc
          return rest
        }
        return withoutAcc
      })

    setProbingNodes(true)
    try {
      let results: Array<Record<string, any>> = []
      if (window.easyRemoteNative?.probeBackboneNodes) {
        const rawResults = await window.easyRemoteNative.probeBackboneNodes(nodes)
        results = stripEmptyNodeAuth(rawResults)
        setNodeProbeResults(results)
      } else {
        const rawResults = await Promise.all(
          nodes.map(async (n: any) => {
            const st = Date.now()
            try {
              const u = new URL(n.url)
              u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
              const baseUrl = `${u.protocol}//${u.host}`
              const res = await apiRequest(
                {
                  baseUrl,
                  signalingToken: n.authToken || undefined,
                  accountToken: n.accountToken || undefined,
                },
                API_PATHS.HEALTH,
                { method: 'GET', timeoutMs: 4000 }
              )
              return {
                ...n,
                ok: res.ok,
                rttMs: Math.max(1, Date.now() - st),
                error: res.ok ? '' : res.status ? `HTTP ${res.status}` : '连接超时',
              }
            } catch {
              return { ...n, ok: false, rttMs: 9999, error: '连接超时' }
            }
          })
        )
        rawResults.sort((a, b) => (a.ok === b.ok ? a.rttMs - b.rttMs : a.ok ? -1 : 1))
        results = stripEmptyNodeAuth(rawResults)
        setNodeProbeResults(results)
      }
      if (!silentToast) pushToast('success', '已完成多节点并发延迟探测')
      return results
    } finally {
      setProbingNodes(false)
    }
  }

  const testSingleCustomRelay = async (item: CustomRelayServer) => {
    setTestingRelayId(item.id)
    const started = Date.now()
    const servers = toRtcIceServers([{ ...item, enabled: true }])
    if (servers.length === 0) {
      setRelayTestResults((p) => ({ ...p, [item.id]: { ok: false, error: '地址无效' } }))
      setTestingRelayId(null)
      return
    }
    const hasTurn = item.urls.some((u) => /^turns?:/i.test(u))
    const pc = new RTCPeerConnection({
      iceServers: servers,
      iceTransportPolicy: hasTurn ? 'relay' : 'all',
    })
    try {
      const result = await new Promise<{ ok: boolean; kind?: string; rttMs?: number; error?: string }>((resolve) => {
        let settled = false
        const finish = (res: { ok: boolean; kind?: string; rttMs?: number; error?: string }) => {
          if (settled) return
          settled = true
          window.clearTimeout(timer)
          resolve(res)
        }
        const timer = window.setTimeout(() => {
          finish({ ok: false, error: hasTurn ? 'TURN 分配超时（请核对账号或端口）' : 'STUN 超时' })
        }, 4500)

        pc.createDataChannel('polaris-relay-probe')
        pc.onicecandidate = (ev) => {
          const cand = ev.candidate?.candidate || ''
          if (!cand) return
          if (hasTurn && cand.includes(' typ relay ')) {
            finish({ ok: true, kind: 'TURN Relay', rttMs: Math.max(1, Date.now() - started) })
          } else if (!hasTurn && cand.includes(' typ srflx ')) {
            finish({ ok: true, kind: 'STUN', rttMs: Math.max(1, Date.now() - started) })
          }
        }
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete' && !settled) {
            finish({ ok: false, error: hasTurn ? '未分配到 TURN 候选' : '未返回公网反射地址' })
          }
        }
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .catch((err) => finish({ ok: false, error: err?.message || '探测初始化失败' }))
      })
      setRelayTestResults((p) => ({ ...p, [item.id]: result }))
      if (result.ok) {
        pushToast('success', `${item.name} 连通成功（${result.kind} · ${result.rttMs}ms）`)
      } else {
        pushToast('warning', `${item.name} 测速失败：${result.error}`)
      }
    } finally {
      try {
        pc.close()
      } catch {
        // ignore
      }
      setTestingRelayId(null)
    }
  }

  const handleFullDiagnose = async () => {
    setDiagnosing(true)
    try {
      const res = await runFullNetworkDiagnostics()
      if (res) {
        setDiagResult(res)
        pushToast('success', '已完成 4 级全链路组网诊断')
      } else {
        pushToast('info', 'Web 预览模式仅支持客户端本地基础状态展示')
      }
    } finally {
      setDiagnosing(false)
    }
  }

  const activeModeLabel = MODE_OPTIONS.find((m) => m.id === activeMode)?.title || '云端极速托管'
  const lanHop = diagResult?.hops?.lan
  const tsHop = diagResult?.hops?.tailscale
  const tsProbeFailed = tsHop ? tsHop.probeFailed : Boolean(tailscaleStatus?.error)
  const tsRunning = Boolean(tsHop?.running ?? tailscaleStatus?.running)
  const tsInstalled = tsHop?.installed ?? tailscaleStatus?.installed
  const stunHop = diagResult?.hops?.stun
  const sigHop = diagResult?.hops?.signaling

  const stunOkCount = stunProbeResults.filter((s) => s.ok).length
  const fastestStunRtt = stunProbeResults.find((s) => s.ok)?.rttMs
  const [udpDetect, setUdpDetect] = useState<{ detected: string; iface?: string } | null>(null)
  useEffect(() => {
    if (advancedTab !== 'turn') return
    let alive = true
    const probe = window.easyRemoteNative?.getUdpPolicy
    if (!probe) {
      setUdpDetect({ detected: 'uncertain' })
      return
    }
    probe({ force: true })
      .then((r) => alive && setUdpDetect(r))
      .catch(() => alive && setUdpDetect({ detected: 'uncertain' }))
    return () => {
      alive = false
    }
  }, [advancedTab])

  const enabledTurnCount = (settings.customRelayServers || []).filter((r) => r.enabled !== false).length

  const hops = [
    {
      step: '① 局域网直连',
      ok: lanHop ? Boolean(lanHop.ok) : lanPeers.length > 0 || Boolean(lanHostStatus?.running),
      warn: !lanHop && lanPeers.length === 0 && Boolean(lanHostStatus?.running),
      metric: lanHop
        ? lanHop.ok
          ? `${lanHop.count} 台 · ${lanHop.bestRttMs ?? 1}ms`
          : '0 台设备'
        : lanPeers.length > 0
          ? `${lanPeers.length} 台 · ${lanPeers[0]?.rttMs ?? 1}ms`
          : lanHostStatus?.running
            ? `监听 :${lanHostStatus.port}`
            : '未监听',
      sub: 'UDP 9447 / WS 9446',
    },
    {
      step: '② Tailscale 专线',
      ok: tsRunning,
      warn: Boolean(tsProbeFailed || (tsInstalled && !tsRunning)),
      metric: tsProbeFailed
        ? '检测失败'
        : tsInstalled === false
          ? '未安装'
          : !tsRunning
            ? '未连接'
            : tsHop
              ? `${tsHop.polarisPeers}/${tsHop.onlinePeers} 可达`
              : `${tailscaleStatus?.peers.filter((p) => p.online).length ?? 0} 台在线`,
      sub: '100.x WireGuard 直连',
    },
    {
      step: '③ 公网 P2P 打洞',
      ok: stunHop ? Boolean(stunHop.ok) : stunOkCount > 0,
      warn: false,
      metric: stunHop
        ? stunHop.ok
          ? `${stunHop.bestRttMs} ms (${stunHop.okCount}路)`
          : 'NAT 受限'
        : stunOkCount > 0
          ? `${fastestStunRtt} ms (${stunOkCount}路)`
          : '待探测',
      sub: 'UDP STUN 零流量',
    },
    {
      step: '④ 云端 / TURN 中继',
      ok: sigHop ? Boolean(sigHop.ok) : signalingConnected,
      warn: false,
      metric: sigHop
        ? sigHop.ok
          ? `${sigHop.rttMs} ms${sigHop.customTurnCount ? ` + ${sigHop.customTurnCount}TURN` : ''}`
          : '不可达'
        : signalingConnected
          ? `${signalingRttMs || '—'} ms`
          : '重连中',
      sub: '信令兜底保底连接',
    },
  ]

  return (
    <div className="space-y-4">
      {/* Card 1: Mesh Health & 4-Hop Smart Route Waterfall */}
      <div className="space-y-3 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-4 w-4 text-[var(--er-accent)]" />
              <span className="font-semibold text-[var(--er-text)]">4 级智能路由瀑布流与健康总览</span>
              <span className="rounded-full border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--er-accent)]">
                主模式：{activeModeLabel}
              </span>
              <span className="rounded-full border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--er-text-2)]">
                控制面锁定 · 直连池 {peerPoolEntries.length} 条
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                  signalingConnected
                    ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                    : 'bg-[var(--er-warn-tint)] text-[var(--er-warn)]'
                }`}
              >
                {signalingConnected ? `信令已连 · ${signalingRttMs || 1}ms` : '信令重连中'}
              </span>
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--er-text-3)]">
              发起远控时按「局域网直连 → Tailscale 专线 → P2P 打洞 → 云端/TURN 中继」自动选优，切换主模式互不覆盖配置。
            </div>
          </div>

          <button
            type="button"
            disabled={diagnosing || !isElectronRuntime}
            onClick={() => void handleFullDiagnose()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-50"
          >
            <Zap className={`h-3.5 w-3.5 ${diagnosing ? 'animate-pulse' : ''}`} />
            <span>{diagnosing ? '全链路诊断中...' : '一键全链路诊断'}</span>
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {hops.map((hop) => (
            <div
              key={hop.step}
              className={`rounded-xl border px-3 py-2 ${
                hop.ok && !hop.warn
                  ? 'border-[var(--er-online)]/35 bg-[var(--er-online-tint)]'
                  : 'border-[var(--er-border)] bg-[var(--er-bg)]'
              }`}
            >
              <div className="text-[11px] font-semibold text-[var(--er-text)]">{hop.step}</div>
              <div
                className={`font-metric mt-0.5 text-[12px] font-semibold ${
                  hop.ok && !hop.warn ? 'text-[var(--er-online)]' : 'text-[var(--er-text-2)]'
                }`}
              >
                {hop.metric}
              </div>
              <div className="mt-0.5 text-[10px] text-[var(--er-text-3)]">{hop.sub}</div>
            </div>
          ))}
        </div>

        {diagResult?.hops && (
          <div className="space-y-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[11px] text-[var(--er-text-2)]">
            <div>• 局域网：{diagResult.hops.lan?.summary}</div>
            <div>• Tailscale：{diagResult.hops.tailscale?.summary}</div>
            <div>• 公网 P2P：{diagResult.hops.stun?.summary}</div>
            <div>• 信令与中继：{diagResult.hops.signaling?.summary}</div>
          </div>
        )}
      </div>

      {/* Card 2: Composable 3-Layer Networking (Parallel Discovery + Locked Primary WAN Signaling + Always-Available Trust) */}
      <div className="space-y-4 rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] p-4">
        <div>
          <div className="font-semibold text-[var(--er-text)]">多源并行发现与组网配置</div>
          <div className="text-[11.5px] text-[var(--er-text-3)]">
            近场发现（局域网 / Tailscale）、广域网主信令（控制面目录）与 Ed25519 双向信任互不抢占；点击任意直连设备只开启独立 PeerChannel，绝不改写全局主信令。
          </div>
        </div>

        {/* Layer A: Local LAN + Tailscale (Parallel, non-exclusive) */}
        <div className="space-y-2">
          <div className="text-[11px] font-semibold tracking-wide text-[var(--er-text-3)]">
            A · 近场与专线发现（可并行同时开启，全部实时汇入「全部设备」与「插件中心」）
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {/* LAN Card */}
            <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text)]">
                    <Radar className="h-3.5 w-3.5 text-[var(--er-accent)]" />
                    <span>局域网隔空直连 (UDP 9447 + :9446)</span>
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-[var(--er-text-3)]">
                    本机监听 {lanIps[0] || '127.0.0.1'}:{lanHostStatus?.port || 9446} · 发现 {lanPeers.length} 台
                  </div>
                  {lanHostStatus?.externalServerDetected && (
                    <div className="mt-0.5 text-[10.5px] text-[var(--er-warning,#b45309)]">
                      :{lanHostStatus.port || 9446} 已被另一个信令服务占用，本机未开局域网 Host；只有把它设为主信令时，别的设备才能连到本机。
                    </div>
                  )}
                </div>
                <Toggle
                  checked={settings.lanDiscoveryEnabled !== false}
                  onChange={(val) => {
                    updateSettings({ lanDiscoveryEnabled: val })
                    pushToast('info', val ? '已开启局域网隔空设备汇入' : '已暂停将局域网发现设备汇入主列表')
                  }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--er-border)] pt-2">
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--er-text-2)]">
                  <input
                    type="checkbox"
                    checked={settings.allowLanDiscovery !== false}
                    onChange={(e) => void setLanDiscoverable(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--er-accent)]"
                  />
                  <span>允许被同网段发现</span>
                </label>
                <button
                  type="button"
                  disabled={lanScanning || !isElectronRuntime}
                  onClick={() => void scanLanPeers({ silent: false })}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] hover:border-[var(--er-accent)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${lanScanning ? 'animate-spin' : ''}`} />
                  <span>{lanScanning ? '扫描中...' : '重新扫描'}</span>
                </button>
              </div>
              {lanPeers.length > 0 && (
                <div className="space-y-1 border-t border-[var(--er-border)] pt-2">
                  {lanPeers.slice(0, 3).map((peer) => (
                    <div
                      key={peer.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0 truncate">
                        <span className="font-medium text-[var(--er-text)]">{peer.deviceName}</span>
                        <span className="font-metric ml-1.5 text-[10px] text-[var(--er-text-3)]">
                          {peer.host}:{peer.port} · {peer.rttMs}ms
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void connectLanPeer(peer)}
                        className="shrink-0 rounded-md bg-[var(--er-accent-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--er-accent)]"
                      >
                        直连
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Tailscale Card */}
            <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text)]">
                    <Network className="h-3.5 w-3.5 text-[var(--er-online)]" />
                    <span>Tailscale WireGuard 专线 (100.x)</span>
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-[var(--er-text-3)]">
                    {tailscaleStatus?.running
                      ? `本机 ${tailscaleStatus.self?.ipv4 || '已连'} · ${tailscaleStatus.peers.filter((p) => p.online).length} 台在线`
                      : tailscaleStatus?.error
                        ? 'Tailscale 状态检测失败，请重新探测'
                        : tailscaleStatus?.installed === false
                          ? '未检测到本机 Tailscale 客户端'
                          : 'Tailnet 未运行'}
                  </div>
                </div>
                <Toggle
                  checked={settings.tailscaleSyncToList !== false}
                  onChange={(val) => updateSettings({ tailscaleSyncToList: val })}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--er-border)] pt-2">
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--er-text-2)]">
                  <input
                    type="checkbox"
                    checked={settings.tailscalePriorityMedia !== false}
                    onChange={(e) => updateSettings({ tailscalePriorityMedia: e.target.checked })}
                    className="h-3.5 w-3.5 accent-[var(--er-accent)]"
                  />
                  <span>优先 WireGuard 直连</span>
                </label>
                <button
                  type="button"
                  disabled={tailscaleLoading || !isElectronRuntime}
                  onClick={() => void refreshTailscaleStatus({ probePolaris: true })}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] hover:border-[var(--er-accent)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${tailscaleLoading ? 'animate-spin' : ''}`} />
                  <span>{tailscaleLoading ? '探测中...' : '重新探测'}</span>
                </button>
              </div>
              {tailscaleStatus?.running && tailscaleStatus.peers.filter((p) => p.online && p.wsUrl).length > 0 && (
                <div className="space-y-1 border-t border-[var(--er-border)] pt-2">
                  {tailscaleStatus.peers
                    .filter((p) => p.online && p.wsUrl)
                    .slice(0, 3)
                    .map((peer) => (
                      <div
                        key={peer.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-medium text-[var(--er-text)]">{peer.polarisName || peer.hostName}</span>
                          <span className="font-metric ml-1.5 text-[10px] text-[var(--er-text-3)]">
                            {peer.ipv4 || peer.dnsName}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void connectSmartPeer({
                              wsUrl: peer.wsUrl,
                              name: peer.polarisName || peer.hostName,
                            })
                          }
                          className="shrink-0 rounded-md bg-[var(--er-accent-tint)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--er-accent)]"
                        >
                          直连
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Layer B: Primary WAN Control-Plane Mode */}
        <div className="space-y-2.5 border-t border-[var(--er-border)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px] font-semibold tracking-wide text-[var(--er-text-3)]">
              B · 广域网主信令（控制面目录 · 直连局域网/Tailscale 不会覆盖此处）
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {MODE_OPTIONS.map((m) => {
              const selected = activeMode === m.id
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => switchNetworkMode(m.id)}
                  className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition ${
                    selected
                      ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] shadow-sm'
                      : 'border-[var(--er-border)] bg-[var(--er-bg)] hover:border-[var(--er-border-strong)] hover:bg-[var(--er-hover)]'
                  }`}
                >
                  <div className={`flex items-center gap-1.5 text-[12px] font-semibold ${selected ? 'text-[var(--er-accent)]' : 'text-[var(--er-text)]'}`}>
                    {m.icon}
                    <span>{m.title}</span>
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-[var(--er-text-3)]">{m.subtitle}</div>
                </button>
              )
            })}
          </div>

        {/* Mode 1: Cloud Hosted */}
        {activeMode === 'cloud' && (
          <div className="space-y-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] font-semibold text-[var(--er-text)]">云端骨干信令节点</span>
                {settings.account?.loggedIn ? (
                  <span className="rounded-full border border-[var(--er-online)]/25 bg-[var(--er-online-tint)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--er-online)]">
                    账号已自动鉴权
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      closeSettings()
                      window.dispatchEvent(new CustomEvent('polaris:open-account'))
                    }}
                    className="rounded-full border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--er-accent)] hover:opacity-85"
                  >
                    登录账号自动同步设备
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {window.easyRemoteNative?.discoverLanSignaling && (
                  <button
                    type="button"
                    disabled={discoveringLan || probingNodes}
                    onClick={async () => {
                      setDiscoveringLan(true)
                      try {
                        // LAN devices are dialed one by one (P5): this only refreshes the device list.
                        await discoverLanSignaling({ silent: false })
                      } finally {
                        setDiscoveringLan(false)
                      }
                    }}
                    className="rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] hover:border-[var(--er-accent)] disabled:opacity-55"
                  >
                    {discoveringLan ? '扫描中...' : '扫描局域网设备'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={probingNodes}
                  onClick={async () => {
                    const results = await runNodeProbe(undefined, undefined, true)
                    const best = results.find((r) => r.ok)
                    if (best) {
                      const nextTok =
                        best.kind !== 'lan' && typeof best.authToken === 'string' && best.authToken.trim()
                          ? best.authToken.trim()
                          : undefined
                      updateSettings({
                        cloudSignalingUrl: best.url,
                        signalingUrl: best.url,
                        activeBackboneNodeId: best.id,
                        ...(nextTok ? { signalingToken: nextTok } : {}),
                      })
                      pushToast('success', `已按最低延迟自动切换：${best.name} (${best.rttMs} ms)`)
                    } else {
                      pushToast('warning', '当前无可达节点，请检查网络连接')
                    }
                  }}
                  className="rounded-lg border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-accent)] disabled:opacity-55"
                >
                  按延迟自动切换
                </button>
                <button
                  type="button"
                  disabled={probingNodes}
                  onClick={() => void runNodeProbe()}
                  className="rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] disabled:opacity-55"
                >
                  {probingNodes ? '测速中...' : '全节点测速'}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2">
              <div>
                <div className="text-[12px] font-medium text-[var(--er-text)]">允许与局域网 / Tailscale 自动融合提速</div>
                <div className="text-[10.5px] text-[var(--er-text-3)]">
                  保留云端账号上线通知，但视频与键鼠流优先走局域网 9446 或 Tailscale 直连通道
                </div>
              </div>
              <Toggle
                checked={settings.cloudMeshOverlay !== false}
                onChange={(val) => updateSettings({ cloudMeshOverlay: val })}
              />
            </div>

            <div className="space-y-1.5">
              {(nodeProbeResults.length > 0 ? nodeProbeResults : settings.backboneNodes || []).map((n: any) => {
                const isActive = settings.signalingUrl === n.url
                return (
                  <div
                    key={n.id}
                    onClick={() => {
                      const nextTok =
                        n.kind !== 'lan' && typeof n.authToken === 'string' && n.authToken.trim()
                          ? n.authToken.trim()
                          : undefined
                      updateSettings({
                        cloudSignalingUrl: n.url,
                        signalingUrl: n.url,
                        activeBackboneNodeId: n.id,
                        ...(nextTok ? { signalingToken: nextTok } : {}),
                      })
                    }}
                    className={`flex cursor-pointer items-center justify-between rounded-xl border px-3 py-2 text-[12px] transition ${
                      isActive
                        ? 'border-[var(--er-accent)]/55 bg-[var(--er-accent-tint)]'
                        : 'border-[var(--er-border)] bg-[var(--er-surface)] hover:border-[var(--er-border-strong)]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-[var(--er-text)]">{n.name}</span>
                        <span className="rounded border border-[var(--er-border)] bg-[var(--er-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--er-text-2)]">
                          {n.kind === 'cloudflare' ? 'CF Edge' : n.kind === 'aliyun' ? '阿里云 ECS' : 'LAN'}
                        </span>
                      </div>
                      <div className="font-mono truncate text-[11px] text-[var(--er-text-3)]">{n.url}</div>
                    </div>
                    <span
                      className={`font-metric shrink-0 text-[11px] font-semibold ${
                        n.ok === false
                          ? n.error === 'HTTP 401'
                            ? 'text-[var(--er-warn)]'
                            : 'text-[var(--er-danger)]'
                          : n.rttMs
                            ? 'text-[var(--er-online)]'
                            : 'text-[var(--er-text-3)]'
                      }`}
                    >
                      {n.ok === false
                        ? n.error === 'HTTP 401'
                          ? `需登录 (${n.rttMs} ms)`
                          : '不可达'
                        : n.rttMs
                          ? `${n.rttMs} ms`
                          : isActive
                            ? '当前使用'
                            : '切换'}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* Mode 2: Tailscale Mesh (Primary WAN Notice) */}
        {activeMode === 'tailscale' && (
          <div className="rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3.5 text-[11.5px] text-[var(--er-text-2)]">
            当前已选「Tailscale 专线优先」作为主拓扑：上方 Layer A 会持续扫描 Tailnet 节点并汇入「全部设备」和「插件中心」，点击任意设备只建立独立 PeerChannel，不会覆盖全局地址。
          </div>
        )}

        {/* Mode 3: Zero-Server WAN Bridge Notice & Blind-WS */}
        {activeMode === 'zero-ca' && (
          <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[12px] font-semibold text-[var(--er-text)]">无中心账号 · 跨公网发现桥接</div>
                <div className="text-[10.5px] text-[var(--er-text-3)]">
                  选择离开同一局域网后，设备通过 Tailscale、Workers 盲盒信令还是仅限纯局域网互通。
                </div>
              </div>
              <div className="flex gap-1.5">
                {(
                  [
                    ['tailscale', 'Tailscale 异地直连'],
                    ['blind-ws', 'Workers 盲盒信令'],
                    ['none', '仅限纯局域网'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => updateSettings({ zeroServerWanBridge: val })}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      (settings.zeroServerWanBridge || 'tailscale') === val
                        ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                        : 'border-[var(--er-border)] bg-[var(--er-surface)] text-[var(--er-text-2)]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {(settings.zeroServerWanBridge || 'tailscale') === 'blind-ws' && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <input
                  value={blindUrlInput}
                  onChange={(e) => setBlindUrlInput(e.target.value)}
                  placeholder="wss://signal.example.com/ws"
                  className="font-metric min-w-0 flex-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11px] text-[var(--er-text)]"
                />
                <button
                  type="button"
                  disabled={!blindUrlInput.trim()}
                  onClick={async () => {
                    const clean = blindUrlInput.trim()
                    updateSettings({ zeroServerWanBridge: 'blind-ws', zeroServerBlindUrl: clean })
                    if (workspaceCa?.configured) {
                      await connectWorkspaceBlindSignaling(clean)
                    } else {
                      pushToast('success', '已保存盲盒信令地址（创建设备组后将自动隔离接入）')
                    }
                  }}
                  className="rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11px] font-semibold text-[var(--er-cta-text)] disabled:opacity-50"
                >
                  保存并接入盲盒信令
                </button>
              </div>
            )}
          </div>
        )}

        {/* Mode 4: Enterprise / Self-Hosted Private Node */}
        {activeMode === 'self-hosted' && (
          <div className="space-y-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3.5">
            <div>
              <div className="text-[12.5px] font-semibold text-[var(--er-text)]">企业 / 团队私有自建信令节点</div>
              <div className="text-[11px] text-[var(--er-text-3)]">
                填写公司内网或自部署的 WebSocket 信令地址与鉴权密钥（密钥在本机以硬件 UUID / DPAPI 加密存储，且独立于云端账号隔离保存）。
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <div className="mb-1 text-[11px] font-medium text-[var(--er-text-2)]">私有信令 WS 地址</div>
                <input
                  value={selfUrlInput}
                  onChange={(e) => {
                    const nextUrl = e.target.value
                    setSelfUrlInput(nextUrl)
                    updateSettings({ selfHostedSignalingUrl: nextUrl })
                  }}
                  placeholder="wss://signal.example.com/ws 或 ws://192.168.1.10:9446"
                  className="font-mono w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
              <div>
                <div className="mb-1 text-[11px] font-medium text-[var(--er-text-2)]">私有节点鉴权密钥 (可选)</div>
                <input
                  type="password"
                  value={selfTokInput}
                  onChange={(e) => {
                    const nextTok = e.target.value
                    setSelfTokInput(nextTok)
                    updateSettings({
                      selfHostedSignalingToken: nextTok,
                      ...(nextTok === '' ? { clearSelfHostedSignalingToken: true } : {}),
                    } as any)
                  }}
                  placeholder="私有节点 Auth Token"
                  className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={testingSelfHosted || !selfUrlInput.trim()}
                  onClick={async () => {
                    const cleanUrl = selfUrlInput.trim()
                    const cleanTok = selfTokInput.trim()
                    if (!/^wss?:\/\//i.test(cleanUrl)) {
                      pushToast('error', '请输入以 ws:// 或 wss:// 开头的信令地址')
                      return
                    }
                    setTestingSelfHosted(true)
                    const started = Date.now()
                    try {
                      const u = new URL(cleanUrl)
                      u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
                      const res = await apiRequest(
                        {
                          baseUrl: `${u.protocol}//${u.host}`,
                          signalingToken: cleanTok || undefined,
                        },
                        API_PATHS.HEALTH,
                        { method: 'GET', timeoutMs: 4500 }
                      )
                      const rttMs = Math.max(1, Date.now() - started)
                      switchNetworkMode('self-hosted', {
                        selfHostedSignalingUrl: cleanUrl,
                        selfHostedSignalingToken: cleanTok,
                        ...(cleanTok === '' ? ({ clearSelfHostedSignalingToken: true } as any) : {}),
                      })
                      if (res.ok) {
                        pushToast('success', `私有节点连通正常 (${rttMs} ms)，已应用并持久化`)
                      } else {
                        pushToast('warning', `配置已保存，但 /health 探测返回 ${res.status || '超时'}`)
                      }
                    } catch (err: any) {
                      pushToast('error', `节点地址无效：${err?.message || 'parse_failed'}`)
                    } finally {
                      setTestingSelfHosted(false)
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[11.5px] font-semibold text-[var(--er-cta-text)] disabled:opacity-55"
                >
                  <Globe className="h-3.5 w-3.5" />
                  <span>{testingSelfHosted ? '探测中...' : '测试并应用连接'}</span>
                </button>

                <button
                  type="button"
                  disabled={!selfUrlInput.trim()}
                  onClick={() => {
                    const bundle = JSON.stringify(
                      { networkMode: 'self-hosted', signalingUrl: selfUrlInput.trim() },
                      null,
                      2
                    )
                    navigator.clipboard?.writeText(bundle)
                    pushToast('success', '已复制团队连接配置（不含本地密钥）')
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)] disabled:opacity-50"
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制团队连接配置</span>
                </button>
              </div>

              {window.easyRemoteNative?.syncRelayToken && (
                <button
                  type="button"
                  onClick={async () => {
                    const res = await window.easyRemoteNative!.syncRelayToken!({ force: true })
                    if (res?.ok && res.token) {
                      setSelfTokInput(res.token)
                      updateSettings({
                        selfHostedSignalingToken: res.token,
                        ...(activeMode === 'self-hosted' ? { signalingToken: res.token } : {}),
                      })
                      pushToast('success', `已自动同步并加密保存密钥 (${res.source || 'sync'})`)
                    } else {
                      pushToast('info', res?.message || '未检测到本地免密配置')
                    }
                  }}
                  className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-text)] hover:border-[var(--er-accent)]"
                >
                  自动读取本机密钥
                </button>
              )}
            </div>
          </div>
        )}
        </div>

        {/* Always-available Layer C: Zero-Server Ed25519 Identity, 6-Digit Pairing & Bidirectional Trust */}
        <div className="space-y-3 border-t border-[var(--er-border)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[11px] font-semibold tracking-wide text-[var(--er-text-3)]">
              C · 零服务器身份与双向永久信任（跨网络通用 · 任何主模式下随时配对管理）
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ['pair', '6 位码配对'],
                  ['trusted', `已双向信任 (${trustedPeers.length})`],
                  ['ca', '个人根 CA 设备组'],
                ] as const
              ).map(([tid, label]) => (
                <button
                  key={tid}
                  type="button"
                  onClick={() => setTrustCenterTab(tid)}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                    trustCenterTab === tid
                      ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                      : 'border-[var(--er-border)] bg-[var(--er-bg)] text-[var(--er-text-2)] hover:text-[var(--er-text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {deviceIdentity && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[11px]">
              <span className="text-[var(--er-text-2)]">
                本机 Ed25519 指纹：<strong className="font-metric text-[var(--er-accent)]">{deviceIdentity.fingerprint}</strong>
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(deviceIdentity.publicKeyHex)
                    pushToast('success', '已复制本机 Ed25519 公钥')
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2 py-1 text-[11px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                >
                  <Copy className="h-3 w-3" />
                  复制公钥
                </button>
                {directEndpoints[0] && (
                  <button
                    type="button"
                    onClick={() => {
                      const ep = directEndpoints[0]
                      const uri = buildDirectConnectUri({
                        wsUrl: ep.wsUrl,
                        host: ep.host,
                        port: ep.port,
                        publicKeyHex: deviceIdentity.publicKeyHex,
                        fingerprint: deviceIdentity.fingerprint,
                      })
                      navigator.clipboard?.writeText(uri)
                      pushToast('success', `已复制直连地址（${ep.label}）`)
                    }}
                    className="rounded-lg border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] px-2 py-1 text-[11px] font-medium text-[var(--er-accent)]"
                  >
                    复制直连 URI
                  </button>
                )}
              </div>
            </div>
          )}

          {trustCenterTab === 'pair' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text)]">
                  <QrCode className="h-3.5 w-3.5 text-[var(--er-accent)]" />
                  <span>生成 6 位配对码 / 二维码</span>
                </div>
                <div className="text-[11px] text-[var(--er-text-3)]">
                  生成 5 分钟一次性配对码，对端认领后双方自动完成 Ed25519 互信入库。
                </div>
                <button
                  type="button"
                  disabled={creatingPair || !isElectronRuntime}
                  onClick={async () => {
                    setCreatingPair(true)
                    try {
                      const res = await createLanPairCode()
                      if (res.ok && res.code) {
                        setPairInfo(res)
                        pushToast('success', `配对码已就绪：${res.code}`)
                      } else {
                        pushToast('error', res.error || '生成配对码失败')
                      }
                    } finally {
                      setCreatingPair(false)
                    }
                  }}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3 py-2 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-55"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>{creatingPair ? '生成中...' : pairInfo?.code ? '刷新 6 位一次性配对码' : '生成 6 位配对码 & 二维码'}</span>
                </button>
                {pairInfo?.code && (
                  <div className="flex flex-col items-center gap-2 rounded-xl border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] p-3 text-center">
                    <div className="font-metric text-[18px] font-bold tracking-wider text-[var(--er-accent)]">
                      {pairInfo.code}
                    </div>
                    {pairInfo.pairUri && <PairQrSvg value={pairInfo.pairUri} size={118} />}
                  </div>
                )}
              </div>

              <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text)]">
                  <Wifi className="h-3.5 w-3.5 text-[var(--er-online)]" />
                  <span>输入对端配对码加入</span>
                </div>
                <div className="text-[11px] text-[var(--er-text-3)]">
                  粘贴对方 <span className="font-metric">PLRS-XXXX-XXXX</span> 或 <span className="font-metric">polaris-pair://</span> 链接，认领后自动出现在「全部设备」和「插件中心」。
                </div>
                <input
                  value={pairClaimInput}
                  onChange={(e) => setPairClaimInput(e.target.value)}
                  placeholder="PLRS-XXXX-XXXX 或 polaris-pair://..."
                  className="font-metric w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[11.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
                <button
                  type="button"
                  disabled={claimingPair || !pairClaimInput.trim()}
                  onClick={async () => {
                    setClaimingPair(true)
                    try {
                      const res = await claimLanPairCode({ input: pairClaimInput.trim() })
                      if (res.ok) setPairClaimInput('')
                      else pushToast('error', res.error || '配对失败，请确认设备处于同一局域网且配对码未过期')
                    } finally {
                      setClaimingPair(false)
                    }
                  }}
                  className="w-full rounded-xl border border-[var(--er-accent)]/40 bg-[var(--er-accent-tint)] px-3 py-2 text-[12px] font-semibold text-[var(--er-accent)] hover:opacity-90 disabled:opacity-50"
                >
                  {claimingPair ? '正在握手并入库...' : '一键配对加入'}
                </button>
              </div>
            </div>
          )}

          {trustCenterTab === 'trusted' && (
            <div className="space-y-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3">
              {trustedPeers.length === 0 ? (
                <div className="py-3 text-center text-[11.5px] text-[var(--er-text-3)]">
                  暂无永久信任设备。在隔空确认弹窗点击「接受并永久信任」，或用 6 位配对码即可双向入库。
                </div>
              ) : (
                trustedPeers.map((peer) => (
                  <div
                    key={peer.publicKeyHex}
                    className="flex items-center justify-between gap-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[11.5px]"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-[var(--er-text)]">{peer.name}</div>
                      <div className="font-metric truncate text-[10.5px] text-[var(--er-text-3)]">
                        {TRUST_SOURCE_LABEL[peer.source] || '手动'}
                        {peer.alg === 'p256' ? ` · ${receiverProtectionLabel(peer.runtime, peer.keyProtection)}` : ''} · {peer.fingerprint}
                      </div>
                    </div>
                    {peer.alg === 'p256' && peer.runtime === 'tv' ? (
                      <select
                        value={peer.controlGrant?.mode || 'none'}
                        onChange={(e) => {
                          const v = e.target.value
                          if (v === 'control' && !window.confirm(`允许电视「${peer.name}」用键盘鼠标控制本机？\n之后它连上就能直接操作，不再询问。`)) return
                          void setTvControlGrant(peer.publicKeyHex, v === 'control' || v === 'view' ? v : null)
                        }}
                        title="这台电视能否远控本机（副屏不受影响）"
                        className="shrink-0 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-1.5 py-1 text-[11px] text-[var(--er-text)]"
                      >
                        <option value="none">仅副屏</option>
                        <option value="view">副屏 + 可观看本机</option>
                        <option value="control">副屏 + 可控制本机</option>
                      </select>
                    ) : peer.permission === 'second-screen' ? (
                      <span className="shrink-0 rounded-lg bg-[var(--er-subtle)] px-2 py-1 text-[11px] text-[var(--er-text-2)]">仅副屏</span>
                    ) : (
                      <select
                        value={peer.permission === 'view' ? 'view' : 'full'}
                        onChange={(e) => void setTrustedPeerPermission(peer.publicKeyHex, e.target.value === 'view' ? 'view' : 'full')}
                        title="该设备连接本机时能做什么"
                        className="shrink-0 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-1.5 py-1 text-[11px] text-[var(--er-text)]"
                      >
                        <option value="full">完全控制</option>
                        <option value="view">仅观看</option>
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={() => void revokeTrustedPeer(peer.publicKeyHex)}
                      className="shrink-0 rounded-lg border border-[var(--er-danger)]/35 px-2.5 py-1 text-[11px] font-medium text-[var(--er-danger)] hover:bg-[var(--er-danger-tint)]"
                    >
                      撤销信任
                    </button>
                  </div>
                ))
              )}
              {knownPeerEndpoints.length > 0 && (
                <div className="space-y-1.5 border-t border-[var(--er-border)] pt-2">
                  <div className="text-[11px] font-semibold text-[var(--er-text-2)]">
                    已记忆直连端点（{knownPeerEndpoints.length}）
                  </div>
                  {knownPeerEndpoints.slice(0, 6).map((rec) => (
                    <div
                      key={rec.publicKeyHex}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[11.5px]"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--er-text)]">{rec.name}</div>
                        <div className="font-metric truncate text-[10px] text-[var(--er-text-3)]">
                          {rec.endpoints[0]?.wsUrl} · {rec.fingerprint}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void connectSmartPeer({
                            publicKeyHex: rec.publicKeyHex,
                            directEndpoints: rec.endpoints,
                            name: rec.name,
                          })
                        }
                        className="shrink-0 rounded-lg bg-[var(--er-accent-tint)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-accent)]"
                      >
                        智能直连
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {trustCenterTab === 'ca' && (
            <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3">
              {!workspaceCa?.configured ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={wsNameInput}
                    onChange={(e) => setWsNameInput(e.target.value)}
                    placeholder="设备组名称（例如：我的 Studio 私有网）"
                    className="min-w-0 flex-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                  />
                  <button
                    type="button"
                    disabled={creatingWs || !isElectronRuntime}
                    onClick={async () => {
                      setCreatingWs(true)
                      try {
                        const res = await createWorkspaceCa(wsNameInput)
                        if (!res.ok) pushToast('error', res.error || '创建设备组失败')
                      } finally {
                        setCreatingWs(false)
                      }
                    }}
                    className="rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] disabled:opacity-55"
                  >
                    {creatingWs ? '生成中...' : '创建我的设备组 (根 CA)'}
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--er-online)]/30 bg-[var(--er-online-tint)] px-3 py-2 text-[11.5px]">
                  <span className="font-semibold text-[var(--er-text)]">
                    {workspaceCa.workspaceName} ({workspaceCa.workspaceId})
                  </span>
                  <span className="font-metric text-[10.5px] font-semibold text-[var(--er-online)]">
                    {workspaceCa.isAdmin ? '根 CA 主设备' : '已入网成员'} · CRL v{workspaceCa.crl?.payload?.rev ?? 0} · {workspaceCa.rootFingerprint}
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                <input
                  value={importBundleInput}
                  onChange={(e) => setImportBundleInput(e.target.value)}
                  placeholder="粘贴 polaris-cert://... 离线证书加入已有设备组"
                  className="font-metric min-w-0 flex-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[11px] text-[var(--er-text)]"
                />
                <button
                  type="button"
                  disabled={importingCert || !importBundleInput.trim()}
                  onClick={async () => {
                    setImportingCert(true)
                    try {
                      const res = await importWorkspaceCert(importBundleInput.trim())
                      if (res.ok) setImportBundleInput('')
                      else pushToast('error', res.error || '导入证书失败')
                    } finally {
                      setImportingCert(false)
                    }
                  }}
                  className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-3 py-1.5 text-[11px] font-medium text-[var(--er-text)] disabled:opacity-50"
                >
                  {importingCert ? '导入中...' : '导入设备证书'}
                </button>
              </div>

              {workspaceCa?.configured && workspaceCa?.isAdmin && (
                <div className="space-y-2 border-t border-[var(--er-border)] pt-2">
                  <button
                    type="button"
                    onClick={() => setShowLegacyCertFlow((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
                  >
                    {showLegacyCertFlow ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <span>高级：离线签发 / 吊销设备证书</span>
                  </button>

                  {showLegacyCertFlow && (
                    <div className="space-y-2.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] p-3 text-[11px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          value={issuePubInput}
                          onChange={(e) => setIssuePubInput(e.target.value)}
                          placeholder="目标设备 Ed25519 公钥（hex）"
                          className="font-metric min-w-0 flex-[2] rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[11px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                        />
                        <input
                          value={issueNameInput}
                          onChange={(e) => setIssueNameInput(e.target.value)}
                          placeholder="设备备注名（可选）"
                          className="min-w-0 flex-1 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[11px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                        />
                        <button
                          type="button"
                          disabled={issuingCert || !issuePubInput.trim()}
                          onClick={async () => {
                            setIssuingCert(true)
                            try {
                              const res = await issueWorkspaceCert({
                                devicePublicKeyHex: issuePubInput.trim(),
                                deviceName: issueNameInput.trim() || undefined,
                              })
                              if (res.ok && res.inviteBundle) {
                                setIssuedBundle(res.inviteBundle)
                                pushToast('success', '已签发离线设备证书')
                              } else {
                                pushToast('error', res.error || '签发设备证书失败')
                              }
                            } finally {
                              setIssuingCert(false)
                            }
                          }}
                          className="rounded-lg bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11px] font-semibold text-[var(--er-cta-text)] disabled:opacity-50"
                        >
                          {issuingCert ? '签发中...' : '签发证书'}
                        </button>
                      </div>

                      {issuedBundle && (
                        <div className="flex items-center gap-2 rounded-lg border border-[var(--er-accent)]/35 bg-[var(--er-accent-tint)] px-2.5 py-2">
                          <input
                            readOnly
                            value={issuedBundle}
                            className="font-metric min-w-0 flex-1 bg-transparent text-[10.5px] text-[var(--er-text)] outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard?.writeText(issuedBundle)
                              pushToast('success', '已复制设备证书')
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--er-border)] bg-[var(--er-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                          >
                            <Copy className="h-3 w-3" />
                            <span>复制</span>
                          </button>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--er-border)] pt-2">
                        <input
                          value={revokePubInput}
                          onChange={(e) => setRevokePubInput(e.target.value)}
                          placeholder="待吊销设备的 Ed25519 公钥（hex）"
                          className="font-metric min-w-0 flex-1 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[11px] text-[var(--er-text)] outline-none focus:border-[var(--er-danger)]"
                        />
                        <button
                          type="button"
                          disabled={!revokePubInput.trim()}
                          onClick={async () => {
                            const res = await revokeWorkspaceDevice(revokePubInput.trim())
                            if (res.ok) {
                              setRevokePubInput('')
                            } else {
                              pushToast('error', res.error || '吊销设备失败')
                            }
                          }}
                          className="rounded-lg border border-[var(--er-danger)]/35 px-3 py-1.5 text-[11px] font-medium text-[var(--er-danger)] hover:bg-[var(--er-danger-tint)] disabled:opacity-50"
                        >
                          吊销设备证书
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Card 3: Collapsible Transport Policy & Advanced Tuning Drawer (Collapsed by default) */}
      <div className="overflow-hidden rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)]">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-[var(--er-hover)]/45"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Sliders className="h-4 w-4 text-[var(--er-text-2)]" />
            <span className="font-semibold text-[var(--er-text)]">传输策略与高级网络调优</span>
            <span className="rounded-full bg-[var(--er-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--er-text-2)]">
              STUN {stunOkCount} 路可用 · 自定义 TURN {enabledTurnCount} 路 · 代理 {settings.proxyMode === 'none' ? '直连' : settings.proxyMode}
            </span>
          </div>
          {advancedOpen ? (
            <ChevronDown className="h-4 w-4 text-[var(--er-text-3)]" />
          ) : (
            <ChevronRight className="h-4 w-4 text-[var(--er-text-3)]" />
          )}
        </button>

        {advancedOpen && (
          <div className="space-y-4 border-t border-[var(--er-border)] p-4">
            <div className="flex flex-wrap gap-1.5 border-b border-[var(--er-border)] pb-3">
              {(
                [
                  ['stun', 'STUN 打洞池'],
                  ['turn', '第三方 TURN 池'],
                  ['proxy', '代理与本机 LAN 监听'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setAdvancedTab(id)}
                  className={`rounded-xl px-3 py-1.5 text-[11.5px] font-semibold transition ${
                    advancedTab === id
                      ? 'bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                      : 'bg-[var(--er-bg)] text-[var(--er-text-2)] hover:text-[var(--er-text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {advancedTab === 'stun' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[var(--er-text)]">P2P 打洞 STUN 延迟池（零中继流量 · 自动选用前 4 路）</div>
                    <div className="text-[11px] text-[var(--er-text-3)]">
                      默认每 5 分钟及启动时并发探测国内与全球 STUN，自动优先最快节点建立免费 P2P
                    </div>
                  </div>
                  {window.easyRemoteNative?.probeStunServers && (
                    <button
                      type="button"
                      disabled={probingStun}
                      onClick={async () => {
                        setProbingStun(true)
                        try {
                          await probeAndSelectBestStun(false)
                        } finally {
                          setProbingStun(false)
                        }
                      }}
                      className="shrink-0 rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] disabled:opacity-60"
                    >
                      {probingStun ? '探测中...' : 'STUN 测速并自动选用'}
                    </button>
                  )}
                </div>

                {stunProbeResults.length > 0 ? (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {stunProbeResults.map((s: any) => (
                      <div
                        key={s.id || s.url}
                        className={`flex items-center justify-between rounded-xl border px-3 py-2 text-[11px] ${
                          s.selected
                            ? 'border-[var(--er-online)]/40 bg-[var(--er-online-tint)]'
                            : 'border-[var(--er-border)] bg-[var(--er-bg)]'
                        }`}
                      >
                        <div className="min-w-0 pr-2">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-semibold text-[var(--er-text)]">{s.name}</span>
                            <span className="rounded border border-[var(--er-border)] bg-[var(--er-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--er-text-2)]">
                              {s.region === 'CN' ? '国内' : '全球'}
                            </span>
                            {s.selected && (
                              <span className="rounded border border-[var(--er-online)]/25 bg-[var(--er-online-tint)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--er-online)]">
                                自动选用
                              </span>
                            )}
                          </div>
                          <div className="font-mono truncate text-[10px] text-[var(--er-text-3)]">{s.url}</div>
                        </div>
                        <span
                          className={`font-metric shrink-0 font-semibold ${
                            s.ok ? 'text-[var(--er-online)]' : 'text-[var(--er-danger)]'
                          }`}
                        >
                          {s.ok ? `${s.rttMs} ms` : '超时'}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-[var(--er-border)] px-3 py-3 text-center text-[11px] text-[var(--er-text-3)]">
                    点击右上角「STUN 测速并自动选用」探测可用 P2P 打洞节点。
                  </div>
                )}
              </div>
            )}

            {advancedTab === 'turn' && (
              <div className="space-y-3">
                <div className="space-y-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-[var(--er-text)]">P2P 失败时走 TURN 中继</div>
                      <div className="mt-0.5 text-[11px] text-[var(--er-text-3)]">
                        直连优先；打洞失败时经云端 TURN 中转画面，凭证只向账号云端申请。
                      </div>
                    </div>
                    <Toggle
                      checked={settings.turnRelayEnabled !== false}
                      onChange={(val) => updateSettings({ turnRelayEnabled: val })}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div>
                      <div className="font-semibold text-[var(--er-text)]">TUN 代理 / 零 UDP 模式</div>
                      <div className="mt-0.5 text-[11px] text-[var(--er-text-3)]">
                        本机检测：
                        {udpDetect
                          ? udpDetect.detected === 'zero-udp'
                            ? `发现 TUN 代理${udpDetect.iface ? `（${udpDetect.iface}）` : ''}，不向公网发 UDP`
                            : udpDetect.detected === 'normal'
                              ? '未发现 TUN 代理'
                              : '无法确定，仅局域网会话按零 UDP 处理'
                          : '检测中…'}
                      </div>
                    </div>
                    <div className="flex gap-1.5">
                      {(
                        [
                          ['auto', '自动检测'],
                          ['normal', '正常'],
                          ['zero-udp', '零 UDP'],
                        ] as const
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => updateSettings({ udpPolicyOverride: val })}
                          className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                            (settings.udpPolicyOverride || 'auto') === val
                              ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                              : 'border-[var(--er-border)] bg-[var(--er-surface)] text-[var(--er-text-2)]'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[var(--er-text)]">第三方免费中继池（自定义 TURN / STUN）</div>
                    <div className="mt-0.5 text-[11px] text-[var(--er-text-3)]">
                      支持 Cloudflare Realtime TURN、Metered、OpenRelay 或自建 Coturn；凭证仅加密保存在本机。
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[11px] text-[var(--er-text-2)]">优先使用自定义中继</span>
                    <Toggle
                      checked={settings.preferCustomRelayFirst !== false}
                      onChange={(val) => updateSettings({ preferCustomRelayFirst: val })}
                    />
                  </div>
                </div>

                {(settings.customRelayServers || []).length > 0 && (
                  <div className="space-y-1.5">
                    {(settings.customRelayServers || []).map((item) => {
                      const probe = relayTestResults[item.id]
                      const hasTurn = item.urls.some((u) => /^turns?:/i.test(u))
                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[11.5px]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-[var(--er-text)]">{item.name}</span>
                              <span className="rounded border border-[var(--er-border)] bg-[var(--er-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--er-text-2)]">
                                {hasTurn ? 'TURN' : 'STUN'}
                              </span>
                              {Boolean(item.credential) && (
                                <span className="rounded border border-[var(--er-online)]/25 bg-[var(--er-online-tint)] px-1.5 py-0.5 text-[10px] text-[var(--er-online)]">
                                  含加密凭证
                                </span>
                              )}
                              {probe && (
                                <span
                                  className={`font-metric rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                    probe.ok
                                      ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                                      : 'bg-[var(--er-danger)]/10 text-[var(--er-danger)]'
                                  }`}
                                >
                                  {probe.ok ? `${probe.kind || '可用'} ${probe.rttMs} ms` : probe.error}
                                </span>
                              )}
                            </div>
                            <div className="font-mono mt-0.5 truncate text-[10.5px] text-[var(--er-text-3)]">
                              {item.urls.join(', ')}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={testingRelayId === item.id}
                              onClick={() => void testSingleCustomRelay(item)}
                              className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 py-1 text-[10.5px] font-medium text-[var(--er-text)] hover:border-[var(--er-accent)] disabled:opacity-60"
                            >
                              {testingRelayId === item.id ? '测速中...' : '测连通'}
                            </button>
                            <Toggle
                              checked={item.enabled !== false}
                              onChange={(val) => {
                                const next = (settings.customRelayServers || []).map((r) =>
                                  r.id === item.id ? { ...r, enabled: val } : r
                                )
                                updateSettings({ customRelayServers: next })
                              }}
                            />
                            <button
                              type="button"
                              title="删除中继节点"
                              onClick={() => {
                                const next = (settings.customRelayServers || []).filter((r) => r.id !== item.id)
                                updateSettings({ customRelayServers: next })
                              }}
                              className="rounded-lg p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                <div className="space-y-2 rounded-xl border border-dashed border-[var(--er-border)] bg-[var(--er-bg)] p-3">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      value={customRelayName}
                      onChange={(e) => setCustomRelayName(e.target.value)}
                      placeholder="节点名称（如：Cloudflare TURN）"
                      className="rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                    />
                    <input
                      value={customRelayUrls}
                      onChange={(e) => setCustomRelayUrls(e.target.value)}
                      placeholder="turn:host:3478, turns:host:443（逗号分隔）"
                      className="font-mono rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                    />
                    <input
                      value={customRelayUser}
                      onChange={(e) => setCustomRelayUser(e.target.value)}
                      placeholder="Username（可选）"
                      className="font-mono rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                    />
                    <input
                      type="password"
                      value={customRelayCred}
                      onChange={(e) => setCustomRelayCred(e.target.value)}
                      placeholder="Credential 密钥（可选，本机加密）"
                      className="rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => setShowJsonImport((v) => !v)}
                      className="text-[11px] font-medium text-[var(--er-accent)] hover:underline"
                    >
                      {showJsonImport ? '收起 JSON 批量导入' : '粘贴 iceServers JSON 一键导入'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const item = normalizeCustomRelayItem(
                          {
                            name: customRelayName,
                            urls: customRelayUrls,
                            username: customRelayUser,
                            credential: customRelayCred,
                            enabled: true,
                          },
                          (settings.customRelayServers || []).length
                        )
                        if (!item) {
                          pushToast('error', '请输入有效的 stun: 或 turn:/turns: 地址')
                          return
                        }
                        updateSettings({
                          customRelayServers: [...(settings.customRelayServers || []), item],
                        })
                        setCustomRelayName('')
                        setCustomRelayUrls('')
                        setCustomRelayUser('')
                        setCustomRelayCred('')
                        pushToast('success', `已添加自定义中继：${item.name}`)
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--er-cta-bg)] px-3 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>添加节点</span>
                    </button>
                  </div>

                  {showJsonImport && (
                    <div className="space-y-2 pt-1">
                      <textarea
                        rows={3}
                        value={customRelayJsonInput}
                        onChange={(e) => setCustomRelayJsonInput(e.target.value)}
                        placeholder={'粘贴 iceServers JSON，例如：{"iceServers":[{"urls":"turn:...","username":"...","credential":"..."}]}'}
                        className="font-mono w-full rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] p-2 text-[11px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            const parsed = parseCustomRelayImportJson(customRelayJsonInput)
                            if (!parsed.ok) {
                              pushToast('error', parsed.error || 'JSON 解析失败')
                              return
                            }
                            updateSettings({
                              customRelayServers: [...(settings.customRelayServers || []), ...parsed.items],
                            })
                            setCustomRelayJsonInput('')
                            setShowJsonImport(false)
                            pushToast('success', `已导入 ${parsed.items.length} 个第三方中继配置`)
                          }}
                          className="rounded-lg border border-[var(--er-accent)]/40 bg-[var(--er-accent-tint)] px-3 py-1 text-[11px] font-semibold text-[var(--er-accent)] hover:opacity-90"
                        >
                          解析导入
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {advancedTab === 'proxy' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3.5 py-2.5">
                  <div>
                    <div className="font-semibold text-[var(--er-text)]">允许同局域网隔空发现本机 (Stealth 模式切换)</div>
                    <div className="text-[11px] text-[var(--er-text-3)]">
                      {lanHostStatus?.running
                        ? `当前局域网监听地址：ws://${lanIps[0] || lanHostStatus.lanIps?.[0] || '127.0.0.1'}:${lanHostStatus.port} (UDP ${lanHostStatus.discoveryPort})`
                        : '内嵌局域网直连监听尚未启动'}
                    </div>
                  </div>
                  <Toggle
                    checked={settings.allowLanDiscovery !== false}
                    onChange={(val) => void setLanDiscoverable(val)}
                  />
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-medium text-[var(--er-text)]">网络代理设置</span>
                    {window.easyRemoteNative?.detectSystemProxy && (
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await window.easyRemoteNative!.detectSystemProxy()
                          const sp = res?.systemProxy
                          if (sp?.enabled) {
                            const h = sp.httpsHost || sp.httpHost || sp.socksHost
                            const p = sp.httpsPort || sp.httpPort || sp.socksPort
                            setProxyProbeMsg(`检测到系统代理: ${h}:${p}`)
                            pushToast('success', `系统代理：${h}:${p}`)
                          } else {
                            setProxyProbeMsg('当前未检测到启用的系统代理')
                            pushToast('info', '当前未启用系统代理')
                          }
                        }}
                        className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                      >
                        检测系统代理
                      </button>
                    )}
                  </div>
                  {proxyProbeMsg && (
                    <div className="mb-2 rounded-lg border border-[var(--er-accent)]/30 bg-[var(--er-accent-tint)] px-3 py-1.5 text-[11px] text-[var(--er-accent)]">
                      {proxyProbeMsg}
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ['none', '不启用代理'],
                        ['system', '使用系统代理'],
                        ['manual', '手动设置'],
                      ] as ['none' | 'system' | 'manual', string][]
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => {
                          if (mode === 'none' && settings.proxyMode !== 'none') {
                            onRequestDisableProxy()
                          } else {
                            updateSettings({ proxyMode: mode })
                          }
                        }}
                        className={`rounded-xl border py-2 text-[12px] font-medium ${
                          settings.proxyMode === mode
                            ? 'border-[var(--er-accent)]/55 bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                            : 'border-[var(--er-border)] bg-[var(--er-bg)] text-[var(--er-text-2)] hover:border-[var(--er-border-strong)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {settings.proxyMode === 'manual' && (
                  <div className="space-y-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3.5">
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        value={settings.proxyHost}
                        onChange={(e) => updateSettings({ proxyHost: e.target.value })}
                        placeholder="请输入 IP 或域名"
                        className="col-span-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)]"
                      />
                      <input
                        value={settings.proxyPort}
                        onChange={(e) => updateSettings({ proxyPort: e.target.value })}
                        placeholder="端口"
                        className="font-metric rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)]"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        value={settings.proxyUsername}
                        onChange={(e) => updateSettings({ proxyUsername: e.target.value })}
                        placeholder="用户名（可选）"
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)]"
                      />
                      <input
                        type="password"
                        value={settings.proxyPassword}
                        onChange={(e) => updateSettings({ proxyPassword: e.target.value })}
                        placeholder="密码（可选）"
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)]"
                      />
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={async () => {
                          if (!window.easyRemoteNative?.testProxy) {
                            pushToast('info', '请在 Electron 客户端中使用代理测速')
                            return
                          }
                          const res = await window.easyRemoteNative.testProxy({
                            host: settings.proxyHost,
                            port: settings.proxyPort,
                          })
                          setProxyProbeMsg(`${res.message} (${res.latencyMs}ms)`)
                          pushToast(res.ok ? 'success' : 'error', res.message)
                        }}
                        className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-3 py-1.5 text-[11px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                      >
                        测试代理连通性
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          if (window.easyRemoteNative?.applyProxy) {
                            await window.easyRemoteNative.applyProxy(settings)
                            pushToast('success', '代理配置已实时生效并加密保存')
                          }
                        }}
                        className="rounded-lg bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                      >
                        应用代理
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
