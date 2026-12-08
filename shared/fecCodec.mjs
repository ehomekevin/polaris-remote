export const FEC_MAGIC_0 = 0xe5
export const FEC_MAGIC_1 = 0x53
export const FEC_HEADER_BYTES = 16

/**
 * Computes adaptive FEC parity shard count from data shard count and observed loss ratio.
 * Returns 0 on clean links (<1% loss) or single-shard frames so overhead stays zero when not needed.
 */
export function computeFecParityCount(dataShardCount, lossRate = 0) {
  const n = Math.max(0, Math.floor(Number(dataShardCount) || 0))
  const loss = Math.max(0, Math.min(1, Number(lossRate) || 0))
  if (n < 2 || loss < 0.01) return 0
  if (loss < 0.05) return 1
  if (loss < 0.12) return Math.min(2, n)
  return Math.min(4, n, Math.max(2, Math.ceil(n * Math.min(0.4, loss * 2))))
}

/**
 * Encodes striped XOR parity packets over `dataShards` (Uint8Array[]).
 * Stripe `p` covers indices `i % parityCount === p`, enabling recovery of up to `parityCount`
 * contiguous or multi-shard losses (1 missing shard per stripe).
 */
export function encodeFecParityShards(
  dataShards,
  { parityCount = 1, seq = 0, packetType = 1, codecId = 1, timestampMs = 0 } = {}
) {
  if (!Array.isArray(dataShards) || dataShards.length < 2) return []
  const dataCount = Math.min(255, dataShards.length)
  const k = Math.max(1, Math.min(dataCount, Math.floor(Number(parityCount) || 1)))
  const out = []
  const seq16 = seq & 0xffff

  for (let p = 0; p < k; p += 1) {
    let stripeMaxLen = 0
    let lenXor = 0
    for (let i = p; i < dataCount; i += k) {
      const shard = dataShards[i]
      const len = shard ? shard.byteLength : 0
      if (len > stripeMaxLen) stripeMaxLen = len
      lenXor ^= len & 0xffff
    }

    const pkt = new Uint8Array(FEC_HEADER_BYTES + stripeMaxLen)
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength)
    pkt[0] = FEC_MAGIC_0
    pkt[1] = FEC_MAGIC_1
    pkt[2] = packetType & 0xff
    pkt[3] = codecId & 0xff
    pkt[4] = p & 0xff
    pkt[5] = k & 0xff
    pkt[6] = dataCount & 0xff
    pkt[7] = 0
    dv.setUint16(8, seq16, false)
    dv.setUint32(10, timestampMs >>> 0, false)
    dv.setUint16(14, lenXor & 0xffff, false)

    for (let i = p; i < dataCount; i += k) {
      const shard = dataShards[i]
      if (!shard || shard.byteLength === 0) continue
      for (let b = 0; b < shard.byteLength; b += 1) {
        pkt[FEC_HEADER_BYTES + b] ^= shard[b]
      }
    }

    out.push(pkt)
  }

  return out
}

export function unpackFecPacket(raw) {
  const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  if (view.byteLength < FEC_HEADER_BYTES) return null
  if (view[0] !== FEC_MAGIC_0 || view[1] !== FEC_MAGIC_1) return null
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength)
  return {
    packetType: view[2],
    codecId: view[3],
    parityIdx: view[4],
    parityCount: Math.max(1, view[5]),
    dataCount: Math.max(1, view[6]),
    flags: view[7],
    seq: dv.getUint16(8, false),
    timestampMs: dv.getUint32(10, false),
    lenXor: dv.getUint16(14, false),
    payload: view.subarray(FEC_HEADER_BYTES),
  }
}

/**
 * Recovers missing data shards using received FEC parity packets (1 recoverable shard per stripe).
 */
export function decodeFecBlock(dataShards, parityPackets = []) {
  const out = Array.isArray(dataShards) ? dataShards.slice() : []
  const dataCount = out.length
  const parities = Array.isArray(parityPackets)
    ? parityPackets
    : parityPackets instanceof Map
      ? Array.from(parityPackets.values())
      : []

  let recoveredCount = 0

  for (const parity of parities) {
    if (!parity || parity.dataCount !== dataCount) continue
    const k = Math.max(1, parity.parityCount)
    const p = parity.parityIdx
    if (p >= k) continue

    let missingIdx = -1
    let missingInStripe = 0
    for (let i = p; i < dataCount; i += k) {
      if (!out[i]) {
        missingIdx = i
        missingInStripe += 1
      }
    }

    if (missingInStripe !== 1 || missingIdx < 0) continue

    let recoveredLen = parity.lenXor
    for (let i = p; i < dataCount; i += k) {
      if (i === missingIdx || !out[i]) continue
      recoveredLen ^= out[i].byteLength & 0xffff
    }
    if (recoveredLen <= 0 || recoveredLen > parity.payload.byteLength + 16 || recoveredLen > 65535) {
      continue
    }

    const recovered = new Uint8Array(recoveredLen)
    const copyLen = Math.min(recoveredLen, parity.payload.byteLength)
    recovered.set(parity.payload.subarray(0, copyLen), 0)

    for (let i = p; i < dataCount; i += k) {
      if (i === missingIdx || !out[i]) continue
      const shard = out[i]
      const limit = Math.min(recoveredLen, shard.byteLength)
      for (let b = 0; b < limit; b += 1) {
        recovered[b] ^= shard[b]
      }
    }

    out[missingIdx] = recovered
    recoveredCount += 1
  }

  return {
    complete: dataCount > 0 && out.every(Boolean),
    recoveredCount,
    dataShards: out,
  }
}
