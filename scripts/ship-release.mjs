#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PRODUCTION_UPDATE_ED25519_PUBKEY_HEX,
  deriveEd25519PublicKeyHex,
  isValidVersion,
  verifyUpdateManifest,
} from '../shared/updateManifest.mjs'
import { buildPublicObjectUrl, putObjectFile, resolveOssConfig } from '../shared/ossClient.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))

function parseFlags(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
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

function loadPrivateReleaseEnv() {
  const envPath = expandHome(
    String(process.env.POLARIS_RELEASE_ENV || path.join(os.homedir(), '.polaris-release', 'release.env'))
  )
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

const FORWARDED_BUILD_ENV_KEYS = [
  'POLARIS_SIGN_IDENTITY',
  'POLARIS_NOTARY_PROFILE',
  'POLARIS_TEAM_ID',
  'POLARIS_ENDPOINT',
  'POLARIS_UPDATE_PUBKEY_HEX',
  'VITE_DEFAULT_SIGNALING_URL',
  'VITE_ALIYUN_SIGNALING_URL',
  'VITE_TURN_URL',
]

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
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

function runOrThrow(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: { ...process.env, ...(opts.env || {}) },
  })
  if (res.status !== 0) {
    const detail = opts.capture ? `${res.stdout || ''}\n${res.stderr || ''}`.trim() : ''
    throw new Error(`${cmd} ${args.join(' ')} failed (${res.status})${detail ? `: ${detail}` : ''}`)
  }
  return res
}

function readEcsAdminToken(buildHost, ecsHost) {
  const cmd = `ssh -o BatchMode=yes ${shQuote(ecsHost)} ${shQuote("grep -E '^EASYREMOTE_AUTH_TOKEN=' /opt/easyremote/.env | head -n1 | cut -d= -f2-")}`
  const res = runOrThrow('ssh', ['-o', 'BatchMode=yes', buildHost, cmd], { capture: true })
  return String(res.stdout || '').trim()
}

/**
 * Runs build + codesign + Apple notarization + DMG packaging inside the macOS build host's active Aqua GUI session
 * via `launchctl bootstrap gui/$UID` so Developer ID keychain access succeeds without SSH errSecInternalComponent.
 */
function runBuildAndSignOnBuildHostAqua({ buildHost, remoteDir, version, zipName, dmgName, edition }) {
  const tag = `${version.replace(/\./g, '-')}-${Date.now()}`
  const label = `com.polaris.ship.${tag}`
  const runnerScript = `/tmp/polaris-ship-${tag}.sh`
  const logFile = `/tmp/polaris-ship-${tag}.log`
  const rcFile = `/tmp/polaris-ship-${tag}.rc`
  const plistPath = `$HOME/Library/LaunchAgents/${label}.plist`

  const envExports = FORWARDED_BUILD_ENV_KEYS
    .filter((k) => Boolean(String(process.env[k] || '').trim()))
    .map((k) => `export ${k}=${shQuote(String(process.env[k]).trim())}`)

  const buildCmd = [
    '#!/usr/bin/env bash',
    'set -u',
    `export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"`,
    ...envExports,
    '(',
    '  set -euo pipefail',
    `  cd ${shQuote(remoteDir)}`,
    '  npm ci --prefer-offline || npm install --prefer-offline',
    '  if [ ! -f "node_modules/electron/dist/Electron.app/Contents/Info.plist" ] || [ ! -d "node_modules/electron/dist/Electron.app/Contents/Frameworks" ]; then',
    '    ELECTRON_VER="$(node -p "require(\'./node_modules/electron/package.json\').version")"',
    '    CACHED_ZIP="$(find "$HOME/Library/Caches/electron" -name "electron-v${ELECTRON_VER}-darwin-arm64.zip" 2>/dev/null | head -n1 || true)"',
    '    rm -rf node_modules/electron/dist',
    '    if [ -n "$CACHED_ZIP" ] && [ -f "$CACHED_ZIP" ]; then',
    '      mkdir -p node_modules/electron/dist',
    '      /usr/bin/ditto -x -k "$CACHED_ZIP" node_modules/electron/dist',
    '      printf "Electron.app/Contents/MacOS/Electron" > node_modules/electron/path.txt',
    '    else',
    '      node node_modules/electron/install.js',
    '    fi',
    '  fi',
    `  POLARIS_EDITION=${shQuote(edition)} bash scripts/pack-mac-app.sh`,
    `  bash scripts/sign-notarize-mac.sh "dist-app/Polaris.app" "scripts/entitlements.mac.plist" "dist-app/${zipName}" "dist-app/${dmgName}"`,
    ')',
    'RC=$?',
    `echo "$RC" > ${shQuote(rcFile)}`,
    'exit "$RC"',
  ].join('\n')

  const launchSetup = `
cat > ${shQuote(runnerScript)} <<'EOF'
${buildCmd}
EOF
chmod 600 ${shQuote(runnerScript)}
chmod 700 ${shQuote(runnerScript)}
rm -f ${shQuote(logFile)} ${shQuote(rcFile)}
mkdir -p "$HOME/Library/LaunchAgents"
UIDN="$(id -u)"
cat > ${plistPath} <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>${runnerScript}</string></array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${logFile}</string>
  <key>StandardErrorPath</key><string>${logFile}</string>
</dict>
</plist>
PLIST
launchctl bootout "gui/$UIDN/${label}" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$UIDN" ${plistPath}
`

  console.log(`[ship-release] Launching signed build & notarization inside ${buildHost} Aqua GUI session (${label})...`)
  runOrThrow('ssh', ['-o', 'BatchMode=yes', buildHost, launchSetup])

  let exitCode = null
  const deadline = Date.now() + 25 * 60 * 1000
  let printedBytes = 0
  while (Date.now() < deadline) {
    const poll = spawnSync(
      'ssh',
      [
        '-o',
        'BatchMode=yes',
        buildHost,
        `if [ -f ${shQuote(logFile)} ]; then tail -c +${printedBytes + 1} ${shQuote(logFile)}; fi; echo "__RC__$(cat ${shQuote(rcFile)} 2>/dev/null || true)"`,
      ],
      { encoding: 'utf8' }
    )
    if (poll.status === 0 && poll.stdout) {
      const idx = poll.stdout.lastIndexOf('__RC__')
      const chunk = idx >= 0 ? poll.stdout.slice(0, idx) : poll.stdout
      const rcStr = idx >= 0 ? poll.stdout.slice(idx + 6).trim() : ''
      if (chunk.length > 0) {
        printedBytes += Buffer.byteLength(chunk, 'utf8')
        process.stdout.write(chunk)
      }
      if (rcStr !== '') {
        exitCode = Number(rcStr)
        break
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)
  }

  // Cleanup LaunchAgent & remote temp files regardless of outcome
  spawnSync(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      buildHost,
      `UIDN="$(id -u)"; launchctl bootout "gui/$UIDN/${label}" >/dev/null 2>&1 || true; rm -f ${plistPath} ${shQuote(runnerScript)}`,
    ],
    { encoding: 'utf8' }
  )

  if (exitCode !== 0) {
    throw new Error(`Remote Aqua GUI build/notarization failed with exit code ${exitCode}`)
  }
}

async function main() {
  loadPrivateReleaseEnv()
  const flags = parseFlags(process.argv.slice(2))
  const version = String(flags.version || PKG.version || '').trim()
  const hasPrivateCommercial = fs.existsSync(path.join(REPO_ROOT, 'private', 'commercial', 'index.mjs'))
  const rawEdition = String(flags.edition || process.env.POLARIS_EDITION || '')
    .trim()
    .toLowerCase()
  const releaseEdition =
    !rawEdition || rawEdition === 'auto' ? (hasPrivateCommercial ? 'commercial' : 'community') : rawEdition
  if (!['community', 'commercial'].includes(releaseEdition)) {
    throw new Error(`Invalid release edition: ${releaseEdition} (expected community|commercial)`)
  }
  if (releaseEdition === 'commercial' && !hasPrivateCommercial) {
    throw new Error('Commercial release requested, but private/commercial/index.mjs is missing')
  }
  const minSupported = String(flags['min-supported'] || '1.0.0').trim()
  const notes = String(flags.notes || `北极星 Polaris v${version} 正式签名版`).trim()
  const keyPath = path.resolve(
    expandHome(String(flags.key || path.join(os.homedir(), '.polaris-release', 'update-signing.key')))
  )
  const buildHost = String(flags['build-host'] || flags['pc102-host'] || process.env.POLARIS_BUILD_HOST || '').trim()
  const ecsHost = String(flags['ecs-host'] || process.env.POLARIS_ECS_HOST || '').trim()
  const endpoint = String(flags.endpoint || process.env.POLARIS_ENDPOINT || '').replace(/\/+$/, '')
  const remoteDir = String(flags['remote-dir'] || '~/easyremote-build').trim()
  const githubRepo = String(
    flags['github-repo'] || process.env.POLARIS_UPDATE_GITHUB_REPO || 'ehomekevin/polaris-remote'
  ).trim()
  const storageFlag = String(flags.storage || process.env.POLARIS_RELEASE_STORAGE || 'auto')
    .trim()
    .toLowerCase()
  const ossCfg = resolveOssConfig(process.env, { preferPublic: true })
  const useGithub = storageFlag === 'github'
  const useOss = !useGithub && (storageFlag === 'oss' || (storageFlag === 'auto' && ossCfg.configured))
  const resolvedStorage = useGithub ? 'github' : useOss ? 'oss' : 'ecs'
  const executeLive = Boolean(flags.yes)
  // Optional Windows NSIS installer built elsewhere (CI windows-latest or 103):
  // uploaded next to the DMG and bound into the manifest's signed platforms map.
  const winInstallerPath = flags['win-installer']
    ? path.resolve(expandHome(String(flags['win-installer'])))
    : ''

  if (storageFlag === 'oss' && !ossCfg.configured) {
    throw new Error(
      'Missing OSS release config: set POLARIS_OSS_BUCKET, POLARIS_OSS_REGION, POLARIS_OSS_ACCESS_KEY_ID, POLARIS_OSS_ACCESS_KEY_SECRET'
    )
  }
  if (!buildHost || (!useGithub && (!endpoint || (!useOss && !ecsHost)))) {
    throw new Error(
      'Missing release target config: set POLARIS_BUILD_HOST, POLARIS_ENDPOINT, and either --storage github, POLARIS_OSS_*, or POLARIS_ECS_HOST'
    )
  }
  if (useGithub && (!githubRepo || !githubRepo.includes('/'))) {
    throw new Error(`Invalid --github-repo: ${githubRepo}`)
  }
  if (!isValidVersion(version) || !isValidVersion(minSupported)) {
    throw new Error(`Invalid version/min-supported: ${version} / ${minSupported}`)
  }
  const relKey = path.relative(REPO_ROOT, keyPath)
  if (!relKey.startsWith('..') && !path.isAbsolute(relKey)) {
    throw new Error(`Signing key must be stored outside repo: ${keyPath}`)
  }
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Signing key missing: ${keyPath}. Run npm run release:keygen -- --write-pubkey first.`)
  }
  const derivedPub = deriveEd25519PublicKeyHex(fs.readFileSync(keyPath, 'utf8'))
  const embeddedPub = getEffectivePubkeyHex()
  if (!/^[a-f0-9]{64}$/.test(embeddedPub)) {
    throw new Error('POLARIS_UPDATE_PUBKEY_HEX is not set (configure ~/.polaris-release/release.env or env var)')
  }
  if (embeddedPub !== derivedPub) {
    throw new Error('Signing key does not match POLARIS_UPDATE_PUBKEY_HEX')
  }

  const dmgName = `Polaris-${version}.dmg`
  const zipName = `Polaris-macOS-arm64.zip`
  const dmgAliasName = `Polaris-macOS-arm64.dmg`
  const dmgOssKey = `${ossCfg.releasePrefix}${dmgName}`
  const dmgAliasOssKey = `${ossCfg.releasePrefix}${dmgAliasName}`
  const zipOssKey = `${ossCfg.releasePrefix}${zipName}`
  const downloadUrl = useGithub
    ? `https://github.com/${githubRepo}/releases/download/v${version}/${dmgName}`
    : useOss
      ? buildPublicObjectUrl(ossCfg, dmgOssKey)
      : `${endpoint}/downloads/${dmgName}`
  const aliasUrl = useGithub
    ? `https://github.com/${githubRepo}/releases/latest/download/${dmgAliasName}`
    : useOss
      ? buildPublicObjectUrl(ossCfg, dmgAliasOssKey)
      : `${endpoint}/downloads/${dmgAliasName}`
  const winName = winInstallerPath ? path.basename(winInstallerPath) : ''
  let winSha = ''
  if (winInstallerPath) {
    if (!fs.existsSync(winInstallerPath)) throw new Error(`Windows installer missing: ${winInstallerPath}`)
    if (!/\.exe$/i.test(winName) || !winName.includes(`-${version}-`)) {
      throw new Error(`Windows installer name must be *-${version}-*.exe, got ${winName}`)
    }
    winSha = sha256FileSync(winInstallerPath)
    const shaSidecar = `${winInstallerPath}.sha256`
    if (fs.existsSync(shaSidecar)) {
      const expected = fs.readFileSync(shaSidecar, 'utf8').trim().split(/\s+/)[0].toLowerCase()
      if (expected !== winSha) throw new Error(`Windows installer SHA-256 mismatch with ${shaSidecar}`)
    }
  }
  const winOssKey = winName ? `${ossCfg.releasePrefix}${winName}` : ''
  const winDownloadUrl = !winName
    ? ''
    : useGithub
      ? `https://github.com/${githubRepo}/releases/download/v${version}/${winName}`
      : useOss
        ? buildPublicObjectUrl(ossCfg, winOssKey)
        : `${endpoint}/downloads/${winName}`
  const localDistApp = path.join(REPO_ROOT, 'dist-app')
  const localDmgPath = path.join(localDistApp, dmgName)
  const localZipPath = path.join(localDistApp, zipName)
  const manifestOutPath = path.join(localDistApp, `manifest-${version}.json`)

  const summary = {
    mode: executeLive ? 'LIVE_EXECUTE' : 'DRY_RUN',
    edition: releaseEdition,
    storage: resolvedStorage,
    version,
    minSupported,
    notes,
    endpoint: endpoint || null,
    downloadUrl,
    aliasUrl,
    ...(winName ? { winInstaller: winInstallerPath, winDownloadUrl, winSha256: winSha } : { winInstaller: null }),
    ...(useGithub ? { githubRepo } : {}),
    ...(useOss
      ? {
          ossBucket: ossCfg.bucket,
          ossRegion: ossCfg.region || ossCfg.endpointOverride,
          releasePrefix: ossCfg.releasePrefix,
        }
      : {}),
    buildHost,
    ecsHost: ecsHost || null,
    keyPath,
    embeddedPubkeyHex: embeddedPub,
    steps: [
      `1. rsync repo -> ${buildHost}:${remoteDir}`,
      `2. Aqua GUI LaunchAgent on ${buildHost}: pack Polaris.app + codesign + Apple notarize + ULMO DMG (${dmgName}) + codesign/notarize/staple DMG`,
      `3. Pull ${dmgName} & ${zipName} to local dist-app/ and verify SHA-256 + spctl`,
      `4. Sign Ed25519 update manifest -> ${manifestOutPath}`,
      useGithub
        ? `5. Publish ${dmgName}, ${dmgAliasName}, ${zipName}, manifest-${version}.json -> GitHub Release v${version} (${githubRepo})`
        : useOss
          ? `5. Stream-upload ${dmgName}, ${dmgAliasName}, ${zipName} -> Aliyun OSS (${ossCfg.bucket}/${ossCfg.releasePrefix})`
          : `5. Upload ${dmgName}, ${dmgAliasName}, ${zipName} to ${ecsHost}:/opt/easyremote/downloads/ via ${buildHost}`,
      useGithub && !endpoint
        ? `6. Verify GitHub Release asset HTTP 200 + Range 206 + manifest signature`
        : `6. POST ${endpoint}/api/v1/admin/update/publish and verify HTTP 200 + Range 206 + Ed25519 signature`,
    ],
  }

  if (!executeLive) {
    console.log(JSON.stringify(summary, null, 2))
    console.log('\n[ship-release] Dry-run preflight passed. Re-run with --yes to execute release.')
    return
  }

  let absRemoteDir = remoteDir
  if (absRemoteDir === '~' || absRemoteDir.startsWith('~/')) {
    const homeRes = runOrThrow('ssh', ['-o', 'BatchMode=yes', buildHost, 'printf %s "$HOME"'], { capture: true })
    const remoteHome = String(homeRes.stdout || '').trim()
    if (!remoteHome) throw new Error(`Failed to resolve $HOME on ${buildHost}`)
    absRemoteDir = absRemoteDir === '~' ? remoteHome : path.posix.join(remoteHome, absRemoteDir.slice(2))
  }

  console.log(`[ship-release] 1/6 Syncing repository to ${buildHost}:${absRemoteDir}...`)
  runOrThrow('rsync', [
    '-az',
    '--delete',
    '--exclude',
    'node_modules',
    '--exclude',
    '.git',
    '--exclude',
    'dist',
    '--exclude',
    'dist-app',
    '--exclude',
    '.env',
    `${REPO_ROOT}/`,
    `${buildHost}:${absRemoteDir}/`,
  ])

  console.log(`[ship-release] 2/6 Building & notarizing (${releaseEdition}) on ${buildHost}...`)
  runBuildAndSignOnBuildHostAqua({
    buildHost,
    remoteDir: absRemoteDir,
    version,
    zipName,
    dmgName,
    edition: releaseEdition,
  })

  console.log('[ship-release] 3/6 Pulling notarized DMG/ZIP and verifying locally...')
  fs.mkdirSync(localDistApp, { recursive: true })
  runOrThrow('scp', [`${buildHost}:${absRemoteDir}/dist-app/${dmgName}`, localDmgPath])
  runOrThrow('scp', [`${buildHost}:${absRemoteDir}/dist-app/${zipName}`, localZipPath])

  const remoteShaRes = runOrThrow(
    'ssh',
    ['-o', 'BatchMode=yes', buildHost, `shasum -a 256 ${shQuote(`${absRemoteDir}/dist-app/${dmgName}`)} | awk '{print $1}'`],
    { capture: true }
  )
  const remoteSha = String(remoteShaRes.stdout || '').trim().toLowerCase()
  const localSha = sha256FileSync(localDmgPath)
  if (!remoteSha || remoteSha !== localSha) {
    throw new Error(`DMG SHA-256 mismatch after scp (${remoteSha} vs ${localSha})`)
  }
  runOrThrow('spctl', ['-a', '-t', 'open', '--context', 'context:primary-signature', '-vv', localDmgPath])

  console.log('[ship-release] 4/6 Signing Ed25519 update manifest...')
  runOrThrow('node', [
    path.join(REPO_ROOT, 'scripts', 'release-update.mjs'),
    'sign',
    '--version',
    version,
    '--min-supported',
    minSupported,
    '--dmg',
    localDmgPath,
    '--download-url',
    downloadUrl,
    '--notes',
    notes,
    '--key',
    keyPath,
    '--out',
    manifestOutPath,
    ...(winName ? ['--win-installer', winInstallerPath, '--win-download-url', winDownloadUrl] : []),
  ])

  if (useGithub) {
    console.log(`[ship-release] 5/6 Uploading release artifacts to GitHub Releases (${githubRepo} v${version})...`)
    const localAliasPath = path.join(localDistApp, dmgAliasName)
    fs.copyFileSync(localDmgPath, localAliasPath)
    const releaseTag = `v${version}`
    const relNotes = `${notes}\n\n- 文件名：\`${dmgName}\`（以及固定最新链接 \`${dmgAliasName}\`）\n- SHA-256：\`${localSha}\``
    const existsCheck = spawnSync('gh', ['release', 'view', releaseTag, '-R', githubRepo], { encoding: 'utf8' })
    if (existsCheck.status === 0) {
      runOrThrow('gh', [
        'release',
        'upload',
        releaseTag,
        '-R',
        githubRepo,
        '--clobber',
        localDmgPath,
        localAliasPath,
        localZipPath,
        ...(winName ? [winInstallerPath] : []),
        manifestOutPath,
      ])
      runOrThrow('gh', ['release', 'edit', releaseTag, '-R', githubRepo, '--latest', '--notes', relNotes])
    } else {
      runOrThrow('gh', [
        'release',
        'create',
        releaseTag,
        '-R',
        githubRepo,
        '--title',
        `北极星 Polaris v${version}`,
        '--notes',
        relNotes,
        '--latest',
        localDmgPath,
        localAliasPath,
        localZipPath,
        ...(winName ? [winInstallerPath] : []),
        manifestOutPath,
      ])
    }
  } else if (useOss) {
    console.log(`[ship-release] 5/6 Streaming artifacts directly to Aliyun OSS (${ossCfg.bucket}/${ossCfg.releasePrefix})...`)
    const artifactAcl = ossCfg.objectAcl || ''
    await putObjectFile(ossCfg, {
      key: dmgOssKey,
      filePath: localDmgPath,
      contentType: 'application/x-apple-diskimage',
      contentDisposition: `attachment; filename="${dmgName}"`,
      cacheControl: 'no-cache',
      acl: artifactAcl,
    })
    await putObjectFile(ossCfg, {
      key: dmgAliasOssKey,
      filePath: localDmgPath,
      contentType: 'application/x-apple-diskimage',
      contentDisposition: `attachment; filename="${dmgAliasName}"`,
      cacheControl: 'no-cache',
      acl: artifactAcl,
    })
    await putObjectFile(ossCfg, {
      key: zipOssKey,
      filePath: localZipPath,
      contentType: 'application/zip',
      contentDisposition: `attachment; filename="${zipName}"`,
      cacheControl: 'no-cache',
      acl: artifactAcl,
    })
    if (winName) {
      await putObjectFile(ossCfg, {
        key: winOssKey,
        filePath: winInstallerPath,
        contentType: 'application/vnd.microsoft.portable-executable',
        contentDisposition: `attachment; filename="${winName}"`,
        cacheControl: 'no-cache',
        acl: artifactAcl,
      })
    }
  } else {
    console.log(`[ship-release] 5/6 Uploading artifacts to ECS ${ecsHost}...`)
    if (winName) {
      runOrThrow('scp', [winInstallerPath, `${buildHost}:${absRemoteDir}/dist-app/${winName}`])
      runOrThrow('ssh', [
        '-o',
        'BatchMode=yes',
        buildHost,
        `scp ${shQuote(`${absRemoteDir}/dist-app/${winName}`)} ${shQuote(`${ecsHost}:/opt/easyremote/downloads/${winName}`)} && ssh ${shQuote(ecsHost)} ${shQuote(`chmod 644 /opt/easyremote/downloads/${winName}`)}`,
      ])
    }
    runOrThrow('ssh', [
      '-o',
      'BatchMode=yes',
      buildHost,
      `scp ${shQuote(`${absRemoteDir}/dist-app/${dmgName}`)} ${shQuote(`${ecsHost}:/opt/easyremote/downloads/${dmgName}`)} && scp ${shQuote(`${absRemoteDir}/dist-app/${zipName}`)} ${shQuote(`${ecsHost}:/opt/easyremote/downloads/${zipName}`)} && ssh ${shQuote(ecsHost)} ${shQuote(`cd /opt/easyremote/downloads && chmod 644 ${dmgName} ${zipName} && ln -sf ${dmgName} ${dmgAliasName}`)}`,
    ])
  }

  console.log(`[ship-release] 6/6 Publishing signed manifest & running live verification...`)
  let healthJson = null
  if (endpoint) {
    const adminToken =
      String(flags.token || process.env.POLARIS_ADMIN_TOKEN || process.env.EASYREMOTE_AUTH_TOKEN || '').trim() ||
      (ecsHost ? readEcsAdminToken(buildHost, ecsHost) : '')
    if (!adminToken) {
      throw new Error('Could not resolve EASYREMOTE_AUTH_TOKEN from env or ECS .env')
    }

    runOrThrow(
      'node',
      [
        path.join(REPO_ROOT, 'scripts', 'release-update.mjs'),
        'publish',
        '--manifest',
        manifestOutPath,
        '--endpoint',
        endpoint,
        '--yes',
      ],
      { env: { EASYREMOTE_AUTH_TOKEN: adminToken } }
    )

    const healthRes = await fetch(`${endpoint}/health`)
    if (!healthRes.ok) {
      throw new Error(`Live server /health check failed: ${healthRes.status}`)
    }
    healthJson = await healthRes.json()
    if (releaseEdition === 'commercial' && !(healthJson?.edition === 'commercial' && healthJson?.authEnabled === true)) {
      throw new Error(
        `Live server edition mismatch: expected commercial with authEnabled=true, got edition=${healthJson?.edition} authEnabled=${healthJson?.authEnabled}`
      )
    }

    const manifestRes = await fetch(`${endpoint}/api/v1/update/manifest`)
    const manifestJson = await manifestRes.json()
    const finalVer = verifyUpdateManifest(manifestJson.manifest, { publicKeyHex: embeddedPub })
    if (!finalVer.ok || finalVer.payload.dmgSha256 !== localSha) {
      throw new Error('Final live manifest verification failed')
    }
    if (winName && finalVer.platforms?.['win32-x64']?.sha256 !== winSha) {
      throw new Error('Final live manifest is missing the signed Windows installer entry')
    }
  }

  const headRes = await fetch(downloadUrl, { method: 'HEAD' })
  if (!headRes.ok) throw new Error(`Live DMG HEAD failed: ${headRes.status}`)
  const rangeRes = await fetch(downloadUrl, { headers: { Range: 'bytes=0-63' } })
  if (rangeRes.status !== 206) {
    throw new Error(`Expected Range 206 on DMG download, got ${rangeRes.status}`)
  }

  if (winName) {
    const winRange = await fetch(winDownloadUrl, { headers: { Range: 'bytes=0-63' } })
    if (winRange.status !== 206) {
      throw new Error(`Expected Range 206 on Windows installer download, got ${winRange.status}`)
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        edition: releaseEdition,
        serverEdition: healthJson?.edition || null,
        storage: resolvedStorage,
        released: version,
        dmgUrl: downloadUrl,
        aliasUrl,
        dmgSha256: localSha,
        ...(winName ? { winUrl: winDownloadUrl, winSha256: winSha } : {}),
        rangeStatus: rangeRes.status,
      },
      null,
      2
    )
  )
}

main().catch((err) => {
  console.error(`[ship-release] ${err?.message || err}`)
  process.exit(1)
})
