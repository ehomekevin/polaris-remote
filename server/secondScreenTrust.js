/*
 * Polaris second-screen receiver trust (P7, networking.md D4). Classic script: defines window.PolarisReceiverTrust.
 *
 * The page holds a P-256 device key in IndexedDB (db "polaris-receiver", store "identity"): a non-extractable WebCrypto
 * key on HTTPS pages, raw scalar bytes through the pure-JS shim (secondScreenSubtleFallback.js) on plain-HTTP LAN pages
 * where crypto.subtle does not exist; the host is told which ('webcrypto' | 'software'). The handshake and the record
 * layer are byte-compatible with shared/receiverHandshake.mjs and shared/tunnelCrypto.mjs
 * (tests/fixtures/receiver-handshake-vectors.json).
 *
 * openSecureSocket() returns a WebSocket-shaped object: readyState turns OPEN once M3 is sent and the record keys
 * exist; send() seals text as control records and bytes as binary records; onmessage delivers opened records as
 * { data: string } or { data: ArrayBuffer }. Handshake and pairing outcomes arrive as extra messages:
 *   second_screen:pair_pending { pairId, expiresAt, code }  show the code; the host user compares it
 *   second_screen:trust_error  { reason }                   e.g. host-key-changed (refused, socket closed)
 *   second_screen:v2_unavailable { reason }                 the hub does not speak v2 (old desktop or cloud hub)
 */
;(function (root) {
  'use strict'

  var HS_PROTO = 'polaris-ss-hs-v1'
  var REKEY_INTERVAL = 1048576 // 2^20
  var REC_BINARY = 1
  var REC_CONTROL = 2
  var CHALLENGE_TIMEOUT_MS = 5000
  var te = new TextEncoder()
  var td = new TextDecoder()

  // ---------------------------------------------------------------------------
  // Bytes
  // ---------------------------------------------------------------------------

  function toHex(bytes) {
    var s = ''
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16)
    return s
  }

  function fromHex(hex) {
    var h = String(hex || '')
    var out = new Uint8Array(h.length >> 1)
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16)
    return out
  }

  function concat() {
    var len = 0
    var i
    for (i = 0; i < arguments.length; i++) len += arguments[i].length
    var out = new Uint8Array(len)
    var off = 0
    for (i = 0; i < arguments.length; i++) {
      out.set(arguments[i], off)
      off += arguments[i].length
    }
    return out
  }

  function u64(n) {
    var b = new Uint8Array(8)
    var dv = new DataView(b.buffer)
    dv.setUint32(0, Math.floor(n / 4294967296))
    dv.setUint32(4, n >>> 0)
    return b
  }

  function readU64(b, off) {
    var dv = new DataView(b.buffer, b.byteOffset + off, 8)
    return dv.getUint32(0) * 4294967296 + dv.getUint32(4)
  }

  function randomHex(n) {
    var b = new Uint8Array(n)
    root.crypto.getRandomValues(b)
    return toHex(b)
  }

  /** Same canonical JSON as shared/sessionBinding.mjs (sorted keys, undefined dropped). */
  function canonicalStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return '[' + value.map(canonicalStringify).join(',') + ']'
    var keys = Object.keys(value)
      .filter(function (k) {
        return value[k] !== undefined
      })
      .sort()
    return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + canonicalStringify(value[k]) }).join(',') + '}'
  }

  // ---------------------------------------------------------------------------
  // Crypto providers: WebCrypto (secure contexts) and the pure-JS shim
  // ---------------------------------------------------------------------------

  function webcryptoProvider(subtle) {
    var ECDSA = { name: 'ECDSA', namedCurve: 'P-256' }
    var ECDH = { name: 'ECDH', namedCurve: 'P-256' }
    var SIG = { name: 'ECDSA', hash: 'SHA-256' }
    return {
      kind: 'webcrypto',
      generateIdentity: async function () {
        var kp = await subtle.generateKey(ECDSA, false, ['sign', 'verify'])
        var raw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey))
        return { kind: 'webcrypto', keyProtection: 'webcrypto', publicKeyHex: toHex(raw), privateKey: kp.privateKey }
      },
      sign: async function (identity, bytes) {
        return new Uint8Array(await subtle.sign(SIG, identity.privateKey, bytes))
      },
      verify: async function (publicKeyHex, bytes, sig) {
        try {
          var k = await subtle.importKey('raw', fromHex(publicKeyHex), ECDSA, false, ['verify'])
          return await subtle.verify(SIG, k, sig, bytes)
        } catch (e) {
          return false
        }
      },
      generateEphemeral: async function () {
        var kp = await subtle.generateKey(ECDH, false, ['deriveBits'])
        return { publicKeyHex: toHex(new Uint8Array(await subtle.exportKey('raw', kp.publicKey))), privateKey: kp.privateKey }
      },
      ecdh: async function (eph, peerPublicKeyHex) {
        var pub = await subtle.importKey('raw', fromHex(peerPublicKeyHex), ECDH, false, [])
        return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256))
      },
      sha256: async function (bytes) {
        return new Uint8Array(await subtle.digest('SHA-256', bytes))
      },
      hkdf: async function (ikm, salt, info, length) {
        var base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
        return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: te.encode(info) }, base, length * 8))
      },
      aesKey: function (raw) {
        return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
      },
      seal: async function (key, iv, aad, plaintext) {
        return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: aad }, key, plaintext))
      },
      open: async function (key, iv, aad, sealed) {
        return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: iv, additionalData: aad }, key, sealed))
      },
    }
  }

  function softwareProvider(S) {
    return {
      kind: 'software',
      generateIdentity: async function () {
        var kp = S.generateKeyPair()
        return { kind: 'software', keyProtection: 'software', publicKeyHex: toHex(kp.publicKey), secretKeyHex: toHex(kp.secretKey) }
      },
      sign: async function (identity, bytes) {
        return S.sign(fromHex(identity.secretKeyHex), bytes)
      },
      verify: async function (publicKeyHex, bytes, sig) {
        return S.verify(sig, bytes, fromHex(publicKeyHex))
      },
      generateEphemeral: async function () {
        var kp = S.generateKeyPair()
        return { publicKeyHex: toHex(kp.publicKey), secretKey: kp.secretKey }
      },
      ecdh: async function (eph, peerPublicKeyHex) {
        return S.ecdh(eph.secretKey, fromHex(peerPublicKeyHex))
      },
      sha256: async function (bytes) {
        return S.sha256(bytes)
      },
      hkdf: async function (ikm, salt, info, length) {
        return S.hkdf(ikm, salt, te.encode(info), length)
      },
      aesKey: async function (raw) {
        return raw
      },
      seal: async function (key, iv, aad, plaintext) {
        return S.aesGcmEncrypt(key, iv, aad, plaintext)
      },
      open: async function (key, iv, aad, sealed) {
        return S.aesGcmDecrypt(key, iv, aad, sealed)
      },
    }
  }

  /** WebCrypto when the page is a secure context, else the shim. options.forceSoftware is for tests. */
  function pickProvider(options) {
    var subtle = root.crypto && root.crypto.subtle
    var secure = root.isSecureContext !== false
    if (!(options && options.forceSoftware) && subtle && secure) return webcryptoProvider(subtle)
    if (root.PolarisSoftCrypto) return softwareProvider(root.PolarisSoftCrypto)
    return null
  }

  // ---------------------------------------------------------------------------
  // Storage: IndexedDB, or memory when unavailable (private mode, tests)
  // ---------------------------------------------------------------------------

  var memoryStore = { identity: {}, hosts: {} }

  function openDb() {
    return new Promise(function (resolve) {
      if (!root.indexedDB) return resolve(null)
      var req
      try {
        req = root.indexedDB.open('polaris-receiver', 1)
      } catch (e) {
        return resolve(null)
      }
      req.onupgradeneeded = function () {
        var db = req.result
        if (!db.objectStoreNames.contains('identity')) db.createObjectStore('identity')
        if (!db.objectStoreNames.contains('hosts')) db.createObjectStore('hosts')
      }
      req.onsuccess = function () {
        resolve(req.result)
      }
      req.onerror = function () {
        resolve(null)
      }
    })
  }

  function idb(store, mode, fn) {
    return openDb().then(function (db) {
      if (!db) {
        var mem = fn(null)
        return mem && typeof mem === 'object' && 'result' in mem ? mem.result : undefined
      }
      return new Promise(function (resolve) {
        var tx = db.transaction(store, mode)
        var r = fn(tx.objectStore(store))
        tx.oncomplete = function () {
          resolve(r && 'result' in r ? r.result : undefined)
        }
        tx.onerror = tx.onabort = function () {
          resolve(undefined)
        }
      })
    })
  }

  function storeGet(store, key) {
    return idb(store, 'readonly', function (os) {
      if (!os) return { result: memoryStore[store][key] }
      return os.get(key)
    })
  }

  function storePut(store, key, value) {
    return idb(store, 'readwrite', function (os) {
      if (!os) {
        memoryStore[store][key] = value
        return null
      }
      return os.put(value, key)
    })
  }

  function storeDelete(store, key) {
    return idb(store, 'readwrite', function (os) {
      if (!os) {
        delete memoryStore[store][key]
        return null
      }
      return os.delete(key)
    })
  }

  function originKey() {
    return (root.location && root.location.host) || 'default'
  }

  async function loadIdentity(provider, options) {
    var stored = await storeGet('identity', 'device')
    if (stored && /^04[0-9a-f]{128}$/.test(String(stored.publicKeyHex || ''))) {
      // A key made by the shim stays a shim key; a WebCrypto key needs WebCrypto.
      if (stored.kind === 'software' && root.PolarisSoftCrypto) return { identity: stored, signer: softwareProvider(root.PolarisSoftCrypto) }
      if (stored.kind === 'webcrypto' && provider.kind === 'webcrypto' && stored.privateKey) return { identity: stored, signer: provider }
    }
    var identity = await provider.generateIdentity()
    await storePut('identity', 'device', identity)
    void options
    return { identity: identity, signer: provider }
  }

  // ---------------------------------------------------------------------------
  // Record layer (shared/tunnelCrypto.mjs wire format)
  // ---------------------------------------------------------------------------

  async function dirMaterial(provider, K, tunnelId, dir) {
    var m = await provider.hkdf(K, new Uint8Array(0), 'polaris-tunnel-v1|' + tunnelId + '|' + dir, 36)
    return { key: m.slice(0, 32), prefix: m.slice(32, 36) }
  }

  function epochKeys(provider, raw) {
    var epoch = 0
    var cur = raw
    var key = null
    return async function (ctr) {
      var want = Math.floor(ctr / REKEY_INTERVAL)
      if (want < epoch) throw new Error('tunnel-epoch-regressed')
      while (epoch < want) {
        cur = await provider.hkdf(cur, new Uint8Array(0), 'polaris-ku', 32)
        epoch += 1
        key = null
      }
      if (!key) key = await provider.aesKey(cur)
      return key
    }
  }

  function aadFor(type, ctrBuf, tunnelId, dir) {
    return concat(new Uint8Array([type & 0xff]), ctrBuf, te.encode(tunnelId + '|' + dir))
  }

  async function createCipher(provider, K, tunnelId) {
    var out = await dirMaterial(provider, K, tunnelId, 'c2h')
    var inn = await dirMaterial(provider, K, tunnelId, 'h2c')
    var sealKey = epochKeys(provider, out.key)
    var openKey = epochKeys(provider, inn.key)
    var sendCtr = 0
    var expected = 0
    return {
      seal: async function (type, plaintext) {
        var n = sendCtr++
        var ctrBuf = u64(n)
        var ct = await provider.seal(await sealKey(n), concat(out.prefix, ctrBuf), aadFor(type, ctrBuf, tunnelId, 'c2h'), plaintext)
        return concat(new Uint8Array([type & 0xff]), ctrBuf, ct)
      },
      open: async function (record) {
        var buf = record instanceof Uint8Array ? record : new Uint8Array(record)
        if (buf.length < 25) throw new Error('tunnel-record-short')
        var type = buf[0]
        var ctrBuf = buf.slice(1, 9)
        var ctr = readU64(buf, 1)
        if (ctr !== expected) throw new Error(ctr < expected ? 'tunnel-record-replayed' : 'tunnel-record-gap')
        var plaintext = await provider.open(await openKey(ctr), concat(inn.prefix, ctrBuf), aadFor(type, ctrBuf, tunnelId, 'h2c'), buf.slice(9))
        expected += 1
        return { type: type, plaintext: plaintext }
      },
    }
  }

  // ---------------------------------------------------------------------------
  // Handshake (shared/receiverHandshake.mjs)
  // ---------------------------------------------------------------------------

  var P256 = /^04[0-9a-f]{128}$/
  var HEX16 = /^[0-9a-f]{32}$/

  async function sha256Hex(provider, bytes) {
    return toHex(await provider.sha256(bytes))
  }

  async function sasCode(provider, hs) {
    var d = await provider.sha256(te.encode('polaris-ss-sas-v1|' + hs))
    var n = new DataView(d.buffer, d.byteOffset, 4).getUint32(0)
    return String(n % 1000000).padStart(6, '0')
  }

  async function buildHello(provider, identity, opts) {
    var eph = await provider.generateEphemeral()
    var nonceR = randomHex(16)
    var commit = await sha256Hex(provider, te.encode('polaris-ss-commit-v1|' + nonceR + '|' + identity.publicKeyHex + '|' + eph.publicKeyHex))
    var hello = {
      type: 'second_screen:hello',
      v: 2,
      alg: 'p256',
      publicKeyHex: identity.publicKeyHex,
      runtime: 'web',
      name: String(opts.name || '').slice(0, 64),
      keyProtection: identity.keyProtection,
      kex: 'p256',
      ephPub: eph.publicKeyHex,
      commit: commit,
      screen: opts.screen || null,
    }
    return { hello: hello, eph: eph, nonceR: nonceR }
  }

  /** M2 -> M3 and the keys. Returns { ok:false, reason } on any failure. */
  async function answerChallenge(provider, signer, identity, state, ch, pinnedHostPub) {
    if (!ch || Number(ch.v) !== 2 || ch.hostAlg !== 'p256' || ch.kex !== 'p256') return { ok: false, reason: 'unsupported-challenge' }
    var hostPub = String(ch.hostPub || '').toLowerCase()
    var hostEphPub = String(ch.hostEphPub || '').toLowerCase()
    var nonceH = String(ch.nonceH || '').toLowerCase()
    var hostSig = String(ch.sig || '').toLowerCase()
    if (!P256.test(hostPub) || !P256.test(hostEphPub) || !HEX16.test(nonceH) || !/^[0-9a-f]{128}$/.test(hostSig)) return { ok: false, reason: 'invalid-challenge' }
    if (pinnedHostPub && pinnedHostPub !== hostPub) return { ok: false, reason: 'host-key-changed' }
    var hello = state.hello
    var hostT = te.encode(
      canonicalStringify({
        p: HS_PROTO,
        role: 'host',
        receiverAlg: 'p256',
        receiverPub: hello.publicKeyHex,
        receiverEphPub: hello.ephPub,
        commit: hello.commit,
        hostAlg: 'p256',
        hostPub: hostPub,
        hostEphPub: hostEphPub,
        nonceH: nonceH,
      })
    )
    if (!(await provider.verify(hostPub, hostT, fromHex(hostSig)))) return { ok: false, reason: 'bad-host-signature' }
    var secret
    try {
      secret = await provider.ecdh(state.eph, hostEphPub)
    } catch (e) {
      return { ok: false, reason: 'kex-failed' }
    }
    var recvT = te.encode(
      canonicalStringify({
        p: HS_PROTO,
        role: 'receiver',
        hostT: await sha256Hex(provider, hostT),
        hostSigHash: await sha256Hex(provider, te.encode(hostSig)),
        nonceR: state.nonceR,
      })
    )
    var sig = toHex(await signer.sign(identity, recvT))
    var hsBytes = await provider.sha256(recvT)
    var hs = toHex(hsBytes)
    var K = await provider.hkdf(secret, hsBytes, 'polaris-ss-k-v1', 32)
    return {
      ok: true,
      auth: { type: 'second_screen:auth', v: 2, nonceR: state.nonceR, sig: sig },
      hostPub: hostPub,
      hostName: String(ch.hostName || '').slice(0, 64),
      hs: hs,
      K: K,
      code: await sasCode(provider, hs),
      tunnelId: 'ss|' + hs.slice(0, 32),
    }
  }

  // ---------------------------------------------------------------------------
  // The socket wrapper
  // ---------------------------------------------------------------------------

  function openSecureSocket(url, opts) {
    opts = opts || {}
    var WS = opts.WebSocketImpl || root.WebSocket
    var provider = pickProvider(opts)
    var sock = {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      readyState: 0,
      binaryType: 'arraybuffer',
      encrypted: true,
      keyProtection: '',
      hostName: '',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }
    var ws = new WS(url)
    ws.binaryType = 'arraybuffer'
    var cipher = null
    var hsState = null
    var keys = null
    var pin = null
    var inChain = Promise.resolve()
    var outChain = Promise.resolve()
    var challengeTimer = null

    function deliver(obj) {
      if (typeof sock.onmessage !== 'function') return
      sock.onmessage({ data: typeof obj === 'string' || obj instanceof ArrayBuffer ? obj : JSON.stringify(obj) })
    }

    function fail(type, reason) {
      deliver({ type: type, reason: reason })
      try {
        ws.close(4000, reason)
      } catch (e) {}
    }

    ws.onopen = function () {
      if (!provider) return fail('second_screen:v2_unavailable', 'no-crypto')
      ;(async function () {
        var loaded = await loadIdentity(provider, opts)
        sock.keyProtection = loaded.identity.keyProtection
        pin = (await storeGet('hosts', originKey())) || null
        var built = await buildHello(provider, loaded.identity, opts)
        hsState = { hello: built.hello, eph: built.eph, nonceR: built.nonceR, identity: loaded.identity, signer: loaded.signer }
        ws.send(JSON.stringify(built.hello))
        challengeTimer = setTimeout(function () {
          if (!cipher) fail('second_screen:v2_unavailable', 'no-challenge')
        }, opts.challengeTimeoutMs || CHALLENGE_TIMEOUT_MS)
      })().catch(function (err) {
        fail('second_screen:trust_error', String((err && err.message) || err))
      })
    }

    ws.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        var msg
        try {
          msg = JSON.parse(ev.data)
        } catch (e) {
          return
        }
        if (cipher) return // after M3 nothing is accepted in clear
        if (msg.type === 'second_screen:challenge' && hsState && !keys) {
          clearTimeout(challengeTimer)
          // Handled in the same chain as records: the host's first sealed record can arrive right behind our M3.
          inChain = inChain.then(async function () {
            var res = await answerChallenge(provider, hsState.signer, hsState.identity, hsState, msg, pin && pin.hostPub)
            if (!res.ok) return fail('second_screen:trust_error', res.reason)
            keys = res
            sock.hostName = res.hostName
            cipher = await createCipher(provider, res.K, res.tunnelId)
            hsState = null
            ws.send(JSON.stringify(res.auth))
            sock.readyState = 1
            if (typeof sock.onopen === 'function') sock.onopen({})
          }).catch(function (err) {
            fail('second_screen:trust_error', String((err && err.message) || err))
          })
          return
        }
        if (msg.type === 'second_screen:joined' && (msg.error === 'V2_UNSUPPORTED' || msg.error === 'TOKEN_REQUIRED')) {
          clearTimeout(challengeTimer)
          return fail('second_screen:v2_unavailable', msg.error)
        }
        // Plain errors before M3 (bad hello and the like) are shown as they are.
        if (msg.type === 'second_screen:error') deliver(msg)
        return
      }
      var data = ev.data
      inChain = inChain.catch(function () {}).then(async function () {
        if (!cipher) return
        var opened
        try {
          opened = await cipher.open(new Uint8Array(data))
        } catch (err) {
          cipher = null
          sock.readyState = 2
          try {
            ws.close(4000, 'bad-record')
          } catch (e) {}
          return
        }
        if (opened.type === REC_CONTROL) {
          var text = td.decode(opened.plaintext)
          var m = null
          try {
            m = JSON.parse(text)
          } catch (e) {
            return
          }
          if (m.type === 'second_screen:pair_pending') {
            m.code = keys.code
            return deliver(m)
          }
          if (m.type === 'second_screen:pair_result' && m.ok) {
            await storePut('hosts', originKey(), { hostAlg: 'p256', hostPub: keys.hostPub, hostName: m.hostName || keys.hostName, pairedAt: Date.now() })
            pin = { hostPub: keys.hostPub }
          }
          if (m.type === 'second_screen:joined' && m.ok && !pin) {
            await storePut('hosts', originKey(), { hostAlg: 'p256', hostPub: keys.hostPub, hostName: keys.hostName, pairedAt: Date.now() })
            pin = { hostPub: keys.hostPub }
          }
          return deliver(text)
        }
        if (opened.type === REC_BINARY) {
          var p = opened.plaintext
          deliver(p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength))
        }
      })
    }

    ws.onclose = function (ev) {
      clearTimeout(challengeTimer)
      cipher = null
      sock.readyState = 3
      if (typeof sock.onclose === 'function') sock.onclose(ev)
    }

    ws.onerror = function (ev) {
      if (typeof sock.onerror === 'function') sock.onerror(ev)
    }

    sock.send = function (data) {
      if (sock.readyState !== 1 || !cipher) return
      var c = cipher
      var bytes
      var type
      if (typeof data === 'string') {
        bytes = te.encode(data)
        type = REC_CONTROL
      } else {
        bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer ? data.buffer : data)
        type = REC_BINARY
      }
      outChain = outChain.then(async function () {
        var rec = await c.seal(type, bytes)
        if (ws.readyState === 1 && cipher === c) ws.send(rec)
      })
    }

    sock.close = function (code, reason) {
      try {
        ws.close(code, reason)
      } catch (e) {}
    }

    return sock
  }

  /** "Forget this computer": drop the pin and the device key; the next connection pairs from scratch. */
  async function forgetHost() {
    await storeDelete('hosts', originKey())
    await storeDelete('identity', 'device')
  }

  async function pinnedHost() {
    return (await storeGet('hosts', originKey())) || null
  }

  root.PolarisReceiverTrust = {
    openSecureSocket: openSecureSocket,
    forgetHost: forgetHost,
    pinnedHost: pinnedHost,
    available: function () {
      return Boolean(pickProvider({}))
    },
    // Exposed for the contract tests (vectors) only.
    _internals: {
      pickProvider: pickProvider,
      createCipher: createCipher,
      answerChallenge: answerChallenge,
      buildHello: buildHello,
      canonicalStringify: canonicalStringify,
      sasCode: sasCode,
      toHex: toHex,
      fromHex: fromHex,
      memoryStore: memoryStore,
    },
  }
})(typeof window !== 'undefined' ? window : globalThis)
