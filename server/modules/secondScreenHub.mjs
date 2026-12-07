import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { API_PATHS, WS_TYPES } from '../../shared/protocol.mjs'
import { readAppVersion } from '../../shared/discoveryBeacon.mjs'
import {
  RECEIVER_RECORD_BINARY,
  RECEIVER_RECORD_CONTROL,
  createHostChallenge,
  parseReceiverHello,
  verifyReceiverAuth,
} from '../../shared/receiverHandshake.mjs'
import { createTunnelCipher } from '../../shared/tunnelCrypto.mjs'
import { sanitizeSecondScreenInput } from '../../shared/receiverControl.mjs'

/** Messages only a joined receiver of that session may send. */
const RECEIVER_ONLY_TYPES = new Set([
  WS_TYPES.SECOND_SCREEN_RESIZE,
  WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME,
  WS_TYPES.SECOND_SCREEN_RTC_ACTIVE,
  WS_TYPES.SECOND_SCREEN_INPUT,
])
/** Messages only the session's host (its registered peer or its authenticated host-stream socket) may send. */
const HOST_ONLY_TYPES = new Set([
  WS_TYPES.SECOND_SCREEN_FRAME,
  WS_TYPES.SECOND_SCREEN_RECONFIGURED,
  WS_TYPES.SECOND_SCREEN_ERROR,
  WS_TYPES.SECOND_SCREEN_TOAST,
])

const PAIR_TTL_MS = 120 * 1000
const PAIR_APPROVED_GRACE_MS = 10 * 60 * 1000
const PAIR_MAX_PENDING = 8
/** P7: a v2 receiver must answer the challenge within this window. */
const HANDSHAKE_TTL_MS = 30 * 1000
/** Messages a v2 receiver may send inside its encrypted channel (everything else in there is dropped). */
const V2_RECEIVER_TYPES = new Set([...RECEIVER_ONLY_TYPES, WS_TYPES.SECOND_SCREEN_RTC])

function safeEqualString(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8')
  const y = Buffer.from(String(b || ''), 'utf8')
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Manages Wireless Second Screen PWA delivery, HTTP session lifecycle, paced binary frames, and RTC signaling.
 *
 * P7 (networking.md D4): with `receiverTrust` injected (the per-device LocalLanHost), receivers authenticate with a
 * P-256 device key (shared/receiverHandshake.mjs) and, after M3, the socket carries only Y1 L3 records sealed per
 * receiver. A known key goes straight to a session (or the authenticated-waiting set until the host starts one); an
 * unknown key shows a six-digit code that the host user confirms, and approval writes a second-screen trust record.
 * Without `receiverTrust` (the public/self-hosted server) a hello is answered with V2_UNSUPPORTED and behaviour is
 * unchanged. `legacyMode` keeps the pre-P7 token / hub-pairing-code join (plaintext, approval not remembered); off,
 * such joins get UPGRADE_REQUIRED.
 */
export function createSecondScreenHub({
  secondScreenHtmlPath,
  authToken = '',
  port,
  getPort,
  getLanIps,
  peersByClientId,
  relayStats,
  sendJson,
  sendHttpJson,
  readBodyJson,
  // Host-approved pairing for token-less receivers (TV / PWA). Only the per-device LocalLanHost enables it; the
  // public/self-hosted server always requires the session token.
  allowPairing = false,
  getHostPeers = () => [],
  hubVersion = readAppVersion(),
  // P7: { hostKey(), hostName(), isTrusted(pub), remember(info), touch(pub), fingerprint(pub), audit(event, details) }
  receiverTrust = null,
  legacyMode = true,
  // D4b: told when a paired receiver key authenticates here (the TV does one thing at a time: it leaves TV remote).
  onTrustedReceiver = null,
}) {
  void authToken
  const secondScreenSessions = new Map()
  const pendingPairs = new Map() // pairId -> { pairId, pairCode, ws, state, receiverIp, screen, expiresAt, approvedUntil, v2 }
  const resolvePort = () => (typeof getPort === 'function' ? getPort() : port)
  const legacyAllowed = () => (typeof legacyMode === 'function' ? Boolean(legacyMode()) : Boolean(legacyMode))
  const v2Sockets = new Set() // receiver sockets that sent a v2 hello (any phase)
  const authedWaiting = new Set() // authenticated, trusted v2 receivers waiting for the host to start a session
  const audit = (event, details) => {
    try {
      receiverTrust?.audit?.(event, details)
    } catch {
      // auditing never breaks the stream
    }
  }

  // ---- Receiver transport: plaintext for legacy receivers, sealed records for v2 receivers ----

  function sendToReceiver(rWs, payload) {
    const v2 = rWs?.__erSsV2
    if (!v2) return sendJson(rWs, payload)
    if (!v2.cipher || rWs.readyState !== rWs.OPEN) return false
    try {
      rWs.send(v2.cipher.sealer.seal(RECEIVER_RECORD_CONTROL, Buffer.from(JSON.stringify(payload), 'utf8')), { binary: true })
      return true
    } catch {
      return false
    }
  }

  /** Frames are dropped (pacing, backpressure) before this point, so a v2 receiver's record counter never skips. */
  function sendReceiverBinary(rWs, raw) {
    const v2 = rWs.__erSsV2
    if (!v2) {
      rWs.send(raw, { binary: true })
      return
    }
    if (!v2.cipher) return
    rWs.send(v2.cipher.sealer.seal(RECEIVER_RECORD_BINARY, raw), { binary: true })
  }

  function closeSocket(ws, code, reason) {
    try {
      ws.close(code, reason)
    } catch {
      // ignore
    }
  }

  function requestHostKeyframe(sess, forceImmediate = false) {
    if (!sess) return
    const now = Date.now()
    if (!forceImmediate && now - (sess.lastKeyframeReqTs || 0) < 400) return
    sess.lastKeyframeReqTs = now
    if (sess.hostStreamWs && sess.hostStreamWs.readyState === sess.hostStreamWs.OPEN) {
      sendJson(sess.hostStreamWs, { type: WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME, token: sess.token })
    }
    const hostPeer = peersByClientId.get(sess.hostClientId)
    if (hostPeer) {
      sendJson(hostPeer.ws, {
        type: WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME,
        token: sess.token,
      })
    }
  }

  function sendBinaryFramePaced(rWs, raw) {
    if (!rWs || rWs.readyState !== rWs.OPEN || rWs.__erRtcActive) return
    const now = Date.now()
    const canSend =
      (!rWs.__erInFlight || now - (rWs.__erLastSendTs || 0) > 160) &&
      rWs.bufferedAmount < 512 * 1024
    if (canSend) {
      rWs.__erInFlight = 1
      rWs.__erLastSendTs = now
      rWs.__erPendingBin = null
      sendReceiverBinary(rWs, raw)
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded += raw.length
    } else {
      rWs.__erPendingBin = raw
    }
  }

  // H.264 / H.265 inter-frame video streams must NEVER silently drop a single P-frame and keep sending later P-frames.
  // If backpressure forces a drop, gate the receiver until the next IDR keyframe arrives and request one immediately.
  function sendVideoFrameSafe(sess, rWs, raw, packetType) {
    if (!rWs || rWs.readyState !== rWs.OPEN || rWs.__erRtcActive) return
    const bufAmt = rWs.bufferedAmount || 0
    if (packetType === 1) {
      if (bufAmt > 4 * 1024 * 1024) {
        rWs.__erVideoNeedKeyframe = true
        requestHostKeyframe(sess)
        return
      }
      rWs.__erVideoNeedKeyframe = false
      sendReceiverBinary(rWs, raw)
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded += raw.length
      return
    }
    if (rWs.__erVideoNeedKeyframe || bufAmt > 2 * 1024 * 1024) {
      rWs.__erVideoNeedKeyframe = true
      requestHostKeyframe(sess)
      return
    }
    sendReceiverBinary(rWs, raw)
    relayStats.framesForwarded += 1
    relayStats.bytesForwarded += raw.length
  }

  async function handlePublicHttpRoutes(req, res, pathname, reqUrl) {
    if (pathname === API_PATHS.SECOND_SCREEN_HTML && req.method === 'GET') {
      try {
        const html = fs.readFileSync(secondScreenHtmlPath, 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
      } catch {
        res.writeHead(500)
        res.end('Second screen receiver template missing')
      }
      return true
    }

    if ((pathname === API_PATHS.SECOND_SCREEN_TRUST_JS || pathname === API_PATHS.SECOND_SCREEN_SOFT_CRYPTO_JS) && req.method === 'GET') {
      // P7 receiver scripts live next to the page template.
      const file = pathname === API_PATHS.SECOND_SCREEN_TRUST_JS ? 'secondScreenTrust.js' : 'secondScreenSubtleFallback.js'
      try {
        const js = fs.readFileSync(path.join(path.dirname(secondScreenHtmlPath), file), 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' })
        res.end(js)
      } catch {
        res.writeHead(404)
        res.end('Not found')
      }
      return true
    }

    if (pathname === API_PATHS.SECOND_SCREEN_MANIFEST && req.method === 'GET') {
      void reqUrl
      // Never echo credentials into the installable manifest.
      const startUrl = API_PATHS.SECOND_SCREEN_HTML
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' })
      res.end(
        JSON.stringify({
          name: 'EasyRemote 无线副屏',
          short_name: 'EasyRemote 副屏',
          start_url: startUrl,
          scope: '/',
          display: 'standalone',
          orientation: 'any',
          background_color: '#050811',
          theme_color: '#050811',
        })
      )
      return true
    }

    return false
  }

  /** Creates a session; the hub mints the receiver token and the host-stream key (caller input is ignored). */
  function createSession(body = {}) {
    // The server always mints the receiver token (128-bit) and a separate host-stream key; caller input is ignored.
    const token = `ss_${crypto.randomBytes(16).toString('hex')}`
    // P7: on a device endpoint (receiverTrust injected) the host stream is in-process (attachLocalHostStream), so
    // there is no hostKey, and the receiver link carries no token: receivers authenticate with their device key.
    const deviceEndpoint = Boolean(receiverTrust)
    const hostKey = deviceEndpoint ? '' : crypto.randomBytes(16).toString('hex')
    const lanIps = getLanIps()
    const entry = {
      token,
      hostKey,
      hostClientId: String(body.hostClientId || ''),
      virtualDisplayId: Number(body.virtualDisplayId || 0),
      width: Number(body.width || 1920),
      height: Number(body.height || 1080),
      fps: Number(body.fps || 60),
      orientation: body.orientation || 'landscape',
      receivers: new Set(),
      receiverMap: new Map(),
      receiverScreen: null,
      lastFrame: null,
      lastBinaryFrame: null,
      hostStreamWs: null,
      lastError: null,
      framesReceived: 0,
      createdAt: Date.now(),
    }
    secondScreenSessions.set(token, entry)
    console.log(`[SecondScreen] created token=${token.slice(0, 10)}… displayId=${entry.virtualDisplayId} ${entry.width}x${entry.height}@${entry.fps}`)
    const primaryLanIp = lanIps[0] || '127.0.0.1'
    // The receiver link carries only the session token, never the hub's auth token.
    const session = {
      token,
      ...(deviceEndpoint ? {} : { hostKey }),
      hostClientId: entry.hostClientId,
      virtualDisplayId: entry.virtualDisplayId,
      width: entry.width,
      height: entry.height,
      fps: entry.fps,
      lanUrl: deviceEndpoint
        ? `http://${primaryLanIp}:${resolvePort()}${API_PATHS.SECOND_SCREEN_HTML}`
        : `http://${primaryLanIp}:${resolvePort()}${API_PATHS.SECOND_SCREEN_HTML}?token=${token}`,
      receiverTrust: deviceEndpoint ? 2 : 0,
    }
    attachApprovedPendingReceivers(entry)
    attachAuthedWaiting(entry)
    return session
  }

  function deleteSession(token) {
    const sess = secondScreenSessions.get(String(token || ''))
    if (!sess) return false
    secondScreenSessions.delete(sess.token)
    for (const rWs of sess.receivers) {
      sendToReceiver(rWs, { type: WS_TYPES.SECOND_SCREEN_CLOSED, token: sess.token })
      if (rWs.__erSsV2) parkAuthedReceiver(rWs)
      else carryOverReceiver(rWs, sess)
    }
    return true
  }

  /**
   * A receiver that was attached to a session the host just stopped (e.g. a resolution restart) stays approved for the
   * same host for a grace period, so the host's next session picks it up without a new scan/approval.
   */
  function carryOverReceiver(rWs, sess) {
    if (!rWs || rWs.readyState !== rWs.OPEN || !sess.hostClientId) return
    const state = rWs.__erSsState
    if (!state) return
    state.attachedSecondScreenToken = null
    if (rWs.__erSsPairId) dropPendingPair(rWs.__erSsPairId, { notify: false })
    const entry = {
      pairId: `pair_${crypto.randomBytes(8).toString('hex')}`,
      pairCode: '',
      ws: rWs,
      state,
      receiverIp: rWs.__erSsIp || '',
      screen: sess.receiverScreen,
      expiresAt: Date.now() + PAIR_APPROVED_GRACE_MS,
      approvedUntil: Date.now() + PAIR_APPROVED_GRACE_MS,
      hostClientId: sess.hostClientId,
    }
    pendingPairs.set(entry.pairId, entry)
    rWs.__erSsPairId = entry.pairId
  }

  async function handleProtectedHttpRoutes(req, res, pathname, reqUrl) {
    if (pathname !== API_PATHS.SECOND_SCREEN_SESSION) return false
    if (req.method === 'POST') {
      const body = await readBodyJson(req)
      sendHttpJson(res, 200, { ok: true, session: createSession(body) })
      return true
    }
    if (req.method === 'DELETE') {
      deleteSession(reqUrl.searchParams.get('token') || '')
      sendHttpJson(res, 200, { ok: true })
      return true
    }
    return false
  }

  /** Host-stream sockets must present the per-session hostKey (receivers know the token but not the key). */
  function attachHostStream(ssTok, ssKey) {
    const sess = ssTok ? secondScreenSessions.get(ssTok) : null
    if (!sess || !safeEqualString(ssKey, sess.hostKey)) return null
    return sess
  }

  /**
   * P7: the host stream inside the main process (LocalLanHost and HostAgent share it): no loopback socket, no hostKey.
   * Returns a WebSocket-shaped endpoint for the host side: send() feeds the hub, on('message') receives what the hub
   * sends the host (input, keyframe requests).
   */
  function attachLocalHostStream(token) {
    const sess = secondScreenSessions.get(String(token || ''))
    if (!sess) return null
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
    const state = { attachedSecondScreenToken: null, attachedHostSecondScreenToken: sess.token, wsReceiverId: null }
    // What the hub holds as sess.hostStreamWs: sendJson() on it delivers to the host side.
    const hubSide = {
      OPEN,
      readyState: OPEN,
      bufferedAmount: 0,
      isLocalHostStream: true,
      send(data) {
        if (hubSide.readyState !== OPEN) return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
        queueMicrotask(() => emit('message', buf, false))
      },
      close() {
        hostSide.close()
      },
    }
    const hostSide = {
      OPEN,
      CLOSED,
      readyState: OPEN,
      bufferedAmount: 0,
      binaryType: 'nodebuffer',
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
        if (hostSide.readyState !== OPEN) return
        const isBinary = Boolean(opts.binary) || typeof data !== 'string'
        if (isBinary) {
          handleBinaryMessage(hubSide, Buffer.isBuffer(data) ? data : Buffer.from(data), state)
          return
        }
        try {
          const msg = JSON.parse(data)
          if (msg && typeof msg === 'object') handleWsMessage(hubSide, msg, state, '127.0.0.1', { clientId: '', isLoopback: true })
        } catch {
          // ignore malformed host messages
        }
      },
      close() {
        if (hostSide.readyState === CLOSED) return
        hostSide.readyState = CLOSED
        hubSide.readyState = CLOSED
        cleanupSocket(hubSide, state, null)
        queueMicrotask(() => emit('close', 1000, Buffer.alloc(0)))
      },
      terminate() {
        hostSide.close()
      },
    }
    if (sess.hostStreamWs && sess.hostStreamWs !== hubSide) {
      try {
        sess.hostStreamWs.close()
      } catch {
        // ignore
      }
    }
    sess.hostStreamWs = hubSide
    sess.localHostStream = hostSide
    return hostSide
  }

  function notifyHosts(payload) {
    for (const peer of getHostPeers() || []) {
      if (peer?.ws) sendJson(peer.ws, payload)
    }
  }

  function dropPendingPair(pairId, { notify = true } = {}) {
    const entry = pendingPairs.get(pairId)
    if (!entry) return
    pendingPairs.delete(pairId)
    if (entry.ws && entry.ws.__erSsPairId === pairId) entry.ws.__erSsPairId = null
    if (notify) notifyHosts({ type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST, pairId, cancelled: true })
  }

  function prunePendingPairs() {
    const now = Date.now()
    for (const entry of pendingPairs.values()) {
      const alive = entry.ws && entry.ws.readyState === entry.ws.OPEN
      const expired = entry.approvedUntil ? entry.approvedUntil <= now : entry.expiresAt <= now
      if (!alive || expired) {
        dropPendingPair(entry.pairId)
        if (alive && entry.v2) {
          sendToReceiver(entry.ws, { type: WS_TYPES.SECOND_SCREEN_PAIR_RESULT, ok: false, reason: 'expired' })
          closeSocket(entry.ws, 4408, 'Pairing expired')
        }
      }
    }
  }

  function newestSession(hostClientId = '') {
    return (
      Array.from(secondScreenSessions.values())
        .filter((x) => !hostClientId || x.hostClientId === hostClientId)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0] ||
      null
    )
  }

  function attachApprovedPendingReceivers(sess) {
    prunePendingPairs()
    for (const entry of Array.from(pendingPairs.values())) {
      if (!entry.approvedUntil) continue
      if (entry.hostClientId && entry.hostClientId !== sess.hostClientId) continue
      dropPendingPair(entry.pairId, { notify: false })
      attachReceiver(entry.ws, entry.state, sess, entry.screen, entry.receiverIp)
    }
  }

  function attachReceiver(ws, state, sess, screen, remoteIp) {
    ws.__erSsState = state
    ws.__erSsIp = remoteIp
    state.attachedSecondScreenToken = sess.token
    sess.receivers.add(ws)
    if (state.wsReceiverId) sess.receiverMap?.set(state.wsReceiverId, ws)
    ws.__erInFlight = 0
    ws.__erPendingBin = null
    ws.__erRtcActive = false
    ws.__erVideoNeedKeyframe = true
    if (screen && typeof screen === 'object') {
      sess.receiverScreen = screen
    }
    authedWaiting.delete(ws)
    sendToReceiver(ws, {
      type: WS_TYPES.SECOND_SCREEN_JOINED,
      ok: true,
      receiverId: state.wsReceiverId,
      session: {
        token: sess.token,
        width: sess.width,
        height: sess.height,
        fps: sess.fps,
        orientation: sess.orientation,
      },
    })
    const scr = screen || sess.receiverScreen || {}
    console.log(
      `[SecondScreen] client joined token=${sess.token.slice(0, 10)}… device=${scr.deviceLabel || 'unknown'} css=${scr.cssWidth || 0}x${scr.cssHeight || 0} phys=${scr.physWidth || 0}x${scr.physHeight || 0} dpr=${scr.dpr || 1} hasCachedFrame=${Boolean(sess.lastBinaryFrame || sess.lastFrame)}`
    )
    if (sess.isVideoStream) {
      // Request a brand-new live IDR so the receiver joins on an exact live GOP instead of a stale cached frame
      requestHostKeyframe(sess, true)
    } else if (sess.lastBinaryFrame) {
      sendBinaryFramePaced(ws, sess.lastBinaryFrame)
    } else if (sess.lastFrame) {
      sendToReceiver(ws, JSON.parse(sess.lastFrame))
    } else if (sess.lastError) {
      sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, token: sess.token, message: sess.lastError })
    }
    const v2 = ws.__erSsV2
    if (!v2) audit('second-screen-legacy-join', { receiverIp: remoteIp, deviceLabel: String(screen?.deviceLabel || '').slice(0, 64) })
    const hostPeer = peersByClientId.get(sess.hostClientId)
    if (hostPeer) {
      sendJson(hostPeer.ws, {
        type: WS_TYPES.SECOND_SCREEN_CLIENT_JOINED,
        token: sess.token,
        receiverId: state.wsReceiverId,
        receiverIp: remoteIp,
        screen: screen || null,
        // P7: who this is and whether the stream is sealed; legacy receivers are plaintext.
        encrypted: Boolean(v2),
        legacy: !v2,
        ...(v2 ? { receiver: receiverInfo(v2) } : {}),
      })
    }
  }

  // ---- P7 v2 receivers ----

  function receiverInfo(v2) {
    return {
      publicKeyHex: v2.publicKeyHex,
      fingerprint: fingerprintOf(v2.publicKeyHex),
      runtime: v2.runtime,
      keyProtection: v2.keyProtection,
      name: v2.name,
    }
  }

  function fingerprintOf(pub) {
    try {
      return String(receiverTrust?.fingerprint?.(pub) || '')
    } catch {
      return ''
    }
  }

  function trustedRecordFor(pub) {
    try {
      return receiverTrust?.isTrusted?.(pub) || null
    } catch {
      return null
    }
  }

  /** A trusted receiver with no session to join: keep it authenticated until the host starts one. */
  function parkAuthedReceiver(ws) {
    const state = ws.__erSsState
    if (state) state.attachedSecondScreenToken = null
    if (ws.readyState !== ws.OPEN) return
    authedWaiting.add(ws)
    sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: true, approved: true, hubVersion })
  }

  function attachAuthedWaiting(sess) {
    for (const ws of Array.from(authedWaiting)) {
      authedWaiting.delete(ws)
      if (ws.readyState !== ws.OPEN || !ws.__erSsV2?.cipher) continue
      attachReceiver(ws, ws.__erSsState, sess, ws.__erSsV2.screen, ws.__erSsIp || '')
    }
  }

  function admitTrustedReceiver(ws, state) {
    const v2 = ws.__erSsV2
    try {
      receiverTrust?.touch?.(v2.publicKeyHex)
    } catch {
      // lastSeen is best effort
    }
    const sess = newestSession()
    if (sess) attachReceiver(ws, state, sess, v2.screen, ws.__erSsIp || '')
    else parkAuthedReceiver(ws)
  }

  function handleReceiverHello(ws, msg, state, remoteIp) {
    if (!receiverTrust) {
      sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: false, error: 'V2_UNSUPPORTED', hubVersion })
      return
    }
    if (ws.__erSsV2 || state.attachedSecondScreenToken || ws.__erSsPairId) {
      closeSocket(ws, 4400, 'Handshake already started')
      return
    }
    const hello = parseReceiverHello(msg)
    let hostKey = null
    try {
      hostKey = receiverTrust.hostKey?.() || null
    } catch {
      hostKey = null
    }
    if (!hello || !hostKey) {
      sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, message: hello ? '主机身份密钥不可用' : '握手消息无效' })
      closeSocket(ws, 4400, 'Bad hello')
      return
    }
    // One handshake per address at a time: a newer attempt replaces an unfinished one.
    for (const other of v2Sockets) {
      if (other === ws || other.__erSsIp !== remoteIp) continue
      const ov = other.__erSsV2
      if (ov && (ov.phase === 'challenged' || (ov.phase === 'authed' && other.__erSsPairId))) {
        if (other.__erSsPairId) dropPendingPair(other.__erSsPairId)
        closeSocket(other, 4409, 'Superseded')
      }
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
      closeSocket(ws, 4400, 'Bad hello')
      return
    }
    ws.__erSsState = state
    ws.__erSsIp = remoteIp
    ws.__erSsV2 = {
      phase: 'challenged',
      pending: created.pending,
      publicKeyHex: hello.publicKeyHex,
      runtime: hello.runtime,
      keyProtection: hello.keyProtection,
      name: hello.name || String(hello.screen?.deviceLabel || '').slice(0, 64),
      screen: hello.screen,
      cipher: null,
      timer: setTimeout(() => {
        if (ws.__erSsV2?.phase === 'challenged') closeSocket(ws, 4408, 'Handshake timeout')
      }, HANDSHAKE_TTL_MS),
    }
    ws.__erSsV2.timer.unref?.()
    v2Sockets.add(ws)
    sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_CHALLENGE, ...created.challenge })
  }

  function handleReceiverAuth(ws, msg, state) {
    const v2 = ws.__erSsV2
    if (!v2 || v2.phase !== 'challenged') {
      closeSocket(ws, 4400, 'Unexpected auth')
      return
    }
    clearTimeout(v2.timer)
    const res = verifyReceiverAuth({ pending: v2.pending, auth: msg })
    v2.pending = null
    if (!res.ok) {
      audit('second-screen-receiver-auth-failed', { receiverIp: ws.__erSsIp || '', reason: res.reason, fingerprint: fingerprintOf(v2.publicKeyHex) })
      v2.phase = 'failed'
      sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, message: '接收端身份校验失败' })
      closeSocket(ws, 4401, 'Receiver authentication failed')
      return
    }
    v2.phase = 'authed'
    v2.hs = res.hs
    v2.code = res.code
    v2.cipher = createTunnelCipher(res.K, res.tunnelId, 'host')
    const record = trustedRecordFor(v2.publicKeyHex)
    if (record) {
      audit('second-screen-receiver-connected', { receiverIp: ws.__erSsIp || '', fingerprint: fingerprintOf(v2.publicKeyHex), runtime: v2.runtime })
      try {
        onTrustedReceiver?.(v2.publicKeyHex)
      } catch {}
      admitTrustedReceiver(ws, state)
      return
    }
    // Unknown key: both ends show the code they derived; the host user compares and approves.
    prunePendingPairs()
    if (Array.from(pendingPairs.values()).filter((e) => !e.approvedUntil).length >= PAIR_MAX_PENDING) {
      sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_PAIR_RESULT, ok: false, reason: 'queue-full' })
      closeSocket(ws, 4429, 'Pairing queue full')
      return
    }
    const entry = {
      pairId: `pair_${crypto.randomBytes(8).toString('hex')}`,
      pairCode: v2.code,
      ws,
      state,
      receiverIp: ws.__erSsIp || '',
      screen: v2.screen,
      expiresAt: Date.now() + PAIR_TTL_MS,
      approvedUntil: 0,
      v2: true,
    }
    pendingPairs.set(entry.pairId, entry)
    ws.__erSsPairId = entry.pairId
    sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_PAIR_PENDING, pairId: entry.pairId, expiresAt: entry.expiresAt })
    notifyHosts({
      type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST,
      v: 2,
      pairId: entry.pairId,
      pairCode: entry.pairCode,
      receiverIp: entry.receiverIp,
      deviceLabel: v2.name,
      runtime: v2.runtime,
      fingerprint: fingerprintOf(v2.publicKeyHex),
      keyProtection: v2.keyProtection,
      expiresAt: entry.expiresAt,
    })
  }

  /** Host user approved a v2 receiver: remember its key (second-screen only), then admit it. */
  function approveV2Pair(entry, targetToken) {
    const ws = entry.ws
    const v2 = ws.__erSsV2
    dropPendingPair(entry.pairId)
    if (!v2 || ws.readyState !== ws.OPEN) return
    try {
      receiverTrust?.remember?.({
        publicKeyHex: v2.publicKeyHex,
        name: v2.name,
        runtime: v2.runtime,
        keyProtection: v2.keyProtection,
        receiverIp: ws.__erSsIp || '',
      })
    } catch (err) {
      sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_PAIR_RESULT, ok: false, reason: 'store-failed' })
      closeSocket(ws, 4500, String(err?.message || 'Trust store failed').slice(0, 100))
      return
    }
    audit('second-screen-receiver-paired', { receiverIp: ws.__erSsIp || '', fingerprint: fingerprintOf(v2.publicKeyHex), runtime: v2.runtime, keyProtection: v2.keyProtection })
    sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_PAIR_RESULT, ok: true, hostName: String(receiverTrust?.hostName?.() || '') })
    const target = targetToken ? secondScreenSessions.get(String(targetToken)) : null
    if (target) attachReceiver(ws, ws.__erSsState, target, v2.screen, ws.__erSsIp || '')
    else admitTrustedReceiver(ws, ws.__erSsState)
  }

  /** Revocation: every live socket holding this key is told (sealed) and closed; it must pair again. */
  function kickReceiverByKey(publicKeyHex) {
    const pub = String(publicKeyHex || '').trim().toLowerCase()
    let kicked = 0
    for (const ws of Array.from(v2Sockets)) {
      if (ws.__erSsV2?.publicKeyHex !== pub) continue
      authedWaiting.delete(ws)
      if (ws.__erSsPairId) dropPendingPair(ws.__erSsPairId)
      if (ws.__erSsV2.cipher) sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_CLOSED, reason: 'revoked' })
      ws.__erSsV2.phase = 'revoked'
      closeSocket(ws, 4403, 'Revoked')
      kicked += 1
    }
    return kicked
  }

  /**
   * D4b: the TV switched to TV remote on this computer. Unlike a revoke it stays paired: just close, no revoked notice.
   */
  function dropReceiverByKey(publicKeyHex, code = 4409, reason = 'Switched') {
    const pub = String(publicKeyHex || '').trim().toLowerCase()
    let dropped = 0
    for (const ws of Array.from(v2Sockets)) {
      if (ws.__erSsV2?.publicKeyHex !== pub) continue
      authedWaiting.delete(ws)
      if (ws.__erSsPairId) dropPendingPair(ws.__erSsPairId)
      closeSocket(ws, code, reason)
      dropped += 1
    }
    return dropped
  }

  /** Receivers currently connected with a device key (for the host's "paired receivers" view). */
  function listV2Receivers() {
    return Array.from(v2Sockets)
      .filter((ws) => ws.__erSsV2?.phase === 'authed')
      .map((ws) => ({
        ...receiverInfo(ws.__erSsV2),
        receiverIp: ws.__erSsIp || '',
        receiverId: ws.__erSsState?.wsReceiverId || null,
        attached: Boolean(ws.__erSsState?.attachedSecondScreenToken),
        pairing: Boolean(ws.__erSsPairId),
      }))
  }

  /** A sealed control message from a v2 receiver: only receiver-side types, then the normal role gate. */
  function handleV2Control(ws, msg, state) {
    if (!msg || typeof msg.type !== 'string' || !V2_RECEIVER_TYPES.has(msg.type)) return
    handleWsMessage(ws, msg, state, ws.__erSsIp || '', { clientId: '', isLoopback: false, sealed: true })
  }

  /** Token-less join on a pairing-enabled hub: queue it and ask the local host user to approve. */
  function queuePairRequest(ws, msg, state, remoteIp) {
    prunePendingPairs()
    const existing = ws.__erSsPairId ? pendingPairs.get(ws.__erSsPairId) : null
    let entry = existing
    if (!entry) {
      const sameIp = Array.from(pendingPairs.values()).find((e) => e.receiverIp === remoteIp && !e.approvedUntil)
      if (sameIp) dropPendingPair(sameIp.pairId)
      if (pendingPairs.size >= PAIR_MAX_PENDING) {
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: false, error: 'PAIR_QUEUE_FULL', hubVersion })
        return
      }
      entry = {
        pairId: `pair_${crypto.randomBytes(8).toString('hex')}`,
        pairCode: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'),
        ws,
        state,
        receiverIp: remoteIp,
        screen: msg.screen && typeof msg.screen === 'object' ? msg.screen : null,
        expiresAt: Date.now() + PAIR_TTL_MS,
        approvedUntil: 0,
      }
      pendingPairs.set(entry.pairId, entry)
      ws.__erSsPairId = entry.pairId
    } else if (msg.screen && typeof msg.screen === 'object') {
      entry.screen = msg.screen
    }
    sendJson(ws, {
      type: WS_TYPES.SECOND_SCREEN_JOINED,
      ok: false,
      waiting: true,
      pairCode: entry.pairCode,
      approved: Boolean(entry.approvedUntil),
      hubVersion,
    })
    if (!existing) {
      notifyHosts({
        type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST,
        pairId: entry.pairId,
        pairCode: entry.pairCode,
        receiverIp: remoteIp,
        deviceLabel: String(entry.screen?.deviceLabel || '').slice(0, 64),
        expiresAt: entry.expiresAt,
        legacy: true,
      })
    }
  }

  function handleBinaryMessage(ws, raw, state) {
    const v2 = ws.__erSsV2
    if (v2) {
      // A v2 receiver speaks only sealed records after M3; anything else (or a replayed / skipped record) ends it.
      if (!v2.cipher) {
        closeSocket(ws, 4400, 'Unexpected binary')
        return true
      }
      let opened
      try {
        opened = v2.cipher.opener.open(raw)
      } catch {
        v2.cipher = null
        closeSocket(ws, 4400, 'Bad record')
        return true
      }
      if (opened.type === RECEIVER_RECORD_CONTROL) {
        let msg = null
        try {
          msg = JSON.parse(opened.plaintext.toString('utf8'))
        } catch {
          msg = null
        }
        if (msg && typeof msg === 'object') handleV2Control(ws, msg, state)
        return true
      }
      if (opened.type === RECEIVER_RECORD_BINARY) {
        return handlePlainBinary(ws, opened.plaintext, state)
      }
      return true
    }
    return handlePlainBinary(ws, raw, state)
  }

  function handlePlainBinary(ws, raw, state) {
    if (state.attachedSecondScreenToken) {
      if (raw.length === 1 && raw[0] === 0xac) {
        ws.__erInFlight = 0
        if (ws.__erPendingBin && !ws.__erRtcActive) {
          const next = ws.__erPendingBin
          ws.__erPendingBin = null
          sendBinaryFramePaced(ws, next)
        }
      }
      return true
    }
    if (state.attachedHostSecondScreenToken) {
      const sess = secondScreenSessions.get(state.attachedHostSecondScreenToken)
      if (!sess) return true
      sess.lastError = null
      const packetType = raw && raw.length >= 1 ? raw[0] : 0
      const isVideoPacket = packetType === 1 || packetType === 2
      if (isVideoPacket) {
        sess.isVideoStream = true
        if (packetType === 1) {
          sess.lastBinaryFrame = raw
        }
      } else {
        sess.isVideoStream = false
        sess.lastBinaryFrame = raw
      }
      if (!sess.framesReceived) {
        console.log(
          `[SecondScreen] first binary frame token=${sess.token} type=${packetType} bytes=${raw.length} receivers=${sess.receivers.size}`
        )
      }
      sess.framesReceived = (sess.framesReceived || 0) + 1
      if (sess.receivers.size === 0) return true
      for (const rWs of sess.receivers) {
        if (isVideoPacket) {
          sendVideoFrameSafe(sess, rWs, raw, packetType)
        } else {
          sendBinaryFramePaced(rWs, raw)
        }
      }
      return true
    }
    return false
  }

  function handleWsMessage(ws, msg, state, remoteIp, ctx = {}) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('second_screen:')) return false

    // P7: a socket that started the v2 handshake sends only its M3 in clear; everything after M3 is sealed.
    if (ws.__erSsV2 && !ctx.sealed) {
      if (msg.type === WS_TYPES.SECOND_SCREEN_AUTH) handleReceiverAuth(ws, msg, state)
      return true
    }
    if (msg.type === WS_TYPES.SECOND_SCREEN_HELLO) {
      // Receivers only (no registered peer, no host stream).
      if (!ctx.clientId && !state.attachedHostSecondScreenToken) handleReceiverHello(ws, msg, state, remoteIp)
      return true
    }
    if (msg.type === WS_TYPES.SECOND_SCREEN_AUTH) return true

    if (msg.type === WS_TYPES.SECOND_SCREEN_JOIN) {
      if (!legacyAllowed()) {
        // Compatibility switch off: only receivers that completed the v2 handshake get a session.
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: false, error: 'UPGRADE_REQUIRED', hubVersion })
        return true
      }
      let sess = msg.token ? secondScreenSessions.get(String(msg.token)) : null
      if (!sess) {
        const pending = ws.__erSsPairId ? pendingPairs.get(ws.__erSsPairId) : null
        if (pending?.approvedUntil && pending.approvedUntil > Date.now()) {
          // Already approved (or carried over from the host's previous session): attach to that host's newest
          // session, or keep waiting until it starts one. Never another host's session.
          const next = newestSession(pending.hostClientId || '')
          if (!next) {
            sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: true, approved: true, pairCode: pending.pairCode, hubVersion })
            return true
          }
          dropPendingPair(pending.pairId, { notify: false })
          sess = next
        } else if (allowPairing) {
          queuePairRequest(ws, msg, state, remoteIp)
          return true
        }
      }
      if (!sess) {
        // No fallback to "the newest session": a receiver must present a valid token (scan the host's QR code).
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: false, error: 'TOKEN_REQUIRED', hubVersion })
        sendJson(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, message: '接入凭证缺失或已失效，请在主机上重新扫码连接' })
        return true
      }
      attachReceiver(ws, state, sess, msg.screen, remoteIp)
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_PAIR_DECISION) {
      const isLocalHost = Boolean(ctx.isLoopback) && (getHostPeers() || []).some((p) => p?.ws === ws)
      if (!isLocalHost) return true
      prunePendingPairs()
      const entry = pendingPairs.get(String(msg.pairId || ''))
      if (!entry) return true
      if (entry.v2) {
        if (msg.approve) {
          approveV2Pair(entry, msg.token)
        } else {
          dropPendingPair(entry.pairId)
          audit('second-screen-receiver-rejected', { receiverIp: entry.receiverIp, fingerprint: fingerprintOf(entry.ws.__erSsV2?.publicKeyHex) })
          sendToReceiver(entry.ws, { type: WS_TYPES.SECOND_SCREEN_PAIR_RESULT, ok: false, reason: 'rejected' })
          closeSocket(entry.ws, 4403, 'Pairing rejected')
        }
        return true
      }
      if (!msg.approve) {
        dropPendingPair(entry.pairId)
        sendJson(entry.ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, message: '主机拒绝了此设备的副屏接入请求' })
        try {
          entry.ws.close(4403, 'Pairing rejected')
        } catch {
          // ignore
        }
        return true
      }
      const target = msg.token ? secondScreenSessions.get(String(msg.token)) : newestSession()
      if (target) {
        dropPendingPair(entry.pairId)
        attachReceiver(entry.ws, entry.state, target, entry.screen, entry.receiverIp)
      } else {
        // Approved before the host started a session: attach as soon as one is created.
        entry.approvedUntil = Date.now() + PAIR_APPROVED_GRACE_MS
        sendJson(entry.ws, { type: WS_TYPES.SECOND_SCREEN_JOINED, ok: false, waiting: true, approved: true, pairCode: entry.pairCode, hubVersion })
        notifyHosts({ type: WS_TYPES.SECOND_SCREEN_PAIR_REQUEST, pairId: entry.pairId, cancelled: true })
      }
      return true
    }

    // Role gate: every other second-screen message must reference a live session and come from the right side.
    const gatedSess = msg.token ? secondScreenSessions.get(String(msg.token)) : null
    if (!gatedSess) return true
    const isReceiver = state.attachedSecondScreenToken === gatedSess.token
    const isHost =
      Boolean(ctx.clientId && ctx.clientId === gatedSess.hostClientId) ||
      state.attachedHostSecondScreenToken === gatedSess.token
    if (RECEIVER_ONLY_TYPES.has(msg.type) && !isReceiver) return true
    if (HOST_ONLY_TYPES.has(msg.type) && !isHost) return true
    if (msg.type === WS_TYPES.SECOND_SCREEN_RTC && !isReceiver && !isHost) return true

    if (msg.type === WS_TYPES.SECOND_SCREEN_RESIZE && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (msg.screen && typeof msg.screen === 'object') {
        sess.receiverScreen = msg.screen
      }
      const scr = msg.screen || {}
      console.log(
        `[SecondScreen] client resized token=${sess.token} css=${scr.cssWidth || 0}x${scr.cssHeight || 0} phys=${scr.physWidth || 0}x${scr.physHeight || 0} dpr=${scr.dpr || 1} orientation=${scr.orientation || ''} scaleMode=${scr.scaleMode || ''}`
      )
      const hostPeer = peersByClientId.get(sess.hostClientId)
      if (hostPeer) {
        sendJson(hostPeer.ws, {
          type: WS_TYPES.SECOND_SCREEN_RESIZE,
          token: sess.token,
          // Lets the host shape the display for one receiver only; the others show it letterboxed.
          receiverId: state.wsReceiverId,
          screen: msg.screen || null,
        })
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (sess.isVideoStream) {
        ws.__erVideoNeedKeyframe = true
        requestHostKeyframe(sess, true)
        return true
      }
      if (sess.lastBinaryFrame) {
        sendBinaryFramePaced(ws, sess.lastBinaryFrame)
      } else if (sess.lastFrame) {
        sendToReceiver(ws, JSON.parse(sess.lastFrame))
      } else if (sess.lastError) {
        sendToReceiver(ws, { type: WS_TYPES.SECOND_SCREEN_ERROR, token: sess.token, message: sess.lastError })
      }
      requestHostKeyframe(sess, true)
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_RECONFIGURED && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (typeof msg.virtualDisplayId === 'number') sess.virtualDisplayId = msg.virtualDisplayId
      if (Number(msg.width) > 0) sess.width = Number(msg.width)
      if (Number(msg.height) > 0) sess.height = Number(msg.height)
      if (Number(msg.fps) > 0) sess.fps = Number(msg.fps)
      if (typeof msg.orientation === 'string') sess.orientation = msg.orientation
      sess.lastFrame = null
      sess.lastBinaryFrame = null
      sess.lastError = null
      console.log(
        `[SecondScreen] reconfigured token=${sess.token} displayId=${sess.virtualDisplayId} ${sess.width}x${sess.height}@${sess.fps} (${sess.orientation})`
      )
      for (const rWs of sess.receivers) {
        rWs.__erVideoNeedKeyframe = true
        sendToReceiver(rWs, {
          type: WS_TYPES.SECOND_SCREEN_RECONFIGURED,
          token: sess.token,
          session: {
            token: sess.token,
            width: sess.width,
            height: sess.height,
            fps: sess.fps,
            orientation: sess.orientation,
          },
        })
      }
      requestHostKeyframe(sess, true)
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_TOAST && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      for (const rWs of sess.receivers) {
        sendToReceiver(rWs, {
          type: WS_TYPES.SECOND_SCREEN_TOAST,
          token: sess.token,
          level: msg.level || 'info',
          message: String(msg.message || ''),
        })
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_ERROR && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      sess.lastError = String(msg.message || '宿主机屏幕采集失败')
      console.log(`[SecondScreen] error token=${sess.token} msg=${sess.lastError}`)
      for (const rWs of sess.receivers) {
        sendToReceiver(rWs, {
          type: WS_TYPES.SECOND_SCREEN_ERROR,
          token: sess.token,
          message: sess.lastError,
        })
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_FRAME && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      sess.lastError = null
      const serialized = JSON.stringify(msg)
      if (!sess.framesReceived) {
        console.log(
          `[SecondScreen] first frame received token=${sess.token} bytes=${serialized.length} receivers=${sess.receivers.size}`
        )
      }
      sess.framesReceived = (sess.framesReceived || 0) + 1
      if (msg.packetType === 3 || msg.packetType === 1 || msg.dataUrl) {
        sess.lastFrame = serialized
      }
      if (sess.receivers.size === 0) return true
      for (const rWs of sess.receivers) {
        if (rWs.readyState === rWs.OPEN && rWs.bufferedAmount < 256 * 1024) {
          if (rWs.__erSsV2) sendToReceiver(rWs, msg)
          else rWs.send(serialized)
        }
      }
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded += serialized.length
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_RTC_ACTIVE && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      ws.__erRtcActive = Boolean(msg.active)
      if (!ws.__erRtcActive) {
        ws.__erInFlight = 0
        ws.__erPendingBin = null
        ws.__erVideoNeedKeyframe = true
        requestHostKeyframe(sess, true)
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_RTC && msg.token && msg.signal) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      if (state.attachedSecondScreenToken === sess.token) {
        const hostPeer = peersByClientId.get(sess.hostClientId)
        if (hostPeer) {
          sendJson(hostPeer.ws, {
            type: WS_TYPES.SECOND_SCREEN_RTC,
            token: sess.token,
            receiverId: state.wsReceiverId,
            signal: msg.signal,
          })
        }
      } else {
        const target =
          (msg.receiverId && sess.receiverMap?.get(msg.receiverId)) ||
          Array.from(sess.receivers)[0]
        if (target) {
          sendToReceiver(target, {
            type: WS_TYPES.SECOND_SCREEN_RTC,
            token: sess.token,
            signal: msg.signal,
          })
        }
      }
      return true
    }

    if (msg.type === WS_TYPES.SECOND_SCREEN_INPUT && msg.token) {
      const sess = secondScreenSessions.get(msg.token)
      if (!sess) return true
      // Only mouse / keyboard / text commands with their own fields; keyboard and text only on the sealed channel.
      const payload = sanitizeSecondScreenInput(msg.payload, { allowKeyboard: Boolean(ws.__erSsV2 && ctx.sealed) })
      if (!payload) return true
      const forwarded = {
        type: WS_TYPES.SECOND_SCREEN_INPUT,
        token: sess.token,
        virtualDisplayId: sess.virtualDisplayId,
        payload,
      }
      if (sess.hostStreamWs && sess.hostStreamWs.readyState === sess.hostStreamWs.OPEN) {
        sendJson(sess.hostStreamWs, forwarded)
      } else {
        const hostPeer = peersByClientId.get(sess.hostClientId)
        if (hostPeer) sendJson(hostPeer.ws, forwarded)
      }
      return true
    }

    // Any other second_screen:* message is consumed here and never relayed further.
    return true
  }

  function cleanupSocket(ws, state, currentClientId) {
    if (ws.__erSsPairId) dropPendingPair(ws.__erSsPairId)
    if (ws.__erSsV2) {
      clearTimeout(ws.__erSsV2.timer)
      ws.__erSsV2.pending = null
      v2Sockets.delete(ws)
      authedWaiting.delete(ws)
    }
    if (state.attachedHostSecondScreenToken) {
      const sess = secondScreenSessions.get(state.attachedHostSecondScreenToken)
      if (sess && sess.hostStreamWs === ws) {
        sess.hostStreamWs = null
      }
    }
    if (state.attachedSecondScreenToken) {
      const sess = secondScreenSessions.get(state.attachedSecondScreenToken)
      if (sess) {
        sess.receivers.delete(ws)
        if (state.wsReceiverId) sess.receiverMap?.delete(state.wsReceiverId)
        const hostPeer = peersByClientId.get(sess.hostClientId)
        if (hostPeer) {
          sendJson(hostPeer.ws, {
            type: WS_TYPES.SECOND_SCREEN_CLIENT_LEFT,
            token: sess.token,
            receiverId: state.wsReceiverId,
            remainingReceivers: sess.receivers.size,
          })
        }
      }
    }
    if (currentClientId) {
      for (const [tok, sess] of secondScreenSessions.entries()) {
        if (sess.hostClientId === currentClientId) {
          secondScreenSessions.delete(tok)
          for (const rWs of sess.receivers) {
            sendToReceiver(rWs, { type: WS_TYPES.SECOND_SCREEN_CLOSED, token: tok })
            if (rWs.__erSsV2) parkAuthedReceiver(rWs)
          }
        }
      }
    }
  }

  return {
    secondScreenSessions,
    createSession,
    deleteSession,
    attachHostStream,
    attachLocalHostStream,
    kickReceiverByKey,
    dropReceiverByKey,
    listV2Receivers,
    handlePublicHttpRoutes,
    handleProtectedHttpRoutes,
    handleBinaryMessage,
    handleWsMessage,
    cleanupSocket,
  }
}
