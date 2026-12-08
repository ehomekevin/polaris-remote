/**
 * Hardware-accelerated WebCodecs H.264/HEVC VideoDecoder + WebGL2 CAS Renderer
 * + WebAudio 48kHz Int16 PCM player consuming zero-Base64 binary or base64 fallback packets.
 */
import { VideoRendererKind, WebGLVideoRenderer } from './webglVideoRenderer'

export interface MediaPacketPayload {
  route?: 'rtc' | 'tunnel' | 'signaling'
  packetType: number // 1=key, 2=delta, 3=jpeg, 4=audio
  codecId: number // 1=h264, 2=hevc, 3=jpeg, 4=pcm, 5=hevc_hdr10, 6=hevc_444, 7=ima_adpcm_stereo_48k
  timestampMs: number
  base64?: string
  bytes?: Uint8Array
}

export async function detectPreferredNativeCodec(): Promise<'hevc' | 'h264' | null> {
  if (typeof VideoDecoder === 'undefined') return null
  if (typeof VideoDecoder.isConfigSupported === 'function') {
    for (const hevcCodec of ['hvc1.1.6.L120.90', 'hev1.1.6.L120.90']) {
      try {
        const support = await VideoDecoder.isConfigSupported({
          codec: hevcCodec,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
        } as any)
        if (support?.supported) return 'hevc'
      } catch {
        // try next
      }
    }
    for (const avcCodec of ['avc1.640033', 'avc1.42E01F']) {
      try {
        const support = await VideoDecoder.isConfigSupported({
          codec: avcCodec,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
        } as any)
        if (support?.supported) return 'h264'
      } catch {
        // try next
      }
    }
    return null
  }
  return 'h264'
}

export interface DecodedFrameMeta {
  decodeRenderMs?: number
  rendererKind: VideoRendererKind
  displayP3: boolean
  codecId: number
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export class NativeMediaDecoder {
  private decoder: VideoDecoder | null = null
  private currentCodec = ''
  private waitingForKey = true
  private canvas: HTMLCanvasElement | null = null
  private renderer = new WebGLVideoRenderer()
  private onFrameInfo?: (w: number, h: number, approxBytes: number, meta?: DecodedFrameMeta) => void
  private lastChunkBytes = 0
  private onNeedKeyframe?: () => void
  private sampleStartedAt = -Infinity
  private sampleTimestamp = -1
  private activeCodecId = 1

  constructor(onFrameInfo?: (w: number, h: number, approxBytes: number, meta?: DecodedFrameMeta) => void, onNeedKeyframe?: () => void) {
    this.onNeedKeyframe = onNeedKeyframe
    this.onFrameInfo = onFrameInfo
  }

  attachCanvas(canvas: HTMLCanvasElement | null) {
    this.canvas = canvas
    this.renderer.attachCanvas(canvas)
  }

  setSharpness(level01: number) {
    this.renderer.setSharpness(level01)
  }

  getRendererKind(): VideoRendererKind {
    return this.renderer.getRendererKind()
  }

  isDisplayP3(): boolean {
    return this.renderer.isDisplayP3()
  }

  prepareCanvasForCapture(): boolean {
    return this.renderer.redrawLastFrame()
  }

  private ensureDecoder(codecId: number): VideoDecoder | null {
    if (typeof VideoDecoder === 'undefined') return null
    const isHevc = codecId === 2 || codecId === 5 || codecId === 6
    const codecStr =
      codecId === 5
        ? 'hvc1.2.4.L120.90' // HEVC Main10 HDR10
        : codecId === 6
          ? 'hvc1.4.10.L120.90' // HEVC RExt 4:4:4
          : codecId === 2
            ? 'hvc1.1.6.L120.90'
            : 'avc1.640033'
    if (this.decoder && this.currentCodec === codecStr && this.decoder.state === 'configured') {
      return this.decoder
    }
    this.closeDecoderOnly()
    this.currentCodec = codecStr
    this.waitingForKey = true
    this.decoder = new VideoDecoder({
      output: (frame) => {
        if (this.canvas) {
          this.renderer.renderFrame(frame, frame.displayWidth, frame.displayHeight)
          this.onFrameInfo?.(frame.displayWidth, frame.displayHeight, this.lastChunkBytes, {
            decodeRenderMs: frame.timestamp === this.sampleTimestamp ? performance.now() - this.sampleStartedAt : undefined,
            rendererKind: this.renderer.getRendererKind(),
            displayP3: this.renderer.isDisplayP3(),
            codecId: this.activeCodecId,
          })
          this.lastChunkBytes = 0
        }
        frame.close()
      },
      error: () => {
        this.waitingForKey = true
        this.closeDecoderOnly()
        this.onNeedKeyframe?.()
      },
    })
    const cfg: any = isHevc
      ? {
          codec: codecStr,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
          hevc: { format: 'annexb' },
        }
      : {
          codec: codecStr,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
          avc: { format: 'annexb' },
        }
    try {
      this.decoder.configure(cfg)
    } catch {
      try {
        this.decoder.configure({
          codec: isHevc ? 'hvc1.1.6.L120.90' : 'avc1.42E01F',
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
          ...(isHevc ? { hevc: { format: 'annexb' } } : { avc: { format: 'annexb' } }),
        } as any)
      } catch {
        this.decoder.configure({
          codec: isHevc ? 'hev1.1.6.L120.90' : 'avc1.42E01F',
          optimizeForLatency: true,
          ...(isHevc ? { hevc: { format: 'annexb' } } : { avc: { format: 'annexb' } }),
        } as any)
      }
    }
    return this.decoder
  }

  decodeVideoPacket(pkt: MediaPacketPayload) {
    if (pkt.packetType === 3 || pkt.codecId === 3) {
      if (!this.canvas) return
      let srcUrl = ''
      let approxLen = 0
      let revokeBlob = false
      if (pkt.bytes && pkt.bytes.byteLength > 0) {
        approxLen = pkt.bytes.byteLength
        const copy = new Uint8Array(pkt.bytes.byteLength)
        copy.set(pkt.bytes)
        srcUrl = URL.createObjectURL(new Blob([copy], { type: 'image/jpeg' }))
        revokeBlob = true
      } else if (pkt.base64) {
        approxLen = Math.round((pkt.base64.length * 3) / 4)
        srcUrl = pkt.base64.startsWith('data:') ? pkt.base64 : `data:image/jpeg;base64,${pkt.base64}`
      } else {
        return
      }
      const img = new Image()
      img.onload = () => {
        if (this.canvas) {
          this.renderer.renderFrame(img, img.width, img.height)
          this.onFrameInfo?.(img.width, img.height, approxLen, {
            rendererKind: this.renderer.getRendererKind(),
            displayP3: this.renderer.isDisplayP3(),
            codecId: 3,
          })
        }
        if (revokeBlob) URL.revokeObjectURL(srcUrl)
      }
      img.onerror = () => {
        if (revokeBlob) URL.revokeObjectURL(srcUrl)
      }
      img.src = srcUrl
      return
    }

    const isKey = pkt.packetType === 1
    if (this.waitingForKey && !isKey) return

    this.activeCodecId = pkt.codecId
    const dec = this.ensureDecoder(pkt.codecId)
    if (!dec) return
    if (isKey) this.waitingForKey = false
    const bytes = pkt.bytes && pkt.bytes.byteLength > 0 ? pkt.bytes : pkt.base64 ? base64ToUint8(pkt.base64) : null
    if (!bytes) return
    this.lastChunkBytes += bytes.byteLength
    // Sample a matching frame with one receiver clock, independent of host clock skew.
    const now = performance.now()
    if (now - this.sampleStartedAt >= 1000) {
      this.sampleStartedAt = now
      this.sampleTimestamp = pkt.timestampMs * 1000
    }
    try {
      dec.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: pkt.timestampMs * 1000,
          data: bytes,
        })
      )
    } catch {
      this.waitingForKey = true
      this.onNeedKeyframe?.()
    }
  }

  private closeDecoderOnly() {
    if (this.decoder) {
      try {
        this.decoder.close()
      } catch {
        // ignore
      }
      this.decoder = null
    }
  }

  dispose() {
    this.closeDecoderOnly()
    this.renderer.dispose()
    this.canvas = null
    this.waitingForKey = true
  }
}

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
  34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
  157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
  724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
  3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
]

function decodeImaNibble(nibble: number, state: { predictor: number; index: number }): number {
  const step = IMA_STEP_TABLE[state.index]
  let delta = step >> 3
  if (nibble & 4) delta += step
  if (nibble & 2) delta += step >> 1
  if (nibble & 1) delta += step >> 2
  let pred = state.predictor + (nibble & 8 ? -delta : delta)
  if (pred > 32767) pred = 32767
  else if (pred < -32768) pred = -32768
  state.predictor = pred
  let idx = state.index + IMA_INDEX_TABLE[nibble]
  if (idx < 0) idx = 0
  else if (idx > 88) idx = 88
  state.index = idx
  return pred / 32768
}

export function computeAdaptiveAudioSchedule({
  nowSec,
  nextTimeSec,
  targetBufferSec = 0.04,
  maxDriftSec = 0.22,
}: {
  nowSec: number
  nextTimeSec: number
  targetBufferSec?: number
  maxDriftSec?: number
}): { startAtSec: number; resynced: boolean } {
  const safeTarget = Math.max(0.025, Math.min(0.15, Number(targetBufferSec) || 0.04))
  const driftCap = Math.max(safeTarget * 2.5, Number(maxDriftSec) || 0.22)
  if (!Number.isFinite(nextTimeSec) || nextTimeSec < nowSec - 0.005 || nextTimeSec > nowSec + driftCap) {
    return { startAtSec: nowSec + safeTarget, resynced: true }
  }
  return { startAtSec: nextTimeSec, resynced: false }
}

export class NativeAudioPlayer {
  private ctx: AudioContext | null = null
  private gain: GainNode | null = null
  private activeSources = new Set<AudioBufferSourceNode>()
  private nextTime = 0
  private lastArrivalMs = 0
  private jitterSec = 0.01
  private targetBufferSec = 0.04
  private enabled = true
  private volume = 0.75

  setConfig(enabled: boolean, volumePercent: number) {
    this.enabled = enabled
    this.volume = Math.max(0, Math.min(1, volumePercent / 100))
    if (this.gain) {
      this.gain.gain.value = this.enabled ? this.volume : 0
    }
  }

  /**
   * Unlocks WebAudio inside a user touch/click gesture on iOS/Android mobile browsers.
   */
  unlock(sampleRate = 48000) {
    const ctx = this.ensureContext(sampleRate)
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {})
    }
  }

  private ensureContext(sampleRate = 48000): AudioContext | null {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
      if (!AudioCtx) return null
      this.ctx = new AudioCtx({ sampleRate })
      this.gain = this.ctx.createGain()
      this.gain.gain.value = this.enabled ? this.volume : 0
      this.gain.connect(this.ctx.destination)
      this.nextTime = this.ctx.currentTime + 0.04
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {})
    }
    return this.ctx
  }

  private scheduleBuffer(ctx: AudioContext, audioBuf: AudioBuffer) {
    const nowMs = performance.now()
    if (this.lastArrivalMs > 0) {
      const intervalSec = (nowMs - this.lastArrivalMs) / 1000
      const deltaJitter = Math.abs(intervalSec - audioBuf.duration)
      if (deltaJitter < 0.25) {
        this.jitterSec = this.jitterSec * 0.85 + deltaJitter * 0.15
      }
    }
    this.lastArrivalMs = nowMs
    this.targetBufferSec = Math.max(0.035, Math.min(0.12, 0.035 + this.jitterSec * 2.2))

    const src = ctx.createBufferSource()
    src.buffer = audioBuf
    src.connect(this.gain!)
    this.activeSources.add(src)
    src.onended = () => {
      this.activeSources.delete(src)
      try {
        src.disconnect()
      } catch {
        // ignore disconnect errors
      }
    }

    const now = ctx.currentTime
    const sched = computeAdaptiveAudioSchedule({
      nowSec: now,
      nextTimeSec: this.nextTime,
      targetBufferSec: this.targetBufferSec,
      maxDriftSec: Math.max(0.22, this.targetBufferSec * 2.6),
    })
    this.nextTime = sched.startAtSec
    src.start(this.nextTime)
    this.nextTime += audioBuf.duration
  }

  feedPcmInt16Bytes(bytes: Uint8Array, sampleRate = 48000, channels = 2) {
    if (!this.enabled || !bytes || bytes.byteLength === 0) return
    const ctx = this.ensureContext(sampleRate)
    if (!ctx) return
    const ch = channels === 1 ? 1 : 2
    const sampleFrames = Math.floor(bytes.byteLength / (2 * ch))
    if (sampleFrames <= 0) return

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const audioBuf = ctx.createBuffer(2, sampleFrames, sampleRate)
    const left = audioBuf.getChannelData(0)
    const right = audioBuf.getChannelData(1)
    for (let i = 0; i < sampleFrames; i++) {
      if (ch === 1) {
        const s = view.getInt16(i * 2, true) / 32768
        left[i] = s
        right[i] = s
      } else {
        left[i] = view.getInt16(i * 4, true) / 32768
        right[i] = view.getInt16(i * 4 + 2, true) / 32768
      }
    }
    this.scheduleBuffer(ctx, audioBuf)
  }

  feedPcmInt16Base64(base64: string, sampleRate = 48000, channels = 2) {
    if (!this.enabled || !base64) return
    this.feedPcmInt16Bytes(base64ToUint8(base64), sampleRate, channels)
  }

  feedImaAdpcmBytes(bytes: Uint8Array, sampleRate = 48000) {
    if (!this.enabled || !bytes || bytes.byteLength < 12) return
    const ctx = this.ensureContext(sampleRate)
    if (!ctx) return
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const declaredFrames = view.getUint32(8, true)
    const maxFrames = 1 + Math.max(0, bytes.byteLength - 12)
    const sampleFrames = Math.min(declaredFrames, maxFrames)
    if (sampleFrames <= 0) return

    const leftState = {
      predictor: view.getInt16(0, true),
      index: Math.max(0, Math.min(88, bytes[2])),
    }
    const rightState = {
      predictor: view.getInt16(4, true),
      index: Math.max(0, Math.min(88, bytes[6])),
    }

    const audioBuf = ctx.createBuffer(2, sampleFrames, sampleRate)
    const left = audioBuf.getChannelData(0)
    const right = audioBuf.getChannelData(1)
    left[0] = leftState.predictor / 32768
    right[0] = rightState.predictor / 32768
    for (let i = 1; i < sampleFrames; i++) {
      const packed = bytes[12 + (i - 1)]
      left[i] = decodeImaNibble(packed & 0x0f, leftState)
      right[i] = decodeImaNibble((packed >> 4) & 0x0f, rightState)
    }
    this.scheduleBuffer(ctx, audioBuf)
  }

  feedImaAdpcmBase64(base64: string, sampleRate = 48000) {
    if (!this.enabled || !base64) return
    this.feedImaAdpcmBytes(base64ToUint8(base64), sampleRate)
  }

  reset() {
    for (const src of Array.from(this.activeSources)) {
      try {
        src.onended = null
        src.stop()
      } catch {
        // ignore already stopped sources
      }
      try {
        src.disconnect()
      } catch {
        // ignore
      }
    }
    this.activeSources.clear()
    this.nextTime = 0
    this.lastArrivalMs = 0
    this.jitterSec = 0.01
    this.targetBufferSec = 0.04
  }

  dispose() {
    this.reset()
    if (this.ctx) {
      this.ctx.close().catch(() => {})
      this.ctx = null
      this.gain = null
    }
  }
}
