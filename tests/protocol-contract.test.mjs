import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from '../node_modules/ws/index.js'
import { createPlatformProvider } from '../runtime/native/platformProvider.mjs'
import { FrameWindow } from '../runtime/subsystems/chromeController.mjs'
import { getLocalIpv4Info, hashAccountForDiscovery } from '../runtime/subsystems/lanDiscovery.mjs'
import { REGISTER_AUTH_AUDIENCE, buildRegisterChallengeSessionId } from '../shared/hubAuth.mjs'
import { computeClaimMac } from '../shared/pairingProof.mjs'
import { LocalLanHost } from '../runtime/subsystems/localLanHost.mjs'
import { scanListeningPorts } from '../runtime/subsystems/portScanner.mjs'
import { RustPtyClient } from '../runtime/subsystems/rustPtyClient.mjs'
import { TmuxController } from '../runtime/subsystems/tmuxController.mjs'
import {
  DEFAULT_STUN_POOL,
  getDefaultIceServers,
  getDefaultStunIceServers,
  resolveBackboneNodes,
} from '../shared/endpoints.mjs'
import { API_PATHS, ERROR_CODES, RPC_ACTIONS, WS_TYPES } from '../shared/protocol.mjs'
import { canTransitionInTable, createStateMachine } from '../shared/stateMachine.mjs'
import {
  AUTH_STATES,
  createAuthStateMachine,
  createRemoteSessionStateMachine,
  createSecondScreenStateMachine,
  createTransferStateMachine,
  REMOTE_SESSION_STATES,
  ROOM_STATES,
  SECOND_SCREEN_STATES,
  TRANSFER_STATES,
  canTransitionTransferStatus,
} from '../shared/stateMachines.mjs'
import { RoomManager } from '../server/roomManager.mjs'
import { DEFAULT_PUBLIC_STUN_POOL, probeRelayCluster } from '../runtime/subsystems/nodeProber.mjs'
import { createRelayPoolService } from '../server/modules/relayPoolService.mjs'
import {
  DAEMON_LABEL,
  DAEMON_PLIST_PATH,
  buildLaunchDaemonPlist,
  computeLockscreenContinuityAction,
  parseLaunchctlStatus,
} from '../shared/unattendedDaemon.mjs'
import {
  FEC_HEADER_BYTES,
  FEC_MAGIC_0,
  FEC_MAGIC_1,
  computeFecParityCount,
  decodeFecBlock,
  encodeFecParityShards,
  unpackFecPacket,
} from '../shared/fecCodec.mjs'
import {
  RelayHealthTracker,
  scoreRelayNode,
  selectOptimalRelays,
} from '../shared/relayScheduler.mjs'
import {
  computeMobileControllerDisplaySpec,
  isMobileViewport,
  pickClosestDisplayMode,
} from '../shared/mobileResolution.mjs'
import { ControllerSessionPool } from '../shared/sessionPool.mjs'
import {
  buildDirectConnectUri,
  collectDirectConnectEndpoints,
  computeVisualVerifyCode,
  parseDirectConnectUri,
  parsePairingInput,
  rankDirectCandidateUrls,
} from '../shared/directConnect.mjs'
import {
  buildWorkspaceRendezvousUrl,
  parseTailscaleStatusJson,
} from '../shared/tailscale.mjs'
import { probeDirectEndpoints } from '../runtime/subsystems/tailscaleService.mjs'
import { PluginManager } from '../runtime/subsystems/pluginManager.mjs'
import { normalizePluginConfig, validatePluginManifest } from '../shared/pluginProtocol.mjs'
import { BUILTIN_PLUGIN_CATALOG } from '../shared/pluginCatalog.mjs'
import {
  createWorkspaceCa,
  getWorkspaceState,
  importDeviceCertificate,
  isPeerTrusted,
  issueDeviceCertificate,
  listKnownPeerEndpoints,
  listTrustedPeers,
  loadOrCreateDeviceIdentity,
  mergeWorkspaceCrl,
  recordPeerEndpoints,
  removeKnownPeerEndpoints,
  revokeTrustedPeer,
  revokeWorkspaceDevice,
  signPeerChallenge,
  trustPeer,
  verifyIncomingPeerAuth,
  verifyPeerChallenge,
} from '../shared/peerTrust.mjs'
import {
  advanceTransferCheckpoint,
  computeChunkRetryDelayMs,
  computeTransferChunkRange,
  createTransferCheckpoint,
  executeChunkWithRetry,
  shouldRetryChunk,
} from '../shared/resumableTransfer.mjs'

const require = createRequire(import.meta.url)
const { IPC_CHANNELS, IPC_EVENTS } = require('../shared/ipcChannels.cjs')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function testPluginCenterAndUniversalControl(tempHome) {
  // 1. Validate shared plugin protocol helpers
  const validCheck = validatePluginManifest({
    protocolVersion: 1,
    id: 'dev.contract.demo',
    name: '契约测试插件',
    version: '0.1.0',
    driverType: 'stdio-driver',
    runtime: 'node',
    entry: 'driver.mjs',
    permissions: ['screen-capture', 'input-control'],
    configSchema: [
      { key: 'fps', label: 'FPS', type: 'number', default: 12 },
      { key: 'preferCdp', label: 'Prefer CDP', type: 'boolean', default: true },
    ],
  })
  assert.equal(validCheck.ok, true, 'valid manifest should pass validation')
  const normalizedCfg = normalizePluginConfig(validCheck.manifest.configSchema, { fps: '24' })
  assert.equal(normalizedCfg.fps, 24)
  assert.equal(normalizedCfg.preferCdp, true)

  const invalidCheck = validatePluginManifest({ id: 'BAD ID', name: '', version: 'x', driverType: 'invalid' })
  assert.equal(invalidCheck.ok, false, 'invalid manifest should fail validation')

  // 2. Verify Cloudflare Pages registry.json mirrors BUILTIN_PLUGIN_CATALOG
  const registryPath = path.join(ROOT, 'site', 'plugins', 'registry.json')
  const registryJson = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
  assert.ok(Array.isArray(registryJson.plugins), 'registry.json should contain plugins array')
  for (const catEntry of BUILTIN_PLUGIN_CATALOG) {
    assert.ok(
      registryJson.plugins.some((p) => p.id === catEntry.id),
      `registry.json missing catalog plugin: ${catEntry.id}`
    )
  }

  // 3. Test real PluginManager lifecycle (built-ins + scaffold + session.frame + input/action + cleanup)
  const receivedFrames = []
  const userPluginsDir = path.join(tempHome, 'user-plugins')
  const stateFile = path.join(tempHome, 'plugins-state.json')
  const manager = new PluginManager({
    appRoot: ROOT,
    builtinPluginsDir: path.join(ROOT, 'plugins'),
    userPluginsDir,
    stateFile,
    onSessionFrame: (frame) => receivedFrames.push(frame),
  })

  try {
    const listed = manager.listPlugins()
    assert.equal(listed.ok, true)
    const ids = new Set(listed.plugins.map((p) => p.id))
    for (const requiredId of [
      'polaris.app.remote',
      'polaris.android.adb',
      'polaris.kvm.web',
      'polaris.protocol.vnc',
      'polaris.machine.ssh',
    ]) {
      assert.ok(ids.has(requiredId), `Expected built-in plugin loaded: ${requiredId}`)
    }

    // WebView bridge plugin (zero-process KVM / Web console)
    const kvmHealth = await manager.checkPluginHealth('polaris.kvm.web')
    assert.equal(kvmHealth.ok, true)
    assert.equal(kvmHealth.status, 'ready')
    const kvmTargets = await manager.discoverTargets('polaris.kvm.web')
    assert.equal(kvmTargets.ok, true)
    assert.ok(kvmTargets.targets.length >= 1)
    const kvmSess = await manager.startSession('polaris.kvm.web', { targetId: kvmTargets.targets[0].id })
    assert.equal(kvmSess.ok, true)
    assert.equal(kvmSess.streamMode, 'webview')
    await manager.stopSession(kvmSess.sessionId)

    // Scaffold an out-of-process Node.js stdio-driver plugin and drive a live frame session
    const scaffoldRes = manager.scaffoldPlugin({
      id: 'dev.test.screen',
      name: '契约屏幕测试驱动',
      category: 'custom',
      driverType: 'stdio-driver',
      runtime: 'node',
    })
    assert.equal(scaffoldRes.ok, true, `scaffoldPlugin failed: ${scaffoldRes.error}`)

    const devHealth = await manager.checkPluginHealth('dev.test.screen')
    assert.equal(devHealth.ok, true)
    assert.equal(devHealth.status, 'ready')

    const devDiscover = await manager.discoverTargets('dev.test.screen')
    assert.equal(devDiscover.ok, true)
    assert.ok(devDiscover.targets.some((t) => t.id === 'demo-screen-1'))

    const sessRes = await manager.startSession('dev.test.screen', { targetId: 'demo-screen-1' })
    assert.equal(sessRes.ok, true)
    assert.equal(sessRes.streamMode, 'frames')

    const deadline = Date.now() + 4000
    while (receivedFrames.length === 0 && Date.now() < deadline) {
      await sleep(50)
    }
    assert.ok(receivedFrames.length >= 1, 'Expected at least 1 session.frame notification from scaffolded driver')
    assert.ok(String(receivedFrames[0].dataUrl || '').startsWith('data:image/svg+xml'))

    const inputRes = await manager.sendSessionInput(sessRes.sessionId, {
      kind: 'mouse_down',
      nx: 0.42,
      ny: 0.64,
      button: 'left',
    })
    assert.equal(inputRes.ok, true)

    const actionRes = await manager.runSessionAction(sessRes.sessionId, 'refresh')
    assert.equal(actionRes.ok, true)

    await manager.stopSession(sessRes.sessionId)
    const uninstallRes = manager.uninstallPlugin('dev.test.screen')
    assert.equal(uninstallRes.ok, true)

    // Built-in polaris.app.remote health & window enumeration check on macOS
    const appHealth = await manager.checkPluginHealth('polaris.app.remote')
    assert.equal(appHealth.ok, true)
    if (process.platform === 'darwin') {
      const engineBin = path.join(ROOT, 'native', 'bin', 'easyremote-media-engine')
      if (fs.existsSync(engineBin)) {
        const winOut = JSON.parse(
          execFileSync(engineBin, ['--list-windows'], { encoding: 'utf8', timeout: 8000 })
        )
        assert.equal(winOut.ok, true)
        assert.ok(Array.isArray(winOut.windows))
      }
    }
  } finally {
    manager.dispose()
  }
  console.log('[PASS] 15. Plugin Center & PUPP v1 runtime (5 built-ins, scaffold stdio-driver, webview bridge, media windows)')
}

function testStaticContracts() {
  // 1. IPC_CHANNELS & IPC_EVENTS exact 1:1 match with preload.cjs and registerIpcHandlers.cjs
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8')
  const invokeMatches = Array.from(preloadSrc.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)).map((m) => m[1])
  const eventMatches = Array.from(preloadSrc.matchAll(/subscribe\(\s*'([^']+)'/g)).map((m) => m[1])

  const expectedChannels = Object.values(IPC_CHANNELS)
  const expectedEvents = Object.values(IPC_EVENTS)

  assert.equal(new Set(invokeMatches).size, expectedChannels.length, 'IPC invoke count mismatch with preload.cjs')
  assert.deepEqual(new Set(invokeMatches), new Set(expectedChannels), 'IPC_CHANNELS mismatch with preload.cjs')
  assert.deepEqual(new Set(eventMatches), new Set(expectedEvents), 'IPC_EVENTS mismatch with preload.cjs')

  const registerSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'), 'utf8')
  for (const key of Object.keys(IPC_CHANNELS)) {
    assert.ok(
      registerSrc.includes(`IPC_CHANNELS.${key}`),
      `Missing IPC handler registration for IPC_CHANNELS.${key}`
    )
  }

  // 2. Shared endpoints & protocol invariants
  assert.equal(DEFAULT_PUBLIC_STUN_POOL, DEFAULT_STUN_POOL, 'nodeProber must alias DEFAULT_STUN_POOL directly')
  const stun4 = getDefaultStunIceServers(4)
  assert.equal(stun4.length, 4)
  const ice6 = getDefaultIceServers(null, 6)
  assert.equal(ice6.length, 6)
  const nodes = resolveBackboneNodes({})
  assert.equal(nodes.length, 2)
  assert.equal(resolveBackboneNodes({ VITE_CF_SIGNALING_URL: 'wss://cf.example.com/ws' }).length, 3)

  assert.ok(Object.keys(API_PATHS).length >= 12)
  assert.ok(Object.keys(WS_TYPES).length >= 25)
  assert.ok(Object.keys(RPC_ACTIONS).length >= 40)
  assert.ok(Object.keys(ERROR_CODES).length >= 10)
  console.log(`[PASS] 1. Static contracts (${expectedChannels.length} IPC channels, ${expectedEvents.length} events, STUN/endpoints parity)`)
}

async function testConfigStoreProtection(tempHome) {
  process.env.EASYREMOTE_HOME = tempHome
  const {
    loadConfig,
    saveConfig,
    loadSecrets,
    hasDeviceUnlockPassword,
    setDeviceUnlockPassword,
    getDeviceUnlockPassword,
  } = await import(
    `../shared/configStore.mjs?test=${Date.now()}`
  )

  saveConfig({
    signalingUrl: 'wss://remote.example.com/ws',
    signalingToken: 'contract-test-relay-token-value',
    account: {
      accountId: '318904512',
      nickname: 'Polaris User',
      token: 'acc-hmac.signature',
      loggedIn: true,
    },
  })

  const rawCfg = fs.readFileSync(path.join(tempHome, 'config.json'), 'utf8')
  assert.equal(rawCfg.includes('contract-test-relay-token-value'), false)
  assert.equal(rawCfg.includes('acc-hmac.signature'), false)

  // LAN switch empty signalingToken MUST NOT clobber encrypted token
  saveConfig({ signalingUrl: 'ws://localhost:9446', signalingToken: '' })
  const cfg = loadConfig()
  assert.equal(cfg.signalingToken, 'contract-test-relay-token-value')
  assert.equal(cfg.account?.token, 'acc-hmac.signature')

  saveConfig({ signalingToken: '', clearSignalingToken: true })
  assert.equal(loadSecrets().signalingToken, '')

  saveConfig({ account: { accountId: '318904512', nickname: 'Polaris User', loggedIn: false }, clearAccountToken: true })
  assert.equal(loadSecrets().accountToken, '')

  // Device lockscreen unlock password custody encryption
  const secretPw = 'mock-device-lock-pw-9988'
  const setRes = setDeviceUnlockPassword('dev_mac_mini', secretPw)
  assert.equal(setRes.ok, true)
  assert.equal(setRes.hasPassword, true)
  assert.equal(hasDeviceUnlockPassword('dev_mac_mini'), true)
  assert.equal(getDeviceUnlockPassword('dev_mac_mini'), secretPw)
  const rawSecrets = fs.readFileSync(path.join(tempHome, 'secrets.enc'), 'utf8')
  const rawCfgAfter = fs.readFileSync(path.join(tempHome, 'config.json'), 'utf8')
  assert.equal(rawSecrets.includes(secretPw), false)
  assert.equal(rawCfgAfter.includes(secretPw), false)
  setDeviceUnlockPassword('dev_mac_mini', '')
  assert.equal(hasDeviceUnlockPassword('dev_mac_mini'), false)
  assert.equal(getDeviceUnlockPassword('dev_mac_mini'), '')
  console.log('[PASS] 2. ConfigStore encryption & LAN switch token clobber protection')
}

async function startIsolatedServer(tempHome, port, extraEnv = {}) {
  const proc = spawn('node', [path.join(ROOT, 'server', 'index.mjs')], {
    env: {
      ...process.env,
      EASYREMOTE_HOME: tempHome,
      EASYREMOTE_PORT: String(port),
      EASYREMOTE_DISCOVERY_PORT: String(port + 1000),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  proc.stdout.on('data', (d) => (logs += d.toString()))
  proc.stderr.on('data', (d) => (logs += d.toString()))

  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${API_PATHS.HEALTH}`)
      if (r.ok) return proc
    } catch {}
    await sleep(100)
  }
  proc.kill()
  throw new Error(`Isolated modular server failed to start:\n${logs}`)
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const messages = []
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        messages.push({ binary: true, buf: Buffer.from(data) })
      } else {
        try {
          messages.push(JSON.parse(data.toString('utf8')))
        } catch {
          messages.push({ raw: data.toString('utf8') })
        }
      }
    })
    ws.once('open', () => resolve({ ws, messages }))
    ws.once('error', reject)
  })
}

async function testModularServerContracts(tempHome) {
  const port = 20446 + Math.floor(Math.random() * 1000)
  const proc = await startIsolatedServer(tempHome, port)
  const base = `http://127.0.0.1:${port}`
  const wsBase = `ws://127.0.0.1:${port}`

  try {
    // ICE parity & edition detection
    const healthRes = await (await fetch(`${base}${API_PATHS.HEALTH}`)).json()
    assert.equal(healthRes.ok, true)

    const iceRes = await (await fetch(`${base}${API_PATHS.ICE_CREDENTIALS}`)).json()
    assert.equal(iceRes.ok, true)
    assert.deepEqual(iceRes.iceServers, getDefaultIceServers(null, 6))

    if (healthRes.authEnabled) {
      // Auth matrix: 400, 404, 200 register, 409 dup, 401 bad pw, verify ok/tampered
      const r400 = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: '777000111', password: '', mode: 'register' }),
      })
      assert.equal(r400.status, 400)

      const r404 = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: '777000111', password: 'goodpassword', mode: 'login' }),
      })
      assert.equal(r404.status, 404)

      const regA = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: '777000111', nickname: 'Alice', password: 'alice-password', mode: 'register' }),
      })
      assert.equal(regA.status, 200)
      const dataA = await regA.json()
      assert.ok(dataA.account?.token?.includes('.'))

      const regB = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: '777000222', nickname: 'Bob', password: 'bob-password', mode: 'register' }),
      })
      assert.equal(regB.status, 200)
      const dataB = await regB.json()

      const r409 = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: '777000111', password: 'alice-password', mode: 'register' }),
      })
      assert.equal(r409.status, 409)

      const r401 = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: '777000111', password: 'wrong', mode: 'login' }),
      })
      assert.equal(r401.status, 401)

      const verOk = await fetch(`${base}${API_PATHS.AUTH_VERIFY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Token': dataA.account.token },
        body: JSON.stringify({}),
      })
      assert.equal(verOk.status, 200)

      const verBad = await fetch(`${base}${API_PATHS.AUTH_VERIFY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Token': `${dataA.account.token}x` },
        body: JSON.stringify({}),
      })
      assert.equal(verBad.status, 401)

      // Email & Phone registration / normalization / duplicate / login / verify parity
      const badEmailRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'not-an-email', registerType: 'email', password: 'password123', mode: 'register' }),
      })
      assert.equal(badEmailRes.status, 400)

      const regEmailRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: 'DevUser@Example.COM',
          registerType: 'email',
          nickname: '邮箱用户',
          password: 'password123',
          mode: 'register',
        }),
      })
      assert.equal(regEmailRes.status, 200)
      const regEmailData = await regEmailRes.json()
      assert.match(String(regEmailData.account?.accountId || ''), /^\d{9}$/)
      assert.equal(regEmailData.account?.email, 'devuser@example.com')
      assert.ok(regEmailData.account?.token?.includes('.'))

      const dupEmailRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'devuser@example.com', registerType: 'email', password: 'password123', mode: 'register' }),
      })
      assert.equal(dupEmailRes.status, 409)

      const loginEmailUpperRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'DEVUSER@EXAMPLE.COM', password: 'password123', mode: 'login' }),
      })
      assert.equal(loginEmailUpperRes.status, 200)
      const loginEmailUpperData = await loginEmailUpperRes.json()
      assert.equal(loginEmailUpperData.account?.accountId, regEmailData.account?.accountId)

      const badPhoneRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: '12345', registerType: 'phone', password: 'password123', mode: 'register' }),
      })
      assert.equal(badPhoneRes.status, 400)

      const regPhoneRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: '+86 138-0013-8000',
          registerType: 'phone',
          nickname: '手机同学',
          password: 'password123',
          mode: 'register',
        }),
      })
      assert.equal(regPhoneRes.status, 200)
      const regPhoneData = await regPhoneRes.json()
      assert.match(String(regPhoneData.account?.accountId || ''), /^\d{9}$/)
      assert.equal(regPhoneData.account?.phone, '138****8000')

      const dupPhoneRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: '13800138000', registerType: 'phone', password: 'password123', mode: 'register' }),
      })
      assert.equal(dupPhoneRes.status, 409)

      const loginPhoneRes = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: '138 0013 8000', password: 'password123', mode: 'login' }),
      })
      assert.equal(loginPhoneRes.status, 200)
      const loginPhoneData = await loginPhoneRes.json()
      assert.equal(loginPhoneData.account?.accountId, regPhoneData.account?.accountId)

      const verPhoneRes = await fetch(`${base}${API_PATHS.AUTH_VERIFY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Token': loginPhoneData.account.token },
        body: JSON.stringify({}),
      })
      assert.equal(verPhoneRes.status, 200)
      const verPhoneData = await verPhoneRes.json()
      assert.equal(verPhoneData.account?.phone, '138****8000')

      // WS register spoofing protection & valid HMAC binding
      const spoof = await openWs(wsBase)
      spoof.ws.send(
        JSON.stringify({
          type: WS_TYPES.REGISTER,
          clientId: 'spoof-1',
          codeId: '100200300',
          name: 'Spoof',
          accountId: '777000111',
          accountToken: 'bad.sig',
        })
      )
      await sleep(150)
      assert.equal(spoof.messages.find((m) => m.type === WS_TYPES.REGISTERED)?.peer?.accountId, '')
      assert.equal(spoof.messages.find((m) => m.type === WS_TYPES.AUTH_REQUIRED)?.code, ERROR_CODES.INVALID_ACCOUNT_TOKEN)

      const alice = await openWs(wsBase)
      alice.ws.send(
        JSON.stringify({
          type: WS_TYPES.REGISTER,
          clientId: 'alice-1',
          codeId: '100200301',
          name: 'AliceMac',
          accountId: '777000111',
          accountToken: dataA.account.token,
        })
      )
      await sleep(150)
      assert.equal(alice.messages.find((m) => m.type === WS_TYPES.REGISTERED)?.peer?.accountId, '777000111')

      // Self-connection guard: targeting own clientId/codeId must be rejected
      alice.ws.send(
        JSON.stringify({
          type: WS_TYPES.SESSION_REQUEST,
          sessionId: 'self_sess_auth',
          targetClientId: 'alice-1',
        })
      )
      await sleep(100)
      const selfErrAuth = alice.messages.find(
        (m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === 'self_sess_auth'
      )
      assert.equal(selfErrAuth?.code, ERROR_CODES.SELF_CONNECTION_FORBIDDEN)

      // Kick & Device DELETE enforcement
      const kick401 = await fetch(`${base}${API_PATHS.ACCOUNT_KICK}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetClientId: 'alice-1' }),
      })
      assert.equal(kick401.status, 401)

      const kick403 = await fetch(`${base}${API_PATHS.ACCOUNT_KICK}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Token': dataB.account.token },
        body: JSON.stringify({ targetClientId: 'alice-1' }),
      })
      assert.equal(kick403.status, 403)

      const del401 = await fetch(`${base}${API_PATHS.ACCOUNT_DEVICE}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: 'alice-1' }),
      })
      assert.equal(del401.status, 401)

      const kick200 = await fetch(`${base}${API_PATHS.ACCOUNT_KICK}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Account-Token': dataA.account.token },
        body: JSON.stringify({ targetClientId: 'alice-1' }),
      })
      assert.equal(kick200.status, 200)
      spoof.ws.close()
      alice.ws.close()
    } else {
      assert.equal(healthRes.edition, 'community')
      const r501 = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'community@example.com', password: 'password123', mode: 'login' }),
      })
      assert.equal(r501.status, 501)
      const j501 = await r501.json()
      assert.equal(j501.code, 'COMMUNITY_EDITION')

      const peer = await openWs(wsBase)
      peer.ws.send(
        JSON.stringify({
          type: WS_TYPES.REGISTER,
          clientId: 'community-1',
          codeId: '200300400',
          name: 'CommunityMac',
        })
      )
      await sleep(150)
      const regMsg = peer.messages.find((m) => m.type === WS_TYPES.REGISTERED)
      assert.equal(regMsg?.peer?.codeId, '200300400')
      const devList = await (await fetch(`${base}${API_PATHS.DEVICE_LIST}`)).json()
      assert.equal(devList.devices?.some((d) => d.clientId === 'community-1'), true)

      peer.ws.send(
        JSON.stringify({
          type: WS_TYPES.SESSION_REQUEST,
          sessionId: 'self_sess_comm',
          targetClientId: 'community-1',
        })
      )
      await sleep(100)
      const selfErrComm = peer.messages.find(
        (m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === 'self_sess_comm'
      )
      assert.equal(selfErrComm?.code, ERROR_CODES.SELF_CONNECTION_FORBIDDEN)

      peer.ws.close()
    }

    // Binary tunnel /api/v1/tunnel-ws must forward raw binary without any JSON welcome frame
    const tunHost = await openWs(`${wsBase}${API_PATHS.TUNNEL_WS}?tunnelId=tun_contract_1&role=host`)
    const tunCtrl = await openWs(`${wsBase}${API_PATHS.TUNNEL_WS}?tunnelId=tun_contract_1&role=controller`)
    const sample = Buffer.from([0x01, 0x02, 0x7f, 0xfe, 0x45, 0x52])
    tunCtrl.ws.send(sample)
    await sleep(150)
    assert.equal(tunHost.messages.length, 1, 'Tunnel host must receive exact binary frame with zero welcome JSON')
    assert.equal(tunHost.messages[0].binary, true)
    assert.deepEqual(tunHost.messages[0].buf, sample)

    tunHost.ws.close()
    tunCtrl.ws.close()
    console.log('[PASS] 3. Modular server HTTP/WS auth, kick/device enforcement & zero-welcome binary tunnel')
  } finally {
    proc.kill()
  }
}

function testStateMachines() {
  // 1. Generic FSM micro-kernel invariants
  const observed = []
  const fsm = createStateMachine({
    id: 'kernel-test',
    initial: 'init',
    transitions: {
      init: ['ready', 'closed'],
      ready: ['closed'],
      closed: [],
    },
    terminalStates: ['closed'],
    maxHistory: 2,
    onTransition: (e) => observed.push(`${e.from}->${e.to}`),
  })
  assert.equal(fsm.getState(), 'init')
  assert.equal(fsm.canTransition('ready'), true)
  assert.equal(fsm.canTransition('bogus'), false)

  const badInit = fsm.transition('bogus')
  assert.deepEqual(badInit, { ok: false, reason: 'invalid_transition', from: 'init', to: 'bogus' })
  assert.equal(fsm.getState(), 'init')

  assert.equal(fsm.assertTransition('ready', { step: 1 }).ok, true)
  assert.equal(fsm.assertTransition('closed', { step: 2 }).ok, true)
  assert.equal(fsm.isTerminal(), true)

  const badTerm = fsm.transition('init')
  assert.deepEqual(badTerm, { ok: false, reason: 'terminal_state', from: 'closed', to: 'init' })
  assert.throws(() => fsm.assertTransition('ready'), /terminal_state/)
  assert.equal(fsm.getHistory().length, 2)
  assert.deepEqual(observed, ['init->ready', 'ready->closed'])
  assert.equal(canTransitionInTable({ a: ['b'], b: [] }, ['b'], 'b', 'a'), false)
  fsm.reset()
  assert.equal(fsm.getState(), 'init')
  assert.equal(fsm.getHistory().length, 0)

  // 2. RoomManager lifecycle, terminal lock, and takeover arbitration
  const rm = new RoomManager()
  const { room: r1 } = rm.createRoom({
    sessionId: 'room_1',
    controllerClientId: 'ctrl_a',
    controlledClientId: 'host_1',
  })
  assert.equal(r1.state, ROOM_STATES.PENDING)
  assert.equal(rm.acceptRoom('room_1')?.state, ROOM_STATES.ACTIVE)
  const closedR1 = rm.closeRoom('room_1', 'client_close')
  assert.equal(closedR1?.state, ROOM_STATES.CLOSED)
  assert.equal(closedR1?.closeReason, 'client_close')
  const firstClosedAt = closedR1?.closedAt
  assert.equal(rm.acceptRoom('room_1'), null, 'closed room must reject acceptRoom')
  assert.equal(rm.setControlMode('room_1', 'view'), null, 'closed room must reject setControlMode')
  assert.equal(rm.closeRoom('room_1', 'overwrite_attempt')?.closeReason, 'client_close')
  assert.equal(rm.roomsById.get('room_1')?.closedAt, firstClosedAt)
  assert.deepEqual(
    rm.getRoomHistory('room_1').map((h) => `${h.from}->${h.to}`),
    ['pending->active', 'active->closed']
  )

  const { room: r2 } = rm.createRoom({
    sessionId: 'room_2',
    controllerClientId: 'ctrl_a',
    controlledClientId: 'host_2',
  })
  assert.equal(rm.acceptRoom(r2.sessionId)?.state, ROOM_STATES.ACTIVE)
  const { room: r3, displacedRoom } = rm.createRoom({
    sessionId: 'room_3',
    controllerClientId: 'ctrl_b',
    controlledClientId: 'host_2',
  })
  assert.equal(displacedRoom?.sessionId, 'room_2')
  assert.equal(displacedRoom?.state, ROOM_STATES.CLOSED)
  assert.equal(displacedRoom?.closeReason, 'takeover')
  assert.equal(rm.acceptRoom('room_2'), null, 'displaced room cannot be accepted later')
  assert.equal(r3.state, ROOM_STATES.PENDING)

  // Deferred atomic takeover (requireCode / manual confirmation must not kick active controller until accepted)
  rm.acceptRoom('room_3')
  const { room: rPendingReject, displacedRoom: d1 } = rm.createRoom({
    sessionId: 'room_pending_reject',
    controllerClientId: 'ctrl_c',
    controlledClientId: 'host_2',
    deferTakeover: true,
  })
  assert.equal(d1, null)
  assert.equal(rm.getActiveRoomForControlled('host_2')?.sessionId, 'room_3')
  assert.equal(rm.closeRoom(rPendingReject.sessionId, 'rejected')?.closeReason, 'rejected')
  assert.equal(rm.getActiveRoomForControlled('host_2')?.sessionId, 'room_3', 'rejected takeover keeps existing room active')

  const { room: rPendingAccept } = rm.createRoom({
    sessionId: 'room_pending_accept',
    controllerClientId: 'ctrl_c',
    controlledClientId: 'host_2',
    deferTakeover: true,
  })
  const acceptedTakeover = rm.acceptRoom(rPendingAccept.sessionId)
  assert.equal(acceptedTakeover?.state, ROOM_STATES.ACTIVE)
  assert.equal(acceptedTakeover?.displacedRoom?.sessionId, 'room_3')
  assert.equal(acceptedTakeover?.displacedRoom?.closeReason, 'takeover')
  assert.equal(rm.isRoomDisplaced('room_3'), true)
  assert.equal(rm.getActiveRoomForControlled('host_2')?.sessionId, 'room_pending_accept')
  assert.equal(rm.getOpenRoomsForPeer('ctrl_c').some((r) => r.sessionId === 'room_pending_accept'), true)
  assert.equal(rm.findResumableRoom('room_pending_accept', 'ctrl_c')?.sessionId, 'room_pending_accept')
  assert.equal(rm.findResumableRoom('room_pending_accept', 'intruder'), null)
  assert.equal(rm.findResumableRoom('room_3', 'ctrl_b'), null)

  // 3. TransferTask FSM (verifies done -> cancelled bug fix)
  assert.equal(canTransitionTransferStatus('running', 'paused'), true)
  assert.equal(canTransitionTransferStatus('paused', 'running'), true)
  assert.equal(canTransitionTransferStatus('running', 'done'), true)
  assert.equal(canTransitionTransferStatus('done', 'cancelled'), false)
  assert.equal(canTransitionTransferStatus('done', 'paused'), false)
  assert.equal(canTransitionTransferStatus('cancelled', 'running'), false)
  assert.equal(canTransitionTransferStatus('failed', 'running'), false)
  const txFsm = createTransferStateMachine(TRANSFER_STATES.QUEUED, 'tx_test')
  assert.equal(txFsm.transition(TRANSFER_STATES.RUNNING).ok, true)
  assert.equal(txFsm.transition(TRANSFER_STATES.PAUSED).ok, true)
  assert.equal(txFsm.transition(TRANSFER_STATES.RUNNING).ok, true)
  assert.equal(txFsm.transition(TRANSFER_STATES.DONE).ok, true)
  assert.equal(txFsm.transition(TRANSFER_STATES.CANCELLED).ok, false)

  // 4. AuthSession FSM
  const authFsm = createAuthStateMachine(AUTH_STATES.SIGNED_OUT)
  assert.equal(authFsm.transition(AUTH_STATES.AUTHENTICATED).ok, false)
  assert.equal(authFsm.transition(AUTH_STATES.AUTHENTICATING).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.AUTHENTICATED).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.EXPIRED).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.SIGNED_OUT).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.AUTHENTICATING).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.AUTHENTICATED).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.KICKED).ok, true)
  assert.equal(authFsm.transition(AUTH_STATES.SIGNED_OUT).ok, true)

  // 5. RemoteSession FSM
  const sessFsm = createRemoteSessionStateMachine()
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.STREAMING_P2P).ok, false)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.REQUESTING).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.HANDSHAKING).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.STREAMING_P2P).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.STREAMING_TURN).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.STREAMING_WS).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.RECONNECTING).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.CLOSING).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.CLOSED).ok, true)
  assert.equal(sessFsm.transition(REMOTE_SESSION_STATES.IDLE).ok, true)

  // 6. SecondScreen FSM
  const ssFsm = createSecondScreenStateMachine()
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.RECONFIGURING).ok, false)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.PROVISIONING).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STREAMING_NATIVE).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.RECONFIGURING).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STREAMING_FALLBACK).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STREAMING_RTC).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STOPPING).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STREAMING_NATIVE).ok, false)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.IDLE).ok, true)

  console.log('[PASS] 4. Shared FSM micro-kernel & 5 core domain state machines (Room, RemoteSession, SecondScreen, TransferTask, Auth)')
}

async function testSprint1PortScannerAndFrameWindow() {
  // 1. Live PortScanner check with ephemeral Vite-like HTTP server
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>Vite Sprint1 Test</title></head><body><script type="module" src="/@vite/client"></script></body></html>')
  })
  await new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => resolve())
  })
  try {
    const addr = srv.address()
    const testPort = typeof addr === 'object' && addr ? addr.port : 0
    assert.ok(testPort > 0)
    const scanRes = await scanListeningPorts({ forceRefresh: true })
    assert.equal(scanRes.ok, true)
    const found = scanRes.services.find((s) => s.port === testPort)
    assert.ok(found, `Expected ephemeral server port ${testPort} in scanned services`)
    assert.equal(found.protocol, 'http')
    assert.equal(found.tag, 'Vite')
    assert.equal(scanRes.services.some((s) => s.port === 9446 || s.port === 9447), false)
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()))
  }

  // 2. Chrome CDP Held-ACK FrameWindow sliding window backpressure check
  const acked = []
  const dispatched = []
  const fw = new FrameWindow({
    minWindow: 1,
    maxWindow: 3,
    sendAck: (sessionId) => acked.push(sessionId),
    onDispatch: (frame) => dispatched.push(frame),
  })
  assert.equal(fw.windowSize, 2)

  fw.onScreencastFrame({ targetId: 't1', sessionId: 101, data: 'f1', width: 1280, height: 800 })
  fw.onScreencastFrame({ targetId: 't1', sessionId: 102, data: 'f2', width: 1280, height: 800 })
  assert.equal(dispatched.length, 2)
  assert.equal(acked.length, 0)

  // Window full (size 2): frame 103 queued as pendingFrame without ACK or dispatch yet
  fw.onScreencastFrame({ targetId: 't1', sessionId: 103, data: 'f3', width: 1280, height: 800 })
  assert.equal(dispatched.length, 2)
  assert.equal(acked.length, 0)
  assert.equal(fw.droppedFrames, 0)

  // Frame 104 supersedes queued frame 103 -> 103 is ACKed immediately and droppedFrames increments
  fw.onScreencastFrame({ targetId: 't1', sessionId: 104, data: 'f4', width: 1280, height: 800 })
  assert.deepEqual(acked, [103])
  assert.equal(fw.droppedFrames, 1)
  assert.equal(dispatched.length, 2)

  // Renderer ACKs frameSeq 1 (session 101) -> session 101 ACKed, queued frame 104 immediately flushed
  const ackRes = fw.ack(dispatched[0].frameSeq)
  assert.equal(ackRes.ok, true)
  assert.deepEqual(acked, [103, 101])
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[2].data, 'f4')
  assert.ok(fw.windowSize >= 1 && fw.windowSize <= 3)

  fw.reset()
  assert.equal(acked.includes(102), true)
  assert.equal(acked.includes(104), true)
  console.log('[PASS] 5. Sprint 1 portScanner service detection & Chrome FrameWindow Held-ACK backpressure')
}

function getUnusedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const p = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(p))
    })
  })
}

async function testSprint2BinaryTunnelAndLocalActionApi(tempHome) {
  const s2Home = path.join(tempHome, 'sprint2')
  fs.mkdirSync(s2Home, { recursive: true })
  const port = 21446 + Math.floor(Math.random() * 1000)
  const localToken = 'sprint2-local-action-secret-token'
  const proc = await startIsolatedServer(s2Home, port, {
    EASYREMOTE_LOCAL_ACTION_TOKEN: localToken,
    EASYREMOTE_AUTH_TOKEN: '',
  })
  const base = `http://127.0.0.1:${port}`
  const wsBase = `ws://127.0.0.1:${port}`
  const require = createRequire(import.meta.url)
  const { HostAgent } = require('../electron/hostAgent.cjs')

  let echoSrv = null
  let agent = null
  let localPeer = null
  let remotePeer = null

  try {
    // 1. Unauthorized /api/v1/local/devices -> 401
    const unauth = await fetch(`${base}${API_PATHS.LOCAL_DEVICES}`)
    assert.equal(unauth.status, 401)

    // 2. Connect simulated local Electron peer + remote peer over WS
    localPeer = await openWs(wsBase)
    localPeer.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'))
        if (msg.type === WS_TYPES.LOCAL_ACTION && msg.requestId) {
          if (msg.action === 'open_window') {
            localPeer.ws.send(
              JSON.stringify({
                type: WS_TYPES.LOCAL_ACTION_RESPONSE,
                requestId: msg.requestId,
                ok: true,
                data: { kind: msg.payload?.kind, clientId: msg.payload?.clientId, reused: false },
              })
            )
          } else if (msg.action === 'create_tunnel') {
            localPeer.ws.send(
              JSON.stringify({
                type: WS_TYPES.LOCAL_ACTION_RESPONSE,
                requestId: msg.requestId,
                ok: true,
                data: { localPort: msg.payload?.localPort || 15173, ruleId: 'rule_s2_test' },
              })
            )
          }
        }
      } catch {}
    })
    localPeer.ws.send(
      JSON.stringify({
        type: WS_TYPES.REGISTER,
        clientId: 'er_local_electron',
        codeId: '318904512',
        name: 'LocalElectron',
        os: 'macos',
        runtime: 'electron',
      })
    )

    remotePeer = await openWs(wsBase)
    remotePeer.ws.send(
      JSON.stringify({
        type: WS_TYPES.REGISTER,
        clientId: 'er_remote_peer',
        codeId: '121877634',
        name: 'RemoteMac',
        os: 'macos',
        runtime: 'electron',
      })
    )
    await sleep(200)

    const authHeaders = {
      Authorization: `Bearer ${localToken}`,
      'Content-Type': 'application/json',
    }

    const devRes = await fetch(`${base}${API_PATHS.LOCAL_DEVICES}`, { headers: authHeaders })
    assert.equal(devRes.status, 200)
    const devData = await devRes.json()
    assert.equal(devData.ok, true)
    assert.equal(devData.localElectronConnected, true)
    assert.ok(devData.devices.some((d) => d.clientId === 'er_remote_peer'))

    // Self-loop guard on /api/v1/local/tunnel
    const loopRes = await fetch(`${base}${API_PATHS.LOCAL_TUNNEL}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'er_remote_peer', remotePort: port }),
    })
    assert.equal(loopRes.status, 400)
    assert.equal((await loopRes.json()).code, ERROR_CODES.PORT_SELF_LOOP)

    // Invalid kind guard on /api/v1/local/open-window
    const badKindRes = await fetch(`${base}${API_PATHS.LOCAL_OPEN_WINDOW}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ kind: 'bogus', clientId: 'er_remote_peer' }),
    })
    assert.equal(badKindRes.status, 400)
    assert.equal((await badKindRes.json()).code, 'INVALID_KIND')

    // Valid /api/v1/local/open-window
    const openWinRes = await fetch(`${base}${API_PATHS.LOCAL_OPEN_WINDOW}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ kind: 'desktop', clientId: 'er_remote_peer' }),
    })
    assert.equal(openWinRes.status, 200)
    const openWinJson = await openWinRes.json()
    assert.equal(openWinJson.ok, true)
    assert.equal(openWinJson.kind, 'desktop')

    // Valid /api/v1/local/tunnel
    const tunApiRes = await fetch(`${base}${API_PATHS.LOCAL_TUNNEL}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'er_remote_peer', remotePort: 5173 }),
    })
    assert.equal(tunApiRes.status, 200)
    const tunApiJson = await tunApiRes.json()
    assert.equal(tunApiJson.ok, true)
    assert.equal(tunApiJson.localPort, 15173)
    assert.equal(tunApiJson.ruleId, 'rule_s2_test')

    // 3. HostAgent error discrimination + 64KB Binary TCP Tunnel echo over /api/v1/tunnel-ws
    agent = new HostAgent({
      appRoot: ROOT,
      onTerminalOutput: () => {},
      onPortData: () => {},
      onPortClosed: () => {},
    })
    const selfLoopErr = await agent.openRemotePortConnection('c_loop', '127.0.0.1', 9446)
    assert.equal(selfLoopErr.ok, false)
    assert.equal(selfLoopErr.code, 'PORT_SELF_LOOP')

    const closedPort = await getUnusedPort()
    const refusedErr = await agent.openRemotePortConnection('c_refused', '127.0.0.1', closedPort)
    assert.equal(refusedErr.ok, false)
    assert.equal(refusedErr.code, 'PORT_REFUSED')

    echoSrv = net.createServer((sock) => sock.pipe(sock))
    await new Promise((resolve, reject) => {
      echoSrv.once('error', reject)
      echoSrv.listen(0, '127.0.0.1', () => resolve())
    })
    const echoPort = echoSrv.address().port
    const localTunnelPort = await getUnusedPort()

    let tunnelReadyResolve
    let tunnelReadyReject
    const tunnelReadyPromise = new Promise((res, rej) => {
      tunnelReadyResolve = res
      tunnelReadyReject = rej
    })

    await agent.startLocalPortListener(
      'rule_echo',
      localTunnelPort,
      async (connId) => {
        try {
          const tunId = `s2_${connId}`
          const openRes = await agent.openRemotePortConnection(connId, '127.0.0.1', echoPort, {
            tunnelWsUrl: `${wsBase}${API_PATHS.TUNNEL_WS}?tunnelId=${tunId}&role=host`,
          })
          assert.equal(openRes.ok, true)
          assert.equal(openRes.mode, 'binary')
          const attachRes = await agent.attachLocalPortBinaryTunnel(
            'rule_echo',
            connId,
            `${wsBase}${API_PATHS.TUNNEL_WS}?tunnelId=${tunId}&role=controller`
          )
          assert.equal(attachRes.ok, true)
          tunnelReadyResolve()
        } catch (err) {
          tunnelReadyReject(err)
        }
      },
      () => {},
      () => {}
    )

    const payload = Buffer.alloc(65536)
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251

    const received = await new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      const sock = net.createConnection({ host: '127.0.0.1', port: localTunnelPort }, async () => {
        try {
          await tunnelReadyPromise
          sock.write(payload)
        } catch (err) {
          sock.destroy()
          reject(err)
        }
      })
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error(`Binary TCP echo timeout (got ${total}/${payload.length} bytes)`))
      }, 6000)
      sock.on('data', (chunk) => {
        chunks.push(chunk)
        total += chunk.length
        if (total >= payload.length) {
          clearTimeout(timer)
          sock.destroy()
          resolve(Buffer.concat(chunks))
        }
      })
      sock.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    assert.equal(Buffer.compare(received, payload), 0, '64KB binary payload must echo bit-for-bit across /api/v1/tunnel-ws')
    console.log('[PASS] 6. Sprint 2 binary TCP tunnel (64KB echo), error codes (PORT_SELF_LOOP/PORT_REFUSED), and 127.0.0.1 local action API')
  } finally {
    try {
      agent?.stopLocalPortListener('rule_echo')
      await agent?.dispose()
    } catch {}
    try {
      echoSrv?.close()
    } catch {}
    try {
      localPeer?.ws?.close()
      remotePeer?.ws?.close()
    } catch {}
    proc.kill()
  }
}

async function testSprint3PlatformProviderAndRustPty(tempHome) {
  // 1. Unified PlatformProvider registry & cross-OS capabilities / keyboard normalization
  const darwin = createPlatformProvider({ appRoot: ROOT, platform: 'darwin' })
  const win32 = createPlatformProvider({ appRoot: ROOT, platform: 'win32' })
  const linux = createPlatformProvider({ appRoot: ROOT, platform: 'linux' })

  const dCap = darwin.capabilities()
  const wCap = win32.capabilities()
  const lCap = linux.capabilities()

  assert.equal(dCap.helperMode, 'darwin-swift')
  assert.equal(dCap.virtualDisplay, true)
  assert.equal(wCap.helperMode, 'windows-powershell-serve')
  assert.equal(win32.getHelperLaunchSpec(ROOT).exists, true)
  assert.equal(win32.getHelperLaunchSpec(ROOT).args.includes('-Serve'), true)
  assert.equal(lCap.helperMode, 'linux-python-runtime')
  assert.equal(linux.getHelperLaunchSpec(ROOT).exists, true)

  // IME / dead-key & non-ASCII unicode input normalization
  assert.equal(darwin.normalizeInputCommand({ type: 'key_event', key: 'Dead', action: 'down' }).type, 'noop')
  assert.equal(
    win32.normalizeInputCommand({ type: 'key_event', key: 'Process', isComposing: true, action: 'down' }).type,
    'noop'
  )
  const zhDown = linux.normalizeInputCommand({ type: 'key_event', key: '中', modifiers: [], action: 'down' })
  assert.equal(zhDown.type, 'text_input')
  assert.equal(zhDown.text, '中')
  assert.equal(linux.normalizeInputCommand({ type: 'key_event', key: '中', modifiers: [], action: 'up' }).type, 'noop')
  assert.equal(
    darwin.normalizeInputCommand({ type: 'key_event', code: 'NumpadEnter', key: 'Enter', action: 'down' }).code,
    'Enter'
  )
  const accel = darwin.normalizeInputCommand({
    type: 'key_event',
    code: 'KeyC',
    key: 'c',
    modifiers: ['meta'],
    action: 'down',
  })
  assert.equal(accel.type, 'key_event')

  // 2. Live Rust PTY Daemon (0600 socket, echo, disconnect/reattach snapshot replay, fallback)
  const rustBin = path.join(ROOT, 'native', 'bin', 'easyremote-terminal-host')
  assert.equal(fs.existsSync(rustBin), true, 'Expected compiled easyremote-terminal-host binary')
  const sockPath = `/tmp/er-s3-${process.pid}-${Date.now()}.sock`
  const daemonProc = spawn(rustBin, ['--daemon', '--socket', sockPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let tm1 = null
  let client2 = null
  try {
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !fs.existsSync(sockPath)) {
      await sleep(50)
    }
    assert.equal(fs.existsSync(sockPath), true, 'Rust PTY daemon should create Unix socket')
    const sockMode = fs.statSync(sockPath).mode & 0o777
    assert.equal(sockMode, 0o600, `Rust PTY socket permissions must be 0600, got ${sockMode.toString(8)}`)

    let outputBuf = ''
    tm1 = new TmuxController({
      rustSocketPath: sockPath,
      onOutput: (_id, text) => {
        outputBuf += text
      },
    })
    const env1 = await tm1.checkEnv()
    assert.equal(env1.hasRustPty, true)
    assert.equal(env1.ptyBackend, 'rust-daemon')

    const opened = await tm1.openSession('s3_term_1', tempHome, 'Sprint3PTY', { cols: 100, rows: 30 })
    assert.equal(opened.ok, true)

    await tm1.writeSession('s3_term_1', 'echo SPRINT3_RUST_PTY_VERIFIED\r')
    const waitOut = Date.now() + 4000
    while (Date.now() < waitOut && !outputBuf.includes('SPRINT3_RUST_PTY_VERIFIED')) {
      await sleep(50)
    }
    assert.equal(outputBuf.includes('SPRINT3_RUST_PTY_VERIFIED'), true)

    // Disconnect client socket without killing PTY, then reattach via fresh RustPtyClient
    tm1.rustClient.disconnect()
    client2 = new RustPtyClient({ socketPath: sockPath })
    const listed = await client2.request({ cmd: 'list' })
    assert.equal(listed.ok, true)
    assert.ok(listed.sessions.some((s) => s.id === 's3_term_1'))

    const reattached = await client2.request({ cmd: 'attach', id: 's3_term_1', replay: true })
    assert.equal(reattached.ok, true)
    const combinedReplay = `${reattached.scrollback || ''}\n${reattached.vtSnapshot || ''}`
    assert.equal(combinedReplay.includes('SPRINT3_RUST_PTY_VERIFIED'), true)

    const killed = await client2.request({ cmd: 'kill', id: 's3_term_1' })
    assert.equal(killed.ok, true)
  } finally {
    try {
      client2?.disconnect()
      tm1?.rustClient?.disconnect()
      daemonProc.kill()
      if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath)
    } catch {}
  }

  // Graceful fallback when Rust PTY is disabled
  const tmFallback = new TmuxController({ disableRustPty: true })
  const envFallback = await tmFallback.checkEnv()
  assert.equal(envFallback.hasRustPty, false)
  assert.notEqual(envFallback.ptyBackend, 'rust-daemon')

  console.log('[PASS] 7. Sprint 3 unified PlatformProvider & live Rust PTY daemon (0600 socket, reattach snapshot, fallback)')
}

async function testTrue4kMediaPipelineContracts() {
  // 1. Live EasyRemoteMediaEngine --probe
  const mediaBin = path.join(ROOT, 'native', 'bin', 'easyremote-media-engine')
  assert.equal(fs.existsSync(mediaBin), true, 'Expected compiled easyremote-media-engine binary')
  const probeRaw = execFileSync(mediaBin, ['--probe'], { encoding: 'utf8' })
  const probeJson = JSON.parse(probeRaw.trim())
  assert.equal(probeJson.ok, true)
  assert.equal(probeJson.engine, 'ScreenCaptureKit+VideoToolbox')
  assert.ok(Array.isArray(probeJson.codecs) && probeJson.codecs.includes('hevc_444'))
  assert.ok(probeJson.codecs.includes('hevc_hdr10'))

  // 2. Physical pixel 4K capture, codec priority, Studio VideoToolbox, WebGL2 CAS
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'), 'utf8')
  assert.match(ipcSrc, /pixelWidth\s*:/)
  assert.match(ipcSrc, /pixelHeight\s*:/)

  const rtcSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'webrtcSession.ts'), 'utf8')
  const h265Idx = rtcSrc.indexOf("'video/H265'")
  const h264Idx = rtcSrc.indexOf("'video/H264'")
  const av1Idx = rtcSrc.indexOf("'video/AV1'")
  assert.ok(h265Idx !== -1 && h264Idx !== -1 && av1Idx !== -1, 'Expected H265/H264/AV1 codec preferences')
  assert.ok(h265Idx < h264Idx && h264Idx < av1Idx, 'Hardware H265/H264 must rank before software AV1')
  const iceFilterSrc = fs.readFileSync(path.join(ROOT, 'shared', 'iceCandidateFilter.mjs'), 'utf8')
  assert.match(iceFilterSrc, /10\\\.\\d\+/)
  assert.match(rtcSrc, /pendingRemoteIce/)
  assert.match(rtcSrc, /!line\.includes\('apt='\)/)
  assert.match(rtcSrc, /3840/)
  assert.match(rtcSrc, /50000/)

  const swiftSrc = fs.readFileSync(path.join(ROOT, 'native', 'macos', 'EasyRemoteMediaEngine.swift'), 'utf8')
  assert.match(swiftSrc, /kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality.*kCFBooleanTrue/)
  assert.match(swiftSrc, /captureResolution\s*=\s*\.best/)
  assert.match(swiftSrc, /videoStillRefineItem/)

  const casSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'webglVideoRenderer.ts'), 'utf8')
  assert.match(casSrc, /uSharpness/)
  assert.match(casSrc, /AMD CAS/)
  assert.match(casSrc, /display-p3/)

  // 2b. Default follow-host resolution & UU-style 3-tier quality parity
  assert.match(rtcSrc, /followHost\?:\s*boolean/)
  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appCtxSrc, /resolutionMode:\s*'controlled'/)
  assert.equal(/resolutionMode:\s*'controller'/.test(appCtxSrc), false, 'Session initializers must default to controlled, not controller')
  const ctrlBarSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'FloatingControlBar.tsx'), 'utf8')
  assert.match(ctrlBarSrc, /'流畅'/)
  assert.match(ctrlBarSrc, /'高清'/)
  assert.match(ctrlBarSrc, /'原画'/)
  assert.match(ctrlBarSrc, /跟随被控端/)
  assert.match(ctrlBarSrc, /followHost:\s*true/)

  // 2c. Brand logo relative paths, macOS TCC 1-click registration & performance/anti-flicker guards
  const brandSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'common', 'BrandIcons.tsx'), 'utf8')
  const indexHtmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  assert.match(brandSrc, /\.\/brand\/polaris-icon\.png/)
  assert.equal(/['"]\/brand\//.test(brandSrc), false, 'BrandIcons must use relative ./brand/ paths for file:// bundle')
  assert.match(indexHtmlSrc, /\.\/brand\/polaris-icon\.png/)

  const addonSrc = fs.readFileSync(path.join(ROOT, 'native', 'macos', 'easyremote_input_addon.mm'), 'utf8')
  assert.match(addonSrc, /CGRequestScreenCaptureAccess/)
  assert.match(addonSrc, /IOHIDRequestAccess/)

  assert.match(casSrc, /preserveDrawingBuffer:\s*false/)
  assert.match(rtcSrc, /setHostVideoPaused\s*\(/)
  assert.match(appCtxSrc, /setWindowContentProtection/)

  // 2d. macOS deployment target (minos <= 13.0) & main-remote crash fallback to WebRTC
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.match(rootPkg.scripts['build:native'], /-mmacosx-version-min=13\.0/)
  assert.match(rootPkg.scripts['build:native'], /apple-macos13\.0/)
  const packMacSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'pack-mac-app.sh'), 'utf8')
  assert.match(packMacSrc, /LC_BUILD_VERSION/)
  assert.match(packMacSrc, /minos/)
  assert.match(
    appCtxSrc,
    /pkt\.streamId === 'main-remote'[\s\S]*?activeHostNativeStreamIdRef\.current = null[\s\S]*?hostRtc\.setHostVideoPaused\(false\)/
  )

  // 3. Bit-for-bit verification of 6-byte tunnel-ws header & 12-byte 0xE5 0x52 60KB fragment reassembly
  const payload = crypto.randomBytes(400 * 1024)
  const seq = 42
  const packetType = 1
  const codecId = 2
  const timestampMs = 123456789
  const { splitWebRtcBinaryFragments, WebRtcBinaryMediaReassembler } = await loadNativeMediaTransport()
  const frags = splitWebRtcBinaryFragments(packetType, codecId, timestampMs, payload, seq)
  // Reassemble in reverse order to prove out-of-order resilience
  const reader = new WebRtcBinaryMediaReassembler()
  let assembled
  for (const frag of frags.reverse()) {
    assert.equal(frag[0], 0xe5)
    assert.equal(frag[1], 0x52)
    assembled = reader.push(frag)
  }
  assert.equal(assembled.timestampMs, timestampMs)
  assert.equal(Buffer.compare(assembled.bytes, payload), 0, '400KB 12-byte binary fragmentation must reassemble bit-for-bit')

  // 6-byte tunnel-ws header check
  const tunnelHdr = Buffer.allocUnsafe(6)
  tunnelHdr[0] = packetType
  tunnelHdr[1] = codecId
  tunnelHdr.writeUInt32BE(timestampMs >>> 0, 2)
  const packed = Buffer.concat([tunnelHdr, payload])
  assert.equal(packed[0], packetType)
  assert.equal(packed[1], codecId)
  assert.equal(packed.readUInt32BE(2), timestampMs)
  assert.equal(Buffer.compare(packed.subarray(6), payload), 0)

  console.log('[PASS] 8. True 4K pipeline contracts (VideoToolbox --probe, Retina 4K capture, HEVC priority, WebGL2 CAS, binary 400KB framing)')
}

async function loadNativeMediaTransport() {
  const ts = require('typescript')
  const source = fs.readFileSync(path.join(ROOT, 'src/services/nativeMediaTransport.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  const fecUrl = pathToFileURL(path.join(ROOT, 'shared/fecCodec.mjs')).href
  const resolvedText = outputText.replace(/['"]\.\.\/\.\.\/shared\/fecCodec\.mjs['"]/g, JSON.stringify(fecUrl))
  return import(`data:text/javascript;base64,${Buffer.from(resolvedText).toString('base64')}`)
}

async function testUnreliableNativeVideo() {
  const { splitWebRtcBinaryFragments, WebRtcBinaryMediaReassembler } = await loadNativeMediaTransport()
  let requests = 0
  const reader = new WebRtcBinaryMediaReassembler({ onVideoLoss: () => requests++ })
  const frame = (type, seq, size = 1) => splitWebRtcBinaryFragments(type, 1, seq, Buffer.alloc(size), seq)
  assert.ok(reader.push(frame(1, 65534)[0]))
  const partial = frame(2, 65535, 65536)
  assert.equal(reader.push(partial[1]), null)
  assert.equal(reader.push(partial[1]), null) // duplicate
  assert.equal(reader.push(frame(2, 0)[0]), null) // new sequence across wrap, missing reference
  assert.equal(requests, 1)
  assert.equal(reader.push(partial[0]), null) // late fragment cannot resurrect the delta
  assert.ok(reader.push(frame(1, 1)[0]))
  assert.ok(reader.push(frame(2, 2)[0]))
  assert.equal(reader.push(frame(2, 4)[0]), null) // whole frame lost
  assert.equal(requests, 2)
  const recovery = frame(1, 5, 65536)
  assert.equal(reader.push(recovery[1]), null)
  await sleep(150)
  assert.equal(requests, 3) // expiry also fires on a static desktop
  assert.equal(reader.push(recovery[0]), null)
  assert.ok(reader.push(frame(1, 6)[0]))
  assert.equal(reader.push(frame(1, 6)[0]), null)
  reader.clear()
  assert.ok(reader.push(frame(1, 0)[0]))
}

async function testSprint25StabilityAndWeakNet() {
  const { BWE_LADDER_MBPS, createSoftBweState, computeSoftBweStep } = await import(
    '../shared/softBwe.mjs'
  )
  assert.deepEqual([...BWE_LADDER_MBPS], [1.5, 3, 6, 12, 25])

  // AIMD Soft-BWE down-step ladder (loss > 3% or RTT > 140ms) with 2s cooldown
  let bwe = createSoftBweState(25, 25)
  assert.equal(bwe.currentMbps, 25)
  let step = computeSoftBweStep(bwe, { deltaLossRate: 0.05, rttMs: 40, jitterMs: 5 })
  assert.equal(step.changed, true)
  assert.equal(step.direction, 'down')
  assert.equal(step.targetMbps, 12)
  bwe = step.state

  // Cooldown prevents cascading 4 steps in 2 consecutive seconds
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.05, rttMs: 40, jitterMs: 5 })
  assert.equal(step.changed, false)
  assert.equal(step.reason, 'cooldown')
  bwe = step.state
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.05, rttMs: 40, jitterMs: 5 })
  assert.equal(step.changed, false)
  bwe = step.state

  // After 2 cooldown ticks, RTT > 140ms triggers next down-step 12 -> 6
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.0, rttMs: 180, jitterMs: 10 })
  assert.equal(step.changed, true)
  assert.equal(step.targetMbps, 6)
  bwe = step.state

  // Step down 6 -> 3 -> 1.5 and floor hold
  bwe = { ...bwe, cooldownTicks: 0 }
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.04, rttMs: 40, jitterMs: 5 })
  assert.equal(step.targetMbps, 3)
  bwe = { ...step.state, cooldownTicks: 0 }
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.04, rttMs: 40, jitterMs: 5 })
  assert.equal(step.targetMbps, 1.5)
  bwe = { ...step.state, cooldownTicks: 0 }
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.04, rttMs: 40, jitterMs: 5 })
  assert.equal(step.changed, false)
  assert.equal(step.direction, 'floor')
  assert.equal(step.targetMbps, 1.5)

  // Step up only after 10 consecutive clean ticks (loss < 0.5%, rtt <= 100, jitter < 25)
  bwe = createSoftBweState(16, 1.5)
  for (let i = 0; i < 9; i += 1) {
    step = computeSoftBweStep(bwe, { deltaLossRate: 0.001, rttMs: 45, jitterMs: 6 })
    assert.equal(step.changed, false)
    bwe = step.state
  }
  step = computeSoftBweStep(bwe, { deltaLossRate: 0.001, rttMs: 45, jitterMs: 6 })
  assert.equal(step.changed, true)
  assert.equal(step.direction, 'up')
  assert.equal(step.targetMbps, 3)

  // SignalingClient 2.5.1 watchdog + backoff + online reconnect
  const sigSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'signalingClient.ts'), 'utf8')
  assert.match(sigSrc, /PING_INTERVAL_MS\s*=\s*5000/)
  assert.match(sigSrc, /PONG_TIMEOUT_MS\s*=\s*12000/)
  assert.match(sigSrc, /\[500,\s*1000,\s*2000,\s*4000,\s*8000,\s*15000\]/)
  assert.match(sigSrc, /addEventListener\('online'/)

  // WebRTCSessionManager 2.5.1 - 2.5.4 contracts
  const rtcSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'webrtcSession.ts'), 'utf8')
  assert.match(rtcSrc, /MOUSE_MOVE:\s*'MOUSE_MOVE_CHANNEL'/)
  assert.match(rtcSrc, /ordered:\s*false,\s*maxRetransmits:\s*0/)
  assert.match(rtcSrc, /bufferedAmount\s*>\s*65_536/)
  assert.match(rtcSrc, /restartIce/)
  assert.match(rtcSrc, /iceRestart:\s*true/)
  assert.match(rtcSrc, /ICE_CREDS_TTL_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/)
  assert.match(rtcSrc, /prefetchIceCredentials\s*\(/)
  assert.match(rtcSrc, /image\/webp/)

  assert.match(rtcSrc, /createDataChannel\(MEDIA_VIDEO_CHANNEL, \{ ordered: false, maxRetransmits: 0 \}\)/)
  assert.match(rtcSrc, /createDataChannel\(STREAMER_CHANNELS\.CONTROL, \{ ordered: true \}\)/)
  assert.match(rtcSrc, /isVideo && media\?\.readyState === 'open'\s*\? media/)
  assert.match(rtcSrc, /baseBackpressureBytes\s*=\s*256\s*\*\s*1024/)
  assert.match(rtcSrc, /lastKeyframeSentAt/)
  assert.match(rtcSrc, /videoDropWaitingKeyframe/)
  assert.match(rtcSrc, /receiver\.playoutDelayHint = 0/)
  assert.match(rtcSrc, /receiver\.jitterBufferTarget = 0/)
  await testUnreliableNativeVideo()

  // AppContext parallel warmup + tray sync + Soft-BWE wiring
  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appCtxSrc, /if \(!highSpeedTransit && activeRtc\?\.getTransportPath\(\) !== 'relay-tcp'\) return null[\s\S]*?transport\.connect\(/)
  assert.match(appCtxSrc, /openDirectMediaTransport\(msg\.sessionId, sessNow\.highSpeedTransit\)/)
  assert.match(appCtxSrc, /hostRtc\.sendBinaryMediaFrame\(/)
  assert.match(appCtxSrc, /hostRtcRef\.current\?\.preacquireDisplayStream\(\)/)
  assert.match(appCtxSrc, /deliverNativePacket\(pkt, 'rtc', sessionId\)/)
  assert.match(appCtxSrc, /setSoftBweConfig/)
  assert.match(appCtxSrc, /updateTrayStatus/)

  // Electron Tray & crash recovery + Coturn TLS 5349 reservation
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8')
  assert.match(mainSrc, /updateTrayStatus/)
  assert.match(mainSrc, /render-process-gone/)
  assert.match(mainSrc, /关闭时隐藏到托盘/)
  assert.equal(IPC_CHANNELS.UPDATE_TRAY_STATUS, 'native:updateTrayStatus')

  const composeSrc = fs.readFileSync(
    path.join(ROOT, 'deploy', 'aliyun-ecs', 'docker-compose.nginx.yml'),
    'utf8'
  )
  assert.match(composeSrc, /--tls-listening-port=5349/)

  // Toolbar er-no-drag protection & PointerLock/Mouse parity contracts
  const titleBarSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'layout', 'TitleBar.tsx'), 'utf8')
  const overlaySrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'RemoteSessionOverlay.tsx'), 'utf8')
  const fcbSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'FloatingControlBar.tsx'), 'utf8')
  const vpSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'LiveVideoViewport.tsx'), 'utf8')
  const addonSrc = fs.readFileSync(path.join(ROOT, 'native', 'macos', 'easyremote_input_addon.mm'), 'utf8')
  assert.match(titleBarSrc, /overlayActive\s*\?\s*'er-no-drag'\s*:\s*'er-drag-region'/)
  assert.match(overlaySrc, /er-no-drag fixed z-40/)
  assert.match(fcbSrc, /er-no-drag pointer-events-auto fixed left-1\/2 z-50/)
  assert.match(fcbSrc, /e\.stopPropagation\(\)/)
  assert.match(fcbSrc, /data-toolbar-layout="compact"/)
  assert.match(fcbSrc, /openPopover === 'tools'/)
  assert.match(fcbSrc, /displayTab/)
  assert.match(vpSrc, /now - lastMoveTsRef\.current >= 3\)/)
  assert.match(vpSrc, /relResidualRef/)
  assert.match(vpSrc, /updateSession\(\{\s*gameMouseMode:\s*false\s*\}\)/)
  assert.match(vpSrc, /data-virtual-mouse-pad="true"/)
  assert.match(vpSrc, /virtualBtnTouchIdsRef/)
  assert.match(vpSrc, /pressVirtualMouseButton/)
  assert.match(vpSrc, /releaseVirtualMouseButton/)
  assert.match(vpSrc, /showVirtualMouseButtons/)
  assert.match(vpSrc, /触控模式/)
  assert.match(vpSrc, /虚拟鼠标/)
  assert.match(fcbSrc, /触控模式/)
  assert.match(fcbSrc, /虚拟鼠标模式/)
  assert.match(addonSrc, /releaseAllMouseButtonsNative/)
  assert.match(addonSrc, /bounds\.size\.width\s*-\s*1\.0/)

  // UU-parity performance & low-power optimization contracts
  assert.match(sigSrc, /LOW_POWER_PING_INTERVAL_MS\s*=\s*20000/)
  assert.match(sigSrc, /setLowPowerMode\s*\(/)
  assert.match(mainSrc, /setBackgroundThrottling/)
  assert.match(mainSrc, /APP_POWER_STATE/)
  const hostAgentSrc = fs.readFileSync(path.join(ROOT, 'electron', 'hostAgent.cjs'), 'utf8')
  assert.match(hostAgentSrc, /packetType === 2 && \(bufAmt > 128 \* 1024/)
  assert.match(hostAgentSrc, /bufferedAmount < 32 \* 1024/)
  assert.match(hostAgentSrc, /ensureCoreSubsystems/)
  assert.match(hostAgentSrc, /captureScreenshotNative/)
  assert.match(rtcSrc, /replaceTrack\(null\)/)
  assert.doesNotMatch(titleBarSrc, /animate-pulse-ring/)
  const swiftEngineSrc = fs.readFileSync(path.join(ROOT, 'native', 'macos', 'EasyRemoteMediaEngine.swift'), 'utf8')
  assert.match(swiftEngineSrc, /kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange/)
  assert.match(swiftEngineSrc, /case "--screenshot":/)
  assert.match(swiftEngineSrc, /screensDidSleepNotification/)
  assert.match(swiftEngineSrc, /isFloatAudioSilent/)
  assert.match(swiftEngineSrc, /var showsCursor:\s*Bool\s*=\s*false/)
  assert.match(swiftEngineSrc, /case "--shows-cursor":/)
  assert.match(swiftEngineSrc, /cfg\.showsCursor\s*=\s*opts\.showsCursor/)
  assert.match(hostAgentSrc, /'--shows-cursor'/)
  assert.match(appCtxSrc, /function shouldCaptureHostCursor/)
  assert.match(appCtxSrc, /SimpleAction\.setHostCursorCapture/)
  assert.match(appCtxSrc, /cursorPollTimerRef\.current = window\.setInterval[\s\S]*?\}, 60\)/)
  assert.match(rtcSrc, /cursor:\s*'never'/)
  assert.match(rtcSrc, /loopbackSenderPc\?\.close|if\s*\(this\.loopbackSenderPc\)/)
  assert.match(appCtxSrc, /const isSelfDeviceTarget = useCallback/)
  assert.match(appCtxSrc, /if\s*\(activeSession\?\.isLoopback\)\s*\{\s*return\s*\}/)
  const ssCtrlSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'useSecondScreenController.ts'), 'utf8')
  assert.match(ssCtrlSrc, /showsCursor:\s*true/)

  // UU-parity mobile resolution negotiation, adaptive viewport & touch gesture contracts
  assert.equal(isMobileViewport(390, 844), true)
  assert.equal(isMobileViewport(1440, 900), false)
  const portraitSpec = computeMobileControllerDisplaySpec({
    cssWidth: 390,
    cssHeight: 844,
    dpr: 3,
    coarsePointer: true,
  })
  assert.equal(portraitSpec.isMobile, true)
  assert.equal(portraitSpec.orientation, 'portrait')
  assert.equal(portraitSpec.logicalWidth, 540)
  assert.equal(portraitSpec.logicalHeight % 2, 0)
  assert.ok(Math.abs(portraitSpec.logicalHeight / portraitSpec.logicalWidth - 844 / 390) < 0.02)

  const landscapeSpec = computeMobileControllerDisplaySpec({
    cssWidth: 844,
    cssHeight: 390,
    dpr: 3,
    coarsePointer: true,
  })
  assert.equal(landscapeSpec.isMobile, true)
  assert.equal(landscapeSpec.orientation, 'landscape')
  assert.equal(landscapeSpec.logicalHeight, 540)
  assert.equal(landscapeSpec.logicalWidth % 2, 0)
  assert.ok(Math.abs(landscapeSpec.logicalWidth / landscapeSpec.logicalHeight - 844 / 390) < 0.02)

  const best16by9 = pickClosestDisplayMode(
    [
      { width: 1280, height: 1024, hz: 60 },
      { width: 2560, height: 1440, hz: 60 },
    ],
    960,
    540
  )
  assert.deepEqual({ width: best16by9?.width, height: best16by9?.height }, { width: 2560, height: 1440 })

  assert.match(appCtxSrc, /windowMode:\s*'adaptive'/)
  assert.doesNotMatch(appCtxSrc, /windowMode:\s*'fill'/)
  const indexHtmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  assert.match(indexHtmlSrc, /viewport-fit=cover/)
  assert.match(vpSrc, /touch-none/)
  assert.match(vpSrc, /onTouchStart/)
  assert.match(vpSrc, /onTouchMove/)
  assert.match(vpSrc, /onTouchEnd/)

  // Disconnect teardown, atomic takeover, privacy hardening & mobile virtual mouse contracts
  const serverIndexSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.mjs'), 'utf8')
  assert.match(serverIndexSrc, /reason:\s*'peer_disconnect'/)
  assert.match(serverIndexSrc, /isRoomDisplaced/)
  assert.match(rtcSrc, /onHostPeerDisconnected/)
  assert.match(rtcSrc, /markKickedOut/)
  assert.match(rtcSrc, /hostDisconnectTimer/)
  assert.match(appCtxSrc, /teardownHostSession/)
  assert.match(appCtxSrc, /activeHostSessionIdRef/)
  assert.match(appCtxSrc, /SimpleAction\.setAutoLock/)
  assert.match(appCtxSrc, /privacy:dismissed/)
  assert.match(appCtxSrc, /release_all_mouse/)
  assert.match(swiftEngineSrc, /PolarisPrivacyCurtain/)
  assert.match(mainSrc, /PolarisPrivacyCurtain/)
  assert.match(mainSrc, /privacyLevelGuardTimer/)
  assert.match(mainSrc, /display-metrics-changed/)
  assert.match(vpSrc, /touchInputMode/)
  assert.match(vpSrc, /virtualCursorPosRef/)
  assert.match(vpSrc, /dragLockActive/)
  assert.match(vpSrc, /虚拟鼠标/)
  assert.match(fcbSrc, /touchInputMode/)
  assert.match(fcbSrc, /touchPointerSpeed/)

  // Phase 1 Surpass-UU contracts: 12s seamless reconnect, dual-RTC, 4:1 ADPCM, cursor visibility, mobile WebCodecs/Pro UX & takeover confirm
  assert.match(serverIndexSrc, /SESSION_PEER_RECONNECTING/)
  assert.match(serverIndexSrc, /SESSION_RESUME/)
  assert.match(serverIndexSrc, /peerReconnectGraceTimers/)
  assert.match(serverIndexSrc, /timer\.unref\?\.\(\)/)
  assert.match(swiftEngineSrc, /encodeStereoImaAdpcm/)
  assert.match(swiftEngineSrc, /codecId:\s*7/)
  const decoderSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'nativeMediaDecoder.ts'), 'utf8')
  assert.match(decoderSrc, /detectPreferredNativeCodec/)
  assert.match(decoderSrc, /feedImaAdpcmBytes/)
  assert.match(decoderSrc, /unlock\s*\(/)
  assert.match(addonSrc, /CGCursorIsVisible/)
  assert.match(appCtxSrc, /hostRtcRef/)
  assert.match(appCtxSrc, /reconnectOverlay/)
  assert.match(appCtxSrc, /detectPreferredNativeCodec/)
  assert.match(appCtxSrc, /session:peer_reconnecting/)
  assert.match(appCtxSrc, /session:resume/)
  assert.match(vpSrc, /stickyMods/)
  assert.match(vpSrc, /triggerHaptic/)
  assert.match(vpSrc, /reconnectOverlay/)
  assert.match(vpSrc, /orientReconfigTimerRef/)
  const devListSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'devices', 'DeviceListView.tsx'), 'utf8')
  const devDetailSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'devices', 'DeviceDetailPanel.tsx'), 'utf8')
  assert.match(devListSrc, /仅观看模式/)
  assert.match(devListSrc, /max-w-\[calc\(100vw-24px\)\]/)
  assert.match(devDetailSrc, /仅观看模式/)
  assert.match(devDetailSrc, /max-w-\[calc\(100vw-24px\)\]/)

  console.log('[PASS] 9. Sprint 2.5 contracts (ICE restart, pong timeout, MOUSE_MOVE_CHANNEL, AIMD Soft-BWE, ICE prefetch, WebP relay, Tray watchdog, toolbar mouse parity, UU perf, mobile resolution & Phase 1 Surpass-UU parity)')
}

async function testPhase2MultiSessionPwaAndTransfer() {
  // 1. ControllerSessionPool unit tests (concurrent tabs, switching, LRU eviction, close promotion)
  const evictedIds = []
  const pool = new ControllerSessionPool({
    maxSessions: 2,
    onEvict: (slot) => evictedIds.push(slot.sessionId),
  })
  pool.open({ sessionId: 's1', deviceId: 'd1', session: { sessionId: 's1', deviceId: 'd1', deviceName: 'Mac 1' }, runtime: { id: 1 } })
  pool.get('s1').lastActiveAt = 100
  pool.open({ sessionId: 's2', deviceId: 'd2', session: { sessionId: 's2', deviceId: 'd2', deviceName: 'Mac 2' }, runtime: { id: 2 } })
  pool.get('s2').lastActiveAt = 200
  assert.equal(pool.size, 2)
  assert.equal(pool.getActive()?.sessionId, 's2')
  // Touch s1 so s2 becomes LRU, then open s3 -> s2 should be evicted
  assert.equal(pool.switchTo('s1')?.sessionId, 's1')
  pool.get('s1').lastActiveAt = 300
  const { evicted } = pool.open({ sessionId: 's3', deviceId: 'd3', session: { sessionId: 's3', deviceId: 'd3', deviceName: 'Mac 3' }, runtime: { id: 3 } })
  assert.equal(evicted.length, 1)
  assert.equal(evicted[0].sessionId, 's2')
  assert.deepEqual(evictedIds, ['s2'])
  assert.equal(pool.switchByDevice('d1')?.sessionId, 's1')
  pool.updateSession('s1', { privacyMode: 'brand' })
  assert.equal(pool.get('s1')?.session.privacyMode, 'brand')
  const { closed, nextActive } = pool.close('s1')
  assert.equal(closed?.sessionId, 's1')
  assert.equal(nextActive?.sessionId, 's3')

  // 2. Resumable transfer helpers & retry logic
  const range0 = computeTransferChunkRange(1000, 400, 0)
  const range2 = computeTransferChunkRange(1000, 400, 2)
  assert.equal(range0.totalChunks, 3)
  assert.deepEqual({ offset: range2.offset, length: range2.length }, { offset: 800, length: 200 })

  let cp = createTransferCheckpoint({ transferId: 'tx1', fileName: 'demo.zip', fileSize: 1000, chunkSize: 400 })
  cp = advanceTransferCheckpoint(cp, 0, 400)
  cp = advanceTransferCheckpoint(cp, 1, 400)
  assert.equal(cp.ackedChunkIndex, 1)
  assert.equal(cp.bytesAcked, 800)

  assert.equal(computeChunkRetryDelayMs(1, 100, 1000), 100)
  assert.equal(computeChunkRetryDelayMs(3, 100, 1000), 400)
  assert.equal(shouldRetryChunk(1, 'RPC timeout'), true)
  assert.equal(shouldRetryChunk(1, 'Transfer cancelled by user'), false)
  assert.equal(shouldRetryChunk(5, 'network reset', 4), false)

  let attempts = 0
  const retryResult = await executeChunkWithRetry(
    async () => {
      attempts += 1
      if (attempts < 3) throw new Error('Transient socket reset')
      return 'ok-chunk'
    },
    { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 20 }
  )
  assert.equal(retryResult, 'ok-chunk')
  assert.equal(attempts, 3)

  // 3. Static contracts for Phase 2 PWA, Wake Lock, External Mouse, Capacitor & Multi-Tab UI
  const manifestRaw = fs.readFileSync(path.join(ROOT, 'public', 'manifest.webmanifest'), 'utf8')
  const manifest = JSON.parse(manifestRaw)
  assert.equal(manifest.display, 'standalone')
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  assert.match(indexHtml, /manifest\.webmanifest/)
  assert.match(indexHtml, /apple-touch-icon/)

  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appCtxSrc, /ControllerSessionPool/)
  assert.match(appCtxSrc, /switchActiveSession/)
  assert.match(appCtxSrc, /openSessions/)

  const overlaySrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'RemoteSessionOverlay.tsx'), 'utf8')
  assert.match(overlaySrc, /openSessions/)
  assert.match(overlaySrc, /switchActiveSession/)

  const vpSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'LiveVideoViewport.tsx'), 'utf8')
  assert.match(vpSrc, /wakeLock/)
  assert.match(vpSrc, /externalMouseActive/)

  const transferSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'tools', 'FileTransferModal.tsx'), 'utf8')
  assert.match(transferSrc, /executeChunkWithRetry/)
  assert.match(transferSrc, /advanceTransferCheckpoint/)

  assert.equal(fs.existsSync(path.join(ROOT, 'capacitor.config.ts')), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'build-mobile.mjs')), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'mobile', 'README.md')), true)

  console.log('[PASS] 10. Phase 2 multi-session pool, PWA/WakeLock/Capacitor mobile wrapper & resumable transfer retries')
}

async function testPhase3DaemonWindowsFecAndRelayScheduler(tempHome) {
  // 1. macOS Pre-login LaunchDaemon & Lockscreen Continuity
  const plist = buildLaunchDaemonPlist({
    nodeBin: '/usr/local/bin/node',
    appRoot: '/Applications/Polaris.app/Contents/Resources/app',
    logDir: '/var/log/polaris-remote',
  })
  assert.match(plist, new RegExp(DAEMON_LABEL.replace(/\./g, '\\.')))
  assert.match(plist, /<string>LoginWindow<\/string>/)
  assert.match(plist, /<string>Aqua<\/string>/)
  assert.match(plist, /<key>KeepAlive<\/key>/)
  assert.match(plist, /<key>RunAtLoad<\/key>/)
  assert.equal(DAEMON_PLIST_PATH, '/Library/LaunchDaemons/com.polaris.remote.daemon.plist')

  const printParsed = parseLaunchctlStatus('state = running\npid = 4321\nlast exit code = 0\n')
  assert.equal(printParsed.installed, true)
  assert.equal(printParsed.running, true)
  assert.equal(printParsed.pid, 4321)
  assert.equal(printParsed.lastExitCode, 0)

  const listParsed = parseLaunchctlStatus(`1288\t0\t${DAEMON_LABEL}\n`)
  assert.equal(listParsed.installed, true)
  assert.equal(listParsed.running, true)
  assert.equal(listParsed.pid, 1288)

  const lockActive = computeLockscreenContinuityAction({
    event: 'lock-screen',
    hasActiveHostSession: true,
    daemonInstalled: true,
  })
  assert.equal(lockActive.keepHostAlive, true)
  assert.equal(lockActive.pauseBackgroundThrottling, true)
  assert.equal(lockActive.requestKeyframeOnUnlock, true)
  assert.equal(lockActive.reason, 'prelogin_daemon_continuity')

  const unlockActive = computeLockscreenContinuityAction({
    event: 'unlock-screen',
    hasActiveHostSession: true,
  })
  assert.equal(unlockActive.requestKeyframeOnUnlock, true)

  const mainCjs = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8')
  assert.match(mainCjs, /unattendedContinuity/)
  assert.match(mainCjs, /requestNativeKeyframe/)
  const regIpcCjs = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'), 'utf8')
  assert.match(regIpcCjs, /GET_DAEMON_STATUS/)
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'install-macos-daemon.mjs')), true)

  // 2. Windows Native DXGI + MediaFoundation + SendInput engine & fallback detection
  const winEngineSrc = fs.readFileSync(path.join(ROOT, 'native', 'windows', 'EasyRemoteWinEngine.cpp'), 'utf8')
  assert.match(winEngineSrc, /DuplicateOutput/)
  assert.match(winEngineSrc, /MFStartup/)
  assert.match(winEngineSrc, /MFVideoFormat_HEVC/)
  const winInputSrc = fs.readFileSync(path.join(ROOT, 'native', 'windows', 'EasyRemoteWinInput.cpp'), 'utf8')
  assert.match(winInputSrc, /SendInput/)
  assert.match(winInputSrc, /OpenInputDesktop/)
  assert.match(winInputSrc, /GetCursorInfo/)
  assert.equal(fs.existsSync(path.join(ROOT, 'native', 'windows', 'CMakeLists.txt')), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'build-windows-native.mjs')), true)

  const winProviderDefault = createPlatformProvider({ appRoot: ROOT, platform: 'win32' })
  assert.equal(winProviderDefault.capabilities().displayServer, 'win32-dxgi-mf-sendinput')
  assert.equal(winProviderDefault.getMediaEngineSpec(ROOT).engine, 'dxgi-mediafoundation-hw')

  const mockWinRoot = path.join(tempHome, 'mock-win-app')
  fs.mkdirSync(path.join(mockWinRoot, 'native', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(mockWinRoot, 'native', 'bin', 'easyremote-win-engine.exe'), 'PE')
  fs.writeFileSync(path.join(mockWinRoot, 'native', 'bin', 'easyremote-win-input.exe'), 'PE')
  const winProviderNative = createPlatformProvider({ appRoot: mockWinRoot, platform: 'win32' })
  const winCaps = winProviderNative.capabilities()
  assert.equal(winCaps.mediaEngine, true)
  assert.equal(winCaps.nativeInputHelper, true)
  assert.equal(winCaps.helperMode, 'windows-native-sendinput')
  assert.equal(winProviderNative.getHelperLaunchSpec(mockWinRoot).mode, 'windows-native-sendinput')
  assert.equal(winProviderNative.getMediaEngineSpec(mockWinRoot).available, true)

  // 3. Striped Block FEC recovery (arbitrary uneven shard sizes + contiguous 2-shard loss recovery)
  assert.equal(computeFecParityCount(4, 0), 0)
  assert.equal(computeFecParityCount(4, 0.03), 1)
  assert.ok(computeFecParityCount(4, 0.1) >= 2)

  const shards = [
    Uint8Array.from({ length: 1024 }, (_, i) => (i * 7 + 1) & 0xff),
    Uint8Array.from({ length: 1024 }, (_, i) => (i * 13 + 3) & 0xff),
    Uint8Array.from({ length: 1024 }, (_, i) => (i * 17 + 5) & 0xff),
    Uint8Array.from({ length: 317 }, (_, i) => (i * 23 + 9) & 0xff),
  ]
  const parityBytes = encodeFecParityShards(shards, {
    parityCount: 2,
    seq: 88,
    packetType: 1,
    codecId: 2,
    timestampMs: 123456,
  })
  assert.equal(parityBytes.length, 2)
  assert.equal(parityBytes[0][0], FEC_MAGIC_0)
  assert.equal(parityBytes[0][1], FEC_MAGIC_1)
  assert.ok(parityBytes[0].byteLength >= FEC_HEADER_BYTES + 1024)

  const unpackedParities = parityBytes.map(unpackFecPacket)
  assert.equal(unpackedParities[0].seq, 88)
  // Drop shard 0 (stripe 0) AND shard 1 (stripe 1) concurrently
  const damaged = [null, null, shards[2], shards[3]]
  const recovered = decodeFecBlock(damaged, unpackedParities)
  assert.equal(recovered.complete, true)
  assert.equal(recovered.recoveredCount, 2)
  assert.deepEqual(Array.from(recovered.dataShards[0]), Array.from(shards[0]))
  assert.deepEqual(Array.from(recovered.dataShards[1]), Array.from(shards[1]))

  const transportTs = fs.readFileSync(path.join(ROOT, 'src', 'services', 'nativeMediaTransport.ts'), 'utf8')
  assert.match(transportTs, /splitWebRtcBinaryFragmentsWithFec/)
  assert.match(transportTs, /FEC_MAGIC_1/)
  const webrtcTs = fs.readFileSync(path.join(ROOT, 'src', 'services', 'webrtcSession.ts'), 'utf8')
  assert.match(webrtcTs, /setFecLossRate/)
  assert.match(webrtcTs, /splitWebRtcBinaryFragmentsWithFec/)

  // 4. Multi-Region Relay Scheduler, Anti-Flap Hysteresis & Circuit Breaker
  const quicSg = scoreRelayNode({ id: 'sg-quic', region: 'SG', protocol: 'quic', rttMs: 28, lossRate: 0 }, { preferredRegion: 'SG' })
  const tcpUs = scoreRelayNode({ id: 'us-tcp', region: 'US', protocol: 'tcp', rttMs: 140, lossRate: 0.04 }, { preferredRegion: 'SG' })
  assert.ok(quicSg.score < tcpUs.score)
  assert.ok(quicSg.quality > tcpUs.quality)

  const relayCandidates = [
    { id: 'relay-a', region: 'CN', protocol: 'udp', rttMs: 32, lossRate: 0 },
    { id: 'relay-b', region: 'CN', protocol: 'udp', rttMs: 34, lossRate: 0 },
  ]
  const stayRes = selectOptimalRelays(relayCandidates, { currentRelayId: 'relay-b', switchThresholdPct: 0.15 })
  assert.equal(stayRes.selected.id, 'relay-b')
  assert.equal(stayRes.switched, false)

  const degradedRes = selectOptimalRelays(
    [
      { id: 'relay-a', region: 'CN', protocol: 'udp', rttMs: 20, lossRate: 0 },
      { id: 'relay-b', region: 'CN', protocol: 'udp', rttMs: 120, lossRate: 0.08 },
    ],
    { currentRelayId: 'relay-b', switchThresholdPct: 0.15 }
  )
  assert.equal(degradedRes.selected.id, 'relay-a')
  assert.equal(degradedRes.switched, true)

  const tracker = new RelayHealthTracker({ failureThreshold: 3, cooldownMs: 30000 })
  tracker.recordSample('relay-flaky', { ok: false, rttMs: 999, now: 1000 })
  tracker.recordSample('relay-flaky', { ok: false, rttMs: 999, now: 2000 })
  assert.equal(tracker.getNodeHealth('relay-flaky', 2500).healthy, true)
  tracker.recordSample('relay-flaky', { ok: false, rttMs: 999, now: 3000 })
  assert.equal(tracker.getNodeHealth('relay-flaky', 4000).healthy, false)
  assert.equal(tracker.getNodeHealth('relay-flaky', 35000).healthy, true)

  const clusterRes = await probeRelayCluster(
    [
      { id: 'edge-hk', region: 'HK', protocol: 'quic', url: 'wss://hk.example.invalid' },
      { id: 'edge-sg', region: 'SG', protocol: 'quic', url: 'wss://sg.example.invalid' },
    ],
    {
      preferredRegion: 'SG',
      probeFn: async (node) => ({
        ...node,
        ok: true,
        rttMs: node.id === 'edge-sg' ? 24 : 26,
      }),
    }
  )
  assert.equal(clusterRes.ok, true)
  assert.equal(clusterRes.recommended.id, 'edge-sg')

  const pool = createRelayPoolService({
    EASYREMOTE_TURN_URL: 'turn:198.51.100.2:3478',
    EASYREMOTE_TURN_SECRET: 'cn-sec',
    EASYREMOTE_TURN_REGION: 'CN',
    EASYREMOTE_EXTRA_RELAYS_JSON: JSON.stringify([
      { id: 'relay-sg', name: 'SG Edge', region: 'SG', urls: 'turn:203.0.113.9:3478', secret: 'sg-sec' },
    ]),
  })
  pool.reportRelayHealth('relay-sg', { ok: true, rttMs: 18, lossRate: 0 })
  pool.reportRelayHealth('relay-primary', { ok: true, rttMs: 85, lossRate: 0.02 })
  const credsSg = await pool.resolveIceCredentials({ userId: 'u_sg', preferredRegion: 'SG' })
  assert.equal(credsSg.recommendedRelayId, 'relay-sg')
  assert.equal(credsSg.relayNodes[0].id, 'relay-sg')

  console.log('[PASS] 11. Phase 3 macOS LaunchDaemon, Windows DXGI/SendInput, Striped FEC & Multi-Region Relay Scheduler')
}

async function testZeroServerFoundation(tempHome) {
  const plainEncrypt = (s) => `plain:${Buffer.from(String(s), 'utf8').toString('base64')}`
  const plainDecrypt = (s) =>
    String(s || '').startsWith('plain:') ? Buffer.from(s.slice(6), 'base64').toString('utf8') : String(s || '')

  // 1. Pairwise Ed25519 identity persistence, challenge sign/verify, tamper/expiry rejection & trust store
  const dirA = path.join(tempHome, 'peer-a')
  const dirB = path.join(tempHome, 'peer-b')
  const dirC = path.join(tempHome, 'peer-c')

  const idA1 = loadOrCreateDeviceIdentity({ baseDir: dirA, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  const idA2 = loadOrCreateDeviceIdentity({ baseDir: dirA, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  assert.equal(idA1.publicKeyHex, idA2.publicKeyHex)
  assert.equal(idA1.fingerprint, idA2.fingerprint)
  assert.match(idA1.fingerprint, /^POLARIS-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/)

  const idB = loadOrCreateDeviceIdentity({ baseDir: dirB, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  const idC = loadOrCreateDeviceIdentity({ baseDir: dirC, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  assert.notEqual(idA1.publicKeyHex, idB.publicKeyHex)

  const signed = signPeerChallenge({
    privateKeyPem: idB.privateKeyPem,
    sessionId: 'sess_pair_1',
    fromClientId: 'cid_b',
    targetClientId: 'cid_c',
    timestampMs: 1_700_000_000_000,
  })
  assert.equal(
    verifyPeerChallenge({
      publicKeyHex: idB.publicKeyHex,
      signatureHex: signed.signatureHex,
      sessionId: 'sess_pair_1',
      fromClientId: 'cid_b',
      targetClientId: 'cid_c',
      timestampMs: 1_700_000_000_000,
      nowMs: 1_700_000_010_000,
    }).ok,
    true
  )
  // Tampered signature & expired skew rejected
  const badSig = signed.signatureHex.replace(/^./, signed.signatureHex[0] === 'a' ? 'b' : 'a')
  assert.equal(
    verifyPeerChallenge({
      publicKeyHex: idB.publicKeyHex,
      signatureHex: badSig,
      sessionId: 'sess_pair_1',
      fromClientId: 'cid_b',
      targetClientId: 'cid_c',
      timestampMs: 1_700_000_000_000,
      nowMs: 1_700_000_010_000,
    }).ok,
    false
  )
  assert.equal(
    verifyPeerChallenge({
      publicKeyHex: idB.publicKeyHex,
      signatureHex: signed.signatureHex,
      sessionId: 'sess_pair_1',
      fromClientId: 'cid_b',
      targetClientId: 'cid_c',
      timestampMs: 1_700_000_000_000,
      nowMs: 1_700_000_500_000,
    }).reason,
    'timestamp-expired'
  )

  trustPeer({ publicKeyHex: idB.publicKeyHex, name: 'MacBook B', os: 'macos' }, { baseDir: dirC })
  assert.equal(isPeerTrusted(idB.publicKeyHex, { baseDir: dirC }), true)
  assert.equal(listTrustedPeers({ baseDir: dirC }).length, 1)
  revokeTrustedPeer(idB.publicKeyHex, { baseDir: dirC })
  assert.equal(isPeerTrusted(idB.publicKeyHex, { baseDir: dirC }), false)

  // 2. 3-Device Personal Root CA (Workspace CA) + Offline Certs + CRL Gossip
  const wsA = createWorkspaceCa(
    { workspaceName: 'Test Lab Mesh', deviceName: 'Root Host A', deviceOs: 'macos', baseDir: dirA, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt }
  )
  assert.equal(wsA.configured, true)
  assert.equal(wsA.isAdmin, true)

  const bundleForB = issueDeviceCertificate(
    { devicePublicKeyHex: idB.publicKeyHex, deviceName: 'Node B', deviceOs: 'macos' },
    { baseDir: dirA, decryptSecret: plainDecrypt }
  )
  const bundleForC = issueDeviceCertificate(
    { devicePublicKeyHex: idC.publicKeyHex, deviceName: 'Node C', deviceOs: 'linux' },
    { baseDir: dirA, decryptSecret: plainDecrypt }
  )
  assert.ok(bundleForB.inviteBundle.startsWith('polaris-cert://'))

  // C must reject importing B's certificate (bound to B's public key!)
  assert.throws(() =>
    importDeviceCertificate(bundleForB.inviteBundle, {
      baseDir: dirC,
      encryptSecret: plainEncrypt,
      decryptSecret: plainDecrypt,
    })
  )

  const wsB = importDeviceCertificate(bundleForB.inviteBundle, {
    baseDir: dirB,
    encryptSecret: plainEncrypt,
    decryptSecret: plainDecrypt,
  })
  const wsC = importDeviceCertificate(bundleForC.inviteBundle, {
    baseDir: dirC,
    encryptSecret: plainEncrypt,
    decryptSecret: plainDecrypt,
  })
  assert.equal(wsB.workspaceId, wsA.workspaceId)
  assert.equal(wsC.workspaceId, wsA.workspaceId)
  assert.equal(wsB.isAdmin, false)

  // Node B connects to Node C (never paired pairwise!) -> auto-trusted via shared Root CA
  const bChallenge = signPeerChallenge({
    privateKeyPem: idB.privateKeyPem,
    sessionId: 'sess_ws_1',
    fromClientId: 'cid_b',
    targetClientId: 'cid_c',
    timestampMs: 1_700_000_000_000,
  })
  const verBtoC = verifyIncomingPeerAuth({
    peerAuth: {
      publicKeyHex: idB.publicKeyHex,
      signatureHex: bChallenge.signatureHex,
      timestampMs: bChallenge.timestampMs,
      deviceCert: wsB.deviceCert,
      crl: wsB.crl,
    },
    sessionId: 'sess_ws_1',
    fromClientId: 'cid_b',
    targetClientId: 'cid_c',
    baseDir: dirC,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(verBtoC.ok, true)
  assert.equal(verBtoC.trusted, true)
  assert.equal(verBtoC.trustSource, 'workspace-ca')

  // Admin A revokes Node B -> CRL v1 gossips to C -> B is immediately rejected
  const revRes = revokeWorkspaceDevice(idB.publicKeyHex, { baseDir: dirA, decryptSecret: plainDecrypt })
  assert.equal(revRes.crl.payload.rev, 1)
  const verRevoked = verifyIncomingPeerAuth({
    peerAuth: {
      publicKeyHex: idB.publicKeyHex,
      signatureHex: bChallenge.signatureHex,
      timestampMs: bChallenge.timestampMs,
      deviceCert: wsB.deviceCert,
      crl: revRes.crl,
    },
    sessionId: 'sess_ws_1',
    fromClientId: 'cid_b',
    targetClientId: 'cid_c',
    baseDir: dirC,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(verRevoked.trusted, false)
  assert.equal(verRevoked.revoked, true)
  assert.equal(mergeWorkspaceCrl(revRes.crl, { baseDir: dirC }).rev, 1)

  // 3. Direct endpoint classification & polaris:// URI roundtrip
  const endpoints = collectDirectConnectEndpoints({
    port: 9446,
    interfaces: {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      utun9: [
        { address: '198.18.0.1', family: 'IPv4', internal: false }, // Fake-IP excluded
        { address: '100.64.12.34', family: 'IPv4', internal: false }, // Tailscale/EasyTier mesh
      ],
      en0: [
        { address: '169.254.1.1', family: 'IPv4', internal: false }, // link-local excluded
        { address: '192.168.10.55', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false }, // IPv6 link-local excluded
        { address: '240e:3b0::12', family: 'IPv6', internal: false },
      ],
    },
  })
  assert.equal(endpoints.length, 3)
  assert.equal(endpoints[0].kind, 'mesh')
  assert.equal(endpoints[0].wsUrl, 'ws://100.64.12.34:9446')
  assert.equal(endpoints[1].kind, 'lan')
  assert.equal(endpoints[2].kind, 'ipv6')
  assert.equal(endpoints[2].wsUrl, 'ws://[240e:3b0::12]:9446')

  const shareUri = buildDirectConnectUri({
    wsUrl: 'ws://100.64.12.34:9446',
    codeId: '628 419 032',
    assistCode: 'AB12CD',
    publicKeyHex: idA1.publicKeyHex,
    fingerprint: idA1.fingerprint,
    name: 'Host A',
  })
  const parsedShare = parseDirectConnectUri(shareUri)
  assert.equal(parsedShare.ok, true)
  assert.equal(parsedShare.wsUrl, 'ws://100.64.12.34:9446')
  assert.equal(parsedShare.codeId, '628419032')
  assert.equal(parsedShare.assistCode, 'AB12CD')
  assert.equal(parsedShare.publicKeyHex, idA1.publicKeyHex)
  assert.equal(parseDirectConnectUri('100.64.12.34:9446').wsUrl, 'ws://100.64.12.34:9446')
  assert.equal(parseDirectConnectUri('[240e:3b0::12]:9446').wsUrl, 'ws://[240e:3b0::12]:9446')

  // 4. Live WS server preserves publicKeyHex, fingerprint, workspaceId, directEndpoints & forwards peerAuth
  const srvPort = 22446 + Math.floor(Math.random() * 1000)
  const srvProc = await startIsolatedServer(tempHome, srvPort)
  const srvWsBase = `ws://127.0.0.1:${srvPort}`
  try {
    const health = await (await fetch(`http://127.0.0.1:${srvPort}${API_PATHS.HEALTH}`)).json()
    assert.ok(Array.isArray(health.directEndpoints))

    const hostDirectEps = [
      {
        kind: 'mesh',
        label: 'Tailscale 直连',
        host: '100.64.22.10',
        port: srvPort,
        wsUrl: `ws://100.64.22.10:${srvPort}`,
        dnsName: 'studio.tailnet.ts.net',
        meshProvider: 'tailscale',
      },
      {
        kind: 'lan',
        label: '局域网直连',
        host: '127.0.0.1',
        port: srvPort,
        wsUrl: srvWsBase,
      },
    ]

    const cHost = await openWs(srvWsBase)
    const cCtrl = await openWs(srvWsBase)
    cHost.ws.send(
      JSON.stringify({
        type: WS_TYPES.REGISTER,
        clientId: 'zs-host',
        codeId: '711111111',
        name: 'ZeroServer Host',
        os: 'macos',
        runtime: 'electron',
        allowAssist: false,
        assistCode: 'SECRET99',
        publicKeyHex: idC.publicKeyHex,
        fingerprint: idC.fingerprint,
        workspaceId: wsC.workspaceId,
        directEndpoints: hostDirectEps,
      })
    )
    cCtrl.ws.send(
      JSON.stringify({
        type: WS_TYPES.REGISTER,
        clientId: 'zs-ctrl',
        codeId: '722222222',
        name: 'ZeroServer Ctrl',
        os: 'macos',
        publicKeyHex: idB.publicKeyHex,
        fingerprint: idB.fingerprint,
        workspaceId: wsB.workspaceId,
      })
    )
    await sleep(180)

    const ctrlPeersMsg = [...cCtrl.messages].reverse().find((m) => m.type === WS_TYPES.PEERS_LIST)
    const seenHost = ctrlPeersMsg?.peers?.find((p) => p.clientId === 'zs-host')
    assert.ok(seenHost, 'Controller must receive zs-host in peers:list')
    assert.equal(seenHost.directEndpoints?.[0]?.wsUrl, `ws://100.64.22.10:${srvPort}`)
    assert.equal(seenHost.directEndpoints?.[0]?.meshProvider, 'tailscale')

    const healthWithHost = await (await fetch(`http://127.0.0.1:${srvPort}${API_PATHS.HEALTH}`)).json()
    assert.equal(healthWithHost.hostPeer?.clientId, 'zs-host')
    assert.equal(healthWithHost.hostPeer?.workspaceId, wsC.workspaceId)

    // Probe direct endpoints against live local WS server
    const probeRes = await probeDirectEndpoints(
      [
        { kind: 'mesh', host: '100.64.254.254', port: srvPort, wsUrl: `ws://100.64.254.254:${srvPort}` },
        { kind: 'lan', host: '127.0.0.1', port: srvPort, wsUrl: srvWsBase },
      ],
      { timeoutMs: 800 }
    )
    assert.equal(probeRes.fastest?.wsUrl, srvWsBase)
    assert.equal(probeRes.fastest?.hostPeer?.clientId, 'zs-host')

    // sameWorkspace + peerAuth bypasses assistCode on signaling while leaving autoAccept strictly false
    cCtrl.ws.send(
      JSON.stringify({
        type: WS_TYPES.SESSION_REQUEST,
        sessionId: 'zs_sess_1',
        targetClientId: 'zs-host',
        mode: 'control',
        requireCode: true,
        peerAuth: {
          publicKeyHex: idB.publicKeyHex,
          fingerprint: idB.fingerprint,
          signatureHex: bChallenge.signatureHex,
          timestampMs: bChallenge.timestampMs,
          deviceCert: wsB.deviceCert,
        },
      })
    )
    await sleep(150)
    const incoming = cHost.messages.find((m) => m.type === WS_TYPES.SESSION_INCOMING)
    assert.ok(incoming, 'Host must receive SESSION_INCOMING')
    assert.equal(incoming.fromPublicKeyHex, idB.publicKeyHex)
    assert.equal(incoming.fromWorkspaceId, wsB.workspaceId)
    assert.equal(incoming.sameWorkspace, true)
    assert.equal(incoming.autoAccept, false, 'Workspace signaling must never bypass client Ed25519 verification via autoAccept')
    assert.equal(incoming.peerAuth?.publicKeyHex, idB.publicKeyHex)
    assert.equal(incoming.peerAuth?.deviceCert?.payload?.workspaceId, wsB.workspaceId)
    cHost.ws.close()
    cCtrl.ws.close()
  } finally {
    srvProc.kill('SIGKILL')
  }

  // 5. Native Tailscale parser, blind workspace rendezvous URL, and persistent endpoint address book
  const tsParsed = parseTailscaleStatusJson(
    {
      BackendState: 'Running',
      CurrentTailnet: { Name: 'polaris.ts.net', MagicDNSSuffix: 'polaris.ts.net.' },
      Self: {
        ID: 'self-node',
        HostName: 'mac-studio',
        DNSName: 'mac-studio.polaris.ts.net.',
        TailscaleIPs: ['100.64.10.2', 'fd7a:115c:a1e0::2'],
        OS: 'macos',
        Online: true,
      },
      Peer: {
        peerOff: {
          ID: 'peer-off',
          HostName: 'alpha-linux',
          DNSName: 'alpha.polaris.ts.net.',
          TailscaleIPs: ['100.64.10.9'],
          OS: 'linux',
          Online: false,
          Active: false,
        },
        peerOn: {
          ID: 'peer-on',
          HostName: 'macbook-pro',
          DNSName: 'mbp.polaris.ts.net.',
          TailscaleIPs: ['100.64.10.5', 'fd7a:115c:a1e0::5'],
          OS: 'macos',
          Online: true,
          Active: true,
          CurAddr: '203.0.113.8:41641',
        },
      },
    },
    { polarisPort: 9446 }
  )
  assert.equal(tsParsed.running, true)
  assert.equal(tsParsed.tailnetName, 'polaris.ts.net')
  assert.equal(tsParsed.self?.dnsName, 'mac-studio.polaris.ts.net')
  assert.equal(tsParsed.self?.wsUrl, 'ws://100.64.10.2:9446')
  assert.equal(tsParsed.peers.length, 2)
  assert.equal(tsParsed.peers[0].id, 'peer-on')
  assert.equal(tsParsed.peers[0].wsUrl, 'ws://100.64.10.5:9446')

  const validWsUrl = buildWorkspaceRendezvousUrl('https://edge.example.com', 'ws_12345678')
  assert.equal(validWsUrl.ok, true)
  assert.equal(validWsUrl.wsUrl, 'wss://edge.example.com/ws?workspaceId=ws_12345678')
  assert.equal(buildWorkspaceRendezvousUrl('https://edge.example.com', 'bad').ok, false)

  const ranked = rankDirectCandidateUrls(
    [
      { kind: 'ipv6', host: '240e::1', port: 9446, wsUrl: 'ws://[240e::1]:9446' },
      { kind: 'lan', host: '192.168.1.9', port: 9446, wsUrl: 'ws://192.168.1.9:9446' },
      { kind: 'mesh', host: '100.64.10.5', port: 9446, wsUrl: 'ws://100.64.10.5:9446' },
      'ws://100.64.10.5:9446',
    ],
    { preferLanFirst: true }
  )
  assert.equal(ranked.length, 3)
  assert.equal(ranked[0].kind, 'lan')
  assert.equal(ranked[1].kind, 'mesh')

  const savedRec = recordPeerEndpoints(
    {
      publicKeyHex: idC.publicKeyHex,
      fingerprint: idC.fingerprint,
      workspaceId: wsC.workspaceId,
      name: 'Office Mac Studio',
      os: 'macos',
      endpoints: [
        { kind: 'lan', host: '192.168.1.50', port: 9446, wsUrl: 'ws://192.168.1.50:9446' },
      ],
    },
    { baseDir: dirA }
  )
  assert.equal(savedRec?.endpoints.length, 1)
  const mergedRec = recordPeerEndpoints(
    {
      publicKeyHex: idC.publicKeyHex,
      name: 'Office Mac Studio',
      endpoints: [
        {
          kind: 'mesh',
          host: '100.64.10.5',
          port: 9446,
          wsUrl: 'ws://100.64.10.5:9446',
          meshProvider: 'tailscale',
        },
      ],
    },
    { baseDir: dirA }
  )
  assert.equal(mergedRec?.endpoints.length, 2)
  assert.equal(mergedRec?.endpoints[0].kind, 'mesh')
  assert.equal(listKnownPeerEndpoints({ workspaceId: wsC.workspaceId, baseDir: dirA }).length, 1)
  assert.equal(removeKnownPeerEndpoints(idC.publicKeyHex, { baseDir: dirA }).removed, true)
  assert.equal(listKnownPeerEndpoints({ baseDir: dirA }).length, 0)

  console.log('[PASS] 12. Zero-server foundation (Ed25519 Workspace Root CA, Tailscale, endpoint gossip & blind WS)')
}

async function testSessionLifecycleHardening(tempHome) {
  const { HostAgent } = require('../electron/hostAgent.cjs')

  // 1. HostAgent generation guard prevents exit/re-enter ScreenCaptureKit process collisions
  const fakeAppRoot = path.join(tempHome, 'fake-host-app')
  const fakeBinDir = path.join(fakeAppRoot, 'native', 'bin')
  fs.mkdirSync(fakeBinDir, { recursive: true })
  const fakeEngineName = process.platform === 'win32' ? 'easyremote-media-engine.exe' : 'easyremote-media-engine'
  const fakeEnginePath = path.join(fakeBinDir, fakeEngineName)
  fs.writeFileSync(
    fakeEnginePath,
    '#!/bin/sh\nwhile IFS= read -r line; do case "$line" in *stop*) exit 0;; esac; done\n',
    { mode: 0o755 }
  )

  const agent = new HostAgent({
    appRoot: fakeAppRoot,
    onTerminalOutput: () => {},
    onPortData: () => {},
    onPortClosed: () => {},
    onMediaPacket: () => {},
  })

  try {
    // Race start('main-remote') with immediate stop('main-remote'): start must be superseded cleanly
    const [startRes, stopRes] = await Promise.all([
      agent.startNativeMediaStream({ streamId: 'main-remote', captureAudio: true }),
      agent.stopNativeMediaStream('main-remote'),
    ])
    assert.equal(stopRes.ok, true)
    assert.equal(startRes.ok, false)
    assert.equal(startRes.error, 'superseded_before_spawn')
    assert.equal(agent.mediaStreams.size, 0)

    // Sequential start -> rapid sibling switch ('main-audio' stops 'main-remote') -> clean dispose
    const first = await agent.startNativeMediaStream({ streamId: 'main-remote', captureAudio: true })
    assert.equal(first.ok, true)
    assert.equal(agent.mediaStreams.has('main-remote'), true)

    const audioOnly = await agent.startNativeMediaStream({ streamId: 'main-audio', audioOnly: true, captureAudio: true })
    assert.equal(audioOnly.ok, true)
    assert.equal(agent.mediaStreams.has('main-remote'), false, 'Sibling stream must be stopped before starting main-audio')
    assert.equal(agent.mediaStreams.has('main-audio'), true)

    await agent.dispose()
    assert.equal(agent.mediaStreams.size, 0)
  } finally {
    await agent.dispose()
  }

  // 2. Adaptive audio jitter scheduler clamps underruns and severe burst drift
  const ts = require('typescript')
  const decoderTs = fs.readFileSync(path.join(ROOT, 'src', 'services', 'nativeMediaDecoder.ts'), 'utf8')
  const transpiled = ts.transpileModule(decoderTs, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const cjsMod = { exports: {} }
  const mockRequire = (id) => (id === './webglVideoRenderer' ? { WebGLVideoRenderer: class {} } : require(id))
  const runner = new Function('exports', 'require', 'module', transpiled)
  runner(cjsMod.exports, mockRequire, cjsMod)
  const { computeAdaptiveAudioSchedule } = cjsMod.exports
  assert.equal(typeof computeAdaptiveAudioSchedule, 'function')

  const underrun = computeAdaptiveAudioSchedule({
    nowSec: 10.0,
    nextTimeSec: 9.95,
    targetBufferSec: 0.05,
    maxDriftSec: 0.22,
  })
  assert.equal(underrun.resynced, true)
  assert.ok(Math.abs(underrun.startAtSec - 10.05) < 1e-6)

  const steady = computeAdaptiveAudioSchedule({
    nowSec: 10.0,
    nextTimeSec: 10.06,
    targetBufferSec: 0.05,
    maxDriftSec: 0.22,
  })
  assert.equal(steady.resynced, false)
  assert.equal(steady.startAtSec, 10.06)

  const drift = computeAdaptiveAudioSchedule({
    nowSec: 10.0,
    nextTimeSec: 10.45,
    targetBufferSec: 0.05,
    maxDriftSec: 0.22,
  })
  assert.equal(drift.resynced, true)
  assert.ok(Math.abs(drift.startAtSec - 10.05) < 1e-6)

  // 3. Structural contracts for fullscreen serialization & lifecycle guards
  const ipcRegSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'), 'utf8')
  assert.ok(ipcRegSrc.includes('applySerializedFullscreen'))
  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.ok(appCtxSrc.includes('enterWatchdogTimer'))
  assert.ok(appCtxSrc.includes('originalDisplayMode'))
  const vpSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'LiveVideoViewport.tsx'), 'utf8')
  assert.ok(vpSrc.includes('setHasNativeFrame(false)'))

  console.log('[PASS] 13. Session enter/exit hardening (HostAgent generation mutex, fullscreen queue & adaptive audio)')
}

function testUniversalControlCoexistenceAndIdleHygiene() {
  const { resolvePowerSaveBlockerMode } = require('../electron/powerPolicy.cjs')

  // 1. Power-save policy keeps display sleep unlocked while idle (prevents NoDisplaySleepAssertion conflicts)
  assert.equal(
    resolvePowerSaveBlockerMode({ preventSleepRequested: true, hasActiveSession: false, hasVirtualDisplay: false }),
    'prevent-app-suspension'
  )
  assert.equal(
    resolvePowerSaveBlockerMode({ preventSleepRequested: false, hasActiveSession: false, hasVirtualDisplay: false }),
    null
  )
  assert.equal(
    resolvePowerSaveBlockerMode({ preventSleepRequested: true, hasActiveSession: true, hasVirtualDisplay: false }),
    'prevent-display-sleep'
  )
  assert.equal(
    resolvePowerSaveBlockerMode({ preventSleepRequested: false, hasActiveSession: true, hasVirtualDisplay: false }),
    null
  )
  assert.equal(
    resolvePowerSaveBlockerMode({ preventSleepRequested: false, hasActiveSession: false, hasVirtualDisplay: true }),
    'prevent-display-sleep'
  )

  // 2. LAN discovery filters out awdl/llw/utun and avoids spraying 255.255.255.255 when subnet broadcast exists
  const info = getLocalIpv4Info({
    en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    awdl0: [{ address: '169.254.1.2', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    llw0: [{ address: '169.254.2.3', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    utun3: [{ address: '100.64.0.2', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  })
  assert.equal(info.localIps.has('192.168.1.10'), true)
  assert.equal(info.localIps.has('169.254.1.2'), false)
  assert.equal(info.localIps.has('100.64.0.2'), false)
  assert.equal(info.broadcastTargets.includes('192.168.1.255'), true)
  assert.equal(info.broadcastTargets.includes('255.255.255.255'), false)
  assert.equal(info.broadcastTargets.some((ip) => ip.startsWith('169.254.') || ip.startsWith('100.64.')), false)

  // 3. Swift media engine uses C-ABI CMTimeMake (no macOS 27 SDK overlay symbol) & DeviceListView does not poll idle snapshots
  const swiftSrc = fs.readFileSync(path.join(ROOT, 'native', 'macos', 'EasyRemoteMediaEngine.swift'), 'utf8')
  assert.equal(swiftSrc.includes('CMTime(value:'), false, 'EasyRemoteMediaEngine must use CMTimeMake instead of CMTime(value:timescale:)')
  assert.ok(swiftSrc.includes('CMTimeMake(value:'))

  const listViewSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'devices', 'DeviceListView.tsx'), 'utf8')
  assert.equal(listViewSrc.includes('pullVisibleSnapshots'), false)
  assert.equal(/refreshDeviceSnapshot/.test(listViewSrc), false)

  // 4. UURemote alignment: zero-churn privacy check, windowed default, blur hotkey release, idle throttling & clean Info.plist
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'), 'utf8')
  const collectStart = ipcSrc.indexOf('const collectPrivacyStatus = async () => {')
  const collectEnd = ipcSrc.indexOf('ipcMain.handle(IPC_CHANNELS.CHECK_PRIVACY_PERMISSIONS')
  assert.ok(collectStart > 0 && collectEnd > collectStart)
  const collectSlice = ipcSrc.slice(collectStart, collectEnd)
  assert.equal(collectSlice.includes('getSystemInfo('), false, 'collectPrivacyStatus must not invoke getSystemInfo()')
  assert.ok(ipcSrc.includes('cachedInputMonitoringGranted'))

  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.equal(/\bfullscreen:\s*true\b/.test(appCtxSrc), false, 'Remote sessions should default to windowed mode like UURemote')
  assert.ok(appCtxSrc.includes('accessibilityTrustedRef'))

  const barSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'session', 'FloatingControlBar.tsx'), 'utf8')
  assert.ok(barSrc.includes("window.addEventListener('blur'"))
  assert.ok(barSrc.includes('setSystemHotkeyCapture?.(false)'))

  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8')
  assert.ok(mainSrc.includes('setBackgroundThrottling(!next.hasActiveSession)'))

  const packSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'pack-mac-app.sh'), 'utf8')
  assert.ok(packSrc.includes('Delete :NSBluetoothAlwaysUsageDescription'))
  assert.ok(packSrc.includes('Delete :NSBluetoothPeripheralUsageDescription'))
  assert.ok(packSrc.includes('NSSupportsAutomaticGraphicsSwitching'))

  console.log('[PASS] 14. macOS Universal Control coexistence & idle hygiene (power policy, awdl/STUN/snapshot, CMTimeMake & UU parity)')
}

async function testAirDropLanHostAndUnifiedMesh(tempHome) {
  const plainEncrypt = (s) => `plain:${Buffer.from(String(s), 'utf8').toString('base64')}`
  const plainDecrypt = (s) =>
    String(s || '').startsWith('plain:') ? Buffer.from(s.slice(6), 'base64').toString('utf8') : String(s || '')

  // 1. Deterministic symmetric 4-digit visual verification code & pairing URI/code parser
  const codeAB = computeVisualVerifyCode('POLARIS-AAAA-1111', 'POLARIS-BBBB-2222')
  const codeBA = computeVisualVerifyCode('POLARIS-BBBB-2222', 'POLARIS-AAAA-1111')
  const codeAC = computeVisualVerifyCode('POLARIS-AAAA-1111', 'POLARIS-CCCC-3333')
  assert.match(codeAB, /^\d{4}$/)
  assert.equal(codeAB, codeBA)
  assert.notEqual(codeAB, codeAC)

  const parsedUri = parsePairingInput('polaris-pair://192.168.1.25:9446/PLRS-AB12-CD34')
  assert.equal(parsedUri.ok, true)
  assert.equal(parsedUri.host, '192.168.1.25')
  assert.equal(parsedUri.port, 9446)
  assert.equal(parsedUri.code, 'PLRS-AB12-CD34')

  const parsedCode = parsePairingInput('plrs-ab12-cd34')
  assert.equal(parsedCode.ok, true)
  assert.equal(parsedCode.host, '')
  assert.equal(parsedCode.port, 9446)
  assert.equal(parsedCode.code, 'PLRS-AB12-CD34')

  // 2. Live LocalLanHost ephemeral HTTP/WS + UDP discovery + Stealth mode
  const hostDir = path.join(tempHome, 'airdrop-host')
  const peerDir = path.join(tempHome, 'airdrop-peer')
  fs.mkdirSync(hostDir, { recursive: true })
  fs.mkdirSync(peerDir, { recursive: true })

  const hostId = loadOrCreateDeviceIdentity({ baseDir: hostDir, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  const peerId = loadOrCreateDeviceIdentity({ baseDir: peerDir, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  const ws = createWorkspaceCa({
    workspaceName: 'AirDrop Test Mesh',
    deviceName: 'StudioMac-Test',
    deviceOs: 'macos',
    baseDir: hostDir,
    encryptSecret: plainEncrypt,
    decryptSecret: plainDecrypt,
  })
  assert.equal(ws.configured, true)

  const scopedPeerTrust = {
    trustPeer: (peer, opts = {}) => trustPeer(peer, { ...opts, baseDir: hostDir }),
    getWorkspaceState: (opts = {}) => getWorkspaceState({ ...opts, baseDir: hostDir }),
    issueDeviceCertificate: (params, opts = {}) =>
      issueDeviceCertificate(params, { ...opts, baseDir: hostDir, decryptSecret: plainDecrypt }),
  }

  const lanHost = new LocalLanHost({
    deviceName: 'StudioMac-Test',
    osName: 'macos',
    publicKeyHex: hostId.publicKeyHex,
    fingerprint: hostId.fingerprint,
    workspaceId: ws.workspaceId,
    allowLanDiscovery: true,
    peerTrust: scopedPeerTrust,
    configStore: { decryptSecret: plainDecrypt },
  })

  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  try {
    assert.ok(lanHost.port > 0)
    assert.ok(lanHost.discoveryPort > 0)

    const healthRes = await fetch(`http://127.0.0.1:${lanHost.port}/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.ok, true)
    assert.equal(health.service, 'polaris-local-lan')
    assert.equal(health.allowLanDiscovery, true)
    assert.equal(health.deviceName, 'StudioMac-Test')

    const sendUdpProbe = (timeoutMs = 500) =>
      new Promise((resolve) => {
        const sock = dgram.createSocket('udp4')
        let settled = false
        const finish = (val) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          try {
            sock.close()
          } catch {}
          resolve(val)
        }
        const timer = setTimeout(() => finish(null), timeoutMs)
        sock.on('message', (buf) => {
          try {
            const msg = JSON.parse(buf.toString('utf8'))
            if (msg?.type === 'easyremote:beacon') finish(msg)
          } catch {}
        })
        sock.bind(0, '127.0.0.1', () => {
          const pkt = Buffer.from(JSON.stringify({ type: 'easyremote:discover', ts: Date.now() }))
          sock.send(pkt, lanHost.discoveryPort, '127.0.0.1')
        })
      })

    const beacon = await sendUdpProbe(600)
    assert.ok(beacon, 'Expected UDP easyremote:beacon when allowLanDiscovery=true')
    assert.equal(beacon.isPeerHost, true)
    assert.equal(beacon.deviceName, 'StudioMac-Test')
    assert.equal(beacon.fingerprint, hostId.fingerprint)
    assert.equal(beacon.port, lanHost.port)

    // Stealth mode suppresses UDP beacon replies completely
    lanHost.setMetadata({ allowLanDiscovery: false })
    const silentBeacon = await sendUdpProbe(220)
    assert.equal(silentBeacon, null, 'Expected UDP beacon to stay silent when allowLanDiscovery=false')

    // 3. End-to-end 6-digit one-time pairing + automatic Root CA cert issuance + replay rejection
    const created = lanHost.createPairingCode({ ttlMs: 60_000 })
    assert.equal(created.ok, true)
    assert.match(created.code, /^PLRS-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    assert.ok(created.pairUri.startsWith('polaris-pair://'))

    const claimed = await lanHost.claimRemotePairingCode({
      host: '127.0.0.1',
      port: lanHost.port,
      code: created.code,
      devicePublicKeyHex: peerId.publicKeyHex,
      deviceName: 'MacBook-Peer',
      deviceOs: 'macos',
    })
    assert.equal(claimed.ok, true)
    assert.equal(claimed.hostName, 'StudioMac-Test')
    assert.ok(String(claimed.inviteBundle || '').startsWith('polaris-cert://'))
    assert.equal(isPeerTrusted(peerId.publicKeyHex, { baseDir: hostDir }), true)

    const replay = await lanHost.claimRemotePairingCode({
      host: '127.0.0.1',
      port: lanHost.port,
      code: created.code,
      devicePublicKeyHex: peerId.publicKeyHex,
      deviceName: 'MacBook-Peer',
      deviceOs: 'macos',
    })
    assert.equal(replay.ok, false, 'Consumed pairing code must reject replay attempts')

    // 3b. Live 2-peer WebSocket signaling parity (welcome, peers:list, /health hostPeer, session:request -> accept, WebRTC/RPC forwarding, TARGET_OFFLINE)
    const wsUrl = `ws://127.0.0.1:${lanHost.port}`
    const hostClient = await openWs(wsUrl)
    const ctrlClient = await openWs(wsUrl)
    try {
      await sleep(80)
      assert.ok(hostClient.messages.some((m) => m.type === WS_TYPES.WELCOME))
      assert.ok(ctrlClient.messages.some((m) => m.type === WS_TYPES.WELCOME))

      hostClient.ws.send(
        JSON.stringify({
          type: WS_TYPES.REGISTER,
          clientId: 'er_lan_host_1',
          codeId: '501001001',
          name: 'StudioMac-Test',
          os: 'macos',
          runtime: 'electron',
          publicKeyHex: hostId.publicKeyHex,
          fingerprint: hostId.fingerprint,
          workspaceId: ws.workspaceId,
        })
      )
      ctrlClient.ws.send(
        JSON.stringify({
          type: WS_TYPES.REGISTER,
          clientId: 'er_lan_ctrl_2',
          codeId: '502002002',
          name: 'MacBook-Peer',
          os: 'macos',
          runtime: 'electron',
          publicKeyHex: peerId.publicKeyHex,
          fingerprint: peerId.fingerprint,
          workspaceId: ws.workspaceId,
        })
      )
      await sleep(120)

      assert.ok(hostClient.messages.some((m) => m.type === WS_TYPES.REGISTERED && m.peer?.clientId === 'er_lan_host_1'))
      assert.ok(ctrlClient.messages.some((m) => m.type === WS_TYPES.REGISTERED && m.peer?.clientId === 'er_lan_ctrl_2'))

      const latestCtrlPeers = [...ctrlClient.messages].reverse().find((m) => m.type === WS_TYPES.PEERS_LIST)
      assert.ok(latestCtrlPeers, 'Expected controller to receive peers:list')
      assert.ok(latestCtrlPeers.peers.some((p) => p.clientId === 'er_lan_host_1'))
      assert.ok(latestCtrlPeers.peers.some((p) => p.clientId === 'er_lan_ctrl_2'))

      const healthAfterReg = await (await fetch(`http://127.0.0.1:${lanHost.port}/health`)).json()
      assert.equal(healthAfterReg.hostPeer?.clientId, 'er_lan_host_1')
      assert.ok(Array.isArray(healthAfterReg.directEndpoints))

      const iceCredRes = await fetch(`http://127.0.0.1:${lanHost.port}/api/v1/ice/credentials`)
      assert.equal(iceCredRes.status, 200)
      const iceCredJson = await iceCredRes.json()
      assert.equal(iceCredJson.ok, true)
      assert.equal(iceCredJson.turnEnabled, false)
      const iceSrvRes = await fetch(`http://127.0.0.1:${lanHost.port}/api/v1/ice-servers`)
      assert.equal(iceSrvRes.status, 200)

      ctrlClient.ws.send(
        JSON.stringify({
          type: WS_TYPES.SESSION_REQUEST,
          sessionId: 'lan_sess_1',
          targetClientId: 'er_lan_host_1',
          mode: 'control',
          requireCode: false,
        })
      )
      await sleep(80)
      const incoming = hostClient.messages.find((m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'lan_sess_1')
      assert.ok(incoming, 'Expected hostClient to receive session:incoming')
      assert.equal(incoming.fromClientId, 'er_lan_ctrl_2')
      assert.equal(incoming.isLanDirect, true)

      hostClient.ws.send(
        JSON.stringify({
          type: WS_TYPES.SESSION_ACCEPT,
          toClientId: 'er_lan_ctrl_2',
          sessionId: 'lan_sess_1',
          hostIdentity: {
            publicKeyHex: hostId.publicKeyHex,
            fingerprint: hostId.fingerprint,
            trustedByHost: true,
          },
        })
      )
      await sleep(80)
      const accepted = ctrlClient.messages.find((m) => m.type === WS_TYPES.SESSION_ACCEPT && m.sessionId === 'lan_sess_1')
      assert.ok(accepted, 'Expected ctrlClient to receive session:accept')
      assert.equal(accepted.fromClientId, 'er_lan_host_1')
      assert.equal(accepted.hostIdentity?.publicKeyHex, hostId.publicKeyHex)
      assert.equal(accepted.hostIdentity?.trustedByHost, true)

      ctrlClient.ws.send(
        JSON.stringify({
          type: 'webrtc:offer',
          toClientId: 'er_lan_host_1',
          sessionId: 'lan_sess_1',
          sdp: { type: 'offer', sdp: 'v=0' },
        })
      )
      ctrlClient.ws.send(
        JSON.stringify({
          type: 'channel:event',
          toClientId: 'er_lan_host_1',
          payload: { type: 'SimpleAction.mouseMove', x: 0.5, y: 0.5 },
        })
      )
      ctrlClient.ws.send(
        JSON.stringify({
          type: 'channel:rpc',
          toClientId: 'er_lan_host_1',
          requestId: 'rpc_lan_1',
          action: 'system:info',
          payload: {},
        })
      )
      ctrlClient.ws.send(
        JSON.stringify({
          type: 'relay:channel',
          toClientId: 'er_lan_host_1',
          channel: 'STREAMER_CHANNEL',
          payload: { type: 'transport:switch_relay', sessionId: 'lan_sess_1' },
        })
      )
      ctrlClient.ws.send(
        JSON.stringify({
          type: WS_TYPES.SESSION_REQUEST,
          sessionId: 'lan_sess_missing',
          targetClientId: 'er_missing',
          mode: 'control',
        })
      )
      await sleep(80)

      assert.ok(hostClient.messages.some((m) => m.type === 'webrtc:offer' && m.fromClientId === 'er_lan_ctrl_2'))
      assert.ok(hostClient.messages.some((m) => m.type === 'channel:event' && m.fromClientId === 'er_lan_ctrl_2'))
      assert.ok(hostClient.messages.some((m) => m.type === 'channel:rpc' && m.requestId === 'rpc_lan_1' && m.fromClientId === 'er_lan_ctrl_2'))
      assert.ok(
        hostClient.messages.some((m) => m.type === 'relay:channel' && m.payload?.type === 'transport:switch_relay' && m.fromClientId === 'er_lan_ctrl_2'),
        'Expected hostClient to receive forwarded relay:channel transport:switch_relay'
      )
      assert.ok(
        ctrlClient.messages.some((m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === 'lan_sess_missing' && m.code === ERROR_CODES.TARGET_OFFLINE),
        'Expected session:error TARGET_OFFLINE for missing peer'
      )
    } finally {
      try {
        hostClient.ws.close()
      } catch {}
      try {
        ctrlClient.ws.close()
      } catch {}
    }
  } finally {
    lanHost.dispose()
  }

  // 4. Isolated encrypted selfHostedSignalingToken persistence in configStore.mjs
  const cfgDir = path.join(tempHome, 'mode-token-isolation')
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfgStoreUrl = pathToFileURL(path.join(ROOT, 'shared', 'configStore.mjs')).href
  const verifyScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { loadConfig, saveConfig } from ${JSON.stringify(cfgStoreUrl)};
    saveConfig({
      networkMode: 'self-hosted',
      signalingToken: 'cloud-secret-1',
      selfHostedSignalingToken: 'corp-secret-999',
    });
    const rawCfg = fs.readFileSync(path.join(process.env.EASYREMOTE_HOME, 'config.json'), 'utf8');
    assert.equal(rawCfg.includes('corp-secret-999'), false);
    assert.equal(rawCfg.includes('cloud-secret-1'), false);
    const loaded = loadConfig();
    assert.equal(loaded.networkMode, 'self-hosted');
    assert.equal(loaded.signalingToken, 'cloud-secret-1');
    assert.equal(loaded.selfHostedSignalingToken, 'corp-secret-999');
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', verifyScript], {
    env: { ...process.env, EASYREMOTE_HOME: cfgDir },
    stdio: 'inherit',
  })

  // 5. Decoupled Control-Plane / Data-Plane & Stability Hardening Static Contracts
  const sigSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'signalingClient.ts'), 'utf8')
  assert.match(sigSrc, /getBufferedAmount\s*\(/)
  assert.match(sigSrc, /probeGraceUntil/)
  const rtcSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'webrtcSession.ts'), 'utf8')
  assert.match(rtcSrc, /track\.onended\s*=\s*null/)
  assert.match(rtcSrc, /scheduleHostDisconnectCheck\('host_ice_failed',\s*18000\)/)
  assert.match(rtcSrc, /config\.iceTransportPolicy\s*=\s*'all'/)
  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appCtxSrc, /PeerTransportPool/)
  assert.match(appCtxSrc, /lanClient\.onMessage[\s\S]*?msg\.type\s*===\s*'relay:channel'/)
  assert.match(appCtxSrc, /requestDeviceRpc/)
  assert.doesNotMatch(
    appCtxSrc.slice(appCtxSrc.indexOf('const connectDirectUri'), appCtxSrc.indexOf('const connectSmartPeer')),
    /updateSettings\(\{\s*signalingUrl:/
  )
  const pluginViewSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'plugins', 'PluginCenterView.tsx'), 'utf8')
  assert.match(pluginViewSrc, /requestDeviceRpc/)
  assert.match(pluginViewSrc, /d\.status === 'controlled'/)
  assert.match(pluginViewSrc, /d\.directWsUrl/)

  console.log('[PASS] 16. AirDrop LAN host (ephemeral HTTP/WS + UDP stealth), 6-digit pairing CA issuance & mode token isolation')
}

/**
 * Hub authorization hardening (P0-3 LocalLanHost / P0-4 signaling server):
 * register proof-of-possession, clientId takeover protection, forwarding whitelist, no hub-granted autoAccept,
 * account-free discovery, room-bound relaying and second-screen-only sockets.
 */
async function testHubAuthorizationHardening(tempHome) {
  const plainEncrypt = (s) => `plain:${Buffer.from(String(s), 'utf8').toString('base64')}`
  const plainDecrypt = (s) =>
    String(s || '').startsWith('plain:') ? Buffer.from(s.slice(6), 'base64').toString('utf8') : String(s || '')
  const mkId = (name) => {
    const dir = path.join(tempHome, `hub-auth-${name}`)
    fs.mkdirSync(dir, { recursive: true })
    return loadOrCreateDeviceIdentity({ baseDir: dir, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  }
  const victimId = mkId('victim')
  const attackerId = mkId('attacker')

  const signRegister = (identity, nonce, clientId, overrides = {}) => {
    const sig = signPeerChallenge({
      privateKeyPem: identity.privateKeyPem,
      sessionId: buildRegisterChallengeSessionId(nonce),
      fromClientId: clientId,
      targetClientId: REGISTER_AUTH_AUDIENCE,
    })
    return {
      type: 'register:auth',
      clientId,
      registerAuth: { publicKeyHex: identity.publicKeyHex, signatureHex: sig.signatureHex, timestampMs: sig.timestampMs },
      ...overrides,
    }
  }
  const nonceOf = (client) => client.messages.find((m) => m.type === WS_TYPES.WELCOME)?.registerNonce || ''
  const send = (client, payload) => client.ws.send(JSON.stringify(payload))
  const reg = (clientId, extra = {}) => ({
    type: WS_TYPES.REGISTER,
    clientId,
    codeId: String(Math.floor(100000000 + Math.random() * 899999999)),
    name: clientId,
    os: 'macos',
    runtime: 'electron',
    ...extra,
  })
  const closeAll = (...clients) => {
    for (const c of clients) {
      try {
        c?.ws.close()
      } catch {}
    }
  }

  // ---------- LocalLanHost ----------
  const lanHost = new LocalLanHost({
    deviceName: 'HubAuth-Host',
    osName: 'macos',
    publicKeyHex: victimId.publicKeyHex,
    fingerprint: victimId.fingerprint,
    accountId: 'acct-victim-001',
    allowLanDiscovery: true,
  })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const lanWs = `ws://127.0.0.1:${lanHost.port}`
  let host, attacker, imposter, reclaim
  try {
    // /health and UDP beacon never disclose the account; same-account is answered only for a salted hash.
    const health = await (await fetch(`http://127.0.0.1:${lanHost.port}/health`)).json()
    assert.equal('accountId' in health, false, '/health must not expose accountId')

    const probe = (payload) =>
      new Promise((resolve) => {
        const sock = dgram.createSocket('udp4')
        const timer = setTimeout(() => {
          try {
            sock.close()
          } catch {}
          resolve(null)
        }, 600)
        sock.on('message', (buf) => {
          clearTimeout(timer)
          try {
            sock.close()
          } catch {}
          resolve(JSON.parse(buf.toString('utf8')))
        })
        sock.bind(0, '127.0.0.1', () => {
          sock.send(Buffer.from(JSON.stringify({ type: 'easyremote:discover', ts: Date.now(), ...payload })), lanHost.discoveryPort, '127.0.0.1')
        })
      })
    const salt = 'a1b2c3d4'
    const beaconMatch = await probe({ accountSalt: salt, accountHash: hashAccountForDiscovery(salt, 'acct-victim-001') })
    assert.ok(beaconMatch)
    assert.equal(beaconMatch.sameAccountMatch, true)
    assert.equal('accountId' in beaconMatch, false, 'beacon must not expose accountId')
    assert.deepEqual(beaconMatch.onlineAccounts, [])
    const beaconMiss = await probe({ accountSalt: salt, accountHash: hashAccountForDiscovery(salt, 'someone-else') })
    assert.equal(beaconMiss.sameAccountMatch, false)

    // Pair-claim endpoint refuses CORS "simple requests" (non-JSON content type).
    const simple = await fetch(`http://127.0.0.1:${lanHost.port}/api/v1/lan/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ code: 'PLRS-AAAA-BBBB' }),
    })
    assert.equal(simple.status, 415)

    host = await openWs(lanWs)
    attacker = await openWs(lanWs)
    await sleep(60)
    assert.match(nonceOf(host), /^[a-f0-9]{32}$/, 'welcome must carry a per-connection registerNonce')
    assert.notEqual(nonceOf(host), nonceOf(attacker))

    send(host, reg('hub_host_1', { accountId: 'acct-victim-001', allowSameAccountControl: true }))
    send(host, signRegister(victimId, nonceOf(host), 'hub_host_1'))
    // Attacker self-claims the victim's account.
    send(attacker, reg('hub_attacker_1', { accountId: 'acct-victim-001' }))
    await sleep(120)
    const authOk = host.messages.find((m) => m.type === 'register:auth_result')
    assert.equal(authOk?.ok, true)
    assert.equal(authOk.verifiedPublicKeyHex, victimId.publicKeyHex)
    const peersSeen = [...attacker.messages].reverse().find((m) => m.type === WS_TYPES.PEERS_LIST)
    assert.equal(peersSeen.peers.find((p) => p.clientId === 'hub_host_1')?.verifiedPublicKeyHex, victimId.publicKeyHex)
    assert.equal(peersSeen.peers.find((p) => p.clientId === 'hub_attacker_1')?.verifiedPublicKeyHex, '')

    // A signature bound to another connection's nonce is rejected.
    send(attacker, signRegister(victimId, nonceOf(host), 'hub_attacker_1'))
    await sleep(60)
    assert.equal(attacker.messages.find((m) => m.type === 'register:auth_result')?.ok, false)

    // Same self-claimed account never yields sameAccount / autoAccept from a LAN hub.
    send(attacker, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'hub_sess_1', targetClientId: 'hub_host_1', mode: 'control' })
    await sleep(80)
    const incoming = host.messages.find((m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'hub_sess_1')
    assert.ok(incoming)
    assert.equal(incoming.sameAccount, false)
    assert.equal(incoming.autoAccept, false)
    assert.equal(incoming.fromAccountId, '')
    assert.equal(incoming.fromVerifiedPublicKeyHex, '')

    // Hub-originated types cannot be forged through toClientId relaying.
    send(attacker, { type: WS_TYPES.SESSION_INCOMING, toClientId: 'hub_host_1', sessionId: 'forged', autoAccept: true, sameAccount: true })
    send(attacker, { type: WS_TYPES.PEERS_LIST, toClientId: 'hub_host_1', peers: [] })
    // Client-supplied verified key is overwritten by the hub stamp.
    send(attacker, { type: 'channel:rpc', toClientId: 'hub_host_1', requestId: 'r1', action: 'fs:list', fromVerifiedPublicKeyHex: victimId.publicKeyHex })
    await sleep(80)
    assert.equal(host.messages.some((m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'forged'), false)
    assert.equal(host.messages.filter((m) => m.type === WS_TYPES.PEERS_LIST && m.peers?.length === 0).length, 0)
    const relayedRpc = host.messages.find((m) => m.type === 'channel:rpc' && m.requestId === 'r1')
    assert.ok(relayedRpc, 'whitelisted channel:rpc is still relayed (the controlled endpoint authorizes it)')
    assert.equal(relayedRpc.fromClientId, 'hub_attacker_1')
    assert.equal(relayedRpc.fromVerifiedPublicKeyHex, '')

    // clientId takeover: an unverified socket cannot steal a verified clientId.
    imposter = await openWs(lanWs)
    await sleep(40)
    send(imposter, reg('hub_host_1'))
    await sleep(60)
    assert.ok(imposter.messages.some((m) => m.type === 'register:pending' && m.code === 'CLIENT_ID_IN_USE'))
    send(imposter, signRegister(attackerId, nonceOf(imposter), 'hub_host_1'))
    await sleep(60)
    assert.equal(imposter.messages.find((m) => m.type === 'register:auth_result')?.ok, false)
    send(attacker, { type: 'channel:event', toClientId: 'hub_host_1', payload: { type: 'noop', n: 1 } })
    await sleep(60)
    assert.ok(host.messages.some((m) => m.type === 'channel:event' && m.payload?.n === 1), 'victim keeps receiving its traffic')
    assert.equal(imposter.messages.some((m) => m.type === 'channel:event'), false)

    // The real device (same key) can reclaim its clientId from a stale socket.
    reclaim = await openWs(lanWs)
    await sleep(40)
    send(reclaim, reg('hub_host_1'))
    send(reclaim, signRegister(victimId, nonceOf(reclaim), 'hub_host_1'))
    await sleep(120)
    assert.equal(reclaim.messages.find((m) => m.type === 'register:auth_result')?.ok, true)
    assert.ok(reclaim.messages.some((m) => m.type === WS_TYPES.REGISTERED && m.peer?.clientId === 'hub_host_1'))
    send(attacker, { type: 'channel:event', toClientId: 'hub_host_1', payload: { type: 'noop', n: 2 } })
    await sleep(60)
    assert.ok(reclaim.messages.some((m) => m.type === 'channel:event' && m.payload?.n === 2))
    assert.equal(host.ws.readyState === WebSocket.OPEN, false, 'stale verified socket is closed on reclaim')
  } finally {
    closeAll(host, attacker, imposter, reclaim)
    lanHost.dispose()
  }

  // ---------- Signaling server (auth token mode) ----------
  const port = 23446 + Math.floor(Math.random() * 800)
  fs.mkdirSync(path.join(tempHome, 'hub-auth-server'), { recursive: true })
  const proc = await startIsolatedServer(path.join(tempHome, 'hub-auth-server'), port, { EASYREMOTE_AUTH_TOKEN: 'hub-secret-token' })
  const authed = `ws://127.0.0.1:${port}/?token=hub-secret-token`
  let a, b, ssSock, bTwin
  try {
    // /second-screen-ws skips auth, so it must not be able to register or relay.
    ssSock = await openWs(`ws://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_WS}`)
    await sleep(40)
    send(ssSock, reg('ss_intruder'))
    send(ssSock, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'ss_x', targetClientId: 'srv_b', mode: 'control' })
    await sleep(80)
    assert.equal(ssSock.messages.some((m) => m.type === WS_TYPES.REGISTERED), false)

    a = await openWs(authed)
    b = await openWs(authed)
    await sleep(40)
    send(a, reg('srv_a'))
    send(b, reg('srv_b'))
    send(b, signRegister(victimId, nonceOf(b), 'srv_b'))
    await sleep(120)
    const peersAtB = [...b.messages].reverse().find((m) => m.type === WS_TYPES.PEERS_LIST)
    assert.equal(peersAtB.peers.some((p) => p.clientId === 'ss_intruder'), false)

    // No room: WebRTC / forged lifecycle / anonymous tool RPC are not relayed.
    send(a, { type: 'webrtc:offer', toClientId: 'srv_b', sessionId: 'nope', sdp: { type: 'offer', sdp: 'v=0' } })
    send(a, { type: WS_TYPES.SESSION_ACCEPT, toClientId: 'srv_b', sessionId: 'nope' })
    send(a, { type: 'channel:rpc', toClientId: 'srv_b', requestId: 'anon_rpc', action: 'fs:list' })
    send(a, { type: 'channel:event', toClientId: 'srv_b', payload: { type: 'mouse_move', x: 1, y: 1 } })
    await sleep(100)
    assert.equal(b.messages.some((m) => m.type === 'webrtc:offer'), false)
    assert.equal(b.messages.some((m) => m.type === WS_TYPES.SESSION_ACCEPT), false)
    assert.equal(b.messages.some((m) => m.type === 'channel:rpc' || m.type === 'channel:event'), false)
    const denied = a.messages.find((m) => m.type === 'channel:rpc_response' && m.requestId === 'anon_rpc')
    assert.equal(denied?.ok, false)

    // Verified-key sender may reach out-of-session tools (the endpoint decides); stamp carries its key.
    send(b, { type: 'channel:rpc', toClientId: 'srv_a', requestId: 'verified_rpc', action: 'system:metrics' })
    await sleep(80)
    const vr = a.messages.find((m) => m.type === 'channel:rpc' && m.requestId === 'verified_rpc')
    assert.ok(vr)
    assert.equal(vr.fromVerifiedPublicKeyHex, victimId.publicKeyHex)

    // Within an accepted room the session traffic flows; only the controlled peer may accept.
    send(a, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'room_1', targetClientId: 'srv_b', mode: 'control' })
    await sleep(80)
    assert.ok(b.messages.some((m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'room_1'))
    send(a, { type: WS_TYPES.SESSION_ACCEPT, toClientId: 'srv_b', sessionId: 'room_1' })
    await sleep(60)
    assert.equal(b.messages.some((m) => m.type === WS_TYPES.SESSION_ACCEPT && m.sessionId === 'room_1'), false)
    send(b, { type: WS_TYPES.SESSION_ACCEPT, toClientId: 'srv_a', sessionId: 'room_1' })
    await sleep(60)
    assert.ok(a.messages.some((m) => m.type === WS_TYPES.SESSION_ACCEPT && m.sessionId === 'room_1'))
    send(a, { type: 'webrtc:offer', toClientId: 'srv_b', sessionId: 'room_1', sdp: { type: 'offer', sdp: 'v=0' } })
    send(a, { type: 'channel:rpc', toClientId: 'srv_b', requestId: 'room_rpc', action: 'fs:list' })
    await sleep(80)
    assert.ok(b.messages.some((m) => m.type === 'webrtc:offer' && m.sessionId === 'room_1' && m.fromClientId === 'srv_a'))
    assert.ok(b.messages.some((m) => m.type === 'channel:rpc' && m.requestId === 'room_rpc'))

    // Server-side clientId takeover protection.
    bTwin = await openWs(authed)
    await sleep(40)
    send(bTwin, reg('srv_b'))
    await sleep(60)
    assert.ok(bTwin.messages.some((m) => m.type === 'register:pending'))
    send(a, { type: 'channel:event', toClientId: 'srv_b', payload: { type: 'noop', n: 7 } })
    await sleep(60)
    assert.ok(b.messages.some((m) => m.type === 'channel:event' && m.payload?.n === 7))
    assert.equal(bTwin.messages.some((m) => m.type === 'channel:event'), false)
  } finally {
    closeAll(a, b, ssSock, bTwin)
    proc.kill()
  }

  console.log('[PASS] 17. Hub authorization hardening (register PoP, clientId takeover, relay whitelist & room binding, account-free discovery, second-screen-only sockets)')
}

async function testCredentialScopeDiscoveryAndPairingProof() {
  // P0-6: secrets only reach the authority hub
  const sigSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'signalingClient.ts'), 'utf8')
  assert.match(sigSrc, /credentialPolicy[^\n]*=\s*\{ accountToken: false, assistCode: false \}/, 'SignalingClient must default to sending no secrets')
  assert.match(sigSrc, /if \(!this\.credentialPolicy\.accountToken\) delete \(payload as any\)\.accountToken/)
  assert.match(sigSrc, /if \(!this\.credentialPolicy\.assistCode\) delete \(payload as any\)\.assistCode/)
  assert.equal(/send\(\{ type: 'register', \.\.\.this\.registerPayload \}\)/.test(sigSrc), false, 'register must go through buildRegisterMessagePayload')
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appSrc, /const tokenForUrl = authority \? settings\.signalingToken \|\| '' : ''/)
  assert.match(appSrc, /lanClient\.setCredentialPolicy\(\{ accountToken: false, assistCode: true \}\)/)
  assert.match(appSrc, /isAuthoritySignalingUrl\(sigUrl, settingsRef\.current\)/, 'media tunnel must not carry the account token to peer hubs')
  const poolSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'peerTransportPool.ts'), 'utf8')
  assert.equal(/setCredentialPolicy/.test(poolSrc), false, 'peer hub pool clients keep the no-secrets default')

  // P0-7: discovery never auto-moves the primary signaling to a peer hub
  assert.equal(/shouldSwitch[\s\S]{0,200}best\.sameAccountMatch/.test(appSrc), false, 'auto-switch must not trust beacon sameAccountMatch')
  assert.match(appSrc, /isLanOrLocalUrl && Boolean\(best\.isLocalHost\)/)
  const discSrc = fs.readFileSync(path.join(ROOT, 'runtime', 'subsystems', 'lanDiscovery.mjs'), 'utf8')
  assert.equal(/lanIps\.some\(\(ip\) => localIps\.has\(ip\)\)/.test(discSrc), false, 'local host detection must not trust beacon lanIps')
  assert.match(discSrc, /const fromLocal = rinfo\.address === '127\.0\.0\.1' \|\| localIps\.has\(rinfo\.address\)/)
  assert.equal(/a\.sameAccountMatch \? -1 : 1/.test(discSrc), false, 'sameAccountMatch must not drive ranking')

  // P0-8: pairing proves the code with HMAC, never sends it, and authenticates the host
  const devPub = crypto.randomBytes(32).toString('hex')
  const lanHost = new LocalLanHost({
    deviceName: 'Pair-Host',
    osName: 'macos',
    publicKeyHex: crypto.randomBytes(32).toString('hex'),
    fingerprint: 'fp-pair-host',
    allowLanDiscovery: false,
  })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const realFetch = globalThis.fetch
  try {
    const created = lanHost.createPairingCode({ ttlMs: 60_000 })
    let capturedBody = ''
    globalThis.fetch = async (url, init) => {
      capturedBody = String(init?.body || '')
      return realFetch(url, init)
    }
    const claimed = await lanHost.claimRemotePairingCode({
      host: '127.0.0.1',
      port: lanHost.port,
      code: created.code,
      devicePublicKeyHex: devPub,
    })
    globalThis.fetch = realFetch
    assert.equal(claimed.ok, true, `v2 claim should succeed: ${claimed.error || ''}`)
    assert.match(String(claimed.mac2 || ''), /^[a-f0-9]{64}$/)
    const sent = JSON.parse(capturedBody)
    assert.equal(sent.v, 2)
    assert.equal('code' in sent, false, 'claim body must not carry the pairing code')
    assert.equal(capturedBody.includes(created.code), false, 'pairing code must never appear on the wire')
    assert.match(sent.mac, /^[a-f0-9]{64}$/)

    // Wrong code -> rejected without consuming the real one
    const created2 = lanHost.createPairingCode({ ttlMs: 60_000 })
    const wrong = await lanHost.claimRemotePairingCode({ host: '127.0.0.1', port: lanHost.port, code: 'PLRS-AAAA-BBBB', devicePublicKeyHex: devPub })
    assert.equal(wrong.ok, false)
    assert.equal(lanHost.activePairCodes.has(created2.code), true)

    // Forged host: accepts anything but cannot produce mac2 -> claimer refuses
    const fake = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, hostName: 'Evil', hostPublicKeyHex: 'ab'.repeat(32), mac2: 'cd'.repeat(32), inviteBundle: '' }))
      })
    })
    await new Promise((r) => fake.listen(0, '127.0.0.1', r))
    try {
      const forged = await lanHost.claimRemotePairingCode({ host: '127.0.0.1', port: fake.address().port, code: created2.code, devicePublicKeyHex: devPub })
      assert.equal(forged.ok, false, 'host without valid mac2 must not be trusted')
    } finally {
      fake.close()
    }

    // Per-IP rate limit -> 429
    let limited = false
    for (let i = 0; i < 10; i++) {
      const r = await realFetch(`http://127.0.0.1:${lanHost.port}/api/v1/lan/pair/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ v: 2, devicePublicKeyHex: devPub, nonce: crypto.randomBytes(16).toString('hex'), mac: computeClaimMac('PLRS-ZZZZ-ZZZZ', devPub, 'x') }),
      })
      if (r.status === 429) {
        limited = true
        break
      }
    }
    assert.equal(limited, true, 'pair claim endpoint must rate limit per source IP')

    // Repeated failures burn every active code
    lanHost.createPairingCode({ ttlMs: 60_000 })
    for (let i = 0; i < 10; i++) lanHost.recordPairClaimFailure()
    assert.equal(lanHost.activePairCodes.size, 0, 'too many failed claims must invalidate all active codes')
  } finally {
    globalThis.fetch = realFetch
    lanHost.dispose()
  }
  console.log('[PASS] 18. Credential scoping, discovery auto-switch & HMAC pairing proof (no plaintext code, host mac2, rate limit)')
}

async function testSecondScreenAuthAndTopology(tempHome) {
  const send = (client, payload) => client.ws.send(JSON.stringify(payload))
  const closeAll = (...clients) => {
    for (const c of clients) {
      try {
        c?.ws.close()
      } catch {}
    }
  }
  const last = (client, type) => [...client.messages].reverse().find((m) => m.type === type)

  // ---------- LocalLanHost hosts the second screen ----------
  const lanHost = new LocalLanHost({ deviceName: 'SS-Host', osName: 'macos', allowLanDiscovery: false })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const httpBase = `http://127.0.0.1:${lanHost.port}`
  const lanWs = `ws://127.0.0.1:${lanHost.port}`
  let host, rA, rB, rC, hostStreamBad, hostStreamGood
  try {
    assert.equal(lanHost.getStatus().secondScreenHub, true)
    assert.equal((await fetch(`${httpBase}${API_PATHS.SECOND_SCREEN_HTML}`)).status, 200)

    // Session creation: loopback JSON only, no browser Origin; server-minted 128-bit token + hostKey; no auth in link.
    const created = await (
      await fetch(`${httpBase}${API_PATHS.SECOND_SCREEN_SESSION}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'ss_chosen_by_caller', hostClientId: 'ss_host_1', width: 1280, height: 720 }),
      })
    ).json()
    assert.equal(created.ok, true)
    assert.match(created.session.token, /^ss_[0-9a-f]{32}$/)
    assert.notEqual(created.session.token, 'ss_chosen_by_caller')
    assert.match(created.session.hostKey, /^[0-9a-f]{32}$/)
    assert.equal(created.session.lanUrl.includes('auth='), false)
    const withOrigin = await fetch(`${httpBase}${API_PATHS.SECOND_SCREEN_SESSION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ hostClientId: 'x' }),
    })
    assert.equal(withOrigin.status, 403, 'a web page must not be able to create second-screen sessions')
    const ssToken = created.session.token

    host = await openWs(lanWs)
    await sleep(40)
    send(host, { type: WS_TYPES.REGISTER, clientId: 'ss_host_1', codeId: '123456789', name: 'host', os: 'macos', runtime: 'electron' })
    await sleep(60)

    // Token-less join -> pending pair request shown to the local host, not attached to any session.
    rA = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`)
    send(rA, { type: WS_TYPES.SECOND_SCREEN_JOIN, screen: { deviceLabel: 'Living Room TV' } })
    await sleep(80)
    const pendingA = last(rA, WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(pendingA.ok, false)
    assert.equal(pendingA.waiting, true)
    assert.match(String(pendingA.pairCode), /^\d{6}$/)
    const pairReq = last(host, WS_TYPES.SECOND_SCREEN_PAIR_REQUEST)
    assert.ok(pairReq?.pairId, 'host must be asked to approve the receiver')
    assert.equal(pairReq.pairCode, pendingA.pairCode)
    assert.equal(pairReq.deviceLabel, 'Living Room TV')

    // A receiver socket cannot approve anyone; the host can.
    rB = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`)
    send(rB, { type: WS_TYPES.SECOND_SCREEN_PAIR_DECISION, pairId: pairReq.pairId, approve: true })
    await sleep(60)
    assert.equal(rA.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_JOINED && m.ok), false)
    send(host, { type: WS_TYPES.SECOND_SCREEN_PAIR_DECISION, pairId: pairReq.pairId, approve: true, token: ssToken })
    await sleep(80)
    const joinedA = last(rA, WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(joinedA.ok, true, 'approved receiver is attached')
    assert.equal(joinedA.session.token, ssToken)
    assert.ok(host.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_CLIENT_JOINED))

    // Receiver B joins with the token. Receivers cannot impersonate the host.
    send(rB, { type: WS_TYPES.SECOND_SCREEN_JOIN, token: ssToken })
    await sleep(60)
    assert.equal(last(rB, WS_TYPES.SECOND_SCREEN_JOINED)?.ok, true)
    const bBefore = rB.messages.length
    send(rA, { type: WS_TYPES.SECOND_SCREEN_FRAME, token: ssToken, packetType: 3, base64: 'AAAA' })
    send(rA, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: ssToken, message: 'phish' })
    send(rA, { type: WS_TYPES.SECOND_SCREEN_RECONFIGURED, token: ssToken, width: 10, height: 10 })
    await sleep(80)
    assert.equal(
      rB.messages.slice(bBefore).some((m) => [WS_TYPES.SECOND_SCREEN_FRAME, WS_TYPES.SECOND_SCREEN_TOAST, WS_TYPES.SECOND_SCREEN_RECONFIGURED].includes(m.type)),
      false,
      'receiver-sent host messages must be dropped'
    )

    // Input only from joined receivers.
    rC = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`)
    send(rC, { type: WS_TYPES.SECOND_SCREEN_INPUT, token: ssToken, payload: { type: 'mouse_move', x: 1, y: 1 } })
    await sleep(60)
    assert.equal(host.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, 'unjoined socket input is dropped')
    send(rA, { type: WS_TYPES.SECOND_SCREEN_INPUT, token: ssToken, payload: { type: 'mouse_move', x: 2, y: 2 } })
    await sleep(60)
    assert.ok(host.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT && m.payload?.x === 2))

    // RTC signaling flows both ways.
    send(host, { type: WS_TYPES.SECOND_SCREEN_RTC, token: ssToken, receiverId: joinedA.receiverId, signal: { sdp: { type: 'offer' } } })
    send(rA, { type: WS_TYPES.SECOND_SCREEN_RTC, token: ssToken, signal: { sdp: { type: 'answer' } } })
    await sleep(80)
    assert.ok(rA.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_RTC && m.signal?.sdp?.type === 'offer'))
    assert.ok(host.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_RTC && m.signal?.sdp?.type === 'answer'))

    // Host frames reach receivers.
    send(host, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: ssToken, message: 'hello' })
    await sleep(60)
    assert.ok(rB.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_TOAST && m.message === 'hello'))

    // Native host stream needs the hostKey (receivers know the token, not the key).
    hostStreamBad = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_HOST_WS}?ssToken=${ssToken}`)
    hostStreamGood = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_HOST_WS}?ssToken=${ssToken}&ssKey=${created.session.hostKey}`)
    await sleep(80)
    assert.notEqual(hostStreamBad.ws.readyState, WebSocket.OPEN, 'host stream without hostKey is closed')
    assert.equal(hostStreamGood.ws.readyState, WebSocket.OPEN)

    // Host restarts its session (e.g. resolution change): attached receivers follow to the same host's next session,
    // but never to a session of another host.
    lanHost.deleteSecondScreenSession(ssToken)
    await sleep(40)
    const other = lanHost.createSecondScreenSession({ hostClientId: 'someone_else' })
    await sleep(40)
    assert.equal(rB.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_JOINED && m.ok && m.session?.token === other.token), false)
    const next = lanHost.createSecondScreenSession({ hostClientId: 'ss_host_1' })
    await sleep(60)
    assert.ok(rB.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_CLOSED), 'receiver is told the old session closed')
    assert.equal(last(rB, WS_TYPES.SECOND_SCREEN_JOINED)?.session?.token, next.token, 'receiver re-attaches to the same host')
  } finally {
    closeAll(host, rA, rB, rC, hostStreamBad, hostStreamGood)
    lanHost.dispose()
  }

  // ---------- Public/self-hosted server: always requires the session token ----------
  const port = 24446 + Math.floor(Math.random() * 800)
  const srvHome = path.join(tempHome, 'ss-auth-server')
  fs.mkdirSync(srvHome, { recursive: true })
  const proc = await startIsolatedServer(srvHome, port, { EASYREMOTE_AUTH_TOKEN: 'ss-secret' })
  let srvHost, srvForger, srvRecv, srvRecvOk
  try {
    const created = await (
      await fetch(`http://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_SESSION}?token=ss-secret`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostClientId: 'srv_ss_host' }),
      })
    ).json()
    assert.equal(created.ok, true)
    assert.equal(created.session.lanUrl.includes('auth='), false, 'server must not embed its auth token in the receiver link')
    srvRecv = await openWs(`ws://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_WS}`)
    send(srvRecv, { type: WS_TYPES.SECOND_SCREEN_JOIN })
    await sleep(80)
    const j = last(srvRecv, WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(j.ok, false)
    assert.equal(j.error, 'TOKEN_REQUIRED', 'no fallback to the newest session')
    assert.equal('session' in j, false)

    srvRecvOk = await openWs(`ws://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_WS}`)
    send(srvRecvOk, { type: WS_TYPES.SECOND_SCREEN_JOIN, token: created.session.token })
    srvForger = await openWs(`ws://127.0.0.1:${port}/?token=ss-secret`)
    srvHost = await openWs(`ws://127.0.0.1:${port}/?token=ss-secret`)
    await sleep(40)
    send(srvForger, { type: WS_TYPES.REGISTER, clientId: 'srv_forger', codeId: '111111111', name: 'f', os: 'macos', runtime: 'web' })
    send(srvHost, { type: WS_TYPES.REGISTER, clientId: 'srv_ss_host', codeId: '222222222', name: 'h', os: 'macos', runtime: 'electron' })
    await sleep(80)
    send(srvForger, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: created.session.token, message: 'forged' })
    send(srvHost, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: created.session.token, message: 'genuine' })
    await sleep(80)
    assert.equal(srvRecvOk.messages.some((m) => m.message === 'forged'), false, 'non-host peer cannot push to receivers')
    assert.ok(srvRecvOk.messages.some((m) => m.message === 'genuine'))
  } finally {
    closeAll(srvHost, srvForger, srvRecv, srvRecvOk)
    proc.kill()
  }

  // Static: no 32-bit tokens / auth echo left in the hub.
  const hubSrc = fs.readFileSync(path.join(ROOT, 'server', 'modules', 'secondScreenHub.mjs'), 'utf8')
  assert.equal(/randomBytes\(4\)/.test(hubSrc), false)
  assert.equal(/&auth=/.test(hubSrc), false)
  console.log('[PASS] 19. Second screen auth & topology (LAN-hosted hub, host approval pairing, role gate, hostKey, no token fallback)')
}

async function main() {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'er-contract-test-'))
  try {
    testStaticContracts()
    await testConfigStoreProtection(tempHome)
    await testModularServerContracts(tempHome)
    testStateMachines()
    await testSprint1PortScannerAndFrameWindow()
    await testSprint2BinaryTunnelAndLocalActionApi(tempHome)
    await testSprint3PlatformProviderAndRustPty(tempHome)
    await testTrue4kMediaPipelineContracts()
    await testSprint25StabilityAndWeakNet()
    await testPhase2MultiSessionPwaAndTransfer()
    await testPhase3DaemonWindowsFecAndRelayScheduler(tempHome)
    await testZeroServerFoundation(tempHome)
    await testSessionLifecycleHardening(tempHome)
    testUniversalControlCoexistenceAndIdleHygiene()
    await testPluginCenterAndUniversalControl(tempHome)
    await testAirDropLanHostAndUnifiedMesh(tempHome)
    await testHubAuthorizationHardening(tempHome)
    await testCredentialScopeDiscoveryAndPairingProof()
    await testSecondScreenAuthAndTopology(tempHome)
    console.log('ALL CONTRACT & REGRESSION TESTS PASSED!')
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('CONTRACT SUITE FAILED:', err)
  process.exit(1)
})
