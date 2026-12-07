import crypto from 'node:crypto'
import { WS_TYPES } from '../../shared/protocol.mjs'
import {
  RECEIVER_RECORD_BINARY,
  RECEIVER_RECORD_CONTROL,
  createHostChallenge,
  parseReceiverHello,
  verifyReceiverAuth,
} from '../../shared/receiverHandshake.mjs'
import { createTunnelCipher } from '../../shared/tunnelCrypto.mjs'
import { normalizeControlMode, sanitizeControlEvents, sanitizeTvConfigure, TV_HOTKEYS } from '../../shared/receiverControl.mjs'

/** A TV must answer the challenge, and then say what it wants, within these windows. */
const HANDSHAKE_TTL_MS = 30 * 1000
const START_TTL_MS = 15 * 1000
/** The user is steering with this picture: drop to the next keyframe early instead of queueing. */
const P_FRAME_BACKLOG = 256 * 1024
const I_FRAME_BACKLOG = 1024 * 1024
/** Toolbar actions (hotkey, configure, lock) at most this often per TV. */
const TOOLBAR_GAP_MS = 250

/** What the host may tell the TV toolbar: plain numbers and short strings only. */
function toolbarInfo(msg) {
  const num = (v, max) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(max, Math.round(Number(v)))) : 0)
  const str = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, n)
  return {
    type: WS_TYPES.TV_REMOTE_INFO,
    width: num(msg.width, 8192),
    height: num(msg.height, 8192),
    fps: num(msg.fps, 240),
    codec: str(msg.codec, 8),
    bitrateKbps: num(msg.bitrateKbps, 200000),
    quality: str(msg.quality, 8),
    displayIndex: num(msg.displayIndex, 16),
    displayCount: num(msg.displayCount, 16),
    displayName: str(msg.displayName, 64),
    swapCtrlCmd: Boolean(msg.swapCtrlCmd),
  }
}
const KEYFRAME_REQUEST_GAP_MS = 400

/**
 * TV remote (networking.md D4b): a paired TV controls this computer's main screen with a USB mouse and keyboard.
 *
 * Its own endpoint and state, never mixed with second screen: the TV authenticates with the same P-256 device key it
 * paired with (shared/receiverHandshake.mjs, same fields, tv_remote:* types), and after M3 the socket carries only Y1
 * L3 records. There is no pairing here: an unknown key is told not-paired and closed. The first sealed message must be
 * tv_remote:start, which binds the channel to this purpose. Whether the TV may control is decided by the host agent
 * (`control.request`) from the TV's controlGrant, with no prompt.
 *
 * Transport-neutral: accept() takes anything WebSocket-shaped (send / close / on / readyState / bufferedAmount), so a
 * cloud relay leg can be added later without touching the session logic.
 */
export function createTvRemoteHub({ receiverTrust, control = null, hubVersion = '' } = {}) {
  /** conn per accepted transport. */
  const conns = new Set()
  /** sid -> conn, for started sessions. */
  const sessions = new Map()

  const audit = (event, details) => {
    try {
      receiverTrust?.audit?.(event, details)
    } catch {
      // auditing never breaks the session
    }
  }
  const fingerprintOf = (pub) => {
    try {
      return receiverTrust?.fingerprint?.(pub) || ''
    } catch {
      return ''
    }
  }
  const trustedRecordFor = (pub) => {
    try {
      return receiverTrust?.isTrusted?.(pub) || null
    } catch {
      return null
    }
  }

  function isOpen(t) {
    return t && t.readyState === (t.OPEN ?? 1)
  }

  function sendClear(conn, payload) {
    if (!isOpen(conn.transport)) return false
    try {
      conn.transport.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  function sendSealed(conn, payload) {
    if (!conn.cipher || !isOpen(conn.transport)) return false
    try {
      conn.transport.send(conn.cipher.sealer.seal(RECEIVER_RECORD_CONTROL, Buffer.from(JSON.stringify(payload), 'utf8')), {
        binary: true,
      })
      return true
    } catch {
      return false
    }
  }

  function sendState(conn, state, extra = {}) {
    sendSealed(conn, { type: WS_TYPES.TV_REMOTE_STATE, state, ...extra })
  }

  function closeConn(conn, code, reason) {
    try {
      conn.transport.close(code, reason)
    } catch {
      // ignore
    }
  }

  // ---- accept / handshake ----

  function accept(transport, { remoteIp = '', via = 'lan' } = {}) {
    const conn = {
      id: crypto.randomBytes(6).toString('hex'),
      transport,
      ip: String(remoteIp || ''),
      via,
      phase: 'hello',
      pending: null,
      publicKeyHex: '',
      name: '',
      runtime: '',
      cipher: null,
      timer: null,
      sid: '',
      mode: '',
      hostSide: null,
      hubSide: null,
      needKeyframe: false,
      lastKeyframeReq: 0,
    }
    conns.add(conn)
    conn.timer = setTimeout(() => {
      if (conn.phase === 'hello' || conn.phase === 'challenged') closeConn(conn, 4408, 'Handshake timeout')
    }, HANDSHAKE_TTL_MS)
    conn.timer.unref?.()
    transport.on('message', (data, isBinary) => {
      try {
        onMessage(conn, data, isBinary)
      } catch {
        closeConn(conn, 4400, 'Bad message')
      }
    })
    transport.on('close', () => onClosed(conn))
    transport.on('error', () => {})
    return conn.id
  }

  function onMessage(conn, data, isBinary) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (conn.cipher) {
      if (!isBinary) return // after M3 plain text is ignored
      let opened
      try {
        opened = conn.cipher.opener.open(buf)
      } catch {
        conn.cipher = null
        closeConn(conn, 4400, 'Bad record')
        return
      }
      if (opened.type !== RECEIVER_RECORD_CONTROL) return // the TV sends no binary on this channel
      let msg = null
      try {
        msg = JSON.parse(opened.plaintext.toString('utf8'))
      } catch {
        msg = null
      }
      if (msg && typeof msg === 'object') onSealed(conn, msg)
      return
    }
    if (isBinary) {
      closeConn(conn, 4400, 'Unexpected binary')
      return
    }
    let msg = null
    try {
      msg = JSON.parse(buf.toString('utf8'))
    } catch {
      msg = null
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === WS_TYPES.TV_REMOTE_HELLO && conn.phase === 'hello') onHello(conn, msg)
    else if (msg.type === WS_TYPES.TV_REMOTE_AUTH && conn.phase === 'challenged') onAuth(conn, msg)
    else closeConn(conn, 4400, 'Unexpected message')
  }

  function onHello(conn, msg) {
    const hello = parseReceiverHello(msg)
    let hostKey = null
    try {
      hostKey = receiverTrust?.hostKey?.() || null
    } catch {
      hostKey = null
    }
    if (!hello || !hostKey) {
      sendClear(conn, { type: WS_TYPES.TV_REMOTE_ERROR, message: hello ? 'host-key-unavailable' : 'bad-hello' })
      closeConn(conn, 4400, 'Bad hello')
      return
    }
    if (hello.runtime !== 'tv') {
      sendClear(conn, { type: WS_TYPES.TV_REMOTE_ERROR, message: 'tv-only' })
      closeConn(conn, 4403, 'TV only')
      return
    }
    let created
    try {
      created = createHostChallenge({
        hostKey,
        hello,
        hostName: receiverTrust.hostName?.() || '',
        deviceLink: hostKey.deviceLink || null,
        known: Boolean(trustedRecordFor(hello.publicKeyHex)),
        hubVersion,
      })
    } catch {
      closeConn(conn, 4400, 'Bad hello')
      return
    }
    conn.phase = 'challenged'
    conn.pending = created.pending
    conn.publicKeyHex = hello.publicKeyHex
    conn.runtime = hello.runtime
    conn.name = String(hello.name || hello.screen?.deviceLabel || '').slice(0, 64)
    sendClear(conn, { type: WS_TYPES.TV_REMOTE_CHALLENGE, ...created.challenge })
  }

  function onAuth(conn, msg) {
    clearTimeout(conn.timer)
    const res = verifyReceiverAuth({ pending: conn.pending, auth: msg })
    conn.pending = null
    if (!res.ok) {
      conn.phase = 'failed'
      audit('tv-remote-auth-failed', { receiverIp: conn.ip, reason: res.reason, fingerprint: fingerprintOf(conn.publicKeyHex) })
      sendClear(conn, { type: WS_TYPES.TV_REMOTE_ERROR, message: 'auth-failed' })
      closeConn(conn, 4401, 'Receiver authentication failed')
      return
    }
    conn.cipher = createTunnelCipher(res.K, res.tunnelId, 'host')
    if (!trustedRecordFor(conn.publicKeyHex)) {
      // No pairing on this endpoint: the TV pairs once (second-screen flow) and comes back.
      conn.phase = 'failed'
      sendState(conn, 'denied', { reason: 'not-paired' })
      audit('tv-remote-refused', { receiverIp: conn.ip, reason: 'not-paired', fingerprint: fingerprintOf(conn.publicKeyHex) })
      setTimeout(() => closeConn(conn, 4403, 'Not paired'), 50).unref?.()
      return
    }
    conn.phase = 'authed'
    try {
      receiverTrust?.touch?.(conn.publicKeyHex, { e2e: true })
    } catch {}
    conn.timer = setTimeout(() => {
      if (conn.phase === 'authed') closeConn(conn, 4408, 'No start')
    }, START_TTL_MS)
    conn.timer.unref?.()
  }

  // ---- sealed messages ----

  function onSealed(conn, msg) {
    const type = msg.type
    if (conn.phase === 'authed') {
      // Purpose binding: the first record on this channel must be a start.
      if (type !== WS_TYPES.TV_REMOTE_START) {
        closeConn(conn, 4400, 'Expected start')
        return
      }
      clearTimeout(conn.timer)
      void onStart(conn, msg)
      return
    }
    if (conn.phase !== 'started') return
    if (type === WS_TYPES.TV_REMOTE_INPUT) onInput(conn, msg)
    else if (type === WS_TYPES.TV_REMOTE_REQUEST_KEYFRAME) requestKeyframe(conn, true)
    else if (type === WS_TYPES.TV_REMOTE_STOP) endConn(conn, 'receiver-stopped', { notifyHost: true })
    else if (type === WS_TYPES.TV_REMOTE_PING) onPing(conn, msg)
    else if (type === WS_TYPES.TV_REMOTE_HOTKEY) onHotkey(conn, msg)
    else if (type === WS_TYPES.TV_REMOTE_CONFIGURE) onConfigure(conn, msg)
    else if (type === WS_TYPES.TV_REMOTE_LOCK) onLock(conn)
  }

  async function onStart(conn, msg) {
    const wanted = normalizeControlMode(msg.mode, 'control')
    // One session per TV key: a newer connection replaces the older one.
    for (const other of conns) {
      if (other !== conn && other.publicKeyHex === conn.publicKeyHex && (other.phase === 'started' || other.phase === 'starting')) {
        endConn(other, 'replaced', { notifyHost: true })
        closeConn(other, 4409, 'Replaced')
      }
    }
    conn.phase = 'starting'
    conn.sid = `tvr_${crypto.randomBytes(12).toString('hex')}`
    sendState(conn, 'pending', { mode: wanted })
    audit('tv-remote-requested', { fingerprint: fingerprintOf(conn.publicKeyHex), mode: wanted, receiverIp: conn.ip, via: conn.via })
    sessions.set(conn.sid, conn)
    let res
    try {
      res = control
        ? await control.request({
            sid: conn.sid,
            publicKeyHex: conn.publicKeyHex,
            name: conn.name,
            runtime: conn.runtime,
            receiverIp: conn.ip,
            mode: wanted,
            via: conn.via,
          })
        : { ok: false, reason: 'unsupported' }
    } catch (err) {
      res = { ok: false, reason: String(err?.message || 'host-error').slice(0, 60) }
    }
    const stillHere = conn.phase === 'starting' && isOpen(conn.transport) && sessions.get(conn.sid) === conn
    if (!res?.ok || !stillHere) {
      if (res?.ok && !stillHere) {
        try {
          control?.ended?.(conn.sid, 'receiver-gone')
        } catch {}
      }
      sessions.delete(conn.sid)
      detachHost(conn)
      conn.sid = ''
      if (stillHere) {
        conn.phase = 'authed'
        sendState(conn, 'denied', { reason: String(res?.reason || 'host-refused') })
        conn.timer = setTimeout(() => {
          if (conn.phase === 'authed') closeConn(conn, 4408, 'No start')
        }, START_TTL_MS)
        conn.timer.unref?.()
      }
      return
    }
    conn.phase = 'started'
    conn.mode = normalizeControlMode(res.mode, 'view')
    conn.width = Number(res.width) || 1920
    conn.height = Number(res.height) || 1080
    conn.fps = Number(res.fps) || 60
    sendState(conn, 'granted', {
      mode: conn.mode,
      hostName: String(receiverTrust?.hostName?.() || ''),
      session: { sid: conn.sid, width: conn.width, height: conn.height, fps: conn.fps },
    })
    requestKeyframe(conn, true)
  }

  function onInput(conn, msg) {
    if (conn.mode !== 'control') return
    const ev = sanitizeControlEvents(msg.ev)
    if (!ev.length) return
    sendToHost(conn, { type: WS_TYPES.TV_REMOTE_INPUT, sid: conn.sid, seq: Number(msg.seq) || 0, ev })
  }

  // ---- toolbar ----

  /** Round-trip time for the toolbar: answered here, never reaches the host. */
  function onPing(conn, msg) {
    const t = Number(msg.t)
    if (!Number.isFinite(t)) return
    sendSealed(conn, { type: WS_TYPES.TV_REMOTE_PONG, t })
  }

  function toolbarAllowed(conn, gapMs) {
    const now = Date.now()
    if (now - (conn.lastToolbarAt || 0) < gapMs) return false
    conn.lastToolbarAt = now
    return true
  }

  function onHotkey(conn, msg) {
    if (conn.mode !== 'control') return
    const name = String(msg.name || '')
    if (!Object.prototype.hasOwnProperty.call(TV_HOTKEYS, name) || !toolbarAllowed(conn, TOOLBAR_GAP_MS)) return
    sendToHost(conn, { type: WS_TYPES.TV_REMOTE_HOTKEY, sid: conn.sid, name })
  }

  function onConfigure(conn, msg) {
    const cfg = sanitizeTvConfigure(msg)
    if (!cfg || !toolbarAllowed(conn, TOOLBAR_GAP_MS)) return
    sendToHost(conn, { type: WS_TYPES.TV_REMOTE_CONFIGURE, sid: conn.sid, ...cfg })
  }

  function onLock(conn) {
    if (conn.mode !== 'control' || !toolbarAllowed(conn, TOOLBAR_GAP_MS)) return
    sendToHost(conn, { type: WS_TYPES.TV_REMOTE_LOCK, sid: conn.sid })
  }

  function sendToHost(conn, payload) {
    const hub = conn.hubSide
    if (!hub || hub.readyState !== 1) return false
    hub.deliver(payload)
    return true
  }

  function requestKeyframe(conn, force = false) {
    const now = Date.now()
    if (!force && now - conn.lastKeyframeReq < KEYFRAME_REQUEST_GAP_MS) return
    conn.lastKeyframeReq = now
    sendToHost(conn, { type: WS_TYPES.TV_REMOTE_REQUEST_KEYFRAME, sid: conn.sid })
  }

  /** Host frames ([type, codec, ts32] + payload): video only, gated to the next IDR under backpressure. */
  function forwardFrame(conn, raw) {
    if (conn.phase !== 'started' || !conn.cipher || !isOpen(conn.transport)) return
    const packetType = raw.length >= 1 ? raw[0] : 0
    if (packetType !== 1 && packetType !== 2) return
    const backlog = conn.transport.bufferedAmount || 0
    if (packetType === 1) {
      if (backlog > I_FRAME_BACKLOG) {
        conn.needKeyframe = true
        requestKeyframe(conn)
        return
      }
      conn.needKeyframe = false
    } else if (conn.needKeyframe || backlog > P_FRAME_BACKLOG) {
      conn.needKeyframe = true
      requestKeyframe(conn)
      return
    }
    try {
      conn.transport.send(conn.cipher.sealer.seal(RECEIVER_RECORD_BINARY, raw), { binary: true })
    } catch {
      // the close handler cleans up
    }
  }

  // ---- in-process host stream (the host agent's media engine) ----

  /**
   * Returns a WebSocket-shaped endpoint for the host side of session `sid`: send() takes video frames (binary) and
   * toasts (JSON); on('message') delivers input batches and keyframe requests.
   */
  function attachHostStream(sid) {
    const conn = sessions.get(String(sid || ''))
    if (!conn) return null
    detachHost(conn)
    const OPEN = 1
    const CLOSED = 3
    const listeners = { open: [], message: [], close: [], error: [] }
    const emit = (ev, ...args) => {
      for (const cb of listeners[ev] || []) {
        try {
          cb(...args)
        } catch {
          // a host-side listener error never reaches the hub
        }
      }
    }
    const hubSide = {
      readyState: OPEN,
      deliver(payload) {
        if (hubSide.readyState !== OPEN) return
        const buf = Buffer.from(JSON.stringify(payload), 'utf8')
        queueMicrotask(() => emit('message', buf, false))
      },
    }
    const hostSide = {
      OPEN,
      CLOSED,
      readyState: OPEN,
      bufferedAmount: 0,
      binaryType: 'nodebuffer',
      isLocalHostStream: true,
      on(ev, cb) {
        ;(listeners[ev] ||= []).push(cb)
        if (ev === 'open' && hostSide.readyState === OPEN) queueMicrotask(() => cb())
        return hostSide
      },
      send(data, opts = {}, cb) {
        if (typeof opts === 'function') {
          cb = opts
          opts = {}
        }
        if (typeof cb === 'function') queueMicrotask(() => cb())
        if (hostSide.readyState !== OPEN || conn.hostSide !== hostSide) return
        const isBinary = Boolean(opts.binary) || typeof data !== 'string'
        if (isBinary) {
          forwardFrame(conn, Buffer.isBuffer(data) ? data : Buffer.from(data))
          return
        }
        try {
          const msg = JSON.parse(data)
          if (msg && typeof msg.type === 'string' && msg.type.endsWith(':toast')) {
            sendSealed(conn, { type: WS_TYPES.TV_REMOTE_TOAST, level: String(msg.level || 'info'), message: String(msg.message || '').slice(0, 200) })
          } else if (msg && msg.type === WS_TYPES.TV_REMOTE_INFO) {
            sendSealed(conn, toolbarInfo(msg))
          }
        } catch {
          // ignore malformed host messages
        }
      },
      close() {
        if (hostSide.readyState === CLOSED) return
        hostSide.readyState = CLOSED
        hubSide.readyState = CLOSED
        if (conn.hostSide === hostSide) {
          conn.hostSide = null
          conn.hubSide = null
        }
        queueMicrotask(() => emit('close', 1000, Buffer.alloc(0)))
      },
      terminate() {
        hostSide.close()
      },
    }
    conn.hostSide = hostSide
    conn.hubSide = hubSide
    return hostSide
  }

  function detachHost(conn) {
    const hs = conn.hostSide
    if (hs) hs.close()
    conn.hostSide = null
    conn.hubSide = null
  }

  // ---- ending ----

  function endConn(conn, reason, { notifyHost = false } = {}) {
    if (!conn.sid) return
    const sid = conn.sid
    sessions.delete(sid)
    conn.sid = ''
    const wasStarted = conn.phase === 'started' || conn.phase === 'starting'
    if (conn.phase === 'started' || conn.phase === 'starting') conn.phase = 'ended'
    detachHost(conn)
    if (notifyHost && wasStarted) {
      try {
        control?.ended?.(sid, reason)
      } catch {
        // the host side cleans up on its own as well
      }
    }
    audit('tv-remote-ended', { fingerprint: fingerprintOf(conn.publicKeyHex), reason })
    if (isOpen(conn.transport) && conn.cipher) {
      sendState(conn, 'ended', { reason })
      setTimeout(() => closeConn(conn, 1000, 'Ended'), 50).unref?.()
    }
  }

  function onClosed(conn) {
    clearTimeout(conn.timer)
    if (conn.sid) endConn(conn, 'receiver-closed', { notifyHost: true })
    conn.phase = 'closed'
    conns.delete(conn)
  }

  /** The host ends a session (user, revoke, stream died). The host already knows: no callback. */
  function endSession(sid, reason = 'host-ended') {
    const conn = sessions.get(String(sid || ''))
    if (!conn) return false
    endConn(conn, reason, { notifyHost: false })
    return true
  }

  function setMode(sid, mode) {
    const conn = sessions.get(String(sid || ''))
    const m = normalizeControlMode(mode)
    if (!conn || conn.phase !== 'started' || !m) return false
    conn.mode = m
    sendState(conn, 'granted', {
      mode: m,
      hostName: String(receiverTrust?.hostName?.() || ''),
      session: { sid: conn.sid, width: conn.width, height: conn.height, fps: conn.fps },
    })
    return true
  }

  /** The host restarted the stream (quality or display changed): new size for the TV, which restarts its decoder. */
  function updateSession(sid, { width, height, fps } = {}) {
    const conn = sessions.get(String(sid || ''))
    if (!conn || conn.phase !== 'started') return false
    conn.width = Number(width) || conn.width
    conn.height = Number(height) || conn.height
    conn.fps = Number(fps) || conn.fps
    conn.needKeyframe = true
    sendState(conn, 'granted', {
      mode: conn.mode,
      hostName: String(receiverTrust?.hostName?.() || ''),
      session: { sid: conn.sid, width: conn.width, height: conn.height, fps: conn.fps },
    })
    requestKeyframe(conn, true)
    return true
  }

  /** Drop every connection of one key (revoked, or the TV went to second screen on this computer). */
  function dropByKey(publicKeyHex, { code = 4409, reason = 'switched' } = {}) {
    let n = 0
    for (const conn of [...conns]) {
      if (conn.publicKeyHex !== publicKeyHex) continue
      if (conn.sid) endConn(conn, reason, { notifyHost: true })
      closeConn(conn, code, reason)
      n++
    }
    return n
  }

  function hasKey(publicKeyHex) {
    for (const conn of conns) if (conn.publicKeyHex === publicKeyHex && conn.phase !== 'failed' && conn.phase !== 'closed') return true
    return false
  }

  function list() {
    return [...sessions.values()].map((c) => ({
      sid: c.sid,
      publicKeyHex: c.publicKeyHex,
      fingerprint: fingerprintOf(c.publicKeyHex),
      name: c.name,
      mode: c.mode,
      receiverIp: c.ip,
      via: c.via,
      phase: c.phase,
    }))
  }

  return { accept, attachHostStream, endSession, setMode, updateSession, dropByKey, hasKey, list }
}
