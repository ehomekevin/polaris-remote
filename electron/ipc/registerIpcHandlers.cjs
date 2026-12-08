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
  nativeImage,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
} = require('electron')
const { IPC_CHANNELS, IPC_EVENTS } = require('../../shared/ipcChannels.cjs')
const { displayReconfigGate, listScreenSourcesGated } = require('../displayReconfigGate.cjs')

// A removed virtual display is released this long after the request: the controller sends remove_virtual_display
// right before session:close, and the host's capture teardown must be over before the display reconfigures.
const VIRTUAL_DISPLAY_REMOVE_DEFER_MS = 1200

/**
 * Registers all Electron main-process IPC handlers grouped by subsystem domain.
 */
function registerIpcHandlers(deps) {
  const {
    state,
    getMainWindow,
    getHostAgent,
    getEmbeddedDaemon,
    getEmbeddedService,
    getPrivacyWindows,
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
    updater,
  } = deps

  // ---------------------------------------------------------------------------
  // 1. System Info, Config, Secrets Sync & Diagnostics
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.GET_SYSTEM_INFO, async () => {
    const hostAgent = getHostAgent()
    const signalArg = process.argv.find((a) => a.startsWith('--signal='))
    const defaultSignalUrl =
      (signalArg ? signalArg.slice('--signal='.length) : '') || process.env.EASYREMOTE_SIGNAL_URL || ''
    const displays = screen.getAllDisplays()
    const info = await hostAgent.getSystemInfo(displays)
    const electronTrusted =
      process.platform === 'darwin' ? systemPreferences.isTrustedAccessibilityClient(false) : true
    return {
      ...info,
      accessibilityTrusted: Boolean(info.accessibilityTrusted || electronTrusted),
      defaultSignalingUrl: defaultSignalUrl,
      screenRecordingStatus:
        process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted',
    }
  })

  ipcMain.handle(IPC_CHANNELS.GET_SYSTEM_METRICS, async () => getHostAgent().collectMetrics())

  ipcMain.handle(IPC_CHANNELS.GET_DIAGNOSTICS, async () => {
    const subs = await getHostAgent().ensureSubsystems()
    const embeddedDaemon = getEmbeddedDaemon()
    const embeddedService = getEmbeddedService()
    const daemonDiag = embeddedDaemon ? await embeddedDaemon.getDiagnostics() : { ok: false }
    const svcStatus = embeddedService ? await embeddedService.getStatus() : { ok: false }
    return {
      ok: true,
      daemon: daemonDiag,
      service: svcStatus,
      dataDir: subs.configStore.getDataDirectoryInfo(),
      streamerPolicy: subs.streamerPolicy.evaluateStreamerPolicy(),
    }
  })

  ipcMain.handle(IPC_CHANNELS.LOAD_CONFIG, async () => {
    const subs = await getHostAgent().ensureSubsystems()
    return { ok: true, config: subs.configStore.loadConfig() }
  })

  ipcMain.handle(IPC_CHANNELS.SAVE_CONFIG, async (_ev, patch) => {
    const subs = await getHostAgent().ensureSubsystems()
    return { ok: true, config: subs.configStore.saveConfig(patch || {}) }
  })

  ipcMain.handle(IPC_CHANNELS.SYNC_RELAY_TOKEN, async (_ev, opts = {}) => {
    const subs = await getHostAgent().ensureSubsystems()
    const force = Boolean(opts?.force)
    const existing = String(subs.configStore.loadConfig().signalingToken || '').trim()
    if (!force && existing) {
      return { ok: true, token: existing, source: 'encrypted-store' }
    }
    const envToken = String(process.env.EASYREMOTE_AUTH_TOKEN || '').trim()
    if (envToken) {
      subs.configStore.saveConfig({ signalingToken: envToken })
      return { ok: true, token: envToken, source: 'env' }
    }

    const localTokenFiles = [
      path.join(__dirname, '..', '..', 'deploy', 'aliyun-ecs', '.env'),
      path.join(__dirname, '..', '..', '.env'),
      path.join(process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'), 'relay_token'),
    ]
    for (const filePath of localTokenFiles) {
      try {
        if (!fs.existsSync(filePath)) continue
        const content = fs.readFileSync(filePath, 'utf8')
        let found = ''
        for (const rawLine of content.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line || line.startsWith('#')) continue
          if (line.startsWith('EASYREMOTE_AUTH_TOKEN=')) {
            found = line.slice('EASYREMOTE_AUTH_TOKEN='.length).trim().replace(/^['"]|['"]$/g, '')
            break
          }
          if (filePath.endsWith('relay_token') && !line.includes('=')) {
            found = line
            break
          }
        }
        if (found && !/\s/.test(found)) {
          subs.configStore.saveConfig({ signalingToken: found })
          return { ok: true, token: found, source: 'local-env-file' }
        }
      } catch {
        // ignore unreadable local fallback file
      }
    }

    const rawHost = String(opts?.sshHost || process.env.EASYREMOTE_SSH_HOST || '').trim()
    if (!rawHost || !/^[a-zA-Z0-9._@-]+$/.test(rawHost)) {
      if (existing) {
        return { ok: true, token: existing, source: 'encrypted-store' }
      }
      return {
        ok: false,
        message: '未配置 SSH 主机（请设置 EASYREMOTE_SSH_HOST 或手动输入一次 Token 自动加密保存）',
      }
    }
    const sshHost = rawHost
    const sshToken = await new Promise((resolve) => {
      execFile(
        'ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=4',
          sshHost,
          'grep ^EASYREMOTE_AUTH_TOKEN= /opt/easyremote/.env | cut -d= -f2-',
        ],
        { timeout: 6000 },
        (err, stdout) => {
          if (err) return resolve('')
          const val = String(stdout || '').trim()
          if (!val || /\s/.test(val)) return resolve('')
          resolve(val)
        }
      )
    })
    if (sshToken) {
      subs.configStore.saveConfig({ signalingToken: sshToken })
      return { ok: true, token: sshToken, source: `ssh:${sshHost}` }
    }
    if (existing) {
      return { ok: true, token: existing, source: 'encrypted-store' }
    }
    return {
      ok: false,
      message: `未检测到本地配置/.env 或免密 SSH(${sshHost})，请手动粘贴一次后自动加密保存`,
    }
  })

  ipcMain.handle(IPC_CHANNELS.GET_DEVICE_PREFS, async (_ev, deviceKey) => {
    const subs = await getHostAgent().ensureSubsystems()
    return {
      ok: true,
      preferences: deviceKey
        ? subs.configStore.getDevicePreferences(deviceKey)
        : subs.configStore.getAllDevicePreferences(),
    }
  })

  ipcMain.handle(IPC_CHANNELS.SET_DEVICE_PREFS, async (_ev, deviceKey, prefs) => {
    const subs = await getHostAgent().ensureSubsystems()
    return {
      ok: true,
      preferences: subs.configStore.setDevicePreferences(deviceKey, prefs || {}),
    }
  })

  ipcMain.handle(IPC_CHANNELS.GET_STREAMER_POLICY, async (_ev, opts) => {
    const subs = await getHostAgent().ensureSubsystems()
    return subs.streamerPolicy.evaluateStreamerPolicy(opts || {})
  })

  ipcMain.handle(IPC_CHANNELS.GET_UDP_POLICY, async (_ev, opts) => {
    try {
      const mod = await import('../../runtime/subsystems/tunDetector.mjs')
      return await mod.getUdpPolicy({ force: Boolean(opts && opts.force) })
    } catch (e) {
      return { detected: 'uncertain', reason: 'detector_error' }
    }
  })

  ipcMain.handle(IPC_CHANNELS.DETECT_SYSTEM_PROXY, async () => {
    const subs = await getHostAgent().ensureSubsystems()
    return { ok: true, systemProxy: await subs.proxyManager.detectSystemProxy() }
  })

  ipcMain.handle(IPC_CHANNELS.TEST_PROXY, async (_ev, params) => {
    const subs = await getHostAgent().ensureSubsystems()
    return subs.proxyManager.testProxy(params || {})
  })

  ipcMain.handle(IPC_CHANNELS.APPLY_PROXY, async (_ev, settings) => {
    const subs = await getHostAgent().ensureSubsystems()
    const cfg = await subs.proxyManager.toElectronProxyConfig(settings || {})
    await session.defaultSession.setProxy(cfg)
    return { ok: true, applied: cfg }
  })

  ipcMain.handle(IPC_CHANNELS.SEND_WOL, async (_ev, macAddress, broadcastAddress) => {
    const subs = await getHostAgent().ensureSubsystems()
    return subs.wolSender.sendWakeOnLan(macAddress, broadcastAddress || '255.255.255.255')
  })

  ipcMain.handle(IPC_CHANNELS.PROBE_BACKBONE_NODES, async (_ev, nodes) =>
    getHostAgent().probeBackboneNodes(nodes || [])
  )

  ipcMain.handle(IPC_CHANNELS.PROBE_STUN_SERVERS, async (_ev, pool) =>
    getHostAgent().probeStunServers(pool)
  )

  ipcMain.handle(IPC_CHANNELS.DISCOVER_LAN_SIGNALING, async (_ev, opts) =>
    getHostAgent().discoverLanSignaling(opts || {})
  )

  // D1b: only the main window may attach as this device's app on its own LAN hub. Messages for it go to that
  // window alone (never broadcast); a destroyed or crashed renderer detaches.
  const lanSelfAttachBySender = new WeakMap()
  ipcMain.handle(IPC_CHANNELS.LAN_SELF_ATTACH, async (ev) => {
    const win = getMainWindow()
    if (!win || win.isDestroyed() || ev.sender !== win.webContents) return { ok: false, error: 'MAIN_WINDOW_ONLY' }
    const sender = ev.sender
    const box = { attachId: '' }
    const res = await getHostAgent().lanSelfAttach({
      deliver: (msg) => {
        if (!sender.isDestroyed()) sender.send(IPC_EVENTS.LAN_SELF_MESSAGE, { attachId: box.attachId, msg })
      },
      onClosed: (reason) => {
        if (!sender.isDestroyed()) sender.send(IPC_EVENTS.LAN_SELF_CLOSED, { attachId: box.attachId, reason })
      },
    })
    if (!res?.ok) return res
    box.attachId = res.attachId
    if (!lanSelfAttachBySender.has(sender)) {
      const detach = () => {
        const cur = lanSelfAttachBySender.get(sender)
        if (cur) getHostAgent().lanSelfDetach(cur, 'renderer_gone')
      }
      sender.once('destroyed', detach)
      sender.once('render-process-gone', detach)
    }
    lanSelfAttachBySender.set(sender, res.attachId)
    return res
  })

  ipcMain.handle(IPC_CHANNELS.LAN_SELF_SEND, (ev, attachId, msg) => {
    if (lanSelfAttachBySender.get(ev.sender) !== attachId) return false
    return getHostAgent().lanSelfSend(attachId, msg)
  })

  ipcMain.handle(IPC_CHANNELS.LAN_SELF_DETACH, (ev, attachId) => {
    if (lanSelfAttachBySender.get(ev.sender) !== attachId) return false
    return getHostAgent().lanSelfDetach(attachId, 'renderer_detach')
  })

  ipcMain.handle(IPC_CHANNELS.LAN_HOST_STATUS, async () =>
    getHostAgent().lanHostStatus()
  )

  ipcMain.handle(IPC_CHANNELS.LAN_SET_DISCOVERABLE, async (_ev, enabled) =>
    getHostAgent().lanSetDiscoverable(Boolean(enabled))
  )

  ipcMain.handle(IPC_CHANNELS.LAN_CREATE_PAIR_CODE, async () =>
    getHostAgent().lanCreatePairCode()
  )

  ipcMain.handle(IPC_CHANNELS.LAN_CLAIM_PAIR_CODE, async (_ev, opts) =>
    getHostAgent().lanClaimPairCode(opts || {})
  )

  ipcMain.handle(IPC_CHANNELS.LAN_SECOND_SCREEN_SESSION, async (_ev, opts) =>
    getHostAgent().lanSecondScreenSession(opts || {})
  )

  ipcMain.handle(IPC_CHANNELS.LAN_SECOND_SCREEN_RECEIVERS, async () => getHostAgent().lanSecondScreenReceivers())

  ipcMain.handle(IPC_CHANNELS.LAN_SEARCH_TVS, async () => getHostAgent().lanSearchTvs())

  ipcMain.handle(IPC_CHANNELS.LAN_INVITE_TV, async (_ev, address) => getHostAgent().lanInviteTv(String(address || '')))

  // D4b: a paired TV controls this computer's main screen.
  ipcMain.handle(IPC_CHANNELS.LAN_SET_RECEIVER_CONTROL, async (_ev, publicKeyHex, mode) =>
    getHostAgent().lanSetReceiverControl(String(publicKeyHex || ''), mode === 'control' || mode === 'view' ? mode : null)
  )
  ipcMain.handle(IPC_CHANNELS.TV_CONTROL_STATE, async () => getHostAgent().tvControlState())
  ipcMain.handle(IPC_CHANNELS.TV_CONTROL_STOP, async () => getHostAgent().tvControlStop())
  ipcMain.handle(IPC_CHANNELS.TV_CONTROL_SET_MODE, async (_ev, mode) =>
    getHostAgent().tvControlSetMode(mode === 'view' ? 'view' : 'control')
  )
  ipcMain.handle(IPC_CHANNELS.TV_CONTROL_SET_CONFIG, async (_ev, patch) => {
    const p = patch && typeof patch === 'object' ? patch : {}
    return getHostAgent().tvControlSetConfig({
      ...(typeof p.allowTvControl === 'boolean' ? { allowTvControl: p.allowTvControl } : {}),
      ...(typeof p.lockAfter === 'boolean' ? { lockAfter: p.lockAfter } : {}),
    })
  })

  ipcMain.handle(IPC_CHANNELS.LAN_UPDATE_METADATA, async (_ev, patch) =>
    getHostAgent().lanUpdateMetadata(patch || {})
  )

  ipcMain.handle(IPC_CHANNELS.NETWORK_DIAGNOSE, async (_ev, opts) =>
    getHostAgent().networkDiagnose(opts || {})
  )

  // ---------------------------------------------------------------------------
  // 2. Native Media, Capture, Displays & Window Controls
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.START_NATIVE_MEDIA_STREAM, async (_ev, opts) => {
    // Marked as the renderer's here, before anything awaits: if the renderer goes away while the start is still
    // waiting, stopRendererMediaStreams() cancels it together with the renderer's running streams.
    const res = await getHostAgent().startNativeMediaStream({ ...(opts || {}), owner: 'renderer' })
    syncPowerSaveBlocker?.()
    return res
  })

  ipcMain.handle(IPC_CHANNELS.STOP_NATIVE_MEDIA_STREAM, async (_ev, streamId) => {
    const res = await getHostAgent().stopNativeMediaStream(streamId)
    syncPowerSaveBlocker?.()
    return res
  })

  ipcMain.handle(IPC_CHANNELS.REQUEST_NATIVE_KEYFRAME, async (_ev, streamId) =>
    getHostAgent().requestNativeKeyframe(streamId)
  )

  ipcMain.handle(IPC_CHANNELS.RECONFIGURE_NATIVE_MEDIA_STREAM, async (_ev, streamId, opts) =>
    getHostAgent().reconfigureNativeMediaStream(streamId, opts || {})
  )

  ipcMain.handle(IPC_CHANNELS.SET_CLOSE_ACTION, async (_ev, action) => {
    state.closeAction = action === 'quit' ? 'quit' : 'hide'
    updateTrayStatus?.({})
    return { ok: true, closeAction: state.closeAction }
  })

  ipcMain.handle(IPC_CHANNELS.SET_AUTO_START, async (_ev, enabled) => {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled), openAsHidden: true })
      return { ok: true, autoStart: Boolean(enabled) }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_PATH, async (_ev, dirPath) => {
    const expanded = String(dirPath || '~/Downloads/EasyRemote').replace(/^~(?=\/|$)/, os.homedir())
    fs.mkdirSync(expanded, { recursive: true })
    const errMsg = await shell.openPath(expanded)
    return { ok: !errMsg, path: expanded, error: errMsg || undefined }
  })

  ipcMain.handle(IPC_CHANNELS.LAUNCH_APP, async (_ev, appName) => getHostAgent().launchApp(appName))

  ipcMain.handle(IPC_CHANNELS.POWER_ACTION, async (_ev, action) => getHostAgent().powerAction(action))

  ipcMain.handle(IPC_CHANNELS.DRAW_OVERLAY, async (_ev, payload) => {
    const action = payload?.action || 'stroke'
    if (action === 'close') {
      closeDrawOverlay()
      return { ok: true, active: false }
    }
    const win = ensureDrawOverlayWindow()
    if (action === 'clear') {
      await win.webContents.executeJavaScript('window.clearStrokes && window.clearStrokes()').catch(() => {})
      return { ok: true, cleared: true }
    }
    if (action === 'stroke' && payload?.stroke) {
      const arg = JSON.stringify(payload.stroke)
      await win.webContents.executeJavaScript(`window.addStroke && window.addStroke(${arg})`).catch(() => {})
      return { ok: true }
    }
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.SAVE_SCREENSHOT, async (_ev, { fileName, base64, targetDir }) => {
    const name = fileName || `EasyRemote_Screenshot_${Date.now()}.png`
    const cleanB64 = String(base64 || '').replace(/^data:image\/\w+;base64,/, '')
    return getHostAgent().writeFileBase64(targetDir || '~/Downloads/EasyRemote', name, cleanB64)
  })

  ipcMain.handle(IPC_CHANNELS.GET_CAPTURE_SOURCE_ID, async (_ev, targetDisplayId) => {
    try {
      // A display the rest of the desktop mirrors is the only thing worth capturing while it exists.
      const mirrored = Number(state.mirroredVirtualDisplayId || 0)
      const wanted = Number(targetDisplayId || (mirrored && activeVirtualDisplayIds.has(mirrored) ? mirrored : 0))
      let sources = await listScreenSourcesGated({ desktopCapturer, screen })
      let matchedTarget = false
      if (wanted > 0) {
        matchedTarget = sources.some((s) => s.display_id && String(s.display_id) === String(wanted))
        for (let attempt = 0; attempt < 10 && !matchedTarget; attempt++) {
          await new Promise((r) => setTimeout(r, 150))
          sources = await listScreenSourcesGated({ desktopCapturer, screen })
          matchedTarget = sources.some((s) => s.display_id && String(s.display_id) === String(wanted))
        }
      }
      const target =
        (wanted > 0 && sources.find((s) => s.display_id && String(s.display_id) === String(wanted))) ||
        sources[state.selectedMonitorIndex] ||
        sources[0]
      if (!target) return { ok: false, error: '未检测到可用屏幕采集源' }
      const displays = screen.getAllDisplays()
      const matchedDisplay =
        (wanted > 0 && displays.find((d) => String(d.id) === String(wanted))) ||
        displays.find((d) => target.display_id && String(d.id) === String(target.display_id)) ||
        displays[state.selectedMonitorIndex] ||
        screen.getPrimaryDisplay()
      const scaleFactor = matchedDisplay?.scaleFactor || 1
      const logicalWidth = matchedDisplay?.size?.width || 1920
      const logicalHeight = matchedDisplay?.size?.height || 1080
      return {
        ok: true,
        sourceId: target.id,
        name: target.name,
        displayId: matchedDisplay?.id,
        width: logicalWidth,
        height: logicalHeight,
        scaleFactor,
        pixelWidth: Math.round(logicalWidth * scaleFactor),
        pixelHeight: Math.round(logicalHeight * scaleFactor),
        matchedTarget,
        screenRecordingStatus:
          process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted',
      }
    } catch (err) {
      return {
        ok: false,
        error: err?.message || '获取屏幕源失败（需授予屏幕录制权限）',
        screenRecordingStatus:
          process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted',
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.CAPTURE_DISPLAY_FRAME, async (_ev, opts = {}) => {
    const screenStatus =
      process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted'
    try {
      const wanted = Number(opts?.targetDisplayId || 0)
      const maxEdge = Math.min(1920, Math.max(480, Number(opts?.maxEdge || 1600)))
      const quality = Math.min(92, Math.max(35, Number(opts?.quality || 72)))
      const displays = screen.getAllDisplays()
      const matchedDisplay =
        (wanted > 0 && displays.find((d) => String(d.id) === String(wanted))) ||
        displays[state.selectedMonitorIndex] ||
        screen.getPrimaryDisplay()
      const dw = Math.max(1, matchedDisplay?.size?.width || 1920)
      const dh = Math.max(1, matchedDisplay?.size?.height || 1080)
      const scale = maxEdge / Math.max(dw, dh)
      const thumbW = Math.max(2, Math.round(dw * Math.min(1, scale)))
      const thumbH = Math.max(2, Math.round(dh * Math.min(1, scale)))

      if (process.platform === 'darwin' && screenStatus === 'granted') {
        const nativeShot = await getHostAgent().captureScreenshotNative({
          displayId: matchedDisplay?.id || wanted || 0,
          maxEdge,
          quality,
        })
        if (nativeShot?.ok && nativeShot.dataUrl) {
          return {
            ok: true,
            dataUrl: nativeShot.dataUrl,
            width: nativeShot.width || thumbW,
            height: nativeShot.height || thumbH,
            matchedTarget: Boolean(wanted > 0 ? nativeShot.matchedTarget : true),
            screenRecordingStatus: screenStatus,
          }
        }
      }

      const sources = await listScreenSourcesGated({
        desktopCapturer,
        screen,
        thumbnailSize: { width: thumbW, height: thumbH },
      })
      const target =
        (wanted > 0 && sources.find((s) => s.display_id && String(s.display_id) === String(wanted))) ||
        sources[state.selectedMonitorIndex] ||
        sources[0]
      if (!target) {
        return {
          ok: false,
          screenRecordingStatus: screenStatus,
          error:
            screenStatus !== 'granted'
              ? 'macOS 未授予屏幕录制权限（请在系统设置 -> 隐私与安全性 -> 屏幕录制中开启 Electron 并重启应用）'
              : '未检测到可用屏幕采集源',
        }
      }
      if (!target.thumbnail || target.thumbnail.isEmpty()) {
        return {
          ok: false,
          screenRecordingStatus: screenStatus,
          error:
            screenStatus !== 'granted'
              ? 'macOS 未授予屏幕录制权限，缩略图采集为空（请在系统设置开启后重启应用）'
              : '屏幕缩略图采集为空',
        }
      }
      const jpgBuf = target.thumbnail.toJPEG(quality)
      if (!jpgBuf || jpgBuf.length === 0) {
        return { ok: false, screenRecordingStatus: screenStatus, error: 'JPEG 编码失败' }
      }
      const sz = target.thumbnail.getSize()
      return {
        ok: true,
        dataUrl: `data:image/jpeg;base64,${jpgBuf.toString('base64')}`,
        width: sz.width || thumbW,
        height: sz.height || thumbH,
        matchedTarget: Boolean(wanted > 0 && target.display_id && String(target.display_id) === String(wanted)),
        screenRecordingStatus: screenStatus,
      }
    } catch (err) {
      return {
        ok: false,
        screenRecordingStatus: screenStatus,
        error:
          screenStatus !== 'granted'
            ? 'macOS 未授予屏幕录制权限（请在系统设置 -> 隐私与安全性 -> 屏幕录制中开启 Electron 并重启应用）'
            : err?.message || '屏幕帧抓取失败',
      }
    }
  })

  const fullscreenStates = new WeakMap()

  const applySerializedFullscreen = (targetWin, desired) => {
    if (!targetWin || targetWin.isDestroyed()) return false
    let st = fullscreenStates.get(targetWin)
    if (!st) {
      st = {
        transitioning: false,
        pending: null,
        timer: null,
        listenersAttached: false,
      }
      fullscreenStates.set(targetWin, st)
    }
    const flushNext = () => {
      if (st.timer) {
        clearTimeout(st.timer)
        st.timer = null
      }
      st.transitioning = false
      if (targetWin.isDestroyed()) {
        st.pending = null
        return
      }
      if (st.pending !== null && st.pending !== targetWin.isFullScreen()) {
        const nextDesired = st.pending
        st.pending = null
        applySerializedFullscreen(targetWin, nextDesired)
      } else {
        st.pending = null
      }
    }
    if (!st.listenersAttached) {
      st.listenersAttached = true
      targetWin.on('enter-full-screen', flushNext)
      targetWin.on('leave-full-screen', flushNext)
      targetWin.once('closed', () => {
        if (st.timer) clearTimeout(st.timer)
        st.timer = null
        st.pending = null
        st.transitioning = false
      })
    }

    if (st.transitioning) {
      st.pending = Boolean(desired)
      return targetWin.isFullScreen()
    }
    const nextBool = Boolean(desired)
    if (targetWin.isFullScreen() === nextBool) {
      return nextBool
    }
    if (process.platform === 'darwin') {
      st.transitioning = true
      st.timer = setTimeout(flushNext, 1000)
    }
    targetWin.setFullScreen(nextBool)
    return targetWin.isFullScreen()
  }

  ipcMain.handle(IPC_CHANNELS.SET_WINDOW_FULLSCREEN, async (ev, fullscreen) => {
    const targetWin = BrowserWindow.fromWebContents(ev.sender) || getMainWindow()
    if (!targetWin || targetWin.isDestroyed()) return { ok: false }
    const actual = applySerializedFullscreen(targetWin, Boolean(fullscreen))
    return { ok: true, fullscreen: actual }
  })

  ipcMain.handle(IPC_CHANNELS.SET_WINDOW_ALWAYS_ON_TOP, async (ev, enabled) => {
    const targetWin = BrowserWindow.fromWebContents(ev.sender) || getMainWindow()
    if (!targetWin || targetWin.isDestroyed()) return { ok: false }
    targetWin.setAlwaysOnTop(Boolean(enabled), 'floating')
    return { ok: true, alwaysOnTop: targetWin.isAlwaysOnTop() }
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_DESKTOP_WINDOW, async (_ev, params) => openDesktopWindow(params))

  ipcMain.handle(IPC_CHANNELS.OPEN_PIP_WINDOW, async (_ev, params) => {
    if (typeof openPipWindow !== 'function') return { ok: false, error: 'openPipWindow unavailable' }
    return openPipWindow(params)
  })

  ipcMain.handle(IPC_CHANNELS.SET_WINDOW_OPACITY, async (ev, opacity) => {
    const targetWin = BrowserWindow.fromWebContents(ev.sender) || getMainWindow()
    if (!targetWin || targetWin.isDestroyed()) return { ok: false }
    const clamped = Math.max(0.25, Math.min(1, Number(opacity) || 1))
    targetWin.setOpacity(clamped)
    return { ok: true, opacity: targetWin.getOpacity() }
  })

  ipcMain.handle(IPC_CHANNELS.SET_WINDOW_ASPECT_RATIO, async (ev, ratio) => {
    const targetWin = BrowserWindow.fromWebContents(ev.sender) || getMainWindow()
    if (!targetWin || targetWin.isDestroyed()) return { ok: false }
    const val = Number(ratio)
    if (typeof targetWin.setAspectRatio === 'function') {
      targetWin.setAspectRatio(Number.isFinite(val) && val > 0 ? val : 0)
    }
    return { ok: true, ratio: Number.isFinite(val) && val > 0 ? val : 0 }
  })

  ipcMain.handle(IPC_CHANNELS.SET_SYSTEM_HOTKEY_CAPTURE, async (ev, enabled) => {
    const active = Boolean(enabled)
    state.systemHotkeyCapture = active
    try {
      if (ev.sender && !ev.sender.isDestroyed() && typeof ev.sender.setIgnoreMenuShortcuts === 'function') {
        ev.sender.setIgnoreMenuShortcuts(active)
      }
    } catch {
      // ignore if unsupported
    }
    return {
      ok: true,
      enabled: active,
      method:
        ev.sender && typeof ev.sender.setIgnoreMenuShortcuts === 'function'
          ? 'ignore-menu-shortcuts'
          : 'state-only',
    }
  })

  ipcMain.handle(IPC_CHANNELS.SET_DEVICE_UNLOCK_PASSWORD, async (_ev, deviceKey, password) => {
    const subs = await getHostAgent().ensureSubsystems()
    return subs.configStore.setDeviceUnlockPassword(deviceKey, password)
  })

  ipcMain.handle(IPC_CHANNELS.HAS_DEVICE_UNLOCK_PASSWORD, async (_ev, deviceKey) => {
    const subs = await getHostAgent().ensureSubsystems()
    return { ok: true, hasPassword: subs.configStore.hasDeviceUnlockPassword(deviceKey) }
  })

  ipcMain.handle(IPC_CHANNELS.PROMPT_TOUCH_ID_UNLOCK, async (_ev, deviceKey, reason) => {
    const subs = await getHostAgent().ensureSubsystems()
    const password = subs.configStore.getDeviceUnlockPassword(deviceKey)
    if (!password) {
      return { ok: false, error: '未设置该设备的锁屏托管密码' }
    }
    if (process.platform === 'darwin' && typeof systemPreferences.canPromptTouchID === 'function') {
      try {
        if (systemPreferences.canPromptTouchID()) {
          await systemPreferences.promptTouchID(
            String(reason || '验证 Touch ID 以自动填充并解锁远端设备锁屏')
          )
        }
      } catch (err) {
        return { ok: false, cancelled: true, error: err?.message || 'Touch ID 验证未通过' }
      }
    }
    return { ok: true, password }
  })

  ipcMain.handle(IPC_CHANNELS.SELECT_CAPTURE_DISPLAY, async (_ev, index) => {
    state.selectedMonitorIndex = Math.max(0, Number(index) || 0)
    return { ok: true, selectedMonitorIndex: state.selectedMonitorIndex }
  })

  // ---------------------------------------------------------------------------
  // 3. Input, Privacy, Virtual Display, Clipboard & Permissions
  // ---------------------------------------------------------------------------
  // Second gate for a view-only host session (D2a): the renderer drops input from a view grant, and the main
  // process refuses to inject while that grant stands, so a renderer that misbehaves still cannot move input.
  let hostInputPermission = 'full'
  ipcMain.handle(IPC_CHANNELS.SET_HOST_INPUT_PERMISSION, async (_ev, permission) => {
    hostInputPermission = permission === 'view' || permission === 'second-screen' ? permission : 'full'
    return { ok: true, permission: hostInputPermission }
  })
  // Input is relayed from the controller as-is, so the helper's virtual display commands are refused here: they only
  // run through the virtual display handlers (one at a time through displayReconfigGate, tracked, and only for an
  // active controller session), never raw from a peer.
  const DISPLAY_RECONFIG_HELPER_COMMANDS = new Set([
    'create_virtual_display',
    'remove_virtual_display',
    'update_virtual_display_settings',
    'activate_virtual_display_hidpi',
    'mirror_to_virtual_display',
    'unmirror_virtual_display',
  ])
  ipcMain.handle(IPC_CHANNELS.INJECT_INPUT, async (_ev, cmd) => {
    if (hostInputPermission !== 'full') return { ok: false, error: 'view-only-session' }
    if (DISPLAY_RECONFIG_HELPER_COMMANDS.has(String(cmd?.type || ''))) return { ok: false, error: 'not_an_input_command' }
    return getHostAgent().sendHelperCommand(cmd)
  })
  ipcMain.handle(IPC_CHANNELS.SET_PRIVACY_SCREEN, async (_ev, opts) => showPrivacyCurtain(opts || {}))

  ipcMain.handle(IPC_CHANNELS.SET_PRIVACY_UNLOCK_SHORTCUT, async (_ev, shortcut) => {
    const clean = String(shortcut || '').trim()
    if (!clean) return { ok: false, shortcut: state.localUnlockShortcut }
    try {
      globalShortcut.unregister(state.localUnlockShortcut)
    } catch {
      // ignore
    }
    state.localUnlockShortcut = clean
    if (getPrivacyWindows().length > 0) {
      registerPrivacyUnlockHotkey()
    }
    return { ok: true, shortcut: state.localUnlockShortcut }
  })

  ipcMain.handle(IPC_CHANNELS.SET_SYSTEM_MUTE, async (_ev, muted) =>
    getHostAgent().setSystemMute(Boolean(muted))
  )

  const virtualDisplayMetricTimers = new Map()
  if (process.platform === 'darwin') {
    screen.on('display-metrics-changed', (_ev, display) => {
      const did = Number(display?.id || 0)
      if (!did || !activeVirtualDisplayIds.has(did)) return
      const prevTimer = virtualDisplayMetricTimers.get(did)
      if (prevTimer) clearTimeout(prevTimer)
      const timer = setTimeout(() => {
        virtualDisplayMetricTimers.delete(did)
        if (!activeVirtualDisplayIds.has(did)) return
        const latest = screen.getAllDisplays().find((d) => Number(d.id) === did) || display
        if (!latest?.bounds) return
        const logicalWidth = Math.max(2, Math.round(latest.bounds.width))
        const logicalHeight = Math.max(2, Math.round(latest.bounds.height))
        const scaleFactor = Math.max(1, Number(latest.scaleFactor || 1))
        const pixelWidth = Math.max(2, Math.round(logicalWidth * scaleFactor) & ~1)
        const pixelHeight = Math.max(2, Math.round(logicalHeight * scaleFactor) & ~1)
        broadcastToRenderers(IPC_EVENTS.VIRTUAL_DISPLAY_METRICS_CHANGED, {
          displayId: did,
          logicalWidth,
          logicalHeight,
          pixelWidth,
          pixelHeight,
          scaleFactor,
        })
      }, 140)
      virtualDisplayMetricTimers.set(did, timer)
    })
  }

  // Creating, mode-switching and removing virtual displays all reconfigure the display layout: they run one at a
  // time through displayReconfigGate, apart from capture-source enumeration (see displayReconfigGate.cjs).
  // The extra shapes a display was created with (a controller's other sizes and orientation). macOS keeps only the
  // modes of the first mode's orientation, so a rotation re-applies settings; passing these again keeps the other
  // sizes registered, and a later switch to one of them stays a plain mode change.
  const virtualDisplayExtraModes = new Map()

  ipcMain.handle(IPC_CHANNELS.CREATE_VIRTUAL_DISPLAY, (_ev, opts) =>
    displayReconfigGate.runReconfig(() => createVirtualDisplayNow(opts))
  )

  // With opts.mirrorHost (a controller asking for a display shaped like itself), the new display becomes the whole
  // desktop once it is in its HiDPI mode: the physical displays mirror it, it is the main display and the default
  // capture target (state.mirroredVirtualDisplayId) until it is removed.
  async function createVirtualDisplayNow(rawOpts) {
    const { mirrorHost, ...opts } = rawOpts || {}
    const hostAgent = getHostAgent()
    // Only one display is the desktop at a time: a controller display that is still mirrored (its session ended
    // without releasing it, or the controller recreates it) is released before the new one, whatever the renderer
    // did. Second-screen displays are never mirrored, so they are never touched here.
    const previous = Number(state.mirroredVirtualDisplayId || 0)
    if (mirrorHost && previous) {
      state.mirroredVirtualDisplayId = null
      activeVirtualDisplayIds.delete(previous)
      virtualDisplayExtraModes.delete(previous)
      await hostAgent.sendHelperCommand({ type: 'remove_virtual_display', displayId: previous }).catch(() => null)
      syncSecondScreenWakeLock()
    }
    const res = await hostAgent.sendHelperCommand({ type: 'create_virtual_display', ...opts })
    if (res?.ok && res.displayId && Array.isArray(opts.extraModes) && opts.extraModes.length) {
      virtualDisplayExtraModes.set(Number(res.displayId), opts.extraModes)
    }
    const created = await activateVirtualDisplay(hostAgent, res)
    if (mirrorHost && process.platform === 'darwin' && created?.ok && created.displayId) {
      const mir = await hostAgent.sendHelperCommand({ type: 'mirror_to_virtual_display', displayId: created.displayId })
      if (mir?.ok) state.mirroredVirtualDisplayId = Number(created.displayId)
      return { ...created, mirrored: Boolean(mir?.ok), ...(mir?.ok ? {} : { mirrorError: mir?.error || 'mirror_failed' }) }
    }
    return created
  }

  async function activateVirtualDisplay(hostAgent, res) {
    if (res?.ok && res.displayId) {
      activeVirtualDisplayIds.add(Number(res.displayId))
      syncSecondScreenWakeLock()
    }
    if (process.platform === 'darwin' && res?.ok && res.displayId) {
      for (let attempt = 0; attempt < 18; attempt++) {
        await new Promise((r) => setTimeout(r, 60))
        const act = await hostAgent.sendHelperCommand({
          type: 'activate_virtual_display_hidpi',
          displayId: res.displayId,
          width: res.width,
          height: res.height,
          hiDPI: res.hiDPI !== false,
        })
        if (act?.ok && act.ready && act.logicalWidth > 0) {
          await new Promise((r) => setTimeout(r, 40))
          return {
            ...res,
            boundsWidth: act.boundsWidth,
            boundsHeight: act.boundsHeight,
            logicalWidth: act.logicalWidth,
            logicalHeight: act.logicalHeight,
            pixelWidth: act.pixelWidth,
            pixelHeight: act.pixelHeight,
            actualHiDPI: act.actualHiDPI,
          }
        }
      }
    }
    return res
  }

  ipcMain.handle(IPC_CHANNELS.SWITCH_VIRTUAL_DISPLAY_MODE, (_ev, opts = {}) =>
    displayReconfigGate.runReconfig(async () => keepMirroredAfterModeSwitch(opts, await switchVirtualDisplayModeNow(opts)))
  )

  // A mode switch keeps the mirror set (measured: the physical displays still mirror it and it stays the main
  // display), but if macOS ever drops it the controller's display must not be left beside the desktop: mirror again.
  // `mirrored` tells the renderer to move its capture onto the reshaped display.
  async function keepMirroredAfterModeSwitch(opts, act) {
    const did = Number(opts?.displayId || 0)
    if (process.platform !== 'darwin' || !did || did !== Number(state.mirroredVirtualDisplayId || 0)) return act
    if (Number(screen.getPrimaryDisplay()?.id) !== did) {
      const mir = await getHostAgent().sendHelperCommand({ type: 'mirror_to_virtual_display', displayId: did })
      if (!mir?.ok) {
        state.mirroredVirtualDisplayId = null
        return { ...act, mirrored: false, mirrorError: mir?.error || 'mirror_failed' }
      }
    }
    return { ...act, mirrored: true }
  }

  async function switchVirtualDisplayModeNow(opts = {}) {
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'darwin_only' }
    }
    const hostAgent = getHostAgent()
    const did = Number(opts?.displayId || 0)
    const w = Number(opts?.width || 0)
    const h = Number(opts?.height || 0)
    const hiDPI = opts?.hiDPI !== false
    if (!did || !w || !h) return { ok: false, error: 'missing_params' }

    const matchesTarget = (act) => {
      const lw = Number(act?.logicalWidth || 0)
      const lh = Number(act?.logicalHeight || 0)
      const sameOrient = lw > 0 && lh > 0 && (lw >= lh) === (w >= h)
      const canVerifyHiDPI = w * 2 <= 6016 && h * 2 <= 6016
      const hiDPIMatch = !canVerifyHiDPI || Boolean(act?.actualHiDPI) === Boolean(hiDPI)
      return Boolean(
        act?.ok && act.ready && sameOrient && hiDPIMatch && Math.abs(lw - w) <= 140 && Math.abs(lh - h) <= 140
      )
    }

    // The mode before the switch (an activate without a size only reads it back), restored if the switch fails:
    // the display must never be left in a mode the controller did not ask for (seen on a phone: a landscape switch
    // that ended in the same-pixel 1x mode, tiny UI, while the reply said it failed).
    const before = await hostAgent.sendHelperCommand({ type: 'activate_virtual_display_hidpi', displayId: did })

    let act = null
    for (let attempt = 0; attempt < 2; attempt++) {
      act = await hostAgent.sendHelperCommand({
        type: 'activate_virtual_display_hidpi',
        displayId: did,
        width: w,
        height: h,
        hiDPI,
      })
      if (matchesTarget(act)) return act
      await new Promise((r) => setTimeout(r, 40))
    }

    const upd = await hostAgent.sendHelperCommand({
      type: 'update_virtual_display_settings',
      displayId: did,
      width: w,
      height: h,
      refreshRate: Number(opts?.refreshRate || 60),
      hiDPI,
      extraModes: modesForOrientation(
        Array.isArray(opts?.extraModes) ? opts.extraModes : virtualDisplayExtraModes.get(did),
        w >= h
      ),
    })
    if (upd?.ok) {
      // Re-applied settings can take well over half a second to show up (a busy WindowServer, a live capture of
      // the display): wait up to ~2 s before calling the switch failed, inside the controller's 8 s RPC timeout.
      for (let attempt = 0; attempt < 40; attempt++) {
        await new Promise((r) => setTimeout(r, 45))
        act = await hostAgent.sendHelperCommand({
          type: 'activate_virtual_display_hidpi',
          displayId: did,
          width: w,
          height: h,
          hiDPI,
        })
        if (matchesTarget(act)) return act
      }
    }
    const restored = await restoreVirtualDisplayMode(hostAgent, did, before, Boolean(upd?.ok), opts)
    console.warn(
      '[EasyRemote VirtualDisplay] mode switch did not reach',
      JSON.stringify({ did, w, h, hiDPI, update: upd, last: act, before, restored })
    )
    return { ...(act || {}), ok: false, error: 'mode_switch_failed', restored }
  }

  // macOS keeps only the modes of the first mode's orientation; the other orientation's entries are left out so
  // they cannot shape the mode list it builds for this one.
  function modesForOrientation(modes, landscape) {
    if (!Array.isArray(modes)) return undefined
    const same = modes.filter((m) => Number(m?.width) > 0 && Number(m?.height) > 0 && (Number(m.width) >= Number(m.height)) === landscape)
    return same.length ? same : undefined
  }

  // Puts a display back in the mode read before a failed switch: re-applies that shape's settings when the switch
  // replaced them, then selects the mode. Returns whether the display is back where it was.
  async function restoreVirtualDisplayMode(hostAgent, did, before, settingsReplaced, opts) {
    const bw = Number(before?.logicalWidth || 0)
    const bh = Number(before?.logicalHeight || 0)
    if (!before?.ok || !before.ready || !bw || !bh) return false
    const bHiDPI = Boolean(before.actualHiDPI)
    const back = (a) =>
      Number(a?.logicalWidth) === bw && Number(a?.logicalHeight) === bh && Boolean(a?.actualHiDPI) === bHiDPI
    if (settingsReplaced) {
      await hostAgent.sendHelperCommand({
        type: 'update_virtual_display_settings',
        displayId: did,
        width: bw,
        height: bh,
        refreshRate: Number(opts?.refreshRate || 60),
        hiDPI: bHiDPI,
        extraModes: modesForOrientation(virtualDisplayExtraModes.get(did), bw >= bh),
      })
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      const a = await hostAgent.sendHelperCommand({
        type: 'activate_virtual_display_hidpi',
        displayId: did,
        width: bw,
        height: bh,
        hiDPI: bHiDPI,
      })
      if (back(a)) return true
      await new Promise((r) => setTimeout(r, 45))
    }
    return false
  }

  // Answers at once and releases the display a little later, after the caller's capture teardown (see
  // VIRTUAL_DISPLAY_REMOVE_DEFER_MS). A create queued meanwhile runs after the release.
  ipcMain.handle(IPC_CHANNELS.REMOVE_VIRTUAL_DISPLAY, async (_ev, displayId) => {
    if (displayId) {
      activeVirtualDisplayIds.delete(Number(displayId))
      virtualDisplayExtraModes.delete(Number(displayId))
    } else {
      activeVirtualDisplayIds.clear()
      virtualDisplayExtraModes.clear()
    }
    if (!displayId || Number(displayId) === Number(state.mirroredVirtualDisplayId)) {
      state.mirroredVirtualDisplayId = null // the addon un-mirrors before releasing it
    }
    syncSecondScreenWakeLock()
    displayReconfigGate
      .runReconfig(() => getHostAgent().sendHelperCommand({ type: 'remove_virtual_display', displayId }), {
        delayMs: VIRTUAL_DISPLAY_REMOVE_DEFER_MS,
      })
      .catch((err) => console.error('[EasyRemote VirtualDisplay] remove failed:', err?.message || err))
    return { ok: true, deferred: true, virtualCount: activeVirtualDisplayIds.size }
  })

  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_READ, async () => ({ ok: true, text: clipboard.readText() || '' }))

  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_WRITE, async (_ev, text) => {
    const val = String(text || '')
    state.lastClipboardHash = crypto.createHash('sha256').update(val).digest('hex')
    clipboard.writeText(val)
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_WRITE_IMAGE, async (_ev, base64) => {
    const buf = Buffer.from(String(base64 || ''), 'base64')
    const img = nativeImage.createFromBuffer(buf)
    if (!img.isEmpty()) {
      state.lastClipboardHash = crypto.createHash('sha256').update(img.toPNG()).digest('hex')
      clipboard.writeImage(img)
      return { ok: true }
    }
    return { ok: false }
  })

  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_WRITE_FILE, async (_ev, { fileName, base64, targetDir }) => {
    const safeName = path.basename(String(fileName || `clipboard_${Date.now()}.bin`))
    const resolvedDir = String(targetDir || '').trim() || '~/Downloads/EasyRemote/Clipboard'
    const written = await getHostAgent().writeFileBase64(resolvedDir, safeName, String(base64 || ''))
    if (written?.path) {
      state.lastClipboardHash = crypto.createHash('sha256').update(`file:${written.path}`).digest('hex')
      clipboard.writeText(written.path)
    }
    return { ok: true, path: written?.path, fileName: safeName }
  })

  ipcMain.handle(IPC_CHANNELS.SET_CLIPBOARD_SYNC, async (ev, enabled) => {
    const wcId = ev.sender.id
    if (enabled) {
      clipboardSyncSubscribers.add(wcId)
      if (!ev.sender.__erClipboardBound) {
        ev.sender.__erClipboardBound = true
        ev.sender.once('destroyed', () => {
          clipboardSyncSubscribers.delete(wcId)
          updateClipboardMonitor()
        })
      }
    } else {
      clipboardSyncSubscribers.delete(wcId)
    }
    updateClipboardMonitor()
    return { ok: true, enabled: Boolean(enabled), subscriberCount: clipboardSyncSubscribers.size }
  })

  const openMacPrivacyPane = async (paneUrl) => {
    if (process.platform !== 'darwin') return { ok: true }
    try {
      await shell.openExternal(paneUrl)
      return { ok: true }
    } catch (err) {
      return new Promise((resolve) => {
        execFile('/usr/bin/open', [paneUrl], (openErr) => {
          if (openErr) {
            resolve({ ok: false, error: openErr.message || err?.message || '无法打开系统设置' })
          } else {
            resolve({ ok: true })
          }
        })
      })
    }
  }

  ipcMain.handle(IPC_CHANNELS.OPEN_ACCESSIBILITY_SETTINGS, async () => {
    if (process.platform === 'darwin') {
      try {
        systemPreferences.isTrustedAccessibilityClient(true)
      } catch {
        // ignore prompt error
      }
      return openMacPrivacyPane(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
      )
    }
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_SCREEN_RECORDING_SETTINGS, async () => {
    if (process.platform === 'darwin') {
      await getHostAgent()
        .sendHelperCommand({ type: 'request_mac_permissions', target: 'screenRecording' })
        .catch(() => {})
      try {
        // Register bundle in macOS TCC Screen Recording list before opening System Settings
        await listScreenSourcesGated({ desktopCapturer, screen })
      } catch {
        // ignore if denied before prompt
      }
      return openMacPrivacyPane(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      )
    }
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_INPUT_MONITORING_SETTINGS, async () => {
    if (process.platform === 'darwin') {
      await getHostAgent()
        .sendHelperCommand({ type: 'request_mac_permissions', target: 'inputMonitoring' })
        .catch(() => {})
    }
    return openMacPrivacyPane(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent'
    )
  })

  ipcMain.handle(IPC_CHANNELS.OPEN_FULL_DISK_ACCESS_SETTINGS, async () => {
    if (process.platform === 'darwin') {
      const appMatch = String(process.execPath || '').match(/^(.*?\.app)(?:\/|$)/)
      const targetPath = (appMatch && appMatch[1]) || process.execPath || app.getAppPath()
      try {
        shell.showItemInFolder(targetPath)
      } catch {
        // ignore reveal error
      }
    }
    return openMacPrivacyPane(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'
    )
  })

  ipcMain.handle(IPC_CHANNELS.REVEAL_APP_IN_FINDER, async () => {
    const appMatch = String(process.execPath || '').match(/^(.*?\.app)(?:\/|$)/)
    const targetPath = (appMatch && appMatch[1]) || process.execPath || app.getAppPath()
    shell.showItemInFolder(targetPath)
    return { ok: true, path: targetPath }
  })

  let cachedInputMonitoringGranted = false

  const collectPrivacyStatus = async () => {
    const appMatch = String(process.execPath || '').match(/^(.*?\.app)(?:\/|$)/)
    const appPath = (appMatch && appMatch[1]) || process.execPath || app.getAppPath()
    if (process.platform !== 'darwin') {
      return {
        ok: true,
        platform: process.platform,
        appPath,
        permissions: {
          screenRecording: 'granted',
          accessibility: 'granted',
          inputMonitoring: 'granted',
          fullDiskAccess: 'granted',
        },
      }
    }
    const screenRecording = systemPreferences.getMediaAccessStatus('screen') || 'unknown'
    const accessibility = systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied'
    let inputMonitoring = cachedInputMonitoringGranted ? 'granted' : 'unknown'
    if (!cachedInputMonitoringGranted) {
      try {
        const imRes = await getHostAgent().sendHelperCommand({ type: 'check_input_monitoring' })
        if (imRes?.ok) {
          if (imRes.granted) {
            cachedInputMonitoringGranted = true
            inputMonitoring = 'granted'
          } else {
            inputMonitoring = 'denied'
          }
        }
      } catch {
        // keep Electron TCC status fallback
      }
    }
    if (inputMonitoring === 'unknown' && accessibility === 'granted') {
      inputMonitoring = 'granted'
    }
    let fullDiskAccess = 'denied'
    try {
      fs.accessSync(path.join(os.homedir(), 'Library', 'Safari'), fs.constants.R_OK)
      fullDiskAccess = 'granted'
    } catch {
      fullDiskAccess = 'denied'
    }
    return {
      ok: true,
      platform: process.platform,
      appPath,
      permissions: {
        screenRecording,
        accessibility,
        inputMonitoring,
        fullDiskAccess,
      },
    }
  }

  ipcMain.handle(IPC_CHANNELS.CHECK_PRIVACY_PERMISSIONS, async () => collectPrivacyStatus())

  ipcMain.handle(IPC_CHANNELS.REQUEST_ALL_PRIVACY_PERMISSIONS, async () => {
    const statusBefore = await collectPrivacyStatus()
    if (process.platform !== 'darwin') {
      return { ...statusBefore, openedPane: null }
    }
    // 1. Trigger in-process TCC registration for Screen Recording, Accessibility, and Input Monitoring
    await getHostAgent()
      .sendHelperCommand({ type: 'request_mac_permissions', target: 'all' })
      .catch(() => {})
    try {
      await listScreenSourcesGated({ desktopCapturer, screen })
    } catch {
      // ignore if user hasn't toggled permission yet
    }
    const statusAfter = await collectPrivacyStatus()
    const perms = statusAfter.permissions
    let openedPane = null
    if (perms.screenRecording !== 'granted') {
      openedPane = 'Privacy_ScreenCapture'
    } else if (perms.accessibility !== 'granted') {
      openedPane = 'Privacy_Accessibility'
    } else if (perms.inputMonitoring !== 'granted') {
      openedPane = 'Privacy_ListenEvent'
    } else if (perms.fullDiskAccess !== 'granted') {
      openedPane = 'Privacy_AllFiles'
      try {
        shell.showItemInFolder(statusAfter.appPath)
      } catch {
        // ignore reveal error
      }
    }
    if (openedPane) {
      await openMacPrivacyPane(
        `x-apple.systempreferences:com.apple.preference.security?${openedPane}`
      )
    }
    return {
      ...statusAfter,
      openedPane,
    }
  })

  // ---------------------------------------------------------------------------
  // 4. File System, Chunked Transfers & Local Recording
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.FS_LIST, async (_ev, dirPath) => getHostAgent().listDirectory(dirPath))
  ipcMain.handle(IPC_CHANNELS.FS_LIST_RECURSIVE, async (_ev, dirPath) => getHostAgent().listRecursive(dirPath))
  ipcMain.handle(IPC_CHANNELS.FS_MKDIR, async (_ev, parentDir, name) =>
    getHostAgent().makeDirectory(parentDir, name)
  )
  ipcMain.handle(IPC_CHANNELS.FS_REMOVE, async (_ev, targetPath) => getHostAgent().removePath(targetPath))
  ipcMain.handle(IPC_CHANNELS.FS_RENAME, async (_ev, targetPath, newName) =>
    getHostAgent().renamePath(targetPath, newName)
  )
  ipcMain.handle(IPC_CHANNELS.FS_READ, async (_ev, filePath, offset, length) =>
    getHostAgent().readFileBase64(filePath, offset, length)
  )
  ipcMain.handle(IPC_CHANNELS.FS_WRITE, async (_ev, targetDir, fileName, base64) =>
    getHostAgent().writeFileBase64(targetDir, fileName, base64)
  )
  ipcMain.handle(IPC_CHANNELS.FS_TRANSFER_INIT, async (_ev, params) => getHostAgent().initTransfer(params))
  ipcMain.handle(IPC_CHANNELS.FS_TRANSFER_CHUNK, async (_ev, params) =>
    getHostAgent().writeTransferChunk(params)
  )
  ipcMain.handle(IPC_CHANNELS.FS_TRANSFER_COMPLETE, async (_ev, params) =>
    getHostAgent().completeTransfer(params)
  )
  ipcMain.handle(IPC_CHANNELS.RECORDING_START, async (_ev, params) => getHostAgent().recordingStart(params))
  ipcMain.handle(IPC_CHANNELS.RECORDING_APPEND, async (_ev, params) => getHostAgent().recordingAppend(params))
  ipcMain.handle(IPC_CHANNELS.RECORDING_FINISH, async (_ev, params) => getHostAgent().recordingFinish(params))

  // ---------------------------------------------------------------------------
  // 5. Terminal, Remote Chrome & Port Tunneling
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.TERM_CHECK_ENV, async () => getHostAgent().checkTermEnv())
  ipcMain.handle(IPC_CHANNELS.TERM_LIST, async () => getHostAgent().listTermSessions())
  ipcMain.handle(IPC_CHANNELS.TERM_OPEN, async (_ev, termId, cwd, name, opts) =>
    getHostAgent().openTerminal(termId, cwd, name, opts)
  )
  ipcMain.handle(IPC_CHANNELS.TERM_ATTACH, async (_ev, termId, opts) =>
    getHostAgent().attachTerminal(termId, opts)
  )
  ipcMain.handle(IPC_CHANNELS.TERM_RESIZE, async (_ev, termId, cols, rows) =>
    getHostAgent().resizeTerminal(termId, cols, rows)
  )
  ipcMain.handle(IPC_CHANNELS.TERM_RENAME, async (_ev, termId, name) =>
    getHostAgent().renameTerminal(termId, name)
  )
  ipcMain.handle(IPC_CHANNELS.TERM_INPUT, async (_ev, termId, data) =>
    getHostAgent().writeTerminal(termId, data)
  )
  ipcMain.handle(IPC_CHANNELS.TERM_DETACH, async (_ev, termId) => getHostAgent().detachTerminal(termId))
  ipcMain.handle(IPC_CHANNELS.TERM_KILL, async (_ev, termId) => getHostAgent().killTerminal(termId))
  ipcMain.handle(IPC_CHANNELS.TERM_CLOSE, async (_ev, termId, opts) =>
    getHostAgent().closeTerminal(termId, opts)
  )
  ipcMain.handle(IPC_CHANNELS.OPEN_TERMINAL_WINDOW, async (_ev, params) => openTerminalWindow(params))

  ipcMain.handle(IPC_CHANNELS.CHROME_CHECK_ENV, async () => getHostAgent().chromeCheckEnv())
  ipcMain.handle(IPC_CHANNELS.CHROME_START, async (_ev, opts) => getHostAgent().chromeStart(opts))
  ipcMain.handle(IPC_CHANNELS.CHROME_STOP, async () => getHostAgent().chromeStop())
  ipcMain.handle(IPC_CHANNELS.CHROME_LIST_TABS, async () => getHostAgent().chromeListTabs())
  ipcMain.handle(IPC_CHANNELS.CHROME_OPEN_TAB, async (_ev, url) => getHostAgent().chromeOpenTab(url))
  ipcMain.handle(IPC_CHANNELS.CHROME_CLOSE_TAB, async (_ev, targetId) => getHostAgent().chromeCloseTab(targetId))
  ipcMain.handle(IPC_CHANNELS.CHROME_ATTACH_TAB, async (_ev, targetId, opts) =>
    getHostAgent().chromeAttachTab(targetId, opts)
  )
  ipcMain.handle(IPC_CHANNELS.CHROME_DETACH_TAB, async () => getHostAgent().chromeDetachTab())
  ipcMain.handle(IPC_CHANNELS.CHROME_NAVIGATE, async (_ev, targetId, url) =>
    getHostAgent().chromeNavigate(targetId, url)
  )
  ipcMain.handle(IPC_CHANNELS.CHROME_NAV_ACTION, async (_ev, targetId, action) =>
    getHostAgent().chromeNavAction(targetId, action)
  )
  ipcMain.handle(IPC_CHANNELS.CHROME_RESIZE, async (_ev, targetId, width, height) =>
    getHostAgent().chromeResize(targetId, width, height)
  )
  ipcMain.handle(IPC_CHANNELS.CHROME_INPUT, async (_ev, targetId, ev) =>
    getHostAgent().chromeInput(targetId, ev)
  )
  ipcMain.handle(IPC_CHANNELS.CHROME_ACK_FRAME, async (_ev, targetId, ack) =>
    getHostAgent().chromeAckFrame(targetId, ack)
  )
  ipcMain.handle(IPC_CHANNELS.OPEN_CHROME_WINDOW, async (_ev, params) => openChromeWindow(params))
  ipcMain.handle(IPC_CHANNELS.PORT_SCAN, async (_ev, opts) => getHostAgent().scanListeningPorts(opts))
  ipcMain.handle(IPC_CHANNELS.NAS_STATUS, async () => getHostAgent().nasStatus())
  ipcMain.handle(IPC_CHANNELS.NAS_SET_LAN_ACCESS, async (_ev, enabled) => getHostAgent().nasSetLanAccess(enabled))
  ipcMain.handle(IPC_CHANNELS.NAS_SCAN_START, async (_ev, opts, peer) => getHostAgent().nasScanStart(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_SCAN_STATUS, async (_ev, opts, peer) => getHostAgent().nasScanStatus(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_SCAN_CANCEL, async () => getHostAgent().nasScanCancel())
  ipcMain.handle(IPC_CHANNELS.NAS_WAKE, async (_ev, opts, peer) => getHostAgent().nasWake(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_DEEP_START, async (_ev, opts, peer) => getHostAgent().nasDeepStart(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_DEEP_STATUS, async (_ev, opts, peer) => getHostAgent().nasDeepStatus(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_DEEP_CANCEL, async () => getHostAgent().nasDeepCancel())
  ipcMain.handle(IPC_CHANNELS.NAS_LIST_SHARES, async (_ev, opts, peer) => getHostAgent().nasListShares(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_MOUNT, async (_ev, opts, peer) => getHostAgent().nasMount(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_UNMOUNT, async (_ev, opts, peer) => getHostAgent().nasUnmount(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_MOUNTS, async (_ev, opts, peer) => getHostAgent().nasMounts(opts, peer))
  ipcMain.handle(IPC_CHANNELS.NAS_UNMOUNT_PEER, async (_ev, clientId) =>
    clientId ? getHostAgent().nasUnmountAll({ reason: 'session-end', clientId: String(clientId) }) : { ok: true, results: [] }
  )
  // Opens a share this app mounted in the system file manager (this machine's own mounts only, by id).
  ipcMain.handle(IPC_CHANNELS.NAS_OPEN_FOLDER, async (_ev, mountId) => {
    const list = await getHostAgent().nasMounts({}, { local: true })
    const entry = (list.mounts || []).find((m) => m.mountId === mountId)
    if (!entry) return { ok: false, error: '这个共享已经卸载' }
    const err = await shell.openPath(entry.path)
    return err ? { ok: false, error: err } : { ok: true }
  })

  // NAS admin pages open in an app window with their own session. NAS boxes use self-signed certificates, so that
  // session (and only it) accepts any certificate for loopback (a tunnel's local end) and LAN addresses; everything
  // public is verified normally and leaves for the system browser.
  let nasSession = null
  const nasWindows = new Set()
  const ensureNasSession = async () => {
    if (nasSession) return nasSession
    const subs = await getHostAgent().ensureSubsystems()
    const isLocalHost = (host) => {
      const h = String(host || '').replace(/^\[|\]$/g, '')
      if (h === 'localhost') return true
      return require('node:net').isIP(h) ? subs.lanScannerMod.classifyTargetIp(h) !== 'public' : false
    }
    const ses = session.fromPartition('persist:nas-admin')
    ses.setCertificateVerifyProc((req, cb) => cb(isLocalHost(req.hostname) ? 0 : -3))
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
    ses.__isLocalHost = isLocalHost
    nasSession = ses
    return ses
  }
  const openNasWindow = async (url, title) => {
    const ses = await ensureNasSession()
    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 720,
      minHeight: 480,
      title: String(title || 'NAS 管理页').slice(0, 80),
      autoHideMenuBar: true,
      webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    nasWindows.add(win)
    win.on('closed', () => nasWindows.delete(win))
    win.on('page-title-updated', (e) => e.preventDefault())
    const keepLocal = (target) => {
      try {
        return ses.__isLocalHost(new URL(target).hostname)
      } catch {
        return false
      }
    }
    win.webContents.setWindowOpenHandler(({ url: target }) => {
      if (keepLocal(target)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true },
          },
        }
      }
      if (/^https?:/i.test(target)) void shell.openExternal(target)
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (e, target) => {
      if (keepLocal(target)) return
      e.preventDefault()
      if (/^https?:/i.test(target)) void shell.openExternal(target)
    })
    await win.loadURL(url).catch(() => {})
    return { ok: true }
  }
  ipcMain.handle(IPC_CHANNELS.NAS_OPEN_WINDOW, async (_ev, url, title) => {
    const checked = await getHostAgent().nasCheckOpenUrl(url)
    if (!checked.ok) return checked
    return openNasWindow(checked.url, title)
  })
  ipcMain.handle(IPC_CHANNELS.NAS_OPEN_URL, async (_ev, url) => {
    const checked = await getHostAgent().nasCheckOpenUrl(url)
    if (!checked.ok) return checked
    await shell.openExternal(checked.url)
    return { ok: true }
  })

  ipcMain.handle(IPC_CHANNELS.PORT_START_LOCAL, async (_ev, ruleId, localPort) =>
    getHostAgent().startLocalPortListener(
      ruleId,
      Number(localPort),
      (connId) => broadcastToRenderers(IPC_EVENTS.LOCAL_PORT_CONNECT, { ruleId, connId }),
      (connId, base64) => broadcastToRenderers(IPC_EVENTS.LOCAL_PORT_DATA, { ruleId, connId, base64 }),
      (connId) => broadcastToRenderers(IPC_EVENTS.LOCAL_PORT_CLOSED, { ruleId, connId }),
      (bytes) => broadcastToRenderers(IPC_EVENTS.LOCAL_PORT_STATS, { ruleId, bytes })
    )
  )
  ipcMain.handle(IPC_CHANNELS.PORT_ATTACH_BINARY, async (_ev, ruleId, connId, tunnelWsUrl, opts) =>
    getHostAgent().attachLocalPortBinaryTunnel(ruleId, connId, tunnelWsUrl, opts)
  )
  ipcMain.handle(IPC_CHANNELS.PORT_RESUME_LEGACY, async (_ev, ruleId, connId) =>
    getHostAgent().resumeLocalPortLegacy(ruleId, connId)
  )
  ipcMain.handle(IPC_CHANNELS.PORT_STOP_LOCAL, async (_ev, ruleId) =>
    getHostAgent().stopLocalPortListener(ruleId)
  )
  ipcMain.handle(IPC_CHANNELS.PORT_WRITE_LOCAL, async (_ev, ruleId, connId, base64) => {
    getHostAgent().writeLocalPortSocket(ruleId, connId, base64)
    return { ok: true }
  })
  ipcMain.handle(IPC_CHANNELS.PORT_CLOSE_LOCAL, async (_ev, ruleId, connId) => {
    getHostAgent().closeLocalPortSocket(ruleId, connId)
    return { ok: true }
  })
  ipcMain.handle(IPC_CHANNELS.REMOTE_PORT_OPEN, async (_ev, connId, host, port, opts) =>
    getHostAgent().openRemotePortConnection(connId, host, port, opts)
  )
  ipcMain.handle(IPC_CHANNELS.REMOTE_PORT_WRITE, async (_ev, connId, base64) => {
    getHostAgent().writeRemotePortConnection(connId, base64)
    return { ok: true }
  })
  ipcMain.handle(IPC_CHANNELS.REMOTE_PORT_CLOSE, async (_ev, connId) => {
    getHostAgent().closeRemotePortConnection(connId)
    return { ok: true }
  })

  // ---------------------------------------------------------------------------
  // 6. Power Management & Local Action Loopback Token
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.SET_PREVENT_SLEEP, async (_ev, enabled) => {
    state.preventSleepRequested = Boolean(enabled)
    const mode = typeof syncPowerSaveBlocker === 'function' ? syncPowerSaveBlocker() : null
    return { ok: true, active: state.sleepBlockerId !== null, mode }
  })

  ipcMain.handle(IPC_CHANNELS.LOCK_SCREEN, async () => getHostAgent().lockScreen())

  ipcMain.handle(IPC_CHANNELS.GET_DAEMON_STATUS, async () => {
    try {
      const mod = await import('../../shared/unattendedDaemon.mjs')
      const plistPath = mod.DAEMON_PLIST_PATH
      const label = mod.DAEMON_LABEL
      const installed = process.platform === 'darwin' ? fs.existsSync(plistPath) : false
      let parsed = { installed, running: false, pid: null, lastExitCode: null }
      if (process.platform === 'darwin') {
        const raw = await new Promise((resolve) => {
          execFile('launchctl', ['print', `system/${label}`], { timeout: 2000 }, (_err, stdout) => {
            resolve(String(stdout || ''))
          })
        })
        if (raw) {
          parsed = mod.parseLaunchctlStatus(raw, { label })
        }
      }
      return {
        ok: true,
        platform: process.platform,
        label,
        plistPath,
        installed: installed || Boolean(parsed.installed),
        running: Boolean(parsed.running),
        pid: parsed.pid ?? null,
        lastExitCode: parsed.lastExitCode ?? null,
      }
    } catch (err) {
      return {
        ok: false,
        platform: process.platform,
        label: 'com.polaris.remote.daemon',
        plistPath: '/Library/LaunchDaemons/com.polaris.remote.daemon.plist',
        installed: false,
        running: false,
        error: err?.message || 'daemon_status_failed',
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.GET_LOCAL_ACTION_TOKEN, async () => {
    try {
      const tokenPath = path.join(
        process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'),
        'local_action_token'
      )
      if (!fs.existsSync(tokenPath)) return { ok: false, error: 'token_missing' }
      const token = fs.readFileSync(tokenPath, 'utf8').trim()
      return token ? { ok: true, token } : { ok: false, error: 'token_empty' }
    } catch (err) {
      return { ok: false, error: err?.message || 'token_read_failed' }
    }
  })

  // Zero-Server Ed25519 Peer Identity, Trusted Peers & Workspace Root CA
  ipcMain.handle(IPC_CHANNELS.PEER_GET_IDENTITY, async () => getHostAgent().getPeerIdentity())
  ipcMain.handle(IPC_CHANNELS.PEER_LIST_TRUSTED, async () => getHostAgent().listTrustedPeers())
  ipcMain.handle(IPC_CHANNELS.PEER_TRUST, async (_ev, peer) => getHostAgent().trustPeer(peer || {}))
  ipcMain.handle(IPC_CHANNELS.PEER_REVOKE, async (_ev, pk) => getHostAgent().revokeTrustedPeer(pk))
  ipcMain.handle(IPC_CHANNELS.PEER_SIGN_CHALLENGE, async (_ev, payload) =>
    getHostAgent().signPeerChallenge(payload || {})
  )
  ipcMain.handle(IPC_CHANNELS.PEER_VERIFY_CHALLENGE, async (_ev, payload) =>
    getHostAgent().verifyPeerChallenge(payload || {})
  )
  // Y1 end-to-end identity binding
  ipcMain.handle(IPC_CHANNELS.E2E_HOST_ACCEPT, async (_ev, req) => getHostAgent().e2eHostAccept(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_CONTROLLER_FINISH, async (_ev, req) => getHostAgent().e2eControllerFinish(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_BIND_SIGN, async (_ev, req) => getHostAgent().e2eBindSign(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_BIND_VERIFY, async (_ev, req) => getHostAgent().e2eBindVerify(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_CHECK_CERT, async (_ev, req) => getHostAgent().e2eCheckCertificate(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_KEYS, async (_ev, req) => getHostAgent().e2eKeys(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_STATUS, async (_ev, req) => getHostAgent().e2eStatus(req || {}))
  ipcMain.handle(IPC_CHANNELS.E2E_END, async (_ev, req) => getHostAgent().e2eEnd(req || {}))
  ipcMain.handle(IPC_CHANNELS.DEVICE_CERT_SIGN_PROOF, async (_ev, req) => getHostAgent().deviceCertSignProof(req || {}))
  ipcMain.handle(IPC_CHANNELS.DEVICE_CERT_SAVE, async (_ev, doc) => getHostAgent().deviceCertSave(doc || {}))
  ipcMain.handle(IPC_CHANNELS.DEVICE_CERT_GET, async () => getHostAgent().deviceCertGet())
  ipcMain.handle(IPC_CHANNELS.DEVICE_CERT_CLEAR, async () => getHostAgent().deviceCertClear())
  ipcMain.handle(IPC_CHANNELS.DEVICE_CERT_NOTE_REVOKED, async (_ev, pk) => getHostAgent().deviceCertNoteRevoked(pk))
  ipcMain.handle(IPC_CHANNELS.PEER_CREATE_WORKSPACE, async (_ev, opts) => {
    try {
      return await getHostAgent().createWorkspaceCa(opts || {})
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.PEER_ISSUE_CERT, async (_ev, opts) => {
    try {
      return await getHostAgent().issueWorkspaceCert(opts || {})
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.PEER_IMPORT_CERT, async (_ev, bundle) => {
    try {
      return await getHostAgent().importWorkspaceCert(bundle)
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.PEER_REVOKE_WORKSPACE_DEVICE, async (_ev, pk) => {
    try {
      return await getHostAgent().revokeWorkspaceDevice(pk)
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.TAILSCALE_GET_STATUS, async (_ev, opts) => {
    try {
      return await getHostAgent().getTailscaleStatus(opts || {})
    } catch (err) {
      return { ok: false, installed: false, running: false, peers: [], error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.PEER_RECORD_ENDPOINTS, async (_ev, record) => {
    try {
      return await getHostAgent().peerRecordEndpoints(record || {})
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.PEER_LIST_ENDPOINTS, async (_ev, opts) => {
    try {
      return await getHostAgent().peerListEndpoints(opts || {})
    } catch (err) {
      return { ok: false, records: [], error: err?.message || String(err) }
    }
  })
  ipcMain.handle(IPC_CHANNELS.DIRECT_PROBE_ENDPOINTS, async (_ev, endpoints, opts) => {
    try {
      return await getHostAgent().probeDirectEndpoints(endpoints || [], opts || {})
    } catch (err) {
      return { ok: false, results: [], fastest: null, error: err?.message || String(err) }
    }
  })

  // ---------------------------------------------------------------------------
  // 7. Signed DMG Auto-Updater (Ed25519 + Apple Developer ID Notarized)
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.UPDATE_GET_STATE, async () => {
    if (!updater) return { ok: false, error: 'updater_unavailable' }
    return { ok: true, update: updater.getState() }
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, async (_ev, opts = {}) => {
    if (!updater) return { ok: false, error: 'updater_unavailable' }
    return updater.checkForUpdates({ ...(opts || {}), trigger: opts?.trigger || 'manual' })
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_DOWNLOAD, async (_ev, opts = {}) => {
    if (!updater) return { ok: false, error: 'updater_unavailable' }
    return updater.downloadUpdate(opts || {})
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_INSTALL, async (_ev, opts = {}) => {
    if (!updater) return { ok: false, error: 'updater_unavailable' }
    return updater.installDownloadedUpdate(opts || {})
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_OPEN_DMG, async () => {
    if (!updater) return { ok: false, error: 'updater_unavailable' }
    return updater.openDownloadedDmg()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_TRAY_STATUS, async (_ev, payload = {}) => {
    updateTrayStatus?.(payload || {})
    return { ok: true }
  })

  // ---------------------------------------------------------------------------
  // 8. Universal Control Plugin Center (PUPP v1)
  // ---------------------------------------------------------------------------
  ipcMain.handle(IPC_CHANNELS.PLUGIN_LIST, async () => getHostAgent().pluginList())
  ipcMain.handle(IPC_CHANNELS.PLUGIN_CATALOG, async (_ev, opts = {}) =>
    getHostAgent().pluginCatalog(opts || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SET_ENABLED, async (_ev, pluginId, enabled, approvedPermissions) =>
    getHostAgent().pluginSetEnabled(pluginId, enabled, approvedPermissions)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SAVE_CONFIG, async (_ev, pluginId, configPatch) =>
    getHostAgent().pluginSaveConfig(pluginId, configPatch)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_HEALTH, async (_ev, pluginId) =>
    getHostAgent().pluginHealth(pluginId)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_DISCOVER, async (_ev, pluginId) =>
    getHostAgent().pluginDiscover(pluginId)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_LAUNCH, async (_ev, pluginId, params) =>
    getHostAgent().pluginLaunch(pluginId, params || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_INSTALL, async (_ev, opts = {}) =>
    getHostAgent().pluginInstall(opts || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_UNINSTALL, async (_ev, pluginId) =>
    getHostAgent().pluginUninstall(pluginId)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SCAFFOLD, async (_ev, spec = {}) =>
    getHostAgent().pluginScaffold(spec || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_RELOAD, async (_ev, pluginId) =>
    getHostAgent().pluginReload(pluginId)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_LOGS, async (_ev, pluginId) =>
    getHostAgent().pluginLogs(pluginId)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_OPEN_DIR, async (_ev, pluginId) => {
    const dirPath = await getHostAgent().pluginGetDir(pluginId)
    if (dirPath) await shell.openPath(dirPath)
    return { ok: Boolean(dirPath), path: dirPath }
  })
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SESSION_START, async (_ev, pluginId, params) =>
    getHostAgent().pluginSessionStart(pluginId, params || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SESSION_INPUT, async (_ev, sessionId, event) =>
    getHostAgent().pluginSessionInput(sessionId, event || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SESSION_ACTION, async (_ev, sessionId, actionId, params) =>
    getHostAgent().pluginSessionAction(sessionId, actionId, params || {})
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SESSION_RESIZE, async (_ev, sessionId, width, height) =>
    getHostAgent().pluginSessionResize(sessionId, width, height)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SESSION_ACK, async (_ev, sessionId, frameSeq) =>
    getHostAgent().pluginSessionAck(sessionId, frameSeq)
  )
  ipcMain.handle(IPC_CHANNELS.PLUGIN_SESSION_STOP, async (_ev, sessionId) =>
    getHostAgent().pluginSessionStop(sessionId)
  )
}

module.exports = { registerIpcHandlers }
