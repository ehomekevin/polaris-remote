export const FEC_MAGIC_0: number
export const FEC_MAGIC_1: number
export const FEC_HEADER_BYTES: number

export interface UnpackedFecPacket {
  packetType: number
  codecId: number
  parityIdx: number
  parityCount: number
  dataCount: number
  flags: number
  seq: number
  timestampMs: number
  lenXor: number
  payload: Uint8Array
}

export interface DecodedFecBlock {
  complete: boolean
  recoveredCount: number
  dataShards: (Uint8Array | null)[]
}

export function computeFecParityCount(dataShardCount: number, lossRate?: number): number

export function encodeFecParityShards(
  dataShards: Uint8Array[],
  options?: {
    parityCount?: number
    seq?: number
    packetType?: number
    codecId?: number
    timestampMs?: number
  }
): Uint8Array[]

export function unpackFecPacket(raw: ArrayBuffer | Uint8Array): UnpackedFecPacket | null

export function decodeFecBlock(
  dataShards: (Uint8Array | null)[],
  parityPackets?: UnpackedFecPacket[] | Map<number, UnpackedFecPacket>
): DecodedFecBlock
