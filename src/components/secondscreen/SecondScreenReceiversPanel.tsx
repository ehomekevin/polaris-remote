import React, { useCallback, useEffect, useState } from 'react'
import { ChevronRight, Monitor, RefreshCw, ShieldAlert, ShieldCheck, Tv } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import type { NearbyTv, SecondScreenReceiversState } from '../../types/native'

/** P7: how a receiver's device key is protected, in the words the UI shows. */
export function receiverProtectionLabel(runtime?: string, keyProtection?: string): string {
  if (keyProtection === 'keystore') return '电视（硬件密钥）'
  if (keyProtection === 'software') return '浏览器（弱保护）'
  if (keyProtection === 'webcrypto') return '浏览器（不可导出密钥）'
  if (runtime === 'tv') return '电视'
  if (runtime === 'web') return '浏览器'
  return '未知'
}

export function receiverRuntimeLabel(runtime?: string): string {
  if (runtime === 'tv') return '电视'
  if (runtime === 'web') return '浏览器'
  return '接收端'
}

function formatLastSeen(ts: number): string {
  if (!ts) return '从未连接'
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 2 * 86_400_000) return '昨天'
  return new Date(ts).toLocaleDateString()
}

/**
 * Paired receivers (P-256 trust records), revocation, and the pre-P7 compatibility switch. Only shown in the desktop app,
 * where the main process owns the LAN hub.
 */
export const SecondScreenReceiversPanel: React.FC = () => {
  const { secondScreen, revokeTrustedPeer, pushToast } = useApp()
  const [state, setState] = useState<SecondScreenReceiversState | null>(null)
  const [busy, setBusy] = useState(false)
  const [tvs, setTvs] = useState<NearbyTv[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [inviting, setInviting] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const native = window.easyRemoteNative

  const refresh = useCallback(async () => {
    if (!native?.lanSecondScreenReceivers) return
    const res = await native.lanSecondScreenReceivers().catch(() => null)
    if (res?.ok) setState(res)
  }, [native])

  // Re-read after pairing decisions and joins/leaves: those are when the list changes.
  const pairCount = (secondScreen.pairRequests || []).length
  useEffect(() => {
    void refresh()
  }, [refresh, pairCount, secondScreen.clientConnected])

  if (!native?.lanSecondScreenReceivers) return null

  const connectedKeys = new Set((state?.connected || []).map((c) => c.publicKeyHex))

  const onRevoke = async (publicKeyHex: string, name: string) => {
    if (!window.confirm(`撤销「${name || '接收端'}」？它会立即断开，下次接入需要重新核对配对码。`)) return
    setBusy(true)
    try {
      await revokeTrustedPeer(publicKeyHex)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const onToggleLegacy = async () => {
    if (!native.lanSetLegacySecondScreen || !state) return
    setBusy(true)
    try {
      const next = !state.legacySecondScreen
      const res = await native.lanSetLegacySecondScreen(next).catch(() => null)
      if (res?.ok) {
        setState(res)
        pushToast('info', next ? '已允许旧版接收端（未加密）接入' : '已拒绝旧版接收端，需升级后重新配对')
      }
    } finally {
      setBusy(false)
    }
  }

  const paired = state?.paired || []

  const onSearchTvs = async () => {
    if (!native.lanSearchTvs) return
    setSearching(true)
    try {
      const res = await native.lanSearchTvs().catch(() => null)
      if (!res?.ok) pushToast('warning', '搜索电视失败，请确认本机局域网端点已开启')
      setTvs(res?.tvs || [])
    } finally {
      setSearching(false)
    }
  }

  const onInvite = async (tv: NearbyTv) => {
    if (!native.lanInviteTv) return
    setInviting(tv.address)
    try {
      const res = await native.lanInviteTv(tv.address).catch(() => null)
      const reason = res?.reason || ''
      if (res?.ok && reason === 'confirm-on-tv') {
        pushToast('info', `「${tv.name}」已配对过其他电脑，请在电视上按 OK 接受，然后核对配对码`)
      } else if (res?.ok && reason === 'already-connected') {
        pushToast('info', `「${tv.name}」已经连着本机`)
      } else if (res?.ok) {
        pushToast('info', tv.paired ? `已通知「${tv.name}」连接本机` : `已通知「${tv.name}」连接本机，请核对电视和电脑上的配对码`)
      } else if (reason === 'busy') {
        pushToast('warning', `「${tv.name}」正在为其他电脑显示副屏，请先在那台电脑上断开`)
      } else if (reason === 'rate-limited') {
        pushToast('warning', '请稍等几秒再试')
      } else {
        pushToast('warning', `「${tv.name}」没有响应邀请（${reason || '未知原因'}）`)
      }
      window.setTimeout(() => void onSearchTvs(), 2500)
    } finally {
      setInviting('')
    }
  }

  const tvStatus = (tv: NearbyTv): string => {
    if (tv.state === 'pairing') return tv.connectedToMe ? '正在与本机配对，请核对配对码' : '正在与其他电脑配对'
    if (tv.state === 'prompt') return '等待电视上确认'
    if (tv.connectedToMe) return tv.state === 'streaming' ? '正在显示本机副屏' : '已连接本机'
    if (tv.connectedElsewhere) return '正在连接其他电脑'
    return tv.paired ? '已配对 · 空闲' : '未配对'
  }

  const sectionLabel = 'font-display mb-0.5 mt-1 text-[11px] font-bold tracking-[0.08em] text-[var(--er-text-3)]'
  const rowIcon =
    'flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-[var(--er-subtle)] text-[var(--er-text-2)]'
  const ghostBtn =
    'h-7 shrink-0 rounded-lg px-2.5 text-[12px] font-semibold transition disabled:opacity-40 disabled:hover:bg-transparent'

  return (
    <section className="er-card !rounded-[20px] px-6 py-5" aria-label="副屏接收端">
      <div className="mb-3 flex h-7 items-center justify-between gap-3">
        <div className="font-display text-[15px] font-bold text-[var(--er-text)]">接收端</div>
        {native.lanSearchTvs ? (
          <button
            type="button"
            disabled={searching}
            onClick={() => void onSearchTvs()}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-semibold text-[var(--er-text-2)] shadow-[0_0_0_0.5px_var(--er-border-strong)] hover:bg-[var(--er-subtle)] disabled:opacity-60"
          >
            <RefreshCw size={12} className={searching ? 'animate-spin' : ''} />
            {searching ? '搜索中…' : '搜索附近电视'}
          </button>
        ) : null}
      </div>

      {native.lanSearchTvs ? (
        <div className="mb-2.5">
          <div className={sectionLabel}>附近的电视</div>
          {tvs === null ? (
            <div className="py-2 text-[11.5px] text-[var(--er-text-3)]">在电视上打开 Polaris TV，然后点「搜索附近电视」。</div>
          ) : tvs.length === 0 ? (
            <div className="py-2 text-[11.5px] leading-relaxed text-[var(--er-text-3)]">
              没有找到电视。请确认电视上已打开 Polaris TV（1.2.0 及以上），并和本机在同一局域网。
            </div>
          ) : (
            <ul>
              {tvs.map((tv) => (
                <li key={tv.address} className="flex items-center gap-3 py-2.5 [&+&]:border-t [&+&]:border-[var(--er-border)]">
                  <span className={rowIcon}>
                    <Tv size={16} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-semibold text-[var(--er-text)]">{tv.name}</div>
                    <div className="mt-0.5 truncate text-[11.5px] text-[var(--er-text-3)]">
                      {tvStatus(tv)} · <span className="font-metric">{tv.address}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(inviting) || tv.connectedToMe || tv.connectedElsewhere}
                    onClick={() => void onInvite(tv)}
                    className={`${ghostBtn} text-[var(--er-accent)] hover:bg-[var(--er-accent-tint)]`}
                  >
                    {inviting === tv.address ? '连接中…' : '连接'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <div className={sectionLabel}>已配对</div>
      {paired.length === 0 ? (
        <div className="py-2 text-[11.5px] leading-relaxed text-[var(--er-text-3)]">
          还没有配对的接收端。电视或浏览器打开副屏后，核对两边显示的 6 位配对码即可。
        </div>
      ) : (
        <ul>
          {paired.map((p) => {
            const online = connectedKeys.has(p.publicKeyHex)
            const weak = p.keyProtection === 'software'
            return (
              <li key={p.publicKeyHex} className="flex items-center gap-3 py-2.5 [&+&]:border-t [&+&]:border-[var(--er-border)]">
                <span className={rowIcon}>{p.runtime === 'tv' ? <Tv size={16} /> : <Monitor size={16} />}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--er-text)]">
                    <span className="truncate">{p.name || receiverRuntimeLabel(p.runtime)}</span>
                    {online ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--er-online)]" title="在线" /> : null}
                  </div>
                  <div
                    className="mt-0.5 flex items-center gap-1 truncate text-[11.5px] text-[var(--er-text-3)]"
                    title={`指纹 ${p.fingerprint}`}
                  >
                    {weak ? <ShieldAlert size={11} className="shrink-0 text-[var(--er-warn)]" /> : <ShieldCheck size={11} className="shrink-0" />}
                    <span className="truncate">
                      {receiverProtectionLabel(p.runtime, p.keyProtection)} · {online ? '在线' : formatLastSeen(p.lastSeenAt)}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  className={`${ghostBtn} text-[var(--er-text-2)] hover:bg-[var(--er-danger-tint)] hover:text-[var(--er-danger)]`}
                  onClick={() => onRevoke(p.publicKeyHex, p.name)}
                >
                  撤销
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {state && (native.lanSetLegacySecondScreen || state.hostKeyFingerprint) ? (
        <>
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
            className="mt-2 flex items-center gap-1.5 text-[12px] font-semibold text-[var(--er-text-2)] hover:text-[var(--er-text)]"
          >
            <ChevronRight className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? 'rotate-90' : ''}`} />
            安全与兼容
            {!advancedOpen && state.legacySecondScreen ? (
              <span className="ml-1.5 text-[11px] font-normal text-[var(--er-warn)]">已允许旧版接收端</span>
            ) : null}
          </button>
          {advancedOpen && (
            <div className="mt-2.5 rounded-[14px] shadow-[0_0_0_0.5px_var(--er-border)]">
              {native.lanSetLegacySecondScreen ? (
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[var(--er-text)]">允许旧版接收端</div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--er-text-3)]">
                      兼容未升级的电视应用。画面不加密，批准不会被记住；下一个大版本将移除。
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onToggleLegacy()}
                    className={`er-switch shrink-0 ${state.legacySecondScreen ? 'on' : ''}`}
                    aria-label="允许旧版接收端（未加密）"
                    aria-pressed={state.legacySecondScreen}
                  />
                </div>
              ) : null}
              {state.hostKeyFingerprint ? (
                <div className="flex items-center justify-between gap-4 border-t border-[var(--er-border)] px-3.5 py-2.5 first:border-t-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[var(--er-text)]">本机指纹</div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--er-text-3)]">接收端配对时可以核对</div>
                  </div>
                  <code className="font-metric shrink-0 text-[11px] text-[var(--er-text-2)]">{state.hostKeyFingerprint}</code>
                </div>
              ) : null}
            </div>
          )}
        </>
      ) : null}
    </section>
  )
}
