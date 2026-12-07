import { SignalingClient } from './signalingClient'

/**
 * This device's app on its own LAN hub, over IPC instead of a loopback WebSocket (docs/architecture/networking.md
 * D1b). The main process attaches the main window as the hub's self peer: no registration proof is needed, its
 * clientId is reserved against every socket, and the assist code is checked in-process.
 *
 * It keeps the SignalingClient surface the host path uses (send / onMessage / requestRpc / setRegisterPayload /
 * connected), so WebRTCSessionManager and AppContext treat it like any hub client. `getUrl()` is a never-dialed
 * `ipc://127.0.0.1` label: it reads as a LAN-scoped hub (so path selection is unchanged) and never as an
 * authority hub, and it is never a reconnect target.
 */
export class IpcHubClient extends SignalingClient {
  static readonly URL = 'ipc://127.0.0.1'
  private attachId = ''
  private port = 0
  private stopped = false
  private attaching = false
  private retryTimer: number | null = null
  private retryAttempts = 0
  private unsubscribers: Array<() => void> = []
  /** Last attach failure, e.g. LAN_HUB_EXTERNAL when another server holds the LAN port. */
  public lastError = ''

  private static readonly RETRY_STEPS_MS = [500, 1500, 4000, 10000, 15000]

  constructor() {
    super(IpcHubClient.URL, '', '')
    // The assist code never leaves this device here; the account token is never sent to a LAN hub.
    this.setCredentialPolicy({ accountToken: false, assistCode: true })
  }

  static isSupported(): boolean {
    const n = typeof window !== 'undefined' ? window.easyRemoteNative : undefined
    return Boolean(n?.lanSelfAttach && n.lanSelfSend && n.onLanSelfMessage)
  }

  override getHttpBaseUrl(): string {
    return `http://127.0.0.1:${this.port || 9446}`
  }

  override getBufferedAmount(): number {
    return this.attachId ? 0 : Number.MAX_SAFE_INTEGER
  }

  override connect() {
    if (this.stopped || this.attaching || this.attachId) return
    const native = window.easyRemoteNative
    if (!native?.lanSelfAttach || !native.onLanSelfMessage) return
    if (this.unsubscribers.length === 0) {
      this.unsubscribers.push(
        native.onLanSelfMessage(({ attachId, msg }) => {
          if (!attachId || attachId !== this.attachId || !msg) return
          this.dispatchIncoming(msg)
        })
      )
      if (native.onLanSelfClosed) {
        this.unsubscribers.push(
          native.onLanSelfClosed(({ attachId }) => {
            if (!attachId || attachId !== this.attachId) return
            this.markDetached()
            this.scheduleRetry()
          })
        )
      }
    }
    this.attaching = true
    native
      .lanSelfAttach()
      .then((res) => {
        this.attaching = false
        if (this.stopped) {
          if (res?.ok && res.attachId) void native.lanSelfDetach?.(res.attachId)
          return
        }
        if (!res?.ok || !res.attachId) {
          this.lastError = res?.error || 'attach_failed'
          this.scheduleRetry()
          return
        }
        this.lastError = ''
        this.retryAttempts = 0
        this.attachId = res.attachId
        this.port = Number(res.port) || 0
        this.lanIps = Array.isArray(res.lanIps) ? res.lanIps : []
        this.connected = true
        this.sendRegister()
        this.emitStatus()
      })
      .catch(() => {
        this.attaching = false
        this.lastError = 'attach_failed'
        this.scheduleRetry()
      })
  }

  override setUrl() {
    // The IPC hub has no URL to switch to.
  }

  protected override transmit(msg: Record<string, any>) {
    const native = window.easyRemoteNative
    if (!this.attachId || !native?.lanSelfSend) return false
    void native.lanSelfSend(this.attachId, msg).catch(() => {})
    return true
  }

  override disconnect() {
    this.stopped = true
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const id = this.attachId
    this.markDetached()
    if (id) void window.easyRemoteNative?.lanSelfDetach?.(id)
    for (const off of this.unsubscribers.splice(0)) off()
    super.disconnect()
  }

  private sendRegister() {
    const payload = this.getRegisterPayload()
    if (!payload) return
    const { accountToken: _never, ...rest } = payload as Record<string, any>
    this.send({ type: 'register', ...rest })
  }

  private markDetached() {
    const was = this.connected
    this.attachId = ''
    this.connected = false
    this.verifiedPublicKeyHex = ''
    if (was) this.emitStatus()
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer !== null) return
    const steps = IpcHubClient.RETRY_STEPS_MS
    const delay = steps[Math.min(this.retryAttempts, steps.length - 1)]
    this.retryAttempts += 1
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, delay)
  }
}
