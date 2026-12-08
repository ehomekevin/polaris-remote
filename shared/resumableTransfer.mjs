/**
 * Pure helpers for chunked resumable file transfer retries & checkpoints.
 */

export const DEFAULT_TRANSFER_MAX_RETRIES = 4
export const DEFAULT_TRANSFER_BASE_DELAY_MS = 250
export const DEFAULT_TRANSFER_MAX_DELAY_MS = 3500

const NON_RETRYABLE_ERROR_PATTERNS = [
  /cancel/i,
  /abort/i,
  /user/i,
  /permission/i,
  /denied/i,
  /checksum/i,
  /not found/i,
  /invalid path/i,
]

export function computeTransferChunkRange(fileSize, chunkSize, chunkIndex) {
  const safeSize = Math.max(0, Number(fileSize) || 0)
  const safeChunkSize = Math.max(1, Number(chunkSize) || 1)
  const totalChunks = Math.max(1, Math.ceil(safeSize / safeChunkSize))
  const safeIndex = Math.max(0, Math.min(totalChunks - 1, Number(chunkIndex) || 0))
  const offset = safeIndex * safeChunkSize
  const end = Math.min(safeSize, offset + safeChunkSize)
  return {
    chunkIndex: safeIndex,
    offset,
    end,
    length: Math.max(0, end - offset),
    totalChunks,
  }
}

export function createTransferCheckpoint({ transferId, fileName, fileSize, chunkSize }) {
  const safeSize = Math.max(0, Number(fileSize) || 0)
  const safeChunkSize = Math.max(1, Number(chunkSize) || 1)
  return {
    transferId: String(transferId || ''),
    fileName: String(fileName || ''),
    fileSize: safeSize,
    chunkSize: safeChunkSize,
    totalChunks: Math.max(1, Math.ceil(safeSize / safeChunkSize)),
    ackedChunkIndex: -1,
    bytesAcked: 0,
    retryCount: 0,
    updatedAt: Date.now(),
  }
}

export function advanceTransferCheckpoint(checkpoint, chunkIndex, chunkBytes) {
  const safeIndex = Math.max(checkpoint.ackedChunkIndex, Number(chunkIndex) || 0)
  const nextBytes = Math.min(
    checkpoint.fileSize,
    Math.max(checkpoint.bytesAcked, (checkpoint.ackedChunkIndex < safeIndex ? checkpoint.bytesAcked + Math.max(0, Number(chunkBytes) || 0) : checkpoint.bytesAcked))
  )
  return {
    ...checkpoint,
    ackedChunkIndex: safeIndex,
    bytesAcked: nextBytes,
    retryCount: 0,
    updatedAt: Date.now(),
  }
}

export function computeChunkRetryDelayMs(
  attempt,
  baseMs = DEFAULT_TRANSFER_BASE_DELAY_MS,
  maxMs = DEFAULT_TRANSFER_MAX_DELAY_MS
) {
  const exp = Math.pow(2, Math.max(0, (Number(attempt) || 1) - 1))
  return Math.min(Math.max(1, maxMs), Math.round(Math.max(1, baseMs) * exp))
}

export function shouldRetryChunk(attempt, errorMessage, maxRetries = DEFAULT_TRANSFER_MAX_RETRIES) {
  if ((Number(attempt) || 0) > maxRetries) return false
  const msg = String(errorMessage || '')
  if (NON_RETRYABLE_ERROR_PATTERNS.some((re) => re.test(msg))) {
    return false
  }
  return true
}

export async function executeChunkWithRetry(sendFn, options = {}) {
  const maxRetries = Math.max(0, Number(options.maxRetries ?? DEFAULT_TRANSFER_MAX_RETRIES))
  const baseDelayMs = Math.max(10, Number(options.baseDelayMs ?? DEFAULT_TRANSFER_BASE_DELAY_MS))
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs ?? DEFAULT_TRANSFER_MAX_DELAY_MS))
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : null
  const isAborted = typeof options.isAborted === 'function' ? options.isAborted : null

  let attempt = 0
  while (true) {
    if (isAborted && isAborted()) {
      throw new Error('Transfer aborted')
    }
    try {
      return await sendFn(attempt)
    } catch (error) {
      attempt += 1
      const message = error instanceof Error ? error.message : String(error || 'Chunk transfer failed')
      if ((isAborted && isAborted()) || !shouldRetryChunk(attempt, message, maxRetries)) {
        throw error
      }
      const delayMs = computeChunkRetryDelayMs(attempt, baseDelayMs, maxDelayMs)
      if (onRetry) {
        onRetry({ attempt, maxRetries, delayMs, errorMessage: message })
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
