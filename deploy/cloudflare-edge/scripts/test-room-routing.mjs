// Run against workerd's SQLite-backed Durable Objects, with no remote bindings.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const src = fileURLToPath(new URL('../src/', import.meta.url))
const community = new URL('../src/index.ts', import.meta.url)
const commercial = new URL('../../../private/commercial/cloudflare-edge-index.ts', import.meta.url)

function until(socket, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + type)), 4000)
    function onMessage(ev) {
      const msg = JSON.parse(ev.data)
      if (msg.type !== type) return
      socket.removeEventListener('message', onMessage)
      clearTimeout(timer)
      resolve(msg)
    }
    socket.addEventListener('message', onMessage)
  })
}

async function exercise(source, selector = 'hub') {
  const result = await build({ stdin: { contents: source, loader: 'ts', resolveDir: src }, bundle: true,
    write: false, format: 'esm', platform: 'neutral', external: ['cloudflare:workers'] })
  const secret = randomUUID()
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'edge', modules: true, script: result.outputFiles[0].text, compatibilityDate: '2026-01-01',
    bindings: { EASYREMOTE_AUTH_TOKEN: secret }, durableObjects: { SIGNAL_HUB: { className: 'EasyRemoteSignalHub', useSQLite: true } } }] }))
  const headers = { Authorization: 'Bearer ' + secret }
  const request = (path, init) => mf.dispatchFetch('https://room.example' + path, init)
  const open = async (path, auth = {}) => {
    const res = await request(path, { headers: { Upgrade: 'websocket', ...auth } })
    assert.equal(res.status, 101)
    res.webSocket.accept()
    return res.webSocket
  }
  try {
    const host = await open('/?' + selector + '=studio-room', headers)
    const registered = until(host, 'registered')
    host.send(JSON.stringify({ type: 'register', clientId: 'desktop' }))
    await registered
    const session = async room => {
      const res = await request('/api/v1/second-screen/session?' + selector + '=' + room, {
        method: 'POST', headers, body: JSON.stringify({ hostClientId: 'desktop' }),
      })
      assert.equal(res.status, 200)
      return (await res.json()).session.token
    }
    const token = await session('studio-room')
    const path = '/second-screen-ws?ssToken=' + encodeURIComponent(token)
    assert.equal((await request(path + '&' + selector + '=other-room', { headers: { Upgrade: 'websocket' } })).status, 403)
    const join = async (ws, token) => {
      const response = until(ws, 'second_screen:joined')
      ws.send(JSON.stringify({ type: 'second_screen:join', token }))
      return response
    }
    const receiver = await open(path + '&' + selector + '=studio-room')
    assert.equal((await join(receiver, token)).ok, true)
    const first = until(receiver, 'second_screen:frame')
    const jpeg = await readFile(new URL('../../../tests/fixtures/second-screen-gray.jpg', import.meta.url))
    const frame = { type: 'second_screen:frame', token, packetType: 3, codecId: 3,
      timestampMs: Date.now(), dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64') }
    host.send(JSON.stringify(frame))
    assert.deepEqual(await first, frame)
    const other = await session('other-room')
    const offline = await open('/second-screen-ws?' + selector + '=other-room&ssToken=' + other)
    assert.equal((await join(offline, other)).error, 'HOST_OFFLINE')
    for (const ws of [offline, receiver, host]) ws.close()
  } finally {
    await mf.dispose()
  }
}

const communitySource = await readFile(community, 'utf8')
await exercise(communitySource)
await exercise(communitySource, 'workspaceId')
// The commercial worker lives under private/, which scripts/sync-public-repo.mjs omits from the public repo.
if (!fs.existsSync(path.join(ROOT, 'private'))) {
  console.log('[SKIP] Edge room routing (private/commercial/cloudflare-edge-index.ts): private/ is not present (open-source snapshot)')
} else {
  await exercise(await readFile(commercial, 'utf8'))
}
console.log('[PASS] named Durable Objects deliver a frame only in the registered host room')
