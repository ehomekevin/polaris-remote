import crypto from 'node:crypto'

/**
 * Compares non-empty token strings in constant time when their UTF-8 lengths match.
 */
export function safeTokenEquals(a, b) {
  const first = Buffer.from(String(a || ''), 'utf8')
  const second = Buffer.from(String(b || ''), 'utf8')
  return first.length > 0 && first.length === second.length && crypto.timingSafeEqual(first, second)
}
