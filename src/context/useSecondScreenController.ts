import { useCallback, useEffect, useRef } from 'react'
import type React from 'react'
import { DEFAULT_LOCAL_HTTP_URL, DEFAULT_LOCAL_SIGNALING_URL, getDefaultStunIceServers } from '../../shared/endpoints.mjs'
import {
  SECOND_SCREEN_STATES,
  createSecondScreenStateMachine,
  type SecondScreenFsmState,
} from '../../shared/stateMachines.mjs'
import { createSecondScreenSession, deleteSecondScreenSession } from '../services/apiClient'
import { SignalingClient } from '../services/signalingClient'
import { AppSettings, SecondScreenScaleMode, SecondScreenState, ToastItem } from '../types/remote'

const SECOND_SCREEN_DISPLAY_UNAVAILABLE = '无法采集副屏，请重新开启无线副屏'

export function computeVirtualDisplaySpec(
  screen: {
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    dpr?: number
    scaleMode?: SecondScreenScaleMode
  },
  hiDPI: boolean,
  scaleModeOverride?: SecondScreenScaleMode
): { width: number; height: number; orientation: 'landscape' | 'portrait'; scaleMode: SecondScreenScaleMode } {
  const cssW = Math.max(320, Number(screen.cssWidth || 0) || 1280)
  const cssH = Math.max(320, Number(screen.cssHeight || 0) || 720)
  const dpr = Math.max(1, Number(screen.dpr || 1))
  const physW = Math.max(320, Number(screen.physWidth || 0) || Math.round(cssW * dpr))
  const physH = Math.max(320, Number(screen.physHeight || 0) || Math.round(cssH * dpr))
  const isLandscape = physW >= physH
  const orientation: 'landscape' | 'portrait' = isLandscape ? 'landscape' : 'portrait'
  const cssShort = Math.min(cssW, cssH)
  const isPhone = cssShort < 520
  const mode: SecondScreenScaleMode = scaleModeOverride || screen.scaleMode || (isPhone ? 'large' : 'balanced')
  const aspect = Math.max(physW, physH) / Math.max(1, Math.min(physW, physH))

  let shortLogical: number
  if (hiDPI) {
    if (isPhone) {
      shortLogical = mode === 'large' ? 540 : mode === 'balanced' ? 720 : 960
    } else {
      const baseCss = cssShort
      const mult = mode === 'large' ? 0.85 : mode === 'compact' ? 1.25 : 1.0
      shortLogical = Math.max(540, Math.round(baseCss * mult))
    }
    let longLogical = Math.round(shortLogical * aspect)
    if (longLogical > 2048) {
      longLogical = 2048
      shortLogical = Math.max(540, Math.round(longLogical / aspect))
    }
    const rawW = isLandscape ? longLogical : shortLogical
    const rawH = isLandscape ? shortLogical : longLogical
    return {
      width: Math.min(2048, Math.max(540, rawW & ~1)),
      height: Math.min(2048, Math.max(540, rawH & ~1)),
      orientation,
      scaleMode: mode,
    }
  } else {
    const baseShort = isPhone
      ? (mode === 'large' ? 600 : mode === 'balanced' ? 760 : 960)
      : Math.max(600, Math.round(cssShort * (mode === 'large' ? 0.85 : mode === 'compact' ? 1.25 : 1.0)))
    let longPx = Math.round(baseShort * aspect)
    let shortPx = baseShort
    if (longPx > 2560) {
      longPx = 2560
      shortPx = Math.max(480, Math.round(longPx / aspect))
    }
    const rawW = isLandscape ? longPx : shortPx
    const rawH = isLandscape ? shortPx : longPx
    return {
      width: Math.min(3840, Math.max(480, rawW & ~1)),
      height: Math.min(3840, Math.max(480, rawH & ~1)),
      orientation,
      scaleMode: mode,
    }
  }
}

export function computeTargetOrientationModes(
  screen: {
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    screenWidth?: number
    screenHeight?: number
    dpr?: number
  },
  orientation: 'landscape' | 'portrait',
  hiDPI: boolean
): Array<{ width: number; height: number }> {
  const rawW = Number(screen.cssWidth || 0)
  const rawH = Number(screen.cssHeight || 0)
  const rawPW = Number(screen.physWidth || 0)
  const rawPH = Number(screen.physHeight || 0)
  const longCss = Math.max(rawW, rawH)
  const shortCss = Math.min(rawW, rawH)
  const longPhys = Math.max(rawPW, rawPH)
  const shortPhys = Math.min(rawPW, rawPH)
  const orientedScreen = {
    cssWidth: orientation === 'landscape' ? longCss : shortCss,
    cssHeight: orientation === 'landscape' ? shortCss : longCss,
    physWidth: orientation === 'landscape' ? longPhys : shortPhys,
    physHeight: orientation === 'landscape' ? shortPhys : longPhys,
    dpr: screen.dpr,
    orientation,
  }
  const seen = new Set<string>()
  const out: Array<{ width: number; height: number }> = []
  for (const m of ['large', 'balanced', 'compact'] as const) {
    const sp = computeVirtualDisplaySpec(orientedScreen, hiDPI, m)
    const key = `${sp.width}x${sp.height}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push({ width: sp.width, height: sp.height })
    }
  }
  return out
}

export function computeScaleModesForOrientation(
  screen: {
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    screenWidth?: number
    screenHeight?: number
    dpr?: number
  },
  hiDPI: boolean
): Array<{ width: number; height: number }> {
  const variants: Array<{
    cssWidth?: number
    cssHeight?: number
    physWidth?: number
    physHeight?: number
    dpr?: number
  }> = [
    screen,
    {
      cssWidth: screen.cssHeight,
      cssHeight: screen.cssWidth,
      physWidth: screen.physHeight,
      physHeight: screen.physWidth,
      dpr: screen.dpr,
    },
  ]
  if (Number(screen.screenWidth) > 0 && Number(screen.screenHeight) > 0) {
    const dpr = Number(screen.dpr || 2)
    variants.push(
      {
        cssWidth: screen.screenWidth,
        cssHeight: screen.screenHeight,
        physWidth: Math.round(Number(screen.screenWidth) * dpr),
        physHeight: Math.round(Number(screen.screenHeight) * dpr),
        dpr,
      },
      {
        cssWidth: screen.screenHeight,
        cssHeight: screen.screenWidth,
        physWidth: Math.round(Number(screen.screenHeight) * dpr),
        physHeight: Math.round(Number(screen.screenWidth) * dpr),
        dpr,
      }
    )
  }
  const seen = new Set<string>()
  const out: Array<{ width: number; height: number }> = []
  for (const v of variants) {
    for (const m of ['large', 'balanced', 'compact'] as const) {
      const sp = computeVirtualDisplaySpec(v, hiDPI, m)
      const key = `${sp.width}x${sp.height}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ width: sp.width, height: sp.height })
      }
    }
  }
  return out
}

export interface SecondScreenControllerDeps {
  clientId: string
  signalingToken?: string
  accountToken?: string
  signalingRef: React.MutableRefObject<SignalingClient | null>
  settingsRef: React.MutableRefObject<AppSettings>
  preferredStunUrlsRef: React.MutableRefObject<string[]>
  secondScreenRef: React.MutableRefObject<SecondScreenState>
  setSecondScreen: React.Dispatch<React.SetStateAction<SecondScreenState>>
  secondScreenFallbackRef: React.MutableRefObject<{
    stream: MediaStream | null
    timer: number | null
    watchdogTimer: number | null
    video: HTMLVideoElement | null
    pumpNow?: () => void
  } | null>
  secondScreenWatchdogRef: React.MutableRefObject<number | null>
  secondScreenFramesRef: React.MutableRefObject<number>
  secondScreenReconfigBusyRef: React.MutableRefObject<boolean>
  secondScreenPendingScreenRef: React.MutableRefObject<Record<string, any> | null>
  secondScreenRtcPeersRef: React.MutableRefObject<
    Map<string, { pc: RTCPeerConnection; dc: RTCDataChannel | null; sender: RTCRtpSender | null }>
  >
  secondScreenRtcStreamRef: React.MutableRefObject<{ displayId: number; stream: MediaStream } | null>
  secondScreenRtcSignalRef: React.MutableRefObject<
    ((token: string, receiverId: string, signal: any) => Promise<void>) | null
  >
  stopSecondScreenRtcPeersRef: React.MutableRefObject<((targetReceiverId?: string) => void) | null>
  reconfigureSecondScreenRef: React.MutableRefObject<
    ((
      w: number,
      h: number,
      orientation: 'landscape' | 'portrait',
      scaleMode?: SecondScreenScaleMode,
      receiverScr?: Record<string, any>
    ) => Promise<void>) | null
  >
  startSecondScreenFallbackRef: React.MutableRefObject<
    ((token: string, virtualDisplayId: number, width: number, height: number, fps: number) => Promise<void>) | null
  >
  setAccessibilityTrusted: React.Dispatch<React.SetStateAction<boolean | null>>
  pushToast: (type: ToastItem['type'], message: string) => void
}

/**
 * Encapsulates Wireless Second Screen virtual display provisioning, WebRTC/native capture, and scaling.
 */
export function useSecondScreenController(deps: SecondScreenControllerDeps) {
  const {
    clientId,
    signalingToken,
    accountToken,
    signalingRef,
    settingsRef,
    preferredStunUrlsRef,
    secondScreenRef,
    setSecondScreen,
    secondScreenFallbackRef,
    secondScreenWatchdogRef,
    secondScreenFramesRef,
    secondScreenReconfigBusyRef,
    secondScreenPendingScreenRef,
    secondScreenRtcPeersRef,
    secondScreenRtcStreamRef,
    secondScreenRtcSignalRef,
    stopSecondScreenRtcPeersRef,
    reconfigureSecondScreenRef,
    startSecondScreenFallbackRef,
    setAccessibilityTrusted,
    pushToast,
  } = deps

  const secondScreenFsmRef = useRef(createSecondScreenStateMachine())

  const transitionSecondScreen = useCallback(
    (next: SecondScreenFsmState, meta?: Record<string, unknown>) => {
      const fsm = secondScreenFsmRef.current
      if (fsm.getState() === next) return true
      return fsm.transition(next, meta).ok
    },
    []
  )

  const stopSecondScreenFallback = useCallback(() => {
    if (secondScreenWatchdogRef.current !== null) {
      window.clearTimeout(secondScreenWatchdogRef.current)
      secondScreenWatchdogRef.current = null
    }
    const fb = secondScreenFallbackRef.current
    if (!fb) return
    if (fb.timer !== null) window.clearInterval(fb.timer)
    if (fb.watchdogTimer !== null) window.clearTimeout(fb.watchdogTimer)
    fb.stream?.getTracks().forEach((t) => t.stop())
    if (fb.video) {
      fb.video.srcObject = null
      fb.video.remove()
    }
    secondScreenFallbackRef.current = null
  }, [secondScreenFallbackRef, secondScreenWatchdogRef])

  const startSecondScreenElectronFallback = useCallback(
    async (token: string, virtualDisplayId: number, width: number, height: number, fps: number) => {
      const isCurrentDisplay = () => {
        const current = secondScreenRef.current
        return current.active && current.token === token && current.virtualDisplayId === virtualDisplayId
      }
      if (!isCurrentDisplay()) return
      stopSecondScreenFallback()
      const bridge = window.easyRemoteNative
      if (!bridge?.getCaptureSourceId && !bridge?.captureDisplayFrame) {
        const msg = '当前运行在浏览器模式，不支持 macOS 虚拟副屏采集'
        setSecondScreen((p) => ({ ...p, lastError: msg }))
        signalingRef.current?.send({ type: 'second_screen:error', token, message: msg })
        pushToast('error', msg)
        return
      }

      const emitError = (msg: string) => {
        setSecondScreen((p) => (p.token === token ? { ...p, lastError: msg } : p))
        signalingRef.current?.send({ type: 'second_screen:error', token, message: msg })
        pushToast('error', msg)
      }

      if (virtualDisplayId <= 0) {
        emitError(SECOND_SCREEN_DISPLAY_UNAVAILABLE)
        return
      }

      const startThumbnailLoop = async (reason?: string) => {
        if (!isCurrentDisplay()) return
        if (!bridge?.captureDisplayFrame) {
          emitError(`屏幕采集失败（请在系统设置-隐私与安全性-屏幕录制中授权 Electron）：${reason || '无可用截帧接口'}`)
          return
        }
        stopSecondScreenFallback()
        let firstBusy = false
        let consecutiveFail = 0
        const pumpThumb = async () => {
          if (firstBusy || !isCurrentDisplay()) return
          firstBusy = true
          try {
            const snap = await bridge.captureDisplayFrame?.({
              targetDisplayId: virtualDisplayId,
              requireExactDisplay: true,
              maxEdge: 2200,
              quality: 80,
            })
            if (!isCurrentDisplay()) return
            if (snap?.ok && snap.matchedTarget === true && snap.dataUrl) {
              consecutiveFail = 0
              secondScreenFramesRef.current += 1
              const cnt = secondScreenFramesRef.current
              if (cnt === 1 || cnt % 12 === 0) {
                setSecondScreen((p) =>
                  p.active && p.token === token
                    ? { ...p, framesSent: cnt, captureEngine: 'electron-fallback', lastError: undefined }
                    : p
                )
              }
              signalingRef.current?.send({
                type: 'second_screen:frame',
                token,
                packetType: 3,
                codecId: 3,
                timestampMs: Date.now(),
                dataUrl: snap.dataUrl,
              })
            } else {
              consecutiveFail += 1
              if (consecutiveFail === 2 || consecutiveFail === 8) {
                emitError(
                  snap?.error === 'requested_display_unavailable' || (snap?.ok && !snap.matchedTarget)
                    ? SECOND_SCREEN_DISPLAY_UNAVAILABLE
                    : snap?.error || reason || '无法采集无线副屏画面'
                )
              }
            }
          } finally {
            firstBusy = false
          }
        }
        const timer = window.setInterval(() => {
          void pumpThumb()
        }, 85)
        secondScreenFallbackRef.current = {
          stream: null,
          timer,
          watchdogTimer: null,
          video: null,
          pumpNow: () => {
            void pumpThumb()
          },
        }
        setSecondScreen((p) =>
          p.token === token ? { ...p, captureEngine: 'electron-fallback', lastError: undefined } : p
        )
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_FALLBACK, { mode: 'thumbnail' })
        void pumpThumb()
      }

      try {
        if (!bridge?.getCaptureSourceId) {
          await startThumbnailLoop()
          return
        }
        const src = await bridge.getCaptureSourceId(virtualDisplayId)
        if (!isCurrentDisplay()) return
        if (!src?.ok || !src.sourceId || src.matchedTarget !== true) {
          await startThumbnailLoop(src?.error)
          return
        }
        const capBaseW = secondScreenRef.current.pixelWidth || width
        const capBaseH = secondScreenRef.current.pixelHeight || height
        const maxEdge = Math.max(capBaseW, capBaseH)
        const scale = maxEdge > 2200 ? 2200 / maxEdge : 1
        const capW = Math.max(2, Math.round(capBaseW * scale))
        const capH = Math.max(2, Math.round(capBaseH * scale))
        const targetFps = Math.min(20, Math.max(10, fps || 20))

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: src.sourceId,
              maxWidth: capW,
              maxHeight: capH,
              maxFrameRate: targetFps,
            },
          } as any,
        })
        if (!isCurrentDisplay()) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }

        const video = document.createElement('video')
        video.muted = true
        video.playsInline = true
        video.style.cssText =
          'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none;'
        document.body.appendChild(video)
        video.srcObject = stream
        await video.play().catch(() => {})

        const canvas = document.createElement('canvas')
        canvas.width = capW
        canvas.height = capH
        const ctx = canvas.getContext('2d')

        const pumpFrame = () => {
          if (!ctx || !isCurrentDisplay()) return
          const vw = video.videoWidth || capW
          const vh = video.videoHeight || capH
          if (vw <= 0 || vh <= 0 || video.readyState < 2) return
          if (canvas.width !== vw || canvas.height !== vh) {
            canvas.width = vw
            canvas.height = vh
          }
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          const dataUrl = canvas.toDataURL('image/jpeg', 0.72)
          secondScreenFramesRef.current += 1
          const cnt = secondScreenFramesRef.current
          if (cnt === 1 || cnt % 15 === 0) {
            setSecondScreen((p) =>
              p.active && p.token === token
                ? { ...p, framesSent: cnt, captureEngine: 'electron-fallback', lastError: undefined }
                : p
            )
          }
          signalingRef.current?.send({
            type: 'second_screen:frame',
            token,
            packetType: 3,
            codecId: 3,
            timestampMs: Date.now(),
            dataUrl,
          })
        }

        const framesBefore = secondScreenFramesRef.current
        const watchdogTimer = window.setTimeout(() => {
          if (
            secondScreenRef.current.active &&
            secondScreenRef.current.token === token &&
            secondScreenFramesRef.current === framesBefore
          ) {
            void startThumbnailLoop('getUserMedia 桌面流未产出画面，已切换截帧通道')
          }
        }, 1800)

        const timer = window.setInterval(pumpFrame, Math.round(1000 / targetFps))
        secondScreenFallbackRef.current = {
          stream,
          timer,
          watchdogTimer,
          video,
          pumpNow: pumpFrame,
        }
        stream.getVideoTracks()[0]?.addEventListener('ended', () => {
          if (secondScreenFallbackRef.current?.stream === stream && isCurrentDisplay()) {
            void startThumbnailLoop()
          }
        })
        setTimeout(pumpFrame, 120)
        setSecondScreen((p) => ({
          ...p,
          captureEngine: 'electron-fallback',
          lastError: undefined,
        }))
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_FALLBACK, { mode: 'desktopCapture' })
        pushToast('info', '已切换 Electron 屏幕采集通道为无线副屏推流')
      } catch (err: any) {
        await startThumbnailLoop(err?.message || 'getUserMedia 失败')
      }
    },
    [pushToast, secondScreenFallbackRef, secondScreenFramesRef, secondScreenRef, setSecondScreen, signalingRef, stopSecondScreenFallback]
  )

  useEffect(() => {
    startSecondScreenFallbackRef.current = startSecondScreenElectronFallback
  }, [startSecondScreenElectronFallback, startSecondScreenFallbackRef])

  const stopSecondScreenRtcPeers = useCallback(
    (targetReceiverId?: string) => {
      const map = secondScreenRtcPeersRef.current
      if (targetReceiverId) {
        const entry = map.get(targetReceiverId)
        if (entry) {
          try {
            entry.dc?.close()
          } catch {}
          try {
            entry.pc.close()
          } catch {}
          map.delete(targetReceiverId)
        }
      } else {
        for (const entry of map.values()) {
          try {
            entry.dc?.close()
          } catch {}
          try {
            entry.pc.close()
          } catch {}
        }
        map.clear()
      }
      if (map.size === 0 && secondScreenRtcStreamRef.current) {
        secondScreenRtcStreamRef.current.stream.getTracks().forEach((t) => {
          try {
            t.stop()
          } catch {}
        })
        secondScreenRtcStreamRef.current = null
      }
    },
    [secondScreenRtcPeersRef, secondScreenRtcStreamRef]
  )

  useEffect(() => {
    stopSecondScreenRtcPeersRef.current = stopSecondScreenRtcPeers
  }, [stopSecondScreenRtcPeers, stopSecondScreenRtcPeersRef])

  const acquireSecondScreenRtcStream = useCallback(
    async (displayId: number, pixW: number, pixH: number, fps: number): Promise<MediaStream | null> => {
      if (displayId <= 0) return null
      const token = secondScreenRef.current.token
      const existing = secondScreenRtcStreamRef.current
      if (
        existing &&
        existing.displayId === displayId &&
        existing.stream.getVideoTracks()[0]?.readyState === 'live'
      ) {
        return existing.stream
      }
      if (existing) {
        existing.stream.getTracks().forEach((t) => {
          try {
            t.stop()
          } catch {}
        })
        secondScreenRtcStreamRef.current = null
      }
      if (!window.easyRemoteNative?.getCaptureSourceId) return null
      const src = await window.easyRemoteNative.getCaptureSourceId(displayId).catch(() => null)
      if (!src?.ok || !src.sourceId || src.matchedTarget !== true) return null
      void pixW
      void pixH
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: src.sourceId,
              maxWidth: 2560,
              maxHeight: 2560,
              maxFrameRate: Math.min(60, Math.max(30, fps || 60)),
            },
          } as any,
        })
        const current = secondScreenRef.current
        if (!current.active || current.token !== token || current.virtualDisplayId !== displayId) {
          stream.getTracks().forEach((track) => track.stop())
          return null
        }
        const vTrack = stream.getVideoTracks()[0]
        if (vTrack && 'contentHint' in vTrack) {
          vTrack.contentHint = 'motion'
        }
        secondScreenRtcStreamRef.current = { displayId, stream }
        return stream
      } catch {
        return null
      }
    },
    [secondScreenRef, secondScreenRtcStreamRef]
  )

  const handleSecondScreenRtcSignal = useCallback(
    async (token: string, receiverId: string, signal: any) => {
      const ss = secondScreenRef.current
      if (!ss.active || ss.token !== token || !signal) return
      const key = receiverId || 'default'

      if (signal.kind === 'request') {
        stopSecondScreenRtcPeers(key)
        const did = Number(ss.virtualDisplayId || 0)
        const stream = await acquireSecondScreenRtcStream(
          did,
          ss.pixelWidth || (ss.width || 1280) * 2,
          ss.pixelHeight || (ss.height || 720) * 2,
          ss.frameRate || 60
        )
        const videoTrack = stream?.getVideoTracks()[0]
        if (!stream || !videoTrack) return

        const sigHost = (() => {
          try {
            return new URL(settingsRef.current.signalingUrl || DEFAULT_LOCAL_SIGNALING_URL).hostname
          } catch {
            return '127.0.0.1'
          }
        })()
        const isLanSig =
          sigHost === 'localhost' ||
          sigHost === '127.0.0.1' ||
          sigHost.startsWith('192.168.') ||
          sigHost.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(sigHost)
        const pc = new RTCPeerConnection({
          iceServers: isLanSig
            ? []
            : preferredStunUrlsRef.current.length > 0
              ? preferredStunUrlsRef.current.map((urls) => ({ urls }))
              : getDefaultStunIceServers(4),
        })
        const sender = pc.addTrack(videoTrack, stream)
        try {
          const caps = RTCRtpSender.getCapabilities?.('video')?.codecs || []
          const h264 = caps.filter((c) => c.mimeType.toLowerCase() === 'video/h264')
          if (h264.length > 0) {
            const rest = caps.filter((c) => c.mimeType.toLowerCase() !== 'video/h264')
            const transceiver = pc.getTransceivers().find((t) => t.sender === sender)
            transceiver?.setCodecPreferences?.([...h264, ...rest])
          }
        } catch {}

        try {
          const params = sender.getParameters()
          if (!params.encodings || params.encodings.length === 0) params.encodings = [{}]
          params.encodings[0].maxBitrate = 12_000_000
          params.encodings[0].maxFramerate = 60
          ;(params.encodings[0] as any).priority = 'high'
          ;(params as any).degradationPreference = 'maintain-framerate'
          await sender.setParameters(params)
        } catch {}

        const dc = pc.createDataChannel('input', { ordered: true })
        dc.onmessage = (ev) => {
          try {
            const payload = JSON.parse(String(ev.data || '{}'))
            if (payload && typeof payload === 'object' && window.easyRemoteNative) {
              void window.easyRemoteNative
                .injectInput({
                  ...payload,
                  displayId: secondScreenRef.current.virtualDisplayId || 0,
                })
                .then((res) => {
                  if (res && res.trusted === false) {
                    setAccessibilityTrusted(false)
                  }
                })
                .catch(() => {})
            }
          } catch {}
        }

        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            signalingRef.current?.send({
              type: 'second_screen:rtc',
              token,
              receiverId: key,
              signal: { kind: 'ice', candidate: ev.candidate },
            })
          }
        }
        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
            stopSecondScreenRtcPeers(key)
          }
        }

        secondScreenRtcPeersRef.current.set(key, { pc, dc, sender })
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        signalingRef.current?.send({
          type: 'second_screen:rtc',
          token,
          receiverId: key,
          signal: { kind: 'offer', sdp: pc.localDescription },
        })
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_RTC, { receiverId: key })
        return
      }

      const entry = secondScreenRtcPeersRef.current.get(key)
      if (!entry) return
      if (signal.kind === 'answer' && signal.sdp) {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp)).catch(() => {})
      } else if (signal.kind === 'ice' && signal.candidate) {
        await entry.pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {})
      }
    },
    [
      acquireSecondScreenRtcStream,
      preferredStunUrlsRef,
      secondScreenRef,
      secondScreenRtcPeersRef,
      setAccessibilityTrusted,
      settingsRef,
      signalingRef,
      stopSecondScreenRtcPeers,
    ]
  )

  useEffect(() => {
    secondScreenRtcSignalRef.current = handleSecondScreenRtcSignal
  }, [handleSecondScreenRtcSignal, secondScreenRtcSignalRef])

  const startSecondScreenCapturePipeline = useCallback(
    async (
      token: string,
      virtualDisplayId: number,
      w: number,
      h: number,
      fps: 60 | 120,
      codec: 'jpeg' | 'h264',
      pixelW?: number,
      pixelH?: number
    ) => {
      if (virtualDisplayId <= 0) throw new Error(SECOND_SCREEN_DISPLAY_UNAVAILABLE)
      stopSecondScreenFallback()
      secondScreenFramesRef.current = 0
      setSecondScreen((p) => (p.token === token ? { ...p, framesSent: 0 } : p))

      const hiDPI = secondScreenRef.current.hiDPI !== false
      const capW = Math.max(w, pixelW || (hiDPI ? w * 2 : w))
      const capH = Math.max(h, pixelH || (hiDPI ? h * 2 : h))

      const httpBase = signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
      const wsBase = httpBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
      const tokAuth = signalingToken ? `&token=${encodeURIComponent(signalingToken)}` : ''
      const accAuth = accountToken ? `&accountToken=${encodeURIComponent(accountToken)}` : ''
      const directWsUrl = `${wsBase}/second-screen-host-ws?ssToken=${encodeURIComponent(token)}${tokAuth}${accAuth}`

      if (window.easyRemoteNative?.startNativeMediaStream) {
        const startRes = await window.easyRemoteNative.startNativeMediaStream({
          streamId: `ss_${token}`,
          displayId: virtualDisplayId,
          requireExactDisplay: true,
          width: capW,
          height: capH,
          fps: codec === 'jpeg' ? Math.min(60, fps) : fps,
          bitrate: 12_000_000,
          codec,
          showsCursor: true,
          captureAudio: false,
          quality: 0.68,
          directWsUrl,
          directToken: token,
        })
        if (!startRes?.ok) {
          await startSecondScreenElectronFallback(token, virtualDisplayId, capW, capH, fps)
          return
        }
        transitionSecondScreen(SECOND_SCREEN_STATES.STREAMING_NATIVE, { virtualDisplayId, codec })
        secondScreenWatchdogRef.current = window.setTimeout(() => {
          if (
            secondScreenRef.current.active &&
            secondScreenRef.current.token === token &&
            secondScreenRef.current.virtualDisplayId === virtualDisplayId &&
            secondScreenFramesRef.current === 0
          ) {
            console.warn('[SecondScreen] native stream produced 0 frames within 2000ms, switching to fallback')
            window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${token}`).catch(() => {})
            void startSecondScreenElectronFallback(token, virtualDisplayId, capW, capH, fps)
          }
        }, 2000)
      } else {
        await startSecondScreenElectronFallback(token, virtualDisplayId, capW, capH, fps)
      }
    },
    [
      secondScreenFramesRef,
      secondScreenRef,
      secondScreenWatchdogRef,
      setSecondScreen,
      signalingRef,
      signalingToken,
      accountToken,
      startSecondScreenElectronFallback,
      stopSecondScreenFallback,
    ]
  )

  const stopWirelessSecondScreen = useCallback(async (lastError?: string) => {
    if (secondScreenFsmRef.current.getState() !== SECOND_SCREEN_STATES.IDLE) {
      transitionSecondScreen(SECOND_SCREEN_STATES.STOPPING, { reason: 'stop' })
    }
    stopSecondScreenRtcPeers()
    stopSecondScreenFallback()
    secondScreenPendingScreenRef.current = null
    secondScreenFramesRef.current = 0
    const ss = secondScreenRef.current
    const stoppedState: SecondScreenState = {
      ...ss,
      active: false,
      connecting: false,
      connectedTargetId: null,
      clientConnected: false,
      receiverDevice: undefined,
      framesSent: 0,
      token: undefined,
      lanUrl: undefined,
      virtualDisplayId: undefined,
      captureEngine: undefined,
      lastError,
    }
    secondScreenRef.current = stoppedState
    setSecondScreen(stoppedState)
    if (ss.token) {
      await window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${ss.token}`).catch(() => {})
      const httpBase = signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
      await deleteSecondScreenSession({ baseUrl: httpBase, signalingToken, accountToken }, ss.token).catch(() => {})
    }
    if (ss.virtualDisplayId && window.easyRemoteNative?.removeVirtualDisplay) {
      await window.easyRemoteNative.removeVirtualDisplay(ss.virtualDisplayId).catch(() => {})
    }
    if (!transitionSecondScreen(SECOND_SCREEN_STATES.IDLE, { reason: 'stopped' })) {
      secondScreenFsmRef.current.reset(SECOND_SCREEN_STATES.IDLE)
    }
    pushToast('info', '已关闭无线副屏并释放 macOS 虚拟显示器')
  }, [
    pushToast,
    secondScreenFramesRef,
    secondScreenPendingScreenRef,
    secondScreenRef,
    setSecondScreen,
    signalingRef,
    signalingToken,
    accountToken,
    stopSecondScreenFallback,
    stopSecondScreenRtcPeers,
  ])

  const reconfigureWirelessSecondScreenDisplay = useCallback(
    async (
      targetW: number,
      targetH: number,
      orientation: 'landscape' | 'portrait',
      scaleMode?: SecondScreenScaleMode,
      receiverScr?: Record<string, any>
    ) => {
      const ss = secondScreenRef.current
      if (!ss.active || !ss.token) return
      if (secondScreenReconfigBusyRef.current) return
      if (!secondScreenFsmRef.current.canTransition(SECOND_SCREEN_STATES.RECONFIGURING)) return
      secondScreenReconfigBusyRef.current = true
      transitionSecondScreen(SECOND_SCREEN_STATES.RECONFIGURING, { width: targetW, height: targetH, orientation })
      try {
        const token = ss.token
        const fps = ss.frameRate || 60
        const codec = ss.codec || 'jpeg'
        const hiDPI = ss.hiDPI !== false
        const minSide = hiDPI ? 540 : 480
        const maxSide = hiDPI ? 2048 : 3840
        const w = Math.min(maxSide, Math.max(minSide, Math.round(targetW) & ~1))
        const h = Math.min(maxSide, Math.max(minSide, Math.round(targetH) & ~1))
        const scaleTitle =
          scaleMode === 'large' ? '大字触控' : scaleMode === 'balanced' ? '标准清晰' : scaleMode === 'compact' ? '超广空间' : ''

        const scrForSwitch = receiverScr || ss.receiverDevice
        const targetOrientModes = scrForSwitch
          ? computeTargetOrientationModes(scrForSwitch, orientation, hiDPI)
          : undefined
        if (ss.virtualDisplayId && window.easyRemoteNative?.switchVirtualDisplayMode) {
          const sw = await window.easyRemoteNative.switchVirtualDisplayMode({
            displayId: ss.virtualDisplayId,
            width: w,
            height: h,
            hiDPI,
            refreshRate: fps,
            extraModes: targetOrientModes,
          })
          const swW = Number(sw?.logicalWidth || 0)
          const swH = Number(sw?.logicalHeight || 0)
          const swSameOrient = swW > 0 && swH > 0 && (swW >= swH) === (w >= h)
          if (sw?.ok && sw.ready && swSameOrient && Math.abs(swW - w) <= 140 && Math.abs(swH - h) <= 140) {
            const actualLogW = swW
            const actualLogH = swH
            const actualPixW = Number(sw.pixelWidth || (hiDPI ? actualLogW * 2 : actualLogW))
            const actualPixH = Number(sw.pixelHeight || (hiDPI ? actualLogH * 2 : actualLogH))
            const flippedOrient = orientation !== ss.direction

            const fastState: SecondScreenState = {
              ...secondScreenRef.current,
              direction: orientation,
              width: actualLogW,
              height: actualLogH,
              pixelWidth: actualPixW,
              pixelHeight: actualPixH,
              ...(scaleMode ? { scaleMode } : {}),
              lastError: undefined,
            }
            secondScreenRef.current = fastState
            setSecondScreen(fastState)

            await window.easyRemoteNative?.reconfigureNativeMediaStream?.(`ss_${token}`, {
              width: actualPixW,
              height: actualPixH,
              displayId: ss.virtualDisplayId,
            }).catch(() => {})

            signalingRef.current?.send({
              type: 'second_screen:reconfigured',
              token,
              virtualDisplayId: ss.virtualDisplayId,
              width: actualLogW,
              height: actualLogH,
              fps,
              orientation,
            })
            if (scaleTitle || flippedOrient) {
              signalingRef.current?.send({
                type: 'second_screen:toast',
                token,
                level: 'info',
                message: flippedOrient
                  ? `已旋转为${orientation === 'landscape' ? '横屏' : '竖屏'} (${actualLogW}×${actualLogH})`
                  : `已切换「${scaleTitle}」(${actualLogW}×${actualLogH})`,
              })
            }
            pushToast(
              'success',
              flippedOrient
                ? `副屏已原地旋转为${orientation === 'landscape' ? '横屏' : '竖屏'}：${actualLogW}×${actualLogH}`
                : `副屏比例已热切换：${actualLogW}×${actualLogH}`
            )
            return
          }
        }

        stopSecondScreenFallback()
        await window.easyRemoteNative?.stopNativeMediaStream?.(`ss_${token}`).catch(() => {})
        if (ss.virtualDisplayId && window.easyRemoteNative?.removeVirtualDisplay) {
          await window.easyRemoteNative.removeVirtualDisplay(ss.virtualDisplayId).catch(() => {})
        }

        const scrForModes = receiverScr || ss.receiverDevice
        const extraModes = scrForModes ? computeScaleModesForOrientation(scrForModes, hiDPI) : undefined

        let newDisplayId = 0
        let actualLogW = w
        let actualLogH = h
        let actualPixW = hiDPI ? w * 2 : w
        let actualPixH = hiDPI ? h * 2 : h
        if (window.easyRemoteNative?.createVirtualDisplay) {
          const vres = await window.easyRemoteNative.createVirtualDisplay({
            width: w,
            height: h,
            refreshRate: fps,
            hiDPI,
            name: 'EasyRemote 无线副屏',
            extraModes,
          })
          if (vres?.ok && vres.displayId) {
            newDisplayId = vres.displayId
            actualLogW = Number(vres.logicalWidth || w)
            actualLogH = Number(vres.logicalHeight || h)
            actualPixW = Number(vres.pixelWidth || (hiDPI ? actualLogW * 2 : actualLogW))
            actualPixH = Number(vres.pixelHeight || (hiDPI ? actualLogH * 2 : actualLogH))
          }
        }
        if (newDisplayId <= 0) throw new Error(SECOND_SCREEN_DISPLAY_UNAVAILABLE)

        const updated: SecondScreenState = {
          ...secondScreenRef.current,
          direction: orientation,
          virtualDisplayId: newDisplayId,
          width: actualLogW,
          height: actualLogH,
          pixelWidth: actualPixW,
          pixelHeight: actualPixH,
          ...(scaleMode ? { scaleMode } : {}),
          framesSent: 0,
          captureEngine: 'native',
          lastError: undefined,
        }
        secondScreenRef.current = updated
        setSecondScreen(updated)

        signalingRef.current?.send({
          type: 'second_screen:reconfigured',
          token,
          virtualDisplayId: newDisplayId,
          width: actualLogW,
          height: actualLogH,
          fps,
          orientation,
        })

        await startSecondScreenCapturePipeline(token, newDisplayId, actualLogW, actualLogH, fps, codec, actualPixW, actualPixH)
        if (secondScreenRtcPeersRef.current.size > 0 && newDisplayId) {
          const nextStream = await acquireSecondScreenRtcStream(newDisplayId, actualPixW, actualPixH, fps)
          const nextTrack = nextStream?.getVideoTracks()[0]
          if (nextTrack) {
            for (const entry of secondScreenRtcPeersRef.current.values()) {
              await entry.sender?.replaceTrack(nextTrack).catch(() => {})
            }
          }
        }
        pushToast('success', `已自适应副屏：逻辑 ${actualLogW}×${actualLogH}（高清输出 ${actualPixW}×${actualPixH}）`)
      } catch {
        await stopWirelessSecondScreen(SECOND_SCREEN_DISPLAY_UNAVAILABLE)
        pushToast('error', SECOND_SCREEN_DISPLAY_UNAVAILABLE)
      } finally {
        secondScreenReconfigBusyRef.current = false
        if (secondScreenFsmRef.current.getState() === SECOND_SCREEN_STATES.RECONFIGURING && secondScreenRef.current.active) {
          const restoredState: SecondScreenFsmState =
            secondScreenRtcPeersRef.current.size > 0
              ? SECOND_SCREEN_STATES.STREAMING_RTC
              : secondScreenRef.current.captureEngine === 'electron-fallback'
                ? SECOND_SCREEN_STATES.STREAMING_FALLBACK
                : SECOND_SCREEN_STATES.STREAMING_NATIVE
          transitionSecondScreen(restoredState, { reason: 'reconfigure_complete' })
        }
        const pending = secondScreenPendingScreenRef.current
        secondScreenPendingScreenRef.current = null
        if (pending && secondScreenRef.current.active && secondScreenRef.current.resolutionMode !== 'manual') {
          const nextSpec = computeVirtualDisplaySpec(
            pending,
            secondScreenRef.current.hiDPI !== false,
            (pending.scaleMode as SecondScreenScaleMode | undefined) || secondScreenRef.current.scaleMode
          )
          const curW = Number(secondScreenRef.current.width || 0)
          const curH = Number(secondScreenRef.current.height || 0)
          if (
            Math.abs(nextSpec.width - curW) > 16 ||
            Math.abs(nextSpec.height - curH) > 16 ||
            nextSpec.orientation !== secondScreenRef.current.direction ||
            nextSpec.scaleMode !== secondScreenRef.current.scaleMode
          ) {
            void reconfigureSecondScreenRef.current?.(
              nextSpec.width,
              nextSpec.height,
              nextSpec.orientation,
              nextSpec.scaleMode,
              pending
            )
          }
        }
      }
    },
    [
      acquireSecondScreenRtcStream,
      pushToast,
      reconfigureSecondScreenRef,
      secondScreenPendingScreenRef,
      secondScreenReconfigBusyRef,
      secondScreenRef,
      secondScreenRtcPeersRef,
      setSecondScreen,
      signalingRef,
      startSecondScreenCapturePipeline,
      stopSecondScreenFallback,
      stopWirelessSecondScreen,
    ]
  )

  useEffect(() => {
    reconfigureSecondScreenRef.current = reconfigureWirelessSecondScreenDisplay
  }, [reconfigureSecondScreenRef, reconfigureWirelessSecondScreenDisplay])

  const startWirelessSecondScreen = useCallback(
    async (
      opts: {
        width?: number
        height?: number
        fps?: 60 | 120
        hiDPI?: boolean
        codec?: 'jpeg' | 'h264'
        resolutionMode?: 'auto' | 'manual'
        scaleMode?: SecondScreenScaleMode
      } = {}
    ) => {
      const fsmState = secondScreenFsmRef.current.getState()
      if (fsmState === SECOND_SCREEN_STATES.PROVISIONING || fsmState === SECOND_SCREEN_STATES.STOPPING) {
        return
      }
      if (fsmState !== SECOND_SCREEN_STATES.IDLE) {
        transitionSecondScreen(SECOND_SCREEN_STATES.STOPPING, { reason: 'restart' })
        if (!transitionSecondScreen(SECOND_SCREEN_STATES.IDLE, { reason: 'restart' })) {
          secondScreenFsmRef.current.reset(SECOND_SCREEN_STATES.IDLE)
        }
      }
      transitionSecondScreen(SECOND_SCREEN_STATES.PROVISIONING, { codec: opts.codec || 'jpeg' })
      stopSecondScreenFallback()
      const resMode = opts.resolutionMode || secondScreenRef.current.resolutionMode || 'auto'
      const nextScaleMode = opts.scaleMode || secondScreenRef.current.scaleMode || 'large'
      const baseW = opts.width || (resMode === 'auto' ? 1280 : 1920)
      const baseH = opts.height || (resMode === 'auto' ? 720 : 1200)
      const isLandscape = secondScreenRef.current.direction === 'landscape'
      const w = (isLandscape ? Math.max(baseW, baseH) : Math.min(baseW, baseH)) & ~1
      const h = (isLandscape ? Math.min(baseW, baseH) : Math.max(baseW, baseH)) & ~1
      const fps = opts.fps || secondScreenRef.current.frameRate || 60
      const codec = opts.codec || secondScreenRef.current.codec || 'jpeg'
      const hiDPI = opts.hiDPI !== undefined ? opts.hiDPI : secondScreenRef.current.hiDPI !== false

      setSecondScreen((p) => ({
        ...p,
        connecting: true,
        resolutionMode: resMode,
        scaleMode: nextScaleMode,
        hiDPI,
        codec,
        frameRate: fps,
        lastError: undefined,
      }))
      let virtualDisplayId = 0
      try {
        let actualLogW = w
        let actualLogH = h
        let actualPixW = hiDPI ? w * 2 : w
        let actualPixH = hiDPI ? h * 2 : h
        if (window.easyRemoteNative?.createVirtualDisplay) {
          const vres = await window.easyRemoteNative.createVirtualDisplay({
            width: w,
            height: h,
            refreshRate: fps,
            hiDPI,
            name: 'EasyRemote 无线副屏',
          })
          if (vres.ok && vres.displayId) {
            virtualDisplayId = vres.displayId
            actualLogW = Number(vres.logicalWidth || w)
            actualLogH = Number(vres.logicalHeight || h)
            actualPixW = Number(vres.pixelWidth || (hiDPI ? actualLogW * 2 : actualLogW))
            actualPixH = Number(vres.pixelHeight || (hiDPI ? actualLogH * 2 : actualLogH))
          }
        }
        if (virtualDisplayId <= 0) throw new Error(SECOND_SCREEN_DISPLAY_UNAVAILABLE)

        const httpBase = signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
        const resp = await createSecondScreenSession(
          { baseUrl: httpBase, signalingToken, accountToken },
          {
            hostClientId: clientId,
            virtualDisplayId,
            width: actualLogW,
            height: actualLogH,
            fps,
            orientation: secondScreenRef.current.direction,
          }
        )

        const token = resp.data?.session?.token || `ss_${Date.now()}`
        const lanUrl = resp.data?.session?.lanUrl || `${httpBase}/second-screen?token=${token}`

        const nextState: SecondScreenState = {
          ...secondScreenRef.current,
          active: true,
          connecting: false,
          token,
          lanUrl,
          virtualDisplayId,
          width: actualLogW,
          height: actualLogH,
          pixelWidth: actualPixW,
          pixelHeight: actualPixH,
          hiDPI,
          codec,
          frameRate: fps,
          resolutionMode: resMode,
          scaleMode: nextScaleMode,
          framesSent: 0,
          captureEngine: 'native',
          lastError: undefined,
          clientConnected: false,
          receiverDevice: undefined,
        }
        secondScreenRef.current = nextState
        setSecondScreen(nextState)

        await startSecondScreenCapturePipeline(token, virtualDisplayId, actualLogW, actualLogH, fps, codec, actualPixW, actualPixH)
        pushToast('success', '无线副屏已启动，扫码即可扩展')
      } catch (err: any) {
        if (virtualDisplayId > 0 && secondScreenRef.current.virtualDisplayId === virtualDisplayId) {
          await stopWirelessSecondScreen(err?.message || '启动无线副屏失败')
          pushToast('error', err?.message || '启动无线副屏失败')
          return
        }
        if (virtualDisplayId > 0) {
          await window.easyRemoteNative?.removeVirtualDisplay?.(virtualDisplayId).catch(() => {})
        }
        if (!transitionSecondScreen(SECOND_SCREEN_STATES.IDLE, { reason: 'start_failed' })) {
          secondScreenFsmRef.current.reset(SECOND_SCREEN_STATES.IDLE)
        }
        setSecondScreen((p) => ({
          ...p,
          connecting: false,
          active: false,
          lastError: err?.message || '启动无线副屏失败',
        }))
        pushToast('error', `启动无线副屏失败：${err?.message || '未知错误'}`)
      }
    },
    [
      clientId,
      pushToast,
      secondScreenRef,
      setSecondScreen,
      signalingRef,
      signalingToken,
      accountToken,
      startSecondScreenCapturePipeline,
      stopSecondScreenFallback,
      stopWirelessSecondScreen,
    ]
  )

  const setSecondScreenScaleMode = useCallback(
    async (mode: SecondScreenScaleMode) => {
      setSecondScreen((p) => ({ ...p, scaleMode: mode }))
      const ss = secondScreenRef.current
      if (ss.active && ss.resolutionMode !== 'manual' && ss.receiverDevice) {
        const spec = computeVirtualDisplaySpec(ss.receiverDevice, ss.hiDPI !== false, mode)
        await reconfigureWirelessSecondScreenDisplay(spec.width, spec.height, spec.orientation, mode, ss.receiverDevice)
      }
    },
    [reconfigureWirelessSecondScreenDisplay, secondScreenRef, setSecondScreen]
  )

  const flipSecondScreenOrientation = useCallback(async () => {
    const nextDir = secondScreenRef.current.direction === 'landscape' ? 'portrait' : 'landscape'
    const wasActive = secondScreenRef.current.active
    const oldW = secondScreenRef.current.width || 1280
    const oldH = secondScreenRef.current.height || 720
    setSecondScreen((p) => ({ ...p, direction: nextDir }))
    if (wasActive) {
      await reconfigureWirelessSecondScreenDisplay(oldH, oldW, nextDir)
    }
  }, [reconfigureWirelessSecondScreenDisplay, secondScreenRef, setSecondScreen])

  const connectSecondScreen = useCallback(
    (targetId: string) => {
      setSecondScreen((prev) => ({ ...prev, connectedTargetId: targetId }))
      startWirelessSecondScreen()
    },
    [setSecondScreen, startWirelessSecondScreen]
  )

  const disconnectSecondScreen = useCallback(() => {
    stopWirelessSecondScreen()
  }, [stopWirelessSecondScreen])

  const getSecondScreenFsmState = useCallback(() => {
    return secondScreenFsmRef.current.getState()
  }, [])

  return {
    getSecondScreenFsmState,
    stopSecondScreenFallback,
    startSecondScreenElectronFallback,
    stopSecondScreenRtcPeers,
    acquireSecondScreenRtcStream,
    handleSecondScreenRtcSignal,
    startSecondScreenCapturePipeline,
    reconfigureWirelessSecondScreenDisplay,
    startWirelessSecondScreen,
    setSecondScreenScaleMode,
    stopWirelessSecondScreen,
    flipSecondScreenOrientation,
    connectSecondScreen,
    disconnectSecondScreen,
  }
}
