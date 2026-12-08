import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const BASE_DIR = process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote')
const CONFIG_FILE = path.join(BASE_DIR, 'config.json')
const DEVICE_PREFS_FILE = path.join(BASE_DIR, 'device_preferences.json')
const SECRETS_FILE = path.join(BASE_DIR, 'secrets.enc')

let cachedMachineUuid = null

/**
 * Resolve hardware UUID on macOS (mirrors UserDefaultsEncryptor.getMachineUUID),
 * with deterministic fallback on non-macOS hosts.
 */
export function getMachineUuid() {
  if (cachedMachineUuid) return cachedMachineUuid
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 1500,
      })
      const match = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)
      if (match?.[1]) {
        cachedMachineUuid = match[1]
        return cachedMachineUuid
      }
    } catch {
      // fall through to deterministic host fallback
    }
  }
  cachedMachineUuid = crypto
    .createHash('sha256')
    .update(`${os.hostname()}|${os.homedir()}|${os.arch()}|easyremote`)
    .digest('hex')
  return cachedMachineUuid
}

function tryWindowsDpapiProtect(plainText) {
  if (process.platform !== 'win32' || !plainText) return ''
  try {
    const b64In = Buffer.from(String(plainText), 'utf8').toString('base64')
    const script = [
      'Add-Type -AssemblyName System.Security;',
      `$b=[Convert]::FromBase64String('${b64In}');`,
      '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[Convert]::ToBase64String($p)',
    ].join(' ')
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    }).trim()
    if (!out) return ''
    dpapiPlainCache.set(out, String(plainText))
    return `dpapi:${out}`
  } catch {
    return ''
  }
}

// DPAPI runs in a PowerShell child (~0.3-1 s cold, longer under antivirus scanning or a busy login). An empty result
// makes callers treat the secret as lost; loadOrCreateDeviceIdentity then mints and saves a new device key, which
// silently breaks every trust relationship. So: remember results for the process lifetime (the ciphertext names the
// plaintext, and the device key is read on every system-info call), give the cold start a generous timeout, and retry
// once before giving up.
const DPAPI_UNPROTECT_TIMEOUTS_MS = [8000, 15000]
const dpapiPlainCache = new Map()

function tryWindowsDpapiUnprotect(dpapiPayload) {
  if (process.platform !== 'win32' || !String(dpapiPayload).startsWith('dpapi:')) return ''
  const rawB64 = String(dpapiPayload).slice('dpapi:'.length).trim()
  if (!/^[A-Za-z0-9+/=]+$/.test(rawB64)) return ''
  const cached = dpapiPlainCache.get(rawB64)
  if (cached !== undefined) return cached
  const script = [
    'Add-Type -AssemblyName System.Security;',
    `$p=[Convert]::FromBase64String('${rawB64}');`,
    '$b=[System.Security.Cryptography.ProtectedData]::Unprotect($p,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[System.Text.Encoding]::UTF8.GetString($b)',
  ].join(' ')
  for (const timeout of DPAPI_UNPROTECT_TIMEOUTS_MS) {
    try {
      const plain = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
        encoding: 'utf8',
        timeout,
        windowsHide: true,
      }).replace(/\r?\n$/, '')
      if (plain) {
        dpapiPlainCache.set(rawB64, plain)
        return plain
      }
    } catch {
      // retry once with the longer timeout
    }
  }
  return ''
}

export function getCredentialBackendInfo() {
  if (process.platform === 'darwin') {
    return { platform: 'darwin', backend: 'darwin-aes-hardware-uuid', osNativeProtected: true }
  }
  if (process.platform === 'win32') {
    return { platform: 'win32', backend: 'win32-dpapi', osNativeProtected: true }
  }
  let hasSecretTool = false
  try {
    execFileSync('which', ['secret-tool'], { timeout: 1000 })
    hasSecretTool = true
  } catch {
    hasSecretTool = false
  }
  return {
    platform: process.platform,
    backend: hasSecretTool ? 'linux-secret-service' : 'aes-256-gcm-fallback',
    osNativeProtected: hasSecretTool,
  }
}

function deriveAesKey() {
  return crypto
    .createHash('sha256')
    .update(`easyremote-v2:${getMachineUuid()}`)
    .digest()
}

export function encryptSecret(plainText) {
  if (!plainText) return ''
  if (process.platform === 'win32') {
    const dpapi = tryWindowsDpapiProtect(plainText)
    if (dpapi) return dpapi
  }
  const key = deriveAesKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

export function decryptSecret(sealedBase64) {
  if (!sealedBase64) return ''
  if (String(sealedBase64).startsWith('dpapi:')) {
    return tryWindowsDpapiUnprotect(sealedBase64)
  }
  try {
    const raw = Buffer.from(sealedBase64, 'base64')
    if (raw.length < 28) return ''
    const iv = raw.subarray(0, 12)
    const tag = raw.subarray(12, 28)
    const enc = raw.subarray(28)
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveAesKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}

export function ensureDataDirectories() {
  for (const sub of ['', 'logs', 'resume', 'transfers']) {
    const dir = sub ? path.join(BASE_DIR, sub) : BASE_DIR
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  return BASE_DIR
}

function atomicWriteJson(filePath, data) {
  ensureDataDirectories()
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export function getDataDirectoryInfo() {
  ensureDataDirectories()
  return {
    baseDir: BASE_DIR,
    configFile: CONFIG_FILE,
    devicePrefsFile: DEVICE_PREFS_FILE,
    secretsFile: SECRETS_FILE,
    machineUuid: getMachineUuid(),
  }
}

export function loadSecrets() {
  const sealed = readJsonSafe(SECRETS_FILE, {})
  let customRelayCredentials = {}
  const rawRelayCreds = decryptSecret(sealed.customRelayCredentials || '')
  if (rawRelayCreds) {
    try {
      const parsed = JSON.parse(rawRelayCreds)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        customRelayCredentials = parsed
      }
    } catch {
      customRelayCredentials = {}
    }
  }
  return {
    clientSecurityLockPassword: decryptSecret(sealed.clientSecurityLockPassword || ''),
    proxyPassword: decryptSecret(sealed.proxyPassword || ''),
    signalingToken: decryptSecret(sealed.signalingToken || ''),
    selfHostedSignalingToken: decryptSecret(sealed.selfHostedSignalingToken || ''),
    accountToken: decryptSecret(sealed.accountToken || ''),
    customRelayCredentials,
  }
}

export function saveSecrets(patch = {}) {
  const current = readJsonSafe(SECRETS_FILE, {})
  const next = { ...current }
  if (typeof patch.clientSecurityLockPassword === 'string') {
    next.clientSecurityLockPassword = patch.clientSecurityLockPassword
      ? encryptSecret(patch.clientSecurityLockPassword)
      : ''
  }
  if (typeof patch.proxyPassword === 'string') {
    next.proxyPassword = patch.proxyPassword ? encryptSecret(patch.proxyPassword) : ''
  }
  if (typeof patch.signalingToken === 'string') {
    if (patch.signalingToken.trim()) {
      next.signalingToken = encryptSecret(patch.signalingToken)
    } else if (patch.clearSignalingToken === true) {
      next.signalingToken = ''
    }
  }
  if (typeof patch.selfHostedSignalingToken === 'string') {
    if (patch.selfHostedSignalingToken.trim()) {
      next.selfHostedSignalingToken = encryptSecret(patch.selfHostedSignalingToken)
    } else if (patch.clearSelfHostedSignalingToken === true) {
      next.selfHostedSignalingToken = ''
    }
  }
  if (typeof patch.accountToken === 'string') {
    if (patch.accountToken.trim()) {
      next.accountToken = encryptSecret(patch.accountToken)
    } else if (patch.clearAccountToken === true) {
      next.accountToken = ''
    }
  }
  if (patch.customRelayCredentials && typeof patch.customRelayCredentials === 'object') {
    const serialized = JSON.stringify(patch.customRelayCredentials)
    next.customRelayCredentials =
      Object.keys(patch.customRelayCredentials).length > 0 ? encryptSecret(serialized) : ''
  }
  next.updatedAt = Date.now()
  atomicWriteJson(SECRETS_FILE, next)
}

export function loadConfig() {
  const stored = readJsonSafe(CONFIG_FILE, {})
  const secrets = loadSecrets()
  const resolvedToken = secrets.signalingToken || process.env.EASYREMOTE_AUTH_TOKEN || ''
  const nextAccount =
    stored.account && typeof stored.account === 'object'
      ? {
          ...stored.account,
          ...(secrets.accountToken ? { token: secrets.accountToken } : {}),
        }
      : stored.account
  const nextCustomRelays = Array.isArray(stored.customRelayServers)
    ? stored.customRelayServers.map((item) => {
        if (!item || typeof item !== 'object') return item
        const savedCred = item.id ? secrets.customRelayCredentials?.[item.id] : ''
        return savedCred ? { ...item, credential: savedCred } : item
      })
    : stored.customRelayServers
  return {
    ...stored,
    ...(nextAccount ? { account: nextAccount } : {}),
    ...(Array.isArray(nextCustomRelays) ? { customRelayServers: nextCustomRelays } : {}),
    ...(secrets.clientSecurityLockPassword
      ? { clientSecurityLockPassword: secrets.clientSecurityLockPassword }
      : {}),
    ...(secrets.proxyPassword ? { proxyPassword: secrets.proxyPassword } : {}),
    ...(resolvedToken ? { signalingToken: resolvedToken } : {}),
    ...(secrets.selfHostedSignalingToken ? { selfHostedSignalingToken: secrets.selfHostedSignalingToken } : {}),
  }
}

export function saveConfig(patch = {}) {
  const current = readJsonSafe(CONFIG_FILE, {})
  const sanitized = { ...current, ...patch, updatedAt: Date.now() }
  const secretPatch = {}
  if (Object.prototype.hasOwnProperty.call(patch, 'clientSecurityLockPassword')) {
    secretPatch.clientSecurityLockPassword = patch.clientSecurityLockPassword || ''
    delete sanitized.clientSecurityLockPassword
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'proxyPassword')) {
    secretPatch.proxyPassword = patch.proxyPassword || ''
    delete sanitized.proxyPassword
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'signalingToken')) {
    const incomingTok = String(patch.signalingToken || '')
    if (incomingTok.trim()) {
      secretPatch.signalingToken = incomingTok
    } else if (patch.clearSignalingToken === true) {
      secretPatch.signalingToken = ''
      secretPatch.clearSignalingToken = true
    }
    delete sanitized.signalingToken
  }
  if (patch.clearSignalingToken === true) {
    secretPatch.signalingToken = ''
    secretPatch.clearSignalingToken = true
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'selfHostedSignalingToken')) {
    const incomingSelfTok = String(patch.selfHostedSignalingToken || '')
    if (incomingSelfTok.trim()) {
      secretPatch.selfHostedSignalingToken = incomingSelfTok
    } else if (patch.clearSelfHostedSignalingToken === true) {
      secretPatch.selfHostedSignalingToken = ''
      secretPatch.clearSelfHostedSignalingToken = true
    }
    delete sanitized.selfHostedSignalingToken
  }
  if (patch.clearSelfHostedSignalingToken === true) {
    secretPatch.selfHostedSignalingToken = ''
    secretPatch.clearSelfHostedSignalingToken = true
  }
  if (Array.isArray(patch.customRelayServers)) {
    const credMap = {}
    sanitized.customRelayServers = patch.customRelayServers
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const cleanItem = { ...item }
        const cred = typeof cleanItem.credential === 'string' ? cleanItem.credential.trim() : ''
        if (cred && cleanItem.id) {
          credMap[cleanItem.id] = cred
        }
        delete cleanItem.credential
        return cleanItem
      })
    secretPatch.customRelayCredentials = credMap
  }
  if (Array.isArray(sanitized.customRelayServers)) {
    sanitized.customRelayServers = sanitized.customRelayServers.map((item) => {
      if (!item || typeof item !== 'object') return item
      const copy = { ...item }
      delete copy.credential
      return copy
    })
  }
  if (patch.account && typeof patch.account === 'object') {
    const cleanAcc = { ...patch.account }
    if (typeof cleanAcc.token === 'string' && cleanAcc.token.trim()) {
      secretPatch.accountToken = cleanAcc.token.trim()
    } else if (cleanAcc.loggedIn === false || patch.clearAccountToken === true) {
      secretPatch.accountToken = ''
      secretPatch.clearAccountToken = true
    }
    delete cleanAcc.token
    sanitized.account = cleanAcc
  } else if (patch.clearAccountToken === true) {
    secretPatch.accountToken = ''
    secretPatch.clearAccountToken = true
  }
  if (sanitized.account && typeof sanitized.account === 'object') {
    const accCopy = { ...sanitized.account }
    delete accCopy.token
    sanitized.account = accCopy
  }
  delete sanitized.clientSecurityLockPassword
  delete sanitized.proxyPassword
  delete sanitized.signalingToken
  delete sanitized.selfHostedSignalingToken
  delete sanitized.clearSignalingToken
  delete sanitized.clearAccountToken
  if (Object.keys(secretPatch).length > 0) {
    saveSecrets(secretPatch)
  }
  atomicWriteJson(CONFIG_FILE, sanitized)
  return loadConfig()
}

export function getAllDevicePreferences() {
  return readJsonSafe(DEVICE_PREFS_FILE, {})
}

export function getDevicePreferences(deviceKey) {
  if (!deviceKey) return null
  const all = getAllDevicePreferences()
  return all[String(deviceKey)] || null
}

export function setDevicePreferences(deviceKey, prefs) {
  if (!deviceKey) return null
  const all = getAllDevicePreferences()
  const key = String(deviceKey)
  all[key] = {
    ...(all[key] || {}),
    ...prefs,
    updatedAt: Date.now(),
  }
  atomicWriteJson(DEVICE_PREFS_FILE, all)
  return all[key]
}

export function hasDeviceUnlockPassword(deviceKey) {
  if (!deviceKey) return false
  const sealed = readJsonSafe(SECRETS_FILE, {})
  const map = sealed.deviceUnlockPasswords
  if (!map || typeof map !== 'object') return false
  const cipher = map[String(deviceKey)]
  return Boolean(cipher && decryptSecret(cipher))
}

export function setDeviceUnlockPassword(deviceKey, password) {
  if (!deviceKey) return { ok: false, hasPassword: false }
  const key = String(deviceKey)
  const current = readJsonSafe(SECRETS_FILE, {})
  const map =
    current.deviceUnlockPasswords && typeof current.deviceUnlockPasswords === 'object'
      ? { ...current.deviceUnlockPasswords }
      : {}
  const clean = typeof password === 'string' ? password : ''
  if (clean) {
    map[key] = encryptSecret(clean)
  } else {
    delete map[key]
  }
  current.deviceUnlockPasswords = map
  current.updatedAt = Date.now()
  atomicWriteJson(SECRETS_FILE, current)
  return { ok: true, hasPassword: Boolean(clean) }
}

export function getDeviceUnlockPassword(deviceKey) {
  if (!deviceKey) return ''
  const sealed = readJsonSafe(SECRETS_FILE, {})
  const map = sealed.deviceUnlockPasswords
  if (!map || typeof map !== 'object') return ''
  return decryptSecret(map[String(deviceKey)] || '')
}
