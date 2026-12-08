'use strict'
/**
 * Bounded, idempotent graceful-shutdown coordinator for the Electron main process.
 *
 * Electron does not await an async `before-quit` listener: unless the listener calls
 * `event.preventDefault()` and re-triggers `app.quit()` after cleanup finishes, the process
 * exits at the first `await` and leaves media engines, virtual displays, Chrome CDP, and
 * helper processes behind. POSIX signals (`SIGINT` / `SIGTERM`) also skip `before-quit`
 * unless explicitly routed through the same cleanup path.
 */

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000

function createExitCleanupController({
  runSteps,
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  onComplete = () => {},
  onForceExit = () => {},
  log = (...args) => console.warn(...args),
} = {}) {
  let done = false
  let running = false
  let activePromise = null
  let timedOut = false

  function run(reason = 'quit') {
    if (activePromise) return activePromise
    running = true
    activePromise = (async () => {
      let timer = null
      try {
        await Promise.race([
          Promise.resolve()
            .then(() => runSteps?.(reason))
            .catch((err) => {
              log(`[Polaris ExitCleanup] cleanup step error (${reason}):`, err?.message || err)
            }),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              timedOut = true
              log(`[Polaris ExitCleanup] cleanup timed out after ${timeoutMs}ms (${reason})`)
              resolve()
            }, Math.max(50, Number(timeoutMs) || DEFAULT_SHUTDOWN_TIMEOUT_MS))
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
        done = true
        running = false
      }
      return { ok: true, reason, timedOut }
    })()
    return activePromise
  }

  function handleBeforeQuit(event) {
    if (done) return false
    event?.preventDefault?.()
    if (!running) {
      void run('before-quit').then(() => {
        onComplete('before-quit')
      })
    }
    return true
  }

  function handleSignal(signal = 'SIGTERM') {
    if (running && !done) {
      onForceExit(signal)
      return 'forced'
    }
    if (done) {
      onComplete(signal)
      return 'already-done'
    }
    void run(signal).then(() => {
      onComplete(signal)
    })
    return 'started'
  }

  return {
    run,
    handleBeforeQuit,
    handleSignal,
    isDone: () => done,
    isRunning: () => running,
    didTimeout: () => timedOut,
  }
}

module.exports = {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createExitCleanupController,
}
