/**
 * NAS file access (P2): mounts an SMB share of a NAS on this machine's LAN so the existing file browser can reach it
 * by absolute path. macOS mounts with `mount_smbfs` under <dataDir>/mnt (no root; `osascript mount volume` is not
 * used because a wrong password makes NetAuthAgent pop a login dialog on the host's screen), Windows with
 * `New-SmbMapping` on the UNC path. macOS reads the password from a tty only, so `expect` types it from the child's
 * environment (ER_NAS_PW); PowerShell reads its script, password included, from stdin. Never argv, disk or a log. Every command is built by a pure builder so
 * tests can check that. See docs/architecture/networking.md ("NAS control").
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const MOUNT_TIMEOUT_MS = 20_000
const SHARE_RE = /^[^/\\:"*?<>|\u0000-\u001f]{1,80}$/
const USER_RE = /^[^\u0000-\u001f"\\/:*?<>|]{0,64}$/

function isIpv4(ip) {
  const parts = String(ip || '').split('.')
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

function hasControlChars(s) {
  return /[\u0000-\u001f\u007f]/.test(String(s || ''))
}

/** Checks the fields a controller may send. Returns null or { code, error }. */
export function validateMountParams({ ip, share, username, password } = {}, { needShare = true } = {}) {
  if (!isIpv4(ip)) return { code: 'NAS_BAD_PARAMS', error: 'NAS 地址必须是 IPv4 地址' }
  if (needShare && !SHARE_RE.test(String(share || '').trim())) return { code: 'NAS_BAD_PARAMS', error: '共享名无效' }
  if (!USER_RE.test(String(username || ''))) return { code: 'NAS_BAD_PARAMS', error: '用户名无效' }
  if (hasControlChars(password) || String(password || '').length > 256) {
    return { code: 'NAS_BAD_PARAMS', error: '密码含有不支持的字符' }
  }
  return null
}

/** PowerShell single-quoted literal body: a single quote doubled. */
export function psQuote(s) {
  return String(s).replace(/'/g, "''")
}

/** Directory name for a mount point: `<ip>_<share>` with anything unusual replaced (no braces, slashes, spaces). */
export function mountDirName(ip, share) {
  return `${ip}_${String(share).trim().replace(/[^\p{L}\p{N}._-]/gu, '_')}`.slice(0, 120)
}

/** expect script typing ER_NAS_PW at the first password prompt; a second prompt means it was refused (exit 77). */
function expectScript(spawnLine) {
  return [
    'log_user 1',
    'set timeout 15',
    `spawn -noecho ${spawnLine}`,
    'set sent 0',
    'expect {',
    '  -nocase -re "password" { if {$sent == 0} { set sent 1; send -- "$env(ER_NAS_PW)\\r"; exp_continue } else { exit 77 } }',
    '  timeout { exit 124 }',
    '  eof',
    '}',
    'catch wait result',
    'exit [lindex $result 3]',
  ].join('\n')
}

/** macOS mount: `mount_smbfs` onto our own directory, through `expect` when there is a password. */
export function buildMacMountCommand({ ip, share, username, password, mountPoint }) {
  const sharePart = encodeURIComponent(String(share).trim())
  if (!username) {
    return { cmd: '/sbin/mount_smbfs', argv: ['-N', `//guest@${ip}/${sharePart}`, mountPoint], stdin: '', env: {} }
  }
  const url = `//${encodeURIComponent(username)}@${ip}/${sharePart}`
  return {
    cmd: '/usr/bin/expect',
    argv: ['-c', expectScript(`/sbin/mount_smbfs {${url}} {${mountPoint}}`)],
    stdin: '',
    env: { ER_NAS_PW: String(password || '') },
  }
}

/**
 * macOS share listing. With a user it drives `smbutil view` through `expect` (smbutil reads a password only from a
 * tty or the URL); the password sits in the child's environment as ER_NAS_PW. Without a user it tries guest.
 */
export function buildMacListCommand({ ip, username, password }) {
  if (!username) return { cmd: '/usr/bin/smbutil', argv: ['view', '-N', '-g', `//${ip}`], stdin: '', env: {} }
  const target = `//${encodeURIComponent(username)}@${ip}`
  return {
    cmd: '/usr/bin/expect',
    argv: ['-c', expectScript(`/usr/bin/smbutil view {${target}}`)],
    stdin: '',
    env: { ER_NAS_PW: String(password || '') },
  }
}

export function buildMacUnmountCommand({ mountPoint }) {
  return { cmd: '/usr/sbin/diskutil', argv: ['unmount', String(mountPoint)], stdin: '', env: {} }
}

export function uncPath(ip, share) {
  return `\\\\${ip}\\${String(share).trim()}`
}

function psCommand(script) {
  return {
    cmd: 'powershell.exe',
    argv: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
    // `-Command -` runs stdin line by line; one line keeps try/catch together.
    stdin: `${script.replace(/\r?\n\s*/g, ' ')}\nexit $LASTEXITCODE\n`,
    env: {},
  }
}

/** Windows mount: an SMB mapping without a drive letter; the file browser uses the UNC path. */
export function buildWinMountCommand({ ip, share, username, password }) {
  const auth = username ? ` -UserName '${psQuote(username)}' -Password '${psQuote(password || '')}'` : ''
  return psCommand(
    `$ErrorActionPreference='Stop'; try { New-SmbMapping -RemotePath '${psQuote(uncPath(ip, share))}'${auth} | Out-Null; ` +
      `Write-Output 'ER_OK' } catch { Write-Output ('ER_ERR ' + $_.Exception.Message); exit 2 }`
  )
}

/** Windows share listing: authenticate against IPC$ first, then `net view`, then drop the IPC$ mapping. */
export function buildWinListCommand({ ip, username, password }) {
  const ipc = psQuote(`\\\\${ip}\\IPC$`)
  const auth = username ? ` -UserName '${psQuote(username)}' -Password '${psQuote(password || '')}'` : ''
  return psCommand(
    `$ErrorActionPreference='Stop'; $m=$false; try { New-SmbMapping -RemotePath '${ipc}'${auth} | Out-Null; $m=$true } ` +
      `catch { if ('${auth ? '1' : ''}') { Write-Output ('ER_ERR ' + $_.Exception.Message); exit 2 } }; ` +
      `$ErrorActionPreference='Continue'; net view \\\\${ip} /all; $c=$LASTEXITCODE; ` +
      `if ($m) { Remove-SmbMapping -RemotePath '${ipc}' -Force -ErrorAction SilentlyContinue }; exit $c`
  )
}

export function buildWinUnmountCommand({ ip, share }) {
  return psCommand(
    `$ErrorActionPreference='Stop'; try { Remove-SmbMapping -RemotePath '${psQuote(uncPath(ip, share))}' -Force; ` +
      `Write-Output 'ER_OK' } catch { Write-Output ('ER_ERR ' + $_.Exception.Message); exit 2 }`
  )
}

/** `smbutil view` → [{ name, type, comment }] (disk shares only). */
export function parseSmbutilView(text) {
  const out = []
  let inTable = false
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (/^-{5,}/.test(line.trim())) {
      inTable = true
      continue
    }
    if (!inTable || !line.trim()) continue
    if (/^\d+\s+shares?\s+listed/i.test(line.trim())) break
    const cols = line.split(/\t+|\s{2,}/).map((c) => c.trim())
    const [name, type = '', ...rest] = cols
    if (!name || !/^disk$/i.test(type)) continue
    out.push({ name, type: 'disk', comment: rest.join(' ').slice(0, 80) })
  }
  return out
}

/** `net view \\host /all` (any display language) → [{ name, type, comment }] without the admin `$` shares. */
export function parseNetView(text) {
  const out = []
  let inTable = false
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (/^-{5,}/.test(line.trim())) {
      inTable = true
      continue
    }
    if (!inTable || !line.trim()) continue
    const cols = line.split(/\s{2,}/).map((c) => c.trim())
    if (cols.length < 2) break // the closing "command completed" sentence
    const [name, type, ...rest] = cols
    if (!name || name.endsWith('$')) continue
    if (!/^(disk|磁盘|磁碟)$/i.test(type)) continue
    out.push({ name, type: 'disk', comment: rest.filter((c) => !/^[A-Z]:$/.test(c)).join(' ').slice(0, 80) })
  }
  return out
}

/** macOS `mount` output → SMB mounts [{ host, share, user, mountPoint }]. */
export function parseMacMountTable(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\/\/(?:([^@/]*)@)?([^/\s]+)\/(.+?) on (.+?) \(smbfs\b/)
    if (!m) continue
    const dec = (s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    }
    out.push({ user: dec(m[1] || ''), host: m[2].replace(/:\d+$/, ''), share: dec(m[3]), mountPoint: m[4] })
  }
  return out
}

function sameShare(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
}

/** Maps a failed mount or listing to a code the UI can explain. */
export function classifyMountError(text) {
  const t = String(text || '')
  if (/-5045|-128|auth|password|logon failure|denied|1326|86\b|密码|认证|拒绝/i.test(t)) {
    return { code: 'NAS_AUTH_FAILED', error: '用户名或密码不对，或该用户没有这个共享的权限' }
  }
  if (/1219/.test(t)) {
    return { code: 'NAS_AUTH_FAILED', error: '被控端已用另一个用户名连着这台 NAS，请先断开那个连接' }
  }
  if (/-43\b|-35\b|not found|does not exist|67\b|找不到|不存在/i.test(t)) {
    return { code: 'NAS_SHARE_NOT_FOUND', error: '这台 NAS 上没有这个共享' }
  }
  if (/connection failed|unreachable|timed? ?out|53\b|-36\b|无法访问|超时/i.test(t)) {
    return { code: 'NAS_UNREACHABLE', error: '被控端连不上这台 NAS 的文件共享（SMB）' }
  }
  return { code: 'NAS_MOUNT_FAILED', error: (t.replace(/ER_ERR\s*/g, '').trim().split(/\r?\n/).pop() || '挂载失败').slice(0, 160) }
}

/** Runs one built command; resolves { code, stdout, stderr, timedOut }. */
export function runCommand(spec, { timeoutMs = MOUNT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(spec.cmd, spec.argv, {
        env: { ...process.env, ...(spec.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message || err), timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
    }, timeoutMs)
    child.stdout.on('data', (d) => {
      if (stdout.length < 256 * 1024) stdout += d.toString()
    })
    child.stderr.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d.toString()
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: stderr || String(err?.message || err), timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr, timedOut })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(spec.stdin || '')
  })
}

/**
 * Mount registry and runner. `run(spec)` and `readMountTable()` are injectable for tests. Mounts this app made are
 * remembered in <dataDir>/nas-mounts.json (no secrets) so a crash leaves nothing behind after the next start.
 */
export function createNasMountManager({
  platform = process.platform,
  dataDir,
  run = runCommand,
  readMountTable,
  pathExists = (p) => fs.existsSync(p),
  now = () => Date.now(),
} = {}) {
  const registry = new Map()
  const file = dataDir ? path.join(dataDir, 'nas-mounts.json') : ''
  let seq = 0
  const readTable =
    readMountTable ||
    (async () => {
      const res = await run({ cmd: '/sbin/mount', argv: [], stdin: '', env: {} }, { timeoutMs: 5000 })
      return res.stdout
    })

  const supported = platform === 'darwin' || platform === 'win32'
  const mountRoot = path.join(dataDir || path.join(process.env.HOME || '/tmp', '.easyremote'), 'mnt')
  // Only ever an empty directory under our own mount root (rmdir refuses anything else).
  const removeDir = (dir) => {
    if (platform !== 'darwin' || !String(dir).startsWith(mountRoot + path.sep)) return
    try {
      fs.rmdirSync(dir)
    } catch {
      // still mounted or not empty: leave it
    }
  }

  const persist = () => {
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const list = [...registry.values()].filter((m) => m.owned).map(({ ip, share, mountPoint, at }) => ({ ip, share, mountPoint, at }))
      fs.writeFileSync(file, JSON.stringify(list), { mode: 0o600 })
    } catch {
      // bookkeeping never blocks a mount
    }
  }

  const publicView = (m) => ({ mountId: m.mountId, ip: m.ip, share: m.share, username: m.username, path: m.mountPoint, owned: m.owned })

  async function findMacMount(ip, share) {
    const table = parseMacMountTable(await readTable())
    return table.find((t) => t.host === ip && sameShare(t.share, share)) || null
  }

  async function listShares(params) {
    if (!supported) return { ok: false, code: 'NAS_MOUNT_UNSUPPORTED', error: '被控端系统暂不支持挂载 NAS 共享' }
    const bad = validateMountParams(params, { needShare: false })
    if (bad) return { ok: false, ...bad }
    const spec = platform === 'darwin' ? buildMacListCommand(params) : buildWinListCommand(params)
    const res = await run(spec)
    const text = `${res.stdout}\n${res.stderr}`
    const shares = platform === 'darwin' ? parseSmbutilView(res.stdout) : parseNetView(res.stdout)
    if (shares.length) return { ok: true, shares, guest: !params.username }
    if (res.timedOut || res.code === 124) return { ok: false, code: 'NAS_MOUNT_TIMEOUT', error: '列出共享超时' }
    if (res.code !== 0 || /ER_ERR|error|failed/i.test(text)) return { ok: false, ...classifyMountError(text) }
    return { ok: true, shares: [], guest: !params.username }
  }

  async function mount(params, { clientId = '' } = {}) {
    if (!supported) return { ok: false, code: 'NAS_MOUNT_UNSUPPORTED', error: '被控端系统暂不支持挂载 NAS 共享' }
    const bad = validateMountParams(params)
    if (bad) return { ok: false, ...bad }
    const ip = params.ip
    const share = String(params.share).trim()
    const known = [...registry.values()].find((m) => m.ip === ip && sameShare(m.share, share))
    if (known && (platform === 'win32' || pathExists(known.mountPoint))) {
      if (clientId) known.clientIds.add(clientId)
      return { ok: true, reused: true, ...publicView(known) }
    }
    if (known) registry.delete(known.mountId)
    let mountPoint = ''
    let owned = true
    if (platform === 'darwin') {
      const existing = await findMacMount(ip, share)
      if (existing) {
        mountPoint = existing.mountPoint
        owned = false // mounted by the user outside the app: reuse, never unmount it
      } else {
        const dir = path.join(mountRoot, mountDirName(ip, share))
        try {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        } catch (err) {
          return { ok: false, code: 'NAS_MOUNT_FAILED', error: `无法创建挂载目录：${err?.message || err}` }
        }
        const res = await run(buildMacMountCommand({ ...params, mountPoint: dir }))
        const found = await findMacMount(ip, share)
        if (!found) {
          removeDir(dir)
          if (res.timedOut || res.code === 124) return { ok: false, code: 'NAS_MOUNT_TIMEOUT', error: '挂载超时（20 秒）' }
          if (res.code === 77) return { ok: false, ...classifyMountError('auth') }
          return { ok: false, ...classifyMountError(`${res.stderr}\n${res.stdout}`) }
        }
        mountPoint = found.mountPoint
      }
    } else {
      const res = await run(buildWinMountCommand(params))
      if (res.timedOut) return { ok: false, code: 'NAS_MOUNT_TIMEOUT', error: '挂载超时（20 秒）' }
      if (!/ER_OK/.test(res.stdout)) {
        const text = `${res.stdout}\n${res.stderr}`
        // 1219 = this server is already mapped with the same or other credentials; the UNC path may still work.
        if (!(/1219|already/i.test(text) && pathExists(uncPath(ip, share)))) return { ok: false, ...classifyMountError(text) }
        owned = false
      }
      mountPoint = uncPath(ip, share)
    }
    seq += 1
    const entry = {
      mountId: `nm_${now().toString(36)}_${seq}`,
      ip,
      share,
      username: String(params.username || ''),
      mountPoint,
      owned,
      at: now(),
      clientIds: new Set(clientId ? [clientId] : []),
    }
    registry.set(entry.mountId, entry)
    persist()
    return { ok: true, reused: !owned, ...publicView(entry) }
  }

  async function unmountEntry(entry) {
    registry.delete(entry.mountId)
    persist()
    if (!entry.owned) return { ok: true, forgotten: true }
    const res = await run(platform === 'darwin' ? buildMacUnmountCommand(entry) : buildWinUnmountCommand(entry))
    const text = `${res.stdout}\n${res.stderr}`
    if (platform === 'darwin' ? res.code === 0 : /ER_OK/.test(res.stdout)) {
      removeDir(entry.mountPoint)
      return { ok: true }
    }
    if (/busy|in use|正在使用/i.test(text)) {
      registry.set(entry.mountId, entry)
      persist()
      return { ok: false, code: 'NAS_UNMOUNT_BUSY', error: '共享里有文件正在使用，稍后再卸载' }
    }
    if (platform === 'darwin' && !pathExists(entry.mountPoint)) return { ok: true }
    return { ok: false, code: 'NAS_UNMOUNT_FAILED', error: text.trim().split(/\r?\n/).pop()?.slice(0, 160) || '卸载失败' }
  }

  async function unmount({ mountId } = {}) {
    const entry = registry.get(String(mountId || ''))
    if (!entry) return { ok: true, gone: true }
    const res = await unmountEntry(entry)
    return { ...res, ip: entry.ip, share: entry.share }
  }

  /** Unmounts everything, or only what `clientId` mounted when no other peer still uses it. */
  async function unmountAll({ clientId } = {}) {
    const results = []
    for (const entry of [...registry.values()]) {
      if (clientId) {
        entry.clientIds.delete(clientId)
        if (entry.clientIds.size > 0 || entry.local) continue
      }
      results.push({ share: entry.share, ip: entry.ip, ...(await unmountEntry(entry)) })
    }
    return { ok: true, results }
  }

  function markLocal(mountId) {
    const entry = registry.get(mountId)
    if (entry) entry.local = true
  }

  function mounts() {
    return { ok: true, supported, mounts: [...registry.values()].map(publicView) }
  }

  /** On start: unmount whatever a previous run mounted and did not clean up (crash, kill -9). */
  async function cleanupLeftovers() {
    if (!file || !supported) return { ok: true, cleaned: 0 }
    let list = []
    try {
      list = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return { ok: true, cleaned: 0 }
    }
    let cleaned = 0
    for (const m of Array.isArray(list) ? list : []) {
      if (!isIpv4(m?.ip) || !m?.share) continue
      if (platform === 'darwin') {
        const live = await findMacMount(m.ip, m.share)
        if (!live) continue
        await run(buildMacUnmountCommand({ mountPoint: live.mountPoint }))
        removeDir(live.mountPoint)
      } else {
        await run(buildWinUnmountCommand({ ip: m.ip, share: m.share }))
      }
      cleaned += 1
    }
    persist()
    return { ok: true, cleaned }
  }

  return { supported, listShares, mount, unmount, unmountAll, mounts, markLocal, cleanupLeftovers }
}
