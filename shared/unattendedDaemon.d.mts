export const DAEMON_LABEL: string
export const DAEMON_PLIST_PATH: string

export function escapePlistXml(value: unknown): string

export interface LaunchDaemonPlistOptions {
  label?: string
  nodeBin?: string
  appRoot?: string
  entryScript?: string
  logDir?: string
  extraArgs?: string[]
  sessionTypes?: string[]
  throttleInterval?: number
}

export function buildLaunchDaemonPlist(options?: LaunchDaemonPlistOptions): string

export interface LaunchctlStatusResult {
  label: string
  installed: boolean
  running: boolean
  pid: number | null
  lastExitCode: number | null
}

export function parseLaunchctlStatus(
  output?: string,
  options?: { label?: string }
): LaunchctlStatusResult

export interface LockscreenContinuityResult {
  keepHostAlive: boolean
  pauseBackgroundThrottling: boolean
  emitPowerNotice: boolean
  requestKeyframeOnUnlock: boolean
  preserveCapture: boolean
  reason: string
}

export function computeLockscreenContinuityAction(options?: {
  event?: 'lock-screen' | 'unlock-screen' | 'suspend' | 'resume' | string
  hasActiveHostSession?: boolean
  unattendedEnabled?: boolean
  daemonInstalled?: boolean
}): LockscreenContinuityResult
