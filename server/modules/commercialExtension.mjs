import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Default no-op auth adapter used when running the open-source community edition
 * without private/commercial/authService.mjs.
 */
export function createCommunityAuthAdapter({ sendHttpJson } = {}) {
  return {
    enabled: false,
    extractAccountToken: () => '',
    verifyAccountToken: () => null,
    resolveVerifiedAccountId: () => '',
    recordBoundDevice: () => {},
    getOfflineDevicesForAccount: () => [],
    getDbStats: () => null,
    handleAuthHttpRoutes: async (_req, res, pathname) => {
      if (pathname.startsWith('/api/v1/auth/') || pathname.startsWith('/api/v1/account/')) {
        if (typeof sendHttpJson === 'function') {
          sendHttpJson(res, 501, {
            ok: false,
            code: 'COMMUNITY_EDITION',
            message: '开源社区版不包含账号登录体系，请直接使用设备码/验证码或局域网直连',
          })
        }
        return true
      }
      return false
    },
  }
}

/**
 * Default no-op community extension used when private commercial modules are absent.
 */
export function createCommunityExtension({ authDeps } = {}) {
  return {
    enabled: false,
    edition: 'community',
    authEnabled: false,
    authService: createCommunityAuthAdapter(authDeps),
    getMetadata: () => ({ edition: 'community', authEnabled: false, features: [] }),
    handleHttpRoutes: async () => false,
    resolveExtraIceRelays: async () => [],
  }
}

/**
 * Loads optional private commercial extension when present outside the public open-source distribution.
 * Supports explicit `POLARIS_EDITION=community|commercial|auto` (or `edition` option):
 * - `community`: always runs community mode without loading `private/commercial`.
 * - `commercial`: requires `private/commercial/index.mjs` with active authService; throws on error instead of downgrading.
 * - `auto` / unset: loads commercial module if present, otherwise falls back cleanly to community mode.
 */
export async function loadCommercialExtension({
  rootDir = DEFAULT_ROOT_DIR,
  modulePath = '',
  authDeps = null,
  edition = '',
} = {}) {
  const base = createCommunityExtension({ authDeps })
  const requestedEdition = String(edition || process.env.POLARIS_EDITION || '')
    .trim()
    .toLowerCase()

  if (!['', 'auto', 'community', 'commercial'].includes(requestedEdition)) {
    throw new Error(`Invalid POLARIS_EDITION: ${requestedEdition} (expected community|commercial|auto)`)
  }

  if (requestedEdition === 'community') {
    return base
  }

  const resolvedRoot = path.resolve(rootDir || DEFAULT_ROOT_DIR)
  const targetPath = path.resolve(
    modulePath ||
      process.env.POLARIS_COMMERCIAL_MODULE ||
      path.join(resolvedRoot, 'private', 'commercial', 'index.mjs')
  )

  if (!fs.existsSync(targetPath)) {
    if (requestedEdition === 'commercial') {
      throw new Error(
        `Commercial edition requested (POLARIS_EDITION=commercial), but private module not found at ${targetPath}`
      )
    }
    return base
  }

  try {
    const mod = await import(pathToFileURL(targetPath).href)
    const factory = mod.createCommercialExtension || mod.default
    if (typeof factory !== 'function') {
      if (requestedEdition === 'commercial') {
        throw new Error(`Invalid commercial module at ${targetPath}: missing createCommercialExtension export`)
      }
      return base
    }
    const ext = await factory({ rootDir: resolvedRoot, authDeps })
    if (!ext || typeof ext !== 'object') {
      if (requestedEdition === 'commercial') {
        throw new Error(`Invalid commercial module at ${targetPath}: factory did not return an extension object`)
      }
      return base
    }
    const authService = ext.authService || base.authService
    const authEnabled = Boolean(ext.authEnabled && ext.authService)
    if (requestedEdition === 'commercial' && !(ext.enabled !== false && authEnabled && ext.authService)) {
      throw new Error(
        `Commercial edition requested (POLARIS_EDITION=commercial), but module at ${targetPath} did not initialize active authService`
      )
    }
    return {
      ...base,
      ...ext,
      enabled: ext.enabled !== false,
      edition: String(ext.edition || 'commercial'),
      authEnabled,
      authService,
    }
  } catch (err) {
    if (requestedEdition === 'commercial') {
      throw new Error(`Failed to initialize commercial edition (${targetPath}): ${err?.message || err}`)
    }
    console.warn(`[CommercialExtension] Failed to load private module cleanly, using community mode: ${err?.message || err}`)
    return base
  }
}
