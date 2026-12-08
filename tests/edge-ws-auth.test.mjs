/**
 * P0 on the Cloudflare edge relays: the hub token is accepted from the Sec-WebSocket-Protocol entries browsers send
 * (shared/wsAuth.mjs) and from `Authorization: Bearer`, never from the URL query; the 101 response selects only the
 * plain protocol. Both edges (community and the commercial template) are bundled with a
 * stub for `cloudflare:workers` and exercised directly.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { secondScreenRoute, withSecondScreenRoute } from '../shared/secondScreenRoute.mjs'
import { build } from 'esbuild'
import { WS_AUTH_PROTOCOL, buildWsAuthProtocols } from '../shared/wsAuth.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EDGES = [
  { name: 'community', src: 'deploy/cloudflare-edge/src/index.ts' },
  // The commercial template is deployed from deploy/cloudflare-edge/src (its imports are relative to it).
  { name: 'commercial', src: 'private/commercial/cloudflare-edge-index.ts', copyInto: 'deploy/cloudflare-edge/src' },
]

const stubPlugin = {
  name: 'cloudflare-workers-stub',
  setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf-stub', namespace: 'cf-stub' }))
    b.onLoad({ filter: /.*/, namespace: 'cf-stub' }, () => ({
      contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }',
      loader: 'js',
    }))
  },
}

async function loadEdge(edge, outDir) {
  let entry = path.join(ROOT, edge.src)
  let tmpCopy = ''
  if (edge.copyInto) {
    tmpCopy = path.join(ROOT, edge.copyInto, `.edge-auth-test-${process.pid}.ts`)
    fs.copyFileSync(entry, tmpCopy)
    entry = tmpCopy
  }
  const outfile = path.join(outDir, `${edge.name}.mjs`)
  try {
    await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'neutral', outfile, plugins: [stubPlugin], logLevel: 'error' })
  } finally {
    if (tmpCopy) fs.rmSync(tmpCopy, { force: true })
  }
  return import(pathToFileURL(outfile).href)
}

function makeHub(mod, env) {
  const sockets = new Map()
  const ctx = {
    blockConcurrencyWhile() {},
    storage: { sql: { exec: () => ({ toArray: () => [], one: () => null }) } },
    getWebSockets: (tag) => [...sockets].filter(([, tags]) => !tag || tags.includes(tag)).map(([socket]) => socket),
    acceptWebSocket(socket, tags) { sockets.set(socket, tags) },
  }
  return new mod.EasyRemoteSignalHub(ctx, env)
}

const req = (url, headers = {}) => new Request(url, { headers })

async function checkRoutes(mod, secret) {
  const rooms = new Map()
  const env = { SIGNAL_HUB: { getByName(name) {
    if (!rooms.has(name)) rooms.set(name, makeHub(mod, { EASYREMOTE_AUTH_TOKEN: secret }))
    return rooms.get(name)
  } } }
  const source = 'wss://edge.example/ws?hub=display-room&workspaceId=lab&token=discard'
  const route = secondScreenRoute(source)
  assert.equal(route, 'hub=display-room&workspaceId=lab')
  const hub = env.SIGNAL_HUB.getByName('display-room')
  const fetchRoute = (path, init) => mod.default.fetch(new Request(new URL(path, 'https://edge.example'), init), env)
  const upgrade = (path, auth = {}) => fetchRoute(path, { headers: { Upgrade: 'websocket', ...auth } })
  const headers = { Authorization: `Bearer ${secret}` }
  const created = await fetchRoute(withSecondScreenRoute('/api/v1/second-screen/session', route), { method: 'POST', headers, body: JSON.stringify({ hostClientId: 'display' }) })
  const { session } = await created.json()
  assert.ok(session.token)
  const RealResponse = globalThis.Response
  const oldPair = globalThis.WebSocketPair
  const accepted = []
  class Socket {
    sent = []
    serializeAttachment(value) { this.state = structuredClone(value) }
    deserializeAttachment() { return this.state }
    send(value) { this.sent.push(JSON.parse(value)) }
  }
  globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = new Socket(); accepted.push(this[1]) } }
  globalThis.Response = class extends RealResponse {
    constructor(body, init) {
      if (init?.status === 101) return { status: 101 }
      super(body, init)
    }
  }
  try {
    for (const path of ['/', '/api/v1/tunnel-ws?tunnelId=demo&role=host']) {
      assert.equal((await upgrade(path)).status, 401)
      assert.equal((await upgrade(path, headers)).status, 101)
    }
    assert.equal((await upgrade(source, headers)).status, 101)
    const host = accepted.at(-1)
    const send = (socket, msg) => hub.webSocketMessage(socket, JSON.stringify(msg))
    await send(host, { type: 'register', clientId: 'display' })
    assert.equal(host.deserializeAttachment().clientId, 'display')
    assert.equal((await upgrade('/second-screen-ws?ssToken=unknown', headers)).status, 403)
    assert.equal((await upgrade('/second-screen-ws?ssToken=' + session.token)).status, 403)
    const page = new URL(withSecondScreenRoute('/second-screen?token=' + session.token, route), source)
    page.protocol = 'https:'
    const html = await (await fetchRoute(page)).text()
    const makeSocket = vm.runInNewContext('(' + html.match(/function receiverSocketUrl\([\s\S]*?\n    }/)[0] + ')', { URLSearchParams })
    const socketUrl = makeSocket(page, page.searchParams.get('token'))
    const query = new URL(socketUrl).searchParams
    assert.deepEqual([...query.keys()].sort(), ['hub', 'ssToken', 'workspaceId'])
    assert.equal(query.get('workspaceId'), 'lab')
    assert.equal(query.get('hub'), 'display-room')
    assert.equal((await upgrade(socketUrl)).status, 101)
    const receiver = accepted.at(-1)
    await send(receiver, { type: 'register', clientId: 'replacement' })
    assert.equal(receiver.state.role, 'second_screen')
    assert.equal(receiver.state.clientId, undefined)
    await send(receiver, { type: 'second_screen:join', token: 'another' })
    assert.ok(!receiver.state.receiverId)
    await send(receiver, { type: 'second_screen:join', token: session.token })
    assert.equal(receiver.sent.at(-1).ok, true)
    const count = host.sent.length
    const rxCount = receiver.sent.length
    // After joining, a second-screen socket still cannot switch into a normal peer or relay targeted messages.
    await send(receiver, { type: 'register', clientId: 'replacement-after-join' })
    await send(receiver, { type: 'register', clientId: 'replacement-with-token', token: session.token })
    await send(receiver, { type: 'update_peer', name: 'hijacked', token: session.token })
    await send(receiver, { type: 'session:request', sessionId: 's_bad', targetClientId: 'display', token: session.token })
    await send(receiver, { type: 'session:request', sessionId: 's_bad2', targetClientId: 'display' })
    assert.equal(receiver.state.role, 'second_screen')
    assert.equal(receiver.state.clientId, undefined)
    for (const type of ['channel:rpc', 'webrtc:offer', 'second_screen:input', 'second_screen:frame']) {
      await send(receiver, { type, token: session.token, toClientId: 'display' })
      await send(receiver, { type, toClientId: 'display' })
    }
    assert.equal(host.sent.length, count)
    assert.equal(receiver.sent.length, rxCount)
    await send(receiver, { type: 'second_screen:rtc', signal: { kind: 'request' }, token: session.token })
    assert.equal(host.sent.at(-1).receiverId, receiver.state.receiverId)
    await send(host, { type: 'second_screen:frame', token: session.token, frame: 'sample' })
    assert.equal(receiver.sent.at(-1).frame, 'sample')
    const absent = await fetchRoute(withSecondScreenRoute('/api/v1/second-screen/session', route), {
      method: 'POST', headers, body: JSON.stringify({ hostClientId: 'missing' }),
    })
    const missing = (await absent.json()).session.token
    assert.equal((await upgrade(makeSocket(page, missing))).status, 101)
    await send(accepted.at(-1), { type: 'second_screen:join', token: missing })
    assert.equal(accepted.at(-1).sent.at(-1).ok, false)
    assert.equal(accepted.at(-1).state.receiverId, undefined)
    await fetchRoute(withSecondScreenRoute('/api/v1/second-screen/session?token=' + session.token, route), { method: 'DELETE', headers })
    assert.equal((await upgrade('/second-screen-ws?ssToken=' + session.token)).status, 403)
    assert.equal((await upgrade(socketUrl)).status, 403)
    const before = receiver.sent.length
    await send(host, { type: 'second_screen:frame', token: session.token, frame: 'expired' })
    assert.equal(receiver.sent.length, before)
  } finally {
    globalThis.Response = RealResponse
    if (oldPair) globalThis.WebSocketPair = oldPair
    else delete globalThis.WebSocketPair
  }
}

const controller = fs.readFileSync(path.join(ROOT, 'src/context/useSecondScreenController.ts'), 'utf8')
assert.match(controller, /secondScreenRoute\(signalingRef\.current\?\.getUrl\(\)\)/)
assert.match(controller, /createSecondScreenSession\([^\n]+sessionBody, route\)/)
assert.match(controller, /lanUrl = withSecondScreenRoute\([^\n]+route\)/)
const api = fs.readFileSync(path.join(ROOT, 'src/services/apiClient.ts'), 'utf8')
assert.match(api, /withSecondScreenRoute\(API_PATHS\.SECOND_SCREEN_SESSION, route\)/)

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ws-auth-'))
try {
  // The commercial worker lives under private/, which scripts/sync-public-repo.mjs omits from the public repo.
  let ran = 0
  for (const edge of EDGES) {
    if (edge.src.startsWith('private/') && !fs.existsSync(path.join(ROOT, 'private'))) {
      console.log(`[SKIP] Edge WS auth (${edge.src}): private/ is not present (open-source snapshot)`)
      continue
    }
    const mod = await loadEdge(edge, outDir)
    const token = 'edge-hub-secret'
    await checkRoutes(mod, token)
    const hub = makeHub(mod, { EASYREMOTE_AUTH_TOKEN: token })
    const base = 'https://edge.example.com/'

    // Subprotocol (browser) and Bearer (Node) credentials are accepted; wrong or missing ones are not.
    const protocols = buildWsAuthProtocols({ hubToken: token, accountToken: 'acc' }).join(', ')
    assert.equal(hub.checkAuth(req(base, { 'Sec-WebSocket-Protocol': protocols })), true, `${edge.name}: subprotocol`)
    assert.equal(hub.checkAuth(req(base, { Authorization: `Bearer ${token}` })), true, `${edge.name}: bearer`)
    const wrong = buildWsAuthProtocols({ hubToken: 'nope' }).join(', ')
    assert.equal(hub.checkAuth(req(base, { 'Sec-WebSocket-Protocol': wrong })), false, `${edge.name}: wrong subprotocol`)
    assert.equal(hub.checkAuth(req(base, { 'Sec-WebSocket-Protocol': WS_AUTH_PROTOCOL })), false, `${edge.name}: bare protocol`)
    assert.equal(hub.checkAuth(req(base)), false, `${edge.name}: none`)

    // Never from the URL (P8: old clients are retired).
    assert.equal(hub.checkAuth(req(`${base}?token=${token}`)), false, `${edge.name}: query token refused`)
    assert.equal(hub.checkAuth(req(`${base}?accountToken=${token}`)), false, `${edge.name}: query account token refused`)

    // No hub token configured: open, as before.
    assert.equal(makeHub(mod, {}).checkAuth(req(base)), true, `${edge.name}: open edge`)

    // 101 response: echoes only the plain protocol, and only when the client offered it. Node's Response refuses
    // status 101, so capture the init instead.
    const RealResponse = globalThis.Response
    const seen = []
    globalThis.Response = class {
      constructor(body, init) {
        seen.push(init)
      }
    }
    try {
      hub.upgradeResponse(req(base, { 'Sec-WebSocket-Protocol': protocols }), {})
      hub.upgradeResponse(req(base, { Authorization: `Bearer ${token}` }), {})
    } finally {
      globalThis.Response = RealResponse
    }
    assert.equal(seen[0].status, 101)
    assert.deepEqual(seen[0].headers, { 'Sec-WebSocket-Protocol': WS_AUTH_PROTOCOL }, `${edge.name}: selects polaris.v1 only`)
    assert.equal(seen[1].headers, undefined, `${edge.name}: no protocol header when none offered`)

    // Every WebSocket upgrade goes through upgradeResponse.
    const src = fs.readFileSync(path.join(ROOT, edge.src), 'utf8')
    assert.equal(/status:\s*101,\s*webSocket:\s*client\s*\}/.test(src), false, `${edge.name}: no bare 101 response left`)
    ran += 1
  }
  const expectedRan = fs.existsSync(path.join(ROOT, 'private')) ? EDGES.length : 1
  assert.equal(ran, expectedRan, 'expected edge relays were checked')
  console.log('[PASS] edge relays accept subprotocol / bearer hub tokens only, never a URL-query token')
} finally {
  fs.rmSync(outDir, { recursive: true, force: true })
}
