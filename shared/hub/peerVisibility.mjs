/**
 * Who sees whom on a hub. On a multi-tenant account hub (commercial authMode `account`) the peer list is scoped:
 * a device sees its own account's devices in full, devices of the same workspace or a mutually trusted device with
 * fewer fields, and nobody else. Everyone else is reached only by device code through `peer:resolve`, which reveals
 * the minimum needed to send a session request. Open and hub-token hubs are one tenant and keep the full list.
 * Pure functions over peer records; see docs/architecture/networking.md ("Peer visibility and resolve").
 */
import { assistCodeMatches, isSameWorkspace } from './sessionGate.mjs'

/** Most trusted-peer keys a device may watch for. */
export const MAX_WATCH_KEYS = 64

const HEX64 = /^[0-9a-f]{64}$/

/** Normalizes a client-supplied list of trusted-peer public keys (64-hex, deduped, capped). */
export function sanitizeWatchKeys(list) {
  if (!Array.isArray(list)) return []
  const out = new Set()
  for (const item of list) {
    const key = String(item || '').trim().toLowerCase()
    if (HEX64.test(key)) out.add(key)
    if (out.size >= MAX_WATCH_KEYS) break
  }
  return [...out]
}

function watches(peer, key) {
  if (!key || !peer?.watchKeys) return false
  return Array.isArray(peer.watchKeys) ? peer.watchKeys.includes(key) : peer.watchKeys.has?.(key)
}

/** Both sides hold a verified device key and each lists the other's key as trusted. */
export function isMutualWatch(a, b) {
  const ka = a?.verifiedPublicKeyHex || ''
  const kb = b?.verifiedPublicKeyHex || ''
  return Boolean(ka && kb && watches(a, kb) && watches(b, ka))
}

/**
 * The visibility tier of `target` for `viewer`: 'open' (unscoped hub), 'self', 'account', 'workspace', 'trusted',
 * or null when the target is invisible.
 */
export function peerTier(viewer, target, { scoped } = {}) {
  if (!target) return null
  if (!scoped) return 'open'
  if (!viewer) return null
  if (viewer.clientId && viewer.clientId === target.clientId) return 'self'
  if (viewer.accountId && target.accountId && viewer.accountId === target.accountId) return 'account'
  if (isSameWorkspace(viewer, target)) return 'workspace'
  if (isMutualWatch(viewer, target)) return 'trusted'
  return null
}

/** Fields only the device's own account may see (network location, hardware, who controls it). */
const ACCOUNT_ONLY_FIELDS = ['accountId', 'ip', 'macAddress', 'specs', 'controlledBy', 'controlledByClientId']

/** Trims a sanitized peer record to what its tier may see. */
export function projectPeer(sanitized, tier) {
  if (!sanitized || !tier) return null
  if (tier === 'open' || tier === 'self' || tier === 'account') return sanitized
  const out = { ...sanitized }
  for (const f of ACCOUNT_ONLY_FIELDS) delete out[f]
  return out
}

/** Indexes peers by account, workspace and verified key so per-viewer lists stay cheap. */
export function buildPeerIndex(peers) {
  const all = []
  const byAccount = new Map()
  const byWorkspace = new Map()
  const byKey = new Map()
  const add = (map, k, p) => {
    if (!k) return
    const list = map.get(k)
    if (list) list.push(p)
    else map.set(k, [p])
  }
  for (const p of peers) {
    if (!p || p.ephemeral) continue
    all.push(p)
    add(byAccount, p.accountId, p)
    add(byWorkspace, p.workspaceId, p)
    if (p.verifiedPublicKeyHex) byKey.set(p.verifiedPublicKeyHex, p)
  }
  return { all, byAccount, byWorkspace, byKey }
}

/**
 * The peer list `viewer` may receive, projected per tier. `sanitize` turns a raw peer record into its public form.
 * Unscoped hubs get every non-ephemeral peer, unchanged.
 */
export function visiblePeersFor(viewer, index, { scoped, sanitize }) {
  if (!scoped) return index.all.map((p) => sanitize(p))
  const seen = new Set()
  const out = []
  const consider = (p) => {
    if (!p || seen.has(p.clientId)) return
    seen.add(p.clientId)
    const tier = peerTier(viewer, p, { scoped: true })
    if (!tier) return
    out.push(projectPeer(sanitize(p), tier))
  }
  if (viewer?.accountId) for (const p of index.byAccount.get(viewer.accountId) || []) consider(p)
  if (viewer?.workspaceId) for (const p of index.byWorkspace.get(viewer.workspaceId) || []) consider(p)
  for (const key of viewer?.watchKeys || []) consider(index.byKey.get(key))
  return out
}

/**
 * Whether `viewer` may resolve `target` by device code, and by which path: 'account', 'workspace', 'trusted',
 * 'key' (the caller already knows the device's public key), 'assist' (the target accepts assist and the assist code
 * matches, or it has none), or null.
 */
export function resolvePath(viewer, target, msg = {}, { scoped } = {}) {
  if (!target || target.ephemeral) return null
  if (viewer?.clientId && viewer.clientId === target.clientId) return null
  if (!scoped) return 'open'
  const tier = peerTier(viewer, target, { scoped: true })
  if (tier && tier !== 'self') return tier
  const hint = String(msg.publicKeyHex || '').trim().toLowerCase()
  const targetKey = target.verifiedPublicKeyHex || target.publicKeyHex || ''
  if (hint && targetKey && hint === targetKey) return 'key'
  if (target.allowAssist && (!target.assistCode || assistCodeMatches(msg, target))) return 'assist'
  return null
}

/** The fields a resolve reveals: enough to address and verify a session request, nothing about where it lives. */
export function projectResolved(target, path, sanitize) {
  if (path === 'open' || path === 'account') return sanitize(target)
  const primary = Array.isArray(target.monitors) && target.monitors.length > 0 ? target.monitors[0] : null
  const out = {
    clientId: target.clientId,
    codeId: target.codeId,
    name: target.name,
    os: target.os,
    runtime: target.runtime,
    allowAssist: Boolean(target.allowAssist),
    capabilities: target.capabilities || {},
    monitors: primary ? [{ id: primary.id, name: primary.name, resolution: primary.resolution }] : [],
  }
  if (path === 'key' || path === 'workspace' || path === 'trusted') {
    out.publicKeyHex = target.publicKeyHex || ''
    out.verifiedPublicKeyHex = target.verifiedPublicKeyHex || ''
    out.fingerprint = target.fingerprint || ''
    out.workspaceId = target.workspaceId || ''
  }
  if (path === 'workspace' || path === 'trusted') out.directEndpoints = target.directEndpoints || []
  return out
}
