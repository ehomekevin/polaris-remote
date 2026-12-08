/**
 * Concurrent Controller Session Pool for multi-tab remote control.
 * Keeps up to `maxSessions` live controller sessions (each with its own RTC /
 * native media runtime, stats, and RemoteSession state) while instantaneously
 * switching the foreground view tab without tearing down background connections.
 */

export const DEFAULT_MAX_CONTROLLER_SESSIONS = 6

export class ControllerSessionPool {
  /**
   * @param {{ maxSessions?: number, onEvict?: (slot: any) => void }} [options]
   */
  constructor(options = {}) {
    this.maxSessions = Math.max(1, Number(options.maxSessions || DEFAULT_MAX_CONTROLLER_SESSIONS))
    this.onEvict = typeof options.onEvict === 'function' ? options.onEvict : null
    /** @type {Map<string, any>} */
    this.slots = new Map()
    /** @type {string | null} */
    this.activeSessionId = null
  }

  get size() {
    return this.slots.size
  }

  /**
   * Insert or update a controller slot and focus it as active.
   * Evicts the least-recently-active inactive slot when capacity is exceeded.
   * @param {{ sessionId: string, roomId?: string, deviceId?: string, session: any, runtime?: any }} entry
   */
  open(entry) {
    if (!entry || !entry.sessionId) {
      throw new Error('ControllerSessionPool.open requires sessionId')
    }
    const now = Date.now()
    const existing = this.slots.get(entry.sessionId)
    const slot = {
      sessionId: entry.sessionId,
      roomId: entry.roomId || existing?.roomId || '',
      deviceId: entry.deviceId || entry.session?.deviceId || existing?.deviceId || '',
      session: entry.session,
      runtime: entry.runtime !== undefined ? entry.runtime : existing?.runtime || null,
      createdAt: existing?.createdAt || now,
      lastActiveAt: now,
    }
    this.slots.set(entry.sessionId, slot)
    this.activeSessionId = entry.sessionId

    const evicted = []
    while (this.slots.size > this.maxSessions) {
      let victim = null
      for (const candidate of this.slots.values()) {
        if (candidate.sessionId === this.activeSessionId) continue
        if (!victim || candidate.lastActiveAt < victim.lastActiveAt) {
          victim = candidate
        }
      }
      if (!victim) break
      this.slots.delete(victim.sessionId)
      evicted.push(victim)
      if (this.onEvict) {
        try {
          this.onEvict(victim)
        } catch {
          // Ignore callback error
        }
      }
    }

    return { slot, evicted }
  }

  /** @param {string | null | undefined} sessionId */
  get(sessionId) {
    if (!sessionId) return null
    return this.slots.get(sessionId) || null
  }

  /** @param {string | null | undefined} deviceId */
  getByDevice(deviceId) {
    if (!deviceId) return null
    for (const slot of this.slots.values()) {
      if (slot.deviceId === deviceId) return slot
    }
    return null
  }

  /** @param {string | null | undefined} roomId */
  getByRoom(roomId) {
    if (!roomId) return null
    for (const slot of this.slots.values()) {
      if (slot.roomId === roomId || slot.session?.roomId === roomId) return slot
    }
    return null
  }

  getActive() {
    if (!this.activeSessionId) return null
    return this.slots.get(this.activeSessionId) || null
  }

  /** @param {string} sessionId */
  switchTo(sessionId) {
    const slot = this.slots.get(sessionId)
    if (!slot) return null
    slot.lastActiveAt = Date.now()
    this.activeSessionId = sessionId
    return slot
  }

  /** @param {string} deviceId */
  switchByDevice(deviceId) {
    const slot = this.getByDevice(deviceId)
    if (!slot) return null
    return this.switchTo(slot.sessionId)
  }

  /**
   * Update the RemoteSession (or roomId/runtime metadata) on a slot.
   * @param {string} sessionId
   * @param {((prev: any) => any) | Record<string, any>} updater
   */
  updateSession(sessionId, updater) {
    const slot = this.slots.get(sessionId)
    if (!slot) return null
    const nextSession =
      typeof updater === 'function'
        ? updater(slot.session)
        : updater && slot.session
          ? { ...slot.session, ...updater }
          : updater
    if (!nextSession) return slot
    slot.session = nextSession
    if (nextSession.roomId) slot.roomId = nextSession.roomId
    if (nextSession.deviceId) slot.deviceId = nextSession.deviceId
    return slot
  }

  /**
   * Close a session slot and promote the most recently active remaining slot if needed.
   * @param {string} sessionId
   */
  close(sessionId) {
    const closed = this.slots.get(sessionId) || null
    if (!closed) {
      return { closed: null, nextActive: this.getActive() }
    }
    this.slots.delete(sessionId)
    if (this.activeSessionId === sessionId) {
      let best = null
      for (const candidate of this.slots.values()) {
        if (!best || candidate.lastActiveAt > best.lastActiveAt) {
          best = candidate
        }
      }
      this.activeSessionId = best ? best.sessionId : null
    }
    return { closed, nextActive: this.getActive() }
  }

  /** @returns {Array<{ sessionId: string, roomId: string, deviceId: string, session: any, runtime: any, createdAt: number, lastActiveAt: number, isActive: boolean }>} */
  list() {
    return Array.from(this.slots.values()).map((slot) => ({
      ...slot,
      isActive: slot.sessionId === this.activeSessionId,
    }))
  }

  clear() {
    const removed = Array.from(this.slots.values())
    this.slots.clear()
    this.activeSessionId = null
    return removed
  }
}
