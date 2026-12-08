export const PROTOCOL_WEIGHTS: {
  quic: number
  udp: number
  tls: number
  tcp: number
  ws: number
}

export interface RelayNodeInput {
  id: string
  name?: string
  region?: string
  protocol?: 'quic' | 'udp' | 'tls' | 'tcp' | 'ws' | string
  rttMs?: number
  jitterMs?: number
  lossRate?: number
  load?: number
  capacityLoad?: number
  ok?: boolean
  healthy?: boolean
  [k: string]: any
}

export interface ScoredRelayNode extends RelayNodeInput {
  score: number
  quality: number
  healthy: boolean
  regionMatched: boolean
}

export function scoreRelayNode(
  node?: RelayNodeInput,
  options?: { preferredRegion?: string; preferQuic?: boolean }
): {
  id: string
  score: number
  quality: number
  healthy: boolean
  regionMatched: boolean
}

export function selectOptimalRelays(
  nodes?: RelayNodeInput[],
  options?: {
    preferredRegion?: string
    preferQuic?: boolean
    currentRelayId?: string
    switchThresholdPct?: number
    maxCount?: number
  }
): {
  selected: ScoredRelayNode | null
  ranked: ScoredRelayNode[]
  switched: boolean
}

export class RelayHealthTracker {
  constructor(options?: { alpha?: number; failureThreshold?: number; cooldownMs?: number })
  recordSample(
    nodeId: string,
    sample?: {
      ok?: boolean
      rttMs?: number
      lossRate?: number
      jitterMs?: number
      load?: number
      now?: number
    }
  ): Record<string, any> | null
  getNodeHealth(nodeId: string, now?: number): Record<string, any> | null
  rankNodes(
    nodes?: RelayNodeInput[],
    options?: {
      preferredRegion?: string
      preferQuic?: boolean
      currentRelayId?: string
      switchThresholdPct?: number
      maxCount?: number
      now?: number
    }
  ): {
    selected: ScoredRelayNode | null
    ranked: ScoredRelayNode[]
    switched: boolean
  }
}
