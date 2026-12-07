import React, { useEffect, useRef, useState } from 'react'
import { FolderOpen, HardDriveDownload, Unplug } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { RPC_ACTIONS } from '../../../shared/protocol.mjs'
import type { NasFileResult, NasMount, NasShare } from '../../types/native'
import type { Device, SavedNas } from '../../types/remote'

const btn =
  'flex shrink-0 items-center gap-1 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2 py-1 text-[11px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)] disabled:opacity-50'
const input =
  'rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] px-2 py-1 text-[11px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)]'

const explain = (err: any) => {
  const msg = String(err?.message || err || '')
  if (/unknown|未知|unsupported|not supported/i.test(msg)) return '被控端版本不支持访问 NAS 文件，请先更新被控端'
  return msg || '操作失败'
}

/**
 * NAS P2: the host mounts one of the NAS's SMB shares; this panel lists shares, mounts and unmounts them, then opens
 * the share: in the file transfer window for another device, in the system file manager for this machine.
 * The password is sent once with the request and never stored.
 */
export const NasFilesPanel: React.FC<{ device: Device; ip: string; label: string; saved?: SavedNas }> = ({
  device,
  ip,
  label,
  saved,
}) => {
  const { nasRequest, openFileTransfer, saveNas, pushToast } = useApp()
  const [username, setUsername] = useState(saved?.smbUsername || '')
  const [password, setPassword] = useState('')
  const [shares, setShares] = useState<NasShare[] | null>(null)
  const [manualShare, setManualShare] = useState(saved?.lastShare || '')
  const [mounts, setMounts] = useState<NasMount[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const requestRef = useRef(nasRequest)
  requestRef.current = nasRequest

  const refreshMounts = async () => {
    try {
      const res = await requestRef.current<NasFileResult>(device.id, RPC_ACTIONS.NAS_MOUNTS)
      if (res?.ok) setMounts((res.mounts || []).filter((m) => m.ip === ip))
    } catch {
      // an older host has no mount list; the panel still works
    }
  }

  useEffect(() => {
    void refreshMounts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id, ip])

  const remember = (share: string) => {
    if (!saved || (saved.smbUsername === username && saved.lastShare === share)) return
    const { id: _id, savedAt: _at, ...rest } = saved
    saveNas({ ...rest, smbUsername: username, lastShare: share }, { silent: true })
  }

  const openMount = async (m: { mountId: string; path: string; share: string }) => {
    if (device.isLocal) {
      const res = await window.easyRemoteNative?.nasOpenFolder?.(m.mountId)
      if (!res?.ok) pushToast('error', res?.error || '打开文件夹失败')
      return
    }
    openFileTransfer(device.id, { remoteDir: m.path, label: m.share })
  }

  const listShares = async () => {
    setBusy('list')
    setError('')
    try {
      const res = await nasRequest<NasFileResult>(device.id, RPC_ACTIONS.NAS_LIST_SHARES, { ip, username, password })
      if (!res?.ok) {
        setError(res?.error || '列出共享失败')
        return
      }
      setShares(res.shares || [])
      if (!(res.shares || []).length) setError('没有列出共享，可在下面手动输入共享名')
    } catch (err) {
      setError(explain(err))
    } finally {
      setBusy('')
    }
  }

  const mount = async (share: string) => {
    const name = share.trim()
    if (!name) return
    setBusy(`mount:${name}`)
    setError('')
    try {
      const res = await nasRequest<NasFileResult>(device.id, RPC_ACTIONS.NAS_MOUNT, { ip, share: name, username, password })
      if (!res?.ok || !res.mountId || !res.path) {
        setError(res?.error || '挂载失败')
        return
      }
      remember(name)
      await refreshMounts()
      await openMount({ mountId: res.mountId, path: res.path, share: name })
    } catch (err) {
      setError(explain(err))
    } finally {
      setBusy('')
    }
  }

  const unmount = async (m: NasMount) => {
    setBusy(`unmount:${m.mountId}`)
    try {
      const res = await nasRequest<NasFileResult>(device.id, RPC_ACTIONS.NAS_UNMOUNT, { mountId: m.mountId })
      if (!res?.ok) pushToast('error', res?.error || '卸载失败')
      await refreshMounts()
    } catch (err) {
      pushToast('error', explain(err))
    } finally {
      setBusy('')
    }
  }

  const mountedNames = new Set(mounts.map((m) => m.share.toLowerCase()))

  return (
    <div className="mt-2 space-y-2 rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] p-2.5 text-[11px]">
      <div className="text-[var(--er-text-2)]">
        访问 {label} 的文件：被控端用 SMB 挂载共享，
        {device.isLocal ? '挂载后在访达 / 资源管理器里打开' : '挂载后在文件传输窗口里浏览'}
      </div>

      {mounts.length > 0 && (
        <div className="space-y-1">
          {mounts.map((m) => (
            <div key={m.mountId} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                <span className="font-semibold text-[var(--er-text)]">{m.share}</span>
                <span className="font-metric ml-2 text-[var(--er-text-3)]">{m.path}</span>
                {!m.owned && <span className="ml-2 text-[var(--er-text-3)]">（被控端原有的挂载）</span>}
              </span>
              <span className="flex items-center gap-1.5">
                <button type="button" className={btn} onClick={() => void openMount(m)}>
                  <FolderOpen className="h-3 w-3" />
                  打开
                </button>
                <button
                  type="button"
                  className={btn}
                  disabled={busy === `unmount:${m.mountId}`}
                  onClick={() => void unmount(m)}
                >
                  <Unplug className="h-3 w-3" />
                  {m.owned ? '卸载' : '不再使用'}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void listShares()
        }}
      >
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="NAS 用户名（留空为访客）"
          autoComplete="off"
          className={`${input} w-44`}
        />
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="密码"
          autoComplete="new-password"
          className={`${input} w-36`}
        />
        <button type="submit" className={btn} disabled={busy === 'list'}>
          {busy === 'list' ? '正在列出…' : '列出共享'}
        </button>
        <span className="text-[10px] text-[var(--er-text-3)]">密码仅本次使用，不会保存</span>
      </form>
      {!device.isLocal && password && (
        <div className="text-[10px] text-[var(--er-text-3)]">
          密码只经点对点直连发给被控端，不经过服务器；需要先与「{device.name}」建立远程会话
        </div>
      )}

      {shares && shares.length > 0 && (
        <div className="space-y-1">
          {shares.map((s) => (
            <div key={s.name} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                <span className="font-semibold text-[var(--er-text)]">{s.name}</span>
                {s.comment && <span className="ml-2 text-[var(--er-text-3)]">{s.comment}</span>}
              </span>
              {!mountedNames.has(s.name.toLowerCase()) && (
                <button type="button" className={btn} disabled={Boolean(busy)} onClick={() => void mount(s.name)}>
                  <HardDriveDownload className="h-3 w-3" />
                  {busy === `mount:${s.name}` ? '正在挂载…' : '挂载并打开'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void mount(manualShare)
        }}
      >
        <input
          value={manualShare}
          onChange={(e) => setManualShare(e.target.value)}
          placeholder="手动输入共享名，如 home"
          className={`${input} w-44`}
        />
        <button type="submit" className={btn} disabled={Boolean(busy) || !manualShare.trim()}>
          <HardDriveDownload className="h-3 w-3" />
          {busy === `mount:${manualShare.trim()}` ? '正在挂载…' : '挂载并打开'}
        </button>
      </form>

      {error && (
        <div className="rounded-lg border border-[var(--er-danger)]/25 bg-[var(--er-danger-tint)] px-2 py-1.5 text-[var(--er-danger)]">
          {error}
        </div>
      )}
    </div>
  )
}
