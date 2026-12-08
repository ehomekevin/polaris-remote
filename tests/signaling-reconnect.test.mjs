// SignalingClient reconnect policy: backoff only resets once a hub accepts us, and a 4001 refusal backs off
// slowly instead of hammering the hub every 500 ms (the 12-05 "重连中" storm: ~5500 refusals an hour).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

async function loadTsModule(relPath) {
  const ts = require('typescript')
  const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  const resolvedText = outputText.replace(/['"]\.\.\/\.\.\/shared\/([A-Za-z0-9_-]+\.mjs)['"]/g, (_m, file) =>
    JSON.stringify(pathToFileURL(path.join(ROOT, 'shared', file)).href)
  )
  return import(`data:text/javascript;base64,${Buffer.from(resolvedText).toString('base64')}`)
}

const mod = await loadTsModule('src/services/signalingClient.ts')
const {
  SignalingClient,
  classifySignalingClose,
  computeReconnectDelayMs,
  isHubAcceptanceMessage,
  RECONNECT_BACKOFF_STEPS_MS,
  AUTH_REJECTED_BACKOFF_STEPS_MS,
} = mod

function testPureFunctions() {
  // Ordinary drops: exponential steps, ±20% jitter, capped at 15 s.
  assert.deepEqual(RECONNECT_BACKOFF_STEPS_MS, [500, 1000, 2000, 4000, 8000, 15000])
  assert.equal(computeReconnectDelayMs(0, { random: 0.5 }), 500)
  assert.equal(computeReconnectDelayMs(3, { random: 0.5 }), 4000)
  assert.equal(computeReconnectDelayMs(99, { random: 0.5 }), 15000)
  assert.equal(computeReconnectDelayMs(0, { random: 0 }), 400)
  assert.equal(computeReconnectDelayMs(99, { random: 0.999 }), 15000, 'jitter never exceeds the cap')
  assert.equal(computeReconnectDelayMs(-5, { random: 0.5 }), 500)
  // Refused credentials: slow steps up to 60 s.
  assert.equal(AUTH_REJECTED_BACKOFF_STEPS_MS.at(-1), 60000)
  assert.equal(computeReconnectDelayMs(0, { authRejected: true, random: 0.5 }), 15000)
  assert.equal(computeReconnectDelayMs(99, { authRejected: true, random: 0.5 }), 60000)
  assert.equal(computeReconnectDelayMs(99, { authRejected: true, random: 0.999 }), 60000)
  for (let i = 0; i < 10; i++) {
    assert.ok(computeReconnectDelayMs(i, { authRejected: true }) >= 12000, 'auth backoff never fast')
  }

  // Close classification.
  assert.equal(classifySignalingClose({ code: 1006, usedCredentials: true, legacyQueryAuth: false }), 'reconnect')
  assert.equal(classifySignalingClose({ code: undefined, usedCredentials: false, legacyQueryAuth: false }), 'reconnect')
  assert.equal(classifySignalingClose({ code: 4001, usedCredentials: true, legacyQueryAuth: false }), 'legacy-query-retry')
  assert.equal(classifySignalingClose({ code: 4001, usedCredentials: true, legacyQueryAuth: true }), 'auth-rejected')
  assert.equal(classifySignalingClose({ code: 4001, usedCredentials: false, legacyQueryAuth: false }), 'auth-rejected')

  assert.equal(isHubAcceptanceMessage('welcome'), true)
  assert.equal(isHubAcceptanceMessage('registered'), true)
  assert.equal(isHubAcceptanceMessage('pong'), false)
  assert.equal(isHubAcceptanceMessage(undefined), false)
  console.log('[PASS] 1. backoff steps, 4001 classification, acceptance messages')
}

/** Drives a SignalingClient against fake WebSocket / timers to observe the reconnect delays it picks. */
function withFakeRuntime(fn) {
  const created = []
  const timers = []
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
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    message(msg) {
      this.onmessage?.({ data: JSON.stringify(msg) })
    }
    closeWith(code) {
      this.readyState = 3
      this.onclose?.({ code })
    }
  }
  const saved = {
    window: globalThis.window,
    hadWindow: 'window' in globalThis,
    WebSocket: globalThis.WebSocket,
    random: Math.random,
    warn: console.warn,
  }
  const fakeWindow = {
    setTimeout(cb, ms) {
      const t = { cb, ms, cleared: false, id: timers.length + 1 }
      timers.push(t)
      return t.id
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id)
      if (t) t.cleared = true
    },
    setInterval: () => 0,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.window = fakeWindow
  globalThis.WebSocket = FakeWebSocket
  Math.random = () => 0.5
  console.warn = () => {}
  /** Fires the client's pending reconnect timer; returns its delay. */
  const fireReconnect = (client) => {
    const t = timers.find((x) => x.id === client.reconnectTimer && !x.cleared && !x.fired)
    assert.ok(t, 'a reconnect is scheduled')
    t.fired = true
    t.cb()
    return t.ms
  }
  try {
    fn({ created, fireReconnect })
  } finally {
    if (saved.hadWindow) globalThis.window = saved.window
    else delete globalThis.window
    globalThis.WebSocket = saved.WebSocket
    Math.random = saved.random
    console.warn = saved.warn
  }
}

function testCredentialLessStormIsSlowed() {
  withFakeRuntime(({ created, fireReconnect }) => {
    const client = new SignalingClient('wss://hub.example.com/ws')
    const rejections = []
    client.onAuthRejected((r) => rejections.push(r))
    client.connect()
    // Hub upgrades (onopen) and then refuses: the old code reset the backoff in onopen and retried every 500 ms.
    const delays = []
    for (let i = 0; i < 5; i++) {
      const ws = created.at(-1)
      assert.deepEqual(ws.protocols, [], 'no credentials to send')
      ws.open()
      ws.closeWith(4001)
      delays.push(fireReconnect(client))
    }
    assert.deepEqual(delays, [15000, 30000, 60000, 60000, 60000])
    assert.equal(client.authRejected, 'missing_credentials')
    assert.deepEqual(rejections, ['missing_credentials'], 'listeners hear the rejection once')

    // A login (new credentials) clears the state and reconnects at once with header auth.
    const before = created.length
    client.setUrl('wss://hub.example.com/ws', '', 'acct-tok')
    assert.equal(client.authRejected, null)
    assert.equal(created.length, before + 1)
    assert.ok(created.at(-1).protocols.length > 0, 'credentials go in the subprotocol header')
    assert.deepEqual(rejections, ['missing_credentials', null])
    client.dispose()
  })
  console.log('[PASS] 2. credential-less 4001 backs off 15s → 60s and reports missing_credentials; a login clears it')
}

function testBackoffResetsOnlyAfterAcceptance() {
  withFakeRuntime(({ created, fireReconnect }) => {
    const client = new SignalingClient('ws://10.0.0.5:9446')
    client.connect()
    // Drops right after the upgrade keep climbing, onopen alone does not reset.
    const delays = []
    for (let i = 0; i < 4; i++) {
      created.at(-1).open()
      created.at(-1).closeWith(1006)
      delays.push(fireReconnect(client))
    }
    assert.deepEqual(delays, [500, 1000, 2000, 4000])
    // welcome proves acceptance: the next drop starts over at 500 ms.
    const ws = created.at(-1)
    ws.open()
    ws.message({ type: 'welcome', lanIps: [] })
    ws.closeWith(1006)
    assert.equal(fireReconnect(client), 500)
    // 'registered' counts too.
    created.at(-1).open()
    created.at(-1).closeWith(1006)
    assert.equal(fireReconnect(client), 1000)
    created.at(-1).open()
    created.at(-1).message({ type: 'registered', peer: {} })
    created.at(-1).closeWith(1006)
    assert.equal(fireReconnect(client), 500)
    assert.equal(client.authRejected, null, 'a LAN hub that never refuses is never flagged')
    client.dispose()
  })
  console.log('[PASS] 3. backoff resets on welcome/registered, not on onopen; LAN hub unaffected')
}

function testHeaderAuthFallbackThenSlow() {
  withFakeRuntime(({ created, fireReconnect }) => {
    const client = new SignalingClient('wss://old-hub.example.com/ws', 'hub-tok', 'acct-tok')
    client.connect()
    const first = created.at(-1)
    assert.ok(first.protocols.length > 0)
    first.open()
    first.closeWith(4001)
    // One quick retry with the legacy URL-query form.
    assert.equal(fireReconnect(client), 500)
    const legacy = created.at(-1)
    assert.deepEqual(legacy.protocols, [])
    assert.equal(new URL(legacy.url).searchParams.get('accountToken'), 'acct-tok')
    assert.equal(client.authRejected, null)
    // Refused again: the credentials are bad, back off slowly.
    legacy.open()
    legacy.closeWith(4001)
    assert.equal(client.authRejected, 'invalid_credentials')
    assert.equal(fireReconnect(client), 15000)
    // A hub that later accepts clears the flag.
    created.at(-1).open()
    created.at(-1).message({ type: 'welcome' })
    assert.equal(client.authRejected, null)
    client.dispose()
  })
  console.log('[PASS] 4. header-auth 4001 retries once via query, then invalid_credentials with slow backoff')
}

testPureFunctions()
testCredentialLessStormIsSlowed()
testBackoffResetsOnlyAfterAcceptance()
testHeaderAuthFallbackThenSlow()
console.log('signaling-reconnect: all passed')
