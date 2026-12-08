export const DEFAULT_SIGNALING_PORT = 9446
export const DEFAULT_DISCOVERY_PORT = 9447

export const DEFAULT_LOCAL_SIGNALING_URL = `ws://localhost:${DEFAULT_SIGNALING_PORT}`
export const DEFAULT_LOCAL_HTTP_URL = `http://127.0.0.1:${DEFAULT_SIGNALING_PORT}`
export const DEFAULT_ALIYUN_SIGNALING_URL = 'wss://relay.example.com/ws'
export const DEFAULT_CF_SIGNALING_URL = ''
export const DEFAULT_TURN_URL = ''

export const DEFAULT_GITHUB_REPO = 'ehomekevin/polaris-remote'
export const DEFAULT_RELEASE_DOWNLOAD_URL =
  'https://github.com/ehomekevin/polaris-remote/releases/latest/download/Polaris-macOS-arm64.dmg'
export const DEFAULT_RELEASES_PAGE_URL =
  'https://github.com/ehomekevin/polaris-remote/releases/latest'
export const DEFAULT_MARKETING_SITE_URL = 'https://polaris-remote.pages.dev'

export const LEGACY_NODE_URL_SETS = {
  'node-aliyun': ['wss://ecs-relay.example.com/ws'],
  'node-cf': ['wss://easyremote-edge-relay.workers.dev/ws'],
}

export const DEFAULT_STUN_POOL = [
  { id: 'stun-bilibili', name: 'B站公网 STUN', region: 'CN', url: 'stun:stun.chat.bilibili.com:3478' },
  { id: 'stun-hitv', name: '芒果TV 公网 STUN', region: 'CN', url: 'stun:stun.hitv.com:3478' },
  { id: 'stun-douyu', name: '斗鱼公网 STUN', region: 'CN', url: 'stun:stun.douyucdn.cn:18000' },
  { id: 'stun-cf', name: 'Cloudflare Anycast STUN', region: 'Global', url: 'stun:stun.cloudflare.com:3478' },
  { id: 'stun-google-1', name: 'Google STUN 主节点', region: 'Global', url: 'stun:stun.l.google.com:19302' },
  { id: 'stun-google-2', name: 'Google STUN 备节点', region: 'Global', url: 'stun:stun1.l.google.com:19302' },
  { id: 'stun-twilio', name: 'Twilio Global STUN', region: 'Global', url: 'stun:global.stun.twilio.com:3478' },
]

/**
 * Returns default public STUN entries ordered for fast WebRTC ICE gathering.
 */
export function getDefaultStunIceServers(limit = 4) {
  const preferred = [
    DEFAULT_STUN_POOL[0],
    DEFAULT_STUN_POOL[1],
    DEFAULT_STUN_POOL[3],
    DEFAULT_STUN_POOL[4],
    ...DEFAULT_STUN_POOL,
  ]
  const seen = new Set()
  const out = []
  for (const item of preferred) {
    if (!item?.url || seen.has(item.url)) continue
    seen.add(item.url)
    out.push({ urls: item.url })
    if (out.length >= limit) break
  }
  return out
}

/**
 * Builds ICE server list combining default STUN pool and optional TURN relay credentials.
 */
export function getDefaultIceServers(extraTurn = null, stunLimit = 6) {
  const base = []
  const seen = new Set()
  for (const item of DEFAULT_STUN_POOL) {
    if (!item?.url || seen.has(item.url)) continue
    seen.add(item.url)
    base.push({ urls: item.url })
    if (base.length >= stunLimit) break
  }
  if (extraTurn) base.push(extraTurn)
  return base
}

/**
 * Resolves backbone signaling nodes with optional environment variable overrides.
 */
export function resolveBackboneNodes(env = {}) {
  const lanUrl = String(env.VITE_SIGNALING_URL || env.EASYREMOTE_LOCAL_SIGNALING_URL || '').trim() || DEFAULT_LOCAL_SIGNALING_URL
  const defaultSignaling = String(env.VITE_DEFAULT_SIGNALING_URL || '').trim()
  const nonLocalDefault =
    defaultSignaling && !/localhost|127\.0\.0\.1/i.test(defaultSignaling) ? defaultSignaling : ''
  const aliyunUrl =
    String(env.VITE_ALIYUN_SIGNALING_URL || env.EASYREMOTE_ALIYUN_SIGNALING_URL || '').trim() ||
    nonLocalDefault ||
    DEFAULT_ALIYUN_SIGNALING_URL
  const cfUrl = String(env.VITE_CF_SIGNALING_URL || env.EASYREMOTE_CF_SIGNALING_URL || '').trim()
  const turnUrl = String(env.VITE_TURN_URL || env.EASYREMOTE_TURN_URL || '').trim() || DEFAULT_TURN_URL

  const nodes = [
    {
      id: 'node-aliyun',
      name: '自建云端信令节点 (Cloud Relay)',
      kind: 'aliyun',
      url: aliyunUrl,
      ...(turnUrl ? { turnUrl } : {}),
    },
    {
      id: 'node-lan',
      name: '局域网本地信令节点',
      kind: 'lan',
      url: lanUrl,
    },
  ]

  if (cfUrl) {
    nodes.push({
      id: 'node-cf',
      name: 'Cloudflare Edge 全球边缘节点',
      kind: 'cloudflare',
      url: cfUrl,
      ...(turnUrl ? { turnUrl } : {}),
    })
  }

  return nodes
}
