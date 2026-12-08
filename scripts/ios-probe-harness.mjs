#!/usr/bin/env node
/**
 * Integration check for the native iOS controller core (ios-native/PolarisCore).
 *
 * Starts the real LAN hub (runtime/subsystems/localLanHost.mjs) on a free port and attaches a stand-in host app that
 * answers with the reference implementation: verifyPeerChallenge, verifyControllerE2e, createHostAuth, the signal-seal
 * registry, verifyBinding / signBinding. Then runs `swift run polaris-probe` against it (LAN pairing claim included)
 * and checks every step from the host's side.
 *
 *   node scripts/ios-probe-harness.mjs           # needs a Swift toolchain (macOS)
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LocalLanHost } from '../runtime/subsystems/localLanHost.mjs'
import { verifyPeerChallenge, computePublicKeyFingerprint } from '../shared/peerTrust.mjs'
import { createHostAuth, signBinding, verifyBinding, verifyControllerE2e } from '../shared/sessionBinding.mjs'
import { deriveSealKeys } from '../shared/tunnelCrypto.mjs'
import { createSignalSealRegistry } from '../shared/signalSeal.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const { privateKey: hostPriv, publicKey: hostPubObj } = crypto.generateKeyPairSync('ed25519')
const hostSpki = hostPubObj.export({ type: 'spki', format: 'der' })
const hostPub = hostSpki.subarray(hostSpki.length - 32).toString('hex')
const hostPem = hostPriv.export({ type: 'pkcs8', format: 'pem' })
const HOST_ID = 'host-harness-mac'

const trusted = []
const lanHost = new LocalLanHost({
  deviceName: 'Harness-Mac',
  osName: 'macos',
  publicKeyHex: hostPub,
  fingerprint: computePublicKeyFingerprint(hostPub),
  allowLanDiscovery: false,
  peerTrust: {
    trustPeer: (rec) => {
      trusted.push(rec)
      return { ...rec, permission: 'full' }
    },
    getWorkspaceState: () => ({ configured: false }),
  },
})
await lanHost.start({ preferredPort: 0, discoveryPort: 0 })

const seen = { incoming: null, rpc: [], offers: 0, inputs: [], closed: false, rejectedSeal: [] }
const seals = createSignalSealRegistry({ onReject: (info) => seen.rejectedSeal.push(info) })
let session = null // { sessionId, controllerId, controllerPub, keys, lastOfferSeq }

const attach = lanHost.attachSelfPeer({ deliver: (msg) => seals.receive(msg, (m) => onHostMessage(m)) })
const send = (msg) => seals.send(msg, (m) => lanHost.selfSend(attach.attachId, m))
send({ type: 'register', clientId: HOST_ID, name: 'Harness-Mac', os: 'macos', runtime: 'electron', publicKeyHex: hostPub })

async function onHostMessage(msg) {
  try {
    switch (msg.type) {
      case 'session:incoming': {
        seen.incoming = msg
        const pa = msg.peerAuth || {}
        const ch = verifyPeerChallenge({
          publicKeyHex: pa.publicKeyHex,
          signatureHex: pa.signatureHex,
          sessionId: msg.sessionId,
          fromClientId: msg.fromClientId,
          targetClientId: HOST_ID,
          timestampMs: pa.timestampMs,
        })
        assert.equal(ch.ok, true, `peer challenge: ${ch.reason}`)
        assert.equal(msg.fromVerifiedPublicKeyHex, pa.publicKeyHex, 'hub stamped the register:auth key')
        const ctl = {
          controllerPub: pa.publicKeyHex,
          controllerAlg: pa.alg || 'ed25519',
          sessionId: msg.sessionId,
          controllerClientId: msg.fromClientId,
          hostClientId: HOST_ID,
          ts: pa.timestampMs,
        }
        const v = verifyControllerE2e({ e2e: pa.e2e, ...ctl })
        assert.equal(v.ok, true, `controller e2e: ${v.reason}`)
        const { hostAuth, keys } = createHostAuth({
          privateKeyPem: hostPem,
          publicKeyHex: hostPub,
          controllerE2e: pa.e2e,
          ...ctl,
        })
        session = { sessionId: msg.sessionId, controllerId: msg.fromClientId, keys, lastOfferSeq: -1 }
        await seals.register(msg.fromClientId, msg.sessionId, 'host', deriveSealKeys(keys.K))
        send({
          type: 'session:accept',
          toClientId: msg.fromClientId,
          sessionId: msg.sessionId,
          grantedMode: 'control',
          hostIdentity: { publicKeyHex: hostPub, name: 'Harness-Mac', os: 'macos', trustedByHost: false },
          hostAuth,
        })
        break
      }
      case 'channel:rpc': {
        seen.rpc.push(msg)
        const data =
          msg.action === 'system:create_virtual_display'
            ? { ok: true, displayId: 42, pixelWidth: msg.payload.width * 2, pixelHeight: msg.payload.height * 2 }
            : { ok: true }
        send({ type: 'channel:rpc_response', toClientId: msg.fromClientId, requestId: msg.requestId, ok: true, data })
        break
      }
      case 'webrtc:offer': {
        seen.offers += 1
        const offerSdp = msg.sdp?.sdp || ''
        const vb = verifyBinding({
          K: session.keys.K,
          hs: session.keys.hs,
          sessionId: session.sessionId,
          peerRole: 'controller',
          kind: 'offer',
          bind: msg.bind,
          sdp: offerSdp,
          lastSeq: session.lastOfferSeq,
        })
        assert.equal(vb.ok, true, `offer binding: ${vb.reason}`)
        session.lastOfferSeq = vb.seq
        const answerSdp = [
          'v=0',
          'o=- 9 2 IN IP4 127.0.0.1',
          's=-',
          't=0 0',
          'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
          'a=fingerprint:sha-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00',
          'a=setup:active',
          '',
        ].join('\r\n')
        const bind = signBinding({
          K: session.keys.K,
          hs: session.keys.hs,
          sessionId: session.sessionId,
          role: 'host',
          kind: 'answer',
          seq: 1,
          sdp: answerSdp,
          peerSdp: offerSdp,
        })
        send({ type: 'webrtc:answer', toClientId: msg.fromClientId, sessionId: msg.sessionId, sdp: { type: 'answer', sdp: answerSdp }, bind })
        break
      }
      case 'relay:channel':
        seen.inputs.push(msg.payload)
        break
      case 'session:close':
        seen.closed = true
        break
      default:
        break
    }
  } catch (err) {
    console.error('[harness host]', err.message)
    seen.error = err.message
  }
}

const pair = lanHost.createPairingCode()
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-probe-'))
const keyFile = path.join(keyDir, 'key')
const probeArgs = ['run', '--package-path', path.join(root, 'ios-native'), 'polaris-probe',
  `ws://127.0.0.1:${lanHost.port}`, '--pair', pair.code.toLowerCase(), '--key', keyFile, '--name', 'Harness iPhone']

let probeChild = null
let probeClosed = null
const PROBE_TERM_GRACE_MS = 500
const PROBE_KILL_WAIT_MS = 2000

// SIGTERM, then SIGKILL after the grace period, and in both cases wait for the child's `close` (bounded, in case
// the kill cannot be delivered) before returning: the harness never exits ahead of the probe it started.
async function stopProbeChild() {
  const child = probeChild
  if (!child || !probeClosed) return
  const alive = () => child.exitCode === null && child.signalCode === null
  const closedWithin = (ms) => {
    let timer = null
    return Promise.race([
      probeClosed.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ]).finally(() => clearTimeout(timer))
  }
  if (alive()) {
    try { child.kill('SIGTERM') } catch {}
  }
  if (await closedWithin(PROBE_TERM_GRACE_MS)) return
  if (alive()) {
    try { child.kill('SIGKILL') } catch {}
  }
  await closedWithin(PROBE_KILL_WAIT_MS)
}

// One cleanup, however many times and from wherever it is asked for: every caller gets the same promise.
let harnessCleanup = null
function cleanupHarness() {
  if (!harnessCleanup) {
    harnessCleanup = (async () => {
      await stopProbeChild()
      try {
        await lanHost.stop?.()
      } catch {}
      try {
        lanHost.dispose?.()
      } catch {}
      try {
        fs.rmSync(keyDir, { recursive: true, force: true })
      } catch {}
    })()
  }
  return harnessCleanup
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    // A repeated signal waits for the cleanup already running instead of exiting past it.
    void cleanupHarness().finally(() => process.exit(130))
  })
}

const exitCode = await new Promise((resolve) => {
  const child = spawn(process.env.POLARIS_PROBE_COMMAND || 'swift', probeArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
  probeChild = child
  probeClosed = new Promise((closed) => {
    child.once('close', closed)
    child.once('error', closed)
  })
  child.stdout.on('data', (d) => process.stdout.write(d))
  child.stderr.on('data', (d) => {
    const text = String(d)
    if (!/^\[\d+\/\d+\]|Building|Compiling|Build of product|Write swift|Planning build|Emitting/.test(text)) process.stderr.write(text)
  })
  child.on('error', () => resolve(1))
  child.on('close', (code) => resolve(code))
})

await new Promise((r) => setTimeout(r, 200))
try {
  assert.equal(exitCode, 0, 'probe exit code')
  assert.equal(seen.error, undefined, `host-side check failed: ${seen.error}`)
  assert.equal(trusted.length, 1, 'pairing claim stored the device key')
  assert.equal(trusted[0].os, 'ios')
  assert.ok(seen.incoming, 'session:incoming reached the host')
  assert.equal(seen.incoming.fromPublicKeyHex, trusted[0].publicKeyHex)
  assert.deepEqual(
    seen.rpc.map((r) => r.action),
    ['system:create_virtual_display', 'system:remove_virtual_display'],
    'sealed RPCs opened by the host'
  )
  assert.equal(seen.rpc[1].payload.displayId, 42)
  assert.equal(seen.rpc[0].payload.width, 540)
  assert.equal(seen.rpc[0].payload.height, 1170)
  assert.equal(seen.offers, 1, 'one bound offer verified')
  assert.deepEqual(
    seen.inputs.map((p) => p.type),
    ['mouse_move', 'mouse_down', 'mouse_up', 'text_input'],
    'input arrived sealed, in order'
  )
  assert.equal(seen.inputs[3].text, '你好 probe')
  assert.equal(seen.closed, true, 'session:close')
  assert.deepEqual(seen.rejectedSeal, [], 'no sealed message was rejected')
  console.log('ios-probe-harness: PASS')
} finally {
  await cleanupHarness()
}
process.exit(0)
