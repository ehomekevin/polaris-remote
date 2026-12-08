import {
  E2E_MAX_SKEW_MS,
  classifyBindingLevel,
  createControllerE2e,
  createHostAuth,
  signBinding,
  verificationCode,
  verifyBinding,
  verifyControllerE2e,
  verifyHostAuth,
} from '../../shared/sessionBinding.mjs'
import { deriveSealKeys, deriveTunnelKeys } from '../../shared/tunnelCrypto.mjs'
import { extractSdpFingerprints } from '../../shared/sdpFingerprint.mjs'

/**
 * Y1 session security state in the main process (networking.md D7). One entry per (role, sessionId): the session
 * key K, the handshake hash, the peer's device key and how well it is known, and the L2 binding counters. Nothing
 * here leaves the process except signed/MACed blocks and, for the renderer's own AEAD work, keys derived for one
 * purpose.
 *
 * deps:
 *   identity()            -> { alg, publicKeyHex, privateKeyPem, deviceCert?, crl?, accountCert? }
 *   keyKnown(pub, proof)  -> boolean  (trust list, workspace or account certificate checked on this device)
 *   pinned(pub)           -> boolean  (peer proved binding before: a session without it is a downgrade)
 *   markSeen(pub)         -> void
 *   audit(event, detail)  -> void     (logs/security-audit.log)
 */
export function createE2eSessionManager({ identity, keyKnown = () => false, pinned = () => false, markSeen = () => {}, audit = () => {}, now = () => Date.now() }) {
  const sessions = new Map()
  const pendingController = new Map()
  const key = (role, sessionId) => `${role === 'host' ? 'host' : 'controller'}|${String(sessionId || '')}`

  const remember = (role, sessionId, entry) => {
    sessions.set(key(role, sessionId), entry)
    if (sessions.size > 64) sessions.delete(sessions.keys().next().value)
  }

  function controllerBegin({ sessionId, controllerClientId, hostClientId, ts }) {
    const id = identity()
    const made = createControllerE2e({
      alg: id.alg || 'ed25519',
      privateKeyPem: id.privateKeyPem,
      publicKeyHex: id.publicKeyHex,
      sessionId,
      controllerClientId,
      hostClientId,
      ts,
    })
    pendingController.set(String(sessionId), {
      e2e: made.e2e,
      ephPrivate: made.ephPrivate,
      controllerClientId: String(controllerClientId || ''),
      hostClientId: String(hostClientId || ''),
      publicKeyHex: id.publicKeyHex,
      alg: id.alg || 'ed25519',
      at: now(),
    })
    for (const [sid, p] of pendingController) if (now() - p.at > 10 * 60_000) pendingController.delete(sid)
    return { ok: true, e2e: made.e2e }
  }

  /**
   * Host: called once the controller's v1 peerAuth signature verified (the caller did that). Returns the hostAuth for
   * session:accept. legacy:true means the controller sent no e2e block: allowed unless pinned or required.
   */
  function hostAccept({ sessionId, controllerClientId, hostClientId, peerAuth, requireBinding = false }) {
    const ctlPub = String(peerAuth?.publicKeyHex || '').toLowerCase()
    const ctlAlg = String(peerAuth?.alg || 'ed25519')
    const e2e = peerAuth?.e2e
    if (!e2e) {
      if (ctlPub && pinned(ctlPub)) {
        audit('bind_downgrade', { role: 'host', sessionId, peer: controllerClientId, peerKey: ctlPub })
        return { ok: false, reason: 'e2e-downgrade' }
      }
      if (requireBinding) return { ok: false, reason: 'e2e-required' }
      audit('bind_legacy', { role: 'host', sessionId, peer: controllerClientId, peerKey: ctlPub })
      sessions.delete(key('host', sessionId))
      return { ok: true, legacy: true, level: 'unverified' }
    }
    const check = verifyControllerE2e({
      e2e,
      controllerPub: ctlPub,
      controllerAlg: ctlAlg,
      sessionId,
      controllerClientId,
      hostClientId,
      ts: peerAuth.timestampMs,
    })
    if (!check.ok || Math.abs(now() - Number(peerAuth.timestampMs)) > E2E_MAX_SKEW_MS) {
      audit('bind_mismatch', { role: 'host', sessionId, peer: controllerClientId, peerKey: ctlPub, reason: check.reason || 'timestamp-expired' })
      return { ok: false, reason: check.reason || 'timestamp-expired' }
    }
    const id = identity()
    const made = createHostAuth({
      alg: id.alg || 'ed25519',
      privateKeyPem: id.privateKeyPem,
      publicKeyHex: id.publicKeyHex,
      sessionId,
      controllerClientId,
      hostClientId,
      controllerPub: ctlPub,
      controllerAlg: ctlAlg,
      controllerE2e: e2e,
      ts: now(),
      extra: {
        ...(id.deviceCert ? { deviceCert: id.deviceCert } : {}),
        ...(id.crl ? { crl: id.crl } : {}),
        ...(id.accountCert ? { accountCert: id.accountCert } : {}),
      },
    })
    const known = Boolean(keyKnown(ctlPub, peerAuth))
    remember('host', sessionId, {
      role: 'host',
      sessionId: String(sessionId),
      K: made.keys.K,
      hs: made.keys.hs,
      peerPub: ctlPub,
      peerClientId: String(controllerClientId || ''),
      level: classifyBindingLevel({ bound: true, keyKnown: known }),
      sendSeq: 0,
      recvSeq: -1,
      peerFps: null,
    })
    if (known) markSeen(ctlPub)
    audit('bind_ok', { role: 'host', sessionId, peer: controllerClientId, peerKey: ctlPub, level: known ? 'verified' : 'session' })
    return { ok: true, hostAuth: made.hostAuth, level: known ? 'verified' : 'session', verificationCode: verificationCode(made.keys.hs) }
  }

  /**
   * Controller, on session:accept. expectedHostPub: the key this device already trusts for the target, if any; a
   * signed answer from another key is then a mismatch even if that key is trusted too.
   */
  function controllerFinish({ sessionId, hostAuth, expectedHostPub = '', requireBinding = false }) {
    const pend = pendingController.get(String(sessionId))
    const expected = String(expectedHostPub || '').toLowerCase()
    if (!pend) return { ok: true, legacy: true, level: 'unverified', reason: 'no-handshake-started' }
    if (!hostAuth) {
      pendingController.delete(String(sessionId))
      if (expected && pinned(expected)) {
        audit('bind_downgrade', { role: 'controller', sessionId, peer: pend.hostClientId, peerKey: expected })
        return { ok: false, reason: 'e2e-downgrade' }
      }
      if (requireBinding) return { ok: false, reason: 'e2e-required' }
      audit('bind_legacy', { role: 'controller', sessionId, peer: pend.hostClientId, peerKey: expected })
      return { ok: true, legacy: true, level: 'unverified' }
    }
    const res = verifyHostAuth({
      hostAuth,
      controllerEphPrivate: pend.ephPrivate,
      controllerPub: pend.publicKeyHex,
      controllerAlg: pend.alg,
      controllerE2e: pend.e2e,
      sessionId,
      controllerClientId: pend.controllerClientId,
      hostClientId: pend.hostClientId,
      nowMs: now(),
    })
    if (!res.ok) {
      audit('bind_mismatch', { role: 'controller', sessionId, peer: pend.hostClientId, peerKey: String(hostAuth?.publicKeyHex || ''), reason: res.reason })
      return { ok: false, reason: res.reason }
    }
    if (expected && expected !== res.hostPub && keyKnown(expected, null)) {
      audit('bind_mismatch', { role: 'controller', sessionId, peer: pend.hostClientId, peerKey: res.hostPub, expected, reason: 'unexpected-host-key' })
      return { ok: false, reason: 'unexpected-host-key' }
    }
    pendingController.delete(String(sessionId))
    const known = Boolean(keyKnown(res.hostPub, hostAuth))
    remember('controller', sessionId, {
      role: 'controller',
      sessionId: String(sessionId),
      K: res.keys.K,
      hs: res.keys.hs,
      peerPub: res.hostPub,
      peerClientId: pend.hostClientId,
      level: classifyBindingLevel({ bound: true, keyKnown: known }),
      sendSeq: 0,
      recvSeq: -1,
      peerFps: null,
    })
    if (known) markSeen(res.hostPub)
    audit('bind_ok', { role: 'controller', sessionId, peer: pend.hostClientId, peerKey: res.hostPub, level: known ? 'verified' : 'session' })
    return { ok: true, level: known ? 'verified' : 'session', hostPub: res.hostPub, verificationCode: verificationCode(res.keys.hs) }
  }

  function get(role, sessionId) {
    return sessions.get(key(role, sessionId)) || null
  }

  /** bind:null when this session is not bound (legacy peer): the offer/answer goes out as before. */
  function bindSign({ sessionId, role, kind, sdp, peerSdp = '', iceRestart = false }) {
    const s = get(role, sessionId)
    if (!s) return { ok: true, bind: null }
    s.sendSeq += 1
    return { ok: true, bind: signBinding({ K: s.K, hs: s.hs, sessionId, role: s.role, kind, seq: s.sendSeq, iceRestart, sdp, peerSdp }) }
  }

  /** Check an incoming offer/answer. legacy:true when the session is not bound; a bound session needs a valid bind. */
  function bindVerify({ sessionId, role, kind, bind, sdp, localSdp = '', iceRestart = false }) {
    const s = get(role, sessionId)
    if (!s) return bind ? { ok: false, reason: 'unexpected-binding' } : { ok: true, legacy: true }
    const res = verifyBinding({
      K: s.K,
      hs: s.hs,
      sessionId,
      peerRole: s.role === 'host' ? 'controller' : 'host',
      kind,
      bind,
      sdp,
      localSdp,
      lastSeq: s.recvSeq,
      pinnedFps: iceRestart && s.peerFps ? s.peerFps : null,
    })
    if (!res.ok) {
      audit('bind_mismatch', { role: s.role, sessionId, peer: s.peerClientId, peerKey: s.peerPub, reason: res.reason, kind })
      return { ok: false, reason: res.reason }
    }
    s.recvSeq = res.seq
    s.peerFps = res.fps
    return { ok: true, fps: res.fps }
  }

  /** After DTLS connects: the certificate Chromium reports must be one we bound. Empty stats cannot be checked. */
  function checkRemoteCertificate({ sessionId, role, remoteFps }) {
    const s = get(role, sessionId)
    if (!s || !s.peerFps || !Array.isArray(remoteFps) || !remoteFps.length) return { ok: true, checked: false }
    const ok = remoteFps.every((fp) => s.peerFps.includes(fp))
    if (!ok) audit('bind_mismatch', { role: s.role, sessionId, peer: s.peerClientId, peerKey: s.peerPub, reason: 'dtls-certificate-not-bound' })
    return { ok, checked: true, ...(ok ? {} : { reason: 'dtls-certificate-not-bound' }) }
  }

  /** Raw keys for the renderer's own AEAD: one tunnel, or the L3b signaling seal. */
  function keys({ sessionId, role, purpose, tunnelId = '' }) {
    const s = get(role, sessionId)
    if (!s) return { ok: false, reason: 'not-bound' }
    if (purpose === 'tunnel') {
      const k = deriveTunnelKeys(s.K, String(tunnelId))
      return {
        ok: true,
        c2h: { key: new Uint8Array(k.c2h.key), prefix: new Uint8Array(k.c2h.prefix) },
        h2c: { key: new Uint8Array(k.h2c.key), prefix: new Uint8Array(k.h2c.prefix) },
      }
    }
    if (purpose === 'seal') {
      const k = deriveSealKeys(s.K)
      return { ok: true, c2h: new Uint8Array(k.c2h), h2c: new Uint8Array(k.h2c) }
    }
    return { ok: false, reason: 'unknown-purpose' }
  }

  /** Main-process tunnel keys (Buffers) for a bound session; null when not bound. */
  function sessionKey(role, sessionId) {
    return get(role, sessionId)?.K || null
  }

  /** The client id the session was bound with, so a tunnel request from another client cannot borrow its key. */
  function peerClientId(role, sessionId) {
    return get(role, sessionId)?.peerClientId || ''
  }

  function status({ sessionId, role }) {
    const s = get(role, sessionId)
    if (!s) return { bound: false, level: 'unverified' }
    return { bound: true, level: s.level, peerPub: s.peerPub, verificationCode: verificationCode(s.hs) }
  }

  function end({ sessionId, role }) {
    if (role) sessions.delete(key(role, sessionId))
    else {
      sessions.delete(key('host', sessionId))
      sessions.delete(key('controller', sessionId))
    }
    pendingController.delete(String(sessionId))
    return { ok: true }
  }

  return { controllerBegin, hostAccept, controllerFinish, bindSign, bindVerify, checkRemoteCertificate, keys, sessionKey, peerClientId, status, end, extractSdpFingerprints }
}
