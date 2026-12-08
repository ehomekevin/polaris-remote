export interface TailscalePeerSummary {
  id: string
  hostName: string
  dnsName: string
  tailscaleIps: string[]
  ipv4: string
  ipv6: string
  os: string
  online: boolean
  active: boolean
  curAddr: string
  relay: string
  lastSeen: string
  wsUrl: string
  polarisHealthUrl: string
  polarisReachable?: boolean
  polarisRttMs?: number
  polarisName?: string
  polarisFingerprint?: string
  polarisWorkspaceId?: string
  polarisClientId?: string
}

export interface TailscaleStatusSummary {
  ok: boolean
  installed?: boolean
  backendState: string
  running: boolean
  tailnetName: string
  magicDnsSuffix: string
  self: TailscalePeerSummary | null
  peers: TailscalePeerSummary[]
  error?: string
}

export function sanitizeWorkspaceId(workspaceId: string): string

export function buildTailscaleDirectWsUrl(ipOrHost: string, port?: number): string

export function parseTailscaleStatusJson(
  rawJson: string | Record<string, any>,
  options?: { polarisPort?: number }
): TailscaleStatusSummary

export function buildWorkspaceRendezvousUrl(
  baseSignalingUrl: string,
  workspaceId: string
): { ok: true; wsUrl: string; workspaceId: string } | { ok: false; error: string }
