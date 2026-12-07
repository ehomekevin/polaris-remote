#!/usr/bin/env node
/**
 * Cross-language test vectors for the D7 end-to-end binding (networking.md D7).
 *
 * shared/sessionBinding.mjs, shared/sdpFingerprint.mjs and shared/tunnelCrypto.mjs are the reference implementation.
 * Native clients (ios-native/PolarisCore) must reproduce every byte here. Keys are fixed seeds so the output is
 * deterministic (Ed25519 signatures are deterministic; X25519 is a pure function of the two keys).
 *
 *   node scripts/gen-e2e-vectors.mjs           # rewrite tests/fixtures/e2e-vectors.json
 *   node scripts/gen-e2e-vectors.mjs --check   # fail if the file is out of date
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bindingKey,
  buildBindingTranscript,
  buildControllerTranscript,
  buildHostTranscript,
  canonicalStringify,
  deriveSessionKeys,
  hkdf,
  signBinding,
  verificationCode,
  verifyBinding,
  verifyDeviceSignature,
  x25519,
} from '../shared/sessionBinding.mjs'
import { extractSdpFingerprints, normalizeFingerprints } from '../shared/sdpFingerprint.mjs'
import { createMessageOpener, createOpener, createSealer, deriveSealKeys, deriveTunnelKeys } from '../shared/tunnelCrypto.mjs'
import { computeMobileControllerDisplaySpec } from '../shared/mobileResolution.mjs'
import { decodeFecBlock, encodeFecParityShards, unpackFecPacket } from '../shared/fecCodec.mjs'
import { computeClaimMac, computeConfirmMac, derivePairKey } from '../shared/pairingProof.mjs'
import { buildPeerChallengePayload, computePublicKeyFingerprint, signPeerChallenge } from '../shared/peerTrust.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outPath = path.join(root, 'tests/fixtures/e2e-vectors.json')

const ED_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const seed = (label) => crypto.createHash('sha256').update(`polaris-vector|${label}`).digest()
const pkcs8 = (prefix, s) => crypto.createPrivateKey({ key: Buffer.concat([prefix, s]), format: 'der', type: 'pkcs8' })
const rawPub = (priv) => {
  const spki = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' })
  return spki.subarray(spki.length - 32).toString('hex')
}
const pem = (priv) => priv.export({ type: 'pkcs8', format: 'pem' })
const edSign = (priv, bytes) => crypto.sign(null, bytes, priv).toString('hex')

// --- fixed identities -----------------------------------------------------------------------------------------
const ctlSeed = seed('controller-device')
const hostSeed = seed('host-device')
const ctlEphSeed = seed('controller-eph')
const hostEphSeed = seed('host-eph')
const ctlKey = pkcs8(ED_PKCS8, ctlSeed)
const hostKey = pkcs8(ED_PKCS8, hostSeed)
const ctlEph = pkcs8(X_PKCS8, ctlEphSeed)
const hostEph = pkcs8(X_PKCS8, hostEphSeed)

const ids = {
  sessionId: 'sess_vector_01',
  controllerClientId: 'ctl-iphone-01',
  hostClientId: 'host-mac-01',
  ts: 1765000000000,
}
const ctlPub = rawPub(ctlKey)
const hostPub = rawPub(hostKey)
const ctlEphPub = rawPub(ctlEph)
const hostEphPub = rawPub(hostEph)

// --- canonical JSON ---------------------------------------------------------------------------------------------
const canonicalCases = [
  { b: 2, a: 1 },
  { s: 'quote " backslash \\ slash / tab \t nl \n cr \r bs \b ff \f nul \u0000 us \u001f del \u007f' },
  { u: '中文 émoji 😀    ' },
  { n: [0, -1, 1765000000000, 2 ** 53 - 1], t: true, f: false, z: null, skip: undefined },
  { nested: { y: [{ d: 1, c: 2 }], x: [] } },
].map((value) => ({ value: JSON.parse(JSON.stringify(value)), canonical: canonicalStringify(value) }))

// --- L1 handshake ----------------------------------------------------------------------------------------------
const controllerTranscript = buildControllerTranscript({
  ...ids,
  controllerPub: ctlPub,
  controllerAlg: 'ed25519',
  controllerEphPub: ctlEphPub,
})
const controllerSig = edSign(ctlKey, controllerTranscript)
const hostTranscript = buildHostTranscript({
  ...ids,
  controllerPub: ctlPub,
  controllerAlg: 'ed25519',
  controllerEphPub: ctlEphPub,
  controllerSig,
  hostPub,
  hostAlg: 'ed25519',
  hostEphPub,
})
const hostSig = edSign(hostKey, hostTranscript)
if (!verifyDeviceSignature({ alg: 'ed25519', publicKeyHex: hostPub }, hostTranscript, hostSig)) throw new Error('self-check: host sig')
const shared = x25519(ctlEph, hostEphPub)
const sharedFromHost = x25519(hostEph, ctlEphPub)
if (!shared.equals(sharedFromHost)) throw new Error('self-check: x25519')
const { K, hs } = deriveSessionKeys(shared, hostTranscript)

// --- L2 binding ------------------------------------------------------------------------------------------------
const offerSdp = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=fingerprint:sha-256 ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=fingerprint:SHA-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89',
  'a=setup:actpass',
  '',
].join('\r\n')
const answerSdp = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00',
  'a=setup:active',
  '',
].join('\n')

const offerBind = signBinding({ K, hs, sessionId: ids.sessionId, role: 'controller', kind: 'offer', epoch: 0, seq: 1, sdp: offerSdp })
const answerBind = signBinding({
  K,
  hs,
  sessionId: ids.sessionId,
  role: 'host',
  kind: 'answer',
  epoch: 0,
  seq: 1,
  sdp: answerSdp,
  peerSdp: offerSdp,
})
const restartBind = signBinding({
  K,
  hs,
  sessionId: ids.sessionId,
  role: 'controller',
  kind: 'offer',
  epoch: 0,
  seq: 2,
  iceRestart: true,
  sdp: offerSdp,
})
if (!verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'host', kind: 'answer', bind: answerBind, sdp: answerSdp, localSdp: offerSdp }).ok) {
  throw new Error('self-check: answer binding')
}
const offerBindTranscript = buildBindingTranscript({
  hs,
  sessionId: ids.sessionId,
  role: 'controller',
  kind: 'offer',
  epoch: 0,
  seq: 1,
  fps: offerBind.fps,
})

// --- L3 tunnel records and L3b sealed signaling keys ---------------------------------------------------------------
const tunnelId = 'tun_vector_01'
const tk = deriveTunnelKeys(K, tunnelId)
const h2cSealer = createSealer({ ...tk.h2c, tunnelId, dir: 'h2c' })
const records = [
  { type: 1, plaintext: Buffer.from('first media frame') },
  { type: 2, plaintext: Buffer.alloc(0) },
  { type: 1, plaintext: Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f]) },
].map((r) => ({ type: r.type, plaintextHex: r.plaintext.toString('hex'), recordHex: h2cSealer.seal(r.type, r.plaintext).toString('hex') }))
const opener = createOpener({ ...tk.h2c, tunnelId, dir: 'h2c' })
for (const r of records) opener.open(Buffer.from(r.recordHex, 'hex'))
const seal = deriveSealKeys(K)
// One sealed signaling message (L3b) with a fixed nonce, in the exact createMessageSealer format.
const sealNonce = Buffer.from('000102030405060708090a0b', 'hex')
const sealSeq = Buffer.alloc(8)
sealSeq.writeBigUInt64BE(5n)
const sealPlain = '{"type":"sdp_answer","sessionId":"sess_vector_01"}'
const sealCipher = crypto.createCipheriv('aes-256-gcm', seal.h2c, sealNonce)
sealCipher.setAAD(Buffer.concat([Buffer.from('polaris-seal-v1|h2c|', 'utf8'), sealSeq]))
const sealCt = Buffer.concat([sealCipher.update(Buffer.from(sealPlain, 'utf8')), sealCipher.final()])
const sealedMessage = Buffer.concat([sealNonce, sealSeq, sealCt, sealCipher.getAuthTag()]).toString('base64')
if (createMessageOpener(seal.h2c, 'h2c').open(sealedMessage) !== sealPlain) throw new Error('self-check: sealed message')

// computeMobileControllerDisplaySpec, for the native port.
const displaySpecInputs = [
  { cssWidth: 393, cssHeight: 852, dpr: 3, coarsePointer: true },
  { cssWidth: 852, cssHeight: 393, dpr: 3, coarsePointer: true },
  { cssWidth: 440, cssHeight: 956, dpr: 3, coarsePointer: true },
  { cssWidth: 820, cssHeight: 1180, dpr: 2, coarsePointer: true },
  { cssWidth: 1366, cssHeight: 1024, dpr: 2, coarsePointer: true },
  { cssWidth: 375, cssHeight: 667, dpr: 2, coarsePointer: true, hiDPI: false },
  { cssWidth: 1440, cssHeight: 900, dpr: 2 },
]
const displaySpecs = displaySpecInputs.map((input) => ({ input, output: computeMobileControllerDisplaySpec(input) }))

// Media fragments (12-byte header, as splitWebRtcBinaryFragments in src/services/nativeMediaTransport.ts) + FEC.
const FRAG_HEADER = 12
const chunkBytes = 1000
const frameBytes = crypto.createHash('sha512').update('frame').digest()
const frame = Buffer.concat(Array.from({ length: 40 }, (_, i) => Buffer.concat([frameBytes, Buffer.from([i])]))).subarray(0, 2600)
const fragSeq = 65535
const fragTs = 4294967295 + 1234 // wraps to 1233 in the u32 field
const fragments = []
for (let i = 0, total = Math.ceil(frame.length / chunkBytes); i < total; i++) {
  const slice = frame.subarray(i * chunkBytes, Math.min(frame.length, (i + 1) * chunkBytes))
  const chunk = Buffer.alloc(FRAG_HEADER + slice.length)
  chunk[0] = 0xe5
  chunk[1] = 0x52
  chunk[2] = 1
  chunk[3] = 1
  chunk[4] = i
  chunk[5] = total
  chunk.writeUInt16BE(fragSeq & 0xffff, 6)
  chunk.writeUInt32BE(fragTs >>> 0, 8)
  slice.copy(chunk, FRAG_HEADER)
  fragments.push(chunk)
}
const parity = encodeFecParityShards(
  fragments.map((f) => f.subarray(FRAG_HEADER)),
  { parityCount: 2, seq: fragSeq, packetType: 1, codecId: 1, timestampMs: fragTs }
).map((p) => Buffer.from(p))
const recovered = decodeFecBlock(
  [fragments[0].subarray(FRAG_HEADER), null, fragments[2].subarray(FRAG_HEADER)],
  parity.map((p) => unpackFecPacket(p))
)
if (!recovered.complete || !Buffer.from(recovered.dataShards[1]).equals(fragments[1].subarray(FRAG_HEADER))) {
  throw new Error('self-check: fec')
}

// LAN pairing claim (shared/pairingProof.mjs) and the peer challenge (shared/peerTrust.mjs).
const pairCode = ' plrs-ab3d-9xyz '
const pairNonce = '00112233445566778899aabbccddeeff'
const challenge = { sessionId: 'register:abc123', fromClientId: ids.controllerClientId, targetClientId: 'polaris-hub-register-v1', timestampMs: ids.ts }

const vectors = {
  description: 'D7 cross-language vectors. Generated by scripts/gen-e2e-vectors.mjs from shared/*.mjs; do not edit by hand.',
  canonical: canonicalCases,
  fingerprints: {
    offerSdp,
    answerSdp,
    offerFps: extractSdpFingerprints(offerSdp),
    answerFps: extractSdpFingerprints(answerSdp),
    normalizeInput: ['sha-256 ab:cd', 'SHA-256 AB:CD', 'bogus', 'sha-1 00:11'],
    normalizeOutput: normalizeFingerprints(['sha-256 ab:cd', 'SHA-256 AB:CD', 'bogus', 'sha-1 00:11']),
  },
  hkdf: [
    { ikmHex: '0b'.repeat(22), saltHex: '000102030405060708090a0b0c', info: 'f0f1f2f3f4f5f6f7f8f9', length: 42 },
    { ikmHex: '11'.repeat(32), saltHex: '', info: 'polaris-bind-v1|controller', length: 32 },
  ].map((c) => ({ ...c, okmHex: hkdf(Buffer.from(c.ikmHex, 'hex'), Buffer.from(c.saltHex, 'hex'), c.info, c.length).toString('hex') })),
  handshake: {
    ...ids,
    controllerSeedHex: ctlSeed.toString('hex'),
    controllerPub: ctlPub,
    hostSeedHex: hostSeed.toString('hex'),
    hostPub,
    controllerEphSeedHex: ctlEphSeed.toString('hex'),
    controllerEphPub: ctlEphPub,
    hostEphSeedHex: hostEphSeed.toString('hex'),
    hostEphPub,
    controllerTranscript: controllerTranscript.toString('utf8'),
    controllerSig,
    hostTranscript: hostTranscript.toString('utf8'),
    hostSig,
    sharedSecretHex: shared.toString('hex'),
    hs,
    KHex: K.toString('hex'),
    sas: verificationCode(hs),
  },
  binding: {
    controllerBindKeyHex: bindingKey(K, 'controller').toString('hex'),
    hostBindKeyHex: bindingKey(K, 'host').toString('hex'),
    offerTranscript: offerBindTranscript.toString('utf8'),
    offer: offerBind,
    answer: answerBind,
    restartOffer: restartBind,
  },
  tunnel: {
    tunnelId,
    c2hKeyHex: tk.c2h.key.toString('hex'),
    c2hPrefixHex: tk.c2h.prefix.toString('hex'),
    h2cKeyHex: tk.h2c.key.toString('hex'),
    h2cPrefixHex: tk.h2c.prefix.toString('hex'),
    h2cRecords: records,
    sealC2hKeyHex: seal.c2h.toString('hex'),
    sealH2cKeyHex: seal.h2c.toString('hex'),
    sealedH2cMessage: sealedMessage,
    sealedH2cPlaintext: sealPlain,
  },
  displaySpecs,
  media: {
    frameHex: frame.toString('hex'),
    fragmentsHex: fragments.map((f) => f.toString('hex')),
    parityHex: parity.map((p) => p.toString('hex')),
    seq: fragSeq,
    timestampMs: fragTs >>> 0,
  },
  pairing: {
    code: pairCode,
    nonce: pairNonce,
    devicePublicKeyHex: ctlPub,
    hostPublicKeyHex: hostPub,
    pairKeyHex: derivePairKey(pairCode).toString('hex'),
    claimMac: computeClaimMac(pairCode, ctlPub, pairNonce),
    confirmMac: computeConfirmMac(pairCode, { hostPublicKeyHex: hostPub, devicePublicKeyHex: ctlPub, nonce: pairNonce, inviteBundle: 'bundle' }),
    inviteBundle: 'bundle',
  },
  peerChallenge: {
    ...challenge,
    payload: buildPeerChallengePayload(challenge).toString('utf8'),
    signatureHex: signPeerChallenge({ privateKeyPem: pem(ctlKey), ...challenge }).signatureHex,
    fingerprint: computePublicKeyFingerprint(ctlPub),
  },
}

const text = `${JSON.stringify(vectors, null, 2)}\n`
if (process.argv.includes('--check')) {
  const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : ''
  if (current !== text) {
    console.error('tests/fixtures/e2e-vectors.json is out of date: run node scripts/gen-e2e-vectors.mjs')
    process.exit(1)
  }
  console.log('e2e vectors up to date')
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, text)
  console.log(`wrote ${path.relative(root, outPath)}`)
}
