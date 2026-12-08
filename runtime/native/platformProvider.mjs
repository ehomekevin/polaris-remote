import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const providerRegistry = new Map()

function detectLinuxDisplayServer() {
  const wayland = Boolean(
    process.env.WAYLAND_DISPLAY ||
      String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
  )
  const compositor = process.env.HYPRLAND_INSTANCE_SIGNATURE
    ? 'hyprland'
    : String(process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('kde')
      ? 'kde'
      : String(process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('gnome')
        ? 'gnome'
        : wayland
          ? 'wayland-generic'
          : 'x11'
  return { sessionType: wayland ? 'wayland' : 'x11', compositor }
}

/**
 * Normalize DOM keyboard events across platforms:
 * - Suppress pending IME/Dead keystrokes until composition resolves
 * - Route non-ASCII composed characters (accents, dead-key combinations, CJK) without Ctrl/Cmd modifiers to Unicode text_input
 */
function normalizeKeyboardCommand(cmd, platform) {
  if (!cmd || cmd.type !== 'key_event') return cmd
  const key = typeof cmd.key === 'string' ? cmd.key : ''
  const mods = Array.isArray(cmd.modifiers) ? cmd.modifiers.map((m) => String(m).toLowerCase()) : []
  const hasAccelerator = mods.some((m) =>
    ['meta', 'command', 'cmd', 'ctrl', 'control', 'alt', 'option'].includes(m)
  )

  if (cmd.isComposing || key === 'Dead' || key === 'Process' || key === 'Unidentified') {
    return { type: 'noop', reason: 'ime_or_dead_key_pending' }
  }

  if (key.length === 1 && key.charCodeAt(0) > 127 && !hasAccelerator) {
    if (cmd.action === 'up') {
      return { type: 'noop', reason: 'unicode_key_up' }
    }
    return {
      type: 'text_input',
      text: key,
      sourcePlatform: platform,
    }
  }

  if (cmd.code === 'NumpadEnter' && platform === 'darwin') {
    return { ...cmd, code: 'Enter' }
  }
  return cmd
}

export function registerPlatformProvider(platform, factory) {
  providerRegistry.set(platform, factory)
}

registerPlatformProvider('darwin', ({ appRoot }) => ({
  platform: 'darwin',
  capabilities() {
    const binDir = path.join(appRoot, 'native', 'bin')
    return {
      nativeAddon: fs.existsSync(path.join(binDir, 'easyremote_input.node')),
      mediaEngine: fs.existsSync(path.join(binDir, 'easyremote-media-engine')),
      virtualDisplay: true,
      displayServer: 'quartz-screencapturekit',
      credentialStore: 'darwin-aes-hardware-uuid',
      helperMode: 'darwin-swift',
    }
  },
  getHelperLaunchSpec(root = appRoot) {
    return {
      bin: path.join(root, 'native', 'bin', 'easyremote-input-helper'),
      args: [],
      mode: 'darwin-swift',
      exists: fs.existsSync(path.join(root, 'native', 'bin', 'easyremote-input-helper')),
    }
  },
  getMediaEngineSpec(root = appRoot) {
    const binPath = path.join(root, 'native', 'bin', 'easyremote-media-engine')
    return {
      available: fs.existsSync(binPath),
      binPath,
      engine: 'screencapturekit-videotoolbox',
    }
  },
  normalizeInputCommand(cmd) {
    return normalizeKeyboardCommand(cmd, 'darwin')
  },
  async lockScreen() {
    await execFileAsync('pmset', ['displaysleepnow'], { timeout: 3000 }).catch(() => {})
    return { ok: true, method: 'pmset' }
  },
  async setSystemMute(muted, sendHelperCommand) {
    const flag = Boolean(muted)
    if (typeof sendHelperCommand === 'function') {
      const res = await sendHelperCommand({ type: 'set_audio_mute', muted: flag }).catch(() => null)
      if (res?.ok) return res
    }
    await execFileAsync('osascript', ['-e', `set volume output muted ${flag ? 'true' : 'false'}`], {
      timeout: 3000,
    }).catch(() => {})
    return { ok: true, muted: flag }
  },
}))

registerPlatformProvider('win32', ({ appRoot }) => ({
  platform: 'win32',
  capabilities() {
    const binDir = path.join(appRoot, 'native', 'bin')
    const winEngineExists = fs.existsSync(path.join(binDir, 'easyremote-win-engine.exe'))
    const winInputExists = fs.existsSync(path.join(binDir, 'easyremote-win-input.exe'))
    return {
      nativeAddon: false,
      mediaEngine: winEngineExists,
      nativeInputHelper: winInputExists,
      virtualDisplay: false,
      displayServer: 'win32-dxgi-mf-sendinput',
      credentialStore: 'win32-dpapi',
      helperMode: winInputExists ? 'windows-native-sendinput' : 'windows-powershell-serve',
    }
  },
  getHelperLaunchSpec(root = appRoot) {
    const winInputBin = path.join(root, 'native', 'bin', 'easyremote-win-input.exe')
    if (fs.existsSync(winInputBin)) {
      return {
        bin: winInputBin,
        args: [],
        mode: 'windows-native-sendinput',
        exists: true,
      }
    }
    const psScript = path.join(root, 'native', 'windows', 'EasyRemoteWinHelper.ps1')
    return {
      bin: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, '-Serve'],
      mode: 'windows-powershell-serve',
      exists: fs.existsSync(psScript),
    }
  },
  getMediaEngineSpec(root = appRoot) {
    const winEngineBin = path.join(root, 'native', 'bin', 'easyremote-win-engine.exe')
    return {
      available: fs.existsSync(winEngineBin),
      binPath: winEngineBin,
      engine: 'dxgi-mediafoundation-hw',
      fallbackEngine: 'electron-dxgi-desktop-capturer',
    }
  },
  normalizeInputCommand(cmd) {
    return normalizeKeyboardCommand(cmd, 'win32')
  },
  async lockScreen() {
    await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { timeout: 3000 }).catch(() => {})
    return { ok: true, method: 'LockWorkStation' }
  },
  async setSystemMute(muted, sendHelperCommand) {
    if (typeof sendHelperCommand === 'function') {
      return sendHelperCommand({ type: 'set_audio_mute', muted: Boolean(muted) })
    }
    return { ok: false, error: 'helper_unavailable' }
  },
}))

registerPlatformProvider('linux', ({ appRoot }) => ({
  platform: 'linux',
  capabilities() {
    const { sessionType, compositor } = detectLinuxDisplayServer()
    return {
      nativeAddon: false,
      mediaEngine: false,
      virtualDisplay: false,
      displayServer: `${sessionType}:${compositor}`,
      credentialStore: 'linux-secret-service',
      helperMode: 'linux-python-runtime',
    }
  },
  getHelperLaunchSpec(root = appRoot) {
    const pyScript = path.join(root, 'native', 'linux', 'easyremote_linux_runtime.py')
    if (fs.existsSync(pyScript)) {
      return {
        bin: 'python3',
        args: ['-u', pyScript],
        mode: 'linux-python-runtime',
        exists: true,
      }
    }
    const shScript = path.join(root, 'native', 'linux', 'easyremote_linux_helper.sh')
    return {
      bin: 'bash',
      args: [shScript],
      mode: 'linux-bash-fallback',
      exists: fs.existsSync(shScript),
    }
  },
  getMediaEngineSpec() {
    const { sessionType, compositor } = detectLinuxDisplayServer()
    return {
      available: false,
      binPath: '',
      engine: `linux-${sessionType}-${compositor}`,
    }
  },
  normalizeInputCommand(cmd) {
    return normalizeKeyboardCommand(cmd, 'linux')
  },
  async lockScreen() {
    for (const [bin, args] of [
      ['loginctl', ['lock-session']],
      ['xdg-screensaver', ['lock']],
      ['gnome-screensaver-command', ['-l']],
    ]) {
      try {
        await execFileAsync(bin, args, { timeout: 3000 })
        return { ok: true, method: bin }
      } catch {
        // try next lock command
      }
    }
    return { ok: false, error: 'linux_lock_unavailable' }
  },
  async setSystemMute(muted, sendHelperCommand) {
    const flag = Boolean(muted)
    if (typeof sendHelperCommand === 'function') {
      const res = await sendHelperCommand({ type: 'set_audio_mute', muted: flag }).catch(() => null)
      if (res?.ok) return res
    }
    for (const [bin, args] of [
      ['wpctl', ['set-mute', '@DEFAULT_AUDIO_SINK@', flag ? '1' : '0']],
      ['pactl', ['set-sink-mute', '@DEFAULT_SINK@', flag ? '1' : '0']],
      ['amixer', ['set', 'Master', flag ? 'mute' : 'unmute']],
    ]) {
      try {
        await execFileAsync(bin, args, { timeout: 3000 })
        return { ok: true, muted: flag, method: bin }
      } catch {
        // try next audio CLI
      }
    }
    return { ok: false, error: 'linux_audio_control_unavailable' }
  },
}))

export function createPlatformProvider({ appRoot = '', platform = process.platform } = {}) {
  const factory = providerRegistry.get(platform) || providerRegistry.get('linux')
  return factory({ appRoot })
}
