import crypto from 'node:crypto'
import { getDefaultIceServers } from '../../shared/endpoints.mjs'
import { RelayHealthTracker } from '../../shared/relayScheduler.mjs'
import { withTurnTlsUrls } from '../../shared/turnUrls.mjs'

/**
 * Generates time-limited HMAC-SHA1 coturn credentials (RFC 5389 / coturn use-auth-secret).
 */
export function createStaticTurnServer({
  id = 'relay-turn',
  name = 'TURN Relay',
  region = 'CN',
  urls,
  secret,
  userId = 'easyremote',
  ttlSeconds = 43200,
}) {
  if (!urls || !secret) return null
  const cleanUrls = Array.isArray(urls)
    ? urls.map((u) => String(u || '').trim()).filter(Boolean)
    : [String(urls).trim()].filter(Boolean)
  if (cleanUrls.length === 0) return null

  const unixExpiry = Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSeconds) || 43200)
  const username = `${unixExpiry}:${String(userId || 'easyremote')}`
  const credential = crypto.createHmac('sha1', String(secret)).update(username).digest('base64')
  return {
    node: { id, name, region },
    iceServer: {
      urls: cleanUrls.length === 1 ? cleanUrls[0] : cleanUrls,
      username,
      credential,
    },
  }
}

/**
 * Fetches dynamic short-lived credentials from Cloudflare Realtime TURN (1 TB/month free tier).
 */
export async function fetchCloudflareRealtimeTurn({
  tokenId,
  apiToken,
  ttlSeconds = 43200,
  fetchImpl = fetch,
}) {
  const cleanId = String(tokenId || '').trim()
  const cleanToken = String(apiToken || '').trim()
  if (!cleanId || !cleanToken || typeof fetchImpl !== 'function') {
    return []
  }
  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cleanId)}/credentials/generate-ice-servers`
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: Math.max(60, Math.min(86400, Number(ttlSeconds) || 43200)) }),
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) {
      console.warn(`[RelayPool] Cloudflare Realtime TURN returned HTTP ${res.status}`)
      return []
    }
    const body = await res.json().catch(() => null)
    const raw = body?.iceServers
    const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : []
    return list.filter((s) => s && s.urls && s.username && s.credential)
  } catch (err) {
    console.warn(`[RelayPool] Cloudflare Realtime TURN fetch failed: ${err?.message || err}`)
    return []
  }
}

function parseExtraRelaysJson(raw) {
  if (!raw || typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((r) => r && r.urls && r.secret) : []
  } catch {
    console.warn('[RelayPool] Invalid EASYREMOTE_EXTRA_RELAYS_JSON ignored')
    return []
  }
}

/**
 * Open-source pluggable multi-relay ICE/TURN credential pool supporting Cloudflare Realtime TURN
 * plus any number of self-hosted coturn instances (e.g. Aliyun ECS BGP, BandwagonHost CN2 GIA).
 */
export function createRelayPoolService(env = process.env, { fetchImpl = fetch } = {}) {
  const ttlSeconds = Math.max(300, Number(env.EASYREMOTE_TURN_TTL_SECONDS || 12 * 3600))
  const relayBitrateCapKbps = Math.max(800, Number(env.EASYREMOTE_RELAY_BITRATE_KBPS || 4000))
  const relayPreferHevc = env.EASYREMOTE_RELAY_PREFER_HEVC !== '0'

  const cfTokenId = String(env.EASYREMOTE_CF_TURN_TOKEN_ID || '').trim()
  const cfApiToken = String(env.EASYREMOTE_CF_TURN_API_TOKEN || '').trim()

  const staticRelays = []
  if (env.EASYREMOTE_TURN_URL && env.EASYREMOTE_TURN_SECRET) {
    staticRelays.push({
      id: 'relay-primary',
      name: String(env.EASYREMOTE_TURN_NAME || '主节点 TURN 中继').trim(),
      region: String(env.EASYREMOTE_TURN_REGION || 'CN').trim(),
      urls: env.EASYREMOTE_TURN_URL,
      secret: env.EASYREMOTE_TURN_SECRET,
      tlsPort: env.EASYREMOTE_TURN_TLS_PORT,
      tlsHost: env.EASYREMOTE_TURN_TLS_HOST,
    })
  }
  if (env.EASYREMOTE_CN2_TURN_URL && env.EASYREMOTE_CN2_TURN_SECRET) {
    staticRelays.push({
      id: 'relay-cn2-gia',
      name: String(env.EASYREMOTE_CN2_TURN_NAME || '搬瓦工 CN2 GIA 跨境中继').trim(),
      region: String(env.EASYREMOTE_CN2_TURN_REGION || 'CN2-GIA').trim(),
      urls: env.EASYREMOTE_CN2_TURN_URL,
      secret: env.EASYREMOTE_CN2_TURN_SECRET,
      tlsPort: env.EASYREMOTE_CN2_TURN_TLS_PORT,
      tlsHost: env.EASYREMOTE_CN2_TURN_TLS_HOST,
    })
  }
  for (const extra of parseExtraRelaysJson(env.EASYREMOTE_EXTRA_RELAYS_JSON)) {
    staticRelays.push({
      id: String(extra.id || `relay-${staticRelays.length + 1}`),
      name: String(extra.name || '自定义 TURN 节点'),
      region: String(extra.region || 'Custom'),
      urls: extra.urls,
      secret: extra.secret,
      tlsPort: extra.tlsPort,
      tlsHost: extra.tlsHost,
    })
  }

  let cfCache = null // { servers: RTCIceServer[], expiresAtMs: number }
  const healthTracker = new RelayHealthTracker()

  async function getCachedCloudflareTurn() {
    if (!cfTokenId || !cfApiToken) return []
    const now = Date.now()
    if (cfCache && cfCache.expiresAtMs - now > 3600 * 1000 && cfCache.servers.length > 0) {
      return cfCache.servers
    }
    const servers = await fetchCloudflareRealtimeTurn({
      tokenId: cfTokenId,
      apiToken: cfApiToken,
      ttlSeconds,
      fetchImpl,
    })
    if (servers.length > 0) {
      cfCache = {
        servers,
        expiresAtMs: now + ttlSeconds * 1000,
      }
    }
    return servers
  }

  function hasAnyTurn() {
    return staticRelays.length > 0 || Boolean(cfTokenId && cfApiToken)
  }

  async function resolveIceCredentials({
    userId = 'easyremote',
    preferredRegion = '',
    preferQuic = true,
  } = {}) {
    const iceServers = [...getDefaultIceServers(null, 6)]
    const candidates = []

    const cfServers = await getCachedCloudflareTurn()
    if (cfServers.length > 0) {
      candidates.push({
        id: 'relay-cf-turn',
        name: 'Cloudflare Realtime 全球免费中转',
        region: 'Global',
        protocol: 'udp',
        servers: cfServers,
      })
    }

    for (const { tlsPort, tlsHost, ...r } of staticRelays) {
      // The protocol label (relay ranking) follows the URLs the operator configured; the TCP/TLS variants added for
      // zero-UDP clients are a fallback, not the node's primary transport.
      const urlsList = Array.isArray(r.urls) ? r.urls : [r.urls]
      const built = createStaticTurnServer({
        ...r,
        urls: withTurnTlsUrls(r.urls, { tlsPort, tlsHost }),
        userId,
        ttlSeconds,
      })
      if (built) {
        const protocol = urlsList.some((u) => String(u).includes('quic'))
          ? 'quic'
          : urlsList.some((u) => String(u).startsWith('turns:'))
            ? 'tls'
            : 'udp'
        candidates.push({
          ...built.node,
          protocol,
          servers: [built.iceServer],
        })
      }
    }

    const selection = healthTracker.rankNodes(candidates, {
      preferredRegion,
      preferQuic,
    })

    const relayNodes = []
    for (const ranked of selection.ranked) {
      if (Array.isArray(ranked.servers)) {
        iceServers.push(...ranked.servers)
      }
      relayNodes.push({
        id: ranked.id,
        name: ranked.name,
        region: ranked.region,
        protocol: ranked.protocol,
        score: ranked.score,
        quality: ranked.quality,
        healthy: ranked.healthy,
      })
    }

    const turnEnabled = relayNodes.length > 0
    return {
      ok: true,
      iceServers,
      relayNodes,
      recommendedRelayId: selection.selected?.id || null,
      relayBitrateCapKbps,
      relayPreferHevc,
      turnEnabled,
      stunFallbackOnly: !turnEnabled,
    }
  }

  function reportRelayHealth(nodeId, sample) {
    return healthTracker.recordSample(nodeId, sample)
  }

  function getClusterStatus(nodes = staticRelays, options = {}) {
    return healthTracker.rankNodes(nodes, options)
  }

  return {
    hasAnyTurn,
    resolveIceCredentials,
    reportRelayHealth,
    getClusterStatus,
  }
}
