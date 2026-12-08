import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const { createExitCleanupController } = require('../electron/exitCleanup.cjs')
const { HostAgent } = require('../electron/hostAgent.cjs')

function makeFakeProc({ exitOnSignal = true } = {}) {
  const proc = new EventEmitter()
  proc.exitCode = null
  proc.signalCode = null
  proc.killed = false
  proc.signals = []
  proc.signalTimes = []
  proc.stdinEnded = false
  proc.stdin = {
    writable: true,
    write() {},
    end() {
      proc.stdinEnded = true
    },
  }
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.kill = (sig = 'SIGTERM') => {
    proc.signals.push(sig)
    proc.signalTimes.push(Date.now())
    proc.killed = true
    if (exitOnSignal || sig === 'SIGKILL') {
      proc.signalCode = sig
      queueMicrotask(() => {
        proc.emit('exit', null, sig)
        proc.emit('close', null, sig)
      })
    }
    return true
  }
  return proc
}

async function testBeforeQuitDefersUntilCleanupFinishes() {
  const order = []
  let completedReason = null
  const ctrl = createExitCleanupController({
    timeoutMs: 1000,
    runSteps: async (reason) => {
      order.push(`start:${reason}`)
      await new Promise((r) => setTimeout(r, 25))
      order.push('done')
    },
    onComplete: (reason) => {
      completedReason = reason
    },
  })

  let prevented = false
  const intercepted = ctrl.handleBeforeQuit({
    preventDefault() {
      prevented = true
    },
  })
  assert.equal(intercepted, true)
  assert.equal(prevented, true, 'first before-quit must preventDefault to await async cleanup')
  assert.equal(completedReason, null, 'must not complete synchronously before await finishes')

  await ctrl.run('before-quit')
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(order, ['start:before-quit', 'done'])
  assert.equal(completedReason, 'before-quit')

  // Second before-quit (re-triggered by app.quit()) must pass through without preventing default.
  let prevented2 = false
  const intercepted2 = ctrl.handleBeforeQuit({
    preventDefault() {
      prevented2 = true
    },
  })
  assert.equal(intercepted2, false)
  assert.equal(prevented2, false)
}

async function testShutdownTimeoutCapsHungCleanup() {
  let completed = false
  const ctrl = createExitCleanupController({
    timeoutMs: 60,
    runSteps: () => new Promise(() => {}), // never settles
    onComplete: () => {
      completed = true
    },
    log: () => {},
  })
  const t0 = Date.now()
  const res = await ctrl.run('SIGTERM')
  const elapsed = Date.now() - t0
  assert.equal(res.timedOut, true)
  assert.equal(ctrl.didTimeout(), true)
  assert.equal(ctrl.isDone(), true)
  assert.ok(elapsed < 500, `bounded shutdown should return quickly, took ${elapsed}ms`)
  assert.equal(completed, false, 'run() alone does not invoke onComplete')
}

async function testSecondSignalForcesExit() {
  let forced = null
  let completed = null
  let release = null
  const ctrl = createExitCleanupController({
    timeoutMs: 1000,
    runSteps: () => new Promise((r) => { release = r }),
    onComplete: (r) => { completed = r },
    onForceExit: (s) => { forced = s },
  })
  assert.equal(ctrl.handleSignal('SIGTERM'), 'started')
  assert.equal(ctrl.handleSignal('SIGINT'), 'forced')
  assert.equal(forced, 'SIGINT')
  await Promise.resolve()
  release()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(completed, 'SIGTERM')
}

async function testHostAgentCleanupMethods() {
  const agent = new HostAgent({ appRoot: ROOT })

  // 1. removeVirtualDisplay forwards remove_virtual_display to sendHelperCommand.
  const helperCmds = []
  agent.sendHelperCommand = async (cmd) => {
    helperCmds.push(cmd)
    return { ok: true }
  }
  await agent.removeVirtualDisplay(42)
  await agent.removeVirtualDisplay()
  assert.deepEqual(helperCmds, [
    { type: 'remove_virtual_display', displayId: 42 },
    { type: 'remove_virtual_display' },
  ])

  // 2. stopRendererMediaStreams stops renderer streams but leaves TV control's stream alive.
  const stopped = []
  agent.mediaStreams.set('main-remote', { proc: makeFakeProc() })
  agent.mediaStreams.set('ss_1', { proc: makeFakeProc() })
  agent.mediaStreams.set('tvr_live', { proc: makeFakeProc() })
  agent.tvControl = { sid: 'tv1', streamId: 'tvr_live', state: {}, displayId: 1, fingerprint: 'fp', startedAt: Date.now() }
  const origStop = agent.stopNativeMediaStream.bind(agent)
  agent.stopNativeMediaStream = async (id) => {
    stopped.push(id)
    agent.mediaStreams.delete(id)
    return { ok: true }
  }
  const r = await agent.stopRendererMediaStreams()
  assert.deepEqual(r.stopped.sort(), ['main-remote', 'ss_1'])
  assert.deepEqual(stopped.sort(), ['main-remote', 'ss_1'])
  assert.equal(agent.mediaStreams.has('tvr_live'), true, 'TV control stream must survive renderer reload/crash')

  // 3. dispose() ends TV control without locking, awaits async chrome.dispose(), kills ephemeral screenshot procs,
  //    and escalates a stubborn helperProc from SIGTERM to SIGKILL.
  let chromeDisposed = false
  let tmuxDisposed = false
  let pluginDisposed = false
  let lanDisposed = false
  let tvEndedWith = null
  agent.tvControlEnd = async (sid, reason, opts) => {
    tvEndedWith = { sid, reason, opts }
    agent.tvControl = null
    agent.mediaStreams.delete('tvr_live')
    return { ok: true, ended: true }
  }
  agent.stopNativeMediaStream = origStop
  const screenshotProc = makeFakeProc({ exitOnSignal: true })
  agent.ephemeralProcs.add(screenshotProc)
  const stubbornHelper = makeFakeProc({ exitOnSignal: false })
  agent.helperProc = stubbornHelper
  agent.subsystemsPromise = Promise.resolve({
    tmux: { dispose: () => { tmuxDisposed = true } },
    chrome: {
      dispose: async () => {
        await new Promise((r2) => setTimeout(r2, 20))
        chromeDisposed = true
      },
    },
    pluginManager: { dispose: () => { pluginDisposed = true } },
    localLanHost: { dispose: () => { lanDisposed = true } },
    nasMounts: { unmountAll: async () => {} },
  })

  await agent.dispose()
  assert.deepEqual(tvEndedWith, { sid: 'tv1', reason: 'app-quit', opts: { lock: false } })
  assert.equal(chromeDisposed, true, 'dispose() must await async chrome.dispose()')
  assert.equal(tmuxDisposed, true)
  assert.equal(pluginDisposed, true)
  assert.equal(lanDisposed, true)
  assert.deepEqual(screenshotProc.signals, ['SIGKILL'], 'in-flight screenshot child must be killed on dispose')
  assert.equal(agent.ephemeralProcs.size, 0)
  assert.equal(stubbornHelper.stdinEnded, true)
  assert.deepEqual(stubbornHelper.signals, ['SIGTERM', 'SIGKILL'], 'stubborn helperProc must escalate to SIGKILL')
}

function testNativeAndWiringContracts() {
  // The addon takes its identity, slots, colour attributes and ownership records from virtual_display_slots.h, whose
  // behaviour the slot tests above check by running it. What is left to check here is that the addon really uses it.
  const mm = fs.readFileSync(path.join(ROOT, 'native/macos/easyremote_input_addon.mm'), 'utf8')
  const mmCode = mm.replace(/\/\/[^\n]*/g, '')
  assert.match(mmCode, /#include "virtual_display_slots\.h"/)
  assert.ok(!/getpid\(\)/.test(mmCode), 'virtual display serial must not be seeded by getpid()')
  assert.match(mmCode, /polaris_vd::acquireSlot\(/)
  assert.match(mmCode, /forKey:@"productID"/)
  assert.ok(!/forKey:@"serialNum"[\s\S]{0,40}nextSerial/.test(mmCode), 'no default serial outside the leased slot')
  for (const [key, field] of [['redPrimary', 'red'], ['greenPrimary', 'green'], ['bluePrimary', 'blue'], ['whitePoint', 'white']]) {
    assert.match(mmCode, new RegExp(`NSMakePoint\\(chroma\\.${field}X, chroma\\.${field}Y\\)\\] forKey:@"${key}"`))
  }
  // The termination handler must not read anything off its arguments (their order is unverified private SPI).
  const handler = mmCode.slice(mmCode.indexOf('[desc setValue:^('), mmCode.indexOf('forKey:@"terminationHandler"'))
  assert.ok(handler.length > 0)
  assert.ok(!/valueForKey/.test(handler), 'termination handler must not KVC its arguments')
  assert.match(handler, /handleVirtualDisplayTerminated\(generation\)/)
  // Shared display state has no lock-free readers left: no @synchronized patches, one serial queue.
  assert.ok(!/@synchronized/.test(mmCode))
  assert.match(mmCode, /dispatch_queue_create\("com\.polaris\.virtual-display", DISPATCH_QUEUE_SERIAL\)/)
  // Mirror restore guards (written to survive a merge with PR #15, where configureMirrorsOfVirtualDisplay is replaced
  // by mirrorDisplaysToVirtualDisplay + PR #15's restoreMirroredDisplays()).
  const restoreImpl = mmCode.slice(mmCode.indexOf('static CGError restoreMirroredDisplays()'), mmCode.indexOf('static CGDirectDisplayID pickDisplayID'))
  assert.match(restoreImpl, /if \(err != kCGErrorSuccess\) return err;/)
  assert.ok(restoreImpl.indexOf('if (err != kCGErrorSuccess) return err;') < restoreImpl.indexOf('gMirroredDisplays.clear()'))
  const mirrorCalls = mmCode.match(/^.*CGConfigureDisplayMirrorOfDisplay\(cfg,.*$/gm) || []
  assert.ok(mirrorCalls.length >= 1 && mirrorCalls.every((line) => /\berr = CGConfigureDisplayMirrorOfDisplay\(/.test(line)), 'every CGConfigureDisplayMirrorOfDisplay call must check its return value')
  assert.match(mmCode, /CGCancelDisplayConfiguration\(cfg\)/)
  // Switching mirror primary (A -> B) and unmirroring must go through shared switchMirrorPrimary + restoreMirroredDisplays(),
  // and abort on restore failure without configuring the new primary.
  const mirrorCmd = mmCode.slice(mmCode.indexOf('@"mirror_to_virtual_display"'), mmCode.indexOf('@"unmirror_virtual_display"'))
  assert.match(mirrorCmd, /polaris_vd::switchMirrorPrimary\(/)
  assert.match(mirrorCmd, /MirrorSwitchResult::RestoreFailed/)
  assert.match(mirrorCmd, /restoreMirroredDisplays\(\)/)
  assert.match(mirrorCmd, /@"mirror_restore_failed"/)
  const unmirrorCmd = mmCode.slice(mmCode.indexOf('@"unmirror_virtual_display"'), mmCode.indexOf('@"remove_virtual_display"'))
  assert.match(unmirrorCmd, /restoreMirroredDisplays\(\)/)
  assert.match(unmirrorCmd, /reclaimPendingVirtualDisplays\(\)|restoreMirrorAndReclaim\(/)
  const afterImpl = mmCode.slice(mmCode.indexOf('static std::string extractCommandType'))
  assert.ok(!/configureMirrorsOfVirtualDisplay/.test(afterImpl))
  for (const [fn, helper] of [
    ['handleVirtualDisplayTerminated', 'polaris_vd::onDisplayTerminated'],
    ['releaseVirtualDisplaysOwnedBy', 'polaris_vd::onOwnerRelease'],
  ]) {
    const body = mmCode.slice(mmCode.indexOf(`static void ${fn}(`))
    const end = body.indexOf('\n}\n')
    assert.ok(!/configureMirrorsOfVirtualDisplay/.test(body.slice(0, end)), `${fn} must use restoreMirroredDisplays()`)
    assert.match(body.slice(0, end), /restoreMirroredDisplays\(\)/)
    assert.ok(body.slice(0, end).includes(helper), `${fn} must delegate to ${helper}`)
  }
  assert.match(mmCode, /polaris_vd::completeTsfnDelivery\(/)
  assert.match(mmCode, /napi_closing/)
  assert.match(mmCode, /gDisplayRegistry\.removalTargets\(/)
  assert.match(mmCode, /napi_add_env_cleanup_hook\(env, cleanupVirtualDisplaysOnEnvExit, owner\)/)

  const mainJs = fs.readFileSync(path.join(ROOT, 'electron/main.cjs'), 'utf8')
  assert.match(mainJs, /createExitCleanupController\(/)
  assert.match(mainJs, /app\.on\('before-quit', \(ev\) => \{\s*exitCleanup\.handleBeforeQuit\(ev\)/)
  assert.match(mainJs, /for \(const sig of \['SIGINT', 'SIGTERM'\]\)/)
  assert.match(mainJs, /did-navigate[\s\S]{0,160}stopRendererMediaStreams/)
  assert.match(mainJs, /render-process-gone[\s\S]{0,220}stopRendererMediaStreams/)

  const ipcJs = fs.readFileSync(path.join(ROOT, 'electron/ipc/registerIpcHandlers.cjs'), 'utf8')
  assert.match(ipcJs, /startNativeMediaStream\(\{ \.\.\.\(opts \|\| \{\}\), owner: 'renderer' \}\)/)

  const swift = fs.readFileSync(path.join(ROOT, 'native/macos/EasyRemoteMediaEngine.swift'), 'utf8')
  // The parent watchdog is installed before the first CoreGraphics call and before any mode returns.
  const swiftMain = swift.slice(swift.indexOf('static func main() async {')).replace(/\/\/[^\n]*/g, '')
  assert.ok(swiftMain.indexOf('installParentExitWatchdog()') > 0)
  assert.ok(swiftMain.indexOf('installParentExitWatchdog()') < swiftMain.indexOf('CGMainDisplayID()'))
  assert.ok(swiftMain.indexOf('installParentExitWatchdog()') < swiftMain.indexOf('if opts.screenshotOnly'))
  assert.ok(swiftMain.indexOf('installParentExitWatchdog()') < swiftMain.indexOf('if opts.listWindowsOnly'))
  assert.match(swift, /DispatchSource\.makeProcessSource\(/)
  assert.match(swift, /signal\(SIGPIPE, SIG_IGN\)/)
  assert.match(swift, /while let line = readLine\(\)[\s\S]*?try\? await stream\.stopCapture\(\)/)

  const winEngine = fs.readFileSync(path.join(ROOT, 'native/windows/EasyRemoteWinEngine.cpp'), 'utf8')
  const stdinLoop = winEngine.slice(winEngine.indexOf('void stdinControlLoop()'), winEngine.indexOf('EngineConfig parseCliArgs'))
  assert.match(stdinLoop, /while \(g_running\.load\(\) && std::fgets\([\s\S]*?\}\s*(?:\/\/[^\n]*\n\s*)*g_running\.store\(false\);/)

  const ptyBridge = fs.readFileSync(path.join(ROOT, 'runtime/subsystems/pty_bridge.py'), 'utf8')
  assert.match(ptyBridge, /stdin_eof_at = time\.monotonic\(\)/)
  assert.match(ptyBridge, /signal_child\(pid, signal\.SIGKILL\)/)

  const vdRepro = fs.readFileSync(path.join(ROOT, 'scripts/virtual-display-host-repro.cjs'), 'utf8')
  assert.match(vdRepro, /cleanupReproResources/)
  assert.match(vdRepro, /for \(const sig of \['SIGINT', 'SIGTERM'\]\)/)
  assert.ok(
    vdRepro.indexOf('activeForeignChild = child') > vdRepro.indexOf('const child = spawn(') &&
      vdRepro.indexOf('activeForeignChild = child') < vdRepro.indexOf('return new Promise('),
    'virtual-display-host-repro must register foreign child right after spawn'
  )
  assert.match(vdRepro, /FOREIGN_START_TIMEOUT_MS/)
  assert.match(vdRepro, /REMOVE_DISPLAY_TIMEOUT_MS/)
  assert.match(vdRepro, /foreign_startup_timeout/)
  assert.match(vdRepro, /if \(!foreign\?\.ok\)[\s\S]{0,160}throw new Error\(/)
  assert.match(vdRepro, /child\.kill\('SIGKILL'\)/)

  const iosHarness = fs.readFileSync(path.join(ROOT, 'scripts/ios-probe-harness.mjs'), 'utf8')
  assert.match(iosHarness, /cleanupHarness/)
  assert.match(iosHarness, /for \(const sig of \['SIGINT', 'SIGTERM'\]\)/)
}

// ---------------------------------------------------------------------------------------------------------------
// Identity slots, colour attributes, ownership: native/macos/virtual_display_slots.h, run through its test driver.
// ---------------------------------------------------------------------------------------------------------------

function buildSlotDriver(tmp) {
  const out = path.join(tmp, 'slots-driver')
  const src = path.join(ROOT, 'tests/native/virtual-display-slots-driver.cpp')
  const tried = []
  for (const cxx of [process.env.CXX, 'c++', 'g++', 'clang++'].filter(Boolean)) {
    const r = spawnSync(cxx, ['-std=c++17', '-O1', '-Wall', '-o', out, src], { encoding: 'utf8' })
    if (r.status === 0) return out
    tried.push(`${cxx}: ${r.error?.message || r.stderr}`)
  }
  throw new Error(`cannot build the virtual display slot driver (a C++17 compiler is required):\n${tried.join('\n')}`)
}

/** Starts the driver and resolves with { child, lines, next() } once it printed its first line. */
function startDriver(bin, args) {
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = []
  const waiters = []
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += String(d)
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      const w = waiters.shift()
      if (w) w(line)
      else lines.push(line)
    }
  })
  const exited = new Promise((resolve) => child.once('close', resolve))
  const next = (ms = 10000) =>
    lines.length
      ? Promise.resolve(lines.shift())
      : new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`driver ${args.join(' ')}: no output in ${ms}ms`)), ms)
          waiters.push((line) => {
            clearTimeout(t)
            resolve(line)
          })
        })
  return { child, next, exited }
}

async function applyOnce(bin, dir, online = '') {
  const d = startDriver(bin, ['apply', dir, online])
  assert.equal(await d.next(), 'ready')
  d.child.stdin.write('go\n')
  const res = JSON.parse(await d.next())
  d.child.stdin.end()
  await d.exited
  return res
}

async function testVirtualDisplaySlots() {
  if (process.platform === 'win32') {
    console.log('exit-cleanup.test.mjs: slot driver skipped (POSIX only; the code is macOS-only)')
    return
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-vd-slots-'))
  try {
    const bin = buildSlotDriver(tmp)

    // Colour attributes, as numbers: sRGB / Rec.709 primaries and a D65 white point; one fixed identity pair.
    const chroma = JSON.parse(spawnSync(bin, ['chroma'], { encoding: 'utf8' }).stdout)
    assert.deepEqual(chroma.red, [0.64, 0.33])
    assert.deepEqual(chroma.green, [0.3, 0.6])
    assert.deepEqual(chroma.blue, [0.15, 0.06])
    assert.deepEqual(chroma.white, [0.3127, 0.329])
    assert.equal(chroma.vendorId, 0x1337)
    assert.equal(chroma.productId, 0x4461)
    assert.equal(chroma.slotCount, 64)

    // Applicants that start at the same moment with the same (empty) view of the online displays: every one gets a
    // slot, and no two get the same one.
    const dirRace = path.join(tmp, 'race')
    const applicants = Array.from({ length: 8 }, () => startDriver(bin, ['apply', dirRace, '']))
    for (const a of applicants) assert.equal(await a.next(), 'ready')
    for (const a of applicants) a.child.stdin.write('go\n')
    const got = await Promise.all(applicants.map(async (a) => JSON.parse(await a.next())))
    assert.ok(got.every((g) => g.result === 'acquired'), JSON.stringify(got))
    assert.deepEqual(got.map((g) => g.serial).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8])
    // A later applicant, still with an empty online list, does not get a slot that is held.
    assert.deepEqual(await applyOnce(bin, dirRace), { result: 'acquired', serial: 9 })
    // When a holder ends, its slot is the lowest free one again.
    applicants[2].child.stdin.end()
    await applicants[2].exited
    const freed = got[2].serial
    assert.deepEqual(await applyOnce(bin, dirRace), { result: 'acquired', serial: freed })
    for (const a of applicants) a.child.stdin.end()
    await Promise.all(applicants.map((a) => a.exited))

    // A slot whose display is online is skipped although nobody holds its lease (a holder from an older build).
    assert.deepEqual(await applyOnce(bin, path.join(tmp, 'online'), '1,2'), { result: 'acquired', serial: 3 })

    // The 65th application. All 64 slots are held by another process.
    const dirFull = path.join(tmp, 'full')
    const holder = startDriver(bin, ['hold-all', dirFull])
    assert.equal(await holder.next(), 'ready')
    // ... and their displays are online: there is no free slot, and no serial is handed out (not slot 1 either).
    assert.deepEqual(await applyOnce(bin, dirFull, '1-64'), { result: 'no_free_slot', serial: 0 })
    // ... and some are leased but not online yet (a peer is between leasing and creating): that is contention.
    assert.deepEqual(await applyOnce(bin, dirFull, '1-63'), { result: 'slot_contention', serial: 0 })
    assert.deepEqual(await applyOnce(bin, dirFull, ''), { result: 'slot_contention', serial: 0 })
    // The holder dies without releasing anything (SIGKILL): its slots are free at once.
    holder.child.kill('SIGKILL')
    await holder.exited
    assert.deepEqual(await applyOnce(bin, dirFull, ''), { result: 'acquired', serial: 1 })

    // A lease directory that cannot exist is its own result, not a slot.
    const blocker = path.join(tmp, 'not-a-dir')
    fs.writeFileSync(blocker, '')
    assert.deepEqual(await applyOnce(bin, path.join(blocker, 'slots'), ''), { result: 'slot_lease_unavailable', serial: 0 })

    // Ownership after release and reuse, plus explicit removal owner filtering (ID and "remove all").
    const reg = JSON.parse(spawnSync(bin, ['registry', path.join(tmp, 'registry')], { encoding: 'utf8' }).stdout)
    assert.deepEqual([reg.serialA, reg.serialB], [1, 2])
    assert.deepEqual(reg.envBRemoveAIdTargets, [], 'envB must not remove envA display by explicit id')
    assert.deepEqual(reg.envBRemoveAllTargets, [202], 'envB remove-all must target only envB displays')
    assert.deepEqual(reg.envARemoveAIdTargets, [101], 'envA can remove its own display by id')
    assert.deepEqual(reg.afterEnvBExit, [101], 'an exiting environment releases its own displays only')
    assert.deepEqual(reg.envAStillOwns, [101])
    assert.equal(reg.serialAfterEnvBExit, 2, 'the released slot goes to the next applicant')
    assert.equal(reg.staleTerminationTarget, 0, 'a late termination callback must not hit the reused display id')
    assert.equal(reg.ownerOf202IsEnvA, true)
    assert.equal(reg.currentTerminationTarget, 202)
    assert.deepEqual(reg.afterTermination, [101])
    assert.equal(reg.serialAfterTermination, 2)
    assert.equal(reg.serialWhileAHolds, 2, 'slot 1 stays with the display that holds it')
    assert.equal(reg.generationsDistinct, true)

    // P1-a: N-API threadsafe-function closing branch must NOT call release after napi_closing.
    const tsfn = JSON.parse(spawnSync(bin, ['tsfn'], { encoding: 'utf8' }).stdout)
    assert.deepEqual(tsfn.ok, { delivered: true, releaseCount: 1, dropCount: 0, handleCleared: true })
    assert.deepEqual(tsfn.closing, { delivered: false, releaseCount: 0, dropCount: 1, handleCleared: true })
    assert.deepEqual(tsfn.otherError, { delivered: false, releaseCount: 1, dropCount: 1, handleCleared: true })

    // P1-b & round-3 P1-1/P1-2: Mirror restore failure keeps restore state for retry, separates live vs
    // system-terminated displays, aborts mirror-primary switch A->B on restore failure, and moves an exited env's
    // kept display to pending-reclaim so a surviving env driving restore reclaims it by its original generation.
    const rf = JSON.parse(spawnSync(bin, ['restore-failure', path.join(tmp, 'restore-failure')], { encoding: 'utf8' }).stdout)
    assert.equal(rf.firstOk, false)
    assert.deepEqual(rf.displaysAfterFail, [101, 201], 'non-master 202 released; mirror master 201 and envA 101 kept')
    assert.equal(rf.masterAfterFail, 201, 'mirrorMaster stays recorded on restore failure')
    assert.equal(rf.mirroredCountAfterFail, 2, 'mirrored display list stays intact for retry')
    assert.equal(rf.pendingAfterFail, 1, 'exited env kept display moved to host pending-reclaim set')
    assert.equal(rf.keptOwnerCleared, true, 'kept display no longer belongs to exited envB')
    assert.equal(rf.slotWhileMasterKept, 3, 'slot 3 (202) freed while slot 2 (201) stays leased')
    assert.equal(rf.switchFailResult, 'restore_failed', 'switching mirror primary from kept 201 to 101 aborts when restore fails')
    assert.equal(rf.mirrorCalledOnFail, false, 'new primary must not be mirrored when restoring old primary failed')
    assert.equal(rf.masterAfterFailedSwitch, 201)
    assert.equal(rf.mirroredAfterFailedSwitch, 2)
    assert.equal(rf.kept201StillPresentAfterFailedSwitch, true)
    assert.equal(rf.survivingEnvRestoreOk, true, 'surviving env drives restore without reusing exited envB')
    assert.deepEqual(rf.displaysAfterRetry, [101], 'exited env kept display 201 reclaimed by original generation once restore succeeds')
    assert.equal(rf.masterAfterRetry, 0)
    assert.equal(rf.pendingAfterRetry, 0)
    assert.equal(rf.slotAfterRetry, 2, 'slot 2 freed and reusable after surviving env completes restore')
    assert.equal(rf.switchAToBFail, 'restore_failed', 'switching mirror A -> B fails when restore fails')
    assert.equal(rf.mirrorBCalledOnFail, false, 'B is not mirrored when restoring A failed')
    assert.equal(rf.masterAfterAToBFail, 101, 'A stays mirrorMaster after failed switch')
    assert.equal(rf.mirroredAfterAToBFail, 2, 'A mirror list stays intact after failed switch')
    assert.equal(rf.switchAToBOk, 'ok')
    assert.equal(rf.masterAfterAToBOk, 302)
    assert.equal(rf.termRestoredFirst, false)
    assert.equal(rf.deadDisplayForgotten, true, 'system-terminated display is forgotten even if restore fails')
    assert.equal(rf.masterKeptAfterTermFail, 301, 'mirror record stays intact after terminated-display restore failure')
    assert.equal(rf.mirroredKeptAfterTermFail, 1)
    assert.equal(rf.slotAfterDeadTerm, 2, 'terminated display slot lease is released immediately')
    assert.equal(rf.termRetryRestored, true)
    assert.equal(rf.masterAfterTermRetry, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Display commands stay off the main thread, and the exit deadline holds when the window server does not answer.
// ---------------------------------------------------------------------------------------------------------------

async function testDisplayCommandsUseAsyncAddonPath() {
  const agent = new HostAgent({ appRoot: ROOT })
  const calls = []
  agent.nativeAddonTried = true
  agent.nativeAddon = {
    executeCommand: (text) => {
      calls.push(['sync', JSON.parse(text).type])
      return JSON.stringify({ ok: true, via: 'sync' })
    },
    executeCommandAsync: async (text) => {
      calls.push(['async', JSON.parse(text).type])
      return JSON.stringify({ ok: true, via: 'async' })
    },
  }
  const displayTypes = [
    'create_virtual_display', 'remove_virtual_display', 'mirror_to_virtual_display', 'unmirror_virtual_display',
    'update_virtual_display_settings', 'activate_virtual_display_hidpi', 'list_virtual_displays', 'set_display_mode',
  ]
  for (const type of displayTypes) {
    assert.equal((await agent.sendHelperCommand({ type })).via, 'async', `${type} must not run on the main thread`)
  }
  for (const type of ['mouse_move', 'ping', 'get_audio_state']) {
    assert.equal((await agent.sendHelperCommand({ type })).via, 'sync', `${type} stays synchronous`)
  }
  assert.deepEqual(calls.filter((c) => c[0] === 'sync').map((c) => c[1]), ['mouse_move', 'ping', 'get_audio_state'])
  // An addon built before executeCommandAsync existed still works.
  delete agent.nativeAddon.executeCommandAsync
  assert.equal((await agent.sendHelperCommand({ type: 'remove_virtual_display' })).via, 'sync')
}

function runNode(script, { env = {}, killAfterMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const killer = setTimeout(() => child.kill('SIGKILL'), killAfterMs)
    child.on('close', (code, signal) => {
      clearTimeout(killer)
      resolve({ code, signal, out, err, elapsed: Date.now() - t0 })
    })
  })
}

const EXIT_CHILD_PRELUDE = `
  const { createExitCleanupController } = require(${JSON.stringify(path.join(ROOT, 'electron/exitCleanup.cjs'))})
  const { HostAgent } = require(${JSON.stringify(path.join(ROOT, 'electron/hostAgent.cjs'))})
  const agent = new HostAgent({ appRoot: ${JSON.stringify(ROOT)} })
  const t0 = Date.now()
  const ctrl = createExitCleanupController({
    timeoutMs: 400,
    log: () => {},
    runSteps: async () => {
      await agent.removeVirtualDisplay(7)
      await agent.dispose()
    },
    onComplete: () => {
      console.log(JSON.stringify({ timedOut: ctrl.didTimeout(), elapsed: Date.now() - t0 }))
      process.exit(0)
    },
  })
`

async function testExitDeadlineWithBlockedDisplayWork() {
  // Stand-in addon: the synchronous entry blocks the calling thread the way CGCompleteDisplayConfiguration does when
  // the window server hangs; the asynchronous entry is the work parked on another thread, never answering. If the
  // display removal went through the synchronous entry, no timer could run and the child would sit there for 20 s.
  const res = await runNode(`${EXIT_CHILD_PRELUDE}
    agent.nativeAddonTried = true
    agent.nativeAddon = {
      executeCommand: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); return '{"ok":true}' },
      executeCommandAsync: () => new Promise(() => {}),
    }
    ctrl.handleSignal('SIGTERM')
  `)
  assert.equal(res.code, 0, `child must exit on its own: ${JSON.stringify(res)}`)
  const report = JSON.parse(res.out.trim())
  assert.equal(report.timedOut, true)
  assert.ok(report.elapsed >= 350 && report.elapsed < 1500, `deadline was 400ms, cleanup returned after ${report.elapsed}ms`)
  assert.ok(res.elapsed < 4000, `process exit took ${res.elapsed}ms`)
}

function findNodeHeaders() {
  const candidates = [
    path.join(path.dirname(process.execPath), '..', 'include', 'node'),
    '/opt/homebrew/include/node',
    '/usr/local/include/node',
  ]
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'node_api.h'))) || null
}

async function testRealAddonExitDeadline() {
  // macOS only: builds the real addon and blocks its display queue (a test hook that sleeps; no display is created),
  // then checks the same deadline, the environment-exit hook's bounded wait included.
  if (process.platform !== 'darwin') {
    console.log('exit-cleanup.test.mjs: real-addon exit deadline skipped (macOS only)')
    return
  }
  const headers = findNodeHeaders()
  if (!headers || spawnSync('clang++', ['--version']).status !== 0) {
    console.log('exit-cleanup.test.mjs: real-addon exit deadline skipped (clang++ or Node headers not found)')
    return
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-addon-'))
  try {
    const addonPath = path.join(tmp, 'easyremote_input.node')
    const build = spawnSync('clang++', [
      '-std=c++17', '-O1', '-mmacosx-version-min=13.0', '-ObjC++', '-fobjc-arc', '-shared', '-undefined', 'dynamic_lookup',
      `-I${headers}`, path.join(ROOT, 'native/macos/easyremote_input_addon.mm'), '-o', addonPath,
      '-framework', 'ApplicationServices', '-framework', 'AppKit', '-framework', 'CoreFoundation',
      '-framework', 'CoreAudio', '-framework', 'IOKit',
    ], { encoding: 'utf8' })
    assert.equal(build.status, 0, `the addon must compile:\n${build.stderr}`)

    const res = await runNode(`${EXIT_CHILD_PRELUDE}
      agent.getAddonPath = () => ${JSON.stringify(addonPath)}
      ;(async () => {
        const addon = agent.loadNativeAddon()
        if (typeof addon.executeCommandAsync !== 'function') throw new Error('executeCommandAsync missing')
        const listed = await agent.sendHelperCommand({ type: 'list_virtual_displays' })
        const refused = JSON.parse(await addon.executeCommandAsync(JSON.stringify({ type: 'mouse_move' })))
        const refusedText = JSON.parse(await addon.executeCommandAsync(JSON.stringify({ type: 'text_input', text: 'virtual_display' })))
        console.error(JSON.stringify({ listed, refused, refusedText }))
        void addon.executeCommandAsync(JSON.stringify({ type: 'debug_block_display_queue', ms: 30000 }))
        ctrl.handleSignal('SIGTERM')
      })()
    `, { env: { POLARIS_ADDON_TEST_HOOKS: '1' } })
    assert.equal(res.code, 0, `child must exit on its own: ${JSON.stringify(res)}`)
    const pre = JSON.parse(res.err.trim().split('\n').pop())
    assert.deepEqual(pre.listed, { displays: [], count: 0, ok: true })
    assert.equal(pre.refused.error, 'async_unsupported_command', 'input commands are not run on the display queue')
    assert.equal(pre.refusedText.error, 'async_unsupported_command', 'text payloads mentioning virtual_display must not route to the display queue')
    const report = JSON.parse(res.out.trim())
    assert.equal(report.timedOut, true)
    assert.ok(report.elapsed < 1500, `deadline was 400ms, cleanup returned after ${report.elapsed}ms`)
    // 400 ms deadline + at most 2 s in the addon's environment-exit hook, with the queue blocked for 30 s.
    assert.ok(res.elapsed < 6000, `process exit took ${res.elapsed}ms`)

    // P1-a live N-API test: terminate worker_threads while display-queue work is returning across env teardown
    // (exercises napi_closing without calling napi_release_threadsafe_function after closing).
    const workerRes = await runNode(`
      const { Worker } = require('node:worker_threads')
      const addonPath = ${JSON.stringify(addonPath)}
      ;(async () => {
        for (const ms of [0, 5, 10, 15, 25, 40, 0, 5, 15, 30]) {
          const w = new Worker(\`
            const { parentPort, workerData } = require('node:worker_threads')
            const addon = require(workerData.addonPath)
            parentPort.postMessage('started')
            void addon.executeCommandAsync(JSON.stringify({ type: 'debug_block_display_queue', ms: workerData.ms }))
          \`, { eval: true, workerData: { addonPath, ms } })
          await new Promise((resolve) => w.once('message', resolve))
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, ms - 2)))
          await w.terminate()
        }
        console.log('WORKER_TEARDOWN_OK')
      })().catch((err) => { console.error(err); process.exit(1) })
    `, { env: { POLARIS_ADDON_TEST_HOOKS: '1' } })
    assert.equal(workerRes.code, 0, `worker teardown must not crash on napi_closing: ${JSON.stringify(workerRes)}`)
    assert.ok(workerRes.out.includes('WORKER_TEARDOWN_OK'), `unexpected worker output: ${JSON.stringify(workerRes)}`)

    // Round-4 P2: drive the REAL production mirror_to_virtual_display A -> B switch entry point with an injected
    // restore failure; assert B is not configured, A stays intact, and retrying after clearing the failure succeeds.
    const mirrorSwitchRes = await runNode(`
      const assert = require('node:assert/strict')
      const addon = require(${JSON.stringify(addonPath)})
      const call = async (cmd) => JSON.parse(await addon.executeCommandAsync(JSON.stringify(cmd)))
      ;(async () => {
        const seeded = await call({ type: 'debug_mirror_test_state', action: 'seed', a: 1001, b: 1002, failRestore: true })
        assert.equal(seeded.ok, true)
        assert.equal(seeded.mirrorMaster, 1001)

        const failedSwitch = await call({ type: 'mirror_to_virtual_display', displayId: 1002 })
        assert.equal(failedSwitch.ok, false, 'A->B switch must fail when restoring A fails')
        assert.equal(failedSwitch.error, 'mirror_restore_failed')
        assert.equal(failedSwitch.mirrorMaster, 1001)

        const afterFail = await call({ type: 'debug_mirror_test_state', action: 'inspect' })
        assert.equal(afterFail.restoreCalls, 1)
        assert.equal(afterFail.mirrorOnCalls, 0, 'new primary B must not be configured when restore failed')
        assert.equal(afterFail.mirrorMaster, 1001, 'old primary A must remain recorded for retry')
        assert.equal(afterFail.mirroredCount, 1)

        await call({ type: 'debug_mirror_test_state', action: 'set_fail_restore', failRestore: false })
        const retried = await call({ type: 'mirror_to_virtual_display', displayId: 1002 })
        assert.equal(retried.ok, true, 'retry must succeed once restore succeeds')
        assert.equal(retried.displayId, 1002)

        const afterRetry = await call({ type: 'debug_mirror_test_state', action: 'inspect' })
        assert.equal(afterRetry.restoreCalls, 2)
        assert.equal(afterRetry.mirrorOnCalls, 1)
        assert.equal(afterRetry.lastMirrored, 1002)
        assert.equal(afterRetry.mirrorMaster, 1002)

        await call({ type: 'debug_mirror_test_state', action: 'reset' })
        console.log('ADDON_MIRROR_SWITCH_RETRY_OK')
      })().catch((err) => { console.error(err); process.exit(1) })
    `, { env: { POLARIS_ADDON_TEST_HOOKS: '1' } })
    assert.equal(mirrorSwitchRes.code, 0, `production A->B mirror switch test failed: ${JSON.stringify(mirrorSwitchRes)}`)
    assert.ok(mirrorSwitchRes.out.includes('ADDON_MIRROR_SWITCH_RETRY_OK'), `unexpected output: ${JSON.stringify(mirrorSwitchRes)}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// hostAgent: one deadline for dispose(), screenshot children, pending renderer starts.
// ---------------------------------------------------------------------------------------------------------------

async function withPlatform(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...desc, value: platform })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', desc)
  }
}

async function testDisposeSharesOneDeadline() {
  const agent = new HostAgent({ appRoot: ROOT })
  const order = []
  const helper = makeFakeProc({ exitOnSignal: false })
  agent.helperProc = helper
  const engine = makeFakeProc({ exitOnSignal: false })
  agent.mediaEngineProcs.add(engine)
  const shot = makeFakeProc({ exitOnSignal: false })
  agent.ephemeralProcs.add(shot)
  agent.subsystemsPromise = Promise.resolve({
    tmux: { dispose: () => order.push('tmux') },
    chrome: { dispose: () => { order.push('chrome:start'); return new Promise(() => {}) } },
    pluginManager: { dispose: () => order.push('plugins') },
    localLanHost: { dispose: () => order.push('lan') },
    nasMounts: { unmountAll: () => { order.push('nas:start'); return new Promise(() => {}) } },
  })
  const t0 = Date.now()
  await agent.dispose({ timeoutMs: 700 })
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 650 && elapsed < 1200, `dispose must end at its deadline (700ms), took ${elapsed}ms`)
  // Chrome and the NAS mounts never answered, and nothing waited for them: both were started, and the helper got its
  // TERM straight away and its KILL long before the deadline.
  assert.deepEqual(order.slice().sort(), ['chrome:start', 'lan', 'nas:start', 'plugins', 'tmux'])
  assert.deepEqual(helper.signals, ['SIGTERM', 'SIGKILL'])
  assert.ok(helper.signalTimes[0] - t0 < 150, `helper SIGTERM came ${helper.signalTimes[0] - t0}ms in`)
  assert.ok(helper.signalTimes[1] - t0 < 600, `helper SIGKILL came ${helper.signalTimes[1] - t0}ms in`)
  assert.deepEqual(shot.signals, ['SIGKILL'])
  assert.deepEqual(engine.signals, ['SIGKILL'], 'an engine that outlived its stop is killed before dispose returns')
  assert.equal(agent.helperProc, null)
}

async function testScreenshotTimeoutKeepsChildReachable() {
  await withPlatform('darwin', async () => {
    const agent = new HostAgent({ appRoot: ROOT })
    agent.getMediaEnginePath = () => process.execPath
    agent.screenshotTimeoutMs = 30
    const child = makeFakeProc({ exitOnSignal: false }) // ignores SIGTERM
    agent.spawnMediaEngine = () => child
    const res = await agent.captureScreenshotNative({})
    assert.deepEqual(res, { ok: false, error: 'native_screenshot_timeout' })
    assert.deepEqual(child.signals, ['SIGTERM'])
    assert.equal(agent.ephemeralProcs.has(child), true, 'a child that is still alive stays where dispose() finds it')
    // dispose() reaches it.
    await agent.dispose({ timeoutMs: 200 })
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'])

    // Without dispose(): the child that ignores SIGTERM is killed after the grace period, and leaves the set only
    // when it has exited.
    const agent2 = new HostAgent({ appRoot: ROOT })
    agent2.getMediaEnginePath = () => process.execPath
    agent2.screenshotTimeoutMs = 30
    const child2 = makeFakeProc({ exitOnSignal: false })
    agent2.spawnMediaEngine = () => child2
    await agent2.captureScreenshotNative({})
    assert.equal(agent2.ephemeralProcs.has(child2), true)
    await new Promise((r) => setTimeout(r, 1150))
    assert.deepEqual(child2.signals, ['SIGTERM', 'SIGKILL'])
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(agent2.ephemeralProcs.has(child2), false)
  })
}

async function testRendererLossCancelsPendingStart() {
  await withPlatform('darwin', async () => {
    const agent = new HostAgent({ appRoot: ROOT })
    agent.getMediaEnginePath = () => process.execPath
    const spawned = []
    agent.spawnMediaEngine = (_bin, args) => {
      const proc = makeFakeProc()
      spawned.push({ args, proc })
      return proc
    }
    // main-remote runs and takes its time to stop; the TV's stream runs too.
    const remoteProc = makeFakeProc({ exitOnSignal: false })
    agent.mediaStreams.set('main-remote', { proc: remoteProc, streamId: 'main-remote' })
    const tvProc = makeFakeProc()
    agent.mediaStreams.set('tvr_live', { proc: tvProc, streamId: 'tvr_live' })
    agent.tvControl = { sid: 'tv1', streamId: 'tvr_live', state: {}, displayId: 1, fingerprint: 'fp', startedAt: Date.now() }

    // The renderer starts main-audio: the start waits for main-remote to stop. At this point the new stream is
    // neither running nor stopping, only pending.
    const start = agent.startNativeMediaStream({ streamId: 'main-audio', audioOnly: true, owner: 'renderer' })
    await Promise.resolve()
    assert.equal(agent.mediaStreams.has('main-audio'), false)
    assert.equal(agent.stoppingMediaPromises.has('main-audio'), false)
    assert.equal(agent.pendingMediaStarts.get('main-audio')?.owner, 'renderer')

    // The renderer is lost before main-remote has finished stopping.
    const lost = await agent.stopRendererMediaStreams()
    assert.ok(lost.stopped.includes('main-audio'), 'the pending start is part of the renderer cleanup')
    assert.ok(lost.stopped.includes('main-remote'))
    assert.deepEqual(await start, { ok: false, error: 'superseded_before_spawn' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(spawned.length, 0, 'no engine may start after the renderer cleanup')
    assert.equal(agent.mediaStreams.has('main-audio'), false)
    assert.equal(agent.pendingMediaStarts.size, 0)
    // The TV's stream is untouched.
    assert.equal(agent.mediaStreams.has('tvr_live'), true)
    assert.deepEqual(tvProc.signals, [])

    // A pending start of the main process's own (TV control) is not the renderer's to cancel.
    let releaseOwnStop = null
    const realStop = agent.stopNativeMediaStream.bind(agent)
    agent.stopNativeMediaStream = (id, opts = {}) =>
      id === 'tvr_next' && opts.bumpGen === false ? new Promise((r) => { releaseOwnStop = () => r({ ok: true }) }) : realStop(id, opts)
    const tvStart = agent.startNativeMediaStream({ streamId: 'tvr_next', audioOnly: true })
    await Promise.resolve()
    assert.equal(agent.pendingMediaStarts.get('tvr_next')?.owner, 'main')
    const lostAgain = await agent.stopRendererMediaStreams()
    assert.ok(!lostAgain.stopped.includes('tvr_next'))
    assert.ok(!lostAgain.stopped.includes('tvr_live'))
    releaseOwnStop()
    const tvRes = await tvStart
    assert.equal(tvRes?.ok, true, JSON.stringify(tvRes))
    assert.equal(spawned.length, 1)
    assert.equal(agent.mediaStreams.has('tvr_next'), true)
    assert.equal(agent.pendingMediaStarts.size, 0)
    agent.stopNativeMediaStream = realStop
    agent.tvControl = null
    await agent.dispose({ timeoutMs: 600 })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// scripts/ios-probe-harness.mjs: a signal never lets the harness exit ahead of the probe child.
// ---------------------------------------------------------------------------------------------------------------

async function testHarnessWaitsForProbeChild() {
  if (process.platform === 'win32') {
    console.log('exit-cleanup.test.mjs: probe harness signal test skipped (POSIX signals)')
    return
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-harness-'))
  const pidFile = path.join(tmp, 'probe.pid')
  // Stand-in for `swift run polaris-probe`: ignores SIGTERM, so only the harness's SIGKILL ends it.
  const fakeProbe = path.join(tmp, 'fake-probe')
  fs.writeFileSync(fakeProbe, `#!${process.execPath}
process.on('SIGTERM', () => {})
process.on('SIGINT', () => {})
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)
`)
  fs.chmodSync(fakeProbe, 0o755)
  let probePid = 0
  try {
    const harness = spawn(process.execPath, [path.join(ROOT, 'scripts/ios-probe-harness.mjs')], {
      env: { ...process.env, POLARIS_PROBE_COMMAND: fakeProbe },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    harness.stderr.on('data', (d) => { stderr += d })
    const exited = new Promise((resolve) => harness.once('close', (code, signal) => resolve({ code, signal })))
    const deadline = Date.now() + 15000
    while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) {
      if (Date.now() > deadline || harness.exitCode !== null) {
        harness.kill('SIGKILL')
        throw new Error(`harness did not start its probe child: ${stderr}`)
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    probePid = Number(fs.readFileSync(pidFile, 'utf8'))
    const alive = (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    assert.equal(alive(probePid), true)

    const t0 = Date.now()
    harness.kill('SIGTERM')
    // A second signal while the child still ignores SIGTERM must not make the harness exit past it.
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(harness.exitCode, null, 'harness must still be waiting for the probe child')
    harness.kill('SIGINT')
    const killer = setTimeout(() => harness.kill('SIGKILL'), 10000)
    const res = await exited
    clearTimeout(killer)
    const elapsed = Date.now() - t0
    assert.equal(alive(probePid), false, 'the probe child must be gone by the time the harness has exited')
    assert.equal(res.code, 130, `harness exit: ${JSON.stringify(res)} ${stderr}`)
    assert.ok(elapsed >= 450, `harness exited ${elapsed}ms after the signal, before the SIGKILL grace period ended`)
    probePid = 0
  } finally {
    if (probePid) {
      try { process.kill(probePid, 'SIGKILL') } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// scripts/virtual-display-host-repro.cjs: failed second-instance startup runs cleanup once and exits non-zero.
// ---------------------------------------------------------------------------------------------------------------

async function testReproFailedStartCleansUpOnceAndExitsNonZero() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-repro-fail-'))
  try {
    const preloadPath = path.join(tmp, 'stub-electron-and-addon.cjs')
    fs.writeFileSync(preloadPath, `
      const Module = require('node:module')
      const fs = require('node:fs')
      const origLoad = Module._load
      const stats = { removeCalls: 0, userData: null, exitCodes: [] }
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') {
          return {
            app: {
              setPath: (_k, p) => { stats.userData = p },
              whenReady: () => Promise.resolve(),
              exit: (code) => {
                stats.exitCodes.push(code)
                fs.writeFileSync(process.env.REPRO_STATS_FILE, JSON.stringify({
                  ...stats,
                  userDataExistsAtExit: stats.userData ? fs.existsSync(stats.userData) : null,
                }))
                process.exit(code)
              },
            },
            BrowserWindow: class { constructor() { throw new Error('BrowserWindow must not open when foreign startup fails') } },
            ipcMain: { handle: () => {}, setMaxListeners: () => {} },
            screen: { getPrimaryDisplay: () => ({ id: 1 }), getAllDisplays: () => [], on: () => {} },
            desktopCapturer: { getSources: async () => [] },
            clipboard: { readText: () => '', writeText: () => {} },
            shell: { openExternal: () => {} },
          }
        }
        if (typeof request === 'string' && request.endsWith('easyremote_input.node')) {
          return {
            executeCommandAsync: async (raw) => {
              const cmd = JSON.parse(raw)
              if (cmd.type === 'remove_virtual_display') stats.removeCalls++
              return JSON.stringify({ ok: true })
            },
            executeCommand: (raw) => {
              const cmd = JSON.parse(raw)
              if (cmd.type === 'remove_virtual_display') stats.removeCalls++
              return JSON.stringify({ ok: true })
            },
          }
        }
        return origLoad.apply(this, arguments)
      }
    `)

    for (const scenario of ['create-failed', 'startup-timeout']) {
      const statsFile = path.join(tmp, `stats-${scenario}.json`)
      const fakeForeign = path.join(tmp, `fake-node-${scenario}`)
      const pidFile = path.join(tmp, `foreign-${scenario}.pid`)
      if (process.platform === 'win32') continue
      if (scenario === 'create-failed') {
        fs.writeFileSync(fakeForeign, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.stdout.write(JSON.stringify({ ok: false, error: 'create_failed' }) + '\\n')
setInterval(() => {}, 1000)
`)
      } else {
        fs.writeFileSync(fakeForeign, `#!${process.execPath}
process.on('SIGTERM', () => {})
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)
`)
      }
      fs.chmodSync(fakeForeign, 0o755)
      let foreignReaped = false
      try {
        const child = spawn(process.execPath, ['-r', preloadPath, path.join(ROOT, 'scripts/virtual-display-host-repro.cjs')], {
          env: {
            ...process.env,
            NODE_BINARY: fakeForeign,
            REPRO_STATS_FILE: statsFile,
            POLARIS_REPRO_FOREIGN_TIMEOUT_MS: scenario === 'create-failed' ? '3000' : '500',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => { out += d })
        child.stderr.on('data', (d) => { err += d })
        const killer = setTimeout(() => child.kill('SIGKILL'), 6000)
        const exited = await new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })))
        clearTimeout(killer)

        assert.equal(exited.signal, null, `${scenario}: repro must exit via app.exit, not hang (${out} ${err})`)
        assert.ok(exited.code !== 0, `${scenario}: repro must exit non-zero, got ${exited.code}`)
        const expectedError =
          scenario === 'create-failed'
            ? 'two_instance_setup_failed: foreign_create_failed'
            : 'two_instance_setup_failed: foreign_startup_timeout'
        assert.ok(
          err.includes(expectedError),
          `${scenario}: expected failure reason "${expectedError}", got stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err)}`
        )
        const stats = JSON.parse(fs.readFileSync(statsFile, 'utf8'))
        assert.equal(stats.removeCalls, 1, `${scenario}: cleanup must run exactly once, got ${stats.removeCalls}`)
        assert.equal(stats.userDataExistsAtExit, false, `${scenario}: userData dir must be removed before exit`)
        assert.deepEqual(stats.exitCodes, [2], `${scenario}: app.exit must be called once with non-zero code`)
        assert.equal(fs.existsSync(pidFile), true, `${scenario}: foreign child must actually start and write PID file`)
        const foreignPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
        assert.ok(Number.isInteger(foreignPid) && foreignPid > 0, `${scenario}: invalid foreign child PID ${foreignPid}`)
        let alive = false
        try { process.kill(foreignPid, 0); alive = true } catch {}
        assert.equal(alive, false, `${scenario}: foreign child must be killed before repro exits`)
        foreignReaped = true
      } finally {
        if (!foreignReaped && fs.existsSync(pidFile)) {
          const pid = Number(fs.readFileSync(pidFile, 'utf8').trim())
          if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, 'SIGKILL') } catch {}
          }
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

await testBeforeQuitDefersUntilCleanupFinishes()
await testShutdownTimeoutCapsHungCleanup()
await testSecondSignalForcesExit()
await testHostAgentCleanupMethods()
await testVirtualDisplaySlots()
await testDisplayCommandsUseAsyncAddonPath()
await testExitDeadlineWithBlockedDisplayWork()
await testRealAddonExitDeadline()
await testDisposeSharesOneDeadline()
await testScreenshotTimeoutKeepsChildReachable()
await testRendererLossCancelsPendingStart()
await testHarnessWaitsForProbeChild()
await testReproFailedStartCleansUpOnceAndExitsNonZero()
testNativeAndWiringContracts()
console.log('exit-cleanup.test.mjs: PASS')
