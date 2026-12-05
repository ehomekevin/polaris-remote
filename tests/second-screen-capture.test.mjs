import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

function loadWithMocks(relativePath, mocks) {
  const file = new URL(relativePath, import.meta.url)
  const require = createRequire(file)
  const module = { exports: {} }
  runInNewContext(readFileSync(file, 'utf8'), {
    module,
    Buffer,
    console: { warn() {} },
    process: { platform: 'darwin' },
    require: (name) => mocks[name] ?? require(name),
  })
  return module.exports
}

function packet(type, payload) {
  const header = Buffer.alloc(12)
  header.write('ER')
  header[2] = type
  header.writeUInt32BE(payload.length, 8)
  return Buffer.concat([header, payload])
}

async function testNativeStreamDisplayConfirmation() {
  let child
  let args
  const { HostAgent } = loadWithMocks('../electron/hostAgent.cjs', {
    'node:fs': { existsSync: () => true },
    'node:child_process': {
      spawn(_file, launchArgs) {
        args = launchArgs
        child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        return child
      },
    },
  })
  const packets = []
  const agent = new HostAgent({ appRoot: '/test', onMediaPacket: (result) => packets.push(result) })
  const video = packet(3, Buffer.from('frame'))
  const status = (value) => packet(5, Buffer.from(JSON.stringify(value)))
  const started = (displayId) => status({ ok: true, event: 'started', displayId })
  const frames = () => packets.filter((result) => result.packetType === 3).length

  await agent.startNativeMediaStream({ streamId: 'ss_wrong', displayId: 20, requireExactDisplay: true })
  assert.ok(args.includes('--require-exact-display'))
  child.stdout.emit('data', Buffer.concat([video, started(1), video]))
  assert.equal(frames(), 0)
  assert.equal(packets.at(-1).status.error, 'requested_display_unavailable')

  await agent.startNativeMediaStream({ streamId: 'ss_exact', displayId: 20, requireExactDisplay: true })
  child.stdout.emit('data', Buffer.concat([
    started(20), video,
    status({ ok: false, event: 'stream_stopped' }), video,
  ]))
  assert.equal(frames(), 1)

  await agent.startNativeMediaStream({ streamId: 'main-remote' })
  assert.ok(!args.includes('--require-exact-display'))
  child.stdout.emit('data', video)
  assert.equal(frames(), 2)
}

async function testThumbnailDisplaySelection() {
  const handlers = new Map()
  const primary = { id: 1, size: { width: 1280, height: 720 } }
  const secondary = { id: 20, size: { width: 1280, height: 720 } }
  const thumbnail = { isEmpty: () => false, toJPEG: () => Buffer.from('image'), getSize: () => ({ width: 1280, height: 720 }) }
  let sources = [{ display_id: '1', thumbnail }]
  let nativeCalls = 0
  const { registerIpcHandlers } = loadWithMocks('../electron/ipc/registerIpcHandlers.cjs', {
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      systemPreferences: { getMediaAccessStatus: () => 'granted' },
      screen: { getAllDisplays: () => [primary, secondary], getPrimaryDisplay: () => primary },
      desktopCapturer: { getSources: async () => sources },
    },
  })
  registerIpcHandlers({
    state: { selectedMonitorIndex: 0 },
    getHostAgent: () => ({
      captureScreenshotNative: async () => {
        nativeCalls += 1
        return { ok: true, matchedTarget: false, dataUrl: 'wrong-display' }
      },
    }),
  })
  const capture = handlers.get('native:captureDisplayFrame')
  const strict = { requireExactDisplay: true }

  assert.equal((await capture(null, { ...strict, targetDisplayId: 0 })).ok, false)
  assert.equal((await capture(null, { ...strict, targetDisplayId: 99 })).ok, false)
  assert.equal(nativeCalls, 0)
  assert.equal((await capture(null, { ...strict, targetDisplayId: 20 })).ok, false)
  sources = [...sources, { display_id: '20', thumbnail }]
  const exact = await capture(null, { ...strict, targetDisplayId: 20 })
  assert.equal(exact.matchedTarget, true)
  assert.match(exact.dataUrl, /^data:image\/jpeg;/)
  assert.equal((await capture(null, { targetDisplayId: 99 })).dataUrl, 'wrong-display')
}

await testNativeStreamDisplayConfirmation()
await testThumbnailDisplaySelection()
console.log('[PASS] Second-screen capture confirms the requested display and rejects fallback frames')
