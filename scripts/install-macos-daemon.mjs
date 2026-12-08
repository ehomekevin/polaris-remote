#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import {
  DAEMON_LABEL,
  DAEMON_PLIST_PATH,
  buildLaunchDaemonPlist,
  parseLaunchctlStatus,
} from '../shared/unattendedDaemon.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    action: 'dry-run',
    nodeBin: process.execPath || '/opt/homebrew/bin/node',
    appRoot: REPO_ROOT,
    logDir: '/var/log/polaris-remote',
    label: DAEMON_LABEL,
    plistPath: DAEMON_PLIST_PATH,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') opts.action = 'dry-run'
    else if (arg === '--status') opts.action = 'status'
    else if (arg === '--install') opts.action = 'install'
    else if (arg === '--uninstall') opts.action = 'uninstall'
    else if (arg === '--node-bin' && argv[i + 1]) opts.nodeBin = argv[++i]
    else if (arg === '--app-root' && argv[i + 1]) opts.appRoot = argv[++i]
    else if (arg === '--log-dir' && argv[i + 1]) opts.logDir = argv[++i]
    else if (arg === '--label' && argv[i + 1]) opts.label = argv[++i]
    else if (arg === '--plist-path' && argv[i + 1]) opts.plistPath = argv[++i]
  }
  return opts
}

function queryDaemonStatus(label, plistPath) {
  const fileExists = fs.existsSync(plistPath)
  if (process.platform !== 'darwin') {
    return {
      ok: true,
      platform: process.platform,
      label,
      plistPath,
      plistExists: fileExists,
      installed: fileExists,
      running: false,
      pid: null,
      lastExitCode: null,
    }
  }
  let raw = ''
  try {
    raw = execFileSync('launchctl', ['print', `system/${label}`], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    raw = String(err?.stdout || '')
  }
  const parsed = parseLaunchctlStatus(raw, { label })
  return {
    ok: true,
    platform: process.platform,
    label,
    plistPath,
    plistExists: fileExists,
    installed: fileExists || parsed.installed,
    running: parsed.running,
    pid: parsed.pid,
    lastExitCode: parsed.lastExitCode,
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const plistXml = buildLaunchDaemonPlist({
    label: opts.label,
    nodeBin: opts.nodeBin,
    appRoot: opts.appRoot,
    logDir: opts.logDir,
  })

  if (opts.action === 'status') {
    const status = queryDaemonStatus(opts.label, opts.plistPath)
    console.log(JSON.stringify(status, null, 2))
    return
  }

  if (opts.action === 'dry-run') {
    const status = queryDaemonStatus(opts.label, opts.plistPath)
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'dry-run',
          status,
          previewPlistLength: plistXml.length,
        },
        null,
        2
      )
    )
    console.log(plistXml)
    return
  }

  if (process.platform !== 'darwin') {
    console.error(`[install-macos-daemon] Refusing --${opts.action} on non-darwin platform: ${process.platform}`)
    process.exit(1)
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : -1
  if (uid !== 0) {
    console.error(
      `[install-macos-daemon] Root privileges required to write ${opts.plistPath}. Re-run with sudo:\n  sudo node scripts/install-macos-daemon.mjs --${opts.action}`
    )
    process.exit(1)
  }

  if (opts.action === 'uninstall') {
    try {
      execFileSync('launchctl', ['bootout', `system/${opts.label}`], { stdio: 'ignore', timeout: 5000 })
    } catch {
      // ignore if not loaded
    }
    if (fs.existsSync(opts.plistPath)) {
      fs.unlinkSync(opts.plistPath)
    }
    console.log(JSON.stringify({ ok: true, action: 'uninstall', label: opts.label, plistPath: opts.plistPath }))
    return
  }

  if (opts.action === 'install') {
    fs.mkdirSync(path.dirname(opts.plistPath), { recursive: true })
    fs.mkdirSync(opts.logDir, { recursive: true })
    fs.writeFileSync(opts.plistPath, plistXml, { encoding: 'utf8', mode: 0o644 })
    try {
      execFileSync('launchctl', ['bootout', `system/${opts.label}`], { stdio: 'ignore', timeout: 5000 })
    } catch {
      // ignore if not previously loaded
    }
    execFileSync('launchctl', ['bootstrap', 'system', opts.plistPath], { stdio: 'inherit', timeout: 8000 })
    console.log(
      JSON.stringify({
        ok: true,
        action: 'install',
        label: opts.label,
        plistPath: opts.plistPath,
        status: queryDaemonStatus(opts.label, opts.plistPath),
      })
    )
  }
}

main()
