// displayReconfigGate: virtual display create/switch/remove never overlap capture-source enumeration, and a capture
// enumeration that stalls cannot hang the host's offer. Background: the 2026-12-06 host crash (SIGSEGV in WebRTC's
// DesktopConfigurationMonitor::DisplaysReconfigured, called by SkyLight after the monitor was freed) — see
// electron/displayReconfigGate.cjs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const { createDisplayReconfigGate, listScreenSourcesGated } = require('../electron/displayReconfigGate.cjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SETTLE = 40

function recorder() {
  const t0 = Date.now()
  const events = []
  return { events, mark: (e) => events.push([e, Date.now() - t0]) }
}
const at = (events, name) => events.find(([e]) => e === name)?.[1]

async function testReconfigsRunOneAtATimeInOrder() {
  const gate = createDisplayReconfigGate({ settleMs: SETTLE })
  const { events, mark } = recorder()
  let running = 0
  const job = (name, ms) => async () => {
    running += 1
    assert.equal(running, 1, `${name} overlapped another reconfiguration`)
    mark(`${name}:start`)
    await sleep(ms)
    mark(`${name}:end`)
    running -= 1
    return name
  }
  const results = await Promise.all([
    gate.runReconfig(job('create', 30)),
    gate.runReconfig(job('switch', 10)),
    gate.runReconfig(job('remove', 5)),
  ])
  assert.deepEqual(results, ['create', 'switch', 'remove'])
  assert.deepEqual(
    events.map(([e]) => e),
    ['create:start', 'create:end', 'switch:start', 'switch:end', 'remove:start', 'remove:end']
  )
}

async function testEnumerationWaitsForReconfigAndSettle() {
  const gate = createDisplayReconfigGate({ settleMs: SETTLE })
  const { events, mark } = recorder()
  const reconfig = gate.runReconfig(async () => {
    mark('reconfig:start')
    await sleep(30)
    mark('reconfig:end')
  })
  await sleep(5)
  const res = await gate.runEnumeration(async () => {
    mark('enum:start')
    return ['screen:1:0']
  })
  await reconfig
  assert.deepEqual(res, { timedOut: false, value: ['screen:1:0'] })
  assert.ok(at(events, 'enum:start') >= at(events, 'reconfig:end') + SETTLE - 5, JSON.stringify(events))
}

async function testReconfigWaitsForEnumerationAndSettle() {
  const gate = createDisplayReconfigGate({ settleMs: SETTLE })
  const { events, mark } = recorder()
  const enumeration = gate.runEnumeration(async () => {
    mark('enum:start')
    await sleep(30)
    mark('enum:end')
  })
  await sleep(5)
  await gate.runReconfig(async () => mark('reconfig:start'))
  await enumeration
  assert.ok(at(events, 'reconfig:start') >= at(events, 'enum:end') + SETTLE - 5, JSON.stringify(events))
}

async function testDeferredRemovalRunsAfterCaptureTeardown() {
  // The controller sends remove_virtual_display, then session:close: the host's stream stops right after the
  // remove request. The release must come after that stop has settled.
  const gate = createDisplayReconfigGate({ settleMs: SETTLE })
  const { events, mark } = recorder()
  const removal = gate.runReconfig(async () => mark('remove'), { delayMs: 20 })
  await sleep(10)
  gate.noteCaptureActivity()
  mark('capture:stopped')
  await removal
  assert.ok(at(events, 'remove') >= at(events, 'capture:stopped') + SETTLE - 5, JSON.stringify(events))
  // A create that arrives while the removal is pending runs after it.
  const order = []
  await Promise.all([
    gate.runReconfig(async () => order.push('remove-2'), { delayMs: 15 }),
    gate.runReconfig(async () => order.push('create')),
  ])
  assert.deepEqual(order, ['remove-2', 'create'])
}

async function testEnumerationIsNotStarvedByLongReconfig() {
  const gate = createDisplayReconfigGate({ settleMs: SETTLE, maxEnumWaitMs: 60 })
  let release
  const long = gate.runReconfig(() => new Promise((r) => (release = r)))
  const t0 = Date.now()
  const res = await gate.runEnumeration(async () => 'ok')
  assert.equal(res.value, 'ok')
  assert.ok(Date.now() - t0 < 400, 'enumeration waited past maxEnumWaitMs')
  release()
  await long
}

async function testStalledEnumerationTimesOutButStillBlocksReconfig() {
  const gate = createDisplayReconfigGate({ settleMs: SETTLE })
  let finish
  const t0 = Date.now()
  const res = await gate.runEnumeration(() => new Promise((r) => (finish = r)), { timeoutMs: 30 })
  assert.deepEqual(res, { timedOut: true })
  assert.ok(Date.now() - t0 < 300)
  assert.equal(gate.snapshot().activeEnumerations, 1, 'the stalled capture is still alive')
  let reconfigRan = false
  const reconfig = gate.runReconfig(async () => {
    reconfigRan = true
  })
  await sleep(SETTLE * 2)
  assert.equal(reconfigRan, false, 'reconfigured while a capture enumeration was still alive')
  finish([])
  await reconfig
  assert.equal(reconfigRan, true)
}

async function testListScreenSourcesFallsBackOnMac() {
  const gate = createDisplayReconfigGate({ settleMs: 0 })
  const screen = { getAllDisplays: () => [{ id: 1 }, { id: 79 }] }
  const ok = await listScreenSourcesGated({
    gate,
    screen,
    platform: 'darwin',
    desktopCapturer: { getSources: async (o) => [{ id: 'screen:1:0', display_id: '1', opts: o }] },
  })
  assert.equal(ok[0].id, 'screen:1:0')
  assert.deepEqual(ok[0].opts, { types: ['screen'], thumbnailSize: { width: 1, height: 1 } })

  const stalled = { getSources: () => new Promise(() => {}) }
  const warn = console.warn
  console.warn = () => {}
  try {
    const synth = await listScreenSourcesGated({ gate, screen, platform: 'darwin', timeoutMs: 20, desktopCapturer: stalled })
    assert.deepEqual(
      synth.map((s) => [s.id, s.display_id, s.synthesized]),
      [
        ['screen:1:0', '1', true],
        ['screen:79:0', '79', true],
      ]
    )
    await assert.rejects(
      listScreenSourcesGated({ gate, screen, platform: 'win32', timeoutMs: 20, desktopCapturer: stalled }),
      /timed out/
    )
  } finally {
    console.warn = warn
  }
}

function testMainProcessRoutesThroughTheGate() {
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  const main = fs.readFileSync(path.join(ROOT, 'electron/main.cjs'), 'utf8')
  for (const [file, src] of [
    ['registerIpcHandlers.cjs', ipc],
    ['main.cjs', main],
  ]) {
    assert.ok(!/desktopCapturer\.getSources\(/.test(src), `${file}: getSources must go through listScreenSourcesGated`)
  }
  assert.match(ipc, /CREATE_VIRTUAL_DISPLAY,[\s\S]{0,80}displayReconfigGate\.runReconfig/)
  assert.match(ipc, /SWITCH_VIRTUAL_DISPLAY_MODE,[\s\S]{0,80}displayReconfigGate\.runReconfig/)
  assert.match(
    ipc,
    /REMOVE_VIRTUAL_DISPLAY,[\s\S]{0,600}displayReconfigGate[\s\S]{0,40}\.runReconfig\([\s\S]{0,200}delayMs: VIRTUAL_DISPLAY_REMOVE_DEFER_MS/
  )
}

function testMirrorHostIsWiredEndToEnd() {
  // A controller's phone-shaped display becomes the host desktop (Yosei-style): the controller asks with mirrorHost,
  // the host passes it on, mirrors after activation, captures that display by default, and un-mirrors on removal.
  const rpc = fs.readFileSync(path.join(ROOT, 'src/context/hostRpcHandler.ts'), 'utf8')
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  const ctx = fs.readFileSync(path.join(ROOT, 'src/context/AppContext.tsx'), 'utf8')
  const mm = fs.readFileSync(path.join(ROOT, 'native/macos/easyremote_input_addon.mm'), 'utf8')
  assert.match(rpc, /mirrorHost: Boolean\(payload\?\.mirrorHost\)/)
  assert.match(ipc, /activateVirtualDisplay\(hostAgent, res\)[\s\S]{0,200}mirror_to_virtual_display/)
  assert.match(ipc, /state\.mirroredVirtualDisplayId = Number\(created\.displayId\)/)
  assert.match(ipc, /const wanted = Number\(targetDisplayId \|\| \(mirrored && activeVirtualDisplayIds\.has\(mirrored\)/)
  assert.equal((ctx.match(/mirrorHost: true/g) || []).length, 2, 'both mobile create_virtual_display calls opt in')
  assert.match(ctx, /if \(info\?\.mirrored\) void retargetHostCaptureToCurrentDisplay\(\)/)
  const remove = mm.slice(mm.indexOf('@"remove_virtual_display"'))
  assert.ok(remove.indexOf('configureMirrorsOfVirtualDisplay(gMirrorMaster, false') < remove.indexOf('removeObjectForKey'),
    'un-mirror before the display is released')
  // Other virtual displays (second screens, another instance) are never pulled into the mirror set.
  assert.match(mm, /CGDisplayVendorNumber\(d\) == 0x1337u \|\| \(gVirtualDisplays && gVirtualDisplays\[@\(d\)\]\)\) continue/)
}

function testControllerCanReshapeItsMirroredDisplay() {
  // system:switch_virtual_display_mode: the controller of the session rotates / unfolds its own display; the display
  // stays the mirrored desktop and the capture is re-acquired at the new size.
  const proto = fs.readFileSync(path.join(ROOT, 'shared/protocol.mjs'), 'utf8')
  const rpc = fs.readFileSync(path.join(ROOT, 'src/context/hostRpcHandler.ts'), 'utf8')
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  const ctx = fs.readFileSync(path.join(ROOT, 'src/context/AppContext.tsx'), 'utf8')
  const rtc = fs.readFileSync(path.join(ROOT, 'src/services/webrtcSession.ts'), 'utf8')
  const mm = fs.readFileSync(path.join(ROOT, 'native/macos/easyremote_input_addon.mm'), 'utf8')
  assert.match(proto, /SWITCH_VIRTUAL_DISPLAY_MODE: 'system:switch_virtual_display_mode'/)
  const handler = rpc.slice(rpc.indexOf('case RPC_ACTIONS.SWITCH_VIRTUAL_DISPLAY_MODE'))
  const call = handler.indexOf('bridge.switchVirtualDisplayMode(')
  assert.ok(call > 0)
  assert.ok(handler.indexOf('deps.activeHostPeerIdRef.current !== fromClientId') < call, 'only the active controller')
  assert.ok(handler.indexOf('deps.isSessionVirtualDisplay?.(did)') < call, 'only a display this session created')
  assert.match(ctx, /isSessionVirtualDisplay: \(displayId\) => hostSessionPolicyRef\.current\.virtualDisplayIds\.includes/)
  assert.match(ctx, /onVirtualDisplayModeSwitched:[\s\S]{0,120}if \(info\.mirrored\) void retargetHostCaptureToCurrentDisplay\(\)/)
  assert.match(ipc, /runReconfig\(async \(\) => keepMirroredAfterModeSwitch\(opts, await switchVirtualDisplayModeNow\(opts\)\)\)/)
  // A mirrored display is the main display: the addon must not refuse to change its mode for that.
  assert.ok(!/if \(did == 0 \|\| did == CGMainDisplayID\(\)\) \{/.test(mm), 'mode commands refuse the main display outright')
  // Failed replies are error strings: the signaling path String()s them ("[object Object]" for an object).
  assert.ok(!/reply\(false, \{/.test(handler.slice(0, handler.indexOf('case RPC_ACTIONS.OPEN_ACCESSIBILITY'))))
  // The controller's other shapes are registered at creation and kept across rotations (macOS keeps only the
  // first mode's orientation, so a rotation re-applies settings — with the same extra modes).
  assert.match(rpc, /extraModes: virtualDisplayExtraModes\(payload\?\.extraModes\)/)
  assert.match(ipc, /virtualDisplayExtraModes\.set\(Number\(res\.displayId\), opts\.extraModes\)/)
  assert.match(ipc, /extraModes: modesForOrientation\(\s*Array\.isArray\(opts\?\.extraModes\) \? opts\.extraModes : virtualDisplayExtraModes\.get\(did\),\s*w >= h\s*\)/)
  // A failed switch puts the display back in the mode it had (never left in a mode nobody asked for, e.g. the
  // same-pixel 1x mode), and the reply says it failed.
  const swNow = ipc.slice(ipc.indexOf('async function switchVirtualDisplayModeNow'))
  assert.ok(swNow.indexOf("const before = await hostAgent.sendHelperCommand({ type: 'activate_virtual_display_hidpi', displayId: did })") <
    swNow.indexOf("type: 'update_virtual_display_settings'"))
  assert.match(swNow, /const restored = await restoreVirtualDisplayMode\(hostAgent, did, before, Boolean\(upd\?\.ok\), opts\)[\s\S]{0,300}ok: false, error: 'mode_switch_failed', restored/)
  // A 1x mode never counts as reaching a HiDPI request.
  assert.match(swNow, /const hiDPIMatch = !canVerifyHiDPI \|\| Boolean\(act\?\.actualHiDPI\) === Boolean\(hiDPI\)/)
  // Re-acquiring the same source while it is still captured returns the old-size device.
  const sw = rtc.slice(rtc.indexOf('async switchHostCaptureDisplay'))
  assert.ok(sw.indexOf("getSettings().deviceId === src.sourceId") < sw.indexOf('navigator.mediaDevices.getUserMedia'))
}

function testControllerDisplaysNeverPileUp() {
  // A phone that recreates its display, or reconnects (a new session id = takeover_handoff), must not leave the old
  // display beside the desktop. Second-screen displays are created by the host itself and never in this list.
  const rpc = fs.readFileSync(path.join(ROOT, 'src/context/hostRpcHandler.ts'), 'utf8')
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  const ctx = fs.readFileSync(path.join(ROOT, 'src/context/AppContext.tsx'), 'utf8')
  const create = rpc.slice(rpc.indexOf('case RPC_ACTIONS.CREATE_VIRTUAL_DISPLAY'))
  assert.ok(create.indexOf('deps.releaseSessionVirtualDisplays?.()') < create.indexOf('bridge.createVirtualDisplay('))
  assert.match(ctx, /if \(reason === 'takeover_handoff'\) \{[\s\S]{0,300}releaseSessionVirtualDisplays\(\)[\s\S]{0,80}return true/)
  assert.match(ctx, /releaseVirtualDisplays\(policy\.virtualDisplayIds\)/)
  // Main-process backstop: a still-mirrored display is released before a new mirrored one is made.
  const now = ipc.slice(ipc.indexOf('async function createVirtualDisplayNow'))
  assert.ok(now.indexOf("type: 'remove_virtual_display', displayId: previous") < now.indexOf("type: 'create_virtual_display'"))
}

function testNoDisplayChangeWithoutAControllerSession() {
  // With no controller connected nothing may reshape the Mac's screens: creating a display needs the active
  // session's controller, and the helper's display commands never pass through the raw input relay.
  const rpc = fs.readFileSync(path.join(ROOT, 'src/context/hostRpcHandler.ts'), 'utf8')
  const ipc = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  const create = rpc.slice(rpc.indexOf('case RPC_ACTIONS.CREATE_VIRTUAL_DISPLAY'))
  assert.ok(create.indexOf('deps.activeHostPeerIdRef.current !== fromClientId') < create.indexOf('bridge.createVirtualDisplay('))
  const inject = ipc.slice(ipc.indexOf('ipcMain.handle(IPC_CHANNELS.INJECT_INPUT'))
  assert.ok(inject.indexOf('DISPLAY_RECONFIG_HELPER_COMMANDS.has(') < inject.indexOf('sendHelperCommand(cmd)'))
  for (const t of ['create_virtual_display', 'update_virtual_display_settings', 'activate_virtual_display_hidpi', 'mirror_to_virtual_display']) {
    assert.match(ipc, new RegExp(`DISPLAY_RECONFIG_HELPER_COMMANDS = new Set\\(\\[[\\s\\S]{0,400}'${t}'`))
  }
}

function testNativeStreamFollowsAModeSwitchInPlace() {
  // A rotation must not make the controller restart the 'main-remote' engine: the host reconfigures it in place
  // (SCStream updateConfiguration + VT session rebuilt + keyframe, in EasyRemoteMediaEngine's reconfigure).
  const rpc = fs.readFileSync(path.join(ROOT, 'src/context/hostRpcHandler.ts'), 'utf8')
  const engine = fs.readFileSync(path.join(ROOT, 'native/macos/EasyRemoteMediaEngine.swift'), 'utf8')
  const sw = rpc.slice(rpc.indexOf('case RPC_ACTIONS.SWITCH_VIRTUAL_DISPLAY_MODE'))
  assert.match(sw.slice(0, sw.indexOf('case RPC_ACTIONS.OPEN_ACCESSIBILITY')),
    /mainRemote\.displayId === did[\s\S]{0,200}reconfigureNativeMediaStream\?\.\('main-remote', size\)/)
  assert.match(rpc, /mainRemote\.displayId = targetDid/)
  const rc = rpc.slice(rpc.indexOf("case 'system:reconfigure_native_media'"))
  assert.match(rc.slice(0, 1500), /payload\?\.followHost[\s\S]{0,900}\.\.\.\(size \|\| \{\}\)/)
  const reconf = engine.slice(engine.indexOf('cmd == "reconfigure"'))
  assert.ok(reconf.indexOf('vtEncoder?.reconfigureSize(') > 0 && reconf.indexOf('stream.updateConfiguration(cfg)') > 0)
}

function testAddonCallsVirtualDisplaySpiWithArcSemantics() {
  const mm = fs.readFileSync(path.join(ROOT, 'native/macos/easyremote_input_addon.mm'), 'utf8')
  // A cast objc_msgSend to an initializer hides the init family from ARC: a nil return (creation refused) then
  // double-frees the receiver. The selectors are declared instead.
  assert.ok(!/objc_msgSend\)\([^;]*initWith/.test(mm), 'initializers must not go through a cast objc_msgSend')
  assert.match(mm, /\[\[dispCls alloc\] initWithDescriptor:desc\]/)
  assert.match(mm, /\[\[modeCls alloc\] initWithWidth:/)
  // The serial no longer restarts at 1 in every process (a second instance could never create a display).
  assert.ok(!/static uint32_t sVirtualSerial = 1;/.test(mm))
}

await testReconfigsRunOneAtATimeInOrder()
await testEnumerationWaitsForReconfigAndSettle()
await testReconfigWaitsForEnumerationAndSettle()
await testDeferredRemovalRunsAfterCaptureTeardown()
await testEnumerationIsNotStarvedByLongReconfig()
await testStalledEnumerationTimesOutButStillBlocksReconfig()
await testListScreenSourcesFallsBackOnMac()
testMainProcessRoutesThroughTheGate()
testMirrorHostIsWiredEndToEnd()
testControllerCanReshapeItsMirroredDisplay()
testControllerDisplaysNeverPileUp()
testNoDisplayChangeWithoutAControllerSession()
testNativeStreamFollowsAModeSwitchInPlace()
testAddonCallsVirtualDisplaySpiWithArcSemantics()
console.log('display-reconfig-gate tests passed')
