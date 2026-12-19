const fs = require('node:fs')
const dns = require('node:dns')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const WebSocket = require('ws')

// `key` values for the codes the controller taps; other codes fall back to the code itself.
const KEY_TAP_KEYS = { Space: ' ', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace' }

// Open a main-process socket from an in-process "auth URL": credentials move from the query into headers
// (Authorization / x-account-token) so they never appear in the request line. Mirrors splitWsAuthUrl /
// buildWsAuthHeaders in shared/wsAuth.mjs (kept synchronous here; that module is ESM).
function openAuthWebSocket(authUrl, options = {}) {
  let url = String(authUrl || '')
  const headers = { ...(options.headers || {}) }
  try {
    const u = new URL(url)
    const hubToken = String(u.searchParams.get('token') || '').trim()
    const accountToken = String(u.searchParams.get('accountToken') || '').trim()
    u.searchParams.delete('token')
    u.searchParams.delete('accountToken')
    url = u.toString()
    if (hubToken) headers.Authorization = `Bearer ${hubToken}`
    if (accountToken) headers['x-account-token'] = accountToken
  } catch {
    // not a parseable URL: let ws report the error
  }
  return new WebSocket(url, { ...options, headers })
}

// Native addon commands that run on its display queue (see sendHelperCommand).
const DISPLAY_QUEUE_COMMAND_RE = /virtual_display|^(?:set_display_mode|list_display_modes)$/
const SCREENSHOT_TIMEOUT_MS = 3500
const SCREENSHOT_KILL_GRACE_MS = 1000
// dispose(): the whole shutdown, and the share of it kept for stopping the input helper.
const DISPOSE_TIMEOUT_MS = 4000
const HELPER_STOP_RESERVE_MS = 600

class HostAgent {
  constructor({
    appRoot,
    onTerminalOutput,
    onTerminalExit,
    onChromeFrame,
    onChromeState,
    onChromeStopped,
    onPluginSessionFrame,
    onPluginSessionTerminal,
    onPluginSessionState,
    onPluginSessionStopped,
    onPluginLog,
    onLanPairCompleted,
    onPortData,
    onPortClosed,
    onMediaPacket,
    onTvControlChanged,
  }) {
    this.appRoot = appRoot
    this.onTerminalOutput = onTerminalOutput
    this.onTerminalExit = onTerminalExit || (() => {})
    this.onChromeFrame = onChromeFrame || (() => {})
    this.onChromeState = onChromeState || (() => {})
    this.onChromeStopped = onChromeStopped || (() => {})
    this.onPluginSessionFrame = onPluginSessionFrame || (() => {})
    this.onPluginSessionTerminal = onPluginSessionTerminal || (() => {})
    this.onPluginSessionState = onPluginSessionState || (() => {})
    this.onPluginSessionStopped = onPluginSessionStopped || (() => {})
    this.onPluginLog = onPluginLog || (() => {})
    this.onLanPairCompleted = onLanPairCompleted || (() => {})
    this.onPortData = onPortData
    this.onPortClosed = onPortClosed
    this.onMediaPacket = onMediaPacket || (() => {})
    this.onTvControlChanged = onTvControlChanged || (() => {})
    // D4b: the one TV controlling this computer right now (main screen + keyboard/mouse), or null.
    this.tvControl = null
    this.receiverControlMod = null
    this.nativeAddon = null
    this.nativeAddonTried = false
    this.helperProc = null
    this.helperQueue = []
    this.helperBuffer = ''
    this.localServers = new Map()
    this.remoteSockets = new Map()
    this.mediaStreams = new Map()
    this.mediaStreamGen = new Map()
    this.stoppingMediaPromises = new Map()
    this.ephemeralProcs = new Set()
    // Streams that are between startNativeMediaStream() being called and their engine being spawned:
    // streamId -> { gen, owner }. A renderer that goes away takes its pending starts with it.
    this.pendingMediaStarts = new Map()
    // Every media engine child that has not exited yet (a stream leaves mediaStreams as soon as its stop begins).
    this.mediaEngineProcs = new Set()
    this.screenshotTimeoutMs = SCREENSHOT_TIMEOUT_MS
    this.secondScreenSockets = new Map()
    this.lastUntrustedNotifyTs = 0
    this.recordingStreams = new Map()
    this.subsystemsPromise = null
    this.coreSubsystemsPromise = null
    this.platformProvider = null
  }

  async ensureCoreSubsystems() {
    if (!this.coreSubsystemsPromise) {
      this.coreSubsystemsPromise = (async () => {
        const [cfg, pol, providerMod, daemonMod, svcMod, protoMod] = await Promise.all([
          import('../shared/configStore.mjs'),
          import('../shared/streamerPolicy.mjs'),
          import('../runtime/native/platformProvider.mjs'),
          import('../runtime/daemon.mjs'),
          import('../runtime/service.mjs'),
          import('../shared/protocol.mjs'),
        ])
        this.platformProvider = providerMod.createPlatformProvider({ appRoot: this.appRoot })
        return {
          configStore: cfg,
          streamerPolicy: pol,
          platformProvider: this.platformProvider,
          daemonMod,
          svcMod,
          protocol: protoMod,
        }
      })()
    }
    return this.coreSubsystemsPromise
  }

  async ensureSubsystems() {
    if (!this.subsystemsPromise) {
      this.subsystemsPromise = (async () => {
        const [
          core,
          ft,
          tmuxMod,
          chromeMod,
          proxyMod,
          metricsMod,
          wolMod,
          proberMod,
          lanDiscMod,
          portScannerMod,
          peerTrustMod,
          directConnectMod,
          tailscaleMod,
          pluginMgrMod,
          localLanMod,
          accountCertMod,
          lanScannerMod,
          nasMountMod,
          e2eMod,
          tunnelCryptoMod,
        ] = await Promise.all([
          this.ensureCoreSubsystems(),
          import('../runtime/subsystems/fileTransferEngine.mjs'),
          import('../runtime/subsystems/tmuxController.mjs'),
          import('../runtime/subsystems/chromeController.mjs'),
          import('../runtime/subsystems/proxyManager.mjs'),
          import('../runtime/subsystems/systemMetrics.mjs'),
          import('../runtime/subsystems/wolSender.mjs'),
          import('../runtime/subsystems/nodeProber.mjs'),
          import('../runtime/subsystems/lanDiscovery.mjs'),
          import('../runtime/subsystems/portScanner.mjs'),
          import('../shared/peerTrust.mjs'),
          import('../shared/directConnect.mjs'),
          import('../runtime/subsystems/tailscaleService.mjs'),
          import('../runtime/subsystems/pluginManager.mjs'),
          import('../runtime/subsystems/localLanHost.mjs'),
          import('../shared/accountDeviceCert.mjs'),
          import('../runtime/subsystems/lanScanner.mjs'),
          import('../runtime/subsystems/nasMount.mjs'),
          import('../runtime/subsystems/e2eSessions.mjs'),
          import('../shared/tunnelCrypto.mjs'),
        ])
        return {
          ...core,
          fileEngine: new ft.FileTransferEngine(),
          tmux: new tmuxMod.TmuxController({
            onOutput: this.onTerminalOutput,
            onExit: this.onTerminalExit,
          }),
          chrome: new chromeMod.ChromeController({
            onFrame: this.onChromeFrame,
            onState: this.onChromeState,
            onStopped: this.onChromeStopped,
          }),
          pluginManager: new pluginMgrMod.PluginManager({
            appRoot: this.appRoot,
            onSessionFrame: this.onPluginSessionFrame,
            onSessionTerminal: this.onPluginSessionTerminal,
            onSessionState: this.onPluginSessionState,
            onSessionStopped: this.onPluginSessionStopped,
            onPluginLog: this.onPluginLog,
          }),
          proxyManager: proxyMod,
          systemMetrics: metricsMod,
          wolSender: wolMod,
          nodeProber: proberMod,
          lanDiscovery: lanDiscMod,
          portScanner: portScannerMod,
          peerTrust: peerTrustMod,
          accountCert: accountCertMod,
          lanScannerMod,
          lanScanner: lanScannerMod.createLanScanner(),
          nasMounts: nasMountMod.createNasMountManager({
            dataDir: process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'),
          }),
          e2eSessions: this.createE2eManager(e2eMod, peerTrustMod, accountCertMod, core.configStore),
          tunnelCrypto: tunnelCryptoMod,
          directConnect: directConnectMod,
          tailscaleService: tailscaleMod,
          localLanMod,
          localLanHost: null,
        }
      })()
    }
    return this.subsystemsPromise
  }

  getAddonPath() {
    return path.join(this.appRoot, 'native', 'bin', 'easyremote_input.node')
  }

  loadNativeAddon() {
    if (this.nativeAddonTried) return this.nativeAddon
    this.nativeAddonTried = true
    if (process.platform !== 'darwin') return null
    const addonPath = this.getAddonPath()
    if (!fs.existsSync(addonPath)) return null
    try {
      this.nativeAddon = require(addonPath)
      return this.nativeAddon
    } catch (err) {
      console.error('[EasyRemote NativeAddon] load failed:', err?.message || err)
      this.nativeAddon = null
      return null
    }
  }

  getHelperPath() {
    return path.join(this.appRoot, 'native', 'bin', 'easyremote-input-helper')
  }

  ensureHelper() {
    if (this.helperProc && !this.helperProc.killed) return this.helperProc
    if (this.platformProvider) {
      const spec = this.platformProvider.getHelperLaunchSpec(this.appRoot)
      if (!spec?.exists) return null
      this.helperProc = spawn(spec.bin, spec.args || [], { stdio: ['pipe', 'pipe', 'pipe'] })
    } else if (process.platform === 'darwin') {
      const bin = this.getHelperPath()
      if (!fs.existsSync(bin)) return null
      this.helperProc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    } else if (process.platform === 'win32') {
      const psScript = path.join(this.appRoot, 'native', 'windows', 'EasyRemoteWinHelper.ps1')
      if (!fs.existsSync(psScript)) return null
      this.helperProc = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, '-Serve'],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      )
    } else {
      const pyScript = path.join(this.appRoot, 'native', 'linux', 'easyremote_linux_runtime.py')
      const shScript = path.join(this.appRoot, 'native', 'linux', 'easyremote_linux_helper.sh')
      if (fs.existsSync(pyScript)) {
        this.helperProc = spawn('python3', ['-u', pyScript], { stdio: ['pipe', 'pipe', 'pipe'] })
      } else if (fs.existsSync(shScript)) {
        this.helperProc = spawn('bash', [shScript], { stdio: ['pipe', 'pipe', 'pipe'] })
      } else {
        return null
      }
    }
    this.helperProc.stdout.on('data', (chunk) => {
      this.helperBuffer += chunk.toString('utf8')
      let idx
      while ((idx = this.helperBuffer.indexOf('\n')) >= 0) {
        const line = this.helperBuffer.slice(0, idx).trim()
        this.helperBuffer = this.helperBuffer.slice(idx + 1)
        const pending = this.helperQueue.shift()
        if (pending) {
          try {
            pending.resolve(JSON.parse(line))
          } catch {
            pending.resolve({ ok: false, raw: line })
          }
        }
      }
    })
    this.helperProc.on('exit', () => {
      this.helperProc = null
      while (this.helperQueue.length > 0) {
        this.helperQueue.shift().resolve({ ok: false, error: 'helper_exited' })
      }
    })
    return this.helperProc
  }

  sendHelperCommand(rawCmd) {
    // The controller sends `key_tap` (e.g. Space to wake the lock screen, Enter after typing the unlock password),
    // but no input backend implements it, so those taps were silently dropped on every platform. Expand it here
    // into the key_event pair every backend already handles.
    if (rawCmd?.type === 'key_tap') {
      const code = String(rawCmd.code || '')
      const base = {
        type: 'key_event',
        code,
        key: typeof rawCmd.key === 'string' && rawCmd.key ? rawCmd.key : KEY_TAP_KEYS[code] || code,
        modifiers: [],
      }
      return this.sendHelperCommand({ ...base, action: 'down' }).then((down) =>
        this.sendHelperCommand({ ...base, action: 'up' }).then((up) => ({
          ...up,
          ok: Boolean(down?.ok && up?.ok),
          tapped: code,
        }))
      )
    }
    const cmd =this.platformProvider?.normalizeInputCommand
      ? this.platformProvider.normalizeInputCommand(rawCmd)
      : rawCmd
    if (cmd?.type === 'noop') {
      return Promise.resolve({ ok: true, trusted: true, noop: true, reason: cmd.reason })
    }
    const addon = this.loadNativeAddon()
    // Display commands end in CoreGraphics calls that wait on WindowServer. They run on the addon's own queue, off
    // this thread, so a window server that does not answer cannot stop the main process's timers (the shutdown
    // deadline above all). Input commands stay synchronous: they must not queue behind a display change.
    if (addon && typeof addon.executeCommandAsync === 'function' && DISPLAY_QUEUE_COMMAND_RE.test(String(cmd?.type || ''))) {
      try {
        return Promise.resolve(addon.executeCommandAsync(JSON.stringify(cmd))).then(
          (text) => JSON.parse(text),
          (err) => ({ ok: false, inProcess: true, error: String(err) })
        )
      } catch (err) {
        return Promise.resolve({ ok: false, inProcess: true, error: String(err) })
      }
    }
    if (addon && typeof addon.executeCommand === 'function') {
      try {
        return Promise.resolve(JSON.parse(addon.executeCommand(JSON.stringify(cmd))))
      } catch (err) {
        return Promise.resolve({ ok: false, inProcess: true, error: String(err) })
      }
    }

    return new Promise((resolve) => {
      const proc = this.ensureHelper()
      if (!proc) {
        resolve({ ok: false, trusted: false, error: 'helper_unavailable' })
        return
      }
      this.helperQueue.push({ resolve })
      try {
        proc.stdin.write(JSON.stringify(cmd) + '\n')
      } catch (err) {
        this.helperQueue.pop()
        resolve({ ok: false, error: String(err) })
      }
    })
  }

  async lockScreen() {
    const subs = await this.ensureSubsystems()
    return subs.platformProvider.lockScreen()
  }

  async setSystemMute(muted) {
    const subs = await this.ensureSubsystems()
    return subs.platformProvider.setSystemMute(Boolean(muted), (c) => this.sendHelperCommand(c))
  }

  async getSystemInfo(electronDisplays = []) {
    const subs = await this.ensureSubsystems()
    const metrics = await subs.systemMetrics.collectSystemMetrics()
    const primaryLan = metrics.lanIps[0]
    const primaryIp = primaryLan?.ip || '127.0.0.1'
    const ifaceName = primaryLan?.iface || '本机网卡'

    const pingRes = await this.sendHelperCommand({ type: 'ping' })
    const tmuxEnv = await subs.tmux.checkEnv()
    const policy = subs.streamerPolicy.evaluateStreamerPolicy({
      role: 'controlled',
      platform: metrics.platform,
    })

    const monitors =
      electronDisplays.length > 0
        ? electronDisplays.map((d, idx) => ({
            id: `disp-${d.id}`,
            name: idx === 0 ? '主显示器' : `显示器 ${idx + 1}`,
            resolution: `${d.size.width}×${d.size.height}`,
            refreshRate: Math.round(d.displayFrequency || 60),
            isPrimary: idx === 0,
          }))
        : (pingRes.displays || []).map((d, idx) => ({
            id: `disp-${d.id}`,
            name: d.primary ? '主显示器' : `显示器 ${idx + 1}`,
            resolution: `${d.width}×${d.height}`,
            refreshRate: 60,
            isPrimary: Boolean(d.primary),
          }))

    return {
      hostname: os.hostname(),
      os: metrics.platform,
      osVersion: `${os.type()} ${os.release()} (${os.arch()})`,
      cpu: metrics.cpuModel,
      memory: `${metrics.memoryTotalGb} GB`,
      networkCard: ifaceName,
      ip: primaryIp,
      macAddress: metrics.macAddress || '',
      accessibilityTrusted: Boolean(pingRes.trusted),
      helperAvailable: Boolean(pingRes.ok),
      monitors,
      hasTmux: tmuxEnv.hasTmux,
      platformCapabilities: subs.platformProvider.capabilities(),
      streamerPolicy: policy,
      abilityMap: subs.protocol.buildLocalAbilityMap({
        isElectron: true,
        platform: metrics.platform,
        allowH265: policy.allowH265,
        hasVirtualDisplay: process.platform === 'darwin',
        hasTmux: tmuxEnv.hasTmux,
      }),
      deviceIdentity: (() => {
        const id = subs.peerTrust.loadOrCreateDeviceIdentity({
          encryptSecret: subs.configStore.encryptSecret,
          decryptSecret: subs.configStore.decryptSecret,
        })
        return { publicKeyHex: id.publicKeyHex, fingerprint: id.fingerprint }
      })(),
      directEndpoints: subs.directConnect.collectDirectConnectEndpoints({ port: 9446, interfaces: os.networkInterfaces() }),
    }
  }

  async getPeerIdentity() {
    const subs = await this.ensureSubsystems()
    const id = subs.peerTrust.loadOrCreateDeviceIdentity({
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    const directEndpoints = subs.directConnect.collectDirectConnectEndpoints({
      port: 9446,
      interfaces: os.networkInterfaces(),
    })
    let tailscaleSummary = null
    try {
      const ts = await subs.tailscaleService.getTailscaleStatus({
        polarisPort: 9446,
        probePolaris: false,
        timeoutMs: 800,
      })
      tailscaleSummary = {
        installed: Boolean(ts.installed),
        running: Boolean(ts.running),
        tailnetName: ts.tailnetName || '',
        ipv4: ts.self?.ipv4 || '',
        dnsName: ts.self?.dnsName || '',
      }
      if (ts.running && ts.self) {
        if (ts.self.wsUrl && !directEndpoints.some((ep) => ep.wsUrl === ts.self.wsUrl)) {
          directEndpoints.unshift({
            kind: 'mesh',
            label: 'Tailscale 直连',
            host: ts.self.ipv4 || ts.self.dnsName,
            port: 9446,
            wsUrl: ts.self.wsUrl,
            iface: 'tailscale',
            meshProvider: 'tailscale',
            ...(ts.self.dnsName ? { dnsName: ts.self.dnsName } : {}),
          })
        } else if (ts.self.dnsName) {
          for (const ep of directEndpoints) {
            if (ep.host === ts.self.ipv4 && !ep.dnsName) {
              ep.dnsName = ts.self.dnsName
              ep.meshProvider = 'tailscale'
            }
          }
        }
      }
    } catch {
      // non-fatal tailscale status check
    }
    return {
      ok: true,
      publicKeyHex: id.publicKeyHex,
      fingerprint: id.fingerprint,
      directEndpoints,
      workspace: subs.peerTrust.getWorkspaceState(),
      ...(tailscaleSummary ? { tailscale: tailscaleSummary } : {}),
    }
  }

  async listTrustedPeers() {
    const subs = await this.ensureSubsystems()
    return { ok: true, peers: subs.peerTrust.listTrustedPeers() }
  }

  async trustPeer(peer = {}) {
    const subs = await this.ensureSubsystems()
    const record = subs.peerTrust.trustPeer(peer || {})
    return { ok: true, peer: record, peers: subs.peerTrust.listTrustedPeers() }
  }

  async revokeTrustedPeer(publicKeyHex) {
    const subs = await this.ensureSubsystems()
    const prev = subs.peerTrust.getTrustedPeer(publicKeyHex)
    const res = subs.peerTrust.revokeTrustedPeer(publicKeyHex)
    // P7: a revoked second-screen receiver is kicked off at once (sealed closed{revoked}, 4403) and must pair again.
    if (prev?.alg === 'p256') {
      let kicked = 0
      try {
        kicked = this.localLanHostRef ? this.localLanHostRef.kickSecondScreenReceiver(prev.publicKeyHex) : 0
      } catch {}
      this.securityAudit('second-screen-receiver-revoked', { fingerprint: prev.fingerprint, runtime: prev.runtime, kicked })
      try {
        this.localLanHostRef?.dropTvRemoteKey(prev.publicKeyHex, 'revoked')
      } catch {}
      if (this.tvControl?.publicKeyHex === prev.publicKeyHex) {
        await this.tvControlEnd(this.tvControl.sid, 'revoked', { lock: false }).catch(() => {})
      }
    }
    return { ...res, peers: subs.peerTrust.listTrustedPeers() }
  }

  async signPeerChallenge({ sessionId, fromClientId, targetClientId, timestampMs, e2e = false } = {}) {
    const subs = await this.ensureSubsystems()
    const id = subs.peerTrust.loadOrCreateDeviceIdentity({
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    timestampMs = timestampMs || Date.now()
    // Y1 L1: the controller's ephemeral key, signed with the device key, rides in the same peerAuth.
    const e2eBlock = e2e
      ? subs.e2eSessions.controllerBegin({ sessionId, controllerClientId: fromClientId, hostClientId: targetClientId, ts: timestampMs }).e2e
      : null
    const sig = subs.peerTrust.signPeerChallenge({
      privateKeyPem: id.privateKeyPem,
      sessionId,
      fromClientId,
      targetClientId,
      timestampMs: timestampMs || Date.now(),
    })
    const ws = subs.peerTrust.getWorkspaceState()
    return {
      ok: true,
      publicKeyHex: id.publicKeyHex,
      fingerprint: id.fingerprint,
      signatureHex: sig.signatureHex,
      timestampMs: sig.timestampMs,
      deviceCert: ws.configured ? ws.deviceCert : null,
      crl: ws.configured ? ws.crl : null,
      // P6: this device's account certificate, so a same-account host can check it without asking the cloud.
      accountCert: subs.accountCert.getAccountDeviceCert()?.cert || null,
      ...(e2eBlock ? { e2e: e2eBlock } : {}),
    }
  }

  async verifyPeerChallenge(payload = {}) {
    const subs = await this.ensureSubsystems()
    const peerAuth = payload.peerAuth || payload
    const res = subs.peerTrust.verifyIncomingPeerAuth({
      peerAuth,
      sessionId: payload.sessionId || '',
      fromClientId: payload.fromClientId || '',
      targetClientId: payload.targetClientId || '',
    })
    // P6: same account is proven by the controller's certificate, checked here against this device's own CA pin.
    if (res?.ok && peerAuth?.accountCert) {
      const acct = subs.accountCert.verifyControllerAccountCert(peerAuth.accountCert, {
        controllerPublicKeyHex: peerAuth.publicKeyHex,
      })
      return { ...res, accountVerified: Boolean(acct.ok), accountId: acct.ok ? acct.accountId : '', accountReason: acct.ok ? '' : acct.reason }
    }
    return { ...res, accountVerified: false }
  }

  // ---------------------------------------------------------------------------
  // Y1 end-to-end identity binding (networking.md D7): session keys live here, the renderer drives the protocol.
  // ---------------------------------------------------------------------------
  createE2eManager(e2eMod, peerTrust, accountCert, configStore) {
    const loadId = () =>
      peerTrust.loadOrCreateDeviceIdentity({ encryptSecret: configStore.encryptSecret, decryptSecret: configStore.decryptSecret })
    return e2eMod.createE2eSessionManager({
      identity: () => {
        const id = loadId()
        const ws = peerTrust.getWorkspaceState()
        return {
          alg: 'ed25519',
          publicKeyHex: id.publicKeyHex,
          privateKeyPem: id.privateKeyPem,
          deviceCert: ws.configured ? ws.deviceCert : null,
          crl: ws.configured ? ws.crl : null,
          accountCert: accountCert.getAccountDeviceCert()?.cert || null,
        }
      },
      // Known = in this device's trust list (any permission but second-screen), or proven by a workspace or account
      // certificate checked here against this device's own pins.
      keyKnown: (pub, proof) => {
        const rec = peerTrust.getTrustedPeer(pub)
        if (rec && rec.permission !== 'second-screen') return true
        if (proof?.deviceCert) {
          const ws = peerTrust.getWorkspaceState()
          if (ws.configured) {
            const c = peerTrust.verifyDeviceCertificate(proof.deviceCert, { expectedRootPublicKeyHex: ws.rootPublicKeyHex, crl: ws.crl })
            if (c.ok && c.devicePublicKeyHex === pub) return true
          }
        }
        if (proof?.accountCert) {
          const a = accountCert.verifyControllerAccountCert(proof.accountCert, { controllerPublicKeyHex: pub })
          if (a.ok) return true
        }
        return false
      },
      pinned: (pub) => Boolean(peerTrust.getTrustedPeer(pub)?.e2eSeenAt),
      markSeen: (pub) => {
        try {
          peerTrust.markPeerE2eSeen(pub)
        } catch {}
      },
      audit: (event, detail) => this.securityAudit(event, detail),
    })
  }

  /** Append-only record of identity-binding outcomes (<data dir>/logs/security-audit.log). */
  securityAudit(event, detail = {}) {
    try {
      const dir = path.join(process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, 'security-audit.log'), `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`, { mode: 0o600 })
    } catch {
      // auditing never blocks the session
    }
  }

  async e2eHostAccept(req = {}) {
    const subs = await this.ensureSubsystems()
    try {
      return subs.e2eSessions.hostAccept(req)
    } catch (err) {
      this.securityAudit('bind_error', { role: 'host', sessionId: req.sessionId, reason: String(err?.message || err) })
      return { ok: false, reason: 'e2e-error' }
    }
  }

  async e2eControllerFinish(req = {}) {
    const subs = await this.ensureSubsystems()
    try {
      return subs.e2eSessions.controllerFinish(req)
    } catch (err) {
      this.securityAudit('bind_error', { role: 'controller', sessionId: req.sessionId, reason: String(err?.message || err) })
      return { ok: false, reason: 'e2e-error' }
    }
  }

  async e2eBindSign(req = {}) {
    const subs = await this.ensureSubsystems()
    return subs.e2eSessions.bindSign(req)
  }

  async e2eBindVerify(req = {}) {
    const subs = await this.ensureSubsystems()
    try {
      return subs.e2eSessions.bindVerify(req)
    } catch {
      return { ok: false, reason: 'e2e-error' }
    }
  }

  async e2eCheckCertificate(req = {}) {
    const subs = await this.ensureSubsystems()
    return subs.e2eSessions.checkRemoteCertificate(req)
  }

  async e2eKeys(req = {}) {
    const subs = await this.ensureSubsystems()
    return subs.e2eSessions.keys(req)
  }

  async e2eStatus(req = {}) {
    const subs = await this.ensureSubsystems()
    return subs.e2eSessions.status(req)
  }

  async e2eEnd(req = {}) {
    const subs = await this.ensureSubsystems()
    return subs.e2eSessions.end(req)
  }

  // ---------------------------------------------------------------------------
  // P6 account device certificate: the renderer talks to the server, this process holds the key and the store.
  // ---------------------------------------------------------------------------
  async deviceCertSignProof({ purpose, accountId, devicePublicKeyHex } = {}) {
    const subs = await this.ensureSubsystems()
    const id = subs.peerTrust.loadOrCreateDeviceIdentity({
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    if (!['enroll', 'approve', 'revoke'].includes(purpose) || !accountId) return { ok: false, error: 'invalid-request' }
    const subject = purpose === 'enroll' ? id.publicKeyHex : devicePublicKeyHex
    const proof = subs.accountCert.signDeviceProof({
      purpose,
      accountId,
      devicePublicKeyHex: subject,
      signerPublicKeyHex: id.publicKeyHex,
      privateKeyPem: id.privateKeyPem,
    })
    return { ok: true, proof, publicKeyHex: id.publicKeyHex }
  }

  async deviceCertSave({ cert, ca, origin } = {}) {
    const subs = await this.ensureSubsystems()
    const id = subs.peerTrust.loadOrCreateDeviceIdentity({
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    return subs.accountCert.saveAccountDeviceCert({ cert, ca, origin, ownPublicKeyHex: id.publicKeyHex })
  }

  async deviceCertGet() {
    const subs = await this.ensureSubsystems()
    const doc = subs.accountCert.getAccountDeviceCert()
    if (!doc) return { ok: true, cert: null }
    return { ok: true, cert: doc.cert, ca: doc.ca, origin: doc.origin, expiresAt: Number(doc.cert?.payload?.expiresAt) || 0, accountId: String(doc.cert?.payload?.accountId || '') }
  }

  async deviceCertClear() {
    const subs = await this.ensureSubsystems()
    return subs.accountCert.clearAccountDeviceCert()
  }

  async deviceCertNoteRevoked(publicKeyHex) {
    const subs = await this.ensureSubsystems()
    return subs.accountCert.noteRevokedDeviceKey(publicKeyHex)
  }

  async createWorkspaceCa(opts = {}) {
    const subs = await this.ensureSubsystems()
    const workspace = subs.peerTrust.createWorkspaceCa({
      workspaceName: opts?.workspaceName || '我的 Polaris 设备组',
      deviceName: opts?.deviceName || os.hostname(),
      deviceOs: opts?.deviceOs || process.platform,
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    return { ok: true, workspace }
  }

  async issueWorkspaceCert(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.peerTrust.issueDeviceCertificate(opts || {}, {
      decryptSecret: subs.configStore.decryptSecret,
    })
  }

  async importWorkspaceCert(bundle) {
    const subs = await this.ensureSubsystems()
    const workspace = subs.peerTrust.importDeviceCertificate(bundle, {
      encryptSecret: subs.configStore.encryptSecret,
      decryptSecret: subs.configStore.decryptSecret,
    })
    return { ok: true, workspace }
  }

  async revokeWorkspaceDevice(publicKeyHex) {
    const subs = await this.ensureSubsystems()
    return subs.peerTrust.revokeWorkspaceDevice(publicKeyHex, {
      decryptSecret: subs.configStore.decryptSecret,
    })
  }

  async getTailscaleStatus(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.tailscaleService.getTailscaleStatus(opts || {})
  }

  async peerRecordEndpoints(record = {}) {
    const subs = await this.ensureSubsystems()
    const saved = subs.peerTrust.recordPeerEndpoints(record || {})
    return { ok: Boolean(saved), record: saved, records: subs.peerTrust.listKnownPeerEndpoints() }
  }

  async peerListEndpoints(opts = {}) {
    const subs = await this.ensureSubsystems()
    return { ok: true, records: subs.peerTrust.listKnownPeerEndpoints(opts || {}) }
  }

  async probeDirectEndpoints(endpoints = [], opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.tailscaleService.probeDirectEndpoints(endpoints, opts || {})
  }

  async collectMetrics() {
    const subs = await this.ensureSubsystems()
    const base = await subs.systemMetrics.collectSystemMetrics()
    const audio = await this.sendHelperCommand({ type: 'get_audio_state' })
    const vdisp = await this.sendHelperCommand({ type: 'list_virtual_displays' })
    return {
      ...base,
      audioMuted: Boolean(audio.muted),
      virtualDisplays: vdisp.displays || [],
    }
  }

  async listDirectory(dirPath = '') {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.listDirectory(dirPath)
  }

  async listRecursive(dirPath) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.listRecursive(dirPath)
  }

  async removePath(targetPath) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.removePath(targetPath)
  }

  async renamePath(targetPath, newName) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.renamePath(targetPath, newName)
  }

  async makeDirectory(parentDir, name) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.makeDirectory(parentDir, name)
  }

  async readFileBase64(filePath, offset, length) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.readFileBase64(filePath, offset, length)
  }

  async writeFileBase64(targetDir, fileName, base64) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.writeFileBase64(targetDir, fileName, base64)
  }

  async initTransfer(params) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.initTransfer(params)
  }

  async writeTransferChunk(params) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.writeChunk(params)
  }

  async completeTransfer(params) {
    const subs = await this.ensureSubsystems()
    return subs.fileEngine.completeTransfer(params)
  }

  async checkTermEnv() {
    const subs = await this.ensureSubsystems()
    return subs.tmux.checkEnv()
  }

  async listTermSessions() {
    const subs = await this.ensureSubsystems()
    return subs.tmux.listSessions()
  }

  async openTerminal(termId, cwd, name, opts) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.openSession(termId, cwd, name, opts)
  }

  async attachTerminal(termId, opts) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.attachSession(termId, opts)
  }

  async resizeTerminal(termId, cols, rows) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.resizeSession(termId, cols, rows)
  }

  async renameTerminal(termId, name) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.renameSession(termId, name)
  }

  async writeTerminal(termId, data) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.writeSession(termId, data)
  }

  async detachTerminal(termId) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.detachSession(termId)
  }

  async killTerminal(termId) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.killSession(termId)
  }

  async closeTerminal(termId, opts) {
    const subs = await this.ensureSubsystems()
    return subs.tmux.closeSession(termId, opts)
  }

  async chromeCheckEnv() {
    const subs = await this.ensureSubsystems()
    return subs.chrome.checkEnv()
  }

  async chromeStart(opts) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.start(opts)
  }

  async chromeStop() {
    const subs = await this.ensureSubsystems()
    return subs.chrome.stop()
  }

  async chromeListTabs() {
    const subs = await this.ensureSubsystems()
    return { ok: true, tabs: await subs.chrome.listTabs() }
  }

  async chromeOpenTab(url) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.openTab(url)
  }

  async chromeCloseTab(targetId) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.closeTab(targetId)
  }

  async chromeAttachTab(targetId, opts) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.attachTab(targetId, opts)
  }

  async chromeDetachTab() {
    const subs = await this.ensureSubsystems()
    return subs.chrome.detachTab()
  }

  async chromeNavigate(targetId, url) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.navigate(targetId, url)
  }

  async chromeNavAction(targetId, action) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.navAction(targetId, action)
  }

  async chromeResize(targetId, width, height) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.resizeViewport(targetId, width, height)
  }

  async chromeInput(targetId, ev) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.injectInput(targetId, ev)
  }

  async chromeAckFrame(targetId, ack) {
    const subs = await this.ensureSubsystems()
    return subs.chrome.ackFrame(targetId, ack)
  }

  async pluginList() {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.listPlugins()
  }

  async pluginCatalog(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.getMarketplaceCatalog(opts)
  }

  async pluginSetEnabled(pluginId, enabled, approvedPermissions) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.setPluginEnabled(pluginId, enabled, approvedPermissions)
  }

  async pluginSaveConfig(pluginId, configPatch) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.savePluginConfig(pluginId, configPatch)
  }

  async pluginHealth(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.checkPluginHealth(pluginId)
  }

  async pluginDiscover(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.discoverTargets(pluginId)
  }

  async pluginLaunch(pluginId, params = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.launchTarget(pluginId, params)
  }

  async pluginInstall(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.installPlugin(opts)
  }

  async pluginUninstall(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.uninstallPlugin(pluginId)
  }

  async pluginScaffold(spec = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.scaffoldPlugin(spec)
  }

  async pluginReload(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.reloadPlugin(pluginId)
  }

  async pluginLogs(pluginId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.getPluginLogs(pluginId)
  }

  async pluginGetDir(pluginId) {
    const subs = await this.ensureSubsystems()
    if (pluginId) {
      const vm = subs.pluginManager.getPluginView(pluginId)
      if (vm?.pluginDir) return vm.pluginDir
    }
    return subs.pluginManager.userPluginsDir
  }

  async pluginSessionStart(pluginId, params = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.startSession(pluginId, params)
  }

  async pluginSessionInput(sessionId, event = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.sendSessionInput(sessionId, event)
  }

  async pluginSessionAction(sessionId, actionId, params = {}) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.runSessionAction(sessionId, actionId, params)
  }

  async pluginSessionResize(sessionId, width, height) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.resizeSession(sessionId, width, height)
  }

  async pluginSessionAck(sessionId, frameSeq) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.ackSessionFrame(sessionId, frameSeq)
  }

  async pluginSessionStop(sessionId) {
    const subs = await this.ensureSubsystems()
    return subs.pluginManager.stopSession(sessionId)
  }

  async scanListeningPorts(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.portScanner.scanListeningPorts(opts)
  }

  isSelfLoopPort(host, port, signalUrl) {
    const p = Number(port)
    if (!Number.isFinite(p) || p <= 0) return false
    const rawHost = String(host || '127.0.0.1').trim().toLowerCase()
    const isLoopHost =
      rawHost === '127.0.0.1' ||
      rawHost === 'localhost' ||
      rawHost === '::1' ||
      rawHost === '0.0.0.0'
    let signalHost = ''
    let signalPort = 9446
    if (signalUrl) {
      try {
        const u = new URL(String(signalUrl))
        signalHost = String(u.hostname || '').trim().toLowerCase()
        signalPort = u.port ? Number(u.port) : u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80
      } catch {
        // ignore invalid signalUrl
      }
    }
    const isSameHost = isLoopHost || (signalHost && rawHost === signalHost)
    if (!isSameHost) return false
    return p === 9446 || p === 9447 || p === signalPort
  }

  /**
   * Y1 L3 (networking.md D7): the record cipher for one port-mapping tunnel of a bound session. The key is the
   * session key, and the session must have been bound with the client asking, so another client on the hub cannot
   * open a tunnel under it. Returns null when there is no such session: the caller then refuses rather than falling
   * back to plaintext.
   */
  async portTunnelCipher(role, sessionId, tunnelId, peerClientId) {
    const subs = await this.ensureSubsystems()
    const K = sessionId ? subs.e2eSessions.sessionKey(role, String(sessionId)) : null
    const peer = K ? subs.e2eSessions.peerClientId(role, String(sessionId)) : ''
    if (!K || !tunnelId || (peerClientId && peer && peer !== String(peerClientId))) {
      this.securityAudit('tunnel_unbound', { role, sessionId: String(sessionId || ''), tunnelId: String(tunnelId || ''), peer: String(peerClientId || '') })
      return null
    }
    return subs.tunnelCrypto.createTunnelCipher(K, String(tunnelId), role)
  }

  wireBinaryTunnelPipe(sock, ws, onBytes, cipher = null) {
    sock.setNoDelay?.(true)
    ws._socket?.setNoDelay?.(true)
    let drainTimer = null
    let closed = false

    const clearDrainTimer = () => {
      if (drainTimer) {
        clearInterval(drainTimer)
        drainTimer = null
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      clearDrainTimer()
      if (!sock.destroyed) sock.destroy()
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close(1000, 'Tunnel closed')
        } catch {
          // ignore close error
        }
      }
    }

    sock.on('data', (buf) => {
      if (closed) return
      if (ws.readyState !== WebSocket.OPEN) {
        cleanup()
        return
      }
      ws.send(cipher ? cipher.sealer.seal(1, buf) : buf, { binary: true })
      if (onBytes) onBytes(buf.length)
      if (ws.bufferedAmount > 4 * 1024 * 1024 && !drainTimer) {
        sock.pause()
        drainTimer = setInterval(() => {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            clearDrainTimer()
            return
          }
          if (ws.bufferedAmount < 1 * 1024 * 1024) {
            clearDrainTimer()
            if (!sock.destroyed) sock.resume()
          }
        }, 20)
      }
    })

    ws.on('message', (data) => {
      if (closed || sock.destroyed) return
      let buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (cipher) {
        try {
          buf = cipher.opener.open(buf).plaintext
        } catch (err) {
          // A forged, replayed or reordered record: the relay is not trusted, so the tunnel ends here.
          this.securityAudit('tunnel_record_rejected', { reason: String(err?.message || err) })
          cleanup()
          return
        }
      }
      if (onBytes) onBytes(buf.length)
      const ok = sock.write(buf)
      if (!ok) {
        ws._socket?.pause?.()
        sock.once('drain', () => {
          if (!closed) ws._socket?.resume?.()
        })
      }
    })

    sock.on('close', cleanup)
    sock.on('error', cleanup)
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  }

  startLocalPortListener(ruleId, localPort, onConnect, onChunk, onSocketClosed, onStats) {
    this.stopLocalPortListener(ruleId)
    return new Promise((resolve, reject) => {
      const socketsMap = new Map()
      const srv = net.createServer((socket) => {
        socket.pause()
        socket.setNoDelay?.(true)
        const connId = `c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        const connEntry = { socket, mode: 'pending', ws: null }
        socketsMap.set(connId, connEntry)
        onConnect(connId)
        socket.on('close', () => {
          socketsMap.delete(connId)
          if (connEntry.ws && (connEntry.ws.readyState === WebSocket.OPEN || connEntry.ws.readyState === WebSocket.CONNECTING)) {
            try {
              connEntry.ws.close(1000, 'Local socket closed')
            } catch {}
          }
          onSocketClosed(connId)
        })
        socket.on('error', () => {
          socket.destroy()
        })
      })
      srv.on('error', (err) => reject(err))
      srv.listen(localPort, '127.0.0.1', () => {
        this.localServers.set(ruleId, {
          server: srv,
          sockets: socketsMap,
          onChunk,
          onStats: onStats || (() => {}),
        })
        resolve({ ok: true, localPort })
      })
    })
  }

  async attachLocalPortBinaryTunnel(ruleId, connId, tunnelWsUrl, opts = {}) {
    const serverEntry = this.localServers.get(ruleId)
    const connEntry = serverEntry?.sockets.get(connId)
    if (!serverEntry || !connEntry || connEntry.socket.destroyed) {
      return { ok: false, error: 'local_socket_missing' }
    }
    let cipher = null
    if (opts?.e2eSessionId) {
      cipher = await this.portTunnelCipher('controller', opts.e2eSessionId, opts.tunnelId, opts.peerClientId)
      if (!cipher) return { ok: false, error: 'e2e_tunnel_unbound' }
    }
    return new Promise((resolve) => {
      const ws = openAuthWebSocket(tunnelWsUrl, { perMessageDeflate: false })
      let settled = false
      let pendingBytes = 0
      let flushTimer = null

      const flushBytes = () => {
        if (pendingBytes > 0) {
          const delta = pendingBytes
          pendingBytes = 0
          serverEntry.onStats?.(delta)
        }
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {}
        resolve({ ok: false, error: 'binary_tunnel_timeout' })
      }, 5000)

      ws.once('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (connEntry.socket.destroyed) {
          ws.close()
          resolve({ ok: false, error: 'local_socket_closed' })
          return
        }
        connEntry.mode = 'binary'
        connEntry.ws = ws
        flushTimer = setInterval(flushBytes, 350)
        ws.once('close', () => {
          if (flushTimer) {
            clearInterval(flushTimer)
            flushTimer = null
          }
          flushBytes()
        })
        this.wireBinaryTunnelPipe(
          connEntry.socket,
          ws,
          (n) => {
            pendingBytes += n
            if (pendingBytes >= 65536) flushBytes()
          },
          cipher
        )
        connEntry.socket.resume()
        resolve(cipher ? { ok: true, mode: 'binary', e2e: 1 } : { ok: true, mode: 'binary' })
      })

      ws.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: err?.message || 'binary_tunnel_error' })
      })
    })
  }

  resumeLocalPortLegacy(ruleId, connId) {
    const serverEntry = this.localServers.get(ruleId)
    const connEntry = serverEntry?.sockets.get(connId)
    if (!serverEntry || !connEntry || connEntry.socket.destroyed) {
      return { ok: false, error: 'local_socket_missing' }
    }
    if (connEntry.mode === 'pending') {
      connEntry.mode = 'legacy'
      connEntry.socket.on('data', (buf) => {
        serverEntry.onStats?.(buf.length)
        serverEntry.onChunk(connId, buf.toString('base64'))
      })
      connEntry.socket.resume()
    }
    return { ok: true, mode: 'legacy' }
  }

  writeLocalPortSocket(ruleId, connId, base64) {
    const entry = this.localServers.get(ruleId)
    const connEntry = entry?.sockets.get(connId)
    const sock = connEntry?.socket || connEntry
    if (sock && !sock.destroyed) {
      const buf = Buffer.from(base64, 'base64')
      entry?.onStats?.(buf.length)
      sock.write(buf)
    }
  }

  closeLocalPortSocket(ruleId, connId) {
    const entry = this.localServers.get(ruleId)
    const connEntry = entry?.sockets.get(connId)
    const sock = connEntry?.socket || connEntry
    if (sock) sock.destroy()
  }

  stopLocalPortListener(ruleId) {
    const entry = this.localServers.get(ruleId)
    if (entry) {
      for (const connEntry of entry.sockets.values()) {
        const sock = connEntry?.socket || connEntry
        if (connEntry?.ws) {
          try {
            connEntry.ws.close(1000, 'Listener stopped')
          } catch {}
        }
        sock?.destroy?.()
      }
      entry.server.close()
      this.localServers.delete(ruleId)
    }
    return { ok: true }
  }

  /**
   * NAS control (P1): whether this machine lets remote controllers reach its LAN (sweep, Wake-on-LAN, port tunnels
   * to other LAN hosts). Kept in the main-process config under its own key, set only by the local settings UI.
   */
  async nasLanAccessEnabled() {
    const subs = await this.ensureSubsystems()
    return subs.configStore.loadConfig().nasLanAccess === true
  }

  async nasStatus() {
    const subs = await this.ensureSubsystems()
    return { ok: true, lanAccess: await this.nasLanAccessEnabled(), subnets: subs.lanScanner.subnets() }
  }

  async nasSetLanAccess(enabled) {
    const subs = await this.ensureSubsystems()
    subs.configStore.saveConfig({ nasLanAccess: Boolean(enabled) })
    this.nasAudit('lan-access', { enabled: Boolean(enabled) }, { local: true })
    // Switching LAN access off also closes the file path into the LAN: every share mounted here is unmounted.
    if (!enabled) await this.nasUnmountAll({ reason: 'lan-access-off' })
    return this.nasStatus()
  }

  /** Append-only record of LAN actions taken for remote peers (<data dir>/logs/lan-audit.log). */
  nasAudit(action, detail = {}, peer = {}) {
    try {
      const dir = path.join(process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote'), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      const line = JSON.stringify({
        at: new Date().toISOString(),
        action,
        peer: String(peer.clientId || (peer.local ? 'local' : '')),
        peerKey: String(peer.publicKeyHex || ''),
        ...detail,
      })
      fs.appendFileSync(path.join(dir, 'lan-audit.log'), `${line}\n`, { mode: 0o600 })
    } catch {
      // auditing never blocks the action
    }
  }

  async nasGate() {
    if (await this.nasLanAccessEnabled()) return null
    return {
      ok: false,
      code: 'NAS_LAN_ACCESS_DISABLED',
      error: '被控端未开启「允许远程访问局域网」，请在被控端的设置 → 安全里打开',
    }
  }

  /** Only web pages on this machine (a tunnel's local end) or on its own LAN may be opened in the system browser. */
  async nasCheckOpenUrl(raw) {
    let u
    try {
      u = new URL(String(raw || ''))
    } catch {
      return { ok: false, error: '地址无效' }
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '只能打开网页地址' }
    const subs = await this.ensureSubsystems()
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const kind = net.isIP(host) ? subs.lanScannerMod.classifyTargetIp(host) : host === 'localhost' ? 'loopback' : 'public'
    if (kind === 'public') return { ok: false, error: '只能打开本机或局域网地址' }
    return { ok: true, url: u.toString() }
  }

  async nasScanStart(opts = {}, peer = {}) {
    // The local UI scanning this machine's own LAN needs no switch; only remote peers do.
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    const res = subs.lanScanner.start({ subnetId: opts?.subnetId })
    if (res.ok && !res.reused) this.nasAudit('scan', { subnet: res.subnet?.cidr }, peer)
    return res
  }

  async nasScanStatus(opts = {}, peer = {}) {
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    return subs.lanScanner.status({ scanId: opts?.scanId })
  }

  async nasDeepStart(opts = {}, peer = {}) {
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    const res = subs.lanScanner.deepStart({ ip: opts?.ip, brand: opts?.brand })
    if (res.ok && !res.reused) this.nasAudit('find-admin', { target: String(opts?.ip || '') }, peer)
    return res
  }

  async nasDeepStatus(opts = {}, peer = {}) {
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    return subs.lanScanner.deepStatus({ jobId: opts?.jobId })
  }

  async nasDeepCancel() {
    const subs = await this.ensureSubsystems()
    return subs.lanScanner.deepCancel()
  }

  async nasScanCancel() {
    const subs = await this.ensureSubsystems()
    return subs.lanScanner.cancel()
  }

  async nasWake(opts = {}, peer = {}) {
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    const res = await subs.lanScannerMod.wakeOnLan({ mac: opts?.mac, subnetId: opts?.subnetId })
    this.nasAudit('wol', { mac: String(opts?.mac || ''), ok: res.ok }, peer)
    return res
  }

  /**
   * NAS file access (P2). Remote peers pass the LAN access switch; a request carrying a password must have arrived
   * over the session's encrypted P2P data channel (`peer.via === 'dc'`), never through a signaling hub. The NAS must
   * be on one of this machine's own scan subnets.
   */
  async nasFileGate(opts = {}, peer = {}) {
    if (!peer?.local) {
      const denied = await this.nasGate()
      if (denied) return denied
      if (opts?.password && peer?.via !== 'dc') {
        return {
          ok: false,
          code: 'NAS_SECURE_CHANNEL_REQUIRED',
          error: 'NAS 密码只能通过点对点直连发送，请先与该设备建立远程会话',
        }
      }
    }
    const subs = await this.ensureSubsystems()
    const ip = String(opts?.ip || '')
    if (!subs.lanScannerMod.isHostInSubnets(ip, subs.lanScanner.subnets())) {
      return { ok: false, code: 'NAS_TARGET_NOT_LAN', error: '只能访问被控端所在局域网里的 NAS' }
    }
    return null
  }

  nasCreds(opts = {}) {
    return {
      ip: String(opts?.ip || ''),
      share: String(opts?.share || ''),
      username: String(opts?.username || ''),
      password: String(opts?.password || ''),
    }
  }

  async nasListShares(opts = {}, peer = {}) {
    const denied = await this.nasFileGate(opts, peer)
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    const res = await subs.nasMounts.listShares(this.nasCreds(opts))
    this.nasAudit('shares', { target: String(opts?.ip || ''), user: String(opts?.username || ''), ok: res.ok, code: res.code || '' }, peer)
    return res
  }

  async nasMount(opts = {}, peer = {}) {
    const denied = await this.nasFileGate(opts, peer)
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    const res = await subs.nasMounts.mount(this.nasCreds(opts), { clientId: peer?.local ? '' : String(peer?.clientId || '') })
    if (res.ok && peer?.local) subs.nasMounts.markLocal(res.mountId)
    this.nasAudit(
      'mount',
      { target: String(opts?.ip || ''), share: String(opts?.share || ''), user: String(opts?.username || ''), ok: res.ok, code: res.code || '' },
      peer
    )
    return res
  }

  async nasUnmount(opts = {}, peer = {}) {
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    const res = await subs.nasMounts.unmount({ mountId: opts?.mountId })
    this.nasAudit('unmount', { target: res.ip || '', share: res.share || '', ok: res.ok }, peer)
    return res
  }

  async nasMounts(_opts = {}, peer = {}) {
    const denied = peer?.local ? null : await this.nasGate()
    if (denied) return denied
    const subs = await this.ensureSubsystems()
    return subs.nasMounts.mounts()
  }

  /** Unmounts every share, or only those a peer mounted (its session ended) when no one else uses them. */
  async nasUnmountAll({ reason = '', clientId = '' } = {}) {
    if (!this.subsystemsPromise) return { ok: true, results: [] }
    const subs = await this.subsystemsPromise.catch(() => null)
    if (!subs?.nasMounts) return { ok: true, results: [] }
    const res = await subs.nasMounts.unmountAll(clientId ? { clientId } : {})
    if (res.results.length) this.nasAudit('unmount-all', { reason, count: res.results.length }, clientId ? { clientId } : { local: true })
    return res
  }

  /** On start: unmount shares a crashed run left behind. */
  async nasCleanupLeftovers() {
    const subs = await this.ensureSubsystems()
    return subs.nasMounts.cleanupLeftovers()
  }

  /**
   * Destination policy for remote port tunnels: loopback is always allowed (the existing port mapping); a private
   * LAN or mesh address needs the LAN access switch; public addresses are refused (no open proxy through a host).
   */
  async checkPortTarget(host) {
    const raw = String(host || '127.0.0.1').trim().replace(/^\[|\]$/g, '')
    let ip = raw
    if (!net.isIP(raw)) {
      try {
        ip = (await dns.promises.lookup(raw)).address
      } catch {
        return { ok: false, code: 'PORT_TARGET_UNRESOLVED', error: `被控端无法解析地址 ${raw}` }
      }
    }
    const subs = await this.ensureSubsystems()
    const kind = subs.lanScannerMod.classifyTargetIp(ip)
    if (kind === 'loopback') return { ok: true }
    if (kind === 'public') {
      return { ok: false, code: 'PORT_TARGET_PUBLIC', error: '端口映射只能连到被控端本机或它所在的局域网' }
    }
    if (!(await this.nasLanAccessEnabled())) {
      return {
        ok: false,
        code: 'NAS_LAN_ACCESS_DISABLED',
        error: '映射到局域网其他设备需要被控端开启「允许远程访问局域网」（设置 → 安全）',
      }
    }
    return { ok: true, ip, lan: true }
  }

  async openRemotePortConnection(connId, host, port, opts = {}) {
    const target = await this.checkPortTarget(host)
    if (!target.ok) return target
    if (target.lan) this.nasAudit('tunnel', { target: String(host || ''), port: Number(port) || 0 }, opts?.peer || {})
    if (opts?.e2eSessionId) {
      // A bound session asked for an encrypted tunnel: it gets one or nothing (no plaintext WS, no JSON fallback).
      const cipher = opts.tunnelWsUrl
        ? await this.portTunnelCipher('host', opts.e2eSessionId, opts.tunnelId, opts?.peer?.clientId)
        : null
      if (!cipher) return { ok: false, code: 'E2E_REQUIRED', error: '无法为加密会话建立端口隧道' }
      return this.openRemotePortSocket(connId, host, port, { ...opts, cipher })
    }
    return this.openRemotePortSocket(connId, host, port, opts)
  }

  openRemotePortSocket(connId, host, port, opts = {}) {
    if (this.isSelfLoopPort(host, port, opts?.signalUrl)) {
      return Promise.resolve({
        ok: false,
        code: 'PORT_SELF_LOOP',
        error: '禁止映射 EasyRemote 信令或发现自身端口（自环保护）',
      })
    }
    return new Promise((resolve) => {
      let tcpConnected = false
      const sock = net.createConnection({ host: host || '127.0.0.1', port: Number(port) }, () => {
        tcpConnected = true
        sock.pause()
        sock.setNoDelay?.(true)

        const attachLegacy = (fallbackReason) => {
          if (opts?.cipher) {
            sock.destroy()
            resolve({ ok: false, code: 'E2E_REQUIRED', error: `加密端口隧道建立失败（${fallbackReason || 'no_ws'}）` })
            return
          }
          this.remoteSockets.set(connId, { sock, ws: null, mode: 'json' })
          sock.on('data', (buf) => this.onPortData(connId, buf.toString('base64')))
          sock.on('close', () => {
            this.remoteSockets.delete(connId)
            this.onPortClosed(connId)
          })
          sock.on('error', () => {
            sock.destroy()
          })
          sock.resume()
          resolve(
            fallbackReason
              ? { ok: true, mode: 'json', fallbackReason }
              : { ok: true, mode: 'json' }
          )
        }

        if (!opts?.tunnelWsUrl) {
          attachLegacy()
          return
        }

        const ws = openAuthWebSocket(opts.tunnelWsUrl, { perMessageDeflate: false })
        let wsSettled = false
        const wsTimer = setTimeout(() => {
          if (wsSettled) return
          wsSettled = true
          try {
            ws.close()
          } catch {}
          attachLegacy('binary_ws_timeout')
        }, 5000)

        ws.once('open', () => {
          if (wsSettled) return
          wsSettled = true
          clearTimeout(wsTimer)
          if (sock.destroyed) {
            ws.close()
            resolve({ ok: false, code: 'PORT_CLOSED', error: '远端本地连接已关闭' })
            return
          }
          this.remoteSockets.set(connId, { sock, ws, mode: 'binary' })
          sock.on('close', () => {
            this.remoteSockets.delete(connId)
          })
          this.wireBinaryTunnelPipe(sock, ws, null, opts?.cipher || null)
          sock.resume()
          resolve(opts?.cipher ? { ok: true, mode: 'binary', e2e: 1 } : { ok: true, mode: 'binary' })
        })

        ws.once('error', (wsErr) => {
          if (wsSettled) return
          wsSettled = true
          clearTimeout(wsTimer)
          attachLegacy(wsErr?.message || 'binary_ws_error')
        })
      })

      sock.on('error', (err) => {
        if (!tcpConnected) {
          this.remoteSockets.delete(connId)
          if (err?.code === 'ECONNREFUSED') {
            resolve({
              ok: false,
              code: 'PORT_REFUSED',
              error: `远端端口 ${port} 未监听 (ECONNREFUSED)`,
            })
          } else {
            resolve({
              ok: false,
              code: err?.code || 'PORT_ERROR',
              error: err?.message || '远端端口连接失败',
            })
          }
        }
      })
    })
  }

  writeRemotePortConnection(connId, base64) {
    const entry = this.remoteSockets.get(connId)
    const sock = entry?.sock || entry
    if (sock && !sock.destroyed) {
      sock.write(Buffer.from(base64, 'base64'))
    }
  }

  closeRemotePortConnection(connId) {
    const entry = this.remoteSockets.get(connId)
    if (entry) {
      const sock = entry.sock || entry
      if (entry.ws) {
        try {
          entry.ws.close(1000, 'Remote close')
        } catch {}
      }
      sock?.destroy?.()
      this.remoteSockets.delete(connId)
    }
  }

  async probeBackboneNodes(nodes) {
    const subs = await this.ensureSubsystems()
    return subs.nodeProber.probeBackboneNodes(nodes)
  }

  async probeStunServers(pool) {
    const subs = await this.ensureSubsystems()
    return subs.nodeProber.probeStunServers(pool)
  }

  async discoverLanSignaling(opts = {}) {
    const subs = await this.ensureSubsystems()
    return subs.lanDiscovery.discoverLanSignalingServers(opts)
  }

  async ensureLocalLanHost() {
    const subs = await this.ensureSubsystems()
    if (!subs.localLanHost) {
      const cfg = subs.configStore.loadConfig()
      const id = subs.peerTrust.loadOrCreateDeviceIdentity({
        encryptSecret: subs.configStore.encryptSecret,
        decryptSecret: subs.configStore.decryptSecret,
      })
      const ws = subs.peerTrust.getWorkspaceState()
      // P7: receivers (browser page, TV) pair with device keys into this device's trust store.
      const receiverTrust = subs.localLanMod.createReceiverTrustDeps({
        peerTrust: subs.peerTrust,
        getDeviceIdentity: () => id,
        encryptSecret: subs.configStore.encryptSecret,
        decryptSecret: subs.configStore.decryptSecret,
        hostName: () => subs.configStore.loadConfig().deviceName || os.hostname(),
        audit: (event, detail) => this.securityAudit(event, detail),
        onChanged: (info) => {
          try {
            this.onLanPairCompleted({ kind: 'second-screen-receiver', ...info })
          } catch {}
        },
      })
      this.receiverControlMod = await import('../shared/receiverControl.mjs')
      subs.localLanHost = this.localLanHostRef = new subs.localLanMod.LocalLanHost({
        deviceName: cfg.deviceName || os.hostname(),
        osName: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
        publicKeyHex: id.publicKeyHex,
        fingerprint: id.fingerprint,
        workspaceId: ws?.configured ? ws.workspaceId : '',
        accountId: cfg.account?.loggedIn ? String(cfg.account.accountId || '') : '',
        allowLanDiscovery: cfg.allowLanDiscovery !== false,
        peerTrust: subs.peerTrust,
        configStore: subs.configStore,
        onPairingCompleted: (info) => this.onLanPairCompleted(info),
        receiverTrust,
        // Compatibility switch for pre-P7 receivers (default on in P7, removed in P8).
        // D4b TV remote (/tv-remote-ws): a paired TV asks to control this computer; decided here from its
        // controlGrant, no prompt.
        tvRemote: {
          request: (req) => this.tvControlRequest(req),
          ended: (sid, reason) => {
            void this.tvControlEnd(sid, reason).catch(() => {})
          },
        },
      })
    }
    return subs.localLanHost
  }

  /** P7: paired receivers (trust records) and the ones connected right now, for the second-screen page. */
  async lanSecondScreenReceivers() {
    const subs = await this.ensureSubsystems()
    const host = await this.ensureLocalLanHost()
    return {
      ok: true,
      paired: subs.peerTrust.listTrustedPeers().filter((p) => p.alg === 'p256'),
      connected: host.listSecondScreenReceivers(),
      hostKeyFingerprint: host.receiverKeyFingerprint(),
    }
  }

  /** P7: TVs on the LAN that answer a search (UDP 9448), with whether they are paired / connected to this computer. */
  async lanSearchTvs() {
    const host = await this.ensureLocalLanHost()
    const { searchTvs } = await import('../runtime/subsystems/tvDiscovery.mjs')
    if (!host.receiverTrust) return { ok: false, error: 'RECEIVER_TRUST_UNAVAILABLE', tvs: [] }
    try {
      const tvs = await searchTvs({ myFp: host.receiverKeyFingerprint() })
      return { ok: true, tvs }
    } catch (err) {
      return { ok: false, error: String(err?.message || err), tvs: [] }
    }
  }

  /** P7: asks a TV to connect here; it still has to show the code and be approved on this computer. */
  async lanInviteTv(address) {
    const host = await this.ensureLocalLanHost()
    const { inviteTv, pickLanIpFor } = await import('../runtime/subsystems/tvDiscovery.mjs')
    if (!host.receiverTrust) return { ok: false, reason: 'receiver-trust-unavailable' }
    const ip = pickLanIpFor(address)
    if (!ip || !host.port) return { ok: false, reason: 'no-lan-address' }
    const res = await inviteTv({
      address,
      wsBase: `ws://${ip}:${host.port}`,
      hostFp: host.receiverKeyFingerprint(),
      hostName: host.deviceName || os.hostname(),
    })
    this.securityAudit('second-screen-tv-invite', { address, ok: res.ok, reason: res.reason || '' })
    return res
  }

  // ---- D4b: a paired TV controls this computer's main screen ----

  tvControlInfo() {
    const tc = this.tvControl
    if (!tc) return { active: false }
    return {
      active: true,
      sid: tc.sid,
      name: tc.name,
      fingerprint: tc.fingerprint,
      mode: tc.mode,
      receiverIp: tc.receiverIp,
      startedAt: tc.startedAt,
    }
  }

  emitTvControlChanged() {
    try {
      this.onTvControlChanged(this.tvControlInfo())
    } catch {}
  }

  /** Main display (CGDirectDisplayID on macOS) and an output size fitted to 1080 lines. */
  /** The displays the TV may switch between: primary first, then the rest in system order. */
  tvControlDisplays() {
    try {
      const { screen } = require('electron')
      const primary = screen.getPrimaryDisplay()
      const all = screen.getAllDisplays()
      return [primary, ...all.filter((d) => d.id !== primary.id)]
    } catch {
      return []
    }
  }

  /**
   * Stream size for one display. TVs are 4K panels: up to 2160 lines of the display's real pixels ('auto' / '4k'), or
   * 1080 lines ('1080p'). An unknown id means the primary display.
   */
  tvControlDisplay(displayId = null, quality = 'auto') {
    const list = this.tvControlDisplays()
    const display = list.find((d) => d.id === displayId) || list[0] || null
    const bw = Math.max(1, Number(display?.size?.width || display?.bounds?.width || 1920))
    const bh = Math.max(1, Number(display?.size?.height || display?.bounds?.height || 1080))
    const cap = quality === '1080p' ? 1080 : 2160
    const height = Math.min(cap, Math.round(bh * Number(display?.scaleFactor || 1)) || 1080)
    const width = Math.round((height * bw) / bh / 2) * 2
    const index = Math.max(0, list.indexOf(display))
    return { displayId: Number(display?.id || 0), width, height, index, count: Math.max(1, list.length), name: String(display?.label || '') }
  }

  /** Native stream options for the current TV control state. */
  tvControlStreamOptions(tc) {
    return {
      streamId: tc.streamId,
      displayId: tc.displayId,
      width: tc.width,
      height: tc.height,
      fps: tc.fps,
      // HEVC keeps 4K text sharp at a LAN-friendly rate; the cross-network leg will lower this.
      bitrate: tc.height > 1080 ? (tc.fps > 30 ? 30_000_000 : 20_000_000) : 12_000_000,
      codec: 'hevc',
      captureAudio: false,
      showsCursor: tc.mode === 'view',
      lanHostStream: 'tv-remote',
      directToken: tc.sid,
    }
  }

  async tvControlRequest({ sid = '', publicKeyHex = '', name = '', runtime = '', receiverIp = '', mode = 'control', via = 'lan' } = {}) {
    const subs = await this.ensureSubsystems()
    const rc = this.receiverControlMod || (this.receiverControlMod = await import('../shared/receiverControl.mjs'))
    const cfg = subs.configStore.loadConfig()
    const rec = subs.peerTrust.getTrustedPeer(publicKeyHex)
    const fingerprint = rec?.fingerprint || ''
    const refuse = (reason) => {
      this.securityAudit('tv-control-refused', { fingerprint, reason, receiverIp })
      return { ok: false, reason }
    }
    if (process.platform !== 'darwin') return refuse('unsupported-platform')
    if (cfg.allowTvControl === false) return refuse('disabled')
    if (!rec || rec.alg !== 'p256' || rec.runtime !== 'tv' || runtime !== 'tv') return refuse('not-a-tv')
    if (!rec.controlGrant) return refuse('not-allowed')
    const effective = rc.minControlMode(mode, rec.controlGrant.mode)
    if (!effective) return refuse('not-allowed')
    if (this.tvControl) {
      if (this.tvControl.publicKeyHex !== rec.publicKeyHex) return refuse('busy')
      await this.tvControlEnd(this.tvControl.sid, 'replaced', { lock: false })
    }
    const host = this.localLanHostRef
    if (!host || !sid) return refuse('no-lan-host')
    const { displayId, width, height } = this.tvControlDisplay(null, 'auto')
    const streamId = `tvr_${Date.now().toString(36)}`
    const tc = {
      sid,
      via,
      streamId,
      publicKeyHex: rec.publicKeyHex,
      name: String(name || rec.name || 'TV'),
      fingerprint,
      mode: effective,
      receiverIp: String(receiverIp || ''),
      displayId,
      startedAt: Date.now(),
      state: rc.createControlInputState(),
      queue: Promise.resolve(),
      rate: { windowStart: 0, count: 0, dropped: 0 },
      untrustedNotified: false,
      width,
      height,
      fps: 60,
      quality: 'auto',
      swapCtrlCmd: true,
      reconfiguring: Promise.resolve(),
    }
    this.tvControl = tc
    const res = await this.startNativeMediaStream(this.tvControlStreamOptions(tc)).catch((err) => ({
      ok: false,
      error: String(err?.message || err),
    }))
    if (this.tvControl !== tc) return { ok: false, reason: 'ended' }
    if (!res?.ok) {
      this.tvControl = null
      void this.stopNativeMediaStream(streamId).catch(() => {})
      return refuse('stream-failed')
    }
    this.securityAudit('tv-control-started', { fingerprint, mode: effective, receiverIp: tc.receiverIp, displayId, via })
    this.emitTvControlChanged()
    // The hub sends granted when this returns; the toolbar info follows it.
    setTimeout(() => this.tvControlSendInfo(tc), 300).unref?.()
    return { ok: true, mode: effective, width, height, fps: 60 }
  }

  /**
   * A control message (JSON) from a hub host stream: the TV remote channel's messages and keyframe requests. A
   * second-screen connection is a display only, so second_screen:input is not handled: nothing a second-screen hub
   * sends, from this device's own hub or a remote one, reaches the input helper. A TV controls the computer on its
   * own channel (tv_remote:input, authorized by its control grant).
   */
  hostStreamControlMessage(streamId, raw) {
    try {
      const msg = JSON.parse(raw.toString())
      if (msg.type === 'tv_remote:input') {
        this.tvControlInput(streamId, msg)
      } else if (msg.type === 'tv_remote:request_keyframe') {
        if (this.tvControl?.streamId === streamId) this.requestNativeKeyframe(streamId)
      } else if (msg.type === 'tv_remote:hotkey') {
        this.tvControlHotkey(streamId, msg)
      } else if (msg.type === 'tv_remote:configure') {
        this.tvControlConfigure(streamId, msg)
      } else if (msg.type === 'tv_remote:lock') {
        this.tvControlLockNow(streamId, msg)
      } else if (msg.type === 'second_screen:request_keyframe') {
        this.requestNativeKeyframe(streamId)
      }
    } catch {
      // ignore non-json direct control messages
    }
  }

  /** Control input the hub forwarded from the bound TV (already sanitized there; translated here). */
  tvControlInput(streamId, msg) {
    const tc = this.tvControl
    const rc = this.receiverControlMod
    if (!tc || !rc || tc.streamId !== streamId || String(msg?.sid || '') !== tc.sid || tc.mode !== 'control') return
    const now = Date.now()
    if (now - tc.rate.windowStart >= 1000) {
      if (tc.rate.dropped) this.securityAudit('tv-control-input-dropped', { fingerprint: tc.fingerprint, reason: 'rate', count: tc.rate.dropped })
      tc.rate = { windowStart: now, count: 0, dropped: 0 }
    }
    if (++tc.rate.count > 240) {
      tc.rate.dropped++
      return
    }
    const cmds = rc.translateControlEvents(msg.ev, tc.state, { displayId: tc.displayId, swapCtrlCmd: tc.swapCtrlCmd })
    if (!cmds.length) return
    tc.queue = tc.queue.then(async () => {
      for (const cmd of cmds) {
        if (this.tvControl !== tc) return
        const r = await this.sendHelperCommand(cmd).catch(() => null)
        if (r && r.trusted === false && !tc.untrustedNotified) {
          tc.untrustedNotified = true
          this.securityAudit('tv-control-input-blocked', { fingerprint: tc.fingerprint, reason: 'accessibility' })
          this.onMediaPacket({
            streamId,
            packetType: 5,
            codecId: 0,
            timestampMs: Date.now(),
            status: { ok: true, event: 'accessibility_untrusted' },
          })
        }
      }
    })
  }

  // ---- TV toolbar ----

  tvControlFor(streamId, msg) {
    const tc = this.tvControl
    if (!tc || tc.streamId !== streamId || String(msg?.sid || '') !== tc.sid) return null
    return tc
  }

  /** The toolbar's view of the session (sizes, codec, display), sent to the TV through the hub. */
  tvControlSendInfo(tc) {
    if (this.tvControl !== tc) return
    const entry = this.mediaStreams.get(tc.streamId)
    const ws = entry?.directWs
    if (!ws || ws.readyState !== 1) return
    const d = this.tvControlDisplay(tc.displayId, tc.quality)
    try {
      ws.send(
        JSON.stringify({
          type: 'tv_remote:info',
          width: tc.width,
          height: tc.height,
          fps: tc.fps,
          codec: 'hevc',
          bitrateKbps: Math.round(this.tvControlStreamOptions(tc).bitrate / 1000),
          quality: tc.quality,
          displayIndex: d.index,
          displayCount: d.count,
          displayName: d.name,
          swapCtrlCmd: tc.swapCtrlCmd,
        })
      )
    } catch {}
  }

  /** A named shortcut from the TV toolbar (the hub checked the name; the table here is the only source of keys). */
  tvControlHotkey(streamId, msg) {
    const tc = this.tvControlFor(streamId, msg)
    const rc = this.receiverControlMod
    if (!tc || !rc || tc.mode !== 'control') return
    const cmds = rc.hotkeyCommands(String(msg.name || ''))
    if (!cmds.length) return
    tc.queue = tc.queue.then(async () => {
      for (const cmd of cmds) {
        if (this.tvControl !== tc) return
        await this.sendHelperCommand(cmd).catch(() => null)
      }
    })
  }

  tvControlLockNow(streamId, msg) {
    const tc = this.tvControlFor(streamId, msg)
    if (!tc || tc.mode !== 'control') return
    this.securityAudit('tv-control-lock', { fingerprint: tc.fingerprint })
    void this.lockScreen().catch(() => {})
  }

  /** Quality, frame rate, display or Ctrl→⌘ from the toolbar. A new size or display restarts the stream. */
  tvControlConfigure(streamId, msg) {
    const tc = this.tvControlFor(streamId, msg)
    const rc = this.receiverControlMod
    if (!tc || !rc) return
    const cfg = rc.sanitizeTvConfigure(msg)
    if (!cfg) return
    tc.reconfiguring = tc.reconfiguring.then(async () => {
      if (this.tvControl !== tc) return
      if (typeof cfg.swapCtrlCmd === 'boolean' && cfg.swapCtrlCmd !== tc.swapCtrlCmd) {
        // Lift what is held under the old mapping first.
        for (const cmd of rc.releaseAllCommands(tc.state, { displayId: tc.displayId })) {
          await this.sendHelperCommand(cmd).catch(() => null)
        }
        tc.swapCtrlCmd = cfg.swapCtrlCmd
      }
      let displayId = tc.displayId
      if (cfg.display !== undefined) {
        const list = this.tvControlDisplays()
        if (list.length > 1) {
          const cur = Math.max(0, list.findIndex((d) => d.id === tc.displayId))
          const idx = cfg.display === 'next' ? (cur + 1) % list.length : Math.min(cfg.display, list.length - 1)
          displayId = Number(list[idx].id)
        }
      }
      const quality = cfg.quality || tc.quality
      const fps = cfg.fps || tc.fps
      const next = this.tvControlDisplay(displayId, quality)
      const restart = next.displayId !== tc.displayId || next.width !== tc.width || next.height !== tc.height || fps !== tc.fps
      tc.quality = quality
      if (restart) await this.tvControlRestartStream(tc, { displayId: next.displayId, width: next.width, height: next.height, fps })
      this.tvControlSendInfo(tc)
    }).catch(() => {})
  }

  /** New native stream for the same TV session; the old one is stopped first so its exit does not end control. */
  async tvControlRestartStream(tc, { displayId, width, height, fps }) {
    const rc = this.receiverControlMod
    if (rc) {
      for (const cmd of rc.releaseAllCommands(tc.state, { displayId: tc.displayId })) {
        await this.sendHelperCommand(cmd).catch(() => null)
      }
    }
    const oldStreamId = tc.streamId
    tc.streamId = `tvr_${Date.now().toString(36)}`
    await this.stopNativeMediaStream(oldStreamId).catch(() => {})
    if (this.tvControl !== tc) return
    Object.assign(tc, { displayId, width, height, fps })
    const res = await this.startNativeMediaStream(this.tvControlStreamOptions(tc)).catch((err) => ({
      ok: false,
      error: String(err?.message || err),
    }))
    if (this.tvControl !== tc) return
    if (!res?.ok) {
      await this.tvControlEnd(tc.sid, 'stream-ended', { lock: false })
      return
    }
    try {
      this.localLanHostRef?.updateTvRemoteSession(tc.sid, { width, height, fps })
    } catch {}
    this.securityAudit('tv-control-reconfigured', { fingerprint: tc.fingerprint, displayId, width, height, fps })
    this.emitTvControlChanged()
  }

  /**
   * Ends TV control: lifts pressed keys and buttons, stops the stream, drops the hub session and, unless the user at
   * this computer ended it (or turned it off), locks the screen.
   */
  async tvControlEnd(sid = '', reason = 'host-ended', { lock } = {}) {
    const tc = this.tvControl
    if (!tc || (sid && tc.sid !== sid)) return { ok: true, ended: false }
    this.tvControl = null
    const rc = this.receiverControlMod
    if (rc) {
      for (const cmd of rc.releaseAllCommands(tc.state, { displayId: tc.displayId })) {
        await this.sendHelperCommand(cmd).catch(() => null)
      }
    }
    try {
      this.localLanHostRef?.endTvRemoteSession(tc.sid, reason)
    } catch {}
    await this.stopNativeMediaStream(tc.streamId).catch(() => {})
    this.securityAudit('tv-control-ended', {
      fingerprint: tc.fingerprint,
      reason: String(reason || '').slice(0, 40),
      durationMs: Date.now() - tc.startedAt,
    })
    let cfg = null
    try {
      cfg = (await this.ensureSubsystems()).configStore.loadConfig()
    } catch {}
    const shouldLock = lock ?? (reason !== 'local-user' && cfg?.tvControlLockAfter !== false)
    if (shouldLock && tc.mode === 'control') {
      await this.lockScreen().catch(() => {})
    }
    this.emitTvControlChanged()
    return { ok: true, ended: true }
  }

  async tvControlState() {
    const subs = await this.ensureSubsystems()
    const cfg = subs.configStore.loadConfig()
    return {
      ok: true,
      ...this.tvControlInfo(),
      allowTvControl: cfg.allowTvControl !== false,
      lockAfter: cfg.tvControlLockAfter !== false,
    }
  }

  /** The user at this computer stops TV control (banner 断开). No lock: they are here. */
  async tvControlStop() {
    if (this.tvControl) await this.tvControlEnd(this.tvControl.sid, 'local-user', { lock: false })
    return this.tvControlState()
  }

  /** Switch the running TV control between control and view only. */
  async tvControlSetMode(mode) {
    const tc = this.tvControl
    const rc = this.receiverControlMod
    const m = rc?.normalizeControlMode(mode)
    if (!tc || !m) return this.tvControlState()
    if (m === 'view') {
      for (const cmd of rc.releaseAllCommands(tc.state, { displayId: tc.displayId })) {
        await this.sendHelperCommand(cmd).catch(() => null)
      }
    } else {
      const rec = (await this.ensureSubsystems()).peerTrust.getTrustedPeer(tc.publicKeyHex)
      if (rec?.controlGrant?.mode !== 'control') return this.tvControlState()
    }
    tc.mode = m
    this.localLanHostRef?.setTvRemoteMode(tc.sid, m)
    this.securityAudit('tv-control-mode', { fingerprint: tc.fingerprint, mode: m })
    this.emitTvControlChanged()
    return this.tvControlState()
  }

  /** Global switches: allow paired TVs to control this computer; lock the screen after a TV disconnects. */
  async tvControlSetConfig({ allowTvControl, lockAfter } = {}) {
    const subs = await this.ensureSubsystems()
    const patch = {}
    if (typeof allowTvControl === 'boolean') patch.allowTvControl = allowTvControl
    if (typeof lockAfter === 'boolean') patch.tvControlLockAfter = lockAfter
    if (Object.keys(patch).length) {
      subs.configStore.saveConfig(patch)
      this.securityAudit('tv-control-config', patch)
    }
    if (patch.allowTvControl === false && this.tvControl) {
      await this.tvControlEnd(this.tvControl.sid, 'disabled', { lock: false })
    }
    return this.tvControlState()
  }

  /** Per-TV grant: allow ('control' | 'view') or stop (null) one paired TV from controlling this computer. */
  async lanSetReceiverControl(publicKeyHex, mode) {
    const subs = await this.ensureSubsystems()
    const grant = mode === 'control' || mode === 'view' ? { mode, source: 'host' } : null
    const rec = subs.peerTrust.setReceiverControlGrant(publicKeyHex, grant)
    if (!rec) return { ok: false, error: 'NOT_A_PAIRED_TV' }
    this.securityAudit('tv-control-grant', { fingerprint: rec.fingerprint, mode: grant ? grant.mode : 'none' })
    const tc = this.tvControl
    if (tc && tc.publicKeyHex === rec.publicKeyHex) {
      if (!grant) await this.tvControlEnd(tc.sid, 'revoked', { lock: false })
      else if (grant.mode === 'view' && tc.mode === 'control') await this.tvControlSetMode('view')
    }
    return { ok: true, peer: rec, peers: subs.peerTrust.listTrustedPeers() }
  }

  /** Attaches the main window's app as the LAN hub's self peer (D1b). */
  async lanSelfAttach({ deliver, onClosed }) {
    const host = await this.ensureLocalLanHost()
    if (host.externalServerDetected) {
      return { ok: false, error: 'LAN_HUB_EXTERNAL', externalServerDetected: true, port: host.port }
    }
    return host.attachSelfPeer({ deliver, onClosed })
  }

  /** Synchronous on purpose: awaiting here could reorder offer / ICE messages. */
  lanSelfSend(attachId, msg) {
    const host = this.localLanHostRef
    return host ? host.selfSend(attachId, msg) : false
  }

  lanSelfDetach(attachId, reason) {
    const host = this.localLanHostRef
    return host ? host.detachSelfPeer(attachId, reason) : false
  }

  async startLocalLanHost(opts = {}) {
    try {
      const host = await this.ensureLocalLanHost()
      return await host.start(opts)
    } catch (err) {
      return { ok: false, running: false, error: err?.message || String(err) }
    }
  }

  async lanHostStatus() {
    try {
      const host = await this.ensureLocalLanHost()
      return host.getStatus()
    } catch (err) {
      return { ok: false, running: false, error: err?.message || String(err) }
    }
  }

  async lanSetDiscoverable(enabled) {
    const subs = await this.ensureSubsystems()
    const val = Boolean(enabled)
    subs.configStore.saveConfig({ allowLanDiscovery: val })
    const host = await this.ensureLocalLanHost()
    host.setMetadata({ allowLanDiscovery: val })
    return host.getStatus()
  }

  async lanUpdateMetadata(patch = {}) {
    const host = await this.ensureLocalLanHost()
    host.setMetadata(patch || {})
    return host.getStatus()
  }

  async lanCreatePairCode() {
    const host = await this.ensureLocalLanHost()
    if (!host.running) {
      await host.start().catch(() => {})
    }
    return host.createPairingCode()
  }

  /** Creates / deletes a wireless second-screen session on this device's own LAN hub (loopback, no HTTP CORS). */
  async lanSecondScreenSession(opts = {}) {
    const host = await this.ensureLocalLanHost()
    if (!host.running) {
      await host.start().catch(() => {})
    }
    if (!host.running || host.externalServerDetected) {
      return { ok: false, error: 'LAN_HUB_UNAVAILABLE' }
    }
    if (opts.action === 'delete') {
      return { ok: true, deleted: host.deleteSecondScreenSession(String(opts.token || '')) }
    }
    if (opts.action === 'create') {
      const session = host.createSecondScreenSession({
        hostClientId: String(opts.hostClientId || ''),
        virtualDisplayId: Number(opts.virtualDisplayId || 0),
        width: Number(opts.width || 1920),
        height: Number(opts.height || 1080),
        fps: Number(opts.fps || 60),
        orientation: opts.orientation === 'portrait' ? 'portrait' : 'landscape',
      })
      return { ok: true, port: host.port, session }
    }
    return { ok: false, error: 'invalid_action' }
  }

  async lanClaimPairCode(opts = {}) {
    const subs = await this.ensureSubsystems()
    const host = await this.ensureLocalLanHost()
    const parsed = subs.directConnect.parsePairingInput(opts.input || opts.code || '')
    let targetHost = String(opts.host || parsed.host || '').trim()
    let targetPort = Number(opts.port || parsed.port || 9446)
    const code = String(opts.code || parsed.code || '').trim().toUpperCase()
    if (!code) {
      return { ok: false, error: '请输入合法的 6 位或 PLRS-XXXX-XXXX 配对码' }
    }
    if (!targetHost) {
      // Auto-discover LAN hosts if user only typed bare code
      const disc = await subs.lanDiscovery.discoverLanSignalingServers({ timeoutMs: 1200 }).catch(() => null)
      const candidates = (disc?.servers || []).filter((s) => !s.isLocalHost)
      for (const cand of candidates) {
        const res = await host.claimRemotePairingCode({
          host: cand.host,
          port: cand.port,
          code,
          deviceName: opts.deviceName,
        })
        if (res?.ok) {
          targetHost = cand.host
          targetPort = cand.port
          if (res.hostPublicKeyHex) {
            subs.peerTrust.trustPeer({
              publicKeyHex: res.hostPublicKeyHex,
              name: res.hostName || cand.deviceName || cand.hostname,
              os: res.hostOs || cand.os || 'macos',
              source: 'lan-pairing',
            })
          }
          if (res.inviteBundle) {
            try {
              subs.peerTrust.importDeviceCertificate(res.inviteBundle, {
                encryptSecret: subs.configStore.encryptSecret,
                decryptSecret: subs.configStore.decryptSecret,
              })
            } catch {
              // ignore cert import errors
            }
          }
          return {
            ...res,
            peers: subs.peerTrust.listTrustedPeers(),
            workspace: subs.peerTrust.getWorkspaceState(),
          }
        }
      }
      return { ok: false, error: '未能在局域网内匹配到该配对码，请粘贴完整配对链接 (polaris-pair://...)' }
    }

    const res = await host.claimRemotePairingCode({
      host: targetHost,
      port: targetPort,
      code,
      deviceName: opts.deviceName,
    })
    if (res?.ok) {
      if (res.hostPublicKeyHex) {
        subs.peerTrust.trustPeer({
          publicKeyHex: res.hostPublicKeyHex,
          name: res.hostName || targetHost,
          os: res.hostOs || 'macos',
          source: 'lan-pairing',
        })
      }
      if (res.inviteBundle) {
        try {
          subs.peerTrust.importDeviceCertificate(res.inviteBundle, {
            encryptSecret: subs.configStore.encryptSecret,
            decryptSecret: subs.configStore.decryptSecret,
          })
        } catch {
          // ignore cert import errors
        }
      }
      return {
        ...res,
        peers: subs.peerTrust.listTrustedPeers(),
        workspace: subs.peerTrust.getWorkspaceState(),
      }
    }
    return res
  }

  async networkDiagnose({ signalingUrl = '', customRelays = [] } = {}) {
    const subs = await this.ensureSubsystems()
    const [lanRes, tsRes, stunRes, sigProbe] = await Promise.all([
      subs.lanDiscovery.discoverLanSignalingServers({ timeoutMs: 1200 }).catch(() => ({ ok: false, servers: [] })),
      subs.tailscaleService.getTailscaleStatus({ polarisPort: 9446, probePolaris: true, timeoutMs: 1200 }).catch(() => ({
        error: 'Tailscale status failed',
        installed: false,
        running: false,
        peers: [],
      })),
      subs.nodeProber.probeStunServers(undefined, 1400).catch(() => ({ ok: false, servers: [] })),
      (async () => {
        const cleanUrl = String(signalingUrl || '').trim()
        if (!cleanUrl) return { ok: false, rttMs: 0, error: 'not_configured' }
        return subs.nodeProber.probeSingleNode({ id: 'active', name: 'Active Signaling', kind: 'cloud', url: cleanUrl }).catch(() => ({
          ok: false,
          rttMs: 0,
          error: 'probe_failed',
        }))
      })(),
    ])
    const remoteLanPeers = (lanRes?.servers || []).filter((s) => !s.isLocalHost)
    const tsProbeFailed = Boolean(tsRes?.error)
    const tsOnlinePeers = (tsRes?.peers || []).filter((p) => p.online)
    const stunOk = (stunRes?.servers || []).filter((s) => s.ok)
    const customTurnCount = Array.isArray(customRelays) ? customRelays.filter((r) => r && r.enabled !== false).length : 0

    return {
      ok: true,
      ts: Date.now(),
      hops: {
        lan: {
          ok: remoteLanPeers.length > 0,
          count: remoteLanPeers.length,
          bestRttMs: remoteLanPeers[0]?.rttMs || null,
          summary:
            remoteLanPeers.length > 0
              ? `发现 ${remoteLanPeers.length} 台同局域网 Polaris 设备（最快 ${remoteLanPeers[0]?.rttMs ?? 1} ms）`
              : '同网段暂未发现其它在线 Polaris 设备',
        },
        tailscale: {
          probeFailed: tsProbeFailed,
          installed: Boolean(tsRes?.installed),
          running: Boolean(tsRes?.running),
          onlinePeers: tsOnlinePeers.length,
          polarisPeers: tsOnlinePeers.filter((p) => p.polarisReachable).length,
          summary: tsProbeFailed
            ? 'Tailscale 状态检测失败，请重新诊断'
            : tsRes?.running
              ? `Tailnet 已连接（${tsOnlinePeers.length} 台在线 / ${tsOnlinePeers.filter((p) => p.polarisReachable).length} 台 Polaris 可达）`
              : tsRes?.installed
                ? 'Tailscale 已安装但未连接'
                : '未安装 Tailscale（不影响局域网/云端连接）',
        },
        stun: {
          ok: stunOk.length > 0,
          okCount: stunOk.length,
          bestRttMs: stunOk[0]?.rttMs || null,
          summary:
            stunOk.length > 0
              ? `${stunOk.length} 路 P2P STUN 探测畅通（最优 ${stunOk[0]?.name} ${stunOk[0]?.rttMs} ms）`
              : 'UDP STUN 探测全部超时，公网环境可能存在严格 NAT',
        },
        signaling: {
          ok: Boolean(sigProbe?.ok),
          rttMs: sigProbe?.rttMs || null,
          customTurnCount,
          summary: sigProbe?.ok
            ? `信令通道握手正常 (${sigProbe.rttMs} ms)${customTurnCount ? ` · 已挂接 ${customTurnCount} 路 TURN 兜底` : ''}`
            : `信令通道不可达 (${sigProbe?.error || '未连接'})`,
        },
      },
    }
  }

  /**
   * A sleeping display captures as black, and with still-frame skipping the engine then sends almost nothing, so the
   * controller waits for a first frame that never shows the desktop. Before a capture starts, declare user activity
   * (macOS caffeinate -u), which turns the display on the way local input would; a locked Mac shows its lock screen.
   * Once it is on, the changed picture produces frames by itself, so this does not wait.
   */
  wakeDisplayForCapture() {
    if (process.platform !== 'darwin') return
    try {
      const p = spawn('/usr/bin/caffeinate', ['-u', '-t', '5'], { detached: true, stdio: 'ignore' })
      p.on('error', () => {})
      p.unref()
    } catch {
      // best effort
    }
  }

  getMediaEnginePath() {
    if (process.platform === 'win32') {
      return path.join(this.appRoot, 'native', 'bin', 'easyremote-win-engine.exe')
    }
    return path.join(this.appRoot, 'native', 'bin', 'easyremote-media-engine')
  }

  /** Spawns the media engine binary (a seam for tests). */
  spawnMediaEngine(bin, args, options) {
    return spawn(bin, args, options)
  }

  captureScreenshotNative({ displayId = 0, maxEdge = 720, quality = 68 } = {}) {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return Promise.resolve({ ok: false, error: 'unsupported_platform' })
    }
    const bin = this.getMediaEnginePath()
    if (!fs.existsSync(bin)) {
      return Promise.resolve({ ok: false, error: 'media_engine_binary_missing' })
    }
    return new Promise((resolve) => {
      const args = [
        '--screenshot',
        '--display-id', String(displayId || 0),
        '--width', String(Math.max(240, Math.min(1920, Number(maxEdge) || 720))),
        '--quality', String(Math.max(0.35, Math.min(0.92, (Number(quality) || 68) / 100))),
      ]
      const proc = this.spawnMediaEngine(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] })
      this.ephemeralProcs.add(proc)
      const chunks = []
      let settled = false
      let killTimer = null
      // The child stays in ephemeralProcs until it has really gone, so dispose() can still reach it.
      const releaseProc = () => {
        if (killTimer) clearTimeout(killTimer)
        killTimer = null
        this.ephemeralProcs.delete(proc)
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        // The timeout ends the caller's wait only. The child gets SIGTERM, then SIGKILL if it is still there.
        try { proc.kill('SIGTERM') } catch {}
        killTimer = setTimeout(() => {
          killTimer = null
          try {
            if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
          } catch {}
        }, SCREENSHOT_KILL_GRACE_MS)
        killTimer.unref?.()
        resolve({ ok: false, error: 'native_screenshot_timeout' })
      }, this.screenshotTimeoutMs)
      proc.on('close', releaseProc)
      proc.stdout.on('data', (c) => chunks.push(c))
      proc.on('error', (err) => {
        releaseProc()
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: err?.message || String(err) })
      })
      proc.on('exit', (code) => {
        releaseProc()
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code !== 0) {
          resolve({ ok: false, error: `native_screenshot_exit_${code}` })
          return
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim())
          resolve(parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'invalid_json' })
        } catch {
          resolve({ ok: false, error: 'invalid_native_screenshot_json' })
        }
      })
    })
  }

  async startNativeMediaStream({
    streamId = `media_${Date.now()}`,
    displayId = 0,
    width = 1920,
    height = 1080,
    fps = 60,
    bitrate = 8000000,
    codec = 'h264',
    colorMode = 'normal',
    hdr = false,
    captureAudio = true,
    audioOnly = false,
    showsCursor = false,
    quality = 0.72,
    directWsUrl = '',
    directToken = '',
    // P7: this device's own LAN hub: attach the host stream in-process (no loopback socket, no hostKey).
    lanHostStream = false,
    directMediaWsUrl = '',
    e2eSessionId = '',
    e2eTunnelId = '',
    // Who asked: 'renderer' for a start that came over IPC (set by the IPC handler, never by the renderer itself),
    // 'main' for the main process's own streams (TV control).
    owner = 'main',
  } = {}) {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return { ok: false, error: 'native_media_engine_unsupported_platform' }
    }
    const bin = this.getMediaEnginePath()
    if (!fs.existsSync(bin)) {
      return { ok: false, error: 'media_engine_binary_missing' }
    }

    const gen = (this.mediaStreamGen.get(streamId) || 0) + 1
    this.mediaStreamGen.set(streamId, gen)
    // Until the engine is spawned this start exists only as a generation number: recorded here, with its owner, so
    // stopRendererMediaStreams() can cancel it while it waits for the sibling stream below to stop.
    const pendingStart = { gen, owner: owner === 'renderer' ? 'renderer' : 'main' }
    this.pendingMediaStarts.set(streamId, pendingStart)
    const clearPendingStart = () => {
      if (this.pendingMediaStarts.get(streamId) === pendingStart) this.pendingMediaStarts.delete(streamId)
    }
    if (!audioOnly) this.wakeDisplayForCapture()

    const siblingStops = [this.stopNativeMediaStream(streamId, { bumpGen: false })]
    if (streamId === 'main-remote') {
      siblingStops.push(this.stopNativeMediaStream('main-audio'))
    } else if (streamId === 'main-audio') {
      siblingStops.push(this.stopNativeMediaStream('main-remote'))
    }
    await Promise.allSettled(siblingStops)

    // Checked again right before the spawn (nothing awaits between here and it): a stop, a newer start, or the
    // owning renderer going away while we waited has moved the generation on.
    clearPendingStart()
    if (this.mediaStreamGen.get(streamId) !== gen) {
      return { ok: false, error: 'superseded_before_spawn' }
    }

    const args = [
      '--display-id', String(displayId || 0),
      '--width', String(width),
      '--height', String(height),
      '--fps', String(fps),
      '--bitrate', String(bitrate),
      '--codec', String(codec),
      '--color-mode', String(colorMode === 'trueColor' || colorMode === 'truecolor' ? 'truecolor' : 'normal'),
      '--hdr', hdr ? '1' : '0',
      '--audio', captureAudio ? '1' : '0',
      '--audio-only', audioOnly ? '1' : '0',
      '--shows-cursor', showsCursor ? '1' : '0',
      '--quality', String(quality),
    ]

    const proc = this.spawnMediaEngine(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    this.mediaEngineProcs.add(proc)
    const releaseEngineProc = () => this.mediaEngineProcs.delete(proc)
    proc.once('exit', releaseEngineProc)
    proc.once('close', releaseEngineProc)
    proc.once('error', releaseEngineProc)
    const magic = Buffer.from([0x45, 0x52])
    let pending = Buffer.alloc(0)
    let scratch = Buffer.alloc(0)
    const entry = {
      proc,
      streamId,
      owner: pendingStart.owner,
      displayId,
      codec,
      stoppedByUser: false,
      emittedError: false,
      stderrTail: '',
      directWs: null,
      directToken: String(directToken || ''),
      directMediaWs: null,
      needKeyframeAfterDrop: false,
      keyframeRequestedAfterDrop: false,
      framesSent: 0,
    }
    this.mediaStreams.set(streamId, entry)

    const requestKeyframeAfterDrain = () => {
      if (entry.needKeyframeAfterDrop && !entry.keyframeRequestedAfterDrop &&
          entry.directMediaWs?.bufferedAmount < 32 * 1024 &&
          this.mediaStreams.get(streamId) === entry) {
        entry.keyframeRequestedAfterDrop = true
        this.requestNativeKeyframe(streamId)
      }
    }

    // Y1 L3 (networking.md D7): on a bound session every frame on the WS tunnel is an AES-GCM record keyed from the
    // session key, so the relay forwards bytes it cannot read or alter. A request for it that cannot be honoured
    // fails rather than falling back to plaintext.
    if (directMediaWsUrl && e2eTunnelId) {
      const subs = await this.ensureSubsystems()
      const K = subs.e2eSessions.sessionKey('host', e2eSessionId)
      if (!K) {
        this.securityAudit('tunnel_unbound', { role: 'host', sessionId: e2eSessionId, tunnelId: e2eTunnelId })
        directMediaWsUrl = ''
      } else {
        entry.tunnelSealer = subs.tunnelCrypto.createTunnelCipher(K, String(e2eTunnelId), 'host').sealer
      }
    }

    if (directMediaWsUrl) {
      try {
        const mws = openAuthWebSocket(directMediaWsUrl, { perMessageDeflate: false })
        mws.binaryType = 'nodebuffer'
        entry.directMediaWs = mws
        mws.on('open', () => {
          mws._socket?.setNoDelay?.(true)
          mws._socket?.on('drain', requestKeyframeAfterDrain)
          this.requestNativeKeyframe(streamId)
        })
        mws.on('error', (err) => {
          console.warn(`[MediaEngine ${streamId} directMediaWs error]`, err?.message || err)
        })
        mws.on('close', () => {
          if (entry.directMediaWs === mws) {
            entry.directMediaWs = null
            if (this.mediaStreams.get(streamId) === entry) this.requestNativeKeyframe(streamId)
          }
        })
      } catch (err) {
        console.warn(`[MediaEngine ${streamId} directMediaWs init failed]`, err?.message || err)
      }
    }

    if (directWsUrl || (lanHostStream && directToken)) {
      try {
        // lanHostStream: true / 'second-screen' = this device's second-screen hub; 'tv-remote' = its TV remote hub.
        const dws =
          lanHostStream === 'tv-remote'
            ? this.localLanHostRef?.attachTvRemoteHostStream(String(directToken))
            : lanHostStream
              ? this.localLanHostRef?.attachLocalSecondScreenHostStream(String(directToken))
              : openAuthWebSocket(directWsUrl)
        if (!dws) throw new Error('session not found on the LAN hub')
        dws.binaryType = 'nodebuffer'
        entry.directWs = dws
        this.secondScreenSockets.set(streamId, entry)
        dws.on('open', () => {
          dws._socket?.setNoDelay?.(true)
        })
        dws.on('message', (raw) => this.hostStreamControlMessage(streamId, raw))
        dws.on('error', (err) => {
          console.warn(`[MediaEngine ${streamId} directWs error]`, err?.message || err)
        })
        dws.on('close', () => {
          if (this.secondScreenSockets.get(streamId) === entry) {
            this.secondScreenSockets.delete(streamId)
          }
        })
      } catch (err) {
        console.warn(`[MediaEngine ${streamId} directWs init failed]`, err?.message || err)
      }
    }

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      if (!text) return
      entry.stderrTail = (entry.stderrTail + text).slice(-512)
      console.warn(`[MediaEngine ${streamId} stderr]`, text.trim())
    })

    proc.stdout.on('data', (chunk) => {
      if (this.mediaStreams.get(streamId) !== entry) return
      let buf = chunk
      if (pending.length) {
        const size = pending.length + chunk.length
        if (size > scratch.length) scratch = Buffer.allocUnsafe(Math.max(size, 2 * scratch.length))
        if (pending.buffer !== scratch.buffer || pending.byteOffset !== scratch.byteOffset) {
          pending.copy(scratch)
        }
        chunk.copy(scratch, pending.length)
        buf = scratch.subarray(0, size)
      }
      while (buf.length >= 12) {
        if (buf[0] !== 0x45 || buf[1] !== 0x52) {
          const nextMagic = buf.indexOf(magic, 1)
          if (nextMagic === -1) {
            buf = buf.subarray(buf.length - Number(buf[buf.length - 1] === magic[0]))
            break
          }
          buf = buf.subarray(nextMagic)
          if (buf.length < 12) break
        }
        const packetType = buf[2]
        const codecId = buf[3]
        const timestampMs = buf.readUInt32BE(4)
        const payloadLen = buf.readUInt32BE(8)
        if (buf.length < 12 + payloadLen) break
        const payload = buf.subarray(12, 12 + payloadLen)
        buf = buf.subarray(12 + payloadLen)

        if (packetType === 5) {
          try {
            const status = JSON.parse(payload.toString('utf8'))
            if (status && status.ok === false) {
              entry.emittedError = true
              console.warn(`[MediaEngine ${streamId} status error]`, status.error || status)
            }
            this.onMediaPacket({ streamId, packetType, codecId, timestampMs, status })
          } catch {
            // ignore malformed status json
          }
        } else if (entry.directMediaWs && entry.directMediaWs.readyState === WebSocket.OPEN) {
          // Direct /api/v1/tunnel-ws binary media tunnel: zero Base64, keyframe-preserving backpressure
          const bufAmt = entry.directMediaWs.bufferedAmount
          requestKeyframeAfterDrain()
          if (packetType === 2 && (bufAmt > 128 * 1024 || entry.needKeyframeAfterDrop)) {
            entry.needKeyframeAfterDrop = true
          } else {
            if (packetType === 1) {
              entry.needKeyframeAfterDrop = false
              entry.keyframeRequestedAfterDrop = false
            }
            const hdr = Buffer.allocUnsafe(6)
            hdr[0] = packetType
            hdr[1] = codecId
            hdr.writeUInt32BE(timestampMs >>> 0, 2)
            const frame = Buffer.concat([hdr, payload])
            entry.directMediaWs.send(
              entry.tunnelSealer ? entry.tunnelSealer.seal(1, frame) : frame,
              { binary: true },
              requestKeyframeAfterDrain
            )
            entry.framesSent += 1
          }
        } else if (entry.directWs && entry.directWs.readyState === WebSocket.OPEN) {
          // Direct binary WS path bypasses Base64 & Electron Renderer IPC; preserve H.264/HEVC GOP integrity
          const bufAmt = entry.directWs.bufferedAmount
          const requestDirectKeyframeAfterDrain = () => {
            if (
              entry.directNeedKeyframeAfterDrop &&
              !entry.directKeyframeRequestedAfterDrop &&
              entry.directWs?.readyState === WebSocket.OPEN &&
              entry.directWs.bufferedAmount < 256 * 1024 &&
              this.mediaStreams.get(streamId) === entry
            ) {
              entry.directKeyframeRequestedAfterDrop = true
              this.requestNativeKeyframe(streamId)
            }
          }
          requestDirectKeyframeAfterDrain()
          const isVideo = packetType === 1 || packetType === 2
          let shouldSend = false
          if (isVideo) {
            if (packetType === 2 && (bufAmt > 2 * 1024 * 1024 || entry.directNeedKeyframeAfterDrop)) {
              entry.directNeedKeyframeAfterDrop = true
              requestDirectKeyframeAfterDrain()
            } else if (packetType === 1 && bufAmt > 4 * 1024 * 1024) {
              entry.directNeedKeyframeAfterDrop = true
              requestDirectKeyframeAfterDrain()
            } else {
              if (packetType === 1) {
                entry.directNeedKeyframeAfterDrop = false
                entry.directKeyframeRequestedAfterDrop = false
              }
              shouldSend = true
            }
          } else {
            shouldSend = bufAmt <= 512 * 1024
          }
          if (shouldSend) {
            const hdr = Buffer.allocUnsafe(6)
            hdr[0] = packetType
            hdr[1] = codecId
            hdr.writeUInt32BE(timestampMs >>> 0, 2)
            entry.directWs.send(Buffer.concat([hdr, payload]), { binary: true }, requestDirectKeyframeAfterDrain)
            entry.framesSent += 1
          }
          if (entry.framesSent === 1 || entry.framesSent % 20 === 0) {
            this.onMediaPacket({
              streamId,
              packetType: 6,
              codecId,
              timestampMs,
              framesSent: entry.framesSent,
            })
          }
        } else {
          this.onMediaPacket({
            streamId,
            packetType,
            codecId,
            timestampMs,
            ...(streamId.startsWith('ss_')
              ? { base64: payload.toString('base64') }
              : { bytes: Uint8Array.from(payload) }),
          })
        }
      }
      pending = buf
    })

    proc.on('exit', (code, signal) => {
      if (entry.directWs) {
        try { entry.directWs.close() } catch {}
        entry.directWs = null
      }
      if (entry.directMediaWs) {
        try { entry.directMediaWs.close() } catch {}
        entry.directMediaWs = null
      }
      if (this.secondScreenSockets.get(streamId) === entry) this.secondScreenSockets.delete(streamId)
      if (this.mediaStreams.get(streamId) === entry) this.mediaStreams.delete(streamId)
      if (!entry.stoppedByUser && this.tvControl?.streamId === streamId) {
        void this.tvControlEnd(this.tvControl.sid, 'stream-ended').catch(() => {})
      }
      if (!entry.stoppedByUser && !entry.emittedError) {
        this.onMediaPacket({
          streamId,
          packetType: 5,
          codecId: 0,
          timestampMs: 0,
          status: {
            ok: false,
            event: 'process_exit',
            code,
            signal,
            error: entry.stderrTail.trim() || `media_engine_exited_${code ?? signal ?? 'unknown'}`,
          },
        })
      }
    })

    return { ok: true, streamId, displayId, codec, fps, width, height, ...(entry.tunnelSealer ? { e2e: 1 } : {}) }
  }

  requestNativeKeyframe(streamId) {
    const entry = this.mediaStreams.get(streamId)
    if (entry?.proc && !entry.proc.killed) {
      entry.proc.stdin.write(JSON.stringify({ cmd: 'keyframe' }) + '\n')
      return { ok: true }
    }
    return { ok: false }
  }

  reconfigureNativeMediaStream(streamId, { bitrate, fps, width, height, displayId, showsCursor } = {}) {
    const entry = this.mediaStreams.get(streamId)
    if (entry?.proc && !entry.proc.killed) {
      if (displayId) entry.displayId = displayId
      const payload = { cmd: 'reconfigure', bitrate, fps, width, height }
      if (typeof showsCursor === 'boolean') payload.showsCursor = showsCursor
      entry.proc.stdin.write(JSON.stringify(payload) + '\n')
      return { ok: true }
    }
    return { ok: false, error: 'stream_not_active' }
  }

  async launchApp(appName) {
    const clean = String(appName || '').trim()
    if (!clean) return { ok: false, error: 'empty_app_name' }
    if (process.platform !== 'win32') return this.spawnApp(clean)
    // Windows' foreground lock keeps a window opened by a background process behind the current one, so the
    // remote user would not see what they launched. Note the app windows before, find the one that appears
    // after, and have the input helper (which can take the foreground) bring it to the front.
    const before = await this.sendHelperCommand({ type: 'list_app_windows' })
    const launched = await this.spawnApp(clean)
    if (!launched.ok || !before?.ok || !Array.isArray(before.windows)) return launched
    const known = new Set(before.windows.map(String))
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200))
      const now = await this.sendHelperCommand({ type: 'list_app_windows' })
      const fresh = Array.isArray(now?.windows) ? now.windows.map(String).find((h) => !known.has(h)) : null
      if (fresh) {
        const act = await this.sendHelperCommand({ type: 'activate_window', hwnd: fresh })
        return { ...launched, activated: Boolean(act?.ok), window: fresh }
      }
    }
    // No new window: the app reused one it already had (a browser tab, a single-instance app) or has none.
    return { ...launched, activated: false }
  }

  spawnApp(clean) {
    return new Promise((resolve) => {
      let proc
      if (process.platform === 'darwin') {
        proc = spawn('open', ['-a', clean], { detached: true, stdio: 'ignore' })
      } else if (process.platform === 'win32') {
        proc = spawn('cmd.exe', ['/c', 'start', '', clean], { detached: true, stdio: 'ignore' })
      } else {
        proc = spawn('xdg-open', [clean], { detached: true, stdio: 'ignore' })
      }
      proc.on('error', (err) => resolve({ ok: false, error: err?.message || String(err) }))
      proc.unref()
      setTimeout(() => resolve({ ok: true, appName: clean }), 150)
    })
  }

  powerAction(action) {
    const act = action === 'shutdown' ? 'shutdown' : 'restart'
    return new Promise((resolve) => {
      let cmd, args
      if (process.platform === 'darwin') {
        cmd = 'osascript'
        args = ['-e', `tell application "System Events" to ${act === 'shutdown' ? 'shut down' : 'restart'}`]
      } else if (process.platform === 'win32') {
        cmd = 'shutdown'
        args = [act === 'shutdown' ? '/s' : '/r', '/t', '2']
      } else {
        cmd = 'systemctl'
        args = [act === 'shutdown' ? 'poweroff' : 'reboot']
      }
      const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      proc.stderr?.on('data', (d) => { stderr += d.toString() })
      proc.on('exit', (code) => {
        if (code === 0) resolve({ ok: true, action: act })
        else resolve({ ok: false, action: act, error: stderr.trim() || `exit_${code}` })
      })
      proc.on('error', (err) => resolve({ ok: false, error: err?.message || String(err) }))
    })
  }

  async stopNativeMediaStream(streamId, { waitMs = 450, bumpGen = true } = {}) {
    if (!streamId) return { ok: true }
    if (bumpGen) {
      this.mediaStreamGen.set(streamId, (this.mediaStreamGen.get(streamId) || 0) + 1)
    }

    const pendingStop = this.stoppingMediaPromises.get(streamId)
    const entry = this.mediaStreams.get(streamId)
    if (!entry) {
      if (pendingStop) {
        await pendingStop.catch(() => {})
      }
      return { ok: true }
    }

    entry.stoppedByUser = true
    if (entry.directWs) {
      try { entry.directWs.close() } catch {}
      entry.directWs = null
    }
    if (entry.directMediaWs) {
      try { entry.directMediaWs.close() } catch {}
      entry.directMediaWs = null
    }
    this.secondScreenSockets.delete(streamId)
    this.mediaStreams.delete(streamId)

    try {
      entry.proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n')
    } catch {
      // ignore broken pipe
    }

    const stopPromise = new Promise((resolve) => {
      let settled = false
      let termTimer = null
      let killTimer = null
      let capTimer = null

      const finish = () => {
        if (settled) return
        settled = true
        if (termTimer) clearTimeout(termTimer)
        if (killTimer) clearTimeout(killTimer)
        if (capTimer) clearTimeout(capTimer)
        resolve()
      }

      if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) {
        finish()
        return
      }

      entry.proc.once('exit', finish)
      entry.proc.once('close', finish)

      termTimer = setTimeout(() => {
        try {
          if (entry.proc.exitCode === null && !entry.proc.killed) {
            entry.proc.kill('SIGTERM')
          }
        } catch {}
      }, 150)

      killTimer = setTimeout(() => {
        try {
          if (entry.proc.exitCode === null) {
            entry.proc.kill('SIGKILL')
          }
        } catch {}
      }, 350)

      capTimer = setTimeout(finish, Math.max(200, Number(waitMs) || 450))
    }).finally(() => {
      if (this.stoppingMediaPromises.get(streamId) === stopPromise) {
        this.stoppingMediaPromises.delete(streamId)
      }
    })

    this.stoppingMediaPromises.set(streamId, stopPromise)
    await stopPromise
    return { ok: true }
  }

  async recordingStart({ fileName, baseDir } = {}) {
    const rawBase = String(baseDir || '').trim() || '~/Downloads/EasyRemote'
    const expandedBase =
      rawBase === '~'
        ? os.homedir()
        : rawBase.startsWith('~/')
          ? path.join(os.homedir(), rawBase.slice(2))
          : path.isAbsolute(rawBase)
            ? path.normalize(rawBase)
            : path.join(os.homedir(), rawBase)
    const recDir = path.join(expandedBase, 'Recordings')
    await fs.promises.mkdir(recDir, { recursive: true })
    const rawName = path.basename(String(fileName || `EasyRemote_Rec_${Date.now()}.webm`))
    const safeName = rawName.endsWith('.webm') ? rawName : `${rawName}.webm`
    const destPath = path.join(recDir, safeName)
    const recordingId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const stream = fs.createWriteStream(destPath)
    this.recordingStreams.set(recordingId, {
      recordingId,
      path: destPath,
      stream,
      bytesWritten: 0,
    })
    return { ok: true, recordingId, path: destPath }
  }

  async recordingAppend({ recordingId, base64 }) {
    const entry = this.recordingStreams.get(recordingId)
    if (!entry) return { ok: false, error: 'recording_not_found' }
    const buf = Buffer.from(String(base64 || ''), 'base64')
    if (buf.length === 0) return { ok: true, bytesWritten: entry.bytesWritten }
    entry.bytesWritten += buf.length
    const canContinue = entry.stream.write(buf)
    if (!canContinue) {
      await new Promise((resolve) => entry.stream.once('drain', resolve))
    }
    return { ok: true, bytesWritten: entry.bytesWritten }
  }

  async recordingFinish({ recordingId }) {
    const entry = this.recordingStreams.get(recordingId)
    if (!entry) return { ok: false, error: 'recording_not_found' }
    this.recordingStreams.delete(recordingId)
    await new Promise((resolve) => entry.stream.end(resolve))
    return { ok: true, path: entry.path, sizeBytes: entry.bytesWritten }
  }

  /**
   * Releases a virtual display directly through the native addon / input helper.
   * Used during main-process shutdown (where the renderer is already gone and
   * deferred IPC removal must not delay teardown).
   */
  async removeVirtualDisplay(displayId) {
    const cmd = { type: 'remove_virtual_display' }
    if (displayId !== undefined && displayId !== null && Number(displayId) > 0) {
      cmd.displayId = Number(displayId)
    }
    return this.sendHelperCommand(cmd)
  }

  /**
   * Stops every native media stream owned by the renderer (remote control, audio, second screen), including a
   * start that has not spawned its engine yet, while preserving the main process's TV control stream.
   */
  async stopRendererMediaStreams({ waitMs = 450 } = {}) {
    const tvStreamId = this.tvControl?.streamId || null
    const stopIds = new Set([
      ...this.mediaStreams.keys(),
      ...this.stoppingMediaPromises.keys(),
    ])
    // stopNativeMediaStream() moves the stream's generation on even when no engine runs yet, which is what makes a
    // pending start give up before it spawns.
    for (const [id, pending] of this.pendingMediaStarts) {
      if (pending.owner === 'renderer') stopIds.add(id)
    }
    for (const [id, entry] of this.mediaStreams) {
      if (entry?.owner === 'main') stopIds.delete(id)
    }
    if (tvStreamId) stopIds.delete(tvStreamId)
    if (stopIds.size === 0) return { ok: true, stopped: [] }
    const ids = Array.from(stopIds)
    await Promise.allSettled(ids.map((id) => this.stopNativeMediaStream(id, { waitMs })))
    return { ok: true, stopped: ids }
  }

  async _stopHelperProc(waitMs = 400) {
    const proc = this.helperProc
    this.helperProc = null
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
    await new Promise((resolve) => {
      let done = false
      let killTimer = null
      const finish = () => {
        if (done) return
        done = true
        if (killTimer) clearTimeout(killTimer)
        resolve()
      }
      proc.once('exit', finish)
      try {
        proc.stdin?.end?.()
      } catch {
        // ignore
      }
      try {
        if (!proc.killed) proc.kill('SIGTERM')
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish()
      }, Math.max(0, waitMs))
      killTimer.unref?.()
    })
  }

  /** SIGKILL for every child only this process uses, whatever state its orderly stop is in. Synchronous. */
  _killOwnedChildrenNow() {
    const procs = [
      ...Array.from(this.ephemeralProcs),
      ...Array.from(this.mediaEngineProcs),
      this.helperProc,
    ]
    this.ephemeralProcs.clear()
    for (const proc of procs) {
      try {
        if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
  }

  /**
   * Shuts the agent down within `timeoutMs`, one deadline for everything.
   *
   * The children only this process uses (media engines, screenshot helpers, the input helper) are reclaimed first
   * and are not kept waiting by Chrome or the NAS mounts: those slower cleanups run alongside, and all of them
   * are cut off at the same deadline. Whatever is left then gets SIGKILL before this returns.
   */
  async dispose({ timeoutMs = DISPOSE_TIMEOUT_MS } = {}) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    const remaining = (reserveMs = 0) => Math.max(0, deadline - Date.now() - reserveMs)
    const within = (promise, reserveMs = 0) => {
      let timer = null
      return Promise.race([
        Promise.resolve(promise).catch(() => null),
        new Promise((resolve) => {
          timer = setTimeout(resolve, remaining(reserveMs))
        }),
      ]).finally(() => clearTimeout(timer))
    }

    const reclaimChildren = (async () => {
      // TV control and the streams go first: ending them uses the input helper (display removal, input release on
      // platforms without the in-process addon). The helper's own TERM/KILL keeps a reserved share of the deadline.
      await within((async () => {
        if (this.tvControl) {
          await this.tvControlEnd(this.tvControl.sid, 'app-quit', { lock: false }).catch(() => {})
        }
        const stopIds = new Set([
          ...this.mediaStreams.keys(),
          ...this.stoppingMediaPromises.keys(),
          ...this.pendingMediaStarts.keys(),
        ])
        await Promise.allSettled(Array.from(stopIds).map((id) => this.stopNativeMediaStream(id)))
      })(), HELPER_STOP_RESERVE_MS)
      for (const proc of Array.from(this.ephemeralProcs)) {
        try {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
      await this._stopHelperProc(Math.min(400, remaining()))
    })()

    for (const entry of this.recordingStreams.values()) {
      try {
        entry.stream.end()
      } catch {
        // ignore
      }
    }
    this.recordingStreams.clear()
    for (const id of this.localServers.keys()) this.stopLocalPortListener(id)
    for (const sock of this.remoteSockets.values()) sock.destroy()
    this.remoteSockets.clear()

    const disposeSubsystems = (async () => {
      if (!this.subsystemsPromise) return
      const subs = await this.subsystemsPromise.catch(() => null)
      if (!subs) return
      for (const stop of [
        () => subs.tmux?.dispose(),
        () => subs.pluginManager?.dispose(),
        () => subs.localLanHost?.dispose(),
      ]) {
        try {
          stop()
        } catch {
          // ignore
        }
      }
      await Promise.allSettled([
        Promise.resolve().then(() => subs.chrome?.dispose?.()),
        Promise.resolve().then(() => subs.nasMounts?.unmountAll?.()),
      ])
    })()

    await within(Promise.allSettled([reclaimChildren, disposeSubsystems]))
    this._killOwnedChildrenNow()
  }
}

module.exports = { HostAgent }
