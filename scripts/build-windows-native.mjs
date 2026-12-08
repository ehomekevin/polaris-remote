#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const WIN_DIR = path.join(REPO_ROOT, 'native', 'windows')
const BUILD_DIR = path.join(WIN_DIR, 'build')
const BIN_DIR = path.join(REPO_ROOT, 'native', 'bin')

function verifyWinSources() {
  const engineSrc = path.join(WIN_DIR, 'EasyRemoteWinEngine.cpp')
  const inputSrc = path.join(WIN_DIR, 'EasyRemoteWinInput.cpp')
  const cmakeSrc = path.join(WIN_DIR, 'CMakeLists.txt')

  const checks = [
    { file: engineSrc, symbols: ['DuplicateOutput', 'MFStartup', 'MFVideoFormat_H264', 'MFVideoFormat_HEVC'] },
    { file: inputSrc, symbols: ['SendInput', 'OpenInputDesktop', 'GetCursorInfo', 'IAudioEndpointVolume'] },
    { file: cmakeSrc, symbols: ['easyremote-win-engine', 'easyremote-win-input'] },
  ]

  const results = []
  for (const item of checks) {
    if (!fs.existsSync(item.file)) {
      throw new Error(`Missing required Windows native source: ${item.file}`)
    }
    const content = fs.readFileSync(item.file, 'utf8')
    for (const sym of item.symbols) {
      if (!content.includes(sym)) {
        throw new Error(`Symbol ${sym} missing in ${path.basename(item.file)}`)
      }
    }
    results.push({
      file: path.relative(REPO_ROOT, item.file),
      bytes: Buffer.byteLength(content, 'utf8'),
      verifiedSymbols: item.symbols,
    })
  }
  return results
}

function main() {
  const dryRun = process.argv.includes('--dry-run')
  const sourceChecks = verifyWinSources()

  const plan = {
    ok: true,
    platform: process.platform,
    dryRun,
    sourceDir: path.relative(REPO_ROOT, WIN_DIR),
    buildDir: path.relative(REPO_ROOT, BUILD_DIR),
    outputBinaries: [
      path.relative(REPO_ROOT, path.join(BIN_DIR, 'easyremote-win-engine.exe')),
      path.relative(REPO_ROOT, path.join(BIN_DIR, 'easyremote-win-input.exe')),
    ],
    sourceChecks,
  }

  if (dryRun || process.platform !== 'win32') {
    console.log(JSON.stringify(plan, null, 2))
    if (!dryRun && process.platform !== 'win32') {
      console.log('[build-windows-native] Non-Windows host detected; verified C++ sources without invoking MSVC/CMake.')
    }
    return
  }

  fs.mkdirSync(BIN_DIR, { recursive: true })
  execFileSync('cmake', ['-S', WIN_DIR, '-B', BUILD_DIR], { stdio: 'inherit' })
  execFileSync('cmake', ['--build', BUILD_DIR, '--config', 'Release'], { stdio: 'inherit' })
  console.log(JSON.stringify({ ...plan, built: true }, null, 2))
}

main()
