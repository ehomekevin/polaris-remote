import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { API_PATHS } from '../../shared/protocol.mjs'
import { canonicalVerifiedManifest, verifyUpdateManifest } from '../../shared/updateManifest.mjs'

function getDbPath() {
  const baseDir = process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote')
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 })
  return path.join(baseDir, 'polaris.sqlite')
}

function safeTokenEquals(a, b) {
  const sA = String(a || '')
  const sB = String(b || '')
  if (!sA || !sB || sA.length !== sB.length) return false
  return crypto.timingSafeEqual(Buffer.from(sA), Buffer.from(sB))
}

function parseBearerToken(req) {
  const auth = String(req.headers.authorization || '').trim()
  if (!auth.toLowerCase().startsWith('bearer ')) return ''
  return auth.slice(7).trim()
}

/**
 * Stores and serves Ed25519-signed desktop update manifests in WAL-enabled SQLite (`polaris.sqlite`).
 */
export function createUpdateService({ authToken = '', readBodyJson, sendHttpJson }) {
  const dbPath = getDbPath()
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS update_manifests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      latest_version TEXT NOT NULL,
      min_supported_version TEXT NOT NULL,
      published_at INTEGER NOT NULL,
      manifest_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_update_manifests_pub ON update_manifests(published_at DESC, id DESC)')

  const selectLatestStmt = db.prepare(`
    SELECT id, latest_version, min_supported_version, published_at, manifest_json, created_at
    FROM update_manifests
    ORDER BY published_at DESC, id DESC
    LIMIT 1
  `)

  const insertManifestStmt = db.prepare(`
    INSERT INTO update_manifests (latest_version, min_supported_version, published_at, manifest_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `)

  function getLatestRow() {
    return selectLatestStmt.get() || null
  }

  function getLatestManifest() {
    const row = getLatestRow()
    if (!row) return null
    try {
      return JSON.parse(row.manifest_json)
    } catch {
      return null
    }
  }

  function publishManifest(manifest, { publicKeyHex, allowHttpForTests = false } = {}) {
    const verified = verifyUpdateManifest(manifest, { publicKeyHex, allowHttpForTests })
    if (!verified.ok) {
      return { ok: false, status: 400, error: verified.reason }
    }

    const existing = getLatestRow()
    if (existing && verified.payload.publishedAt < Number(existing.published_at || 0)) {
      return { ok: false, status: 409, error: 'stale-published-at' }
    }

    // Keeps the signed per-platform installers (Windows) alongside the v1 payload.
    const canonicalManifest = canonicalVerifiedManifest(verified)
    insertManifestStmt.run(
      verified.payload.latestVersion,
      verified.payload.minSupportedVersion,
      verified.payload.publishedAt,
      JSON.stringify(canonicalManifest),
      Date.now()
    )
    return {
      ok: true,
      latestVersion: verified.payload.latestVersion,
      minSupportedVersion: verified.payload.minSupportedVersion,
      publishedAt: verified.payload.publishedAt,
    }
  }

  function isAdminAuthorized(req) {
    if (!authToken) {
      return process.env.EASYREMOTE_ALLOW_UNAUTH_ADMIN === '1'
    }
    const bearer = parseBearerToken(req)
    return Boolean(bearer && safeTokenEquals(bearer, authToken))
  }

  async function handleHttpRoutes(req, res, pathname) {
    if (pathname === API_PATHS.UPDATE_MANIFEST && req.method === 'GET') {
      const manifest = getLatestManifest()
      if (!manifest) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=15',
        })
        res.end(JSON.stringify({ ok: false, error: 'no-manifest' }))
        return true
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
      })
      res.end(JSON.stringify({ ok: true, manifest }))
      return true
    }

    if (pathname === API_PATHS.ADMIN_UPDATE_PUBLISH && req.method === 'POST') {
      if (!isAdminAuthorized(req)) {
        const status = authToken ? 401 : 403
        sendHttpJson(res, status, {
          ok: false,
          error: authToken ? 'Unauthorized' : 'Admin publish token not configured',
        })
        return true
      }

      const body = await readBodyJson(req)
      const manifest = body && body.manifest ? body.manifest : body
      const allowHttpForTests = process.env.EASYREMOTE_ALLOW_HTTP_UPDATE_FOR_TESTS === '1'
      const pubKeyOverride = process.env.EASYREMOTE_TEST_UPDATE_PUBKEY_HEX || undefined
      const result = publishManifest(manifest, {
        publicKeyHex: pubKeyOverride,
        allowHttpForTests,
      })
      if (!result.ok) {
        sendHttpJson(res, result.status || 400, { ok: false, error: result.error })
        return true
      }
      sendHttpJson(res, 200, result)
      return true
    }

    return false
  }

  function close() {
    try {
      db.close()
    } catch {
      // ignore close errors
    }
  }

  return {
    getLatestManifest,
    publishManifest,
    handleHttpRoutes,
    close,
  }
}
