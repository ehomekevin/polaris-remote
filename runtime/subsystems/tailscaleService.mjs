import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { rankDirectCandidateUrls } from '../../shared/directConnect.mjs'
import { parseTailscaleStatusJson } from '../../shared/tailscale.mjs'

const execFileAsync = promisify(execFile)

const KNOWN_TAILSCALE_PATHS = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
  'C:\\Program Files\\Tailscale\\tailscale.exe',
]

export function resolveTailscaleBinary() {
  for (const candidate of KNOWN_TAILSCALE_PATHS) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // ignore access errors
    }
  }
  return process.platform === 'win32' ? 'tailscale.exe' : 'tailscale'
}

async function probeHealthEndpoint(healthUrl, timeoutMs = 1200) {
  if (!healthUrl) {
    return { reachable: false, rttMs: null, payload: null }
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.max(300, Number(timeoutMs) || 1200))
  const startedAt = Date.now()
  try {
    const res = await fetch(healthUrl, { signal: ctrl.signal })
    const rttMs = Math.max(1, Date.now() - startedAt)
    if (!res.ok) {
      return { reachable: false, rttMs, payload: null }
    }
    let payload = null
    try {
      payload = await res.json()
    } catch {
      payload = null
    }
    const isPolaris = Boolean(payload && (payload.ok === true || payload.service === 'easyremote-signaling' || payload.protocol))
    return { reachable: isPolaris, rttMs, payload }
  } catch {
    return { reachable: false, rttMs: null, payload: null }
  } finally {
    clearTimeout(timer)
  }
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length)
  let nextIdx = 0
  const workerCount = Math.max(1, Math.min(limit, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const cur = nextIdx
        nextIdx += 1
        results[cur] = await fn(items[cur], cur)
      }
    })
  )
  return results
}

/**
 * Inspects local Tailscale status via CLI (`tailscale status --json`) and optionally probes
 * online peers for running Polaris instances on `polarisPort`.
 */
export async function getTailscaleStatus({
  polarisPort = 9446,
  probePolaris = false,
  timeoutMs = 2500,
  probeTimeoutMs = 1200,
} = {}, run = execFileAsync) {
  const bin = resolveTailscaleBinary()
  let stdout = ''
  try {
    const res = await run(bin, ['status', '--json'], {
      timeout: Math.max(500, Number(timeoutMs) || 2500),
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      // Finder launches have no terminal. Without this flag the macOS app can open its GUI instead of printing JSON.
      env: process.platform === 'darwin' ? { ...process.env, TAILSCALE_BE_CLI: '1' } : process.env,
    })
    stdout = String(res.stdout || '')
  } catch (err) {
    if (err && (err.code === 'ENOENT' || /ENOENT/i.test(String(err.message || '')))) {
      return {
        ok: true,
        installed: false,
        running: false,
        backendState: 'NotInstalled',
        tailnetName: '',
        magicDnsSuffix: '',
        self: null,
        peers: [],
      }
    }
    if (err && typeof err.stdout === 'string' && err.stdout.trim().startsWith('{')) {
      stdout = err.stdout
    } else {
      return {
        ok: true,
        installed: true,
        running: false,
        backendState: 'Error',
        tailnetName: '',
        magicDnsSuffix: '',
        self: null,
        peers: [],
        error: String(err?.message || 'tailscale status failed'),
      }
    }
  }

  let parsed
  try {
    parsed = parseTailscaleStatusJson(stdout, { polarisPort })
    if (!parsed.ok || parsed.backendState === 'Unknown') throw new Error('Missing Tailscale backend state')
  } catch (err) {
    return {
      ok: true,
      installed: true,
      running: false,
      backendState: 'ParseError',
      tailnetName: '',
      magicDnsSuffix: '',
      self: null,
      peers: [],
      error: String(err?.message || 'Failed to parse tailscale status --json'),
    }
  }

  let peers = parsed.peers || []
  if (probePolaris && parsed.running && peers.length > 0) {
    peers = await mapWithConcurrency(peers, 6, async (peer) => {
      if (!peer.online || !peer.polarisHealthUrl) {
        return { ...peer, polarisReachable: false }
      }
      const probe = await probeHealthEndpoint(peer.polarisHealthUrl, probeTimeoutMs)
      if (!probe.reachable) {
        return { ...peer, polarisReachable: false }
      }
      const hostPeer = probe.payload?.hostPeer || null
      return {
        ...peer,
        polarisReachable: true,
        polarisRttMs: probe.rttMs,
        ...(hostPeer?.name ? { polarisName: String(hostPeer.name) } : {}),
        ...(hostPeer?.fingerprint ? { polarisFingerprint: String(hostPeer.fingerprint) } : {}),
        ...(hostPeer?.workspaceId ? { polarisWorkspaceId: String(hostPeer.workspaceId) } : {}),
        ...(hostPeer?.clientId ? { polarisClientId: String(hostPeer.clientId) } : {}),
      }
    })
  }

  return {
    ok: true,
    installed: true,
    backendState: parsed.backendState,
    running: parsed.running,
    tailnetName: parsed.tailnetName,
    magicDnsSuffix: parsed.magicDnsSuffix,
    self: parsed.self,
    peers,
  }
}

/**
 * Probes candidate direct WebSocket endpoints in parallel via `/health` and picks the fastest reachable one.
 */
export async function probeDirectEndpoints(
  endpoints = [],
  { timeoutMs = 1300, preferLanFirst = false } = {}
) {
  const candidates = rankDirectCandidateUrls(endpoints, { preferLanFirst })
  if (!candidates.length) {
    return { ok: true, results: [], fastest: null }
  }

  const probed = await mapWithConcurrency(candidates, 6, async (cand, index) => {
    const probe = await probeHealthEndpoint(cand.healthUrl, timeoutMs)
    const hostPeer = probe.payload?.hostPeer || null
    return {
      ...cand,
      rankIndex: index,
      reachable: probe.reachable,
      rttMs: probe.rttMs,
      ...(hostPeer ? { hostPeer } : {}),
    }
  })

  const results = [...probed].sort((a, b) => {
    if (a.reachable !== b.reachable) return a.reachable ? -1 : 1
    if (a.reachable && b.reachable) {
      if (a.rankIndex !== b.rankIndex) return a.rankIndex - b.rankIndex
      return (a.rttMs ?? 99999) - (b.rttMs ?? 99999)
    }
    return a.rankIndex - b.rankIndex
  })

  const fastest = results.find((r) => r.reachable) || null
  return { ok: true, results, fastest }
}
