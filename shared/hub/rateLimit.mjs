/**
 * Fixed-window counters for hub abuse limits (device-code resolve, cross-account session requests). Pure apart from
 * the injected clock; the key table is bounded so a flood of distinct keys cannot grow memory without limit.
 */
export function createWindowLimiter({ max, windowMs, now = () => Date.now(), maxKeys = 20000 }) {
  const windows = new Map()
  const current = (key) => {
    const t = now()
    let w = windows.get(key)
    if (!w || t - w.start >= windowMs) {
      w = { start: t, count: 0 }
      if (windows.size >= maxKeys) {
        for (const [k, v] of windows) if (t - v.start >= windowMs) windows.delete(k)
        if (windows.size >= maxKeys) windows.clear()
      }
      windows.set(key, w)
    }
    return w
  }
  return {
    /** Counts one event; returns false once the key is over its limit in this window. */
    hit(key) {
      const w = current(key)
      w.count += 1
      return w.count <= max
    },
    /** True when the key is already at or over its limit (does not count). */
    blocked(key) {
      return current(key).count >= max
    },
    reset(key) {
      windows.delete(key)
    },
  }
}
