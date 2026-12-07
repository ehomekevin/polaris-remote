const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

function readBuildReleaseConfig() {
  try {
    const cfgPath = path.join(__dirname, '..', 'config', 'release-build.json')
    if (!fs.existsSync(cfgPath)) return {}
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const BUILD_CFG = readBuildReleaseConfig()
const UPDATE_SIGNATURE_TAG = 'polaris-update-v1'
// Installers for platforms other than macOS live beside the v1 payload, under their own signature. Clients
// released before this only read `schema`, `payload` and `signature`, so adding entries never breaks them.
const PLATFORMS_SIGNATURE_TAG = 'polaris-update-platforms-v1'
const PLATFORM_KEY_RE = /^(win32|linux)-(x64|arm64)$/
const PLATFORM_KINDS = new Set(['nsis'])
const PRODUCTION_UPDATE_ED25519_PUBKEY_HEX = String(
  process.env.POLARIS_UPDATE_PUBKEY_HEX || BUILD_CFG.updatePublicKeyHex || ''
)
  .trim()
  .toLowerCase()
const POLARIS_BUNDLE_ID = 'com.polaris.remote'
const POLARIS_TEAM_ID = String(process.env.POLARIS_TEAM_ID || BUILD_CFG.teamId || '').trim()

const SPKI_PREFIX_HEX = '302a300506032b6570032100'
const MAX_RELEASE_NOTES_LENGTH = 4000

/** Validates strict X.Y.Z semver strings. */
function isValidVersion(v) {
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v.trim())
}

/** Compares two X.Y.Z semver strings numerically, returning -1, 0, or 1. */
function compareVersions(a, b) {
  if (!isValidVersion(a) || !isValidVersion(b)) return 0
  const pa = a.trim().split('.').map(Number)
  const pb = b.trim().split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

/** Validates lowercase/uppercase 64-character SHA-256 hex digest. */
function isValidSha256Hex(h) {
  return typeof h === 'string' && /^[a-f0-9]{64}$/i.test(h.trim())
}

/** Ensures download URLs use HTTPS (or HTTP in explicit test mode) without embedded credentials. */
function isSafeHttpsUrl(u, { allowHttpForTests = false } = {}) {
  if (typeof u !== 'string' || !u.trim()) return false
  try {
    const parsed = new URL(u.trim())
    const protocolOk =
      parsed.protocol === 'https:' || (Boolean(allowHttpForTests) && parsed.protocol === 'http:')
    if (!protocolOk) return false
    if (parsed.username || parsed.password) return false
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') return false
    return true
  } catch {
    return false
  }
}

/** Serializes the canonical payload array signed by Ed25519. */
function canonicalUpdateString(payload) {
  return JSON.stringify([
    UPDATE_SIGNATURE_TAG,
    'update',
    payload.latestVersion,
    payload.minSupportedVersion,
    payload.releaseNotes,
    payload.downloadUrl,
    payload.dmgSha256,
    payload.publishedAt,
  ])
}

/**
 * Validates the per-platform installer map. Keys are `<platform>-<arch>`; macOS stays in the v1 payload.
 * An absent or empty map is valid and normalizes to {}.
 */
function validatePlatforms(platforms, { allowHttpForTests = false } = {}) {
  if (platforms === undefined || platforms === null) return { ok: true, platforms: {} }
  if (typeof platforms !== 'object' || Array.isArray(platforms)) return { ok: false, reason: 'invalid-platforms' }
  const out = {}
  for (const key of Object.keys(platforms).sort()) {
    const entry = platforms[key]
    if (!PLATFORM_KEY_RE.test(key) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'invalid-platform-entry' }
    }
    const downloadUrl = typeof entry.downloadUrl === 'string' ? entry.downloadUrl.trim() : ''
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : ''
    const kind = typeof entry.kind === 'string' ? entry.kind.trim() : ''
    if (!isSafeHttpsUrl(downloadUrl, { allowHttpForTests })) return { ok: false, reason: 'unsafe-platform-url' }
    if (!isValidSha256Hex(sha256)) return { ok: false, reason: 'invalid-platform-sha256' }
    if (!PLATFORM_KINDS.has(kind)) return { ok: false, reason: 'invalid-platform-kind' }
    out[key] = { downloadUrl, sha256, kind }
  }
  return { ok: true, platforms: out }
}

/** Serializes what the platforms signature covers: the release it belongs to plus every entry, key-sorted. */
function canonicalPlatformsString(payload, platforms) {
  return JSON.stringify([
    PLATFORMS_SIGNATURE_TAG,
    payload.latestVersion,
    payload.publishedAt,
    Object.keys(platforms)
      .sort()
      .map((key) => [key, platforms[key].kind, platforms[key].downloadUrl, platforms[key].sha256]),
  ])
}

/** Derives the raw 32-byte Ed25519 public key hex from a PEM private key. */
function deriveEd25519PublicKeyHex(privateKeyPem) {
  const priv = crypto.createPrivateKey(String(privateKeyPem || ''))
  const pubDer = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' })
  if (pubDer.length !== 44 || pubDer.subarray(0, 12).toString('hex') !== SPKI_PREFIX_HEX) {
    throw new Error('Unsupported Ed25519 SPKI layout')
  }
  return pubDer.subarray(12).toString('hex').toLowerCase()
}

/** Reconstructs a Node KeyObject from a 64-hex raw Ed25519 public key. */
function buildPublicKeyFromHex(hex) {
  const clean = String(hex || '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(clean)) {
    throw new Error('Invalid Ed25519 public key hex')
  }
  const der = Buffer.concat([Buffer.from(SPKI_PREFIX_HEX, 'hex'), Buffer.from(clean, 'hex')])
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' })
}

/** Validates and normalizes an unsigned update payload object. */
function validateUpdatePayload(payload, { allowHttpForTests = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'invalid-payload' }
  }
  if (payload.purpose !== 'update') {
    return { ok: false, reason: 'invalid-purpose' }
  }
  const latestVersion = typeof payload.latestVersion === 'string' ? payload.latestVersion.trim() : ''
  const minSupportedVersion =
    typeof payload.minSupportedVersion === 'string' ? payload.minSupportedVersion.trim() : ''
  if (!isValidVersion(latestVersion) || !isValidVersion(minSupportedVersion)) {
    return { ok: false, reason: 'invalid-version' }
  }
  if (compareVersions(minSupportedVersion, latestVersion) > 0) {
    return { ok: false, reason: 'min-exceeds-latest' }
  }
  if (typeof payload.releaseNotes !== 'string') {
    return { ok: false, reason: 'invalid-release-notes' }
  }
  const releaseNotes = payload.releaseNotes.trim()
  if (releaseNotes.length > MAX_RELEASE_NOTES_LENGTH) {
    return { ok: false, reason: 'release-notes-too-long' }
  }
  const downloadUrl = typeof payload.downloadUrl === 'string' ? payload.downloadUrl.trim() : ''
  if (!isSafeHttpsUrl(downloadUrl, { allowHttpForTests })) {
    return { ok: false, reason: 'unsafe-download-url' }
  }
  const dmgSha256 = typeof payload.dmgSha256 === 'string' ? payload.dmgSha256.trim().toLowerCase() : ''
  if (!isValidSha256Hex(dmgSha256)) {
    return { ok: false, reason: 'invalid-sha256' }
  }
  const publishedAt = Number(payload.publishedAt)
  if (!Number.isSafeInteger(publishedAt) || publishedAt <= 0) {
    return { ok: false, reason: 'invalid-published-at' }
  }
  return {
    ok: true,
    payload: {
      purpose: 'update',
      latestVersion,
      minSupportedVersion,
      releaseNotes,
      downloadUrl,
      dmgSha256,
      publishedAt,
    },
  }
}

/** Signs a validated update manifest payload with an Ed25519 private key PEM. */
function signUpdateManifest(payload, privateKeyPem, opts = {}) {
  const checked = validateUpdatePayload(payload, opts)
  if (!checked.ok) {
    throw new Error(`Invalid update payload: ${checked.reason}`)
  }
  const plat = validatePlatforms(opts.platforms, opts)
  if (!plat.ok) {
    throw new Error(`Invalid update platforms: ${plat.reason}`)
  }
  const privKey = crypto.createPrivateKey(String(privateKeyPem || ''))
  const msg = Buffer.from(canonicalUpdateString(checked.payload), 'utf8')
  const sig = crypto.sign(null, msg, privKey)
  const manifest = {
    schema: 1,
    payload: checked.payload,
    signature: sig.toString('hex').toLowerCase(),
  }
  if (Object.keys(plat.platforms).length > 0) {
    const platMsg = Buffer.from(canonicalPlatformsString(checked.payload, plat.platforms), 'utf8')
    manifest.platforms = plat.platforms
    manifest.platformsSignature = crypto.sign(null, platMsg, privKey).toString('hex').toLowerCase()
  }
  return manifest
}

/** Fail-closed Ed25519 signature and schema verification for an update manifest. */
function verifyUpdateManifest(manifest, opts = {}) {
  const pubHex = String(opts.publicKeyHex ?? PRODUCTION_UPDATE_ED25519_PUBKEY_HEX)
    .trim()
    .toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(pubHex)) {
    return { ok: false, reason: 'missing-public-key' }
  }
  if (!manifest || typeof manifest !== 'object' || Number(manifest.schema) !== 1) {
    return { ok: false, reason: 'invalid-schema' }
  }
  const sigHex = typeof manifest.signature === 'string' ? manifest.signature.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{128}$/.test(sigHex)) {
    return { ok: false, reason: 'invalid-signature-format' }
  }
  const checked = validateUpdatePayload(manifest.payload, opts)
  if (!checked.ok) {
    return { ok: false, reason: checked.reason }
  }
  let pubKeyObj
  try {
    pubKeyObj = buildPublicKeyFromHex(pubHex)
  } catch {
    return { ok: false, reason: 'invalid-public-key' }
  }
  const msg = Buffer.from(canonicalUpdateString(checked.payload), 'utf8')
  let sigOk = false
  try {
    sigOk = crypto.verify(null, msg, pubKeyObj, Buffer.from(sigHex, 'hex'))
  } catch {
    sigOk = false
  }
  if (!sigOk) {
    return { ok: false, reason: 'bad-signature' }
  }
  // A platforms map that is present must verify too: a tampered Windows entry rejects the whole manifest.
  let platforms = {}
  let platformsSignature = ''
  if (manifest.platforms !== undefined || manifest.platformsSignature !== undefined) {
    const plat = validatePlatforms(manifest.platforms, opts)
    if (!plat.ok) return { ok: false, reason: plat.reason }
    platformsSignature =
      typeof manifest.platformsSignature === 'string' ? manifest.platformsSignature.trim().toLowerCase() : ''
    if (!/^[a-f0-9]{128}$/.test(platformsSignature)) {
      return { ok: false, reason: 'invalid-platforms-signature-format' }
    }
    let platOk = false
    try {
      platOk = crypto.verify(
        null,
        Buffer.from(canonicalPlatformsString(checked.payload, plat.platforms), 'utf8'),
        pubKeyObj,
        Buffer.from(platformsSignature, 'hex')
      )
    } catch {
      platOk = false
    }
    if (!platOk) return { ok: false, reason: 'bad-platforms-signature' }
    platforms = plat.platforms
  }
  return {
    ok: true,
    payload: checked.payload,
    signature: sigHex,
    platforms,
    platformsSignature,
  }
}

/**
 * The installer a client on `platformKey` (e.g. 'darwin-arm64', 'win32-x64') should fetch from a verified
 * manifest, or null when this release has none for it. macOS reads the v1 payload's DMG.
 */
function selectPlatformAsset(verified, platformKey) {
  if (!verified || !verified.ok) return null
  if (String(platformKey).startsWith('darwin-')) {
    return { kind: 'dmg', downloadUrl: verified.payload.downloadUrl, sha256: verified.payload.dmgSha256 }
  }
  return (verified.platforms && verified.platforms[platformKey]) || null
}

/** The manifest exactly as verified, for storing or re-serving: unknown top-level fields are dropped. */
function canonicalVerifiedManifest(verified) {
  const out = { schema: 1, payload: verified.payload, signature: verified.signature }
  if (verified.platformsSignature) {
    out.platforms = verified.platforms
    out.platformsSignature = verified.platformsSignature
  }
  return out
}

module.exports = {
  UPDATE_SIGNATURE_TAG,
  PLATFORMS_SIGNATURE_TAG,
  PRODUCTION_UPDATE_ED25519_PUBKEY_HEX,
  POLARIS_BUNDLE_ID,
  POLARIS_TEAM_ID,
  isValidVersion,
  compareVersions,
  isValidSha256Hex,
  isSafeHttpsUrl,
  canonicalUpdateString,
  deriveEd25519PublicKeyHex,
  buildPublicKeyFromHex,
  validateUpdatePayload,
  signUpdateManifest,
  verifyUpdateManifest,
  validatePlatforms,
  canonicalPlatformsString,
  selectPlatformAsset,
  canonicalVerifiedManifest,
}
