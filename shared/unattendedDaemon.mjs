import path from 'node:path'

export const DAEMON_LABEL = 'com.polaris.remote.daemon'
export const DAEMON_PLIST_PATH = '/Library/LaunchDaemons/com.polaris.remote.daemon.plist'

export function escapePlistXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Generates an Apple LaunchDaemon plist supporting Pre-login (`LoginWindow`) and Desktop (`Aqua`)
 * unattended host sessions so Polaris can accept remote connections before macOS user login and across lockscreen switches.
 */
export function buildLaunchDaemonPlist({
  label = DAEMON_LABEL,
  nodeBin = '/opt/homebrew/bin/node',
  appRoot = '/Applications/Polaris.app/Contents/Resources/app',
  entryScript = 'runtime/service.mjs',
  logDir = '/var/log/polaris-remote',
  extraArgs = ['--spawn-host', '--unattended'],
  sessionTypes = ['LoginWindow', 'Aqua'],
  throttleInterval = 5,
} = {}) {
  const cleanLabel = String(label || DAEMON_LABEL).trim()
  const cleanNode = String(nodeBin || '/opt/homebrew/bin/node').trim()
  const cleanRoot = String(appRoot || '/Applications/Polaris.app/Contents/Resources/app').trim()
  const cleanEntry = String(entryScript || 'runtime/service.mjs').trim()
  const entryPath = cleanEntry.startsWith('/') ? cleanEntry : path.posix.join(cleanRoot, cleanEntry)
  const cleanLogDir = String(logDir || '/var/log/polaris-remote').trim()
  const argsList = [
    cleanNode,
    entryPath,
    ...(Array.isArray(extraArgs) ? extraArgs.map((a) => String(a || '').trim()).filter(Boolean) : []),
  ]
  const cleanSessions =
    Array.isArray(sessionTypes) && sessionTypes.length > 0
      ? sessionTypes.map((s) => String(s || '').trim()).filter(Boolean)
      : ['LoginWindow', 'Aqua']

  const programArgsXml = argsList.map((a) => `    <string>${escapePlistXml(a)}</string>`).join('\n')
  const sessionXml =
    cleanSessions.length === 1
      ? `  <string>${escapePlistXml(cleanSessions[0])}</string>`
      : `  <array>\n${cleanSessions.map((s) => `    <string>${escapePlistXml(s)}</string>`).join('\n')}\n  </array>`

  const outLog = path.posix.join(cleanLogDir, 'daemon.out.log')
  const errLog = path.posix.join(cleanLogDir, 'daemon.err.log')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapePlistXml(cleanLabel)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    programArgsXml,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapePlistXml(cleanRoot)}</string>`,
    '  <key>LimitLoadToSessionType</key>',
    sessionXml,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '    <key>NetworkState</key>',
    '    <true/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    `  <integer>${Math.max(1, Number(throttleInterval) || 5)}</integer>`,
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapePlistXml(outLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapePlistXml(errLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/**
 * Parses `launchctl print system/<label>` or `launchctl list` output into a structured daemon state.
 */
export function parseLaunchctlStatus(output = '', { label = DAEMON_LABEL } = {}) {
  const cleanLabel = String(label || DAEMON_LABEL).trim()
  const raw = String(output || '')
  if (!raw.trim()) {
    return { label: cleanLabel, installed: false, running: false, pid: null, lastExitCode: null }
  }

  // `launchctl print system/<label>` format
  const printStateMatch = raw.match(/\bstate\s*=\s*([a-zA-Z0-9_-]+)/i)
  const printPidMatch = raw.match(/\bpid\s*=\s*(\d+)/i)
  const printExitMatch = raw.match(/\blast exit code\s*=\s*(-?\d+)/i)
  if (printStateMatch || printPidMatch) {
    const pid = printPidMatch ? Number(printPidMatch[1]) : null
    const running =
      Boolean(pid && pid > 0) ||
      String(printStateMatch?.[1] || '').toLowerCase() === 'running'
    const lastExitCode = printExitMatch ? Number(printExitMatch[1]) : null
    return {
      label: cleanLabel,
      installed: true,
      running,
      pid: Number.isFinite(pid) ? pid : null,
      lastExitCode: Number.isFinite(lastExitCode) ? lastExitCode : null,
    }
  }

  // `launchctl list` tabular line: `<pid|->\t<exit>\t<label>`
  const lines = raw.split(/\r?\n/)
  for (const line of lines) {
    const cols = line.trim().split(/\s+/)
    if (cols.length >= 3 && cols[cols.length - 1] === cleanLabel) {
      const pidVal = cols[0] === '-' ? null : Number(cols[0])
      const exitVal = Number(cols[1])
      return {
        label: cleanLabel,
        installed: true,
        running: Boolean(pidVal && pidVal > 0),
        pid: Number.isFinite(pidVal) ? pidVal : null,
        lastExitCode: Number.isFinite(exitVal) ? exitVal : null,
      }
    }
  }

  return { label: cleanLabel, installed: false, running: false, pid: null, lastExitCode: null }
}

/**
 * Determines how Electron host power & capture pipelines should respond to screen lock/unlock and sleep events
 * so active remote sessions stay alive across lockscreen transitions without throttling or frame blackouts.
 */
export function computeLockscreenContinuityAction({
  event,
  hasActiveHostSession = false,
  unattendedEnabled = false,
  daemonInstalled = false,
} = {}) {
  const active = Boolean(hasActiveHostSession)
  const unattended = Boolean(unattendedEnabled)
  const installed = Boolean(daemonInstalled)

  if (event === 'lock-screen') {
    if (active || unattended) {
      return {
        keepHostAlive: true,
        pauseBackgroundThrottling: true,
        emitPowerNotice: true,
        requestKeyframeOnUnlock: true,
        preserveCapture: true,
        reason: installed ? 'prelogin_daemon_continuity' : 'unattended_lockscreen_continuity',
      }
    }
    return {
      keepHostAlive: false,
      pauseBackgroundThrottling: false,
      emitPowerNotice: true,
      requestKeyframeOnUnlock: false,
      preserveCapture: false,
      reason: 'idle_screen_locked',
    }
  }

  if (event === 'unlock-screen') {
    return {
      keepHostAlive: true,
      pauseBackgroundThrottling: false,
      emitPowerNotice: true,
      requestKeyframeOnUnlock: active,
      preserveCapture: true,
      reason: 'screen_unlocked_refresh',
    }
  }

  if (event === 'suspend') {
    return {
      keepHostAlive: false,
      pauseBackgroundThrottling: false,
      emitPowerNotice: true,
      requestKeyframeOnUnlock: true,
      preserveCapture: false,
      reason: 'system_suspended',
    }
  }

  if (event === 'resume') {
    return {
      keepHostAlive: active || unattended,
      pauseBackgroundThrottling: active,
      emitPowerNotice: true,
      requestKeyframeOnUnlock: active,
      preserveCapture: active || unattended,
      reason: 'system_resumed',
    }
  }

  return {
    keepHostAlive: active,
    pauseBackgroundThrottling: active,
    emitPowerNotice: false,
    requestKeyframeOnUnlock: false,
    preserveCapture: active,
    reason: 'noop',
  }
}
