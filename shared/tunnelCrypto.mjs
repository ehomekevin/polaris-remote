import crypto from 'node:crypto'
import {
  E2E_MAX_SKEW_MS,
  E2E_VERSION,
  canonicalStringify,
  generateEphemeral,
  hkdf,
  normalizeDeviceKey,
  signWithDeviceKey,
  verifyDeviceSignature,
  x25519,
} from './sessionBinding.mjs'

/**
 * Y1 / L3: encryption for bytes that do not travel inside DTLS (networking.md D7): the WS tunnel (fast relay media,
 * port mapping) and, in L3b, signaling fallbacks. Node side; shared/tunnelCryptoWeb.mjs is the WebCrypto twin with
 * the same wire format.
 *
 * Record: type(1) | counter(8, big-endian) | ciphertext | tag(16). AES-256-GCM, nonce = 4-byte prefix || counter,
 * AAD = type || counter || "<tunnelId>|<dir>". The WS path is ordered, so a receiver accepts only the next counter:
 * a dropped, replayed or reordered record closes the tunnel. Every 2^20 records both sides step the key with HKDF.
 */

export const RECORD_OVERHEAD = 25
export const REKEY_INTERVAL = 2 ** 20
export const TUNNEL_DIRS = ['c2h', 'h2c']

function keyMaterial(K, tunnelId, dir) {
  const m = hkdf(K, null, `polaris-tunnel-v1|${String(tunnelId)}|${dir}`, 36)
  return { key: m.subarray(0, 32), prefix: m.subarray(32, 36) }
}

/** Per-direction key and nonce prefix for one tunnel, from the session key K (or a tunnel-hello key). */
export function deriveTunnelKeys(K, tunnelId) {
  return { c2h: keyMaterial(K, tunnelId, 'c2h'), h2c: keyMaterial(K, tunnelId, 'h2c') }
}

export function nextEpochKey(key) {
  return hkdf(key, null, 'polaris-ku', 32)
}

function recordAad(type, ctrBuf, tunnelId, dir) {
  return Buffer.concat([Buffer.from([type & 0xff]), ctrBuf, Buffer.from(`${tunnelId}|${dir}`, 'utf8')])
}

function epochKeys(baseKey) {
  let epoch = 0
  let key = Buffer.from(baseKey)
  return (ctr) => {
    const want = Math.floor(ctr / REKEY_INTERVAL)
    if (want < epoch) throw new Error('tunnel-epoch-regressed')
    while (epoch < want) {
      key = nextEpochKey(key)
      epoch += 1
    }
    return key
  }
}

export function createSealer({ key, prefix, tunnelId, dir, startAt = 0 }) {
  const keyFor = epochKeys(key)
  let ctr = startAt
  return {
    get counter() {
      return ctr
    },
    seal(type, plaintext) {
      const ctrBuf = Buffer.alloc(8)
      ctrBuf.writeBigUInt64BE(BigInt(ctr))
      const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(ctr), Buffer.concat([prefix, ctrBuf]))
      cipher.setAAD(recordAad(type, ctrBuf, tunnelId, dir))
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
      ctr += 1
      return Buffer.concat([Buffer.from([type & 0xff]), ctrBuf, ct, cipher.getAuthTag()])
    },
  }
}

export function createOpener({ key, prefix, tunnelId, dir, startAt = 0 }) {
  const keyFor = epochKeys(key)
  let expected = startAt
  return {
    get counter() {
      return expected
    },
    /** Throws on any failure; the caller closes the tunnel. */
    open(record) {
      const buf = Buffer.isBuffer(record) ? record : Buffer.from(record)
      if (buf.length < RECORD_OVERHEAD) throw new Error('tunnel-record-short')
      const type = buf[0]
      const ctrBuf = buf.subarray(1, 9)
      const ctr = Number(ctrBuf.readBigUInt64BE())
      if (ctr !== expected) throw new Error(ctr < expected ? 'tunnel-record-replayed' : 'tunnel-record-gap')
      const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(ctr), Buffer.concat([prefix, ctrBuf]))
      decipher.setAAD(recordAad(type, ctrBuf, tunnelId, dir))
      decipher.setAuthTag(buf.subarray(buf.length - 16))
      const plaintext = Buffer.concat([decipher.update(buf.subarray(9, buf.length - 16)), decipher.final()])
      expected += 1
      return { type, plaintext }
    },
  }
}

/** Both ends of one tunnel: this side seals in its direction and opens the other. */
export function createTunnelCipher(K, tunnelId, role) {
  const keys = deriveTunnelKeys(K, tunnelId)
  const out = role === 'host' ? 'h2c' : 'c2h'
  const inn = role === 'host' ? 'c2h' : 'h2c'
  return {
    sealer: createSealer({ ...keys[out], tunnelId, dir: out }),
    opener: createOpener({ ...keys[inn], tunnelId, dir: inn }),
  }
}

// ---------------------------------------------------------------------------
// L3b: sealed signaling messages. The hub may deliver them over more than one path, so each carries a random nonce
// and a sequence number checked against a sliding replay window instead of a strict counter.
// ---------------------------------------------------------------------------

export const SEAL_WINDOW = 1024

export function deriveSealKeys(K) {
  return { c2h: hkdf(K, null, 'polaris-seal-v1|c2h', 32), h2c: hkdf(K, null, 'polaris-seal-v1|h2c', 32) }
}

export function createMessageSealer(key, dir) {
  let seq = 0
  return {
    seal(text) {
      const nonce = crypto.randomBytes(12)
      const seqBuf = Buffer.alloc(8)
      seqBuf.writeBigUInt64BE(BigInt(seq++))
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.concat([Buffer.from(`polaris-seal-v1|${dir}|`, 'utf8'), seqBuf]))
      const ct = Buffer.concat([cipher.update(Buffer.from(String(text), 'utf8')), cipher.final()])
      return Buffer.concat([nonce, seqBuf, ct, cipher.getAuthTag()]).toString('base64')
    },
  }
}

export function createMessageOpener(key, dir) {
  let highest = -1
  const seen = new Set()
  return {
    /** Returns the plaintext, or null for anything forged, garbled or replayed. */
    open(sealed) {
      let buf
      try {
        buf = Buffer.from(String(sealed || ''), 'base64')
      } catch {
        return null
      }
      if (buf.length < 12 + 8 + 16) return null
      const nonce = buf.subarray(0, 12)
      const seqBuf = buf.subarray(12, 20)
      const seq = Number(seqBuf.readBigUInt64BE())
      if (seq <= highest - SEAL_WINDOW || seen.has(seq)) return null
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
        decipher.setAAD(Buffer.concat([Buffer.from(`polaris-seal-v1|${dir}|`, 'utf8'), seqBuf]))
        decipher.setAuthTag(buf.subarray(buf.length - 16))
        const text = Buffer.concat([decipher.update(buf.subarray(20, buf.length - 16)), decipher.final()]).toString('utf8')
        seen.add(seq)
        if (seq > highest) highest = seq
        for (const s of seen) if (s <= highest - SEAL_WINDOW) seen.delete(s)
        return text
      } catch {
        return null
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Port-mapping tunnels opened without a bound session: each end sends a signed hello with an ephemeral X25519 key
// as its first frame; both derive the tunnel key from the two hellos.
// ---------------------------------------------------------------------------

function helloTranscript(h) {
  return Buffer.from(
    canonicalStringify({
      p: 'polaris-tunnel-hello-v1',
      tunnelId: String(h.tunnelId || ''),
      role: h.role === 'host' ? 'host' : 'controller',
      alg: String(h.alg || 'ed25519'),
      publicKeyHex: String(h.publicKeyHex || '').toLowerCase(),
      ephPub: String(h.ephPub || '').toLowerCase(),
      ts: Number(h.ts) || 0,
    }),
    'utf8'
  )
}

export function buildTunnelHello({ alg = 'ed25519', privateKeyPem, publicKeyHex, tunnelId, role, ts = Date.now() }) {
  const eph = generateEphemeral()
  const hello = { v: E2E_VERSION, purpose: 'tunnel', tunnelId: String(tunnelId), role: role === 'host' ? 'host' : 'controller', alg, publicKeyHex, ephPub: eph.publicKeyHex, ts }
  hello.sig = signWithDeviceKey({ alg, privateKeyPem }, helloTranscript(hello))
  return { hello, ephPrivate: eph.privateKey }
}

export function verifyTunnelHello({ hello, tunnelId, expectRole, nowMs = Date.now(), maxSkewMs = E2E_MAX_SKEW_MS }) {
  if (!hello || typeof hello !== 'object' || hello.purpose !== 'tunnel') return { ok: false, reason: 'missing-hello' }
  if (Number(hello.v) !== E2E_VERSION) return { ok: false, reason: 'unsupported-hello' }
  if (String(hello.tunnelId) !== String(tunnelId)) return { ok: false, reason: 'hello-wrong-tunnel' }
  if (hello.role !== expectRole) return { ok: false, reason: 'hello-wrong-role' }
  const key = normalizeDeviceKey(hello.alg, hello.publicKeyHex)
  if (!key) return { ok: false, reason: 'invalid-public-key' }
  if (Math.abs(nowMs - Number(hello.ts)) > maxSkewMs) return { ok: false, reason: 'timestamp-expired' }
  if (!verifyDeviceSignature(key, helloTranscript(hello), hello.sig)) return { ok: false, reason: 'bad-hello-signature' }
  return { ok: true, key }
}

export function deriveTunnelHelloKey({ ephPrivate, controllerHello, hostHello, role }) {
  const peer = role === 'host' ? controllerHello : hostHello
  const secret = x25519(ephPrivate, peer.ephPub)
  const salt = crypto
    .createHash('sha256')
    .update(canonicalStringify([String(controllerHello.sig), String(hostHello.sig)]))
    .digest()
  return hkdf(secret, salt, 'polaris-tunnel-k-v1', 32)
}
