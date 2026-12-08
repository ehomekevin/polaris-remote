const fs = require('node:fs')
const os = require('node:os')
const crypto = require('node:crypto')
const path = require('node:path')
const { execFile } = require('node:child_process')
const {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  webContents,
} = require('electron')
const { HostAgent } = require('./hostAgent.cjs')
const { IPC_EVENTS } = require('../shared/ipcChannels.cjs')
const { registerIpcHandlers } = require('./ipc/registerIpcHandlers.cjs')
const { createPolarisUpdater } = require('./updater.cjs')
const { resolvePowerSaveBlockerMode } = require('./powerPolicy.cjs')
const { listScreenSourcesGated } = require('./displayReconfigGate.cjs')
const { createExitCleanupController } = require('./exitCleanup.cjs')

if (process.platform === 'darwin') {
  app.commandLine.appendSwitch(
    'disable-features',
    'ScreenCaptureKitPickerScreen,ScreenCaptureKitStreamPickerSonoma'
  )
}

// Windows has no LaunchServices to fold a second launch into the running app: a second instance would race the
// first for the LAN Hub port 9446 and the data directory. Keep one instance and surface its window instead. The
// AppUserModelID groups taskbar entries and lets toast notifications show the app's name.
// Windows foreground lock: a process started in the background (the NSIS installer's --force-run after an
// update, a scheduled task) may not take the foreground, so its new window opens behind whatever is in front.
// Briefly making it topmost raises it without needing foreground rights.
function raiseWindowWin(win) {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.setAlwaysOnTop(true)
  win.focus()
  win.setAlwaysOnTop(false)
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.polaris.remote')
  if (!app.requestSingleInstanceLock()) {
    app.exit(0)
  }
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    raiseWindowWin(mainWindow)
  })
}

let mainWindow = null
let tray = null
let isQuitting = false
const activeVirtualDisplayIds = new Set()

const mainState = {
  closeAction: 'hide',
  preventSleepRequested: false,
  sleepBlockerId: null,
  sleepBlockerMode: null,
  selectedMonitorIndex: 0,
  lastClipboardHash: '',
  localUnlockShortcut: 'CommandOrControl+Alt+P',
  trayStatus: {
    online: false,
    localId: '',
    activeControlledCount: 0,
    activeControllingCount: 0,
  },
  powerState: {
    hidden: false,
    minimized: false,
    screenLocked: false,
    systemSuspended: false,
  },
  lastLowPower: null,
  privacyConfig: {
    mode: 'off',
    screensaverPreset: 'preset-brand',
    customWallpaper: '',
  },
}
const renderCrashTimestamps = []

function computeLowPowerState() {
  const hasActiveMediaStream = Boolean(hostAgent?.mediaStreams && hostAgent.mediaStreams.size > 0)
  const hasActiveSession =
    (Number(mainState.trayStatus.activeControlledCount) || 0) > 0 ||
    (Number(mainState.trayStatus.activeControllingCount) || 0) > 0 ||
    activeVirtualDisplayIds.size > 0 ||
    hasActiveMediaStream
  const hiddenOrMin =
    !mainWindow ||
    mainWindow.isDestroyed() ||
    mainState.powerState.hidden ||
    mainState.powerState.minimized ||
    !mainWindow.isVisible()
  const systemAsleep = mainState.powerState.systemSuspended || mainState.powerState.screenLocked
  // Suspend non-essential timers/compositing whenever idle & hidden/minimized or system locked/asleep
  const lowPower = (!hasActiveSession && hiddenOrMin) || (!hasActiveSession && systemAsleep)
  return {
    lowPower,
    hasActiveSession,
    unattendedContinuity: Boolean(mainState.powerState.screenLocked && hasActiveSession),
    hidden: Boolean(mainState.powerState.hidden || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()),
    minimized: Boolean(mainState.powerState.minimized),
    screenLocked: Boolean(mainState.powerState.screenLocked),
    systemSuspended: Boolean(mainState.powerState.systemSuspended),
  }
}

function syncPowerMode(forceBroadcast = false) {
  const next = computeLowPowerState()
  syncPowerSaveBlocker()
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.setBackgroundThrottling(!next.hasActiveSession)
    } catch {
      // ignore if webContents unavailable
    }
  }
  if (forceBroadcast || mainState.lastLowPower !== next.lowPower) {
    mainState.lastLowPower = next.lowPower
    broadcastToRenderers(IPC_EVENTS.APP_POWER_STATE, next)
  }
}

function syncPowerSaveBlocker() {
  const hasActiveMediaStream = Boolean(hostAgent?.mediaStreams && hostAgent.mediaStreams.size > 0)
  const hasActiveSession =
    (Number(mainState.trayStatus.activeControlledCount) || 0) > 0 ||
    (Number(mainState.trayStatus.activeControllingCount) || 0) > 0 ||
    hasActiveMediaStream
  const desiredMode = resolvePowerSaveBlockerMode({
    preventSleepRequested: Boolean(mainState.preventSleepRequested),
    hasActiveSession,
    hasVirtualDisplay: activeVirtualDisplayIds.size > 0,
  })
  if (
    mainState.sleepBlockerMode === desiredMode &&
    (desiredMode === null || (mainState.sleepBlockerId !== null && powerSaveBlocker.isStarted(mainState.sleepBlockerId)))
  ) {
    return mainState.sleepBlockerMode
  }
  if (mainState.sleepBlockerId !== null) {
    if (powerSaveBlocker.isStarted(mainState.sleepBlockerId)) {
      powerSaveBlocker.stop(mainState.sleepBlockerId)
    }
    mainState.sleepBlockerId = null
    mainState.sleepBlockerMode = null
  }
  if (desiredMode) {
    mainState.sleepBlockerId = powerSaveBlocker.start(desiredMode)
    mainState.sleepBlockerMode = desiredMode
  }
  return mainState.sleepBlockerMode
}

function syncSecondScreenWakeLock() {
  return syncPowerSaveBlocker()
}
let hostAgent = null
let embeddedDaemon = null
let embeddedService = null
let polarisUpdater = null
let updateLaunchTimer = null
let updatePeriodicTimer = null
let privacyWindows = []
let privacyWindowsByDisplayId = new Map()
let privacyLevelGuardTimer = null
/** True while a macOS system prompt (TCC / capture consent) is on screen; the curtain then sits below it. */
let privacySystemPromptVisible = false
let privacyPromptCheckBusy = false
let privacyDisplaySyncTimer = null
let drawOverlayWin = null
const terminalWindows = new Map()
const chromeWindows = new Map()
const desktopWindows = new Map()
const pipWindows = new Map()
let clipboardTimer = null

function broadcastToRenderers(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
  for (const win of terminalWindows.values()) {
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
  for (const win of chromeWindows.values()) {
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
  for (const win of desktopWindows.values()) {
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
}

function openPopOutWindow(winMap, windowKind, params = {}, winOpts = {}) {
  const key = String(params.clientId || params.deviceId || (params.isLocal ? 'local' : 'remote'))
  const existing = winMap.get(key)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return { ok: true, reused: true }
  }

  const win = new BrowserWindow({
    width: winOpts.width || 1020,
    height: winOpts.height || 660,
    minWidth: winOpts.minWidth || 680,
    minHeight: winOpts.minHeight || 420,
    title: winOpts.title || `北极星 Polaris · ${params.name || '远程节点'}`,
    backgroundColor: '#0E1420',
    ...(winOpts.frameless
      ? { frame: false, hasShadow: true }
      : {
          titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
          trafficLightPosition: { x: 14, y: 14 },
        }),
    alwaysOnTop: Boolean(winOpts.alwaysOnTop),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  winMap.set(key, win)
  win.on('closed', () => {
    if (winMap.get(key) === win) {
      winMap.delete(key)
    }
  })

  const queryObj = {
    window: windowKind,
    deviceId: String(params.deviceId || ''),
    clientId: String(params.clientId || ''),
    name: String(params.name || 'EasyRemote'),
    ip: String(params.ip || ''),
    os: String(params.os || 'macos'),
    isLocal: params.isLocal ? '1' : '0',
    signal: String(params.signalUrl || ''),
    sessionId: String(params.sessionId || ''),
    ...(winOpts.extraQuery || {}),
  }

  const devUrl = process.env.ELECTRON_START_URL
  if (devUrl) {
    const u = new URL(devUrl)
    for (const [k, v] of Object.entries(queryObj)) {
      if (v) u.searchParams.set(k, v)
    }
    win.loadURL(u.toString())
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
      query: queryObj,
    })
  }
  return { ok: true, reused: false }
}

function openTerminalWindow(params = {}) {
  return openPopOutWindow(terminalWindows, 'terminal', params, {
    width: 1020,
    height: 660,
    minWidth: 680,
    minHeight: 420,
    title: `远程终端 · ${params.name || '北极星 Polaris'}`,
  })
}

function openChromeWindow(params = {}) {
  return openPopOutWindow(chromeWindows, 'chrome', params, {
    width: 1200,
    height: 780,
    minWidth: 760,
    minHeight: 480,
    title: `远程 Chrome · ${params.name || '北极星 Polaris'}`,
  })
}

function openDesktopWindow(params = {}) {
  const res = openPopOutWindow(desktopWindows, 'desktop', params, {
    width: 1280,
    height: 800,
    minWidth: 820,
    minHeight: 540,
    title: `远程桌面 · ${params.name || '北极星 Polaris'}`,
  })
  const key = String(params.clientId || params.deviceId || (params.isLocal ? 'local' : 'remote'))
  const win = desktopWindows.get(key)
  if (win && !win.isDestroyed() && !win.__erFsBound) {
    win.__erFsBound = true
    win.on('enter-full-screen', () => {
      if (!win.isDestroyed()) win.webContents.send('native:fullscreenChanged', { fullscreen: true })
    })
    win.on('leave-full-screen', () => {
      if (!win.isDestroyed()) win.webContents.send('native:fullscreenChanged', { fullscreen: false })
    })
  }
  return res
}

function openPipWindow(params = {}) {
  const res = openPopOutWindow(pipWindows, 'desktop', params, {
    width: 480,
    height: 300,
    minWidth: 300,
    minHeight: 200,
    frameless: true,
    alwaysOnTop: true,
    title: `小窗置顶 · ${params.name || 'EasyRemote'}`,
    extraQuery: { pip: '1' },
  })
  const key = String(params.clientId || params.deviceId || (params.isLocal ? 'local' : 'remote'))
  const win = pipWindows.get(key)
  if (win && !win.isDestroyed()) {
    win.setAlwaysOnTop(true, 'floating')
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    }
    if (typeof win.setAspectRatio === 'function') {
      const ratio = Number(params.aspectRatio)
      win.setAspectRatio(Number.isFinite(ratio) && ratio > 0.3 && ratio < 4 ? ratio : 16 / 10)
    }
  }
  return res
}

function formatUnlockShortcutLabel(shortcut) {
  return String(shortcut || 'CommandOrControl+Alt+P')
    .replace(/CommandOrControl/gi, process.platform === 'darwin' ? 'Cmd' : 'Ctrl')
    .replace(/Command/gi, 'Cmd')
    .replace(/Control/gi, 'Ctrl')
    .replace(/Alt/gi, process.platform === 'darwin' ? 'Option' : 'Alt')
    .replace(/\+/g, ' + ')
}

function registerPrivacyUnlockHotkey() {
  try {
    globalShortcut.unregister(mainState.localUnlockShortcut)
  } catch {
    // ignore
  }
  try {
    globalShortcut.register(mainState.localUnlockShortcut, () => {
      closePrivacyCurtain()
      broadcastToRenderers(IPC_EVENTS.PRIVACY_DISMISSED, { reason: 'local_hotkey' })
    })
  } catch {
    // ignore hotkey collision
  }
}
const clipboardSyncSubscribers = new Set()

function sendClipboardEvent(payload) {
  for (const wcId of Array.from(clipboardSyncSubscribers)) {
    const wc = webContents.fromId(wcId)
    if (!wc || wc.isDestroyed()) {
      clipboardSyncSubscribers.delete(wcId)
      continue
    }
    wc.send(IPC_EVENTS.CLIPBOARD_CHANGED, payload)
  }
}

/**
 * The curtain normally sits at screen-saver level so no app can draw over it. macOS permission prompts (TCC, the
 * ScreenCaptureKit consent alert) are drawn by UserNotificationCenter at the modal-panel level (8), so while one is up
 * the curtain drops to just below it (floating + 4 = 7): the prompt stays visible and clickable on the host itself,
 * and remote clicks reach it because the curtain ignores the mouse. Normal and floating app windows stay hidden.
 */
function setPrivacyCurtainLevel(win) {
  if (privacySystemPromptVisible) win.setAlwaysOnTop(true, 'floating', 4)
  else win.setAlwaysOnTop(true, 'screen-saver', 1)
}

// Counts UserNotificationCenter's on-screen windows through CoreGraphics (JXA): needs no Accessibility or Screen
// Recording permission and, unlike ScreenCaptureKit, cannot raise a capture prompt of its own.
const SYSTEM_PROMPT_WINDOWS_JXA = `ObjC.import('CoreGraphics');
const l = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0));
let n = 0;
for (let i = 0; i < l.count; i++) if (ObjC.unwrap(l.objectAtIndex(i).objectForKey('kCGWindowOwnerName')) === 'UserNotificationCenter') n++;
n`

function checkSystemPromptVisible(done) {
  if (process.platform !== 'darwin') return done(false)
  // UserNotificationCenter is launched on demand for system alerts but may linger after the last one closes, so a
  // running process is only the cheap first gate; the prompt counts as up while it has a window on screen.
  execFile('/usr/bin/pgrep', ['-x', 'UserNotificationCenter'], { timeout: 1000 }, (err) => {
    if (err) return done(false)
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SYSTEM_PROMPT_WINDOWS_JXA], { timeout: 2000 }, (e2, out) =>
      done(!e2 && Number(String(out || '').trim()) > 0)
    )
  })
}

function closePrivacyCurtain() {
  if (privacyLevelGuardTimer) {
    clearInterval(privacyLevelGuardTimer)
    privacyLevelGuardTimer = null
  }
  if (privacyDisplaySyncTimer) {
    clearTimeout(privacyDisplaySyncTimer)
    privacyDisplaySyncTimer = null
  }
  mainState.privacyConfig = {
    mode: 'off',
    screensaverPreset: 'preset-brand',
    customWallpaper: '',
  }
  for (const win of privacyWindowsByDisplayId.values()) {
    if (win && !win.isDestroyed()) {
      win.close()
    }
  }
  for (const win of privacyWindows) {
    if (win && !win.isDestroyed()) {
      win.close()
    }
  }
  privacyWindowsByDisplayId.clear()
  privacyWindows = []
  try {
    globalShortcut.unregister(mainState.localUnlockShortcut)
  } catch {
    // ignore unregister failures
  }
}

function showPrivacyCurtain({ mode = 'blank', screensaverPreset = 'preset-brand', customWallpaper = '' } = {}) {
  if (!mode || mode === 'off') {
    closePrivacyCurtain()
    return { ok: true, active: false }
  }

  mainState.privacyConfig = { mode, screensaverPreset, customWallpaper }
  const displays = screen.getAllDisplays()
  const activeIds = new Set(displays.map((d) => d.id))
  const titleText =
    mode === 'screensaver' ? '远程办公护盾屏保运行中' : '远程隐私防偷窥模式已开启'
  const subText = '北极星 Polaris 正在远程操作此电脑，本地屏幕已隐藏'
  const hintText = `按 ${formatUnlockShortcutLabel(mainState.localUnlockShortcut)} 可强制本地退出隐私屏`
  const presetMap = {
    'preset-brand': 'linear-gradient(135deg, #081229 0%, #15316B 50%, #0E58A8 100%)',
    'preset-aurora': 'linear-gradient(135deg, #0B1B2B 0%, #124E5B 55%, #16A085 100%)',
    aurora: 'radial-gradient(circle at 30% 30%, #102a5c 0%, #050814 70%)',
    'preset-obsidian': 'linear-gradient(135deg, #09090B 0%, #18181B 100%)',
    starry: 'radial-gradient(circle at 30% 30%, #0c1836 0%, #020408 75%)',
  }
  const safeCustomUrl =
    typeof customWallpaper === 'string' &&
    /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(customWallpaper.trim())
      ? customWallpaper.trim()
      : ''
  const bgStyle =
    mode === 'screensaver' && screensaverPreset === 'custom' && safeCustomUrl
      ? `#020408 url("${safeCustomUrl}") center / cover no-repeat`
      : mode === 'screensaver'
        ? presetMap[screensaverPreset] || presetMap['preset-brand']
        : '#020408'

  for (const [dispId, oldWin] of Array.from(privacyWindowsByDisplayId.entries())) {
    if (!activeIds.has(dispId) || !oldWin || oldWin.isDestroyed()) {
      if (oldWin && !oldWin.isDestroyed()) oldWin.close()
      privacyWindowsByDisplayId.delete(dispId)
    }
  }

  for (const disp of displays) {
    const existing = privacyWindowsByDisplayId.get(disp.id)
    if (existing && !existing.isDestroyed()) {
      try {
        existing.setBounds(disp.bounds, false)
        setPrivacyCurtainLevel(existing)
        existing.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
        existing.setContentProtection(true)
        existing.moveTop()
        existing.webContents
          .executeJavaScript(
            `(() => {
              document.body.style.background = ${JSON.stringify(bgStyle)};
              const t = document.getElementById('er-priv-title');
              const h = document.getElementById('er-priv-hint');
              if (t) t.textContent = ${JSON.stringify(titleText)};
              if (h) h.textContent = ${JSON.stringify(hintText)};
            })();`
          )
          .catch(() => {})
      } catch {
        // fallback handled if window became invalid
      }
      continue
    }

    const win = new BrowserWindow({
      x: disp.bounds.x,
      y: disp.bounds.y,
      width: disp.bounds.width,
      height: disp.bounds.height,
      title: 'PolarisPrivacyCurtain',
      frame: false,
      transparent: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      backgroundColor: '#000000',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    setPrivacyCurtainLevel(win)
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    win.setIgnoreMouseEvents(true)
    win.setContentProtection(true)
    const html = `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:${bgStyle};color:#e5e7eb;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;user-select:none;">
      <div style="padding:18px 28px;border-radius:16px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);text-align:center;">
        <div id="er-priv-title" style="font-size:18px;font-weight:600;margin-bottom:8px;">${titleText}</div>
        <div style="font-size:13px;color:#9ca3af;">${subText}</div>
        <div id="er-priv-hint" style="font-size:12px;color:#60a5fa;margin-top:10px;">${hintText}</div>
      </div>
    </body></html>`
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    privacyWindowsByDisplayId.set(disp.id, win)
  }

  privacyWindows = Array.from(privacyWindowsByDisplayId.values())
  registerPrivacyUnlockHotkey()

  if (!privacyLevelGuardTimer) {
    privacyLevelGuardTimer = setInterval(() => {
      if (!mainState.privacyConfig || mainState.privacyConfig.mode === 'off') {
        clearInterval(privacyLevelGuardTimer)
        privacyLevelGuardTimer = null
        return
      }
      if (privacyPromptCheckBusy) return
      privacyPromptCheckBusy = true
      checkSystemPromptVisible((visible) => {
        privacyPromptCheckBusy = false
        privacySystemPromptVisible = visible
        if (!mainState.privacyConfig || mainState.privacyConfig.mode === 'off') return
        for (const win of privacyWindowsByDisplayId.values()) {
          if (win && !win.isDestroyed()) {
            setPrivacyCurtainLevel(win)
            if (!visible) win.moveTop()
          }
        }
      })
    }, 1200)
  }

  return { ok: true, active: true, mode, displayCount: privacyWindows.length }
}

function ensureDrawOverlayWindow() {
  if (drawOverlayWin && !drawOverlayWin.isDestroyed()) return drawOverlayWin
  const disp = screen.getPrimaryDisplay()
  const win = new BrowserWindow({
    x: disp.bounds.x,
    y: disp.bounds.y,
    width: disp.bounds.width,
    height: disp.bounds.height,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.setIgnoreMouseEvents(true)

  const html = `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:transparent;overflow:hidden;">
    <canvas id="c" style="width:100vw;height:100vh;display:block;"></canvas>
    <script>
      const c = document.getElementById('c');
      c.width = window.innerWidth * devicePixelRatio;
      c.height = window.innerHeight * devicePixelRatio;
      const ctx = c.getContext('2d');
      ctx.scale(devicePixelRatio, devicePixelRatio);
      window.addStroke = function(s) {
        if (!s || !s.points || s.points.length < 2) return;
        ctx.strokeStyle = s.color || '#FF3B30';
        ctx.lineWidth = s.width || 4;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(s.points[0].nx * window.innerWidth, s.points[0].ny * window.innerHeight);
        for (let i = 1; i < s.points.length; i++) {
          ctx.lineTo(s.points[i].nx * window.innerWidth, s.points[i].ny * window.innerHeight);
        }
        ctx.stroke();
      };
      window.clearStrokes = function() {
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      };
    </script>
  </body></html>`
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  drawOverlayWin = win
  return win
}

function closeDrawOverlay() {
  if (drawOverlayWin && !drawOverlayWin.isDestroyed()) {
    drawOverlayWin.close()
  }
  drawOverlayWin = null
}

function updateClipboardMonitor() {
  if (clipboardSyncSubscribers.size === 0) {
    if (clipboardTimer) {
      clearInterval(clipboardTimer)
      clipboardTimer = null
    }
    return
  }
  if (clipboardTimer) return
  try {
    mainState.lastClipboardHash = crypto.createHash('sha256').update(clipboard.readText() || '').digest('hex')
  } catch {
    mainState.lastClipboardHash = ''
  }
  clipboardTimer = setInterval(() => {
    try {
      // 1) Check macOS Finder copied file URL (<= 8MB inline, >8MB <=512MB lazy file_ref)
      if (process.platform === 'darwin') {
        const rawFileUrl = clipboard.readBuffer('public.file-url')
        if (rawFileUrl && rawFileUrl.length > 0) {
          const uri = rawFileUrl.toString('utf8').replace(/\0/g, '').trim()
          if (uri.startsWith('file://')) {
            const filePath = decodeURIComponent(uri.replace(/^file:\/\//, ''))
            const st = fs.existsSync(filePath) ? fs.statSync(filePath) : null
            if (st && st.isFile() && st.size > 0 && st.size <= 8 * 1024 * 1024) {
              const h = crypto.createHash('sha256').update(`file:${filePath}:${st.mtimeMs}`).digest('hex')
              if (h !== mainState.lastClipboardHash) {
                mainState.lastClipboardHash = h
                const fileBase64 = fs.readFileSync(filePath).toString('base64')
                sendClipboardEvent({
                  kind: 'file',
                  fileName: path.basename(filePath),
                  fileBase64,
                  sizeBytes: st.size,
                  hash: h,
                  ts: Date.now(),
                })
              }
              return
            } else if (st && st.isFile() && st.size > 8 * 1024 * 1024 && st.size <= 512 * 1024 * 1024) {
              const h = crypto.createHash('sha256').update(`file_ref:${filePath}:${st.mtimeMs}:${st.size}`).digest('hex')
              if (h !== mainState.lastClipboardHash) {
                mainState.lastClipboardHash = h
                sendClipboardEvent({
                  kind: 'file_ref',
                  filePath,
                  fileName: path.basename(filePath),
                  sizeBytes: st.size,
                  hash: h,
                  ts: Date.now(),
                })
              }
              return
            }
          }
        }
      }

      // 2) Check image on clipboard (<= 12MB PNG)
      const img = clipboard.readImage()
      if (img && !img.isEmpty()) {
        const pngBuf = img.toPNG()
        if (pngBuf.length > 0 && pngBuf.length <= 12 * 1024 * 1024) {
          const h = crypto.createHash('sha256').update(pngBuf).digest('hex')
          if (h !== mainState.lastClipboardHash) {
            mainState.lastClipboardHash = h
            sendClipboardEvent({
              kind: 'image',
              pngBase64: pngBuf.toString('base64'),
              hash: h,
              ts: Date.now(),
            })
          }
          return
        }
      }

      // 3) Check plain text on clipboard
      const text = clipboard.readText() || ''
      if (!text) return
      const h = crypto.createHash('sha256').update(text).digest('hex')
      if (h !== mainState.lastClipboardHash) {
        mainState.lastClipboardHash = h
        sendClipboardEvent({
          kind: 'text',
          text,
          hash: h,
          ts: Date.now(),
        })
      }
    } catch {
      // ignore clipboard read failure
    }
  }, 700)
}

function createTray() {
  if (tray) return
  // 36x36 @2x Retina (18x18pt) crisp monochrome Polaris North Star template icon
  const w = 36
  const h = 36
  const buf = Buffer.alloc(w * h * 4, 0)
  const poly = [
    [17.5, 2.5],
    [21.4, 14.1],
    [33.0, 18.0],
    [21.4, 21.9],
    [17.5, 33.5],
    [13.6, 21.9],
    [2.0, 18.0],
    [13.6, 14.1],
  ]
  const pointInPoly = (px, py) => {
    let inside = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i]
      const [xj, yj] = poly[j]
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
        inside = !inside
      }
    }
    return inside
  }
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let hits = 0
      for (let sy = 0; sy < 4; sy += 1) {
        for (let sx = 0; sx < 4; sx += 1) {
          if (pointInPoly(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4)) hits += 1
        }
      }
      if (hits > 0) {
        const off = (y * w + x) * 4
        buf[off + 3] = Math.round((hits / 16) * 255)
      }
    }
  }

  const icon = nativeImage.createFromBitmap(buf, { width: w, height: h, scaleFactor: 2.0 })
  if (process.platform === 'darwin') icon.setTemplateImage(true)
  tray = new Tray(icon)
  const showMain = () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
  tray.on('double-click', showMain)
  rebuildTrayMenu()
}

function rebuildTrayMenu() {
  if (!tray) return
  const showMain = () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
  const st = mainState.trayStatus || {}
  const onlineLabel = st.online
    ? `● 信令在线${st.localId ? ` · ID ${st.localId}` : ''}`
    : `○ 信令重连中${st.localId ? ` · ID ${st.localId}` : ''}`
  const controlledCount = Math.max(0, Number(st.activeControlledCount) || 0)
  const controlledLabel =
    controlledCount > 0 ? `正在被控 (${controlledCount} 路远控连接中)` : '当前无活跃被控会话'

  tray.setToolTip(
    `北极星 Polaris · ${st.online ? '在线就绪' : '重连中'}${controlledCount > 0 ? ` · 被控中(${controlledCount})` : ''}`
  )
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: onlineLabel, enabled: false },
      { label: controlledLabel, enabled: false },
      { type: 'separator' },
      { label: '显示北极星主窗口', click: showMain },
      {
        label: '关闭时隐藏到托盘 (防误退保活)',
        type: 'checkbox',
        checked: mainState.closeAction === 'hide',
        click: (menuItem) => {
          mainState.closeAction = menuItem.checked ? 'hide' : 'quit'
          rebuildTrayMenu()
        },
      },
      { type: 'separator' },
      {
        label: '彻底退出北极星',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ])
  )
}

function updateTrayStatus(patch = {}) {
  const prev = mainState.trayStatus || {}
  const nextOnline = typeof patch?.online === 'boolean' ? patch.online : prev.online
  const nextLocalId = typeof patch?.localId === 'string' ? patch.localId : prev.localId
  const nextControlled =
    typeof patch?.activeControlledCount === 'number'
      ? Math.max(0, patch.activeControlledCount)
      : prev.activeControlledCount
  const nextControlling =
    typeof patch?.activeControllingCount === 'number'
      ? Math.max(0, patch.activeControllingCount)
      : prev.activeControllingCount

  const trayMenuDirty =
    nextOnline !== prev.online ||
    nextLocalId !== prev.localId ||
    nextControlled !== prev.activeControlledCount

  mainState.trayStatus = {
    online: nextOnline,
    localId: nextLocalId,
    activeControlledCount: nextControlled,
    activeControllingCount: nextControlling,
  }
  if (trayMenuDirty || Object.keys(patch).length === 0) {
    rebuildTrayMenu()
  }
  syncPowerMode()
}

function createWindow() {
  const dockIconPath = path.join(__dirname, '..', 'dist', 'brand', 'polaris-icon.png')
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 980,
    minHeight: 600,
    title: '北极星 Polaris',
    ...(fs.existsSync(dockIconPath) ? { icon: dockIconPath } : {}),
    backgroundColor: '#0E1420',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
    },
  })

  if (process.platform === 'win32') {
    const win = mainWindow
    win.once('ready-to-show', () => raiseWindowWin(win))
  }

  mainWindow.on('hide', () => {
    mainState.powerState.hidden = true
    syncPowerMode()
  })
  mainWindow.on('show', () => {
    mainState.powerState.hidden = false
    mainState.powerState.minimized = false
    syncPowerMode()
  })
  mainWindow.on('minimize', () => {
    mainState.powerState.minimized = true
    syncPowerMode()
  })
  mainWindow.on('restore', () => {
    mainState.powerState.minimized = false
    syncPowerMode()
  })

  mainWindow.on('enter-full-screen', () => {
    mainWindow?.webContents.send(IPC_EVENTS.FULLSCREEN_CHANGED, { fullscreen: true })
  })
  mainWindow.on('leave-full-screen', () => {
    mainWindow?.webContents.send(IPC_EVENTS.FULLSCREEN_CHANGED, { fullscreen: false })
  })
  mainWindow.on('close', (ev) => {
    if (!isQuitting && mainState.closeAction === 'hide') {
      ev.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.webContents.on('did-navigate', () => {
    void hostAgent?.stopRendererMediaStreams?.().catch(() => {})
  })
  mainWindow.webContents.on('render-process-gone', (_ev, details) => {
    console.warn(`[Polaris] render-process-gone: ${details?.reason || 'unknown'} (${details?.exitCode ?? -1})`)
    void hostAgent?.stopRendererMediaStreams?.().catch(() => {})
    if (details?.reason === 'clean-exit') return
    const now = Date.now()
    while (renderCrashTimestamps.length > 0 && now - renderCrashTimestamps[0] > 60_000) {
      renderCrashTimestamps.shift()
    }
    if (renderCrashTimestamps.length < 3) {
      renderCrashTimestamps.push(now)
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.reload()
        }
      }, 800)
    }
  })

  const mediaHandler = async (_request, callback) => {
    try {
      const sources = await listScreenSourcesGated({ desktopCapturer, screen })
      const target = sources[mainState.selectedMonitorIndex] || sources[0]
      if (target) {
        if (process.platform === 'win32') {
          callback({ video: target, audio: 'loopback' })
        } else {
          callback({ video: target })
        }
      } else {
        callback({ video: null })
      }
    } catch (err) {
      console.error('[EasyRemote Capture] getSources failed:', err?.message || err)
      try {
        callback({ video: null })
      } catch {
        // ignore invalid callback
      }
    }
  }

  // Always bind desktopCapturer directly (never pass useSystemPicker: true) for silent unattended control.
  session.defaultSession.setDisplayMediaRequestHandler(mediaHandler)

  const signalArg = process.argv.find((a) => a.startsWith('--signal='))
  const signalUrl =
    (signalArg ? signalArg.slice('--signal='.length) : '') || process.env.EASYREMOTE_SIGNAL_URL || ''

  const devUrl = process.env.ELECTRON_START_URL
  if (devUrl) {
    const u = new URL(devUrl)
    if (signalUrl) u.searchParams.set('signal', signalUrl)
    mainWindow.loadURL(u.toString())
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
      query: signalUrl ? { signal: signalUrl } : undefined,
    })
  }
}

async function bootMultiTierServices() {
  try {
    const subs = await hostAgent.ensureCoreSubsystems()
    const signalArg = process.argv.find((a) => a.startsWith('--signal='))
    const signalUrl =
      (signalArg ? signalArg.slice('--signal='.length) : '') || process.env.EASYREMOTE_SIGNAL_URL || ''
    let httpSignal = 'http://127.0.0.1:9446'
    if (signalUrl) {
      try {
        const u = new URL(signalUrl)
        httpSignal = `http://${u.hostname}:${u.port || 9446}`
      } catch {
        // ignore invalid override
      }
    }

    embeddedDaemon = new subs.daemonMod.EasyRemoteDaemon()
    await embeddedDaemon.start()

    embeddedService = new subs.svcMod.EasyRemoteService({ signalBaseUrl: httpSignal })
    await embeddedService.start({ spawnHost: false })
    await hostAgent.startLocalLanHost()
  } catch (err) {
    console.warn('[EasyRemote Service Boot] non-fatal warning:', err?.message || err)
  }
}

app.whenReady().then(async () => {
  hostAgent = new HostAgent({
    appRoot: path.join(__dirname, '..'),
    onTerminalOutput: (termId, data) => {
      broadcastToRenderers(IPC_EVENTS.TERM_OUTPUT, { termId, data })
    },
    onTerminalExit: (termId, code) => {
      broadcastToRenderers(IPC_EVENTS.TERM_EXIT, { termId, code })
    },
    onChromeFrame: (frame) => {
      broadcastToRenderers(IPC_EVENTS.CHROME_FRAME, frame)
    },
    onChromeState: (state) => {
      broadcastToRenderers(IPC_EVENTS.CHROME_STATE, state)
    },
    onChromeStopped: (info) => {
      broadcastToRenderers(IPC_EVENTS.CHROME_STOPPED, info)
    },
    onPluginSessionFrame: (frame) => {
      broadcastToRenderers(IPC_EVENTS.PLUGIN_SESSION_FRAME, frame)
    },
    onPluginSessionTerminal: (payload) => {
      broadcastToRenderers(IPC_EVENTS.PLUGIN_SESSION_TERMINAL, payload)
    },
    onPluginSessionState: (state) => {
      broadcastToRenderers(IPC_EVENTS.PLUGIN_SESSION_STATE, state)
    },
    onPluginSessionStopped: (info) => {
      broadcastToRenderers(IPC_EVENTS.PLUGIN_SESSION_STOPPED, info)
    },
    onPluginLog: (entry) => {
      broadcastToRenderers(IPC_EVENTS.PLUGIN_LOG, entry)
    },
    onLanPairCompleted: (info) => {
      broadcastToRenderers(IPC_EVENTS.LAN_PAIR_COMPLETED, info)
    },
    onTvControlChanged: (info) => {
      broadcastToRenderers(IPC_EVENTS.TV_CONTROL_CHANGED, info)
    },
    onPortData: (connId, base64) => {
      broadcastToRenderers(IPC_EVENTS.REMOTE_PORT_DATA, { connId, base64 })
    },
    onPortClosed: (connId) => {
      broadcastToRenderers(IPC_EVENTS.REMOTE_PORT_CLOSED, { connId })
    },
    onMediaPacket: (pkt) => {
      mainWindow?.webContents.send(IPC_EVENTS.MEDIA_PACKET, pkt)
    },
  })

  await bootMultiTierServices()
  createTray()
  createWindow()
  // NAS P2: unmount shares a crashed previous run left behind (once things have settled).
  setTimeout(() => {
    void hostAgent?.nasCleanupLeftovers?.().catch(() => {})
  }, 8000)

  polarisUpdater = createPolarisUpdater({
    app,
    shell,
    onStateChanged: (updateVm) => broadcastToRenderers(IPC_EVENTS.UPDATE_STATE_CHANGED, updateVm),
    onBeforeQuit: () => {
      isQuitting = true
    },
  })

  registerIpcHandlers({
    state: mainState,
    getMainWindow: () => mainWindow,
    getHostAgent: () => hostAgent,
    getEmbeddedDaemon: () => embeddedDaemon,
    getEmbeddedService: () => embeddedService,
    getPrivacyWindows: () => privacyWindows,
    activeVirtualDisplayIds,
    clipboardSyncSubscribers,
    broadcastToRenderers,
    openTerminalWindow,
    openChromeWindow,
    openDesktopWindow,
    openPipWindow,
    showPrivacyCurtain,
    registerPrivacyUnlockHotkey,
    ensureDrawOverlayWindow,
    closeDrawOverlay,
    updateClipboardMonitor,
    syncSecondScreenWakeLock,
    syncPowerSaveBlocker,
    updateTrayStatus,
    updater: polarisUpdater,
  })

  updateLaunchTimer = setTimeout(() => {
    polarisUpdater?.checkForUpdates({ trigger: 'launch' }).catch(() => {})
  }, 15000)
  updatePeriodicTimer = setInterval(() => {
    polarisUpdater?.checkForUpdates({ trigger: 'timer' }).catch(() => {})
  }, 6 * 60 * 60 * 1000)

  powerMonitor.on('suspend', () => {
    mainState.powerState.systemSuspended = true
    syncPowerMode()
  })
  powerMonitor.on('resume', () => {
    mainState.powerState.systemSuspended = false
    syncPowerMode()
  })
  powerMonitor.on('lock-screen', () => {
    mainState.powerState.screenLocked = true
    syncPowerMode(true)
  })
  powerMonitor.on('unlock-screen', () => {
    mainState.powerState.screenLocked = false
    syncPowerMode(true)
    if (hostAgent?.mediaStreams && hostAgent.mediaStreams.size > 0) {
      for (const streamId of hostAgent.mediaStreams.keys()) {
        hostAgent.requestNativeKeyframe(streamId)
      }
    }
  })

  const schedulePrivacyDisplaySync = () => {
    if (!mainState.privacyConfig || mainState.privacyConfig.mode === 'off') return
    if (privacyDisplaySyncTimer) clearTimeout(privacyDisplaySyncTimer)
    privacyDisplaySyncTimer = setTimeout(() => {
      privacyDisplaySyncTimer = null
      if (mainState.privacyConfig && mainState.privacyConfig.mode !== 'off') {
        showPrivacyCurtain(mainState.privacyConfig)
      }
    }, 150)
  }
  screen.on('display-added', schedulePrivacyDisplaySync)
  screen.on('display-removed', schedulePrivacyDisplaySync)
  screen.on('display-metrics-changed', schedulePrivacyDisplaySync)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else {
      mainWindow.show()
      mainWindow.focus()
    }
  })
})

// The exit controller gives up after EXIT_CLEANUP_TIMEOUT_MS. The asynchronous steps below share one earlier deadline
// (EXIT_STEPS_BUDGET_MS) instead of each bringing its own timeout, so the last ones (stopping the embedded services,
// releasing the power blocker) always get their turn before the controller's cut-off.
const EXIT_CLEANUP_TIMEOUT_MS = 5000
const EXIT_STEPS_BUDGET_MS = 4200
const EXIT_DISPOSE_RESERVE_MS = 1200

const exitCleanup = createExitCleanupController({
  timeoutMs: EXIT_CLEANUP_TIMEOUT_MS,
  runSteps: async () => {
    const stepsDeadline = Date.now() + EXIT_STEPS_BUDGET_MS
    const beforeDeadline = (promise, reserveMs = 0) => {
      let timer = null
      return Promise.race([
        Promise.resolve(promise).catch(() => null),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, stepsDeadline - reserveMs - Date.now()))
        }),
      ]).finally(() => clearTimeout(timer))
    }
    isQuitting = true
    if (updateLaunchTimer) {
      clearTimeout(updateLaunchTimer)
      updateLaunchTimer = null
    }
    if (updatePeriodicTimer) {
      clearInterval(updatePeriodicTimer)
      updatePeriodicTimer = null
    }
    if (privacyDisplaySyncTimer) {
      clearTimeout(privacyDisplaySyncTimer)
      privacyDisplaySyncTimer = null
    }
    closePrivacyCurtain()
    closeDrawOverlay()
    for (const win of terminalWindows.values()) {
      if (win && !win.isDestroyed()) win.destroy()
    }
    terminalWindows.clear()
    for (const win of chromeWindows.values()) {
      if (win && !win.isDestroyed()) win.destroy()
    }
    chromeWindows.clear()
    for (const win of desktopWindows.values()) {
      if (win && !win.isDestroyed()) win.destroy()
    }
    desktopWindows.clear()
    for (const win of pipWindows.values()) {
      if (win && !win.isDestroyed()) win.destroy()
    }
    pipWindows.clear()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy()
      mainWindow = null
    }
    clipboardSyncSubscribers.clear()
    updateClipboardMonitor()
    // Stop capture engines before removing virtual displays so display reconfiguration
    // never races an active ScreenCaptureKit / DXGI capture session.
    // Display removal runs on the native addon's own queue (hostAgent.sendHelperCommand), so a window server that
    // does not answer leaves these promises pending without blocking this thread, and the deadline still fires.
    await beforeDeadline((async () => {
      await hostAgent?.stopRendererMediaStreams?.().catch(() => {})
      if (hostAgent?.tvControl) {
        await hostAgent.tvControlEnd(hostAgent.tvControl.sid, 'app-quit', { lock: false }).catch(() => {})
      }
      for (const vdId of Array.from(activeVirtualDisplayIds)) {
        await hostAgent?.removeVirtualDisplay?.(vdId).catch(() => {})
      }
    })(), EXIT_DISPOSE_RESERVE_MS)
    activeVirtualDisplayIds.clear()
    mainState.mirroredVirtualDisplayId = null
    await hostAgent?.dispose?.({ timeoutMs: Math.max(0, stepsDeadline - Date.now()) }).catch(() => {})
    embeddedService?.stop()
    embeddedDaemon?.stop()
    mainState.preventSleepRequested = false
    syncPowerSaveBlocker()
    if (mainState.sleepBlockerId !== null && powerSaveBlocker.isStarted(mainState.sleepBlockerId)) {
      powerSaveBlocker.stop(mainState.sleepBlockerId)
    }
    mainState.sleepBlockerId = null
    mainState.sleepBlockerMode = null
  },
  onComplete: (reason) => {
    if (reason === 'before-quit') {
      app.quit()
    } else {
      app.exit(0)
    }
  },
  onForceExit: () => {
    app.exit(1)
  },
})

app.on('before-quit', (ev) => {
  exitCleanup.handleBeforeQuit(ev)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    exitCleanup.handleSignal(sig)
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

