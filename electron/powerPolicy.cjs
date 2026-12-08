'use strict'

/**
 * Resolves the desired Electron powerSaveBlocker mode for Polaris.
 *
 * When idle (no active remote-control session and no active virtual display),
 * keep only 'prevent-app-suspension' (which acquires PreventUserIdleSystemSleep
 * on macOS, matching UURemote) rather than 'prevent-display-sleep'
 * (NoDisplaySleepAssertion) so macOS Universal Control and Display sleep
 * handshakes are not interfered with while Polaris simply sits open.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.preventSleepRequested=false]
 * @param {boolean} [opts.hasActiveSession=false]
 * @param {boolean} [opts.hasVirtualDisplay=false]
 * @returns {null | 'prevent-app-suspension' | 'prevent-display-sleep'}
 */
function resolvePowerSaveBlockerMode({
  preventSleepRequested = false,
  hasActiveSession = false,
  hasVirtualDisplay = false,
} = {}) {
  if (hasVirtualDisplay || (hasActiveSession && preventSleepRequested)) {
    return 'prevent-display-sleep'
  }
  if (preventSleepRequested) {
    return 'prevent-app-suspension'
  }
  return null
}

module.exports = { resolvePowerSaveBlockerMode }
