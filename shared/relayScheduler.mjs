export const PROTOCOL_WEIGHTS = {
  quic: 0.85,
  udp: 1.0,
  tls: 1.18,
  tcp: 1.25,
  ws: 1.35,
}

function normalizeRegionToken(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
}

function regionsMatch(nodeRegion, preferredRegion) {
  const nr = normalizeRegionToken(nodeRegion)
  const pr = normalizeRegionToken(preferredRegion)
  if (!nr || !pr) return false
  return nr === pr || nr.startsWith(pr) || pr.startsWith(nr)
}

/**
 * Computes composite effective latency score (lower is better) and normalized 0..100 quality score
 * across RTT, jitter, packet loss, node load, transport protocol (QUIC/UDP/TCP), and region affinity.
 */
export function scoreRelayNode(node = {}, options = {}) {
  const { preferredRegion = '', preferQuic = true } = options
  const isHealthy = node.ok !== false && node.healthy !== false
  const rawRtt = Number(node.rttMs)
  const rttMs = Number.isFinite(rawRtt) && rawRtt >= 0 ? rawRtt : 80
  const jitterMs = Math.max(0, Number(node.jitterMs) || 0)
  const lossRate = Math.max(0, Math.min(1, Number(node.lossRate) || 0))
  const load = Math.max(0, Math.min(1, Number(node.load ?? node.capacityLoad ?? 0.2) || 0))
  const proto = String(node.protocol || 'udp').trim().toLowerCase()
  const baseWeight = PROTOCOL_WEIGHTS[proto] ?? 1.0
  const protoMultiplier = proto === 'quic' && !preferQuic ? 1.0 : baseWeight

  let effective = (rttMs + jitterMs * 1.5 + lossRate * 400 + load * 45) * protoMultiplier
  const regionMatched = regionsMatch(node.region, preferredRegion)
  if (regionMatched) {
    effective = Math.max(1, effective - 18)
  }
  if (!isHealthy) {
    effective += 10000
  }

  const quality = isHealthy
    ? Math.max(0, Math.min(100, Math.round(100 - effective / 3)))
    : 0

  return {
    id: String(node.id || ''),
    score: Number(effective.toFixed(2)),
    quality,
    healthy: isHealthy,
    regionMatched,
  }
}

/**
 * Ranks multi-region relay nodes and applies anti-flap switch hysteresis relative to `currentRelayId`.
 */
export function selectOptimalRelays(nodes = [], options = {}) {
  const {
    preferredRegion = '',
    preferQuic = true,
    currentRelayId = '',
    switchThresholdPct = 0.15,
    maxCount = Math.max(1, Array.isArray(nodes) ? nodes.length : 1),
  } = options

  const list = Array.isArray(nodes) ? nodes : []
  const scored = list.map((node) => {
    const metrics = scoreRelayNode(node, { preferredRegion, preferQuic })
    return {
      ...node,
      score: metrics.score,
      quality: metrics.quality,
      healthy: metrics.healthy,
      regionMatched: metrics.regionMatched,
    }
  })

  scored.sort((a, b) => {
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1
    return a.score - b.score
  })

  const best = scored[0] || null
  if (currentRelayId && best && best.id !== currentRelayId) {
    const currentIdx = scored.findIndex((n) => n.id === currentRelayId)
    if (currentIdx > 0) {
      const current = scored[currentIdx]
      const hysteresisLimit = best.score * (1 + Math.max(0, Number(switchThresholdPct) || 0))
      if (current.healthy && current.score <= hysteresisLimit) {
        scored.splice(currentIdx, 1)
        scored.unshift(current)
      }
    }
  }

  const ranked = scored.slice(0, maxCount)
  const selected = ranked[0] || null
  return {
    selected,
    ranked,
    switched: Boolean(currentRelayId && selected && selected.id !== currentRelayId),
  }
}

/**
 * Maintains per-node EWMA RTT/loss/jitter telemetry and automatic circuit-breaker cooldowns.
 */
export class RelayHealthTracker {
  constructor({ alpha = 0.3, failureThreshold = 3, cooldownMs = 30000 } = {}) {
    this.alpha = Math.max(0.05, Math.min(0.95, Number(alpha) || 0.3))
    this.failureThreshold = Math.max(1, Math.floor(Number(failureThreshold) || 3))
    this.cooldownMs = Math.max(1000, Number(cooldownMs) || 30000)
    this.nodes = new Map()
  }

  recordSample(
    nodeId,
    { ok = true, rttMs, lossRate = 0, jitterMs = 0, load = 0.2, now = Date.now() } = {}
  ) {
    const id = String(nodeId || '').trim()
    if (!id) return null
    const prev = this.nodes.get(id)
    const sampleRtt = Number.isFinite(Number(rttMs)) && Number(rttMs) >= 0 ? Number(rttMs) : 80
    const sampleLoss = Math.max(0, Math.min(1, Number(lossRate) || 0))
    const sampleJitter = Math.max(0, Number(jitterMs) || 0)
    const sampleLoad = Math.max(0, Math.min(1, Number(load) || 0))

    let next
    if (!prev) {
      next = {
        id,
        rttMs: sampleRtt,
        lossRate: sampleLoss,
        jitterMs: sampleJitter,
        load: sampleLoad,
        consecutiveFailures: ok ? 0 : 1,
        cooldownUntilMs: ok || this.failureThreshold > 1 ? 0 : now + this.cooldownMs,
        updatedAt: now,
      }
    } else {
      const a = this.alpha
      const fails = ok ? 0 : prev.consecutiveFailures + 1
      next = {
        id,
        rttMs: ok ? prev.rttMs * (1 - a) + sampleRtt * a : prev.rttMs,
        lossRate: prev.lossRate * (1 - a) + (ok ? sampleLoss : 0.25) * a,
        jitterMs: ok ? prev.jitterMs * (1 - a) + sampleJitter * a : prev.jitterMs,
        load: prev.load * (1 - a) + sampleLoad * a,
        consecutiveFailures: fails,
        cooldownUntilMs: fails >= this.failureThreshold ? now + this.cooldownMs : ok ? 0 : prev.cooldownUntilMs,
        updatedAt: now,
      }
    }
    this.nodes.set(id, next)
    return this.getNodeHealth(id, now)
  }

  getNodeHealth(nodeId, now = Date.now()) {
    const entry = this.nodes.get(String(nodeId || '').trim())
    if (!entry) return null
    const inCooldown = entry.cooldownUntilMs > now
    return {
      ...entry,
      healthy: !inCooldown,
      inCooldown,
    }
  }

  rankNodes(nodes = [], options = {}) {
    const now = Number(options.now) || Date.now()
    const merged = (Array.isArray(nodes) ? nodes : []).map((node) => {
      const live = this.getNodeHealth(node.id, now)
      if (!live) return node
      return {
        ...node,
        rttMs: node.rttMs ?? live.rttMs,
        lossRate: node.lossRate ?? live.lossRate,
        jitterMs: node.jitterMs ?? live.jitterMs,
        load: node.load ?? live.load,
        healthy: node.healthy !== false && live.healthy,
        ok: node.ok !== false && live.healthy,
      }
    })
    return selectOptimalRelays(merged, options)
  }
}
