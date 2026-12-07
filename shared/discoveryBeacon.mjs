import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let cachedVersion = ''

/** App version from the repo/app package.json (beacons used to hard-code it). */
export function readAppVersion() {
  if (cachedVersion) return cachedVersion
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, '..', 'package.json'), 'utf8'))
    cachedVersion = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
  } catch {
    cachedVersion = '0.0.0'
  }
  return cachedVersion
}

/**
 * Single source of truth for the UDP `easyremote:beacon` reply sent by both the full signaling server and the
 * per-device LocalLanHost. Never carries account identifiers; `capabilities` lets receivers (e.g. the TV app)
 * pick a hub that actually hosts the wireless second screen and supports host-approved pairing.
 */
export function buildDiscoveryBeacon({
  version = readAppVersion(),
  hostname = '',
  deviceName,
  os: osName,
  port,
  lanIps = [],
  directEndpoints = [],
  publicKeyHex,
  fingerprint,
  workspaceId,
  clients = 0,
  sameAccountMatch = false,
  requiresAuth = false,
  isPeerHost = false,
  capabilities = {},
  // P7: fingerprint of the host's receiver-facing P-256 key, so a TV can prefer the host it pinned.
  receiverKeyFp = '',
  ts = Date.now(),
} = {}) {
  return {
    type: 'easyremote:beacon',
    service: 'easyremote-signaling',
    version,
    hostname,
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(osName !== undefined ? { os: osName } : {}),
    port,
    lanIps,
    directEndpoints,
    ...(publicKeyHex !== undefined ? { publicKeyHex } : {}),
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    clients,
    onlineAccounts: [],
    sameAccountMatch: Boolean(sameAccountMatch),
    requiresAuth: Boolean(requiresAuth),
    ...(isPeerHost ? { isPeerHost: true } : {}),
    capabilities: {
      secondScreen: true,
      secondScreenPairing: Boolean(capabilities.secondScreenPairing),
      ...(Number(capabilities.receiverTrust) > 0 ? { receiverTrust: Number(capabilities.receiverTrust) } : {}),
      // D4b: this computer takes TV remote connections on /tv-remote-ws.
      ...(Number(capabilities.tvRemote) > 0 ? { tvRemote: Number(capabilities.tvRemote) } : {}),
    },
    ...(receiverKeyFp ? { receiverKeyFp: String(receiverKeyFp) } : {}),
    ts,
  }
}
