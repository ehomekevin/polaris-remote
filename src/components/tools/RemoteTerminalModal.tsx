import React, { useCallback } from 'react'
import { useApp } from '../../context/AppContext'
import { TerminalRpcFn, TerminalWorkspace } from './TerminalWorkspace'

export const RemoteTerminalModal: React.FC = () => {
  const {
    terminalDeviceId,
    closeTerminal,
    findDevice,
    requestRemoteRpc,
    subscribeRemoteTermOutput,
    subscribeRemoteTermExit,
    signalingUrl,
    pushToast,
  } = useApp()

  const device = findDevice(terminalDeviceId)
  const useRealLocalShell = Boolean(device?.isLocal && window.easyRemoteNative?.isElectron)
  const useRealRemoteShell = Boolean(
    device?.isLivePeer && device?.clientId && device?.capabilities?.realTerminal
  )

  const rpc = useCallback<TerminalRpcFn>(
    async (action, payload = {}) => {
      if (!device) return { ok: false, error: 'device_not_found' }

      if (useRealLocalShell && window.easyRemoteNative) {
        switch (action) {
          case 'term:check_env':
            return window.easyRemoteNative.termCheckEnv()
          case 'term:list':
            return window.easyRemoteNative.termList()
          case 'term:open':
            return window.easyRemoteNative.termOpen(payload.termId, payload.cwd, payload.name, {
              cols: payload.cols,
              rows: payload.rows,
              useTmux: payload.useTmux,
              attachExisting: payload.attachExisting,
            })
          case 'term:attach':
            return window.easyRemoteNative.termAttach(payload.termId, {
              cols: payload.cols,
              rows: payload.rows,
              replay: payload.replay,
            })
          case 'term:resize':
            return window.easyRemoteNative.termResize(payload.termId, payload.cols, payload.rows)
          case 'term:rename':
            return window.easyRemoteNative.termRename(payload.termId, payload.name)
          case 'term:input':
            return window.easyRemoteNative.termInput(payload.termId, payload.data)
          case 'term:detach':
            return window.easyRemoteNative.termDetach(payload.termId)
          case 'term:kill':
            return window.easyRemoteNative.termKill(payload.termId)
          case 'term:close':
            return window.easyRemoteNative.termClose(payload.termId, {
              detachOnly: payload.detachOnly,
            })
          default:
            return { ok: false, error: `unsupported_local_action:${action}` }
        }
      }

      if (useRealRemoteShell && device.clientId) {
        return requestRemoteRpc(device.clientId, action, payload)
      }

      if (action === 'term:check_env') {
        return { ok: true, hasTmux: false, hasPty: false, defaultShell: '/bin/zsh' }
      }
      if (action === 'term:list') {
        return { ok: true, hasTmux: false, sessions: [] }
      }
      return { ok: false, error: '目标设备暂不支持真实 PTY 隧道（请使用 EasyRemote 桌面端）' }
    },
    [device, requestRemoteRpc, useRealLocalShell, useRealRemoteShell]
  )

  const subscribeOutput = useCallback(
    (cb: (payload: { termId: string; data: string }) => void) => {
      if (useRealLocalShell && window.easyRemoteNative) {
        return window.easyRemoteNative.onTermOutput(cb)
      }
      if (useRealRemoteShell) {
        return subscribeRemoteTermOutput(cb)
      }
      return () => {}
    },
    [subscribeRemoteTermOutput, useRealLocalShell, useRealRemoteShell]
  )

  const subscribeExit = useCallback(
    (cb: (payload: { termId: string; code: number }) => void) => {
      if (useRealLocalShell && window.easyRemoteNative?.onTermExit) {
        return window.easyRemoteNative.onTermExit(cb)
      }
      if (useRealRemoteShell) {
        return subscribeRemoteTermExit(cb)
      }
      return () => {}
    },
    [subscribeRemoteTermExit, useRealLocalShell, useRealRemoteShell]
  )

  if (!terminalDeviceId || !device) return null

  const canPopOut = Boolean(window.easyRemoteNative?.openTerminalWindow && (useRealLocalShell || useRealRemoteShell))

  const handlePopOut = async (activeTermId: string | null) => {
    if (!window.easyRemoteNative?.openTerminalWindow) return
    await window.easyRemoteNative.openTerminalWindow({
      deviceId: device.id,
      clientId: device.clientId,
      name: device.name,
      ip: device.ip,
      os: device.os,
      isLocal: Boolean(useRealLocalShell),
      signalUrl: signalingUrl,
      sessionId: activeTermId || undefined,
    })
    closeTerminal()
    pushToast('info', `已将「${device.name}」终端弹出到独立窗口`)
  }

  return (
    <div className="er-backdrop-in fixed inset-0 z-[65] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm">
      <div className="er-pop-in h-[620px] max-h-[86vh] w-full max-w-[1040px] overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
        <TerminalWorkspace
          key={device.id}
          deviceName={device.name}
          deviceIp={device.ip}
          isLocal={useRealLocalShell}
          rpc={rpc}
          onOutput={subscribeOutput}
          onExit={subscribeExit}
          onClose={closeTerminal}
          onPopOut={canPopOut ? handlePopOut : undefined}
          transportLabel={
            useRealLocalShell
              ? '本机真实 PTY'
              : useRealRemoteShell
                ? `远端 PTY · ${device.ip}`
                : device.ip
          }
        />
      </div>
    </div>
  )
}
