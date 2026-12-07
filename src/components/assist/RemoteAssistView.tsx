import React, { useRef, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  UserCheck,
  Users,
  X,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { buildDirectConnectUri, parseDirectConnectUri } from '../../../shared/directConnect.mjs'
import { FavoriteAssistDevice } from '../../types/remote'
import { modShortcut } from '../../utils/platformKeys'

export function parseAssistPasteText(raw: string): { id?: string; code?: string } {
  const src = String(raw || '').trim()
  if (!src) return {}

  const labeledId = src.match(/(?:设备\s*ID|设备码|ID|id)\s*[:：=]?\s*(\d{3}[\s-]?\d{3}[\s-]?\d{3})/)
  const genericId = labeledId || src.match(/(?:^|\D)(\d{3}[\s-]?\d{3}[\s-]?\d{3})(?!\d)/)
  let id: string | undefined
  let remainder = src

  if (genericId && genericId[1]) {
    const digits = genericId[1].replace(/\D/g, '')
    if (digits.length === 9) {
      id = digits.replace(/(\d{3})(?=\d)/g, '$1 ')
      remainder = src.replace(genericId[0], ' ')
    }
  }

  const labeledCode = remainder.match(/(?:验证码|临时码|密码|code|passcode|pwd)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i)
  const genericCode = labeledCode || remainder.match(/\b([A-Za-z0-9]{6,8})\b/)
  const code = genericCode?.[1] ? genericCode[1].toUpperCase().slice(0, 8) : undefined

  return { id, code }
}

const BAR_WIDTHS = [2, 1, 3, 1, 2, 1, 1, 2, 3, 1, 2, 1, 2, 1, 3, 1, 1, 2, 1, 3, 1, 2]

export const RemoteAssistView: React.FC = () => {
  const {
    devices,
    favorites,
    addFavorite,
    updateFavorite,
    deleteFavorite,
    localAllowAssist,
    setLocalAllowAssist,
    localAssistCode,
    refreshLocalAssistCode,
    connectByAssistCode,
    connectDirectUri,
    deviceIdentity,
    directEndpoints,
    workspaceCa,
    localCodeId,
    pushToast,
  } = useApp()

  const localDevice = devices.find((d) => d.isLocal) ?? devices[0]
  const [partnerId, setPartnerId] = useState('')
  const [partnerCode, setPartnerCode] = useState('')
  const [showLocalCode, setShowLocalCode] = useState(true)
  const [copiedId, setCopiedId] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [waitingModal, setWaitingModal] = useState<{ id: string; remark?: string } | null>(null)
  const [favModal, setFavModal] = useState<null | { mode: 'add' } | { mode: 'edit'; item: FavoriteAssistDevice }>(null)
  const [favIdInput, setFavIdInput] = useState('')
  const [favRemarkInput, setFavRemarkInput] = useState('')
  const [favCodeInput, setFavCodeInput] = useState('')

  const otpRefs = useRef<Array<HTMLInputElement | null>>([])

  const formatDeviceId = (val: string) => {
    const digits = val.replace(/\D/g, '').slice(0, 9)
    return digits.replace(/(\d{3})(?=\d)/g, '$1 ')
  }

  const formatPartnerInput = (val: string) => {
    const trimmed = val.trim()
    if (/^(polaris|wss?):\/\/|^\[|^[0-9]{1,3}\.[0-9]{1,3}\./i.test(trimmed) || trimmed.includes(':') || trimmed.includes('.')) {
      return val
    }
    const digits = val.replace(/\D/g, '').slice(0, 9)
    return digits.replace(/(\d{3})(?=\d)/g, '$1 ')
  }

  const otpChars = Array.from({ length: 6 }, (_, i) => partnerCode[i] || '')

  const setOtpCharAt = (idx: number, ch: string) => {
    const clean = ch.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 1)
    const next = [...otpChars]
    next[idx] = clean
    setPartnerCode(next.join('').trimEnd())
    if (clean && idx < 5) {
      otpRefs.current[idx + 1]?.focus()
    }
  }

  const handleSmartPasteClick = async () => {
    try {
      const txt = await navigator.clipboard?.readText?.()
      if (txt) {
        const direct = parseDirectConnectUri(txt)
        if (direct.ok) {
          setPartnerId(txt.trim())
          if (direct.assistCode) setPartnerCode(direct.assistCode.slice(0, 6))
          pushToast('success', '已识别零服务器直连地址，点击「开始远控」即可直连')
          return
        }
        const parsed = parseAssistPasteText(txt)
        if (parsed.id || parsed.code) {
          if (parsed.id) setPartnerId(parsed.id)
          if (parsed.code) setPartnerCode(parsed.code.slice(0, 6))
          pushToast('success', '已自动识别剪贴板中的设备 ID 与验证码')
          return
        }
      }
      pushToast('info', '可直接粘贴含设备 ID、验证码或 polaris:// 直连链接到下方输入框')
    } catch {
      pushToast('info', `请直接在下方「伙伴设备 ID / 直连地址」框中按 ${modShortcut('V')} 粘贴`)
    }
  }

  const launchPartnerSession = (id: string, remark?: string, codeOverride?: string) => {
    const direct = parseDirectConnectUri(id)
    if (direct.ok) {
      void connectDirectUri(id)
      return
    }
    const cleanId = id.replace(/\s+/g, '')
    if (cleanId.length < 9) {
      pushToast('error', '请输入正确的 9 位伙伴设备 ID 或 polaris:// 直连地址')
      return
    }
    const useCode = codeOverride !== undefined ? codeOverride : partnerCode
    connectByAssistCode(cleanId, useCode, remark)
  }

  const openAddFavorite = () => {
    setFavIdInput('')
    setFavRemarkInput('')
    setFavCodeInput('')
    setFavModal({ mode: 'add' })
  }

  const openEditFavorite = (item: FavoriteAssistDevice) => {
    setFavIdInput(item.deviceId)
    setFavRemarkInput(item.remark)
    setFavCodeInput(item.savedCode ?? '')
    setFavModal({ mode: 'edit', item })
  }

  const displayLocalId = localCodeId || localDevice?.codeId || '--- --- ---'

  return (
    <div className="h-full overflow-y-auto bg-[var(--er-bg)] px-7 py-6 xl:px-10 xl:py-8">
      <div className="er-page-shell flex min-h-full flex-col">
        <div className="my-auto flex w-full flex-col py-1">
        <div className="mb-4 xl:mb-5">
          <h1 className="er-t-page text-[var(--er-text)]">远程协助</h1>
          <p className="mt-1 text-[13px] xl:text-[14px] leading-relaxed text-[var(--er-text-2)]">
            输入伙伴 9 位设备 ID 与 6 位验证码，或整段粘贴邀请话术自动拆分识别
          </p>
        </div>

        {/* Top Two-Column Asymmetric Split: Porcelain Form (7) + Boarding-Pass Ticket (5) */}
        <div className="mb-7 grid grid-cols-1 gap-5 xl:gap-6 2xl:gap-7 lg:grid-cols-12">
          {/* Left Card: Partner Form + 3+3 OTP */}
          <div className="er-card flex flex-col justify-between p-5 xl:p-6 2xl:p-7 lg:col-span-7">
          <div>
            <div className="mb-3.5 flex items-center justify-between">
              <h2 className="er-t-card text-[var(--er-text)]">远控伙伴设备</h2>
              <button
                type="button"
                onClick={() => void handleSmartPasteClick()}
                className="inline-flex h-6 items-center gap-1 rounded-full bg-[var(--er-accent-tint)] px-2.5 text-[11.5px] font-medium text-[var(--er-accent)] transition hover:opacity-85"
              >
                <Sparkles className="h-3 w-3" />
                <span>智能粘贴</span>
              </button>
            </div>

            <div className="space-y-3.5">
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--er-text-2)]">
                  伙伴设备 ID / 零服务器直连地址
                </label>
                <div className="er-input-box !h-10">
                  <span className="font-metric select-none text-[11px] font-semibold tracking-wider text-[var(--er-text-3)]">
                    ID
                  </span>
                  <input
                    value={partnerId}
                    onChange={(e) => setPartnerId(formatPartnerInput(e.target.value))}
                    onPaste={(e) => {
                      const pasted = e.clipboardData?.getData('text') || ''
                      const direct = parseDirectConnectUri(pasted)
                      if (direct.ok) {
                        e.preventDefault()
                        setPartnerId(pasted.trim())
                        if (direct.assistCode) setPartnerCode(direct.assistCode.slice(0, 6))
                        pushToast('success', '已识别零服务器直连链接，点击「开始远控」即可直连')
                        return
                      }
                      const parsed = parseAssistPasteText(pasted)
                      if (parsed.id && parsed.code) {
                        e.preventDefault()
                        setPartnerId(parsed.id)
                        setPartnerCode(parsed.code.slice(0, 6))
                        pushToast('success', '已智能拆分并填入伙伴设备 ID 与验证码')
                      } else if (parsed.id && pasted.trim() !== parsed.id) {
                        e.preventDefault()
                        setPartnerId(parsed.id)
                      }
                    }}
                    placeholder="519 304 882 或 polaris:// / IP:9446"
                    className="font-metric min-w-0 flex-1 bg-transparent text-[15px] font-medium tracking-[0.04em] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--er-text-2)]">
                  6 位配对验证码
                </label>
                <div className="grid grid-cols-[1fr_1fr_1fr_auto_1fr_1fr_1fr] items-center gap-2">
                  {otpChars.map((ch, idx) => (
                    <React.Fragment key={idx}>
                      {idx === 3 && (
                        <span className="font-metric px-0.5 text-center text-[13px] text-[var(--er-text-3)]">
                          -
                        </span>
                      )}
                      <input
                        ref={(el) => {
                          otpRefs.current[idx] = el
                        }}
                        maxLength={1}
                        value={ch}
                        aria-label={`验证码第${idx + 1}位`}
                        onChange={(e) => setOtpCharAt(idx, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Backspace' && !ch && idx > 0) {
                            otpRefs.current[idx - 1]?.focus()
                          } else if (e.key === 'Enter') {
                            launchPartnerSession(partnerId)
                          }
                        }}
                        onPaste={(e) => {
                          const txt = (e.clipboardData?.getData('text') || '')
                            .replace(/[^A-Za-z0-9]/g, '')
                            .toUpperCase()
                            .slice(0, 6)
                          if (txt.length > 1) {
                            e.preventDefault()
                            setPartnerCode(txt)
                            otpRefs.current[Math.min(txt.length - 1, 5)]?.focus()
                          }
                        }}
                        className="er-proto-otp"
                      />
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => launchPartnerSession(partnerId)}
            className="font-display mt-4 flex h-11 w-full items-center justify-center gap-1.5 rounded-full bg-[var(--er-cta-bg)] text-[13.5px] font-semibold text-[var(--er-cta-text)] shadow-[var(--er-btn-shadow)] transition hover:opacity-90 active:scale-[0.99]"
          >
            <span>开始远控</span>
            <ArrowUpRight className="h-4 w-4" />
          </button>
        </div>

        {/* Right Card: Ciel Luminous Boarding-Pass Access Ticket */}
        <div className="er-ticket-card lg:col-span-5">
          <div>
            <div className="mb-3 flex items-center justify-between">
              <div>
                <div className="er-sky-kicker">EASYREMOTE ACCESS PASS</div>
                <div className="mt-1 flex items-center gap-2">
                  <span className="er-sky-badge">
                    <span className={`er-dot ${localAllowAssist ? 'online' : 'offline'}`} />
                    <span>{localAllowAssist ? '允许被控' : '已暂停'}</span>
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  const next = !localAllowAssist
                  setLocalAllowAssist(next)
                  pushToast('info', next ? '本机允许被远程协助，正在等待连接...' : '已关闭允许控制本机')
                }}
                className={`er-switch ${localAllowAssist ? 'on' : ''}`}
                aria-label="切换允许控制本机"
              />
            </div>

            <div className="flex items-end justify-between gap-3 py-1">
              <div>
                <div className="text-[11px] font-medium text-[var(--er-sky-muted)]">本机识别 ID</div>
                <div className="er-t-code-hero mt-0.5 font-medium leading-tight tracking-[0.06em]">
                  {displayLocalId}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(displayLocalId.replace(/\s+/g, ''))
                  setCopiedId(true)
                  window.setTimeout(() => setCopiedId(false), 1400)
                  pushToast('success', '已复制本机设备 ID')
                }}
                title="复制本机 ID"
                className="er-ticket-circle"
              >
                {copiedId ? <Check className="h-3.5 w-3.5 text-[var(--er-online)]" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </div>

            <div className="mt-2.5 flex items-end justify-between gap-3">
              <div>
                <div className="text-[11px] font-medium text-[var(--er-sky-muted)]">临时访问凭据</div>
                <div className="er-t-code-hero mt-0.5 font-semibold leading-tight tracking-[0.18em]">
                  {localAllowAssist ? (showLocalCode ? localAssistCode : '••••••') : 'LOCKED'}
                </div>
              </div>
              {localAllowAssist && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowLocalCode((v) => !v)}
                    title={showLocalCode ? '隐藏验证码' : '显示验证码'}
                    className="er-ticket-circle"
                  >
                    {showLocalCode ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={refreshLocalAssistCode}
                    title="刷新验证码"
                    className="er-ticket-circle"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(localAssistCode)
                      setCopiedCode(true)
                      window.setTimeout(() => setCopiedCode(false), 1400)
                      pushToast('success', `已复制临时验证码：${localAssistCode}`)
                    }}
                    title="复制临时码"
                    className="er-ticket-circle"
                  >
                    {copiedCode ? (
                      <Check className="h-3.5 w-3.5 text-[var(--er-online)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Semicircular Tear-Off Perforation Cutouts */}
          <div className="er-ticket-perf-wrap">
            <span className="er-ticket-notch-l" />
            <div className="er-ticket-perf" />
            <span className="er-ticket-notch-r" />
          </div>

          <div className="space-y-2.5">
            {(directEndpoints.length > 0 || deviceIdentity?.fingerprint || workspaceCa?.configured) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/15 px-3 py-2 text-[11px]">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 font-medium text-white/90">
                    <span>零服务器直连</span>
                    {directEndpoints[0] && (
                      <span className="rounded bg-white/15 px-1.5 py-0.5 font-metric text-[10px]">
                        {directEndpoints[0].label} · {directEndpoints[0].host}:{directEndpoints[0].port}
                      </span>
                    )}
                    {workspaceCa?.configured && (
                      <span className="rounded bg-emerald-400/20 px-1.5 py-0.5 text-[10px] text-emerald-200">
                        {workspaceCa.workspaceName}
                      </span>
                    )}
                  </div>
                  {deviceIdentity?.fingerprint && (
                    <div className="font-metric truncate text-[10px] text-white/60">
                      指纹: {deviceIdentity.fingerprint}
                    </div>
                  )}
                </div>
                {directEndpoints[0] && (
                  <button
                    type="button"
                    onClick={() => {
                      const ep = directEndpoints[0]
                      const uri = buildDirectConnectUri({
                        wsUrl: ep.wsUrl,
                        host: ep.host,
                        port: ep.port,
                        codeId: displayLocalId,
                        assistCode: localAllowAssist ? localAssistCode : '',
                        publicKeyHex: deviceIdentity?.publicKeyHex || '',
                        fingerprint: deviceIdentity?.fingerprint || '',
                        name: localDevice?.name || '',
                      })
                      if (uri) {
                        navigator.clipboard?.writeText(uri)
                        pushToast('success', `已复制零服务器直连链接（${ep.label}）`)
                      }
                    }}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-white/15 px-2.5 text-[11px] font-medium text-white transition hover:bg-white/25"
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制直连链接</span>
                  </button>
                )}
              </div>
            )}

            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <div className="er-barcode" aria-hidden="true">
                  {BAR_WIDTHS.map((bw, idx) => (
                    <span key={idx} style={{ width: `${bw}px` }} />
                  ))}
                </div>
                <span className="font-metric text-[10px] text-[var(--er-sky-muted)]">E2EE</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  const share = localAllowAssist
                    ? `EasyRemote 远程协助邀请\n设备ID：${displayLocalId}\n验证码：${localAssistCode}\n直接粘贴本消息到「伙伴设备 ID」框即可自动填入`
                    : `EasyRemote 设备ID：${displayLocalId}`
                  navigator.clipboard?.writeText(share)
                  pushToast('success', localAllowAssist ? '已复制格式化协助话术' : '已复制设备 ID')
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--er-sky-pill)] px-3.5 text-[12px] font-semibold text-[var(--er-sky-pill-text)] shadow-sm transition hover:scale-[1.02]"
              >
                <Copy className="h-3 w-3" />
                <span>复制邀请话术</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Borderless Hairline Favorites Rows */}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="font-display text-[13.5px] font-semibold text-[var(--er-text)]">常用协作主机</span>
            <span className="font-metric text-[11.5px] text-[var(--er-text-3)]">{favorites.length} 台</span>
          </div>
          <button
            type="button"
            onClick={openAddFavorite}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-3 text-[12px] font-medium text-[var(--er-text)] shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)]"
          >
            <Plus className="h-3 w-3 text-[var(--er-accent)]" />
            <span>添加收藏设备</span>
          </button>
        </div>

        {favorites.length === 0 ? (
          <div className="er-card flex flex-col items-center justify-center border border-dashed border-[var(--er-border-strong)] px-6 py-8 text-center">
            <div className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--er-subtle)] text-[var(--er-accent)]">
              <Users className="h-4.5 w-4.5" />
            </div>
            <div className="text-[13px] font-medium text-[var(--er-text)]">尚未收藏协作主机</div>
            <p className="mt-1 text-[12px] text-[var(--er-text-3)]">
              可将常联系的伙伴 9 位设备码与备注存入此处，下次一键发起连接
            </p>
            <button
              type="button"
              onClick={openAddFavorite}
              className="mt-3.5 inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
            >
              <Plus className="h-3.5 w-3.5 text-[var(--er-accent)]" />
              <span>添加第一台常用主机</span>
            </button>
          </div>
        ) : (
          <div className="border-t border-[var(--er-border)]">
            {favorites.map((fav) => {
              const cleanFavId = fav.deviceId.replace(/\s+/g, '')
              const matchedLive = devices.find(
                (d) => d.isLivePeer && d.codeId.replace(/\s+/g, '') === cleanFavId
              )
              const isOnline = Boolean(matchedLive) || fav.online
              return (
                <div
                  key={fav.id}
                  className="group flex items-center justify-between border-b border-[var(--er-border)] px-2.5 py-2.5 transition hover:bg-[var(--er-subtle)]"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className={`er-dot ${isOnline ? 'online' : 'offline'}`} />
                    <span className="truncate text-[13px] font-medium text-[var(--er-text)]">{fav.remark}</span>
                    <span className="font-metric text-[12px] text-[var(--er-text-3)]">{fav.deviceId}</span>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="hidden text-[11px] text-[var(--er-text-3)] sm:inline">{fav.lastConnected}</span>
                    <button
                      type="button"
                      onClick={() => openEditFavorite(fav)}
                      className="rounded-lg p-1 text-[var(--er-text-3)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                      title="编辑"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteFavorite(fav.id)}
                      className="rounded-lg p-1 text-[var(--er-text-3)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--er-danger-tint)] hover:text-[var(--er-danger)]"
                      title="删除"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!isOnline) {
                          pushToast('warning', '该收藏设备当前离线或未接入当前信令节点')
                          return
                        }
                        launchPartnerSession(fav.deviceId, fav.remark, fav.savedCode || partnerCode)
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded-full border border-[var(--er-border)] bg-[var(--er-surface)] px-2.5 text-[11px] font-medium text-[var(--er-text)] opacity-75 transition group-hover:opacity-100 hover:bg-[var(--er-hover)]"
                    >
                      <span>连接</span>
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
        </div>
      </div>

      {/* Waiting Confirmation Modal */}
      {waitingModal && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-sm">
          <div className="er-pop-in w-[360px] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 text-center shadow-[var(--er-popover-shadow)]">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
              <UserCheck className="h-6 w-6 animate-pulse" />
            </div>
            <h3 className="text-[15px] font-semibold text-[var(--er-text)]">
              正在等待被控端（{waitingModal.remark || waitingModal.id}）同意被控
            </h3>
            <p className="mt-1.5 text-[12px] text-[var(--er-text-3)]">正在验证设备验证码并协商端到端加密通道...</p>
            <button
              onClick={() => setWaitingModal(null)}
              className="mt-5 rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-5 py-2 text-[12px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
            >
              取消远程协助
            </button>
          </div>
        </div>
      )}

      {/* Add/Edit Favorite Modal */}
      {favModal && (
        <div className="er-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-sm">
          <div className="er-pop-in w-[400px] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-[15px] font-semibold text-[var(--er-text)]">
                {favModal.mode === 'add' ? '添加收藏设备' : '编辑收藏设备'}
              </h3>
              <button
                onClick={() => setFavModal(null)}
                className="rounded p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--er-text-2)]">伙伴的设备 ID</label>
                <input
                  value={favIdInput}
                  disabled={favModal.mode === 'edit'}
                  onChange={(e) => setFavIdInput(formatDeviceId(e.target.value))}
                  placeholder="请输入 9 位设备 ID"
                  className="font-metric w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)] disabled:opacity-60"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--er-text-2)]">
                  备注名称（可选，{favRemarkInput.length}/40）
                </label>
                <input
                  value={favRemarkInput}
                  maxLength={40}
                  onChange={(e) => setFavRemarkInput(e.target.value)}
                  placeholder="请输入名称"
                  className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--er-text-2)]">设备验证码（可选）</label>
                <input
                  value={favCodeInput}
                  onChange={(e) => setFavCodeInput(e.target.value.toUpperCase().slice(0, 8))}
                  placeholder="请输入设备验证码"
                  className="font-metric w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setFavModal(null)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-4 py-2 text-[13px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  if (favModal.mode === 'add') {
                    if (favIdInput.replace(/\s+/g, '').length < 9) {
                      pushToast('error', '设备 ID 错误，请重试')
                      return
                    }
                    addFavorite({
                      deviceId: favIdInput,
                      remark: favRemarkInput.trim(),
                      savedCode: favCodeInput.trim() || undefined,
                    })
                  } else {
                    updateFavorite(favModal.item.id, {
                      remark: favRemarkInput.trim() || favModal.item.remark,
                      savedCode: favCodeInput.trim() || undefined,
                    })
                  }
                  setFavModal(null)
                }}
                className="flex items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
              >
                <Check className="h-3.5 w-3.5" />
                {favModal.mode === 'add' ? '添加' : '保存修改'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
