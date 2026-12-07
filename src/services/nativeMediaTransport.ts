import {
  FEC_MAGIC_0,
  FEC_MAGIC_1,
  computeFecParityCount,
  decodeFecBlock,
  encodeFecParityShards,
  unpackFecPacket,
  type UnpackedFecPacket,
} from '../../shared/fecCodec.mjs'
import { buildWsAuthProtocols, splitWsAuthUrl } from '../../shared/wsAuth.mjs'

/**
 * Zero-Base64 binary media transport over `/api/v1/tunnel-ws` and fragmented WebRTC media DataChannels
 * with optional striped XOR Block FEC for packet-loss recovery.
 */

export interface NativeMediaPacket {
  streamId?: string
  packetType: number
  codecId: number
  timestampMs: number
  bytes?: Uint8Array
  base64?: string
  framesSent?: number
  status?: Record<string, any>
}

export const BINARY_MEDIA_MAGIC_0 = 0xe5
export const BINARY_MEDIA_MAGIC_1 = 0x52
export const BINARY_MEDIA_FRAG_HEADER_BYTES = 12
export const BINARY_MEDIA_FRAG_CHUNK_BYTES = 60 * 1024

export function unpackTunnelMediaFrame(buffer: ArrayBuffer | Uint8Array): NativeMediaPacket | null {
  const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (view.byteLength < 6) return null
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength)
  const packetType = view[0]
  const codecId = view[1]
  const timestampMs = dv.getUint32(2, false)
  const bytes = view.subarray(6)
  return {
    packetType,
    codecId,
    timestampMs,
    bytes,
  }
}

export function splitWebRtcBinaryFragments(
  packetType: number,
  codecId: number,
  timestampMs: number,
  bytes: Uint8Array,
  frameSeq: number,
  chunkBytes = BINARY_MEDIA_FRAG_CHUNK_BYTES
): Uint8Array<ArrayBuffer>[] {
  const totalLen = bytes.byteLength
  const fragTotal = Math.max(1, Math.ceil(totalLen / chunkBytes))
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0 || fragTotal > 255) throw new RangeError('Frame exceeds the fragment header capacity')
  const out: Uint8Array<ArrayBuffer>[] = []
  const seq16 = frameSeq & 0xffff
  for (let i = 0; i < fragTotal; i++) {
    const start = i * chunkBytes
    const end = Math.min(totalLen, start + chunkBytes)
    const slice = bytes.subarray(start, end)
    const chunk = new Uint8Array(BINARY_MEDIA_FRAG_HEADER_BYTES + slice.byteLength)
    const dv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    chunk[0] = BINARY_MEDIA_MAGIC_0
    chunk[1] = BINARY_MEDIA_MAGIC_1
    chunk[2] = packetType & 0xff
    chunk[3] = codecId & 0xff
    chunk[4] = i & 0xff
    chunk[5] = fragTotal & 0xff
    dv.setUint16(6, seq16, false)
    dv.setUint32(8, timestampMs >>> 0, false)
    chunk.set(slice, BINARY_MEDIA_FRAG_HEADER_BYTES)
    out.push(chunk)
  }
  return out
}

export function splitWebRtcBinaryFragmentsWithFec(
  packetType: number,
  codecId: number,
  timestampMs: number,
  bytes: Uint8Array,
  frameSeq: number,
  lossRate = 0,
  chunkBytes = BINARY_MEDIA_FRAG_CHUNK_BYTES
): Uint8Array<ArrayBuffer>[] {
  const fragments = splitWebRtcBinaryFragments(packetType, codecId, timestampMs, bytes, frameSeq, chunkBytes)
  const parityCount = computeFecParityCount(fragments.length, lossRate)
  if (parityCount <= 0) {
    return fragments
  }
  const shardBodies = fragments.map((frag) => frag.subarray(BINARY_MEDIA_FRAG_HEADER_BYTES))
  const parityPackets = encodeFecParityShards(shardBodies, {
    parityCount,
    seq: frameSeq,
    packetType,
    codecId,
    timestampMs,
  }) as Uint8Array<ArrayBuffer>[]
  return [...fragments, ...parityPackets]
}

interface PendingOrderedFrame {
  packetType: number
  codecId: number
  timestampMs: number
  total: number
  parts: (Uint8Array | null)[]
  parities: Map<number, UnpackedFecPacket>
  received: number
  ts: number
}

export class WebRtcBinaryMediaReassembler {
  private sequence: number | null = null
  private pendingUnordered: {
    packetType: number
    codecId: number
    timestampMs: number
    parts: (Uint8Array | undefined)[]
    parities: Map<number, UnpackedFecPacket>
    received: number
    deadline: number
  } | null = null
  private timeout?: ReturnType<typeof setTimeout>
  private waitingForKey = true

  private pendingOrdered = new Map<number, PendingOrderedFrame>()
  private completedSeqs = new Map<number, number>()
  private fecRecoveredFrames = 0
  private fecRecoveredShards = 0

  // Only the dedicated video channel has a contiguous, unreliable video sequence.
  // Legacy binary channels carry interleaved PCM and video with reliable delivery.
  constructor(private readonly options: { ordered?: boolean; onVideoLoss?: () => void } = {}) {}

  private discardPartial() {
    if (this.timeout !== undefined) clearTimeout(this.timeout)
    this.timeout = undefined
    this.pendingUnordered = null
  }

  private lostFrame() {
    this.discardPartial()
    this.waitingForKey = true
    this.options.onVideoLoss?.()
  }

  private mergeShards(
    packetType: number,
    codecId: number,
    timestampMs: number,
    parts: (Uint8Array | null | undefined)[]
  ): NativeMediaPacket | null {
    let totalBytes = 0
    for (const p of parts) {
      if (!p) return null
      totalBytes += p.byteLength
    }
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const p of parts) {
      merged.set(p!, offset)
      offset += p!.byteLength
    }
    return { packetType, codecId, timestampMs, bytes: merged }
  }

  private pruneOrderedEntries(now: number) {
    if (this.pendingOrdered.size > 16) {
      for (const [k, v] of this.pendingOrdered.entries()) {
        if (now - v.ts > 2000) this.pendingOrdered.delete(k)
      }
    }
    if (this.completedSeqs.size > 128) {
      for (const [k, ts] of this.completedSeqs.entries()) {
        if (now - ts > 3000) this.completedSeqs.delete(k)
      }
    }
  }

  push(raw: ArrayBuffer | Uint8Array): NativeMediaPacket | null {
    const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw)

    if (!this.options.ordered) {
      return this.pushUnordered(view)
    }

    const now = Date.now()
    this.pruneOrderedEntries(now)

    if (view.byteLength >= 16 && view[0] === FEC_MAGIC_0 && view[1] === FEC_MAGIC_1) {
      const parity = unpackFecPacket(view)
      if (!parity || this.completedSeqs.has(parity.seq)) return null

      let entry = this.pendingOrdered.get(parity.seq)
      if (!entry || entry.total !== parity.dataCount) {
        entry = {
          packetType: parity.packetType,
          codecId: parity.codecId,
          timestampMs: parity.timestampMs,
          total: parity.dataCount,
          parts: new Array(parity.dataCount).fill(null),
          parities: new Map(),
          received: 0,
          ts: now,
        }
        this.pendingOrdered.set(parity.seq, entry)
      }
      entry.parities.set(parity.parityIdx, parity)

      if (entry.received < entry.total) {
        const decoded = decodeFecBlock(entry.parts, entry.parities)
        if (decoded.recoveredCount > 0) {
          entry.parts = decoded.dataShards
          entry.received = entry.parts.filter(Boolean).length
          this.fecRecoveredShards += decoded.recoveredCount
        }
        if (decoded.complete) {
          this.pendingOrdered.delete(parity.seq)
          this.completedSeqs.set(parity.seq, now)
          this.fecRecoveredFrames += 1
          return this.mergeShards(entry.packetType, entry.codecId, entry.timestampMs, entry.parts)
        }
      }
      return null
    }

    if (view.byteLength < BINARY_MEDIA_FRAG_HEADER_BYTES) return null
    if (view[0] !== BINARY_MEDIA_MAGIC_0 || view[1] !== BINARY_MEDIA_MAGIC_1) return null

    const dv = new DataView(view.buffer, view.byteOffset, view.byteLength)
    const packetType = view[2]
    const codecId = view[3]
    const fragIdx = view[4]
    const fragTotal = Math.max(1, view[5])
    if (fragIdx >= fragTotal) return null
    const seq = dv.getUint16(6, false)
    const timestampMs = dv.getUint32(8, false)
    const body = view.subarray(BINARY_MEDIA_FRAG_HEADER_BYTES)

    if (fragTotal === 1 && fragIdx === 0) {
      return { packetType, codecId, timestampMs, bytes: body }
    }

    if (this.completedSeqs.has(seq)) return null

    let entry = this.pendingOrdered.get(seq)
    if (!entry || entry.total !== fragTotal) {
      entry = {
        packetType,
        codecId,
        timestampMs,
        total: fragTotal,
        parts: new Array(fragTotal).fill(null),
        parities: new Map(),
        received: 0,
        ts: now,
      }
      this.pendingOrdered.set(seq, entry)
    }

    if (entry.parts[fragIdx] === null) {
      entry.parts[fragIdx] = body
      entry.received += 1
    }

    if (entry.received < entry.total && entry.parities.size > 0) {
      const decoded = decodeFecBlock(entry.parts, entry.parities)
      if (decoded.recoveredCount > 0) {
        entry.parts = decoded.dataShards
        entry.received = entry.parts.filter(Boolean).length
        this.fecRecoveredShards += decoded.recoveredCount
      }
      if (decoded.complete) {
        this.pendingOrdered.delete(seq)
        this.completedSeqs.set(seq, now)
        this.fecRecoveredFrames += 1
        return this.mergeShards(entry.packetType, entry.codecId, entry.timestampMs, entry.parts)
      }
    }

    if (entry.received < entry.total) return null
    this.pendingOrdered.delete(seq)
    this.completedSeqs.set(seq, now)
    return this.mergeShards(entry.packetType, entry.codecId, entry.timestampMs, entry.parts)
  }

  private pushUnordered(view: Uint8Array): NativeMediaPacket | null {
    const now = performance.now()
    if (this.pendingUnordered && now >= this.pendingUnordered.deadline) {
      this.lostFrame()
    }

    // Opportunistic FEC recovery on the active unordered video frame
    if (view.length >= 16 && view[0] === FEC_MAGIC_0 && view[1] === FEC_MAGIC_1) {
      const parity = unpackFecPacket(view)
      const frame = this.pendingUnordered
      if (!parity || !frame || this.sequence !== parity.seq || frame.parts.length !== parity.dataCount) {
        return null
      }
      frame.parities.set(parity.parityIdx, parity)
      const nullableParts = frame.parts.map((p) => p ?? null)
      const decoded = decodeFecBlock(nullableParts, frame.parities)
      if (decoded.recoveredCount > 0) {
        frame.parts = decoded.dataShards.map((p) => p ?? undefined)
        frame.received = frame.parts.filter(Boolean).length
        this.fecRecoveredShards += decoded.recoveredCount
      }
      if (decoded.complete) {
        const pkt = this.mergeShards(frame.packetType, frame.codecId, frame.timestampMs, frame.parts)
        this.discardPartial()
        this.waitingForKey = false
        this.fecRecoveredFrames += 1
        return pkt
      }
      return null
    }

    if (
      view.length < BINARY_MEDIA_FRAG_HEADER_BYTES ||
      view[0] !== BINARY_MEDIA_MAGIC_0 ||
      view[1] !== BINARY_MEDIA_MAGIC_1
    ) {
      return null
    }

    const dv = new DataView(view.buffer, view.byteOffset, view.byteLength)
    const [packetType, codecId, index, total] = view.subarray(2, 6)
    if (!total || index >= total) return null
    const seq = dv.getUint16(6, false)
    const timestampMs = dv.getUint32(8, false)
    const body = view.subarray(BINARY_MEDIA_FRAG_HEADER_BYTES)

    if (seq !== this.sequence) {
      if (this.sequence !== null) {
        const distance = (seq - this.sequence) & 0xffff
        if (distance >= 0x8000) return null // late frame, including across 16-bit wrap
        if (distance > 1 || this.pendingUnordered) {
          this.waitingForKey = true
        }
      }
      this.discardPartial()
      this.sequence = seq
      if (this.waitingForKey && packetType === 2) {
        this.options.onVideoLoss?.()
        return null
      }
      if (total === 1) {
        this.waitingForKey = false
        return { packetType, codecId, timestampMs, bytes: body }
      }
      this.pendingUnordered = {
        packetType,
        codecId,
        timestampMs,
        parts: new Array(total),
        parities: new Map(),
        received: 0,
        deadline: now + 120,
      }
      this.timeout = setTimeout(() => this.lostFrame(), 120)
    }

    const frame = this.pendingUnordered
    if (!frame || frame.parts[index]) return null
    if (
      frame.parts.length !== total ||
      frame.timestampMs !== timestampMs ||
      frame.packetType !== packetType ||
      frame.codecId !== codecId
    ) {
      this.lostFrame()
      return null
    }

    frame.parts[index] = body
    frame.received += 1

    if (frame.received < total && frame.parities.size > 0) {
      const decoded = decodeFecBlock(
        frame.parts.map((p) => p ?? null),
        frame.parities
      )
      if (decoded.recoveredCount > 0) {
        frame.parts = decoded.dataShards.map((p) => p ?? undefined)
        frame.received = frame.parts.filter(Boolean).length
        this.fecRecoveredShards += decoded.recoveredCount
      }
      if (decoded.complete) {
        const pkt = this.mergeShards(packetType, codecId, timestampMs, frame.parts)
        this.discardPartial()
        this.waitingForKey = false
        this.fecRecoveredFrames += 1
        return pkt
      }
    }

    if (frame.received !== total) return null

    const pkt = this.mergeShards(packetType, codecId, timestampMs, frame.parts)
    this.discardPartial()
    this.waitingForKey = false
    return pkt
  }

  getStats() {
    return {
      pendingFrames: this.options.ordered ? this.pendingOrdered.size : this.pendingUnordered ? 1 : 0,
      fecRecoveredFrames: this.fecRecoveredFrames,
      fecRecoveredShards: this.fecRecoveredShards,
    }
  }

  clear() {
    this.discardPartial()
    this.sequence = null
    this.waitingForKey = true
    this.pendingOrdered.clear()
    this.completedSeqs.clear()
  }
}

/** Y1 L3: decrypts tunnel records in arrival order (tunnelCryptoWeb opener). */
export interface TunnelRecordOpener {
  open(record: Uint8Array): Promise<{ type: number; plaintext: Uint8Array }>
}

export class NativeMediaTransportClient {
  private ws: WebSocket | null = null
  private closed = false
  /** Y1 L3 (networking.md D7): set when the session is bound; every frame is then an AES-GCM record. */
  private opener: Promise<TunnelRecordOpener> | null = null
  private openChain: Promise<void> = Promise.resolve()

  /** Call before connect(). A frame that fails to decrypt closes the tunnel: nothing unauthenticated is decoded. */
  enableDecryption(opener: Promise<TunnelRecordOpener>) {
    this.opener = opener
  }

  get encrypted(): boolean {
    return Boolean(this.opener)
  }

  connect(
    url: string,
    onPacket: (pkt: NativeMediaPacket) => void,
    onStateChange?: (connected: boolean) => void
  ) {
    this.close()
    if (!url) return
    this.closed = false
    // Credentials ride in the subprotocol list, never in the URL that goes on the wire.
    const target = splitWsAuthUrl(url)
    const protocols = buildWsAuthProtocols(target)
    const ws = protocols.length > 0 ? new WebSocket(target.url, protocols) : new WebSocket(target.url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    ws.onopen = () => {
      if (this.closed || this.ws !== ws) return
      onStateChange?.(true)
    }

    ws.onmessage = (ev) => {
      if (this.closed || this.ws !== ws) return
      if (!(ev.data instanceof ArrayBuffer)) return
      const openerP = this.opener
      if (!openerP) {
        const pkt = unpackTunnelMediaFrame(ev.data)
        if (pkt) onPacket(pkt)
        return
      }
      const record = new Uint8Array(ev.data)
      this.openChain = this.openChain.then(async () => {
        if (this.closed || this.ws !== ws) return
        try {
          const { plaintext } = await (await openerP).open(record)
          const pkt = unpackTunnelMediaFrame(plaintext)
          if (pkt && !this.closed && this.ws === ws) onPacket(pkt)
        } catch {
          // Forged, replayed, reordered or plaintext: close rather than decode anything unauthenticated.
          try {
            ws.close(4401, 'e2e_record_rejected')
          } catch {
            // ignore close error
          }
        }
      })
    }

    ws.onerror = () => {
      if (this.ws === ws) onStateChange?.(false)
    }

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null
        onStateChange?.(false)
      }
    }
  }

  isOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN)
  }

  close() {
    this.closed = true
    if (this.ws) {
      try {
        this.ws.close(1000, 'controller_closed')
      } catch {
        // ignore close error
      }
      this.ws = null
    }
  }
}
