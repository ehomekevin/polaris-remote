import React, { useMemo, useState } from 'react'
import {
  Check,
  EyeOff,
  Laptop,
  Monitor,
  Radar,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { LanDiscoveredPeer } from '../../types/remote'
import { computeVisualVerifyCode } from '../../../shared/directConnect.mjs'

type BubbleAnimState = 'idle' | 'waiting' | 'transferring' | 'connected'

const RING_CIRC = 2 * Math.PI * 34

const ORBIT_SLOTS: Array<{ x: number; y: number }> = [
  { x: 24, y: 31 },
  { x: 76, y: 31 },
  { x: 22, y: 72 },
  { x: 78, y: 72 },
  { x: 50, y: 17 },
  { x: 14, y: 51 },
  { x: 86, y: 51 },
  { x: 50, y: 84 },
]

export const AirDropLanRadar: React.FC<{ onClose?: () => void }> = ({ onClose }) => {
  const {
    lanHostStatus,
    lanPeers,
    lanScanning,
    scanLanPeers,
    setLanDiscoverable,
    connectLanPeer,
    deviceIdentity,
    trustedPeers,
    workspaceCa,
    settings,
    clientId,
    openSettings,
  } = useApp()

  const [nodeStates, setNodeStates] = useState<
    Record<string, { phase: BubbleAnimState; progress: number; verifyCode?: string }>
  >({})

  const allowDiscovery = settings.allowLanDiscovery !== false
  const localFpOrKey = deviceIdentity?.fingerprint || deviceIdentity?.publicKeyHex || clientId
  const localAcc = settings.account?.loggedIn ? settings.account.accountId : ''
  const localWs = workspaceCa?.configured ? workspaceCa.workspaceId : ''

  const trustedKeySet = useMemo(
    () => new Set(trustedPeers.map((t) => t.publicKeyHex.toLowerCase())),
    [trustedPeers]
  )

  const decoratedPeers = useMemo(() => {
    return lanPeers.slice(0, ORBIT_SLOTS.length).map((peer, idx) => {
      const pk = String(peer.publicKeyHex || '').toLowerCase()
      const sameAccount = Boolean(peer.sameAccountMatch || (localAcc && peer.accountId && peer.accountId === localAcc))
      const sameWs = Boolean(localWs && peer.workspaceId && peer.workspaceId === localWs)
      const isTrusted = Boolean(sameAccount || sameWs || (pk && trustedKeySet.has(pk)))
      const verifyCode = computeVisualVerifyCode(localFpOrKey, peer.fingerprint || pk || peer.host)
      const slot = ORBIT_SLOTS[idx % ORBIT_SLOTS.length]
      return {
        peer,
        isTrusted,
        sameAccount,
        sameWs,
        verifyCode,
        slot,
      }
    })
  }, [lanPeers, localAcc, localFpOrKey, localWs, trustedKeySet])

  const handleClickPeer = async (
    peer: LanDiscoveredPeer,
    isTrusted: boolean,
    verifyCode: string
  ) => {
    const cur = nodeStates[peer.id]?.phase
    if (cur === 'waiting' || cur === 'transferring') return

    if (isTrusted) {
      setNodeStates((prev) => ({
        ...prev,
        [peer.id]: { phase: 'transferring', progress: 12, verifyCode },
      }))
      window.setTimeout(() => {
        setNodeStates((prev) => ({
          ...prev,
          [peer.id]: { phase: 'transferring', progress: 100, verifyCode },
        }))
      }, 40)
      const ok = await connectLanPeer(peer)
      setNodeStates((prev) => ({
        ...prev,
        [peer.id]: { phase: ok ? 'connected' : 'idle', progress: ok ? 100 : 0, verifyCode },
      }))
      window.setTimeout(() => {
        setNodeStates((prev) => ({
          ...prev,
          [peer.id]: { phase: 'idle', progress: 0 },
        }))
      }, 2400)
      return
    }

    // Untrusted newly discovered peer: AirDrop spinning wait arc + 4-digit visual verification code
    setNodeStates((prev) => ({
      ...prev,
      [peer.id]: { phase: 'waiting', progress: 0, verifyCode },
    }))
    const ok = await connectLanPeer(peer)
    setNodeStates((prev) => ({
      ...prev,
      [peer.id]: { phase: ok ? 'connected' : 'idle', progress: ok ? 100 : 0, verifyCode },
    }))
    window.setTimeout(() => {
      setNodeStates((prev) => ({
        ...prev,
        [peer.id]: { phase: 'idle', progress: 0 },
      }))
    }, 2600)
  }

  const renderOsGlyph = (os: LanDiscoveredPeer['os']) => {
    if (os === 'linux') return <Terminal className="h-5 w-5" />
    if (os === 'windows') return <Monitor className="h-5 w-5" />
    return <Laptop className="h-5 w-5" />
  }

  return (
    <div className="mb-3 overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] shadow-[var(--er-card-shadow)]">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--er-border)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Radar className="h-4 w-4 text-[var(--er-accent)]" />
            <span className="text-[13px] font-semibold text-[var(--er-text)]">
              局域网隔空发现雷达（免账号开箱直连）
            </span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                allowDiscovery
                  ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                  : 'bg-[var(--er-warn-tint)] text-[var(--er-warn)]'
              }`}
            >
              {allowDiscovery ? 'UDP 9447 可被发现' : '隐身模式'}
            </span>
          </div>
          <div className="font-metric mt-0.5 truncate text-[11px] text-[var(--er-text-3)]">
            {lanHostStatus?.running
              ? `本机监听：${lanHostStatus.lanIps?.[0] || '127.0.0.1'}:${lanHostStatus.port} · 已过滤 awdl0/llw0 不干扰通用控制`
              : '正在初始化本机局域网直连服务...'}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void setLanDiscoverable(!allowDiscovery)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
          >
            {allowDiscovery ? (
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--er-online)]" />
            ) : (
              <EyeOff className="h-3.5 w-3.5 text-[var(--er-warn)]" />
            )}
            <span>{allowDiscovery ? '允许被发现' : '已隐身'}</span>
          </button>

          <button
            type="button"
            onClick={() => openSettings('network')}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span>组网设置</span>
          </button>

          <button
            type="button"
            disabled={lanScanning}
            onClick={() => void scanLanPeers({ silent: false })}
            className="inline-flex items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--er-cta-text)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${lanScanning ? 'animate-spin' : ''}`} />
            <span>{lanScanning ? '扫频中...' : '重新扫描'}</span>
          </button>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--er-text-2)] hover:text-[var(--er-text)]"
            >
              收起
            </button>
          )}
        </div>
      </div>

      {/* Concentric Apple AirDrop Radar Stage */}
      <div className="er-airdrop-stage">
        <div className="er-airdrop-ring-static" style={{ width: 176, height: 176 }} />
        <div className="er-airdrop-ring-static" style={{ width: 316, height: 316 }} />
        <div className="er-airdrop-ring-static hidden sm:block" style={{ width: 468, height: 468 }} />

        <div className={`er-airdrop-ripple ${!allowDiscovery ? 'paused' : ''}`} />
        <div
          className={`er-airdrop-ripple ${!allowDiscovery ? 'paused' : ''}`}
          style={{ animationDelay: '1.1s' }}
        />
        <div
          className={`er-airdrop-ripple ${!allowDiscovery ? 'paused' : ''}`}
          style={{ animationDelay: '2.2s' }}
        />

        {/* Center Local Host Avatar */}
        <div className="pointer-events-none absolute left-1/2 top-1/2 z-[5] flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1.5">
          <div className="flex h-14 w-14 items-center justify-center rounded-full border-2 border-[var(--er-accent)] bg-[var(--er-surface)] text-[var(--er-accent)] shadow-md">
            <Monitor className="h-6 w-6" />
          </div>
          <span className="rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--er-text)] shadow-sm">
            {allowDiscovery ? `本机 · ${lanHostStatus?.deviceName || 'Polaris'}` : '本机（隐身中）'}
          </span>
        </div>

        {/* Discovered LAN Peer Bubbles */}
        {decoratedPeers.map(({ peer, isTrusted, verifyCode, slot }) => {
          const anim = nodeStates[peer.id] || { phase: 'idle', progress: 0 }
          const offset = RING_CIRC * (1 - anim.progress / 100)
          return (
            <button
              key={peer.id}
              type="button"
              onClick={() => void handleClickPeer(peer, isTrusted, verifyCode)}
              style={{ left: `${slot.x}%`, top: `${slot.y}%` }}
              className="er-airdrop-node flex flex-col items-center gap-1 text-center"
            >
              <div className="relative flex h-[72px] w-[72px] items-center justify-center">
                {anim.phase === 'connected' && <div className="er-airdrop-burst" />}
                <svg className="absolute inset-0 h-[72px] w-[72px] -rotate-90" viewBox="0 0 74 74">
                  <circle
                    cx="37"
                    cy="37"
                    r="34"
                    fill="none"
                    stroke={
                      anim.phase === 'connected'
                        ? 'var(--er-online)'
                        : isTrusted
                          ? 'color-mix(in srgb, var(--er-online) 38%, transparent)'
                          : 'var(--er-border-strong)'
                    }
                    strokeWidth={anim.phase === 'idle' ? 2 : 3}
                  />
                  {anim.phase === 'waiting' && (
                    <circle
                      cx="37"
                      cy="37"
                      r="34"
                      fill="none"
                      stroke="var(--er-accent)"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeDasharray={`56 ${RING_CIRC}`}
                      className="er-airdrop-ring-spin"
                    />
                  )}
                  {anim.phase === 'transferring' && (
                    <circle
                      cx="37"
                      cy="37"
                      r="34"
                      fill="none"
                      stroke="var(--er-accent)"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRC}
                      strokeDashoffset={offset}
                      style={{ transition: 'stroke-dashoffset 0.65s cubic-bezier(0.22, 1, 0.36, 1)' }}
                    />
                  )}
                </svg>

                <div
                  className={`flex h-[56px] w-[56px] items-center justify-center rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] shadow-md ${
                    isTrusted ? 'text-[var(--er-accent)]' : 'text-[var(--er-text)]'
                  }`}
                >
                  {renderOsGlyph(peer.os)}
                </div>

                {anim.phase === 'connected' && (
                  <span className="absolute -bottom-0.5 -right-0.5 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--er-online)] text-white shadow">
                    <Check className="h-3.5 w-3.5" />
                  </span>
                )}
              </div>

              <span className="max-w-[140px] truncate rounded-lg border border-[var(--er-border)] bg-[var(--er-surface)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--er-text)] shadow-sm">
                {peer.deviceName}
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium shadow-sm ${
                  anim.phase === 'waiting'
                    ? 'bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                    : anim.phase === 'transferring'
                      ? 'bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                      : anim.phase === 'connected'
                        ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                        : isTrusted
                          ? 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                          : 'border border-[var(--er-border)] bg-[var(--er-surface)] text-[var(--er-text-2)]'
                }`}
              >
                {anim.phase === 'waiting'
                  ? `等待接受 · 核验码 ${verifyCode}`
                  : anim.phase === 'transferring'
                    ? '正在直连...'
                    : anim.phase === 'connected'
                      ? '已连接 ✓'
                      : isTrusted
                        ? `${peer.rttMs}ms · 免确认秒连`
                        : `${peer.rttMs}ms · 点击请求直连`}
              </span>
            </button>
          )
        })}

        {decoratedPeers.length === 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-5 flex justify-center px-4">
            <div className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)]/95 px-4 py-2 text-center text-[11.5px] text-[var(--er-text-2)] shadow-sm">
              同 Wi-Fi / 局域网下的其他电脑只要打开 Polaris，就会自动出现在此雷达中；也可点右上角「重新扫描」立即搜寻
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
