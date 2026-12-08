#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

// .mcp.json pins this checkout's absolute aoci binary/repo paths (local username), so it stays private.
const PRIVATE_PREFIXES = ['private/', 'dist-app/', 'native/bin/', '.mcp.json']
const SENSITIVE_PATH_PATTERNS = [
  /(^|\/)\.env(\.|$)/,
  /^config\/release-build\.json$/,
  /\.(key|pem|sqlite|sqlite-wal|sqlite-shm|dmg|zip)$/i,
]
const SKIP_SCAN_FILES = new Set(['package-lock.json'])
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.icns',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.node',
  '.dylib',
  '.so',
])

export const BUILTIN_SECRET_REGEXES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /LTAI[A-Za-z0-9]{12,}/,
  /AKIA[0-9A-Z]{16}/,
  // Hardcoded keystore passwords: a keytool storepass/keypass flag followed by a literal value, an apksigner
  // ks-pass/key-pass given as pass:<literal>, or a Gradle storePassword/keyPassword string literal. Values taken from
  // a $VAR, keytool's :env/:file forms or apksigner's env:/file: forms are allowed.
  /(?:^|\s)-(?:src|dest)?(?:storepass|keypass)\s+(?!["']?\$)[^\s\\]+/i,
  /--(?:ks|key)-pass[=\s]+["']?pass:(?!\$)[^\s"'\\]+/i,
  /\b(?:storePassword|keyPassword)\b\s*[=:]?\s*["'][^"'$]+["']/,
]

function parseFlags(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) {
      out[key] = true
    } else {
      out[key] = next
      i += 1
    }
  }
  return out
}

function expandHome(p) {
  if (!p) return p
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function detectSystemProxyEnv() {
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    return {}
  }
  if (process.platform !== 'darwin') return {}
  const res = spawnSync('scutil', ['--proxy'], { encoding: 'utf8' })
  if (res.status !== 0 || !res.stdout) return {}
  const out = res.stdout
  const httpEnable = /HTTPEnable\s*:\s*1/.test(out)
  const httpsEnable = /HTTPSEnable\s*:\s*1/.test(out)
  const hostMatch = out.match(/HTTPSProxy\s*:\s*([^\s\n]+)/) || out.match(/HTTPProxy\s*:\s*([^\s\n]+)/)
  const portMatch = out.match(/HTTPSPort\s*:\s*(\d+)/) || out.match(/HTTPPort\s*:\s*(\d+)/)
  if ((httpsEnable || httpEnable) && hostMatch && portMatch) {
    const proxyUrl = `http://${hostMatch[1]}:${portMatch[1]}`
    return {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
    }
  }
  return {}
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = {}, capture = false, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (!allowFail && res.status !== 0) {
    const detail = capture ? `${res.stdout || ''}\n${res.stderr || ''}`.trim() : ''
    throw new Error(`${cmd} ${args.join(' ')} failed (${res.status})${detail ? `: ${detail}` : ''}`)
  }
  return res
}

export function isExcludedPublicPath(relPath) {
  const clean = relPath.replace(/\\/g, '/')
  if (PRIVATE_PREFIXES.some((prefix) => clean === prefix.slice(0, -1) || clean.startsWith(prefix))) {
    return true
  }
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(clean))) {
    if (clean === 'deploy/aliyun-ecs/.env.example') return false
    return true
  }
  return false
}

function loadPrivacyPatterns() {
  const patterns = [...BUILTIN_SECRET_REGEXES]
  const blocklistPath = expandHome(
    String(process.env.POLARIS_PRIVACY_BLOCKLIST || path.join(os.homedir(), '.polaris-release', 'privacy-blocklist.txt'))
  )
  if (fs.existsSync(blocklistPath)) {
    const raw = fs.readFileSync(blocklistPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      patterns.push(new RegExp(trimmed, 'i'))
    }
  }
  return { patterns, blocklistPath, hasBlocklist: fs.existsSync(blocklistPath) }
}

export function runPrivacyGate(targetDir, trackedFiles) {
  const { patterns, blocklistPath, hasBlocklist } = loadPrivacyPatterns()
  const violations = []

  for (const relPath of trackedFiles) {
    if (SKIP_SCAN_FILES.has(relPath)) continue
    const ext = path.extname(relPath).toLowerCase()
    if (BINARY_EXTENSIONS.has(ext)) continue
    const absPath = path.join(targetDir, relPath)
    if (!fs.existsSync(absPath) || fs.lstatSync(absPath).isDirectory()) continue

    const buf = fs.readFileSync(absPath)
    if (buf.includes(0)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      for (const re of patterns) {
        if (re.test(line)) {
          violations.push({
            file: relPath,
            line: i + 1,
            pattern: re.source,
          })
          break
        }
      }
    }
  }

  return { ok: violations.length === 0, violations, hasBlocklist, blocklistPath }
}

function main() {
  const flags = parseFlags(process.argv.slice(2))
  const dryRun = Boolean(flags['dry-run'])
  const skipTests = Boolean(flags['skip-tests'])
  const publicOnly = Boolean(flags['public-only'])
  const privateOnly = Boolean(flags['private-only'])
  const tagName = typeof flags.tag === 'string' ? flags.tag.trim() : ''
  const proxyEnv = detectSystemProxyEnv()

  const statusRes = runCmd('git', ['status', '--porcelain'], { capture: true })
  if (String(statusRes.stdout || '').trim()) {
    throw new Error('Working tree has uncommitted changes. Commit or stash before running repo:sync.')
  }

  const branchRes = runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true })
  const currentBranch = String(branchRes.stdout || '').trim()
  if (currentBranch !== 'main') {
    throw new Error(`Expected current branch to be main, got ${currentBranch}`)
  }

  const remotesRes = runCmd('git', ['remote'], { capture: true })
  const remotes = new Set(
    String(remotesRes.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  )
  const privateRemote = String(flags['private-remote'] || 'origin').trim()
  const publicRemote = String(flags['public-remote'] || 'public').trim()

  if (!publicOnly && !remotes.has(privateRemote)) {
    throw new Error(`Private remote '${privateRemote}' is not configured`)
  }
  if (!privateOnly && !remotes.has(publicRemote)) {
    throw new Error(`Public remote '${publicRemote}' is not configured`)
  }

  if (!skipTests) {
    console.log('[repo:sync] Running contract & regression tests...')
    runCmd('npm', ['run', 'test:contracts'])
  }

  const headSubject = String(
    runCmd('git', ['log', '-1', '--format=%s', 'HEAD'], { capture: true }).stdout || ''
  ).trim() || 'chore: sync open-source release'

  if (!publicOnly) {
    if (dryRun) {
      console.log(`[repo:sync] [dry-run] Would push private remote: ${privateRemote} main${tagName ? ` + tag ${tagName}` : ''}`)
    } else {
      console.log(`[repo:sync] Pushing private repository (${privateRemote} main)...`)
      runCmd('git', ['push', '-u', privateRemote, 'main'], { env: proxyEnv })
      if (tagName) {
        runCmd('git', ['push', privateRemote, `refs/tags/${tagName}`], { env: proxyEnv })
      }
    }
  }

  if (privateOnly) {
    console.log('[repo:sync] Private-only sync complete.')
    return
  }

  console.log(`[repo:sync] Fetching ${publicRemote}/main...`)
  runCmd('git', ['fetch', publicRemote, 'main'], { env: proxyEnv })

  const allTrackedRes = runCmd('git', ['ls-files', '-z'], { capture: true })
  const allTracked = String(allTrackedRes.stdout || '')
    .split('\0')
    .filter(Boolean)
  const publicFiles = allTracked.filter((f) => !isExcludedPublicPath(f))

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-public-sync-'))
  try {
    runCmd('git', ['worktree', 'add', '--detach', tmpDir, `${publicRemote}/main`], { capture: true })

    // Remove existing files in public worktree (keeping .git pointer) before clean copy
    const existingPublicRes = runCmd('git', ['ls-files', '-z'], { cwd: tmpDir, capture: true })
    const existingPublic = String(existingPublicRes.stdout || '')
      .split('\0')
      .filter(Boolean)
    for (const rel of existingPublic) {
      const target = path.join(tmpDir, rel)
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true })
      }
    }

    for (const rel of publicFiles) {
      const src = path.join(REPO_ROOT, rel)
      const dst = path.join(tmpDir, rel)
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
      const mode = fs.statSync(src).mode & 0o777
      fs.chmodSync(dst, mode)
    }

    const gate = runPrivacyGate(tmpDir, publicFiles)
    if (!gate.hasBlocklist) {
      console.warn(`[repo:sync] Warning: off-repo privacy blocklist not found at ${gate.blocklistPath}; ran built-in checks only.`)
    }
    if (!gate.ok) {
      console.error('[repo:sync] PRIVACY GATE BLOCKED PUSH! Matches found in open-source snapshot:')
      for (const v of gate.violations) {
        console.error(`  - ${v.file}:${v.line} matched /${v.pattern}/`)
      }
      process.exit(2)
    }
    console.log(`[repo:sync] Privacy Gate passed (${publicFiles.length} open-source files verified, 0 violations).`)

    runCmd('git', ['add', '-A'], { cwd: tmpDir })
    const diffCheck = runCmd('git', ['diff', '--cached', '--quiet'], { cwd: tmpDir, allowFail: true })
    if (diffCheck.status === 0) {
      console.log('[repo:sync] 公开核心代码无变更（仅更新了 private/ 私有模块），已跳过公开仓提交。')
      return
    }

    const stat = String(runCmd('git', ['diff', '--cached', '--stat'], { cwd: tmpDir, capture: true }).stdout || '').trim()
    console.log(`[repo:sync] Public diff summary:\n${stat}`)

    if (dryRun) {
      console.log(`[repo:sync] [dry-run] Would commit & push to ${publicRemote} main (${publicFiles.length} files).`)
      return
    }

    const commitMsg = typeof flags.message === 'string' && flags.message.trim() ? flags.message.trim() : headSubject
    runCmd(
      'git',
      [
        '-c',
        'user.name=Polaris Remote',
        '-c',
        'user.email=ehomekevin@users.noreply.github.com',
        'commit',
        '-m',
        commitMsg,
      ],
      { cwd: tmpDir }
    )
    runCmd('git', ['push', publicRemote, 'HEAD:refs/heads/main'], { cwd: tmpDir, env: proxyEnv })
    if (tagName) {
      runCmd('git', ['push', publicRemote, `HEAD:refs/tags/${tagName}`], { cwd: tmpDir, env: proxyEnv })
    }
    console.log(`[repo:sync] Dual-repo sync complete! Private (${privateRemote}) and Public (${publicRemote}) are up to date.`)
  } finally {
    runCmd('git', ['worktree', 'remove', '--force', tmpDir], { capture: true, allowFail: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectRun()) {
  try {
    main()
  } catch (err) {
    console.error(`[repo:sync] ${err?.message || err}`)
    process.exit(1)
  }
}
