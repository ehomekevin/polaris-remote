const { execFile, spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { pipeline, Transform } = require('node:stream')
const { API_PATHS_FALLBACK } = (() => {
  return {
    API_PATHS_FALLBACK: {
      UPDATE_MANIFEST: '/api/v1/update/manifest',
    },
  }
})()
const {
  POLARIS_BUNDLE_ID,
  POLARIS_TEAM_ID,
  compareVersions,
  isSafeHttpsUrl,
  isValidVersion,
  canonicalVerifiedManifest,
  selectPlatformAsset,
  verifyUpdateManifest,
} = require('../shared/updateManifest.cjs')

function readBuildReleaseJson() {
  try {
    const cfgPath = path.join(__dirname, '..', 'config', 'release-build.json')
    if (!fs.existsSync(cfgPath)) return {}
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function readBuildUpdateEndpoint() {
  const parsed = readBuildReleaseJson()
  return typeof parsed?.updateEndpoint === 'string' ? parsed.updateEndpoint.trim() : ''
}

function readBuildGithubRepo() {
  const parsed = readBuildReleaseJson()
  return typeof parsed?.githubRepo === 'string' ? parsed.githubRepo.trim() : ''
}

const DEFAULT_UPDATE_ENDPOINT = String(
  process.env.POLARIS_UPDATE_ENDPOINT || readBuildUpdateEndpoint() || ''
).trim()
const DEFAULT_GITHUB_REPO = String(
  process.env.POLARIS_UPDATE_GITHUB_REPO || readBuildGithubRepo() || 'ehomekevin/polaris-remote'
).trim()
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com'
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const UPDATE_RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000
const MAX_DMG_BYTES = 500 * 1024 * 1024

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {
    // ignore
  }
  return '1.0.9'
}

const APP_VERSION = readAppVersion()

function getDefaultUpdatePaths() {
  const baseDir = process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote')
  const updatesDir = path.join(baseDir, 'updates')
  fs.mkdirSync(updatesDir, { recursive: true, mode: 0o700 })
  return {
    baseDir,
    updatesDir,
    configPath: path.join(baseDir, 'config.json'),
    statePath: path.join(updatesDir, 'update-state.json'),
    progressPath: path.join(updatesDir, 'update-progress.json'),
    lockPath: path.join(updatesDir, 'update-download.lock'),
    auditPath: path.join(updatesDir, 'update-audit.log'),
  }
}

function safeUnlink(targetPath) {
  if (!targetPath) return
  try {
    fs.unlinkSync(targetPath)
  } catch {
    // ignore missing file
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmpPath, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function recordUpdateAudit(paths, event, detail = '') {
  try {
    fs.mkdirSync(path.dirname(paths.auditPath), { recursive: true, mode: 0o700 })
    const line = `${new Date().toISOString()} [${event}] ${String(detail || '')}\n`
    fs.appendFileSync(paths.auditPath, line, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // non-fatal
  }
}

function resolveUpdateEndpoint(paths, explicitEndpoint) {
  let candidate = typeof explicitEndpoint === 'string' ? explicitEndpoint.trim() : ''
  if (!candidate) {
    const cfg = readJsonSafe(paths.configPath, {})
    if (typeof cfg?.signalingUrl === 'string' && cfg.signalingUrl.trim()) {
      candidate = cfg.signalingUrl.trim()
    }
  }
  if (!candidate) return DEFAULT_UPDATE_ENDPOINT
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:'
    else if (parsed.protocol === 'ws:') parsed.protocol = 'http:'
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return DEFAULT_UPDATE_ENDPOINT
  }
}

function execFileText(bin, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          out: `${stdout || ''}\n${stderr || ''}`,
        })
      }
    )
  })
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const rs = fs.createReadStream(filePath)
    rs.on('data', (chunk) => hash.update(chunk))
    rs.on('error', reject)
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()))
  })
}

function isLocalOrEmptyEndpoint(endpoint) {
  const raw = String(endpoint || '').trim()
  if (!raw) return true
  try {
    const u = new URL(raw)
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1') return true
    if (h.startsWith('192.168.') || h.startsWith('10.')) return true
    const m172 = h.match(/^172\.(\d{1,3})\./)
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true
    const m100 = h.match(/^100\.(\d{1,3})\./)
    if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true
    return false
  } catch {
    return true
  }
}

function httpGetJson(urlStr, options = {}, depth = 0) {
  const target = new URL(urlStr)
  const lib = target.protocol === 'https:' ? https : http
  const maxBytes = Number(options.maxBytes || 262144)
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: 'GET',
        agent: false,
        headers: {
          Accept: 'application/json',
          'User-Agent': `Polaris-Desktop/${APP_VERSION}`,
        },
        timeout: Number(options.timeoutMs || 8000),
      },
      (res) => {
        const code = res.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume()
          if (depth >= 5) return reject(new Error('too-many-redirects'))
          let next
          try {
            next = new URL(res.headers.location, target).toString()
          } catch {
            return reject(new Error('bad-redirect'))
          }
          return resolve(httpGetJson(next, options, depth + 1))
        }
        let raw = ''
        let size = 0
        let aborted = false
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          size += Buffer.byteLength(chunk)
          if (size > maxBytes) {
            aborted = true
            req.destroy(new Error('更新清单响应超出大小限制'))
            return
          }
          raw += chunk
        })
        res.on('end', () => {
          if (aborted) return
          try {
            resolve({ statusCode: res.statusCode || 0, data: JSON.parse(raw || '{}') })
          } catch {
            reject(new Error('更新服务响应 JSON 格式无效'))
          }
        })
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('连接更新服务超时')))
    req.on('error', reject)
    req.end()
  })
}

/**
 * Resumable HTTP/HTTPS download helper supporting RFC 9110 Range resume and bounded redirects.
 */
function downloadToFile(urlStr, destPath, options = {}, depth = 0) {
  const maxBytes = Number(options.maxBytes || MAX_DMG_BYTES)
  const allowResume = options.resume !== false
  let existingSize = 0
  if (allowResume && destPath) {
    try {
      const st = fs.statSync(destPath)
      if (st.isFile() && st.size > 0 && st.size < maxBytes) {
        existingSize = st.size
      }
    } catch {
      // no partial file
    }
  }

  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(urlStr)
    } catch {
      return reject(new Error('bad-url'))
    }
    if (target.protocol !== 'https:' && !(options.allowHttpForTests && target.protocol === 'http:')) {
      return reject(new Error('insecure-url'))
    }
    const lib = target.protocol === 'http:' ? http : https
    const headers = { Accept: '*/*', 'User-Agent': `Polaris-Desktop/${APP_VERSION}` }
    if (existingSize > 0) {
      headers.Range = `bytes=${existingSize}-`
    }

    const req = lib.request(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || (target.protocol === 'http:' ? 80 : 443),
        path: target.pathname + target.search,
        method: 'GET',
        agent: false,
        headers,
        timeout: Number(options.idleTimeoutMs || 60000),
      },
      (res) => {
        const code = res.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume()
          if (depth >= 5) return reject(new Error('too-many-redirects'))
          let next
          try {
            next = new URL(res.headers.location, target).toString()
          } catch {
            return reject(new Error('bad-redirect'))
          }
          return resolve(downloadToFile(next, destPath, options, depth + 1))
        }

        if (code === 416 && existingSize > 0) {
          res.resume()
          safeUnlink(destPath)
          return resolve(downloadToFile(urlStr, destPath, { ...options, resume: false }, depth))
        }

        const isPartial = code === 206 && existingSize > 0
        const contentRange = String(res.headers['content-range'] || '')
        const rangeStart = contentRange.match(/^bytes\s+(\d+)-/)
        const fullRange206 = code === 206 && existingSize === 0 && rangeStart && Number(rangeStart[1]) === 0
        if (code !== 200 && !isPartial && !fullRange206) {
          res.resume()
          return reject(new Error(`http-${code}`))
        }

        const declared = Number(res.headers['content-length'])
        const baseBytes = isPartial ? existingSize : 0
        const expectedTotal = Number.isFinite(declared) && declared > 0 ? baseBytes + declared : 0
        if (Number.isFinite(declared) && baseBytes + declared > maxBytes) {
          res.resume()
          return reject(new Error('too-large'))
        }

        let total = baseBytes
        const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
        const startedAtMs = Date.now()
        let lastEmitAtMs = 0
        let lastEmitBytes = baseBytes
        const emitProgress = (force = false) => {
          if (!onProgress) return
          const now = Date.now()
          if (!force && now - lastEmitAtMs < 250 && total - lastEmitBytes < 262144) return
          lastEmitAtMs = now
          lastEmitBytes = total
          const elapsedSec = Math.max(0.1, (now - startedAtMs) / 1000)
          const sessionBytes = Math.max(0, total - baseBytes)
          const speedBps = Math.round(sessionBytes / elapsedSec)
          const percent = expectedTotal > 0 ? Math.min(100, Math.round((total / expectedTotal) * 100)) : 0
          const etaSec =
            expectedTotal > 0 && speedBps > 0 ? Math.max(0, Math.ceil((expectedTotal - total) / speedBps)) : null
          try {
            onProgress({ receivedBytes: total, totalBytes: expectedTotal, percent, speedBps, etaSec })
          } catch {
            // ignore progress listener errors
          }
        }

        emitProgress(true)
        const limiter = new Transform({
          transform(chunk, _enc, cb) {
            total += chunk.length
            if (total > maxBytes) return cb(new Error('too-large'))
            emitProgress(false)
            cb(null, chunk)
          },
        })
        fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 })
        const out = fs.createWriteStream(destPath, { mode: 0o600, flags: isPartial ? 'a' : 'w' })
        pipeline(res, limiter, out, (err) => {
          if (err) return reject(err)
          emitProgress(true)
          resolve({ bytes: total })
        })
      }
    )

    req.on('timeout', () => req.destroy(new Error('下载超时')))
    req.on('error', reject)
    req.end()
  })
}

async function mountDmgReadOnly(dmgPath) {
  const mountPoint = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-update-mnt-'))
  const res = await execFileText(
    '/usr/bin/hdiutil',
    ['attach', dmgPath, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mountPoint],
    120000
  )
  if (!res.ok) {
    try {
      fs.rmdirSync(mountPoint)
    } catch {
      // ignore cleanup error
    }
    return { ok: false, error: `挂载安装包失败：${res.out.trim() || 'hdiutil attach error'}` }
  }
  return { ok: true, mountPoint }
}

async function detachDmgQuiet(mountPoint) {
  if (!mountPoint) return
  await execFileText('/usr/bin/hdiutil', ['detach', mountPoint, '-force'], 60000)
  try {
    fs.rmdirSync(mountPoint)
  } catch {
    // ignore cleanup error
  }
}

async function resolveExpectedTeamId() {
  if (POLARIS_TEAM_ID) return POLARIS_TEAM_ID
  const runningApp = getRunningAppBundlePath()
  if (!runningApp) return ''
  const res = await execFileText('/usr/bin/codesign', ['-dvvv', runningApp], 15000)
  const m = res.out.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)
  return m ? m[1].trim() : ''
}

async function verifyAppBundleCodesign(appPath) {
  if (!fs.existsSync(appPath)) {
    return { ok: false, error: '安装包中缺少 Polaris.app' }
  }
  if (fs.lstatSync(appPath).isSymbolicLink()) {
    return { ok: false, error: 'Polaris.app 不能为符号链接' }
  }
  const teamId = await resolveExpectedTeamId()
  if (!teamId) {
    return { ok: false, error: 'missing-team-id: 未配置官方签名 Team ID' }
  }
  const reqRule =
    `identifier "${POLARIS_BUNDLE_ID}" and anchor apple generic ` +
    'and certificate 1[field.1.2.840.113635.100.6.2.6] ' +
    'and certificate leaf[field.1.2.840.113635.100.6.1.13] ' +
    `and certificate leaf[subject.OU] = "${teamId}"`
  const verifyRes = await execFileText(
    '/usr/bin/codesign',
    ['--verify', '--deep', '--strict', `-R=${reqRule}`, appPath],
    120000
  )
  if (!verifyRes.ok) {
    return { ok: false, error: `代码签名校验失败：${verifyRes.out.trim()}` }
  }
  const infoRes = await execFileText('/usr/bin/codesign', ['-dvvv', appPath], 20000)
  if (
    !infoRes.ok ||
    !infoRes.out.includes(`Identifier=${POLARIS_BUNDLE_ID}`) ||
    !infoRes.out.includes(`TeamIdentifier=${teamId}`)
  ) {
    return { ok: false, error: '签名身份与北极星官方 Developer ID 不匹配' }
  }
  return { ok: true }
}

async function verifyDmgAndCodesign(dmgPath, expectedSha256, { skipCodesignForTests = false } = {}) {
  if (!dmgPath || !fs.existsSync(dmgPath)) {
    return { ok: false, error: '更新安装包不存在' }
  }
  const actualSha = await sha256File(dmgPath)
  if (actualSha !== String(expectedSha256 || '').trim().toLowerCase()) {
    safeUnlink(dmgPath)
    return { ok: false, error: '安装包 SHA-256 校验不匹配，已自动清理' }
  }
  if (process.platform !== 'darwin' || skipCodesignForTests) {
    return { ok: true, sha256: actualSha }
  }

  const mount = await mountDmgReadOnly(dmgPath)
  if (!mount.ok) {
    safeUnlink(dmgPath)
    return mount
  }
  try {
    const appPath = path.join(mount.mountPoint, 'Polaris.app')
    const cs = await verifyAppBundleCodesign(appPath)
    if (!cs.ok) {
      safeUnlink(dmgPath)
      return cs
    }
    return { ok: true, sha256: actualSha }
  } finally {
    await detachDmgQuiet(mount.mountPoint)
  }
}

function buildUpdateViewModel(state = {}, currentVersion = APP_VERSION, progress = null) {
  const m = state.manifest || null
  const hasManifest = Boolean(m && isValidVersion(m.latestVersion))
  const cmp = hasManifest ? compareVersions(m.latestVersion, currentVersion) : 0
  const hasUpdate = hasManifest && cmp === 1
  const required = Boolean(
    hasUpdate &&
      isValidVersion(m.minSupportedVersion) &&
      compareVersions(currentVersion, m.minSupportedVersion) === -1
  )

  const source = state.source || 'server'
  const verifiedSignature = state.verifiedSignature !== false
  const releaseUrl = state.releaseUrl || null

  let status = 'idle'
  let statusText = '尚未检查更新'
  if (state.lastResult === 'rejected') {
    status = 'rejected'
    statusText = '更新清单签名校验未通过，已拒绝应用'
  } else if (state.lastResult === 'unreachable' && !hasManifest) {
    status = 'unreachable'
    statusText = '暂无法连接更新节点'
  } else if (required) {
    status = 'required'
    statusText = `需要升级至 v${m.latestVersion}（低于最低支持版本 v${m.minSupportedVersion}）`
  } else if (hasUpdate) {
    status = 'available'
    statusText = verifiedSignature
      ? `发现新版本 v${m.latestVersion}`
      : `发现 GitHub 开源新版本 v${m.latestVersion}（无签名清单，请前往 Release 页面下载）`
  } else if (state.lastResult === 'ok' || state.lastResult === 'no-manifest') {
    status = 'latest'
    statusText = `当前已是最新版本 v${currentVersion}`
  }

  let download = {
    phase: 'idle',
    version: null,
    percent: 0,
    receivedBytes: 0,
    totalBytes: 0,
    speedBps: 0,
    etaSec: null,
    dmgPath: null,
    error: null,
  }

  const dl = state.download && typeof state.download === 'object' ? state.download : null
  if (
    dl &&
    hasUpdate &&
    dl.version === m.latestVersion &&
    dl.dmgPath &&
    fs.existsSync(dl.dmgPath)
  ) {
    download = {
      phase: 'ready',
      version: dl.version,
      percent: 100,
      receivedBytes: Number(dl.sizeBytes || 0),
      totalBytes: Number(dl.sizeBytes || 0),
      speedBps: 0,
      etaSec: 0,
      dmgPath: dl.dmgPath,
      error: null,
    }
    statusText = `v${m.latestVersion} 已下载并完成安全校验，可一键安装`
  }

  if (progress && typeof progress === 'object' && progress.phase && progress.phase !== 'idle') {
    if (!(download.phase === 'ready' && progress.phase === 'failed')) {
      download = {
        ...download,
        ...progress,
      }
    }
  }

  return {
    currentVersion,
    status,
    statusText,
    source,
    verifiedSignature,
    releaseUrl,
    latestVersion: hasUpdate ? m.latestVersion : m?.latestVersion || null,
    minSupportedVersion: m?.minSupportedVersion || null,
    releaseNotes: hasUpdate ? m.releaseNotes : m?.releaseNotes || '',
    downloadUrl: m?.downloadUrl || null,
    dmgSha256: m?.dmgSha256 || null,
    publishedAt: m?.publishedAt || null,
    lastCheckedAt: Number.isFinite(state.lastCheckedAtMs)
      ? new Date(state.lastCheckedAtMs).toISOString()
      : null,
    download,
  }
}

function getRunningAppBundlePath() {
  if (process.platform !== 'darwin') return null
  const idx = process.execPath.indexOf('.app/Contents/MacOS/')
  if (idx === -1) return null
  const appBundle = process.execPath.slice(0, idx + 4)
  if (!fs.existsSync(appBundle)) return null
  // Never replace node_modules/electron/dist/Electron.app during local dev
  if (path.basename(appBundle) !== 'Polaris.app') return null
  return appBundle
}

// The per-machine installer requires administrator rights. CreateProcess (child_process.spawn) refuses such an exe
// with error 740 instead of asking; `start` goes through ShellExecute, which shows the UAC prompt.
function defaultSpawnDetached(file, args) {
  const child = spawn('cmd.exe', ['/d', '/c', 'start', '""', file, ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on('error', () => {})
  child.unref()
}

/** An NSIS install leaves "Uninstall Polaris.exe" beside the app; the portable zip does not. */
function isInstalledWindowsApp(execPath) {
  try {
    return fs.existsSync(path.join(path.dirname(String(execPath || '')), 'Uninstall Polaris.exe'))
  } catch {
    return false
  }
}

/**
 * Creates the Electron client update manager with Ed25519 manifest checks, HTTP Range downloads,
 * macOS Developer ID verification, and atomic same-volume .app swap on relaunch.
 */
function createPolarisUpdater({
  app = null,
  shell = null,
  paths = getDefaultUpdatePaths(),
  currentVersion = APP_VERSION,
  onStateChanged = null,
  onBeforeQuit = null,
  publicKeyHex = undefined,
  platform = process.platform,
  arch = process.arch,
  execPath = process.execPath,
  spawnDetached = defaultSpawnDetached,
} = {}) {
  let memoryProgress = null
  // Windows installs the signed manifest's NSIS installer for this architecture; it never touches the macOS DMG.
  const isWindows = platform === 'win32'
  const platformKey = `${platform}-${arch}`
  const inAppInstallSupported = platform === 'darwin' || isWindows
  const unsupportedPlatformResult = () => ({
    ok: false,
    unsupportedPlatform: true,
    error: '当前平台暂不支持应用内更新，请到下载页获取新版本',
    update: getState(),
  })

  function readState() {
    return readJsonSafe(paths.statePath, {})
  }

  function writeState(nextState) {
    writeJsonAtomic(paths.statePath, nextState)
  }

  function setProgress(nextProgress) {
    memoryProgress = nextProgress
    try {
      if (nextProgress) writeJsonAtomic(paths.progressPath, nextProgress)
      else safeUnlink(paths.progressPath)
    } catch {
      // non-fatal
    }
    emitState()
  }

  function getState() {
    const persistedProg = memoryProgress || readJsonSafe(paths.progressPath, null)
    return buildUpdateViewModel(readState(), currentVersion, persistedProg)
  }

  function emitState() {
    if (typeof onStateChanged === 'function') {
      try {
        onStateChanged(getState())
      } catch {
        // ignore renderer broadcast error
      }
    }
  }

  function acquireLock() {
    if (fs.existsSync(paths.lockPath)) {
      try {
        const lock = JSON.parse(fs.readFileSync(paths.lockPath, 'utf8'))
        const pid = Number(lock?.pid)
        if (pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, 0)
            return false
          } catch {
            safeUnlink(paths.lockPath)
          }
        }
      } catch {
        safeUnlink(paths.lockPath)
      }
    }
    writeJsonAtomic(paths.lockPath, { pid: process.pid, startedAt: Date.now() })
    return true
  }

  function releaseLock() {
    safeUnlink(paths.lockPath)
  }

  async function checkForUpdates(options = {}) {
    const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const trigger = options.trigger === 'launch' || options.trigger === 'manual' ? options.trigger : 'timer'
    const state = readState()
    const last = Number(state.lastCheckedAtMs)
    const minGap = state.lastResult === 'unreachable' ? UPDATE_RETRY_AFTER_FAILURE_MS : UPDATE_CHECK_INTERVAL_MS

    if (trigger === 'timer' && Number.isFinite(last) && nowMs >= last && nowMs - last < minGap) {
      return { ok: true, skipped: true, result: 'skipped', update: buildUpdateViewModel(state, currentVersion, memoryProgress) }
    }

    state.lastCheckedAtMs = nowMs
    const finish = (result) => {
      state.lastResult = result
      writeState(state)
      const update = buildUpdateViewModel(state, currentVersion, memoryProgress)
      emitState()
      return { ok: true, result, update }
    }

    const endpoint = resolveUpdateEndpoint(paths, options.endpoint)
    const useGithub =
      options.source === 'github' || (!options.allowHttpForTests && isLocalOrEmptyEndpoint(endpoint))

    if (useGithub) {
      const githubRepo = String(options.githubRepo || DEFAULT_GITHUB_REPO || '').trim()
      if (!githubRepo || !githubRepo.includes('/')) {
        return finish('no-manifest')
      }
      const apiBase = String(options.githubApiBaseUrl || DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '')
      const releaseApiUrl = `${apiBase}/repos/${githubRepo}/releases/latest`
      let ghResp
      try {
        ghResp = await httpGetJson(releaseApiUrl, {
          timeoutMs: options.timeoutMs || 8000,
          maxBytes: 512 * 1024,
        })
      } catch {
        return finish('unreachable')
      }
      if (!ghResp || ghResp.statusCode === 404) {
        return finish('no-manifest')
      }
      if (ghResp.statusCode !== 200 || !ghResp.data || typeof ghResp.data !== 'object') {
        return finish('unreachable')
      }
      const release = ghResp.data
      const assets = Array.isArray(release.assets) ? release.assets : []
      const manifestAsset = assets.find((a) =>
        /^manifest(?:-[0-9]+\.[0-9]+\.[0-9]+)?\.json$/i.test(String(a?.name || ''))
      )
      if (manifestAsset?.browser_download_url) {
        let assetResp
        try {
          assetResp = await httpGetJson(manifestAsset.browser_download_url, {
            timeoutMs: options.timeoutMs || 8000,
            maxBytes: 128 * 1024,
          })
        } catch {
          return finish('unreachable')
        }
        const rawEnvelope = assetResp?.data?.manifest || assetResp?.data
        const ver = verifyUpdateManifest(rawEnvelope, {
          publicKeyHex: options.publicKeyHex ?? publicKeyHex,
          allowHttpForTests: Boolean(options.allowHttpForTests),
        })
        if (!ver.ok) {
          recordUpdateAudit(paths, 'github-manifest-rejected', ver.reason)
          return finish('rejected')
        }
        const seenPublishedAt = Number(state.highestSeenPublishedAt) || 0
        if (ver.payload.publishedAt < seenPublishedAt) {
          recordUpdateAudit(paths, 'github-manifest-rejected', 'stale-published-at')
          return finish('rejected')
        }
        state.highestSeenPublishedAt = Math.max(seenPublishedAt, ver.payload.publishedAt)
        state.manifest = ver.payload
        state.signedManifest = canonicalVerifiedManifest(ver)
        state.source = 'github-signed'
        state.verifiedSignature = true
        state.releaseUrl = String(release.html_url || '') || null
        if (state.download && state.download.version !== ver.payload.latestVersion) {
          safeUnlink(state.download.dmgPath)
          state.download = null
        }
        return finish('ok')
      }

      const tagMatch = String(release.tag_name || '').trim().match(/^v?(\d+\.\d+\.\d+)$/)
      if (!tagMatch) {
        return finish('no-manifest')
      }
      const latestVersion = tagMatch[1]
      const dmgAsset = assets.find((a) => /\.dmg$/i.test(String(a?.name || '')))
      state.manifest = {
        latestVersion,
        minSupportedVersion: '1.0.0',
        releaseNotes: String(release.body || ''),
        downloadUrl: String(dmgAsset?.browser_download_url || release.html_url || ''),
        dmgSha256: null,
        publishedAt: Date.parse(String(release.published_at || '')) || Date.now(),
      }
      state.signedManifest = null
      state.source = 'github-release'
      state.verifiedSignature = false
      state.releaseUrl = String(release.html_url || '') || null
      if (state.download && state.download.version !== latestVersion) {
        safeUnlink(state.download.dmgPath)
        state.download = null
      }
      return finish('ok')
    }

    if (!endpoint) {
      return {
        ok: false,
        error: '未配置更新服务器地址，请先在设置中配置云端信令服务器',
        update: buildUpdateViewModel(state, currentVersion, memoryProgress),
      }
    }
    let resp
    try {
      const manifestUrl = new URL(API_PATHS_FALLBACK.UPDATE_MANIFEST, endpoint).toString()
      resp = await httpGetJson(manifestUrl, { timeoutMs: options.timeoutMs || 8000 })
    } catch {
      return finish('unreachable')
    }

    if (!resp || resp.statusCode === 404 || (resp.data && resp.data.error === 'no-manifest')) {
      return finish('no-manifest')
    }
    if (resp.statusCode !== 200 || !resp.data || resp.data.ok !== true || !resp.data.manifest) {
      return finish('unreachable')
    }

    const ver = verifyUpdateManifest(resp.data.manifest, {
      publicKeyHex: options.publicKeyHex ?? publicKeyHex,
      allowHttpForTests: Boolean(options.allowHttpForTests),
    })
    if (!ver.ok) {
      recordUpdateAudit(paths, 'manifest-rejected', ver.reason)
      return finish('rejected')
    }

    const seenPublishedAt = Number(state.highestSeenPublishedAt) || 0
    if (ver.payload.publishedAt < seenPublishedAt) {
      recordUpdateAudit(paths, 'manifest-rejected', 'stale-published-at')
      return finish('rejected')
    }

    state.highestSeenPublishedAt = Math.max(seenPublishedAt, ver.payload.publishedAt)
    state.manifest = ver.payload
    state.signedManifest = canonicalVerifiedManifest(ver)
    state.source = 'server'
    state.verifiedSignature = true
    state.releaseUrl = null
    if (state.download && state.download.version !== ver.payload.latestVersion) {
      safeUnlink(state.download.dmgPath)
      state.download = null
    }
    return finish('ok')
  }

  async function downloadUpdate(options = {}) {
    if (!inAppInstallSupported) return unsupportedPlatformResult()
    if (isWindows) return downloadWindowsInstaller(options)
    const state = readState()
    const ver = verifyUpdateManifest(state.signedManifest, {
      publicKeyHex: options.publicKeyHex ?? publicKeyHex,
      allowHttpForTests: Boolean(options.allowHttpForTests),
    })
    if (!ver.ok) {
      return { ok: false, error: '尚未获取有效的已签名更新清单，请先检查更新', update: getState() }
    }
    if (compareVersions(ver.payload.latestVersion, currentVersion) !== 1) {
      return { ok: false, error: '当前版本已是最新，无需下载', update: getState() }
    }
    if (!isSafeHttpsUrl(ver.payload.downloadUrl, { allowHttpForTests: Boolean(options.allowHttpForTests) })) {
      return { ok: false, error: '更新下载地址未通过 HTTPS 安全校验', update: getState() }
    }

    if (!acquireLock()) {
      return { ok: false, error: '已有更新下载任务正在进行中', update: getState() }
    }

    const dmgPath = path.join(paths.updatesDir, `Polaris-${ver.payload.latestVersion}.dmg`)
    try {
      // Fast-path if already downloaded and verified
      if (fs.existsSync(dmgPath)) {
        const fastCheck = await verifyDmgAndCodesign(dmgPath, ver.payload.dmgSha256, {
          skipCodesignForTests: Boolean(options.skipCodesignForTests),
        })
        if (fastCheck.ok) {
          const st = fs.statSync(dmgPath)
          state.download = {
            version: ver.payload.latestVersion,
            dmgPath,
            dmgSha256: ver.payload.dmgSha256,
            sizeBytes: st.size,
            verifiedAtMs: Date.now(),
          }
          writeState(state)
          setProgress(null)
          return { ok: true, dmgPath, update: getState() }
        }
      }

      setProgress({
        phase: 'downloading',
        version: ver.payload.latestVersion,
        percent: 0,
        receivedBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        etaSec: null,
        dmgPath,
        error: null,
      })

      await downloadToFile(ver.payload.downloadUrl, dmgPath, {
        allowHttpForTests: Boolean(options.allowHttpForTests),
        onProgress: (p) => {
          setProgress({
            phase: 'downloading',
            version: ver.payload.latestVersion,
            ...p,
            dmgPath,
            error: null,
          })
        },
      })

      setProgress({
        phase: 'verifying_hash',
        version: ver.payload.latestVersion,
        percent: 100,
        dmgPath,
        error: null,
      })

      const actualSha = await sha256File(dmgPath)
      if (actualSha !== ver.payload.dmgSha256) {
        safeUnlink(dmgPath)
        throw new Error('下载文件 SHA-256 校验失败，已拒绝安装')
      }

      setProgress({
        phase: 'verifying_signature',
        version: ver.payload.latestVersion,
        percent: 100,
        dmgPath,
        error: null,
      })

      const check = await verifyDmgAndCodesign(dmgPath, ver.payload.dmgSha256, {
        skipCodesignForTests: Boolean(options.skipCodesignForTests),
      })
      if (!check.ok) {
        throw new Error(check.error || 'Apple 公证与签名校验失败')
      }

      const st = fs.statSync(dmgPath)
      state.download = {
        version: ver.payload.latestVersion,
        dmgPath,
        dmgSha256: ver.payload.dmgSha256,
        sizeBytes: st.size,
        verifiedAtMs: Date.now(),
      }
      writeState(state)
      recordUpdateAudit(paths, 'download-verified', `${ver.payload.latestVersion} (${ver.payload.dmgSha256})`)
      setProgress(null)
      return { ok: true, dmgPath, update: getState() }
    } catch (err) {
      const msg = err?.message || '更新下载失败'
      recordUpdateAudit(paths, 'download-failed', msg)
      setProgress({
        phase: 'failed',
        version: ver.payload.latestVersion,
        percent: 0,
        dmgPath,
        error: msg,
      })
      return { ok: false, error: msg, update: getState() }
    } finally {
      releaseLock()
    }
  }

  /** Downloads this architecture's NSIS installer from the verified manifest and checks its SHA-256. */
  async function downloadWindowsInstaller(options = {}) {
    const state = readState()
    const ver = verifyUpdateManifest(state.signedManifest, {
      publicKeyHex: options.publicKeyHex ?? publicKeyHex,
      allowHttpForTests: Boolean(options.allowHttpForTests),
    })
    if (!ver.ok) {
      return { ok: false, error: '尚未获取有效的已签名更新清单，请先检查更新', update: getState() }
    }
    if (compareVersions(ver.payload.latestVersion, currentVersion) !== 1) {
      return { ok: false, error: '当前版本已是最新，无需下载', update: getState() }
    }
    const asset = selectPlatformAsset(ver, platformKey)
    if (!asset) {
      return {
        ok: false,
        noPlatformInstaller: true,
        error: `v${ver.payload.latestVersion} 暂无 Windows 安装包，请稍后再试或到下载页获取`,
        update: getState(),
      }
    }
    if (!acquireLock()) {
      return { ok: false, error: '已有更新下载任务正在进行中', update: getState() }
    }
    const version = ver.payload.latestVersion
    // `dmgPath` keeps its name in state and progress: it is "the downloaded installer" for every platform.
    const setupPath = path.join(paths.updatesDir, `Polaris-${version}-Setup.exe`)
    const recordReady = (sizeBytes) => {
      state.download = { version, dmgPath: setupPath, dmgSha256: asset.sha256, sizeBytes, verifiedAtMs: Date.now() }
      writeState(state)
      setProgress(null)
      return { ok: true, dmgPath: setupPath, update: getState() }
    }
    try {
      if (fs.existsSync(setupPath) && (await sha256File(setupPath)) === asset.sha256) {
        return recordReady(fs.statSync(setupPath).size)
      }
      setProgress({ phase: 'downloading', version, percent: 0, receivedBytes: 0, totalBytes: 0, speedBps: 0, etaSec: null, dmgPath: setupPath, error: null })
      await downloadToFile(asset.downloadUrl, setupPath, {
        allowHttpForTests: Boolean(options.allowHttpForTests),
        onProgress: (p) => setProgress({ phase: 'downloading', version, ...p, dmgPath: setupPath, error: null }),
      })
      setProgress({ phase: 'verifying_hash', version, percent: 100, dmgPath: setupPath, error: null })
      if ((await sha256File(setupPath)) !== asset.sha256) {
        safeUnlink(setupPath)
        throw new Error('下载文件 SHA-256 校验失败，已拒绝安装')
      }
      recordUpdateAudit(paths, 'download-verified', `${version} (${asset.sha256})`)
      return recordReady(fs.statSync(setupPath).size)
    } catch (err) {
      const msg = err?.message || '更新下载失败'
      recordUpdateAudit(paths, 'download-failed', msg)
      setProgress({ phase: 'failed', version, percent: 0, dmgPath: setupPath, error: msg })
      return { ok: false, error: msg, update: getState() }
    } finally {
      releaseLock()
    }
  }

  /**
   * Re-checks the downloaded installer, then hands over to it: after the UAC prompt NSIS closes this app,
   * upgrades in place and, with --force-run, starts the new version. The SHA-256 from the Ed25519-signed manifest is the trust root; the
   * installer's Authenticode signature is self-signed for now, so it is not a gate. A portable copy (no
   * uninstaller beside the exe) is never upgraded in place: the installer is shown instead.
   */
  async function installWindowsInstaller(options = {}) {
    const state = readState()
    const ver = verifyUpdateManifest(state.signedManifest, {
      publicKeyHex: options.publicKeyHex ?? publicKeyHex,
      allowHttpForTests: Boolean(options.allowHttpForTests),
    })
    if (!ver.ok) return { ok: false, error: '更新清单签名无效' }
    const asset = selectPlatformAsset(ver, platformKey)
    const setupPath = state.download?.dmgPath
    if (!asset || !setupPath || !fs.existsSync(setupPath) || state.download?.version !== ver.payload.latestVersion) {
      return { ok: false, error: '未找到已下载的安装包，请重新下载' }
    }
    if ((await sha256File(setupPath)) !== asset.sha256) {
      safeUnlink(setupPath)
      state.download = null
      writeState(state)
      emitState()
      return { ok: false, error: '安装包完整性校验失败，请重新下载' }
    }
    if (!isInstalledWindowsApp(execPath)) {
      if (shell?.showItemInFolder) shell.showItemInFolder(setupPath)
      return {
        ok: true,
        mode: 'finder',
        dmgPath: setupPath,
        message: '便携版不会被自动替换，已打开校验通过的安装包所在位置，运行它即可安装新版本。',
      }
    }
    try {
      spawnDetached(setupPath, ['/S', '--force-run'])
    } catch (err) {
      return { ok: false, error: `启动安装程序失败：${err?.message || err}` }
    }
    recordUpdateAudit(paths, 'install-handoff', `NSIS installer for v${ver.payload.latestVersion}`)
    // Let the installer's close request quit instead of hiding to the tray. The app does not quit by itself:
    // if the UAC prompt is declined, Polaris keeps running on the old version.
    if (typeof onBeforeQuit === 'function') onBeforeQuit()
    return {
      ok: true,
      mode: 'installer',
      version: ver.payload.latestVersion,
      message: '已启动安装程序，确认管理员授权后 Polaris 会自动关闭、升级并重新打开。',
    }
  }

  async function openDownloadedDmg() {
    const state = readState()
    const dmgPath = state.download?.dmgPath
    if (!dmgPath || !fs.existsSync(dmgPath)) {
      return { ok: false, error: '尚未下载安装包 DMG' }
    }
    if (shell?.openPath) {
      const errMsg = await shell.openPath(dmgPath)
      if (errMsg) return { ok: false, error: errMsg }
      return { ok: true, dmgPath }
    }
    return { ok: true, dmgPath }
  }

  async function installDownloadedUpdate(options = {}) {
    if (!inAppInstallSupported) return unsupportedPlatformResult()
    if (isWindows) return installWindowsInstaller(options)
    const state = readState()
    const ver = verifyUpdateManifest(state.signedManifest, {
      publicKeyHex: options.publicKeyHex ?? publicKeyHex,
      allowHttpForTests: Boolean(options.allowHttpForTests),
    })
    if (!ver.ok) {
      return { ok: false, error: '更新清单签名无效' }
    }
    const dmgPath = state.download?.dmgPath
    if (!dmgPath || !fs.existsSync(dmgPath)) {
      return { ok: false, error: '未找到已下载的安装包，请重新下载' }
    }

    const check = await verifyDmgAndCodesign(dmgPath, ver.payload.dmgSha256, {
      skipCodesignForTests: Boolean(options.skipCodesignForTests),
    })
    if (!check.ok) {
      state.download = null
      writeState(state)
      emitState()
      return { ok: false, error: check.error || '安装包完整性或签名验证失败' }
    }

    const runningApp = getRunningAppBundlePath()
    if (!runningApp) {
      await openDownloadedDmg()
      return {
        ok: true,
        mode: 'finder',
        dmgPath,
        message: '已为您打开经 Apple 公证与 Ed25519 校验的 DMG，请将北极星 Polaris 拖入「应用程序」完成安装。',
      }
    }

    const parentDir = path.dirname(runningApp)
    try {
      fs.accessSync(parentDir, fs.constants.W_OK)
    } catch {
      await openDownloadedDmg()
      return {
        ok: true,
        mode: 'finder',
        dmgPath,
        message: '当前安装目录需要手动授权，已为您打开已验签的 DMG 安装包。',
      }
    }

    setProgress({
      phase: 'installing',
      version: ver.payload.latestVersion,
      percent: 100,
      dmgPath,
      error: null,
    })

    const mount = await mountDmgReadOnly(dmgPath)
    if (!mount.ok) {
      setProgress(null)
      return mount
    }

    const stagingRoot = path.join(parentDir, `.Polaris-update-${process.pid}-${Date.now()}`)
    const stagedApp = path.join(stagingRoot, 'Polaris.app')
    const backupApp = path.join(parentDir, `.Polaris-backup-${process.pid}-${Date.now()}.app`)

    try {
      const mountedApp = path.join(mount.mountPoint, 'Polaris.app')
      const csMounted = await verifyAppBundleCodesign(mountedApp)
      if (!csMounted.ok) {
        throw new Error(csMounted.error || 'DMG 签名校验失败')
      }

      fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o755 })
      const copyRes = await execFileText('ditto', [mountedApp, stagedApp], 120000)
      if (!copyRes.ok) {
        throw new Error(`复制新版本应用失败：${copyRes.out.trim()}`)
      }

      const csStaged = await verifyAppBundleCodesign(stagedApp)
      if (!csStaged.ok) {
        throw new Error(csStaged.error || '暂存应用签名校验失败')
      }

      fs.renameSync(runningApp, backupApp)
      try {
        fs.renameSync(stagedApp, runningApp)
      } catch (swapErr) {
        try {
          fs.renameSync(backupApp, runningApp)
        } catch {
          // rollback attempted
        }
        throw swapErr
      }

      fs.rmSync(backupApp, { recursive: true, force: true })
      fs.rmSync(stagingRoot, { recursive: true, force: true })
      state.download = null
      writeState(state)
      setProgress(null)
      recordUpdateAudit(paths, 'install-relaunch', `Updated to v${ver.payload.latestVersion}`)

      if (app && typeof app.relaunch === 'function') {
        if (typeof onBeforeQuit === 'function') onBeforeQuit()
        setTimeout(() => {
          app.relaunch()
          app.exit(0)
        }, 160)
      }
      return { ok: true, mode: 'relaunch', version: ver.payload.latestVersion }
    } catch (err) {
      fs.rmSync(stagingRoot, { recursive: true, force: true })
      setProgress({
        phase: 'failed',
        version: ver.payload.latestVersion,
        percent: 0,
        dmgPath,
        error: err?.message || '自动替换应用失败',
      })
      await openDownloadedDmg()
      return {
        ok: true,
        mode: 'finder',
        dmgPath,
        message: `自动替换未完成（${err?.message || '未知错误'}），已为您打开已验签的 DMG 手动覆盖安装。`,
      }
    } finally {
      await detachDmgQuiet(mount.mountPoint)
    }
  }

  return {
    paths,
    currentVersion,
    getState,
    checkForUpdates,
    downloadUpdate,
    installDownloadedUpdate,
    openDownloadedDmg,
  }
}

module.exports = {
  APP_VERSION,
  getDefaultUpdatePaths,
  resolveUpdateEndpoint,
  sha256File,
  downloadToFile,
  buildUpdateViewModel,
  verifyAppBundleCodesign,
  verifyDmgAndCodesign,
  createPolarisUpdater,
  isInstalledWindowsApp,
}
