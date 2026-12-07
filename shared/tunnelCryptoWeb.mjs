/**
 * WebCrypto twin of shared/tunnelCrypto.mjs for the renderer (Y1 / L3, L3b; networking.md D7). Same wire format, so
 * a record sealed in the main process opens here and the other way round. Keys arrive as raw bytes from the main
 * process and are imported non-extractable; operations are async, so callers must chain them to keep order.
 */

export const RECORD_OVERHEAD = 25
export const REKEY_INTERVAL = 2 ** 20
export const SEAL_WINDOW = 1024

const te = new TextEncoder()
const td = new TextDecoder()
const subtle = () => globalThis.crypto.subtle

function concat(...parts) {
  const len = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(len)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function u64(n) {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, BigInt(n))
  return b
}

const readU64 = (b, off) => Number(new DataView(b.buffer, b.byteOffset + off, 8).getBigUint64(0))

async function importAes(raw) {
  return subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

async function nextEpochRaw(raw) {
  const base = await subtle().importKey('raw', raw, 'HKDF', false, ['deriveBits'])
  const bits = await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode('polaris-ku') }, base, 256)
  return new Uint8Array(bits)
}

/** Epoch keys are stepped as raw bytes here (HKDF needs them); only the AES keys derived from them are imported. */
function epochKeys(raw) {
  let epoch = 0
  let cur = new Uint8Array(raw)
  let aes = null
  return async (ctr) => {
    const want = Math.floor(ctr / REKEY_INTERVAL)
    if (want < epoch) throw new Error('tunnel-epoch-regressed')
    while (epoch < want) {
      cur = await nextEpochRaw(cur)
      epoch += 1
      aes = null
    }
    if (!aes) aes = await importAes(cur)
    return aes
  }
}

const aadFor = (type, ctrBuf, tunnelId, dir) => concat(new Uint8Array([type & 0xff]), ctrBuf, te.encode(`${tunnelId}|${dir}`))

export function createSealerWeb({ key, prefix, tunnelId, dir, startAt = 0 }) {
  const keyFor = epochKeys(key)
  let ctr = startAt
  return {
    async seal(type, plaintext) {
      const n = ctr++
      const ctrBuf = u64(n)
      const ct = new Uint8Array(
        await subtle().encrypt(
          { name: 'AES-GCM', iv: concat(prefix, ctrBuf), additionalData: aadFor(type, ctrBuf, tunnelId, dir) },
          await keyFor(n),
          plaintext
        )
      )
      return concat(new Uint8Array([type & 0xff]), ctrBuf, ct)
    },
  }
}

export function createOpenerWeb({ key, prefix, tunnelId, dir, startAt = 0 }) {
  const keyFor = epochKeys(key)
  let expected = startAt
  return {
    /** Rejects on any failure; the caller closes the tunnel. Call one at a time, in arrival order. */
    async open(record) {
      const buf = record instanceof Uint8Array ? record : new Uint8Array(record)
      if (buf.length < RECORD_OVERHEAD) throw new Error('tunnel-record-short')
      const type = buf[0]
      const ctrBuf = buf.subarray(1, 9)
      const ctr = readU64(buf, 1)
      if (ctr !== expected) throw new Error(ctr < expected ? 'tunnel-record-replayed' : 'tunnel-record-gap')
      expected += 1
      const plaintext = new Uint8Array(
        await subtle().decrypt(
          { name: 'AES-GCM', iv: concat(prefix, ctrBuf), additionalData: aadFor(type, ctrBuf, tunnelId, dir) },
          await keyFor(ctr),
          buf.subarray(9)
        )
      )
      return { type, plaintext }
    },
  }
}

function b64encode(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

function b64decode(str) {
  const s = atob(String(str || ''))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/** L3b sealed signaling message, same format as createMessageSealer in tunnelCrypto.mjs. */
export async function createMessageSealerWeb(rawKey, dir) {
  const key = await importAes(rawKey)
  let seq = 0
  return {
    async seal(text) {
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12))
      const seqBuf = u64(seq++)
      const ct = new Uint8Array(
        await subtle().encrypt(
          { name: 'AES-GCM', iv: nonce, additionalData: concat(te.encode(`polaris-seal-v1|${dir}|`), seqBuf) },
          key,
          te.encode(String(text))
        )
      )
      return b64encode(concat(nonce, seqBuf, ct))
    },
  }
}

export async function createMessageOpenerWeb(rawKey, dir) {
  const key = await importAes(rawKey)
  let highest = -1
  const seen = new Set()
  return {
    /** Resolves to the plaintext, or null for anything forged, garbled or replayed. */
    async open(sealed) {
      let buf
      try {
        buf = b64decode(sealed)
      } catch {
        return null
      }
      if (buf.length < 12 + 8 + 16) return null
      const seq = readU64(buf, 12)
      if (seq <= highest - SEAL_WINDOW || seen.has(seq)) return null
      try {
        const pt = await subtle().decrypt(
          { name: 'AES-GCM', iv: buf.subarray(0, 12), additionalData: concat(te.encode(`polaris-seal-v1|${dir}|`), buf.subarray(12, 20)) },
          key,
          buf.subarray(20)
        )
        if (seen.has(seq)) return null
        seen.add(seq)
        if (seq > highest) highest = seq
        for (const s of seen) if (s <= highest - SEAL_WINDOW) seen.delete(s)
        return td.decode(pt)
      } catch {
        return null
      }
    },
  }
}
