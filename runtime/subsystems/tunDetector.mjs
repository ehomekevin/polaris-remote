/**
 * Gathers the OS facts for zero-UDP detection (shared/udpPolicy.mjs decides). One route-table read per call,
 * cached for 30 s; any failure reports 'uncertain' instead of guessing.
 */
import { execFile } from 'node:child_process'
import os from 'node:os'
import {
  detectUdpPolicy,
  parseBsdNetstatRoutes,
  parseLinuxIpRoutes,
  parseWindowsRoutePrint,
} from '../../shared/udpPolicy.mjs'

const CACHE_MS = 30_000
const TIMEOUT_MS = 1500

let cached = null
let inflight = null

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''))
    })
  })
}

async function readRouteIfaces(interfaces) {
  if (process.platform === 'darwin' || process.platform === 'freebsd') {
    const out = await run('/usr/sbin/netstat', ['-rn', '-f', 'inet'])
    return out === null ? null : parseBsdNetstatRoutes(out)
  }
  if (process.platform === 'linux') {
    const out = (await run('ip', ['-4', 'route', 'show'])) ?? (await run('/sbin/ip', ['-4', 'route', 'show']))
    return out === null ? null : parseLinuxIpRoutes(out)
  }
  if (process.platform === 'win32') {
    const out = await run('route', ['print', '-4'])
    return out === null ? null : parseWindowsRoutePrint(out, interfaces)
  }
  return null
}

export async function getUdpPolicy({ force = false } = {}) {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.result
  if (inflight) return inflight
  inflight = (async () => {
    let interfaces = {}
    try {
      interfaces = os.networkInterfaces()
    } catch {}
    let routeIfaces = null
    try {
      routeIfaces = await readRouteIfaces(interfaces)
    } catch {}
    const result = { ...detectUdpPolicy({ interfaces, routeIfaces }), checkedAt: Date.now() }
    cached = { at: Date.now(), result }
    return result
  })().finally(() => {
    inflight = null
  })
  return inflight
}
