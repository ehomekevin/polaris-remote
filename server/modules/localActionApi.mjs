import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { API_PATHS, ERROR_CODES, WS_TYPES } from '../../shared/protocol.mjs'
import { DEFAULT_DISCOVERY_PORT, DEFAULT_SIGNALING_PORT } from '../../shared/endpoints.mjs'
import { safeTokenEquals } from './tokenUtils.mjs'

function ensureLocalActionToken() {
  const envTok = String(process.env.EASYREMOTE_LOCAL_ACTION_TOKEN || '').trim()
  if (envTok) return envTok
  const tokenPath = path.join(
    process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'),
    'local_action_token'
  )
  try {
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim()
      if (existing.length >= 16) return existing
    }
    const generated = crypto.randomBytes(24).toString('hex')
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 })
    fs.writeFileSync(tokenPath, generated + '\n', { encoding: 'utf8', mode: 0o600 })
    return generated
  } catch {
    return crypto.randomBytes(24).toString('hex')
  }
}

function isLoopbackRequest(req) {
  const raw = String(req.socket?.remoteAddress || '').trim()
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1'
}

/**
 * Provides loopback-only HTTP endpoints (/api/v1/local/*) for CLI/MCP plugins to dispatch Electron actions.
 */
export function createLocalActionApi({
  authToken = '',
  port,
  discoveryPort,
  getLanIps,
  peersByClientId,
  sanitizePeer,
  sendJson,
  sendHttpJson,
  readBodyJson,
  /** Hub-specific lookups (LocalLanHost injects its IPC self peer); default: this server's peer table. */
  findLocalUi = null,
  getPeer = null,
  listPeers = null,
}) {
  const localActionToken = ensureLocalActionToken()
  const pendingLocalActions = new Map()

  function checkLocalActionBearer(req, reqUrl) {
    const auth = String(req.headers.authorization || '')
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const candidate = bearer || String(reqUrl.searchParams.get('token') || '').trim()
    if (!candidate) return false
    if (safeTokenEquals(candidate, localActionToken)) return true
    if (authToken && safeTokenEquals(candidate, authToken)) return true
    return false
  }

  const lookupPeer = getPeer || ((clientId) => peersByClientId.get(clientId) || null)
  const allPeers = listPeers || (() => Array.from(peersByClientId.values()))

  /** Hub-side facts about the target, or nothing when the hub does not know it (the app resolves it itself). */
  function describeTarget(peer) {
    return peer && !peer.unresolved ? sanitizePeer(peer) : undefined
  }

  function findLocalElectronPeer() {
    if (findLocalUi) return findLocalUi()
    const lanSet = new Set(getLanIps())
    const candidates = Array.from(peersByClientId.values()).filter(
      (p) => !p.ephemeral && p.runtime === 'electron' && p.ws?.readyState === p.ws?.OPEN
    )
    return (
      candidates.find((p) => {
        const ip = String(p.ip || '').trim()
        return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost' || lanSet.has(ip)
      }) || null
    )
  }

  function dispatchLocalActionToElectron(action, payload, timeoutMs = 8000) {
    const target = findLocalElectronPeer()
    if (!target) {
      return Promise.resolve({
        ok: false,
        status: 503,
        code: 'LOCAL_ELECTRON_OFFLINE',
        error: '本机 EasyRemote Electron 客户端未连接到当前信令服务',
      })
    }
    const requestId = `la_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingLocalActions.delete(requestId)
        resolve({
          ok: false,
          status: 504,
          code: 'LOCAL_ACTION_TIMEOUT',
          error: '等待本机 EasyRemote Electron 执行动作超时',
        })
      }, timeoutMs)
      pendingLocalActions.set(requestId, { resolve, timer })
      sendJson(target.ws, {
        type: WS_TYPES.LOCAL_ACTION,
        requestId,
        action,
        payload,
      })
    })
  }

  function isSelfLoopPortRequest(remoteHost, remotePort) {
    const p = Number(remotePort)
    if (!Number.isFinite(p) || p <= 0) return false
    const h = String(remoteHost || '127.0.0.1').trim().toLowerCase()
    const isLoop =
      h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0' || getLanIps().includes(h)
    if (!isLoop) return false
    return p === DEFAULT_SIGNALING_PORT || p === DEFAULT_DISCOVERY_PORT || p === port || p === discoveryPort
  }

  function handleLocalActionResponse(msg) {
    const pending = pendingLocalActions.get(msg.requestId)
    if (!pending) return false
    clearTimeout(pending.timer)
    pendingLocalActions.delete(msg.requestId)
    if (msg.ok) {
      pending.resolve({ ok: true, ...(msg.data || {}) })
    } else {
      pending.resolve({
        ok: false,
        status: 400,
        code: msg.code || ERROR_CODES.LOCAL_ACTION_FAILED,
        error: msg.error || '本机执行本地动作失败',
      })
    }
    return true
  }

  async function handleLocalActionHttpRoutes(req, res, pathname, reqUrl) {
    if (!pathname.startsWith('/api/v1/local/')) return false

    if (!isLoopbackRequest(req) || req.headers.origin) {
      sendHttpJson(res, 403, {
        ok: false,
        code: 'LOOPBACK_ONLY',
        error: '本地动作接口仅允许 127.0.0.1 / ::1 环回访问',
      })
      return true
    }
    if (!checkLocalActionBearer(req, reqUrl)) {
      sendHttpJson(res, 401, {
        ok: false,
        code: ERROR_CODES.UNAUTHORIZED,
        error: '缺少或无效的本地动作 Bearer Token',
      })
      return true
    }

    if (pathname === API_PATHS.LOCAL_DEVICES && req.method === 'GET') {
      const devices = allPeers()
        .filter((p) => !p.ephemeral)
        .map(sanitizePeer)
      sendHttpJson(res, 200, {
        ok: true,
        localElectronConnected: Boolean(findLocalElectronPeer()),
        devices,
        serverTime: Date.now(),
      })
      return true
    }

    if (pathname === API_PATHS.LOCAL_OPEN_WINDOW && req.method === 'POST') {
      const body = await readBodyJson(req)
      const kind = String(body.kind || '').trim()
      const clientId = String(body.clientId || '').trim()
      if (!['desktop', 'chrome', 'terminal'].includes(kind)) {
        sendHttpJson(res, 400, {
          ok: false,
          code: 'INVALID_KIND',
          error: 'kind 必须为 desktop | chrome | terminal',
        })
        return true
      }
      if (!clientId) {
        sendHttpJson(res, 400, {
          ok: false,
          code: 'MISSING_CLIENT_ID',
          error: '缺少目标设备 clientId',
        })
        return true
      }
      const targetPeer = lookupPeer(clientId)
      if (!targetPeer || targetPeer.ephemeral) {
        sendHttpJson(res, 404, {
          ok: false,
          code: ERROR_CODES.TARGET_OFFLINE,
          error: '目标设备当前不在线',
        })
        return true
      }
      const resAction = await dispatchLocalActionToElectron('open_window', {
        kind,
        clientId,
        device: describeTarget(targetPeer),
      })
      sendHttpJson(res, resAction.ok ? 200 : resAction.status || 500, resAction)
      return true
    }

    if (pathname === API_PATHS.LOCAL_TUNNEL && req.method === 'POST') {
      const body = await readBodyJson(req)
      const clientId = String(body.clientId || '').trim()
      const remotePort = Number(body.remotePort)
      const localPort =
        body.localPort !== undefined && body.localPort !== null ? Number(body.localPort) : undefined
      const remoteHost = String(body.remoteHost || '127.0.0.1').trim() || '127.0.0.1'
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!clientId) {
        sendHttpJson(res, 400, {
          ok: false,
          code: 'MISSING_CLIENT_ID',
          error: '缺少目标设备 clientId',
        })
        return true
      }
      if (!Number.isFinite(remotePort) || remotePort < 1 || remotePort > 65535) {
        sendHttpJson(res, 400, {
          ok: false,
          code: 'INVALID_PORT',
          error: 'remotePort 必须在 1..65535 之间',
        })
        return true
      }
      if (isSelfLoopPortRequest(remoteHost, remotePort)) {
        sendHttpJson(res, 400, {
          ok: false,
          code: ERROR_CODES.PORT_SELF_LOOP,
          error: '禁止映射 EasyRemote 信令或发现自身端口（自环保护）',
        })
        return true
      }
      const targetPeer = lookupPeer(clientId)
      if (!targetPeer || targetPeer.ephemeral) {
        sendHttpJson(res, 404, {
          ok: false,
          code: ERROR_CODES.TARGET_OFFLINE,
          error: '目标设备当前不在线',
        })
        return true
      }
      const resAction = await dispatchLocalActionToElectron('create_tunnel', {
        clientId,
        remotePort,
        localPort,
        remoteHost,
        name,
        device: describeTarget(targetPeer),
      })
      sendHttpJson(res, resAction.ok ? 200 : resAction.status || 500, resAction)
      return true
    }

    sendHttpJson(res, 404, { ok: false, error: 'Local action endpoint not found' })
    return true
  }

  /** Fails every waiting action at once (the local app went away), instead of letting each time out. */
  function failPendingLocalActions(code = 'LOCAL_ELECTRON_OFFLINE') {
    for (const [requestId, pending] of pendingLocalActions) {
      clearTimeout(pending.timer)
      pendingLocalActions.delete(requestId)
      pending.resolve({ ok: false, status: 503, code, error: '本机 EasyRemote 界面已断开' })
    }
  }

  return {
    handleLocalActionResponse,
    handleLocalActionHttpRoutes,
    failPendingLocalActions,
  }
}
