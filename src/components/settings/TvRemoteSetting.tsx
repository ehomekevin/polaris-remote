import React, { useEffect, useState } from 'react'
import type { TvControlState } from '../../types/native'

/**
 * D4b host-side switches for TV remote: whether paired TVs may control this computer at all (each TV still needs its
 * own permission in 已信任设备), and whether to lock the screen after a TV leaves. Stored in the main process.
 */
export const TvRemoteSetting: React.FC = () => {
  const bridge = window.easyRemoteNative
  const [state, setState] = useState<TvControlState | null>(null)

  useEffect(() => {
    let cancelled = false
    bridge
      ?.tvControlState?.()
      .then((res) => {
        if (!cancelled && res?.ok) setState(res)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [bridge])

  if (!bridge?.tvControlSetConfig || !state) return null

  const set = async (patch: { allowTvControl?: boolean; lockAfter?: boolean }) => {
    const res = await bridge.tvControlSetConfig?.(patch).catch(() => null)
    if (res?.ok) setState(res)
  }

  return (
    <>
      <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
        <div>
          <div className="font-medium text-[var(--er-text)]">允许电视控制本设备</div>
          <div className="text-[12px] text-[var(--er-text-3)]">
            电视接 USB 键盘鼠标即可控制本机主屏，无需在电脑上确认。每台电视的权限在「网络 → 已信任设备」里单独设置。
          </div>
        </div>
        <button
          type="button"
          aria-label="允许电视控制本设备"
          onClick={() => void set({ allowTvControl: !state.allowTvControl })}
          className={`er-switch ${state.allowTvControl ? 'on' : ''}`}
        />
      </div>
      <div className="flex items-center justify-between">
        <div>
          <div className="font-medium text-[var(--er-text)]">电视断开后锁定本设备</div>
          <div className="text-[12px] text-[var(--er-text-3)]">电视退出、断网或被撤销后立即锁屏；在本机上点「断开」时不锁。</div>
        </div>
        <button
          type="button"
          aria-label="电视断开后锁定本设备"
          onClick={() => void set({ lockAfter: !state.lockAfter })}
          className={`er-switch ${state.lockAfter ? 'on' : ''}`}
        />
      </div>
    </>
  )
}
