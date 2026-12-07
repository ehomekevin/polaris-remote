import { LiveStreamStats, TransportPath, VideoQuality } from '../types/remote'
import { getDefaultStunIceServers } from '../../shared/endpoints.mjs'
import { isAllowedCandidateLine, isAllowedIceCandidate, scrubSdpCandidates } from '../../shared/iceCandidateFilter.mjs'
import {
  isLanSignalingUrl,
  needsTurnCredentials,
  resolveUdpPolicy,
  selectMediaPath,
  type DetectedUdpPolicy,
  type MediaPathPlan,
  type UdpPolicyOverride,
} from '../../shared/pathSelector.mjs'
import { computeSoftBweStep, createSoftBweState, type SoftBweState } from '../../shared/softBwe.mjs'
import { SignalingClient } from './signalingClient'
import { remoteFingerprintsFromStats } from '../../shared/sdpFingerprint.mjs'

export { isAllowedCandidateLine }
import {
  BINARY_MEDIA_FRAG_CHUNK_BYTES,
  BINARY_MEDIA_FRAG_HEADER_BYTES,
  splitWebRtcBinaryFragmentsWithFec,
  WebRtcBinaryMediaReassembler,
} from './nativeMediaTransport'

export const STREAMER_CHANNELS = {
  CONTROL: 'CONTROL_DATA_CHANNEL',
  MOUSE_MOVE: 'MOUSE_MOVE_CHANNEL',
  BINARY: 'BINARY_DATA_CHANNEL',
  TEXT: 'TEXT_DATA_CHANNEL',
  STREAMER: 'STREAMER_DATA_CHANNEL',
} as const

// Kept separate from the five canonical channels advertised to older peers.
export const MEDIA_VIDEO_CHANNEL = 'MEDIA_VIDEO_CHANNEL'

function minimizeVideoPlayout(ev: RTCTrackEvent) {
  if (ev.track?.kind !== 'video' || !ev.receiver) return
  const receiver = ev.receiver as RTCRtpReceiver & { playoutDelayHint?: number; jitterBufferTarget?: number }
  try {
    if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0
  } catch { /* optional Chromium hint */ }
  try {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0
  } catch { /* optional receiver target */ }
}

export interface RelayFramePayload {
  dataUrl: string
  width: number
  height: number
  ts: number
  seq: number
}

const PUBLIC_STUN_SERVERS: RTCIceServer[] = getDefaultStunIceServers(4)

function rtcConfigFor(plan: Pick<MediaPathPlan, 'iceServers' | 'iceTransportPolicy'>): RTCConfiguration {
  return {
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    iceServers: plan.iceServers as RTCIceServer[],
    iceTransportPolicy: plan.iceTransportPolicy,
  }
}

/** Main-process zero-UDP detection; older builds and the browser report 'uncertain'. */
async function detectUdpPolicyFromNative(): Promise<DetectedUdpPolicy> {
  const probe = typeof window !== 'undefined' ? window.easyRemoteNative?.getUdpPolicy : undefined
  if (!probe) return 'uncertain'
  try {
    const res = await Promise.race([
      probe(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1800)),
    ])
    return res?.detected === 'normal' || res?.detected === 'zero-udp' ? res.detected : 'uncertain'
  } catch {
    return 'uncertain'
  }
}

export interface RelayPolicyInfo {
  relayBitrateCapKbps: number
  relayPreferHevc: boolean
  relayNodes: Array<{ id: string; name: string; region: string }>
}

function boostVideoSdpBitrate(
  sdp: string | undefined,
  startKbps = 18000,
  minKbps = 8000,
  maxKbps = 50000
): string | undefined {
  if (!sdp) return sdp
  const lines = sdp.split(/\r?\n/)
  const out: string[] = []
  let inVideo = false
  let injectedBw = false

  for (const line of lines) {
    if (line.startsWith('m=video ')) {
      inVideo = true
      injectedBw = false
      out.push(line)
      continue
    }
    if (line.startsWith('m=')) {
      inVideo = false
      out.push(line)
      continue
    }
    if (inVideo && line.startsWith('b=AS:')) {
      injectedBw = true
      out.push(`b=AS:${maxKbps}`)
      continue
    }
    if (inVideo && line.startsWith('c=IN ') && !injectedBw) {
      out.push(line)
      out.push(`b=AS:${maxKbps}`)
      injectedBw = true
      continue
    }
    if (inVideo && line.startsWith('a=fmtp:') && !line.includes('apt=') && !line.includes('x-google-start-bitrate')) {
      const sep = line.includes(' ') ? ';' : ' '
      out.push(
        `${line}${sep}x-google-start-bitrate=${startKbps};x-google-min-bitrate=${minKbps};x-google-max-bitrate=${maxKbps}`
      )
      continue
    }
    out.push(line)
  }
  return out.join('\r\n')
}

/** Y1 L2 (networking.md D7): the end-to-end binding of offers and answers, implemented in the main process. */
export interface SdpBindingHooks {
  sign(req: {
    sessionId: string
    role: 'controller' | 'host'
    kind: 'offer' | 'answer'
    sdp: string
    peerSdp?: string
    iceRestart?: boolean
  }): Promise<unknown | null>
  verify(req: {
    sessionId: string
    role: 'controller' | 'host'
    kind: 'offer' | 'answer'
    bind: unknown
    sdp: string
    localSdp?: string
    iceRestart?: boolean
  }): Promise<{ ok: boolean; reason?: string }>
  checkCertificate?(req: { sessionId: string; role: 'controller' | 'host'; remoteFps: string[] }): Promise<{ ok: boolean; reason?: string }>
  /** A forged or rewritten offer/answer, or a DTLS certificate that was not bound: tear the session down. */
  onMismatch(sessionId: string, reason: string): void
}

export class WebRTCSessionManager {
  private pc: RTCPeerConnection | null = null
  private channels = new Map<string, RTCDataChannel>()
  private localStream: MediaStream | null = null
  private pendingHostStream: MediaStream | null = null
  private statsTimer: number | null = null
  private relayFallbackTimer: number | null = null
  private relayCaptureTimer: number | null = null
  private relayVideoEl: HTMLVideoElement | null = null
  private relayCanvasEl: HTMLCanvasElement | null = null
  private relaySeq = 0
  private relayQuality = 0.68
  private relayFps = 18
  private relayMaxWidth = 1920
  private relayBytesAccum = 0
  private relayFramesAccum = 0
  private relayLastStatsTs = Date.now()
  private lastBytes = 0
  private lastTs = 0
  private signaling: SignalingClient
  private remoteClientId: string | null = null
  private sessionId: string | null = null
  private role: 'controller' | 'host' | null = null
  /** Y1 L2 (networking.md D7): signs outgoing and checks incoming offers/answers; null keeps the old behaviour. */
  private bindingHooks: SdpBindingHooks | null = null
  private transportPath: TransportPath = 'p2p-lan'
  private forceTurnRelay = false
  private activeRelayPolicy: RelayPolicyInfo | null = null
  private relayCapApplied = false
  /** The authority cloud that issues TURN credentials (never the signaling hub of a LAN/peer device). */
  private authorityIceEndpoint: { httpBase: string; token?: string; accountToken?: string } | null = null
  /** Current session only exchanges private-IPv4 host candidates (from the media path plan). */
  private lanHostOnly = false
  private udpPolicyOverride: UdpPolicyOverride = 'auto'
  private turnRelayEnabled = true
  private negotiatedAbilities: Record<string, boolean> = {}
  private preferredStunUrls: string[] = []
  private customRelayServers: RTCIceServer[] = []
  private preferCustomRelayFirst = true
  private micStream: MediaStream | null = null
  private micAudioCtx: AudioContext | null = null
  private micProcessor: ScriptProcessorNode | null = null
  private binaryReassembler = new WebRtcBinaryMediaReassembler({ ordered: true })
  private videoReassembler = new WebRtcBinaryMediaReassembler({ onVideoLoss: () => this.requestMediaKeyframe() })
  private binaryMediaSeq = 0
  private videoSeq = 0
  private congestedVideoChannel: RTCDataChannel | null = null
  private videoDropWaitingKeyframe = false
  private lastKeyframeBytes = 0
  private lastKeyframeSentAt = -Infinity
  private lastKeyframeRequest = -Infinity
  private keyframeTimer: number | undefined
  private fecLossRate = 0
  private pendingRemoteIce: Array<{ sessionId?: string; candidate: RTCIceCandidateInit }> = []
  private iceRestartTimer: number | null = null
  private hostDisconnectTimer: number | null = null
  private controllerDisconnectUiTimer: number | null = null
  private iceRestartAttempts = 0
  private iceRestartInFlight = false
  private isKickedOut = false
  private static readonly MAX_ICE_RESTART_ATTEMPTS = 3
  private iceCredsCache = new Map<
    string,
    { expiresAt: number; iceServers: RTCIceServer[]; policy: RelayPolicyInfo | null }
  >()
  private static readonly ICE_CREDS_TTL_MS = 10 * 60 * 1000
  private relayImageMime: 'image/webp' | 'image/jpeg' | null = null
  private softBweEnabled = true
  private softBweState: SoftBweState = createSoftBweState(25, 25)
  private hostVideoPaused = false
  private lastPacketsLost = 0
  private lastPacketsRecv = 0
  private pendingDcRpcs = new Map<
    string,
    { resolve: (v: any) => void; reject: (err: Error) => void; timer: number }
  >()

  public onRemoteStream?: (stream: MediaStream) => void
  public onRelayFrame?: (frame: RelayFramePayload) => void
  public onStats?: (stats: LiveStreamStats) => void
  public onControlMessage?: (msg: Record<string, any>, channelName?: string) => void
  public onConnectionState?: (state: RTCPeerConnectionState) => void
  public onHostPeerDisconnected?: (sessionId: string, remoteClientId: string, reason: string) => void
  public onIceRestarting?: (attempt: number, maxAttempts: number) => void
  public onSoftBweChange?: (targetMbps: number, reason: string) => void
  public onTransportChange?: (path: TransportPath) => void
  public onNegotiate?: (payload: Record<string, any>) => void
  public onChannelRpc?: (
    reqId: string,
    channelName: string,
    action: string,
    payload: Record<string, any>
  ) => void
  public onBinaryMediaPacket?: (pkt: {
    streamId?: string
    packetType: number
    codecId: number
    timestampMs: number
    base64?: string
    bytes?: Uint8Array
  }) => void
  public onLocalKeyframeRequest?: () => void
  public onMicAudioPacket?: (pkt: { base64: string; sampleRate: number }) => void
  public onConnectStage?: (stage: 'signaling' | 'ice_stun' | 'negotiating' | 'first_frame' | 'connected') => void

  constructor(signaling: SignalingClient) {
    this.signaling = signaling
  }

  getTransportPath(): TransportPath {
    return this.transportPath
  }

  getSignalingClient(): SignalingClient {
    return this.signaling
  }

  setBindingHooks(hooks: SdpBindingHooks | null) {
    this.bindingHooks = hooks
  }

  private async bindingFor(
    role: 'controller' | 'host',
    kind: 'offer' | 'answer',
    sessionId: string | null,
    sdp: string | undefined,
    peerSdp = '',
    iceRestart = false
  ): Promise<unknown | null> {
    const hooks = this.bindingHooks
    if (!hooks || !sessionId || !sdp) return null
    try {
      return await hooks.sign({ sessionId, role, kind, sdp, peerSdp, iceRestart })
    } catch {
      return null
    }
  }

  private async bindingAccepted(
    role: 'controller' | 'host',
    kind: 'offer' | 'answer',
    sessionId: string,
    bind: unknown,
    sdp: string,
    localSdp: string,
    iceRestart: boolean
  ): Promise<boolean> {
    const hooks = this.bindingHooks
    if (!hooks || !sessionId) return true
    const res = await hooks
      .verify({ sessionId, role, kind, bind: bind ?? null, sdp, localSdp, iceRestart })
      .catch(() => ({ ok: false, reason: 'e2e-error' }))
    if (res.ok) return true
    hooks.onMismatch(sessionId, res.reason || 'bad-binding')
    return false
  }

  /**
   * Defence in depth after DTLS is up: Chromium reports the peer's certificate, which must be one the peer bound.
   * Stats that do not report it are not a failure; the binding checked before setRemoteDescription already holds.
   */
  private watchRemoteCertificate(pc: RTCPeerConnection) {
    let checked = false
    pc.addEventListener('connectionstatechange', () => {
      if (checked || pc.connectionState !== 'connected') return
      const hooks = this.bindingHooks
      const sessionId = this.sessionId
      const role = this.role
      if (!hooks?.checkCertificate || !sessionId || !role) return
      checked = true
      void pc
        .getStats()
        .then(async (report) => {
          if (this.pc !== pc) return
          const remoteFps = remoteFingerprintsFromStats(report)
          if (!remoteFps.length) return
          const res = await hooks.checkCertificate!({ sessionId, role, remoteFps })
          if (!res.ok && this.pc === pc) hooks.onMismatch(sessionId, res.reason || 'dtls-certificate-not-bound')
        })
        .catch(() => {})
    })
  }

  isConnected(): boolean {
    if (this.transportPath === 'relay-tcp') return true
    if (!this.pc) return false
    return (
      this.pc.connectionState === 'connected' ||
      this.pc.iceConnectionState === 'connected' ||
      this.pc.iceConnectionState === 'completed'
    )
  }

  setNegotiatedAbilities(abilities: Record<string, boolean>) {
    this.negotiatedAbilities = { ...abilities }
  }

  setPreferredStunServers(urls: string[]) {
    if (Array.isArray(urls)) {
      this.preferredStunUrls = urls.filter((u) => typeof u === 'string' && u.startsWith('stun:'))
    }
  }

  setCustomRelayServers(servers: RTCIceServer[], preferFirst = true) {
    this.customRelayServers = Array.isArray(servers) ? servers.filter((s) => Boolean(s?.urls)) : []
    this.preferCustomRelayFirst = preferFirst !== false
  }

  setMediaPathPolicy(opts: { udpPolicyOverride?: UdpPolicyOverride; turnRelayEnabled?: boolean }) {
    const o = opts.udpPolicyOverride
    this.udpPolicyOverride = o === 'normal' || o === 'zero-udp' ? o : 'auto'
    this.turnRelayEnabled = opts.turnRelayEnabled !== false
  }

  setAuthorityIceEndpoint(httpBase: string, token?: string, accountToken?: string) {
    const clean = String(httpBase || '').trim().replace(/\/+$/, '')
    if (!clean) {
      this.authorityIceEndpoint = null
      return
    }
    this.authorityIceEndpoint = {
      httpBase: clean,
      token: String(token || '').trim() || undefined,
      accountToken: String(accountToken || '').trim() || undefined,
    }
  }

  setSoftBweConfig(opts: { enabled: boolean; maxMbps?: number }) {
    this.softBweEnabled = Boolean(opts.enabled)
    const cap = Math.max(1.5, Math.min(50, Number(opts.maxMbps) || this.softBweState.maxMbps || 25))
    if (!this.softBweEnabled) {
      this.softBweState = createSoftBweState(cap, cap)
      return
    }
    this.softBweState = createSoftBweState(cap, Math.min(this.softBweState.currentMbps || cap, cap))
  }

  async prefetchIceCredentials(force = false): Promise<void> {
    const ep = this.authorityIceEndpoint
    if (!ep) return
    const res = await this.fetchIceServersFrom(ep.httpBase, ep.token, ep.accountToken, force)
    if (res.policy) this.activeRelayPolicy = res.policy
  }

  private async fetchIceServersFrom(
    httpBase: string,
    token?: string,
    accountToken?: string,
    forceRefresh = false
  ): Promise<{ iceServers: RTCIceServer[]; policy: RelayPolicyInfo | null }> {
    const cacheKey = `${httpBase}|${accountToken || ''}`
    if (!forceRefresh) {
      const cached = this.iceCredsCache.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) {
        return { iceServers: cached.iceServers, policy: cached.policy }
      }
    }
    try {
      const headers: Record<string, string> = {}
      if (token) headers.Authorization = `Bearer ${token}`
      if (accountToken) headers['X-Account-Token'] = accountToken
      const res = await fetch(`${httpBase}/api/v1/ice/credentials`, {
        headers,
        signal: AbortSignal.timeout(2500),
      })
      if (!res.ok) return { iceServers: [], policy: null }
      const data = await res.json().catch(() => null)
      const iceServers = Array.isArray(data?.iceServers) ? (data.iceServers as RTCIceServer[]) : []
      const policy: RelayPolicyInfo | null = data
        ? {
            relayBitrateCapKbps: Number(data.relayBitrateCapKbps || 4000),
            relayPreferHevc: data.relayPreferHevc !== false,
            relayNodes: Array.isArray(data.relayNodes) ? data.relayNodes : [],
          }
        : null
      if (iceServers.length > 0 || policy) {
        this.iceCredsCache.set(cacheKey, {
          expiresAt: Date.now() + WebRTCSessionManager.ICE_CREDS_TTL_MS,
          iceServers,
          policy,
        })
      } else {
        this.iceCredsCache.set(cacheKey, {
          expiresAt: Date.now() + 60_000,
          iceServers: [],
          policy: null,
        })
      }
      return { iceServers, policy }
    } catch {
      this.iceCredsCache.set(cacheKey, {
        expiresAt: Date.now() + 60_000,
        iceServers: [],
        policy: null,
      })
      return { iceServers: [], policy: null }
    }
  }

  /**
   * One media path plan per session (shared/pathSelector.mjs). TURN credentials come only from the authority
   * cloud; a LAN hub or a peer device never supplies them.
   */
  private async planMediaPath(forceRelay: boolean): Promise<MediaPathPlan> {
    const lanSignaled = isLanSignalingUrl(this.signaling.getUrl())
    const detected = await detectUdpPolicyFromNative()
    const { udpPolicy } = resolveUdpPolicy({ detected, override: this.udpPolicyOverride, lanSignaled })
    const relayPolicy = forceRelay ? 'force' : this.turnRelayEnabled ? 'auto' : 'no-relay'
    let cloudIceServers: RTCIceServer[] = []
    const ep = this.authorityIceEndpoint
    if (ep && needsTurnCredentials({ udpPolicy, relayPolicy, lanSignaled })) {
      const res = await this.fetchIceServersFrom(ep.httpBase, ep.token, ep.accountToken)
      cloudIceServers = res.iceServers
      if (res.policy) this.activeRelayPolicy = res.policy
    }
    const stunServers =
      this.preferredStunUrls.length > 0 ? this.preferredStunUrls.map((urls) => ({ urls })) : PUBLIC_STUN_SERVERS
    return selectMediaPath({
      udpPolicy,
      relayPolicy,
      lanSignaled,
      stunServers: stunServers as any,
      cloudIceServers: cloudIceServers as any,
      customIceServers: this.customRelayServers as any,
      preferCustomFirst: this.preferCustomRelayFirst,
    })
  }

  private applyCodecPreferences(pc: RTCPeerConnection, allowH265: boolean) {
    try {
      const caps = RTCRtpReceiver.getCapabilities?.('video')
      if (!caps?.codecs) return
      const preferredOrder = allowH265
        ? ['video/H265', 'video/HEVC', 'video/H264', 'video/VP9', 'video/AV1', 'video/VP8']
        : ['video/H264', 'video/VP9', 'video/AV1', 'video/VP8']
      const sorted = [...caps.codecs].sort((a, b) => {
        const ia = preferredOrder.findIndex((m) => m.toLowerCase() === a.mimeType.toLowerCase())
        const ib = preferredOrder.findIndex((m) => m.toLowerCase() === b.mimeType.toLowerCase())
        const va = ia === -1 ? 99 : ia
        const vb = ib === -1 ? 99 : ib
        return va - vb
      })
      pc.getTransceivers().forEach((tr) => {
        if (tr.receiver?.track?.kind === 'video' && typeof tr.setCodecPreferences === 'function') {
          tr.setCodecPreferences(sorted)
        }
      })
    } catch {
      // ignore if browser runtime rejects codec preference override
    }
  }

  async startAsController(
    sessionId: string,
    remoteClientId: string,
    options: { highSpeedTransit?: boolean; allowH265?: boolean; localAbilityMap?: Record<string, any> } = {}
  ) {
    this.isKickedOut = false
    this.cleanup()
    this.role = 'controller'
    this.sessionId = sessionId
    this.remoteClientId = remoteClientId

    // Emit initial NegotiateInfo over signaling immediately
    if (options.localAbilityMap) {
      this.signaling.send({
        type: 'negotiate:info',
        toClientId: remoteClientId,
        sessionId,
        abilityMap: options.localAbilityMap,
      })
    }

    this.onConnectStage?.('ice_stun')

    const plan = await this.planMediaPath(Boolean(options.highSpeedTransit))
    if (this.sessionId !== sessionId || this.role !== 'controller') return
    if (plan.skipWebRtc) {
      this.switchToRelay('controller')
      return
    }
    const forceTurnRelay = plan.forceRelay
    const fallbackToWsRelay = plan.fallbackToWsRelay
    const lanOnly = plan.lanHostOnly
    this.lanHostOnly = lanOnly
    this.forceTurnRelay = forceTurnRelay
    const pc = new RTCPeerConnection(rtcConfigFor(plan))
    this.watchRemoteCertificate(pc)
    this.pc = pc
    this.transportPath = plan.initialPath === 'relay-tcp' ? 'p2p-ice' : plan.initialPath
    this.onTransportChange?.(this.transportPath)

    pc.addTransceiver('video', { direction: 'recvonly' })
    pc.addTransceiver('audio', { direction: 'recvonly' })
    const allowHevc =
      options.allowH265 !== false ||
      (forceTurnRelay && this.activeRelayPolicy?.relayPreferHevc !== false)
    this.applyCodecPreferences(pc, allowHevc)

    // Create all 5 canonical DataChannels (1:1 libstreamer.dylib parity + unreliable mouse channel)
    this.bindDataChannel(pc.createDataChannel(STREAMER_CHANNELS.STREAMER, { ordered: true }))
    this.bindDataChannel(pc.createDataChannel(STREAMER_CHANNELS.CONTROL, { ordered: true }))
    this.bindDataChannel(
      pc.createDataChannel(STREAMER_CHANNELS.MOUSE_MOVE, { ordered: false, maxRetransmits: 0 })
    )
    this.bindDataChannel(pc.createDataChannel(STREAMER_CHANNELS.TEXT, { ordered: true }))
    this.bindDataChannel(pc.createDataChannel(STREAMER_CHANNELS.BINARY, { ordered: true }))

    this.bindDataChannel(pc.createDataChannel(MEDIA_VIDEO_CHANNEL, { ordered: false, maxRetransmits: 0 }))

    pc.ontrack = (ev) => {
      minimizeVideoPlayout(ev)
      if (ev.streams[0] && this.transportPath !== 'relay-tcp') {
        this.onConnectStage?.('first_frame')
        this.onRemoteStream?.(ev.streams[0])
      }
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.remoteClientId) {
        const init = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate
        if (!isAllowedIceCandidate(init, lanOnly)) return
        this.signaling.send({
          type: 'webrtc:ice',
          toClientId: this.remoteClientId,
          sessionId: this.sessionId,
          candidate: init,
        })
      }
    }

    // If TURN relay fails within 6.5s, degrade to WS TCP; in pure P2P mode, keep pure P2P and surface failure UI
    this.relayFallbackTimer = window.setTimeout(
      () => {
        if (
          this.pc === pc &&
          pc.connectionState !== 'connected' &&
          this.transportPath !== 'relay-tcp'
        ) {
          if (fallbackToWsRelay) {
            this.switchToRelay('controller')
          } else {
            this.onConnectionState?.('failed')
          }
        }
      },
      forceTurnRelay ? 6500 : 7000
    )

    const clearIceRestartDebounce = () => {
      if (this.iceRestartTimer !== null) {
        window.clearTimeout(this.iceRestartTimer)
        this.iceRestartTimer = null
      }
    }

    const clearControllerDisconnectUiTimer = () => {
      if (this.controllerDisconnectUiTimer !== null) {
        window.clearTimeout(this.controllerDisconnectUiTimer)
        this.controllerDisconnectUiTimer = null
      }
    }

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return
      if (pc.iceConnectionState === 'checking') {
        this.onConnectStage?.('negotiating')
      } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        clearIceRestartDebounce()
        clearControllerDisconnectUiTimer()
        this.iceRestartAttempts = 0
        this.iceRestartInFlight = false
        this.onConnectStage?.('first_frame')
      } else if (pc.iceConnectionState === 'disconnected' && this.transportPath !== 'relay-tcp') {
        if (this.iceRestartTimer === null && this.iceRestartAttempts < WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS) {
          this.iceRestartTimer = window.setTimeout(() => {
            this.iceRestartTimer = null
            if (
              this.pc === pc &&
              (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')
            ) {
              void this.triggerIceRestart(pc, lanOnly, forceTurnRelay)
            }
          }, 2000)
        }
      } else if (pc.iceConnectionState === 'failed' && this.transportPath !== 'relay-tcp') {
        clearIceRestartDebounce()
        if (this.iceRestartAttempts < WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS) {
          void this.triggerIceRestart(pc, lanOnly, forceTurnRelay)
        } else {
          clearControllerDisconnectUiTimer()
          this.onConnectionState?.('failed')
        }
      }
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return
      if (pc.connectionState === 'connected') {
        clearIceRestartDebounce()
        clearControllerDisconnectUiTimer()
        this.iceRestartAttempts = 0
        this.iceRestartInFlight = false
        this.onConnectStage?.('first_frame')
        if (this.relayFallbackTimer !== null) {
          window.clearTimeout(this.relayFallbackTimer)
          this.relayFallbackTimer = null
        }
        this.startStatsPolling(pc)
        this.onConnectionState?.('connected')
        return
      }
      if (
        pc.connectionState === 'disconnected' &&
        this.transportPath !== 'relay-tcp' &&
        this.iceRestartAttempts < WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS
      ) {
        if (this.iceRestartTimer === null) {
          this.iceRestartTimer = window.setTimeout(() => {
            this.iceRestartTimer = null
            if (
              this.pc === pc &&
              (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')
            ) {
              void this.triggerIceRestart(pc, lanOnly, forceTurnRelay)
            }
          }, 2000)
        }
        if (this.controllerDisconnectUiTimer === null) {
          this.controllerDisconnectUiTimer = window.setTimeout(() => {
            this.controllerDisconnectUiTimer = null
            if (this.pc === pc && pc.connectionState === 'disconnected') {
              this.onConnectionState?.('disconnected')
            }
          }, 1500)
        }
        return
      }
      if (
        pc.connectionState === 'failed' &&
        this.transportPath !== 'relay-tcp' &&
        this.iceRestartAttempts < WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS
      ) {
        clearIceRestartDebounce()
        void this.triggerIceRestart(pc, lanOnly, forceTurnRelay)
        return
      }
      clearControllerDisconnectUiTimer()
      this.onConnectionState?.(pc.connectionState)
    }

    this.onConnectStage?.('negotiating')
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const relayCap = this.activeRelayPolicy?.relayBitrateCapKbps || 4000
    const sdpBounds = forceTurnRelay
      ? { start: Math.min(2500, relayCap), min: Math.min(400, relayCap), max: relayCap }
      : { start: 18000, min: 8000, max: 50000 }
    const offerSdp = boostVideoSdpBitrate(
      scrubSdpCandidates(offer.sdp, lanOnly),
      sdpBounds.start,
      sdpBounds.min,
      sdpBounds.max
    )
    const bind = await this.bindingFor('controller', 'offer', sessionId, offerSdp)
    if (this.pc !== pc) return
    this.signaling.send({
      type: 'webrtc:offer',
      toClientId: remoteClientId,
      sessionId,
      forceTurnRelay,
      sdp: { type: offer.type, sdp: offerSdp },
      ...(bind ? { bind } : {}),
    })
  }

  private async triggerIceRestart(pc: RTCPeerConnection, lanOnly: boolean, forceTurnRelay: boolean) {
    if (this.isKickedOut) return
    if (this.pc !== pc || this.role !== 'controller' || !this.remoteClientId || !this.sessionId) return
    if (this.iceRestartInFlight) return
    if (this.iceRestartAttempts >= WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS) {
      this.onConnectionState?.('failed')
      return
    }
    this.iceRestartInFlight = true
    this.iceRestartAttempts += 1
    this.onIceRestarting?.(this.iceRestartAttempts, WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS)
    try {
      pc.restartIce?.()
      const offer = await pc.createOffer({ iceRestart: true })
      if (this.pc !== pc) return
      await pc.setLocalDescription(offer)
      const relayCap = this.activeRelayPolicy?.relayBitrateCapKbps || 4000
      const sdpBounds = forceTurnRelay
        ? { start: Math.min(2500, relayCap), min: Math.min(400, relayCap), max: relayCap }
        : { start: 18000, min: 8000, max: 50000 }
      const offerSdp = boostVideoSdpBitrate(
        scrubSdpCandidates(offer.sdp, lanOnly),
        sdpBounds.start,
        sdpBounds.min,
        sdpBounds.max
      )
      const sid = this.sessionId
      const bind = await this.bindingFor('controller', 'offer', sid, offerSdp, '', true)
      if (this.pc !== pc || !this.remoteClientId) return
      this.signaling.send({
        type: 'webrtc:offer',
        toClientId: this.remoteClientId,
        sessionId: sid,
        forceTurnRelay,
        iceRestart: true,
        sdp: { type: offer.type, sdp: offerSdp },
        ...(bind ? { bind } : {}),
      })
    } catch {
      if (this.iceRestartAttempts >= WebRTCSessionManager.MAX_ICE_RESTART_ATTEMPTS) {
        this.onConnectionState?.('failed')
      }
    } finally {
      this.iceRestartInFlight = false
    }
  }

  private buildDesktopMandatoryConstraints(
    src: { sourceId: string; width?: number; height?: number; pixelWidth?: number; pixelHeight?: number },
    maxFps: number,
    maxEdge = 3840
  ) {
    const rawW = src.pixelWidth || src.width || window.screen?.width || 1920
    const rawH = src.pixelHeight || src.height || window.screen?.height || 1080
    const scale = rawW > maxEdge ? maxEdge / rawW : 1
    const capW = Math.max(640, Math.round(rawW * scale))
    const capH = Math.max(360, Math.round(rawH * scale))
    return {
      chromeMediaSource: 'desktop',
      chromeMediaSourceId: src.sourceId,
      maxWidth: capW,
      maxHeight: capH,
      maxFrameRate: maxFps,
    }
  }

  private async acquireElectronFullScreenStream(maxFps = 60, maxEdge = 3840): Promise<MediaStream | null> {
    if (!window.easyRemoteNative?.isElectron) return null
    const src = await window.easyRemoteNative.getCaptureSourceId()
    if (!src.ok || !src.sourceId) return null
    const video = {
      mandatory: this.buildDesktopMandatoryConstraints(
        {
          sourceId: src.sourceId,
          width: src.width,
          height: src.height,
          pixelWidth: src.pixelWidth,
          pixelHeight: src.pixelHeight,
        },
        maxFps,
        maxEdge
      ),
    } as any
    // On Windows, Chromium can capture the system output (WASAPI loopback) alongside the desktop; it is the only
    // source of remote sound there until the native engine exists. macOS has its own CoreAudio loopback stream.
    // A host without an output device, or a driver that refuses loopback, still gets video.
    let stream: MediaStream | null = null
    if (window.easyRemoteNative.platform === 'win32') {
      stream = await navigator.mediaDevices
        .getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop' } } as any, video })
        .catch(() => null)
    }
    if (!stream) stream = await navigator.mediaDevices.getUserMedia({ audio: false, video })
    stream.getVideoTracks().forEach((t) => {
      if ('contentHint' in t) t.contentHint = 'detail'
    })
    return stream
  }

  /**
   * Re-captures replace only the video track (display switch, resume after pause). The audio track already being
   * sent keeps playing: move it into the new stream and drop any audio the new capture brought along, so there is
   * never a second loopback capture or an audio sender left on a stopped track.
   */
  private carryHostAudio(fromStream: MediaStream | null, toStream: MediaStream) {
    const live = fromStream?.getAudioTracks().filter((t) => t.readyState === 'live') || []
    if (live.length === 0) return
    for (const t of toStream.getAudioTracks()) {
      t.stop()
      toStream.removeTrack(t)
    }
    for (const t of live) toStream.addTrack(t)
  }

  async preacquireDisplayStream(): Promise<MediaStream> {
    if (this.pendingHostStream) {
      this.pendingHostStream.getTracks().forEach((t) => t.stop())
      this.pendingHostStream = null
    }
    if (window.easyRemoteNative?.isElectron) {
      const electronStream = await this.acquireElectronFullScreenStream(60)
      if (electronStream) {
        this.pendingHostStream = electronStream
        return electronStream
      }
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: 60, max: 144 },
        width: { ideal: window.screen?.width || 2560 },
        height: { ideal: window.screen?.height || 1440 },
        cursor: 'never',
      } as any,
      audio: false,
    })
    stream.getVideoTracks().forEach((t) => {
      if ('contentHint' in t) t.contentHint = 'detail'
    })
    this.pendingHostStream = stream
    return stream
  }

  async handleOfferAsHost(
    sessionId: string,
    fromClientId: string,
    sdp: RTCSessionDescriptionInit,
    options: { forceTurnRelay?: boolean; iceRestart?: boolean; bind?: unknown } = {}
  ) {
    // Y1 L2: an offer whose DTLS fingerprints the controller did not bind is never applied.
    if (!(await this.bindingAccepted('host', 'offer', sessionId, options.bind, String(sdp?.sdp || ''), '', Boolean(options.iceRestart)))) {
      return
    }
    if (
      options.iceRestart &&
      this.pc &&
      this.sessionId === sessionId &&
      this.remoteClientId === fromClientId &&
      this.pc.signalingState !== 'closed'
    ) {
      const lanOnly = this.lanHostOnly
      const relayCapKbps = this.activeRelayPolicy?.relayBitrateCapKbps || 4000
      const sdpBounds = this.forceTurnRelay
        ? { start: Math.min(2500, relayCapKbps), min: Math.min(400, relayCapKbps), max: relayCapKbps }
        : { start: 18000, min: 8000, max: 50000 }
      const cleanOffer: RTCSessionDescriptionInit = {
        type: sdp.type,
        sdp: boostVideoSdpBitrate(
          scrubSdpCandidates(sdp.sdp, lanOnly),
          sdpBounds.start,
          sdpBounds.min,
          sdpBounds.max
        ),
      }
      const restartPc = this.pc
      await restartPc.setRemoteDescription(new RTCSessionDescription(cleanOffer))
      await this.flushPendingRemoteIce(restartPc, lanOnly)
      const answer = await restartPc.createAnswer()
      await restartPc.setLocalDescription(answer)
      const answerSdp = boostVideoSdpBitrate(
        scrubSdpCandidates(answer.sdp, lanOnly),
        sdpBounds.start,
        sdpBounds.min,
        sdpBounds.max
      )
      const bind = await this.bindingFor('host', 'answer', sessionId, answerSdp, String(sdp?.sdp || ''), true)
      if (this.pc !== restartPc) return
      this.signaling.send({
        type: 'webrtc:answer',
        toClientId: fromClientId,
        sessionId,
        sdp: { type: answer.type, sdp: answerSdp },
        ...(bind ? { bind } : {}),
      })
      return
    }

    let stream: MediaStream | null = this.pendingHostStream
    this.pendingHostStream = null
    // Preserve active host MediaStream when renegotiating transport path mid-session
    if (!stream && this.localStream?.active && this.remoteClientId === fromClientId) {
      stream = this.localStream
      this.localStream = null
    }

    const savedRemoteIce = this.pendingRemoteIce.filter(
      (item) => !item.sessionId || item.sessionId === sessionId
    )
    this.isKickedOut = false
    this.cleanup()
    this.pendingRemoteIce = savedRemoteIce
    this.role = 'host'
    this.sessionId = sessionId
    this.remoteClientId = fromClientId

    if (!stream && window.easyRemoteNative?.isElectron) {
      stream = await this.acquireElectronFullScreenStream(60)
    }

    if (!stream) {
      throw new Error('被控端未授予屏幕录制权限且未通过弹窗确认共享')
    }
    this.localStream = stream

    // The controller already chose WebRTC: the host follows its own plan but always answers. Without a usable
    // relay it stays on host candidates (zero-UDP) or STUN (normal) instead of skipping WebRTC.
    let plan = await this.planMediaPath(Boolean(options.forceTurnRelay))
    if (plan.skipWebRtc) {
      plan = selectMediaPath({
        udpPolicy: plan.udpPolicy,
        relayPolicy: 'no-relay',
        lanSignaled: plan.udpPolicy === 'zero-udp',
        stunServers: PUBLIC_STUN_SERVERS as any,
      })
    }
    const lanOnly = plan.lanHostOnly
    this.lanHostOnly = lanOnly
    this.forceTurnRelay = plan.forceRelay
    const pc = new RTCPeerConnection(rtcConfigFor(plan))
    this.watchRemoteCertificate(pc)
    this.pc = pc
    this.transportPath = plan.initialPath === 'relay-tcp' ? 'p2p-ice' : plan.initialPath
    this.onTransportChange?.(this.transportPath)

    const relayCapKbps = this.activeRelayPolicy?.relayBitrateCapKbps || 4000
    const sdpBounds = this.forceTurnRelay
      ? { start: Math.min(2500, relayCapKbps), min: Math.min(400, relayCapKbps), max: relayCapKbps }
      : { start: 18000, min: 8000, max: 50000 }
    stream.getTracks().forEach((track) => {
      if (track.kind === 'video' && 'contentHint' in track) {
        track.contentHint = 'detail'
      }
      const sender = pc.addTrack(track, stream!)
      if (track.kind === 'video') {
        const params = sender.getParameters()
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}]
        params.encodings[0].maxBitrate = this.forceTurnRelay ? relayCapKbps * 1000 : 16_000_000
        params.encodings[0].maxFramerate = 60
        ;(params.encodings[0] as any).scaleResolutionDownBy = 1
        ;(params.encodings[0] as any).priority = 'high'
        ;(params.encodings[0] as any).networkPriority = 'high'
        ;(params as any).degradationPreference = 'maintain-resolution'
        sender.setParameters(params).catch(() => {
          delete (params as any).degradationPreference
          delete (params.encodings[0] as any).priority
          delete (params.encodings[0] as any).networkPriority
          sender.setParameters(params).catch(() => {})
        })
      }
      // Losing the screen ends the session; losing system audio (output device unplugged or switched) must not.
      if (track.kind === 'video') {
        track.onended = () => {
          this.signaling.send({
            type: 'session:close',
            toClientId: fromClientId,
            sessionId,
          })
          this.cleanup()
        }
      }
    })

    pc.ondatachannel = (ev) => {
      this.bindDataChannel(ev.channel)
    }

    const clearHostDisconnectTimer = () => {
      if (this.hostDisconnectTimer !== null) {
        window.clearTimeout(this.hostDisconnectTimer)
        this.hostDisconnectTimer = null
      }
    }

    const scheduleHostDisconnectCheck = (reason: string, delayMs: number) => {
      if (this.hostDisconnectTimer !== null || this.transportPath === 'relay-tcp') return
      this.hostDisconnectTimer = window.setTimeout(() => {
        this.hostDisconnectTimer = null
        if (this.pc !== pc || this.sessionId !== sessionId) return
        if (
          pc.iceConnectionState === 'disconnected' ||
          pc.iceConnectionState === 'failed' ||
          pc.iceConnectionState === 'closed' ||
          pc.connectionState === 'disconnected' ||
          pc.connectionState === 'failed' ||
          pc.connectionState === 'closed'
        ) {
          this.onHostPeerDisconnected?.(sessionId, fromClientId, reason)
        }
      }, delayMs)
    }

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        clearHostDisconnectTimer()
      } else if (pc.iceConnectionState === 'disconnected') {
        scheduleHostDisconnectCheck('host_ice_disconnected', 18000)
      } else if (pc.iceConnectionState === 'failed' && this.transportPath !== 'relay-tcp') {
        scheduleHostDisconnectCheck('host_ice_failed', 18000)
      } else if (pc.iceConnectionState === 'closed' && this.transportPath !== 'relay-tcp') {
        clearHostDisconnectTimer()
        this.onHostPeerDisconnected?.(sessionId, fromClientId, 'host_ice_closed')
      }
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return
      if (pc.connectionState === 'connected') {
        clearHostDisconnectTimer()
      } else if (pc.connectionState === 'disconnected') {
        scheduleHostDisconnectCheck('host_connection_disconnected', 18000)
      } else if (pc.connectionState === 'failed' && this.transportPath !== 'relay-tcp') {
        scheduleHostDisconnectCheck('host_connection_failed', 18000)
      } else if (pc.connectionState === 'closed' && this.transportPath !== 'relay-tcp') {
        clearHostDisconnectTimer()
        this.onHostPeerDisconnected?.(sessionId, fromClientId, 'host_connection_closed')
      }
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        const init = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate
        if (!isAllowedIceCandidate(init, lanOnly)) return
        this.signaling.send({
          type: 'webrtc:ice',
          toClientId: fromClientId,
          sessionId,
          candidate: init,
        })
      }
    }

    const cleanOffer: RTCSessionDescriptionInit = {
      type: sdp.type,
      sdp: boostVideoSdpBitrate(
        scrubSdpCandidates(sdp.sdp, lanOnly),
        sdpBounds.start,
        sdpBounds.min,
        sdpBounds.max
      ),
    }
    await pc.setRemoteDescription(new RTCSessionDescription(cleanOffer))
    await this.flushPendingRemoteIce(pc, lanOnly)
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    const answerSdp = boostVideoSdpBitrate(
      scrubSdpCandidates(answer.sdp, lanOnly),
      sdpBounds.start,
      sdpBounds.min,
      sdpBounds.max
    )
    const bind = await this.bindingFor('host', 'answer', sessionId, answerSdp, String(sdp?.sdp || ''))
    if (this.pc !== pc) return
    this.signaling.send({
      type: 'webrtc:answer',
      toClientId: fromClientId,
      sessionId,
      sdp: { type: answer.type, sdp: answerSdp },
      ...(bind ? { bind } : {}),
    })
  }

  /**
   * High-Speed Relay TCP WebSocket Mode (zero UDP sockets):
   * captures host MediaStream into JPEG/WebP frames over WebSocket signaling relay,
   * avoiding TUN proxy disruption or strict NAT blockage.
   */
  switchToRelay(side: 'controller' | 'host' = this.role || 'controller') {
    if (this.relayFallbackTimer !== null) {
      window.clearTimeout(this.relayFallbackTimer)
      this.relayFallbackTimer = null
    }
    this.role = side
    this.transportPath = 'relay-tcp'
    this.onTransportChange?.('relay-tcp')

    if (this.pc) {
      try {
        this.pc.close()
      } catch {
        // ignore
      }
      this.pc = null
    }
    this.channels.clear()
    this.resetMediaChannels()

    if (side === 'controller' && this.remoteClientId && this.sessionId) {
      this.sendChannel(STREAMER_CHANNELS.STREAMER, {
        type: 'transport:switch_relay',
        sessionId: this.sessionId,
      })
      this.startRelayStatsPolling()
    } else if (side === 'host') {
      this.startRelayHostCapture()
    }
  }

  private async startRelayHostCapture() {
    this.stopRelayHostCapture()
    if (!this.localStream && window.easyRemoteNative?.isElectron) {
      const src = await window.easyRemoteNative.getCaptureSourceId()
      if (src.ok && src.sourceId) {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            mandatory: this.buildDesktopMandatoryConstraints(
              { sourceId: src.sourceId, width: src.width, height: src.height },
              30
            ),
          } as any,
        })
      }
    }
    if (!this.localStream || !this.remoteClientId) return

    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = this.localStream
    await video.play().catch(() => {})
    this.relayVideoEl = video
    this.relayCanvasEl = document.createElement('canvas')

    const intervalMs = Math.max(40, Math.round(1000 / this.relayFps))
    this.relayCaptureTimer = window.setInterval(() => {
      if (!this.relayVideoEl || !this.relayCanvasEl || !this.remoteClientId) return
      const vw = this.relayVideoEl.videoWidth || 1280
      const vh = this.relayVideoEl.videoHeight || 720
      const scale = Math.min(1, this.relayMaxWidth / vw)
      const tw = Math.max(320, Math.round(vw * scale))
      const th = Math.max(180, Math.round(vh * scale))
      if (this.relayCanvasEl.width !== tw || this.relayCanvasEl.height !== th) {
        this.relayCanvasEl.width = tw
        this.relayCanvasEl.height = th
      }
      const ctx = this.relayCanvasEl.getContext('2d')
      if (!ctx) return
      ctx.drawImage(this.relayVideoEl, 0, 0, tw, th)
      if (!this.relayImageMime) {
        const probe = this.relayCanvasEl.toDataURL('image/webp', this.relayQuality)
        this.relayImageMime = probe.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg'
      }
      const dataUrl = this.relayCanvasEl.toDataURL(this.relayImageMime, this.relayQuality)
      this.relaySeq += 1
      this.signaling.send({
        type: 'relay:frame',
        toClientId: this.remoteClientId,
        sessionId: this.sessionId,
        dataUrl,
        width: tw,
        height: th,
        ts: Date.now(),
        seq: this.relaySeq,
      })
    }, intervalMs)
  }

  private stopRelayHostCapture() {
    if (this.relayCaptureTimer !== null) {
      window.clearInterval(this.relayCaptureTimer)
      this.relayCaptureTimer = null
    }
    if (this.relayVideoEl) {
      this.relayVideoEl.srcObject = null
      this.relayVideoEl = null
    }
    this.relayCanvasEl = null
  }

  handleIncomingRelayFrame(frame: RelayFramePayload) {
    this.relayBytesAccum += frame.dataUrl?.length || 0
    this.relayFramesAccum += 1
    if (this.transportPath !== 'relay-tcp') {
      this.transportPath = 'relay-tcp'
      this.onTransportChange?.('relay-tcp')
      this.startRelayStatsPolling()
    }
    this.onRelayFrame?.(frame)
  }

  private startRelayStatsPolling() {
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer)
    this.relayBytesAccum = 0
    this.relayFramesAccum = 0
    this.relayLastStatsTs = Date.now()
    this.statsTimer = window.setInterval(() => {
      const now = Date.now()
      const dt = Math.max(0.2, (now - this.relayLastStatsTs) / 1000)
      const bitrateMbps = Number(((this.relayBytesAccum * 8) / dt / 1_000_000).toFixed(2))
      const fps = Math.round(this.relayFramesAccum / dt)
      this.relayBytesAccum = 0
      this.relayFramesAccum = 0
      this.relayLastStatsTs = now
      this.onStats?.({
        fps: fps || this.relayFps,
        bitrateMbps,
        rttMs: this.signaling.rttMs || 12,
        jitterMs: 2,
        resolution: `${this.relayMaxWidth}px 中转流`,
        codec: 'JPEG/WebSocket TCP',
        packetsLost: 0,
        routeLabel: '高速中转 TCP 隧道 (零UDP)',
        transportPath: 'relay-tcp',
        activeChannels: Object.values(STREAMER_CHANNELS),
        negotiatedAbilities: this.negotiatedAbilities,
      })
    }, 1000)
  }

  async setHostVideoPaused(paused: boolean) {
    this.hostVideoPaused = Boolean(paused)
    if (paused) {
      if (this.pc && this.role === 'host') {
        const senders = this.pc.getSenders().filter((s) => s.track?.kind === 'video')
        await Promise.all(senders.map((s) => s.replaceTrack(null).catch(() => {})))
      }
      if (this.localStream) {
        for (const track of this.localStream.getVideoTracks()) {
          try {
            track.onended = null
            track.enabled = false
            track.stop()
            this.localStream.removeTrack(track)
          } catch {
            // ignore stop errors
          }
        }
      }
      return
    }
    if (this.pc && this.role === 'host' && (!this.localStream || this.localStream.getVideoTracks().length === 0)) {
      try {
        const freshStream = await this.acquireElectronFullScreenStream(60)
        if (freshStream && !this.hostVideoPaused && this.pc && this.role === 'host') {
          this.carryHostAudio(this.localStream, freshStream)
          const freshAudio = freshStream.getAudioTracks()[0]
          if (freshAudio) {
            // receiver.track.kind names the transceiver's media kind even while its sender has no track.
            const audioSender = this.pc.getTransceivers().find((t) => t.receiver.track?.kind === 'audio')?.sender
            if (audioSender && audioSender.track !== freshAudio) {
              await audioSender.replaceTrack(freshAudio).catch(() => {})
            } else if (!audioSender) {
              freshAudio.stop()
              freshStream.removeTrack(freshAudio)
            }
          }
          this.localStream = freshStream
          const newTrack = freshStream.getVideoTracks()[0]
          if (newTrack) {
            if ('contentHint' in newTrack) newTrack.contentHint = 'detail'
            const videoSender = this.pc.getSenders().find((s) => !s.track || s.track.kind === 'video')
            if (videoSender) {
              await videoSender.replaceTrack(newTrack).catch(() => {})
            }
          }
        } else {
          freshStream?.getTracks().forEach((t) => t.stop())
        }
      } catch {
        // ignore re-acquire error if screen permission revoked
      }
      return
    }
    this.localStream?.getVideoTracks().forEach((track) => {
      track.enabled = true
    })
  }

  configureRelayQuality(quality: VideoQuality, fps: number) {
    const qMap: Record<VideoQuality, number> = {
      speed: 0.45,
      normal: 0.58,
      auto: 0.68,
      hd: 0.76,
      bluray: 0.85,
      original: 0.92,
    }
    this.relayQuality = qMap[quality] ?? 0.68
    this.relayFps = Math.min(30, Math.max(10, Math.round(fps / 2)))
    if (this.relayCaptureTimer !== null && this.role === 'host') {
      this.startRelayHostCapture()
    }
  }

  async applyHostStreamConstraints(opts: {
    width?: number
    height?: number
    fps?: number
    maxBitrateMbps?: number
    followHost?: boolean
  }) {
    let targetWidth = opts.width
    let targetHeight = opts.height
    if (opts.followHost && !targetWidth && !targetHeight) {
      const src = await window.easyRemoteNative?.getCaptureSourceId?.().catch(() => null)
      const rawW = Number(src?.pixelWidth || src?.width || 1920)
      const rawH = Number(src?.pixelHeight || src?.height || 1080)
      const scaleDown = rawW > 3840 ? 3840 / rawW : 1
      targetWidth = Math.max(320, Math.round((rawW * scaleDown) / 2) * 2)
      targetHeight = Math.max(240, Math.round((rawH * scaleDown) / 2) * 2)
    }

    if (targetWidth) this.relayMaxWidth = Math.min(2560, targetWidth)
    if (opts.fps) this.relayFps = Math.min(30, Math.max(10, Math.round(opts.fps / 2)))

    const videoTrack = this.localStream?.getVideoTracks()[0]
    if (videoTrack) {
      const constraints: MediaTrackConstraints = {}
      if (targetWidth && targetHeight) {
        constraints.width = { ideal: targetWidth }
        constraints.height = { ideal: targetHeight }
      }
      if (opts.fps) {
        constraints.frameRate = { ideal: opts.fps, max: opts.fps }
      }
      if (Object.keys(constraints).length > 0) {
        await videoTrack.applyConstraints(constraints).catch(() => {})
      }
    }

    if (this.pc) {
      const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video')
      if (sender) {
        const params = sender.getParameters()
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}]
        }
        if (opts.maxBitrateMbps) {
          params.encodings[0].maxBitrate = Math.round(opts.maxBitrateMbps * 1_000_000)
        }
        if (opts.fps) {
          params.encodings[0].maxFramerate = opts.fps
        }
        await sender.setParameters(params).catch(() => {})
      }
    }
  }

  private async flushPendingRemoteIce(pc: RTCPeerConnection, lanOnly: boolean) {
    if (this.pendingRemoteIce.length === 0) return
    const queued = this.pendingRemoteIce.splice(0, this.pendingRemoteIce.length)
    for (const item of queued) {
      if (item.sessionId && this.sessionId && item.sessionId !== this.sessionId) continue
      if (!isAllowedIceCandidate(item.candidate, lanOnly)) continue
      try {
        await pc.addIceCandidate(new RTCIceCandidate(item.candidate))
      } catch {
        // ignore late/duplicate ICE
      }
    }
  }

  async handleAnswer(sdp: RTCSessionDescriptionInit, sessionId?: string, bind?: unknown) {
    if (!this.pc) return
    if (sessionId && this.sessionId && sessionId !== this.sessionId) return
    const answerPc = this.pc
    // Y1 L2: the answer must be bound by the host and must have seen exactly the offer we sent.
    const ok = await this.bindingAccepted(
      'controller',
      'answer',
      this.sessionId || String(sessionId || ''),
      bind,
      String(sdp?.sdp || ''),
      String(answerPc.localDescription?.sdp || ''),
      false
    )
    if (!ok || this.pc !== answerPc) return
    const lanOnly = this.lanHostOnly
    await this.pc.setRemoteDescription(
      new RTCSessionDescription({
        type: sdp.type,
        sdp: boostVideoSdpBitrate(scrubSdpCandidates(sdp.sdp, lanOnly)),
      })
    )
    await this.flushPendingRemoteIce(this.pc, lanOnly)
  }

  async handleIceCandidate(candidate: RTCIceCandidateInit, sessionId?: string) {
    if (!candidate?.candidate) return
    if (sessionId && this.sessionId && sessionId !== this.sessionId) return
    if (!this.pc || !this.pc.remoteDescription) {
      if (this.pendingRemoteIce.length < 128) {
        this.pendingRemoteIce.push({ sessionId, candidate })
      }
      return
    }
    if (!isAllowedIceCandidate(candidate, this.lanHostOnly)) return
    try {
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate))
    } catch {
      // ignore late/duplicate ICE
    }
  }

  isMediaVideoConnected(): boolean {
    return this.pc?.connectionState === 'connected' && this.isChannelOpen(MEDIA_VIDEO_CHANNEL)
  }

  isChannelOpen(channelName: string): boolean {
    const ch = this.channels.get(channelName)
    return Boolean(ch && ch.readyState === 'open')
  }

  sendChannelDirect(channelName: string, payload: Record<string, any>): boolean {
    const ch = this.channels.get(channelName)
    if (!ch || ch.readyState !== 'open') return false
    if (ch.bufferedAmount > 4_000_000) return false
    try {
      const serialized = JSON.stringify(payload)
      if (serialized.length > 220_000) return false
      ch.send(serialized)
      return true
    } catch {
      return false
    }
  }

  requestChannelRpc<T = any>(
    channelName: string,
    action: string,
    payload: Record<string, any> = {},
    timeoutMs = 15000
  ): Promise<T> {
    const reqId = `dc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    return new Promise<T>((resolve, reject) => {
      const sent = this.sendChannelDirect(channelName, {
        type: 'dc:rpc_request',
        reqId,
        action,
        payload,
      })
      if (!sent) {
        reject(new Error('datachannel_unavailable_or_oversize'))
        return
      }
      const timer = window.setTimeout(() => {
        this.pendingDcRpcs.delete(reqId)
        reject(new Error(`DataChannel RPC ${action} timeout`))
      }, timeoutMs)
      this.pendingDcRpcs.set(reqId, { resolve, reject, timer })
    })
  }

  replyChannelRpc(channelName: string, reqId: string, ok: boolean, dataOrError: any) {
    this.sendChannelDirect(channelName, {
      type: 'dc:rpc_response',
      reqId,
      ok,
      ...(ok ? { data: dataOrError } : { error: String(dataOrError || 'rpc_error') }),
    })
  }

  /** A host session is streaming a desktop capture right now. */
  get hostCaptureActive(): boolean {
    return this.role === 'host' && Boolean(this.localStream?.active)
  }

  async switchHostCaptureDisplay(): Promise<{
    ok: boolean
    width?: number
    height?: number
    error?: string
  }> {
    if (!window.easyRemoteNative?.isElectron) {
      return { ok: false, error: 'not_electron' }
    }
    const src = await window.easyRemoteNative.getCaptureSourceId()
    if (!src.ok || !src.sourceId) {
      return { ok: false, error: src.error || 'no_capture_source' }
    }
    // Chromium hands a new request for a source that is still being captured the running capture device, frame
    // size included: after the display changed mode (a controller rotating its display) the stream would keep the
    // old size. Same source: release the old capture first (a brief gap in video instead of a wrong-sized one).
    const oldVideo = this.localStream?.getVideoTracks()[0]
    if (oldVideo && oldVideo.readyState === 'live' && oldVideo.getSettings().deviceId === src.sourceId) {
      this.localStream?.getTracks().forEach((t) => t.stop())
    }
    const nextStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: this.buildDesktopMandatoryConstraints(
          {
            sourceId: src.sourceId,
            width: src.width,
            height: src.height,
            pixelWidth: src.pixelWidth,
            pixelHeight: src.pixelHeight,
          },
          60
        ),
      } as any,
    })
    const newTrack = nextStream.getVideoTracks()[0]
    if (!newTrack) return { ok: false, error: 'no_video_track' }
    if ('contentHint' in newTrack) newTrack.contentHint = 'detail'

    const oldStream = this.localStream
    this.carryHostAudio(oldStream, nextStream)
    this.localStream = nextStream

    if (this.pc) {
      const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video')
      if (sender) {
        await sender.replaceTrack(newTrack)
      }
    }
    if (oldStream) {
      const kept = new Set(nextStream.getTracks())
      oldStream.getTracks().forEach((t) => {
        if (!kept.has(t)) t.stop()
      })
    }
    if (this.transportPath === 'relay-tcp' && this.role === 'host') {
      this.startRelayHostCapture()
    }
    return { ok: true, width: src.width, height: src.height }
  }

  sendChannel(channelName: string, payload: Record<string, any>) {
    const ch = this.channels.get(channelName)
    if (ch && ch.readyState === 'open') {
      try {
        const serialized = JSON.stringify(payload)
        if (serialized.length <= 220_000) {
          ch.send(serialized)
          return true
        }
      } catch {
        // fall through to signaling
      }
    }
    if (this.remoteClientId) {
      this.signaling.send({
        type: 'relay:channel',
        toClientId: this.remoteClientId,
        sessionId: this.sessionId,
        channel: channelName,
        payload,
      })
      return true
    }
    return false
  }

  sendControl(payload: Record<string, any>) {
    const isMouseMove = payload?.type === 'mouse_move' || payload?.type === 'mouse_move_relative'
    if (isMouseMove) {
      const moveCh = this.channels.get(STREAMER_CHANNELS.MOUSE_MOVE)
      if (moveCh && moveCh.readyState === 'open') {
        if (moveCh.bufferedAmount > 65_536) {
          return true
        }
        return this.sendChannel(STREAMER_CHANNELS.MOUSE_MOVE, payload)
      }
    }
    return this.sendChannel(STREAMER_CHANNELS.CONTROL, payload)
  }

  setFecLossRate(lossRate: number) {
    const clean = Number(lossRate)
    this.fecLossRate = Number.isFinite(clean) ? Math.max(0, Math.min(0.5, clean)) : 0
  }

  sendBinaryMediaFrame(
    packetType: number,
    codecId: number,
    timestampMs: number,
    bytes: Uint8Array,
    streamId = 'main-remote'
  ): boolean {
    const isVideo = streamId === 'main-remote' && packetType >= 1 && packetType <= 3
    const media = this.channels.get(MEDIA_VIDEO_CHANNEL)
    const state = this.pc?.connectionState
    if (state === 'failed' || state === 'disconnected' || state === 'closed') return false
    const binary = this.channels.get(STREAMER_CHANNELS.BINARY)
    const reliable = binary?.readyState === 'open' ? binary : this.channels.get(STREAMER_CHANNELS.STREAMER)
    const ch = isVideo && media?.readyState === 'open' ? media : reliable
    if (!ch || ch.readyState !== 'open') return false

    // Preserve keyframes/audio. A dropped delta on the video channel consumes its
    // sequence number so the receiver can discard dependent frames immediately.
    const seq = ch === media ? ++this.videoSeq : ++this.binaryMediaSeq
    const now = performance.now()
    const baseBackpressureBytes = 256 * 1024
    const maxBufferBytes =
      now - this.lastKeyframeSentAt < 120
        ? Math.max(baseBackpressureBytes, Math.min(1024 * 1024, this.lastKeyframeBytes + 128 * 1024))
        : baseBackpressureBytes
    if (packetType === 2) {
      if (ch.bufferedAmount > maxBufferBytes || this.congestedVideoChannel === ch || this.videoDropWaitingKeyframe) {
        if (ch.bufferedAmount > maxBufferBytes) {
          this.congestedVideoChannel = ch
        }
        this.videoDropWaitingKeyframe = true
        return true
      }
    } else if (packetType === 1 && isVideo) {
      this.lastKeyframeBytes = bytes.byteLength
      this.lastKeyframeSentAt = now
      this.videoDropWaitingKeyframe = false
      if (this.congestedVideoChannel === ch) {
        this.congestedVideoChannel = null
      }
    }
    try {
      const maxMessage = this.pc?.sctp?.maxMessageSize
      const chunkBytes = maxMessage
        ? Math.min(BINARY_MEDIA_FRAG_CHUNK_BYTES, maxMessage - BINARY_MEDIA_FRAG_HEADER_BYTES)
        : BINARY_MEDIA_FRAG_CHUNK_BYTES
      const chunks = splitWebRtcBinaryFragmentsWithFec(
        packetType,
        codecId,
        timestampMs,
        bytes,
        seq,
        this.fecLossRate,
        chunkBytes
      )
      for (const chunk of chunks) {
        ch.send(chunk)
      }
      return true
    } catch {
      if (ch.readyState !== 'open') return false
      if (isVideo) {
        this.videoDropWaitingKeyframe = true
        this.requestMediaKeyframe()
      }
      return isVideo // never replay a partially sent frame over signaling
    }
  }

  requestMediaKeyframe() {
    if (this.keyframeTimer !== undefined || this.congestedVideoChannel || !this.role) return
    const delay = 250 - (performance.now() - this.lastKeyframeRequest)
    if (delay > 0) {
      this.keyframeTimer = window.setTimeout(() => {
        this.keyframeTimer = undefined
        this.requestMediaKeyframe()
      }, delay)
      return
    }
    this.lastKeyframeRequest = performance.now()
    if (this.role === 'host') this.onLocalKeyframeRequest?.()
    else this.sendControl({ type: 'request_keyframe' })
  }

  private resetMediaChannels() {
    this.videoReassembler.clear()
    this.binaryReassembler.clear()
    this.congestedVideoChannel = null
    this.videoDropWaitingKeyframe = false
    this.lastKeyframeBytes = 0
    this.lastKeyframeSentAt = -Infinity
    window.clearTimeout(this.keyframeTimer)
    this.keyframeTimer = undefined
    this.lastKeyframeRequest = -Infinity
  }

  private bindDataChannel(dc: RTCDataChannel) {
    dc.binaryType = 'arraybuffer'
    this.channels.set(dc.label, dc)
    const isVideo = dc.label === MEDIA_VIDEO_CHANNEL
    if (isVideo || dc.label === STREAMER_CHANNELS.BINARY || dc.label === STREAMER_CHANNELS.STREAMER) {
      dc.bufferedAmountLowThreshold = 64 * 1024
      dc.onbufferedamountlow = () => {
        if (this.congestedVideoChannel !== dc) return
        this.congestedVideoChannel = null
        this.requestMediaKeyframe()
      }
      dc.onclose = () => {
        if (this.channels.get(dc.label) !== dc) return
        if (this.congestedVideoChannel === dc) this.congestedVideoChannel = null
        if (isVideo) {
          this.videoReassembler.clear()
          if (this.role === 'host') this.requestMediaKeyframe()
        }
      }
    }
    if (isVideo) {
      this.videoReassembler.clear()
      const onOpen = () => {
        if (this.role === 'host' && this.channels.get(dc.label) === dc) {
          this.congestedVideoChannel = null
          this.requestMediaKeyframe()
        }
      }
      dc.onopen = onOpen
      if (dc.readyState === 'open') onOpen()
    }
    dc.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
        const buf =
          ev.data instanceof ArrayBuffer
            ? ev.data
            : new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
        if (this.channels.get(dc.label) !== dc || (isVideo && this.role !== 'controller')) return
        const assembled = (isVideo ? this.videoReassembler : this.binaryReassembler).push(buf)
        if (assembled) {
          this.onBinaryMediaPacket?.({
            streamId: 'main-remote',
            ...assembled,
          })
        }
        return
      }
      if (isVideo) return
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.type === 'transport:switch_relay' && this.role === 'host') {
          this.switchToRelay('host')
          return
        }
        if (msg.type === 'negotiate:info') {
          this.onNegotiate?.(msg)
          return
        }
        if (msg.type === 'dc:rpc_request' && msg.reqId && msg.action) {
          this.onChannelRpc?.(msg.reqId, dc.label, msg.action, msg.payload || {})
          return
        }
        if (msg.type === 'dc:rpc_response' && msg.reqId) {
          const pending = this.pendingDcRpcs.get(msg.reqId)
          if (pending) {
            window.clearTimeout(pending.timer)
            this.pendingDcRpcs.delete(msg.reqId)
            if (msg.ok) pending.resolve(msg.data)
            else pending.reject(new Error(msg.error || 'dc_rpc_failed'))
          }
          return
        }
        if (msg.type === 'dc:media_packet') {
          this.onBinaryMediaPacket?.(msg)
          return
        }
        if (msg.type === 'dc:mic_audio' && msg.base64) {
          this.onMicAudioPacket?.({ base64: msg.base64, sampleRate: Number(msg.sampleRate || 16000) })
          return
        }
        this.onControlMessage?.(msg, dc.label)
      } catch {
        // ignore invalid payload
      }
    }
    dc.onclose = () => {
      if (
        this.role === 'host' &&
        dc.label === STREAMER_CHANNELS.CONTROL &&
        this.transportPath !== 'relay-tcp' &&
        this.pc &&
        this.sessionId &&
        this.remoteClientId &&
        this.pc.connectionState !== 'connected'
      ) {
        const expectedSessionId = this.sessionId
        const expectedRemoteId = this.remoteClientId
        const expectedPc = this.pc
        if (this.hostDisconnectTimer === null) {
          this.hostDisconnectTimer = window.setTimeout(() => {
            this.hostDisconnectTimer = null
            if (
              this.pc === expectedPc &&
              this.sessionId === expectedSessionId &&
              this.pc.connectionState !== 'connected'
            ) {
              this.onHostPeerDisconnected?.(expectedSessionId, expectedRemoteId, 'host_channel_closed')
            }
          }, 15000)
        }
      }
    }
  }

  private startStatsPolling(pc: RTCPeerConnection) {
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer)
    this.lastBytes = 0
    this.lastTs = Date.now()
    this.lastPacketsLost = 0
    this.lastPacketsRecv = 0
    this.statsTimer = window.setInterval(async () => {
      if (this.transportPath === 'relay-tcp') return
      if (this.role === 'host' && this.hostVideoPaused) return
      try {
        const report = await pc.getStats()
        let fps = 60
        let bitrateMbps = 0
        let rttMs = 8
        let jitterMs = 0
        let resolution = '1920×1080'
        let codec = 'H.264/VP8 WebRTC'
        let packetsLost = 0
        let packetsReceived = 0
        let selectedPairId = ''
        let nominatedPairId = ''

        report.forEach((stat: any) => {
          if (stat.type === 'transport' && stat.selectedCandidatePairId) selectedPairId = stat.selectedCandidatePairId
          if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
            if (typeof stat.framesPerSecond === 'number') fps = Math.round(stat.framesPerSecond)
            if (typeof stat.jitter === 'number') jitterMs = Number((stat.jitter * 1000).toFixed(1))
            if (stat.frameWidth && stat.frameHeight) {
              resolution = `${stat.frameWidth}×${stat.frameHeight}`
            }
            if (typeof stat.packetsLost === 'number') packetsLost = stat.packetsLost
            if (typeof stat.packetsReceived === 'number') packetsReceived = stat.packetsReceived
            const now = Date.now()
            const dt = (now - this.lastTs) / 1000
            if (dt > 0.2 && typeof stat.bytesReceived === 'number') {
              const diff = Math.max(0, stat.bytesReceived - this.lastBytes)
              bitrateMbps = Number(((diff * 8) / dt / 1_000_000).toFixed(2))
              this.lastBytes = stat.bytesReceived
              this.lastTs = now
            }
          }
          if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') nominatedPairId = stat.id
          if (stat.type === 'codec' && typeof stat.mimeType === 'string' && stat.mimeType.includes('video')) {
            codec = stat.mimeType.replace('video/', '').toUpperCase()
          }
        })

        const hasBaseline = this.lastPacketsRecv > 0
        const deltaLost = hasBaseline ? Math.max(0, packetsLost - this.lastPacketsLost) : 0
        const deltaRecv = hasBaseline ? Math.max(0, packetsReceived - this.lastPacketsRecv) : 0
        this.lastPacketsLost = packetsLost
        this.lastPacketsRecv = packetsReceived
        const totalDelta = deltaRecv + deltaLost
        const deltaLossRate = totalDelta > 0 ? deltaLost / totalDelta : 0

        const pair = report.get(selectedPairId || nominatedPairId)
        const lCand = pair && report.get(pair.localCandidateId)
        const rCand = pair && report.get(pair.remoteCandidateId)
        const iceRttMs = typeof pair?.currentRoundTripTime === 'number'
          ? Math.round(pair.currentRoundTripTime * 1000)
          : undefined
        if (iceRttMs !== undefined) rttMs = iceRttMs
        const isTurnPair =
          this.transportPath === 'relay-turn' ||
          lCand?.candidateType === 'relay' ||
          rCand?.candidateType === 'relay'
        const effectivePath: TransportPath = isTurnPair ? 'relay-turn' : this.transportPath
        if (this.softBweEnabled && this.role === 'controller' && effectivePath !== 'relay-turn') {
          const step = computeSoftBweStep(this.softBweState, { deltaLossRate, rttMs, jitterMs })
          this.softBweState = step.state
          if (step.changed) {
            this.onSoftBweChange?.(step.targetMbps, step.reason)
            this.sendChannel(STREAMER_CHANNELS.STREAMER, {
              type: 'stream:reconfigure',
              maxBitrateMbps: step.targetMbps,
              bweReason: step.reason,
            })
          }
        }
        if (isTurnPair && this.role === 'host' && !this.relayCapApplied) {
          this.relayCapApplied = true
          const capKbps = this.activeRelayPolicy?.relayBitrateCapKbps || 4000
          const sender = pc.getSenders().find((s) => s.track?.kind === 'video')
          if (sender) {
            const p = sender.getParameters()
            if (!p.encodings || p.encodings.length === 0) p.encodings = [{}]
            p.encodings[0].maxBitrate = capKbps * 1000
            sender.setParameters(p).catch(() => {})
          }
        }
        const routeLabel =
          lCand?.address && rCand?.address
            ? isTurnPair
              ? `TURN 中继 (${lCand.address} ↔ ${rCand.address})`
              : `${lCand.address} ↔ ${rCand.address}`
            : isTurnPair
              ? 'Coturn TURN 加密中继'
              : undefined
        const openCh = Array.from(this.channels.values())
          .filter((c) => c.readyState === 'open')
          .map((c) => c.label)

        this.onStats?.({
          fps,
          bitrateMbps,
          rttMs,
          jitterMs,
          resolution,
          codec,
          packetsLost,
          routeLabel,
          transportPath: effectivePath,
          iceProtocol: lCand?.protocol,
          iceRttMs,
          activeChannels: openCh.length > 0 ? openCh : Object.values(STREAMER_CHANNELS),
          negotiatedAbilities: this.negotiatedAbilities,
        })
      } catch {
        // ignore stats error on teardown
      }
    }, 1000)
  }

  async startControllerMicCapture(): Promise<void> {
    this.stopControllerMicCapture()
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      video: false,
    })
    this.micStream = stream
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
    const ctx = new AudioCtx({ sampleRate: 16000 })
    this.micAudioCtx = ctx
    const src = ctx.createMediaStreamSource(stream)
    const proc = ctx.createScriptProcessor(2048, 1, 1)
    this.micProcessor = proc
    proc.onaudioprocess = (ev) => {
      const f32 = ev.inputBuffer.getChannelData(0)
      const pcm = new Int16Array(f32.length)
      for (let i = 0; i < f32.length; i++) {
        const s = Math.max(-1, Math.min(1, f32[i]))
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff
      }
      const bytes = new Uint8Array(pcm.buffer)
      let bin = ''
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
      const b64 = btoa(bin)
      const payload = { type: 'dc:mic_audio', sampleRate: ctx.sampleRate || 16000, base64: b64 }
      if (!this.sendChannelDirect(STREAMER_CHANNELS.BINARY, payload) && this.remoteClientId) {
        this.signaling.send({
          type: 'relay:channel',
          toClientId: this.remoteClientId,
          channel: STREAMER_CHANNELS.BINARY,
          payload,
        })
      }
    }
    src.connect(proc)
    proc.connect(ctx.destination)
  }

  stopControllerMicCapture() {
    if (this.micProcessor) {
      try {
        this.micProcessor.disconnect()
      } catch {
        // ignore
      }
      this.micProcessor = null
    }
    if (this.micAudioCtx) {
      this.micAudioCtx.close().catch(() => {})
      this.micAudioCtx = null
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop())
      this.micStream = null
    }
  }

  markKickedOut() {
    this.isKickedOut = true
    if (this.iceRestartTimer !== null) {
      window.clearTimeout(this.iceRestartTimer)
      this.iceRestartTimer = null
    }
    if (this.hostDisconnectTimer !== null) {
      window.clearTimeout(this.hostDisconnectTimer)
      this.hostDisconnectTimer = null
    }
    if (this.controllerDisconnectUiTimer !== null) {
      window.clearTimeout(this.controllerDisconnectUiTimer)
      this.controllerDisconnectUiTimer = null
    }
    if (this.relayFallbackTimer !== null) {
      window.clearTimeout(this.relayFallbackTimer)
      this.relayFallbackTimer = null
    }
    this.cleanup()
  }

  cleanup() {
    this.stopControllerMicCapture()
    if (this.iceRestartTimer !== null) {
      window.clearTimeout(this.iceRestartTimer)
      this.iceRestartTimer = null
    }
    if (this.hostDisconnectTimer !== null) {
      window.clearTimeout(this.hostDisconnectTimer)
      this.hostDisconnectTimer = null
    }
    if (this.controllerDisconnectUiTimer !== null) {
      window.clearTimeout(this.controllerDisconnectUiTimer)
      this.controllerDisconnectUiTimer = null
    }
    this.iceRestartAttempts = 0
    this.iceRestartInFlight = false
    this.hostVideoPaused = false
    this.lastPacketsLost = 0
    this.lastPacketsRecv = 0
    if (this.relayFallbackTimer !== null) {
      window.clearTimeout(this.relayFallbackTimer)
      this.relayFallbackTimer = null
    }
    this.stopRelayHostCapture()
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer)
      this.statsTimer = null
    }
    for (const pending of this.pendingDcRpcs.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error('webrtc_session_closed'))
    }
    this.pendingDcRpcs.clear()
    for (const ch of this.channels.values()) {
      try {
        ch.close()
      } catch {
        // ignore
      }
    }
    this.channels.clear()
    this.resetMediaChannels()
    if (this.pc) {
      this.pc.close()
      this.pc = null
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => {
        t.onended = null
        t.stop()
      })
      this.localStream = null
    }
    this.pendingRemoteIce = []
    this.remoteClientId = null
    this.sessionId = null
    this.role = null
    this.forceTurnRelay = false
    this.lanHostOnly = false
    this.relayCapApplied = false
    this.negotiatedAbilities = {}
  }
}
