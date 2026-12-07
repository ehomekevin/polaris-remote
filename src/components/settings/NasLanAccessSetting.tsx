import React, { useEffect, useState } from 'react'

/**
 * Host-side switch for NAS control: lets remote controllers sweep this machine's LAN, wake devices on it and tunnel
 * to them. Stored in the main process (not the synced settings) and off by default.
 */
export const NasLanAccessSetting: React.FC = () => {
  const bridge = window.easyRemoteNative
  const [enabled, setEnabled] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    bridge?.nasStatus?.()
      .then((res) => {
        if (!cancelled && res?.ok) setEnabled(Boolean(res.lanAccess))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [bridge])

  if (!bridge?.nasSetLanAccess || enabled === null) return null

  const toggle = async () => {
    const res = await bridge.nasSetLanAccess?.(!enabled)
    if (res?.ok) setEnabled(Boolean(res.lanAccess))
  }

  return (
    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
      <div>
        <div className="font-medium text-[var(--er-text)]">允许远程访问局域网（NAS 控制）</div>
        <div className="text-[12px] text-[var(--er-text-3)]">
          开启后，有控制权限的设备可以通过本机扫描所在局域网、唤醒 NAS、打开局域网设备的管理页。每次操作都会提示并记入
          ~/.easyremote/logs/lan-audit.log
        </div>
      </div>
      <button type="button" onClick={() => void toggle()} className={`er-switch ${enabled ? 'on' : ''}`} />
    </div>
  )
}
