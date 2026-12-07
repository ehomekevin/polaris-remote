import { DeviceOS, DeviceSpecs, MonitorInfo, PeerCapabilities } from '../types/remote'
import { DEFAULT_LOCAL_HTTP_URL } from '../../shared/endpoints.mjs'
import { buildWsAuthProtocols } from '../../shared/wsAuth.mjs'
import { signalSeal } from '../../shared/signalSeal.mjs'

export interface RemotePeerSummary {
  clientId: string
  codeId: string
  name: string
  os: DeviceOS
  runtime: 'electron' | 'web'
  accountId?: string
  allowSameAccountControl?: boolean
  controlledBy?: string
  controlledByClientId?: string
  /** ms epoch the current controller was accepted (LAN hubs send it). */
  controlledSince?: number
  macAddress?: string
  lastSeenAt?: number
  specs: Partial<DeviceSpecs>
  monitors: MonitorInfo[]
  allowAssist: boolean
  capabilities: Partial<PeerCapabilities>
  publicKeyHex?: string
  /** Device key the hub verified via register:auth (empty when the peer did not prove key possession). */
  verifiedPublicKeyHex?: string
  fingerprint?: string
  workspaceId?: string
  directEndpoints?: Array<{
    kind: string
    label?: string
    host: string
    port: number
    wsUrl: string
    dnsName?: string
    meshProvider?: string
  }>
  status: 'online' | 'controlled'
  ip: string
  connectedAt: number
}

export interface RegisterPayload {
  clientId: string
  codeId: string
  name: string
  os: DeviceOS
  runtime: 'electron' | 'web'
  ephemeral?: boolean
  accountId?: string
  accountToken?: string
  allowSameAccountControl?: boolean
  macAddress?: string
  specs: DeviceSpecs
  monitors: MonitorInfo[]
  allowAssist: boolean
  assistCode: string
  capabilities: PeerCapabilities
  abilityMap?: Record<string, any>
  publicKeyHex?: string
  fingerprint?: string
  workspaceId?: string
  directEndpoints?: Array<{
    kind: string
    label?: string
    host: string
    port: number
    wsUrl: string
    dnsName?: string
    meshProvider?: string
  }>
  /** Public keys of trusted peers; on a scoped hub two devices that list each other see each other. */
  watchKeys?: string[]
}

/** Result of a device-code lookup on the hub (peer:resolve). */
export interface PeerResolveResult {
  ok: boolean
  peer?: Partial<RemotePeerSummary> & { clientId: string }
  code?: string
  message?: string
}

type SignalMessage = Record<string, any>
type Listener = (msg: SignalMessage) => void

/** Reconnect steps (ms) for ordinary drops. Jittered ±20%, capped at 15 s. */
export const RECONNECT_BACKOFF_STEPS_MS = [500, 1000, 2000, 4000, 8000, 15000]
/** Reconnect steps (ms) after the hub refused our credentials (4001): a login is needed, so retry slowly. */
export const AUTH_REJECTED_BACKOFF_STEPS_MS = [15000, 30000, 60000]
const RECONNECT_MAX_DELAY_MS = 15000
const AUTH_REJECTED_MAX_DELAY_MS = 60000

/** Why the hub last refused this client: it sent no credentials at all, or the ones it sent were rejected. */
export type SignalingAuthRejection = 'missing_credentials' | 'invalid_credentials'

/**
 * What to do after the socket closed. A hub checks credentials only after the 101 handshake and then closes with
 * 4001, so `onopen` firing says nothing about being accepted.
 * - `legacy-query-retry`: header credentials were refused; an older hub may read them only from the URL query.
 * - `auth-rejected`: refused for good (no credentials, or both forms failed); back off slowly until a login.
 * - `reconnect`: any other drop; ordinary backoff.
 */
export function classifySignalingClose(input: {
  code?: number
  usedCredentials: boolean
  legacyQueryAuth: boolean
}): 'legacy-query-retry' | 'auth-rejected' | 'reconnect' {
  if (input.code !== 4001) return 'reconnect'
  if (input.usedCredentials && !input.legacyQueryAuth) return 'legacy-query-retry'
  return 'auth-rejected'
}

/** Delay before reconnect attempt `attempts` (0-based). `random` in [0, 1) drives the ±20% jitter. */
export function computeReconnectDelayMs(attempts: number, opts: { authRejected?: boolean; random?: number } = {}): number {
  const steps = opts.authRejected ? AUTH_REJECTED_BACKOFF_STEPS_MS : RECONNECT_BACKOFF_STEPS_MS
  const idx = Math.max(0, Math.min(Math.floor(Number(attempts) || 0), steps.length - 1))
  const r = typeof opts.random === 'number' ? opts.random : Math.random()
  const jittered = Math.round(steps[idx] * (0.8 + r * 0.4))
  const cap = opts.authRejected ? AUTH_REJECTED_MAX_DELAY_MS : RECONNECT_MAX_DELAY_MS
  return Math.max(250, Math.min(cap, jittered))
}

/** Hub messages that prove it accepted this connection, so the reconnect backoff may start over. */
export function isHubAcceptanceMessage(type: unknown): boolean {
  return type === 'welcome' || type === 'registered'
}

/** Must match shared/hubAuth.mjs REGISTER_AUTH_AUDIENCE (kept literal to avoid bundling node:crypto). */
const REGISTER_AUTH_AUDIENCE = 'polaris-hub-register-v1'

export class SignalingClient {
  private ws: WebSocket | null = null
  private url: string
  private registerPayload: RegisterPayload | null = null
  /**
   * Which local secrets this hub may receive. Only the user's authority hub (cloud / self-hosted) gets the account
   * token; only authority hubs and this device's own LAN hub get the assist code. Peer hubs (another device's
   * LocalLanHost, direct-connect targets) get neither. Default: send nothing secret.
   */
  private credentialPolicy: { accountToken: boolean; assistCode: boolean } = { accountToken: false, assistCode: false }
  private listeners = new Set<Listener>()
  private statusListeners = new Set<(connected: boolean, rttMs: number, lanIps: string[]) => void>()
  private authRejectionListeners = new Set<(rejection: SignalingAuthRejection | null) => void>()
  private pendingRpc = new Map<
    string,
    { resolve: (data: any) => void; reject: (err: Error) => void; timer: number }
  >()
  private pendingResolve = new Map<string, { resolve: (r: PeerResolveResult) => void; timer: number }>()
  /** Features the hub advertised in `welcome` (peerScope, peerResolve, deviceCert). Empty for older hubs. */
  public hubCapabilities: Record<string, number> = {}
  private reconnectTimer: number | null = null
  private pingTimer: number | null = null
  private pongTimeoutTimer: number | null = null
  private lastPongAt = 0
  private lastPingSentAt = 0
  private probeGraceUntil = 0
  private reconnectAttempts = 0
  private onlineHandler: (() => void) | null = null
  private disposed = false
  private authToken = ''
  private accountToken = ''
  // Set after a hub that predates header auth refused us (4001): retry once with the deprecated URL-query form.
  // Only reachable for the authority hub, since other hubs never get credentials. Reset whenever the URL changes.
  private legacyQueryAuth = false
  private lowPowerMode = false
  private hubNonce = ''
  private registerAuthSentFor = ''
  /** Device key this hub connection has verified for our clientId (set after register:auth_result ok). */
  public verifiedPublicKeyHex = ''
  /** Set when the hub closed us with 4001; cleared once a hub accepts us or the URL / credentials change. */
  public authRejected: SignalingAuthRejection | null = null
  public connected = false
  public rttMs = 0
  public lanIps: string[] = []

  private static readonly PING_INTERVAL_MS = 5000
  private static readonly LOW_POWER_PING_INTERVAL_MS = 20000
  private static readonly PONG_TIMEOUT_MS = 12000
  private static readonly LOW_POWER_PONG_TIMEOUT_MS = 45000

  constructor(url: string, authToken = '', accountToken = '') {
    this.url = url
    this.authToken = authToken
    this.accountToken = accountToken
  }

  getUrl(): string {
    return this.url
  }

  getAuthToken(): string {
    return this.authToken
  }

  getAccountToken(): string {
    return this.accountToken
  }

  getBufferedAmount(): number {
    return this.ws && this.ws.readyState === WebSocket.OPEN ? this.ws.bufferedAmount : Number.MAX_SAFE_INTEGER
  }

  getHttpBaseUrl(): string {
    try {
      const u = new URL(this.url)
      u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
      u.pathname = ''
      u.search = ''
      return u.toString().replace(/\/$/, '')
    } catch {
      return DEFAULT_LOCAL_HTTP_URL
    }
  }

  setUrl(url: string, authToken?: string, accountToken?: string, autoConnect = true) {
    const nextTok = authToken !== undefined ? authToken : this.authToken
    const nextAccTok = accountToken !== undefined ? accountToken : this.accountToken
    const unchanged = this.url === url && this.authToken === nextTok && this.accountToken === nextAccTok
    if (unchanged && (!autoConnect || this.connected || (this.ws && this.ws.readyState === WebSocket.CONNECTING))) {
      return
    }
    if (this.url !== url) this.legacyQueryAuth = false
    if (!unchanged) {
      // New target or new credentials: try right away and with the ordinary backoff.
      this.reconnectAttempts = 0
      this.setAuthRejected(null)
    }
    this.url = url
    this.authToken = nextTok
    this.accountToken = nextAccTok
    this.disconnect()
    if (autoConnect) {
      this.disposed = false
      this.connect()
    }
  }

  setCredentialPolicy(policy: { accountToken: boolean; assistCode: boolean }) {
    const next = { accountToken: Boolean(policy.accountToken), assistCode: Boolean(policy.assistCode) }
    const changed =
      next.accountToken !== this.credentialPolicy.accountToken || next.assistCode !== this.credentialPolicy.assistCode
    this.credentialPolicy = next
    if (changed && this.connected && this.registerPayload) {
      this.send({ type: 'register', ...this.buildRegisterMessagePayload() })
    }
  }

  /** Register payload with secrets the current hub is not allowed to see removed. */
  private buildRegisterMessagePayload(): RegisterPayload {
    const payload = { ...(this.registerPayload as RegisterPayload) }
    if (!this.credentialPolicy.accountToken) delete (payload as any).accountToken
    if (!this.credentialPolicy.assistCode) delete (payload as any).assistCode
    // The trust graph only helps the authority hub scope its peer list; peer hubs need not learn it.
    if (!this.credentialPolicy.accountToken) delete (payload as any).watchKeys
    return payload
  }

  setRegisterPayload(payload: RegisterPayload) {
    this.registerPayload = payload
    if (this.connected) {
      this.send({ type: 'register', ...this.buildRegisterMessagePayload() })
      void this.maybeSendRegisterAuth()
    }
  }

  /**
   * Proves possession of the local Ed25519 device key to the hub (nonce-bound), so the hub can protect our
   * clientId from takeover and stamp our verified key on relayed messages. No-op without a device key (web).
   */
  private async maybeSendRegisterAuth() {
    const ws = this.ws
    const nonce = this.hubNonce
    const clientId = this.registerPayload?.clientId || ''
    if (!ws || !nonce || !clientId || this.registerAuthSentFor === clientId) return
    const bridge = typeof window !== 'undefined' ? window.easyRemoteNative : undefined
    if (!bridge?.peerSignChallenge) return
    this.registerAuthSentFor = clientId
    try {
      const signed = await bridge.peerSignChallenge({
        sessionId: `register:${nonce}`,
        fromClientId: clientId,
        targetClientId: REGISTER_AUTH_AUDIENCE,
      })
      if (this.ws !== ws || this.hubNonce !== nonce || ws.readyState !== WebSocket.OPEN) return
      if (!signed?.ok || !signed.signatureHex || !signed.publicKeyHex) return
      ws.send(
        JSON.stringify({
          type: 'register:auth',
          clientId,
          registerAuth: {
            publicKeyHex: signed.publicKeyHex,
            signatureHex: signed.signatureHex,
            timestampMs: signed.timestampMs,
          },
        })
      )
    } catch {
      if (this.registerAuthSentFor === clientId) this.registerAuthSentFor = ''
    }
  }

  /**
   * Every incoming message, from the hub socket or (IpcHubClient) the LAN hub over IPC. Y1 L3b: messages from a peer
   * with a bound session are opened (or dropped) in arrival order before anything else sees them.
   */
  protected dispatchIncoming(msg: SignalMessage) {
    signalSeal.receive(msg, (m) => this.deliverIncoming(m))
  }

  /** Resolves pending RPCs, else fans the message out to listeners. */
  private deliverIncoming(msg: SignalMessage) {
    if (msg.type === 'peer:resolved' && msg.requestId) {
      const pending = this.pendingResolve.get(msg.requestId)
      if (pending) {
        window.clearTimeout(pending.timer)
        this.pendingResolve.delete(msg.requestId)
        pending.resolve({ ok: Boolean(msg.ok), peer: msg.peer, code: msg.code, message: msg.message })
      }
      return
    }
    if (msg.type === 'channel:rpc_response' && msg.requestId) {
      const pending = this.pendingRpc.get(msg.requestId)
      if (pending) {
        window.clearTimeout(pending.timer)
        this.pendingRpc.delete(msg.requestId)
        if (msg.ok) pending.resolve(msg.data)
        else pending.reject(new Error(msg.error || 'RPC failed'))
      }
      return
    }
    for (const fn of this.listeners) {
      fn(msg)
    }
  }

  /** The register payload as last set (IpcHubClient sends it over IPC unfiltered: it never leaves this device). */
  protected getRegisterPayload(): RegisterPayload | null {
    return this.registerPayload
  }

  onMessage(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  onStatusChange(fn: (connected: boolean, rttMs: number, lanIps: string[]) => void): () => void {
    this.statusListeners.add(fn)
    return () => this.statusListeners.delete(fn)
  }

  /** Fires when the hub refuses our credentials (4001) and again with null once that clears. */
  onAuthRejected(fn: (rejection: SignalingAuthRejection | null) => void): () => void {
    this.authRejectionListeners.add(fn)
    return () => this.authRejectionListeners.delete(fn)
  }

  private setAuthRejected(next: SignalingAuthRejection | null) {
    if (this.authRejected === next) return
    this.authRejected = next
    for (const fn of this.authRejectionListeners) {
      try {
        fn(next)
      } catch {
        // a listener's error must not break the socket lifecycle
      }
    }
  }

  protected emitStatus() {
    for (const fn of this.statusListeners) {
      fn(this.connected, this.rttMs, this.lanIps)
    }
  }

  private ensureOnlineListener() {
    if (this.onlineHandler || typeof window === 'undefined' || !window.addEventListener) return
    this.onlineHandler = () => {
      if (this.disposed) return
      // Coming back online does not fix refused credentials; keep the slow schedule.
      if (this.authRejected) return
      this.reconnectAttempts = 0
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      this.connect()
    }
    window.addEventListener('online', this.onlineHandler)
  }

  private removeOnlineListener() {
    if (this.onlineHandler && typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('online', this.onlineHandler)
      this.onlineHandler = null
    }
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer !== null) return
    const delayMs = computeReconnectDelayMs(this.reconnectAttempts, { authRejected: this.authRejected !== null })
    this.reconnectAttempts += 1
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delayMs)
  }

  connect() {
    if (this.disposed) return
    this.ensureOnlineListener()
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    try {
      let targetUrl = this.url
      let protocols: string[] = []
      if (this.legacyQueryAuth) {
        try {
          const parsed = new URL(this.url)
          if (this.authToken) parsed.searchParams.set('token', this.authToken)
          if (this.accountToken) parsed.searchParams.set('accountToken', this.accountToken)
          targetUrl = parsed.toString()
        } catch {
          // keep original url
        }
      } else {
        protocols = buildWsAuthProtocols({ hubToken: this.authToken, accountToken: this.accountToken })
      }
      const ws = protocols.length > 0 ? new WebSocket(targetUrl, protocols) : new WebSocket(targetUrl)
      this.ws = ws

      ws.onopen = () => {
        if (this.ws !== ws) return
        this.connected = true
        // Do not reset the backoff here: a hub accepts the upgrade first and only then closes with 4001.
        const now = Date.now()
        this.lastPongAt = now
        this.lastPingSentAt = now
        this.probeGraceUntil = 0
        if (this.registerPayload) {
          this.send({ type: 'register', ...this.buildRegisterMessagePayload() })
        }
        this.emitStatus()
        this.startPing()
      }

      ws.onmessage = (ev) => {
        let msg: SignalMessage
        try {
          msg = JSON.parse(String(ev.data))
        } catch {
          return
        }

        // Refresh liveness on every valid incoming packet so App Nap / busy loops don't false-timeout
        this.lastPongAt = Date.now()
        this.probeGraceUntil = 0
        this.resetPongWatchdog()

        if (isHubAcceptanceMessage(msg.type)) {
          this.reconnectAttempts = 0
          this.setAuthRejected(null)
        }

        if (msg.type === 'welcome') {
          this.lanIps = Array.isArray(msg.lanIps) ? msg.lanIps : []
          this.hubNonce = typeof msg.registerNonce === 'string' ? msg.registerNonce : ''
          this.hubCapabilities = msg.capabilities && typeof msg.capabilities === 'object' ? msg.capabilities : {}
          this.registerAuthSentFor = ''
          this.verifiedPublicKeyHex = ''
          this.emitStatus()
          void this.maybeSendRegisterAuth()
          return
        }

        if (msg.type === 'register:pending') {
          void this.maybeSendRegisterAuth()
        } else if (msg.type === 'register:auth_result') {
          this.verifiedPublicKeyHex = msg.ok && typeof msg.verifiedPublicKeyHex === 'string' ? msg.verifiedPublicKeyHex : ''
        }

        if (msg.type === 'pong' && typeof msg.ts === 'number') {
          this.lastPongAt = Date.now()
          this.rttMs = Math.max(1, this.lastPongAt - msg.ts)
          this.resetPongWatchdog()
          this.emitStatus()
          return
        }

        this.dispatchIncoming(msg)
      }

      ws.onclose = (ev?: CloseEvent) => {
        if (this.ws && this.ws !== ws) return
        const usedCredentials = protocols.length > 0 || (this.legacyQueryAuth && Boolean(this.authToken || this.accountToken))
        const action = classifySignalingClose({ code: ev?.code, usedCredentials, legacyQueryAuth: this.legacyQueryAuth })
        if (action === 'legacy-query-retry') {
          // An older hub only reads credentials from the URL query.
          console.warn('[SignalingClient] hub rejected header auth; retrying once with legacy URL credentials')
          this.legacyQueryAuth = true
          this.reconnectAttempts = 0
        } else if (action === 'auth-rejected') {
          if (!this.authRejected) {
            console.warn(
              usedCredentials
                ? '[SignalingClient] hub rejected our credentials (4001); retrying slowly until they change'
                : '[SignalingClient] hub requires a login (4001, no credentials sent); retrying slowly until signed in'
            )
            this.reconnectAttempts = 0
          }
          this.setAuthRejected(usedCredentials ? 'invalid_credentials' : 'missing_credentials')
        }
        this.ws = null
        this.connected = false
        this.hubNonce = ''
        this.registerAuthSentFor = ''
        this.verifiedPublicKeyHex = ''
        this.stopPing()
        this.emitStatus()
        this.scheduleReconnect()
      }

      ws.onerror = () => {
        // close event will handle reconnect
      }
    } catch {
      this.connected = false
      this.emitStatus()
      this.scheduleReconnect()
    }
  }

  private getPingIntervalMs(): number {
    return this.lowPowerMode
      ? SignalingClient.LOW_POWER_PING_INTERVAL_MS
      : SignalingClient.PING_INTERVAL_MS
  }

  private getPongTimeoutMs(): number {
    return this.lowPowerMode
      ? SignalingClient.LOW_POWER_PONG_TIMEOUT_MS
      : SignalingClient.PONG_TIMEOUT_MS
  }

  setLowPowerMode(enabled: boolean) {
    const next = Boolean(enabled)
    if (this.lowPowerMode === next) return
    this.lowPowerMode = next
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.startPing()
    }
  }

  private closeOnPongTimeout() {
    const staleWs = this.ws
    this.ws = null
    this.connected = false
    this.probeGraceUntil = 0
    this.stopPing()
    this.emitStatus()
    try {
      staleWs?.close(4000, 'pong_timeout')
    } catch {
      // ignore close error on zombie socket
    }
    this.scheduleReconnect()
  }

  private evaluateWatchdogOrProbe(delayTriggerMs = 0) {
    if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const now = Date.now()
    const staleMs = now - this.lastPongAt
    if (staleMs < this.getPongTimeoutMs()) return
    const timerSlept = delayTriggerMs > 0 && this.lastPingSentAt > 0 && now - this.lastPingSentAt > this.getPingIntervalMs() * 1.8
    if (this.probeGraceUntil === 0 || timerSlept) {
      this.probeGraceUntil = now + 6000
      this.lastPingSentAt = now
      this.send({ type: 'ping', ts: now })
      this.scheduleWatchdogCheck(6000)
      return
    }
    if (now < this.probeGraceUntil) {
      this.scheduleWatchdogCheck(Math.max(200, this.probeGraceUntil - now))
      return
    }
    this.closeOnPongTimeout()
  }

  private scheduleWatchdogCheck(delayMs: number) {
    if (this.pongTimeoutTimer !== null) {
      window.clearTimeout(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
    this.pongTimeoutTimer = window.setTimeout(() => {
      this.pongTimeoutTimer = null
      this.evaluateWatchdogOrProbe(delayMs)
    }, delayMs)
  }

  private resetPongWatchdog() {
    this.scheduleWatchdogCheck(this.getPongTimeoutMs())
  }

  private startPing() {
    this.stopPing()
    const now = Date.now()
    this.lastPongAt = now
    this.lastPingSentAt = now
    this.probeGraceUntil = 0
    this.resetPongWatchdog()
    this.send({ type: 'ping', ts: now })
    this.pingTimer = window.setInterval(() => {
      const tickNow = Date.now()
      if (tickNow - this.lastPongAt > this.getPongTimeoutMs()) {
        this.evaluateWatchdogOrProbe(this.getPingIntervalMs())
        return
      }
      this.lastPingSentAt = tickNow
      this.send({ type: 'ping', ts: tickNow })
    }, this.getPingIntervalMs())
  }

  private stopPing() {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.pongTimeoutTimer !== null) {
      window.clearTimeout(this.pongTimeoutTimer)
      this.pongTimeoutTimer = null
    }
  }

  /** Y1 L3b: to a peer with a bound session, session traffic is sealed (and queued in order) before it leaves. */
  send(msg: SignalMessage) {
    return signalSeal.send(msg, (m) => this.transmit(m))
  }

  /** Puts one message on the wire as is. IpcHubClient overrides this, not send. */
  protected transmit(msg: SignalMessage) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
      return true
    }
    return false
  }

  /**
   * Looks a device up by its code on the hub, for devices outside this account that a scoped hub no longer lists.
   * Only call when `hubCapabilities.peerResolve` is set. Never rejects: failures come back as `{ ok: false }`.
   */
  resolvePeerByCode(opts: { codeId: string; assistCode?: string; publicKeyHex?: string }): Promise<PeerResolveResult> {
    return new Promise((resolve) => {
      if (!this.connected) {
        resolve({ ok: false, code: 'NOT_CONNECTED', message: '信令服务器未连接' })
        return
      }
      const requestId = `res_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const timer = window.setTimeout(() => {
        this.pendingResolve.delete(requestId)
        resolve({ ok: false, code: 'TIMEOUT', message: '查找设备超时' })
      }, 8000)
      this.pendingResolve.set(requestId, { resolve, timer })
      const sent = this.send({
        type: 'peer:resolve',
        requestId,
        codeId: opts.codeId,
        ...(opts.assistCode ? { assistCode: opts.assistCode } : {}),
        ...(opts.publicKeyHex ? { publicKeyHex: opts.publicKeyHex } : {}),
      })
      if (!sent) {
        window.clearTimeout(timer)
        this.pendingResolve.delete(requestId)
        resolve({ ok: false, code: 'NOT_CONNECTED', message: '信令服务器未连接' })
      }
    })
  }

  requestRpc<T = any>(toClientId: string, action: string, payload: Record<string, any> = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        reject(new Error('信令服务器未连接'))
        return
      }
      const requestId = `rpc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const timer = window.setTimeout(() => {
        this.pendingRpc.delete(requestId)
        reject(new Error(`RPC ${action} 超时`))
      }, 15000)
      this.pendingRpc.set(requestId, { resolve, reject, timer })
      this.send({
        type: 'channel:rpc',
        toClientId,
        requestId,
        action,
        payload,
      })
    })
  }

  disconnect() {
    this.disposed = true
    this.removeOnlineListener()
    this.stopPing()
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      const cur = this.ws
      this.ws = null
      cur.close()
    }
    this.connected = false
  }

  dispose() {
    this.disconnect()
  }
}
