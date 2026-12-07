import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decryptSecret as defaultDecryptSecret, encryptSecret as defaultEncryptSecret } from './configStore.mjs'
import { capPermissionForKey, normalizePermission, normalizeTrustSource } from './trustPermission.mjs'
import { generateP256Identity, signDeviceLink } from './receiverHandshake.mjs'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function resolveBaseDir(baseDir = '') {
  return path.resolve(baseDir || process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'))
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => canonicalStringify(v)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`
}

function signEd25519Payload(payload, privateKeyPem) {
  const keyObj = crypto.createPrivateKey(String(privateKeyPem || ''))
  return crypto.sign(null, Buffer.from(canonicalStringify(payload), 'utf8'), keyObj).toString('hex').toLowerCase()
}

function verifyEd25519Payload(payload, signatureHex, publicKeyHex) {
  const cleanPub = normalizePublicKeyHex(publicKeyHex)
  if (!cleanPub) return { ok: false, reason: 'invalid-public-key' }
  const cleanSig = String(signatureHex || '').trim().toLowerCase()
  if (!/^[a-f0-9]{128}$/.test(cleanSig)) return { ok: false, reason: 'invalid-signature-format' }
  try {
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(cleanPub, 'hex')])
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
    const valid = crypto.verify(null, Buffer.from(canonicalStringify(payload), 'utf8'), keyObj, Buffer.from(cleanSig, 'hex'))
    return valid ? { ok: true } : { ok: false, reason: 'bad-signature' }
  } catch {
    return { ok: false, reason: 'verify-error' }
  }
}

/** Ed25519 signature over the canonical JSON of a payload (sorted keys): shared by certificates and proofs. */
export function signCanonicalPayload(payload, privateKeyPem) {
  return signEd25519Payload(payload, privateKeyPem)
}

export function verifyCanonicalPayload(payload, signatureHex, publicKeyHex) {
  return verifyEd25519Payload(payload, signatureHex, publicKeyHex)
}

export function normalizePublicKeyHex(publicKeyHex) {
  const clean = String(publicKeyHex || '').trim().toLowerCase()
  return /^[a-f0-9]{64}$/.test(clean) ? clean : ''
}

/**
 * Any device key the trust store accepts (P7): Ed25519 (32-byte hex) or P-256 (uncompressed point, 65-byte hex).
 * Ed25519-only paths (certificates, peer challenges) keep using normalizePublicKeyHex.
 */
export function normalizeTrustKey(alg, publicKeyHex) {
  const a = String(alg || 'ed25519').toLowerCase()
  const clean = String(publicKeyHex || '').trim().toLowerCase()
  if (a === 'ed25519' && /^[a-f0-9]{64}$/.test(clean)) return { alg: 'ed25519', publicKeyHex: clean }
  if (a === 'p256' && /^04[a-f0-9]{128}$/.test(clean)) return { alg: 'p256', publicKeyHex: clean }
  return null
}

/** Ed25519 or P-256 public key hex, whichever it is; '' for anything else. */
export function normalizeAnyPublicKeyHex(publicKeyHex) {
  const clean = String(publicKeyHex || '').trim().toLowerCase()
  return /^[a-f0-9]{64}$/.test(clean) || /^04[a-f0-9]{128}$/.test(clean) ? clean : ''
}

/**
 * Formats a public key as a human-verifiable POLARIS fingerprint: sha256 over the raw key bytes of its algorithm
 * (32 bytes for Ed25519, the 65-byte uncompressed point for P-256).
 */
export function computePublicKeyFingerprint(publicKeyHex) {
  const clean = normalizeAnyPublicKeyHex(publicKeyHex)
  if (!clean) return ''
  const digest = crypto
    .createHash('sha256')
    .update(Buffer.from(clean, 'hex'))
    .digest('hex')
    .toUpperCase()
    .slice(0, 16)
  return `POLARIS-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}`
}

/**
 * Computes deterministic workspace identifier from a Root CA Ed25519 public key.
 */
export function computeWorkspaceId(rootPublicKeyHex) {
  const clean = normalizePublicKeyHex(rootPublicKeyHex)
  if (!clean) return ''
  return `ws_${crypto.createHash('sha256').update(Buffer.from(clean, 'hex')).digest('hex').slice(0, 12)}`
}

/**
 * Generates a fresh Ed25519 identity keypair for zero-server device authentication.
 */
export function generateDeviceIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const rawPub = spki.subarray(spki.length - 32)
  const publicKeyHex = rawPub.toString('hex').toLowerCase()
  return {
    publicKeyHex,
    privateKeyPem,
    fingerprint: computePublicKeyFingerprint(publicKeyHex),
  }
}

/**
 * Loads or generates and persists the local encrypted Ed25519 device identity.
 */
export function loadOrCreateDeviceIdentity({
  baseDir = '',
  encryptSecret = defaultEncryptSecret,
  decryptSecret = defaultDecryptSecret,
} = {}) {
  const dir = resolveBaseDir(baseDir)
  const identityPath = path.join(dir, 'device-identity.json')
  const existing = readJsonSafe(identityPath, null)

  if (existing && typeof existing === 'object') {
    const publicKeyHex = normalizePublicKeyHex(existing.publicKeyHex)
    const encPriv = String(existing.privateKeyEncrypted || '').trim()
    if (publicKeyHex && encPriv) {
      const privateKeyPem = typeof decryptSecret === 'function' ? decryptSecret(encPriv) : encPriv
      if (privateKeyPem && privateKeyPem.includes('BEGIN PRIVATE KEY')) {
        return {
          publicKeyHex,
          privateKeyPem,
          fingerprint: computePublicKeyFingerprint(publicKeyHex),
          createdAt: Number(existing.createdAt) || Date.now(),
        }
      }
    }
  }

  const generated = generateDeviceIdentity()
  const createdAt = Date.now()
  const privateKeyEncrypted =
    typeof encryptSecret === 'function' ? encryptSecret(generated.privateKeyPem) : generated.privateKeyPem
  writeJsonAtomic(identityPath, {
    schema: 1,
    publicKeyHex: generated.publicKeyHex,
    fingerprint: generated.fingerprint,
    privateKeyEncrypted,
    createdAt,
  })
  return {
    ...generated,
    createdAt,
  }
}

/**
 * P7: the host's receiver-facing P-256 identity (receivers can check P-256 but not Ed25519). Stored next to
 * device-identity.json, private key sealed with the same encryptSecret. When the Ed25519 device identity is given, a
 * deviceLink signed by it vouches for this key.
 */
export function loadOrCreateReceiverHostKey({
  baseDir = '',
  encryptSecret = defaultEncryptSecret,
  decryptSecret = defaultDecryptSecret,
  deviceIdentity = null,
} = {}) {
  const dir = resolveBaseDir(baseDir)
  const keyPath = path.join(dir, 'receiver-host-key.json')
  const existing = readJsonSafe(keyPath, null)
  let key = null
  if (existing && typeof existing === 'object' && existing.alg === 'p256') {
    const pub = normalizeTrustKey('p256', existing.publicKeyHex)
    const encPriv = String(existing.privateKeyEncrypted || '').trim()
    const privateKeyPem = pub && encPriv ? (typeof decryptSecret === 'function' ? decryptSecret(encPriv) : encPriv) : ''
    if (pub && privateKeyPem && privateKeyPem.includes('BEGIN PRIVATE KEY')) {
      key = { publicKeyHex: pub.publicKeyHex, privateKeyPem, createdAt: Number(existing.createdAt) || Date.now() }
    }
  }
  if (!key) {
    const generated = generateP256Identity()
    const createdAt = Date.now()
    writeJsonAtomic(keyPath, {
      schema: 1,
      alg: 'p256',
      publicKeyHex: generated.publicKeyHex,
      fingerprint: computePublicKeyFingerprint(generated.publicKeyHex),
      privateKeyEncrypted: typeof encryptSecret === 'function' ? encryptSecret(generated.privateKeyPem) : generated.privateKeyPem,
      createdAt,
    })
    key = { ...generated, createdAt }
  }
  let deviceLink = null
  if (deviceIdentity?.privateKeyPem && normalizePublicKeyHex(deviceIdentity.publicKeyHex)) {
    try {
      deviceLink = signDeviceLink(deviceIdentity, key.publicKeyHex)
    } catch {
      deviceLink = null
    }
  }
  return { alg: 'p256', ...key, fingerprint: computePublicKeyFingerprint(key.publicKeyHex), deviceLink }
}

/**
 * Builds deterministic canonical payload bytes for peer challenge signing/verification.
 */
export function buildPeerChallengePayload({ sessionId = '', fromClientId = '', targetClientId = '', timestampMs = 0 }) {
  return Buffer.from(
    `polaris-peer-auth-v1\n${String(sessionId)}\n${String(fromClientId)}\n${String(targetClientId)}\n${Number(timestampMs) || 0}`,
    'utf8'
  )
}

/**
 * Signs an outgoing remote session request challenge using the local Ed25519 private key.
 */
export function signPeerChallenge({
  privateKeyPem,
  sessionId,
  fromClientId,
  targetClientId,
  timestampMs = Date.now(),
}) {
  const payload = buildPeerChallengePayload({ sessionId, fromClientId, targetClientId, timestampMs })
  const keyObj = crypto.createPrivateKey(String(privateKeyPem || ''))
  const signatureHex = crypto.sign(null, payload, keyObj).toString('hex').toLowerCase()
  return {
    signatureHex,
    timestampMs,
  }
}

/**
 * Verifies an incoming Ed25519 peer challenge signature and checks timestamp skew bounds.
 */
export function verifyPeerChallenge({
  publicKeyHex,
  signatureHex,
  sessionId,
  fromClientId,
  targetClientId,
  timestampMs,
  nowMs = Date.now(),
  maxSkewMs = 120_000,
}) {
  const cleanPub = normalizePublicKeyHex(publicKeyHex)
  if (!cleanPub) return { ok: false, reason: 'invalid-public-key' }

  const cleanSig = String(signatureHex || '').trim().toLowerCase()
  if (!/^[a-f0-9]{128}$/.test(cleanSig)) return { ok: false, reason: 'invalid-signature-format' }

  const ts = Number(timestampMs)
  if (!Number.isFinite(ts) || Math.abs(Number(nowMs) - ts) > maxSkewMs) {
    return { ok: false, reason: 'timestamp-expired' }
  }

  try {
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(cleanPub, 'hex')])
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
    const payload = buildPeerChallengePayload({ sessionId, fromClientId, targetClientId, timestampMs: ts })
    const valid = crypto.verify(null, payload, keyObj, Buffer.from(cleanSig, 'hex'))
    if (!valid) return { ok: false, reason: 'bad-signature' }
    return { ok: true, fingerprint: computePublicKeyFingerprint(cleanPub) }
  } catch {
    return { ok: false, reason: 'verify-error' }
  }
}

function getTrustedPeersPath(baseDir = '') {
  return path.join(resolveBaseDir(baseDir), 'trusted-peers.json')
}

/**
 * Trust store schema 2 (networking.md D2/D2a). Each record carries the key algorithm, the permission this device
 * grants the peer, where the trust came from and whether it is remembered. Schema 1 files are read as
 * ed25519 / full / legacy / remembered (no behaviour change) and rewritten as schema 2 on the next change, with the
 * original kept once as trusted-peers.v1.bak.
 */
export const TRUST_STORE_SCHEMA = 2

function normalizeTrustRecord(p, fileSchema) {
  const key = normalizeTrustKey(p?.alg, p?.publicKeyHex)
  if (!key) return null
  const { alg, publicKeyHex: pk } = key
  const legacy = Number(fileSchema) < 2
  if (legacy && alg !== 'ed25519') return null
  return {
    alg,
    publicKeyHex: pk,
    fingerprint: String(p.fingerprint || computePublicKeyFingerprint(pk)),
    name: String(p.name || 'Polaris Peer'),
    os: String(p.os || 'unknown'),
    runtime: String(p.runtime || ''),
    codeId: String(p.codeId || ''),
    directUrl: String(p.directUrl || ''),
    permission: capPermissionForKey(legacy ? 'full' : normalizePermission(p.permission), { alg, runtime: p.runtime }),
    source: legacy ? 'legacy' : normalizeTrustSource(p.source),
    remember: legacy ? true : p.remember !== false,
    accountId: String(p.accountId || ''),
    // P7 receivers: how the private key is held ('webcrypto' | 'keystore' | 'software'); shown as the protection level.
    ...(alg === 'p256' ? { keyProtection: String(p.keyProtection || 'software') } : {}),
    trustedAt: Number(p.trustedAt) || Date.now(),
    lastSeenAt: Number(p.lastSeenAt) || Number(p.trustedAt) || Date.now(),
    // Y1: when this peer last proved an end-to-end bound session; from then on a session without binding is refused.
    ...(Number(p.e2eSeenAt) > 0 ? { e2eSeenAt: Number(p.e2eSeenAt) } : {}),
    // D4b: a paired TV the user allowed to control this computer. Kept apart from permission, which stays capped at
    // second-screen for P-256 keys.
    ...(normalizeControlGrant(p.controlGrant, { alg, runtime: p.runtime }) ? { controlGrant: normalizeControlGrant(p.controlGrant, { alg, runtime: p.runtime }) } : {}),
  }
}

const CONTROL_GRANT_MODES = ['control', 'view']
const CONTROL_GRANT_SOURCES = ['host', 'account']

/** A valid controlGrant, or null. Only P-256 TV receiver keys can hold one. */
export function normalizeControlGrant(grant, { alg = '', runtime = '' } = {}) {
  if (!grant || typeof grant !== 'object') return null
  if (alg !== 'p256' || runtime !== 'tv') return null
  if (!CONTROL_GRANT_MODES.includes(grant.mode)) return null
  return {
    mode: grant.mode,
    source: CONTROL_GRANT_SOURCES.includes(grant.source) ? grant.source : 'host',
    grantedAt: Number(grant.grantedAt) || Date.now(),
  }
}

function readTrustedPeersFile(baseDir = '') {
  const raw = readJsonSafe(getTrustedPeersPath(baseDir), null)
  const schema = Number(raw?.schema) || 1
  const peers = (Array.isArray(raw?.peers) ? raw.peers : []).map((p) => normalizeTrustRecord(p, schema)).filter(Boolean)
  return { schema, exists: Boolean(raw), peers }
}

function readTrustedPeersDoc(baseDir = '') {
  return readTrustedPeersFile(baseDir).peers
}

function writeTrustedPeersDoc(peers, baseDir = '') {
  const file = getTrustedPeersPath(baseDir)
  const current = readTrustedPeersFile(baseDir)
  if (current.exists && current.schema < TRUST_STORE_SCHEMA) {
    const bak = path.join(path.dirname(file), 'trusted-peers.v1.bak')
    try {
      if (!fs.existsSync(bak)) fs.copyFileSync(file, bak)
    } catch {}
  }
  writeJsonAtomic(file, { schema: TRUST_STORE_SCHEMA, peers })
}

export function listTrustedPeers({ baseDir = '' } = {}) {
  return readTrustedPeersDoc(baseDir)
}

export function getTrustedPeer(publicKeyHex, { baseDir = '' } = {}) {
  const clean = normalizeAnyPublicKeyHex(publicKeyHex)
  if (!clean) return null
  return readTrustedPeersDoc(baseDir).find((p) => p.publicKeyHex === clean) || null
}

export function isPeerTrusted(publicKeyHex, { baseDir = '' } = {}) {
  return Boolean(getTrustedPeer(publicKeyHex, { baseDir }))
}

/**
 * Records (or updates) trust in a peer key. An update keeps the existing permission and source unless new ones are
 * given. remember:false returns the record without storing it: a session-only grant. alg 'p256' is a P7 receiver key
 * and is always capped at second-screen.
 */
export function trustPeer(
  {
    alg = 'ed25519',
    publicKeyHex,
    keyProtection = '',
    name = '',
    os: peerOs = '',
    runtime = '',
    codeId = '',
    directUrl = '',
    permission,
    source,
    remember = true,
    accountId = '',
  } = {},
  { baseDir = '' } = {}
) {
  const key = normalizeTrustKey(alg, publicKeyHex)
  if (!key) {
    throw new Error(String(alg || '').toLowerCase() === 'p256' ? 'Invalid P-256 publicKeyHex' : 'Invalid Ed25519 publicKeyHex')
  }
  const clean = key.publicKeyHex
  const peers = readTrustedPeersDoc(baseDir)
  const now = Date.now()
  const idx = peers.findIndex((p) => p.publicKeyHex === clean)
  const prev = idx >= 0 ? peers[idx] : null
  const peerRuntime = String(runtime || prev?.runtime || '')
  const record = {
    alg: key.alg,
    publicKeyHex: clean,
    fingerprint: computePublicKeyFingerprint(clean),
    name: String(name || prev?.name || 'Polaris Peer'),
    os: String(peerOs || prev?.os || 'unknown'),
    runtime: peerRuntime,
    codeId: String(codeId || prev?.codeId || ''),
    directUrl: String(directUrl || prev?.directUrl || ''),
    permission: capPermissionForKey(normalizePermission(permission, prev?.permission || 'full'), { alg: key.alg, runtime: peerRuntime }),
    source: normalizeTrustSource(source, prev?.source || 'manual'),
    remember: remember !== false,
    accountId: String(accountId || prev?.accountId || ''),
    ...(key.alg === 'p256' ? { keyProtection: String(keyProtection || prev?.keyProtection || 'software') } : {}),
    trustedAt: prev ? prev.trustedAt : now,
    lastSeenAt: now,
    ...(prev?.e2eSeenAt ? { e2eSeenAt: prev.e2eSeenAt } : {}),
    // A grant is set only through setReceiverControlGrant; re-pairing keeps it while the key stays a TV receiver.
    ...(normalizeControlGrant(prev?.controlGrant, { alg: key.alg, runtime: peerRuntime })
      ? { controlGrant: prev.controlGrant }
      : {}),
  }
  if (!record.remember) return record
  if (idx >= 0) peers[idx] = record
  else peers.unshift(record)
  writeTrustedPeersDoc(peers, baseDir)
  return record
}

/** Y1: pin a trusted peer as end-to-end capable (no-op for keys not in the trust list). */
export function markPeerE2eSeen(publicKeyHex, { baseDir = '', nowMs = Date.now() } = {}) {
  const clean = normalizeAnyPublicKeyHex(publicKeyHex)
  if (!clean) return false
  const peers = readTrustedPeersDoc(baseDir)
  const idx = peers.findIndex((p) => p.publicKeyHex === clean)
  if (idx < 0) return false
  if (peers[idx].e2eSeenAt) return true
  peers[idx] = { ...peers[idx], e2eSeenAt: nowMs }
  writeTrustedPeersDoc(peers, baseDir)
  return true
}

/** P7 receivers: refresh lastSeenAt (and e2eSeenAt) after an authenticated handshake. No-op for unknown keys. */
export function touchTrustedPeer(publicKeyHex, { baseDir = '', nowMs = Date.now(), e2e = false } = {}) {
  const clean = normalizeAnyPublicKeyHex(publicKeyHex)
  if (!clean) return null
  const peers = readTrustedPeersDoc(baseDir)
  const idx = peers.findIndex((p) => p.publicKeyHex === clean)
  if (idx < 0) return null
  peers[idx] = { ...peers[idx], lastSeenAt: nowMs, ...(e2e && !peers[idx].e2eSeenAt ? { e2eSeenAt: nowMs } : {}) }
  writeTrustedPeersDoc(peers, baseDir)
  return peers[idx]
}

/**
 * D4b: allow (grant {mode, source}) or stop (null) a paired TV from controlling this computer. Returns the updated
 * record, or null when the key is not a trusted TV receiver.
 */
export function setReceiverControlGrant(publicKeyHex, grant, { baseDir = '', nowMs = Date.now() } = {}) {
  const clean = normalizeAnyPublicKeyHex(publicKeyHex)
  if (!clean) return null
  const peers = readTrustedPeersDoc(baseDir)
  const idx = peers.findIndex((p) => p.publicKeyHex === clean)
  if (idx < 0) return null
  const prev = peers[idx]
  const { controlGrant: _old, ...rest } = prev
  if (grant === null) {
    peers[idx] = rest
  } else {
    const next = normalizeControlGrant({ grantedAt: nowMs, ...grant }, { alg: prev.alg, runtime: prev.runtime })
    if (!next) return null
    peers[idx] = { ...rest, controlGrant: next }
  }
  writeTrustedPeersDoc(peers, baseDir)
  return peers[idx]
}

export function revokeTrustedPeer(publicKeyHex, { baseDir = '' } = {}) {
  const clean = normalizeAnyPublicKeyHex(publicKeyHex)
  if (!clean) return { ok: true, removed: false }
  const peers = readTrustedPeersDoc(baseDir)
  const next = peers.filter((p) => p.publicKeyHex !== clean)
  const removed = next.length !== peers.length
  if (removed) {
    writeTrustedPeersDoc(next, baseDir)
  }
  return { ok: true, removed }
}

// ---------------------------------------------------------------------------
// Personal Root CA (Workspace CA), Offline Device Certificates & CRL Gossip
// ---------------------------------------------------------------------------

function getWorkspaceCaPath(baseDir = '') {
  return path.join(resolveBaseDir(baseDir), 'workspace-ca.json')
}

function buildPublicWorkspaceSummary(doc) {
  if (!doc || !doc.rootPublicKeyHex || !doc.deviceCert) {
    return {
      configured: false,
      isAdmin: false,
      workspaceId: '',
      workspaceName: '',
      rootPublicKeyHex: '',
      rootFingerprint: '',
      deviceCert: null,
      crl: null,
    }
  }
  const rootPub = normalizePublicKeyHex(doc.rootPublicKeyHex)
  return {
    configured: true,
    isAdmin: Boolean(doc.rootPrivateKeyEncrypted),
    workspaceId: String(doc.workspaceId || computeWorkspaceId(rootPub)),
    workspaceName: String(doc.workspaceName || doc.deviceCert?.payload?.workspaceName || '我的 Polaris 设备组'),
    rootPublicKeyHex: rootPub,
    rootFingerprint: computePublicKeyFingerprint(rootPub),
    deviceCert: doc.deviceCert || null,
    crl: doc.crl || null,
  }
}

export function verifySignedCrl(crl, expectedRootPublicKeyHex = '') {
  if (!crl || typeof crl !== 'object' || crl.schema !== 1 || !crl.payload || typeof crl.payload !== 'object') {
    return { ok: false, reason: 'invalid-crl-envelope' }
  }
  const p = crl.payload
  if (p.purpose !== 'polaris-workspace-crl') {
    return { ok: false, reason: 'invalid-crl-purpose' }
  }
  const rootPub = normalizePublicKeyHex(p.rootPublicKeyHex)
  if (!rootPub) return { ok: false, reason: 'invalid-root-key' }
  if (expectedRootPublicKeyHex && normalizePublicKeyHex(expectedRootPublicKeyHex) !== rootPub) {
    return { ok: false, reason: 'root-key-mismatch' }
  }
  if (p.workspaceId !== computeWorkspaceId(rootPub)) {
    return { ok: false, reason: 'workspace-id-mismatch' }
  }
  const sigCheck = verifyEd25519Payload(p, crl.signatureHex, rootPub)
  if (!sigCheck.ok) return sigCheck
  const rev = Number(p.rev)
  if (!Number.isInteger(rev) || rev < 0) return { ok: false, reason: 'invalid-crl-rev' }
  const revokedPublicKeys = Array.isArray(p.revokedPublicKeys)
    ? p.revokedPublicKeys.map(normalizePublicKeyHex).filter(Boolean)
    : []
  return { ok: true, rev, revokedPublicKeys, rootPublicKeyHex: rootPub, workspaceId: p.workspaceId }
}

export function verifyDeviceCertificate(cert, { expectedRootPublicKeyHex = '', crl = null, nowMs = Date.now() } = {}) {
  if (!cert || typeof cert !== 'object' || cert.schema !== 1 || !cert.payload || typeof cert.payload !== 'object') {
    return { ok: false, reason: 'invalid-cert-envelope' }
  }
  const p = cert.payload
  if (p.purpose !== 'polaris-device-cert') {
    return { ok: false, reason: 'invalid-cert-purpose' }
  }
  const rootPub = normalizePublicKeyHex(p.rootPublicKeyHex)
  const devPub = normalizePublicKeyHex(p.devicePublicKeyHex)
  if (!rootPub || !devPub) return { ok: false, reason: 'invalid-cert-keys' }
  if (expectedRootPublicKeyHex && normalizePublicKeyHex(expectedRootPublicKeyHex) !== rootPub) {
    return { ok: false, reason: 'root-key-mismatch' }
  }
  if (p.workspaceId !== computeWorkspaceId(rootPub)) {
    return { ok: false, reason: 'workspace-id-mismatch' }
  }
  if (p.expiresAt !== null && p.expiresAt !== undefined && Number(p.expiresAt) <= Number(nowMs)) {
    return { ok: false, reason: 'cert-expired' }
  }
  const sigCheck = verifyEd25519Payload(p, cert.signatureHex, rootPub)
  if (!sigCheck.ok) return sigCheck

  if (crl) {
    const crlVer = verifySignedCrl(crl, rootPub)
    if (crlVer.ok && crlVer.revokedPublicKeys.includes(devPub)) {
      return { ok: false, reason: 'device-revoked', revoked: true }
    }
  }

  return {
    ok: true,
    workspaceId: p.workspaceId,
    workspaceName: String(p.workspaceName || ''),
    rootPublicKeyHex: rootPub,
    devicePublicKeyHex: devPub,
    deviceFingerprint: computePublicKeyFingerprint(devPub),
    deviceName: String(p.deviceName || ''),
    deviceOs: String(p.deviceOs || ''),
  }
}

export function getWorkspaceState({ baseDir = '' } = {}) {
  const doc = readJsonSafe(getWorkspaceCaPath(baseDir), null)
  return buildPublicWorkspaceSummary(doc)
}

function buildSignedCert({
  rootPrivateKeyPem,
  rootPublicKeyHex,
  workspaceId,
  workspaceName,
  devicePublicKeyHex,
  deviceName,
  deviceOs,
  issuedAt = Date.now(),
  expiresAt = null,
}) {
  const payload = {
    purpose: 'polaris-device-cert',
    workspaceId,
    workspaceName: String(workspaceName || '我的 Polaris 设备组'),
    rootPublicKeyHex,
    devicePublicKeyHex: normalizePublicKeyHex(devicePublicKeyHex),
    deviceName: String(deviceName || 'Polaris Device'),
    deviceOs: String(deviceOs || 'unknown'),
    issuedAt,
    expiresAt: expiresAt ?? null,
  }
  return {
    schema: 1,
    payload,
    signatureHex: signEd25519Payload(payload, rootPrivateKeyPem),
  }
}

function buildSignedCrl({
  rootPrivateKeyPem,
  rootPublicKeyHex,
  workspaceId,
  rev,
  revokedPublicKeys,
  updatedAt = Date.now(),
}) {
  const cleanList = Array.from(new Set((revokedPublicKeys || []).map(normalizePublicKeyHex).filter(Boolean))).sort()
  const payload = {
    purpose: 'polaris-workspace-crl',
    workspaceId,
    rootPublicKeyHex,
    rev: Number(rev) || 0,
    revokedPublicKeys: cleanList,
    updatedAt,
  }
  return {
    schema: 1,
    payload,
    signatureHex: signEd25519Payload(payload, rootPrivateKeyPem),
  }
}

export function createWorkspaceCa({
  workspaceName = '我的 Polaris 设备组',
  deviceName = os.hostname(),
  deviceOs = process.platform,
  baseDir = '',
  encryptSecret = defaultEncryptSecret,
  decryptSecret = defaultDecryptSecret,
} = {}) {
  const localIdentity = loadOrCreateDeviceIdentity({ baseDir, encryptSecret, decryptSecret })
  const rootId = generateDeviceIdentity()
  const workspaceId = computeWorkspaceId(rootId.publicKeyHex)
  const now = Date.now()
  const deviceCert = buildSignedCert({
    rootPrivateKeyPem: rootId.privateKeyPem,
    rootPublicKeyHex: rootId.publicKeyHex,
    workspaceId,
    workspaceName,
    devicePublicKeyHex: localIdentity.publicKeyHex,
    deviceName,
    deviceOs,
    issuedAt: now,
  })
  const crl = buildSignedCrl({
    rootPrivateKeyPem: rootId.privateKeyPem,
    rootPublicKeyHex: rootId.publicKeyHex,
    workspaceId,
    rev: 0,
    revokedPublicKeys: [],
    updatedAt: now,
  })
  const rootPrivateKeyEncrypted =
    typeof encryptSecret === 'function' ? encryptSecret(rootId.privateKeyPem) : rootId.privateKeyPem
  const doc = {
    schema: 1,
    workspaceId,
    workspaceName: String(workspaceName || '我的 Polaris 设备组'),
    rootPublicKeyHex: rootId.publicKeyHex,
    rootPrivateKeyEncrypted,
    deviceCert,
    crl,
    createdAt: now,
  }
  writeJsonAtomic(getWorkspaceCaPath(baseDir), doc)
  return buildPublicWorkspaceSummary(doc)
}

export function issueDeviceCertificate(
  { devicePublicKeyHex, deviceName = 'Polaris Device', deviceOs = 'unknown', expiresAt = null } = {},
  { baseDir = '', decryptSecret = defaultDecryptSecret } = {}
) {
  const targetPub = normalizePublicKeyHex(devicePublicKeyHex)
  if (!targetPub) {
    throw new Error('Invalid target devicePublicKeyHex (expected 64-char Ed25519 hex)')
  }
  const doc = readJsonSafe(getWorkspaceCaPath(baseDir), null)
  if (!doc || !doc.rootPrivateKeyEncrypted || !doc.rootPublicKeyHex) {
    throw new Error('Workspace Root CA admin key not initialized on this device')
  }
  const rootPrivateKeyPem =
    typeof decryptSecret === 'function' ? decryptSecret(doc.rootPrivateKeyEncrypted) : doc.rootPrivateKeyEncrypted
  if (!rootPrivateKeyPem || !rootPrivateKeyPem.includes('BEGIN PRIVATE KEY')) {
    throw new Error('Failed to decrypt Workspace Root CA private key')
  }
  const workspaceId = String(doc.workspaceId || computeWorkspaceId(doc.rootPublicKeyHex))
  const cert = buildSignedCert({
    rootPrivateKeyPem,
    rootPublicKeyHex: doc.rootPublicKeyHex,
    workspaceId,
    workspaceName: doc.workspaceName,
    devicePublicKeyHex: targetPub,
    deviceName,
    deviceOs,
    issuedAt: Date.now(),
    expiresAt,
  })
  const bundleObj = { cert, crl: doc.crl || null }
  const inviteBundle = `polaris-cert://${Buffer.from(JSON.stringify(bundleObj), 'utf8').toString('base64url')}`
  return {
    ok: true,
    cert,
    crl: doc.crl || null,
    inviteBundle,
  }
}

export function parseInviteBundle(raw) {
  if (!raw) throw new Error('Empty certificate bundle')
  if (typeof raw === 'object') {
    if (raw.cert) return { cert: raw.cert, crl: raw.crl || null }
    if (raw.payload?.purpose === 'polaris-device-cert') return { cert: raw, crl: null }
    throw new Error('Unrecognized certificate object')
  }
  const text = String(raw).trim()
  if (text.startsWith('polaris-cert://')) {
    const encoded = text.slice('polaris-cert://'.length).trim()
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    return parseInviteBundle(decoded)
  }
  const parsed = JSON.parse(text)
  return parseInviteBundle(parsed)
}

export function importDeviceCertificate(
  rawCertOrBundle,
  { baseDir = '', encryptSecret = defaultEncryptSecret, decryptSecret = defaultDecryptSecret } = {}
) {
  const { cert, crl } = parseInviteBundle(rawCertOrBundle)
  const localIdentity = loadOrCreateDeviceIdentity({ baseDir, encryptSecret, decryptSecret })
  const ver = verifyDeviceCertificate(cert, { crl })
  if (!ver.ok) {
    throw new Error(`Invalid device certificate: ${ver.reason}`)
  }
  if (ver.devicePublicKeyHex !== localIdentity.publicKeyHex) {
    throw new Error('Certificate belongs to a different device public key')
  }

  let verifiedCrl = null
  if (crl) {
    const crlVer = verifySignedCrl(crl, ver.rootPublicKeyHex)
    if (!crlVer.ok) {
      throw new Error(`Invalid bundled CRL: ${crlVer.reason}`)
    }
    verifiedCrl = crl
  }

  const existing = readJsonSafe(getWorkspaceCaPath(baseDir), null)
  const preserveAdminKey =
    existing && normalizePublicKeyHex(existing.rootPublicKeyHex) === ver.rootPublicKeyHex
      ? String(existing.rootPrivateKeyEncrypted || '')
      : ''

  const doc = {
    schema: 1,
    workspaceId: ver.workspaceId,
    workspaceName: ver.workspaceName || '我的 Polaris 设备组',
    rootPublicKeyHex: ver.rootPublicKeyHex,
    rootPrivateKeyEncrypted: preserveAdminKey,
    deviceCert: cert,
    crl: verifiedCrl || (existing && existing.rootPublicKeyHex === ver.rootPublicKeyHex ? existing.crl : null),
    createdAt: Number(existing?.createdAt) || Date.now(),
  }
  writeJsonAtomic(getWorkspaceCaPath(baseDir), doc)
  return buildPublicWorkspaceSummary(doc)
}

export function revokeWorkspaceDevice(
  devicePublicKeyHex,
  { baseDir = '', decryptSecret = defaultDecryptSecret } = {}
) {
  const targetPub = normalizePublicKeyHex(devicePublicKeyHex)
  if (!targetPub) {
    throw new Error('Invalid target devicePublicKeyHex')
  }
  const doc = readJsonSafe(getWorkspaceCaPath(baseDir), null)
  if (!doc || !doc.rootPrivateKeyEncrypted || !doc.rootPublicKeyHex) {
    throw new Error('Workspace Root CA admin key not initialized on this device')
  }
  const rootPrivateKeyPem =
    typeof decryptSecret === 'function' ? decryptSecret(doc.rootPrivateKeyEncrypted) : doc.rootPrivateKeyEncrypted
  if (!rootPrivateKeyPem || !rootPrivateKeyPem.includes('BEGIN PRIVATE KEY')) {
    throw new Error('Failed to decrypt Workspace Root CA private key')
  }
  const prevCrl = doc.crl && verifySignedCrl(doc.crl, doc.rootPublicKeyHex).ok ? doc.crl : null
  const prevRev = prevCrl ? Number(prevCrl.payload.rev) : 0
  const prevList = prevCrl ? prevCrl.payload.revokedPublicKeys : []
  const nextCrl = buildSignedCrl({
    rootPrivateKeyPem,
    rootPublicKeyHex: doc.rootPublicKeyHex,
    workspaceId: doc.workspaceId,
    rev: prevRev + 1,
    revokedPublicKeys: [...prevList, targetPub],
    updatedAt: Date.now(),
  })
  const nextDoc = { ...doc, crl: nextCrl }
  writeJsonAtomic(getWorkspaceCaPath(baseDir), nextDoc)
  return { ok: true, crl: nextCrl, workspace: buildPublicWorkspaceSummary(nextDoc) }
}

export function mergeWorkspaceCrl(incomingCrl, { baseDir = '' } = {}) {
  const doc = readJsonSafe(getWorkspaceCaPath(baseDir), null)
  if (!doc || !doc.rootPublicKeyHex) {
    return { ok: false, updated: false, reason: 'workspace-not-configured' }
  }
  const incomingVer = verifySignedCrl(incomingCrl, doc.rootPublicKeyHex)
  if (!incomingVer.ok) {
    return { ok: false, updated: false, reason: incomingVer.reason }
  }
  const currentVer = doc.crl ? verifySignedCrl(doc.crl, doc.rootPublicKeyHex) : { ok: false, rev: -1 }
  const currentRev = currentVer.ok ? currentVer.rev : -1
  if (incomingVer.rev > currentRev) {
    const nextDoc = { ...doc, crl: incomingCrl }
    writeJsonAtomic(getWorkspaceCaPath(baseDir), nextDoc)
    return { ok: true, updated: true, rev: incomingVer.rev }
  }
  return { ok: true, updated: false, rev: currentRev }
}

/**
 * Verifies an incoming session peer proof using Workspace CA (+ CRL gossip) first,
 * then pairwise Ed25519 trust store.
 */
export function verifyIncomingPeerAuth({
  peerAuth,
  sessionId,
  fromClientId,
  targetClientId,
  baseDir = '',
  nowMs = Date.now(),
  maxSkewMs = 120_000,
}) {
  if (!peerAuth || typeof peerAuth !== 'object') {
    return { ok: false, trusted: false, revoked: false, trustSource: 'none', reason: 'missing-peer-auth' }
  }
  const challenge = verifyPeerChallenge({
    publicKeyHex: peerAuth.publicKeyHex,
    signatureHex: peerAuth.signatureHex,
    sessionId,
    fromClientId,
    targetClientId,
    timestampMs: peerAuth.timestampMs,
    nowMs,
    maxSkewMs,
  })
  if (!challenge.ok) {
    return { ok: false, trusted: false, revoked: false, trustSource: 'none', reason: challenge.reason }
  }

  if (peerAuth.crl) {
    mergeWorkspaceCrl(peerAuth.crl, { baseDir })
  }

  const cleanPub = normalizePublicKeyHex(peerAuth.publicKeyHex)
  const workspace = getWorkspaceState({ baseDir })

  if (workspace.configured && peerAuth.deviceCert) {
    const certCheck = verifyDeviceCertificate(peerAuth.deviceCert, {
      expectedRootPublicKeyHex: workspace.rootPublicKeyHex,
      crl: workspace.crl,
      nowMs,
    })
    if (!certCheck.ok && certCheck.revoked && peerAuth.deviceCert?.payload?.devicePublicKeyHex === cleanPub) {
      return {
        ok: true,
        trusted: false,
        revoked: true,
        trustSource: 'revoked',
        fingerprint: challenge.fingerprint,
        reason: 'device-revoked',
      }
    }
    if (certCheck.ok && certCheck.devicePublicKeyHex === cleanPub) {
      return {
        ok: true,
        trusted: true,
        revoked: false,
        trustSource: 'workspace-ca',
        permission: 'full',
        workspaceId: workspace.workspaceId,
        fingerprint: challenge.fingerprint,
      }
    }
  }

  const trustedRecord = getTrustedPeer(cleanPub, { baseDir })
  if (trustedRecord) {
    return {
      ok: true,
      trusted: true,
      revoked: false,
      trustSource: 'pairwise',
      permission: trustedRecord.permission,
      source: trustedRecord.source,
      fingerprint: challenge.fingerprint,
    }
  }

  return {
    ok: true,
    trusted: false,
    revoked: false,
    trustSource: 'none',
    fingerprint: challenge.fingerprint,
  }
}

// ---------------------------------------------------------------------------
// Persistent Peer Endpoint Address Book (Mesh / Tailscale / LAN / IPv6 Gossip)
// ---------------------------------------------------------------------------

function getPeerEndpointsPath(baseDir = '') {
  return path.join(resolveBaseDir(baseDir), 'peer-endpoints.json')
}

function normalizeEndpointEntry(entry, defaultUpdatedAt) {
  if (!entry || typeof entry !== 'object') return null
  const wsUrl = String(entry.wsUrl || '').trim()
  if (!/^wss?:\/\/[^/\s]+/i.test(wsUrl)) return null
  const host = String(entry.host || '').trim()
  const port = Math.max(1, Math.min(65535, Number(entry.port) || 9446))
  const kind = entry.kind === 'lan' || entry.kind === 'ipv6' || entry.kind === 'mesh' ? entry.kind : 'mesh'
  const meshProvider =
    entry.meshProvider === 'tailscale' || entry.meshProvider === 'generic' ? entry.meshProvider : undefined
  const dnsName = entry.dnsName ? String(entry.dnsName).trim().slice(0, 128) : undefined
  return {
    kind,
    label: String(entry.label || (kind === 'mesh' ? 'Mesh 直连' : kind === 'lan' ? '局域网 LAN' : 'IPv6 直连')).slice(0, 64),
    host: host.slice(0, 128),
    port,
    wsUrl: wsUrl.slice(0, 256),
    ...(dnsName ? { dnsName } : {}),
    ...(meshProvider ? { meshProvider } : {}),
    updatedAt: Number(entry.updatedAt) || defaultUpdatedAt,
  }
}

function readPeerEndpointsDoc(baseDir = '') {
  const doc = readJsonSafe(getPeerEndpointsPath(baseDir), { schema: 1, records: [] })
  const list = Array.isArray(doc?.records) ? doc.records : []
  return list
    .map((r) => {
      const pk = normalizePublicKeyHex(r?.publicKeyHex)
      if (!pk) return null
      const updatedAt = Number(r?.updatedAt) || Date.now()
      const eps = (Array.isArray(r?.endpoints) ? r.endpoints : [])
        .map((ep) => normalizeEndpointEntry(ep, updatedAt))
        .filter(Boolean)
        .slice(0, 8)
      return {
        publicKeyHex: pk,
        fingerprint: String(r?.fingerprint || computePublicKeyFingerprint(pk)),
        workspaceId: String(r?.workspaceId || ''),
        name: String(r?.name || 'Polaris Peer'),
        os: String(r?.os || 'unknown'),
        clientId: String(r?.clientId || ''),
        source: String(r?.source || 'gossip'),
        updatedAt,
        endpoints: eps,
      }
    })
    .filter(Boolean)
}

export function recordPeerEndpoints(
  {
    publicKeyHex,
    fingerprint = '',
    workspaceId = '',
    name = 'Polaris Peer',
    os: peerOs = 'unknown',
    clientId = '',
    endpoints = [],
    source = 'gossip',
    updatedAt = Date.now(),
  } = {},
  { baseDir = '' } = {}
) {
  const cleanPub = normalizePublicKeyHex(publicKeyHex)
  if (!cleanPub) return null
  const ts = Number(updatedAt) || Date.now()
  const incoming = (Array.isArray(endpoints) ? endpoints : [])
    .map((ep) => normalizeEndpointEntry(ep, ts))
    .filter(Boolean)
  if (!incoming.length) return null

  const records = readPeerEndpointsDoc(baseDir)
  const idx = records.findIndex((r) => r.publicKeyHex === cleanPub)
  const prev = idx >= 0 ? records[idx] : null

  const byWs = new Map()
  for (const ep of prev?.endpoints || []) {
    byWs.set(ep.wsUrl, ep)
  }
  for (const ep of incoming) {
    const old = byWs.get(ep.wsUrl)
    if (!old || ep.updatedAt >= old.updatedAt) {
      byWs.set(ep.wsUrl, ep)
    }
  }

  const kindPriority = { mesh: 0, lan: 1, ipv6: 2 }
  const mergedEndpoints = Array.from(byWs.values())
    .sort((a, b) => {
      const pa = kindPriority[a.kind] ?? 9
      const pb = kindPriority[b.kind] ?? 9
      if (pa !== pb) return pa - pb
      return b.updatedAt - a.updatedAt
    })
    .slice(0, 8)

  const merged = {
    publicKeyHex: cleanPub,
    fingerprint: String(fingerprint || prev?.fingerprint || computePublicKeyFingerprint(cleanPub)),
    workspaceId: String(workspaceId || prev?.workspaceId || ''),
    name: String(name || prev?.name || 'Polaris Peer'),
    os: String(peerOs || prev?.os || 'unknown'),
    clientId: String(clientId || prev?.clientId || ''),
    source: String(source || prev?.source || 'gossip'),
    updatedAt: Math.max(ts, Number(prev?.updatedAt) || 0),
    endpoints: mergedEndpoints,
  }

  if (idx >= 0) records[idx] = merged
  else records.unshift(merged)

  records.sort((a, b) => b.updatedAt - a.updatedAt)
  writeJsonAtomic(getPeerEndpointsPath(baseDir), { schema: 1, records: records.slice(0, 64) })
  return merged
}

export function listKnownPeerEndpoints({ workspaceId = '', publicKeyHex = '', baseDir = '' } = {}) {
  const cleanPub = publicKeyHex ? normalizePublicKeyHex(publicKeyHex) : ''
  const cleanWs = String(workspaceId || '').trim()
  return readPeerEndpointsDoc(baseDir)
    .filter((r) => {
      if (cleanPub && r.publicKeyHex !== cleanPub) return false
      if (cleanWs && r.workspaceId !== cleanWs) return false
      return true
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function removeKnownPeerEndpoints(publicKeyHex, { baseDir = '' } = {}) {
  const cleanPub = normalizePublicKeyHex(publicKeyHex)
  if (!cleanPub) return { ok: true, removed: false }
  const records = readPeerEndpointsDoc(baseDir)
  const next = records.filter((r) => r.publicKeyHex !== cleanPub)
  const removed = next.length !== records.length
  if (removed) {
    writeJsonAtomic(getPeerEndpointsPath(baseDir), { schema: 1, records: next })
  }
  return { ok: true, removed }
}

