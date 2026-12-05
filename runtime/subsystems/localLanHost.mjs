import crypto from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { collectDirectConnectEndpoints } from '../../shared/directConnect.mjs'
import {
  CLIENT_ID_IN_USE,
  HUB_FORWARDABLE_TYPES,
  REGISTER_AUTH_RESULT_TYPE,
  REGISTER_AUTH_TYPE,
  REGISTER_PENDING_TYPE,
  createRegisterNonce,
  stampForwardedMessage,
  verifyRegisterAuth,
} from '../../shared/hubAuth.mjs'
import { getLocalIpv4Info, hashAccountForDiscovery } from './lanDiscovery.mjs'
import { buildDiscoveryBeacon } from '../../shared/discoveryBeacon.mjs'
import { API_PATHS } from '../../shared/protocol.mjs'
import { createSecondScreenHub } from '../../server/modules/secondScreenHub.mjs'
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
const SECOND_SCREEN_HTML_PATH = fileURLToPath(new URL('../../server/secondScreenClient.html', import.meta.url))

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
  } = {}) {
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

    this.server = null
    this.wss = null
    this.udpBeacon = null
    this.port = 0
    this.discoveryPort = 9447
    this.running = false
    this.externalServerDetected = false

    this.wsPeers = new Map() // clientId -> { ws, meta }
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

  forwardToPeer(toClientId, payloadObj) {
    const target = this.wsPeers.get(String(toClientId || ''))
    if (!target || target.ws.readyState !== WebSocket.OPEN) return false
    target.ws.send(JSON.stringify(payloadObj))
    return true
  }

  getPeersSnapshot() {
    return Array.from(this.wsPeers.values())
      .filter(({ meta }) => meta && !meta.ephemeral)
      .map(({ meta }) => ({
        ...this.sanitizePeer(meta),
        status: meta.status || 'online',
      }))
  }

  getPrimaryHostPeer() {
    const entries = Array.from(this.wsPeers.values()).filter(({ meta }) => meta && !meta.ephemeral)
    // Only this machine's own loopback Electron client may represent the host; a remote peer claiming
    // runtime=electron must never be advertised as this device.
    const loopbackElectron = entries.find(
      ({ meta }) => (meta.ip === '127.0.0.1' || meta.ip === '::1') && meta.runtime === 'electron'
    )
    const picked = loopbackElectron?.meta
    if (picked) {
      return {
        clientId: picked.clientId,
        name: picked.name || this.deviceName,
        publicKeyHex: picked.publicKeyHex || this.publicKeyHex,
        fingerprint: picked.fingerprint || this.fingerprint,
        workspaceId: picked.workspaceId || this.workspaceId,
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

  findPeerByCodeId(codeId) {
    const clean = String(codeId || '').replace(/\s+/g, '')
    if (!clean) return null
    for (const entry of this.wsPeers.values()) {
      if (String(entry.meta?.codeId || '').replace(/\s+/g, '') === clean) {
        return entry
      }
    }
    return null
  }

  broadcastPeers() {
    const peers = this.getPeersSnapshot()
    const payload = JSON.stringify({ type: 'peers:list', peers, offlineDevices: [] })
    for (const { ws } of this.wsPeers.values()) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload)
      }
    }
  }

  sendTo(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload))
    }
  }

  /**
   * Registers (or re-registers) the connection under `msg.clientId`.
   * A clientId currently held by another open connection with a verified device key cannot be taken over by an
   * unauthenticated register; the newcomer is parked until it proves the same key via `register:auth`.
   */
  applyRegister(conn, msg) {
    const prevId = conn.clientId
    const nextId = String(msg.clientId || '').trim() || conn.fallbackId
    const existingEntry = this.wsPeers.get(nextId)
    if (
      existingEntry &&
      existingEntry.ws !== conn.ws &&
      existingEntry.ws.readyState === WebSocket.OPEN &&
      existingEntry.meta?.verifiedPublicKeyHex &&
      !(conn.verifiedClientId === nextId && conn.verifiedPublicKeyHex === existingEntry.meta.verifiedPublicKeyHex)
    ) {
      conn.pendingRegister = { clientId: nextId, msg }
      this.sendTo(conn.ws, {
        type: REGISTER_PENDING_TYPE,
        clientId: nextId,
        code: CLIENT_ID_IN_USE,
        message: '该设备 ID 已由已验证设备占用，请完成设备密钥验证',
      })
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
    const verifiedPublicKeyHex = conn.verifiedClientId === nextId ? conn.verifiedPublicKeyHex : ''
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
    this.wsPeers.set(nextId, { ws: conn.ws, meta })
    this.sendTo(conn.ws, { type: 'registered', peer: this.sanitizePeer(meta) })
    if (meta.ephemeral) {
      this.sendTo(conn.ws, { type: 'peers:list', peers: this.getPeersSnapshot(), offlineDevices: [] })
    } else {
      this.broadcastPeers()
    }
  }

  applyRegisterAuth(conn, msg) {
    const targetId = String(conn.pendingRegister?.clientId || msg.clientId || conn.clientId || '').trim()
    const pub = verifyRegisterAuth({ registerAuth: msg.registerAuth, nonce: conn.nonce, clientId: targetId })
    if (!pub) {
      this.sendTo(conn.ws, { type: REGISTER_AUTH_RESULT_TYPE, ok: false, clientId: targetId, error: 'invalid_register_auth' })
      return
    }
    const holder = this.wsPeers.get(targetId)
    if (
      holder &&
      holder.ws !== conn.ws &&
      holder.ws.readyState === WebSocket.OPEN &&
      holder.meta?.verifiedPublicKeyHex &&
      holder.meta.verifiedPublicKeyHex !== pub
    ) {
      this.sendTo(conn.ws, { type: REGISTER_AUTH_RESULT_TYPE, ok: false, clientId: targetId, code: CLIENT_ID_IN_USE })
      return
    }
    conn.verifiedClientId = targetId
    conn.verifiedPublicKeyHex = pub
    this.sendTo(conn.ws, { type: REGISTER_AUTH_RESULT_TYPE, ok: true, clientId: targetId, verifiedPublicKeyHex: pub })
    if (conn.pendingRegister && conn.pendingRegister.clientId === targetId) {
      this.applyRegister(conn, conn.pendingRegister.msg)
      return
    }
    const own = conn.clientId === targetId ? this.wsPeers.get(targetId) : null
    if (own && own.ws === conn.ws) {
      own.meta.verifiedPublicKeyHex = pub
      if (!own.meta.ephemeral) this.broadcastPeers()
    }
  }

  /**
   * Dedicated second-screen sockets: receivers (`/second-screen-ws`) may only speak the second-screen protocol and
   * never register as peers; the native host stream (`/second-screen-host-ws`) must be local and present the
   * session's hostKey.
   */
  handleSecondScreenSocket(ws, wsUrl, remoteIp) {
    const isHostStream = wsUrl.pathname === API_PATHS.SECOND_SCREEN_HOST_WS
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
      if (!sender.meta.ephemeral) this.broadcastPeers()
      return
    }

    if (msg.type === 'session:request') {
      const target =
        (msg.targetClientId && this.wsPeers.get(String(msg.targetClientId))) ||
        (msg.toClientId && this.wsPeers.get(String(msg.toClientId))) ||
        (msg.targetCodeId && this.findPeerByCodeId(msg.targetCodeId))
      if (!target) {
        this.sendTo(ws, {
          type: 'session:error',
          sessionId: msg.sessionId,
          code: 'TARGET_OFFLINE',
          message: '目标设备不在线或设备 ID 不存在',
        })
        return
      }
      if (target.meta.clientId === sender.meta.clientId) {
        this.sendTo(ws, {
          type: 'session:error',
          sessionId: msg.sessionId,
          code: 'SELF_CONNECTION_FORBIDDEN',
          message: '不能远控当前本机设备，请选择其他在线设备',
        })
        return
      }
      const sameWorkspace = Boolean(
        sender.meta.workspaceId &&
          target.meta.workspaceId &&
          sender.meta.workspaceId === target.meta.workspaceId
      )
      const peerAuthPub = String(msg.peerAuth?.publicKeyHex || '').trim().toLowerCase()
      const bypassCodeForWorkspace = Boolean(msg.requireCode && sameWorkspace && peerAuthPub && !msg.assistCode)

      if (msg.requireCode && !bypassCodeForWorkspace) {
        if (!target.meta.allowAssist) {
          this.sendTo(ws, {
            type: 'session:error',
            sessionId: msg.sessionId,
            code: 'ASSIST_DISABLED',
            message: '被控端未开启「允许他人远程协助」',
          })
          return
        }
        if (
          target.meta.assistCode &&
          String(msg.assistCode || '').toUpperCase() !== target.meta.assistCode.toUpperCase()
        ) {
          this.sendTo(ws, {
            type: 'session:error',
            sessionId: msg.sessionId,
            code: 'INVALID_CODE',
            message: '设备验证码错误，请核对后重试',
          })
          return
        }
      }

      const matchedCode = Boolean(
        msg.requireCode &&
          !bypassCodeForWorkspace &&
          target.meta.assistCode &&
          String(msg.assistCode || '').toUpperCase() === target.meta.assistCode.toUpperCase()
      )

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

    if (msg.type === 'session:accept' && msg.sessionId) {
      sender.meta.status = 'controlled'
      if (!sender.meta.ephemeral) this.broadcastPeers()
    } else if (msg.type === 'session:close' && msg.sessionId) {
      sender.meta.status = 'online'
      if (msg.toClientId) {
        const peer = this.wsPeers.get(String(msg.toClientId))
        if (peer && peer.meta.status === 'controlled') peer.meta.status = 'online'
      }
      if (!sender.meta.ephemeral) this.broadcastPeers()
    }

    if (msg.toClientId && HUB_FORWARDABLE_TYPES.has(msg.type)) {
      const forwarded = stampForwardedMessage(msg, {
        fromClientId: currentClientId,
        verifiedPublicKeyHex: sender.meta.verifiedPublicKeyHex || '',
      })
      const delivered = this.forwardToPeer(msg.toClientId, forwarded)
      if (!delivered && msg.type === 'channel:rpc' && msg.requestId) {
        this.sendTo(ws, {
          type: 'channel:rpc_response',
          requestId: msg.requestId,
          fromClientId: msg.toClientId,
          ok: false,
          error: '对端设备已离线',
        })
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
                clients: this.getPeersSnapshot().length,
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
            sendJson(res, 404, { ok: false, error: 'not_found' })
          })

          const wss = new WebSocketServer({ server: srv, maxPayload: LAN_WS_MAX_PAYLOAD })
          wss.on('connection', (ws, req) => {
            const wsUrl = new URL(req.url || '/', 'http://127.0.0.1')
            const remoteIp = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || '127.0.0.1'
            if (wsUrl.pathname === API_PATHS.SECOND_SCREEN_WS || wsUrl.pathname === API_PATHS.SECOND_SCREEN_HOST_WS) {
              this.handleSecondScreenSocket(ws, wsUrl, remoteIp)
              return
            }
            const conn = {
              ws,
              remoteIp,
              ssState: { attachedSecondScreenToken: null, attachedHostSecondScreenToken: null, wsReceiverId: null },
              fallbackId: `lan_${crypto.randomBytes(6).toString('hex')}`,
              nonce: createRegisterNonce(),
              clientId: '',
              verifiedClientId: '',
              verifiedPublicKeyHex: '',
              pendingRegister: null,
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
                this.wsPeers.delete(currentClientId)
                if (!cur.meta?.ephemeral) {
                  this.broadcastPeers()
                }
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
                capabilities: { secondScreenPairing: true },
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

  /** This machine's own Electron app connections (loopback): the only peers allowed to approve second-screen pairing. */
  getLocalHostPeers() {
    return Array.from(this.wsPeers.values()).filter(
      ({ ws, meta }) =>
        ws.readyState === WebSocket.OPEN && meta && meta.runtime === 'electron' && isLoopbackAddress(meta.ip)
    )
  }

  createSecondScreenSession(body = {}) {
    return this.secondScreenHub.createSession(body || {})
  }

  deleteSecondScreenSession(token) {
    return this.secondScreenHub.deleteSession(token)
  }

  getStatus() {
    return {
      ok: true,
      running: this.running,
      secondScreenHub: !this.externalServerDetected,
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
    this.running = false
    this.activePairCodes.clear()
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
