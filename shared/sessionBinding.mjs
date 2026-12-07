import crypto from 'node:crypto'
import { extractSdpFingerprints, fingerprintsCovered, normalizeFingerprints, sameFingerprintSet } from './sdpFingerprint.mjs'

/**
 * Y1 end-to-end identity binding (networking.md D7). Main-process only: device private keys and session keys never
 * reach the renderer.
 *
 * L1 handshake. The controller signs its ephemeral X25519 key with its device key (peerAuth.e2e); the host signs a
 * transcript over both device keys, both ephemeral keys, both client ids, the session id and a hash of the
 * controller's signature (session:accept hostAuth). K = HKDF(X25519, salt = sha256(host transcript)). The hub only
 * forwards these fields: it can drop them (the peer then shows as unverified, or fails once pinned) but cannot forge
 * them.
 *
 * L2 binding. Every offer and answer carries an HMAC (key derived from K per role) over the normalised DTLS
 * fingerprints of the SDP being sent, so an SDP whose fingerprints the hub rewrote is refused before
 * setRemoteDescription.
 */

export const E2E_VERSION = 1
export const E2E_MAX_SKEW_MS = 120_000
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => canonicalStringify(v)).join(',')}]`
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`
}

const canon = (obj) => Buffer.from(canonicalStringify(obj), 'utf8')
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const hex32 = (v) => (/^[a-f0-9]{64}$/.test(String(v || '').trim().toLowerCase()) ? String(v).trim().toLowerCase() : '')

export function hkdf(ikm, salt, info, length = 32) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt || Buffer.alloc(0), Buffer.from(String(info), 'utf8'), length))
}

// ---------------------------------------------------------------------------
// Device keys: Ed25519 today; P-256 (uncompressed point hex, IEEE-P1363 signatures) for the P7 receivers.
// ---------------------------------------------------------------------------

export function normalizeDeviceKey(alg, publicKeyHex) {
  const a = String(alg || 'ed25519').toLowerCase()
  const pub = String(publicKeyHex || '').trim().toLowerCase()
  if (a === 'ed25519' && /^[a-f0-9]{64}$/.test(pub)) return { alg: 'ed25519', publicKeyHex: pub }
  if (a === 'p256' && /^04[a-f0-9]{128}$/.test(pub)) return { alg: 'p256', publicKeyHex: pub }
  return null
}

function publicKeyObject({ alg, publicKeyHex }) {
  const key = normalizeDeviceKey(alg, publicKeyHex)
  if (!key) throw new Error('invalid-public-key')
  if (key.alg === 'ed25519') {
    return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(key.publicKeyHex, 'hex')]), format: 'der', type: 'spki' })
  }
  const raw = Buffer.from(key.publicKeyHex, 'hex')
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  })
}

export function signWithDeviceKey({ alg = 'ed25519', privateKeyPem }, bytes) {
  const key = crypto.createPrivateKey(String(privateKeyPem || ''))
  if (String(alg).toLowerCase() === 'p256') {
    return crypto.sign('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }).toString('hex')
  }
  return crypto.sign(null, bytes, key).toString('hex')
}

export function verifyDeviceSignature({ alg = 'ed25519', publicKeyHex }, bytes, signatureHex) {
  const sig = String(signatureHex || '').trim().toLowerCase()
  if (!/^[a-f0-9]{128}$/.test(sig)) return false
  try {
    const key = publicKeyObject({ alg, publicKeyHex })
    if (String(alg).toLowerCase() === 'p256') {
      return crypto.verify('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'hex'))
    }
    return crypto.verify(null, bytes, key, Buffer.from(sig, 'hex'))
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Ephemeral X25519
// ---------------------------------------------------------------------------

export function generateEphemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  return { publicKeyHex: spki.subarray(spki.length - 32).toString('hex'), privateKey }
}

export function x25519(privateKey, peerPublicKeyHex) {
  const pub = hex32(peerPublicKeyHex)
  if (!pub) throw new Error('invalid-ephemeral-key')
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(pub, 'hex')]), format: 'der', type: 'spki' })
  const secret = crypto.diffieHellman({ privateKey, publicKey })
  if (secret.every((b) => b === 0)) throw new Error('weak-ephemeral-key')
  return secret
}

// ---------------------------------------------------------------------------
// L1 handshake transcripts
// ---------------------------------------------------------------------------

export function buildControllerTranscript({ sessionId, controllerClientId, hostClientId, controllerPub, controllerAlg = 'ed25519', controllerEphPub, ts }) {
  return canon({
    p: 'polaris-e2e-hs-v1',
    role: 'controller',
    sessionId: String(sessionId || ''),
    controllerClientId: String(controllerClientId || ''),
    hostClientId: String(hostClientId || ''),
    controllerPub: String(controllerPub || '').toLowerCase(),
    controllerAlg: String(controllerAlg || 'ed25519'),
    controllerEphPub: String(controllerEphPub || '').toLowerCase(),
    ts: Number(ts) || 0,
  })
}

export function buildHostTranscript({
  sessionId,
  controllerClientId,
  hostClientId,
  controllerPub,
  controllerAlg = 'ed25519',
  controllerEphPub,
  controllerSig,
  hostPub,
  hostAlg = 'ed25519',
  hostEphPub,
  ts,
}) {
  return canon({
    p: 'polaris-e2e-hs-v1',
    role: 'host',
    sessionId: String(sessionId || ''),
    controllerClientId: String(controllerClientId || ''),
    hostClientId: String(hostClientId || ''),
    controllerPub: String(controllerPub || '').toLowerCase(),
    controllerAlg: String(controllerAlg || 'ed25519'),
    controllerEphPub: String(controllerEphPub || '').toLowerCase(),
    controllerSigHash: sha256Hex(Buffer.from(String(controllerSig || '').toLowerCase(), 'utf8')),
    hostPub: String(hostPub || '').toLowerCase(),
    hostAlg: String(hostAlg || 'ed25519'),
    hostEphPub: String(hostEphPub || '').toLowerCase(),
    ts: Number(ts) || 0,
  })
}

export function deriveSessionKeys(sharedSecret, hostTranscript) {
  const hsBuf = crypto.createHash('sha256').update(hostTranscript).digest()
  return { K: hkdf(sharedSecret, hsBuf, 'polaris-e2e-k-v1', 32), hs: hsBuf.toString('hex') }
}

/** Six digits both people can compare out loud for a first-contact (assist code) session. */
export function verificationCode(hs) {
  const buf = crypto.createHash('sha256').update(`polaris-sas-v1|${String(hs || '')}`).digest()
  return String(buf.readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

/** Controller side: the e2e block that rides in peerAuth, plus the ephemeral private key to keep. */
export function createControllerE2e({ alg = 'ed25519', privateKeyPem, publicKeyHex, sessionId, controllerClientId, hostClientId, ts }) {
  const eph = generateEphemeral()
  const transcript = buildControllerTranscript({
    sessionId,
    controllerClientId,
    hostClientId,
    controllerPub: publicKeyHex,
    controllerAlg: alg,
    controllerEphPub: eph.publicKeyHex,
    ts,
  })
  const sig = signWithDeviceKey({ alg, privateKeyPem }, transcript)
  return { e2e: { v: E2E_VERSION, kex: 'x25519', ephPub: eph.publicKeyHex, sig }, ephPrivate: eph.privateKey }
}

export function verifyControllerE2e({ e2e, controllerPub, controllerAlg = 'ed25519', sessionId, controllerClientId, hostClientId, ts }) {
  if (!e2e || typeof e2e !== 'object') return { ok: false, reason: 'missing-e2e' }
  if (Number(e2e.v) !== E2E_VERSION || e2e.kex !== 'x25519') return { ok: false, reason: 'unsupported-e2e' }
  if (!hex32(e2e.ephPub)) return { ok: false, reason: 'invalid-ephemeral-key' }
  const transcript = buildControllerTranscript({
    sessionId,
    controllerClientId,
    hostClientId,
    controllerPub,
    controllerAlg,
    controllerEphPub: e2e.ephPub,
    ts,
  })
  return verifyDeviceSignature({ alg: controllerAlg, publicKeyHex: controllerPub }, transcript, e2e.sig)
    ? { ok: true }
    : { ok: false, reason: 'bad-e2e-signature' }
}

/** Host side, after the controller's peerAuth (and its e2e block) verified: the hostAuth for session:accept and K. */
export function createHostAuth({
  alg = 'ed25519',
  privateKeyPem,
  publicKeyHex,
  sessionId,
  controllerClientId,
  hostClientId,
  controllerPub,
  controllerAlg = 'ed25519',
  controllerE2e,
  ts = Date.now(),
  extra = {},
}) {
  const eph = generateEphemeral()
  const transcript = buildHostTranscript({
    sessionId,
    controllerClientId,
    hostClientId,
    controllerPub,
    controllerAlg,
    controllerEphPub: controllerE2e.ephPub,
    controllerSig: controllerE2e.sig,
    hostPub: publicKeyHex,
    hostAlg: alg,
    hostEphPub: eph.publicKeyHex,
    ts,
  })
  const sig = signWithDeviceKey({ alg, privateKeyPem }, transcript)
  const keys = deriveSessionKeys(x25519(eph.privateKey, controllerE2e.ephPub), transcript)
  return {
    hostAuth: { v: E2E_VERSION, alg, publicKeyHex, kex: 'x25519', ephPub: eph.publicKeyHex, ts, sig, ...extra },
    keys,
  }
}

/** Controller side: check the host's signature and derive K. Whether the key is the expected device is the caller's call. */
export function verifyHostAuth({
  hostAuth,
  controllerEphPrivate,
  controllerPub,
  controllerAlg = 'ed25519',
  controllerE2e,
  sessionId,
  controllerClientId,
  hostClientId,
  nowMs = Date.now(),
  maxSkewMs = E2E_MAX_SKEW_MS,
}) {
  if (!hostAuth || typeof hostAuth !== 'object') return { ok: false, reason: 'missing-host-auth' }
  if (Number(hostAuth.v) !== E2E_VERSION || hostAuth.kex !== 'x25519') return { ok: false, reason: 'unsupported-e2e' }
  const key = normalizeDeviceKey(hostAuth.alg, hostAuth.publicKeyHex)
  if (!key) return { ok: false, reason: 'invalid-public-key' }
  if (!hex32(hostAuth.ephPub)) return { ok: false, reason: 'invalid-ephemeral-key' }
  const ts = Number(hostAuth.ts)
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > maxSkewMs) return { ok: false, reason: 'timestamp-expired' }
  const transcript = buildHostTranscript({
    sessionId,
    controllerClientId,
    hostClientId,
    controllerPub,
    controllerAlg,
    controllerEphPub: controllerE2e.ephPub,
    controllerSig: controllerE2e.sig,
    hostPub: key.publicKeyHex,
    hostAlg: key.alg,
    hostEphPub: hostAuth.ephPub,
    ts,
  })
  if (!verifyDeviceSignature(key, transcript, hostAuth.sig)) return { ok: false, reason: 'bad-host-signature' }
  let secret
  try {
    secret = x25519(controllerEphPrivate, hostAuth.ephPub)
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'kex-failed') }
  }
  return { ok: true, hostPub: key.publicKeyHex, hostAlg: key.alg, keys: deriveSessionKeys(secret, transcript) }
}

// ---------------------------------------------------------------------------
// L2: offer / answer binding
// ---------------------------------------------------------------------------

export function bindingKey(K, role) {
  return hkdf(K, null, `polaris-bind-v1|${role === 'host' ? 'host' : 'controller'}`, 32)
}

export function buildBindingTranscript({ hs, sessionId, role, kind, epoch = 0, seq = 0, iceRestart = false, fps = [], peerFps = [] }) {
  return canon({
    p: 'polaris-e2e-bind-v1',
    hs: String(hs || ''),
    sessionId: String(sessionId || ''),
    role: role === 'host' ? 'host' : 'controller',
    kind: kind === 'answer' ? 'answer' : 'offer',
    epoch: Number(epoch) || 0,
    seq: Number(seq) || 0,
    iceRestart: Boolean(iceRestart),
    fps: normalizeFingerprints(fps),
    peerFps: normalizeFingerprints(peerFps),
  })
}

/** The bind block for an outgoing offer or answer. peerSdp is the SDP we are answering (answers only). */
export function signBinding({ K, hs, sessionId, role, kind, epoch = 0, seq, iceRestart = false, sdp, peerSdp = '' }) {
  const fps = extractSdpFingerprints(sdp).filter((fp) => fp !== 'invalid')
  const peerFps = kind === 'answer' ? extractSdpFingerprints(peerSdp).filter((fp) => fp !== 'invalid') : []
  const mac = crypto
    .createHmac('sha256', bindingKey(K, role))
    .update(buildBindingTranscript({ hs, sessionId, role, kind, epoch, seq, iceRestart, fps, peerFps }))
    .digest('hex')
  return { v: E2E_VERSION, epoch: Number(epoch) || 0, seq: Number(seq) || 0, iceRestart: Boolean(iceRestart), fps, ...(kind === 'answer' ? { peerFps } : {}), mac }
}

/**
 * Check an incoming offer/answer before it is applied. peerRole is the sender's role. For an answer, localSdp is the
 * offer we sent: the answerer must have seen exactly our fingerprints. lastSeq is the highest seq accepted so far.
 * pinnedFps, when set (ICE restart on the same peer connection), must equal the bound fingerprints.
 */
export function verifyBinding({ K, hs, sessionId, peerRole, kind, bind, sdp, localSdp = '', lastSeq = -1, pinnedFps = null }) {
  if (!bind || typeof bind !== 'object') return { ok: false, reason: 'missing-binding' }
  if (Number(bind.v) !== E2E_VERSION) return { ok: false, reason: 'unsupported-binding' }
  const seq = Number(bind.seq)
  if (!Number.isInteger(seq) || seq <= lastSeq) return { ok: false, reason: 'binding-replayed' }
  const fps = normalizeFingerprints(bind.fps)
  const peerFps = normalizeFingerprints(bind.peerFps)
  const expected = crypto
    .createHmac('sha256', bindingKey(K, peerRole))
    .update(
      buildBindingTranscript({ hs, sessionId, role: peerRole, kind, epoch: bind.epoch, seq, iceRestart: bind.iceRestart, fps, peerFps })
    )
    .digest()
  const got = Buffer.from(String(bind.mac || ''), 'hex')
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return { ok: false, reason: 'bad-binding-mac' }
  const covered = fingerprintsCovered(extractSdpFingerprints(sdp), fps)
  if (!covered.ok) return covered
  if (kind === 'answer' && !sameFingerprintSet(peerFps, extractSdpFingerprints(localSdp))) {
    return { ok: false, reason: 'answer-saw-other-offer' }
  }
  if (pinnedFps && !sameFingerprintSet(pinnedFps, fps)) return { ok: false, reason: 'fingerprint-changed-on-restart' }
  return { ok: true, seq, fps }
}

/**
 * verified: the peer's key is in the trust list or proven by a certificate checked here, and the session is bound.
 * session: bound, but the key is only the one this session's signed request/answer named (first contact, assist).
 * unverified: an older peer with no binding.
 */
export function classifyBindingLevel({ bound, keyKnown }) {
  if (!bound) return 'unverified'
  return keyKnown ? 'verified' : 'session'
}
