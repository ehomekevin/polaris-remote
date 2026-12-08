import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { BUILTIN_PLUGIN_CATALOG, DEFAULT_PLUGIN_REGISTRY_URL } from '../../shared/pluginCatalog.mjs'
import {
  buildPluginScaffoldFiles,
  normalizePluginConfig,
  validatePluginManifest,
} from '../../shared/pluginProtocol.mjs'

const execFileAsync = promisify(execFile)

function resolveEasyRemoteHome() {
  return process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote')
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function copyDirRecursive(srcDir, destDir) {
  ensureDir(destDir)
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath)
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath)
    }
  }
}

function findManifestDir(rootDir, depth = 0) {
  if (depth > 3) return null
  const direct = path.join(rootDir, 'polaris-plugin.json')
  if (fs.existsSync(direct)) return rootDir
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const found = findManifestDir(path.join(rootDir, entry.name), depth + 1)
    if (found) return found
  }
  return null
}

function parseGithubRepoSpec(rawInput) {
  const clean = String(rawInput || '').trim()
  if (!clean) return null
  // Supports "owner/repo", "owner/repo@branch", "https://github.com/owner/repo", "https://github.com/owner/repo/tree/branch"
  const urlMatch = clean.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)(?:\/tree\/([^/\s#?]+))?/i)
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2].replace(/\.git$/i, ''),
      branch: urlMatch[3] || 'main',
    }
  }
  const shortMatch = clean.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.-]+))?$/)
  if (shortMatch) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2].replace(/\.git$/i, ''),
      branch: shortMatch[3] || 'main',
    }
  }
  return null
}

class StdioPluginClient {
  constructor({ manifest, pluginDir, env, onNotification, onLog, onExit }) {
    this.manifest = manifest
    this.pluginDir = pluginDir
    this.env = env
    this.onNotification = onNotification || (() => {})
    this.onLog = onLog || (() => {})
    this.onExit = onExit || (() => {})
    this.proc = null
    this.stdoutBuf = ''
    this.nextId = 1
    this.pending = new Map()
    this.disposed = false
  }

  resolveSpawnSpec() {
    const entryAbs = path.resolve(this.pluginDir, this.manifest.entry)
    const rel = path.relative(this.pluginDir, entryAbs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Invalid plugin entry path outside plugin dir: ${this.manifest.entry}`)
    }
    if (!fs.existsSync(entryAbs)) {
      throw new Error(`Plugin entry not found: ${entryAbs}`)
    }
    const runtime = this.manifest.runtime || 'node'
    if (runtime === 'node') {
      return {
        cmd: process.execPath,
        args: [entryAbs],
        env: { ...this.env, ELECTRON_RUN_AS_NODE: '1' },
      }
    }
    if (runtime === 'python3') {
      return {
        cmd: process.platform === 'win32' ? 'python' : 'python3',
        args: ['-u', entryAbs],
        env: this.env,
      }
    }
    return { cmd: entryAbs, args: [], env: this.env }
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc
    const spec = this.resolveSpawnSpec()
    const proc = spawn(spec.cmd, spec.args, {
      cwd: this.pluginDir,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc = proc
    this.stdoutBuf = ''

    proc.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk.toString('utf8')
      let nlIdx
      while ((nlIdx = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, nlIdx).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          this.onLog('stdout', line)
          continue
        }
        if (msg && msg.id !== undefined && msg.id !== null) {
          const waiter = this.pending.get(String(msg.id))
          if (waiter) {
            this.pending.delete(String(msg.id))
            clearTimeout(waiter.timer)
            if (msg.error) {
              waiter.reject(new Error(msg.error.message || 'plugin_rpc_error'))
            } else {
              waiter.resolve(msg.result)
            }
          }
        } else if (msg && typeof msg.method === 'string') {
          if (msg.method === 'plugin.log') {
            this.onLog(msg.params?.level || 'info', String(msg.params?.message || ''))
          } else {
            this.onNotification(msg.method, msg.params || {})
          }
        }
      }
    })

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text) {
        for (const l of text.split(/\r?\n/)) {
          if (l.trim()) this.onLog('stderr', l.trim())
        }
      }
    })

    proc.on('error', (err) => {
      this.onLog('error', `spawn error: ${err?.message || err}`)
    })

    proc.on('exit', (code, signal) => {
      if (this.proc === proc) this.proc = null
      for (const [reqId, waiter] of this.pending.entries()) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(`plugin_process_exited (${code ?? signal ?? 'unknown'})`))
        this.pending.delete(reqId)
      }
      this.onExit(code, signal)
    })

    return proc
  }

  request(method, params = {}, timeoutMs = 15000) {
    if (this.disposed) {
      return Promise.reject(new Error('plugin_client_disposed'))
    }
    const proc = this.ensureStarted()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(String(id))) {
          this.pending.delete(String(id))
          reject(new Error(`plugin_rpc_timeout: ${method}`))
        }
      }, timeoutMs)
      this.pending.set(String(id), { resolve, reject, timer })
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(String(id))
        reject(err)
      }
    })
  }

  dispose() {
    this.disposed = true
    for (const [reqId, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('plugin_client_disposed'))
      this.pending.delete(reqId)
    }
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill('SIGTERM')
      } catch {
        // ignore
      }
      const p = this.proc
      setTimeout(() => {
        try {
          if (p.exitCode === null && !p.killed) p.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 600).unref?.()
      this.proc = null
    }
  }
}

export class PluginManager {
  constructor({
    appRoot,
    builtinPluginsDir,
    userPluginsDir,
    stateFile,
    onSessionFrame,
    onSessionTerminal,
    onSessionState,
    onSessionStopped,
    onPluginLog,
  } = {}) {
    this.appRoot = appRoot || process.cwd()
    this.builtinPluginsDir = builtinPluginsDir || path.join(this.appRoot, 'plugins')
    this.dataDir = resolveEasyRemoteHome()
    this.userPluginsDir = userPluginsDir || path.join(this.dataDir, 'plugins')
    this.stateFile = stateFile || path.join(this.dataDir, 'plugins-state.json')
    this.onSessionFrame = onSessionFrame || (() => {})
    this.onSessionTerminal = onSessionTerminal || (() => {})
    this.onSessionState = onSessionState || (() => {})
    this.onSessionStopped = onSessionStopped || (() => {})
    this.onPluginLog = onPluginLog || (() => {})

    this.plugins = new Map()
    this.clients = new Map()
    this.activeSessions = new Map()
    this.logs = new Map()
    this.state = { plugins: {} }

    ensureDir(this.userPluginsDir)
    this.loadPersistedState()
    this.scanAllPlugins()
  }

  loadPersistedState() {
    const raw = readJsonSafe(this.stateFile, { plugins: {} })
    this.state = raw && typeof raw === 'object' && raw.plugins && typeof raw.plugins === 'object' ? raw : { plugins: {} }
  }

  savePersistedState() {
    ensureDir(path.dirname(this.stateFile))
    fs.writeFileSync(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  appendLog(pluginId, level, message) {
    const entry = { ts: Date.now(), level: String(level || 'info'), message: String(message || '') }
    const list = this.logs.get(pluginId) || []
    list.push(entry)
    if (list.length > 200) list.splice(0, list.length - 200)
    this.logs.set(pluginId, list)
    this.onPluginLog({ pluginId, ...entry })
  }

  scanDirectory(dirPath, isBuiltin) {
    if (!dirPath || !fs.existsSync(dirPath)) return
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const pluginDir = path.join(dirPath, entry.name)
      const manifestPath = path.join(pluginDir, 'polaris-plugin.json')
      if (!fs.existsSync(manifestPath)) continue
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        const check = validatePluginManifest(raw)
        if (!check.ok || !check.manifest) {
          this.appendLog(raw?.id || entry.name, 'error', `Manifest invalid: ${check.errors.join('; ')}`)
          continue
        }
        const manifest = check.manifest
        const prevState = this.state.plugins[manifest.id] || {}
        const enabled = prevState.enabled !== undefined ? Boolean(prevState.enabled) : true
        const config = normalizePluginConfig(manifest.configSchema, prevState.config || {})
        const approvedPermissions = Array.isArray(prevState.approvedPermissions)
          ? prevState.approvedPermissions
          : isBuiltin
            ? [...manifest.permissions]
            : [...manifest.permissions]
        this.state.plugins[manifest.id] = {
          enabled,
          config,
          approvedPermissions,
          source: prevState.source || (isBuiltin ? 'builtin' : 'local'),
          installedAt: prevState.installedAt || Date.now(),
        }
        this.plugins.set(manifest.id, {
          manifest,
          pluginDir,
          isBuiltin,
        })
      } catch (err) {
        this.appendLog(entry.name, 'error', `Failed to read manifest: ${err?.message || err}`)
      }
    }
  }

  scanAllPlugins() {
    this.plugins.clear()
    this.scanDirectory(this.builtinPluginsDir, true)
    this.scanDirectory(this.userPluginsDir, false)
    this.savePersistedState()
  }

  buildPluginEnv(pluginDir) {
    const mediaEngineName = process.platform === 'win32' ? 'easyremote-media-engine.exe' : 'easyremote-media-engine'
    return {
      ...process.env,
      POLARIS_APP_ROOT: this.appRoot,
      POLARIS_PLUGIN_DIR: pluginDir,
      POLARIS_DATA_DIR: this.dataDir,
      POLARIS_NODE_MODULES: path.join(this.appRoot, 'node_modules'),
      POLARIS_MEDIA_ENGINE: path.join(this.appRoot, 'native', 'bin', mediaEngineName),
      POLARIS_INPUT_ADDON: path.join(this.appRoot, 'native', 'bin', 'easyremote_input.node'),
    }
  }

  getPluginRecord(pluginId) {
    const cleanId = String(pluginId || '').trim()
    const rec = this.plugins.get(cleanId)
    if (!rec) throw new Error(`Plugin not found: ${cleanId}`)
    return rec
  }

  getPluginView(pluginId) {
    const rec = this.plugins.get(pluginId)
    if (!rec) return null
    const st = this.state.plugins[pluginId] || {}
    const client = this.clients.get(pluginId)
    const activeCount = Array.from(this.activeSessions.values()).filter((s) => s.pluginId === pluginId).length
    return {
      ...rec.manifest,
      isBuiltin: rec.isBuiltin,
      pluginDir: rec.pluginDir,
      enabled: Boolean(st.enabled),
      config: normalizePluginConfig(rec.manifest.configSchema, st.config || {}),
      approvedPermissions: Array.isArray(st.approvedPermissions) ? st.approvedPermissions : [],
      source: st.source || (rec.isBuiltin ? 'builtin' : 'local'),
      installedAt: st.installedAt || 0,
      processRunning: Boolean(client?.proc && client.proc.exitCode === null),
      activeSessionCount: activeCount,
    }
  }

  listPlugins() {
    const list = []
    for (const id of this.plugins.keys()) {
      const vm = this.getPluginView(id)
      if (vm) list.push(vm)
    }
    list.sort((a, b) => {
      if (a.id === 'polaris.app.remote') return -1
      if (b.id === 'polaris.app.remote') return 1
      if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return {
      ok: true,
      userPluginsDir: this.userPluginsDir,
      builtinPluginsDir: this.builtinPluginsDir,
      plugins: list,
    }
  }

  async getMarketplaceCatalog({ registryUrl = DEFAULT_PLUGIN_REGISTRY_URL, offlineOnly = false } = {}) {
    let entries = [...BUILTIN_PLUGIN_CATALOG]
    let remoteFetched = false
    if (!offlineOnly && registryUrl) {
      try {
        const res = await fetch(registryUrl, { signal: AbortSignal.timeout(3500) })
        if (res.ok) {
          const json = await res.json().catch(() => null)
          if (json && Array.isArray(json.plugins) && json.plugins.length > 0) {
            entries = json.plugins
            remoteFetched = true
          }
        }
      } catch {
        // graceful offline fallback to BUILTIN_PLUGIN_CATALOG
      }
    }
    const installedIds = new Set(this.plugins.keys())
    const hydrated = entries.map((item) => {
      const view = installedIds.has(item.id) ? this.getPluginView(item.id) : null
      return {
        ...item,
        installed: Boolean(view),
        enabled: view ? view.enabled : false,
        installedVersion: view ? view.version : null,
      }
    })
    return {
      ok: true,
      registryUrl,
      remoteFetched,
      plugins: hydrated,
    }
  }

  ensureClient(pluginId) {
    const rec = this.getPluginRecord(pluginId)
    const st = this.state.plugins[pluginId] || {}
    if (!st.enabled) {
      throw new Error(`插件「${rec.manifest.name}」当前未启用`)
    }
    if (rec.manifest.driverType !== 'stdio-driver') {
      return null
    }
    let client = this.clients.get(pluginId)
    if (!client) {
      client = new StdioPluginClient({
        manifest: rec.manifest,
        pluginDir: rec.pluginDir,
        env: this.buildPluginEnv(rec.pluginDir),
        onNotification: (method, params) => {
          const sessionId = String(params?.sessionId || '')
          if (method === 'session.frame') {
            this.onSessionFrame({ ...params, pluginId })
          } else if (method === 'session.terminal') {
            this.onSessionTerminal({ ...params, pluginId })
          } else if (method === 'session.state') {
            this.onSessionState({ ...params, pluginId })
          } else if (method === 'session.stopped') {
            if (sessionId) this.activeSessions.delete(sessionId)
            this.onSessionStopped({ ...params, pluginId })
          }
        },
        onLog: (level, message) => this.appendLog(pluginId, level, message),
        onExit: (code, signal) => {
          this.appendLog(pluginId, 'info', `Driver exited (code=${code}, signal=${signal || 'none'})`)
          for (const [sid, meta] of Array.from(this.activeSessions.entries())) {
            if (meta.pluginId === pluginId) {
              this.activeSessions.delete(sid)
              this.onSessionStopped({ pluginId, sessionId: sid, reason: 'driver_exited' })
            }
          }
        },
      })
      this.clients.set(pluginId, client)
    }
    return client
  }

  stopClient(pluginId) {
    const client = this.clients.get(pluginId)
    if (client) {
      client.dispose()
      this.clients.delete(pluginId)
    }
    for (const [sid, meta] of Array.from(this.activeSessions.entries())) {
      if (meta.pluginId === pluginId) {
        this.activeSessions.delete(sid)
        this.onSessionStopped({ pluginId, sessionId: sid, reason: 'plugin_reloaded' })
      }
    }
  }

  setPluginEnabled(pluginId, enabled, approvedPermissions) {
    const rec = this.getPluginRecord(pluginId)
    const prev = this.state.plugins[pluginId] || {}
    this.state.plugins[pluginId] = {
      ...prev,
      enabled: Boolean(enabled),
      approvedPermissions: Array.isArray(approvedPermissions)
        ? approvedPermissions
        : prev.approvedPermissions || [...rec.manifest.permissions],
    }
    this.savePersistedState()
    if (!enabled) {
      this.stopClient(pluginId)
    }
    return { ok: true, plugin: this.getPluginView(pluginId) }
  }

  savePluginConfig(pluginId, configPatch = {}) {
    const rec = this.getPluginRecord(pluginId)
    const prev = this.state.plugins[pluginId] || {}
    const merged = normalizePluginConfig(rec.manifest.configSchema, {
      ...(prev.config || {}),
      ...(configPatch || {}),
    })
    this.state.plugins[pluginId] = {
      ...prev,
      config: merged,
    }
    this.savePersistedState()
    return { ok: true, config: merged, plugin: this.getPluginView(pluginId) }
  }

  async checkPluginHealth(pluginId) {
    const rec = this.getPluginRecord(pluginId)
    const st = this.state.plugins[pluginId] || {}
    if (!st.enabled) {
      return { ok: true, status: 'disabled', summary: '插件已禁用' }
    }
    if (rec.manifest.driverType === 'webview-bridge') {
      const cfg = normalizePluginConfig(rec.manifest.configSchema, st.config || {})
      const endpoints = Array.isArray(cfg.endpoints) ? cfg.endpoints : []
      return {
        ok: true,
        status: 'ready',
        summary: `WebView 桥接就绪（已配置 ${endpoints.length} 路 Web/KVM 画面）`,
      }
    }
    const client = this.ensureClient(pluginId)
    const cfg = normalizePluginConfig(rec.manifest.configSchema, st.config || {})
    return client.request('plugin.health', { config: cfg }, 10000)
  }

  async discoverTargets(pluginId) {
    const rec = this.getPluginRecord(pluginId)
    const st = this.state.plugins[pluginId] || {}
    if (!st.enabled) {
      return { ok: false, targets: [], error: '插件已禁用，请先启用插件' }
    }
    const cfg = normalizePluginConfig(rec.manifest.configSchema, st.config || {})
    if (rec.manifest.driverType === 'webview-bridge') {
      const endpoints = Array.isArray(cfg.endpoints) ? cfg.endpoints : []
      return {
        ok: true,
        targets: endpoints.map((ep, idx) => ({
          id: String(ep.id || `web_${idx}`),
          name: String(ep.name || ep.url || `Web 屏幕 ${idx + 1}`),
          kind: String(ep.kind || rec.manifest.category),
          status: ep.url ? 'online' : 'offline',
          transport: 'webview',
          url: String(ep.url || ''),
          description: String(ep.description || ep.url || ''),
        })),
      }
    }
    const client = this.ensureClient(pluginId)
    return client.request('plugin.discover', { config: cfg }, 20000)
  }

  async launchTarget(pluginId, params = {}) {
    const rec = this.getPluginRecord(pluginId)
    const st = this.state.plugins[pluginId] || {}
    const cfg = normalizePluginConfig(rec.manifest.configSchema, st.config || {})
    if (rec.manifest.driverType === 'webview-bridge') {
      return { ok: true, target: params }
    }
    const client = this.ensureClient(pluginId)
    return client.request('plugin.launch', { ...params, config: cfg }, 20000)
  }

  async startSession(pluginId, params = {}) {
    const rec = this.getPluginRecord(pluginId)
    const st = this.state.plugins[pluginId] || {}
    if (!st.enabled) {
      return { ok: false, error: '插件已禁用，无法启动远控会话' }
    }
    const cfg = normalizePluginConfig(rec.manifest.configSchema, st.config || {})
    const sessionId = String(params.sessionId || `ps_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
    const targetId = String(params.targetId || 'default')

    if (rec.manifest.driverType === 'webview-bridge') {
      const endpoints = Array.isArray(cfg.endpoints) ? cfg.endpoints : []
      const match = endpoints.find((e) => String(e.id || '') === targetId) || endpoints[0]
      const url = String(params.url || match?.url || '').trim()
      if (!url) {
        return { ok: false, error: '请先在插件配置或新增目标中填写有效的 Web / KVM URL 地址' }
      }
      this.activeSessions.set(sessionId, {
        sessionId,
        pluginId,
        targetId,
        streamMode: 'webview',
      })
      return {
        ok: true,
        sessionId,
        pluginId,
        targetId,
        streamMode: 'webview',
        url,
        title: String(params.title || match?.name || rec.manifest.name),
      }
    }

    const client = this.ensureClient(pluginId)
    const res = await client.request(
      'session.start',
      {
        ...params,
        sessionId,
        targetId,
        config: cfg,
      },
      25000
    )
    if (res?.ok !== false) {
      this.activeSessions.set(sessionId, {
        sessionId,
        pluginId,
        targetId,
        streamMode: String(res?.streamMode || rec.manifest.streamMode || 'frames'),
      })
    }
    return {
      ...res,
      ok: res?.ok !== false,
      sessionId,
      pluginId,
      targetId,
      streamMode: String(res?.streamMode || rec.manifest.streamMode || 'frames'),
    }
  }

  async sendSessionInput(sessionId, event = {}) {
    const meta = this.activeSessions.get(String(sessionId || ''))
    if (!meta) return { ok: false, error: 'plugin_session_not_found' }
    if (meta.streamMode === 'webview') return { ok: true }
    const client = this.ensureClient(meta.pluginId)
    return client.request('session.input', { sessionId, targetId: meta.targetId, event }, 5000)
  }

  async runSessionAction(sessionId, actionId, params = {}) {
    const meta = this.activeSessions.get(String(sessionId || ''))
    if (!meta) return { ok: false, error: 'plugin_session_not_found' }
    if (meta.streamMode === 'webview') {
      return { ok: true, streamMode: 'webview', actionId }
    }
    const client = this.ensureClient(meta.pluginId)
    return client.request('session.action', { sessionId, targetId: meta.targetId, actionId, ...params }, 10000)
  }

  async resizeSession(sessionId, width, height) {
    const meta = this.activeSessions.get(String(sessionId || ''))
    if (!meta) return { ok: false, error: 'plugin_session_not_found' }
    if (meta.streamMode === 'webview') return { ok: true }
    const client = this.ensureClient(meta.pluginId)
    return client.request('session.resize', { sessionId, width, height }, 5000)
  }

  async ackSessionFrame(sessionId, frameSeq) {
    const meta = this.activeSessions.get(String(sessionId || ''))
    if (!meta) return { ok: false }
    if (meta.streamMode === 'webview') return { ok: true }
    const client = this.clients.get(meta.pluginId)
    if (!client) return { ok: false }
    return client.request('session.ack', { sessionId, frameSeq }, 3000).catch(() => ({ ok: false }))
  }

  async stopSession(sessionId) {
    const sid = String(sessionId || '')
    const meta = this.activeSessions.get(sid)
    if (!meta) return { ok: true, alreadyStopped: true }
    this.activeSessions.delete(sid)
    if (meta.streamMode === 'webview') {
      this.onSessionStopped({ pluginId: meta.pluginId, sessionId: sid, reason: 'client_stop' })
      return { ok: true }
    }
    const client = this.clients.get(meta.pluginId)
    if (!client) return { ok: true }
    try {
      await client.request('session.stop', { sessionId: sid }, 5000)
    } catch {
      // ignore if driver already gone
    }
    return { ok: true }
  }

  getPluginLogs(pluginId) {
    return {
      ok: true,
      pluginId,
      logs: this.logs.get(String(pluginId || '')) || [],
    }
  }

  reloadPlugin(pluginId) {
    const cleanId = String(pluginId || '').trim()
    this.stopClient(cleanId)
    this.scanAllPlugins()
    return { ok: true, plugin: this.getPluginView(cleanId) }
  }

  scaffoldPlugin(spec = {}) {
    const cleanId = String(spec.id || 'dev.custom.screen').trim().toLowerCase()
    const files = buildPluginScaffoldFiles({ ...spec, id: cleanId })
    const manifestObj = JSON.parse(files['polaris-plugin.json'])
    const check = validatePluginManifest(manifestObj)
    if (!check.ok) {
      return { ok: false, error: check.errors.join('; ') }
    }
    const targetDir = path.join(this.userPluginsDir, cleanId)
    ensureDir(targetDir)
    for (const [relName, content] of Object.entries(files)) {
      const dest = path.resolve(targetDir, relName)
      if (!dest.startsWith(targetDir + path.sep)) continue
      ensureDir(path.dirname(dest))
      fs.writeFileSync(dest, content, 'utf8')
      if (relName.endsWith('.sh')) fs.chmodSync(dest, 0o755)
    }
    this.state.plugins[cleanId] = {
      enabled: true,
      config: normalizePluginConfig(check.manifest.configSchema, {}),
      approvedPermissions: [...check.manifest.permissions],
      source: 'scaffold',
      installedAt: Date.now(),
    }
    this.savePersistedState()
    this.stopClient(cleanId)
    this.scanAllPlugins()
    return {
      ok: true,
      pluginDir: targetDir,
      plugin: this.getPluginView(cleanId),
    }
  }

  async installPlugin({ sourceType = 'local', source = '', scaffoldSpec } = {}) {
    if (sourceType === 'scaffold') {
      return this.scaffoldPlugin(scaffoldSpec || {})
    }

    if (sourceType === 'local') {
      const resolvedSrc = path.resolve(String(source || '').replace(/^~/, os.homedir()))
      if (!fs.existsSync(resolvedSrc)) {
        return { ok: false, error: `本地路径不存在: ${resolvedSrc}` }
      }
      const srcStat = fs.statSync(resolvedSrc)
      const manifestDir = srcStat.isFile() ? path.dirname(resolvedSrc) : findManifestDir(resolvedSrc)
      if (!manifestDir) {
        return { ok: false, error: '未在该目录中找到 polaris-plugin.json' }
      }
      const raw = JSON.parse(fs.readFileSync(path.join(manifestDir, 'polaris-plugin.json'), 'utf8'))
      const check = validatePluginManifest(raw)
      if (!check.ok || !check.manifest) {
        return { ok: false, error: `清单校验失败: ${check.errors.join('; ')}` }
      }
      const id = check.manifest.id
      const destDir = path.join(this.userPluginsDir, id)
      fs.rmSync(destDir, { recursive: true, force: true })
      copyDirRecursive(manifestDir, destDir)
      this.state.plugins[id] = {
        enabled: true,
        config: normalizePluginConfig(check.manifest.configSchema, this.state.plugins[id]?.config || {}),
        approvedPermissions: [...check.manifest.permissions],
        source: 'local',
        installedAt: Date.now(),
      }
      this.savePersistedState()
      this.stopClient(id)
      this.scanAllPlugins()
      return { ok: true, plugin: this.getPluginView(id) }
    }

    if (sourceType === 'github') {
      const parsed = parseGithubRepoSpec(source)
      if (!parsed) {
        return { ok: false, error: '请输入合法的 GitHub 仓库（如 owner/repo 或 https://github.com/owner/repo）' }
      }
      const tarballUrl = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/refs/heads/${parsed.branch}`
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-plugin-gh-'))
      try {
        const res = await fetch(tarballUrl, { signal: AbortSignal.timeout(25000) })
        if (!res.ok) {
          return { ok: false, error: `GitHub 下载失败 (${res.status}): ${tarballUrl}` }
        }
        const buf = Buffer.from(await res.arrayBuffer())
        const tgzPath = path.join(tmpRoot, 'plugin.tgz')
        fs.writeFileSync(tgzPath, buf)
        await execFileAsync('tar', ['-xzf', tgzPath, '-C', tmpRoot], { timeout: 15000 })
        const manifestDir = findManifestDir(tmpRoot)
        if (!manifestDir) {
          return { ok: false, error: 'GitHub 仓库中未找到 polaris-plugin.json' }
        }
        const raw = JSON.parse(fs.readFileSync(path.join(manifestDir, 'polaris-plugin.json'), 'utf8'))
        const check = validatePluginManifest(raw)
        if (!check.ok || !check.manifest) {
          return { ok: false, error: `清单校验失败: ${check.errors.join('; ')}` }
        }
        const id = check.manifest.id
        const destDir = path.join(this.userPluginsDir, id)
        fs.rmSync(destDir, { recursive: true, force: true })
        copyDirRecursive(manifestDir, destDir)
        this.state.plugins[id] = {
          enabled: true,
          config: normalizePluginConfig(check.manifest.configSchema, this.state.plugins[id]?.config || {}),
          approvedPermissions: [...check.manifest.permissions],
          source: `github:${parsed.owner}/${parsed.repo}@${parsed.branch}`,
          installedAt: Date.now(),
        }
        this.savePersistedState()
        this.stopClient(id)
        this.scanAllPlugins()
        return { ok: true, plugin: this.getPluginView(id) }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true })
      }
    }

    return { ok: false, error: `Unsupported install sourceType: ${sourceType}` }
  }

  uninstallPlugin(pluginId) {
    const cleanId = String(pluginId || '').trim()
    const rec = this.getPluginRecord(cleanId)
    if (rec.isBuiltin) {
      return { ok: false, error: '内置官方插件不可删除，可以在左侧点击开关停用' }
    }
    this.stopClient(cleanId)
    const resolvedDir = path.resolve(rec.pluginDir)
    const userRoot = path.resolve(this.userPluginsDir)
    if (resolvedDir.startsWith(userRoot + path.sep)) {
      fs.rmSync(resolvedDir, { recursive: true, force: true })
    }
    delete this.state.plugins[cleanId]
    this.savePersistedState()
    this.scanAllPlugins()
    return { ok: true }
  }

  dispose() {
    for (const sid of Array.from(this.activeSessions.keys())) {
      this.activeSessions.delete(sid)
    }
    for (const id of Array.from(this.clients.keys())) {
      this.stopClient(id)
    }
  }
}
