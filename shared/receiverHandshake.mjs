import crypto from 'node:crypto'
import { canonicalStringify, hkdf, normalizeDeviceKey, signWithDeviceKey, verifyDeviceSignature } from './sessionBinding.mjs'

/**
 * P7: the second-screen receivers (browser page, Android TV) join the device trust model (networking.md D4).
 *
 * Receivers hold a P-256 device key (WebCrypto / Android Keystore; Ed25519 and X25519 are not available on the old
 * browsers and API-24 TVs we support), so the host answers with its own receiver-facing P-256 identity key and the key
 * exchange is P-256 ECDH. TV clocks are often wrong, so the handshake uses nonces from both sides instead of timestamps,
 * and the receiver commits to its nonce before it sees the host's: the six-digit code is only 20 bits, and without the
 * commitment a man in the middle could grind nonces until both codes matched.
 *
 *   M1 R->H second_screen:hello      { v:2, alg:'p256', publicKeyHex, runtime, name, keyProtection, kex:'p256', ephPub, commit, screen }
 *   M2 H->R second_screen:challenge  { v:2, hostAlg:'p256', hostPub, hostName, kex:'p256', hostEphPub, nonceH, sig, deviceLink?, known, hubVersion }
 *   M3 R->H second_screen:auth       { v:2, nonceR, sig }
 *
 *   commit = sha256hex('polaris-ss-commit-v1|' + nonceR + '|' + publicKeyHex + '|' + ephPub)
 *   T_host = canon{ p, role:'host', receiverAlg, receiverPub, receiverEphPub, commit, hostAlg, hostPub, hostEphPub, nonceH }
 *   T_recv = canon{ p, role:'receiver', hostT: sha256hex(T_host), hostSigHash: sha256hex(utf8(sig_host hex)), nonceR }
 *   hs     = sha256hex(T_recv);  K = HKDF-SHA256(ECDH-P256 x-coordinate, salt = sha256(T_recv) bytes, 'polaris-ss-k-v1', 32)
 *   code   = u32be(sha256('polaris-ss-sas-v1|' + hs)) mod 10^6, zero-padded to six digits; never sent on the wire
 *
 * Transcripts carry only lowercase hex and ASCII constants (device names stay out), so Node, the browser page and the
 * Java TV app produce byte-identical canonical JSON. After M3 the socket carries only Y1 L3 records
 * (shared/tunnelCrypto.mjs) under tunnelId 'ss|' + hs[0:32]: the receiver seals c2h, the host h2c.
 * tests/fixtures/receiver-handshake-vectors.json pins every step for the three implementations.
 */

export const RECEIVER_HS_VERSION = 2
export const RECEIVER_HS_PROTO = 'polaris-ss-hs-v1'
export const RECEIVER_DEVICE_LINK_PROTO = 'polaris-ss-hostlink-v1'
export const RECEIVER_RUNTIMES = ['web', 'tv']
export const RECEIVER_KEY_PROTECTIONS = ['webcrypto', 'keystore', 'software']
/** Record types on the encrypted receiver socket: media / ack bytes, and control JSON (utf8). */
export const RECEIVER_RECORD_BINARY = 1
export const RECEIVER_RECORD_CONTROL = 2

const P256_PUB = /^04[a-f0-9]{128}$/
const HEX16 = /^[a-f0-9]{32}$/
const HEX32 = /^[a-f0-9]{64}$/
const SIG = /^[a-f0-9]{128}$/

const lowerHex = (v) => String(v ?? '').trim().toLowerCase()
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest()
const sha256Hex = (buf) => sha256(buf).toString('hex')
const utf8 = (s) => Buffer.from(String(s), 'utf8')

// ---------------------------------------------------------------------------
// P-256 keys and ECDH
// ---------------------------------------------------------------------------

function publicHexFromJwk(jwk) {
  return `04${Buffer.from(jwk.x, 'base64url').toString('hex').padStart(64, '0')}${Buffer.from(jwk.y, 'base64url').toString('hex').padStart(64, '0')}`
}

function publicKeyObjectP256(publicKeyHex) {
  const pub = lowerHex(publicKeyHex)
  if (!P256_PUB.test(pub)) throw new Error('invalid-p256-key')
  const raw = Buffer.from(pub, 'hex')
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  })
}

/** P-256 private key object from a raw 32-byte scalar (hex): used by the test vectors. */
export function p256PrivateKeyFromScalar(dHex) {
  const d = Buffer.from(lowerHex(dHex).padStart(64, '0'), 'hex')
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.setPrivateKey(d)
  const pub = ecdh.getPublicKey()
  return crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: d.toString('base64url'),
      x: pub.subarray(1, 33).toString('base64url'),
      y: pub.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  })
}

export function p256PublicKeyHex(keyObject) {
  return publicHexFromJwk(keyObject.export({ format: 'jwk' }))
}

/** A P-256 identity key pair: the host's receiver-facing key, or a receiver key in tests. */
export function generateP256Identity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { publicKeyHex: p256PublicKeyHex(publicKey), privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
}

export function generateP256Ephemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { publicKeyHex: p256PublicKeyHex(publicKey), privateKey }
}

/** ECDH over P-256: the 32-byte x coordinate (what WebCrypto deriveBits(256) and Java KeyAgreement return). */
export function p256Ecdh(privateKey, peerPublicKeyHex) {
  const publicKey = publicKeyObjectP256(peerPublicKeyHex)
  const secret = crypto.diffieHellman({ privateKey, publicKey })
  if (secret.length !== 32 || secret.every((b) => b === 0)) throw new Error('weak-ephemeral-key')
  return secret
}

// ---------------------------------------------------------------------------
// Transcripts and derivations
// ---------------------------------------------------------------------------

export function receiverCommit({ nonceR, publicKeyHex, ephPub }) {
  return sha256Hex(utf8(`polaris-ss-commit-v1|${lowerHex(nonceR)}|${lowerHex(publicKeyHex)}|${lowerHex(ephPub)}`))
}

export function buildReceiverHostTranscript({ receiverAlg = 'p256', receiverPub, receiverEphPub, commit, hostAlg = 'p256', hostPub, hostEphPub, nonceH }) {
  return utf8(
    canonicalStringify({
      p: RECEIVER_HS_PROTO,
      role: 'host',
      receiverAlg: String(receiverAlg),
      receiverPub: lowerHex(receiverPub),
      receiverEphPub: lowerHex(receiverEphPub),
      commit: lowerHex(commit),
      hostAlg: String(hostAlg),
      hostPub: lowerHex(hostPub),
      hostEphPub: lowerHex(hostEphPub),
      nonceH: lowerHex(nonceH),
    })
  )
}

export function buildReceiverTranscript({ hostTranscript, hostSig, nonceR }) {
  return utf8(
    canonicalStringify({
      p: RECEIVER_HS_PROTO,
      role: 'receiver',
      hostT: sha256Hex(hostTranscript),
      hostSigHash: sha256Hex(utf8(lowerHex(hostSig))),
      nonceR: lowerHex(nonceR),
    })
  )
}

export function receiverSasCode(hs) {
  return String(sha256(utf8(`polaris-ss-sas-v1|${String(hs || '')}`)).readUInt32BE(0) % 1_000_000).padStart(6, '0')
}

export function receiverTunnelId(hs) {
  return `ss|${String(hs || '').slice(0, 32)}`
}

/** K, hs and the six-digit code from the ECDH secret and the receiver transcript. */
export function deriveReceiverKeys(sharedSecret, receiverTranscript) {
  const hsBuf = sha256(receiverTranscript)
  const hs = hsBuf.toString('hex')
  return { K: hkdf(sharedSecret, hsBuf, 'polaris-ss-k-v1', 32), hs, code: receiverSasCode(hs), tunnelId: receiverTunnelId(hs) }
}

/** The Ed25519 device key vouches for the receiver-facing P-256 key, so peers that can check Ed25519 can link them. */
export function buildDeviceLinkTranscript({ hostPub }) {
  return utf8(canonicalStringify({ p: RECEIVER_DEVICE_LINK_PROTO, hostAlg: 'p256', hostPub: lowerHex(hostPub) }))
}

export function signDeviceLink({ privateKeyPem, publicKeyHex }, hostPub) {
  return { alg: 'ed25519', publicKeyHex: lowerHex(publicKeyHex), sig: signWithDeviceKey({ alg: 'ed25519', privateKeyPem }, buildDeviceLinkTranscript({ hostPub })) }
}

export function verifyDeviceLink(link, hostPub) {
  if (!link || typeof link !== 'object' || link.alg !== 'ed25519') return false
  const key = normalizeDeviceKey('ed25519', link.publicKeyHex)
  return Boolean(key) && verifyDeviceSignature(key, buildDeviceLinkTranscript({ hostPub }), link.sig)
}

// ---------------------------------------------------------------------------
// Message validation
// ---------------------------------------------------------------------------

function cleanName(v) {
  // eslint-disable-next-line no-control-regex
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64)
}

/** Normalises M1; returns null for anything that is not a well-formed v2 hello. */
export function parseReceiverHello(msg) {
  if (!msg || typeof msg !== 'object' || Number(msg.v) !== RECEIVER_HS_VERSION) return null
  if (String(msg.alg) !== 'p256' || String(msg.kex) !== 'p256') return null
  const publicKeyHex = lowerHex(msg.publicKeyHex)
  const ephPub = lowerHex(msg.ephPub)
  const commit = lowerHex(msg.commit)
  if (!P256_PUB.test(publicKeyHex) || !P256_PUB.test(ephPub) || !HEX32.test(commit) || publicKeyHex === ephPub) return null
  const runtime = RECEIVER_RUNTIMES.includes(msg.runtime) ? msg.runtime : null
  if (!runtime) return null
  const keyProtection = RECEIVER_KEY_PROTECTIONS.includes(msg.keyProtection) ? msg.keyProtection : 'software'
  return {
    v: RECEIVER_HS_VERSION,
    alg: 'p256',
    publicKeyHex,
    runtime,
    name: cleanName(msg.name),
    keyProtection,
    kex: 'p256',
    ephPub,
    commit,
    screen: msg.screen && typeof msg.screen === 'object' && !Array.isArray(msg.screen) ? msg.screen : null,
  }
}

// ---------------------------------------------------------------------------
// Host side
// ---------------------------------------------------------------------------

/**
 * M2. hostKey is the host's receiver-facing P-256 identity ({ publicKeyHex, privateKeyPem }). Returns the challenge
 * to send and the state to keep until M3. nonceH / eph are injectable for the test vectors only.
 */
export function createHostChallenge({ hostKey, hello, hostName = '', deviceLink = null, known = false, hubVersion = '', nonceH, eph }) {
  const h = parseReceiverHello(hello)
  if (!h) throw new Error('invalid-hello')
  const hostPub = lowerHex(hostKey?.publicKeyHex)
  if (!P256_PUB.test(hostPub)) throw new Error('invalid-host-key')
  const hostEph = eph || generateP256Ephemeral()
  const nH = lowerHex(nonceH || crypto.randomBytes(16).toString('hex'))
  const hostTranscript = buildReceiverHostTranscript({
    receiverPub: h.publicKeyHex,
    receiverEphPub: h.ephPub,
    commit: h.commit,
    hostPub,
    hostEphPub: hostEph.publicKeyHex,
    nonceH: nH,
  })
  const sig = signWithDeviceKey({ alg: 'p256', privateKeyPem: hostKey.privateKeyPem }, hostTranscript)
  const challenge = {
    v: RECEIVER_HS_VERSION,
    hostAlg: 'p256',
    hostPub,
    hostName: cleanName(hostName),
    kex: 'p256',
    hostEphPub: hostEph.publicKeyHex,
    nonceH: nH,
    sig,
    ...(deviceLink ? { deviceLink } : {}),
    known: Boolean(known),
    hubVersion: String(hubVersion || ''),
  }
  return { challenge, pending: { hello: h, hostEphPrivate: hostEph.privateKey, hostTranscript, hostSig: sig } }
}

/** M3 on the host: commitment, receiver signature, then K / hs / code. */
export function verifyReceiverAuth({ pending, auth }) {
  if (!pending?.hello) return { ok: false, reason: 'no-handshake' }
  if (!auth || typeof auth !== 'object' || Number(auth.v) !== RECEIVER_HS_VERSION) return { ok: false, reason: 'unsupported-auth' }
  const nonceR = lowerHex(auth.nonceR)
  if (!HEX16.test(nonceR)) return { ok: false, reason: 'invalid-nonce' }
  const { hello } = pending
  if (receiverCommit({ nonceR, publicKeyHex: hello.publicKeyHex, ephPub: hello.ephPub }) !== hello.commit) {
    return { ok: false, reason: 'commit-mismatch' }
  }
  const receiverTranscript = buildReceiverTranscript({ hostTranscript: pending.hostTranscript, hostSig: pending.hostSig, nonceR })
  if (!SIG.test(lowerHex(auth.sig)) || !verifyDeviceSignature({ alg: 'p256', publicKeyHex: hello.publicKeyHex }, receiverTranscript, lowerHex(auth.sig))) {
    return { ok: false, reason: 'bad-receiver-signature' }
  }
  let secret
  try {
    secret = p256Ecdh(pending.hostEphPrivate, hello.ephPub)
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'kex-failed') }
  }
  return { ok: true, ...deriveReceiverKeys(secret, receiverTranscript) }
}

// ---------------------------------------------------------------------------
// Receiver side (Node reference; the browser and TV implement the same steps)
// ---------------------------------------------------------------------------

export function createReceiverHello({ key, runtime = 'web', name = '', keyProtection = 'software', screen = null, nonceR, eph }) {
  const publicKeyHex = lowerHex(key?.publicKeyHex)
  const e = eph || generateP256Ephemeral()
  const nR = lowerHex(nonceR || crypto.randomBytes(16).toString('hex'))
  const hello = {
    v: RECEIVER_HS_VERSION,
    alg: 'p256',
    publicKeyHex,
    runtime,
    name: cleanName(name),
    keyProtection,
    kex: 'p256',
    ephPub: e.publicKeyHex,
    commit: receiverCommit({ nonceR: nR, publicKeyHex, ephPub: e.publicKeyHex }),
    ...(screen ? { screen } : {}),
  }
  return { hello, pending: { key, nonceR: nR, ephPrivate: e.privateKey, hello } }
}

/**
 * M2 on the receiver: check the host's signature over our hello (and, when pinned, that it is the pinned host), then
 * build M3 and derive K. A receiver that pinned a host must refuse any other host key.
 */
export function answerHostChallenge({ pending, challenge, pinnedHostPub = '' }) {
  if (!challenge || typeof challenge !== 'object' || Number(challenge.v) !== RECEIVER_HS_VERSION) return { ok: false, reason: 'unsupported-challenge' }
  if (challenge.hostAlg !== 'p256' || challenge.kex !== 'p256') return { ok: false, reason: 'unsupported-challenge' }
  const hostPub = lowerHex(challenge.hostPub)
  const hostEphPub = lowerHex(challenge.hostEphPub)
  const nonceH = lowerHex(challenge.nonceH)
  if (!P256_PUB.test(hostPub) || !P256_PUB.test(hostEphPub) || !HEX16.test(nonceH)) return { ok: false, reason: 'invalid-challenge' }
  if (pinnedHostPub && lowerHex(pinnedHostPub) !== hostPub) return { ok: false, reason: 'host-key-changed' }
  const { hello } = pending
  const hostTranscript = buildReceiverHostTranscript({
    receiverPub: hello.publicKeyHex,
    receiverEphPub: hello.ephPub,
    commit: hello.commit,
    hostPub,
    hostEphPub,
    nonceH,
  })
  const hostSig = lowerHex(challenge.sig)
  if (!verifyDeviceSignature({ alg: 'p256', publicKeyHex: hostPub }, hostTranscript, hostSig)) return { ok: false, reason: 'bad-host-signature' }
  let secret
  try {
    secret = p256Ecdh(pending.ephPrivate, hostEphPub)
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'kex-failed') }
  }
  const receiverTranscript = buildReceiverTranscript({ hostTranscript, hostSig, nonceR: pending.nonceR })
  const sig = signWithDeviceKey({ alg: 'p256', privateKeyPem: pending.key.privateKeyPem }, receiverTranscript)
  return {
    ok: true,
    auth: { v: RECEIVER_HS_VERSION, nonceR: pending.nonceR, sig },
    hostPub,
    hostName: cleanName(challenge.hostName),
    deviceLinked: challenge.deviceLink ? verifyDeviceLink(challenge.deviceLink, hostPub) : false,
    ...deriveReceiverKeys(secret, receiverTranscript),
  }
}
