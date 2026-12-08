import { PeerPoolEntrySummary } from '../types/remote'
import { RegisterPayload, RemotePeerSummary, SignalingClient } from './signalingClient'

interface PoolEntry {
  wsUrl: string
  client: SignalingClient
  peers: RemotePeerSummary[]
  hostClientId?: string
  hostName?: string
  /** The endpoint's descriptor of its own device (`registered.host` / `host:update`), when it is an endpoint. */
  host?: RemotePeerSummary
  connected: boolean
  rttMs: number
  lastUsedAt: number
  unsubMsg: () => void
  unsubStatus: () => void
  inFlightAcquire?: Promise<{ client: SignalingClient; wsUrl: string; peer: RemotePeerSummary | null }>
}

export function normalizeDirectWsUrl(raw: string): string {
  const clean = String(raw || '').trim()
  if (!clean) return ''
  try {
    const withProto = /^[a-z]+:\/\//i.test(clean) ? clean : `ws://${clean}`
    const u = new URL(withProto)
    if (u.protocol === 'http:') u.protocol = 'ws:'
    else if (u.protocol === 'https:') u.protocol = 'wss:'
    else if (u.protocol !== 'ws:' && u.protocol !== 'wss:') u.protocol = 'ws:'
    if (!u.port) u.port = u.protocol === 'wss:' ? '443' : '9446'
    u.pathname = u.pathname === '/' ? '' : u.pathname
    return u.toString().replace(/\/+$/, '')
  } catch {
    return clean.replace(/\/+$/, '')
  }
}

export function wsUrlToHttpBase(wsUrl: string): string {
  try {
    const u = new URL(wsUrl)
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
    u.pathname = ''
    u.search = ''
    return u.toString().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export class PeerTransportPool {
  private entries = new Map<string, PoolEntry>()
  private registerPayload: RegisterPayload | null = null
  private lowPowerMode = false
  private onPeerMessage: (msg: Record<string, any>, client: SignalingClient) => void
  private onPoolChange?: (entries: PeerPoolEntrySummary[]) => void
  private refuseUrl?: (normalizedUrl: string) => boolean

  constructor(opts: {
    onPeerMessage: (msg: Record<string, any>, client: SignalingClient) => void
    onPoolChange?: (entries: PeerPoolEntrySummary[]) => void
    /**
     * URLs the pool must not dial. Pool links carry no credentials, so the user's authority hub (cloud /
     * self-hosted) belongs here: it would refuse them with 4001 and the socket would keep reconnecting.
     */
    refuseUrl?: (normalizedUrl: string) => boolean
  }) {
    this.onPeerMessage = opts.onPeerMessage
    this.onPoolChange = opts.onPoolChange
    this.refuseUrl = opts.refuseUrl
  }

  private emitPoolChange() {
    this.onPoolChange?.(this.getEntries())
  }

  setRegisterPayload(payload: RegisterPayload) {
    // Keep direct peer connections ephemeral so connecting to a peer never pollutes its device directory.
    const ephemeralPayload: RegisterPayload = { ...payload, ephemeral: true }
    this.registerPayload = ephemeralPayload
    for (const entry of this.entries.values()) {
      entry.client.setRegisterPayload(ephemeralPayload)
    }
  }

  setLowPowerMode(enabled: boolean) {
    this.lowPowerMode = Boolean(enabled)
    for (const entry of this.entries.values()) {
      entry.client.setLowPowerMode(this.lowPowerMode)
    }
  }

  getEntries(): PeerPoolEntrySummary[] {
    return Array.from(this.entries.values()).map((e) => ({
      wsUrl: e.wsUrl,
      connected: e.connected,
      rttMs: e.rttMs,
      hostClientId: e.hostClientId,
      hostName: e.hostName,
      hostStatus: e.host?.status as PeerPoolEntrySummary['hostStatus'],
      hostControlledBy: e.host?.controlledBy || undefined,
      hostControlledByClientId: e.host?.controlledByClientId || undefined,
      hostControlledSince: Number(e.host?.controlledSince) > 0 ? Number(e.host?.controlledSince) : undefined,
      lastUsedAt: e.lastUsedAt,
    }))
  }

  getClientByUrl(wsUrl: string): SignalingClient | null {
    const normalized = normalizeDirectWsUrl(wsUrl)
    const entry = normalized ? this.entries.get(normalized) : undefined
    if (!entry) return null
    entry.lastUsedAt = Date.now()
    return entry.client
  }

  getClientForRemotePeer(remoteClientId: string): SignalingClient | null {
    const targetId = String(remoteClientId || '').trim()
    if (!targetId) return null
    for (const entry of this.entries.values()) {
      if (entry.hostClientId === targetId || entry.peers.some((p) => p.clientId === targetId)) {
        entry.lastUsedAt = Date.now()
        return entry.client
      }
    }
    return null
  }

  private pickBestPeer(
    entry: PoolEntry,
    opts?: { preferredCodeId?: string; preferredPublicKeyHex?: string; selfClientId?: string }
  ): RemotePeerSummary | null {
    const selfId = opts?.selfClientId || this.registerPayload?.clientId || ''
    const cleanCode = String(opts?.preferredCodeId || '').replace(/\s+/g, '')
    const cleanPub = String(opts?.preferredPublicKeyHex || '').trim().toLowerCase()
    const candidates = entry.peers.filter((p) => p && p.clientId && p.clientId !== selfId)
    if (candidates.length === 0) return null
    return (
      (cleanPub && candidates.find((p) => String(p.publicKeyHex || '').toLowerCase() === cleanPub)) ||
      (cleanCode && candidates.find((p) => String(p.codeId || '').replace(/\s+/g, '') === cleanCode)) ||
      (entry.hostClientId && candidates.find((p) => p.clientId === entry.hostClientId)) ||
      candidates.find((p) => p.runtime === 'electron') ||
      candidates[0]
    )
  }

  private getOrCreateEntry(normalizedUrl: string): PoolEntry {
    const existing = this.entries.get(normalizedUrl)
    if (existing) return existing

    const client = new SignalingClient(normalizedUrl, '', '')
    if (this.registerPayload) {
      client.setRegisterPayload(this.registerPayload)
    }
    client.setLowPowerMode(this.lowPowerMode)

    const entry: PoolEntry = {
      wsUrl: normalizedUrl,
      client,
      peers: [],
      connected: false,
      rttMs: 0,
      lastUsedAt: Date.now(),
      unsubMsg: () => {},
      unsubStatus: () => {},
    }

    entry.unsubMsg = client.onMessage((msg) => {
      entry.lastUsedAt = Date.now()
      // A LAN endpoint describes only its own device: take it directly, no peer list needed.
      if ((msg.type === 'registered' || msg.type === 'host:update') && msg.host?.clientId) {
        entry.host = msg.host as RemotePeerSummary
        entry.peers = [entry.host]
        entry.hostClientId = entry.host.clientId
        entry.hostName = entry.host.name
        this.emitPoolChange()
        if (msg.type === 'host:update') return
      }
      if (msg.type === 'peers:list' && entry.host) {
        // Compat single-entry list from an endpoint: the descriptor above already covers it.
        return
      }
      if (msg.type === 'peers:list') {
        entry.peers = Array.isArray(msg.peers) ? msg.peers : []
        const host = this.pickBestPeer(entry)
        if (host) {
          entry.hostClientId = host.clientId
          entry.hostName = host.name
        }
        this.emitPoolChange()
        return
      }
      this.onPeerMessage(msg, client)
    })

    entry.unsubStatus = client.onStatusChange((connected, rttMs) => {
      entry.connected = connected
      entry.rttMs = rttMs
      this.emitPoolChange()
    })

    this.entries.set(normalizedUrl, entry)
    client.connect()
    this.emitPoolChange()
    return entry
  }

  async acquire(
    wsUrl: string,
    opts?: {
      timeoutMs?: number
      preferredCodeId?: string
      preferredPublicKeyHex?: string
      selfClientId?: string
    }
  ): Promise<{ client: SignalingClient; wsUrl: string; peer: RemotePeerSummary | null }> {
    const normalized = normalizeDirectWsUrl(wsUrl)
    if (!normalized) {
      throw new Error('无效的直连地址')
    }
    if (this.refuseUrl?.(normalized)) {
      throw new Error('该地址是本账号的云端信令，已由主信令通道连接，不再单独直连')
    }
    const entry = this.getOrCreateEntry(normalized)
    entry.lastUsedAt = Date.now()

    const alreadyPeer = this.pickBestPeer(entry, opts)
    if (entry.client.connected && alreadyPeer) {
      return { client: entry.client, wsUrl: normalized, peer: alreadyPeer }
    }
    if (!entry.client.connected) {
      entry.client.connect()
    }
    if (entry.inFlightAcquire) {
      return entry.inFlightAcquire
    }

    const timeoutMs = Math.max(1500, Number(opts?.timeoutMs || 6500))
    const acquirePromise = (async () => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (entry.client.connected) {
          const matched = this.pickBestPeer(entry, opts)
          if (matched) {
            entry.hostClientId = matched.clientId
            entry.hostName = matched.name
            return { client: entry.client, wsUrl: normalized, peer: matched }
          }
        }
        await new Promise((r) => window.setTimeout(r, 120))
      }

      if (entry.client.connected) {
        // Fallback: inspect HTTP /health for primary hostPeer if peers:list has not arrived yet
        const httpBase = wsUrlToHttpBase(normalized)
        if (httpBase) {
          try {
            const res = await fetch(`${httpBase}/health`, { signal: AbortSignal.timeout(1200) })
            const json = await res.json().catch(() => null)
            if (json?.hostPeer?.clientId) {
              const synthetic: RemotePeerSummary = {
                clientId: String(json.hostPeer.clientId),
                codeId: String(json.hostPeer.codeId || ''),
                name: String(json.hostPeer.name || json.deviceName || 'Polaris Peer'),
                os: json.hostPeer.os || json.os || 'macos',
                runtime: json.hostPeer.runtime || 'electron',
                publicKeyHex: json.hostPeer.publicKeyHex || json.publicKeyHex,
                fingerprint: json.hostPeer.fingerprint || json.fingerprint,
                workspaceId: json.hostPeer.workspaceId || json.workspaceId,
                specs: json.hostPeer.specs || {},
                monitors: Array.isArray(json.hostPeer.monitors) ? json.hostPeer.monitors : [],
                allowAssist: Boolean(json.hostPeer.allowAssist),
                capabilities: json.hostPeer.capabilities || { screenCapture: true, inputInjection: true },
                directEndpoints: Array.isArray(json.directEndpoints) ? json.directEndpoints : undefined,
                status: json.hostPeer.status || 'online',
                ip: json.hostPeer.ip || '',
                connectedAt: Date.now(),
              }
              entry.hostClientId = synthetic.clientId
              entry.hostName = synthetic.name
              return { client: entry.client, wsUrl: normalized, peer: synthetic }
            }
          } catch {
            // ignore /health fallback error
          }
        }
      }

      return {
        client: entry.client,
        wsUrl: normalized,
        peer: this.pickBestPeer(entry, opts),
      }
    })()

    entry.inFlightAcquire = acquirePromise
    try {
      return await acquirePromise
    } finally {
      if (entry.inFlightAcquire === acquirePromise) {
        entry.inFlightAcquire = undefined
      }
    }
  }

  releaseUrl(wsUrl: string) {
    const normalized = normalizeDirectWsUrl(wsUrl)
    const entry = normalized ? this.entries.get(normalized) : undefined
    if (!entry) return
    entry.unsubMsg()
    entry.unsubStatus()
    entry.client.dispose()
    this.entries.delete(normalized)
    this.emitPoolChange()
  }

  pruneIdle(activeUrls: Set<string>, maxIdleMs = 10 * 60 * 1000) {
    const now = Date.now()
    let changed = false
    for (const [url, entry] of this.entries.entries()) {
      if (activeUrls.has(url)) {
        entry.lastUsedAt = now
        continue
      }
      if (now - entry.lastUsedAt > maxIdleMs && !entry.inFlightAcquire) {
        entry.unsubMsg()
        entry.unsubStatus()
        entry.client.dispose()
        this.entries.delete(url)
        changed = true
      }
    }
    if (changed) this.emitPoolChange()
  }

  dispose() {
    for (const entry of this.entries.values()) {
      entry.unsubMsg()
      entry.unsubStatus()
      entry.client.dispose()
    }
    this.entries.clear()
    this.emitPoolChange()
  }
}
