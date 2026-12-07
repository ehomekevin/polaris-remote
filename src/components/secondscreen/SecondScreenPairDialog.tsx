import React from 'react'
import { ShieldAlert } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { receiverProtectionLabel, receiverRuntimeLabel } from './SecondScreenReceiversPanel'

/**
 * P7: the pairing confirmation for second-screen receivers. Mounted at the app root so it shows on every page, not
 * only on the second-screen page (the request expires in two minutes).
 */
export const SecondScreenPairDialog: React.FC = () => {
  const { secondScreen, decideSecondScreenPair } = useApp()
  const pairRequests = secondScreen.pairRequests || []
  if (pairRequests.length === 0) return null
  return (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-6"
        role="dialog"
        aria-modal="true"
        aria-label="副屏接入请求"
      >
        <div className="er-card w-full max-w-[420px] space-y-3 p-5 shadow-xl">
          {pairRequests.map((req) => {
            const weak = req.keyProtection === 'software'
            return (
              <div key={req.pairId} className="space-y-3">
                <div>
                  <div className="font-display text-[14px] font-semibold text-[var(--er-text)]">
                    {req.deviceLabel || receiverRuntimeLabel(req.runtime)} 请求接入无线副屏
                  </div>
                  <div className="mt-1 text-[11.5px] text-[var(--er-text-2)]">
                    {req.legacy
                      ? `旧版接收端 · 未加密${req.receiverIp ? ` · ${req.receiverIp}` : ''}`
                      : `${receiverRuntimeLabel(req.runtime)} · ${receiverProtectionLabel(req.runtime, req.keyProtection)}${
                          req.receiverIp ? ` · ${req.receiverIp}` : ''
                        }`}
                  </div>
                </div>
                {req.pairCode ? (
                  <div className="rounded-xl bg-[var(--er-subtle)] px-3 py-3 text-center">
                    <div className="text-[11px] text-[var(--er-text-3)]">请确认设备上显示的配对码与此一致</div>
                    <div className="font-metric mt-1 text-[28px] font-semibold tracking-[0.25em] text-[var(--er-text)]">
                      {req.pairCode}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl bg-[var(--er-subtle)] px-3 py-3 text-[11.5px] text-[var(--er-text-2)]">
                    该设备未显示配对码（旧版接收端），请核对 IP
                  </div>
                )}
                {weak ? (
                  <div className="flex items-start gap-2 text-[11px] text-[var(--er-text-2)]">
                    <ShieldAlert size={13} className="mt-0.5 shrink-0" />
                    浏览器页面无法使用系统密钥保护，密钥以软件方式保存，保护较弱。
                  </div>
                ) : null}
                {req.legacy ? (
                  <div className="flex items-start gap-2 text-[11px] text-[var(--er-text-2)]">
                    <ShieldAlert size={13} className="mt-0.5 shrink-0" />
                    旧版接收端的画面不加密，本次批准不会被记住。建议升级电视上的副屏应用。
                  </div>
                ) : null}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    className="rounded-full border border-[var(--er-border)] px-4 py-1.5 text-[12px] font-semibold text-[var(--er-text-2)] hover:bg-[var(--er-subtle)]"
                    onClick={() => decideSecondScreenPair(req.pairId, false)}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className="rounded-full bg-[var(--er-accent)] px-4 py-1.5 text-[12px] font-semibold text-white hover:opacity-90"
                    onClick={() => decideSecondScreenPair(req.pairId, true)}
                  >
                    {req.pairCode ? '一致，允许' : '允许'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>
  )
}
