import { createMessageOpenerWeb, createMessageSealerWeb } from './tunnelCryptoWeb.mjs'

/**
 * Y1 / L3b (networking.md D7): session traffic that falls back to the hub (relay frames and channels, tool RPCs and
 * events, negotiation info) is sealed end to end once a session with that peer is bound. The hub still sees what it
 * routes on (type, toClientId, sessionId, requestId); everything else travels as one AES-GCM sealed JSON body, and the
 * routing fields are repeated inside it so the hub cannot move a body onto another request or session.
 *
 * One registry per renderer, shared by every hub client (authority hub, LAN hub over IPC, per-slot direct hubs), keyed
 * by the peer's clientId. While a peer is registered, everything to and from it runs through one ordered chain per
 * direction, so sealing (async WebCrypto) never reorders messages. A sealable message from a registered peer that
 * arrives in the clear is dropped: the hub cannot downgrade a bound session. The one exception is a failed
 * channel:rpc_response, which the hub itself sends when a peer is offline or not allowed; it carries no data.
 *
 * Sealed messages that arrive before this side has registered the peer (the host seals as soon as it accepts; the
 * controller registers once it has checked the accept) are held briefly and opened on registration.
 */

export const SEALED_SIGNAL_TYPES = new Set([
  'relay:frame',
  'relay:channel',
  'channel:rpc',
  'channel:rpc_response',
  'channel:event',
  'negotiate:info',
])
export const SIGNAL_SEAL_VERSION = 1
const CLEAR_FIELDS = ['type', 'toClientId', 'sessionId', 'requestId']
const HOLD_MS = 10_000
const HOLD_MAX = 256

const header = (msg) => ({
  type: String(msg.type || ''),
  sessionId: String(msg.sessionId || ''),
  requestId: String(msg.requestId || ''),
})

export function createSignalSealRegistry({ now = () => Date.now(), onReject = () => {} } = {}) {
  /** peerClientId -> { sessionId, sealer, opener } */
  const peers = new Map()
  const outChains = new Map()
  const inChains = new Map()
  /** peerClientId -> [{ at, msg, deliver }] sealed messages that arrived before registration */
  const held = new Map()

  const chain = (map, peer, step) => {
    const next = (map.get(peer) || Promise.resolve()).then(step).catch(() => {})
    map.set(peer, next)
    next.then(() => {
      if (map.get(peer) === next) map.delete(peer)
    })
    return next
  }

  async function seal(entry, msg) {
    const clear = {}
    const body = {}
    for (const [k, v] of Object.entries(msg)) {
      if (CLEAR_FIELDS.includes(k)) clear[k] = v
      else body[k] = v
    }
    const sealed = await entry.sealer.seal(JSON.stringify({ h: header(msg), b: body }))
    return { ...clear, sv: SIGNAL_SEAL_VERSION, sealed }
  }

  async function open(entry, msg) {
    const text = await entry.opener.open(msg.sealed)
    if (text == null) return null
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    const h = parsed?.h || {}
    const want = header(msg)
    if (h.type !== want.type || h.sessionId !== want.sessionId || h.requestId !== want.requestId) return null
    const out = { ...(parsed.b && typeof parsed.b === 'object' ? parsed.b : {}) }
    // Routing fields and the hub's stamps come from the envelope, never from the body.
    for (const [k, v] of Object.entries(msg)) {
      if (k !== 'sealed' && k !== 'sv') out[k] = v
    }
    return out
  }

  function handleIn(peer, msg, deliver) {
    const entry = peers.get(peer)
    if (!entry) return
    return chain(inChains, peer, async () => {
      if (msg.sealed) {
        const opened = await open(entry, msg)
        if (opened) deliver(opened)
        else onReject({ peer, type: msg.type, reason: 'seal-open-failed' })
        return
      }
      if (SEALED_SIGNAL_TYPES.has(msg.type)) {
        if (msg.type === 'channel:rpc_response' && !msg.ok) deliver(msg)
        else onReject({ peer, type: msg.type, reason: 'plaintext-on-bound-session' })
        return
      }
      deliver(msg)
    })
  }

  return {
    /** Registers a bound session's seal keys for one peer. role is this side's role in that session. */
    async register(peerClientId, sessionId, role, keys) {
      const peer = String(peerClientId || '')
      if (!peer || !keys?.c2h || !keys?.h2c) throw new Error('seal-keys-missing')
      const out = role === 'host' ? 'h2c' : 'c2h'
      const inn = role === 'host' ? 'c2h' : 'h2c'
      const [sealer, opener] = await Promise.all([createMessageSealerWeb(keys[out], out), createMessageOpenerWeb(keys[inn], inn)])
      peers.set(peer, { sessionId: String(sessionId || ''), sealer, opener })
      const waiting = held.get(peer) || []
      held.delete(peer)
      const fresh = now() - HOLD_MS
      for (const h of waiting) if (h.at >= fresh) handleIn(peer, h.msg, h.deliver)
    },

    /** Drops the peer registered for this session (a newer session with the same peer is left alone). */
    unregisterSession(sessionId) {
      const sid = String(sessionId || '')
      for (const [peer, entry] of peers) if (entry.sessionId === sid) peers.delete(peer)
    },

    isBound(peerClientId) {
      return peers.has(String(peerClientId || ''))
    },

    /** Sends synchronously when the peer is not bound; otherwise queues behind earlier messages and returns true. */
    send(msg, transmit) {
      const peer = String(msg?.toClientId || '')
      const entry = peer ? peers.get(peer) : null
      if (!entry && !outChains.has(peer)) return transmit(msg)
      chain(outChains, peer, async () => {
        const cur = peers.get(peer)
        transmit(cur && SEALED_SIGNAL_TYPES.has(msg.type) ? await seal(cur, msg) : msg)
      })
      return true
    },

    /** Delivers in arrival order per peer, opening sealed bodies; drops forged, replayed or downgraded messages. */
    receive(msg, deliver) {
      const peer = String(msg?.fromClientId || '')
      if (peer && peers.has(peer)) {
        handleIn(peer, msg, deliver)
        return
      }
      if (peer && msg?.sealed) {
        const list = held.get(peer) || []
        const fresh = now() - HOLD_MS
        const kept = list.filter((h) => h.at >= fresh)
        if (kept.length < HOLD_MAX) kept.push({ at: now(), msg, deliver })
        held.set(peer, kept)
        return
      }
      if (inChains.has(peer)) {
        chain(inChains, peer, async () => deliver(msg))
        return
      }
      deliver(msg)
    },
  }
}

export const signalSeal = createSignalSealRegistry({
  onReject: (info) => {
    try {
      console.warn('[e2e] dropped signaling message', info)
    } catch {
      // ignore
    }
  },
})
