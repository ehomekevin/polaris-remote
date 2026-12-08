#!/usr/bin/env node
// Builds the Windows NSIS installer: dist-app/Polaris-<version>-Setup-<arch>.exe plus a .sha256 file for the
// update manifest. Runs on Windows (GitHub Actions windows-latest, or the test machine): writing the exe icon and
// version resource needs rcedit and signing needs PowerShell, both native there.
//
//   1. scripts/pack-win-app.mjs --no-zip   assemble dist-app/Polaris-win32-<arch> (release env, edition, helpers)
//   2. rcedit                              Polaris icon, product name and version on Polaris.exe
//   3. scripts/win-sign.cjs                Authenticode-sign Polaris.exe (skipped without a certificate)
//   4. electron-builder --prepackaged      NSIS installer from that directory (electron-builder.win.yml), which
//                                          signs the installer and uninstaller through the same hook
//
// Usage: node scripts/build-win-installer.mjs [--skip-build] [--arch x64|arm64]
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const archIdx = args.indexOf('--arch')
const ARCH = archIdx >= 0 ? String(args[archIdx + 1] || '') : 'x64'
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
const APP_DIR = path.join(ROOT, 'dist-app', `Polaris-win32-${ARCH}`)
const EXE = path.join(APP_DIR, 'Polaris.exe')
const SETUP = path.join(ROOT, 'dist-app', `Polaris-${VERSION}-Setup-${ARCH}.exe`)

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('Windows 安装包需要在 Windows 上构建（GitHub Actions windows-latest 或测试机）')
  }

  console.log('== 1/4 组装应用目录')
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-win-app.mjs'), '--no-zip', ...args], {
    cwd: ROOT,
    stdio: 'inherit',
  })

  console.log('== 2/4 写入 exe 图标与版本信息')
  const { rcedit } = await import('rcedit')
  await rcedit(EXE, {
    icon: path.join(ROOT, 'build', 'icon.ico'),
    'file-version': VERSION,
    'product-version': VERSION,
    'version-string': {
      ProductName: 'Polaris',
      FileDescription: 'Polaris',
      CompanyName: 'Polaris',
      LegalCopyright: 'Copyright © Polaris',
      InternalFilename: 'Polaris',
      OriginalFilename: 'Polaris.exe',
    },
  })

  console.log('== 3/4 签名 Polaris.exe')
  require('./win-sign.cjs').signFile(EXE)

  console.log('== 4/4 生成 NSIS 安装包')
  fs.rmSync(SETUP, { force: true })
  const { build, Platform, Arch } = require('electron-builder')
  await build({
    targets: Platform.WINDOWS.createTarget('nsis', Arch[ARCH]),
    prepackaged: APP_DIR,
    config: path.join(ROOT, 'electron-builder.win.yml'),
    publish: 'never',
  })
  if (!fs.existsSync(SETUP)) throw new Error(`没有生成 ${SETUP}`)

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(SETUP)).digest('hex')
  fs.writeFileSync(`${SETUP}.sha256`, `${sha256}  ${path.basename(SETUP)}\n`)
  const sizeMb = (fs.statSync(SETUP).size / 1024 / 1024).toFixed(1)
  console.log(`安装包：${SETUP} (${sizeMb} MB)`)
  console.log(`SHA-256：${sha256}`)
}

main().catch((err) => {
  console.error(`[build-win-installer] ${err?.stack || err}`)
  process.exit(1)
})
