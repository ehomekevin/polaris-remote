export interface StunPoolEntry {
  id: string
  name: string
  region: string
  url: string
}

export interface BackboneNodeEntry {
  id: string
  name: string
  kind: 'lan' | 'aliyun' | 'cloudflare'
  url: string
  turnUrl?: string
}

export declare const DEFAULT_SIGNALING_PORT: number
export declare const DEFAULT_DISCOVERY_PORT: number
export declare const DEFAULT_LOCAL_SIGNALING_URL: string
export declare const DEFAULT_LOCAL_HTTP_URL: string
export declare const DEFAULT_ALIYUN_SIGNALING_URL: string
export declare const DEFAULT_CF_SIGNALING_URL: string
export declare const DEFAULT_TURN_URL: string
export declare const DEFAULT_GITHUB_REPO: string
export declare const DEFAULT_RELEASE_DOWNLOAD_URL: string
export declare const DEFAULT_RELEASES_PAGE_URL: string
export declare const DEFAULT_MARKETING_SITE_URL: string
export declare const LEGACY_NODE_URL_SETS: Record<string, string[]>
export declare const DEFAULT_STUN_POOL: StunPoolEntry[]

export declare function getDefaultStunIceServers(limit?: number): Array<{ urls: string }>
export declare function getDefaultIceServers(extraTurn?: Record<string, any> | null, stunLimit?: number): Array<Record<string, any>>
export declare function resolveBackboneNodes(env?: Record<string, string | undefined>): BackboneNodeEntry[]
