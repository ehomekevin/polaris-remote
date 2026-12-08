export const DEFAULT_TRANSFER_MAX_RETRIES: number
export const DEFAULT_TRANSFER_BASE_DELAY_MS: number
export const DEFAULT_TRANSFER_MAX_DELAY_MS: number

export interface TransferChunkRange {
  chunkIndex: number
  offset: number
  end: number
  length: number
  totalChunks: number
}

export interface TransferCheckpoint {
  transferId: string
  fileName: string
  fileSize: number
  chunkSize: number
  totalChunks: number
  ackedChunkIndex: number
  bytesAcked: number
  retryCount: number
  updatedAt: number
}

export function computeTransferChunkRange(
  fileSize: number,
  chunkSize: number,
  chunkIndex: number
): TransferChunkRange

export function createTransferCheckpoint(params: {
  transferId: string
  fileName: string
  fileSize: number
  chunkSize: number
}): TransferCheckpoint

export function advanceTransferCheckpoint(
  checkpoint: TransferCheckpoint,
  chunkIndex: number,
  chunkBytes: number
): TransferCheckpoint

export function computeChunkRetryDelayMs(
  attempt: number,
  baseMs?: number,
  maxMs?: number
): number

export function shouldRetryChunk(
  attempt: number,
  errorMessage: string,
  maxRetries?: number
): boolean

export function executeChunkWithRetry<T>(
  sendFn: (attempt: number) => Promise<T>,
  options?: {
    maxRetries?: number
    baseDelayMs?: number
    maxDelayMs?: number
    onRetry?: (info: {
      attempt: number
      maxRetries: number
      delayMs: number
      errorMessage: string
    }) => void
    isAborted?: () => boolean
  }
): Promise<T>
