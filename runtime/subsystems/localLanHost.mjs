import crypto from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { collectDirectConnectEndpoints } from '../../shared/directConnect.mjs'
import { REGISTER_AUTH_TYPE, createRegisterNonce } from '../../shared/hubAuth.mjs'
import {
  HUB_FORWARDABLE_TYPES,
  acceptRegisterAuth,
  buildRegisterPending,
  buildRpcPeerOffline,
  buildSessionGateError,
  createConnAuth,
  evaluateAssistGate,
  evaluateRegisterAuth,
  isMatchedAssistCode,
  isSameWorkspace,
  normalizeCodeId,
  resolveRegisterAuthTarget,
  shouldParkRegister,
  stampForwardedMessage,
  verifiedKeyFor,
} from '../../shared/hub/index.mjs'
import { getLocalIpv4Info, hashAccountForDiscovery } from './lanDiscovery.mjs'
import { buildDiscoveryBeacon } from '../../shared/discoveryBeacon.mjs'
import { API_PATHS } from '../../shared/protocol.mjs'
import { selectWsAuthProtocol } from '../../shared/wsAuth.mjs'
import { createSecondScreenHub } from '../../server/modules/secondScreenHub.mjs'
import { createTvRemoteHub } from '../../server/modules/tvRemoteHub.mjs'
import { createLocalActionApi } from '../../server/modules/localActionApi.mjs'
import {
  PAIR_PROOF_VERSION,
  computeClaimMac,
  computeConfirmMac,
  createPairNonce,
  macEquals,
  normalizePairCode,
} from '../../shared/pairingProof.mjs'

const PAIR_CLAIM_WINDOW_MS = 60 * 1000
const PAIR_CLAIM_MAX_PER_IP = 6
const PAIR_CLAIM_MAX_FAILURES = 10

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('payload_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('invalid_json'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, data, { cors = true } = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...(cors
      ? {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        }
      : {}),
  })
  res.end(body)
}

const LAN_WS_MAX_PAYLOAD = 32 * 1024 * 1024
/** Same grace the cloud hub gives a dropped session member before closing its session (server/index.mjs). */
const LAN_RECONNECT_GRACE_MS = Math.max(100, Number(process.env.EASYREMOTE_RECONNECT_GRACE_MS) || 12000)
const SECOND_SCREEN_HTML_PATH = fileURLToPath(new URL('../../server/secondScreenClient.html', import.meta.url))

/**
 * P7: the second-screen hub's receiver-trust dependencies on a device endpoint (networking.md D4). Receivers pair
 * into the trust store as alg 'p256', permission 'second-screen', source 'receiver-pairing'; the host answers with
 * its receiver-facing P-256 key, vouched for by the Ed25519 device key.
 */
export function createReceiverTrustDeps({
  peerTrust,
  getDeviceIdentity = () => null,
  encryptSecret,
  decryptSecret,
  baseDir = '',
  hostName = () => os.hostname(),
  audit = () => {},
  onChanged = () => {},
} = {}) {
  let cached = null
  const opts = baseDir ? { baseDir } : {}
  return {
    hostKey() {
      if (!cached) {
        cached = peerTrust.loadOrCreateReceiverHostKey({
          ...opts,
          ...(encryptSecret ? { encryptSecret } : {}),
          ...(decryptSecret ? { decryptSecret } : {}),
          deviceIdentity: getDeviceIdentity(),
        })
      }
      return cached
    },
    hostName: () => String(hostName() || os.hostname()),
    isTrusted(pub) {
      const rec = peerTrust.getTrustedPeer(pub, opts)
      return rec && rec.alg === 'p256' ? rec : null
    },
    remember({ publicKeyHex, name, runtime, keyProtection }) {
      const rec = peerTrust.trustPeer(
        {
          alg: 'p256',
          publicKeyHex,
          name: name || (runtime === 'tv' ? '电视' : '浏览器'),
          os: runtime === 'tv' ? 'android-tv' : 'browser',
          runtime,
          permission: 'second-screen',
          source: 'receiver-pairing',
          remember: true,
          keyProtection,
        },
        opts
      )
      peerTrust.touchTrustedPeer(publicKeyHex, { ...opts, e2e: true })
      try {
        onChanged({ kind: 'paired', publicKeyHex })
      } catch {}
      return rec
    },
    touch(pub) {
      peerTrust.touchTrustedPeer(pub, { ...opts, e2e: true })
    },
    fingerprint: (pub) => peerTrust.computePublicKeyFingerprint(pub),
    audit,
  }
}

function isLoopbackAddress(ip) {
  const v = String(ip || '').replace(/^::ffff:/, '')
  return v === '127.0.0.1' || v === '::1' || v.startsWith('127.')
}


/**
 * Embedded per-device LAN peer listener + passive UDP discovery responder + lightweight WS signaling hub.
 * Enables out-of-the-box LAN AirDrop-style discovery & direct connections without running a separate server.
 */
export class LocalLanHost {
  constructor({
    deviceName = os.hostname(),
    osName = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
    publicKeyHex = '',
    fingerprint = '',
    workspaceId = '',
    accountId = '',
    allowLanDiscovery = true,
    peerTrust = null,
    configStore = null,
    onPairingCompleted = null,
    reconnectGraceMs = LAN_RECONNECT_GRACE_MS,
    // P7: receiver device keys (createReceiverTrustDeps) and the compatibility switch for pre-P7 receivers.
    receiverTrust = null,
    legacySecondScreen = true,
    // D4b: TV remote ({ request, ended }); the host agent decides and runs the main-screen stream. Its own endpoint
    // (/tv-remote-ws), never mixed with second screen.
    tvRemote = null,
  } = {}) {
    this.reconnectGraceMs = Math.max(10, Number(reconnectGraceMs) || LAN_RECONNECT_GRACE_MS)
    this.deviceName = String(deviceName || os.hostname())
    this.osName = String(osName || 'macos')
    this.publicKeyHex = String(publicKeyHex || '')
    this.fingerprint = String(fingerprint || '')
    this.workspaceId = String(workspaceId || '')
    this.accountId = String(accountId || '')
    this.allowLanDiscovery = Boolean(allowLanDiscovery)
    this.peerTrust = peerTrust
    this.configStore = configStore
    this.onPairingCompleted = onPairingCompleted
    this.receiverTrust = receiverTrust
    this.legacySecondScreen = legacySecondScreen
    this.tvRemote = tvRemote

    this.server = null
    this.wss = null
    this.udpBeacon = null
    this.port = 0
    this.discoveryPort = 9447
    this.running = false
    this.externalServerDetected = false

    this.wsPeers = new Map() // clientId -> { ws, meta }
    /**
     * Accepted sessions this hub relayed: sessionId -> { controllerClientId, controlledClientId, acceptedAt }.
     * A member whose socket drops without session:close gets the grace below; then the survivor is told the
     * session ended and the controlled device goes back to online, as on the cloud hub.
     */
    this.lanSessions = new Map()
    this.reconnectGraceTimers = new Map() // clientId -> timer
    /**
     * This device's own app, attached over IPC (D1b) instead of a loopback WebSocket. Only the main process can
     * create it; its clientId is reserved against every socket.
     */
    this.selfPeer = null // { attachId, socket, conn, deliver, onClosed }
    this.selfAttachSeq = 0
    this.secondScreenRelayStats = { framesForwarded: 0, bytesForwarded: 0 }
    // Wireless second screen is hosted by this device's own LAN hub (not by whichever signaling the app follows).
    this.secondScreenHub = createSecondScreenHub({
      secondScreenHtmlPath: SECOND_SCREEN_HTML_PATH,
      getPort: () => this.port || 9446,
      getLanIps: () => this.getLanIps(),
      peersByClientId: this.wsPeers,
      relayStats: this.secondScreenRelayStats,
      sendJson: (ws, payload) => this.sendTo(ws, payload),
      sendHttpJson: (res, status, data) => sendJson(res, status, data, { cors: false }),
      readBodyJson: (req) => readJsonBody(req),
      allowPairing: true,
      getHostPeers: () => this.getLocalHostPeers(),
      receiverTrust: this.receiverTrust,
      legacyMode: () => this.isLegacySecondScreenAllowed(),
      // The TV does one thing at a time: second screen here ends its TV remote session here.
      onTrustedReceiver: (pub) => this.tvRemoteHub?.dropByKey(pub, { reason: 'switched-to-second-screen' }),
    })
    this.tvRemoteHub =
      this.receiverTrust && this.tvRemote
        ? createTvRemoteHub({
            receiverTrust: this.receiverTrust,
            control: {
              request: async (req) => {
                // And the other way round: TV remote ends this TV's second-screen connection.
                this.secondScreenHub.dropReceiverByKey(req.publicKeyHex)
                return this.tvRemote.request(req)
              },
              ended: (sid, reason) => this.tvRemote.ended?.(sid, reason),
            },
          })
        : null
    // CLI / MCP local actions (/api/v1/local/*): delivered to this device's app over the IPC self peer.
    this.localActionApi = createLocalActionApi({
      authToken: '',
      port: 9446,
      discoveryPort: 9447,
      getLanIps: () => this.getLanIps(),
      peersByClientId: new Map(),
      sanitizePeer: (peer) => this.sanitizePeer(peer),
      sendJson: (ws, payload) => this.sendTo(ws, payload),
      sendHttpJson: (res, status, data) => sendJson(res, status, data, { cors: false }),
      readBodyJson: (req) => readJsonBody(req),
      findLocalUi: () => {
        const selfId = this.selfClientId()
        return selfId ? this.wsPeers.get(selfId) || null : null
      },
      // The LAN hub only sees peers connected to it. Any other target goes to the app without hub-side device
      // facts, so the app resolves it from its own device list (and refuses one it does not know).
      getPeer: (clientId) => this.wsPeers.get(clientId)?.meta || { clientId, unresolved: true },
      listPeers: () => Array.from(this.wsPeers.values()).map(({ meta }) => meta).filter(Boolean),
    })
    this.activePairCodes = new Map() // normalizedCode -> { code, expiresAt }
    this.pairClaimAttempts = new Map() // remoteIp -> number[] (attempt timestamps)
    this.pairClaimFailures = 0
  }

  getLanIps() {
    const { localIps } = getLocalIpv4Info()
    return Array.from(localIps).sort((a, b) =>
      a.startsWith('192.168.') ? -1 : b.startsWith('192.168.') ? 1 : a.localeCompare(b)
    )
  }

  setMetadata(patch = {}) {
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) {
      this.deviceName = patch.deviceName.trim()
    }
    if (typeof patch.osName === 'string' && patch.osName.trim()) {
      this.osName = patch.osName.trim()
    }
    if (typeof patch.publicKeyHex === 'string') {
      this.publicKeyHex = patch.publicKeyHex
    }
    if (typeof patch.fingerprint === 'string') {
      this.fingerprint = patch.fingerprint
    }
    if (typeof patch.workspaceId === 'string') {
      this.workspaceId = patch.workspaceId
    }
    if (typeof patch.accountId === 'string') {
      this.accountId = patch.accountId
    }
    if (typeof patch.allowLanDiscovery === 'boolean') {
      this.allowLanDiscovery = patch.allowLanDiscovery
    }
  }

  pruneExpiredPairCodes() {
    const now = Date.now()
    for (const [key, item] of this.activePairCodes.entries()) {
      if (!item || item.expiresAt <= now) {
        this.activePairCodes.delete(key)
      }
    }
  }

  /** Per-source-IP sliding window limit for pair claims. */
  allowPairClaimAttempt(ip) {
    const now = Date.now()
    const list = (this.pairClaimAttempts.get(ip) || []).filter((t) => now - t < PAIR_CLAIM_WINDOW_MS)
    if (list.length >= PAIR_CLAIM_MAX_PER_IP) {
      this.pairClaimAttempts.set(ip, list)
      return false
    }
    list.push(now)
    this.pairClaimAttempts.set(ip, list)
    if (this.pairClaimAttempts.size > 512) {
      for (const [key, arr] of this.pairClaimAttempts) {
        if (!arr.some((t) => now - t < PAIR_CLAIM_WINDOW_MS)) this.pairClaimAttempts.delete(key)
      }
    }
    return true
  }

  /** Too many wrong claims (from any source) burn every active code so it cannot be guessed online. */
  recordPairClaimFailure() {
    this.pairClaimFailures += 1
    if (this.pairClaimFailures >= PAIR_CLAIM_MAX_FAILURES) {
      this.activePairCodes.clear()
      this.pairClaimFailures = 0
    }
  }

  createPairingCode({ ttlMs = 5 * 60 * 1000 } = {}) {
    this.pruneExpiredPairCodes()
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const pick = (n) => {
      const bytes = crypto.randomBytes(n)
      let out = ''
      for (let i = 0; i < n; i++) out += chars[bytes[i] % chars.length]
      return out
    }
    const code = `PLRS-${pick(4)}-${pick(4)}`
    const expiresAt = Date.now() + ttlMs
    this.activePairCodes.set(code, { code, expiresAt })
    this.pairClaimFailures = 0
    const hostIp = this.getLanIps()[0] || '127.0.0.1'
    const port = this.port || 9446
    return {
      ok: true,
      code,
      expiresAt,
      hostIp,
      port,
      pairUri: `polaris-pair://${hostIp}:${port}/${code}`,
    }
  }

  async claimRemotePairingCode({
    host,
    port = 9446,
    code,
    devicePublicKeyHex = this.publicKeyHex,
    deviceName = this.deviceName,
    deviceOs = this.osName,
    timeoutMs = 5000,
  } = {}) {
    const cleanHost = String(host || '').replace(/^\[|\]$/g, '').trim()
    if (!cleanHost) return { ok: false, error: '缺少目标局域网主机地址' }
    const cleanCode = String(code || '').trim().toUpperCase()
    if (!cleanCode) return { ok: false, error: '请输入配对码' }
    const formattedHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
    const url = `http://${formattedHost}:${Number(port) || 9446}/api/v1/lan/pair/claim`
    const devPub = String(devicePublicKeyHex || '').trim().toLowerCase()
    const nonce = createPairNonce()
    try {
      // The code itself is never sent: we prove knowledge of it with an HMAC and require the same from the host.
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          v: PAIR_PROOF_VERSION,
          devicePublicKeyHex: devPub,
          nonce,
          mac: computeClaimMac(cleanCode, devPub, nonce),
          deviceName,
          deviceOs,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
      if (!json?.ok) return json
      const expectedMac2 = computeConfirmMac(cleanCode, {
        hostPublicKeyHex: json.hostPublicKeyHex,
        devicePublicKeyHex: devPub,
        nonce,
        inviteBundle: json.inviteBundle || '',
      })
      if (!/^[a-f0-9]{64}$/i.test(String(json.hostPublicKeyHex || '')) || !macEquals(json.mac2, expectedMac2)) {
        return { ok: false, error: '对端主机未能证明持有该配对码，已拒绝配对（可能是伪造的主机）' }
      }
      return json
    } catch (err) {
      return { ok: false, error: err?.message || '配对请求超时或无法连接到目标主机' }
    }
  }

  sanitizePeer(meta) {
    if (!meta || typeof meta !== 'object') return null
    const { ws: _dropWs, assistCode: _dropAssist, ...safe } = meta
    return safe
  }

  /** Sends one JSON message to a peer socket; the IPC self peer gets the object without a JSON round trip. */
  sendObject(ws, obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    if (ws.isSelfIpc) {
      ws.sendObject(obj)
      return true
    }
    ws.send(JSON.stringify(obj))
    return true
  }

  forwardToPeer(toClientId, payloadObj) {
    const target = this.wsPeers.get(String(toClientId || ''))
    if (!target) return false
    return this.sendObject(target.ws, payloadObj)
  }

  activeSessionForControlled(controlledClientId) {
    for (const s of this.lanSessions.values()) if (s.controlledClientId === controlledClientId) return s
    return null
  }

  /** Marks `meta` controlled by its active session, or online when it has none. */
  applyControlledStatus(meta) {
    if (!meta) return
    const s = this.activeSessionForControlled(meta.clientId)
    if (s) {
      meta.status = 'controlled'
      meta.controlledByClientId = s.controllerClientId
      meta.controlledBy = this.wsPeers.get(s.controllerClientId)?.meta?.name || meta.controlledBy || ''
      meta.controlledSince = s.acceptedAt
    } else {
      if (meta.status === 'controlled') meta.status = 'online'
      meta.controlledBy = ''
      meta.controlledByClientId = ''
      meta.controlledSince = 0
    }
  }

  recordSessionAccept(sessionId, controlledClientId, controllerClientId) {
    // One controller per controlled device: an accept replaces (takes over) any earlier session on it.
    for (const [sid, s] of this.lanSessions) {
      if (s.controlledClientId === controlledClientId && sid !== sessionId) this.lanSessions.delete(sid)
    }
    this.lanSessions.set(sessionId, { controllerClientId, controlledClientId, acceptedAt: Date.now() })
  }

  cancelReconnectGrace(clientId) {
    const t = this.reconnectGraceTimers.get(clientId)
    if (t) clearTimeout(t)
    this.reconnectGraceTimers.delete(clientId)
  }

  /** A session member's socket went away without session:close: tell the survivor, then close after the grace. */
  handleSessionMemberGone(clientId) {
    const involved = (s) => s.controllerClientId === clientId || s.controlledClientId === clientId
    const sessions = [...this.lanSessions].filter(([, s]) => involved(s))
    if (sessions.length === 0) return
    for (const [sessionId, s] of sessions) {
      const asController = s.controllerClientId === clientId
      this.forwardToPeer(asController ? s.controlledClientId : s.controllerClientId, {
        type: 'session:peer_reconnecting',
        sessionId,
        fromClientId: clientId,
        graceMs: this.reconnectGraceMs,
        message: asController ? '主控端网络波动，等待自动恢复...' : '被控端网络波动，正在尝试无感重连...',
      })
    }
    this.cancelReconnectGrace(clientId)
    const timer = setTimeout(() => {
      this.reconnectGraceTimers.delete(clientId)
      if (this.wsPeers.has(clientId)) return
      let changed = false
      for (const [sessionId, s] of [...this.lanSessions]) {
        if (!involved(s)) continue
        this.lanSessions.delete(sessionId)
        const asController = s.controllerClientId === clientId
        this.forwardToPeer(asController ? s.controlledClientId : s.controllerClientId, {
          type: 'session:close',
          sessionId,
          fromClientId: clientId,
          reason: 'peer_disconnect',
          message: asController ? '主控端连接已意外断开' : '被控端连接已意外断开',
        })
        this.applyControlledStatus(this.wsPeers.get(s.controlledClientId)?.meta)
        changed = true
      }
      if (changed) this.broadcastPeers()
    }, this.reconnectGraceMs)
    timer.unref?.()
    this.reconnectGraceTimers.set(clientId, timer)
  }

  /** The clientId the IPC self peer registered under ('' when not attached or not yet registered). */
  selfClientId() {
    const conn = this.selfPeer?.conn
    return conn && conn.clientId && this.wsPeers.get(conn.clientId)?.ws === conn.ws ? conn.clientId : ''
  }

  /** True when `clientId` belongs to the IPC self peer and `conn` is not it: no socket may take it over. */
  isReservedForSelf(conn, clientId) {
    const self = this.selfPeer
    if (!self || conn === self.conn || !clientId) return false
    return self.conn.clientId === clientId || self.conn.pendingClientId === clientId
  }

  /**
   * Attaches this device's app as the hub's self peer. Messages for it go to `deliver(obj)`; `onClosed(reason)`
   * fires when it is superseded or the hub is disposed. Returns the attach id that selfSend / detach require.
   */
  attachSelfPeer({ deliver, onClosed } = {}) {
    if (typeof deliver !== 'function') throw new Error('deliver required')
    if (this.selfPeer) this.detachSelfPeer(this.selfPeer.attachId, 'superseded')
    const attachId = `self_${++this.selfAttachSeq}_${crypto.randomBytes(4).toString('hex')}`
    const socket = {
      isSelfIpc: true,
      OPEN: WebSocket.OPEN,
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      sendObject: (obj) => {
        try {
          deliver(obj)
        } catch {
          // a renderer that went away is cleaned up by detach
        }
      },
      send: (data) => {
        if (typeof data !== 'string') return
        try {
          deliver(JSON.parse(data))
        } catch {
          // ignore
        }
      },
      close: () => {},
    }
    const conn = {
      ...createConnAuth(''),
      ws: socket,
      remoteIp: '127.0.0.1',
      isSelfIpc: true,
      ssState: { attachedSecondScreenToken: null, attachedHostSecondScreenToken: null, wsReceiverId: null },
      fallbackId: `self_${crypto.randomBytes(6).toString('hex')}`,
      clientId: '',
      pendingClientId: '',
    }
    this.selfPeer = { attachId, socket, conn, deliver, onClosed: typeof onClosed === 'function' ? onClosed : null }
    return { ok: true, attachId, port: this.port || 9446, lanIps: this.getLanIps(), externalServerDetected: this.externalServerDetected }
  }

  /** One message from the attached app. Synchronous so offer / ICE ordering is kept. */
  selfSend(attachId, msg) {
    const self = this.selfPeer
    if (!self || self.attachId !== attachId || !msg || typeof msg !== 'object') return false
    const conn = self.conn
    if (msg.type === 'local:action_response') {
      this.resolveLocalAction(msg)
      return true
    }
    if (msg.type === REGISTER_AUTH_TYPE) return true // trusted in-process: no proof needed
    if (msg.type === 'register') {
      const clientId = String(msg.clientId || '').trim()
      if (!clientId) return false
      // Trusted without PoP: the key is this hub's own device key, never one the renderer supplies.
      conn.pendingClientId = clientId
      conn.verifiedClientId = clientId
      conn.verifiedPublicKeyHex = this.publicKeyHex
      const squatter = this.wsPeers.get(clientId)
      if (squatter && squatter.ws !== conn.ws) {
        try {
          squatter.ws.close(4009, 'reserved_for_local_app')
        } catch {
          // ignore
        }
      }
    }
    try {
      this.handleWsMessage(conn, msg)
    } catch (err) {
      console.warn('[LocalLanHost] self message handling failed:', err?.message || err)
    }
    return true
  }

  resolveLocalAction(msg) {
    return this.localActionApi.handleLocalActionResponse(msg)
  }

  failPendingLocalActions(code) {
    this.localActionApi.failPendingLocalActions(code)
  }

  detachSelfPeer(attachId, reason = 'detached') {
    const self = this.selfPeer
    if (!self || self.attachId !== attachId) return false
    this.selfPeer = null
    self.socket.readyState = 3 // CLOSED
    const clientId = self.conn.clientId
    const owned = Boolean(clientId && this.wsPeers.get(clientId)?.ws === self.socket)
    this.secondScreenHub.cleanupSocket(self.socket, self.conn.ssState, owned ? clientId : null)
    if (owned) {
      this.wsPeers.delete(clientId)
      this.broadcastPeers()
      if (reason !== 'hub_disposed') this.handleSessionMemberGone(clientId)
    }
    this.failPendingLocalActions('local_ui_detached')
    try {
      self.onClosed?.(reason)
    } catch {
      // ignore
    }
    return true
  }

  /**
   * This hub is a device endpoint (docs/architecture/networking.md D1): the only device it describes is this one.
   * Visitors are never listed to anyone.
   */
  getPeersSnapshot() {
    const host = this.hostDescriptor()
    return host ? [host] : []
  }

  /** This device as visitors see it: the self peer's record with its live status; null before the app attaches. */
  hostDescriptor() {
    const selfId = this.selfClientId()
    const meta = selfId ? this.wsPeers.get(selfId)?.meta : null
    if (!meta) return null
    return { ...this.sanitizePeer(meta), status: meta.status || 'online' }
  }

  isSelfSocket(ws) {
    return Boolean(ws?.isSelfIpc)
  }

  getPrimaryHostPeer() {
    // Only this machine's own app (the IPC self peer) represents the host; no socket can, loopback or not.
    const selfId = this.selfClientId()
    const picked = selfId ? this.wsPeers.get(selfId)?.meta : null
    if (picked) {
      return {
        clientId: picked.clientId,
        name: picked.name || this.deviceName,
        publicKeyHex: picked.publicKeyHex || this.publicKeyHex,
        fingerprint: picked.fingerprint || this.fingerprint,
        workspaceId: picked.workspaceId || this.workspaceId,
        codeId: picked.codeId || '',
        status: picked.status || 'online',
      }
    }
    return {
      clientId: '',
      name: this.deviceName,
      publicKeyHex: this.publicKeyHex,
      fingerprint: this.fingerprint,
      workspaceId: this.workspaceId,
    }
  }

  /** Holder view for shared/hub registerGate: the socket currently registered under clientId, as seen from conn. */
  holderView(conn, clientId) {
    const entry = this.wsPeers.get(clientId)
    if (!entry) return null
    return {
      isSelf: entry.ws === conn.ws,
      isOpen: entry.ws.readyState === WebSocket.OPEN,
      verifiedPublicKeyHex: entry.meta?.verifiedPublicKeyHex || '',
    }
  }

  /**
   * Pushes this device's descriptor to every connected visitor (`host:update`) and, for one release, the same
   * single-entry `peers:list` older controllers read. The self peer gets only the single-entry list.
   */
  broadcastPeers() {
    const host = this.hostDescriptor()
    const list = { type: 'peers:list', peers: host ? [host] : [], offlineDevices: [] }
    for (const { ws } of this.wsPeers.values()) {
      if (ws.readyState !== WebSocket.OPEN) continue
      if (!this.isSelfSocket(ws) && host) this.sendObject(ws, { type: 'host:update', host })
      this.sendObject(ws, list)
    }
  }

  sendTo(ws, payload) {
    this.sendObject(ws, payload)
  }

  /**
   * Registers (or re-registers) the connection under `msg.clientId`.
   * A clientId currently held by another open connection with a verified device key cannot be taken over by an
   * unauthenticated register; the newcomer is parked until it proves the same key via `register:auth`.
   */
  applyRegister(conn, msg) {
    const prevId = conn.clientId
    const nextId = String(msg.clientId || '').trim() || conn.fallbackId
    if (this.isReservedForSelf(conn, nextId)) {
      this.sendTo(conn.ws, { type: 'register:auth_result', ok: false, clientId: nextId, code: 'CLIENT_ID_IN_USE' })
      return
    }
    const existingEntry = this.wsPeers.get(nextId)
    if (!conn.isSelfIpc && shouldParkRegister({ connAuth: conn, clientId: nextId, holder: this.holderView(conn, nextId) })) {
      conn.pendingRegister = { clientId: nextId, msg }
      this.sendTo(conn.ws, buildRegisterPending(nextId))
      return
    }
    conn.pendingRegister = null
    if (prevId && prevId !== nextId && this.wsPeers.get(prevId)?.ws === conn.ws) {
      this.wsPeers.delete(prevId)
    }
    conn.clientId = nextId
    const existing = existingEntry?.meta
    if (existingEntry && existingEntry.ws !== conn.ws) {
      // Reclaiming clientId from a stale or unverified duplicate socket on the same clientId.
      try {
        existingEntry.ws.close(4009, existing?.verifiedPublicKeyHex ? 'Replaced by verified reconnect' : 'replaced_by_new_connection')
      } catch {
        // ignore
      }
    }
    const verifiedPublicKeyHex = verifiedKeyFor(conn, nextId)
    const meta = {
      clientId: nextId,
      codeId: String(msg.codeId || ''),
      name: String(msg.name || this.deviceName).slice(0, 64),
      os: String(msg.os || 'macos'),
      runtime: String(msg.runtime || 'electron'),
      ephemeral: Boolean(msg.ephemeral),
      // LAN hubs cannot verify account tokens: accountId is display-only and never used for authorization.
      accountId: String(msg.accountId || ''),
      accountVerified: false,
      allowSameAccountControl: msg.allowSameAccountControl !== false,
      macAddress: String(msg.macAddress || existing?.macAddress || ''),
      publicKeyHex: String(msg.publicKeyHex || '').trim().toLowerCase(),
      verifiedPublicKeyHex,
      fingerprint: String(msg.fingerprint || '').trim(),
      workspaceId: String(msg.workspaceId || '').trim(),
      directEndpoints: Array.isArray(msg.directEndpoints) ? msg.directEndpoints : [],
      allowAssist: Boolean(msg.allowAssist),
      assistCode: String(msg.assistCode || ''),
      capabilities: msg.capabilities || {},
      abilityMap: msg.abilityMap || null,
      specs: msg.specs || {},
      monitors: Array.isArray(msg.monitors) ? msg.monitors : [],
      ip: conn.remoteIp || '127.0.0.1',
      status: existing?.status || 'online',
      connectedAt: existing?.connectedAt || Date.now(),
    }
    this.cancelReconnectGrace(nextId)
    this.applyControlledStatus(meta)
    this.wsPeers.set(nextId, { ws: conn.ws, meta })
    const host = this.hostDescriptor()
    this.sendTo(conn.ws, { type: 'registered', peer: this.sanitizePeer(meta), endpoint: 1, ...(host ? { host } : {}) })
    if (conn.isSelfIpc) {
      // The device itself (re)attached: every visitor learns its new descriptor.
      this.broadcastPeers()
    } else {
      this.sendTo(conn.ws, { type: 'peers:list', peers: host ? [host] : [], offlineDevices: [] })
    }
  }

  applyRegisterAuth(conn, msg) {
    const targetId = resolveRegisterAuthTarget({ connAuth: conn, msg, currentClientId: conn.clientId })
    if (this.isReservedForSelf(conn, targetId)) {
      // Even a valid proof for this device's own key cannot take the local app's clientId from a socket.
      this.sendTo(conn.ws, { type: 'register:auth_result', ok: false, clientId: targetId, code: 'CLIENT_ID_IN_USE' })
      return
    }
    const result = evaluateRegisterAuth({ connAuth: conn, msg, targetId, holder: this.holderView(conn, targetId) })
    this.sendTo(conn.ws, result.reply)
    if (!result.ok) return
    const pub = result.pub
    const replay = acceptRegisterAuth(conn, targetId, pub)
    if (replay) {
      this.applyRegister(conn, replay)
      return
    }
    const own = conn.clientId === targetId ? this.wsPeers.get(targetId) : null
    if (own && own.ws === conn.ws) {
      own.meta.verifiedPublicKeyHex = pub
    }
  }

  isLegacySecondScreenAllowed() {
    const v = this.legacySecondScreen
    return typeof v === 'function' ? Boolean(v()) : v !== false
  }

  /** P7: the native host stream runs in this process (no loopback socket, no hostKey). */
  attachLocalSecondScreenHostStream(token) {
    return this.secondScreenHub.attachLocalHostStream(token)
  }

  /** P7: revocation of a receiver key: every live socket holding it is closed and must pair again. */
  kickSecondScreenReceiver(publicKeyHex) {
    return this.secondScreenHub.kickReceiverByKey(publicKeyHex)
  }

  /** D4b TV remote: in-process host stream of a granted session, end, view-only switch, live sessions. */
  attachTvRemoteHostStream(sid) {
    return this.tvRemoteHub ? this.tvRemoteHub.attachHostStream(sid) : null
  }

  endTvRemoteSession(sid, reason) {
    return this.tvRemoteHub ? this.tvRemoteHub.endSession(sid, reason) : false
  }

  updateTvRemoteSession(sid, size) {
    return this.tvRemoteHub ? this.tvRemoteHub.updateSession(sid, size) : false
  }

  setTvRemoteMode(sid, mode) {
    return this.tvRemoteHub ? this.tvRemoteHub.setMode(sid, mode) : false
  }

  dropTvRemoteKey(publicKeyHex, reason = 'revoked') {
    return this.tvRemoteHub ? this.tvRemoteHub.dropByKey(publicKeyHex, { code: 4403, reason }) : 0
  }

  listTvRemoteSessions() {
    return this.tvRemoteHub ? this.tvRemoteHub.list() : []
  }

  listSecondScreenReceivers() {
    return this.secondScreenHub.listV2Receivers()
  }

  receiverKeyFingerprint() {
    if (!this.receiverTrust) return ''
    try {
      return String(this.receiverTrust.hostKey()?.fingerprint || '')
    } catch {
      return ''
    }
  }

  /**
   * Dedicated second-screen sockets: receivers (`/second-screen-ws`) may only speak the second-screen protocol and
   * never register as peers. A device endpoint with receiver trust (P7) has no host-stream socket at all: the native
   * host stream is attached in-process. Without it (tests, older wiring) the host stream must be local and present
   * the session's hostKey.
   */
  handleSecondScreenSocket(ws, wsUrl, remoteIp) {
    const isHostStream = wsUrl.pathname === API_PATHS.SECOND_SCREEN_HOST_WS
    if (isHostStream && this.receiverTrust) {
      try {
        ws.close(4004, 'Host stream is in-process')
      } catch {
        // ignore
      }
      return
    }
    const ssState = {
      attachedSecondScreenToken: null,
      attachedHostSecondScreenToken: null,
      wsReceiverId: isHostStream ? null : `r_${crypto.randomBytes(3).toString('hex')}`,
    }
    if (isHostStream) {
      const ssTok = wsUrl.searchParams.get('ssToken') || ''
      const sess = isLoopbackAddress(remoteIp)
        ? this.secondScreenHub.attachHostStream(ssTok, wsUrl.searchParams.get('ssKey') || '')
        : null
      if (!sess) {
        try {
          ws.close(4004, 'Second screen session not found')
        } catch {
          // ignore
        }
        return
      }
      ssState.attachedHostSecondScreenToken = ssTok
      sess.hostStreamWs = ws
    }
    ws.on('message', (buf, isBinary) => {
      try {
        if (isBinary) {
          this.secondScreenHub.handleBinaryMessage(ws, buf, ssState)
          return
        }
        const msg = JSON.parse(buf.toString('utf8'))
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'ping') {
          this.sendTo(ws, { type: 'pong', ts: msg.ts || Date.now(), serverTime: Date.now() })
          return
        }
        this.secondScreenHub.handleWsMessage(ws, msg, ssState, remoteIp, { clientId: '', isLoopback: false })
      } catch {
        // ignore malformed frames
      }
    })
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      this.secondScreenHub.cleanupSocket(ws, ssState, null)
    }
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  }

  handleWsMessage(conn, msg) {
    if (!msg || typeof msg !== 'object') return
    const ws = conn.ws
    if (msg.type === 'ping') {
      this.sendTo(ws, { type: 'pong', ts: msg.ts || Date.now(), serverTime: Date.now() })
      return
    }
    if (msg.type === 'register') {
      this.applyRegister(conn, msg)
      return
    }
    if (msg.type === REGISTER_AUTH_TYPE) {
      this.applyRegisterAuth(conn, msg)
      return
    }

    const currentClientId = conn.clientId
    const sender = currentClientId ? this.wsPeers.get(currentClientId) : null
    if (!sender || sender.ws !== ws) return

    if (typeof msg.type === 'string' && msg.type.startsWith('second_screen:')) {
      this.secondScreenHub.handleWsMessage(ws, msg, conn.ssState, conn.remoteIp, {
        clientId: currentClientId,
        isLoopback: isLoopbackAddress(conn.remoteIp),
      })
      return
    }

    if (msg.type === 'update_peer') {
      if (typeof msg.name === 'string') sender.meta.name = msg.name.slice(0, 64)
      // A visitor is never listed, so only its display name (shown in the incoming-session prompt) may change.
      if (!this.isSelfSocket(ws)) return
      if (typeof msg.accountId === 'string') sender.meta.accountId = msg.accountId.trim()
      if (typeof msg.macAddress === 'string') sender.meta.macAddress = msg.macAddress
      if (typeof msg.allowSameAccountControl === 'boolean') {
        sender.meta.allowSameAccountControl = msg.allowSameAccountControl
      }
      if (typeof msg.allowAssist === 'boolean') sender.meta.allowAssist = msg.allowAssist
      if (typeof msg.assistCode === 'string') sender.meta.assistCode = msg.assistCode
      if (typeof msg.status === 'string') sender.meta.status = msg.status
      if (Array.isArray(msg.monitors)) sender.meta.monitors = msg.monitors
      if (msg.abilityMap) sender.meta.abilityMap = msg.abilityMap
      if (typeof msg.publicKeyHex === 'string' && msg.publicKeyHex.trim()) {
        sender.meta.publicKeyHex = msg.publicKeyHex.trim().toLowerCase()
      }
      if (typeof msg.fingerprint === 'string' && msg.fingerprint.trim()) {
        sender.meta.fingerprint = msg.fingerprint.trim()
      }
      if (typeof msg.workspaceId === 'string') sender.meta.workspaceId = msg.workspaceId.trim()
      if (Array.isArray(msg.directEndpoints)) sender.meta.directEndpoints = msg.directEndpoints
      this.broadcastPeers()
      return
    }

    if (msg.type === 'session:request') {
      // An endpoint only admits sessions to this device itself; it never looks up or reaches a third party.
      const selfId = this.selfClientId()
      const self = selfId ? this.wsPeers.get(selfId) : null
      const wanted = String(msg.targetClientId || msg.toClientId || '')
      const target =
        self && !this.isSelfSocket(ws) &&
        ((wanted && wanted === selfId) ||
          (msg.targetCodeId && normalizeCodeId(msg.targetCodeId) === normalizeCodeId(self.meta.codeId)))
          ? self
          : null
      if (!target) {
        this.sendTo(ws, buildSessionGateError(msg.sessionId, 'TARGET_OFFLINE'))
        return
      }
      if (target.meta.clientId === sender.meta.clientId) {
        this.sendTo(ws, buildSessionGateError(msg.sessionId, 'SELF_CONNECTION_FORBIDDEN'))
        return
      }
      const sameWorkspace = isSameWorkspace(sender.meta, target.meta)
      const peerAuthPub = String(msg.peerAuth?.publicKeyHex || '').trim().toLowerCase()
      const bypassCodeForWorkspace = Boolean(msg.requireCode && sameWorkspace && peerAuthPub && !msg.assistCode)

      const gateError = evaluateAssistGate({ msg, target: target.meta, bypass: bypassCodeForWorkspace })
      if (gateError) {
        this.sendTo(ws, buildSessionGateError(msg.sessionId, gateError))
        return
      }
      const matchedCode = isMatchedAssistCode({ msg, target: target.meta, bypass: bypassCodeForWorkspace })

      // The LAN hub has no account authority: it never claims sameAccount and never grants autoAccept.
      // The controlled endpoint decides locally (user confirmation or its own Ed25519 trust verification).
      this.forwardToPeer(target.meta.clientId, {
        type: 'session:incoming',
        sessionId: msg.sessionId,
        fromClientId: sender.meta.clientId,
        fromVerifiedPublicKeyHex: sender.meta.verifiedPublicKeyHex || '',
        fromName: sender.meta.name || msg.fromName || 'Polaris Peer',
        fromOs: sender.meta.os || msg.fromOs || 'macos',
        fromAccountId: '',
        fromPublicKeyHex: sender.meta.publicKeyHex || peerAuthPub || '',
        fromFingerprint: sender.meta.fingerprint || msg.peerAuth?.fingerprint || '',
        fromWorkspaceId: sender.meta.workspaceId || '',
        sameWorkspace,
        peerAuth: msg.peerAuth || null,
        mode: msg.mode || 'control',
        sameAccount: false,
        autoAccept: false,
        isLanDirect: true,
        reason: matchedCode ? 'assist_code' : sameWorkspace ? 'workspace_ca' : 'confirmation',
      })
      return
    }

    // Visitors talk only to this device, and this device only to a registered visitor: never visitor to visitor.
    const toId = String(msg.toClientId || '')
    const selfId = this.selfClientId()
    const fromSelf = this.isSelfSocket(ws)
    const toAllowed = Boolean(toId) && (fromSelf ? toId !== selfId && this.wsPeers.has(toId) : toId === selfId)

    if (msg.type === 'session:accept' && msg.sessionId) {
      // Only this device accepts; the controller is the message's target.
      if (!fromSelf || !toAllowed) return
      this.recordSessionAccept(String(msg.sessionId), sender.meta.clientId, toId)
      this.applyControlledStatus(sender.meta)
      this.broadcastPeers()
    } else if (msg.type === 'session:close' && msg.sessionId) {
      const closed = this.lanSessions.get(String(msg.sessionId))
      if (closed && (closed.controllerClientId === sender.meta.clientId || closed.controlledClientId === sender.meta.clientId)) {
        this.lanSessions.delete(String(msg.sessionId))
        const self = selfId ? this.wsPeers.get(selfId) : null
        this.applyControlledStatus(self?.meta)
        this.broadcastPeers()
      }
    }

    if (!toAllowed) {
      if (msg.type === 'channel:rpc' && msg.requestId && toId) this.sendTo(ws, buildRpcPeerOffline(msg))
      return
    }
    if (HUB_FORWARDABLE_TYPES.has(msg.type)) {
      const forwarded = stampForwardedMessage(msg, {
        fromClientId: currentClientId,
        verifiedPublicKeyHex: sender.meta.verifiedPublicKeyHex || '',
      })
      const delivered = this.forwardToPeer(msg.toClientId, forwarded)
      if (!delivered && msg.type === 'channel:rpc' && msg.requestId) {
        this.sendTo(ws, buildRpcPeerOffline(msg))
      }
    }
  }

  async checkExistingServer(port) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(350),
      })
      if (!res.ok) return null
      const json = await res.json().catch(() => null)
      return json && json.ok ? json : null
    } catch {
      return null
    }
  }

  async bindHttpAndWs(candidatePorts) {
    for (const candidate of candidatePorts) {
      try {
        const boundPort = await new Promise((resolve, reject) => {
          const srv = http.createServer(async (req, res) => {
            if (req.method === 'OPTIONS') {
              res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type',
              })
              res.end()
              return
            }
            const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${candidate || 9446}`)
            if (req.method === 'GET' && reqUrl.pathname === '/health') {
              const effectivePort = this.port || 9446
              sendJson(res, 200, {
                ok: true,
                service: 'polaris-local-lan',
                port: effectivePort,
                hostname: os.hostname(),
                deviceName: this.deviceName,
                os: this.osName,
                publicKeyHex: this.publicKeyHex,
                fingerprint: this.fingerprint,
                workspaceId: this.workspaceId,
                allowLanDiscovery: this.allowLanDiscovery,
                lanIps: this.getLanIps(),
                directEndpoints: collectDirectConnectEndpoints({
                  port: effectivePort,
                  interfaces: os.networkInterfaces(),
                }),
                hostPeer: this.getPrimaryHostPeer(),
                clients: this.wsPeers.size,
              })
              return
            }
            if (
              req.method === 'GET' &&
              (reqUrl.pathname === '/api/v1/ice/credentials' || reqUrl.pathname === '/api/v1/ice-servers')
            ) {
              sendJson(res, 200, {
                ok: true,
                turnEnabled: false,
                iceServers: [],
                relayBitrateCapKbps: 4000,
                relayPreferHevc: true,
                relayNodes: [],
                policy: { relayBitrateCapKbps: 4000 },
              })
              return
            }
            if (await this.secondScreenHub.handlePublicHttpRoutes(req, res, reqUrl.pathname, reqUrl)) return
            if (reqUrl.pathname === API_PATHS.SECOND_SCREEN_SESSION) {
              // Creating / deleting second-screen sessions is a local-app action: loopback only, JSON only, and no
              // browser Origin (a web page on this machine must not be able to mint receiver tokens).
              const remote = String(req.socket?.remoteAddress || '')
              const jsonCt = /^application\/json\b/i.test(String(req.headers['content-type'] || ''))
              if (!isLoopbackAddress(remote) || req.headers.origin || (req.method === 'POST' && !jsonCt)) {
                sendJson(res, 403, { ok: false, error: 'forbidden' }, { cors: false })
                return
              }
              if (await this.secondScreenHub.handleProtectedHttpRoutes(req, res, reqUrl.pathname, reqUrl)) return
            }
            if (req.method === 'POST' && reqUrl.pathname === '/api/v1/lan/pair/claim') {
              // Require a JSON content type so browsers cannot fire a CORS "simple request" at the claim endpoint.
              if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
                sendJson(res, 415, { ok: false, error: 'unsupported_content_type' }, { cors: false })
                return
              }
              const claimIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || 'unknown'
              if (!this.allowPairClaimAttempt(claimIp)) {
                sendJson(res, 429, { ok: false, error: '配对尝试过于频繁，请稍后再试' }, { cors: false })
                return
              }
              try {
                const body = await readJsonBody(req)
                this.pruneExpiredPairCodes()
                const devPub = String(body.devicePublicKeyHex || '').trim().toLowerCase()
                const devName = String(body.deviceName || 'Polaris Peer').trim().slice(0, 64)
                const devOs = String(body.deviceOs || 'macos').trim().slice(0, 16)
                if (!/^[a-f0-9]{64}$/.test(devPub)) {
                  sendJson(res, 400, { ok: false, error: '无效的设备 Ed25519 公钥' }, { cors: false })
                  return
                }
                const nonce = String(body.nonce || '')
                const proofV2 = Number(body.v) === PAIR_PROOF_VERSION
                let cleanCode = ''
                if (proofV2) {
                  if (!/^[a-f0-9]{32}$/.test(nonce)) {
                    sendJson(res, 400, { ok: false, error: 'invalid_pair_nonce' }, { cors: false })
                    return
                  }
                  for (const key of this.activePairCodes.keys()) {
                    if (macEquals(body.mac, computeClaimMac(key, devPub, nonce))) {
                      cleanCode = key
                      break
                    }
                  }
                } else {
                  // Legacy plaintext claim from pre-v2 clients (deprecated; rate limited like v2).
                  const legacy = normalizePairCode(body.code)
                  if (legacy && this.activePairCodes.has(legacy)) cleanCode = legacy
                }
                if (!cleanCode) {
                  this.recordPairClaimFailure()
                  sendJson(res, 404, { ok: false, error: '配对码无效或已过期，请刷新后重试' }, { cors: false })
                  return
                }
                this.activePairCodes.delete(cleanCode)

                let trustedRec = null
                let inviteBundle = ''
                if (this.peerTrust) {
                  trustedRec = this.peerTrust.trustPeer({
                    publicKeyHex: devPub,
                    name: devName,
                    os: devOs,
                    source: 'lan-pairing',
                  })
                  const wsState = this.peerTrust.getWorkspaceState()
                  if (wsState?.configured && wsState.isAdmin && this.configStore) {
                    try {
                      const certRes = this.peerTrust.issueDeviceCertificate(
                        { devicePublicKeyHex: devPub, deviceName: devName, deviceOs: devOs },
                        { decryptSecret: this.configStore.decryptSecret }
                      )
                      inviteBundle = certRes?.inviteBundle || ''
                    } catch {
                      // non-fatal if CA key unavailable
                    }
                  }
                }

                this.onPairingCompleted?.({
                  deviceName: devName,
                  publicKeyHex: devPub,
                  fingerprint: trustedRec?.fingerprint || '',
                  inviteBundle,
                })

                sendJson(
                  res,
                  200,
                  {
                  ok: true,
                  hostName: this.deviceName,
                  hostOs: this.osName,
                  hostPublicKeyHex: this.publicKeyHex,
                  hostFingerprint: this.fingerprint,
                  workspaceId: this.workspaceId,
                  inviteBundle,
                  ...(proofV2
                    ? {
                        mac2: computeConfirmMac(cleanCode, {
                          hostPublicKeyHex: this.publicKeyHex,
                          devicePublicKeyHex: devPub,
                          nonce,
                          inviteBundle,
                        }),
                      }
                    : {}),
                  },
                  { cors: false }
                )
              } catch (err) {
                sendJson(res, 400, { ok: false, error: err?.message || 'pair_claim_failed' }, { cors: false })
              }
              return
            }
            if (await this.localActionApi.handleLocalActionHttpRoutes(req, res, reqUrl.pathname, reqUrl)) return
            sendJson(res, 404, { ok: false, error: 'not_found' })
          })

          const wss = new WebSocketServer({
            server: srv,
            maxPayload: LAN_WS_MAX_PAYLOAD,
            handleProtocols: selectWsAuthProtocol,
          })
          wss.on('connection', (ws, req) => {
            const wsUrl = new URL(req.url || '/', 'http://127.0.0.1')
            const remoteIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || '127.0.0.1'
            if (wsUrl.pathname === API_PATHS.SECOND_SCREEN_WS || wsUrl.pathname === API_PATHS.SECOND_SCREEN_HOST_WS) {
              this.handleSecondScreenSocket(ws, wsUrl, remoteIp)
              return
            }
            if (wsUrl.pathname === API_PATHS.TV_REMOTE_WS) {
              if (!this.tvRemoteHub) {
                try {
                  ws.close(4004, 'TV remote unavailable')
                } catch {}
                return
              }
              this.tvRemoteHub.accept(ws, { remoteIp, via: 'lan' })
              return
            }
            const conn = {
              ...createConnAuth(createRegisterNonce()),
              ws,
              remoteIp,
              ssState: { attachedSecondScreenToken: null, attachedHostSecondScreenToken: null, wsReceiverId: null },
              fallbackId: `lan_${crypto.randomBytes(6).toString('hex')}`,
              clientId: '',
            }
            this.sendTo(ws, {
              type: 'welcome',
              serverTime: Date.now(),
              lanIps: this.getLanIps(),
              port: this.port || 9446,
              turnAvailable: false,
              registerNonce: conn.nonce,
            })
            ws.on('message', (buf, isBinary) => {
              if (isBinary) return
              let msg
              try {
                msg = JSON.parse(buf.toString('utf8'))
              } catch {
                return
              }
              try {
                this.handleWsMessage(conn, msg)
              } catch (err) {
                console.warn('[LocalLanHost] message handling failed:', err?.message || err)
              }
            })
            let cleaned = false
            const cleanupSocket = () => {
              if (cleaned) return
              cleaned = true
              const currentClientId = conn.clientId
              const ownsId = Boolean(currentClientId && this.wsPeers.get(currentClientId)?.ws === ws)
              this.secondScreenHub.cleanupSocket(ws, conn.ssState, ownsId ? currentClientId : null)
              if (!currentClientId) return
              const cur = this.wsPeers.get(currentClientId)
              if (cur && cur.ws === ws) {
                // A visitor leaving changes nothing anyone else is shown.
                this.wsPeers.delete(currentClientId)
                this.handleSessionMemberGone(currentClientId)
              }
            }
            ws.on('close', cleanupSocket)
            ws.on('error', cleanupSocket)
          })

          srv.once('error', (err) => {
            try {
              wss.close()
            } catch {
              // ignore
            }
            reject(err)
          })
          srv.listen(candidate, '0.0.0.0', () => {
            const addr = srv.address()
            const p = typeof addr === 'object' && addr ? addr.port : candidate
            this.server = srv
            this.wss = wss
            this.port = p
            resolve(p)
          })
        })
        return boundPort
      } catch {
        // try next fallback port
      }
    }
    return 0
  }

  startUdpBeacon(discoveryPort) {
    return new Promise((resolve) => {
      try {
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
        let settled = false
        const finish = (ok) => {
          if (settled) return
          settled = true
          resolve(ok)
        }
        sock.on('error', () => {
          try {
            sock.close()
          } catch {
            // ignore
          }
          if (this.udpBeacon === sock) this.udpBeacon = null
          finish(false)
        })
        sock.on('message', (buf, rinfo) => {
          if (!this.allowLanDiscovery) return
          let msg
          try {
            msg = JSON.parse(buf.toString('utf8'))
          } catch {
            return
          }
          if (msg?.type !== 'easyremote:discover') return
          const reqAccount = String(msg.accountId || '').trim()
          const reqSalt = String(msg.accountSalt || '').slice(0, 64)
          const reqHash = String(msg.accountHash || '').toLowerCase()
          const sameAccountMatch = Boolean(
            this.accountId &&
              ((reqAccount && reqAccount === this.accountId) ||
                (reqSalt && reqHash && hashAccountForDiscovery(reqSalt, this.accountId) === reqHash))
          )
          const lanIps = this.getLanIps()
          const reply = Buffer.from(
            JSON.stringify(
              buildDiscoveryBeacon({
                hostname: os.hostname(),
                deviceName: this.deviceName,
                os: this.osName,
                port: this.port || 9446,
                lanIps,
                directEndpoints: collectDirectConnectEndpoints({
                  port: this.port || 9446,
                  interfaces: os.networkInterfaces(),
                }),
                publicKeyHex: this.publicKeyHex,
                fingerprint: this.fingerprint,
                workspaceId: this.workspaceId,
                clients: Math.max(1, this.wsPeers.size),
                sameAccountMatch,
                requiresAuth: false,
                isPeerHost: true,
                capabilities: {
                  secondScreenPairing: true,
                  receiverTrust: this.receiverTrust ? 2 : 0,
                  tvRemote: this.tvRemoteHub ? 1 : 0,
                },
                receiverKeyFp: this.receiverKeyFingerprint(),
                ts: msg.ts || Date.now(),
              })
            )
          )
          sock.send(reply, rinfo.port, rinfo.address)
        })
        sock.bind(discoveryPort, '0.0.0.0', () => {
          this.udpBeacon = sock
          const addr = sock.address()
          this.discoveryPort = typeof addr === 'object' && addr ? addr.port : discoveryPort
          finish(true)
        })
      } catch {
        resolve(false)
      }
    })
  }

  async start({ preferredPort = 9446, discoveryPort = 9447 } = {}) {
    if (this.running) return this.getStatus()
    const checkPort = preferredPort || 9446
    const existing = preferredPort === 0 ? null : await this.checkExistingServer(checkPort)
    if (existing) {
      this.externalServerDetected = true
      this.port = Number(existing.port || checkPort)
      this.running = true
      return this.getStatus()
    }
    const candidates = preferredPort === 0 ? [0] : [preferredPort, 9448, 9449, 9450, 9451, 9452]
    const boundPort = await this.bindHttpAndWs(candidates)
    if (boundPort > 0) {
      await this.startUdpBeacon(discoveryPort)
      this.running = true
    }
    return this.getStatus()
  }

  /** This machine's own app (the IPC self peer): the only peer allowed to approve second-screen pairing. */
  getLocalHostPeers() {
    const selfId = this.selfClientId()
    const entry = selfId ? this.wsPeers.get(selfId) : null
    return entry ? [entry] : []
  }

  createSecondScreenSession(body = {}) {
    return this.secondScreenHub.createSession(body || {})
  }

  deleteSecondScreenSession(token, reason) {
    return this.secondScreenHub.deleteSession(token, reason)
  }


  getStatus() {
    return {
      ok: true,
      running: this.running,
      secondScreenHub: !this.externalServerDetected,
      secondScreenReceiverTrust: Boolean(this.receiverTrust),
      legacySecondScreen: this.isLegacySecondScreenAllowed(),
      externalServerDetected: this.externalServerDetected,
      port: this.port || 9446,
      discoveryPort: this.discoveryPort,
      allowLanDiscovery: this.allowLanDiscovery,
      lanIps: this.getLanIps(),
      deviceName: this.deviceName,
      fingerprint: this.fingerprint,
      clients: this.wsPeers.size,
    }
  }

  dispose() {
    if (this.selfPeer) this.detachSelfPeer(this.selfPeer.attachId, 'hub_disposed')
    this.running = false
    this.activePairCodes.clear()
    for (const t of this.reconnectGraceTimers.values()) clearTimeout(t)
    this.reconnectGraceTimers.clear()
    this.lanSessions.clear()
    for (const { ws } of this.wsPeers.values()) {
      try {
        ws.close()
      } catch {
        // ignore
      }
    }
    this.wsPeers.clear()
    if (this.udpBeacon) {
      try {
        this.udpBeacon.close()
      } catch {
        // ignore
      }
      this.udpBeacon = null
    }
    if (this.wss) {
      try {
        this.wss.close()
      } catch {
        // ignore
      }
      this.wss = null
    }
    if (this.server) {
      try {
        this.server.close()
      } catch {
        // ignore
      }
      this.server = null
    }
  }
}
