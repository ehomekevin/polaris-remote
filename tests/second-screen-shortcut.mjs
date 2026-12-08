import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'
import { build } from 'vite'
import { configureReceiverHtml } from '../scripts/second-screen-receiver-build.mjs'

const html = fs.readFileSync(new URL('../server/secondScreenClient.html', import.meta.url), 'utf8')
const embedded = fs.readFileSync(new URL('../deploy/cloudflare-edge/src/secondScreenHtml.ts', import.meta.url), 'utf8')
const embeddedPage = JSON.parse(embedded.match(/^export const SECOND_SCREEN_HTML: string = (.*)$/m)[1])
assert.equal(configureReceiverHtml(embeddedPage), configureReceiverHtml(html), 'Worker embeds the same receiver implementation')

async function launch({ flag, service, query = '', saved = '', p7 = true }) {
  const page = configureReceiverHtml(html, flag)
  const script = page.match(/<script>([\s\S]+?)<\/script>/)[1]
  const location = new URL('/second-screen' + query, 'https://receiver.example.invalid')
  const sockets = []
  const messages = []
  const health = []
  const timers = []
  const elements = new Map()
  const noop = () => {}
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, classList: { toggle: noop }, addEventListener: noop, setAttribute: noop, getContext: noop })
      return elements.get(id)
    },
    documentElement: {}, querySelectorAll: () => [], addEventListener: noop,
  }
  class WebSocket {
    constructor(url) { sockets.push({ url, secure: false, socket: this }) }
    send(data) { messages.push(JSON.parse(data)) }
  }
  const navigator = { userAgent: 'iPhone', standalone: true }
  const screen = { width: 400, height: 800 }
  const window = {
    innerWidth: 400, innerHeight: 800, navigator, screen, addEventListener: noop,
    PolarisReceiverTrust: { available: () => p7, openSecureSocket(url) { const socket = {}; sockets.push({ url, secure: true, socket }); return socket } },
  }
  await vm.runInNewContext(script, {
    location, window, document, navigator, screen, URLSearchParams, WebSocket, AbortController,
    localStorage: { getItem: key => key.startsWith('er_ss_token:') ? saved : null },
    fetch: async url => {
      health.push(url)
      if (!service) throw new Error('offline')
      return Response.json({ service })
    },
    setTimeout: (fn, ms) => timers.push(ms), clearTimeout: noop, setInterval: noop,
  })
  for (const { socket } of sockets) socket.onopen()
  return { sockets, messages, health, timers, hint: document.getElementById('waitMsg').textContent }
}

// Run the real Vite config on a disposable packaging tree, including the existing Worker asset generator.
export async function verifyReceiverBuild() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'second-screen-build-')))
  const project = fileURLToPath(new URL('..', import.meta.url))
  const page = 'server/secondScreenClient.html'
  const worker = 'deploy/cloudflare-edge/src/secondScreenHtml.ts'
  const key = 'VITE_CLOUD_SECOND_SCREEN'
  const previous = process.env[key]
  const sync = 'deploy/cloudflare-edge/scripts/sync-second-screen.mjs'
  const buildRoot = () => build({ root, envDir: false, logLevel: 'silent', configFile: path.join(project, 'vite.config.ts') })
  const assertAssets = (nodeFlag, edgeFlag) => {
    assert.equal(fs.readFileSync(path.join(root, page), 'utf8'), configureReceiverHtml(html, nodeFlag), 'Node receiver flag')
    const module = fs.readFileSync(path.join(root, worker), 'utf8')
    assert.ok(module.includes('SECOND_SCREEN_HTML: string = ' + JSON.stringify(configureReceiverHtml(html, edgeFlag))), 'Worker receiver flag')
  }
  const prepareEdge = () => execSync('npm run predeploy', { cwd: path.join(root, 'deploy/cloudflare-edge'), stdio: 'pipe' })
  try {
    fs.writeFileSync(path.join(root, 'index.html'), '<title>Receiver packaging test</title>')
    for (const file of [page, worker, 'server/secondScreenTrust.js', 'server/secondScreenSubtleFallback.js', 'deploy/cloudflare-edge/package.json', 'scripts/second-screen-receiver-build.mjs', sync]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.copyFileSync(path.join(project, file), path.join(root, file))
    }
    process.env[key] = 'true'
    await buildRoot()
    assertAssets('true', 'true')

    // Fail after Node switches off, leaving the previous enabled Worker on disk.
    delete process.env[key]
    const script = path.join(root, sync)
    fs.renameSync(script, script + '.disabled')
    await assert.rejects(buildRoot, /Command failed/)
    assertAssets(undefined, 'true')
    fs.writeFileSync(script, '// Simulate a generator that exits successfully without updating the Worker.')
    await assert.rejects(buildRoot, /Worker receiver does not match/)
    fs.renameSync(script + '.disabled', script)
    await buildRoot()
    assertAssets(undefined, undefined)

    // Independent Worker packaging must honor its own opt-in in either direction.
    process.env[key] = 'true'
    prepareEdge()
    assertAssets(undefined, 'true')
    await buildRoot()
    delete process.env[key]
    prepareEdge()
    assertAssets('true', undefined)
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
}

export async function verifyReceiverShortcut() {
  for (const opts of [
    { service: 'easyremote-edge-relay', query: '?token=old' },
    { service: 'easyremote-signaling', saved: 'old', p7: false },
    { service: 'easyremote-edge-relay' },
    { service: null },
  ]) {
    const r = await launch(opts)
    assert.deepEqual(r.health, ['/health'])
    assert.equal(r.sockets.length, 0)
    assert.deepEqual(r.messages, [])
    assert.ok(!r.timers.includes(2000), 'no socket reconnect timer')
    assert.match(r.hint, /重新扫码.*直连地址/)
  }
  const device = await launch({ service: 'polaris-local-lan', saved: 'old' })
  assert.equal(device.sockets.length, 1)
  assert.equal(device.sockets[0].secure, true)
  assert.doesNotMatch(device.sockets[0].url, /ssToken/)
  for (const opts of [{ query: '?token=old&hub=work' }, { saved: 'old', p7: false }]) {
    const cloud = await launch({ ...opts, flag: 'true', service: 'easyremote-edge-relay' })
    assert.deepEqual(cloud.health, [])
    assert.equal(cloud.sockets.length, 1)
    assert.match(cloud.sockets[0].url, /ssToken=old/)
    assert.equal(cloud.messages[0].type, 'second_screen:join')
    assert.equal(cloud.messages[0].token, 'old')
  }
}
