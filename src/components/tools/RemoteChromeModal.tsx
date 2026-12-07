import React, { useCallback } from 'react'
import { useApp } from '../../context/AppContext'
import { ChromeRpcFn, ChromeWorkspace } from './ChromeWorkspace'

export const RemoteChromeModal: React.FC = () => {
  const {
    chromeDeviceId,
    closeChrome,
    findDevice,
    requestRemoteRpc,
    subscribeRemoteChromeFrame,
    subscribeRemoteChromeState,
    subscribeRemoteChromeStopped,
    cdpTunnels,
    startCdpTunnel,
    stopCdpTunnel,
    signalingUrl,
    pushToast,
  } = useApp()

  const device = findDevice(chromeDeviceId)
  const useRealLocal = Boolean(device?.isLocal && window.easyRemoteNative?.isElectron)
  const useRealRemote = Boolean(
    device?.isLivePeer && device?.clientId && device?.capabilities?.realTerminal
  )

  const rpc = useCallback<ChromeRpcFn>(
    async (action, payload = {}) => {
      if (!device) return { ok: false, error: 'device_not_found' }

      if (useRealLocal && window.easyRemoteNative) {
        switch (action) {
          case 'chrome:check_env':
            return window.easyRemoteNative.chromeCheckEnv()
          case 'chrome:start':
            return window.easyRemoteNative.chromeStart(payload)
          case 'chrome:stop':
            return window.easyRemoteNative.chromeStop()
          case 'chrome:list_tabs':
            return window.easyRemoteNative.chromeListTabs()
          case 'chrome:open_tab':
            return window.easyRemoteNative.chromeOpenTab(payload.url)
          case 'chrome:close_tab':
            return window.easyRemoteNative.chromeCloseTab(payload.targetId)
          case 'chrome:attach':
            return window.easyRemoteNative.chromeAttachTab(payload.targetId, payload)
          case 'chrome:detach':
            return window.easyRemoteNative.chromeDetachTab()
          case 'chrome:navigate':
            return window.easyRemoteNative.chromeNavigate(payload.targetId, payload.url)
          case 'chrome:nav_action':
            return window.easyRemoteNative.chromeNavAction(payload.targetId, payload.action)
          case 'chrome:resize':
            return window.easyRemoteNative.chromeResize(payload.targetId, payload.width, payload.height)
          case 'chrome:input':
            return window.easyRemoteNative.chromeInput(payload.targetId, payload.event || payload)
          case 'chrome:ack_frame':
          case 'chrome:frame_ack':
            return (
              window.easyRemoteNative.chromeAckFrame?.(payload.targetId, payload as any) ?? {
                ok: false,
              }
            )
          default:
            return { ok: false, error: `unsupported_local_chrome:${action}` }
        }
      }

      if (useRealRemote && device.clientId) {
        return requestRemoteRpc(device.clientId, action, payload)
      }

      return { ok: false, error: '目标设备暂不支持远程 Chrome（请使用 EasyRemote 桌面端）' }
    },
    [device, requestRemoteRpc, useRealLocal, useRealRemote]
  )

  const onFrame = useCallback(
    (
      cb: (payload: {
        targetId: string
        data: string
        width: number
        height: number
        ts: number
        frameSeq?: number
        droppedFrames?: number
        windowSize?: number
        inFlight?: number
        ackRttMs?: number
      }) => void
    ) => {
      if (useRealLocal && window.easyRemoteNative) {
        return window.easyRemoteNative.onChromeFrame(cb)
      }
      if (useRealRemote) {
        return subscribeRemoteChromeFrame(cb)
      }
      return () => {}
    },
    [subscribeRemoteChromeFrame, useRealLocal, useRealRemote]
  )

  const onState = useCallback(
    (cb: (payload: { targetId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loadError?: string | null }) => void) => {
      if (useRealLocal && window.easyRemoteNative) {
        return window.easyRemoteNative.onChromeState(cb)
      }
      if (useRealRemote) {
        return subscribeRemoteChromeState(cb)
      }
      return () => {}
    },
    [subscribeRemoteChromeState, useRealLocal, useRealRemote]
  )

  const onStopped = useCallback(
    (cb: (payload: { reason?: string; code?: number }) => void) => {
      if (useRealLocal && window.easyRemoteNative) {
        return window.easyRemoteNative.onChromeStopped(cb)
      }
      if (useRealRemote) {
        return subscribeRemoteChromeStopped(cb)
      }
      return () => {}
    },
    [subscribeRemoteChromeStopped, useRealLocal, useRealRemote]
  )

  if (!chromeDeviceId || !device) return null

  const canPopOut = Boolean(window.easyRemoteNative?.openChromeWindow && (useRealLocal || useRealRemote))
  const canTunnel = Boolean(window.easyRemoteNative?.portStartLocal && (useRealLocal || useRealRemote))
  const activeTunnel = cdpTunnels[device.id] || null

  const handlePopOut = async () => {
    if (!window.easyRemoteNative?.openChromeWindow) return
    await window.easyRemoteNative.openChromeWindow({
      deviceId: device.id,
      clientId: device.clientId,
      name: device.name,
      ip: device.ip,
      os: device.os,
      isLocal: useRealLocal,
      signalUrl: signalingUrl,
    })
    closeChrome()
    pushToast('info', `已将「${device.name}」远程 Chrome 弹出到独立窗口`)
  }

  const handleToggleTunnel = async (enabled: boolean, localPort: number, remotePort: number) => {
    if (enabled) {
      const res = await startCdpTunnel(device.id, localPort, remotePort)
      if (res.ok) {
        pushToast('success', `CDP 隧道已开启：http://127.0.0.1:${res.localPort}`)
      }
      return res
    }
    const res = await stopCdpTunnel(device.id)
    pushToast('info', '已关闭本地 CDP 隧道')
    return res
  }

  return (
    <div className="er-backdrop-in fixed inset-0 z-[65] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm">
      <div className="er-pop-in h-[680px] max-h-[88vh] w-full max-w-[1180px] overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
        <ChromeWorkspace
          key={device.id}
          deviceName={device.name}
          deviceIp={device.ip}
          isLocal={useRealLocal}
          rpc={rpc}
          onFrame={onFrame}
          onState={onState}
          onStopped={onStopped}
          onClose={closeChrome}
          onPopOut={canPopOut ? handlePopOut : undefined}
          cdpTunnel={activeTunnel ? { localPort: activeTunnel.localPort, remotePort: activeTunnel.remotePort } : null}
          onToggleCdpTunnel={canTunnel ? handleToggleTunnel : undefined}
        />
      </div>
    </div>
  )
}
