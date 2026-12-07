#!/usr/bin/env node
// Assemble a portable Windows x64 build of Polaris: the stock Electron win32-x64 runtime with the app copied into
// resources/app, zipped for distribution. Works from macOS, Linux or Windows because it only downloads, copies
// and zips; nothing is compiled. It mirrors scripts/pack-mac-app.sh (same file set, edition switch and
// release-build.json) so the two builds stay comparable.
//
// The zip is for internal testing: it is not in the update manifest and never updates itself in place. Releases
// use the NSIS installer, which scripts/build-win-installer.mjs builds on Windows from this same directory
// (--no-zip), adding the exe icon, version info and Authenticode signature this script cannot write off Windows.
// native/bin carries only Windows .exe helpers that were built on Windows; without them the host uses the
// PowerShell input helper and Electron desktopCapturer + WebRTC for the screen.
//
// Usage: node scripts/pack-win-app.mjs [--skip-build] [--no-zip] [--arch x64|arm64]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const skipBuild = args.includes('--skip-build')
const noZip = args.includes('--no-zip')
const archIdx = args.indexOf('--arch')
const ARCH = archIdx >= 0 ? String(args[archIdx + 1] || '') : 'x64'
if (!['x64', 'arm64'].includes(ARCH)) {
  console.error(`错误：不支持的 --arch '${ARCH}'（可选 x64 | arm64）`)
  process.exit(1)
}

const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
const ELECTRON_VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')
).version
const OUT_DIR = path.join(ROOT, 'dist-app')
const APP_DIR = path.join(OUT_DIR, `Polaris-win32-${ARCH}`)
const ZIP_PATH = path.join(OUT_DIR, `Polaris-${APP_VERSION}-Windows-${ARCH}.zip`)
const RESOURCES_APP = path.join(APP_DIR, 'resources', 'app')

function loadPrivateReleaseEnv() {
  const envPath = process.env.POLARIS_RELEASE_ENV || path.join(os.homedir(), '.polaris-release', 'release.env')
  if (!fs.existsSync(envPath)) return
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq)
    if (process.env[key] === undefined || process.env[key] === '') process.env[key] = line.slice(eq + 1)
  }
}

function resolveEdition() {
  const requested = String(process.env.POLARIS_EDITION || 'auto').toLowerCase()
  const hasPrivate = fs.existsSync(path.join(ROOT, 'private', 'commercial'))
  if (requested === '' || requested === 'auto') return hasPrivate ? 'commercial' : 'community'
  if (requested === 'community') return 'community'
  if (requested === 'commercial') {
    if (!hasPrivate) throw new Error(`已指定 POLARIS_EDITION=commercial，但未找到 ${path.join(ROOT, 'private', 'commercial')}`)
    return 'commercial'
  }
  throw new Error(`无效的 POLARIS_EDITION='${requested}'（可选: community | commercial | auto）`)
}

function copy(src, dest) {
  fs.cpSync(src, dest, { recursive: true, dereference: true })
}

async function fetchElectronZip() {
  const { downloadArtifact } = require('@electron/get')
  return downloadArtifact({
    version: ELECTRON_VERSION,
    platform: 'win32',
    arch: ARCH,
    artifactName: 'electron',
  })
}

async function main() {
  loadPrivateReleaseEnv()
  const edition = resolveEdition()
  const defaultSignal = process.env.VITE_DEFAULT_SIGNALING_URL || 'ws://localhost:9446'
  console.log(`构建版本模式: ${edition} · Electron ${ELECTRON_VERSION} win32-${ARCH}`)

  if (skipBuild) {
    if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('--skip-build 需要已存在的 dist/index.html')
    // A plain `npm run build` (tests, tsc checks) leaves a dist without the release env, which would ship a build
    // that only knows ws://localhost:9446 and never reaches the cloud hub. Refuse rather than pack it silently.
    const assetsDir = path.join(ROOT, 'dist', 'assets')
    const embedded = fs.existsSync(assetsDir)
      ? fs.readdirSync(assetsDir).some((f) => f.endsWith('.js') && fs.readFileSync(path.join(assetsDir, f), 'utf8').includes(defaultSignal))
      : false
    if (!embedded) throw new Error(`现有 dist/ 里没有默认信令 ${defaultSignal}，它不是用发版环境构建的；去掉 --skip-build 重新打包`)
    console.log('1) 跳过前端构建，使用现有 dist/')
  } else {
    console.log(`1) 构建前端生产包 (默认云端信令: ${defaultSignal})...`)
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        POLARIS_EDITION: edition,
        VITE_DEFAULT_SIGNALING_URL: defaultSignal,
        VITE_ALIYUN_SIGNALING_URL: process.env.VITE_ALIYUN_SIGNALING_URL || '',
        VITE_TURN_URL: process.env.VITE_TURN_URL || '',
      },
    })
  }

  console.log('2) 获取 Electron Windows 运行时（有缓存时直接复用）...')
  const electronZip = await fetchElectronZip()
  console.log(`   ${electronZip}`)

  console.log(`3) 组装 ${path.relative(ROOT, APP_DIR)} ...`)
  fs.rmSync(APP_DIR, { recursive: true, force: true })
  fs.rmSync(ZIP_PATH, { force: true })
  fs.mkdirSync(APP_DIR, { recursive: true })
  // bsdtar reads zip archives on macOS and on Windows 10+ (tar.exe); GNU tar on Linux does not, so use unzip there.
  if (process.platform === 'linux') execFileSync('unzip', ['-q', electronZip, '-d', APP_DIR])
  else execFileSync('tar', ['-xf', electronZip, '-C', APP_DIR])
  fs.renameSync(path.join(APP_DIR, 'electron.exe'), path.join(APP_DIR, 'Polaris.exe'))
  fs.rmSync(path.join(APP_DIR, 'resources', 'default_app.asar'), { force: true })

  fs.mkdirSync(RESOURCES_APP, { recursive: true })
  for (const item of ['package.json', 'dist', 'electron', 'runtime', 'server', 'shared', 'config', 'plugins']) {
    const src = path.join(ROOT, item)
    if (fs.existsSync(src)) copy(src, path.join(RESOURCES_APP, item))
  }
  copy(path.join(ROOT, 'node_modules', 'ws'), path.join(RESOURCES_APP, 'node_modules', 'ws'))

  if (edition === 'commercial') {
    copy(path.join(ROOT, 'private', 'commercial'), path.join(RESOURCES_APP, 'private', 'commercial'))
  }

  // Native: the PowerShell input helper is the fallback platformProvider launches when no compiled helper exists.
  // From native/bin only Windows executables are taken; the macOS Mach-O binaries there would be dead weight.
  const winNativeDir = path.join(RESOURCES_APP, 'native', 'windows')
  fs.mkdirSync(winNativeDir, { recursive: true })
  fs.copyFileSync(
    path.join(ROOT, 'native', 'windows', 'EasyRemoteWinHelper.ps1'),
    path.join(winNativeDir, 'EasyRemoteWinHelper.ps1')
  )
  const binDir = path.join(ROOT, 'native', 'bin')
  const winBins = fs.existsSync(binDir) ? fs.readdirSync(binDir).filter((f) => f.toLowerCase().endsWith('.exe')) : []
  if (winBins.length) {
    fs.mkdirSync(path.join(RESOURCES_APP, 'native', 'bin'), { recursive: true })
    for (const f of winBins) fs.copyFileSync(path.join(binDir, f), path.join(RESOURCES_APP, 'native', 'bin', f))
  }
  console.log(`   原生辅助: EasyRemoteWinHelper.ps1${winBins.length ? ` + ${winBins.join(', ')}` : '（未带 Windows 原生 .exe）'}`)

  if (process.env.POLARIS_UPDATE_PUBKEY_HEX || process.env.POLARIS_ENDPOINT) {
    fs.mkdirSync(path.join(RESOURCES_APP, 'config'), { recursive: true })
    const out = {
      updatePublicKeyHex: String(process.env.POLARIS_UPDATE_PUBKEY_HEX || '').trim(),
      teamId: '',
      updateEndpoint: String(process.env.POLARIS_ENDPOINT || '').trim(),
    }
    fs.writeFileSync(path.join(RESOURCES_APP, 'config', 'release-build.json'), JSON.stringify(out, null, 2) + '\n')
  }

  if (noZip) {
    console.log(`打包完成：${APP_DIR}（--no-zip，未生成便携版 zip）`)
    return
  }

  console.log('4) 打包便携版 zip ...')
  // `tar -a` picks the zip format from the extension (bsdtar on macOS and Windows); Linux falls back to zip(1).
  if (process.platform === 'linux') {
    execFileSync('zip', ['-q', '-r', ZIP_PATH, path.basename(APP_DIR)], { cwd: OUT_DIR })
  } else {
    execFileSync('tar', ['-a', '-c', '-f', ZIP_PATH, path.basename(APP_DIR)], { cwd: OUT_DIR })
  }

  const sizeMb = (fs.statSync(ZIP_PATH).size / 1024 / 1024).toFixed(1)
  console.log(`打包完成：${APP_DIR}`)
  console.log(`便携版安装包：${ZIP_PATH} (${sizeMb} MB)`)
}

main().catch((err) => {
  console.error(`[pack-win-app] ${err?.message || err}`)
  process.exit(1)
})
