import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizePublicKeyHex, signCanonicalPayload, verifyCanonicalPayload } from './peerTrust.mjs'

/**
 * Account device certificates (networking.md D2, P6).
 *
 * The authority server keeps one Ed25519 device-CA key, separate from the HMAC account-token secret. It signs a
 * device's own public key into a certificate once the device is approved for the account. A host verifies a
 * controller's certificate itself, against the CA key it pinned when it enrolled its own key with the same server,
 * so a "same account" claim from the cloud alone no longer hands over control.
 *
 * Device keys never leave the device: a device proves possession by signing a purpose-bound payload.
 */

export const DEVICE_CERT_PURPOSE = 'polaris-account-device-cert'
export const DEVICE_CERT_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DEVICE_PROOF_PURPOSES = Object.freeze(['enroll', 'approve', 'revoke'])
const PROOF_MAX_SKEW_MS = 5 * 60 * 1000

export function computeCaKid(caPublicKeyHex) {
  const clean = normalizePublicKeyHex(caPublicKeyHex)
  if (!clean) return ''
  return crypto.createHash('sha256').update(Buffer.from(clean, 'hex')).digest('hex').slice(0, 16)
}

/** Payload a device signs to enroll its own key, or to approve / revoke another device key of the same account. */
export function buildDeviceProofPayload({ purpose, accountId, devicePublicKeyHex, ts }) {
  if (!DEVICE_PROOF_PURPOSES.includes(purpose)) throw new Error(`Invalid device proof purpose: ${purpose}`)
  return {
    purpose: `polaris-device-${purpose}`,
    accountId: String(accountId || ''),
    devicePublicKeyHex: normalizePublicKeyHex(devicePublicKeyHex),
    ts: Number(ts) || 0,
  }
}

export function signDeviceProof({ purpose, accountId, devicePublicKeyHex, signerPublicKeyHex, privateKeyPem, ts = Date.now() }) {
  const payload = buildDeviceProofPayload({ purpose, accountId, devicePublicKeyHex, ts })
  return {
    publicKeyHex: normalizePublicKeyHex(signerPublicKeyHex),
    signatureHex: signCanonicalPayload(payload, privateKeyPem),
    ts: payload.ts,
  }
}

/** Checks a proof signed by proof.publicKeyHex for this purpose, account and subject key, within the clock window. */
export function verifyDeviceProof(proof, { purpose, accountId, devicePublicKeyHex, nowMs = Date.now() }) {
  const signer = normalizePublicKeyHex(proof?.publicKeyHex)
  if (!signer) return { ok: false, reason: 'invalid-signer' }
  const ts = Number(proof?.ts)
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > PROOF_MAX_SKEW_MS) return { ok: false, reason: 'proof-expired' }
  const payload = buildDeviceProofPayload({ purpose, accountId, devicePublicKeyHex, ts })
  if (!payload.devicePublicKeyHex) return { ok: false, reason: 'invalid-subject' }
  const res = verifyCanonicalPayload(payload, proof?.signatureHex, signer)
  return res.ok ? { ok: true, signerPublicKeyHex: signer } : { ok: false, reason: res.reason || 'bad-signature' }
}

export function issueAccountDeviceCert(
  { accountId, devicePublicKeyHex, deviceName = '', deviceOs = '', approval = null },
  { caPrivateKeyPem, caPublicKeyHex, nowMs = Date.now(), ttlMs = DEVICE_CERT_TTL_MS }
) {
  const devicePub = normalizePublicKeyHex(devicePublicKeyHex)
  if (!devicePub || !accountId) throw new Error('issueAccountDeviceCert: accountId and devicePublicKeyHex are required')
  const payload = {
    purpose: DEVICE_CERT_PURPOSE,
    accountId: String(accountId),
    alg: 'ed25519',
    devicePublicKeyHex: devicePub,
    deviceName: String(deviceName || '').slice(0, 80),
    deviceOs: String(deviceOs || '').slice(0, 24),
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    kid: computeCaKid(caPublicKeyHex),
    ...(approval ? { approval } : {}),
  }
  return { schema: 1, payload, signatureHex: signCanonicalPayload(payload, caPrivateKeyPem) }
}

/**
 * Verifies a certificate against a pinned CA key. Optionally binds it to an account, a device key and a local
 * revocation list (a Map of key -> revokedAt ms, or a Set meaning revoked for good). A certificate issued after the
 * revocation was noted counts: the server only issues one again once another device re-approved that key.
 * Returns the certified account and device on success.
 */
export function verifyAccountDeviceCert(
  cert,
  { caPublicKeyHex, expectedAccountId = '', devicePublicKeyHex = '', revokedKeys = null, nowMs = Date.now() } = {}
) {
  const ca = normalizePublicKeyHex(caPublicKeyHex)
  if (!ca) return { ok: false, reason: 'no-ca-pinned' }
  const payload = cert?.payload
  if (!payload || payload.purpose !== DEVICE_CERT_PURPOSE) return { ok: false, reason: 'not-a-device-cert' }
  if (payload.kid && payload.kid !== computeCaKid(ca)) return { ok: false, reason: 'unknown-ca' }
  const sig = verifyCanonicalPayload(payload, cert.signatureHex, ca)
  if (!sig.ok) return { ok: false, reason: 'bad-cert-signature' }
  if (!(Number(payload.expiresAt) > nowMs)) return { ok: false, reason: 'cert-expired' }
  const devicePub = normalizePublicKeyHex(payload.devicePublicKeyHex)
  if (!devicePub) return { ok: false, reason: 'invalid-device-key' }
  if (devicePublicKeyHex && normalizePublicKeyHex(devicePublicKeyHex) !== devicePub) {
    return { ok: false, reason: 'cert-key-mismatch' }
  }
  if (expectedAccountId && String(payload.accountId) !== String(expectedAccountId)) {
    return { ok: false, reason: 'other-account' }
  }
  if (revokedKeys && typeof revokedKeys.has === 'function' && revokedKeys.has(devicePub)) {
    const revokedAt = typeof revokedKeys.get === 'function' ? Number(revokedKeys.get(devicePub)) : Infinity
    if (!(Number(payload.issuedAt) > revokedAt)) return { ok: false, reason: 'device-revoked', revoked: true }
  }
  return { ok: true, accountId: String(payload.accountId), devicePublicKeyHex: devicePub, expiresAt: Number(payload.expiresAt) }
}

/**
 * Six-digit code both the new device and the approving device show, derived from the new key and the account,
 * so the user can tell the request on the old device is the device in their hand.
 */
export function computeDeviceShortCode(devicePublicKeyHex, accountId) {
  const digest = crypto
    .createHash('sha256')
    .update(`polaris-device-short-code\n${String(accountId || '')}\n${normalizePublicKeyHex(devicePublicKeyHex)}`)
    .digest()
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

// ---------------------------------------------------------------------------
// Device-side store: this device's own certificate, the CA key it was issued under (pinned on first save for that
// server origin), and keys this device has been told were revoked. Lives next to device-identity.json.
// ---------------------------------------------------------------------------

function storeDir(baseDir = '') {
  return path.resolve(baseDir || process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'))
}

function readJson(file, fallback) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback
  } catch {
    return fallback
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

const CERT_FILE = 'account-device-cert.json'
const REVOKED_FILE = 'account-revoked-keys.json'

export function getAccountDeviceCert({ baseDir = '' } = {}) {
  const doc = readJson(path.join(storeDir(baseDir), CERT_FILE), null)
  return doc && doc.cert && doc.ca ? doc : null
}

/**
 * Saves this device's certificate. The CA key is pinned per server origin: a later certificate from the same origin
 * signed by a different CA is refused (no silent CA swap). The certificate must be for this device's own key.
 */
export function saveAccountDeviceCert({ cert, ca, origin = '', ownPublicKeyHex }, { baseDir = '' } = {}) {
  const caPub = normalizePublicKeyHex(ca?.publicKeyHex)
  const check = verifyAccountDeviceCert(cert, { caPublicKeyHex: caPub, devicePublicKeyHex: ownPublicKeyHex })
  if (!check.ok) return { ok: false, reason: check.reason }
  const file = path.join(storeDir(baseDir), CERT_FILE)
  const prev = readJson(file, null)
  const pins = { ...(prev?.pins || {}) }
  const key = String(origin || '').toLowerCase()
  if (key && pins[key] && pins[key] !== caPub) return { ok: false, reason: 'ca-changed' }
  if (key) pins[key] = caPub
  const doc = { cert, ca: { kid: computeCaKid(caPub), alg: 'ed25519', publicKeyHex: caPub }, origin: key, pins, savedAt: Date.now() }
  writeJson(file, doc)
  return { ok: true, accountId: check.accountId, expiresAt: check.expiresAt }
}

/** Drops the certificate (logout / own key revoked) but keeps the per-origin CA pins. */
export function clearAccountDeviceCert({ baseDir = '' } = {}) {
  const file = path.join(storeDir(baseDir), CERT_FILE)
  const prev = readJson(file, null)
  if (!prev) return { ok: true }
  writeJson(file, { pins: prev.pins || {} })
  return { ok: true }
}

/** Keys this device saw revoked, with when (ms). Entries from the old keys-only format count as revoked for good. */
export function listRevokedDeviceKeys({ baseDir = '' } = {}) {
  const doc = readJson(path.join(storeDir(baseDir), REVOKED_FILE), { keys: [] })
  const out = new Map()
  for (const k of Array.isArray(doc.keys) ? doc.keys : []) {
    const clean = normalizePublicKeyHex(k)
    if (clean) out.set(clean, Infinity)
  }
  for (const [k, at] of Object.entries(doc.revoked && typeof doc.revoked === 'object' ? doc.revoked : {})) {
    const clean = normalizePublicKeyHex(k)
    if (clean && Number.isFinite(Number(at))) out.set(clean, Number(at))
  }
  return out
}

export function noteRevokedDeviceKey(publicKeyHex, { baseDir = '', nowMs = Date.now() } = {}) {
  const clean = normalizePublicKeyHex(publicKeyHex)
  if (!clean) return { ok: false }
  const revoked = {}
  for (const [k, at] of listRevokedDeviceKeys({ baseDir })) revoked[k] = Number.isFinite(at) ? at : nowMs
  revoked[clean] = nowMs
  writeJson(path.join(storeDir(baseDir), REVOKED_FILE), { revoked })
  return { ok: true }
}

/**
 * Host-side check of a controller's account certificate: signed by the CA this device's own certificate came from,
 * for this device's account, for the key that signed the session challenge, not revoked here.
 */
export function verifyControllerAccountCert(cert, { controllerPublicKeyHex, baseDir = '', nowMs = Date.now() }) {
  const own = getAccountDeviceCert({ baseDir })
  if (!own) return { ok: false, reason: 'host-not-enrolled' }
  return verifyAccountDeviceCert(cert, {
    caPublicKeyHex: own.ca.publicKeyHex,
    expectedAccountId: own.cert.payload.accountId,
    devicePublicKeyHex: controllerPublicKeyHex,
    revokedKeys: listRevokedDeviceKeys({ baseDir }),
    nowMs,
  })
}
