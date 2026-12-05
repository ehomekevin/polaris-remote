import { createRoomStateMachine, ROOM_STATES } from '../shared/stateMachines.mjs'

/**
 * Mirrors UURemote Room State Machine & Arbitrator:
 * tracks pending/active/closed rooms per controlled host and handles controller takeover.
 */
export class RoomManager {
  constructor() {
    this.roomsById = new Map()
    this.fsmById = new Map()
    this.activeRoomByControlled = new Map()
    this.openRoomIdsByPair = new Map()
  }

  pairKey(a, b) {
    const x = String(a || '')
    const y = String(b || '')
    return x < y ? `${x}|${y}` : `${y}|${x}`
  }

  indexOpenRoom(room) {
    const key = this.pairKey(room.controllerClientId, room.controlledClientId)
    let set = this.openRoomIdsByPair.get(key)
    if (!set) {
      set = new Set()
      this.openRoomIdsByPair.set(key, set)
    }
    set.add(room.sessionId)
  }

  unindexOpenRoom(room) {
    const key = this.pairKey(room.controllerClientId, room.controlledClientId)
    const set = this.openRoomIdsByPair.get(key)
    if (!set) return
    set.delete(room.sessionId)
    if (set.size === 0) this.openRoomIdsByPair.delete(key)
  }

  /**
   * True when a non-closed room links the two peers (optionally the specific sessionId).
   * Used by the hub to refuse relaying session-bound traffic between unrelated peers.
   */
  hasOpenRoomBetween(clientA, clientB, sessionId = '') {
    if (!clientA || !clientB) return false
    if (sessionId) {
      const room = this.roomsById.get(sessionId)
      if (!room || room.state === ROOM_STATES.CLOSED) return false
      return (
        (room.controllerClientId === clientA && room.controlledClientId === clientB) ||
        (room.controllerClientId === clientB && room.controlledClientId === clientA)
      )
    }
    const set = this.openRoomIdsByPair.get(this.pairKey(clientA, clientB))
    return Boolean(set && set.size > 0)
  }

  /** Returns the room when `clientId` is one of its members, else null. */
  getRoomForMember(sessionId, clientId) {
    const room = sessionId ? this.roomsById.get(sessionId) : null
    if (!room || !clientId) return null
    if (room.controllerClientId !== clientId && room.controlledClientId !== clientId) return null
    return room
  }

  createRoom({
    sessionId,
    controllerClientId,
    controlledClientId,
    mode = 'control',
    requireCode = false,
    deferTakeover = false,
  }) {
    const previousRoomId = this.activeRoomByControlled.get(controlledClientId)
    let displacedRoom = null
    if (!deferTakeover && previousRoomId) {
      const prev = this.roomsById.get(previousRoomId)
      if (prev && prev.state !== ROOM_STATES.CLOSED && prev.controllerClientId !== controllerClientId) {
        this.closeRoom(prev.sessionId, 'takeover')
        displacedRoom = prev
      }
    }

    const fsm = createRoomStateMachine(`room:${sessionId}`)
    const room = {
      sessionId,
      controllerClientId,
      controlledClientId,
      mode,
      requireCode,
      deferTakeover: Boolean(deferTakeover),
      state: fsm.getState(),
      createdAt: Date.now(),
      acceptedAt: null,
      closedAt: null,
      closeReason: null,
      transportMode: 'auto',
    }
    this.fsmById.set(sessionId, fsm)
    const replaced = this.roomsById.get(sessionId)
    if (replaced) this.unindexOpenRoom(replaced)
    this.roomsById.set(sessionId, room)
    this.indexOpenRoom(room)
    if (!deferTakeover) {
      this.activeRoomByControlled.set(controlledClientId, sessionId)
    }
    return { room, displacedRoom }
  }

  acceptRoom(sessionId) {
    const room = this.roomsById.get(sessionId)
    const fsm = this.fsmById.get(sessionId)
    if (!room || !fsm) return null
    const res = fsm.transition(ROOM_STATES.ACTIVE, { reason: 'session_accept' })
    if (!res.ok) return null
    room.state = fsm.getState()
    room.acceptedAt = res.at
    const previousRoomId = this.activeRoomByControlled.get(room.controlledClientId)
    if (previousRoomId && previousRoomId !== sessionId) {
      const prev = this.roomsById.get(previousRoomId)
      if (prev && prev.state !== ROOM_STATES.CLOSED && prev.controllerClientId !== room.controllerClientId) {
        this.closeRoom(prev.sessionId, 'takeover')
        room.displacedRoom = prev
      }
    }
    this.activeRoomByControlled.set(room.controlledClientId, sessionId)
    return room
  }

  getActiveRoomForControlled(controlledClientId) {
    const id = this.activeRoomByControlled.get(controlledClientId)
    if (!id) return null
    const room = this.roomsById.get(id)
    return room && room.state !== ROOM_STATES.CLOSED ? room : null
  }

  isRoomDisplaced(sessionId) {
    return this.roomsById.get(sessionId)?.closeReason === 'takeover'
  }

  setControlMode(sessionId, mode) {
    const room = this.roomsById.get(sessionId)
    const fsm = this.fsmById.get(sessionId)
    if (!room || !fsm || fsm.isTerminal()) return null
    room.mode = mode
    return room
  }

  closeRoom(sessionId, reason = 'client_close') {
    const room = this.roomsById.get(sessionId)
    const fsm = this.fsmById.get(sessionId)
    if (!room || !fsm) return null
    if (this.activeRoomByControlled.get(room.controlledClientId) === sessionId) {
      this.activeRoomByControlled.delete(room.controlledClientId)
    }
    if (fsm.isTerminal()) {
      return room
    }
    const res = fsm.transition(ROOM_STATES.CLOSED, { reason })
    if (!res.ok) return null
    this.unindexOpenRoom(room)
    room.state = fsm.getState()
    room.closedAt = res.at
    room.closeReason = reason
    return room
  }

  getOpenRoomsForPeer(clientId) {
    const open = []
    for (const room of this.roomsById.values()) {
      if (
        room.state !== ROOM_STATES.CLOSED &&
        (room.controllerClientId === clientId || room.controlledClientId === clientId)
      ) {
        open.push(room)
      }
    }
    return open
  }

  findResumableRoom(sessionId, clientId) {
    if (!sessionId || !clientId) return null
    const room = this.roomsById.get(sessionId)
    if (!room || room.state === ROOM_STATES.CLOSED) return null
    if (room.controllerClientId !== clientId && room.controlledClientId !== clientId) return null
    return room
  }

  cleanupPeerRooms(clientId) {
    const affected = []
    for (const room of this.roomsById.values()) {
      if (
        room.state !== ROOM_STATES.CLOSED &&
        (room.controllerClientId === clientId || room.controlledClientId === clientId)
      ) {
        this.closeRoom(room.sessionId, 'peer_disconnect')
        affected.push(room)
      }
    }
    return affected
  }

  getRoomHistory(sessionId) {
    return this.fsmById.get(sessionId)?.getHistory() || []
  }

  getSummary() {
    const active = []
    for (const room of this.roomsById.values()) {
      if (room.state !== ROOM_STATES.CLOSED) active.push(room)
    }
    return {
      totalRoomsTracked: this.roomsById.size,
      activeRooms: active,
    }
  }
}
