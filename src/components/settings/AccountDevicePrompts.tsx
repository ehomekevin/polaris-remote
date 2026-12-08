import React, { useState } from 'react'
import { KeyRound, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useApp } from '../../context/AppContext'

const osLabel = (os: string) => (os === 'macos' ? 'macOS' : os === 'windows' ? 'Windows' : os === 'linux' ? 'Linux' : os || '')

/**
 * P6 (D2): shown on a device already in the account when a new device asks to join. Approving signs with this
 * device's own key; the user checks the 6-digit code matches the one on the new device.
 */
export const AccountDeviceApprovalPrompt: React.FC = () => {
  const { pendingDeviceApprovals, approveAccountDevice, revokeAccountDevice, dismissPendingDeviceApproval } = useApp()
  const [busy, setBusy] = useState(false)
  const req = pendingDeviceApprovals[0]
  if (!req) return null

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="er-macos-banner-in fixed bottom-4 right-4 z-[91] w-[368px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]/95 p-4 shadow-[var(--er-popover-shadow)] backdrop-blur-xl">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
          <ShieldCheck className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <span className="text-[13px] font-semibold text-[var(--er-text)]">新设备请求加入你的账号</span>
          <p className="text-[12px] leading-relaxed text-[var(--er-text-2)]">
            <strong className="text-[var(--er-text)]">{req.name}</strong>
            {req.os ? ` · ${osLabel(req.os)}` : ''}。请确认那台设备上显示的也是下面这个码：
          </p>
          {req.previouslyRevoked && (
            <p className="text-[11.5px] font-medium text-[var(--er-warning)]">
              这台设备之前被撤销过，现在重新申请加入。不是你本人操作就点“拒绝”。
            </p>
          )}
          <div className="font-metric pt-1 text-[24px] font-bold tracking-[0.3em] text-[var(--er-accent)]">{req.shortCode}</div>
        </div>
      </div>
      <div className="mt-3 space-y-1.5">
        <button
          disabled={busy}
          onClick={() => run(() => approveAccountDevice(req.publicKeyHex))}
          className="w-full rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
        >
          码一致，允许加入
        </button>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            disabled={busy}
            onClick={() => dismissPendingDeviceApproval(req.publicKeyHex)}
            className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)] disabled:opacity-60"
          >
            稍后
          </button>
          <button
            disabled={busy}
            onClick={() => run(() => revokeAccountDevice(req.publicKeyHex))}
            className="rounded-xl border border-[var(--er-danger)]/35 bg-[var(--er-danger-tint)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-danger)] transition hover:opacity-90 disabled:opacity-60"
          >
            不是我，拒绝
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * P6 (D2): shown on a new device while it waits for approval. With no other device to approve it, the account
 * password lets it in; the account's other devices are told and can revoke it.
 */
export const DeviceEnrollmentPendingBanner: React.FC = () => {
  const { deviceEnrollment, enrollDeviceWithPassword, reapplyDeviceEnrollment } = useApp()
  const [hidden, setHidden] = useState(false)
  const [reapplying, setReapplying] = useState(false)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (hidden || (deviceEnrollment.status !== 'pending' && deviceEnrollment.status !== 'revoked')) return null

  if (deviceEnrollment.status === 'revoked') {
    return (
      <div className="er-macos-banner-in fixed bottom-4 right-4 z-[90] w-[368px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-danger)]/35 bg-[var(--er-surface)]/95 p-4 shadow-[var(--er-popover-shadow)] backdrop-blur-xl">
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-[var(--er-danger)]" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-[var(--er-text)]">本设备已被撤销</div>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--er-text-2)]">
              {deviceEnrollment.message || '同账号的其他设备撤销了本设备'}。同账号免确认控制已停用，仍可用协助码或局域网配对连接。
            </p>
          </div>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-1.5">
          <button
            onClick={() => setHidden(true)}
            className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
          >
            知道了
          </button>
          <button
            disabled={reapplying}
            onClick={async () => {
              setReapplying(true)
              try {
                await reapplyDeviceEnrollment()
              } finally {
                setReapplying(false)
              }
            }}
            className="rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
          >
            重新申请加入
          </button>
        </div>
      </div>
    )
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!password) {
      setError('请输入账号密码')
      return
    }
    setBusy(true)
    setError('')
    try {
      await enrollDeviceWithPassword(password)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  const noApprover = !deviceEnrollment.approversOnline
  return (
    <form
      onSubmit={submit}
      className="er-macos-banner-in fixed bottom-4 right-4 z-[90] w-[368px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]/95 p-4 shadow-[var(--er-popover-shadow)] backdrop-blur-xl"
    >
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
          <KeyRound className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <span className="text-[13px] font-semibold text-[var(--er-text)]">确认本设备加入账号</span>
          <p className="text-[12px] leading-relaxed text-[var(--er-text-2)]">
            {noApprover
              ? '你的其他设备目前都不在线。可以输入账号密码直接确认，其他设备上线后会收到通知。'
              : '已通知你的其他设备，请在那台设备上核对这个码并点“允许”：'}
          </p>
          {!noApprover && (
            <div className="font-metric pt-1 text-[24px] font-bold tracking-[0.3em] text-[var(--er-accent)]">
              {deviceEnrollment.shortCode}
            </div>
          )}
        </div>
      </div>
      <div className="mt-3 space-y-1.5">
        <input
          type="password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value)
            if (error) setError('')
          }}
          placeholder={noApprover ? '输入账号密码确认' : '或输入账号密码直接确认'}
          className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[12.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
        />
        {error && <div className="text-[12px] font-medium text-[var(--er-danger)]">{error}</div>}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => setHidden(true)}
            className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
          >
            稍后
          </button>
          <button
            type="submit"
            disabled={busy}
            className="rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
          >
            用密码确认
          </button>
        </div>
      </div>
    </form>
  )
}

const STATUS_LABEL: Record<string, string> = { active: '已启用', pending: '待确认', revoked: '已撤销' }
const METHOD_LABEL: Record<string, string> = { 'first-device': '首台设备', device: '设备确认', password: '账号密码' }

/** P6 (D2): this device's certificate state and the account's device keys, with revoke. Lives in Security settings. */
export const AccountDeviceKeysPanel: React.FC = () => {
  const {
    settings,
    deviceIdentity,
    deviceEnrollment,
    accountDeviceKeys,
    refreshAccountDeviceKeys,
    approveAccountDevice,
    revokeAccountDevice,
    retryDeviceEnrollment,
  } = useApp()
  React.useEffect(() => {
    if (settings.account?.loggedIn) void refreshAccountDeviceKeys()
  }, [refreshAccountDeviceKeys, settings.account?.loggedIn])
  if (!settings.account?.loggedIn) return null

  const ownKey = String(deviceIdentity?.publicKeyHex || '')
  const ownStatus =
    deviceEnrollment.status === 'active'
      ? `已签发，有效期至 ${new Date(Number(deviceEnrollment.expiresAt || 0)).toLocaleDateString()}`
      : deviceEnrollment.status === 'pending'
        ? '等待其他设备确认'
        : deviceEnrollment.status === 'unsupported'
          ? '当前服务器不支持设备凭证'
          : deviceEnrollment.status === 'revoked'
            ? '本设备已被撤销'
            : deviceEnrollment.status === 'error'
              ? deviceEnrollment.message || '签发失败'
              : '未签发'

  return (
    <div className="space-y-2 border-t border-[var(--er-border)] pt-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-medium text-[var(--er-text)]">账号设备</div>
          <div className="text-[12px] text-[var(--er-text-3)]">
            本设备凭证：{ownStatus}。同账号免确认由被控端核对对方的设备凭证，不只听云端的
          </div>
        </div>
        {deviceEnrollment.status === 'error' && (
          <button
            type="button"
            onClick={() => void retryDeviceEnrollment()}
            className="shrink-0 rounded-lg border border-[var(--er-border)] px-2.5 py-1 text-[11px] text-[var(--er-text)] hover:bg-[var(--er-hover)]"
          >
            重试
          </button>
        )}
      </div>
      {accountDeviceKeys.length > 0 && (
        <div className="space-y-1.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-2">
          {accountDeviceKeys.map((dev) => {
            const isSelf = dev.publicKeyHex === ownKey
            return (
              <div
                key={dev.publicKeyHex}
                className="flex items-center justify-between gap-2 rounded-lg bg-[var(--er-surface)] px-3 py-2 text-[11.5px]"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-[var(--er-text)]">
                    {dev.name || '未命名设备'}
                    {isSelf ? '（本机）' : ''}
                  </div>
                  <div className="truncate text-[10.5px] text-[var(--er-text-3)]">
                    {osLabel(dev.os)} · {STATUS_LABEL[dev.status] || dev.status}
                    {dev.approval?.method ? ` · ${METHOD_LABEL[dev.approval.method] || dev.approval.method}` : ''}
                    {dev.status === 'pending' && dev.shortCode ? ` · 码 ${dev.shortCode}` : ''}
                  </div>
                </div>
                {!isSelf && dev.status === 'pending' && dev.shortCode && deviceEnrollment.status === 'active' && (
                  <button
                    type="button"
                    onClick={() => void approveAccountDevice(dev.publicKeyHex)}
                    className="shrink-0 rounded-lg border border-[var(--er-accent)]/40 px-2.5 py-1 text-[11px] font-medium text-[var(--er-accent)] hover:bg-[var(--er-accent-tint)]"
                  >
                    核对码后允许
                  </button>
                )}
                {!isSelf && dev.status !== 'revoked' && deviceEnrollment.status === 'active' && (
                  <button
                    type="button"
                    onClick={() => void revokeAccountDevice(dev.publicKeyHex)}
                    className="shrink-0 rounded-lg border border-[var(--er-danger)]/35 px-2.5 py-1 text-[11px] font-medium text-[var(--er-danger)] hover:bg-[var(--er-danger-tint)]"
                  >
                    撤销
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
