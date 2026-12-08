import { DurableObject } from 'cloudflare:workers'
import { getDefaultIceServers } from '../../../shared/endpoints.mjs'
import { withTurnTlsUrls } from '../../../shared/turnUrls.mjs'
import { API_PATHS, ERROR_CODES, WS_TYPES } from '../../../shared/protocol.mjs'
import { WS_AUTH_PROTOCOL, parseWsAuthProtocols } from '../../../shared/wsAuth.mjs'
import { maskPhone, parseAccountIdentifier } from '../../../shared/accountIdentity.mjs'
import { sanitizeWorkspaceId } from '../../../shared/tailscale.mjs'
import { SECOND_SCREEN_HTML, SECOND_SCREEN_SOFT_CRYPTO_JS, SECOND_SCREEN_TRUST_JS } from './secondScreenHtml'

const PBKDF2_ITERATIONS = 100_000

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

async function hashAccountPassword(password: string, saltHex?: string): Promise<string> {
  const saltBytes = saltHex
    ? fromHex(saltHex) || crypto.getRandomValues(new Uint8Array(16))
    : crypto.getRandomValues(new Uint8Array(16))
  const finalSaltHex = toHex(saltBytes)
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  )
  const hashHex = toHex(new Uint8Array(bits))
  return `pbkdf2_sha256$${finalSaltHex}$${hashHex}`
}

async function verifyAccountPassword(
  password: string,
  storedHash: string
): Promise<{ ok: boolean; needsRehash: boolean }> {
  const raw = String(storedHash || '')
  if (raw.startsWith('pbkdf2_sha256$')) {
    const parts = raw.split('$')
    if (parts.length !== 3) return { ok: false, needsRehash: false }
    const [, saltHex, expectedHex] = parts
    const expectedBytes = fromHex(expectedHex)
    if (!saltHex || !expectedBytes) return { ok: false, needsRehash: false }
    const candidate = await hashAccountPassword(password, saltHex)
    const candidateHex = candidate.split('$')[2] || ''
    const candidateBytes = fromHex(candidateHex)
    if (!candidateBytes) return { ok: false, needsRehash: false }
    return {
      ok: timingSafeEqualBytes(candidateBytes, expectedBytes),
      needsRehash: false,
    }
  }
  // Legacy plaintext compatibility: verify safely then migrate to PBKDF2-SHA256
  const enc = new TextEncoder()
  const ok = timingSafeEqualBytes(enc.encode(password), enc.encode(raw))
  return { ok, needsRehash: ok }
}

export interface Env {
  SIGNAL_HUB: DurableObjectNamespace<EasyRemoteSignalHub>
  EASYREMOTE_AUTH_TOKEN?: string
  EASYREMOTE_ACCOUNT_SECRET?: string
  EASYREMOTE_TURN_URL?: string
  EASYREMOTE_TURN_SECRET?: string
  /** TLS listening port of the same TURN server (coturn tls-listening-port, e.g. 5349 or 443). */
  EASYREMOTE_TURN_TLS_PORT?: string
  /** Host name on the TURN TLS certificate, when EASYREMOTE_TURN_URL uses a bare IP. */
  EASYREMOTE_TURN_TLS_HOST?: string
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64u: string): Uint8Array | null {
  try {
    const padLen = (4 - (b64u.length % 4)) % 4
    const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen)
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

interface PeerAttachment {
  clientId?: string
  codeId?: string
  name?: string
  os?: string
  runtime?: string
  ephemeral?: boolean
  accountId?: string
  allowSameAccountControl?: boolean
  assistCode?: string
  allowAssist?: boolean
  publicKeyHex?: string
  fingerprint?: string
  workspaceId?: string
  role: 'peer' | 'second_screen' | 'tunnel'
  secondScreenToken?: string
  receiverId?: string
  tunnelId?: string
  tunnelRole?: 'controller' | 'host'
}

function sanitizeDirectEndpoints(list: any): Record<string, any>[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: Record<string, any>[] = []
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

const TUNNEL_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/
const MAX_TUNNEL_EARLY_BYTES = 2 * 1024 * 1024

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Account-Token',
  }
}

export class EasyRemoteSignalHub extends DurableObject<Env> {
  private sessions = new Map<WebSocket, PeerAttachment>()
  private tunnelEarlyBuffers = new Map<string, ArrayBuffer[]>()
  private secondScreenSessions = new Map<
    string,
    { token: string; hostClientId: string; virtualDisplayId: number; width: number; height: number; fps: number }
  >()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS peers (
          client_id TEXT PRIMARY KEY,
          code_id TEXT NOT NULL,
          name TEXT NOT NULL,
          os TEXT NOT NULL,
          runtime TEXT NOT NULL,
          meta_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS accounts (
          account_id TEXT PRIMARY KEY,
          nickname TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS account_devices (
          account_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          meta_json TEXT NOT NULL,
          last_seen_at INTEGER NOT NULL,
          PRIMARY KEY (account_id, client_id)
        );
        CREATE TABLE IF NOT EXISTS device_preferences (
          device_key TEXT PRIMARY KEY,
          prefs_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        DELETE FROM accounts WHERE length(password_hash) < 4;
      `)
      try {
        this.ctx.storage.sql.exec("ALTER TABLE accounts ADD COLUMN email TEXT DEFAULT ''")
      } catch {}
      try {
        this.ctx.storage.sql.exec("ALTER TABLE accounts ADD COLUMN phone TEXT DEFAULT ''")
      } catch {}
      this.ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts(email);
        CREATE INDEX IF NOT EXISTS idx_accounts_phone ON accounts(phone);
      `)
    })
  }

  private async createTurnCredentials(user = 'easyremote'): Promise<{ urls: string[]; username: string; credential: string } | null> {
    const turnUrl = String(this.env.EASYREMOTE_TURN_URL || '').trim()
    const turnSecret = String(this.env.EASYREMOTE_TURN_SECRET || '').trim()
    if (!turnUrl || !turnSecret) return null
    const unixTimeStamp = Math.floor(Date.now() / 1000) + 86400
    const username = `${unixTimeStamp}:${user}`
    const enc = new TextEncoder()
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(turnSecret),
      { name: 'HMAC', hash: 'SHA-1' },
      false,
      ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(username))
    const bytes = new Uint8Array(sig)
    let bin = ''
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i])
    }
    return {
      // With a TLS port configured, also hand out turn:?transport=tcp and turns: so zero-UDP clients can relay.
      urls: withTurnTlsUrls(turnUrl, {
        tlsPort: this.env.EASYREMOTE_TURN_TLS_PORT,
        tlsHost: this.env.EASYREMOTE_TURN_TLS_HOST,
      }),
      username,
      credential: btoa(bin),
    }
  }

  private getOrCreateDoSigningSecret(): string {
    const existing = this.ctx.storage.sql
      .exec<{ prefs_json: string }>('SELECT prefs_json FROM device_preferences WHERE device_key = ?', '__system_account_secret')
      .toArray()[0]
    if (existing?.prefs_json) {
      try {
        const parsed = JSON.parse(existing.prefs_json)
        if (typeof parsed?.secret === 'string' && parsed.secret.length >= 32) {
          return parsed.secret
        }
      } catch {
        // regenerate below
      }
    }
    const rnd = crypto.getRandomValues(new Uint8Array(32))
    const secret = toHex(rnd)
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO device_preferences (device_key, prefs_json, updated_at) VALUES (?, ?, ?)',
      '__system_account_secret',
      JSON.stringify({ secret }),
      Date.now()
    )
    return secret
  }

  private async getAccountHmacKey(): Promise<CryptoKey> {
    const rawSecret =
      String(this.env.EASYREMOTE_ACCOUNT_SECRET || this.env.EASYREMOTE_AUTH_TOKEN || '').trim() ||
      this.getOrCreateDoSigningSecret()
    return crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(`easyremote-acc:${rawSecret}`),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    )
  }

  private async signAccountToken(accountId: string, nickname: string): Promise<string> {
    const exp = Date.now() + 30 * 24 * 3600 * 1000
    const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({ accountId, nickname, exp })))
    const key = await this.getAccountHmacKey()
    const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
    const sig = toBase64Url(new Uint8Array(sigBuf))
    return `${payload}.${sig}`
  }

  private async verifyAccountToken(
    rawToken: string
  ): Promise<{ accountId: string; nickname: string; exp?: number } | null> {
    const parts = String(rawToken || '').trim().split('.')
    if (parts.length !== 2) return null
    const [payload, sigB64] = parts
    const sigBytes = fromBase64Url(sigB64)
    if (!payload || !sigBytes) return null
    try {
      const key = await this.getAccountHmacKey()
      const expectedBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
      const expectedBytes = new Uint8Array(expectedBuf)
      if (!timingSafeEqualBytes(sigBytes, expectedBytes)) return null
      const payloadBytes = fromBase64Url(payload)
      if (!payloadBytes) return null
      const parsed = JSON.parse(new TextDecoder().decode(payloadBytes))
      if (!parsed?.accountId || (parsed.exp && parsed.exp < Date.now())) return null
      return parsed
    } catch {
      return null
    }
  }

  private extractAccountToken(req: Request, body: Record<string, any> = {}): string {
    const hdr = String(req.headers.get('X-Account-Token') || '').trim()
    if (hdr) return hdr
    const bTok = String(body?.accountToken || body?.token || '').trim()
    if (bTok) return bTok
    const auth = String(req.headers.get('Authorization') || '')
    if (/^Bearer\s+/i.test(auth)) {
      const candidate = auth.replace(/^Bearer\s+/i, '').trim()
      if (candidate.includes('.') && candidate !== String(this.env.EASYREMOTE_AUTH_TOKEN || '').trim()) {
        return candidate
      }
    }
    return ''
  }

  private getOfflineDevicesForAccount(accountId: string): Record<string, any>[] {
    if (!accountId) return []
    const peerRows = this.ctx.storage.sql
      .exec<{ meta_json: string }>('SELECT meta_json FROM peers')
      .toArray()
    const onlinePeers = peerRows.map((r) => JSON.parse(r.meta_json))
    const onlineIds = new Set(onlinePeers.map((p) => p.clientId))
    const onlineSameAccount = onlinePeers.filter((p) => p.accountId === accountId)
    const rawOffline = this.ctx.storage.sql
      .exec<{ client_id: string; meta_json: string }>(
        'SELECT client_id, meta_json FROM account_devices WHERE account_id = ? ORDER BY last_seen_at DESC',
        accountId
      )
      .toArray()
      .filter((r) => !onlineIds.has(r.client_id))
      .map((r) => JSON.parse(r.meta_json))
      .filter((dev) => !onlineSameAccount.some((p) => this.isSamePhysicalDevice(dev, p)))
    const offlineDevices: Record<string, any>[] = []
    for (const dev of rawOffline) {
      if (!offlineDevices.some((kept) => this.isSamePhysicalDevice(dev, kept))) {
        offlineDevices.push(dev)
      }
    }
    return offlineDevices
  }

  /**
   * Hub token from `Authorization: Bearer` (Node clients) or a Sec-WebSocket-Protocol entry (browser sockets, see
   * shared/wsAuth.mjs). Never from the URL: request lines land in proxy and server logs.
   */
  private checkAuth(req: Request): boolean {
    const token = this.env.EASYREMOTE_AUTH_TOKEN
    if (!token) return true
    const auth = req.headers.get('Authorization') || ''
    if (auth === `Bearer ${token}`) return true
    return parseWsAuthProtocols(req.headers.get('Sec-WebSocket-Protocol')).hubToken === token
  }

  /** 101 response; selects only the plain auth protocol when offered, never a credential-bearing entry. */
  private upgradeResponse(req: Request, client: WebSocket): Response {
    const offered = String(req.headers.get('Sec-WebSocket-Protocol') || '')
      .split(',')
      .some((p) => p.trim() === WS_AUTH_PROTOCOL)
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: offered ? { 'Sec-WebSocket-Protocol': WS_AUTH_PROTOCOL } : undefined,
    })
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() })
    }

    const url = new URL(request.url)

    if (url.pathname === '/second-screen' && request.method === 'GET') {
      return new Response(SECOND_SCREEN_HTML, {
        status: 200,
        headers: {
          ...corsHeaders(),
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'no-referrer',
        },
      })
    }

    if ((url.pathname === '/second-screen-trust.js' || url.pathname === '/second-screen-soft-crypto.js') && request.method === 'GET') {
      return new Response(url.pathname === '/second-screen-trust.js' ? SECOND_SCREEN_TRUST_JS : SECOND_SCREEN_SOFT_CRYPTO_JS, {
        status: 200,
        headers: { ...corsHeaders(), 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' },
      })
    }
    if (url.pathname === '/second-screen-manifest.json' && request.method === 'GET') {
      // Never echo credentials into the installable manifest (same as the Node hub).
      const startUrl = '/second-screen'
      return new Response(
        JSON.stringify({
          name: 'EasyRemote 无线副屏',
          short_name: 'EasyRemote 副屏',
          start_url: startUrl,
          scope: '/',
          display: 'standalone',
          orientation: 'any',
          background_color: '#050811',
          theme_color: '#050811',
        }),
        {
          status: 200,
          headers: {
            ...corsHeaders(),
            'Content-Type': 'application/manifest+json; charset=utf-8',
          },
        }
      )
    }

    if (url.pathname === '/second-screen-ws' && request.headers.get('Upgrade') === 'websocket') {
      const token = url.searchParams.get('ssToken') || ''
      if (!this.secondScreenSessions.has(token)) {
        return Response.json({ ok: false, error: 'Invalid second screen session' }, { status: 403 })
      }
      const [client, receiver] = Object.values(new WebSocketPair())
      const att: PeerAttachment = { role: 'second_screen', secondScreenToken: token }
      this.ctx.acceptWebSocket(receiver, ['second_screen'])
      receiver.serializeAttachment(att)
      this.sessions.set(receiver, att)
      return this.upgradeResponse(request, client)
    }

    if (!this.checkAuth(request)) {
      return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401, headers: corsHeaders() })
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      if (url.pathname === '/api/v1/tunnel-ws') {
        const tunnelId = url.searchParams.get('tunnelId') || ''
        const tunnelRole = url.searchParams.get('role') || ''
        if (!TUNNEL_ID_RE.test(tunnelId) || (tunnelRole !== 'controller' && tunnelRole !== 'host')) {
          return Response.json({ ok: false, error: 'Invalid tunnel params' }, { status: 400, headers: corsHeaders() })
        }
        const pair = new WebSocketPair()
        const [client, server] = Object.values(pair)
        for (const existingWs of this.ctx.getWebSockets(`tun:${tunnelId}`)) {
          const existingAtt =
            (existingWs.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(existingWs)
          if (existingAtt?.tunnelRole === tunnelRole) {
            try {
              existingWs.close(4009, 'Duplicate tunnel role')
            } catch {
              // ignore close error
            }
          }
        }
        const att: PeerAttachment = {
          role: 'tunnel',
          tunnelId,
          tunnelRole,
        }
        this.ctx.acceptWebSocket(server, [`tun:${tunnelId}`])
        server.serializeAttachment(att)
        this.sessions.set(server, att)
        const earlyKey = `${tunnelId}:${tunnelRole}`
        const earlyChunks = this.tunnelEarlyBuffers.get(earlyKey)
        if (earlyChunks && earlyChunks.length > 0) {
          this.tunnelEarlyBuffers.delete(earlyKey)
          for (const chunk of earlyChunks) {
            server.send(chunk)
          }
        }
        return this.upgradeResponse(request, client)
      }

      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      const att: PeerAttachment = { role: 'peer' }
      this.ctx.acceptWebSocket(server, ['peer'])
      server.serializeAttachment(att)
      this.sessions.set(server, att)
      server.send(
        JSON.stringify({
          type: 'welcome',
          edge: 'cloudflare-durable-object',
          serverTime: Date.now(),
          lanIps: [],
        })
      )
      return this.upgradeResponse(request, client)
    }

    if (url.pathname === '/health') {
      const wsList = this.ctx.getWebSockets('peer')
      return Response.json(
        {
          ok: true,
          service: 'easyremote-edge-relay',
          edition: 'community',
          authEnabled: false,
          edge: 'cloudflare-workers-do',
          version: '4.46.0',
          clients: wsList.length,
          secondScreenSessions: this.secondScreenSessions.size,
          turnEnabled: Boolean(this.env.EASYREMOTE_TURN_URL && this.env.EASYREMOTE_TURN_SECRET),
        },
        { headers: corsHeaders() }
      )
    }

    if (url.pathname.startsWith('/api/v1/auth/') || url.pathname.startsWith('/api/v1/account/')) {
      return Response.json(
        {
          ok: false,
          code: 'COMMUNITY_EDITION',
          message: '开源社区版边缘节点不包含账号登录体系，请直接使用设备码/验证码或 Token 连接',
        },
        { status: 501, headers: corsHeaders() }
      )
    }

    if (url.pathname === '/api/v1/device/list') {
      const rows = this.ctx.storage.sql
        .exec<{ meta_json: string }>('SELECT meta_json FROM peers ORDER BY updated_at DESC')
        .toArray()
      const devices = rows.map((r) => JSON.parse(r.meta_json))
      return Response.json({ ok: true, devices, serverTime: Date.now() }, { headers: corsHeaders() })
    }

    if (url.pathname === '/api/v1/second-screen/session' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>
      const token = `ss_${crypto.randomUUID()}`
      const entry = {
        token,
        hostClientId: String(body.hostClientId || ''),
        virtualDisplayId: Number(body.virtualDisplayId || 0),
        width: Number(body.width || 1920),
        height: Number(body.height || 1080),
        fps: Number(body.fps || 60),
      }
      this.secondScreenSessions.set(token, entry)
      return Response.json({ ok: true, session: entry }, { headers: corsHeaders() })
    }

    if (url.pathname === '/api/v1/second-screen/session' && request.method === 'DELETE') {
      const token = url.searchParams.get('token') || ''
      this.secondScreenSessions.delete(token)
      return Response.json({ ok: true }, { headers: corsHeaders() })
    }

    if (url.pathname === '/api/v1/device/preferences') {
      if (request.method === 'GET') {
        const deviceId = String(url.searchParams.get('deviceId') || '').trim()
        if (deviceId) {
          const row = this.ctx.storage.sql
            .exec<{ prefs_json: string }>('SELECT prefs_json FROM device_preferences WHERE device_key = ?', deviceId)
            .toArray()[0]
          return Response.json(
            { ok: true, preferences: row ? JSON.parse(row.prefs_json) : null },
            { headers: corsHeaders() }
          )
        }
        const rows = this.ctx.storage.sql
          .exec<{ device_key: string; prefs_json: string }>('SELECT device_key, prefs_json FROM device_preferences')
          .toArray()
        const allPrefs: Record<string, any> = {}
        for (const r of rows) allPrefs[r.device_key] = JSON.parse(r.prefs_json)
        return Response.json({ ok: true, preferences: allPrefs }, { headers: corsHeaders() })
      }
      if (request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as Record<string, any>
        const deviceKey = String(body.deviceId || body.codeId || '').replace(/\s+/g, '')
        if (!deviceKey) {
          return Response.json({ ok: false, error: 'missing_device_id' }, { status: 400, headers: corsHeaders() })
        }
        const existingRow = this.ctx.storage.sql
          .exec<{ prefs_json: string }>('SELECT prefs_json FROM device_preferences WHERE device_key = ?', deviceKey)
          .toArray()[0]
        const prev = existingRow ? JSON.parse(existingRow.prefs_json) : {}
        const merged = { ...prev, ...(body.preferences || body), updatedAt: Date.now() }
        this.ctx.storage.sql.exec(
          'INSERT OR REPLACE INTO device_preferences (device_key, prefs_json, updated_at) VALUES (?, ?, ?)',
          deviceKey,
          JSON.stringify(merged),
          Date.now()
        )
        return Response.json({ ok: true, preferences: merged }, { headers: corsHeaders() })
      }
    }

    if (url.pathname === API_PATHS.ICE_CREDENTIALS && request.method === 'GET') {
      const user = url.searchParams.get('user') || 'easyremote'
      const turn = await this.createTurnCredentials(user)
      const iceServers = getDefaultIceServers(turn, 6)
      return Response.json(
        { ok: true, iceServers, turnEnabled: Boolean(turn) },
        { headers: corsHeaders() }
      )
    }

    if (url.pathname === '/api/v1/device/wake_on_lan' && request.method === 'POST') {
      return Response.json(
        {
          ok: false,
          message: 'Cloudflare Workers 边缘节点不支持局域网 UDP 广播唤醒，请在局域网直连或由同局域网在线节点中继 WOL',
        },
        { headers: corsHeaders() }
      )
    }

    return Response.json({ error: 'Not found' }, { status: 404, headers: corsHeaders() })
  }

  private findPeerSocket(clientId: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets('peer')) {
      const att = (ws.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(ws)
      if (att?.clientId === clientId) return ws
    }
    return null
  }

  private isRealMac(mac: string): boolean {
    const normalized = String(mac || '').trim().toLowerCase()
    return Boolean(normalized && normalized !== '00:00:00:00:00:00' && normalized !== '00-00-00-00-00-00')
  }

  private isSamePhysicalDevice(a: Record<string, any> | null, b: Record<string, any> | null): boolean {
    if (!a || !b) return false
    if (this.isRealMac(a.macAddress) && this.isRealMac(b.macAddress)) {
      if (String(a.macAddress).trim().toLowerCase() === String(b.macAddress).trim().toLowerCase()) {
        return true
      }
    }
    const nameA = String(a.name || '').trim()
    const nameB = String(b.name || '').trim()
    const osA = String(a.os || '').trim().toLowerCase()
    const osB = String(b.os || '').trim().toLowerCase()
    return Boolean(nameA && nameB && osA && osB && nameA === nameB && osA === osB)
  }

  private broadcastPeers() {
    const rows = this.ctx.storage.sql
      .exec<{ meta_json: string }>('SELECT meta_json FROM peers ORDER BY updated_at DESC')
      .toArray()
    const peers = rows.map((r) => JSON.parse(r.meta_json))
    const onlineIds = new Set(peers.map((p) => p.clientId))
    for (const ws of this.ctx.getWebSockets('peer')) {
      try {
        const att = (ws.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(ws)
        let offlineDevices: Record<string, any>[] = []
        if (att?.accountId) {
          const onlineSameAccount = peers.filter((p) => p.accountId === att.accountId)
          const rawOffline = this.ctx.storage.sql
            .exec<{ client_id: string; meta_json: string; last_seen_at: number }>(
              'SELECT client_id, meta_json, last_seen_at FROM account_devices WHERE account_id = ? ORDER BY last_seen_at DESC',
              att.accountId
            )
            .toArray()
            .filter((r) => !onlineIds.has(r.client_id))
            .map((r) => JSON.parse(r.meta_json))
            .filter((dev) => !onlineSameAccount.some((p) => this.isSamePhysicalDevice(dev, p)))
          for (const dev of rawOffline) {
            if (!offlineDevices.some((kept) => this.isSamePhysicalDevice(dev, kept))) {
              offlineDevices.push(dev)
            }
          }
        }
        const visiblePeers =
          att?.workspaceId && !att?.accountId
            ? peers.filter((p) => p.workspaceId === att.workspaceId)
            : peers
        ws.send(JSON.stringify({ type: 'peers:list', peers: visiblePeers, offlineDevices }))
      } catch {
        // ignore stale socket
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const preAtt = (ws.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(ws)
    if (preAtt?.role === 'tunnel' && preAtt.tunnelId) {
      let peerWs: WebSocket | null = null
      for (const candidate of this.ctx.getWebSockets(`tun:${preAtt.tunnelId}`)) {
        if (candidate !== ws) {
          peerWs = candidate
          break
        }
      }
      if (peerWs) {
        peerWs.send(message)
      } else if (message instanceof ArrayBuffer) {
        const targetRole = preAtt.tunnelRole === 'controller' ? 'host' : 'controller'
        const earlyKey = `${preAtt.tunnelId}:${targetRole}`
        const q = this.tunnelEarlyBuffers.get(earlyKey) || []
        const used = q.reduce((sum, b) => sum + b.byteLength, 0)
        if (used + message.byteLength > MAX_TUNNEL_EARLY_BYTES) {
          ws.close(4008, 'Tunnel early buffer exceeded')
          return
        }
        q.push(message)
        this.tunnelEarlyBuffers.set(earlyKey, q)
      }
      return
    }
    if (typeof message !== 'string') return
    let msg: Record<string, any>
    try {
      msg = JSON.parse(message)
    } catch {
      return
    }

    if (msg?.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: msg.ts, serverTime: Date.now() }))
      return
    }

    if (!preAtt || !msg || typeof msg.type !== 'string') return
    if (preAtt.role === 'second_screen') {
      const token = preAtt.secondScreenToken
      const session = token && this.secondScreenSessions.get(token)
      if (!session || msg.token !== token) return
      const host = this.findPeerSocket(session.hostClientId)
      if (msg.type === 'second_screen:join') {
        if (!host) {
          ws.send(JSON.stringify({ type: 'second_screen:joined', ok: false, error: 'HOST_OFFLINE' }))
          return
        }
        if (!preAtt.receiverId) {
          preAtt.receiverId = crypto.randomUUID()
          ws.serializeAttachment(preAtt)
          host?.send(JSON.stringify({ type: 'second_screen:client_joined', token, receiverId: preAtt.receiverId }))
        }
        ws.send(JSON.stringify({ type: 'second_screen:joined', ok: true, session, receiverId: preAtt.receiverId }))
        return
      }
      if (!preAtt.receiverId) return
      const identity = { type: msg.type, token, receiverId: preAtt.receiverId }
      if (msg.type === 'second_screen:rtc' && msg.signal) {
        host?.send(JSON.stringify({ ...identity, signal: msg.signal }))
      } else if (msg.type === 'second_screen:rtc_active') {
        host?.send(JSON.stringify({ ...identity, active: Boolean(msg.active) }))
      } else if (msg.type === 'second_screen:resize') {
        host?.send(JSON.stringify({ ...identity, screen: msg.screen }))
      } else if (msg.type === 'second_screen:request_keyframe') {
        host?.send(JSON.stringify(identity))
      }
      return
    }
    if (preAtt.role !== 'peer') return
    if (msg.type.startsWith('second_screen:')) {
      const session = this.secondScreenSessions.get(msg.token)
      if (!preAtt.clientId || preAtt.clientId !== session?.hostClientId) return
      if (msg.type !== 'second_screen:frame' && msg.type !== 'second_screen:rtc') return
      for (const receiver of this.ctx.getWebSockets('second_screen')) {
        const target = receiver.deserializeAttachment() as PeerAttachment | null
        if (target?.role !== 'second_screen' || !target.receiverId || target.secondScreenToken !== msg.token) continue
        if (msg.receiverId && msg.receiverId !== target.receiverId) continue
        receiver.send(JSON.stringify(msg))
      }
      return
    }

    if (msg.type === 'register' && msg.clientId) {
      const claimedAccountId = String(msg.accountId || '').trim()
      const verifiedTok = await this.verifyAccountToken(String(msg.accountToken || ''))
      let verifiedAccountId = ''
      if (verifiedTok && (!claimedAccountId || claimedAccountId === verifiedTok.accountId)) {
        const accExists = this.ctx.storage.sql
          .exec<{ account_id: string }>('SELECT account_id FROM accounts WHERE account_id = ?', verifiedTok.accountId)
          .toArray()[0]
        if (accExists) {
          verifiedAccountId = verifiedTok.accountId
        }
      }
      const att: PeerAttachment = {
        role: 'peer',
        clientId: String(msg.clientId),
        codeId: String(msg.codeId || ''),
        name: String(msg.name || 'EasyRemote Edge Peer'),
        os: String(msg.os || 'macos'),
        runtime: String(msg.runtime || 'electron'),
        ephemeral: Boolean(msg.ephemeral),
        accountId: verifiedAccountId,
        allowSameAccountControl: msg.allowSameAccountControl !== false,
        assistCode: String(msg.assistCode || ''),
        allowAssist: Boolean(msg.allowAssist),
        publicKeyHex: String(msg.publicKeyHex || '').trim().toLowerCase(),
        fingerprint: String(msg.fingerprint || '').trim(),
        workspaceId: sanitizeWorkspaceId(String(msg.workspaceId || '')),
      }
      ws.serializeAttachment(att)
      this.sessions.set(ws, att)
      if (claimedAccountId && !verifiedAccountId) {
        ws.send(
          JSON.stringify({
            type: 'auth:required',
            code: 'INVALID_ACCOUNT_TOKEN',
            message: '账号登录凭证无效或已过期，请重新登录',
          })
        )
      }

      const peerRecord = {
        clientId: att.clientId,
        codeId: att.codeId,
        name: att.name,
        os: att.os,
        runtime: att.runtime,
        accountId: att.accountId,
        allowSameAccountControl: att.allowSameAccountControl,
        macAddress: String(msg.macAddress || ''),
        specs: msg.specs || {},
        monitors: msg.monitors || [],
        allowAssist: Boolean(msg.allowAssist),
        capabilities: msg.capabilities || {},
        abilityMap: msg.abilityMap || null,
        publicKeyHex: att.publicKeyHex || '',
        fingerprint: att.fingerprint || '',
        workspaceId: att.workspaceId || '',
        directEndpoints: sanitizeDirectEndpoints(msg.directEndpoints),
        status: 'online',
        ip: 'CF-Edge',
        connectedAt: Date.now(),
      }
      if (!att.ephemeral) {
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO peers (client_id, code_id, name, os, runtime, meta_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          att.clientId,
          att.codeId,
          att.name,
          att.os,
          att.runtime,
          JSON.stringify(peerRecord),
          Date.now()
        )
        if (att.accountId) {
          const existingAccountRows = this.ctx.storage.sql
            .exec<{ client_id: string; meta_json: string }>(
              'SELECT client_id, meta_json FROM account_devices WHERE account_id = ?',
              att.accountId
            )
            .toArray()
          for (const row of existingAccountRows) {
            if (row.client_id === att.clientId) continue
            try {
              const existingMeta = JSON.parse(row.meta_json)
              if (this.isSamePhysicalDevice(existingMeta, peerRecord)) {
                this.ctx.storage.sql.exec(
                  'DELETE FROM account_devices WHERE account_id = ? AND client_id = ?',
                  att.accountId,
                  row.client_id
                )
              }
            } catch {
              // ignore malformed historical row
            }
          }
          this.ctx.storage.sql.exec(
            `INSERT OR REPLACE INTO account_devices (account_id, client_id, meta_json, last_seen_at)
             VALUES (?, ?, ?, ?)`,
            att.accountId,
            att.clientId,
            JSON.stringify({ ...peerRecord, lastSeenAt: Date.now() }),
            Date.now()
          )
        }
      }
      ws.send(JSON.stringify({ type: 'registered', peer: peerRecord }))
      if (att.ephemeral) {
        const rows = this.ctx.storage.sql
          .exec<{ meta_json: string }>('SELECT meta_json FROM peers ORDER BY updated_at DESC')
          .toArray()
        const rawPeers = rows.map((r) => JSON.parse(r.meta_json))
        const peers =
          att.workspaceId && !att.accountId
            ? rawPeers.filter((p) => p.workspaceId === att.workspaceId)
            : rawPeers
        ws.send(JSON.stringify({ type: 'peers:list', peers, offlineDevices: [] }))
      } else {
        this.broadcastPeers()
      }
      return
    }

    const senderAtt = (ws.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(ws)
    const fromClientId = senderAtt?.clientId || ''

    if (msg.type === 'update_peer' && senderAtt && !senderAtt.ephemeral) {
      if (typeof msg.name === 'string') senderAtt.name = msg.name
      if (typeof msg.accountId === 'string') {
        const nextClaimed = msg.accountId.trim()
        if (!nextClaimed) {
          senderAtt.accountId = ''
        } else {
          const verifiedTok = await this.verifyAccountToken(String(msg.accountToken || ''))
          const accExists =
            verifiedTok && verifiedTok.accountId === nextClaimed
              ? this.ctx.storage.sql
                  .exec<{ account_id: string }>('SELECT account_id FROM accounts WHERE account_id = ?', verifiedTok.accountId)
                  .toArray()[0]
              : null
          if (accExists) {
            senderAtt.accountId = verifiedTok!.accountId
          } else {
            senderAtt.accountId = ''
            ws.send(
              JSON.stringify({
                type: 'auth:required',
                code: 'INVALID_ACCOUNT_TOKEN',
                message: '账号登录凭证无效或已过期，请重新登录',
              })
            )
          }
        }
      }
      if (typeof msg.allowSameAccountControl === 'boolean') {
        senderAtt.allowSameAccountControl = msg.allowSameAccountControl
      }
      if (typeof msg.allowAssist === 'boolean') senderAtt.allowAssist = msg.allowAssist
      if (typeof msg.assistCode === 'string') senderAtt.assistCode = msg.assistCode
      if (typeof msg.publicKeyHex === 'string' && msg.publicKeyHex.trim()) {
        senderAtt.publicKeyHex = msg.publicKeyHex.trim().toLowerCase()
      }
      if (typeof msg.fingerprint === 'string' && msg.fingerprint.trim()) {
        senderAtt.fingerprint = msg.fingerprint.trim()
      }
      if (typeof msg.workspaceId === 'string') {
        senderAtt.workspaceId = sanitizeWorkspaceId(msg.workspaceId)
      }
      ws.serializeAttachment(senderAtt)
      this.sessions.set(ws, senderAtt)

      const existingRow = this.ctx.storage.sql
        .exec<{ meta_json: string }>('SELECT meta_json FROM peers WHERE client_id = ?', senderAtt.clientId)
        .toArray()[0]
      if (existingRow) {
        const meta = JSON.parse(existingRow.meta_json)
        meta.name = senderAtt.name
        meta.accountId = senderAtt.accountId
        meta.allowSameAccountControl = senderAtt.allowSameAccountControl
        meta.allowAssist = senderAtt.allowAssist
        if (senderAtt.publicKeyHex) meta.publicKeyHex = senderAtt.publicKeyHex
        if (senderAtt.fingerprint) meta.fingerprint = senderAtt.fingerprint
        if (typeof msg.workspaceId === 'string') meta.workspaceId = senderAtt.workspaceId || ''
        if (Array.isArray(msg.directEndpoints)) meta.directEndpoints = sanitizeDirectEndpoints(msg.directEndpoints)
        if (typeof msg.macAddress === 'string') meta.macAddress = msg.macAddress
        if (typeof msg.status === 'string') meta.status = msg.status
        if (Array.isArray(msg.monitors)) meta.monitors = msg.monitors
        this.ctx.storage.sql.exec(
          'UPDATE peers SET name = ?, meta_json = ?, updated_at = ? WHERE client_id = ?',
          senderAtt.name,
          JSON.stringify(meta),
          Date.now(),
          senderAtt.clientId
        )
        if (senderAtt.accountId) {
          this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO account_devices (account_id, client_id, meta_json, last_seen_at) VALUES (?, ?, ?, ?)',
            senderAtt.accountId,
            senderAtt.clientId,
            JSON.stringify({ ...meta, lastSeenAt: Date.now() }),
            Date.now()
          )
        }
      }
      this.broadcastPeers()
      return
    }

    if (msg.type === 'session:request') {
      let targetWs: WebSocket | null = msg.targetClientId
        ? this.findPeerSocket(String(msg.targetClientId))
        : null
      if (!targetWs && msg.targetCodeId) {
        const cleanCode = String(msg.targetCodeId).replace(/\s+/g, '')
        for (const candidateWs of this.ctx.getWebSockets('peer')) {
          const att = (candidateWs.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(candidateWs)
          if (att?.codeId && att.codeId.replace(/\s+/g, '') === cleanCode) {
            targetWs = candidateWs
            break
          }
        }
      }
      if (!targetWs) {
        ws.send(
          JSON.stringify({
            type: 'session:error',
            sessionId: msg.sessionId,
            code: 'TARGET_OFFLINE',
            message: '目标设备未在线',
          })
        )
        return
      }
      const targetAtt = (targetWs.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(targetWs)
      const sameAccount = Boolean(
        senderAtt?.accountId && targetAtt?.accountId && senderAtt.accountId === targetAtt.accountId
      )
      const sameWorkspace = Boolean(
        senderAtt?.workspaceId && targetAtt?.workspaceId && senderAtt.workspaceId === targetAtt.workspaceId
      )
      if (sameAccount && targetAtt?.allowSameAccountControl === false) {
        ws.send(
          JSON.stringify({
            type: 'session:error',
            sessionId: msg.sessionId,
            code: 'SAME_ACCOUNT_CONTROL_DISABLED',
            message: '被控端已关闭「允许同账号免确认控制本设备」',
          })
        )
        return
      }
      const bypassCode = Boolean(
        msg.requireCode &&
          !msg.assistCode &&
          ((sameAccount && targetAtt?.allowSameAccountControl !== false) ||
            (sameWorkspace && msg.peerAuth?.publicKeyHex))
      )
      if (msg.requireCode && !bypassCode) {
        if (!targetAtt?.allowAssist) {
          ws.send(
            JSON.stringify({
              type: 'session:error',
              sessionId: msg.sessionId,
              code: 'ASSIST_DISABLED',
              message: '被控端未开启「允许他人远程协助」',
            })
          )
          return
        }
        if (
          targetAtt?.assistCode &&
          String(msg.assistCode || '').toUpperCase() !== targetAtt.assistCode.toUpperCase()
        ) {
          ws.send(
            JSON.stringify({
              type: 'session:error',
              sessionId: msg.sessionId,
              code: 'INVALID_CODE',
              message: '设备验证码错误，请核对后重试',
            })
          )
          return
        }
      }
      const matchedCode = Boolean(
        msg.requireCode &&
          !bypassCode &&
          targetAtt?.assistCode &&
          String(msg.assistCode || '').toUpperCase() === targetAtt.assistCode.toUpperCase()
      )
      const autoAccept = (sameAccount && targetAtt?.allowSameAccountControl !== false) || matchedCode
      const reason = sameAccount
        ? 'same_account'
        : matchedCode
          ? 'assist_code'
          : sameWorkspace
            ? 'workspace_ca'
            : 'confirmation'
      targetWs.send(
        JSON.stringify({
          type: 'session:incoming',
          sessionId: msg.sessionId,
          fromClientId,
          fromAccountId: senderAtt?.accountId || '',
          fromName: senderAtt?.name || 'Edge Peer',
          fromOs: senderAtt?.os || 'macos',
          fromPublicKeyHex: senderAtt?.publicKeyHex || msg.peerAuth?.publicKeyHex || '',
          fromFingerprint: senderAtt?.fingerprint || msg.peerAuth?.fingerprint || '',
          fromWorkspaceId: senderAtt?.workspaceId || '',
          sameWorkspace,
          peerAuth: msg.peerAuth || null,
          mode: msg.mode || 'control',
          sameAccount,
          autoAccept,
          reason,
        })
      )
      return
    }

    if (msg.toClientId) {
      const targetWs = this.findPeerSocket(String(msg.toClientId))
      if (targetWs) {
        targetWs.send(JSON.stringify({ ...msg, fromClientId }))
      } else if (msg.type === 'channel:rpc' && msg.requestId) {
        ws.send(
          JSON.stringify({
            type: 'channel:rpc_response',
            requestId: msg.requestId,
            fromClientId: msg.toClientId,
            ok: false,
            error: '对端设备已离线',
          })
        )
      }
    }
  }

  private cleanupTunnelSocket(ws: WebSocket, att: PeerAttachment | null) {
    if (att?.role === 'tunnel' && att.tunnelId) {
      this.tunnelEarlyBuffers.delete(`${att.tunnelId}:controller`)
      this.tunnelEarlyBuffers.delete(`${att.tunnelId}:host`)
      for (const peerWs of this.ctx.getWebSockets(`tun:${att.tunnelId}`)) {
        if (peerWs !== ws) {
          try {
            peerWs.close(1000, 'Peer closed')
          } catch {
            // ignore close error
          }
        }
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = (ws.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(ws)
    this.sessions.delete(ws)
    if (att?.role === 'tunnel') {
      this.cleanupTunnelSocket(ws, att)
      return
    }
    if (att?.role === 'peer' && att.clientId && !att.ephemeral) {
      this.ctx.storage.sql.exec('DELETE FROM peers WHERE client_id = ?', att.clientId)
      this.broadcastPeers()
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = (ws.deserializeAttachment() as PeerAttachment | null) || this.sessions.get(ws)
    this.sessions.delete(ws)
    if (att?.role === 'tunnel') {
      this.cleanupTunnelSocket(ws, att)
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() })
    }
    const url = new URL(request.url)
    if (url.pathname === '/second-screen' && request.method === 'GET') {
      return new Response(SECOND_SCREEN_HTML, {
        status: 200,
        headers: {
          ...corsHeaders(),
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'no-referrer',
        },
      })
    }
    if ((url.pathname === '/second-screen-trust.js' || url.pathname === '/second-screen-soft-crypto.js') && request.method === 'GET') {
      return new Response(url.pathname === '/second-screen-trust.js' ? SECOND_SCREEN_TRUST_JS : SECOND_SCREEN_SOFT_CRYPTO_JS, {
        status: 200,
        headers: { ...corsHeaders(), 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' },
      })
    }
    if (url.pathname === '/second-screen-manifest.json' && request.method === 'GET') {
      // Never echo credentials into the installable manifest (same as the Node hub).
      const startUrl = '/second-screen'
      return new Response(
        JSON.stringify({
          name: 'EasyRemote 无线副屏',
          short_name: 'EasyRemote 副屏',
          start_url: startUrl,
          scope: '/',
          display: 'standalone',
          orientation: 'any',
          background_color: '#050608',
          theme_color: '#050608',
        }),
        {
          status: 200,
          headers: {
            ...corsHeaders(),
            'Content-Type': 'application/manifest+json; charset=utf-8',
          },
        }
      )
    }
    const wsRoom = sanitizeWorkspaceId(url.searchParams.get('workspaceId') || '')
    const hubName = url.searchParams.get('hub') || (wsRoom ? `ws:${wsRoom}` : 'default')
    const stub = env.SIGNAL_HUB.getByName(hubName)
    return stub.fetch(request)
  },
}
