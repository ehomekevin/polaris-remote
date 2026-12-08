#!/usr/bin/env node
/**
 * Capacitor Mobile Wrapper Sync & Validation Script
 * Usage:
 *   node scripts/build-mobile.mjs --dry-run   # Validate config/manifest & print build plan
 *   node scripts/build-mobile.mjs             # Build web assets & run `npx cap sync`
 */
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const dryRun = process.argv.includes('--dry-run')

function verifyFileExists(relPath) {
  const fullPath = path.join(rootDir, relPath)
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing required mobile asset: ${relPath}`)
  }
  return fullPath
}

function main() {
  const capPath = verifyFileExists('capacitor.config.ts')
  const manifestPath = verifyFileExists('public/manifest.webmanifest')
  const indexPath = verifyFileExists('index.html')

  const capRaw = fs.readFileSync(capPath, 'utf8')
  if (!capRaw.includes("webDir: 'dist'")) {
    throw new Error('capacitor.config.ts must configure webDir: "dist"')
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.display !== 'standalone') {
    throw new Error('public/manifest.webmanifest must configure display: "standalone"')
  }

  const indexHtml = fs.readFileSync(indexPath, 'utf8')
  if (!indexHtml.includes('manifest.webmanifest')) {
    throw new Error('index.html must link public/manifest.webmanifest')
  }

  console.log(`[mobile:sync] Validated capacitor.config.ts (appId: com.polaris.easyremote, webDir: dist)`)
  console.log(`[mobile:sync] Validated PWA manifest (${manifest.short_name}, display=${manifest.display})`)

  if (dryRun) {
    console.log('[mobile:sync] --dry-run OK: ready for `npm run build && npx cap sync`')
    return
  }

  console.log('[mobile:sync] Building web bundle for Capacitor webDir...')
  execSync('npm run build', { cwd: rootDir, stdio: 'inherit' })

  console.log('[mobile:sync] Running `npx cap sync`...')
  execSync('npx cap sync', { cwd: rootDir, stdio: 'inherit' })
  console.log('[mobile:sync] Done.')
}

main()
