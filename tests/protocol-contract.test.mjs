import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from '../node_modules/ws/index.js'
import { createPlatformProvider } from '../runtime/native/platformProvider.mjs'
import { FrameWindow } from '../runtime/subsystems/chromeController.mjs'
import { getLocalIpv4Info, hashAccountForDiscovery } from '../runtime/subsystems/lanDiscovery.mjs'
import { REGISTER_AUTH_AUDIENCE, buildRegisterChallengeSessionId } from '../shared/hubAuth.mjs'
import { computeClaimMac } from '../shared/pairingProof.mjs'
import {
  WS_AUTH_PROTOCOL,
  buildWsAuthHeaders,
  buildWsAuthProtocols,
  parseWsAuthProtocols,
  splitWsAuthUrl,
  stripWsAuthUrl,
} from '../shared/wsAuth.mjs'
import { LocalLanHost } from '../runtime/subsystems/localLanHost.mjs'
import {
  buildPeerIndex,
  peerTier,
  projectPeer,
  resolvePath,
  sanitizeWatchKeys,
  visiblePeersFor,
} from '../shared/hub/peerVisibility.mjs'
import { createWindowLimiter } from '../shared/hub/rateLimit.mjs'
import { scanListeningPorts } from '../runtime/subsystems/portScanner.mjs'
import {
  classifyTargetIp,
  collapsePortRuns,
  createLanScanner,
  findAdminPages,
  isHostInSubnets,
  listScanSubnets,
  scanHosts,
  subnetHosts,
  wakeOnLan,
} from '../runtime/subsystems/lanScanner.mjs'
import { NAS_PROFILE_PORTS, MAX_PROFILE_PORTS, classifyNas, normalizeMac, pageMatchesBrand, parseArpTable } from '../shared/nasFingerprint.mjs'
import { RustPtyClient } from '../runtime/subsystems/rustPtyClient.mjs'
import { TmuxController } from '../runtime/subsystems/tmuxController.mjs'
import {
  DEFAULT_STUN_POOL,
  getDefaultIceServers,
  getDefaultStunIceServers,
  resolveBackboneNodes,
} from '../shared/endpoints.mjs'
import {
  API_PATHS,
  ERROR_CODES,
  RPC_ACTIONS,
  WS_TYPES,
  buildLocalAbilityMap,
  negotiateSessionCapabilities,
} from '../shared/protocol.mjs'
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
  getTrustedPeer,
} from '../shared/peerTrust.mjs'
import {
  capPermissionForRuntime,
  isControlAllowed,
  isRpcAllowed,
  minPermission,
  modeForPermission,
  permissionForMode,
} from '../shared/trustPermission.mjs'
import {
  computeDeviceShortCode,
  getAccountDeviceCert,
  noteRevokedDeviceKey,
  saveAccountDeviceCert,
  signDeviceProof,
  verifyAccountDeviceCert,
  verifyControllerAccountCert,
} from '../shared/accountDeviceCert.mjs'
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
      } else {
        console.log('[SKIP] 15a. Media engine --list-windows (native/bin/easyremote-media-engine): binary is not built')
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

    // Inject a storage failure using this server's disposable database.
    const db = new DatabaseSync(path.join(tempHome, 'polaris.sqlite'))
    try {
      db.exec('ALTER TABLE update_manifests RENAME TO update_manifests_unavailable')
      try {
        const failed = await fetch(`${base}${API_PATHS.UPDATE_MANIFEST}`, { signal: AbortSignal.timeout(5000) })
          .catch((error) => ({ transportError: error.cause?.code || error.name }))
        assert.equal(failed.status, 500, `An unexpected handler exception returns HTTP 500 (${failed.transportError || 'HTTP response'})`)
        assert.deepEqual(await failed.json(), { ok: false, error: 'Internal server error' })
        const next = await fetch(`${base}${API_PATHS.HEALTH}`, { signal: AbortSignal.timeout(5000) })
        assert.equal(next.status, 200, 'The same server still responds after a handler exception')
        assert.equal((await next.json()).ok, true)
      } finally {
        db.exec('ALTER TABLE update_manifests_unavailable RENAME TO update_manifests')
      }
    } finally {
      db.close()
    }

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
  // Session first, display only once a receiver joins: waiting -> provisioning -> streaming -> waiting (last left).
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.WAITING_RECEIVER).ok, false)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.PROVISIONING).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.WAITING_RECEIVER).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STREAMING_NATIVE).ok, false)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.RECONFIGURING).ok, false)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.PROVISIONING).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STREAMING_NATIVE).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.WAITING_RECEIVER).ok, true)
  assert.equal(ssFsm.transition(SECOND_SCREEN_STATES.STOPPING).ok, true)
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
    let scanRes = await scanListeningPorts({ forceRefresh: true })
    assert.equal(scanRes.ok, true)
    // The HTTP probe has a 1 s budget; on a loaded machine (several suites or builds at once) a probe can miss it and
    // the port is classified as plain TCP. Rescan once so this checks classification, not machine load.
    if (scanRes.services.find((s) => s.port === testPort)?.protocol !== 'http') {
      scanRes = await scanListeningPorts({ forceRefresh: true })
      assert.equal(scanRes.ok, true)
    }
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
  // The engine is a Swift binary on ScreenCaptureKit/VideoToolbox: it only builds and runs on macOS,
  // so the live probe is skipped elsewhere (e.g. the Linux CI runner). Static contracts below still run.
  if (process.platform === 'darwin') {
    const mediaBin = path.join(ROOT, 'native', 'bin', 'easyremote-media-engine')
    assert.equal(fs.existsSync(mediaBin), true, 'Expected compiled easyremote-media-engine binary')
    const probeRaw = execFileSync(mediaBin, ['--probe'], { encoding: 'utf8' })
    const probeJson = JSON.parse(probeRaw.trim())
    assert.equal(probeJson.ok, true)
    assert.equal(probeJson.engine, 'ScreenCaptureKit+VideoToolbox')
    assert.ok(Array.isArray(probeJson.codecs) && probeJson.codecs.includes('hevc_444'))
    assert.ok(probeJson.codecs.includes('hevc_hdr10'))
    console.log('[PASS] 8a. Live media engine probe (VideoToolbox --probe: hevc_444, hevc_hdr10)')
  } else {
    console.log(`[SKIP] 8a. Live media engine probe (VideoToolbox --probe): macOS-only Swift engine, platform is ${process.platform}`)
  }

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
  // lanOnly private-range coverage (10/8, 172.16/12, 192.168/16) is a behavior test in relay-pool.test.mjs (Relay 2).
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

  console.log('[PASS] 8. True 4K pipeline static contracts (Retina 4K capture, HEVC priority, WebGL2 CAS, binary 400KB framing)')
}

async function loadNativeMediaTransport() {
  return loadTsModule('src/services/nativeMediaTransport.ts')
}

/** Transpiles a self-contained src/*.ts module (only ../../shared/*.mjs runtime imports) and imports it. */
async function loadTsModule(relPath) {
  const ts = require('typescript')
  const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  // Resolve every ../../shared/*.mjs import against the repo (data: URLs have no base for relative specifiers).
  const resolvedText = outputText.replace(/['"]\.\.\/\.\.\/shared\/([A-Za-z0-9_-]+\.mjs)['"]/g, (_m, file) =>
    JSON.stringify(pathToFileURL(path.join(ROOT, 'shared', file)).href)
  )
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
  // WS media tunnel only once the session is on the WS relay (force relay, or a zero-UDP plan without TURN-TLS).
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
  assert.match(appCtxSrc, /const isSelfDeviceTarget = useCallback/)
  // P2 (D1a): the local loopback self-test is gone; a self target is refused, never previewed.
  assert.doesNotMatch(appCtxSrc, /isLoopback\b|startLocalLoopbackStream|loop_\$\{/)
  assert.doesNotMatch(rtcSrc, /loopbackSenderPc|startLocalLoopback/)
  assert.match(appCtxSrc, /if \(isSelfDeviceTarget\(device\)\) \{\s*pushToast\('warning', '当前为本机设备，不支持远程控制自己'\)/)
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
  // Display-size steps shared by the iOS controller and the wireless second screen: 480 / 540 / 648 pt short side.
  for (const [factor, shortSide] of [[0.889, 480], [1, 540], [1.2, 648]]) {
    const step = computeMobileControllerDisplaySpec({ cssWidth: 430, cssHeight: 717, dpr: 3, sizeFactor: factor })
    assert.equal(step.logicalWidth, shortSide)
    assert.ok(Math.abs(step.logicalHeight / step.logicalWidth - 717 / 430) < 0.02)
  }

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
  // Server peer_disconnect teardown and displaced-room drop: behavior test 21.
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
  // Server reconnect grace and session resume: behavior test 21.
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
  await import('./tailscale-status.test.mjs')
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
    // HostAgent only spawns the native media engine on macOS and Windows; elsewhere (e.g. the Linux CI
    // runner) it refuses up front, so the spawn race can only be exercised on those hosts.
    if (process.platform === 'darwin' || process.platform === 'win32') {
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
      console.log('[PASS] 13a. HostAgent generation mutex (start/stop spawn race, sibling stream switch, dispose)')
    } else {
      const refused = await agent.startNativeMediaStream({ streamId: 'main-remote', captureAudio: true })
      assert.equal(refused.ok, false)
      assert.equal(refused.error, 'native_media_engine_unsupported_platform')
      assert.equal(agent.mediaStreams.size, 0)
      console.log(`[SKIP] 13a. HostAgent generation mutex (spawn race): native media engine is macOS/Windows-only, platform is ${process.platform}`)
      console.log('[PASS] 13b. HostAgent refuses native media streams on an unsupported platform')
    }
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

  console.log('[PASS] 13. Session enter/exit hardening (fullscreen queue & adaptive audio)')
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
    // The host side is this device's app over IPC (D1b); the controller is a real LAN socket.
    const hostClient = attachSelfClient(lanHost)
    const ctrlClient = await openWs(wsUrl)
    try {
      await sleep(80)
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

      for (const client of [hostClient, ctrlClient]) {
        assert.ok(!client.messages.some((m) => m.type === WS_TYPES.PEERS_LIST), 'endpoint registration sends no peer list')
      }
      const ctrlRegistered = ctrlClient.messages.find((m) => m.type === WS_TYPES.REGISTERED)
      assert.equal(ctrlRegistered?.endpoint, 1)
      assert.equal(ctrlRegistered?.host?.clientId, 'er_lan_host_1')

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
  // P3: ICE servers / policy come only from the media path plan (tests/path-selector.test.mjs covers the matrix).
  assert.match(rtcSrc, /selectMediaPath\(/)
  assert.match(rtcSrc, /iceTransportPolicy: plan\.iceTransportPolicy/)
  assert.doesNotMatch(rtcSrc, /isLanUrl\(|resolveRtcConfig\(|fallbackIceEndpoint/)
  // TURN credentials only from the authority endpoint, never from the signaling hub itself.
  assert.doesNotMatch(rtcSrc, /fetchIceServersFrom\(\s*this\.signaling\.getHttpBaseUrl\(\)/)
  const appCtxSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appCtxSrc, /PeerTransportPool/)
  // P4 (D1b): the app reaches its own LAN hub over IPC, never as a 127.0.0.1 WebSocket client.
  assert.match(appCtxSrc, /const lanClient = new IpcHubClient\(\)/)
  assert.doesNotMatch(appCtxSrc, /new SignalingClient\(\s*`ws:\/\/127\.0\.0\.1/)
  assert.match(appCtxSrc, /lanClient\.onMessage[\s\S]*?msg\.type\s*===\s*'relay:channel'/)
  // CLI local actions arrive over the LAN hub's IPC channel too.
  assert.match(appCtxSrc, /lanClient\.onMessage[\s\S]*?msg\.type === 'local:action'[\s\S]*?sendSignalingMessage: \(payload\) => lanClient\.send\(payload\)/)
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

/** Shared helpers for hub (server / LocalLanHost) protocol tests. */
/**
 * This device's own app attached to a LocalLanHost over the IPC self peer (D1b), wrapped in the same
 * `{ ws.send(json), messages }` shape as an openWs() client so hub tests read the same either way.
 */
function attachSelfClient(lanHost) {
  const messages = []
  const att = lanHost.attachSelfPeer({
    deliver: (obj) => messages.push(JSON.parse(JSON.stringify(obj))),
    onClosed: (reason) => messages.push({ type: '__self_closed', reason }),
  })
  return {
    attachId: att.attachId,
    messages,
    ws: {
      send: (raw) => lanHost.selfSend(att.attachId, JSON.parse(raw)),
      close: () => lanHost.detachSelfPeer(att.attachId),
    },
  }
}

function hubTestKit(tempHome) {
  const plainEncrypt = (s) => `plain:${Buffer.from(String(s), 'utf8').toString('base64')}`
  const plainDecrypt = (s) =>
    String(s || '').startsWith('plain:') ? Buffer.from(s.slice(6), 'base64').toString('utf8') : String(s || '')
  const mkId = (name) => {
    const dir = path.join(tempHome, `hub-auth-${name}`)
    fs.mkdirSync(dir, { recursive: true })
    return loadOrCreateDeviceIdentity({ baseDir: dir, encryptSecret: plainEncrypt, decryptSecret: plainDecrypt })
  }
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
  return { mkId, signRegister, nonceOf, send, reg, closeAll }
}

/**
 * Hub authorization hardening (P0-3 LocalLanHost / P0-4 signaling server):
 * register proof-of-possession, clientId takeover protection, forwarding whitelist, no hub-granted autoAccept,
 * account-free discovery, room-bound relaying and second-screen-only sockets.
 */
async function testHubAuthorizationHardening(tempHome) {
  const { mkId, signRegister, nonceOf, send, reg, closeAll } = hubTestKit(tempHome)
  const victimId = mkId('victim')
  const attackerId = mkId('attacker')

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
  let host, attacker, bystander, imposter, reclaim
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

    // P5 (D1): the host is this device's own app (IPC self peer); every socket is a visitor that reaches only it.
    const bystanderId = mkId('bystander')
    host = attachSelfClient(lanHost)
    attacker = await openWs(lanWs)
    bystander = await openWs(lanWs)
    await sleep(60)
    assert.match(nonceOf(attacker), /^[a-f0-9]{32}$/, 'welcome must carry a per-connection registerNonce')
    assert.notEqual(nonceOf(attacker), nonceOf(bystander))

    send(host, reg('hub_host_1', { accountId: 'acct-victim-001', allowSameAccountControl: true, publicKeyHex: victimId.publicKeyHex }))
    // Attacker self-claims the victim's account.
    send(attacker, reg('hub_attacker_1', { accountId: 'acct-victim-001' }))
    send(bystander, reg('hub_bystander_1'))
    send(bystander, signRegister(bystanderId, nonceOf(bystander), 'hub_bystander_1'))
    await sleep(120)
    assert.equal(lanHost.wsPeers.get('hub_host_1').meta.verifiedPublicKeyHex, victimId.publicKeyHex)
    assert.equal(bystander.messages.find((m) => m.type === 'register:auth_result')?.ok, true)
    const endpointHost = attacker.messages.find((m) => m.type === WS_TYPES.REGISTERED)?.host
    assert.equal(endpointHost?.clientId, 'hub_host_1')
    assert.equal(endpointHost.verifiedPublicKeyHex, victimId.publicKeyHex)

    // A signature bound to another connection's nonce is rejected.
    send(attacker, signRegister(victimId, nonceOf(bystander), 'hub_attacker_1'))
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

    // Visitors never reach each other, and nothing is looked up beyond this device.
    send(attacker, { type: 'channel:event', toClientId: 'hub_bystander_1', payload: { type: 'noop', n: 9 } })
    send(attacker, { type: 'channel:rpc', toClientId: 'hub_bystander_1', requestId: 'r_v2v', action: 'fs:list' })
    send(attacker, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'v2v', targetClientId: 'hub_bystander_1', mode: 'control' })
    send(attacker, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'v2v_code', targetCodeId: '999 999 999', mode: 'control' })
    await sleep(80)
    assert.equal(bystander.messages.some((m) => /^(channel:|session:)/.test(m.type)), false)
    assert.equal(attacker.messages.find((m) => m.type === 'channel:rpc_response' && m.requestId === 'r_v2v')?.ok, false)
    for (const sid of ['v2v', 'v2v_code']) {
      assert.equal(attacker.messages.find((m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === sid)?.code, 'TARGET_OFFLINE')
    }
    // A visitor cannot accept on the device's behalf, nor change its own listed status or assist code.
    send(attacker, { type: WS_TYPES.SESSION_ACCEPT, toClientId: 'hub_bystander_1', sessionId: 'hub_sess_1' })
    send(attacker, { type: 'update_peer', name: 'Renamed', status: 'controlled', assistCode: 'HACK00' })
    await sleep(60)
    assert.equal(lanHost.lanSessions.size, 0)
    const attackerMeta = lanHost.wsPeers.get('hub_attacker_1').meta
    assert.equal(attackerMeta.name, 'Renamed')
    assert.equal(attackerMeta.status, 'online')
    assert.equal(attackerMeta.assistCode, '')
    // The device's own accept marks it controlled and every visitor is told, with who and since when.
    send(host, { type: WS_TYPES.SESSION_ACCEPT, toClientId: 'hub_attacker_1', sessionId: 'hub_sess_1' })
    await sleep(60)
    const upd = [...bystander.messages].reverse().find((m) => m.type === 'host:update')
    assert.ok(!bystander.messages.some((m) => m.type === WS_TYPES.PEERS_LIST), 'descriptor updates send no peer list')
    assert.equal(upd?.host?.status, 'controlled')
    assert.equal(upd?.host?.controlledByClientId, 'hub_attacker_1')

    // clientId takeover: an unverified socket cannot steal a verified visitor's clientId.
    imposter = await openWs(lanWs)
    await sleep(40)
    send(imposter, reg('hub_bystander_1'))
    await sleep(60)
    assert.ok(imposter.messages.some((m) => m.type === 'register:pending' && m.code === 'CLIENT_ID_IN_USE'))
    send(imposter, signRegister(attackerId, nonceOf(imposter), 'hub_bystander_1'))
    await sleep(60)
    assert.equal(imposter.messages.find((m) => m.type === 'register:auth_result')?.ok, false)
    send(host, { type: 'channel:event', toClientId: 'hub_bystander_1', payload: { type: 'noop', n: 1 } })
    await sleep(60)
    assert.ok(bystander.messages.some((m) => m.type === 'channel:event' && m.payload?.n === 1), 'visitor keeps receiving its traffic')
    assert.equal(imposter.messages.some((m) => m.type === 'channel:event'), false)

    // The real device (same key) can reclaim its clientId from a stale socket.
    reclaim = await openWs(lanWs)
    await sleep(40)
    send(reclaim, reg('hub_bystander_1'))
    send(reclaim, signRegister(bystanderId, nonceOf(reclaim), 'hub_bystander_1'))
    await sleep(120)
    assert.equal(reclaim.messages.find((m) => m.type === 'register:auth_result')?.ok, true)
    assert.ok(reclaim.messages.some((m) => m.type === WS_TYPES.REGISTERED && m.peer?.clientId === 'hub_bystander_1'))
    send(host, { type: 'channel:event', toClientId: 'hub_bystander_1', payload: { type: 'noop', n: 2 } })
    await sleep(60)
    assert.ok(reclaim.messages.some((m) => m.type === 'channel:event' && m.payload?.n === 2))
    assert.equal(bystander.ws.readyState === WebSocket.OPEN, false, 'stale verified socket is closed on reclaim')
  } finally {
    closeAll(attacker, bystander, imposter, reclaim)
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
    // A public /health on a token-protected hub names no registered device.
    const anonHealth = await (await fetch(`http://127.0.0.1:${port}${API_PATHS.HEALTH}`)).json()
    assert.equal(anonHealth.authenticated, false)
    assert.equal('hostPeer' in anonHealth, false, 'anonymous /health must not expose a device')
    assert.equal('directEndpoints' in anonHealth, false, 'anonymous /health must not expose endpoints')
    const tokHealth = await (await fetch(`http://127.0.0.1:${port}${API_PATHS.HEALTH}`, { headers: { Authorization: 'Bearer hub-secret-token' } })).json()
    assert.equal(tokHealth.authenticated, true)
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
  // SignalingClient secret-free register by default: behavior test 22.
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  const migration = appSrc.slice(appSrc.indexOf('const peerLanHubCheckedRef'), appSrc.indexOf('const refreshPeerTrustState'))
  assert.match(migration, /activeBackboneNodeId: cloud \? cloud.id : 'node-lan'/)
  assert.doesNotMatch(migration, /pushToast\(/, 'startup migration must not show the retired LAN notice')

  assert.match(appSrc, /const tokenForUrl = authority \? settings\.signalingToken \|\| '' : ''/)
  // P4 (D1b): the assist code only reaches this device's own hub over IPC; no socket client is told to send it
  // unless it is the authority hub.
  assert.doesNotMatch(appSrc, /lanClient\.setCredentialPolicy/)
  assert.doesNotMatch(appSrc, /assistCode: (?:initialAuthority|authority) \|\| isLoopbackHubUrl/)
  const ipcHubSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'ipcHubClient.ts'), 'utf8')
  assert.match(ipcHubSrc, /setCredentialPolicy\(\{ accountToken: false, assistCode: true \}\)/)
  assert.match(appSrc, /if \(!clean \|\| !isAuthorityHubOrigin\(clean, s\)\) return clean/, 'tunnel URLs carry credentials only for the authority hub')
  assert.match(appSrc, /const hostWsUrl = buildBareTunnelWsUrl\(/, 'the host tunnel URL sent to a peer device is bare')
  const poolSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'peerTransportPool.ts'), 'utf8')
  assert.equal(/setCredentialPolicy/.test(poolSrc), false, 'peer hub pool clients keep the no-secrets default')

  // P0-7 / P5 (D1): discovery never moves the primary signaling; it only refreshes the LAN device list.
  const discoverSrc = appSrc.slice(appSrc.indexOf('const discoverLanSignaling = useCallback('), appSrc.indexOf('const lastStunProbeAtRef'))
  assert.match(discoverSrc, /switched: false/)
  assert.equal(/signalingUrl/.test(discoverSrc), false, 'discovery must not touch the main signaling')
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
    const legacyClaim = await fetch(`http://localhost:${lanHost.port}/api/v1/lan/pair/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: created.code, devicePublicKeyHex: devPub }),
    })
    assert.equal(legacyClaim.status, 400, 'even a valid code cannot authorize a plaintext device claim')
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
  // A LAN endpoint without receiver trust must still reject both legacy socket roles.
  const lanHost = new LocalLanHost({ deviceName: 'SS-Host', osName: 'macos', allowLanDiscovery: false })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const httpBase = `http://127.0.0.1:${lanHost.port}`
  const lanWs = `ws://127.0.0.1:${lanHost.port}`
  let host, receiver, stream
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
    assert.equal('hostKey' in created.session, false)
    assert.equal(new URL(created.session.lanUrl).searchParams.has('token'), false)
    assert.equal(created.session.lanUrl.includes('auth='), false)
    const withOrigin = await fetch(`${httpBase}${API_PATHS.SECOND_SCREEN_SESSION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ hostClientId: 'x' }),
    })
    assert.equal(withOrigin.status, 403, 'a web page must not be able to create second-screen sessions')
    const ssToken = created.session.token

    host = attachSelfClient(lanHost)
    send(host, { type: WS_TYPES.REGISTER, clientId: 'ss_host_1', codeId: '123456789', name: 'host', os: 'macos', runtime: 'electron' })
    await sleep(60)

    receiver = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`)
    for (const token of ['', ssToken]) {
      receiver.messages.length = 0
      send(receiver, { type: WS_TYPES.SECOND_SCREEN_JOIN, token })
      await sleep(80)
      const reply = last(receiver, WS_TYPES.SECOND_SCREEN_JOINED)
      assert.equal(reply?.error, 'UPGRADE_REQUIRED')
      assert.equal(reply.pairCode, undefined)
      assert.equal(last(host, WS_TYPES.SECOND_SCREEN_PAIR_REQUEST), undefined)
    }
    stream = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_HOST_WS}?ssToken=${ssToken}`)
    await sleep(80)
    assert.notEqual(stream.ws.readyState, WebSocket.OPEN)
  } finally {
    closeAll(host, receiver, stream)
    lanHost.dispose()
  }

  // ---------- Public/self-hosted server: always requires the session token ----------
  const port = 24446 + Math.floor(Math.random() * 800)
  const srvHome = path.join(tempHome, 'ss-auth-server')
  fs.mkdirSync(srvHome, { recursive: true })
  const hubCredential = crypto.randomUUID()
  const proc = await startIsolatedServer(srvHome, port, { EASYREMOTE_AUTH_TOKEN: hubCredential })
  let sessionLogs = ''
  for (const pipe of [proc.stdout, proc.stderr]) pipe.on('data', (chunk) => { sessionLogs += chunk })
  const page = await fetch(`http://localhost:${port}${API_PATHS.SECOND_SCREEN_HTML}`)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  let srvHost, srvForger, srvRecv, srvRecvOk
  try {
    const created = await (
      await fetch(`http://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_SESSION}?token=${hubCredential}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostClientId: 'srv_ss_host' }),
      })
    ).json()
    assert.equal(created.ok, true)
    assert.equal(created.session.lanUrl.includes('auth='), false, 'server must not embed its auth token in the receiver link')
    assert.ok(created.session.hostKey, 'cloud session still issues a distinct host stream credential')
    assert.equal(new URL(created.session.lanUrl).searchParams.get('token'), created.session.token)
    const hostUrl = new URL(API_PATHS.SECOND_SCREEN_HOST_WS, `ws://localhost:${port}`)
    hostUrl.searchParams.set('ssToken', created.session.token)
    const openHostStream = () => new WebSocket(hostUrl, { headers: { Authorization: `Bearer ${hubCredential}` } })
    const noKey = openHostStream()
    const denied = new Promise((resolve, reject) => noKey.once('close', resolve).once('error', reject))
    hostUrl.searchParams.set('ssKey', created.session.hostKey)
    assert.equal(await denied, 4004)
    srvRecv = await openWs(`ws://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_WS}`)
    send(srvRecv, { type: WS_TYPES.SECOND_SCREEN_JOIN })
    await sleep(80)
    const j = last(srvRecv, WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(j.ok, false)
    assert.equal(j.error, 'TOKEN_REQUIRED', 'no fallback to the newest session')
    assert.equal('session' in j, false)
    // P7: the server does not run the receiver handshake (cloud second screen stays on the token path).
    const rhm = await import('../shared/receiverHandshake.mjs')
    const v2Hello = rhm.createReceiverHello({ key: rhm.generateP256Identity() }).hello
    send(srvRecv, { type: WS_TYPES.SECOND_SCREEN_HELLO, ...v2Hello })
    await sleep(80)
    assert.equal(last(srvRecv, WS_TYPES.SECOND_SCREEN_JOINED).error, 'V2_UNSUPPORTED')
    const srvHealth = await (await fetch(`http://127.0.0.1:${port}/health?token=${hubCredential}`)).json()
    assert.equal(srvHealth.capabilities.secondScreenLegacy, 1, 'compatibility switch defaults on in P7')

    srvRecvOk = await openWs(`ws://127.0.0.1:${port}${API_PATHS.SECOND_SCREEN_WS}`)
    send(srvRecvOk, { type: WS_TYPES.SECOND_SCREEN_JOIN, token: created.session.token })
    srvForger = await openWs(`ws://127.0.0.1:${port}/?token=${hubCredential}`)
    srvHost = await openWs(`ws://127.0.0.1:${port}/?token=${hubCredential}`)
    await sleep(40)
    send(srvForger, { type: WS_TYPES.REGISTER, clientId: 'srv_forger', codeId: '111111111', name: 'f', os: 'macos', runtime: 'web' })
    send(srvHost, { type: WS_TYPES.REGISTER, clientId: 'srv_ss_host', codeId: '222222222', name: 'h', os: 'macos', runtime: 'electron' })
    await sleep(80)
    send(srvForger, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: created.session.token, message: 'forged' })
    send(srvHost, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: created.session.token, message: 'genuine' })
    await sleep(80)
    assert.equal(srvRecvOk.messages.some((m) => m.message === 'forged'), false, 'non-host peer cannot push to receivers')
    assert.ok(srvRecvOk.messages.some((m) => m.message === 'genuine'))
    const withKey = openHostStream()
    try {
      await new Promise((resolve, reject) => withKey.once('open', resolve).once('error', reject))
      const received = []
      withKey.on('message', raw => received.push(JSON.parse(raw.toString())))
      send(srvRecvOk, { type: WS_TYPES.SECOND_SCREEN_INPUT, token: created.session.token,
        receiverKey: 'claimed-tv-key', payload: { type: 'key_event', code: 'KeyA', action: 'down' } })
      const frame = Buffer.from([3, 42, 17])
      withKey.send(frame)
      await sleep(100)
      assert.ok(srvRecvOk.messages.some((m) => m.binary && m.buf.equals(frame)), 'authorized host stream delivers the frame')
      assert.equal([...received, ...srvHost.messages].some(m => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, 'cloud token viewer cannot send input to either host transport')
      assert.ok(!srvRecv.messages.some((m) => m.binary), 'unjoined receiver cannot see frames')
      send(srvHost, { type: WS_TYPES.SECOND_SCREEN_ERROR, token: created.session.token,
        message: `capture failed ${created.session.token} ${created.session.hostKey}` })
      await sleep(80)
      const failure = last(srvRecvOk, WS_TYPES.SECOND_SCREEN_ERROR)
      assert.match(failure.message, /capture failed/)
      assert.match(sessionLogs, /first binary frame session=/)
      for (const secret of [created.session.token, created.session.hostKey]) {
        assert.ok(!sessionLogs.includes(secret))
        assert.ok(!JSON.stringify(failure).includes(secret))
      }
    } finally {
      withKey.close()
    }
    const joined = last(srvRecvOk, WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(joined.ok, true)
    send(srvHost, { type: WS_TYPES.SECOND_SCREEN_RTC, token: created.session.token, receiverId: joined.receiverId, signal: { sdp: { type: 'offer' } } })
    send(srvRecvOk, { type: WS_TYPES.SECOND_SCREEN_RTC, token: created.session.token, signal: { sdp: { type: 'answer' } } })
    send(srvRecvOk, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: created.session.token, message: 'wrong-role' })
    await sleep(80)
    assert.equal(last(srvRecvOk, WS_TYPES.SECOND_SCREEN_RTC)?.signal?.sdp?.type, 'offer')
    assert.equal(last(srvHost, WS_TYPES.SECOND_SCREEN_RTC)?.signal?.sdp?.type, 'answer')
    assert.ok(!srvRecvOk.messages.some((m) => m.message === 'wrong-role'))

  } finally {
    closeAll(srvHost, srvForger, srvRecv, srvRecvOk)
    proc.kill()
  }

  // Compatibility switch off on the server: the token join is refused with UPGRADE_REQUIRED.
  const offPort = 25300 + Math.floor(Math.random() * 600)
  const offHome = path.join(tempHome, 'ss-legacy-off')
  fs.mkdirSync(offHome, { recursive: true })
  const offProc = await startIsolatedServer(offHome, offPort, { EASYREMOTE_AUTH_TOKEN: 'ss-secret', POLARIS_LEGACY_SECOND_SCREEN: '0' })
  let offRecv
  try {
    const offHealth = await (await fetch(`http://127.0.0.1:${offPort}/health?token=ss-secret`)).json()
    assert.equal(offHealth.capabilities.secondScreenLegacy, 0)
    const offCreated = await (
      await fetch(`http://127.0.0.1:${offPort}${API_PATHS.SECOND_SCREEN_SESSION}?token=ss-secret`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostClientId: 'srv_ss_host' }),
      })
    ).json()
    offRecv = await openWs(`ws://127.0.0.1:${offPort}${API_PATHS.SECOND_SCREEN_WS}`)
    send(offRecv, { type: WS_TYPES.SECOND_SCREEN_JOIN, token: offCreated.session.token })
    await sleep(80)
    assert.equal(last(offRecv, WS_TYPES.SECOND_SCREEN_JOINED).error, 'UPGRADE_REQUIRED')
  } finally {
    closeAll(offRecv)
    offProc.kill()
  }

  // Edge relays: the installable manifest never echoes credentials either.
  // The commercial worker lives under private/, which scripts/sync-public-repo.mjs omits from the public repo.
  for (const rel of ['deploy/cloudflare-edge/src/index.ts', 'private/commercial/cloudflare-edge-index.ts']) {
    if (rel.startsWith('private/') && !fs.existsSync(path.join(ROOT, 'private'))) {
      console.log(`[SKIP] 19a. Edge relay manifest credential echo (${rel}): private/ is not present (open-source snapshot)`)
      continue
    }
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, rel), 'utf8'), /second-screen\?auth=/, rel)
  }

  // Static: no 32-bit tokens / auth echo left in the hub.
  const hubSrc = fs.readFileSync(path.join(ROOT, 'server', 'modules', 'secondScreenHub.mjs'), 'utf8')
  assert.equal(/randomBytes\(4\)/.test(hubSrc), false)
  assert.equal(/&auth=/.test(hubSrc), false)
  console.log('[PASS] 19. Second screen auth & topology (LAN-hosted hub, host approval pairing, role gate, hostKey, no token fallback)')
}

/**
 * A P7 v2 receiver in Node: hello -> challenge -> auth, then sealed records only. Collects every opened control
 * message in `messages` and every opened binary payload in `frames`; `raw` keeps the records as received.
 */
async function openV2Receiver(url, key, { runtime = 'web', keyProtection = 'software', name = 'Test receiver', pinnedHostPub = '' } = {}) {
  const rh = await import('../shared/receiverHandshake.mjs')
  const tc = await import('../shared/tunnelCrypto.mjs')
  const ws = new WebSocket(url)
  const r = { ws, messages: [], frames: [], raw: [], clear: [], closed: null, code: '', hostPub: '', cipher: null, failed: null }
  const { hello, pending } = rh.createReceiverHello({ key, runtime, keyProtection, name, screen: { deviceLabel: name, cssWidth: 1280, cssHeight: 720 } })
  ws.on('message', (data, isBinary) => {
    const buf = Buffer.from(data)
    if (!isBinary) {
      const msg = JSON.parse(buf.toString('utf8'))
      r.clear.push(msg)
      if (msg.type === WS_TYPES.SECOND_SCREEN_CHALLENGE) {
        const ans = rh.answerHostChallenge({ pending, challenge: msg, pinnedHostPub })
        if (!ans.ok) {
          r.failed = ans.reason
          ws.close()
          return
        }
        r.code = ans.code
        r.hostPub = ans.hostPub
        r.hostName = ans.hostName
        r.deviceLinked = ans.deviceLinked
        r.cipher = tc.createTunnelCipher(ans.K, ans.tunnelId, 'controller')
        ws.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_AUTH, ...ans.auth }))
      }
      return
    }
    r.raw.push(buf)
    try {
      const opened = r.cipher.opener.open(buf)
      if (opened.type === 2) r.messages.push(JSON.parse(opened.plaintext.toString('utf8')))
      else r.frames.push(opened.plaintext)
    } catch (err) {
      r.failed = String(err?.message || err)
    }
  })
  ws.on('close', (code) => {
    r.closed = code
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  ws.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_HELLO, ...hello }))
  r.sendSealed = (payload) => ws.send(r.cipher.sealer.seal(2, Buffer.from(JSON.stringify(payload))), { binary: true })
  r.sendSealedBinary = (bytes) => ws.send(r.cipher.sealer.seal(1, Buffer.from(bytes)), { binary: true })
  r.last = (type) => [...r.messages].reverse().find((m) => m.type === type)
  return r
}

/** A minimal endpoint around the second-screen hub with receiverTrust injected (LocalLanHost wiring is C6). */
async function startV2HubHarness() {
  const { createSecondScreenHub } = await import('../server/modules/secondScreenHub.mjs')
  const WebSocketServer = WebSocket.Server
  const rh = await import('../shared/receiverHandshake.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  // A minimal endpoint around the hub (LocalLanHost wiring lands in C6): receivers on /second-screen-ws, the host UI
  // as a fake loopback peer, the host stream in-process.
  const hostKey = { ...rh.generateP256Identity() }
  const device = pt.generateDeviceIdentity()
  hostKey.deviceLink = rh.signDeviceLink(device, hostKey.publicKeyHex)
  const trusted = new Map()
  const audits = []
  const hostMsgs = []
  const hostWs = { OPEN: 1, readyState: 1, send: (raw) => hostMsgs.push(JSON.parse(raw)) }
  const peers = new Map([['host_1', { ws: hostWs }]])
  const receiverTrust = {
    hostKey: () => hostKey,
    hostName: () => 'Test Mac',
    isTrusted: (pub) => trusted.get(pub) || null,
    remember: (info) => {
      const rec = { ...info, permission: 'second-screen', alg: 'p256' }
      trusted.set(info.publicKeyHex, rec)
      return rec
    },
    touch: (pub) => {
      const rec = trusted.get(pub)
      if (rec) rec.lastSeenAt = Date.now()
    },
    fingerprint: (pub) => pt.computePublicKeyFingerprint(pub),
    audit: (event, details) => audits.push({ event, ...details }),
  }
  const sendJson = (ws, payload) => {
    if (!ws || ws.readyState !== 1) return false
    ws.send(JSON.stringify(payload))
    return true
  }
  const server = http.createServer()
  const wss = new WebSocketServer({ server })
  const hub = createSecondScreenHub({
    secondScreenHtmlPath: '/dev/null',
    getPort: () => server.address().port,
    getLanIps: () => ['127.0.0.1'],
    peersByClientId: peers,
    relayStats: { framesForwarded: 0, bytesForwarded: 0 },
    sendJson,
    sendHttpJson: () => {},
    readBodyJson: async () => ({}),
    getHostPeers: () => [peers.get('host_1')],
    receiverTrust,
  })
  let seq = 0
  wss.on('connection', (ws) => {
    const state = { attachedSecondScreenToken: null, attachedHostSecondScreenToken: null, wsReceiverId: `r_${++seq}` }
    ws.on('message', (buf, isBinary) => {
      if (isBinary) return void hub.handleBinaryMessage(ws, Buffer.from(buf), state)
      hub.handleWsMessage(ws, JSON.parse(buf.toString('utf8')), state, '127.0.0.1', { clientId: '', isLoopback: false })
    })
    ws.on('close', () => hub.cleanupSocket(ws, state, null))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `ws://127.0.0.1:${server.address().port}/second-screen-ws`
  const hostState = { attachedSecondScreenToken: null, attachedHostSecondScreenToken: null, wsReceiverId: null }
  const decide = (pairId, approve, extra = {}) =>
    hub.handleWsMessage(hostWs, { type: WS_TYPES.SECOND_SCREEN_PAIR_DECISION, pairId, approve, ...extra }, hostState, '127.0.0.1', { clientId: 'host_1', isLoopback: true })
  const lastHost = (type) => [...hostMsgs].reverse().find((m) => m.type === type)
  const close = () => {
    wss.close()
    server.close()
  }
  return { hub, url, hostKey, trusted, audits, hostMsgs, hostWs, hostState, decide, lastHost, close }
}

async function testBrowserSecondScreenViewOnly() {
  const require = createRequire(import.meta.url)
  const rc = await import('../shared/receiverControl.mjs')
  const rh = await import('../shared/receiverHandshake.mjs')
  const INPUT = WS_TYPES.SECOND_SCREEN_INPUT
  // Mouse, wheel, keyboard, a key combination and text: everything the page used to send.
  const INPUTS = [
    { type: 'mouse_move', nx: 0.5, ny: 0.5 },
    { type: 'mouse_move_relative', dx: 4, dy: 4 },
    { type: 'mouse_down', button: 'left', nx: 0.5, ny: 0.5, clickCount: 1 },
    { type: 'mouse_up', button: 'left', nx: 0.5, ny: 0.5 },
    { type: 'mouse_down', button: 'right', useCurrentPos: true, clickCount: 1 },
    { type: 'mouse_wheel', dx: 0, dy: 40 },
    { type: 'key_event', code: 'KeyA', action: 'down', modifiers: [] },
    { type: 'key_event', code: 'KeyC', action: 'down', modifiers: ['meta'] },
    { type: 'key_event', code: 'KeyC', action: 'up', modifiers: ['meta'] },
    { type: 'key_event', code: 'Delete', action: 'down', modifiers: ['ctrl', 'alt'] },
    { type: 'text_input', text: 'hello' },
  ]
  for (const p of INPUTS) assert.ok(rc.sanitizeSecondScreenInput(p, { allowKeyboard: true }), `${p.type} is a real input command`)

  const h = await startV2HubHarness()
  const opened = []
  try {
    const sess = h.hub.createSession({ hostClientId: 'host_1' })
    const hs = h.hub.attachLocalHostStream(sess.token)
    const hostIn = []
    hs.on('message', (raw) => hostIn.push(JSON.parse(raw.toString('utf8'))))
    // Input may leave the hub on the host stream or, without one, on the host peer socket: count both.
    const inputs = () => [...hostIn, ...h.hostMsgs].filter((m) => m.type === INPUT)

    const webKey = rh.generateP256Identity()
    h.trusted.set(webKey.publicKeyHex, { publicKeyHex: webKey.publicKeyHex, alg: 'p256', permission: 'second-screen', runtime: 'web' })
    const web = await openV2Receiver(h.url, webKey, { runtime: 'web', name: 'iPad' })
    opened.push(web)
    const tvKey = rh.generateP256Identity()
    const tv = await openV2Receiver(h.url, tvKey, { runtime: 'tv', keyProtection: 'keystore', name: 'TV' })
    opened.push(tv)
    await sleep(120)
    const pending = tv.last(WS_TYPES.SECOND_SCREEN_PAIR_PENDING)
    assert.ok(pending?.pairId, 'first pairing with a self-reported TV type')
    h.decide(pending.pairId, true, { token: sess.token })
    await sleep(120)
    assert.equal(h.trusted.get(tvKey.publicKeyHex).runtime, 'tv')
    assert.equal(web.last(WS_TYPES.SECOND_SCREEN_JOINED)?.session?.token, sess.token, 'the paired page still joins')
    assert.equal(tv.last(WS_TYPES.SECOND_SCREEN_JOINED)?.session?.token, sess.token)

    for (const payload of INPUTS) {
      web.sendSealed({ type: INPUT, token: sess.token, payload })
      web.ws.send(JSON.stringify({ type: INPUT, token: sess.token, payload })) // outside the sealed channel
      tv.sendSealed({ type: INPUT, token: sess.token, payload })
    }
    // A forged key on the message itself changes nothing: the hub uses the key the socket proved.
    web.sendSealed({ type: INPUT, token: sess.token, receiverKey: tvKey.publicKeyHex, payload: INPUTS[0] })
    await sleep(150)
    assert.equal(inputs().length, 0, 'hub: browser page and an ungranted TV reach the host with nothing')
    assert.ok(h.audits.some((a) => a.event === 'second-screen-input-refused'))

    // The picture, resize and the rest of the receiver's messages are unaffected.
    hs.send(Buffer.concat([Buffer.from([3, 3, 0, 0, 0, 1]), Buffer.from('view-only-frame')]), { binary: true })
    web.sendSealed({ type: WS_TYPES.SECOND_SCREEN_RESIZE, token: sess.token, screen: { cssWidth: 800, cssHeight: 600 } })
    await sleep(120)
    assert.ok(web.frames.some((f) => f.toString().endsWith('view-only-frame')), 'the page still gets the picture')
    assert.ok(h.hostMsgs.some((m) => m.type === WS_TYPES.SECOND_SCREEN_RESIZE && m.screen?.cssWidth === 800))

    // Even a real control grant does not authorize input on the display protocol.
    h.trusted.get(tvKey.publicKeyHex).controlGrant = { mode: 'control' }
    for (const payload of INPUTS) {
      tv.sendSealed({ type: INPUT, token: sess.token, payload })
      web.sendSealed({ type: INPUT, token: sess.token, receiverKey: tvKey.publicKeyHex, payload })
    }
    await sleep(150)
    assert.equal(inputs().length, 0, 'no input forwarded for a granted TV or a sender naming its key')
  } finally {
    for (const r of opened) {
      try {
        r.ws.close()
      } catch {}
    }
    h.close()
  }

  // Host agent (the hub's host stream -> input helper): the last check before native input.
  const { HostAgent } = require('../electron/hostAgent.cjs')
  const helper = []
  const agent = Object.assign(Object.create(HostAgent.prototype), {
    tvControl: null,
    receiverControlMod: rc,
    sendHelperCommand: async (cmd) => { helper.push(cmd); return { ok: true, trusted: true } },
    securityAudit() {},
    onMediaPacket() {},
  })
  for (const payload of INPUTS) {
    agent.hostStreamControlMessage('display', JSON.stringify({ type: INPUT, payload, receiverKey: 'tv-granted' }))
  }
  assert.equal(helper.length, 0, 'input arriving on the host stream cannot reach the native helper')

  // TV remote (its own sealed channel, authorized by the TV's control grant) still drives the helper.
  helper.length = 0
  const tc = {
    streamId: 'tv1',
    sid: 'sid1',
    mode: 'control',
    rate: { windowStart: Date.now(), count: 0, dropped: 0 },
    state: rc.createControlInputState(),
    displayId: 3,
    swapCtrlCmd: false,
    queue: Promise.resolve(),
    fingerprint: 'fp',
  }
  agent.tvControl = tc
  const remoteInput = JSON.stringify({ type: 'tv_remote:input', sid: tc.sid, ev: [{ t: 'm', x: 0.5, y: 0.5 }, { t: 'k', code: 'KeyA', d: 1 }, { t: 'k', code: 'KeyA', d: 0 }] })
  agent.hostStreamControlMessage('display', remoteInput)
  await tc.queue
  assert.equal(helper.length, 0, 'a display stream cannot claim the dedicated TV session')
  agent.hostStreamControlMessage(tc.streamId, remoteInput)
  await tc.queue
  assert.deepEqual(helper.map((c) => c.type), ['mouse_move', 'key_event', 'key_event'], 'TV remote input is unchanged')

  // The page (and the copy the edge serves): no input code, no input controls.
  const page = fs.readFileSync(path.join(ROOT, 'server/secondScreenClient.html'), 'utf8')
  const edgePage = fs.readFileSync(path.join(ROOT, 'deploy/cloudflare-edge/src/secondScreenHtml.ts'), 'utf8')
  for (const [name, text] of [['secondScreenClient.html', page], ['edge secondScreenHtml.ts', edgePage]]) {
    assert.doesNotMatch(text, /second_screen:input/, name)
    assert.doesNotMatch(text, /sendInput|rtcInputDc|mouse_down|mouse_up|mouse_move|mouse_wheel|key_event|text_input/, name)
    assert.doesNotMatch(text, /kbInput|shortcut-btn|vLeftBtn|vRightBtn|dragLockBtn|modeBtn|sensBtn/, name)
    assert.doesNotMatch(text, /addEventListener\(\\?'(?:mousedown|mousemove|mouseup|keydown|keyup)\\?'/, name)
  }
  assert.match(page, /pc\.ondatachannel = \(ev\) => \{\s*try \{ ev\.channel\?\.close\(\); \} catch \{\}/, 'an input channel from an older computer is closed')
  assert.ok(edgePage.includes(JSON.stringify(page)), 'the edge serves the same page (npm run sync:html)')

  // Remote control keeps its own path: native:injectInput is gated by the session permission only.
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  assert.ok(
    ipc.includes(
      "ipcMain.handle(IPC_CHANNELS.INJECT_INPUT, async (_ev, cmd) => {\n" +
        "    if (hostInputPermission !== 'full') return { ok: false, error: 'view-only-session' }\n" +
        "    if (DISPLAY_RECONFIG_HELPER_COMMANDS.has(String(cmd?.type || ''))) return { ok: false, error: 'not_an_input_command' }\n" +
        '    return getHostAgent().sendHelperCommand(cmd)\n' +
        '  })'
    ),
    'remote control input IPC is unchanged'
  )
  console.log('[PASS] 19g. Display WS and host stream drop input, receiver page has no input controls, dedicated TV remote accepts authorized input')
}

/** D4b: a paired TV controls this computer's main screen (LAN closure). */
async function testTvControlMode(tempHome) {
  const activity = fs.readFileSync(path.join(ROOT, 'tv-android/src/com/polaris/tv/MainActivity.java'), 'utf8')
  assert.doesNotMatch(activity, /boundHandshakeWait/)
  assert.match(activity, /handshakeDeadline\.begin\(gen\)[\s\S]*?handshakeDeadline\.expire\(gen\)[\s\S]*?client\.connectAsync\(\)/)
  assert.match(activity, /rec = rl\.open\(data\)[\s\S]*?handshakeDeadline\.finish\(connGen\)/)
  assert.doesNotMatch(activity, /"second_screen:join"|fallBackToLegacy/, 'TV cannot join a desktop without the receiver handshake')
  assert.match(activity, /if \(!sealed\) \{[\s\S]*?if \(records != null\) return;/)
  assert.match(activity, /if \(rl == null\) return;[^]*?rec = rl\.open\(data\)/)

  const rc = await import('../shared/receiverControl.mjs')
  const rh = await import('../shared/receiverHandshake.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  const vectors = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/receiver-control-vectors.json'), 'utf8'))

  // 1. Translator: the shared vectors (the TV's InputMapper checks the same file on the JVM).
  for (const v of vectors.translate) {
    const state = rc.createControlInputState()
    const out = rc.translateControlEvents(v.ev, state, { displayId: v.displayId, swapCtrlCmd: Boolean(v.swapCtrlCmd) })
    assert.deepEqual(out, v.out, `translate: ${v.name}`)
  }
  assert.equal(rc.sanitizeControlEvents(Array.from({ length: 50 }, () => ({ t: 'r' }))).length, rc.CONTROL_MAX_EVENTS)
  assert.equal(rc.minControlMode('control', 'view'), 'view')
  assert.equal(rc.minControlMode('control', 'control'), 'control')
  assert.equal(rc.minControlMode('control', 'full'), '')
  const held = rc.createControlInputState()
  rc.translateControlEvents([{ t: 'b', b: 'right', d: 1, x: 0.2, y: 0.2 }, { t: 'k', code: 'ShiftLeft', d: 1 }], held, { displayId: 3 })
  assert.deepEqual(rc.releaseAllCommands(held, { displayId: 3 }).map((c) => c.type), ['key_event', 'mouse_up', 'release_all_mouse'])
  assert.equal(held.keys.size + held.buttons.size, 0)

  // 1b. Toolbar: named shortcuts only, pressed in order and released in reverse; configure keeps known fields.
  assert.deepEqual(
    rc.hotkeyCommands('app-switcher').map((c) => `${c.code}:${c.action}:${c.modifiers.join('+')}`),
    ['MetaLeft:down:', 'Tab:down:meta', 'Tab:up:meta', 'MetaLeft:up:']
  )
  assert.equal(rc.hotkeyCommands('screenshot').length, 6)
  assert.deepEqual(rc.hotkeyCommands('rm-rf'), [])
  assert.deepEqual(rc.hotkeyCommands('__proto__'), [])
  assert.deepEqual(rc.sanitizeTvConfigure({ quality: '4k', fps: 30, display: 'next', swapCtrlCmd: false, cmd: 'x' }), {
    quality: '4k',
    fps: 30,
    display: 'next',
    swapCtrlCmd: false,
  })
  assert.equal(rc.sanitizeTvConfigure({ quality: '8k', fps: 144, display: -1 }), null)

  // 2. second_screen:input allowlist: only mouse for legacy, keyboard/text for sealed receivers, fields copied one by one.
  const san = rc.sanitizeSecondScreenInput
  assert.equal(san({ type: 'set_display_mode', displayId: 1 }), null)
  assert.equal(san({ type: 'run_shell', cmd: 'x' }, { allowKeyboard: true }), null)
  assert.equal(san({ type: 'key_event', code: 'KeyA' }), null, 'legacy receivers get no keyboard')
  assert.equal(san({ type: 'text_input', text: 'hi' }), null)
  assert.deepEqual(san({ type: 'key_event', code: 'KeyA', action: 'down', modifiers: ['ctrl', 'evil'] }, { allowKeyboard: true }), {
    type: 'key_event',
    code: 'KeyA',
    action: 'down',
    modifiers: ['ctrl'],
  })
  assert.equal(san({ type: 'key_event', code: '../x' }, { allowKeyboard: true }), null)
  assert.deepEqual(san({ type: 'mouse_move', nx: 2, ny: -1, displayId: 99, extra: 1 }), { type: 'mouse_move', nx: 1, ny: 0 })
  assert.equal(san({ type: 'mouse_down', button: 'evil' }), null)
  assert.equal(san({ type: 'text_input', text: 'x'.repeat(400) }, { allowKeyboard: true }).text.length, 256)

  // 3. Trust store: controlGrant only through setReceiverControlGrant, only for TV receivers; permission stays capped.
  const baseDir = fs.mkdtempSync(path.join(tempHome, 'tvctl-'))
  const tvRec = rh.generateP256Identity()
  const webRec = rh.generateP256Identity()
  pt.trustPeer({ alg: 'p256', publicKeyHex: tvRec.publicKeyHex, runtime: 'tv', source: 'receiver-pairing', controlGrant: { mode: 'control' } }, { baseDir })
  pt.trustPeer({ alg: 'p256', publicKeyHex: webRec.publicKeyHex, runtime: 'web', source: 'receiver-pairing' }, { baseDir })
  assert.equal(pt.getTrustedPeer(tvRec.publicKeyHex, { baseDir }).controlGrant, undefined, 'trustPeer never takes a grant from input')
  assert.equal(pt.setReceiverControlGrant(webRec.publicKeyHex, { mode: 'control' }, { baseDir }), null, 'browser receivers cannot hold a grant')
  assert.equal(pt.setReceiverControlGrant(tvRec.publicKeyHex, { mode: 'full' }, { baseDir }), null)
  const granted = pt.setReceiverControlGrant(tvRec.publicKeyHex, { mode: 'control' }, { baseDir })
  assert.equal(granted.controlGrant.mode, 'control')
  assert.equal(granted.controlGrant.source, 'host')
  assert.equal(granted.permission, 'second-screen')
  pt.trustPeer({ alg: 'p256', publicKeyHex: tvRec.publicKeyHex, runtime: 'tv', permission: 'full' }, { baseDir })
  const again = pt.getTrustedPeer(tvRec.publicKeyHex, { baseDir })
  assert.equal(again.controlGrant?.mode, 'control', 're-pairing keeps the grant')
  assert.equal(again.permission, 'second-screen', 'a grant never lifts the D4 cap')
  assert.equal(pt.setReceiverControlGrant(tvRec.publicKeyHex, null, { baseDir }).controlGrant, undefined)

  // 4. TV remote hub (/tv-remote-ws): its own channel, never the second-screen one.
  const { createTvRemoteHub } = await import('../server/modules/tvRemoteHub.mjs')
  const hostKey = { ...rh.generateP256Identity() }
  const device = pt.generateDeviceIdentity()
  hostKey.deviceLink = rh.signDeviceLink(device, hostKey.publicKeyHex)
  const trusted = new Map()
  const audits = []
  const calls = { requests: [], ended: [] }
  const decision = { ok: true, mode: 'control' }
  let hubRef = null
  const hub = createTvRemoteHub({
    receiverTrust: {
      hostKey: () => hostKey,
      hostName: () => 'Test Mac',
      isTrusted: (pub) => trusted.get(pub) || null,
      touch: () => {},
      fingerprint: (pub) => pt.computePublicKeyFingerprint(pub),
      audit: (event, d) => audits.push({ event, ...d }),
    },
    control: {
      request: async (req) => {
        calls.requests.push(req)
        if (!decision.ok) return { ok: false, reason: 'not-allowed' }
        // The host attaches its stream before answering, like the host agent does.
        hubRef.lastHostStream = hubRef.attachHostStream(req.sid)
        return { ok: true, mode: decision.mode, width: 1920, height: 1080, fps: 60 }
      },
      ended: (sid, reason) => calls.ended.push({ sid, reason }),
    },
  })
  hubRef = hub
  const server = http.createServer()
  const wss = new WebSocket.Server({ server })
  wss.on('connection', (ws, req) => hub.accept(ws, { remoteIp: '127.0.0.1' }))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `ws://127.0.0.1:${server.address().port}${API_PATHS.TV_REMOTE_WS}`
  const tc = await import('../shared/tunnelCrypto.mjs')
  const openRemote = async (key, { runtime = 'tv' } = {}) => {
    const ws = new WebSocket(url)
    const r = { ws, messages: [], frames: [], clear: [], closed: null, failed: null, cipher: null }
    const { hello, pending } = rh.createReceiverHello({ key, runtime, keyProtection: 'keystore', name: 'Sofa TV', screen: { deviceLabel: 'Sofa TV', cssWidth: 1920, cssHeight: 1080 } })
    ws.on('message', (data, isBinary) => {
      const buf = Buffer.from(data)
      if (!isBinary) {
        const msg = JSON.parse(buf.toString('utf8'))
        r.clear.push(msg)
        if (msg.type === WS_TYPES.TV_REMOTE_CHALLENGE) {
          const ans = rh.answerHostChallenge({ pending, challenge: msg, pinnedHostPub: hostKey.publicKeyHex })
          if (!ans.ok) {
            r.failed = ans.reason
            return
          }
          r.cipher = tc.createTunnelCipher(ans.K, ans.tunnelId, 'controller')
          ws.send(JSON.stringify({ type: WS_TYPES.TV_REMOTE_AUTH, ...ans.auth }))
        }
        return
      }
      try {
        const opened = r.cipher.opener.open(buf)
        if (opened.type === 2) r.messages.push(JSON.parse(opened.plaintext.toString('utf8')))
        else r.frames.push(opened.plaintext)
      } catch (err) {
        r.failed = String(err?.message || err)
      }
    })
    ws.on('close', (code) => {
      r.closed = code
    })
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    ws.send(JSON.stringify({ type: WS_TYPES.TV_REMOTE_HELLO, ...hello }))
    r.sendSealed = (payload) => ws.send(r.cipher.sealer.seal(2, Buffer.from(JSON.stringify(payload))), { binary: true })
    r.state = () => [...r.messages].reverse().find((m) => m.type === WS_TYPES.TV_REMOTE_STATE)
    return r
  }
  const opened = []
  try {
    const keyA = rh.generateP256Identity()
    const keyB = rh.generateP256Identity()
    trusted.set(keyA.publicKeyHex, { publicKeyHex: keyA.publicKeyHex, alg: 'p256', permission: 'second-screen', runtime: 'tv' })

    // Not paired: told so (sealed) and closed; the host is never asked; no pairing on this endpoint.
    const stranger = await openRemote(keyB)
    opened.push(stranger)
    await sleep(150)
    assert.equal(stranger.state()?.state, 'denied')
    assert.equal(stranger.state()?.reason, 'not-paired')
    assert.equal(stranger.closed, 4403)
    assert.equal(calls.requests.length, 0)

    // Only TVs.
    const web = await openRemote(rh.generateP256Identity(), { runtime: 'web' })
    opened.push(web)
    await sleep(80)
    assert.equal(web.closed, 4403)

    // Purpose binding: the first sealed message must be a start.
    const early = await openRemote(keyA)
    opened.push(early)
    await sleep(100)
    early.sendSealed({ type: WS_TYPES.TV_REMOTE_INPUT, seq: 1, ev: [{ t: 'r' }] })
    await sleep(80)
    assert.equal(early.closed, 4400)
    assert.equal(calls.requests.length, 0)

    // The host says no: denied, nothing left behind, the TV may try again on the same connection.
    decision.ok = false
    const tvA = await openRemote(keyA)
    opened.push(tvA)
    await sleep(100)
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_START, mode: 'control' })
    await sleep(100)
    assert.equal(tvA.state()?.state, 'denied')
    assert.equal(tvA.state()?.reason, 'not-allowed')
    assert.equal(hub.list().length, 0)

    // The host says yes.
    decision.ok = true
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_START, mode: 'control' })
    await sleep(120)
    const granted = tvA.state()
    assert.equal(granted.state, 'granted')
    assert.equal(granted.mode, 'control')
    assert.equal(granted.hostName, 'Test Mac')
    assert.equal(granted.session.width, 1920)
    const sid = granted.session.sid
    assert.ok(sid.startsWith('tvr_'))
    const req = calls.requests.at(-1)
    assert.equal(req.publicKeyHex, keyA.publicKeyHex)
    assert.equal(req.runtime, 'tv')
    assert.equal(req.sid, sid)
    assert.equal(hub.list()[0].mode, 'control')

    // Input reaches the host stream sanitized; the host gets keyframe requests; frames come back sealed.
    const hs = hub.lastHostStream
    const hostIn = []
    hs.on('message', (raw) => hostIn.push(JSON.parse(raw.toString('utf8'))))
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_INPUT, seq: 1, ev: [{ t: 'm', x: 1.7, y: 0.25 }, { t: 'k', code: 'set_display_mode', d: 1 }, { t: 'k', code: 'KeyA', d: 1, mods: ['ctrl'] }] })
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_REQUEST_KEYFRAME })
    await sleep(80)
    const inputs = hostIn.filter((m) => m.type === WS_TYPES.TV_REMOTE_INPUT)
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].sid, sid)
    assert.deepEqual(inputs[0].ev, [{ t: 'm', x: 1, y: 0.25 }, { t: 'k', code: 'KeyA', d: 1, mods: ['ctrl'] }])
    assert.ok(hostIn.some((m) => m.type === WS_TYPES.TV_REMOTE_REQUEST_KEYFRAME && m.sid === sid))
    const frame = (type, n) => Buffer.concat([Buffer.from([type, 1, 0, 0, 0, n]), Buffer.from(`h264-${n}`)])
    hs.send(frame(1, 1), { binary: true })
    hs.send(frame(2, 2), { binary: true })
    hs.send(frame(3, 3), { binary: true })
    hs.send(JSON.stringify({ type: 'second_screen:toast', level: 'warn', message: 'no accessibility' }))
    await sleep(80)
    assert.equal(tvA.failed, null)
    assert.equal(tvA.frames.length, 2, 'video only')
    assert.ok(tvA.frames[1].toString().endsWith('h264-2'))
    assert.equal([...tvA.messages].reverse().find((m) => m.type === WS_TYPES.TV_REMOTE_TOAST)?.message, 'no accessibility')

    // Toolbar: ping answered by the hub; hotkey / configure / lock reach the host checked; info comes back filtered.
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_PING, t: 12345 })
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_HOTKEY, name: 'spotlight' })
    await sleep(300)
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_HOTKEY, name: 'shutdown' })
    await sleep(300)
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_CONFIGURE, quality: '1080p', evil: 1 })
    await sleep(300)
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_LOCK })
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_LOCK })
    hs.send(JSON.stringify({ type: WS_TYPES.TV_REMOTE_INFO, width: 3840, height: 2160, fps: 60, codec: 'hevc', displayName: 'Studio\u0007 Display', extra: 'x' }))
    await sleep(100)
    assert.equal(tvA.messages.find((m) => m.type === WS_TYPES.TV_REMOTE_PONG)?.t, 12345)
    assert.ok(!hostIn.some((m) => m.type === WS_TYPES.TV_REMOTE_PING), 'ping stays in the hub')
    assert.deepEqual(hostIn.filter((m) => m.type === WS_TYPES.TV_REMOTE_HOTKEY), [{ type: WS_TYPES.TV_REMOTE_HOTKEY, sid, name: 'spotlight' }])
    assert.deepEqual(hostIn.filter((m) => m.type === WS_TYPES.TV_REMOTE_CONFIGURE), [{ type: WS_TYPES.TV_REMOTE_CONFIGURE, sid, quality: '1080p' }])
    assert.equal(hostIn.filter((m) => m.type === WS_TYPES.TV_REMOTE_LOCK).length, 1, 'toolbar actions are rate limited')
    const info = tvA.messages.find((m) => m.type === WS_TYPES.TV_REMOTE_INFO)
    assert.equal(info.width, 3840)
    assert.equal(info.displayName, 'Studio Display')
    assert.equal(info.extra, undefined)
    // A restarted stream: same sid, new size.
    assert.equal(hub.updateSession(sid, { width: 1920, height: 1080, fps: 30 }), true)
    await sleep(60)
    assert.equal(tvA.state().session.height, 1080)
    assert.equal(tvA.state().session.sid, sid)
    assert.equal(hub.updateSession('tvr_nope', { width: 1 }), false)

    // View only: pushed to the TV, input dropped.
    assert.equal(hub.setMode(sid, 'view'), true)
    await sleep(60)
    assert.equal(tvA.state().mode, 'view')
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_INPUT, seq: 2, ev: [{ t: 'r' }] })
    await sleep(60)
    assert.equal(hostIn.filter((m) => m.type === WS_TYPES.TV_REMOTE_INPUT).length, 1)
    hub.setMode(sid, 'control')

    // The TV stops: the host is told; the channel closes.
    tvA.sendSealed({ type: WS_TYPES.TV_REMOTE_STOP })
    await sleep(120)
    assert.deepEqual(calls.ended.at(-1), { sid, reason: 'receiver-stopped' })
    assert.equal(tvA.state().state, 'ended')
    assert.equal(tvA.closed, 1000)
    assert.equal(hub.list().length, 0)

    // A new connection; the host ends it (no echo back); then one more, replaced by a newer one from the same key.
    const tvA2 = await openRemote(keyA)
    opened.push(tvA2)
    await sleep(100)
    tvA2.sendSealed({ type: WS_TYPES.TV_REMOTE_START, mode: 'control' })
    await sleep(120)
    const sid2 = tvA2.state().session.sid
    const endedBefore = calls.ended.length
    assert.equal(hub.endSession(sid2, 'local-user'), true)
    await sleep(100)
    assert.equal(tvA2.state().state, 'ended')
    assert.equal(tvA2.state().reason, 'local-user')
    assert.equal(calls.ended.length, endedBefore)

    const tvA3 = await openRemote(keyA)
    opened.push(tvA3)
    await sleep(100)
    tvA3.sendSealed({ type: WS_TYPES.TV_REMOTE_START, mode: 'control' })
    await sleep(120)
    const sid3 = tvA3.state().session.sid
    const tvA4 = await openRemote(keyA)
    opened.push(tvA4)
    await sleep(100)
    tvA4.sendSealed({ type: WS_TYPES.TV_REMOTE_START, mode: 'control' })
    await sleep(150)
    assert.deepEqual(calls.ended.find((e) => e.sid === sid3), { sid: sid3, reason: 'replaced' })
    assert.equal(tvA3.closed !== null, true)
    assert.equal(tvA4.state().state, 'granted')

    // Socket gone mid-session tells the host; dropByKey (second screen / revoke) too.
    const sid4 = tvA4.state().session.sid
    assert.equal(hub.dropByKey(keyA.publicKeyHex, { code: 4403, reason: 'revoked' }), 1)
    await sleep(100)
    assert.deepEqual(calls.ended.at(-1), { sid: sid4, reason: 'revoked' })
    assert.equal(tvA4.closed, 4403)
    assert.ok(audits.some((a) => a.event === 'tv-remote-requested'))
  } finally {
    for (const r of opened) {
      try {
        r.ws.close()
      } catch {}
    }
    wss.close()
    server.close()
  }

  // 4b. The second-screen hub knows nothing about control any more.
  const ss = await startV2HubHarness()
  try {
    const keyS = rh.generateP256Identity()
    ss.trusted.set(keyS.publicKeyHex, { publicKeyHex: keyS.publicKeyHex, alg: 'p256', permission: 'second-screen', runtime: 'tv' })
    const tvS = await openV2Receiver(ss.url, keyS, { runtime: 'tv', name: 'TV S' })
    await sleep(120)
    assert.equal(tvS.last(WS_TYPES.SECOND_SCREEN_JOINED)?.capabilities, undefined)
    tvS.sendSealed({ type: 'second_screen:control_request', mode: 'control' })
    await sleep(60)
    assert.equal(tvS.closed, null)
    assert.equal(tvS.messages.some((m) => String(m.type).includes('control')), false)
    const odd = ss.hub.createSession({ kind: 'control', boundReceiverPub: keyS.publicKeyHex })
    assert.equal(odd.kind, undefined)
    ss.hub.deleteSession(odd.token)
    assert.equal(ss.hub.dropReceiverByKey(keyS.publicKeyHex), 1)
    await sleep(60)
    assert.equal(tvS.closed, 4409, 'switching to TV remote is not a revoke')
    tvS.ws.close()
  } finally {
    ss.close()
  }

  // 5. Desktop wiring: IPC channels and preload entries.
  const { IPC_CHANNELS, IPC_EVENTS } = createRequire(import.meta.url)('../shared/ipcChannels.cjs')
  assert.equal(IPC_CHANNELS.LAN_SET_RECEIVER_CONTROL, 'native:lanSetReceiverControl')
  assert.equal(IPC_CHANNELS.TV_CONTROL_STOP, 'native:tvControlStop')
  assert.equal(IPC_EVENTS.TV_CONTROL_CHANGED, 'native:tvControlChanged')
  const beacon = (await import('../shared/discoveryBeacon.mjs')).buildDiscoveryBeacon({ capabilities: { tvRemote: 1, receiverTrust: 2 } })
  assert.equal(beacon.capabilities.tvRemote, 1)
  const preload = fs.readFileSync(path.join(ROOT, 'electron/preload.cjs'), 'utf8')
  assert.match(preload, /onTvControlChanged: \(cb\) => subscribe\('native:tvControlChanged', cb\)/)
  const agent = fs.readFileSync(path.join(ROOT, 'electron/hostAgent.cjs'), 'utf8')
  assert.match(agent, /if \(!rec\.controlGrant\) return refuse\('not-allowed'\)/)
  console.log('[PASS] 19f. TV remote (D4b): translator vectors, input allowlist, controlGrant in the trust store, own /tv-remote-ws hub (no pairing, purpose-bound start, host decides, view-only, stop / close / replace / drop), second-screen hub free of control')
}

async function testSecondScreenReceiverTrustV2() {
  const { createSecondScreenHub } = await import('../server/modules/secondScreenHub.mjs')
  const rh = await import('../shared/receiverHandshake.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  const harness = await startV2HubHarness()
  const { hub, url, hostKey, trusted, audits, hostMsgs, hostWs, hostState, decide, lastHost } = harness
  const opened = []
  try {
    // 1. Unknown key: challenge -> auth -> pair_pending; the host sees the same six digits the receiver computed.
    const tvKey = rh.generateP256Identity()
    const tv = await openV2Receiver(url, tvKey, { runtime: 'tv', keyProtection: 'keystore', name: 'Living Room TV' })
    opened.push(tv)
    await sleep(120)
    assert.equal(tv.failed, null)
    assert.equal(tv.hostPub, hostKey.publicKeyHex)
    assert.equal(tv.hostName, 'Test Mac')
    assert.equal(tv.deviceLinked, true)
    const challenge = tv.clear.find((m) => m.type === WS_TYPES.SECOND_SCREEN_CHALLENGE)
    assert.equal(challenge.known, false)
    assert.equal(tv.clear.length, 1, 'after M2 nothing travels in clear')
    const pp = tv.last(WS_TYPES.SECOND_SCREEN_PAIR_PENDING)
    assert.ok(pp?.pairId)
    assert.equal(JSON.stringify(pp).includes(tv.code), false, 'the host never sends the code')
    const req = lastHost(WS_TYPES.SECOND_SCREEN_PAIR_REQUEST)
    assert.equal(req.v, 2)
    assert.equal(req.pairCode, tv.code)
    assert.equal(req.runtime, 'tv')
    assert.equal(req.keyProtection, 'keystore')
    assert.equal(req.deviceLabel, 'Living Room TV')
    assert.equal(req.fingerprint, pt.computePublicKeyFingerprint(tvKey.publicKeyHex))
    // A legacy-looking join inside or outside the channel changes nothing.
    tv.ws.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_JOIN, token: 'ss_x' }))
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_JOIN })
    await sleep(60)
    assert.equal(tv.closed, null)
    // 2. Approve before any session: trust written (second-screen), receiver waits authenticated.
    decide(req.pairId, true)
    await sleep(80)
    assert.equal(tv.last(WS_TYPES.SECOND_SCREEN_PAIR_RESULT)?.ok, true)
    assert.equal(tv.last(WS_TYPES.SECOND_SCREEN_PAIR_RESULT)?.hostName, 'Test Mac')
    assert.equal(trusted.get(tvKey.publicKeyHex)?.permission, 'second-screen')
    assert.equal(trusted.get(tvKey.publicKeyHex)?.keyProtection, 'keystore')
    const waitMsg = tv.last(WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(waitMsg.ok, false)
    assert.equal(waitMsg.approved, true)
    assert.ok(audits.some((a) => a.event === 'second-screen-receiver-paired' && a.runtime === 'tv'))
    // 3. The host starts a session: the waiting receiver attaches by itself; the host is told it is sealed.
    const s1 = hub.createSession({ hostClientId: 'host_1', width: 1280, height: 720 })
    await sleep(80)
    const joined = tv.last(WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(joined.ok, true)
    assert.equal(joined.session.token, s1.token)
    const cj = lastHost(WS_TYPES.SECOND_SCREEN_CLIENT_JOINED)
    assert.equal(cj.encrypted, true)
    assert.equal(cj.legacy, false)
    assert.equal(cj.receiver.publicKeyHex, tvKey.publicKeyHex)
    assert.equal(hub.listV2Receivers().find((x) => x.publicKeyHex === tvKey.publicKeyHex)?.attached, true)

    // 4. In-process host stream: frames are sealed per receiver; pacing drops happen before sealing, so the receiver's
    //    strict counter never sees a gap.
    const hs = hub.attachLocalHostStream(s1.token)
    assert.ok(hs)
    const hostIn = []
    hs.on('message', (raw) => hostIn.push(JSON.parse(raw.toString('utf8'))))
    const jpeg = (n) => Buffer.concat([Buffer.from([3, 3, 0, 0, 0, n]), Buffer.from(`jpeg-${n}`)])
    for (let n = 1; n <= 6; n++) hs.send(jpeg(n), { binary: true })
    await sleep(80)
    assert.equal(tv.failed, null)
    assert.equal(tv.frames.length, 1, 'paced: one frame in flight until the receiver acks')
    assert.equal(tv.frames[0].toString().endsWith('jpeg-1'), true)
    tv.sendSealedBinary([0xac])
    await sleep(80)
    assert.equal(tv.failed, null)
    assert.equal(tv.frames.length, 2)
    assert.equal(tv.frames[1].toString().endsWith('jpeg-6'), true, 'the newest pending frame, sealed only when sent')
    assert.equal(tv.raw.some((b) => b.includes(Buffer.from('jpeg-'))), false, 'no plaintext frame on the wire')
    // The sealed channel carries RTC signaling. Input stays blocked across a TV control grant.
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_INPUT, token: s1.token, payload: { type: 'mouse_move', nx: 0.7, ny: 0.8 } })
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_RTC, token: s1.token, signal: { sdp: { type: 'answer' } } })
    await sleep(80)
    assert.equal(hostIn.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, 'no control grant: display only')
    trusted.get(tvKey.publicKeyHex).controlGrant = { mode: 'control' }
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_INPUT, token: s1.token, payload: { type: 'mouse_move', nx: 0.7, ny: 0.8 } })
    await sleep(80)
    assert.equal(hostIn.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, 'a control grant applies only to the TV remote channel')
    delete trusted.get(tvKey.publicKeyHex).controlGrant
    assert.ok(hostMsgs.some((m) => m.type === WS_TYPES.SECOND_SCREEN_RTC && m.receiverId && m.signal?.sdp?.type === 'answer'))
    // Host-only types are refused from a receiver even when sealed.
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_TOAST, token: s1.token, message: 'phish' })
    await sleep(40)
    assert.equal(tv.messages.some((m) => m.message === 'phish'), false)
    hub.handleWsMessage(hostWs, { type: WS_TYPES.SECOND_SCREEN_TOAST, token: s1.token, message: 'hello' }, hostState, '127.0.0.1', { clientId: 'host_1', isLoopback: true })
    hub.handleWsMessage(hostWs, { type: WS_TYPES.SECOND_SCREEN_RTC, token: s1.token, receiverId: cj.receiverId, signal: { sdp: { type: 'offer' } } }, hostState, '127.0.0.1', { clientId: 'host_1', isLoopback: true })
    await sleep(60)
    assert.ok(tv.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_TOAST && m.message === 'hello'))
    assert.ok(tv.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_RTC && m.signal?.sdp?.type === 'offer'))

    // 5. A session restart parks the v2 receiver (no 10-minute carry-over rule) and the next session picks it up.
    hub.deleteSession(s1.token)
    await sleep(40)
    assert.ok(tv.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_CLOSED))
    assert.equal(tv.last(WS_TYPES.SECOND_SCREEN_JOINED).approved, true)
    const s2 = hub.createSession({ hostClientId: 'host_1' })
    await sleep(60)
    assert.equal(tv.last(WS_TYPES.SECOND_SCREEN_JOINED).session?.token, s2.token)

    // 6. Known key on a new socket: straight to the session, challenge says known.
    const tv2 = await openV2Receiver(url, tvKey, { runtime: 'tv', keyProtection: 'keystore' })
    opened.push(tv2)
    await sleep(120)
    assert.equal(tv2.clear.find((m) => m.type === WS_TYPES.SECOND_SCREEN_CHALLENGE).known, true)
    assert.equal(tv2.last(WS_TYPES.SECOND_SCREEN_JOINED)?.ok, true)
    assert.equal(tv2.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_PAIR_PENDING), false)

    // 7. Replay: re-sending an already accepted record closes the socket.
    const replayed = tv2.cipher.sealer.seal(2, Buffer.from(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_REQUEST_KEYFRAME, token: s2.token })))
    tv2.ws.send(replayed, { binary: true })
    await sleep(40)
    tv2.ws.send(replayed, { binary: true })
    await sleep(80)
    assert.equal(tv2.closed, 4400, 'a replayed record ends the receiver socket')

    // 8. A pinned receiver refuses another host key.
    const pinned = await openV2Receiver(url, tvKey, { pinnedHostPub: rh.generateP256Identity().publicKeyHex })
    opened.push(pinned)
    await sleep(100)
    assert.equal(pinned.failed, 'host-key-changed')

    // 9. Reject: sealed pair_result rejected, socket closed 4403, nothing stored.
    const strangerKey = rh.generateP256Identity()
    const stranger = await openV2Receiver(url, strangerKey)
    opened.push(stranger)
    await sleep(100)
    decide(lastHost(WS_TYPES.SECOND_SCREEN_PAIR_REQUEST).pairId, false)
    await sleep(80)
    assert.equal(stranger.last(WS_TYPES.SECOND_SCREEN_PAIR_RESULT)?.reason, 'rejected')
    assert.equal(stranger.closed, 4403)
    assert.equal(trusted.has(strangerKey.publicKeyHex), false)
    // A receiver socket cannot approve: only the loopback host peer.
    const rogue = await openV2Receiver(url, rh.generateP256Identity())
    opened.push(rogue)
    await sleep(100)
    const rogueReq = lastHost(WS_TYPES.SECOND_SCREEN_PAIR_REQUEST)
    hub.handleWsMessage(hostWs, { type: WS_TYPES.SECOND_SCREEN_PAIR_DECISION, pairId: rogueReq.pairId, approve: true }, hostState, '10.0.0.9', { clientId: 'host_1', isLoopback: false })
    await sleep(40)
    assert.equal(rogue.messages.some((m) => m.type === WS_TYPES.SECOND_SCREEN_PAIR_RESULT), false)
    // One unfinished handshake per address: a newer hello from the same IP supersedes it.
    const again = await openV2Receiver(url, rh.generateP256Identity())
    opened.push(again)
    await sleep(100)
    assert.equal(rogue.closed, 4409)

    // 10. Bad M3: wrong nonce reveal is refused (commitment), socket closed 4401.
    const badWs = new WebSocket(url)
    const badClear = []
    let badClosed = null
    badWs.on('message', (d) => badClear.push(JSON.parse(d.toString())))
    badWs.on('close', (c) => (badClosed = c))
    await new Promise((r) => badWs.once('open', r))
    const bad = rh.createReceiverHello({ key: rh.generateP256Identity(), runtime: 'web' })
    badWs.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_HELLO, ...bad.hello }))
    await sleep(80)
    const badAns = rh.answerHostChallenge({ pending: bad.pending, challenge: badClear[0] })
    badWs.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_AUTH, ...badAns.auth, nonceR: 'ab'.repeat(16) }))
    await sleep(80)
    assert.equal(badClosed, 4401)
    assert.ok(audits.some((a) => a.event === 'second-screen-receiver-auth-failed' && a.reason === 'commit-mismatch'))

    // 11. Revocation: the host kicks every socket holding the key (sealed closed{revoked}, 4403); after the trust
    //     record is gone the same key has to pair again.
    const tv3 = await openV2Receiver(url, tvKey, { runtime: 'tv' })
    opened.push(tv3)
    await sleep(120)
    assert.equal(tv3.last(WS_TYPES.SECOND_SCREEN_JOINED)?.ok, true)
    trusted.delete(tvKey.publicKeyHex)
    assert.ok(hub.kickReceiverByKey(tvKey.publicKeyHex) >= 1)
    await sleep(80)
    assert.equal(tv3.last(WS_TYPES.SECOND_SCREEN_CLOSED)?.reason, 'revoked')
    assert.equal(tv3.closed, 4403)
    assert.equal(tv.closed, 4403)
    const tv4 = await openV2Receiver(url, tvKey, { runtime: 'tv' })
    opened.push(tv4)
    await sleep(120)
    assert.ok(tv4.last(WS_TYPES.SECOND_SCREEN_PAIR_PENDING), 'a revoked key pairs again')
    assert.equal(lastHost(WS_TYPES.SECOND_SCREEN_PAIR_REQUEST).pairCode, tv4.code)

    const refused = await openWs(url)
    opened.push(refused)
    refused.ws.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_JOIN, token: s2.token }))
    await sleep(80)
    const up = refused.messages.find((m) => m.type === WS_TYPES.SECOND_SCREEN_JOINED)
    assert.equal(up.ok, false)
    assert.equal(up.error, 'UPGRADE_REQUIRED')
    assert.ok(up.hubVersion !== undefined)
    // ...while v2 receivers keep working.
    const v2Still = await openV2Receiver(url, strangerKey)
    opened.push(v2Still)
    await sleep(100)
    assert.ok(v2Still.last(WS_TYPES.SECOND_SCREEN_PAIR_PENDING))
  } finally {
    for (const o of opened) {
      try {
        o.ws.close()
      } catch {}
    }
    harness.close()
  }

  // A hub without receiverTrust (the public/self-hosted server) answers a hello with V2_UNSUPPORTED.
  const plain = createSecondScreenHub({
    secondScreenHtmlPath: '/dev/null',
    port: 1,
    getLanIps: () => [],
    peersByClientId: new Map(),
    relayStats: { framesForwarded: 0, bytesForwarded: 0 },
    sendJson: (ws, payload) => ws.out.push(payload),
    sendHttpJson: () => {},
    readBodyJson: async () => ({}),
  })
  const fake = { OPEN: 1, readyState: 1, out: [], close() {} }
  const hello = rh.createReceiverHello({ key: rh.generateP256Identity() }).hello
  plain.handleWsMessage(fake, { type: WS_TYPES.SECOND_SCREEN_HELLO, ...hello }, { attachedSecondScreenToken: null }, '1.2.3.4', {})
  assert.equal(fake.out[0].error, 'V2_UNSUPPORTED')
  console.log('[PASS] 19b. Second screen v2 receivers: P-256 handshake, six-digit pairing, sealed records, known keys, replay, pacing before sealing, revocation kick, legacy joins refused')
}

/** P7 browser receiver page scripts (server/secondScreenTrust.js + the pure-JS shim) in Node: WebCrypto and shim. */
async function testSecondScreenBrowserReceiver() {
  const vm = await import('node:vm')
  const rh = await import('../shared/receiverHandshake.mjs')
  const sb = await import('../shared/sessionBinding.mjs')
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'server/secondScreenSubtleFallback.js'), 'utf8'))
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'server/secondScreenTrust.js'), 'utf8'))
  const T = globalThis.PolarisReceiverTrust
  const I = T._internals
  assert.ok(globalThis.PolarisSoftCrypto && T)
  const vec = JSON.parse(fs.readFileSync(new URL('./fixtures/receiver-handshake-vectors.json', import.meta.url), 'utf8'))
  const te = new TextEncoder()
  const b64u = (h) => Buffer.from(h, 'hex').toString('base64url')
  const jwkFor = (k, d) => ({ kty: 'EC', crv: 'P-256', x: b64u(k.publicKeyHex.slice(2, 66)), y: b64u(k.publicKeyHex.slice(66)), ...(d ? { d: b64u(d) } : {}) })

  for (const kind of ['webcrypto', 'software']) {
    const provider = I.pickProvider({ forceSoftware: kind === 'software' })
    assert.equal(provider.kind, kind)
    // Vectors: the browser side derives the same hs, K and code from the same inputs, and its M3 signature verifies.
    let identity
    let eph
    if (kind === 'software') {
      identity = { kind, keyProtection: 'software', publicKeyHex: vec.receiver.publicKeyHex, secretKeyHex: vec.receiver.d }
      eph = { publicKeyHex: vec.receiverEph.publicKeyHex, secretKey: I.fromHex(vec.receiverEph.d) }
    } else {
      const subtle = globalThis.crypto.subtle
      identity = {
        kind,
        keyProtection: 'webcrypto',
        publicKeyHex: vec.receiver.publicKeyHex,
        privateKey: await subtle.importKey('jwk', jwkFor(vec.receiver, vec.receiver.d), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
      }
      eph = {
        publicKeyHex: vec.receiverEph.publicKeyHex,
        privateKey: await subtle.importKey('jwk', jwkFor(vec.receiverEph, vec.receiverEph.d), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
      }
    }
    const state = { hello: { publicKeyHex: vec.receiver.publicKeyHex, ephPub: vec.receiverEph.publicKeyHex, commit: vec.commit }, eph, nonceR: vec.nonceR }
    const challenge = { v: 2, hostAlg: 'p256', kex: 'p256', hostPub: vec.host.publicKeyHex, hostEphPub: vec.hostEph.publicKeyHex, nonceH: vec.nonceH, sig: vec.hostSig }
    const res = await I.answerChallenge(provider, provider, identity, state, challenge, '')
    assert.equal(res.ok, true, `${kind}: ${res.reason}`)
    assert.equal(res.hs, vec.hs)
    assert.equal(I.toHex(res.K), vec.K)
    assert.equal(res.code, vec.code)
    assert.equal(res.tunnelId, vec.tunnelId)
    assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: vec.receiver.publicKeyHex }, Buffer.from(vec.receiverTranscript), res.auth.sig), true)
    assert.equal((await I.answerChallenge(provider, provider, identity, state, { ...challenge, sig: 'ab'.repeat(64) }, '')).reason, 'bad-host-signature')
    assert.equal((await I.answerChallenge(provider, provider, identity, state, challenge, rh.generateP256Identity().publicKeyHex)).reason, 'host-key-changed')
    const commit = I.toHex(await provider.sha256(te.encode(`polaris-ss-commit-v1|${vec.nonceR}|${vec.receiver.publicKeyHex}|${vec.receiverEph.publicKeyHex}`)))
    assert.equal(commit, vec.commit)
    assert.equal(I.canonicalStringify(JSON.parse(vec.hostTranscript)), vec.hostTranscript)
    // Record layer: c2h records seal to the vector bytes; h2c vector records open.
    const cipher = await I.createCipher(provider, I.fromHex(vec.K), vec.tunnelId)
    for (const r of vec.records.filter((x) => x.dir === 'c2h')) {
      const pt = r.plaintextUtf8 !== undefined ? te.encode(r.plaintextUtf8) : I.fromHex(r.plaintextHex)
      assert.equal(I.toHex(await cipher.seal(r.type, pt)), r.record, `${kind} c2h#${r.counter}`)
    }
    for (const r of vec.records.filter((x) => x.dir === 'h2c')) {
      const opened = await cipher.open(I.fromHex(r.record))
      assert.equal(opened.type, r.type)
      assert.equal(I.toHex(opened.plaintext), r.plaintextUtf8 !== undefined ? Buffer.from(r.plaintextUtf8).toString('hex') : r.plaintextHex)
    }
    await assert.rejects(cipher.open(I.fromHex(vec.records.find((x) => x.dir === 'h2c').record)), /replayed/)
    // Identity keys: WebCrypto private keys stay non-extractable; the shim reports itself as software.
    const fresh = await provider.generateIdentity()
    assert.match(fresh.publicKeyHex, /^04[0-9a-f]{128}$/)
    assert.equal(fresh.keyProtection, kind)
    if (kind === 'webcrypto') assert.equal(fresh.privateKey.extractable, false)
  }

  // Against the hub: first contact pairs with the code, the pin is stored, frames flow sealed and input is dropped; the second
  // connection goes straight in; a different host key is refused.
  const harness = await startV2HubHarness()
  const sockets = []
  try {
    for (const kind of ['webcrypto', 'software']) {
      await T.forgetHost()
      const got = []
      const open = (extra = {}) => {
        const sock = T.openSecureSocket(harness.url, { WebSocketImpl: WebSocket, forceSoftware: kind === 'software', name: `Browser ${kind}`, screen: { deviceLabel: `Browser ${kind}` }, ...extra })
        sock.onmessage = (ev) => got.push(typeof ev.data === 'string' ? JSON.parse(ev.data) : { frame: Buffer.from(ev.data) })
        sockets.push(sock)
        return sock
      }
      const lastOf = (type) => [...got].reverse().find((m) => m.type === type)
      const sock = open()
      await sleep(250)
      assert.equal(sock.readyState, 1, `${kind}: handshake done`)
      assert.equal(sock.keyProtection, kind)
      const pp = lastOf(WS_TYPES.SECOND_SCREEN_PAIR_PENDING)
      assert.match(String(pp?.code), /^\d{6}$/)
      const req = harness.lastHost(WS_TYPES.SECOND_SCREEN_PAIR_REQUEST)
      assert.equal(req.pairCode, pp.code, `${kind}: both ends show the same code`)
      assert.equal(req.keyProtection, kind)
      assert.equal(req.runtime, 'web')
      harness.decide(req.pairId, true)
      await sleep(120)
      assert.equal(lastOf(WS_TYPES.SECOND_SCREEN_PAIR_RESULT)?.ok, true)
      assert.equal((await T.pinnedHost()).hostPub, harness.hostKey.publicKeyHex, 'host pinned after pairing')
      const sess = harness.hub.createSession({ hostClientId: 'host_1' })
      await sleep(120)
      assert.equal(lastOf(WS_TYPES.SECOND_SCREEN_JOINED)?.session?.token, sess.token)
      const hs = harness.hub.attachLocalHostStream(sess.token)
      const hostIn = []
      hs.on('message', (raw) => hostIn.push(JSON.parse(raw.toString())))
      hs.send(Buffer.concat([Buffer.from([3, 3, 0, 0, 0, 1]), Buffer.from(`frame-${kind}`)]), { binary: true })
      await sleep(120)
      assert.ok(got.some((m) => m.frame && m.frame.toString().endsWith(`frame-${kind}`)), `${kind}: frame opened`)
      sock.send(new Uint8Array([0xac]))
      sock.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_INPUT, token: sess.token, payload: { type: 'mouse_move', nx: 0.3, ny: 0.4 } }))
      await sleep(120)
      assert.equal(hostIn.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, `${kind}: a browser receiver is a display only`)
      sock.close()
      await sleep(60)
      // Second connection: known key, no code.
      got.length = 0
      const again = open()
      await sleep(250)
      assert.equal(lastOf(WS_TYPES.SECOND_SCREEN_JOINED)?.ok, true, `${kind}: known receiver joins directly`)
      assert.equal(got.some((m) => m.type === WS_TYPES.SECOND_SCREEN_PAIR_PENDING), false)
      again.close()
      harness.hub.deleteSession(sess.token)
      await sleep(60)
    }
    // A pinned page refuses a host that answers with another key.
    const realKey = { ...harness.hostKey }
    Object.assign(harness.hostKey, rh.generateP256Identity(), { deviceLink: null })
    const got = []
    const sock = T.openSecureSocket(harness.url, { WebSocketImpl: WebSocket, forceSoftware: true })
    sock.onmessage = (ev) => got.push(JSON.parse(ev.data))
    sockets.push(sock)
    await sleep(250)
    assert.equal(got.find((m) => m.type === 'second_screen:trust_error')?.reason, 'host-key-changed')
    assert.notEqual(sock.readyState, 1)
    Object.assign(harness.hostKey, realKey)
    // A hub that never answers the hello (an older desktop) makes the page fall back to the old path.
    const silent = new WebSocket.Server({ port: 0 })
    await new Promise((r) => silent.once('listening', r))
    const gotSilent = []
    const s2 = T.openSecureSocket(`ws://127.0.0.1:${silent.address().port}/second-screen-ws`, { WebSocketImpl: WebSocket, challengeTimeoutMs: 150 })
    s2.onmessage = (ev) => gotSilent.push(JSON.parse(ev.data))
    for (let i = 0; i < 40 && !gotSilent.length; i += 1) await sleep(50)
    assert.equal(gotSilent[0]?.type, 'second_screen:v2_unavailable')
    silent.close()
  } finally {
    for (const s of sockets) s.close()
    harness.close()
  }

  // The page: no token in the link -> device-key path; ?token= -> old path; scripts are served by the hub.
  const html = fs.readFileSync(path.join(ROOT, 'server/secondScreenClient.html'), 'utf8')
  assert.match(html, /<script src="\/second-screen-trust\.js"><\/script>/)
  assert.match(html, /let secureMode = !params\.get\('token'\)/)
  assert.match(html, /window\.PolarisReceiverTrust\.openSecureSocket\(wsUrl/)
  const lanHost = new LocalLanHost({ deviceName: 'SS-Static', osName: 'macos', allowLanDiscovery: false })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  try {
    for (const p of [API_PATHS.SECOND_SCREEN_TRUST_JS, API_PATHS.SECOND_SCREEN_SOFT_CRYPTO_JS]) {
      const r = await fetch(`http://127.0.0.1:${lanHost.port}${p}`)
      assert.equal(r.status, 200, p)
      assert.match(r.headers.get('content-type'), /javascript/)
    }
  } finally {
    lanHost.dispose()
  }
  const sync = fs.readFileSync(path.join(ROOT, 'deploy/cloudflare-edge/scripts/sync-second-screen.mjs'), 'utf8')
  assert.match(sync, /SECOND_SCREEN_TRUST_JS/)
  console.log('[PASS] 19c. Browser receiver page: WebCrypto and pure-JS shim match the vectors, pair with the code, pin the host, seal frames, send no input, fall back on old hubs')
}

/** P7 wiring: LocalLanHost as a device endpoint with receiver trust (C6). */
async function testTvSearchAndInvite() {
  const tv = await import('../runtime/subsystems/tvDiscovery.mjs')
  const FP_ME = 'POLARIS-AAAA-BBBB-CCCC-DDDD'
  const FP_OTHER = 'POLARIS-1111-2222-3333-4444'

  // Pure helpers
  const ifaces = {
    en0: [{ family: 'IPv4', address: '10.10.10.3', netmask: '255.255.255.0', internal: false }],
    en1: [{ family: 'IPv4', address: '198.51.100.184', netmask: '255.255.255.0', internal: false }],
    lo0: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  }
  assert.equal(tv.pickLanIpFor('198.51.100.235', ifaces), '198.51.100.184', 'invite uses the interface on the TV subnet')
  assert.equal(tv.pickLanIpFor('172.16.0.9', ifaces), '10.10.10.3', 'falls back to the first LAN address')
  assert.deepEqual(tv.broadcastTargets(ifaces).sort(), ['10.10.10.255', '198.51.100.255', '255.255.255.255'])
  assert.equal(tv.parseTvBeacon({ type: 'other' }, '1.2.3.4', FP_ME), null)
  const b = tv.parseTvBeacon({ type: 'polaris:tv-beacon', name: 'BRAVIA\u0000 TV', receiverFp: 'junk', state: 'streaming', connectedHostFp: FP_OTHER, paired: true }, '192.168.1.7', FP_ME)
  assert.equal(b.name, 'BRAVIA TV')
  assert.equal(b.receiverFp, '', 'malformed fingerprints are dropped')
  assert.equal(b.connectedElsewhere, true)
  assert.equal(b.connectedToMe, false)
  assert.equal(tv.parseTvBeacon({ type: 'polaris:tv-beacon', state: 'waiting', connectedHostFp: FP_ME }, '192.168.1.7', FP_ME).connectedToMe, true)
  assert.equal(tv.parseTvBeacon({ type: 'polaris:tv-beacon', state: 'hacked' }, '192.168.1.7', FP_ME).state, 'idle')

  // A fake TV on a random loopback port answers search and invite.
  const fake = dgram.createSocket('udp4')
  await new Promise((r) => fake.bind(0, '127.0.0.1', r))
  const port = fake.address().port
  const seen = []
  fake.on('message', (buf, rinfo) => {
    const msg = JSON.parse(buf.toString('utf8'))
    seen.push(msg)
    let reply = null
    if (msg.type === 'polaris:tv-discover') {
      reply = { type: 'polaris:tv-beacon', v: 1, name: 'Fake TV', receiverFp: FP_OTHER, state: 'idle', paired: msg.hostFp === FP_ME, connectedHostFp: '', ts: msg.ts }
    } else if (msg.type === 'polaris:tv-invite') {
      reply = { type: 'polaris:tv-invite-result', v: 1, ok: true, reason: 'connect', ts: msg.ts }
    }
    if (reply) fake.send(Buffer.from(JSON.stringify(reply)), rinfo.port, rinfo.address)
  })
  try {
    const found = await tv.searchTvs({ myFp: FP_ME, timeoutMs: 300, targets: ['127.0.0.1'], port })
    assert.equal(found.length, 1, 'repeated beacons collapse to one entry per TV')
    assert.equal(found[0].name, 'Fake TV')
    assert.equal(found[0].paired, true, 'the search carries our fingerprint so the TV can say it paired with us')
    assert.equal(found[0].receiverFp, FP_OTHER)
    const res = await tv.inviteTv({ address: '127.0.0.1', wsBase: 'ws://127.0.0.1:9446', hostFp: FP_ME, hostName: 'Mac\n', port, timeoutMs: 1000 })
    assert.deepEqual(res, { ok: true, reason: 'connect' })
    const invite = seen.find((m) => m.type === 'polaris:tv-invite')
    assert.equal(invite.wsBase, 'ws://127.0.0.1:9446')
    assert.equal(invite.hostFp, FP_ME)
    assert.equal(invite.hostName, 'Mac', 'control characters are stripped from the name')
    const silent = await tv.inviteTv({ address: '127.0.0.1', wsBase: 'ws://127.0.0.1:9446', port: port + 1 === 65536 ? port - 1 : port + 1, timeoutMs: 200 })
    assert.deepEqual(silent, { ok: false, reason: 'no-answer' })
    assert.deepEqual(await tv.inviteTv({ address: 'tv.local', wsBase: 'ws://x:1' }), { ok: false, reason: 'bad-address' })
  } finally {
    fake.close()
  }
  console.log('[PASS] 19e. Search for TVs and invite (P7): subnet-matched invite address, beacon parsing, search/invite round trip')
}

async function testSecondScreenDeviceEndpoint(tempHome) {
  const rh = await import('../shared/receiverHandshake.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  const { createReceiverTrustDeps } = await import('../runtime/subsystems/localLanHost.mjs')
  const baseDir = path.join(tempHome, 'p7-endpoint')
  fs.mkdirSync(baseDir, { recursive: true })
  const plain = { encryptSecret: (x) => x, decryptSecret: (x) => x }
  const device = pt.loadOrCreateDeviceIdentity({ baseDir, ...plain })
  const audits = []
  const changed = []
  const receiverTrust = createReceiverTrustDeps({
    peerTrust: pt,
    baseDir,
    ...plain,
    getDeviceIdentity: () => device,
    hostName: () => 'P7 Mac',
    audit: (event, d) => audits.push({ event, ...d }),
    onChanged: (info) => changed.push(info),
  })
  const lanHost = new LocalLanHost({
    deviceName: 'P7-Host',
    osName: 'macos',
    allowLanDiscovery: true,
    peerTrust: pt,
    receiverTrust,
  })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const lanWs = `ws://127.0.0.1:${lanHost.port}`
  const opened = []
  try {
    // Sessions: no hostKey, no token in the receiver link; the host-stream socket path is gone.
    const sess = lanHost.createSecondScreenSession({ hostClientId: 'p7_host' })
    assert.equal('hostKey' in sess, false)
    assert.equal(sess.lanUrl.includes('token='), false)
    assert.equal(sess.receiverTrust, 2)
    const hostWs = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_HOST_WS}?ssToken=${sess.token}`)
    opened.push(hostWs)
    await sleep(80)
    assert.notEqual(hostWs.ws.readyState, WebSocket.OPEN, 'no loopback host-stream socket on a device endpoint')
    assert.equal(lanHost.getStatus().secondScreenReceiverTrust, true)
    assert.equal('legacySecondScreen' in lanHost.getStatus(), false)

    // Beacon: receiverTrust 2 and the receiver-facing key fingerprint.
    const beacon = await new Promise((resolve) => {
      const sock = dgram.createSocket('udp4')
      const timer = setTimeout(() => {
        sock.close()
        resolve(null)
      }, 600)
      sock.on('message', (buf) => {
        clearTimeout(timer)
        sock.close()
        resolve(JSON.parse(buf.toString('utf8')))
      })
      sock.bind(0, '127.0.0.1', () => sock.send(Buffer.from(JSON.stringify({ type: 'easyremote:discover', ts: Date.now() })), lanHost.discoveryPort, '127.0.0.1'))
    })
    assert.equal(beacon.capabilities.receiverTrust, 2)
    const hostKey = receiverTrust.hostKey()
    assert.equal(beacon.receiverKeyFp, pt.computePublicKeyFingerprint(hostKey.publicKeyHex))
    assert.equal(rh.verifyDeviceLink(hostKey.deviceLink, hostKey.publicKeyHex), true)
    assert.ok(fs.existsSync(path.join(baseDir, 'receiver-host-key.json')))

    // Pairing through the real endpoint and the IPC self peer; approval lands in the trust store.
    const host = attachSelfClient(lanHost)
    host.ws.send(JSON.stringify({ type: WS_TYPES.REGISTER, clientId: 'p7_host', codeId: '123456789', name: 'host', os: 'macos', runtime: 'electron' }))
    await sleep(60)
    const tvKey = rh.generateP256Identity()
    const tv = await openV2Receiver(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`, tvKey, { runtime: 'tv', keyProtection: 'keystore', name: 'Bedroom TV' })
    opened.push(tv)
    await sleep(150)
    const req = [...host.messages].reverse().find((m) => m.type === WS_TYPES.SECOND_SCREEN_PAIR_REQUEST)
    assert.equal(req?.pairCode, tv.code)
    host.ws.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_PAIR_DECISION, pairId: req.pairId, approve: true }))
    await sleep(120)
    assert.equal(tv.last(WS_TYPES.SECOND_SCREEN_JOINED)?.session?.token, sess.token)
    const rec = pt.getTrustedPeer(tvKey.publicKeyHex, { baseDir })
    assert.equal(rec.alg, 'p256')
    assert.equal(rec.permission, 'second-screen')
    assert.equal(rec.source, 'receiver-pairing')
    assert.equal(rec.os, 'android-tv')
    assert.equal(rec.keyProtection, 'keystore')
    assert.ok(rec.e2eSeenAt)
    assert.ok(changed.some((c) => c.kind === 'paired' && c.publicKeyHex === tvKey.publicKeyHex))
    assert.ok(lanHost.listSecondScreenReceivers().some((r) => r.publicKeyHex === tvKey.publicKeyHex && r.attached))

    // In-process host stream (what HostAgent attaches): frames sealed to the receiver, input dropped at the hub.
    const hs = lanHost.attachLocalSecondScreenHostStream(sess.token)
    const hostIn = []
    hs.on('message', (raw) => hostIn.push(JSON.parse(raw.toString())))
    let sentCb = false
    hs.send(Buffer.concat([Buffer.from([3, 3, 0, 0, 0, 1]), Buffer.from('p7-frame')]), { binary: true }, () => (sentCb = true))
    await sleep(80)
    assert.equal(sentCb, true, 'send callback fires like a socket')
    assert.ok(tv.frames.some((f) => f.toString().endsWith('p7-frame')))
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_INPUT, token: sess.token, payload: { type: 'mouse_move', nx: 0.9, ny: 0.9 } })
    await sleep(80)
    assert.equal(hostIn.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, 'a paired TV without a control grant is a display only')
    assert.ok(pt.setReceiverControlGrant(tvKey.publicKeyHex, { mode: 'control' }, { baseDir }))
    tv.sendSealed({ type: WS_TYPES.SECOND_SCREEN_INPUT, token: sess.token, payload: { type: 'mouse_move', nx: 0.9, ny: 0.9 } })
    await sleep(80)
    assert.equal(hostIn.some((m) => m.type === WS_TYPES.SECOND_SCREEN_INPUT), false, 'a control grant applies only to the TV remote channel')

    // Revocation (HostAgent: revokeTrustedPeer + kick): closed at once, the next attempt pairs again.
    pt.revokeTrustedPeer(tvKey.publicKeyHex, { baseDir })
    assert.ok(lanHost.kickSecondScreenReceiver(tvKey.publicKeyHex) >= 1)
    await sleep(80)
    assert.equal(tv.closed, 4403)
    const tvAgain = await openV2Receiver(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`, tvKey, { runtime: 'tv' })
    opened.push(tvAgain)
    await sleep(150)
    assert.ok(tvAgain.last(WS_TYPES.SECOND_SCREEN_PAIR_PENDING), 'after revocation the receiver must pair again')

    // A tokenless legacy join cannot create a pairing request.
    const old = await openWs(`${lanWs}${API_PATHS.SECOND_SCREEN_WS}`)
    opened.push(old)
    old.ws.send(JSON.stringify({ type: WS_TYPES.SECOND_SCREEN_JOIN, screen: { deviceLabel: 'Old TV' } }))
    await sleep(80)
    assert.equal(old.messages.find((m) => m.type === WS_TYPES.SECOND_SCREEN_JOINED)?.error, 'UPGRADE_REQUIRED')
    host.ws.close()
  } finally {
    for (const o of opened) {
      try {
        o.ws.close()
      } catch {}
    }
    lanHost.dispose()
  }

  const app = fs.readFileSync(path.join(ROOT, 'src/context/AppContext.tsx'), 'utf8')
  assert.ok(app.includes("if (msg.v !== 2 || typeof msg.pairCode !== 'string' || !/^\\d{6}$/.test(msg.pairCode)) return"),
    'only an authenticated pairing request with a six-digit comparison code may be displayed')

  // Main-process and renderer wiring.
  const agent = fs.readFileSync(path.join(ROOT, 'electron/hostAgent.cjs'), 'utf8')
  assert.match(agent, /subs\.localLanMod\.createReceiverTrustDeps\(/)
  assert.match(agent, /this\.localLanHostRef\?\.attachLocalSecondScreenHostStream\(String\(directToken\)\)/)
  assert.match(agent, /kickSecondScreenReceiver\(prev\.publicKeyHex\)/)
  const ctl = fs.readFileSync(path.join(ROOT, 'src/context/useSecondScreenController.ts'), 'utf8')
  assert.match(ctl, /const lanHostStream = transport\?\.mode === 'lan'/)
  assert.doesNotMatch(ctl, /ws:\/\/127\.0\.0\.1:\$\{transport\.port\}\/second-screen-host-ws/)
  const preload = fs.readFileSync(path.join(ROOT, 'electron/preload.cjs'), 'utf8')
  assert.match(preload, /lanSecondScreenReceivers: \(\) => ipcRenderer\.invoke\('native:lanSecondScreenReceivers'\)/)
  console.log('[PASS] 19d. LAN device endpoint (P7): no hostKey / token links, in-process host stream, beacon receiverTrust, pairing into the trust store, revocation kick, legacy joins refused')
}

async function testCredentialsOutOfUrl(tempHome) {
  // ---------- shared/wsAuth: encoding round trips ----------
  const hubToken = 'hub-secret-2'
  const accountToken = 'eyJhbGciOi.payload+/=.sig 账号'
  const protocols = buildWsAuthProtocols({ hubToken, accountToken })
  assert.equal(protocols[0], WS_AUTH_PROTOCOL)
  for (const p of protocols) assert.match(p, /^[A-Za-z0-9._-]+$/, `subprotocol must be a valid HTTP token: ${p}`)
  assert.equal(protocols.join(',').includes(hubToken), false, 'tokens are encoded, not raw')
  assert.deepEqual(parseWsAuthProtocols(protocols.join(', ')), { hubToken, accountToken })
  assert.deepEqual(buildWsAuthProtocols({}), [])
  assert.deepEqual(buildWsAuthHeaders({ hubToken, accountToken }), {
    Authorization: `Bearer ${hubToken}`,
    'x-account-token': accountToken,
  })
  const split = splitWsAuthUrl(`wss://hub.example.com/api/v1/tunnel-ws?tunnelId=t1&role=host&token=${hubToken}&accountToken=abc`)
  assert.equal(split.url, 'wss://hub.example.com/api/v1/tunnel-ws?tunnelId=t1&role=host')
  assert.equal(split.hubToken, hubToken)
  assert.equal(split.accountToken, 'abc')
  assert.equal(stripWsAuthUrl('ws://10.0.0.2:9446/?accountToken=leak'), 'ws://10.0.0.2:9446/')

  // ---------- server accepts header / subprotocol credentials; query is legacy-only ----------
  const port = 25446 + Math.floor(Math.random() * 800)
  const srvHome = path.join(tempHome, 'ws-auth-server')
  fs.mkdirSync(srvHome, { recursive: true })
  const proc = await startIsolatedServer(srvHome, port, { EASYREMOTE_AUTH_TOKEN: hubToken })
  const base = `ws://127.0.0.1:${port}/`
  const outcome = (ws, ms = 400) =>
    new Promise((resolve) => {
      let opened = false
      const timer = setTimeout(() => resolve({ opened, closeCode: null }), ms)
      ws.once('open', () => (opened = true))
      ws.once('close', (code) => {
        clearTimeout(timer)
        resolve({ opened, closeCode: code })
      })
      ws.once('error', () => {})
    })
  const sockets = []
  const track = (ws) => (sockets.push(ws), ws)
  try {
    const viaProtocol = track(new WebSocket(base, buildWsAuthProtocols({ hubToken })))
    const r1 = await outcome(viaProtocol)
    assert.equal(r1.closeCode, null, 'subprotocol credentials are accepted')
    assert.equal(viaProtocol.protocol, WS_AUTH_PROTOCOL, 'server selects only the plain protocol, never a token entry')

    const viaHeader = track(new WebSocket(base, { headers: buildWsAuthHeaders({ hubToken }) }))
    assert.equal((await outcome(viaHeader)).closeCode, null, 'Authorization header credentials are accepted')

    const none = track(new WebSocket(base))
    assert.equal((await outcome(none)).closeCode, 4001, 'no credentials -> 4001')

    const wrong = track(new WebSocket(base, buildWsAuthProtocols({ hubToken: 'nope' })))
    assert.equal((await outcome(wrong)).closeCode, 4001, 'wrong subprotocol token -> 4001')

    const legacy = track(new WebSocket(`${base}?token=${hubToken}`))
    assert.equal((await outcome(legacy)).closeCode, null, 'URL query credentials still work for one release')

    const tunnel = track(
      new WebSocket(`ws://127.0.0.1:${port}${API_PATHS.TUNNEL_WS}?tunnelId=t_auth_1&role=controller`, {
        headers: buildWsAuthHeaders({ hubToken }),
      })
    )
    assert.equal((await outcome(tunnel)).closeCode, null, 'tunnel accepts header credentials')
    const tunnelNoAuth = track(new WebSocket(`ws://127.0.0.1:${port}${API_PATHS.TUNNEL_WS}?tunnelId=t_auth_2&role=host`))
    assert.equal((await outcome(tunnelNoAuth)).closeCode, 4001, 'tunnel without credentials -> 4001')
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate()
      } catch {}
    }
    proc.kill()
  }

  // ---------- clients: no credentials in on-the-wire URLs ----------
  const hostAgentSrc = fs.readFileSync(path.join(ROOT, 'electron', 'hostAgent.cjs'), 'utf8')
  assert.equal(
    (hostAgentSrc.match(/new WebSocket\(/g) || []).length,
    1,
    'main-process sockets are opened only through openAuthWebSocket'
  )
  // SignalingClient subprotocol auth: behavior test 22.

  console.log('[PASS] 20. Credentials out of URLs: subprotocol/header auth, legacy query fallback, tunnel auth')
}

async function waitForMsg(client, pred, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = client.messages.find(pred)
    if (hit) return hit
    await sleep(15)
  }
  return null
}

/**
 * Behavior parity of the two hubs (signaling server and LocalLanHost) for the protocol logic they share:
 * session-request gating (assist code / workspace / self-connection / offline) and register edge cases.
 * Known intentional differences are asserted per hub so a refactor cannot silently change either side.
 * Server-only: reconnect grace, session resume and takeover.
 */
/**
 * P4 (D1b): this device's app is the LAN hub's IPC self peer. Nothing remote can take its clientId, only it
 * represents the host, its assist code is checked in-process, and CLI local actions reach it over IPC.
 */
async function testLanSelfPeerOverIpc(tempHome) {
  const { mkId, signRegister, nonceOf, send, reg, closeAll } = hubTestKit(tempHome)
  const hostKey = mkId('self-host')
  process.env.EASYREMOTE_LOCAL_ACTION_TOKEN = 'p4-local-action-token-0123456789'
  const lanHost = new LocalLanHost({
    deviceName: 'Self-Host',
    osName: 'macos',
    publicKeyHex: hostKey.publicKeyHex,
    allowLanDiscovery: false,
  })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const wsUrl = `ws://127.0.0.1:${lanHost.port}`
  const httpBase = `http://127.0.0.1:${lanHost.port}`
  let self, ctrl, squatter, fakeElectron, thief
  try {
    // 1. A loopback socket claiming runtime=electron is no longer "this device".
    fakeElectron = await openWs(wsUrl)
    send(fakeElectron, reg('fake_local_app'))
    assert.ok(await waitForMsg(fakeElectron, (m) => m.type === WS_TYPES.REGISTERED))
    assert.equal((await (await fetch(`${httpBase}/health`)).json()).hostPeer?.clientId, '')
    assert.equal(lanHost.getLocalHostPeers().length, 0)

    // 2. A socket already squatting on the app's clientId is evicted when the app registers.
    squatter = await openWs(wsUrl)
    send(squatter, reg('self_app_1'))
    assert.ok(await waitForMsg(squatter, (m) => m.type === WS_TYPES.REGISTERED))
    self = attachSelfClient(lanHost)
    send(self, reg('self_app_1', { allowAssist: true, assistCode: 'XYZ789', publicKeyHex: hostKey.publicKeyHex }))
    assert.ok(self.messages.some((m) => m.type === WS_TYPES.REGISTERED && m.peer?.clientId === 'self_app_1'))
    await sleep(80)
    assert.notEqual(squatter.ws.readyState, WebSocket.OPEN, 'squatter on the app clientId is closed')
    const health = await (await fetch(`${httpBase}/health`)).json()
    assert.equal(health.hostPeer?.clientId, 'self_app_1')
    assert.equal(lanHost.wsPeers.get('self_app_1').meta.verifiedPublicKeyHex, hostKey.publicKeyHex)
    assert.equal(lanHost.wsPeers.get('self_app_1').meta.assistCode, 'XYZ789')

    // 3. No socket can take the reserved clientId: plain register or a valid proof for the host's own key.
    thief = await openWs(wsUrl)
    send(thief, reg('self_app_1'))
    const refused = await waitForMsg(thief, (m) => m.type === 'register:auth_result' && m.ok === false)
    assert.equal(refused?.code, 'CLIENT_ID_IN_USE')
    send(thief, signRegister(hostKey, nonceOf(thief), 'self_app_1'))
    await sleep(80)
    assert.equal(thief.messages.some((m) => m.type === WS_TYPES.REGISTERED), false)
    assert.equal(lanHost.wsPeers.get('self_app_1').ws.isSelfIpc, true)

    // 4. Inbound session over a real socket: assist gate against the IPC-supplied code, delivered in order.
    ctrl = await openWs(wsUrl)
    send(ctrl, reg('lan_ctrl_9'))
    assert.ok(await waitForMsg(ctrl, (m) => m.type === WS_TYPES.REGISTERED))
    send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'sp1', targetClientId: 'self_app_1', requireCode: true, assistCode: 'NOPE00' })
    assert.equal((await waitForMsg(ctrl, (m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === 'sp1'))?.code, ERROR_CODES.INVALID_CODE)
    send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'sp2', targetClientId: 'self_app_1', requireCode: true, assistCode: 'xyz789' })
    await sleep(80)
    const incoming = self.messages.find((m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'sp2')
    assert.equal(incoming?.reason, 'assist_code')
    assert.equal(incoming?.isLanDirect, true)
    send(ctrl, { type: 'webrtc:offer', toClientId: 'self_app_1', sessionId: 'sp2', sdp: { type: 'offer', sdp: 'o' } })
    for (let i = 0; i < 3; i++) send(ctrl, { type: 'webrtc:ice', toClientId: 'self_app_1', sessionId: 'sp2', candidate: { candidate: `c${i}` } })
    await sleep(80)
    const seq = self.messages.filter((m) => m.sessionId === 'sp2' && /^webrtc:/.test(m.type)).map((m) => m.candidate?.candidate || m.type)
    assert.deepEqual(seq, ['webrtc:offer', 'c0', 'c1', 'c2'])
    send(self, { type: 'webrtc:answer', toClientId: 'lan_ctrl_9', sessionId: 'sp2', sdp: { type: 'answer', sdp: 'a' } })
    const answer = await waitForMsg(ctrl, (m) => m.type === 'webrtc:answer')
    assert.equal(answer?.fromClientId, 'self_app_1')
    assert.equal(answer?.fromVerifiedPublicKeyHex, hostKey.publicKeyHex)

    // 5. CLI local actions reach the app over IPC; bearer and no-Origin required.
    const auth = { Authorization: 'Bearer p4-local-action-token-0123456789', 'Content-Type': 'application/json' }
    const body = JSON.stringify({ kind: 'desktop', clientId: 'some_cloud_device' })
    assert.equal((await fetch(`${httpBase}${API_PATHS.LOCAL_OPEN_WINDOW}`, { method: 'POST', body })).status, 401)
    assert.equal(
      (await fetch(`${httpBase}${API_PATHS.LOCAL_OPEN_WINDOW}`, { method: 'POST', body, headers: { ...auth, Origin: 'http://evil.example' } })).status,
      403
    )
    const pending = fetch(`${httpBase}${API_PATHS.LOCAL_OPEN_WINDOW}`, { method: 'POST', body, headers: auth })
    const action = await waitForMsg(self, (m) => m.type === WS_TYPES.LOCAL_ACTION && m.action === 'open_window')
    assert.equal(action?.payload?.clientId, 'some_cloud_device')
    // A target the LAN hub does not know carries no hub-made device record: the app must resolve it itself.
    assert.equal(action?.payload?.device, undefined)
    lanHost.selfSend(self.attachId, { type: 'local:action_response', requestId: action.requestId, ok: true, data: { opened: true } })
    const done = await pending
    assert.equal(done.status, 200)
    assert.equal((await done.json()).opened, true)

    // 6. Re-attach supersedes: the old attach id is dead and its sink is told; detach removes the peer.
    const old = self
    self = attachSelfClient(lanHost)
    assert.ok(old.messages.some((m) => m.type === '__self_closed' && m.reason === 'superseded'))
    assert.equal(lanHost.selfSend(old.attachId, { type: 'ping' }), false)
    assert.equal(lanHost.wsPeers.has('self_app_1'), false)
    send(self, reg('self_app_1'))
    assert.equal(lanHost.getLocalHostPeers().length, 1)
    const offline = fetch(`${httpBase}${API_PATHS.LOCAL_OPEN_WINDOW}`, { method: 'POST', body, headers: auth })
    await waitForMsg(self, (m) => m.type === WS_TYPES.LOCAL_ACTION && m.requestId)
    self.ws.close()
    assert.equal((await offline).status, 503, 'pending local actions fail fast when the app detaches')
    assert.equal(lanHost.wsPeers.has('self_app_1'), false)
    assert.equal((await (await fetch(`${httpBase}${API_PATHS.LOCAL_OPEN_WINDOW}`, { method: 'POST', body, headers: auth })).status), 503)
  } finally {
    closeAll(ctrl, squatter, fakeElectron, thief)
    delete process.env.EASYREMOTE_LOCAL_ACTION_TOKEN
    lanHost.dispose()
  }
  console.log('[PASS] 23. LAN hub self peer over IPC: reserved id, host identity, in-process assist gate, local actions')
}

async function testTrustSchemaV2AndPermissions(tempHome) {
  const baseDir = path.join(tempHome, 'trust-v2')
  fs.mkdirSync(baseDir, { recursive: true })
  const plain = { encryptSecret: (x) => x, decryptSecret: (x) => x }
  const peerA = loadOrCreateDeviceIdentity({ baseDir: path.join(baseDir, 'a'), ...plain })
  const peerB = loadOrCreateDeviceIdentity({ baseDir: path.join(baseDir, 'b'), ...plain })
  const peerC = loadOrCreateDeviceIdentity({ baseDir: path.join(baseDir, 'c'), ...plain })
  const file = path.join(baseDir, 'trusted-peers.json')

  // 1. A schema 1 store reads as ed25519 / full / legacy / remembered: no behaviour change for existing peers.
  fs.writeFileSync(file, JSON.stringify({ schema: 1, peers: [{ publicKeyHex: peerA.publicKeyHex, name: 'Old-A', trustedAt: 1 }] }))
  const legacy = getTrustedPeer(peerA.publicKeyHex, { baseDir })
  assert.equal(legacy.alg, 'ed25519')
  assert.equal(legacy.permission, 'full')
  assert.equal(legacy.source, 'legacy')
  assert.equal(legacy.remember, true)
  assert.equal(fs.existsSync(path.join(baseDir, 'trusted-peers.v1.bak')), false, 'reading never rewrites')

  // 2. The first write migrates to schema 2 and keeps the v1 file once; existing permission/source survive updates.
  trustPeer({ publicKeyHex: peerB.publicKeyHex, name: 'B', permission: 'view', source: 'code' }, { baseDir })
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(doc.schema, 2)
  assert.ok(fs.existsSync(path.join(baseDir, 'trusted-peers.v1.bak')))
  assert.equal(JSON.parse(fs.readFileSync(path.join(baseDir, 'trusted-peers.v1.bak'), 'utf8')).schema, 1)
  assert.equal(getTrustedPeer(peerA.publicKeyHex, { baseDir }).source, 'legacy', 'migrated rows keep legacy')
  trustPeer({ publicKeyHex: peerB.publicKeyHex, name: 'B2' }, { baseDir })
  const b = getTrustedPeer(peerB.publicKeyHex, { baseDir })
  assert.equal(b.permission, 'view', 'an update without permission keeps it')
  assert.equal(b.source, 'code')
  assert.equal(b.name, 'B2')

  // 3. remember:false is a session-only grant: nothing is stored. Browsers are capped at second-screen.
  const once = trustPeer({ publicKeyHex: peerC.publicKeyHex, source: 'code', remember: false }, { baseDir })
  assert.equal(once.remember, false)
  assert.equal(isPeerTrusted(peerC.publicKeyHex, { baseDir }), false)
  const web = trustPeer({ publicKeyHex: peerC.publicKeyHex, runtime: 'web', permission: 'full', source: 'lan-pairing' }, { baseDir })
  assert.equal(web.permission, 'second-screen')
  assert.equal(listTrustedPeers({ baseDir }).length, 3)

  // 4. Session proof returns the record's permission and source.
  const sessionId = 'trust-v2-1'
  const sig = signPeerChallenge({ privateKeyPem: peerB.privateKeyPem, sessionId, fromClientId: 'b', targetClientId: 'host' })
  const ver = verifyIncomingPeerAuth({
    peerAuth: { publicKeyHex: peerB.publicKeyHex, signatureHex: sig.signatureHex, timestampMs: sig.timestampMs },
    sessionId,
    fromClientId: 'b',
    targetClientId: 'host',
    baseDir,
  })
  assert.equal(ver.trusted, true)
  assert.equal(ver.permission, 'view')
  assert.equal(ver.source, 'code')
  revokeTrustedPeer(peerB.publicKeyHex, { baseDir })
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schema, 2)

  // 5. Permission algebra and the host gates.
  assert.equal(minPermission('full', permissionForMode('view')), 'view')
  assert.equal(minPermission('view', permissionForMode('control')), 'view', 'asking for control cannot raise a view record')
  assert.equal(minPermission('second-screen', 'full'), 'second-screen')
  assert.equal(capPermissionForRuntime('full', 'electron'), 'full')
  assert.equal(isControlAllowed('full', { type: 'mouse_down' }), true)
  for (const type of ['mouse_down', 'mouse_move', 'key_event', 'shortcut', 'clipboard:sync', 'SimpleAction.lockScreen', 'SimpleAction.privacyScreen', 'session:control_mode', 'brand_new_input']) {
    assert.equal(isControlAllowed('view', { type }), false, `view drops ${type}`)
  }
  for (const type of ['request_keyframe', 'SimpleAction.selectDisplay', 'stream:reconfigure']) {
    assert.equal(isControlAllowed('view', { type }), true, `view keeps ${type}`)
  }
  assert.equal(isControlAllowed('view', { type: 'stream:reconfigure', switchHostDisplay: true }), false, 'view cannot change the host display mode')
  assert.equal(isControlAllowed('second-screen', { type: 'request_keyframe' }), false)
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.FS_LIST), false)
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.TERM_OPEN), false)
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.LAUNCH_APP), false)
  assert.equal(isRpcAllowed('view', 'system:start_native_media'), true)
  assert.equal(isRpcAllowed('full', RPC_ACTIONS.FS_LIST), true)

  // 6. Wiring: both host entry points and the main-process injector are gated.
  const appCtx = fs.readFileSync(path.join(ROOT, 'src/context/AppContext.tsx'), 'utf8')
  assert.match(appCtx, /if \(!isControlAllowed\(hostPermissionFor\(peerClientId\), msg\)\) return/)
  assert.match(appCtx, /if \(!isRpcAllowed\(hostPermissionFor\(fromClientId\), action\)\)/)
  assert.match(appCtx, /grantedMode: hostGrantRef\.current\?\.permission === 'view'/)
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  assert.match(ipc, /if \(hostInputPermission !== 'full'\) return \{ ok: false, error: 'view-only-session' \}/)

  // 7. P7 receivers: P-256 records round-trip, are always capped at second-screen (on write and on read), never pass
  //    the Ed25519 peer proof, and never open the main desktop.
  const pt = await import('../shared/peerTrust.mjs')
  const tp = await import('../shared/trustPermission.mjs')
  const rh = await import('../shared/receiverHandshake.mjs')
  const tv = rh.generateP256Identity()
  const browser = rh.generateP256Identity()
  const tvRec = trustPeer({ alg: 'p256', publicKeyHex: tv.publicKeyHex, name: 'Living Room TV', os: 'android-tv', runtime: 'tv', permission: 'full', source: 'receiver-pairing', keyProtection: 'keystore' }, { baseDir })
  assert.equal(tvRec.alg, 'p256')
  assert.equal(tvRec.permission, 'second-screen', 'capped on write')
  assert.equal(tvRec.source, 'receiver-pairing')
  assert.equal(tvRec.keyProtection, 'keystore')
  assert.match(tvRec.fingerprint, /^POLARIS-[0-9A-F]{4}-/)
  assert.equal(tvRec.fingerprint, pt.computePublicKeyFingerprint(tv.publicKeyHex))
  assert.equal(
    tvRec.fingerprint.slice(8).replace(/-/g, ''),
    crypto.createHash('sha256').update(Buffer.from(tv.publicKeyHex, 'hex')).digest('hex').toUpperCase().slice(0, 16),
    'fingerprint is over the raw 65-byte point'
  )
  // A runtime that claims to be a desktop does not lift the cap for a P-256 key.
  trustPeer({ alg: 'p256', publicKeyHex: browser.publicKeyHex, runtime: 'electron', permission: 'full', source: 'receiver-pairing' }, { baseDir })
  assert.equal(getTrustedPeer(browser.publicKeyHex, { baseDir }).permission, 'second-screen')
  assert.equal(getTrustedPeer(browser.publicKeyHex, { baseDir }).keyProtection, 'software')
  // A hand-edited file cannot raise it either.
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.peers = raw.peers.map((p) => (p.publicKeyHex === tv.publicKeyHex ? { ...p, permission: 'full', runtime: 'electron' } : p))
  fs.writeFileSync(file, JSON.stringify(raw))
  assert.equal(getTrustedPeer(tv.publicKeyHex, { baseDir }).permission, 'second-screen', 'capped on read')
  assert.equal(tp.capPermissionForKey('full', { alg: 'p256', runtime: 'electron' }), 'second-screen')
  assert.equal(tp.capPermissionForRuntime('full', 'tv'), 'second-screen')
  assert.equal(tp.capPermissionForKey('full', { alg: 'ed25519', runtime: 'electron' }), 'full')
  assert.equal(tp.normalizeTrustSource('receiver-pairing'), 'receiver-pairing')
  assert.equal(modeForPermission(getTrustedPeer(tv.publicKeyHex, { baseDir }).permission), null, 'no main-desktop session mode')
  // The Ed25519 session proof refuses a P-256 key outright.
  const p256AsPeer = verifyIncomingPeerAuth({
    peerAuth: { publicKeyHex: tv.publicKeyHex, signatureHex: 'aa'.repeat(64), timestampMs: Date.now() },
    sessionId: 'x',
    fromClientId: 'tv',
    targetClientId: 'host',
    baseDir,
  })
  assert.equal(p256AsPeer.ok, false)
  assert.equal(p256AsPeer.trusted, false)
  assert.equal(verifyPeerChallenge({ publicKeyHex: tv.publicKeyHex, signatureHex: 'aa'.repeat(64), sessionId: 'x', fromClientId: 'tv', targetClientId: 'host', timestampMs: Date.now() }).ok, false)
  // A schema 1 file never yields P-256 rows; mixed schema 2 files keep both kinds.
  assert.equal(listTrustedPeers({ baseDir }).filter((p) => p.alg === 'p256').length, 2)
  assert.equal(listTrustedPeers({ baseDir }).filter((p) => p.alg === 'ed25519').length >= 2, true)
  // lastSeen / revoke for P-256.
  const touched = pt.touchTrustedPeer(tv.publicKeyHex, { baseDir, nowMs: 42, e2e: true })
  assert.equal(touched.lastSeenAt, 42)
  assert.equal(touched.e2eSeenAt, 42)
  assert.equal(pt.touchTrustedPeer(rh.generateP256Identity().publicKeyHex, { baseDir }), null)
  assert.equal(revokeTrustedPeer(tv.publicKeyHex, { baseDir }).removed, true)
  assert.equal(getTrustedPeer(tv.publicKeyHex, { baseDir }), null)
  assert.throws(() => trustPeer({ alg: 'p256', publicKeyHex: peerA.publicKeyHex }, { baseDir }), /P-256/)
  // An untouched schema 1 file is still byte-for-byte what was written.
  const v1Dir = path.join(baseDir, 'v1-only')
  fs.mkdirSync(v1Dir, { recursive: true })
  const v1Body = JSON.stringify({ schema: 1, peers: [{ publicKeyHex: peerA.publicKeyHex, name: 'Old-A', trustedAt: 1 }, { alg: 'p256', publicKeyHex: tv.publicKeyHex }] })
  fs.writeFileSync(path.join(v1Dir, 'trusted-peers.json'), v1Body)
  assert.equal(listTrustedPeers({ baseDir: v1Dir }).length, 1, 'schema 1 rows are Ed25519 only')
  assert.equal(fs.readFileSync(path.join(v1Dir, 'trusted-peers.json'), 'utf8'), v1Body)

  // 8. The host's receiver-facing P-256 key: created once, sealed, reloaded; the device link verifies.
  const hkDir = path.join(baseDir, 'host-key')
  const sealed = { encryptSecret: (x) => `sealed:${Buffer.from(x).toString('base64')}`, decryptSecret: (x) => Buffer.from(String(x).slice(7), 'base64').toString() }
  const hk1 = pt.loadOrCreateReceiverHostKey({ baseDir: hkDir, ...sealed, deviceIdentity: peerA })
  const hk2 = pt.loadOrCreateReceiverHostKey({ baseDir: hkDir, ...sealed, deviceIdentity: peerA })
  assert.match(hk1.publicKeyHex, /^04[0-9a-f]{128}$/)
  assert.equal(hk2.publicKeyHex, hk1.publicKeyHex)
  const hkFile = JSON.parse(fs.readFileSync(path.join(hkDir, 'receiver-host-key.json'), 'utf8'))
  assert.equal(hkFile.alg, 'p256')
  assert.equal(String(hkFile.privateKeyEncrypted).includes('BEGIN'), false, 'private key sealed at rest')
  assert.equal(rh.verifyDeviceLink(hk1.deviceLink, hk1.publicKeyHex), true)
  assert.equal(hk1.deviceLink.publicKeyHex, peerA.publicKeyHex)
  assert.equal(pt.loadOrCreateReceiverHostKey({ baseDir: hkDir, ...sealed }).deviceLink, null)
  console.log('[PASS] 25. Trust store schema 2 (migration, permission, source, remember), host-side view-only gates, P-256 receiver records capped at second-screen')
}

async function testAccountDeviceCertificates(tempHome) {
  const home = path.join(tempHome, 'device-ca-server')
  fs.mkdirSync(home, { recursive: true })
  const port = 23446 + Math.floor(Math.random() * 1000)
  const proc = await startIsolatedServer(home, port)
  const base = `http://127.0.0.1:${port}`
  const plain = { encryptSecret: (x) => x, decryptSecret: (x) => x }
  const dev = (n) => loadOrCreateDeviceIdentity({ baseDir: path.join(home, `dev-${n}`), ...plain })
  const post = async (p, body, token) => {
    const r = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-account-token': token } : {}) },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: await r.json() }
  }
  try {
    const health = await (await fetch(`${base}${API_PATHS.HEALTH}`)).json()
    if (!health.authEnabled) {
      console.log('[SKIP] 26. Account device certificates (community edition has no accounts)')
      return
    }
    assert.equal(health.capabilities?.deviceCert, 1)
    const ca = (await (await fetch(`${base}${API_PATHS.AUTH_DEVICE_CA}`)).json()).ca
    assert.match(ca.publicKeyHex, /^[a-f0-9]{64}$/)
    assert.equal(fs.existsSync(path.join(home, 'device-ca-key.pem')), true)
    assert.equal(fs.statSync(path.join(home, 'device-ca-key.pem')).mode & 0o777, 0o600)

    const reg = await post(API_PATHS.AUTH_LOGIN, { accountId: '888000111', nickname: 'Carol', password: 'carol-password', mode: 'register' })
    const token = reg.body.account.token
    const accountId = reg.body.account.accountId || '888000111'
    const enroll = (d, extra = {}) =>
      post(
        API_PATHS.ACCOUNT_DEVICE_KEY_ENROLL,
        { name: `dev-${d.fingerprint.slice(-4)}`, os: 'macos', ...extra, proof: signDeviceProof({ purpose: 'enroll', accountId, devicePublicKeyHex: d.publicKeyHex, signerPublicKeyHex: d.publicKeyHex, privateKeyPem: d.privateKeyPem }) },
        token
      )
    const first = dev('first')
    const second = dev('second')
    const third = dev('third')

    // No token / forged proof are refused.
    assert.equal((await post(API_PATHS.ACCOUNT_DEVICE_KEY_ENROLL, {})).status, 401)
    const forged = signDeviceProof({ purpose: 'enroll', accountId, devicePublicKeyHex: second.publicKeyHex, signerPublicKeyHex: second.publicKeyHex, privateKeyPem: first.privateKeyPem })
    assert.equal((await post(API_PATHS.ACCOUNT_DEVICE_KEY_ENROLL, { proof: forged }, token)).status, 400)
    // P7: a receiver (P-256) key never enrolls, so it can never take the same-account path.
    const rhEnroll = await import('../shared/receiverHandshake.mjs')
    const recvKey = rhEnroll.generateP256Identity()
    const p256Enroll = await post(API_PATHS.ACCOUNT_DEVICE_KEY_ENROLL, { proof: { alg: 'p256', publicKeyHex: recvKey.publicKeyHex, signatureHex: 'aa'.repeat(64) } }, token)
    assert.equal(p256Enroll.status, 400)
    assert.equal(p256Enroll.body.code, 'DEVICE_KEY_NOT_ENROLLABLE')
    const p256NoAlg = await post(API_PATHS.ACCOUNT_DEVICE_KEY_ENROLL, { proof: { publicKeyHex: recvKey.publicKeyHex } }, token)
    assert.equal(p256NoAlg.body.code, 'DEVICE_KEY_NOT_ENROLLABLE')

    // 1. The account's first device is active at once; its certificate verifies against the CA, for that account only.
    const e1 = await enroll(first)
    assert.equal(e1.body.status, 'active')
    assert.equal(e1.body.cert.payload.approval.method, 'first-device')
    assert.equal(verifyAccountDeviceCert(e1.body.cert, { caPublicKeyHex: ca.publicKeyHex, expectedAccountId: accountId, devicePublicKeyHex: first.publicKeyHex }).ok, true)
    assert.equal(verifyAccountDeviceCert(e1.body.cert, { caPublicKeyHex: ca.publicKeyHex, expectedAccountId: '999' }).reason, 'other-account')
    assert.equal(verifyAccountDeviceCert(e1.body.cert, { caPublicKeyHex: second.publicKeyHex }).ok, false, 'another CA key does not verify it')
    const tampered = JSON.parse(JSON.stringify(e1.body.cert))
    tampered.payload.accountId = '999'
    assert.equal(verifyAccountDeviceCert(tampered, { caPublicKeyHex: ca.publicKeyHex }).reason, 'bad-cert-signature')

    // 2. A second device waits, with the same short code both sides can show; only an active device can approve it.
    const e2 = await enroll(second)
    assert.equal(e2.body.status, 'pending')
    assert.equal(e2.body.cert, undefined)
    assert.equal(e2.body.shortCode, computeDeviceShortCode(second.publicKeyHex, accountId))
    const approveBy = (signer, target) =>
      post(API_PATHS.ACCOUNT_DEVICE_KEY_APPROVE, { devicePublicKeyHex: target.publicKeyHex, proof: signDeviceProof({ purpose: 'approve', accountId, devicePublicKeyHex: target.publicKeyHex, signerPublicKeyHex: signer.publicKeyHex, privateKeyPem: signer.privateKeyPem }) }, token)
    assert.equal((await approveBy(third, second)).status, 403, 'an unknown key cannot approve')
    assert.equal((await approveBy(first, second)).status, 200)
    const e2b = await enroll(second)
    assert.equal(e2b.body.status, 'active')
    assert.equal(e2b.body.cert.payload.approval.approverPublicKeyHex, first.publicKeyHex)

    // 3. No device to approve: the account password lets a new device in (wrong password counts toward a limit).
    assert.equal((await enroll(third, { password: 'nope' })).status, 403)
    const e3 = await enroll(third, { password: 'carol-password' })
    assert.equal(e3.body.status, 'active')
    assert.equal(e3.body.cert.payload.approval.method, 'password')

    // 4. Revoke: by an active device only; a revoked key cannot simply re-enroll, even with the password.
    const revoke = (signer, target) =>
      post(API_PATHS.ACCOUNT_DEVICE_KEY_REVOKE, { devicePublicKeyHex: target.publicKeyHex, proof: signDeviceProof({ purpose: 'revoke', accountId, devicePublicKeyHex: target.publicKeyHex, signerPublicKeyHex: signer.publicKeyHex, privateKeyPem: signer.privateKeyPem }) }, token)
    const rv = await revoke(first, third)
    assert.equal(rv.status, 200)
    assert.equal(rv.body.devices.find((d) => d.publicKeyHex === third.publicKeyHex).status, 'revoked')
    assert.equal((await enroll(third, { password: 'carol-password' })).status, 403)
    assert.equal((await revoke(third, first)).status, 403, 'a revoked device cannot revoke others')
    const list = await (await fetch(`${base}${API_PATHS.ACCOUNT_DEVICE_KEYS}`, { headers: { 'x-account-token': token } })).json()
    assert.deepEqual(list.devices.map((d) => d.status), ['active', 'active', 'revoked'])

    // 4b. It can explicitly re-apply: then it is pending again (never auto-activated), shows its code in the device
    // list so another device can approve it later, and comes back once approved, or with the password.
    const listDevices = async () =>
      (await (await fetch(`${base}${API_PATHS.ACCOUNT_DEVICE_KEYS}`, { headers: { 'x-account-token': token } })).json()).devices
    const re = await enroll(third, { reapply: true })
    assert.equal(re.body.status, 'pending')
    assert.equal(re.body.shortCode, computeDeviceShortCode(third.publicKeyHex, accountId))
    const pendingRow = (await listDevices()).find((d) => d.publicKeyHex === third.publicKeyHex)
    assert.equal(pendingRow.status, 'pending')
    assert.equal(pendingRow.shortCode, re.body.shortCode, 'pending rows carry the code for a later approval')
    assert.equal('shortCode' in (await listDevices()).find((d) => d.publicKeyHex === first.publicKeyHex), false)
    assert.equal((await approveBy(first, third)).status, 200)
    const reCert = await enroll(third)
    assert.equal(reCert.body.status, 'active')
    assert.equal(reCert.body.cert.payload.approval.method, 'device')
    assert.equal((await revoke(first, third)).status, 200)
    assert.equal((await enroll(third, { password: 'wrong-pass', reapply: true })).status, 403)
    const rp = await enroll(third, { password: 'carol-password', reapply: true })
    assert.equal(rp.body.status, 'active')
    assert.equal(rp.body.cert.payload.approval.method, 'password')
    assert.equal(rp.body.cert.payload.approval.reapplied, true)

    // 5. Host side: a host checks a controller's certificate against the CA its own certificate came from.
    const hostDir = path.join(home, 'dev-first')
    const origin = base
    assert.equal(verifyControllerAccountCert(e2b.body.cert, { controllerPublicKeyHex: second.publicKeyHex, baseDir: hostDir }).reason, 'host-not-enrolled')
    assert.equal(saveAccountDeviceCert({ cert: e2b.body.cert, ca, origin, ownPublicKeyHex: first.publicKeyHex }, { baseDir: hostDir }).reason, 'cert-key-mismatch', 'a device stores only its own certificate')
    assert.equal(saveAccountDeviceCert({ cert: e1.body.cert, ca, origin, ownPublicKeyHex: first.publicKeyHex }, { baseDir: hostDir }).ok, true)
    assert.equal(getAccountDeviceCert({ baseDir: hostDir }).ca.publicKeyHex, ca.publicKeyHex)
    assert.equal(fs.statSync(path.join(hostDir, 'account-device-cert.json')).mode & 0o777, 0o600)
    const okCtrl = verifyControllerAccountCert(e2b.body.cert, { controllerPublicKeyHex: second.publicKeyHex, baseDir: hostDir })
    assert.equal(okCtrl.ok, true)
    assert.equal(okCtrl.accountId, accountId)
    assert.equal(verifyControllerAccountCert(e2b.body.cert, { controllerPublicKeyHex: third.publicKeyHex, baseDir: hostDir }).reason, 'cert-key-mismatch', 'the certificate must be for the key that signed the session')
    // Another account's certificate from the same server does not count as the same account.
    const regD = await post(API_PATHS.AUTH_LOGIN, { accountId: '888000222', nickname: 'Dan', password: 'dan-password', mode: 'register' })
    const dan = dev('dan')
    const eDan = await post(API_PATHS.ACCOUNT_DEVICE_KEY_ENROLL, { proof: signDeviceProof({ purpose: 'enroll', accountId: regD.body.account.accountId || '888000222', devicePublicKeyHex: dan.publicKeyHex, signerPublicKeyHex: dan.publicKeyHex, privateKeyPem: dan.privateKeyPem }) }, regD.body.account.token)
    assert.equal(verifyControllerAccountCert(eDan.body.cert, { controllerPublicKeyHex: dan.publicKeyHex, baseDir: hostDir }).reason, 'other-account')
    noteRevokedDeviceKey(second.publicKeyHex, { baseDir: hostDir })
    assert.equal(verifyControllerAccountCert(e2b.body.cert, { controllerPublicKeyHex: second.publicKeyHex, baseDir: hostDir }).reason, 'device-revoked')
    // A certificate issued after the host noted the revocation (the key was re-approved) counts; an older one does not.
    const issuedAt = rp.body.cert.payload.issuedAt
    noteRevokedDeviceKey(third.publicKeyHex, { baseDir: hostDir, nowMs: issuedAt - 1 })
    assert.equal(verifyControllerAccountCert(rp.body.cert, { controllerPublicKeyHex: third.publicKeyHex, baseDir: hostDir }).ok, true)
    noteRevokedDeviceKey(third.publicKeyHex, { baseDir: hostDir, nowMs: issuedAt + 1 })
    assert.equal(verifyControllerAccountCert(rp.body.cert, { controllerPublicKeyHex: third.publicKeyHex, baseDir: hostDir }).reason, 'device-revoked')
    assert.equal(
      verifyControllerAccountCert(e2b.body.cert, { controllerPublicKeyHex: second.publicKeyHex, baseDir: hostDir }).reason,
      'device-revoked',
      'earlier revocations survive later notes'
    )
    assert.equal(
      verifyAccountDeviceCert(rp.body.cert, { caPublicKeyHex: ca.publicKeyHex, revokedKeys: new Set([third.publicKeyHex]) }).reason,
      'device-revoked',
      'a plain set means revoked for good'
    )
    // A different CA for the same server origin is refused: no silent swap of the pinned key.
    const otherCa = dev('other-ca')
    const forgedCert = (await import('../shared/accountDeviceCert.mjs')).issueAccountDeviceCert(
      { accountId, devicePublicKeyHex: first.publicKeyHex },
      { caPrivateKeyPem: otherCa.privateKeyPem, caPublicKeyHex: otherCa.publicKeyHex }
    )
    assert.equal(saveAccountDeviceCert({ cert: forgedCert, ca: { publicKeyHex: otherCa.publicKeyHex }, origin, ownPublicKeyHex: first.publicKeyHex }, { baseDir: hostDir }).reason, 'ca-changed')

    // 6. Wiring: the controller sends its certificate, and same-account auto-accept checks it on the host.
    const agent = fs.readFileSync(path.join(ROOT, 'electron/hostAgent.cjs'), 'utf8')
    assert.match(agent, /accountCert: subs\.accountCert\.getAccountDeviceCert\(\)\?\.cert \|\| null/)
    assert.match(agent, /verifyControllerAccountCert\(peerAuth\.accountCert/)
    const appCtx = fs.readFileSync(path.join(ROOT, 'src/context/AppContext.tsx'), 'utf8')
    assert.match(appCtx, /accountCert: signed\.accountCert \|\| null/)
    assert.match(appCtx, /if \(certVer\?\.accountVerified\)/)
    assert.match(appCtx, /else if \(msg\.peerAuth\?\.accountCert && hostEnrolled\) \{\n\s+autoAcceptOk = false/)
    assert.match(appCtx, /else if \(curSettings\.requireDeviceCert\) \{\n\s+autoAcceptOk = false/)
    console.log('[PASS] 26. Account device certificates: device CA, approval / password activation, revoke and re-apply, host-side check and CA pin')
  } finally {
    proc.kill()
  }
}

async function testLanSessionMemberGone(tempHome) {
  const { send, reg, closeAll } = hubTestKit(tempHome)
  const lanHost = new LocalLanHost({ deviceName: 'Grace-Host', osName: 'macos', allowLanDiscovery: false, reconnectGraceMs: 150 })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  const wsUrl = `ws://127.0.0.1:${lanHost.port}`
  let ctrl, ctrl2, ctrl3
  const self = attachSelfClient(lanHost)
  const hostMeta = () => lanHost.wsPeers.get('grace_host').meta
  try {
    send(self, reg('grace_host', { name: 'Grace-Host' }))
    ctrl = await openWs(wsUrl)
    send(ctrl, reg('grace_ctrl', { name: 'Ctrl-A' }))
    assert.ok(await waitForMsg(ctrl, (m) => m.type === WS_TYPES.REGISTERED))

    // Accept: the host is controlled by the controller, with who and since when.
    send(self, { type: WS_TYPES.SESSION_ACCEPT, sessionId: 'g1', toClientId: 'grace_ctrl' })
    await sleep(40)
    assert.equal(hostMeta().status, 'controlled')
    assert.equal(hostMeta().controlledByClientId, 'grace_ctrl')
    assert.equal(hostMeta().controlledBy, 'Ctrl-A')
    assert.ok(hostMeta().controlledSince > 0)

    // Controller dies without session:close: reconnecting notice, then close + online after the grace.
    ctrl.ws.terminate()
    assert.ok(await waitForMsg(self, (m) => m.type === 'session:peer_reconnecting' && m.sessionId === 'g1'))
    const closed = await waitForMsg(self, (m) => m.type === WS_TYPES.SESSION_CLOSE && m.sessionId === 'g1')
    assert.equal(closed?.reason, 'peer_disconnect')
    assert.equal(hostMeta().status, 'online')
    assert.equal(hostMeta().controlledByClientId, '')
    assert.equal(lanHost.lanSessions.size, 0)

    // A controller that comes back within the grace keeps the session.
    ctrl2 = await openWs(wsUrl)
    send(ctrl2, reg('grace_ctrl'))
    assert.ok(await waitForMsg(ctrl2, (m) => m.type === WS_TYPES.REGISTERED))
    send(self, { type: WS_TYPES.SESSION_ACCEPT, sessionId: 'g2', toClientId: 'grace_ctrl' })
    await sleep(40)
    ctrl2.ws.terminate()
    await sleep(40)
    ctrl3 = await openWs(wsUrl)
    send(ctrl3, reg('grace_ctrl'))
    assert.ok(await waitForMsg(ctrl3, (m) => m.type === WS_TYPES.REGISTERED))
    await sleep(250)
    assert.equal(self.messages.some((m) => m.type === WS_TYPES.SESSION_CLOSE && m.sessionId === 'g2'), false)
    assert.equal(hostMeta().status, 'controlled')

    // An explicit close still ends it at once.
    send(ctrl3, { type: WS_TYPES.SESSION_CLOSE, sessionId: 'g2', toClientId: 'grace_host' })
    await sleep(40)
    assert.equal(hostMeta().status, 'online')
    assert.equal(lanHost.lanSessions.size, 0)
  } finally {
    closeAll(ctrl, ctrl2, ctrl3)
    lanHost.dispose()
  }
  console.log('[PASS] 24. LAN hub ends a session whose member vanished after the reconnect grace')
}

async function testHubBehaviorParity(tempHome) {
  const { send, reg, closeAll } = hubTestKit(tempHome)
  const fakePub = 'ab'.repeat(32)

  // On the LAN only the endpoint itself (the app's IPC self peer) can be a session target.
  const runGateCases = async (hub, wsUrl, lanHost = null) => {
    const isServer = hub === 'server'
    let ctrl, target, dupA, dupB, anon, noCode
    try {
      ctrl = await openWs(wsUrl)
      target = isServer ? await openWs(wsUrl) : attachSelfClient(lanHost)
      send(ctrl, reg(`${hub}_ctrl`, { workspaceId: 'ws-parity' }))
      send(target, reg(`${hub}_target`, { workspaceId: 'ws-parity', allowAssist: false, assistCode: 'ABC123' }))
      assert.ok(await waitForMsg(ctrl, (m) => m.type === WS_TYPES.REGISTERED), `${hub}: ctrl registered`)
      assert.ok(await waitForMsg(target, (m) => m.type === WS_TYPES.REGISTERED), `${hub}: target registered`)

      const request = (sessionId, extra = {}) =>
        send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId, targetClientId: `${hub}_target`, mode: 'control', ...extra })
      const errorFor = (sessionId) =>
        waitForMsg(ctrl, (m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === sessionId)
      const incomingFor = (sessionId) =>
        waitForMsg(target, (m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === sessionId)

      request(`${hub}_g1`, { requireCode: true, assistCode: 'ABC123' })
      assert.equal((await errorFor(`${hub}_g1`))?.code, ERROR_CODES.ASSIST_DISABLED, `${hub}: assist disabled`)

      send(target, { type: WS_TYPES.UPDATE_PEER, allowAssist: true })
      await sleep(60)
      request(`${hub}_g2`, { requireCode: true, assistCode: 'WRONG1' })
      assert.equal((await errorFor(`${hub}_g2`))?.code, ERROR_CODES.INVALID_CODE, `${hub}: wrong code`)

      request(`${hub}_g3`, { requireCode: true, assistCode: 'abc123' })
      const g3 = await incomingFor(`${hub}_g3`)
      assert.equal(g3?.reason, 'assist_code', `${hub}: code match is case-insensitive`)
      assert.equal(g3.fromClientId, `${hub}_ctrl`)
      assert.equal(g3.sameWorkspace, true)
      // Only the server (account authority) may grant autoAccept; the LAN hub always leaves it to the endpoint.
      assert.equal(g3.autoAccept, isServer, `${hub}: autoAccept on matched code`)
      assert.equal(g3.sameAccount, false)

      request(`${hub}_g4`, { requireCode: true, peerAuth: { publicKeyHex: fakePub } })
      const g4 = await incomingFor(`${hub}_g4`)
      assert.equal(g4?.reason, 'workspace_ca', `${hub}: same workspace + peerAuth bypasses the code`)
      assert.equal(g4.autoAccept, false)

      request(`${hub}_g5`, { requireCode: true })
      assert.equal((await errorFor(`${hub}_g5`))?.code, ERROR_CODES.INVALID_CODE, `${hub}: no code and no peerAuth`)

      send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: `${hub}_g6`, targetClientId: `${hub}_ctrl`, mode: 'control' })
      // The LAN endpoint is the only target, so a visitor naming itself is simply not a target there.
      assert.equal(
        (await errorFor(`${hub}_g6`))?.code,
        isServer ? ERROR_CODES.SELF_CONNECTION_FORBIDDEN : ERROR_CODES.TARGET_OFFLINE,
        `${hub}: self connection`,
      )

      send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: `${hub}_g7`, targetCodeId: '000 000 001', mode: 'control' })
      assert.equal((await errorFor(`${hub}_g7`))?.code, ERROR_CODES.TARGET_OFFLINE, `${hub}: unknown code id`)

      if (!isServer) {
        // A LAN visitor is never a session target, by client id or by code id.
        const visitor = await openWs(wsUrl)
        send(visitor, reg('lan_visitor', { codeId: '000 000 003' }))
        assert.ok(await waitForMsg(visitor, (m) => m.type === WS_TYPES.REGISTERED))
        send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'lan_g7c', targetClientId: 'lan_visitor', mode: 'control' })
        assert.equal((await errorFor('lan_g7c'))?.code, ERROR_CODES.TARGET_OFFLINE, 'lan: visitor by client id')
        send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'lan_g7d', targetCodeId: '000 000 003', mode: 'control' })
        assert.equal((await errorFor('lan_g7d'))?.code, ERROR_CODES.TARGET_OFFLINE, 'lan: visitor by code id')
        closeAll(visitor)
      }

      // A peer registered without codeId must not break code-id lookup (it used to crash the server process).
      noCode = await openWs(wsUrl)
      send(noCode, reg(`${hub}_nocode`, { codeId: undefined }))
      assert.ok(await waitForMsg(noCode, (m) => m.type === WS_TYPES.REGISTERED))
      send(ctrl, { type: WS_TYPES.SESSION_REQUEST, sessionId: `${hub}_g8`, targetCodeId: '000 000 002', mode: 'control' })
      assert.equal((await errorFor(`${hub}_g8`))?.code, ERROR_CODES.TARGET_OFFLINE, `${hub}: code-id lookup with a code-less peer`)

      // Register edge case: empty clientId (server ignores it, LAN assigns a lan_ fallback id).
      anon = await openWs(wsUrl)
      send(anon, reg(''))
      const anonReg = await waitForMsg(anon, (m) => m.type === WS_TYPES.REGISTERED, 400)
      if (isServer) assert.equal(anonReg, null, 'server: empty clientId is ignored')
      else assert.match(String(anonReg?.peer?.clientId || ''), /^lan_[a-f0-9]{12}$/, 'lan: empty clientId gets a fallback id')

      // Register edge case: unverified duplicate clientId (LAN closes the older socket, server leaves it open).
      dupA = await openWs(wsUrl)
      send(dupA, reg(`${hub}_dup`))
      assert.ok(await waitForMsg(dupA, (m) => m.type === WS_TYPES.REGISTERED))
      dupB = await openWs(wsUrl)
      send(dupB, reg(`${hub}_dup`))
      assert.ok(await waitForMsg(dupB, (m) => m.type === WS_TYPES.REGISTERED))
      await sleep(80)
      assert.equal(dupA.ws.readyState === WebSocket.OPEN, isServer, `${hub}: older unverified socket open?`)
    } finally {
      closeAll(ctrl, target, dupA, dupB, anon, noCode)
    }
  }

  // ---------- LocalLanHost ----------
  const lanHost = new LocalLanHost({ deviceName: 'Parity-Host', osName: 'macos', allowLanDiscovery: false })
  await lanHost.start({ preferredPort: 0, discoveryPort: 0 })
  try {
    await runGateCases('lan', `ws://127.0.0.1:${lanHost.port}`, lanHost)
  } finally {
    lanHost.dispose()
  }

  // ---------- Signaling server ----------
  const port = await getUnusedPort()
  const home = path.join(tempHome, 'hub-parity-server')
  fs.mkdirSync(home, { recursive: true })
  const proc = await startIsolatedServer(home, port, { EASYREMOTE_RECONNECT_GRACE_MS: '300' })
  const wsUrl = `ws://127.0.0.1:${port}`
  let a, b, b2, c
  try {
    await runGateCases('server', wsUrl)

    // Reconnect grace, resume redirect, resume expiry, takeover and displaced-room drop.
    a = await openWs(wsUrl)
    b = await openWs(wsUrl)
    send(a, reg('life_a'))
    send(b, reg('life_b'))
    assert.ok(await waitForMsg(b, (m) => m.type === WS_TYPES.REGISTERED))
    assert.ok(await waitForMsg(a, (m) => m.type === WS_TYPES.REGISTERED))
    send(a, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'life_s1', targetClientId: 'life_b', mode: 'control' })
    assert.ok(await waitForMsg(b, (m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'life_s1'))
    send(b, { type: WS_TYPES.SESSION_ACCEPT, sessionId: 'life_s1', toClientId: 'life_a' })
    assert.ok(await waitForMsg(a, (m) => m.type === WS_TYPES.SESSION_ACCEPT && m.sessionId === 'life_s1'))

    b.ws.terminate()
    const reconnecting = await waitForMsg(a, (m) => m.type === WS_TYPES.SESSION_PEER_RECONNECTING)
    assert.equal(reconnecting?.sessionId, 'life_s1')
    assert.equal(reconnecting.fromClientId, 'life_b')
    assert.equal(reconnecting.graceMs, 300)

    b2 = await openWs(wsUrl)
    send(b2, reg('life_b'))
    assert.ok(await waitForMsg(b2, (m) => m.type === WS_TYPES.REGISTERED))
    send(b2, { type: WS_TYPES.SESSION_RESUME, sessionId: 'life_s1', toClientId: 'someone_else' })
    const resumed = await waitForMsg(a, (m) => m.type === WS_TYPES.SESSION_RESUME && m.sessionId === 'life_s1')
    assert.equal(resumed?.fromClientId, 'life_b', 'resume is always redirected to the room counterpart')
    await sleep(400) // past the grace window: the room must have survived the reconnect
    assert.equal(a.messages.some((m) => m.type === WS_TYPES.SESSION_CLOSE && m.sessionId === 'life_s1'), false)

    send(b2, { type: WS_TYPES.SESSION_RESUME, sessionId: 'life_unknown', toClientId: 'life_a' })
    const expired = await waitForMsg(b2, (m) => m.type === WS_TYPES.SESSION_CLOSE && m.sessionId === 'life_unknown')
    assert.equal(expired?.reason, 'resume_expired')

    c = await openWs(wsUrl)
    send(c, reg('life_c'))
    assert.ok(await waitForMsg(c, (m) => m.type === WS_TYPES.REGISTERED))
    send(c, { type: WS_TYPES.SESSION_REQUEST, sessionId: 'life_s2', targetClientId: 'life_b', mode: 'control' })
    const s2Incoming = await waitForMsg(b2, (m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'life_s2')
    assert.equal(s2Incoming?.hasActiveSession, true)
    send(b2, { type: WS_TYPES.SESSION_ACCEPT, sessionId: 'life_s2', toClientId: 'life_c' })
    const takeover = await waitForMsg(a, (m) => m.type === WS_TYPES.SESSION_TAKEOVER)
    assert.equal(takeover?.sessionId, 'life_s1')
    assert.equal(takeover.byClientId, 'life_c')
    send(a, { type: 'webrtc:offer', toClientId: 'life_b', sessionId: 'life_s1', sdp: { type: 'offer', sdp: 'v=0' } })
    await sleep(80)
    assert.equal(b2.messages.some((m) => m.type === 'webrtc:offer' && m.sessionId === 'life_s1'), false, 'displaced room is dead')

    // Grace expiry tears the room down and tells the survivor.
    c.ws.terminate()
    assert.ok(await waitForMsg(b2, (m) => m.type === WS_TYPES.SESSION_PEER_RECONNECTING && m.sessionId === 'life_s2'))
    const closed = await waitForMsg(b2, (m) => m.type === WS_TYPES.SESSION_CLOSE && m.sessionId === 'life_s2', 2000)
    assert.equal(closed?.reason, 'peer_disconnect')
    assert.equal(closed.fromClientId, 'life_c')
  } finally {
    closeAll(a, b, b2, c)
    proc.kill()
  }

  console.log('[PASS] 21. Hub behavior parity (session gate & register edges on server + LAN host; server reconnect grace, resume, takeover)')
}

/** SignalingClient (renderer) never puts credentials in the URL and strips secrets the current hub may not see. */
async function testSignalingClientCredentialScope() {
  const { SignalingClient } = await loadTsModule('src/services/signalingClient.ts')
  const created = []
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url, protocols) {
      this.url = url
      this.protocols = protocols || []
      this.readyState = 0
      this.bufferedAmount = 0
      this.sent = []
      created.push(this)
    }
    send(data) {
      this.sent.push(JSON.parse(data))
    }
    close() {
      this.readyState = 3
    }
    fireOpen() {
      this.readyState = 1
      this.onopen?.()
    }
  }
  const hadWindow = 'window' in globalThis
  const savedWindow = globalThis.window
  const savedWebSocket = globalThis.WebSocket
  globalThis.WebSocket = FakeWebSocket
  globalThis.window = globalThis
  let client
  try {
    client = new SignalingClient('ws://10.0.0.2:9446/', 'hub-tok', 'acct-tok')
    client.setRegisterPayload({
      clientId: 'c1',
      name: 'n',
      os: 'macos',
      accountToken: 'acct-tok',
      assistCode: 'ABC123',
      watchKeys: ['a'.repeat(64)],
    })
    client.connect()
    const first = created[0]
    assert.equal(new URL(first.url).search, '', 'no credentials in the URL')
    assert.deepEqual(first.protocols, buildWsAuthProtocols({ hubToken: 'hub-tok', accountToken: 'acct-tok' }))

    first.fireOpen()
    const reg1 = first.sent.find((m) => m.type === 'register')
    assert.equal(reg1?.clientId, 'c1')
    assert.equal('accountToken' in reg1, false, 'default policy sends no account token')
    assert.equal('assistCode' in reg1, false, 'default policy sends no assist code')
    assert.equal('watchKeys' in reg1, false, 'the trust graph only goes to the authority hub')

    client.setCredentialPolicy({ accountToken: false, assistCode: true })
    const regs = first.sent.filter((m) => m.type === 'register')
    assert.equal(regs.length, 2, 'policy change re-registers')
    assert.equal(regs[1].assistCode, 'ABC123')
    assert.equal('accountToken' in regs[1], false)
    client.setCredentialPolicy({ accountToken: true, assistCode: true })
    const authorityReg = first.sent.filter((m) => m.type === 'register').at(-1)
    assert.deepEqual(authorityReg.watchKeys, ['a'.repeat(64)])

    // peer:resolve: answered by requestId, never rejects; the hub's capabilities come from welcome.
    first.onmessage?.({ data: JSON.stringify({ type: 'welcome', capabilities: { peerResolve: 1, peerScope: 1 } }) })
    assert.equal(client.hubCapabilities.peerResolve, 1)
    const pendingResolve = client.resolvePeerByCode({ codeId: '111222333', assistCode: 'ABC123' })
    const resolveMsg = first.sent.filter((m) => m.type === 'peer:resolve').at(-1)
    assert.equal(resolveMsg.codeId, '111222333')
    first.onmessage?.({
      data: JSON.stringify({ type: 'peer:resolved', requestId: resolveMsg.requestId, ok: true, peer: { clientId: 'h1' } }),
    })
    const resolved = await pendingResolve
    assert.equal(resolved.ok, true)
    assert.equal(resolved.peer.clientId, 'h1')

    // A pre-P0 hub refuses header auth with 4001: retry once with the legacy URL query form.
    first.readyState = 3
    first.onclose?.({ code: 4001 })
    client.connect()
    const second = created[1]
    const legacy = new URL(second.url)
    assert.equal(legacy.searchParams.get('token'), 'hub-tok')
    assert.equal(legacy.searchParams.get('accountToken'), 'acct-tok')
    assert.deepEqual(second.protocols, [])
  } finally {
    client?.dispose()
    globalThis.WebSocket = savedWebSocket
    if (hadWindow) globalThis.window = savedWindow
    else delete globalThis.window
  }

  console.log('[PASS] 22. SignalingClient credential scope (subprotocol auth, secret-free register by default, 4001 legacy fallback)')
}

/**
 * A multi-tenant account hub scopes the peer list per account, reaches other devices only through a rate-limited
 * device-code resolve that reveals the minimum, and keeps hub-wide HTTP operations for the operator's hub token.
 */
async function testPeerVisibilityScoping(tempHome) {
  // Pure rules first.
  const K = (c) => c.repeat(64)
  const a1 = { clientId: 'a1', accountId: 'acc-a', ip: '1.2.3.4', macAddress: 'aa', specs: { cpu: 1 }, verifiedPublicKeyHex: K('1') }
  const a2 = { clientId: 'a2', accountId: 'acc-a', verifiedPublicKeyHex: K('2') }
  const b1 = { clientId: 'b1', accountId: 'acc-b', verifiedPublicKeyHex: K('3'), watchKeys: [K('4')] }
  const c1 = { clientId: 'c1', accountId: 'acc-c', verifiedPublicKeyHex: K('4'), watchKeys: [K('3')] }
  const w1 = { clientId: 'w1', workspaceId: 'ws-1', ip: '5.6.7.8' }
  const w2 = { clientId: 'w2', workspaceId: 'ws-1' }
  const eph = { clientId: 'e1', accountId: 'acc-a', ephemeral: true }
  assert.equal(peerTier(a1, a2, { scoped: true }), 'account')
  assert.equal(peerTier(a1, b1, { scoped: true }), null)
  assert.equal(peerTier(b1, c1, { scoped: true }), 'trusted', 'mutual watch of verified keys')
  assert.equal(peerTier(b1, { ...c1, watchKeys: [] }, { scoped: true }), null, 'one-sided watch is not enough')
  assert.equal(peerTier(b1, { ...c1, verifiedPublicKeyHex: '' }, { scoped: true }), null, 'claimed keys do not count')
  assert.equal(peerTier(w2, w1, { scoped: true }), 'workspace')
  assert.equal(peerTier(a1, b1, { scoped: false }), 'open')
  const projected = projectPeer(a1, 'workspace')
  for (const f of ['accountId', 'ip', 'macAddress', 'specs']) assert.equal(f in projected, false, `${f} hidden from workspace tier`)
  assert.equal(projectPeer(a1, 'account').ip, '1.2.3.4')
  const index = buildPeerIndex([a1, a2, b1, c1, w1, w2, eph])
  const ids = (list) => list.map((p) => p.clientId).sort().join(',')
  const sanitize = (p) => ({ ...p })
  assert.equal(ids(visiblePeersFor(a1, index, { scoped: true, sanitize })), 'a1,a2')
  assert.equal(ids(visiblePeersFor(b1, index, { scoped: true, sanitize })), 'b1,c1')
  assert.equal(ids(visiblePeersFor(eph, index, { scoped: true, sanitize })), 'a1,a2', 'ephemeral viewer sees its account')
  assert.equal(ids(visiblePeersFor({ clientId: 'x' }, index, { scoped: true, sanitize })), '', 'accountless viewer sees nobody')
  assert.equal(ids(visiblePeersFor({}, index, { scoped: false, sanitize })), 'a1,a2,b1,c1,w1,w2', 'open hub: everyone non-ephemeral')
  const host = { clientId: 'h', accountId: 'acc-h', allowAssist: true, assistCode: 'ABC123', publicKeyHex: K('9') }
  assert.equal(resolvePath(b1, host, { assistCode: 'abc123' }, { scoped: true }), 'assist')
  assert.equal(resolvePath(b1, host, { assistCode: 'WRONG1' }, { scoped: true }), null)
  assert.equal(resolvePath(b1, { ...host, allowAssist: false }, { assistCode: 'ABC123' }, { scoped: true }), null)
  assert.equal(resolvePath(b1, host, { publicKeyHex: K('9') }, { scoped: true }), 'key')
  assert.equal(resolvePath({ accountId: 'acc-h' }, host, {}, { scoped: true }), 'account')
  assert.deepEqual(sanitizeWatchKeys([K('a'), K('A'), 'nope', K('b')]), [K('a'), K('b')])
  let fakeNow = 0
  const lim = createWindowLimiter({ max: 2, windowMs: 1000, now: () => fakeNow })
  assert.equal(lim.hit('k'), true)
  assert.equal(lim.hit('k'), true)
  assert.equal(lim.hit('k'), false)
  fakeNow = 1000
  assert.equal(lim.hit('k'), true, 'a new window resets the count')

  const home = path.join(tempHome, 'peer-scope-server')
  fs.mkdirSync(home, { recursive: true })
  const port = 24446 + Math.floor(Math.random() * 1000)
  const HUB = 'peer-scope-hub-token'
  const proc = await startIsolatedServer(home, port, { EASYREMOTE_AUTH_TOKEN: HUB })
  const base = `http://127.0.0.1:${port}`
  try {
    const health = await (await fetch(`${base}${API_PATHS.HEALTH}`)).json()
    if (!health.authEnabled) {
      console.log('[SKIP] 27. Peer visibility scoping (community edition has no accounts)')
      return
    }
    assert.equal(health.capabilities?.peerScope, 1)
    assert.equal(health.capabilities?.peerResolve, 1)
    const register = async (accountId, nickname) => {
      const r = await fetch(`${base}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId, nickname, password: `${nickname}-password`, mode: 'register' }),
      })
      const body = await r.json()
      return { accountId: body.account.accountId || accountId, token: body.account.token }
    }
    const carol = await register('888000222', 'carol')
    const dan = await register('888000333', 'dan')
    const connect = (tok) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'x-account-token': tok } })
        const messages = []
        ws.on('message', (d) => messages.push(JSON.parse(d.toString('utf8'))))
        ws.once('open', () => resolve({ ws, messages }))
        ws.once('error', reject)
      })
    const lastList = (c) => [...c.messages].reverse().find((m) => m.type === WS_TYPES.PEERS_LIST)
    const join = async (acc, clientId, codeId, extra = {}) => {
      const c = await connect(acc.token)
      c.ws.send(
        JSON.stringify({
          type: WS_TYPES.REGISTER,
          clientId,
          codeId,
          name: `dev-${clientId}`,
          os: 'macos',
          runtime: 'electron',
          accountId: acc.accountId,
          accountToken: acc.token,
          macAddress: `mac-${clientId}`,
          monitors: [{ id: 'm1', name: 'Main', resolution: '1920x1080' }],
          ...extra,
        })
      )
      assert.ok(await waitForMsg(c, (m) => m.type === WS_TYPES.REGISTERED), `${clientId} registered`)
      return c
    }
    const A1 = await join(carol, 'scope-a1', '111 222 333', { allowAssist: true, assistCode: 'ABC123' })
    const welcome = A1.messages.find((m) => m.type === WS_TYPES.WELCOME)
    assert.equal(welcome?.capabilities?.peerResolve, 1)
    const A2 = await join(carol, 'scope-a2', '111 222 444')
    const B1 = await join(dan, 'scope-b1', '555 666 777')
    await sleep(150)

    // List scoping.
    const a2List = lastList(A2)
    assert.ok(a2List.peers.some((p) => p.clientId === 'scope-a1'), 'same account sees its devices')
    assert.equal(a2List.peers.some((p) => p.clientId === 'scope-b1'), false, 'another account is not listed')
    assert.equal(a2List.peers.find((p) => p.clientId === 'scope-a1').macAddress, 'mac-scope-a1', 'own account gets full fields')
    const b1List = lastList(B1)
    assert.deepEqual(b1List.peers.map((p) => p.clientId), ['scope-b1'])
    const b1Seen = JSON.stringify(B1.messages)
    for (const leak of ['111 222 333', 'scope-a1', 'mac-scope-a1', carol.accountId]) {
      assert.equal(b1Seen.includes(leak), false, `nothing of account A reaches B (${leak})`)
    }

    // Resolve: one failure shape, minimum fields on success.
    const resolve = async (c, body) => {
      const requestId = `r-${Math.random().toString(36).slice(2)}`
      c.ws.send(JSON.stringify({ type: WS_TYPES.PEER_RESOLVE, requestId, ...body }))
      const reply = await waitForMsg(c, (m) => m.type === WS_TYPES.PEER_RESOLVED && m.requestId === requestId)
      assert.ok(reply, 'resolve answered')
      const { requestId: _rid, ...rest } = reply
      return rest
    }
    const wrong = await resolve(B1, { codeId: '111222333', assistCode: 'WRONG1' })
    const unknown = await resolve(B1, { codeId: '999888777', assistCode: 'ABC123' })
    assert.equal(wrong.ok, false)
    assert.equal(wrong.code, ERROR_CODES.TARGET_UNAVAILABLE)
    assert.deepEqual(wrong, unknown, 'wrong assist code and unknown device look the same')
    const ok = await resolve(B1, { codeId: '111 222 333', assistCode: 'abc123' })
    assert.equal(ok.ok, true)
    assert.equal(ok.peer.clientId, 'scope-a1')
    for (const f of ['ip', 'macAddress', 'accountId', 'directEndpoints', 'specs', 'assistCode']) {
      assert.equal(f in ok.peer, false, `resolve does not reveal ${f} to a stranger`)
    }
    const own = await resolve(A2, { codeId: '111222333' })
    assert.equal(own.ok, true)
    assert.equal(own.peer.accountId, carol.accountId, 'own account resolves without a code, in full')

    // End to end: request with the resolved clientId; the host is not told the stranger's account.
    B1.ws.send(
      JSON.stringify({
        type: WS_TYPES.SESSION_REQUEST,
        sessionId: 'scope-s1',
        targetClientId: ok.peer.clientId,
        targetCodeId: '111222333',
        assistCode: 'ABC123',
        requireCode: true,
        mode: 'control',
      })
    )
    const incoming = await waitForMsg(A1, (m) => m.type === WS_TYPES.SESSION_INCOMING && m.sessionId === 'scope-s1')
    assert.ok(incoming, 'host gets the request')
    assert.equal(incoming.fromAccountId, '', 'stranger account id withheld')
    assert.equal(incoming.reason, 'assist_code')
    B1.ws.send(JSON.stringify({ type: WS_TYPES.SESSION_REQUEST, sessionId: 'scope-s2', targetCodeId: '111222333', assistCode: 'NOPE00', requireCode: true }))
    const gateErr = await waitForMsg(B1, (m) => m.type === WS_TYPES.SESSION_ERROR && m.sessionId === 'scope-s2')
    assert.equal(gateErr.code, ERROR_CODES.TARGET_OFFLINE, 'a stranger cannot tell a wrong code from offline')

    // HTTP: tenant vs operator.
    const get = async (p, headers) => (await fetch(`${base}${p}`, { headers })).json()
    const tenant = { 'x-account-token': carol.token }
    const operator = { Authorization: `Bearer ${HUB}` }
    const tenantList = await get(API_PATHS.DEVICE_LIST, tenant)
    assert.deepEqual(tenantList.devices.map((d) => d.clientId).sort(), ['scope-a1', 'scope-a2'])
    const opList = await get(API_PATHS.DEVICE_LIST, operator)
    assert.equal(opList.devices.length, 3)
    const tenantHealth = await get(API_PATHS.HEALTH, tenant)
    assert.equal(tenantHealth.authenticated, true)
    assert.equal(tenantHealth.clients, 2)
    for (const f of ['database', 'rooms', 'relayStats', 'hostPeer', 'lanIps', 'directEndpoints']) {
      assert.equal(f in tenantHealth, false, `tenant /health has no ${f}`)
    }
    const opHealth = await get(API_PATHS.HEALTH, operator)
    assert.ok('rooms' in opHealth && 'database' in opHealth, 'operator still gets hub stats')
    for (const [p, method] of [
      ['/api/v1/room/create', 'POST'],
      ['/api/v2/room/share/control_mode', 'POST'],
      ['/api/v1/room/join/share/by_code', 'POST'],
      ['/api/v1/proxy/test', 'POST'],
      [API_PATHS.DEVICE_PREFERENCES, 'GET'],
    ]) {
      const r = await fetch(`${base}${p}`, { method, headers: { ...tenant, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      assert.equal(r.status, 403, `${p} is operator-only`)
    }

    // Rate limit: a stranger hammering codes gets cut off.
    let limited = null
    for (let i = 0; i < 12 && !limited; i += 1) {
      const r = await resolve(B1, { codeId: `12345${String(i).padStart(4, '0')}`, assistCode: 'XXXXXX' })
      if (r.code === ERROR_CODES.RATE_LIMITED) limited = r
    }
    assert.ok(limited, 'resolve is rate limited')
    const ownAfter = await resolve(A2, { codeId: '111222333' })
    assert.equal(ownAfter.ok, true, 'own-account resolve is not limited by a stranger')
    for (const c of [A1, A2, B1]) c.ws.close()
    console.log('[PASS] 27. Peer visibility: per-account list, minimal rate-limited resolve, operator-only hub routes')
  } finally {
    proc.kill()
  }
}

async function testNasControl(tempHome) {
  // 1. Fingerprints: brand from title / body / redirects / ports / OUI, admin port prefers TLS.
  const page = (title, extra = '') => ({ statusCode: 200, headers: {}, body: `<html><title>${title}</title>${extra}</html>` })
  const syno = classifyNas({ ports: [445, 5000, 5001], http: { 5000: page('Synology DiskStation - home'), 5001: page('Synology DiskStation - home') } })
  assert.equal(syno.brand, 'synology')
  assert.equal(syno.confidence, 'high')
  assert.equal(syno.adminPort, 5001, 'TLS admin port first')
  assert.equal(syno.services.find((x) => x.port === 445).kind, 'smb')
  assert.equal(syno.services.find((x) => x.port === 5001).tls, true)
  const qnap = classifyNas({
    ports: [8080, 445],
    http: { 8080: { statusCode: 302, headers: { location: '/cgi-bin/' }, body: '' } },
    extra: { qnapAuthLogin: '<QDocRoot><modelName><![CDATA[TS-453D]]></modelName></QDocRoot>' },
  })
  assert.equal(qnap.brand, 'qnap')
  assert.equal(qnap.model, 'TS-453D')
  assert.equal(qnap.adminPort, 8080)
  assert.equal(classifyNas({ ports: [5666], http: { 5666: page('飞牛私有云 fnOS') } }).brand, 'fnos')
  assert.equal(classifyNas({ ports: [80, 445], http: { 80: page('Tower/Login', 'unraid') } }).brand, 'unraid')
  assert.equal(classifyNas({ ports: [443], http: { 443: page('TrueNAS') } }).brand, 'truenas')
  const generic = classifyNas({ ports: [80, 445], http: { 80: page('Storage') } })
  assert.equal(generic.brand, 'generic')
  assert.equal(generic.confidence, 'low')
  assert.equal(classifyNas({ ports: [80], http: { 80: page('Router admin') } }).brand, 'other')
  assert.equal(classifyNas({ ports: [445, 5000], mac: '00:11:32:aa:bb:cc' }).brand, 'synology', 'OUI plus port hint')
  assert.equal(classifyNas({ ports: [445] }).brand, 'other', 'a bare SMB host (a PC) is not a NAS')
  const dsmErr = classifyNas({
    ports: [80, 443, 445, 2049],
    mac: '90:09:d0:6d:06:09',
    http: {
      80: { statusCode: 403, headers: { server: 'nginx' }, body: '<style>/* Copyright (c) Synology Inc. All rights reserved. */</style>' },
      443: { statusCode: 403, headers: { server: 'nginx' }, body: '' },
    },
  })
  assert.equal(dsmErr.brand, 'synology', 'DSM error page plus Synology OUI, admin UI on a custom port')
  assert.equal(dsmErr.confidence, 'high')
  assert.equal(dsmErr.adminPort, 0, 'ports answering 403 are not the admin page')
  assert.ok(pageMatchesBrand('synology', page('home - Synology NAS')) >= 3)
  assert.equal(pageMatchesBrand('synology', { statusCode: 400, headers: {}, body: '<title>400 The plain HTTP request was sent to HTTPS port</title>' }), 0)
  assert.ok(NAS_PROFILE_PORTS.length <= MAX_PROFILE_PORTS)

  // 2. Neighbor tables of three systems.
  const arp = parseArpTable(
    [
      '? (192.168.1.10) at 0:11:32:a:b:c on en0 ifscope [ethernet]',
      '? (192.168.1.11) at (incomplete) on en0 ifscope [ethernet]',
      '? (192.168.1.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]',
      '192.168.1.12 dev eth0 lladdr 24:5e:be:01:02:03 REACHABLE',
      '192.168.1.13     0x1         0x2         90:09:d0:00:00:01     *        eth0',
      '  192.168.1.14          00-08-9b-11-22-33     dynamic',
      '  224.0.0.251           01-00-5e-00-00-fb     static',
    ].join('\n')
  )
  assert.equal(arp.get('192.168.1.10'), '00:11:32:0a:0b:0c')
  assert.equal(arp.has('192.168.1.11'), false)
  assert.equal(arp.has('192.168.1.255'), false)
  assert.equal(arp.get('192.168.1.12'), '24:5e:be:01:02:03')
  assert.equal(arp.get('192.168.1.13'), '90:09:d0:00:00:01')
  assert.equal(arp.get('192.168.1.14'), '00:08:9b:11:22:33')
  assert.equal(arp.has('224.0.0.251'), false, 'multicast MAC skipped')
  assert.equal(normalizeMac('nonsense'), '')

  // 3. Targets come from this machine's private interfaces only; wide prefixes are clamped to the /24.
  const subnets = listScanSubnets({
    en0: [{ family: 'IPv4', address: '192.168.1.23', netmask: '255.255.255.0', internal: false }],
    en1: [{ family: 'IPv4', address: '10.0.0.5', netmask: '255.255.0.0', internal: false }],
    en2: [{ family: 'IPv4', address: '100.64.1.2', netmask: '255.192.0.0', internal: false }],
    en3: [{ family: 'IPv4', address: '8.8.4.4', netmask: '255.255.255.0', internal: false }],
    en4: [{ family: 'IPv4', address: '198.18.0.1', netmask: '255.255.0.0', internal: false }],
    utun3: [{ family: 'IPv4', address: '192.168.50.2', netmask: '255.255.255.0', internal: false }],
    lo0: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  })
  assert.deepEqual(subnets.map((x) => x.cidr), ['192.168.1.0/24', '10.0.0.0/24'], 'CGNAT, public, fake-IP and mesh skipped')
  const wide = subnets.find((x) => x.iface === 'en1')
  assert.equal(wide.clamped, true)
  assert.equal(wide.broadcast, '10.0.255.255', 'WOL keeps the real directed broadcast')
  const hosts = subnetHosts(subnets[0])
  assert.equal(hosts.length, 253)
  assert.ok(!hosts.includes('192.168.1.23') && !hosts.includes('192.168.1.0') && !hosts.includes('192.168.1.255'))
  assert.deepEqual(subnetHosts({ cidr: '10.0.0.0/16', selfIp: '' }), [], 'never more than a /22')

  // 4. Tunnel destination classes.
  assert.equal(classifyTargetIp('127.0.0.1'), 'loopback')
  assert.equal(classifyTargetIp('::1'), 'loopback')
  assert.equal(classifyTargetIp('192.168.1.5'), 'private')
  assert.equal(classifyTargetIp('100.101.1.1'), 'private')
  assert.equal(classifyTargetIp('::ffff:10.0.0.1'), 'private')
  assert.equal(classifyTargetIp('fd00::1'), 'private')
  assert.equal(classifyTargetIp('8.8.8.8'), 'public')
  assert.equal(classifyTargetIp('2001:db8::1'), 'public')

  // 5. A real sweep against local servers: marker port first, then the profile, web probe and neighbor table.
  const web = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><title>Synology DiskStation</title><script src="webman/x.js"></script></html>')
  })
  const tcp = net.createServer((sock) => sock.end())
  await new Promise((r) => web.listen(0, '127.0.0.1', r))
  await new Promise((r) => tcp.listen(0, '127.0.0.1', r))
  const webPort = web.address().port
  const tcpPort = tcp.address().port
  const closedPort = await getUnusedPort()
  try {
    const progress = []
    const found = await scanHosts({
      hosts: ['127.0.0.1', '127.0.0.2'],
      markerPorts: [webPort],
      profilePorts: [webPort, tcpPort, closedPort],
      schemeForPort: (p) => (p === webPort ? 'http' : null),
      readArp: async () => '? (127.0.0.1) at 0:11:32:a:b:c on lo0',
      onProgress: (p) => progress.push(p.phase),
    })
    const hit = found.find((d) => d.ip === '127.0.0.1')
    assert.ok(hit, 'live host found')
    assert.equal(hit.brand, 'synology')
    assert.equal(hit.mac, '00:11:32:0a:0b:0c')
    assert.deepEqual(hit.services.map((x) => x.port).sort((a, b) => a - b), [webPort, tcpPort].sort((a, b) => a - b))
    assert.ok(progress.includes('identify'))
    // A local TUN proxy answers every connection; only hosts the ARP table knows are real devices.
    const tunProgress = []
    const viaTun = await scanHosts({
      hosts: ['192.168.9.2', '192.168.9.3', '192.168.9.4'],
      markerPorts: [445],
      profilePorts: [445],
      schemeForPort: () => null,
      probe: async () => true,
      readArp: async () => '  192.168.9.3           84-46-fe-45-f6-5c     dynamic',
      onProgress: (p) => tunProgress.push(p),
    })
    assert.deepEqual(viaTun.map((d) => d.ip), ['192.168.9.3'], 'phantom TUN answers are dropped')
    assert.equal(tunProgress.find((p) => p.phase === 'identify')?.unverified, 2)
    const noArp = await scanHosts({
      hosts: ['192.168.9.2', '192.168.9.3'],
      markerPorts: [445],
      profilePorts: [445],
      schemeForPort: () => null,
      probe: async () => true,
      readArp: async () => '',
    })
    assert.equal(noArp.length, 2, 'without an ARP table nothing is filtered')
    const stopped = await scanHosts({ hosts: ['127.0.0.1'], markerPorts: [webPort], profilePorts: [webPort], shouldStop: () => true })
    assert.deepEqual(stopped, [], 'cancelled scan returns nothing')
  } finally {
    web.close()
    tcp.close()
  }

  // 5b. Admin page lookup on one host: chunked port walk, service runs collapsed, best page first, live candidates.
  assert.deepEqual(collapsePortRuns([5858, 6011, 6012, 6013, 6014, 80]), [80, 5858, 6011, 6012])
  assert.equal(isHostInSubnets('192.168.1.40', [{ cidr: '192.168.1.0/24', selfIp: '192.168.1.2' }]), true)
  assert.equal(isHostInSubnets('192.168.1.2', [{ cidr: '192.168.1.0/24', selfIp: '192.168.1.2' }]), false, 'not this machine')
  assert.equal(isHostInSubnets('192.168.2.40', [{ cidr: '192.168.1.0/24', selfIp: '192.168.1.2' }]), false)
  assert.equal(isHostInSubnets('8.8.8.8', [{ cidr: '192.168.1.0/24', selfIp: '' }]), false)
  const openSet = new Set([22, 443, 5858, 8092, 6011, 6012, 6013])
  const webCalls = []
  const live = []
  const pages = await findAdminPages({
    ip: '192.168.1.40',
    brand: 'synology',
    portRange: [1, 9000],
    probe: async (_h, p) => openSet.has(p),
    web: async (_h, p, scheme) => {
      webCalls.push(`${scheme}:${p}`)
      if (p === 5858 && scheme === 'https') return page('home - Synology NAS')
      if (p === 5858) return { statusCode: 400, headers: {}, body: '<title>400 The plain HTTP request was sent to HTTPS port</title>' }
      if (p === 8092 && scheme === 'http') return page('百度网盘｜Synology')
      if (p === 443 && scheme === 'https') return { statusCode: 403, headers: {}, body: '<title>403 Forbidden</title>' }
      return null
    },
    onProgress: (pr) => live.push(pr.candidates.length),
  })
  assert.equal(pages[0].port, 5858)
  assert.equal(pages[0].tls, true, 'the TLS answer wins over the plain-HTTP 400')
  assert.ok(!pages.some((c) => c.port === 443), '403 pages are not candidates')
  assert.ok(!webCalls.some((c) => c.endsWith(':22')), 'no HTTP probe on non-web ports')
  assert.ok(!webCalls.some((c) => c.endsWith(':6013')), 'long service runs probed only at their start')
  assert.deepEqual(live, [0, 2, 2], 'candidates reported after every 4096-port chunk')

  // 6. The job: one at a time, polled, cooldown reuses the last result, unknown subnet refused.
  let clock = 1_000_000
  let release
  const scanner = createLanScanner({
    now: () => clock,
    listSubnets: () => [{ subnetId: 'en0:192.168.1.0/24', iface: 'en0', cidr: '192.168.1.0/24', selfIp: '192.168.1.2', broadcast: '192.168.1.255' }],
    subnetHosts: () => ['192.168.1.3'],
    scanHosts: () => new Promise((r) => (release = () => r([{ ip: '192.168.1.3', brand: 'qnap' }]))),
  })
  const started = scanner.start({})
  assert.equal(started.ok, true)
  assert.equal(started.done, false)
  assert.equal(scanner.start({}).reused, true, 'second start joins the running scan')
  release()
  await new Promise((r) => setTimeout(r, 10))
  const st = scanner.status({ scanId: started.scanId })
  assert.equal(st.done, true)
  assert.equal(st.devices[0].brand, 'qnap')
  clock += 5000
  assert.equal(scanner.start({}).scanId, started.scanId, 'cooldown returns the last result')
  assert.equal(scanner.start({ subnetId: 'eth9:10.0.0.0/24' }).code, 'NAS_BAD_SUBNET')
  assert.equal(scanner.status({ scanId: 'nope' }).ok, false)
  let releaseDeep
  const deepScanner = createLanScanner({
    listSubnets: () => [{ subnetId: 's', iface: 'en0', cidr: '192.168.1.0/24', selfIp: '192.168.1.2', broadcast: '192.168.1.255' }],
    findAdminPages: ({ onProgress }) =>
      new Promise((r) => {
        onProgress({ phase: 'ports', done: 4096, total: 65535, candidates: [{ port: 5858, tls: true, statusCode: 200, title: 'x', score: 6 }] })
        releaseDeep = () => r([{ port: 5858, tls: true, statusCode: 200, title: 'x', score: 6 }])
      }),
  })
  assert.equal(deepScanner.deepStart({ ip: '10.9.9.9' }).code, 'NAS_BAD_TARGET', 'only hosts on this machine\'s LAN')
  const dj = deepScanner.deepStart({ ip: '192.168.1.40', brand: 'synology' })
  assert.equal(dj.ok, true)
  assert.equal(deepScanner.deepStatus({ jobId: dj.jobId }).candidates[0].port, 5858, 'live candidates before the end')
  assert.equal(deepScanner.deepStart({ ip: '192.168.1.41' }).code, 'NAS_BUSY')
  releaseDeep()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(deepScanner.deepStatus({ jobId: dj.jobId }).done, true)

  // 7. Wake-on-LAN: the broadcast is computed here, never taken from the controller.
  const sent = []
  const listWol = () => [{ subnetId: 's1', broadcast: '192.168.1.255' }]
  const wol = await wakeOnLan({ mac: '00:11:32:aa:bb:cc', subnetId: 's1' }, { listSubnets: listWol, send: async (_m, a) => sent.push(a) })
  assert.equal(wol.ok, true)
  assert.deepEqual(sent, ['192.168.1.255', '255.255.255.255'])
  assert.equal((await wakeOnLan({ mac: 'x', subnetId: 'zz' }, { listSubnets: listWol, send: async () => {} })).code, 'NAS_BAD_SUBNET')

  // 8. Permission and the host switch.
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.NAS_SCAN_START), false)
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.NAS_WAKE), false)
  const caps = negotiateSessionCapabilities(buildLocalAbilityMap({ isElectron: true }), buildLocalAbilityMap({ isElectron: true }))
  assert.equal(caps.commonAbilities.nasControl, true)
  const require = createRequire(import.meta.url)
  const { HostAgent } = require('../electron/hostAgent.cjs')
  const agent = new HostAgent({ appRoot: ROOT, onTerminalOutput: () => {}, onPortData: () => {}, onPortClosed: () => {} })
  assert.equal((await agent.nasScanStart({}, { clientId: 'peer-1' })).code, 'NAS_LAN_ACCESS_DISABLED', 'off by default')
  assert.equal((await agent.nasWake({ mac: '00:11:32:aa:bb:cc' }, { clientId: 'peer-1' })).code, 'NAS_LAN_ACCESS_DISABLED')
  assert.equal((await agent.nasDeepStart({ ip: '192.168.1.40' }, { clientId: 'peer-1' })).code, 'NAS_LAN_ACCESS_DISABLED')
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'), 'utf8')
  assert.match(ipcSrc, /fromPartition\('persist:nas-admin'\)/, 'NAS pages get their own session')
  assert.match(ipcSrc, /setCertificateVerifyProc\(\(req, cb\) => cb\(isLocalHost\(req\.hostname\) \? 0 : -3\)\)/, 'certificate leniency only for local addresses')
  assert.match(ipcSrc, /NAS_OPEN_WINDOW[\s\S]*nasCheckOpenUrl/, 'the window URL is checked first')
  assert.equal((await agent.openRemotePortConnection('c_pub', '8.8.8.8', 80)).code, 'PORT_TARGET_PUBLIC')
  assert.equal((await agent.openRemotePortConnection('c_lan', '192.168.1.250', 5001)).code, 'NAS_LAN_ACCESS_DISABLED')
  assert.equal((await agent.nasCheckOpenUrl('https://example.com/')).ok, false)
  assert.equal((await agent.nasCheckOpenUrl('file:///etc/passwd')).ok, false)
  assert.equal((await agent.nasCheckOpenUrl('https://127.0.0.1:25001/')).ok, true)
  const enabled = await agent.nasSetLanAccess(true)
  assert.equal(enabled.lanAccess, true)
  const audit = fs.readFileSync(path.join(tempHome, 'logs', 'lan-audit.log'), 'utf8')
  assert.match(audit, /"action":"lan-access"/)
  await agent.nasSetLanAccess(false)
  const handlerSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'hostRpcHandler.ts'), 'utf8')
  assert.match(handlerSrc, /RPC_ACTIONS\.NAS_SCAN_START[\s\S]*clientId: fromClientId/, 'host passes the peer for the audit log')
  assert.doesNotMatch(handlerSrc, /local: true/, 'a remote request can never claim to be local')
  console.log('[PASS] 28. NAS control P1: host-derived LAN sweep, NAS fingerprints, admin page lookup, in-app NAS window, WOL, LAN switch and tunnel destination policy')
}

async function testNasFiles(tempHome) {
  const m = await import('../runtime/subsystems/nasMount.mjs')
  const pw = 'p"a\\ss\'w$rd'
  // 1. Builders: the password never reaches argv; quoting cannot break out of the script.
  const mp = `/data/mnt/${m.mountDirName('192.168.1.40', 'home 照片')}`
  assert.equal(mp, '/data/mnt/192.168.1.40_home_照片', 'mount point name has no spaces, braces or slashes')
  const mac = m.buildMacMountCommand({ ip: '192.168.1.40', share: 'home 照片', username: 'ann', password: pw, mountPoint: mp })
  assert.equal(mac.cmd, '/usr/bin/expect', 'mount_smbfs reads a password only from a tty: expect types it')
  assert.ok(!mac.argv.join(' ').includes('w$rd'), 'mac mount: no password on argv')
  assert.equal(mac.env.ER_NAS_PW, pw, 'mac mount: password only in the expect child environment')
  assert.ok(mac.argv[1].includes('/sbin/mount_smbfs {//ann@192.168.1.40/home%20%E7%85%A7%E7%89%87} {/data/mnt/192.168.1.40_home_照片}'))
  assert.ok(!mac.argv[1].includes('osascript'), 'no mount volume: a wrong password would pop a login dialog on the host')
  assert.deepEqual(
    m.buildMacMountCommand({ ip: '192.168.1.40', share: 'pub', mountPoint: '/d' }).argv,
    ['-N', '//guest@192.168.1.40/pub', '/d'],
    'guest mount without expect'
  )
  const list = m.buildMacListCommand({ ip: '192.168.1.40', username: 'a@b', password: pw })
  assert.ok(!list.argv.join(' ').includes('w$rd'), 'mac list: no password on argv')
  assert.equal(list.env.ER_NAS_PW, pw, 'mac list: password only in the expect child environment')
  assert.ok(list.argv[1].includes('//a%40b@192.168.1.40'))
  assert.deepEqual(m.buildMacListCommand({ ip: '192.168.1.40' }).argv, ['view', '-N', '-g', '//192.168.1.40'], 'guest listing')
  const win = m.buildWinMountCommand({ ip: '192.168.1.40', share: 'home', username: "o'neil", password: pw })
  assert.ok(!win.argv.join(' ').includes('w$rd'), 'windows mount: no password on argv')
  assert.ok(win.stdin.includes("-UserName 'o''neil'"), 'PowerShell single quote doubled')
  assert.ok(win.stdin.includes("-Password 'p\"a\\ss''w$rd'"))
  assert.ok(win.stdin.includes("-RemotePath '\\\\192.168.1.40\\home'"))
  assert.ok(!m.buildWinListCommand({ ip: '192.168.1.40', username: 'u', password: pw }).argv.join(' ').includes('w$rd'))
  assert.ok(m.validateMountParams({ ip: '192.168.1.40', share: 'a', password: 'x\ny' }), 'newline in password refused')
  assert.ok(m.validateMountParams({ ip: 'nas.local', share: 'a' }), 'hostnames refused')
  assert.ok(m.validateMountParams({ ip: '192.168.1.40', share: '../etc' }), 'path-like share refused')
  assert.equal(m.validateMountParams({ ip: '192.168.1.40', share: 'home 照片', username: 'ann', password: pw }), null)

  // 2. Parsers.
  const view = 'Share                                           Type    Comments\n-------------------------------\nhome                                            Disk    \nphoto album                                     Disk    Photos\nIPC$                                            Pipe    IPC Service (dopecasa)\n3 shares listed\n'
  assert.deepEqual(m.parseSmbutilView(view).map((x) => x.name), ['home', 'photo album'])
  const netView = '共享资源 \\\\192.168.1.40\n\n共享名  类型  使用为  注释\n\n-------------------------------------------------------------------------------\nhome    Disk          home directory\nvideo   Disk\nADMIN$  Disk\n命令成功完成。\n'
  assert.deepEqual(m.parseNetView(netView).map((x) => x.name), ['home', 'video'])
  const table = '/dev/disk3s1s1 on / (apfs, sealed, local)\n//ann@192.168.1.40/photo%20album on /Volumes/photo album-1 (smbfs, nodev, nosuid, mounted by ann)\n'
  assert.deepEqual(m.parseMacMountTable(table), [{ user: 'ann', host: '192.168.1.40', share: 'photo album', mountPoint: '/Volumes/photo album-1' }])
  assert.equal(m.classifyMountError('execution error: ... (-5045)').code, 'NAS_AUTH_FAILED')
  assert.equal(m.classifyMountError('System error 1219 has occurred').code, 'NAS_AUTH_FAILED')

  // 3. Manager with a fake runner: mount → registry → reuse → unmount; session end; leftovers after a crash.
  let mountTable = ''
  const runs = []
  const fakeRun = async (spec) => {
    runs.push(spec)
    if (spec.cmd === '/usr/bin/expect' && spec.argv[1].includes('mount_smbfs')) {
      if (spec.env.ER_NAS_PW === 'bad') return { code: 77, stdout: 'Authentication error', stderr: '', timedOut: false }
      const target = spec.argv[1].match(/\} \{([^}]+)\}/)[1]
      assert.ok(fs.existsSync(target), 'mount point created before mounting')
      mountTable += `//ann@192.168.1.40/home on ${target} (smbfs, nodev)\n`
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    if (spec.cmd === '/usr/sbin/diskutil') {
      mountTable = mountTable.split('\n').filter((l) => !l.includes(` on ${spec.argv[1]} `)).join('\n')
      return { code: 0, stdout: 'Unmount successful', stderr: '', timedOut: false }
    }
    return { code: 0, stdout: view, stderr: '', timedOut: false }
  }
  const dataDir = path.join(tempHome, 'nas-files')
  const mk = () => m.createNasMountManager({ platform: 'darwin', dataDir, run: fakeRun, readMountTable: async () => mountTable, pathExists: () => true })
  const mgr = mk()
  assert.equal((await mgr.listShares({ ip: '192.168.1.40', username: 'ann', password: 'pw' })).shares.length, 2)
  assert.equal((await mgr.mount({ ip: '192.168.1.40', share: 'home', username: 'ann', password: 'bad' })).code, 'NAS_AUTH_FAILED')
  const mounted = await mgr.mount({ ip: '192.168.1.40', share: 'home', username: 'ann', password: 'pw' }, { clientId: 'peer-1' })
  assert.equal(mounted.ok, true)
  assert.equal(mounted.path, path.join(dataDir, 'mnt', '192.168.1.40_home'))
  assert.equal((await mgr.mount({ ip: '192.168.1.40', share: 'HOME', username: 'ann', password: 'pw' }, { clientId: 'peer-2' })).reused, true)
  const saved = fs.readFileSync(path.join(dataDir, 'nas-mounts.json'), 'utf8')
  assert.ok(!saved.includes('pw') && !saved.includes('ann'), 'the registry file keeps no credentials')
  await mgr.unmountAll({ clientId: 'peer-1' })
  assert.equal(mgr.mounts().mounts.length, 1, 'still used by peer-2')
  await mgr.unmountAll({ clientId: 'peer-2' })
  assert.equal(mgr.mounts().mounts.length, 0, 'last session gone: unmounted')
  assert.ok(!mountTable.includes('192.168.1.40_home'))
  assert.ok(!fs.existsSync(path.join(dataDir, 'mnt', '192.168.1.40_home')), 'empty mount point removed')
  await mgr.mount({ ip: '192.168.1.40', share: 'home', username: 'ann', password: 'pw' })
  const afterCrash = mk() // a new run finds the old mount still there
  assert.equal((await afterCrash.cleanupLeftovers()).cleaned, 1)
  assert.ok(!mountTable.includes('192.168.1.40_home'), 'leftover from the crashed run unmounted')
  mountTable = '//ann@192.168.1.40/media on /Volumes/media (smbfs)\n'
  const external = await mk().mount({ ip: '192.168.1.40', share: 'media', username: 'ann', password: 'pw' })
  assert.equal(external.owned, false, 'a share the user mounted outside the app is reused, never unmounted')
  assert.equal(m.createNasMountManager({ platform: 'linux', dataDir }).supported, false)
  assert.ok(runs.every((r) => !r.argv.join(' ').includes('pw')), 'no run ever had a password on argv')

  // 4. Host gates: switch, P2P-only passwords, LAN-only targets, view-only, audit without secrets.
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.NAS_MOUNT), false)
  assert.equal(isRpcAllowed('view', RPC_ACTIONS.NAS_LIST_SHARES), false)
  const caps = negotiateSessionCapabilities(buildLocalAbilityMap({ isElectron: true }), buildLocalAbilityMap({ isElectron: true, platform: 'windows' }))
  assert.equal(caps.commonAbilities.nasFiles, true)
  assert.equal(buildLocalAbilityMap({ isElectron: true, platform: 'linux' }).abilities.ct_nas_files, false)
  const require = createRequire(import.meta.url)
  const { HostAgent } = require('../electron/hostAgent.cjs')
  const agent = new HostAgent({ appRoot: ROOT, onTerminalOutput: () => {}, onPortData: () => {}, onPortClosed: () => {} })
  const subs = await agent.ensureSubsystems()
  subs.lanScanner.subnets = () => [{ subnetId: 's', iface: 'en0', cidr: '192.168.1.0/24', selfIp: '192.168.1.2' }]
  const calls = []
  subs.nasMounts = {
    listShares: async (p) => (calls.push(['list', p]), { ok: true, shares: [] }),
    mount: async (p, o) => (calls.push(['mount', p, o]), { ok: true, mountId: 'nm_1', path: '/Volumes/home' }),
    markLocal: () => {},
    unmount: async () => ({ ok: true }),
    unmountAll: async (o) => (calls.push(['unmountAll', o]), { ok: true, results: [{ share: 'home' }] }),
    mounts: () => ({ ok: true, mounts: [] }),
  }
  const req = { ip: '192.168.1.40', share: 'home', username: 'ann', password: 'secret-pw' }
  assert.equal((await agent.nasMount(req, { clientId: 'peer-1', via: 'dc' })).code, 'NAS_LAN_ACCESS_DISABLED')
  await agent.nasSetLanAccess(true)
  assert.equal((await agent.nasMount(req, { clientId: 'peer-1', via: 'signal' })).code, 'NAS_SECURE_CHANNEL_REQUIRED')
  assert.equal((await agent.nasListShares(req, { clientId: 'peer-1' })).code, 'NAS_SECURE_CHANNEL_REQUIRED', 'no via means signaling')
  assert.equal((await agent.nasMount({ ...req, ip: '10.9.9.9' }, { clientId: 'peer-1', via: 'dc' })).code, 'NAS_TARGET_NOT_LAN')
  assert.equal((await agent.nasMount({ ...req, ip: '192.168.1.2' }, { clientId: 'peer-1', via: 'dc' })).code, 'NAS_TARGET_NOT_LAN', 'not this machine')
  assert.equal((await agent.nasMount(req, { clientId: 'peer-1', via: 'dc' })).ok, true)
  assert.equal(calls.find((c) => c[0] === 'mount')[2].clientId, 'peer-1')
  assert.equal((await agent.nasListShares({ ip: '192.168.1.40' }, { clientId: 'peer-1', via: 'signal' })).ok, true, 'guest listing needs no P2P')
  assert.equal((await agent.nasMount(req, { local: true })).ok, true, 'the local UI needs neither switch nor P2P')
  await agent.nasSetLanAccess(false)
  assert.deepEqual(calls.at(-1), ['unmountAll', {}], 'switching LAN access off unmounts every share')
  const audit = fs.readFileSync(path.join(tempHome, 'logs', 'lan-audit.log'), 'utf8')
  assert.match(audit, /"action":"mount"/)
  assert.match(audit, /"action":"unmount-all"/)
  assert.ok(!audit.includes('secret-pw'), 'the audit log never holds a password')

  // 5. Wiring: secrets ride the data channel only; the host tags how an RPC arrived; sessions take their mounts along.
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'AppContext.tsx'), 'utf8')
  assert.match(appSrc, /if \(isSecretRpc\(action, payload\)\) \{[\s\S]{0,400}throw new Error\('NAS 密码只能通过点对点直连发送/, 'no signaling fallback for a password')
  // Y1: tagged dc only when the hosted session is bound end to end (hostChannelVia).
  assert.match(appSrc, /hostRtc\.onChannelRpc = [\s\S]{0,300}hostChannelVia\(\)\n/, 'data-channel RPCs are tagged dc')
  assert.match(appSrc, /lanHostRtc\.onChannelRpc = [\s\S]{0,300}hostChannelVia\(\)\n/)
  assert.match(appSrc, /const hostChannelVia = \(\): HostRpcVia =>[\s\S]{0,140}=== 'unverified' \? 'signal' : 'dc'/)
  assert.match(appSrc, /nasUnmountPeer\?\.\(endingPeer\)/, 'a controller\'s mounts end with its session')
  const handlerSrc = fs.readFileSync(path.join(ROOT, 'src', 'context', 'hostRpcHandler.ts'), 'utf8')
  assert.match(handlerSrc, /via: HostRpcVia = 'signal'/, 'unknown transport counts as signaling')
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8')
  assert.match(mainSrc, /nasCleanupLeftovers/)
  console.log('[PASS] 29. NAS files P2: SMB mount builders keep passwords off argv, share/mount parsers, mount registry and crash cleanup, P2P-only passwords, LAN-only targets, unmount on switch-off and session end')
}

async function testE2eHandshakeAndBinding() {
  const sb = await import('../shared/sessionBinding.mjs')
  const fpm = await import('../shared/sdpFingerprint.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  const ctl = pt.generateDeviceIdentity()
  const host = pt.generateDeviceIdentity()
  const evil = pt.generateDeviceIdentity()
  const sdpWith = (...fps) => ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', ...fps.map((f) => `a=fingerprint:${f}`), 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=setup:actpass'].join('\r\n')

  // Fingerprint normalisation: case, session + m-level lines, several algorithms, sha-1 only refused.
  const multi = 'v=0\r\na=fingerprint:SHA-256 ab:cd:ef\r\nm=video 9 X\r\na=fingerprint:sha-384 01:02\r\nm=audio 9 X\r\na=fingerprint:sha-256 AB:CD:EF\r\n'
  assert.deepEqual(fpm.extractSdpFingerprints(multi), ['sha-256 AB:CD:EF', 'sha-384 01:02'])
  assert.equal(fpm.fingerprintsCovered(fpm.extractSdpFingerprints(multi), ['sha-384 01:02', 'sha-256 ab:cd:ef']).ok, true)
  assert.equal(fpm.fingerprintsCovered(fpm.extractSdpFingerprints(multi), ['sha-256 AB:CD:EF']).reason, 'fingerprint-not-bound')
  assert.equal(fpm.fingerprintsCovered(['sha-1 AA:BB'], ['sha-1 AA:BB']).reason, 'weak-fingerprint')
  assert.equal(fpm.fingerprintsCovered([], []).reason, 'no-fingerprint')
  assert.equal(fpm.fingerprintsCovered(fpm.extractSdpFingerprints('a=fingerprint:sha-256 zz\r\n'), []).reason, 'malformed-fingerprint')
  const stats = new Map([
    ['T', { id: 'T', type: 'transport', remoteCertificateId: 'C' }],
    ['C', { id: 'C', type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: 'ab:cd' }],
  ])
  assert.deepEqual(fpm.remoteFingerprintsFromStats(stats), ['sha-256 AB:CD'])
  assert.deepEqual(fpm.remoteFingerprintsFromStats(new Map()), [])

  // Transcripts are deterministic.
  const base = { sessionId: 's1', controllerClientId: 'c1', hostClientId: 'h1', controllerPub: ctl.publicKeyHex, controllerEphPub: 'aa'.repeat(32), ts: 5 }
  assert.equal(sb.buildControllerTranscript(base).toString(), sb.buildControllerTranscript({ ...base }).toString())

  // Ed25519 and P-256 device signatures.
  const msg = Buffer.from('hello')
  assert.equal(sb.verifyDeviceSignature({ alg: 'ed25519', publicKeyHex: ctl.publicKeyHex }, msg, sb.signWithDeviceKey({ privateKeyPem: ctl.privateKeyPem }, msg)), true)
  const p = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = p.publicKey.export({ format: 'jwk' })
  const p256Pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('hex')
  const p256Sig = sb.signWithDeviceKey({ alg: 'p256', privateKeyPem: p.privateKey.export({ type: 'pkcs8', format: 'pem' }) }, msg)
  assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: p256Pub }, msg, p256Sig), true)
  assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: p256Pub }, Buffer.from('other'), p256Sig), false)
  assert.equal(sb.verifyDeviceSignature({ alg: 'ed25519', publicKeyHex: evil.publicKeyHex }, msg, sb.signWithDeviceKey({ privateKeyPem: ctl.privateKeyPem }, msg)), false)

  // L1: both sides derive the same K; tampering anywhere fails.
  const ids = { sessionId: 'sess-1', controllerClientId: 'ctl-1', hostClientId: 'host-1' }
  const ts = Date.now()
  const c = sb.createControllerE2e({ privateKeyPem: ctl.privateKeyPem, publicKeyHex: ctl.publicKeyHex, ...ids, ts })
  assert.equal(sb.verifyControllerE2e({ e2e: c.e2e, controllerPub: ctl.publicKeyHex, ...ids, ts }).ok, true)
  assert.equal(sb.verifyControllerE2e({ e2e: c.e2e, controllerPub: ctl.publicKeyHex, ...ids, sessionId: 'sess-2', ts }).ok, false)
  assert.equal(sb.verifyControllerE2e({ e2e: { ...c.e2e, ephPub: 'bb'.repeat(32) }, controllerPub: ctl.publicKeyHex, ...ids, ts }).ok, false)
  assert.equal(sb.verifyControllerE2e({ e2e: c.e2e, controllerPub: evil.publicKeyHex, ...ids, ts }).ok, false)
  const h = sb.createHostAuth({ privateKeyPem: host.privateKeyPem, publicKeyHex: host.publicKeyHex, ...ids, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e })
  const v = sb.verifyHostAuth({ hostAuth: h.hostAuth, controllerEphPrivate: c.ephPrivate, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e, ...ids })
  assert.equal(v.ok, true)
  assert.equal(v.hostPub, host.publicKeyHex)
  assert.equal(v.keys.K.equals(h.keys.K), true)
  assert.equal(v.keys.hs, h.keys.hs)
  assert.match(sb.verificationCode(v.keys.hs), /^\d{6}$/)
  // A hub swapping in its own key: signature by another key over the same transcript fields fails.
  const forged = sb.createHostAuth({ privateKeyPem: evil.privateKeyPem, publicKeyHex: host.publicKeyHex, ...ids, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e })
  assert.equal(sb.verifyHostAuth({ hostAuth: forged.hostAuth, controllerEphPrivate: c.ephPrivate, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e, ...ids }).reason, 'bad-host-signature')
  // Replaying a hostAuth from another session, or an old one, fails.
  assert.equal(sb.verifyHostAuth({ hostAuth: h.hostAuth, controllerEphPrivate: c.ephPrivate, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e, ...ids, sessionId: 'sess-9' }).ok, false)
  assert.equal(sb.verifyHostAuth({ hostAuth: h.hostAuth, controllerEphPrivate: c.ephPrivate, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e, ...ids, nowMs: Date.now() + 10 * 60_000 }).reason, 'timestamp-expired')
  assert.equal(sb.verifyHostAuth({ hostAuth: { ...h.hostAuth, ephPub: 'cc'.repeat(32) }, controllerEphPrivate: c.ephPrivate, controllerPub: ctl.publicKeyHex, controllerE2e: c.e2e, ...ids }).ok, false)

  // L2: offer and answer bindings.
  const K = h.keys.K
  const hs = h.keys.hs
  const offerSdp = sdpWith('sha-256 11:22:33')
  const answerSdp = sdpWith('sha-256 44:55:66')
  const ob = sb.signBinding({ K, hs, sessionId: ids.sessionId, role: 'controller', kind: 'offer', seq: 1, sdp: offerSdp })
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: ob, sdp: offerSdp }).ok, true)
  // The hub rewrites the fingerprint in the SDP.
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: ob, sdp: sdpWith('sha-256 99:99:99') }).reason, 'fingerprint-not-bound')
  // ...or adds one, or rewrites both SDP and the binding's list.
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: ob, sdp: sdpWith('sha-256 11:22:33', 'sha-384 99:99') }).reason, 'fingerprint-not-bound')
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: { ...ob, fps: ['sha-256 99:99:99'] }, sdp: sdpWith('sha-256 99:99:99') }).reason, 'bad-binding-mac')
  // Wrong role key, other session, replay and seq going back.
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'host', kind: 'offer', bind: ob, sdp: offerSdp }).ok, false)
  assert.equal(sb.verifyBinding({ K, hs, sessionId: 'sess-2', peerRole: 'controller', kind: 'offer', bind: ob, sdp: offerSdp }).ok, false)
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: ob, sdp: offerSdp, lastSeq: 1 }).reason, 'binding-replayed')
  // A key from another session cannot bind.
  const otherK = crypto.randomBytes(32)
  assert.equal(sb.verifyBinding({ K: otherK, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: ob, sdp: offerSdp }).ok, false)
  // Answer: must have seen our offer's fingerprints.
  const ab = sb.signBinding({ K, hs, sessionId: ids.sessionId, role: 'host', kind: 'answer', seq: 1, sdp: answerSdp, peerSdp: offerSdp })
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'host', kind: 'answer', bind: ab, sdp: answerSdp, localSdp: offerSdp }).ok, true)
  const abSwapped = sb.signBinding({ K, hs, sessionId: ids.sessionId, role: 'host', kind: 'answer', seq: 1, sdp: answerSdp, peerSdp: sdpWith('sha-256 99:99:99') })
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'host', kind: 'answer', bind: abSwapped, sdp: answerSdp, localSdp: offerSdp }).reason, 'answer-saw-other-offer')
  // ICE restart on the same peer connection: the fingerprint must not change.
  const rb = sb.signBinding({ K, hs, sessionId: ids.sessionId, role: 'controller', kind: 'offer', seq: 2, iceRestart: true, sdp: sdpWith('sha-256 77:77:77') })
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: rb, sdp: sdpWith('sha-256 77:77:77'), lastSeq: 1, pinnedFps: ['sha-256 11:22:33'] }).reason, 'fingerprint-changed-on-restart')
  // Missing binding.
  assert.equal(sb.verifyBinding({ K, hs, sessionId: ids.sessionId, peerRole: 'controller', kind: 'offer', bind: null, sdp: offerSdp }).reason, 'missing-binding')

  // Levels.
  assert.equal(sb.classifyBindingLevel({ bound: true, keyKnown: true }), 'verified')
  assert.equal(sb.classifyBindingLevel({ bound: true, keyKnown: false }), 'session')
  assert.equal(sb.classifyBindingLevel({ bound: false, keyKnown: true }), 'unverified')

  console.log('[PASS] 30. E2E handshake and DTLS binding: fingerprint normalisation, Ed25519/P-256, both sides derive one key, forged/replayed/other-session host auth refused, rewritten or added SDP fingerprints refused, answer must see our offer, ICE restart keeps the certificate')
}

async function testReceiverHandshake() {
  const rh = await import('../shared/receiverHandshake.mjs')
  const sb = await import('../shared/sessionBinding.mjs')
  const tc = await import('../shared/tunnelCrypto.mjs')
  const vec = JSON.parse(fs.readFileSync(new URL('./fixtures/receiver-handshake-vectors.json', import.meta.url), 'utf8'))
  const fromVec = (k) => {
    const ko = rh.p256PrivateKeyFromScalar(k.d)
    return { ko, publicKeyHex: rh.p256PublicKeyHex(ko), privateKeyPem: ko.export({ type: 'pkcs8', format: 'pem' }).toString() }
  }

  // Vectors are stable: every deterministic step recomputes byte for byte; the signatures verify.
  const R = fromVec(vec.receiver)
  const Re = fromVec(vec.receiverEph)
  const H = fromVec(vec.host)
  const He = fromVec(vec.hostEph)
  for (const [k, want] of [[R, vec.receiver], [Re, vec.receiverEph], [H, vec.host], [He, vec.hostEph]]) assert.equal(k.publicKeyHex, want.publicKeyHex)
  assert.equal(rh.receiverCommit({ nonceR: vec.nonceR, publicKeyHex: R.publicKeyHex, ephPub: Re.publicKeyHex }), vec.commit)
  const hostT = rh.buildReceiverHostTranscript({ receiverPub: R.publicKeyHex, receiverEphPub: Re.publicKeyHex, commit: vec.commit, hostPub: H.publicKeyHex, hostEphPub: He.publicKeyHex, nonceH: vec.nonceH })
  assert.equal(hostT.toString('utf8'), vec.hostTranscript)
  assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: H.publicKeyHex }, hostT, vec.hostSig), true)
  const recvT = rh.buildReceiverTranscript({ hostTranscript: hostT, hostSig: vec.hostSig, nonceR: vec.nonceR })
  assert.equal(recvT.toString('utf8'), vec.receiverTranscript)
  assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: R.publicKeyHex }, recvT, vec.receiverSig), true)
  const secret = rh.p256Ecdh(Re.ko, He.publicKeyHex)
  assert.equal(secret.toString('hex'), vec.ecdhSecret)
  assert.equal(rh.p256Ecdh(He.ko, Re.publicKeyHex).toString('hex'), vec.ecdhSecret)
  const dk = rh.deriveReceiverKeys(secret, recvT)
  assert.equal(dk.hs, vec.hs)
  assert.equal(dk.K.toString('hex'), vec.K)
  assert.equal(dk.code, vec.code)
  assert.equal(dk.tunnelId, vec.tunnelId)
  const dirKeys = tc.deriveTunnelKeys(dk.K, dk.tunnelId)
  for (const dir of ['c2h', 'h2c']) {
    assert.equal(dirKeys[dir].key.toString('hex'), vec.dirKeys[dir].key)
    assert.equal(dirKeys[dir].prefix.toString('hex'), vec.dirKeys[dir].prefix)
    const sealer = tc.createSealer({ ...dirKeys[dir], tunnelId: dk.tunnelId, dir })
    for (const r of vec.records.filter((x) => x.dir === dir)) {
      const pt = r.plaintextUtf8 !== undefined ? Buffer.from(r.plaintextUtf8, 'utf8') : Buffer.from(r.plaintextHex, 'hex')
      assert.equal(sealer.seal(r.type, pt).toString('hex'), r.record, `record ${dir}#${r.counter}`)
    }
  }
  // The host side of the vector run accepts the vector's M3.
  const vecHello = { v: 2, alg: 'p256', publicKeyHex: R.publicKeyHex, runtime: 'tv', name: 'x', keyProtection: 'keystore', kex: 'p256', ephPub: Re.publicKeyHex, commit: vec.commit }
  const vecPending = { hello: rh.parseReceiverHello(vecHello), hostEphPrivate: He.ko, hostTranscript: hostT, hostSig: vec.hostSig }
  const vecOk = rh.verifyReceiverAuth({ pending: vecPending, auth: { v: 2, nonceR: vec.nonceR, sig: vec.receiverSig } })
  assert.equal(vecOk.ok, true)
  assert.equal(vecOk.code, vec.code)

  // A full run: both ends derive the same K, hs and code; the code never travels.
  const recvKey = rh.generateP256Identity()
  const hostKey = rh.generateP256Identity()
  const evilKey = rh.generateP256Identity()
  const run = () => {
    const r = rh.createReceiverHello({ key: recvKey, runtime: 'web', name: 'Phone\u0007 browser', keyProtection: 'software', screen: { cssWidth: 1 } })
    const h = rh.createHostChallenge({ hostKey, hello: r.hello, hostName: 'Mac', known: false, hubVersion: '9' })
    return { r, h }
  }
  const { r, h } = run()
  assert.equal(rh.parseReceiverHello(r.hello).name, 'Phone browser')
  assert.equal(JSON.stringify(h.challenge).includes(r.pending.nonceR), false, 'nonceR stays hidden until M3')
  const a = rh.answerHostChallenge({ pending: r.pending, challenge: h.challenge })
  assert.equal(a.ok, true)
  const v = rh.verifyReceiverAuth({ pending: h.pending, auth: a.auth })
  assert.equal(v.ok, true)
  assert.equal(v.K.equals(a.K), true)
  assert.equal(v.code, a.code)
  assert.match(v.code, /^\d{6}$/)
  assert.equal(JSON.stringify({ ...h.challenge, ...a.auth }).includes(v.code), false)
  // Records flow both ways under the derived tunnel.
  const rc = tc.createTunnelCipher(a.K, a.tunnelId, 'controller')
  const hc = tc.createTunnelCipher(v.K, v.tunnelId, 'host')
  assert.equal(hc.opener.open(rc.sealer.seal(rh.RECEIVER_RECORD_CONTROL, Buffer.from('x'))).plaintext.toString(), 'x')
  assert.equal(rc.opener.open(hc.sealer.seal(rh.RECEIVER_RECORD_BINARY, Buffer.from('y'))).plaintext.toString(), 'y')

  // Bad signatures: a host challenge signed by another key; a receiver auth signed by another key.
  const forgedHost = rh.createHostChallenge({ hostKey: { publicKeyHex: hostKey.publicKeyHex, privateKeyPem: evilKey.privateKeyPem }, hello: r.hello })
  assert.equal(rh.answerHostChallenge({ pending: r.pending, challenge: forgedHost.challenge }).reason, 'bad-host-signature')
  assert.equal(rh.answerHostChallenge({ pending: r.pending, challenge: { ...h.challenge, hostEphPub: evilKey.publicKeyHex } }).reason, 'bad-host-signature')
  assert.equal(rh.answerHostChallenge({ pending: r.pending, challenge: h.challenge, pinnedHostPub: evilKey.publicKeyHex }).reason, 'host-key-changed')
  const run2 = run()
  const a2 = rh.answerHostChallenge({ pending: { ...run2.r.pending, key: { ...recvKey, privateKeyPem: evilKey.privateKeyPem } }, challenge: run2.h.challenge })
  assert.equal(rh.verifyReceiverAuth({ pending: run2.h.pending, auth: a2.auth }).reason, 'bad-receiver-signature')

  // Commitment: revealing another nonce than the one committed to fails, whatever the signature.
  const run3 = run()
  const a3 = rh.answerHostChallenge({ pending: run3.r.pending, challenge: run3.h.challenge })
  assert.equal(rh.verifyReceiverAuth({ pending: run3.h.pending, auth: { ...a3.auth, nonceR: 'ab'.repeat(16) } }).reason, 'commit-mismatch')
  assert.equal(rh.verifyReceiverAuth({ pending: run3.h.pending, auth: { ...a3.auth, nonceR: 'zz' } }).reason, 'invalid-nonce')
  // Replaying an old M3 against a new challenge fails (new nonceH -> new transcript).
  assert.equal(rh.verifyReceiverAuth({ pending: run3.h.pending, auth: a.auth }).ok, false)

  // Man in the middle: M runs its own handshake with each side (own ephemeral and identity keys, nonce of its
  // choice). Each leg is internally consistent, but the two six-digit codes differ, so the person sees the mismatch.
  const mitmKey = rh.generateP256Identity()
  const leg1R = rh.createReceiverHello({ key: recvKey, runtime: 'tv', keyProtection: 'keystore', nonceR: '11'.repeat(16) })
  const leg1H = rh.createHostChallenge({ hostKey: mitmKey, hello: leg1R.hello, nonceH: '22'.repeat(16) })
  const leg1 = rh.answerHostChallenge({ pending: leg1R.pending, challenge: leg1H.challenge })
  const leg2R = rh.createReceiverHello({ key: mitmKey, runtime: 'tv', keyProtection: 'keystore', nonceR: '11'.repeat(16) })
  const leg2H = rh.createHostChallenge({ hostKey, hello: leg2R.hello, nonceH: '22'.repeat(16) })
  const leg2 = rh.answerHostChallenge({ pending: leg2R.pending, challenge: leg2H.challenge })
  assert.equal(rh.verifyReceiverAuth({ pending: leg2H.pending, auth: leg2.auth }).ok, true)
  assert.notEqual(leg1.code, leg2.code, 'a relaying man in the middle cannot make both codes match')
  assert.notEqual(leg1.hs, leg2.hs)

  // Domain separation: a receiver signature cannot stand in for a Y1 controller transcript or a tunnel hello.
  assert.match(vec.hostTranscript, /"p":"polaris-ss-hs-v1"/)
  assert.match(vec.receiverTranscript, /"p":"polaris-ss-hs-v1","role":"receiver"/)
  const y1Ctl = sb.buildControllerTranscript({ sessionId: '', controllerClientId: '', hostClientId: '', controllerPub: R.publicKeyHex, controllerAlg: 'p256', controllerEphPub: Re.publicKeyHex, ts: 0 })
  assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: R.publicKeyHex }, y1Ctl, vec.receiverSig), false)
  assert.equal(sb.verifyDeviceSignature({ alg: 'p256', publicKeyHex: H.publicKeyHex }, recvT, vec.hostSig), false)
  assert.notEqual(rh.receiverSasCode(vec.hs), sb.verificationCode(vec.hs), 'different SAS labels')

  // Hello validation.
  assert.equal(rh.parseReceiverHello({ ...vecHello, v: 1 }), null)
  assert.equal(rh.parseReceiverHello({ ...vecHello, alg: 'ed25519' }), null)
  assert.equal(rh.parseReceiverHello({ ...vecHello, runtime: 'electron' }), null)
  assert.equal(rh.parseReceiverHello({ ...vecHello, ephPub: R.publicKeyHex }), null)
  assert.equal(rh.parseReceiverHello({ ...vecHello, keyProtection: 'hsm' }).keyProtection, 'software')
  assert.throws(() => rh.p256Ecdh(Re.ko, '04' + '00'.repeat(64)))

  // Device link: the Ed25519 device key vouches for the receiver-facing P-256 key.
  const pt = await import('../shared/peerTrust.mjs')
  const dev = pt.generateDeviceIdentity()
  const link = rh.signDeviceLink(dev, hostKey.publicKeyHex)
  assert.equal(rh.verifyDeviceLink(link, hostKey.publicKeyHex), true)
  assert.equal(rh.verifyDeviceLink(link, evilKey.publicKeyHex), false)

  console.log('[PASS] 30b. Receiver handshake (P7): vectors stable, forged host/receiver signatures refused, commitment enforced, MITM yields mismatched codes, domain-separated from Y1, device link')
}

async function testTunnelRecordLayer() {
  const tc = await import('../shared/tunnelCrypto.mjs')
  const tw = await import('../shared/tunnelCryptoWeb.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  const K = crypto.randomBytes(32)
  const ctl = tc.createTunnelCipher(K, 'tun-1', 'controller')
  const host = tc.createTunnelCipher(K, 'tun-1', 'host')
  const msgs = [Buffer.from('frame-0'), crypto.randomBytes(64 * 1024), Buffer.alloc(0)]
  for (const m of msgs) {
    const rec = host.sealer.seal(3, m)
    assert.equal(rec.length, m.length + tc.RECORD_OVERHEAD)
    const out = ctl.opener.open(rec)
    assert.equal(out.type, 3)
    assert.equal(out.plaintext.equals(m), true)
  }
  // Tamper, replay, reorder, gap.
  const a = host.sealer.seal(1, Buffer.from('a'))
  const b = host.sealer.seal(1, Buffer.from('b'))
  const bad = Buffer.from(a)
  bad[bad.length - 20] ^= 1
  assert.throws(() => ctl.opener.open(bad))
  assert.throws(() => ctl.opener.open(b), /gap/)
  const ctl3 = tc.createTunnelCipher(K, 'tun-1', 'controller')
  const host3 = tc.createTunnelCipher(K, 'tun-1', 'host')
  const r0 = host3.sealer.seal(1, Buffer.from('x'))
  ctl3.opener.open(r0)
  assert.throws(() => ctl3.opener.open(r0), /replayed/)
  // The type byte is authenticated.
  const host4 = tc.createTunnelCipher(K, 'tun-1', 'host')
  const r4 = host4.sealer.seal(1, Buffer.from('x'))
  r4[0] = 2
  assert.throws(() => tc.createTunnelCipher(K, 'tun-1', 'controller').opener.open(r4))
  // Other tunnel ids and directions have other keys.
  const k1 = tc.deriveTunnelKeys(K, 'tun-1')
  const k2 = tc.deriveTunnelKeys(K, 'tun-2')
  assert.equal(k1.c2h.key.equals(k2.c2h.key), false)
  assert.equal(k1.c2h.key.equals(k1.h2c.key), false)
  assert.throws(() => tc.createTunnelCipher(K, 'tun-2', 'controller').opener.open(tc.createTunnelCipher(K, 'tun-1', 'host').sealer.seal(1, Buffer.from('x'))))
  // A controller cannot open its own direction (no reflection).
  assert.throws(() => tc.createTunnelCipher(K, 'tun-1', 'controller').opener.open(tc.createTunnelCipher(K, 'tun-1', 'controller').sealer.seal(1, Buffer.from('x'))))

  // Rekey across 2^20 records: drive the counters past the boundary without sealing a million frames.
  const s = tc.createSealer({ ...k1.h2c, tunnelId: 'tun-1', dir: 'h2c' })
  const o = tc.createOpener({ ...k1.h2c, tunnelId: 'tun-1', dir: 'h2c' })
  const ow = tw.createOpenerWeb({ key: new Uint8Array(k1.h2c.key), prefix: new Uint8Array(k1.h2c.prefix), tunnelId: 'tun-1', dir: 'h2c' })
  // Node seals, WebCrypto opens, in order.
  for (let i = 0; i < 3; i++) {
    const rec = s.seal(5, Buffer.from(`n${i}`))
    assert.equal(o.open(rec).plaintext.toString(), `n${i}`)
  }
  const s2 = tc.createSealer({ ...k1.h2c, tunnelId: 'tun-1', dir: 'h2c' })
  for (let i = 0; i < 3; i++) {
    const out = await ow.open(s2.seal(5, Buffer.from(`w${i}`)))
    assert.equal(Buffer.from(out.plaintext).toString(), `w${i}`)
  }
  // WebCrypto seals, Node opens.
  const sw = tw.createSealerWeb({ key: new Uint8Array(k1.c2h.key), prefix: new Uint8Array(k1.c2h.prefix), tunnelId: 'tun-1', dir: 'c2h' })
  const on = tc.createOpener({ ...k1.c2h, tunnelId: 'tun-1', dir: 'c2h' })
  for (let i = 0; i < 3; i++) {
    assert.equal(on.open(Buffer.from(await sw.seal(2, new TextEncoder().encode(`v${i}`)))).plaintext.toString(), `v${i}`)
  }
  // Epoch key stepping matches on both sides.
  const e1 = tc.nextEpochKey(k1.h2c.key)
  const swE = tw.createSealerWeb({ key: new Uint8Array(e1), prefix: new Uint8Array(k1.h2c.prefix), tunnelId: 'tun-1', dir: 'h2c' })
  const oE = tc.createOpener({ key: e1, prefix: k1.h2c.prefix, tunnelId: 'tun-1', dir: 'h2c' })
  assert.equal(oE.open(Buffer.from(await swE.seal(1, new Uint8Array([7])))).plaintext[0], 7)
  // Records crossing the 2^20 boundary switch to the stepped key on both sides, Node and WebCrypto alike.
  {
    const at = tc.REKEY_INTERVAL - 1
    const sb2 = tc.createSealer({ ...k1.h2c, tunnelId: 'tun-1', dir: 'h2c', startAt: at })
    const ob2 = tc.createOpener({ ...k1.h2c, tunnelId: 'tun-1', dir: 'h2c', startAt: at })
    const owb = tw.createOpenerWeb({ key: new Uint8Array(k1.h2c.key), prefix: new Uint8Array(k1.h2c.prefix), tunnelId: 'tun-1', dir: 'h2c', startAt: at })
    const recs = []
    for (const t of ['last-of-epoch-0', 'first-of-epoch-1', 'second-of-epoch-1']) {
      const rec = sb2.seal(1, Buffer.from(t))
      recs.push(rec)
      assert.equal(ob2.open(rec).plaintext.toString(), t)
      assert.equal(Buffer.from((await owb.open(rec)).plaintext).toString(), t)
    }
    // The epoch-1 record is sealed under HKDF(key, 'polaris-ku'), not the base key: the key really stepped.
    const rawOpen = (key, rec) => {
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.concat([k1.h2c.prefix, rec.subarray(1, 9)]))
      d.setAAD(Buffer.concat([rec.subarray(0, 9), Buffer.from('tun-1|h2c')]))
      d.setAuthTag(rec.subarray(rec.length - 16))
      return Buffer.concat([d.update(rec.subarray(9, rec.length - 16)), d.final()]).toString()
    }
    assert.equal(rawOpen(e1, recs[1]), 'first-of-epoch-1')
    assert.throws(() => rawOpen(k1.h2c.key, recs[1]))
    assert.equal(rawOpen(k1.h2c.key, recs[0]), 'last-of-epoch-0')
  }

  // L3b sealed messages: both implementations interoperate, forgery and replay are dropped, reordering is fine.
  const sk = tc.deriveSealKeys(K)
  const ms = tc.createMessageSealer(sk.c2h, 'c2h')
  const mo = await tw.createMessageOpenerWeb(new Uint8Array(sk.c2h), 'c2h')
  const m1 = ms.seal('{"type":"relay:channel","n":1}')
  const m2 = ms.seal('{"type":"relay:channel","n":2}')
  assert.equal(await mo.open(m2), '{"type":"relay:channel","n":2}')
  assert.equal(await mo.open(m1), '{"type":"relay:channel","n":1}')
  assert.equal(await mo.open(m1), null)
  const tampered = Buffer.from(m2, 'base64')
  tampered[25] ^= 1
  assert.equal(await mo.open(tampered.toString('base64')), null)
  assert.equal(await mo.open('not base64 at all ***'), null)
  assert.equal(await (await tw.createMessageOpenerWeb(new Uint8Array(sk.h2c), 'h2c')).open(ms.seal('x')), null)
  const wsealer = await tw.createMessageSealerWeb(new Uint8Array(sk.h2c), 'h2c')
  const nodeOpen = tc.createMessageOpener(sk.h2c, 'h2c')
  assert.equal(nodeOpen.open(await wsealer.seal('hi')), 'hi')

  // Tunnel hellos for port mapping without a session.
  const a1 = pt.generateDeviceIdentity()
  const b1 = pt.generateDeviceIdentity()
  const ch = tc.buildTunnelHello({ privateKeyPem: a1.privateKeyPem, publicKeyHex: a1.publicKeyHex, tunnelId: 'p-1', role: 'controller' })
  const hh = tc.buildTunnelHello({ privateKeyPem: b1.privateKeyPem, publicKeyHex: b1.publicKeyHex, tunnelId: 'p-1', role: 'host' })
  assert.equal(tc.verifyTunnelHello({ hello: ch.hello, tunnelId: 'p-1', expectRole: 'controller' }).ok, true)
  assert.equal(tc.verifyTunnelHello({ hello: ch.hello, tunnelId: 'p-2', expectRole: 'controller' }).reason, 'hello-wrong-tunnel')
  assert.equal(tc.verifyTunnelHello({ hello: ch.hello, tunnelId: 'p-1', expectRole: 'host' }).reason, 'hello-wrong-role')
  assert.equal(tc.verifyTunnelHello({ hello: { ...ch.hello, ephPub: hh.hello.ephPub }, tunnelId: 'p-1', expectRole: 'controller' }).reason, 'bad-hello-signature')
  const kc = tc.deriveTunnelHelloKey({ ephPrivate: ch.ephPrivate, controllerHello: ch.hello, hostHello: hh.hello, role: 'controller' })
  const kh = tc.deriveTunnelHelloKey({ ephPrivate: hh.ephPrivate, controllerHello: ch.hello, hostHello: hh.hello, role: 'host' })
  assert.equal(kc.equals(kh), true)

  // L3b signaling seal registry: routing fields stay clear for the hub, the body is sealed, and a bound peer cannot be
  // downgraded, replayed or have a body moved onto another request.
  {
    const { createSignalSealRegistry, SEALED_SIGNAL_TYPES } = await import('../shared/signalSeal.mjs')
    const sk = tc.deriveSealKeys(crypto.randomBytes(32))
    const keys = { c2h: new Uint8Array(sk.c2h), h2c: new Uint8Array(sk.h2c) }
    const rejects = []
    const C = createSignalSealRegistry({ onReject: (r) => rejects.push(r) })
    const H = createSignalSealRegistry({ onReject: (r) => rejects.push(r) })
    const settle = () => new Promise((r) => setTimeout(r, 30))
    const wire = []
    const got = []
    const toHost = (m) => H.receive({ ...m, fromClientId: 'ctl-c' }, (x) => got.push(x))
    // Not bound yet: sent synchronously and untouched.
    assert.equal(C.send({ type: 'channel:rpc', toClientId: 'host-c', requestId: 'r0', action: 'list_display_modes' }, (m) => !!wire.push(m)), true)
    assert.equal(wire[0].action, 'list_display_modes')
    // The host registers first and seals right away; the controller's opener catches up from the held queue.
    await H.register('ctl-c', 's1', 'host', keys)
    const early = []
    H.send({ type: 'channel:event', toClientId: 'ctl-c', sessionId: 's1', payload: { type: 'port:closed' } }, (m) => !!early.push(m))
    await settle()
    assert.ok(early[0].sealed && !early[0].payload, 'the body never crosses the hub in the clear')
    const ctlGot = []
    C.receive({ ...early[0], fromClientId: 'host-c' }, (x) => ctlGot.push(x))
    await C.register('host-c', 's1', 'controller', keys)
    await settle()
    assert.equal(ctlGot[0]?.payload?.type, 'port:closed')
    wire.length = 0
    for (const i of [1, 2, 3]) {
      C.send({ type: 'channel:rpc', toClientId: 'host-c', requestId: `r${i}`, action: 'nas:mount', payload: { password: `pw${i}` } }, (m) => !!wire.push(m))
    }
    C.send({ type: 'session:close', toClientId: 'host-c', sessionId: 's1' }, (m) => !!wire.push(m))
    await settle()
    assert.deepEqual(wire.map((m) => m.requestId || m.type), ['r1', 'r2', 'r3', 'session:close'], 'order is kept across sealed and clear messages')
    assert.ok(wire.slice(0, 3).every((m) => m.sealed && !m.payload && !m.action && m.requestId))
    assert.ok(!JSON.stringify(wire).includes('pw1'))
    for (const m of wire) toHost(m)
    await settle()
    assert.deepEqual(got.map((m) => m.payload?.password || m.type), ['pw1', 'pw2', 'pw3', 'session:close'])
    assert.equal(got[0].fromClientId, 'ctl-c')
    got.length = 0
    toHost(wire[0]) // replay
    toHost({ ...wire[1], requestId: 'r9' }) // body moved onto another request
    toHost({ type: 'channel:rpc', toClientId: 'host-c', requestId: 'rx', action: 'nas:mount', payload: { password: 'x' } }) // downgrade
    toHost({ type: 'channel:rpc_response', requestId: 'r1', ok: false, error: 'offline' }) // the hub's own failure reply
    await settle()
    assert.deepEqual(got.map((m) => m.type), ['channel:rpc_response'])
    assert.deepEqual(rejects.map((r) => r.reason), ['seal-open-failed', 'seal-open-failed', 'plaintext-on-bound-session'])
    // A sealed body from the controller cannot be opened as if it came from the host (per-direction keys).
    const back = []
    C.receive({ ...wire[2], fromClientId: 'host-c' }, (x) => back.push(x))
    await settle()
    assert.equal(back.length, 0)
    // Ending the session drops the seal; another session's registration is left alone.
    H.unregisterSession('other')
    assert.equal(H.isBound('ctl-c'), true)
    H.unregisterSession('s1')
    assert.equal(H.isBound('ctl-c'), false)
    assert.ok(['relay:frame', 'relay:channel', 'channel:rpc', 'channel:rpc_response', 'channel:event', 'negotiate:info'].every((t) => SEALED_SIGNAL_TYPES.has(t)))
    const sc = fs.readFileSync(new URL('../src/services/signalingClient.ts', import.meta.url), 'utf8')
    assert.match(sc, /return signalSeal\.send\(msg, \(m\) => this\.transmit\(m\)\)/)
    assert.match(sc, /signalSeal\.receive\(msg, \(m\) => this\.deliverIncoming\(m\)\)/)
    assert.match(fs.readFileSync(new URL('../src/services/ipcHubClient.ts', import.meta.url), 'utf8'), /protected override transmit\(/)
    const appSrc = fs.readFileSync(new URL('../src/context/AppContext.tsx', import.meta.url), 'utf8')
    assert.match(appSrc, /registerSignalSeal\(controllerClientId, sessionId, 'host'\)/)
    assert.match(appSrc, /registerSignalSeal\(String\(msg\.fromClientId/)
    assert.equal((appSrc.match(/signalSeal\.unregisterSession\(/g) || []).length, 2)
  }

  console.log('[PASS] 31. Tunnel record layer: AES-GCM records round-trip, Node and WebCrypto interoperate, tamper/replay/gap/reflection refused, per-tunnel and per-direction keys, epoch key step, sealed signaling with replay window, signed tunnel hellos agree on a key')
}

async function testE2eSessionsAndCompat() {
  const { createE2eSessionManager } = await import('../runtime/subsystems/e2eSessions.mjs')
  const pt = await import('../shared/peerTrust.mjs')
  const { stampForwardedMessage } = await import('../shared/hub/envelope.mjs')
  const proto = await import('../shared/protocol.mjs')
  const ctlId = pt.generateDeviceIdentity()
  const hostId = pt.generateDeviceIdentity()
  const evilId = pt.generateDeviceIdentity()
  const mk = (id, { known = [], pins = new Set() } = {}) => {
    const audits = []
    const mgr = createE2eSessionManager({
      identity: () => ({ alg: 'ed25519', publicKeyHex: id.publicKeyHex, privateKeyPem: id.privateKeyPem }),
      keyKnown: (pub) => known.includes(pub),
      pinned: (pub) => pins.has(pub),
      markSeen: (pub) => pins.add(pub),
      audit: (event, detail) => audits.push({ event, ...detail }),
    })
    return { mgr, audits, pins }
  }
  const sdpWith = (fp) => `v=0\r\na=fingerprint:sha-256 ${fp}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`
  const ids = { controllerClientId: 'ctl-c', hostClientId: 'host-c' }
  // The controller signs its e2e block over the request's timestampMs, so the request must carry the very same value
  // (production passes one timestampMs to both); a fresh Date.now() here fails whenever the clock ticks in between.
  const beginTs = new Map()
  const tsFor = (sessionId) => {
    const t = Date.now()
    beginTs.set(sessionId, t)
    return t
  }
  const peerAuthFor = (sessionId, e2e) => ({
    publicKeyHex: ctlId.publicKeyHex,
    timestampMs: beginTs.get(sessionId) ?? Date.now(),
    ...(e2e ? { e2e } : {}),
  })

  // Trusted both ways: verified on both sides, offer/answer bound end to end, renderer keys agree.
  const C = mk(ctlId, { known: [hostId.publicKeyHex] })
  const H = mk(hostId, { known: [ctlId.publicKeyHex] })
  const ts = Date.now()
  const begin = C.mgr.controllerBegin({ sessionId: 's1', ...ids, ts })
  const acc = H.mgr.hostAccept({ sessionId: 's1', ...ids, peerAuth: { ...peerAuthFor('s1', begin.e2e), timestampMs: ts } })
  assert.equal(acc.ok, true)
  assert.equal(acc.level, 'verified')
  // The hub forwards the accept and the offer untouched (it only stamps fromClientId).
  const fwd = stampForwardedMessage({ type: 'session:accept', sessionId: 's1', hostAuth: acc.hostAuth }, { fromClientId: 'host-c' })
  const fin = C.mgr.controllerFinish({ sessionId: 's1', hostAuth: fwd.hostAuth, expectedHostPub: hostId.publicKeyHex })
  assert.equal(fin.ok, true)
  assert.equal(fin.level, 'verified')
  assert.equal(fin.verificationCode, acc.verificationCode)
  // L3 port tunnel: both main processes hold the same session key and know which client it was bound with.
  assert.equal(H.mgr.peerClientId('host', 's1'), 'ctl-c')
  assert.equal(C.mgr.peerClientId('controller', 's1'), 'host-c')
  {
    const tcm = await import('../shared/tunnelCrypto.mjs')
    const pc = tcm.createTunnelCipher(C.mgr.sessionKey('controller', 's1'), 't_c1', 'controller')
    const ph = tcm.createTunnelCipher(H.mgr.sessionKey('host', 's1'), 't_c1', 'host')
    assert.equal(ph.opener.open(pc.sealer.seal(1, Buffer.from('GET /'))).plaintext.toString(), 'GET /')
    assert.equal(pc.opener.open(ph.sealer.seal(1, Buffer.from('200 OK'))).plaintext.toString(), '200 OK')
  }
  const offer = sdpWith('AA:01')
  const answer = sdpWith('BB:02')
  const ob = C.mgr.bindSign({ sessionId: 's1', role: 'controller', kind: 'offer', sdp: offer }).bind
  const fwdOffer = stampForwardedMessage({ type: 'webrtc:offer', sdp: { sdp: offer }, bind: ob }, { fromClientId: 'ctl-c' })
  assert.equal(H.mgr.bindVerify({ sessionId: 's1', role: 'host', kind: 'offer', bind: fwdOffer.bind, sdp: offer }).ok, true)
  const ab = H.mgr.bindSign({ sessionId: 's1', role: 'host', kind: 'answer', sdp: answer, peerSdp: offer }).bind
  assert.equal(C.mgr.bindVerify({ sessionId: 's1', role: 'controller', kind: 'answer', bind: ab, sdp: answer, localSdp: offer }).ok, true)
  // MITM: the hub swaps the answer's fingerprint for its own.
  const ab2 = H.mgr.bindSign({ sessionId: 's1', role: 'host', kind: 'answer', sdp: answer, peerSdp: offer }).bind
  assert.equal(C.mgr.bindVerify({ sessionId: 's1', role: 'controller', kind: 'answer', bind: ab2, sdp: sdpWith('EE:EE'), localSdp: offer }).ok, false)
  assert.ok(C.audits.some((a) => a.event === 'bind_mismatch' && a.reason === 'fingerprint-not-bound'))
  // A bound session refuses an offer with no binding (the hub dropped it).
  assert.equal(H.mgr.bindVerify({ sessionId: 's1', role: 'host', kind: 'offer', bind: null, sdp: offer }).reason, 'missing-binding')
  // DTLS certificate check after connect.
  assert.equal(C.mgr.checkRemoteCertificate({ sessionId: 's1', role: 'controller', remoteFps: ['sha-256 BB:02'] }).ok, true)
  assert.equal(C.mgr.checkRemoteCertificate({ sessionId: 's1', role: 'controller', remoteFps: ['sha-256 EE:EE'] }).ok, false)
  // Both sides derive the same renderer keys; seal keys too.
  const kc = C.mgr.keys({ sessionId: 's1', role: 'controller', purpose: 'tunnel', tunnelId: 't9' })
  const kh = H.mgr.keys({ sessionId: 's1', role: 'host', purpose: 'tunnel', tunnelId: 't9' })
  assert.deepEqual(Buffer.from(kc.c2h.key), Buffer.from(kh.c2h.key))
  assert.deepEqual(Buffer.from(C.mgr.keys({ sessionId: 's1', role: 'controller', purpose: 'seal' }).h2c), Buffer.from(H.mgr.keys({ sessionId: 's1', role: 'host', purpose: 'seal' }).h2c))
  // Trusted peers that proved binding are now pinned.
  assert.equal(C.pins.has(hostId.publicKeyHex), true)
  assert.equal(H.pins.has(ctlId.publicKeyHex), true)
  C.mgr.end({ sessionId: 's1', role: 'controller' })
  assert.equal(C.mgr.status({ sessionId: 's1', role: 'controller' }).bound, false)

  // Downgrade after pinning: the hub strips e2e from the request, or hostAuth from the accept.
  assert.equal(H.mgr.hostAccept({ sessionId: 's2', ...ids, peerAuth: peerAuthFor('s2', null) }).reason, 'e2e-downgrade')
  C.mgr.controllerBegin({ sessionId: 's3', ...ids, ts: tsFor('s3') })
  assert.equal(C.mgr.controllerFinish({ sessionId: 's3', hostAuth: null, expectedHostPub: hostId.publicKeyHex }).reason, 'e2e-downgrade')

  // A hub answering with its own key for a trusted device: refused even though the signature itself is valid.
  const C2 = mk(ctlId, { known: [hostId.publicKeyHex, evilId.publicKeyHex] })
  const E = mk(evilId)
  const b4 = C2.mgr.controllerBegin({ sessionId: 's4', ...ids, ts: tsFor('s4') })
  const evilAcc = E.mgr.hostAccept({ sessionId: 's4', ...ids, peerAuth: peerAuthFor('s4', b4.e2e) })
  assert.equal(C2.mgr.controllerFinish({ sessionId: 's4', hostAuth: evilAcc.hostAuth, expectedHostPub: hostId.publicKeyHex }).reason, 'unexpected-host-key')
  // A host signing with a key that does not match the hostAuth it claims.
  const b5 = C2.mgr.controllerBegin({ sessionId: 's5', ...ids, ts: tsFor('s5') })
  const acc5 = H.mgr.hostAccept({ sessionId: 's5', ...ids, peerAuth: peerAuthFor('s5', b5.e2e) })
  assert.equal(C2.mgr.controllerFinish({ sessionId: 's5', hostAuth: { ...acc5.hostAuth, publicKeyHex: evilId.publicKeyHex } }).reason, 'bad-host-signature')
  // A forged request e2e block (hub swapped the ephemeral key) is refused by the host.
  const b6 = C2.mgr.controllerBegin({ sessionId: 's6', ...ids, ts: tsFor('s6') })
  assert.equal(H.mgr.hostAccept({ sessionId: 's6', ...ids, peerAuth: peerAuthFor('s6', { ...b6.e2e, ephPub: 'ab'.repeat(32) }) }).ok, false)

  // First contact (assist code): bound but only to this session's key; the six digits match on both screens.
  const C3 = mk(ctlId)
  const H3 = mk(hostId)
  const b7 = C3.mgr.controllerBegin({ sessionId: 's7', ...ids, ts: tsFor('s7') })
  const acc7 = H3.mgr.hostAccept({ sessionId: 's7', ...ids, peerAuth: peerAuthFor('s7', b7.e2e) })
  const fin7 = C3.mgr.controllerFinish({ sessionId: 's7', hostAuth: acc7.hostAuth })
  assert.equal(acc7.level, 'session')
  assert.equal(fin7.level, 'session')
  assert.equal(fin7.verificationCode, acc7.verificationCode)
  assert.equal(C3.pins.size, 0)

  // Older peers: allowed and unverified, unless required by settings; nothing bound, offers pass as before.
  const H4 = mk(hostId)
  const legacyHost = H4.mgr.hostAccept({ sessionId: 's8', ...ids, peerAuth: peerAuthFor('s8', null) })
  assert.equal(legacyHost.ok, true)
  assert.equal(legacyHost.legacy, true)
  assert.equal(H4.mgr.bindSign({ sessionId: 's8', role: 'host', kind: 'answer', sdp: answer }).bind, null)
  assert.equal(H4.mgr.bindVerify({ sessionId: 's8', role: 'host', kind: 'offer', bind: null, sdp: offer }).legacy, true)
  assert.equal(H4.mgr.hostAccept({ sessionId: 's9', ...ids, peerAuth: peerAuthFor('s9', null), requireBinding: true }).reason, 'e2e-required')
  const C4 = mk(ctlId)
  C4.mgr.controllerBegin({ sessionId: 's10', ...ids, ts: tsFor('s10') })
  assert.equal(C4.mgr.controllerFinish({ sessionId: 's10', hostAuth: null }).legacy, true)
  assert.equal(C4.mgr.controllerFinish({ sessionId: 's11', hostAuth: null }).legacy, true)
  assert.ok(H4.audits.some((a) => a.event === 'bind_legacy'))

  // Trust records keep the pin across rewrites; markPeerE2eSeen ignores unknown keys.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'er-e2e-'))
  try {
    pt.trustPeer({ publicKeyHex: hostId.publicKeyHex, name: 'h' }, { baseDir: home })
    assert.equal(pt.markPeerE2eSeen(evilId.publicKeyHex, { baseDir: home }), false)
    assert.equal(pt.markPeerE2eSeen(hostId.publicKeyHex, { baseDir: home, nowMs: 42 }), true)
    pt.trustPeer({ publicKeyHex: hostId.publicKeyHex, name: 'renamed' }, { baseDir: home })
    assert.equal(pt.getTrustedPeer(hostId.publicKeyHex, { baseDir: home }).e2eSeenAt, 42)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }

  // Capability flag (UI only) and the wiring the hubs and the renderer depend on.
  const map = proto.buildLocalAbilityMap({ isElectron: true, platform: 'macos' })
  assert.equal(map.abilities.e2e_bind_v1, true)
  assert.equal(proto.negotiateSessionCapabilities(map, map).commonAbilities.e2eBinding, true)
  const srv = fs.readFileSync(new URL('../server/index.mjs', import.meta.url), 'utf8')
  const lan = fs.readFileSync(new URL('../runtime/subsystems/localLanHost.mjs', import.meta.url), 'utf8')
  assert.match(srv, /peerAuth: msg\.peerAuth \|\| null/)
  assert.match(lan, /peerAuth: msg\.peerAuth \|\| null/)
  const app = fs.readFileSync(new URL('../src/context/AppContext.tsx', import.meta.url), 'utf8')
  assert.equal((app.match(/await hostE2eAccept\(/g) || []).length, 4, 'all four host accept paths run the handshake')
  assert.equal((app.match(/hostAuth: hostE2e\.hostAuth/g) || []).length, 4, 'and answer with hostAuth')
  assert.match(app, /hi\.trustedByHost && boundHostPub && boundHostPub ===/)
  assert.match(app, /e2eControllerFinish/)
  assert.equal((app.match(/bind: msg\.bind/g) || []).length, 2)
  assert.equal((app.match(/msg\.sessionId, msg\.bind\)/g) || []).length, 2)
  const rtcSrc = fs.readFileSync(new URL('../src/services/webrtcSession.ts', import.meta.url), 'utf8')
  assert.equal((rtcSrc.match(/\.\.\.\(bind \? \{ bind \} : \{\}\)/g) || []).length, 4, 'every offer and answer carries its binding')
  assert.match(rtcSrc, /bindingAccepted\('host', 'offer'/)
  assert.match(rtcSrc, /bindingAccepted\(\s*'controller',\s*'answer'/)
  // L3 media tunnel: the host seals each frame with the session key; the controller decrypts in order and closes on failure.
  const agentSrc = fs.readFileSync(new URL('../electron/hostAgent.cjs', import.meta.url), 'utf8')
  assert.match(agentSrc, /entry\.tunnelSealer = subs\.tunnelCrypto\.createTunnelCipher\(K, String\(e2eTunnelId\), 'host'\)\.sealer/)
  assert.match(agentSrc, /entry\.tunnelSealer \? entry\.tunnelSealer\.seal\(1, frame\) : frame/)
  assert.match(agentSrc, /if \(!K\) \{[\s\S]{0,160}directMediaWsUrl = ''/, 'an unbound request never falls back to a plaintext tunnel')
  const nmtSrc = fs.readFileSync(new URL('../src/services/nativeMediaTransport.ts', import.meta.url), 'utf8')
  assert.match(nmtSrc, /this\.openChain = this\.openChain\.then/)
  assert.match(nmtSrc, /ws\.close\(4401, 'e2e_record_rejected'\)/)
  assert.equal((app.match(/e2eTunnelId: direct\.mediaTunnelId/g) || []).length, 3)
  // L3 port tunnel: a bound controller asks for encryption; both ends pipe records, never plaintext or JSON for it.
  assert.match(agentSrc, /ws\.send\(cipher \? cipher\.sealer\.seal\(1, buf\) : buf/)
  assert.match(agentSrc, /buf = cipher\.opener\.open\(buf\)\.plaintext/)
  assert.match(agentSrc, /if \(opts\?\.cipher\) \{\s*sock\.destroy\(\)/, 'an encrypted port tunnel never falls back to the JSON path')
  assert.match(agentSrc, /peer !== String\(peerClientId\)/, 'a tunnel key is only lent to the client the session was bound with')
  assert.match(app, /e2eSessionId && \(res\.mode !== 'binary' \|\| Number\(res\.e2e\) !== 1\)/)
  const rpcSrc = fs.readFileSync(new URL('../src/context/hostRpcHandler.ts', import.meta.url), 'utf8')
  assert.match(rpcSrc, /payload\?\.e2eSessionId \? \{ e2eSessionId: String\(payload\.e2eSessionId\)/)

  console.log('[PASS] 32. E2E sessions and compatibility: verified/session/unverified levels, hub-forwarded handshake and bindings, MITM fingerprint swap and dropped bindings refused, pinned peers cannot be downgraded, a trusted device cannot be impersonated by another trusted key, older peers allowed unverified unless required')
}

// Live regressions from the 184↔102 run: the media tunnel restarts (resolution change, "放大") must reopen on the
// authority hub, a capture must wake a sleeping display, and the privacy curtain must not hide system prompts.
function testHostCaptureRegressions() {
  const app = fs.readFileSync(new URL('../src/context/AppContext.tsx', import.meta.url), 'utf8')
  assert.match(app, /function resolveAuthorityTunnelBase\(/)
  assert.match(app, /const sigUrl = resolveAuthorityTunnelBase\(settingsRef\.current\)/)
  const agent = fs.readFileSync(new URL('../electron/hostAgent.cjs', import.meta.url), 'utf8')
  assert.match(agent, /wakeDisplayForCapture\(\) \{/)
  assert.match(agent, /\/usr\/bin\/caffeinate', \['-u'/)
  assert.match(agent, /if \(!audioOnly\) this\.wakeDisplayForCapture\(\)/)
  assert.doesNotMatch(agent, /dbg-media/)
  assert.doesNotMatch(fs.readFileSync(new URL('../shared/signalSeal.mjs', import.meta.url), 'utf8'), /__sealLog/)
  const main = fs.readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8')
  assert.match(main, /function setPrivacyCurtainLevel\(win\)/)
  assert.match(main, /privacySystemPromptVisible\) win\.setAlwaysOnTop\(true, 'floating', 4\)/)
  assert.match(main, /pgrep', \['-x', 'UserNotificationCenter'\]/)
  // A lingering process is not a prompt: the curtain drops only while the agent has a window on screen.
  assert.match(main, /CGWindowListCopyWindowInfo/)
  assert.match(main, /osascript', \['-l', 'JavaScript', '-e', SYSTEM_PROMPT_WINDOWS_JXA\]/)
  // Every curtain level change goes through the helper, so no path pins it above system prompts.
  assert.equal((main.match(/setAlwaysOnTop\(true, 'screen-saver', 1\)/g) || []).length, 1)
  console.log('✓ Host capture regressions (authority tunnel, display wake, curtain under system prompts)')
}

async function main() {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'er-contract-test-'))
  try {
    // EASYREMOTE_CONTRACT_ONLY=8,13 runs just the items that need a real macOS host (the lean macOS CI job).
    const only = (process.env.EASYREMOTE_CONTRACT_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean)
    if (only.length > 0) {
      const selectable = {
        8: () => testTrue4kMediaPipelineContracts(),
        13: () => testSessionLifecycleHardening(tempHome),
      }
      process.env.EASYREMOTE_HOME = tempHome
      for (const id of only) {
        assert.ok(selectable[id], `EASYREMOTE_CONTRACT_ONLY supports ${Object.keys(selectable).join(', ')}; got ${id}`)
        await selectable[id]()
      }
      console.log(`SELECTED CONTRACT TESTS PASSED (${only.join(', ')}); the rest of the suite did not run`)
      return
    }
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
    await testSecondScreenReceiverTrustV2()
    await testSecondScreenBrowserReceiver()
    await testSecondScreenDeviceEndpoint(tempHome)
    await testTvSearchAndInvite()
    await testTvControlMode(tempHome)
    await testBrowserSecondScreenViewOnly()
    await testCredentialsOutOfUrl(tempHome)
    await testHubBehaviorParity(tempHome)
    await testLanSelfPeerOverIpc(tempHome)
    await testLanSessionMemberGone(tempHome)
    await testTrustSchemaV2AndPermissions(tempHome)
    await testAccountDeviceCertificates(tempHome)
    await testPeerVisibilityScoping(tempHome)
    await testSignalingClientCredentialScope()
    await testNasControl(tempHome)
    await testNasFiles(tempHome)
    await testE2eHandshakeAndBinding()
    await testReceiverHandshake()
    await testTunnelRecordLayer()
    await testE2eSessionsAndCompat()
    testHostCaptureRegressions()
    await testKeyTapExpansion()
    testChromeFrameAckAction()
    await testPluginDriversAlwaysReply()
    console.log('ALL CONTRACT & REGRESSION TESTS PASSED!')
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
}

// A driver that throws while handling a request must still answer it; otherwise the host only sees a 10–15s
// timeout. Seen on Windows: ~/.ssh/config readable only by Administrators made every SSH plugin call time out.
async function testPluginDriversAlwaysReply() {
  const pluginsDir = path.join(ROOT, 'plugins')
  for (const dir of fs.readdirSync(pluginsDir)) {
    const driver = path.join(pluginsDir, dir, 'driver.mjs')
    if (!fs.existsSync(driver)) continue
    assert.match(fs.readFileSync(driver, 'utf8'), /catch \(err\) \{[\s\S]{0,300}sendError\(req\.id/, `${dir} answers a request that threw`)
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-ssh-home-'))
  try {
    fs.mkdirSync(path.join(home, '.ssh', 'config'), { recursive: true }) // unreadable as a file, like an EPERM config
    const child = spawn(process.execPath, [path.join(pluginsDir, 'polaris-ssh-machine', 'driver.mjs')], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ssh driver did not reply')), 3000)
      let buf = ''
      child.stdout.on('data', (d) => {
        buf += d
        const nl = buf.indexOf('\n')
        if (nl >= 0) {
          clearTimeout(timer)
          resolve(JSON.parse(buf.slice(0, nl)))
        }
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'plugin.health', params: {} })}\n`)
    })
    child.kill()
    assert.equal(reply.id, 7)
    assert.equal(reply.result?.ok, true, 'an unreadable ~/.ssh/config is skipped, not fatal')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  console.log('[PASS] plugin drivers answer every request, and the SSH driver survives an unreadable ~/.ssh/config')
}

// The remote Chrome screencast holds each CDP frame ACK until the controller confirms it. The controller must send
// the action the hosts dispatch on, or the ACK window fills after two frames and the picture freezes.
function testChromeFrameAckAction() {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
  const ack = RPC_ACTIONS.CHROME_ACK_FRAME
  assert.equal(ack, 'chrome:ack_frame')
  const sent = [...read('src/components/tools/ChromeWorkspace.tsx').matchAll(/rpc\('(chrome:[a-z_]*ack[a-z_]*)'/g)].map((m) => m[1])
  assert.deepEqual(sent, [ack], 'controller acks frames with RPC_ACTIONS.CHROME_ACK_FRAME')
  assert.match(read('src/context/hostRpcHandler.ts'), /case RPC_ACTIONS\.CHROME_ACK_FRAME:\s*case 'chrome:frame_ack':/, 'Electron host also accepts the name older controllers send')
  const headless = read('runtime/hostServer.mjs')
  assert.match(headless, /case 'chrome:ack_frame':\s*case 'chrome:frame_ack':[^\n]*\s*res = chrome\.ackFrame\(/, 'headless host acks frames too')
  for (const rel of ['src/App.tsx', 'src/components/tools/RemoteChromeModal.tsx']) {
    assert.match(read(rel), /case 'chrome:ack_frame':\s*case 'chrome:frame_ack':\s*return/, `${rel} handles the ack locally`)
  }
  console.log('[PASS] remote Chrome frame ACK uses the action hosts dispatch on')
}

// Every input backend (Windows helper, macOS addon) only knows key_event; the controller's key_tap (Space to
// wake, Enter after the unlock password) must reach them as a down/up pair instead of being dropped.
async function testKeyTapExpansion() {
  const require = createRequire(import.meta.url)
  const { HostAgent } = require('../electron/hostAgent.cjs')
  const sent = []
  const fake = {
    sendHelperCommand(cmd) {
      if (cmd.type === 'key_tap') return HostAgent.prototype.sendHelperCommand.call(fake, cmd)
      sent.push(cmd)
      return Promise.resolve({ ok: true, trusted: true })
    },
  }
  const res = await fake.sendHelperCommand({ type: 'key_tap', code: 'Enter' })
  assert.equal(res.ok, true)
  assert.deepEqual(
    sent.map((c) => [c.type, c.action, c.code, c.key]),
    [
      ['key_event', 'down', 'Enter', 'Enter'],
      ['key_event', 'up', 'Enter', 'Enter'],
    ]
  )
  sent.length = 0
  await fake.sendHelperCommand({ type: 'key_tap', code: 'Space' })
  assert.equal(sent[0].key, ' ')
  console.log('[PASS] key_tap expands into a key_event down/up pair for every input backend')
}

main().catch((err) => {
  console.error('CONTRACT SUITE FAILED:', err)
  process.exit(1)
})
