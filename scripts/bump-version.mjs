#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isValidVersion } from '../shared/updateManifest.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const dryRun = argv.includes('--dry-run')
  const positional = argv.filter((a) => !a.startsWith('--'))
  return { target: positional[0] || '', dryRun }
}

function computeNextVersion(current, target) {
  if (!isValidVersion(current)) {
    throw new Error(`Invalid current package.json version: ${current}`)
  }
  const [maj, min, pat] = current.split('.').map(Number)
  if (target === 'patch') {
    return { next: `${maj}.${min}.${pat + 1}`, kind: '修订修复 (PATCH)：向下兼容的问题修复、权限/崩溃修补与微调' }
  }
  if (target === 'minor') {
    return { next: `${maj}.${min + 1}.0`, kind: '功能迭代 (MINOR)：向下兼容的新功能、能力模块与体验升级' }
  }
  if (target === 'major') {
    return { next: `${maj + 1}.0.0`, kind: '重大换代 (MAJOR)：架构升级或非向下兼容变更，通常配合提升最低支持版本' }
  }
  if (isValidVersion(target)) {
    const [nMaj, nMin] = target.split('.').map(Number)
    const kind =
      nMaj !== maj
        ? '重大换代 (MAJOR)'
        : nMin !== min
          ? '功能迭代 (MINOR)'
          : '修订修复 (PATCH)'
    return { next: target, kind }
  }
  throw new Error('Usage: bump-version.mjs <patch|minor|major|X.Y.Z> [--dry-run]')
}

function replaceInFile(relPath, replacer, dryRun, changed) {
  const fullPath = path.join(REPO_ROOT, relPath)
  if (!fs.existsSync(fullPath)) return
  const prev = fs.readFileSync(fullPath, 'utf8')
  const next = replacer(prev)
  if (next !== prev) {
    changed.push(relPath)
    if (!dryRun) {
      fs.writeFileSync(fullPath, next, 'utf8')
    }
  }
}

function main() {
  const { target, dryRun } = parseArgs(process.argv.slice(2))
  if (!target) {
    throw new Error('Usage: bump-version.mjs <patch|minor|major|X.Y.Z> [--dry-run]')
  }

  const pkgPath = path.join(REPO_ROOT, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const current = String(pkg.version || '').trim()
  const { next, kind } = computeNextVersion(current, target)
  const changed = []

  replaceInFile(
    'package.json',
    (s) => s.replace(`"version": "${current}"`, `"version": "${next}"`),
    dryRun,
    changed
  )

  replaceInFile(
    'package-lock.json',
    (s) => {
      try {
        const lock = JSON.parse(s)
        lock.version = next
        if (lock.packages && lock.packages['']) {
          lock.packages[''].version = next
        }
        return `${JSON.stringify(lock, null, 2)}\n`
      } catch {
        return s
      }
    },
    dryRun,
    changed
  )

  replaceInFile(
    'config/streamer-config.json',
    (s) => s.replace(/("version":\s*")[^"]+(")/, `$1${next}$2`),
    dryRun,
    changed
  )

  replaceInFile(
    'server/index.mjs',
    (s) => s.replace(/let APP_VERSION = '[^']+'/, `let APP_VERSION = '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'server/modules/discoveryBeacon.mjs',
    (s) => s.replace(`version: '${current}'`, `version: '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'runtime/subsystems/localLanHost.mjs',
    (s) => s.replace(`version: '${current}'`, `version: '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'electron/updater.cjs',
    (s) => s.replace(`return '${current}'`, `return '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'shared/protocol.mjs',
    (s) => s.replace(`version: '${current}'`, `version: '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'shared/streamerPolicy.mjs',
    (s) =>
      s
        .replace(`version: '${current}-fallback'`, `version: '${next}-fallback'`)
        .replace(`cfg.version || '${current}'`, `cfg.version || '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'src/components/layout/TitleBar.tsx',
    (s) => s.replace(`updateState?.currentVersion || '${current}'`, `updateState?.currentVersion || '${next}'`),
    dryRun,
    changed
  )

  replaceInFile(
    'src/components/settings/SettingsModal.tsx',
    (s) => s.split(`'${current}'`).join(`'${next}'`),
    dryRun,
    changed
  )

  for (const readmeFile of ['README.md', 'README.en.md']) {
    replaceInFile(
      readmeFile,
      (s) =>
        s
          .split(`release-v${current}`)
          .join(`release-v${next}`)
          .split(`Version v${current}`)
          .join(`Version v${next}`),
      dryRun,
      changed
    )
  }

  replaceInFile(
    'site/index.html',
    (s) => s.split(`v${current}`).join(`v${next}`),
    dryRun,
    changed
  )

  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun,
        previousVersion: current,
        nextVersion: next,
        category: kind,
        bundleVersion: next.split('.').map(Number).reduce((acc, n, i) => acc + n * (i === 0 ? 10000 : i === 1 ? 100 : 1), 0),
        filesAffected: changed,
      },
      null,
      2
    )
  )
}

try {
  main()
} catch (err) {
  console.error(`[bump-version] ${err?.message || err}`)
  process.exit(1)
}
