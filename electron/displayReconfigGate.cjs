'use strict'

/**
 * Keeps macOS display reconfiguration and desktop-capture setup/teardown apart in time.
 *
 * Why: every desktop capture Chromium builds (desktopCapturer.getSources, getUserMedia chromeMediaSource=desktop)
 * creates a WebRTC DesktopConfigurationMonitor that registers a CGDisplayRegisterReconfigurationCallback and is freed
 * on a capture thread when the capture ends. SkyLight keeps delivering already-queued reconfiguration callbacks on the
 * main thread after CGDisplayRemoveReconfigurationCallback has returned on another thread (measured: up to ~95 ms
 * with an idle main thread, longer when it is busy). A monitor freed inside that window is called anyway → SIGSEGV
 * in DesktopConfigurationMonitor::DisplaysReconfigured (SkyLight displayWillConfigNotifyProc on CrBrowserMain), which
 * is how the host died on 2026-12-06 when an iOS controller created/removed its virtual display while the host was
 * starting and stopping captures.
 *
 * The gate serializes the host's own reconfigurations (virtual display create / mode switch / remove) and keeps a
 * settle period between them and capture-source enumeration. A removal is deferred so the session teardown that
 * follows it (stopping the stream) is finished before the display actually goes away.
 *
 * Electron-free and clock-injectable so it can be tested in plain Node.
 */

const DEFAULT_SETTLE_MS = 750
const DEFAULT_MAX_ENUM_WAIT_MS = 4000

function createDisplayReconfigGate(opts = {}) {
  const settleMs = Number.isFinite(opts.settleMs) ? opts.settleMs : DEFAULT_SETTLE_MS
  const maxEnumWaitMs = Number.isFinite(opts.maxEnumWaitMs) ? opts.maxEnumWaitMs : DEFAULT_MAX_ENUM_WAIT_MS
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms))
  const pollMs = Math.max(5, Math.min(50, Math.round(settleMs / 5) || 5))

  let reconfigQueue = Promise.resolve()
  let reconfigPending = 0
  let reconfigRunning = false
  let activeEnumerations = 0
  let lastReconfigAt = -Infinity
  let lastEnumerationAt = -Infinity
  let lastCaptureActivityAt = -Infinity

  const quietSince = (t) => now() - t >= settleMs

  async function waitUntil(cond, maxMs = Infinity) {
    const start = now()
    while (!cond()) {
      if (now() - start >= maxMs) return false
      await sleep(pollMs)
    }
    return true
  }

  /** Runs fn (which reconfigures displays) alone: after enumerations drain and capture activity has settled. */
  function runReconfig(fn, { delayMs = 0 } = {}) {
    reconfigPending += 1
    const task = reconfigQueue.then(async () => {
      try {
        if (delayMs > 0) await sleep(delayMs)
        await waitUntil(
          () => activeEnumerations === 0 && quietSince(lastEnumerationAt) && quietSince(lastCaptureActivityAt)
        )
        reconfigRunning = true
        try {
          return await fn()
        } finally {
          reconfigRunning = false
          lastReconfigAt = now()
        }
      } finally {
        reconfigPending -= 1
      }
    })
    reconfigQueue = task.catch(() => {})
    return task
  }

  /**
   * Runs fn (which builds desktop capturers, e.g. desktopCapturer.getSources) once no reconfiguration is queued or
   * running and the last one has settled. Waits at most maxEnumWaitMs so a long reconfiguration never starves capture.
   * With timeoutMs, resolves { timedOut: true } instead of hanging; the enumeration still counts as active until it
   * really settles, because its capturers are alive until then.
   */
  async function runEnumeration(fn, { timeoutMs = 0 } = {}) {
    await waitUntil(() => reconfigPending === 0 && !reconfigRunning && quietSince(lastReconfigAt), maxEnumWaitMs)
    activeEnumerations += 1
    const work = (async () => {
      try {
        return await fn()
      } finally {
        activeEnumerations -= 1
        lastEnumerationAt = now()
      }
    })()
    if (!(timeoutMs > 0)) return { timedOut: false, value: await work }
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
    })
    try {
      return await Promise.race([work.then((value) => ({ timedOut: false, value })), timeout])
    } finally {
      clearTimeout(timer)
      work.catch(() => {})
    }
  }

  /** A desktop capture was started or stopped elsewhere (e.g. a session teardown); reconfigurations wait it out. */
  function noteCaptureActivity() {
    lastCaptureActivityAt = now()
  }

  function snapshot() {
    return { reconfigPending, reconfigRunning, activeEnumerations, settleMs }
  }

  return { runReconfig, runEnumeration, noteCaptureActivity, snapshot }
}

/** One gate per process: the main-process virtual display handlers and every getSources caller share it. */
const displayReconfigGate = createDisplayReconfigGate()

const SCREEN_SOURCES_TIMEOUT_MS = 5000

/**
 * desktopCapturer.getSources({ types: ['screen'] }) through the gate. getSources can stall while displays are being
 * reconfigured (a host offer then never got answered); after timeoutMs this answers on macOS with source ids built
 * from the display list instead (`screen:<CGDirectDisplayID>:0`, the form getSources itself returns and
 * getUserMedia accepts). Synthesized sources carry no thumbnail.
 */
async function listScreenSourcesGated({
  desktopCapturer,
  screen,
  gate = displayReconfigGate,
  thumbnailSize = { width: 1, height: 1 },
  timeoutMs = SCREEN_SOURCES_TIMEOUT_MS,
  platform = process.platform,
}) {
  const res = await gate.runEnumeration(() => desktopCapturer.getSources({ types: ['screen'], thumbnailSize }), {
    timeoutMs,
  })
  if (!res.timedOut) return res.value
  if (platform !== 'darwin') throw new Error('desktopCapturer.getSources timed out')
  console.warn(`[EasyRemote Capture] getSources timed out after ${timeoutMs} ms; using display-list source ids`)
  return screen.getAllDisplays().map((d, i) => ({
    id: `screen:${d.id}:0`,
    name: `Screen ${i + 1}`,
    display_id: String(d.id),
    thumbnail: null,
    appIcon: null,
    synthesized: true,
  }))
}

module.exports = {
  createDisplayReconfigGate,
  displayReconfigGate,
  listScreenSourcesGated,
  DEFAULT_SETTLE_MS,
  SCREEN_SOURCES_TIMEOUT_MS,
}
