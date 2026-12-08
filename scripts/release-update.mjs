#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_PATHS } from '../shared/protocol.mjs'
import {
  PRODUCTION_UPDATE_ED25519_PUBKEY_HEX,
  deriveEd25519PublicKeyHex,
  signUpdateManifest,
  verifyUpdateManifest,
} from '../shared/updateManifest.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const UPDATE_MANIFEST_CJS = path.join(REPO_ROOT, 'shared', 'updateManifest.cjs')

function loadPrivateReleaseEnv() {
  const envPath = expandHome(String(process.env.POLARIS_RELEASE_ENV || path.join(os.homedir(), '.polaris-release', 'release.env')))
  if (!fs.existsSync(envPath)) return
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key && !process.env[key]) {
      process.env[key] = val
    }
  }
}

function getEffectivePubkeyHex() {
  return String(process.env.POLARIS_UPDATE_PUBKEY_HEX || PRODUCTION_UPDATE_ED25519_PUBKEY_HEX || '')
    .trim()
    .toLowerCase()
}

function parseFlags(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      out._.push(token)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) {
      out[key] = true
    } else {
      out[key] = next
      i += 1
    }
  }
  return out
}

function expandHome(p) {
  if (!p) return p
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function assertOutsideRepo(targetPath) {
  const resolved = path.resolve(targetPath)
  const rel = path.relative(REPO_ROOT, resolved)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new Error(`Security violation: private key path must stay outside repo (${resolved})`)
  }
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let bytesRead = 0
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead))
    }
    return hash.digest('hex').toLowerCase()
  } finally {
    fs.closeSync(fd)
  }
}

function writePubkeyToShared(pubHex) {
  const releaseEnvPath = expandHome(
    String(process.env.POLARIS_RELEASE_ENV || path.join(os.homedir(), '.polaris-release', 'release.env'))
  )
  assertOutsideRepo(releaseEnvPath)
  fs.mkdirSync(path.dirname(releaseEnvPath), { recursive: true, mode: 0o700 })
  const existing = fs.existsSync(releaseEnvPath) ? fs.readFileSync(releaseEnvPath, 'utf8') : ''
  const lines = existing ? existing.split(/\r?\n/) : []
  let replaced = false
  const nextLines = lines.map((line) => {
    if (line.startsWith('POLARIS_UPDATE_PUBKEY_HEX=')) {
      replaced = true
      return `POLARIS_UPDATE_PUBKEY_HEX=${pubHex}`
    }
    return line
  })
  if (!replaced) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') nextLines.push('')
    nextLines.push(`POLARIS_UPDATE_PUBKEY_HEX=${pubHex}`)
  }
  fs.writeFileSync(releaseEnvPath, `${nextLines.join('\n').replace(/\n*$/, '\n')}`, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(releaseEnvPath, 0o600)
}

async function cmdKeygen(flags) {
  const keyOut = path.resolve(
    expandHome(String(flags['key-out'] || path.join(os.homedir(), '.polaris-release', 'update-signing.key')))
  )
  assertOutsideRepo(keyOut)

  if (fs.existsSync(keyOut) && !flags.force) {
    const existingPem = fs.readFileSync(keyOut, 'utf8')
    const pubHex = deriveEd25519PublicKeyHex(existingPem)
    fs.chmodSync(keyOut, 0o600)
    if (flags['write-pubkey']) writePubkeyToShared(pubHex)
    console.log(JSON.stringify({ ok: true, reused: true, keyPath: keyOut, publicKeyHex: pubHex }, null, 2))
    return
  }

  const { privateKey } = crypto.generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const pubHex = deriveEd25519PublicKeyHex(privatePem)

  fs.mkdirSync(path.dirname(keyOut), { recursive: true, mode: 0o700 })
  fs.writeFileSync(keyOut, privatePem, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(keyOut, 0o600)

  if (flags['write-pubkey']) {
    writePubkeyToShared(pubHex)
  }

  console.log(JSON.stringify({ ok: true, reused: false, keyPath: keyOut, publicKeyHex: pubHex }, null, 2))
}

async function cmdSign(flags) {
  const version = String(flags.version || '').trim()
  const minSupported = String(flags['min-supported'] || version).trim()
  const dmgPath = path.resolve(expandHome(String(flags.dmg || '')))
  const downloadUrl = String(flags['download-url'] || '').trim()
  const releaseNotes = String(flags.notes || '').trim()
  const keyPath = path.resolve(
    expandHome(String(flags.key || path.join(os.homedir(), '.polaris-release', 'update-signing.key')))
  )
  const outPath = flags.out ? path.resolve(expandHome(String(flags.out))) : ''
  const publishedAt = flags['published-at'] ? Number(flags['published-at']) : Date.now()
  // Optional Windows NSIS installer, signed into the manifest's platforms map (second signature).
  const winInstaller = flags['win-installer'] ? path.resolve(expandHome(String(flags['win-installer']))) : ''
  const winDownloadUrl = String(flags['win-download-url'] || '').trim()

  if (!version || !dmgPath || !downloadUrl) {
    throw new Error('Usage: release-update.mjs sign --version <X.Y.Z> --dmg <path> --download-url <https://...> [--win-installer <Setup.exe> --win-download-url <https://...>] [--notes "..."] [--min-supported <X.Y.Z>] [--key <pem>] [--out <manifest.json>]')
  }
  if (Boolean(winInstaller) !== Boolean(winDownloadUrl)) {
    throw new Error('--win-installer and --win-download-url go together')
  }
  if (winInstaller && !fs.existsSync(winInstaller)) throw new Error(`Windows installer not found: ${winInstaller}`)
  if (winInstaller && !path.basename(winInstaller).includes(`-${version}-`)) {
    throw new Error(`Windows installer ${path.basename(winInstaller)} is not version ${version}`)
  }
  assertOutsideRepo(keyPath)
  if (!fs.existsSync(dmgPath)) throw new Error(`DMG not found: ${dmgPath}`)
  if (!fs.existsSync(keyPath)) throw new Error(`Signing key not found: ${keyPath}`)

  const privatePem = fs.readFileSync(keyPath, 'utf8')
  const derivedPub = deriveEd25519PublicKeyHex(privatePem)
  const dmgSha256 = sha256FileSync(dmgPath)

  const manifest = signUpdateManifest(
    {
      purpose: 'update',
      latestVersion: version,
      minSupportedVersion: minSupported,
      releaseNotes,
      downloadUrl,
      dmgSha256,
      publishedAt,
    },
    privatePem,
    winInstaller
      ? { platforms: { 'win32-x64': { kind: 'nsis', downloadUrl: winDownloadUrl, sha256: sha256FileSync(winInstaller) } } }
      : {}
  )

  const expectedPub = getEffectivePubkeyHex()
  const checkPub = expectedPub || derivedPub
  const verified = verifyUpdateManifest(manifest, { publicKeyHex: checkPub })
  if (!verified.ok) {
    throw new Error(`Signed manifest self-verification failed: ${verified.reason}`)
  }
  if (expectedPub && expectedPub !== derivedPub) {
    throw new Error('Private signing key does not match POLARIS_UPDATE_PUBKEY_HEX')
  }

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  }
  console.log(JSON.stringify({ ok: true, outPath: outPath || null, dmgSha256, publicKeyHex: derivedPub, manifest }, null, 2))
}

async function cmdPublish(flags) {
  const manifestPath = path.resolve(expandHome(String(flags.manifest || '')))
  const endpoint = String(flags.endpoint || process.env.POLARIS_ENDPOINT || '').replace(/\/+$/, '')
  const dryRun = !flags.yes
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw new Error('Usage: release-update.mjs publish --manifest <manifest.json> --endpoint <https://...> [--token <adminToken>] [--yes]')
  }
  if (!endpoint) {
    throw new Error('Missing release endpoint: pass --endpoint <https://...> or set POLARIS_ENDPOINT')
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const pubHex = getEffectivePubkeyHex()
  const localVer = verifyUpdateManifest(manifest, pubHex ? { publicKeyHex: pubHex } : {})
  if (!localVer.ok) {
    throw new Error(`Manifest failed local Ed25519 verification: ${localVer.reason}`)
  }

  const publishUrl = `${endpoint}${API_PATHS.ADMIN_UPDATE_PUBLISH}`
  const fetchUrl = `${endpoint}${API_PATHS.UPDATE_MANIFEST}`

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          publishUrl,
          fetchUrl,
          latestVersion: localVer.payload.latestVersion,
          dmgSha256: localVer.payload.dmgSha256,
          note: 'Pass --yes with POLARIS_ADMIN_TOKEN or EASYREMOTE_AUTH_TOKEN to publish live.',
        },
        null,
        2
      )
    )
    return
  }

  const token = String(flags.token || process.env.POLARIS_ADMIN_TOKEN || process.env.EASYREMOTE_AUTH_TOKEN || '').trim()
  if (!token) {
    throw new Error('Missing admin publish token (--token or POLARIS_ADMIN_TOKEN / EASYREMOTE_AUTH_TOKEN)')
  }

  const postRes = await fetch(publishUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ manifest }),
  })
  const postBody = await postRes.json().catch(() => ({}))
  if (!postRes.ok || !postBody.ok) {
    throw new Error(`Publish rejected (HTTP ${postRes.status}): ${postBody.error || JSON.stringify(postBody)}`)
  }

  const getRes = await fetch(fetchUrl, { headers: { 'Cache-Control': 'no-cache' } })
  const getBody = await getRes.json().catch(() => ({}))
  if (!getRes.ok || !getBody.ok || !getBody.manifest) {
    throw new Error(`Post-publish verification fetch failed (HTTP ${getRes.status})`)
  }

  const liveVer = verifyUpdateManifest(getBody.manifest, pubHex ? { publicKeyHex: pubHex } : {})
  if (!liveVer.ok || liveVer.payload.latestVersion !== localVer.payload.latestVersion || liveVer.payload.dmgSha256 !== localVer.payload.dmgSha256) {
    throw new Error(`Live manifest mismatch after publish (${liveVer.reason || 'version-mismatch'})`)
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        published: true,
        endpoint,
        latestVersion: liveVer.payload.latestVersion,
        dmgSha256: liveVer.payload.dmgSha256,
        publishedAt: liveVer.payload.publishedAt,
      },
      null,
      2
    )
  )
}

async function main() {
  loadPrivateReleaseEnv()
  const [sub, ...rest] = process.argv.slice(2)
  const flags = parseFlags(rest)
  if (sub === 'keygen') await cmdKeygen(flags)
  else if (sub === 'sign') await cmdSign(flags)
  else if (sub === 'publish') await cmdPublish(flags)
  else {
    console.error('Usage: release-update.mjs <keygen|sign|publish> [flags]')
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(`[release-update] ${err?.message || err}`)
  process.exit(1)
})
