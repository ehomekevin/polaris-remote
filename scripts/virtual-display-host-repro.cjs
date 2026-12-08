/**
 * Live repro for the 2026-12-06 macOS host crash around controller virtual displays (macOS only, real displays).
 *
 * Runs the host's real main-process IPC handlers (electron/ipc/registerIpcHandlers.cjs), the real preload bridge and
 * the real native addon in an isolated Electron instance (own userData; it does not touch a running Polaris), and
 * plays what the native iOS controller does, several sessions back to back:
 *
 *   create_virtual_display {540×1168 @120 hiDPI, mirrorHost}  → the offer: getCaptureSourceId() + getUserMedia
 *   → switch_virtual_display_mode portrait → landscape → portrait (the phone rotates), re-capturing each time
 *   → every second session: create_virtual_display again without removing (the old one must be released)
 *   → hold → remove_virtual_display → session:close (the host stops its capture) → next session at once
 *
 * With mirrorHost the physical displays mirror the phone-shaped display for the session (your screen shows the
 * mirrored desktop for a few seconds per session), the offer must capture that display, and the original main
 * display must be back at the end.
 *
 * Meanwhile the page keeps starting and stopping extra desktop captures (each one builds and frees a WebRTC
 * DesktopConfigurationMonitor, the object the original crash dereferenced after free), and a second process holds a
 * Polaris-identity virtual display of its own (a second host instance; that used to make creation fail and the
 * addon then crash in objc_release).
 *
 *   npm run build:native            # native/bin/easyremote_input.node
 *   npx electron scripts/virtual-display-host-repro.cjs [--sessions=6] [--churn=3]
 *
 * Exits 0 when every session created its display, answered the offer (capture source + live track) within the
 * budget from the mirrored display, rotated it (still the main display, capture frames in the new orientation),
 * and removed it, the original main display is back, and nothing crashed. A crash shows up as the process dying (exit 139 / SIGSEGV report).
 */
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const { app, BrowserWindow, ipcMain, screen } = require('electron')

const ROOT = path.resolve(__dirname, '..')
const arg = (name, def) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? Number(hit.slice(name.length + 3)) : def
}
const SESSIONS = arg('sessions', 6)
const CHURN = arg('churn', 3)
const OFFER_BUDGET_MS = arg('offerBudgetMs', 15000)
const HOLD_MS = arg('holdMs', 1500)
const ROTATIONS = arg('rotate', 1) ? [[1168, 540], [540, 1168]] : []

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-vd-repro-'))
app.setPath('userData', userData)
const t0 = Date.now()
const log = (...a) => console.log(`[vd-repro +${((Date.now() - t0) / 1000).toFixed(2)}s]`, ...a)

const addon = require(path.join(ROOT, 'native', 'bin', 'easyremote_input.node'))
const hostAgent = {
  sendHelperCommand: async (cmd) => JSON.parse(addon.executeCommand(JSON.stringify(cmd))),
}

const FOREIGN_START_TIMEOUT_MS = Math.max(50, Number(process.env.POLARIS_REPRO_FOREIGN_TIMEOUT_MS) || 10000)
const REMOVE_DISPLAY_TIMEOUT_MS = 3000
const FOREIGN_TERM_GRACE_MS = 500
const FOREIGN_KILL_WAIT_MS = 2000

let activeForeignChild = null
let activeForeignClosed = null

function holdForeignVirtualDisplay() {
  // A second "host" process with its own Polaris virtual display, alive for the whole run.
  const code = `
    const a = require(${JSON.stringify(path.join(ROOT, 'native', 'bin', 'easyremote_input.node'))})
    const r = JSON.parse(a.executeCommand(JSON.stringify({ type: 'create_virtual_display', width: 1920, height: 1080 })))
    process.stdout.write(JSON.stringify(r) + '\\n')
    process.stdin.on('data', () => {}); process.stdin.on('end', () => process.exit(0))
    setTimeout(() => process.exit(0), 10 * 60 * 1000)`
  const child = spawn(process.env.NODE_BINARY || 'node', ['-e', code], { stdio: ['pipe', 'pipe', 'inherit'] })
  // Register the child immediately after spawn so a signal during startup still reaps it.
  activeForeignChild = child
  activeForeignClosed = new Promise((closed) => {
    child.once('close', closed)
    child.once('error', closed)
  })
  return new Promise((resolve) => {
    let settled = false
    let buf = ''
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    const timer = setTimeout(() => {
      log(`foreign virtual display startup timed out after ${FOREIGN_START_TIMEOUT_MS}ms`)
      finish({ ok: false, error: 'foreign_startup_timeout' })
    }, FOREIGN_START_TIMEOUT_MS)
    child.stdout.on('data', (d) => {
      if (settled) return
      buf += String(d)
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const line = buf.slice(0, nl).trim()
      log('foreign virtual display:', line)
      try {
        const parsed = JSON.parse(line)
        if (parsed && parsed.ok === true && Number(parsed.displayId) > 0) {
          finish({ ok: true, child, result: parsed })
        } else {
          finish({ ok: false, error: 'foreign_create_failed', result: parsed })
        }
      } catch (err) {
        finish({ ok: false, error: `foreign_invalid_json: ${err?.message || err}`, raw: line })
      }
    })
    child.once('close', (code, signal) => finish({ ok: false, error: `foreign_exited_${code ?? signal ?? 'unknown'}` }))
    child.once('error', (err) => finish({ ok: false, error: err?.message || String(err) }))
  })
}

const PAGE = `<!doctype html><meta charset="utf-8"><body><script>
  const n = window.easyRemoteNative
  let stream = null
  window.offer = async () => {
    // webrtcSession.handleOfferAsHost: source id for the selected monitor, then the desktop track
    const src = await n.getCaptureSourceId()
    if (!src.ok || !src.sourceId) return { ok: false, src }
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
      chromeMediaSource: 'desktop', chromeMediaSourceId: src.sourceId, maxWidth: 3840, maxHeight: 3840, maxFrameRate: 60 } } })
    const t = stream.getVideoTracks()[0]
    return { ok: t.readyState === 'live', sourceId: src.sourceId }
  }
  // webrtcSession.switchHostCaptureDisplay after a mode switch: a new desktop track at the display's new size. Same
  // source: the old capture is released first, or Chromium hands back the running device at the old size.
  window.recapture = async () => {
    const old = stream
    old && old.getTracks().forEach((t) => t.stop())
    const res = await window.offer()
    old && old.getTracks().forEach((t) => t.stop())
    if (!res.ok) return res
    const v = document.createElement('video')
    v.muted = true
    v.srcObject = stream
    await v.play()
    await new Promise((r) => setTimeout(r, 400))
    return { ...res, frameWidth: v.videoWidth, frameHeight: v.videoHeight }
  }
  window.closeSession = () => { stream && stream.getTracks().forEach((t) => t.stop()); stream = null; return true }
  window.captures = 0
  window.churn = (id, k) => {
    for (let i = 0; i < k; i++) (async () => { for (;;) {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
          chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxWidth: 1280, maxHeight: 1280, maxFrameRate: 30 } } })
        await new Promise((r) => setTimeout(r, 20 + Math.random() * 60))
        s.getTracks().forEach((t) => t.stop()); window.captures++
      } catch { await new Promise((r) => setTimeout(r, 50)) }
    } })()
    return true
  }
</script>`

async function stopForeignChild() {
  const child = activeForeignChild
  const closed = activeForeignClosed
  activeForeignChild = null
  activeForeignClosed = null
  if (!child || !closed) return
  const alive = () => child.exitCode === null && child.signalCode === null
  const closedWithin = (ms) => {
    let timer = null
    return Promise.race([
      closed.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ]).finally(() => clearTimeout(timer))
  }
  try { child.stdin?.end?.() } catch {}
  if (alive()) {
    try { child.kill('SIGTERM') } catch {}
  }
  if (await closedWithin(FOREIGN_TERM_GRACE_MS)) return
  if (alive()) {
    try { child.kill('SIGKILL') } catch {}
  }
  await closedWithin(FOREIGN_KILL_WAIT_MS)
}

async function removeReproVirtualDisplayBounded() {
  const cmd = JSON.stringify({ type: 'remove_virtual_display' })
  if (typeof addon.executeCommandAsync === 'function') {
    let timer = null
    await Promise.race([
      Promise.resolve(addon.executeCommandAsync(cmd)).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(resolve, REMOVE_DISPLAY_TIMEOUT_MS)
      }),
    ]).finally(() => clearTimeout(timer))
    return
  }
  try {
    addon.executeCommand(cmd)
  } catch {
    // ignore
  }
}

let reproCleanupPromise = null
function cleanupReproResources() {
  if (!reproCleanupPromise) {
    reproCleanupPromise = (async () => {
      await Promise.allSettled([removeReproVirtualDisplayBounded(), stopForeignChild()])
      try {
        fs.rmSync(userData, { recursive: true, force: true })
      } catch {
        // ignore
      }
    })()
  }
  return reproCleanupPromise
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    void cleanupReproResources().finally(() => app.exit(130))
  })
}

async function main() {
  const { registerIpcHandlers } = require(path.join(ROOT, 'electron', 'ipc', 'registerIpcHandlers.cjs'))
  const activeVirtualDisplayIds = new Set()
  const noop = () => {}
  registerIpcHandlers({
    state: { selectedMonitorIndex: 0 },
    getMainWindow: () => null,
    getHostAgent: () => hostAgent,
    getEmbeddedDaemon: () => null,
    getEmbeddedService: () => null,
    getPrivacyWindows: () => [],
    activeVirtualDisplayIds,
    clipboardSyncSubscribers: new Set(),
    broadcastToRenderers: noop,
    openTerminalWindow: noop,
    openChromeWindow: noop,
    openDesktopWindow: noop,
    openPipWindow: noop,
    showPrivacyCurtain: noop,
    registerPrivacyUnlockHotkey: noop,
    ensureDrawOverlayWindow: noop,
    closeDrawOverlay: noop,
    updateClipboardMonitor: noop,
    syncSecondScreenWakeLock: noop,
    syncPowerSaveBlocker: noop,
    updateTrayStatus: noop,
    updater: null,
  })

  let failures = 0
  try {
    const foreign = await holdForeignVirtualDisplay()
    if (!foreign?.ok) {
      log('two-instance setup failed:', JSON.stringify(foreign))
      throw new Error(`two_instance_setup_failed: ${foreign?.error || 'unknown'}`)
    }
    const win = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(ROOT, 'electron', 'preload.cjs'), contextIsolation: true },
  })
  const pageFile = path.join(userData, 'host.html') // a file page: data: URLs get no navigator.mediaDevices
  fs.writeFileSync(pageFile, PAGE)
  await win.loadFile(pageFile)
  const page = (js) => win.webContents.executeJavaScript(js)
  if (CHURN > 0) await page(`window.churn(${JSON.stringify(`screen:${screen.getPrimaryDisplay().id}:0`)}, ${CHURN})`)

  // The page is the "renderer": invoke the same IPC channels hostRpcHandler.ts does for the controller's RPCs.
  const invoke = (channel, ...args) =>
    page(`window.easyRemoteNative.${channel}(${args.map((a) => JSON.stringify(a)).join(',')})`)
  const mainBefore = screen.getPrimaryDisplay().id
  for (let s = 1; s <= SESSIONS; s++) {
    const vd = await invoke('createVirtualDisplay', {
      width: 540, // computeMobileControllerDisplaySpec for a phone: 540 logical on the short side
      height: 1168,
      refreshRate: 120,
      hiDPI: true,
      mirrorHost: true,
      extraModes: [{ width: 1168, height: 540 }, { width: 648, height: 1404 }, { width: 1404, height: 648 }],
    })
    if (!vd?.ok || !vd.displayId) {
      failures++
      log(`session ${s}: create failed`, JSON.stringify(vd))
      continue
    }
    const started = Date.now()
    const offer = await Promise.race([
      page('window.offer()'),
      new Promise((r) => setTimeout(() => r({ ok: false, error: 'offer_timeout' }), OFFER_BUDGET_MS)),
    ])
    const offerMs = Date.now() - started
    if (!offer?.ok) failures++
    if (offer?.ok && vd.mirrored && offer.sourceId !== `screen:${vd.displayId}:0`) {
      failures++
      log(`session ${s}: offer captured ${offer.sourceId}, not the mirrored display ${vd.displayId}`)
    }
    log(
      `session ${s}: display ${vd.displayId} ${vd.logicalWidth || vd.width}×${vd.logicalHeight || vd.height}` +
        ` ${vd.pixelWidth}×${vd.pixelHeight}px mirrored=${Boolean(vd.mirrored)}` +
        ` | offer ${offer?.ok ? 'answered' : 'NOT answered'} in ${offerMs} ms (${offer?.sourceId || offer?.error})`
    )
    for (const [w, h] of ROTATIONS) {
      const sw = await invoke('switchVirtualDisplayMode', { displayId: vd.displayId, width: w, height: h, hiDPI: true, refreshRate: 120 })
      const shapeOk = sw?.ok && sw.logicalWidth === w && sw.logicalHeight === h
      const stillMain = screen.getPrimaryDisplay().id === vd.displayId
      const cap = await page('window.recapture()')
      const frameOk = cap?.ok && cap.frameWidth > 0 && cap.frameWidth > cap.frameHeight === w > h
      if (!shapeOk || (vd.mirrored && (!sw.mirrored || !stillMain || cap?.sourceId !== `screen:${vd.displayId}:0`)) || !frameOk) {
        failures++
      }
      log(
        `session ${s}: switch → ${w}×${h}: ${sw?.logicalWidth}×${sw?.logicalHeight} ${sw?.pixelWidth}×${sw?.pixelHeight}px` +
          ` mirrored=${Boolean(sw?.mirrored)} main=${stillMain} | capture ${cap?.sourceId} frame ${cap?.frameWidth}×${cap?.frameHeight}`
      )
    }
    let current = vd
    if (s % 2 === 0) {
      // The controller makes its display again without removing the old one (a phone recreating it): the old one
      // must be released, never left beside the desktop.
      const again = await invoke('createVirtualDisplay', { width: 540, height: 1168, refreshRate: 120, hiDPI: true, mirrorHost: true })
      const ids = screen.getAllDisplays().map((d) => d.id)
      const replaced = again?.ok && again.mirrored && !ids.includes(vd.displayId) && screen.getPrimaryDisplay().id === again.displayId
      if (!replaced) failures++
      log(`session ${s}: recreated → display ${again?.displayId}, old ${vd.displayId} ${ids.includes(vd.displayId) ? 'STILL ONLINE' : 'released'}`)
      if (again?.ok) current = again
    }
    await new Promise((r) => setTimeout(r, HOLD_MS))
    const rm = await invoke('removeVirtualDisplay', current.displayId)
    await page('window.closeSession()')
    if (!rm?.ok) failures++
  }
  await new Promise((r) => setTimeout(r, 3000)) // let the last deferred removal run
  if (screen.getPrimaryDisplay().id !== mainBefore) {
    failures++
    log(`main display is ${screen.getPrimaryDisplay().id}, expected ${mainBefore} back`)
  }
  const captures = await page('window.captures')
  log(`done: ${SESSIONS} sessions, ${captures} churn captures, ${failures} failures, still alive`)
  } finally {
    await cleanupReproResources()
  }
  app.exit(failures ? 1 : 0)
}

app.whenReady().then(() =>
  main().catch(async (err) => {
    console.error('[vd-repro] failed:', err)
    await cleanupReproResources()
    app.exit(2)
  })
)
ipcMain.setMaxListeners(50)
