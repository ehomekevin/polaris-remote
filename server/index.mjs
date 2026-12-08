import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import {
  getAllDevicePreferences,
  getDevicePreferences,
  setDevicePreferences,
} from '../shared/configStore.mjs'
import {
  DEFAULT_DISCOVERY_PORT,
  DEFAULT_SIGNALING_PORT,
  getDefaultIceServers,
} from '../shared/endpoints.mjs'
import { API_PATHS, AUTH_HEADERS, ERROR_CODES, WS_TYPES } from '../shared/protocol.mjs'
import { collectDirectConnectEndpoints } from '../shared/directConnect.mjs'
import { normalizePublicKeyHex } from '../shared/peerTrust.mjs'
import { REGISTER_AUTH_TYPE, createRegisterNonce } from '../shared/hubAuth.mjs'
import {
  HUB_FORWARDABLE_TYPES,
  ROOM_BOUND_TYPES,
  ROOM_MEMBER_TYPES,
  acceptRegisterAuth,
  buildPeerIndex,
  buildRegisterPending,
  buildRpcPeerOffline,
  buildSessionGateError,
  createConnAuth,
  createWindowLimiter,
  evaluateAssistGate,
  evaluateRegisterAuth,
  isMatchedAssistCode,
  isSameWorkspace,
  normalizeCodeId,
  projectResolved,
  resolvePath,
  resolveRegisterAuthTarget,
  sanitizeWatchKeys,
  shouldParkRegister,
  stampForwardedMessage,
  verifiedKeyFor,
  visiblePeersFor,
} from '../shared/hub/index.mjs'
import { evaluateStreamerPolicy } from '../shared/streamerPolicy.mjs'
import { parseWsAuthProtocols, selectWsAuthProtocol } from '../shared/wsAuth.mjs'
import { testProxy } from '../runtime/subsystems/proxyManager.mjs'
import { sendWakeOnLan } from '../runtime/subsystems/wolSender.mjs'
import { RoomManager } from './roomManager.mjs'
import { createRelayPoolService } from './modules/relayPoolService.mjs'
import { createUpdateService } from './modules/updateService.mjs'
import { createTunnelRelay } from './modules/tunnelRelay.mjs'
import { createSecondScreenHub } from './modules/secondScreenHub.mjs'
import { createLocalActionApi } from './modules/localActionApi.mjs'
import { startDiscoveryBeacon } from './modules/discoveryBeacon.mjs'
import { loadCommercialExtension } from './modules/commercialExtension.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
let APP_VERSION = '1.0.9'
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
  if (typeof pkg.version === 'string' && pkg.version.trim()) {
    APP_VERSION = pkg.version.trim()
  }
} catch {
  // fallback to default APP_VERSION
}
const PORT = Number(process.env.EASYREMOTE_PORT || DEFAULT_SIGNALING_PORT)
const DISCOVERY_PORT = Number(process.env.EASYREMOTE_DISCOVERY_PORT || DEFAULT_DISCOVERY_PORT)
const HOST = '0.0.0.0'
const AUTH_TOKEN = process.env.EASYREMOTE_AUTH_TOKEN || ''
// How long a dropped peer's rooms survive for a reconnect (override only for tests).
const RECONNECT_GRACE_MS = Math.max(100, Number(process.env.EASYREMOTE_RECONNECT_GRACE_MS) || 12000)
const TURN_URL = process.env.EASYREMOTE_TURN_URL || ''
const TURN_SECRET = process.env.EASYREMOTE_TURN_SECRET || ''
const SECOND_SCREEN_HTML_PATH = path.join(__dirname, 'secondScreenClient.html')

const peersByClientId = new Map()
const peerReconnectGraceTimers = new Map()
const roomManager = new RoomManager()

function cancelPeerReconnectGrace(clientId) {
  if (!clientId) return
  const existingTimer = peerReconnectGraceTimers.get(clientId)
  if (existingTimer) {
    clearTimeout(existingTimer)
    peerReconnectGraceTimers.delete(clientId)
  }
}
const relayStats = {
  framesForwarded: 0,
  bytesForwarded: 0,
  channelMessagesForwarded: 0,
}

function getLanIps() {
  const ifaces = os.networkInterfaces()
  const ips = []
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue
      const addr = item.address
      if (addr.startsWith('198.18.') || addr.startsWith('198.19.') || addr.startsWith('169.254.')) {
        continue
      }
      ips.push(addr)
    }
  }
  return ips.sort((a, b) => (a.startsWith('192.168.') ? -1 : b.startsWith('192.168.') ? 1 : 0))
}

// Credentials in the URL query are deprecated (request lines land in proxy/server logs). Still accepted for one
// release so older clients keep working; logged at most once per IP per hour.
const LEGACY_QUERY_AUTH_LOG_MS = 60 * 60 * 1000
const legacyQueryAuthLoggedAt = new Map()

function noteLegacyQueryAuth(req, reqUrl) {
  const ip = String(req.socket?.remoteAddress || '').replace('::ffff:', '') || 'unknown'
  const now = Date.now()
  if (now - (legacyQueryAuthLoggedAt.get(ip) || 0) < LEGACY_QUERY_AUTH_LOG_MS) return
  if (legacyQueryAuthLoggedAt.size > 2048) legacyQueryAuthLoggedAt.clear()
  legacyQueryAuthLoggedAt.set(ip, now)
  console.warn(`[auth] deprecated: credentials in URL query from ${ip} (${reqUrl.pathname}); upgrade the client`)
}

/**
 * How a request is authorized: 'open' (no hub token configured), 'hub' (the hub token: the operator), 'account' (a
 * valid account token: one tenant on a shared hub, with `accountId`), or null. Query credentials are deprecated.
 */
function resolveRequestAuth(req, reqUrl) {
  if (!AUTH_TOKEN) return { kind: 'open', accountId: '' }
  const proto = parseWsAuthProtocols(req.headers['sec-websocket-protocol'])
  const auth = req.headers.authorization || ''
  if (proto.hubToken === AUTH_TOKEN || auth === `Bearer ${AUTH_TOKEN}`) return { kind: 'hub', accountId: '' }
  const verifyAcc = (tok) =>
    tok && typeof authService?.verifyAccountToken === 'function' ? authService.verifyAccountToken(tok) : null
  const headerAccTok =
    proto.accountToken ||
    String(req.headers['x-account-token'] || '').trim() ||
    (typeof authService?.extractAccountToken === 'function' ? authService.extractAccountToken(req) : '')
  const headerAcc = verifyAcc(headerAccTok)
  if (headerAcc) return { kind: 'account', accountId: String(headerAcc.accountId || '') }

  const qToken = reqUrl.searchParams.get('token')
  if (qToken && qToken === AUTH_TOKEN) {
    noteLegacyQueryAuth(req, reqUrl)
    return { kind: 'hub', accountId: '' }
  }
  const qAcc = verifyAcc(reqUrl.searchParams.get('accountToken'))
  if (qAcc) {
    noteLegacyQueryAuth(req, reqUrl)
    return { kind: 'account', accountId: String(qAcc.accountId || '') }
  }
  return null
}

function checkAuthRequest(req, reqUrl) {
  return Boolean(resolveRequestAuth(req, reqUrl))
}

// Relay credential helpers handled by relayPoolService (multi-node + Cloudflare Realtime TURN)

function sanitizeDirectEndpoints(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const wsUrl = String(item.wsUrl || '').trim().slice(0, 256)
    if (!/^wss?:\/\/[^/\s]+/i.test(wsUrl) || seen.has(wsUrl)) continue
    seen.add(wsUrl)
    const kind = item.kind === 'lan' || item.kind === 'ipv6' || item.kind === 'mesh' ? item.kind : 'mesh'
    const host = String(item.host || '').trim().slice(0, 128)
    const port = Math.max(1, Math.min(65535, Number(item.port) || 9446))
    const label = String(item.label || '').trim().slice(0, 64)
    const dnsName = item.dnsName ? String(item.dnsName).trim().slice(0, 128) : ''
    const meshProvider =
      item.meshProvider === 'tailscale' || item.meshProvider === 'generic' ? item.meshProvider : ''
    out.push({
      kind,
      ...(label ? { label } : {}),
      host,
      port,
      wsUrl,
      ...(dnsName ? { dnsName } : {}),
      ...(meshProvider ? { meshProvider } : {}),
    })
    if (out.length >= 8) break
  }
  return out
}

function getLocalHostPeerSummary() {
  const candidates = Array.from(peersByClientId.values()).filter((p) => !p.ephemeral)
  const preferred =
    candidates.find((p) => p.runtime === 'electron' && p.publicKeyHex) ||
    candidates.find((p) => p.runtime === 'electron') ||
    candidates[0]
  if (!preferred) return null
  return {
    clientId: preferred.clientId,
    name: preferred.name,
    publicKeyHex: preferred.publicKeyHex || '',
    fingerprint: preferred.fingerprint || '',
    workspaceId: preferred.workspaceId || '',
  }
}

function sanitizePeer(p) {
  return {
    clientId: p.clientId,
    codeId: p.codeId,
    name: p.name,
    os: p.os,
    runtime: p.runtime,
    accountId: p.accountId || '',
    allowSameAccountControl: p.allowSameAccountControl !== false,
    controlledBy: p.controlledBy || '',
    controlledByClientId: p.controlledByClientId || '',
    macAddress: p.macAddress || '',
    specs: p.specs,
    monitors: p.monitors,
    allowAssist: p.allowAssist,
    capabilities: p.capabilities,
    abilityMap: p.abilityMap || null,
    publicKeyHex: p.publicKeyHex || '',
    verifiedPublicKeyHex: p.verifiedPublicKeyHex || '',
    fingerprint: p.fingerprint || '',
    workspaceId: p.workspaceId || '',
    directEndpoints: Array.isArray(p.directEndpoints) ? p.directEndpoints : [],
    status: p.status,
    ip: p.ip,
    connectedAt: p.connectedAt,
  }
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload))
  }
}

function findPeerByCodeId(codeId) {
  const normalized = normalizeCodeId(codeId)
  if (!normalized) return null
  for (const peer of peersByClientId.values()) {
    // codeId is optional at register time; a code-less peer must not throw here (that killed the process).
    if (normalizeCodeId(peer.codeId) === normalized) {
      return peer
    }
  }
  return null
}

function isPrivateOrLoopbackIp(ip) {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd)/i.test(String(ip || ''))
}

/**
 * The client's address for rate limiting. Behind a reverse proxy on a private address (nginx in front of the docker
 * container), the proxy's X-Real-IP / first X-Forwarded-For hop; otherwise the socket address.
 */
function clientAddressFor(req, socketIp) {
  if (!isPrivateOrLoopbackIp(socketIp)) return socketIp
  const real = String(req.headers['x-real-ip'] || '').trim()
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  return (real || fwd || socketIp).slice(0, 64)
}

const RESOLVE_MESSAGES = {
  [ERROR_CODES.TARGET_UNAVAILABLE]: '未找到可连接的设备：请核对设备 ID 与验证码，并确认对方已开启远程协助',
  [ERROR_CODES.RATE_LIMITED]: '尝试过于频繁，请稍后再试',
}

/**
 * peer:resolve — find a device by its code. Your own account's (or workspace's, or a mutually trusted) device is
 * returned like the peer list would; anyone else only when it accepts assist and the assist code matches, or when
 * the caller already knows its public key, and then only the fields a session request needs. Every failure looks
 * the same, and attempts are rate limited per caller and per target, so codes cannot be enumerated.
 */
function handlePeerResolve(ws, selfPeer, msg) {
  const requestId = String(msg.requestId || '').slice(0, 64)
  const fail = (code) =>
    sendJson(ws, { type: WS_TYPES.PEER_RESOLVED, requestId, ok: false, code, message: RESOLVE_MESSAGES[code] })
  const target = findPeerByCodeId(msg.codeId)
  const path = target ? resolvePath(selfPeer, target, msg, { scoped: PEER_SCOPED }) : null
  const ownSide = path === 'open' || path === 'account' || path === 'workspace' || path === 'trusted'
  if (!ownSide) {
    const key = limiterKeyFor(selfPeer)
    if (resolveFailLimiter.blocked(key) || !resolveLimiter.hit(key)) return fail(ERROR_CODES.RATE_LIMITED)
    if (!path || targetFailLimiter.blocked(target.clientId)) {
      resolveFailLimiter.hit(key)
      if (target) targetFailLimiter.hit(target.clientId)
      return fail(ERROR_CODES.TARGET_UNAVAILABLE)
    }
  }
  sendJson(ws, {
    type: WS_TYPES.PEER_RESOLVED,
    requestId,
    ok: true,
    peer: projectResolved(target, path, sanitizePeer),
  })
}

function readBodyJson(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8')
      if (raw.length > 1024 * 1024) raw = raw.slice(0, 1024 * 1024)
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
  })
}

function sendHttpJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

let broadcastPeers = () => {}

const relayPool = createRelayPoolService(process.env)
const commercialExt = await loadCommercialExtension({
  authDeps: {
    peersByClientId,
    authToken: AUTH_TOKEN,
    sendJson,
    sendHttpJson,
    readBodyJson,
    onPeersUpdated: () => broadcastPeers(),
  },
})
const authService = commercialExt.authService

// A multi-tenant account hub (account mode behind a hub token, i.e. the public cloud) scopes the peer list per
// account (see shared/hub/peerVisibility.mjs). A hub without a token is a LAN / zero-server hub anyone nearby can
// join, and a community token hub is one tenant: both keep the full list. POLARIS_PEER_VISIBILITY=scoped forces
// scoping on; =global turns it off (ops rollback only).
const PEER_VISIBILITY_ENV = String(process.env.POLARIS_PEER_VISIBILITY || '').trim()
const PEER_SCOPED =
  PEER_VISIBILITY_ENV === 'scoped' ||
  (PEER_VISIBILITY_ENV !== 'global' && Boolean(commercialExt.authEnabled) && Boolean(AUTH_TOKEN))
if (commercialExt.authEnabled && !AUTH_TOKEN && !PEER_SCOPED) {
  console.warn('[peers] account mode without EASYREMOTE_AUTH_TOKEN: every device sees every device (LAN hub mode)')
}
// P7 compatibility switch for the pre-P7 second-screen join (token, plaintext). Default on in P7, removed in P8. This
// server does not run the v2 receiver handshake (cloud second screen stays on the token path until P8).
const SECOND_SCREEN_LEGACY = !/^(0|false|off|no)$/i.test(String(process.env.POLARIS_LEGACY_SECOND_SCREEN ?? '1').trim())
const hubCapabilities = () => ({
  secondScreenLegacy: SECOND_SCREEN_LEGACY ? 1 : 0,
  deviceCert: authService.deviceCertCapability ? 1 : 0,
  peerScope: PEER_SCOPED ? 1 : 0,
  peerResolve: 1,
})

// Abuse limits for reaching devices outside your account: device-code resolve and cross-account session requests.
const resolveLimiter = createWindowLimiter({ max: 10, windowMs: 60_000 })
const resolveFailLimiter = createWindowLimiter({ max: 20, windowMs: 60 * 60_000 })
const targetFailLimiter = createWindowLimiter({ max: 10, windowMs: 10 * 60_000 })
const strangerRequestLimiter = createWindowLimiter({ max: 10, windowMs: 60_000 })

/** Rate-limit identity: the verified account, else the client address (behind a local reverse proxy, its header). */
function limiterKeyFor(peer) {
  return peer?.accountId ? `acc:${peer.accountId}` : `ip:${peer?.limitIp || peer?.ip || 'unknown'}`
}

const updateService = createUpdateService({
  authToken: AUTH_TOKEN,
  readBodyJson,
  sendHttpJson,
})

/** The peer list this viewer may receive (scoped per account on an account hub). */
function peersListFor(viewer, index = buildPeerIndex(peersByClientId.values())) {
  return visiblePeersFor(viewer, index, { scoped: PEER_SCOPED, sanitize: sanitizePeer })
}

broadcastPeers = () => {
  const index = buildPeerIndex(peersByClientId.values())
  for (const peer of peersByClientId.values()) {
    if (peer.ws.readyState === peer.ws.OPEN) {
      const offlineDevices = peer.ephemeral
        ? []
        : authService.getOfflineDevicesForAccount(peer.accountId)
      const payload = JSON.stringify({ type: WS_TYPES.PEERS_LIST, peers: peersListFor(peer, index), offlineDevices })
      // Scoped lists rarely change for most viewers; skip resending an identical one.
      if (PEER_SCOPED && peer.lastPeersListPayload === payload) continue
      peer.lastPeersListPayload = payload
      peer.ws.send(payload)
    }
  }
}

const tunnelRelay = createTunnelRelay({ relayStats })

const secondScreenHub = createSecondScreenHub({
  cloudHub: true,
  secondScreenHtmlPath: SECOND_SCREEN_HTML_PATH,
  authToken: AUTH_TOKEN,
  port: PORT,
  getLanIps,
  peersByClientId,
  relayStats,
  sendJson,
  sendHttpJson,
  readBodyJson,
  legacyMode: SECOND_SCREEN_LEGACY,
})

const localActionApi = createLocalActionApi({
  authToken: AUTH_TOKEN,
  port: PORT,
  discoveryPort: DISCOVERY_PORT,
  getLanIps,
  peersByClientId,
  sanitizePeer,
  sendJson,
  sendHttpJson,
  readBodyJson,
})

function handleSessionRequest(ws, selfPeer, msg) {
  const target =
    (msg.targetClientId && peersByClientId.get(msg.targetClientId)) ||
    findPeerByCodeId(msg.targetCodeId)
  if (!target) {
    const limited = PEER_SCOPED && !strangerRequestLimiter.hit(limiterKeyFor(selfPeer))
    const code = limited ? ERROR_CODES.RATE_LIMITED : ERROR_CODES.TARGET_OFFLINE
    sendJson(ws, limited
      ? { type: WS_TYPES.SESSION_ERROR, sessionId: msg.sessionId, code, message: RESOLVE_MESSAGES[code] }
      : buildSessionGateError(msg.sessionId, code))
    return { ok: false, code }
  }

  const selfCodeClean = normalizeCodeId(selfPeer.codeId)
  const targetCodeClean = normalizeCodeId(target.codeId)
  if (
    target.clientId === selfPeer.clientId ||
    (selfCodeClean && targetCodeClean && selfCodeClean === targetCodeClean)
  ) {
    sendJson(ws, buildSessionGateError(msg.sessionId, ERROR_CODES.SELF_CONNECTION_FORBIDDEN))
    return { ok: false, code: ERROR_CODES.SELF_CONNECTION_FORBIDDEN }
  }

  const sameAccount = Boolean(
    selfPeer.accountId && target.accountId && selfPeer.accountId === target.accountId
  )
  const sameWorkspace = isSameWorkspace(selfPeer, target)
  // On a scoped hub, a request to a device outside your account/workspace is rate limited and its gate failures
  // all read "offline", so session:request cannot be used to probe codes or assist codes either.
  const stranger = PEER_SCOPED && !sameAccount && !sameWorkspace
  if (stranger && !strangerRequestLimiter.hit(limiterKeyFor(selfPeer))) {
    sendJson(ws, {
      type: WS_TYPES.SESSION_ERROR,
      sessionId: msg.sessionId,
      code: ERROR_CODES.RATE_LIMITED,
      message: RESOLVE_MESSAGES[ERROR_CODES.RATE_LIMITED],
    })
    return { ok: false, code: ERROR_CODES.RATE_LIMITED }
  }
  if (sameAccount && target.allowSameAccountControl === false) {
    sendJson(ws, {
      type: WS_TYPES.SESSION_ERROR,
      sessionId: msg.sessionId,
      code: ERROR_CODES.SAME_ACCOUNT_CONTROL_DISABLED,
      message: '被控端已关闭「允许同账号免确认控制本设备」',
    })
    return { ok: false, code: ERROR_CODES.SAME_ACCOUNT_CONTROL_DISABLED }
  }

  const bypassCodeForSameAccount = Boolean(
    msg.requireCode && sameAccount && target.allowSameAccountControl !== false && !msg.assistCode
  )
  const bypassCodeForWorkspace = Boolean(
    msg.requireCode && sameWorkspace && msg.peerAuth?.publicKeyHex && !msg.assistCode
  )

  const bypassCode = bypassCodeForSameAccount || bypassCodeForWorkspace
  const rawGateError =
    stranger && targetFailLimiter.blocked(target.clientId)
      ? ERROR_CODES.TARGET_OFFLINE
      : evaluateAssistGate({ msg, target, bypass: bypassCode })
  if (rawGateError) {
    const gateError = stranger ? ERROR_CODES.TARGET_OFFLINE : rawGateError
    if (stranger) targetFailLimiter.hit(target.clientId)
    sendJson(ws, buildSessionGateError(msg.sessionId, gateError))
    return { ok: false, code: gateError }
  }

  const matchedCode = isMatchedAssistCode({ msg, target, bypass: bypassCode })
  const autoAccept = (sameAccount && target.allowSameAccountControl !== false) || matchedCode
  const reason = sameAccount
    ? 'same_account'
    : matchedCode
      ? 'assist_code'
      : sameWorkspace
        ? 'workspace_ca'
        : 'confirmation'
  const existingActive = roomManager.getActiveRoomForControlled(target.clientId)

  const { room, displacedRoom } = roomManager.createRoom({
    sessionId: msg.sessionId,
    controllerClientId: selfPeer.clientId,
    controlledClientId: target.clientId,
    mode: msg.mode || 'control',
    requireCode: Boolean(msg.requireCode && !bypassCodeForSameAccount && !bypassCodeForWorkspace),
    deferTakeover: !autoAccept,
  })

  if (displacedRoom) {
    const displacedPeer = peersByClientId.get(displacedRoom.controllerClientId)
    if (displacedPeer) {
      sendJson(displacedPeer.ws, {
        type: WS_TYPES.SESSION_TAKEOVER,
        sessionId: displacedRoom.sessionId,
        byClientId: selfPeer.clientId,
        byName: selfPeer.name,
        message: `您的会话已被 ${selfPeer.name} 顶替接管`,
      })
    }
  }

  sendJson(target.ws, {
    type: WS_TYPES.SESSION_INCOMING,
    sessionId: room.sessionId,
    fromClientId: selfPeer.clientId,
    fromVerifiedPublicKeyHex: selfPeer.verifiedPublicKeyHex || '',
    // The host only compares it with its own account; a stranger's account id is not the host's business.
    fromAccountId: !PEER_SCOPED || sameAccount ? selfPeer.accountId || '' : '',
    fromName: selfPeer.name,
    fromOs: selfPeer.os,
    fromPublicKeyHex: selfPeer.publicKeyHex || '',
    fromFingerprint: selfPeer.fingerprint || '',
    fromWorkspaceId: selfPeer.workspaceId || '',
    sameWorkspace,
    peerAuth: msg.peerAuth || null,
    mode: room.mode,
    sameAccount,
    autoAccept,
    reason,
    isTakeover: Boolean(displacedRoom),
    replacesSessionId: displacedRoom?.sessionId || '',
    hasActiveSession: Boolean(existingActive && existingActive.controllerClientId !== selfPeer.clientId),
  })
  return { ok: true, room }
}

/**
 * Hub-side relay authorization:
 *  - session lifecycle (accept/reject/close) only from a member of that room, towards its counterpart;
 *  - session-bound media/WebRTC/relay traffic only between peers linked by an open room;
 *  - out-of-session tool traffic (channel:rpc / channel:event) only inside a room, between peers of the same
 *    verified account, or from a sender holding a verified device key (the controlled endpoint still decides).
 */
function isRelayAllowed(selfPeer, msg) {
  const toId = String(msg.toClientId || '')
  if (!toId) return false
  if (msg.type === WS_TYPES.SESSION_RESUME) return true
  if (ROOM_MEMBER_TYPES.has(msg.type)) {
    const room = roomManager.getRoomForMember(msg.sessionId, selfPeer.clientId)
    if (!room) return false
    const counterpart =
      room.controllerClientId === selfPeer.clientId ? room.controlledClientId : room.controllerClientId
    if (counterpart !== toId) return false
    if (msg.type === WS_TYPES.SESSION_ACCEPT && room.controlledClientId !== selfPeer.clientId) return false
    return true
  }
  if (ROOM_BOUND_TYPES.has(msg.type)) {
    return roomManager.hasOpenRoomBetween(selfPeer.clientId, toId, msg.sessionId || '')
  }
  if (msg.type === 'channel:rpc_response') return true
  if (roomManager.hasOpenRoomBetween(selfPeer.clientId, toId)) return true
  const target = peersByClientId.get(toId)
  if (
    target &&
    selfPeer.accountVerified &&
    target.accountVerified &&
    selfPeer.accountId &&
    selfPeer.accountId === target.accountId
  ) {
    return true
  }
  return Boolean(selfPeer.verifiedPublicKeyHex)
}

async function handleHttpRequest(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    `Content-Type, ${AUTH_HEADERS.AUTHORIZATION}, ${AUTH_HEADERS.ACCOUNT_TOKEN}`
  )
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  const pathname = reqUrl.pathname

  if (await secondScreenHub.handlePublicHttpRoutes(req, res, pathname, reqUrl)) return
  if (await localActionApi.handleLocalActionHttpRoutes(req, res, pathname, reqUrl)) return
  if (await updateService.handleHttpRoutes(req, res, pathname)) return

  // Public account login/registration/verify routes validate passwords/HMAC tokens directly
  if (
    (pathname === API_PATHS.AUTH_LOGIN || pathname === API_PATHS.AUTH_VERIFY) &&
    (await authService.handleAuthHttpRoutes(req, res, pathname, reqUrl))
  ) {
    return
  }

  if (pathname === API_PATHS.HEALTH && req.method === 'GET') {
    const auth = resolveRequestAuth(req, reqUrl)
    // No hostPeer / directEndpoints without credentials: on a shared hub they name some other user's device.
    const publicHealth = {
      ok: true,
      service: 'easyremote-signaling',
      edition: commercialExt.edition,
      authEnabled: Boolean(commercialExt.authEnabled),
      version: APP_VERSION,
      turnEnabled: relayPool.hasAnyTurn(),
      authMode: commercialExt.authEnabled ? 'account' : AUTH_TOKEN ? 'token' : 'open',
      capabilities: hubCapabilities(),
    }
    if (!auth) return sendHttpJson(res, 200, { ...publicHealth, authenticated: false })
    // A tenant on a shared hub sees its own device count, not the operator's stats.
    if (PEER_SCOPED && auth.kind !== 'hub') {
      return sendHttpJson(res, 200, {
        ...publicHealth,
        authenticated: true,
        clients: peersListFor({ accountId: auth.accountId }).length,
      })
    }
    return sendHttpJson(res, 200, {
      ok: true,
      service: 'easyremote-signaling',
      edition: commercialExt.edition,
      authEnabled: Boolean(commercialExt.authEnabled),
      version: APP_VERSION,
      port: PORT,
      clients: peersByClientId.size,
      secondScreenSessions: secondScreenHub.secondScreenSessions.size,
      lanIps: getLanIps(),
      directEndpoints: collectDirectConnectEndpoints({ port: PORT }),
      hostPeer: getLocalHostPeerSummary(),
      turnEnabled: relayPool.hasAnyTurn(),
      authMode: commercialExt.authEnabled ? 'account' : AUTH_TOKEN ? 'token' : 'open',
      capabilities: hubCapabilities(),
      authenticated: true,
      database: authService.getDbStats?.() || null,
      rooms: roomManager.getSummary(),
      relayStats,
    })
  }

  const requestAuth = resolveRequestAuth(req, reqUrl)
  if (!requestAuth) {
    return sendHttpJson(res, 401, { ok: false, error: 'Unauthorized' })
  }
  // On a shared hub an account token is one tenant: hub-wide operations (rooms between arbitrary devices, every
  // device's preferences, probes from the hub) stay with the operator's hub token.
  // ('open' on a scoped hub means scoping was forced without a hub token: then nobody is the operator.)
  const tenantOnly = PEER_SCOPED && requestAuth.kind !== 'hub'
  const operatorOnly = () => sendHttpJson(res, 403, { ok: false, code: ERROR_CODES.FORBIDDEN, error: 'Forbidden' })

  if (pathname === API_PATHS.ICE_CREDENTIALS && req.method === 'GET') {
    const user = reqUrl.searchParams.get('user') || 'easyremote'
    const preferredRegion = reqUrl.searchParams.get('region') || ''
    const payload = await relayPool.resolveIceCredentials({ userId: user, preferredRegion })
    return sendHttpJson(res, 200, payload)
  }

  if (await secondScreenHub.handleProtectedHttpRoutes(req, res, pathname, reqUrl)) return
  if (await authService.handleAuthHttpRoutes(req, res, pathname, reqUrl)) return
  if (
    await commercialExt.handleHttpRoutes(req, res, pathname, reqUrl, {
      authService,
      relayPool,
      sendHttpJson,
      readBodyJson,
    })
  ) {
    return
  }

  if (pathname === API_PATHS.DEVICE_LIST && req.method === 'GET') {
    return sendHttpJson(res, 200, {
      ok: true,
      devices: tenantOnly
        ? peersListFor({ accountId: requestAuth.accountId })
        : Array.from(peersByClientId.values())
            .filter((p) => !p.ephemeral)
            .map(sanitizePeer),
      serverTime: Date.now(),
    })
  }

  if (
    tenantOnly &&
    (pathname === API_PATHS.DEVICE_PREFERENCES ||
      pathname === '/api/v1/room/create' ||
      pathname === '/api/v1/room/join/share/by_code' ||
      pathname === '/api/v2/room/share/control_mode' ||
      pathname === '/api/v1/proxy/test')
  ) {
    return operatorOnly()
  }

  if (pathname === API_PATHS.DEVICE_PREFERENCES) {
    if (req.method === 'GET') {
      const deviceId = reqUrl.searchParams.get('deviceId')
      return sendHttpJson(res, 200, {
        ok: true,
        preferences: deviceId ? getDevicePreferences(deviceId) : getAllDevicePreferences(),
      })
    }
    if (req.method === 'POST') {
      const body = await readBodyJson(req)
      const saved = setDevicePreferences(body.deviceId || body.codeId, body.preferences || body)
      return sendHttpJson(res, 200, { ok: true, preferences: saved })
    }
  }

  if (pathname === API_PATHS.TOOL_CONFIG && req.method === 'GET') {
    const role = reqUrl.searchParams.get('role') || 'controller'
    const platform = reqUrl.searchParams.get('platform') || 'macos'
    return sendHttpJson(res, 200, {
      ok: true,
      ...evaluateStreamerPolicy({ role, platform }),
    })
  }

  if (pathname === '/api/v1/room/create' && req.method === 'POST') {
    const body = await readBodyJson(req)
    const sessionId = body.sessionId || `room_${Date.now()}`
    const target =
      (body.targetClientId && peersByClientId.get(body.targetClientId)) ||
      findPeerByCodeId(body.targetCodeId)
    if (!target) {
      return sendHttpJson(res, 404, { ok: false, code: ERROR_CODES.TARGET_OFFLINE, message: '目标设备不在线' })
    }
    const { room } = roomManager.createRoom({
      sessionId,
      controllerClientId: body.fromClientId || 'http-api',
      controlledClientId: target.clientId,
      mode: body.mode || 'control',
      requireCode: Boolean(body.requireCode),
    })
    return sendHttpJson(res, 200, { ok: true, room })
  }

  if (pathname === '/api/v1/room/join/share/by_code' && req.method === 'POST') {
    const body = await readBodyJson(req)
    const target = findPeerByCodeId(body.codeId)
    if (!target) {
      return sendHttpJson(res, 404, { ok: false, code: ERROR_CODES.TARGET_OFFLINE, message: '设备码不在线' })
    }
    if (!target.allowAssist) {
      return sendHttpJson(res, 403, { ok: false, code: ERROR_CODES.ASSIST_DISABLED, message: '未允许协助' })
    }
    if (
      target.assistCode &&
      String(body.assistCode || '').toUpperCase() !== target.assistCode.toUpperCase()
    ) {
      return sendHttpJson(res, 403, { ok: false, code: ERROR_CODES.INVALID_CODE, message: '验证码错误' })
    }
    return sendHttpJson(res, 200, { ok: true, target: sanitizePeer(target) })
  }

  if (pathname === '/api/v2/room/share/control_mode' && req.method === 'POST') {
    const body = await readBodyJson(req)
    const updated = roomManager.setControlMode(body.sessionId, body.mode || 'control')
    if (!updated) return sendHttpJson(res, 404, { ok: false, error: 'room_not_found' })
    const peer = peersByClientId.get(updated.controlledClientId)
    if (peer) {
      sendJson(peer.ws, {
        type: WS_TYPES.SESSION_CONTROL_MODE,
        sessionId: updated.sessionId,
        mode: updated.mode,
      })
    }
    return sendHttpJson(res, 200, { ok: true, room: updated })
  }

  if (pathname === API_PATHS.DEVICE_WOL && req.method === 'POST') {
    const body = await readBodyJson(req)
    try {
      const wolRes = await sendWakeOnLan(body.macAddress, body.broadcastAddress || '255.255.255.255')
      return sendHttpJson(res, 200, wolRes)
    } catch (err) {
      return sendHttpJson(res, 400, { ok: false, error: err?.message || String(err) })
    }
  }

  if (pathname === '/api/v1/proxy/test' && req.method === 'POST') {
    const body = await readBodyJson(req)
    const probe = await testProxy(body)
    return sendHttpJson(res, 200, probe)
  }

  return sendHttpJson(res, 404, { error: 'Not found' })
}

const server = http.createServer((req, res) => {
  handleHttpRequest(req, res).catch(() => {
    // Request data and arbitrary error messages can contain credentials.
    console.error('[EasyRemote] HTTP request handler failed')
    if (res.destroyed || res.writableEnded) return
    if (res.headersSent) {
      res.destroy()
      return
    }
    sendHttpJson(res, 500, { ok: false, error: 'Internal server error' })
  })
})

const wss = new WebSocketServer({
  server,
  maxPayload: 32 * 1024 * 1024,
  perMessageDeflate: false,
  handleProtocols: selectWsAuthProtocol,
})

const FORWARDABLE_WS_TYPES = HUB_FORWARDABLE_TYPES

wss.on('connection', (ws, req) => {
  req.socket?.setNoDelay?.(true)
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)

  if (reqUrl.pathname === API_PATHS.TUNNEL_WS) {
    tunnelRelay.handleTunnelConnection(ws, reqUrl, checkAuthRequest(req, reqUrl))
    return
  }

  const isSecondScreenPath = reqUrl.pathname === API_PATHS.SECOND_SCREEN_WS
  const isSecondScreenHostPath = reqUrl.pathname === API_PATHS.SECOND_SCREEN_HOST_WS
  if (!isSecondScreenPath && !checkAuthRequest(req, reqUrl)) {
    ws.close(4001, 'Unauthorized')
    return
  }

  const remoteIp =
    (req.socket.remoteAddress || '127.0.0.1').replace('::ffff:', '') || '127.0.0.1'
  const limitIp = clientAddressFor(req, remoteIp)
  let currentClientId = null
  const ssState = {
    attachedSecondScreenToken: null,
    attachedHostSecondScreenToken: null,
    wsReceiverId: isSecondScreenPath ? `r_${crypto.randomBytes(3).toString('hex')}` : null,
  }

  if (isSecondScreenHostPath) {
    const ssTok = reqUrl.searchParams.get('ssToken') || ''
    const sess = secondScreenHub.attachHostStream(ssTok, reqUrl.searchParams.get('ssKey') || '')
    if (!sess) {
      ws.close(4004, 'Second screen session not found')
      return
    }
    ssState.attachedHostSecondScreenToken = ssTok
    sess.hostStreamWs = ws
  }

  const connAuth = createConnAuth(createRegisterNonce())
  /** Holder view for shared/hub registerGate: the socket currently registered under clientId, as seen from ws. */
  const holderView = (clientId) => {
    const peer = peersByClientId.get(clientId)
    if (!peer) return null
    return {
      isSelf: peer.ws === ws,
      isOpen: peer.ws.readyState === peer.ws.OPEN,
      verifiedPublicKeyHex: peer.verifiedPublicKeyHex || '',
    }
  }

  sendJson(ws, {
    type: WS_TYPES.WELCOME,
    serverTime: Date.now(),
    lanIps: getLanIps(),
    port: PORT,
    turnAvailable: Boolean(TURN_URL && TURN_SECRET),
    streamerPolicy: evaluateStreamerPolicy({ role: 'controller' }),
    registerNonce: connAuth.nonce,
    capabilities: hubCapabilities(),
  })

  /**
   * Registers this socket under msg.clientId. A clientId held by another open socket with a verified device key
   * cannot be taken over without proving the same key via register:auth (the newcomer is parked meanwhile).
   */
  const applyRegister = (msg) => {
    const regClientId = String(msg.clientId || '').trim()
    if (!regClientId) return
    const holder = peersByClientId.get(regClientId)
    if (shouldParkRegister({ connAuth, clientId: regClientId, holder: holderView(regClientId) })) {
      connAuth.pendingRegister = { clientId: regClientId, msg }
      sendJson(ws, buildRegisterPending(regClientId))
      return
    }
    connAuth.pendingRegister = null
    if (currentClientId && currentClientId !== regClientId && peersByClientId.get(currentClientId)?.ws === ws) {
      peersByClientId.delete(currentClientId)
    }
    if (holder && holder.ws !== ws && holder.verifiedPublicKeyHex) {
      try {
        holder.ws.close(4009, 'Replaced by verified reconnect')
      } catch {
        // ignore
      }
    }
    currentClientId = regClientId
    cancelPeerReconnectGrace(currentClientId)
    const existing = peersByClientId.get(currentClientId)
    const activeHostRoom = roomManager.getActiveRoomForControlled(currentClientId)
    const activeCtrlPeer = activeHostRoom
      ? peersByClientId.get(activeHostRoom.controllerClientId)
      : null
    const claimedAccountId = String(msg.accountId || '').trim()
    const verifiedAccountId = authService.resolveVerifiedAccountId(claimedAccountId, msg.accountToken)
    const peer = {
      ws,
      clientId: regClientId,
      codeId: msg.codeId,
      name: msg.name || 'EasyRemote 设备',
      os: msg.os || 'macos',
      runtime: msg.runtime || 'web',
      ephemeral: Boolean(msg.ephemeral),
      accountId: verifiedAccountId,
      accountVerified: Boolean(verifiedAccountId),
      allowSameAccountControl: msg.allowSameAccountControl !== false,
      controlledBy: activeCtrlPeer?.name || existing?.controlledBy || '',
      controlledByClientId: activeHostRoom?.controllerClientId || existing?.controlledByClientId || '',
      macAddress: String(msg.macAddress || existing?.macAddress || ''),
      specs: msg.specs || {},
      monitors: msg.monitors || [],
      allowAssist: Boolean(msg.allowAssist),
      assistCode: msg.assistCode || '',
      capabilities: msg.capabilities || {},
      abilityMap: msg.abilityMap || null,
      publicKeyHex: normalizePublicKeyHex(msg.publicKeyHex),
      verifiedPublicKeyHex: verifiedKeyFor(connAuth, regClientId),
      fingerprint: String(msg.fingerprint || '').trim(),
      workspaceId: String(msg.workspaceId || '').trim(),
      directEndpoints: sanitizeDirectEndpoints(msg.directEndpoints),
      // Trusted-peer keys this device looks for (never echoed); mutual watches see each other on a scoped hub.
      watchKeys: sanitizeWatchKeys(msg.watchKeys),
      status: activeHostRoom ? 'controlled' : existing?.status || 'online',
      ip: remoteIp,
      limitIp,
      connectedAt: existing?.connectedAt || Date.now(),
    }
    peersByClientId.set(currentClientId, peer)
    sendJson(ws, { type: WS_TYPES.REGISTERED, peer: sanitizePeer(peer) })
    if (claimedAccountId && !verifiedAccountId) {
      sendJson(ws, {
        type: WS_TYPES.AUTH_REQUIRED,
        code: ERROR_CODES.INVALID_ACCOUNT_TOKEN,
        message: '账号登录凭证无效或已过期，请重新登录',
      })
    }
    if (peer.ephemeral) {
      sendJson(ws, { type: WS_TYPES.PEERS_LIST, peers: peersListFor(peer), offlineDevices: [] })
    } else {
      authService.recordBoundDevice(peer)
      broadcastPeers()
    }
  }

  const applyRegisterAuth = (msg) => {
    const targetId = resolveRegisterAuthTarget({ connAuth, msg, currentClientId })
    const result = evaluateRegisterAuth({ connAuth, msg, targetId, holder: holderView(targetId) })
    sendJson(ws, result.reply)
    if (!result.ok) return
    const pub = result.pub
    const replay = acceptRegisterAuth(connAuth, targetId, pub)
    if (replay) {
      applyRegister(replay)
      return
    }
    const own = currentClientId === targetId ? peersByClientId.get(targetId) : null
    if (own && own.ws === ws) {
      own.verifiedPublicKeyHex = pub
      if (!own.ephemeral) broadcastPeers()
    }
  }

  ws.on('message', (raw, isBinary) => {
    if (isBinary && secondScreenHub.handleBinaryMessage(ws, raw, ssState)) return

    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }

    if (msg.type === WS_TYPES.PING) {
      sendJson(ws, { type: WS_TYPES.PONG, ts: msg.ts, serverTime: Date.now() })
      return
    }

    // Host identity for the second-screen role gate: only a socket that currently owns its registered clientId.
    const ssClientId =
      !isSecondScreenPath && currentClientId && peersByClientId.get(currentClientId)?.ws === ws ? currentClientId : ''
    if (secondScreenHub.handleWsMessage(ws, msg, ssState, remoteIp, { clientId: ssClientId, isLoopback: false })) return
    // /second-screen-ws skips connection auth, so it may only speak the second-screen protocol:
    // never register as a peer, request sessions or relay messages to other peers.
    if (isSecondScreenPath) return

    if (msg.type === WS_TYPES.REGISTER) {
      applyRegister(msg)
      return
    }

    if (msg.type === REGISTER_AUTH_TYPE) {
      applyRegisterAuth(msg)
      return
    }

    if (!currentClientId) return
    const selfPeer = peersByClientId.get(currentClientId)
    if (!selfPeer || selfPeer.ws !== ws) return

    if (HUB_FORWARDABLE_TYPES.has(msg.type) && !isRelayAllowed(selfPeer, msg)) {
      if (msg.type === 'channel:rpc' && msg.requestId) {
        sendJson(ws, {
          type: 'channel:rpc_response',
          requestId: msg.requestId,
          fromClientId: msg.toClientId,
          ok: false,
          error: '未授权：请先建立远程会话或完成同账号 / 设备密钥验证',
        })
      }
      return
    }

    if (msg.type === WS_TYPES.UPDATE_PEER) {
      if (typeof msg.name === 'string') selfPeer.name = msg.name
      if (typeof msg.accountId === 'string') {
        const nextClaimed = msg.accountId.trim()
        if (!nextClaimed) {
          selfPeer.accountId = ''
          selfPeer.accountVerified = false
        } else {
          const verifiedId = authService.resolveVerifiedAccountId(nextClaimed, msg.accountToken)
          if (verifiedId) {
            selfPeer.accountId = verifiedId
            selfPeer.accountVerified = true
          } else {
            selfPeer.accountId = ''
            selfPeer.accountVerified = false
            sendJson(ws, {
              type: WS_TYPES.AUTH_REQUIRED,
              code: ERROR_CODES.INVALID_ACCOUNT_TOKEN,
              message: '账号登录凭证无效或已过期，请重新登录',
            })
          }
        }
      }
      if (typeof msg.macAddress === 'string') selfPeer.macAddress = msg.macAddress
      if (typeof msg.allowSameAccountControl === 'boolean') {
        selfPeer.allowSameAccountControl = msg.allowSameAccountControl
      }
      if (typeof msg.allowAssist === 'boolean') selfPeer.allowAssist = msg.allowAssist
      if (typeof msg.assistCode === 'string') selfPeer.assistCode = msg.assistCode
      if (typeof msg.status === 'string') selfPeer.status = msg.status
      if (Array.isArray(msg.monitors)) selfPeer.monitors = msg.monitors
      if (msg.abilityMap) selfPeer.abilityMap = msg.abilityMap
      if (typeof msg.publicKeyHex === 'string') {
        const cleanPub = normalizePublicKeyHex(msg.publicKeyHex)
        if (cleanPub) selfPeer.publicKeyHex = cleanPub
      }
      if (typeof msg.fingerprint === 'string' && msg.fingerprint.trim()) {
        selfPeer.fingerprint = msg.fingerprint.trim()
      }
      if (typeof msg.workspaceId === 'string') {
        selfPeer.workspaceId = msg.workspaceId.trim()
      }
      if (Array.isArray(msg.directEndpoints)) {
        selfPeer.directEndpoints = sanitizeDirectEndpoints(msg.directEndpoints)
      }
      if (Array.isArray(msg.watchKeys)) selfPeer.watchKeys = sanitizeWatchKeys(msg.watchKeys)
      authService.recordBoundDevice(selfPeer)
      broadcastPeers()
      return
    }

    if (msg.type === WS_TYPES.PEER_RESOLVE) {
      handlePeerResolve(ws, selfPeer, msg)
      return
    }

    if (msg.type === WS_TYPES.SESSION_REQUEST) {
      handleSessionRequest(ws, selfPeer, msg)
      return
    }

    if (msg.type === WS_TYPES.SESSION_ACCEPT && msg.sessionId) {
      const hadTrackedRoom = roomManager.roomsById.has(msg.sessionId)
      const acceptedRoom = roomManager.acceptRoom(msg.sessionId)
      if (hadTrackedRoom && !acceptedRoom) return
      const controllerPeer = peersByClientId.get(acceptedRoom?.controllerClientId || msg.toClientId)
      if (acceptedRoom?.displacedRoom) {
        const displacedPeer = peersByClientId.get(acceptedRoom.displacedRoom.controllerClientId)
        if (displacedPeer) {
          sendJson(displacedPeer.ws, {
            type: WS_TYPES.SESSION_TAKEOVER,
            sessionId: acceptedRoom.displacedRoom.sessionId,
            byClientId: acceptedRoom.controllerClientId,
            byName: controllerPeer?.name || '其他设备',
            message: `您的会话已被 ${controllerPeer?.name || '其他设备'} 顶替接管`,
          })
        }
      }
      selfPeer.status = 'controlled'
      selfPeer.controlledBy = controllerPeer?.name || ''
      selfPeer.controlledByClientId = acceptedRoom?.controllerClientId || msg.toClientId || ''
      broadcastPeers()
    } else if (msg.type === WS_TYPES.SESSION_REJECT && msg.sessionId) {
      roomManager.closeRoom(msg.sessionId, 'rejected')
    } else if (msg.type === WS_TYPES.SESSION_CLOSE && msg.sessionId) {
      const closedRoom = roomManager.closeRoom(msg.sessionId, msg.reason || 'client_close')
      if (closedRoom?.controlledClientId && !roomManager.getActiveRoomForControlled(closedRoom.controlledClientId)) {
        const controlledPeer = peersByClientId.get(closedRoom.controlledClientId)
        if (controlledPeer) {
          controlledPeer.status = 'online'
          controlledPeer.controlledBy = ''
          controlledPeer.controlledByClientId = ''
        }
      }
      broadcastPeers()
    } else if (msg.type === WS_TYPES.SESSION_CONTROL_MODE && msg.sessionId) {
      roomManager.setControlMode(msg.sessionId, msg.mode || 'control')
    } else if (msg.type === WS_TYPES.SESSION_RESUME && msg.sessionId) {
      const resumable = roomManager.findResumableRoom(msg.sessionId, selfPeer.clientId)
      if (!resumable) {
        sendJson(ws, {
          type: WS_TYPES.SESSION_CLOSE,
          sessionId: msg.sessionId,
          reason: 'resume_expired',
          message: '会话已过期，请重新发起连接',
        })
        return
      }
      // Always resume towards the room counterpart; never let the client redirect it elsewhere.
      msg.toClientId =
        resumable.controllerClientId === selfPeer.clientId
          ? resumable.controlledClientId
          : resumable.controllerClientId
    }

    if (msg.type === WS_TYPES.RELAY_FRAME || msg.type === WS_TYPES.RELAY_MEDIA_PACKET) {
      relayStats.framesForwarded += 1
      relayStats.bytesForwarded +=
        typeof msg.dataUrl === 'string'
          ? msg.dataUrl.length
          : typeof msg.base64 === 'string'
            ? msg.base64.length
            : 0
    } else if (msg.type === WS_TYPES.RELAY_CHANNEL) {
      relayStats.channelMessagesForwarded += 1
    }

    if (msg.type === WS_TYPES.LOCAL_ACTION_RESPONSE && msg.requestId) {
      localActionApi.handleLocalActionResponse(msg)
      return
    }

    if (FORWARDABLE_WS_TYPES.has(msg.type)) {
      if (
        msg.sessionId &&
        roomManager.isRoomDisplaced(msg.sessionId) &&
        (msg.type === WS_TYPES.SESSION_CLOSE ||
          msg.type === 'webrtc:offer' ||
          msg.type === 'webrtc:answer' ||
          msg.type === 'webrtc:ice' ||
          msg.type === WS_TYPES.RELAY_CHANNEL ||
          msg.type === WS_TYPES.RELAY_FRAME ||
          msg.type === WS_TYPES.RELAY_MEDIA_PACKET)
      ) {
        return
      }
      const target = peersByClientId.get(msg.toClientId)
      if (target) {
        sendJson(
          target.ws,
          stampForwardedMessage(msg, {
            fromClientId: selfPeer.clientId,
            verifiedPublicKeyHex: selfPeer.verifiedPublicKeyHex || '',
          })
        )
      } else if (msg.type === 'channel:rpc' && msg.requestId) {
        sendJson(ws, buildRpcPeerOffline(msg))
      }
    }
  })

  ws.on('close', () => {
    // A socket that was replaced by a newer connection for the same clientId must not tear down that client's sessions.
    const ownsClientId = Boolean(currentClientId && peersByClientId.get(currentClientId)?.ws === ws)
    secondScreenHub.cleanupSocket(ws, ssState, ownsClientId ? currentClientId : null)
    if (currentClientId) {
      const leavingPeer = peersByClientId.get(currentClientId)
      if (leavingPeer && leavingPeer.ws !== ws) {
        return
      }
      const openRooms = roomManager.getOpenRoomsForPeer(currentClientId)
      peersByClientId.delete(currentClientId)
      if (!leavingPeer?.ephemeral) {
        broadcastPeers()
      }
      if (openRooms.length > 0) {
        for (const room of openRooms) {
          const survivorId =
            room.controllerClientId === currentClientId
              ? room.controlledClientId
              : room.controllerClientId
          const survivor = peersByClientId.get(survivorId)
          if (survivor && survivor.ws.readyState === survivor.ws.OPEN) {
            sendJson(survivor.ws, {
              type: WS_TYPES.SESSION_PEER_RECONNECTING,
              sessionId: room.sessionId,
              fromClientId: currentClientId,
              graceMs: RECONNECT_GRACE_MS,
              message:
                room.controllerClientId === currentClientId
                  ? '主控端网络波动，等待 12 秒内自动恢复...'
                  : '被控端网络波动，正在尝试无感重连...',
            })
          }
        }
        cancelPeerReconnectGrace(currentClientId)
        const timer = setTimeout(() => {
          peerReconnectGraceTimers.delete(currentClientId)
          if (peersByClientId.has(currentClientId)) return
          const affectedRooms = roomManager.cleanupPeerRooms(currentClientId)
          for (const room of affectedRooms) {
            const survivorId =
              room.controllerClientId === currentClientId
                ? room.controlledClientId
                : room.controllerClientId
            const survivor = peersByClientId.get(survivorId)
            if (survivor && survivor.ws.readyState === survivor.ws.OPEN) {
              sendJson(survivor.ws, {
                type: WS_TYPES.SESSION_CLOSE,
                sessionId: room.sessionId,
                fromClientId: currentClientId,
                reason: 'peer_disconnect',
                message:
                  room.controllerClientId === currentClientId
                    ? '主控端连接已意外断开'
                    : '被控端连接已意外断开',
              })
            }
            if (!roomManager.getActiveRoomForControlled(room.controlledClientId)) {
              const controlledPeer = peersByClientId.get(room.controlledClientId)
              if (controlledPeer) {
                controlledPeer.status = 'online'
                controlledPeer.controlledBy = ''
                controlledPeer.controlledByClientId = ''
              }
            }
          }
          if (affectedRooms.length > 0) {
            broadcastPeers()
          }
        }, RECONNECT_GRACE_MS)
        timer.unref?.()
        peerReconnectGraceTimers.set(currentClientId, timer)
      }
    }
  })
})

server.listen(PORT, HOST, () => {
  const ips = getLanIps()
  console.log(`[EasyRemote Signaling & Relay] listening on ws://localhost:${PORT}`)
  if (ips.length > 0) {
    console.log(
      `[EasyRemote Signaling & Relay] LAN endpoints: ${ips.map((ip) => `ws://${ip}:${PORT}`).join(', ')}`
    )
  }
  startDiscoveryBeacon({
    port: PORT,
    discoveryPort: DISCOVERY_PORT,
    authToken: AUTH_TOKEN,
    getLanIps,
    peersByClientId,
  })
})
