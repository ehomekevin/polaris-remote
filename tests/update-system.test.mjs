import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { mock, test } from 'node:test'
import { API_PATHS } from '../shared/protocol.mjs'
import {
  PRODUCTION_UPDATE_ED25519_PUBKEY_HEX,
  compareVersions,
  deriveEd25519PublicKeyHex,
  selectPlatformAsset,
  signUpdateManifest,
  verifyUpdateManifest,
} from '../shared/updateManifest.mjs'
import { loadCommercialExtension } from '../server/modules/commercialExtension.mjs'
import { createLocalActionApi } from '../server/modules/localActionApi.mjs'
import { createUpdateService } from '../server/modules/updateService.mjs'

const require = createRequire(import.meta.url)
const { createPolarisUpdater } = require('../electron/updater.cjs')

await test('HTTP and account token validation', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-token-test-'))
  const prevHome = process.env.EASYREMOTE_HOME
  const prevAllow = process.env.EASYREMOTE_ALLOW_UNAUTH_ADMIN
  process.env.EASYREMOTE_HOME = home
  delete process.env.EASYREMOTE_ALLOW_UNAUTH_ADMIN

  let status
  const authDeps = {
    authToken: 'test',
    peersByClientId: new Map(),
    sendHttpJson: (_res, code) => { status = code },
    readBodyJson: async () => assert.fail('Unauthorized requests must not read the body'),
  }
  const publish = { method: 'POST', headers: { authorization: 'Bearer tést' } }
  const compare = mock.method(crypto, 'timingSafeEqual', (first, second) => {
    assert.equal(first.length, second.length, 'Only equally sized buffers may reach the comparison primitive')
    return first.equals(second)
  })
  const update = createUpdateService(authDeps)
  const unconfiguredUpdate = createUpdateService({ ...authDeps, authToken: '' })
  try {
    await t.test('update publisher rejects a different UTF-8 byte length', async () => {
      status = undefined
      assert.equal(await update.handleHttpRoutes(publish, {}, API_PATHS.ADMIN_UPDATE_PUBLISH), true)
      assert.equal(status, 401)
    })
    await t.test('unconfigured update publisher returns 401', async () => {
      status = undefined
      assert.equal(await unconfiguredUpdate.handleHttpRoutes(publish, {}, API_PATHS.ADMIN_UPDATE_PUBLISH), true)
      assert.equal(status, 401)
    })

    await t.test('local action rejects a different UTF-8 byte length', async () => {
      const local = createLocalActionApi(authDeps)
      const localReq = { ...publish, method: 'GET', socket: { remoteAddress: '127.0.0.1' } }
      const localUrl = new URL(API_PATHS.LOCAL_DEVICES, 'http://localhost')
      status = undefined
      assert.equal(await local.handleLocalActionHttpRoutes(localReq, {}, localUrl.pathname, localUrl), true)
      assert.equal(status, 401)
    })

    const commercial = await loadCommercialExtension({ authDeps })
    const options = { skip: !commercial.authEnabled && 'Commercial extension unavailable' }
    await t.test('account extraction rejects a different UTF-8 byte length as the hub token', options, () => {
      const req = { headers: { authorization: 'Bearer té.t' } }
      assert.equal(commercial.authService.extractAccountToken(req), 'té.t')
    })
    await t.test('account verification rejects a different UTF-8 signature byte length', options, () => {
      // A synthetic digest keeps this check focused on the comparison.
      const hmac = mock.method(crypto, 'createHmac', () => ({ update: () => ({ digest: () => 'test' }) }))
      try {
        assert.equal(commercial.authService.verifyAccountToken('fixture.tést'), null)
      } finally {
        hmac.mock.restore()
      }
    })
  } finally {
    compare.mock.restore()
    unconfiguredUpdate.close()
    update.close()
    if (prevHome === undefined) delete process.env.EASYREMOTE_HOME
    else process.env.EASYREMOTE_HOME = prevHome
    if (prevAllow === undefined) delete process.env.EASYREMOTE_ALLOW_UNAUTH_ADMIN
    else process.env.EASYREMOTE_ALLOW_UNAUTH_ADMIN = prevAllow
    fs.rmSync(home, { recursive: true, force: true })
  }
})

function generateTestKeypair() {
  const { privateKey } = crypto.generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const publicHex = deriveEd25519PublicKeyHex(privatePem)
  return { privatePem, publicHex }
}

async function testUpdateCryptoAndTamperRejection() {
  if (PRODUCTION_UPDATE_ED25519_PUBKEY_HEX) {
    assert.match(PRODUCTION_UPDATE_ED25519_PUBKEY_HEX, /^[a-f0-9]{64}$/, 'Embedded production pubkey must be 64-hex when configured')
  }

  assert.equal(compareVersions('1.0.0', '1.0.1'), -1)
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('4.10.0', '4.9.9'), 1)

  const { privatePem, publicHex } = generateTestKeypair()
  const dmgBytes = crypto.randomBytes(65536)
  const dmgSha256 = crypto.createHash('sha256').update(dmgBytes).digest('hex')

  const manifest = signUpdateManifest(
    {
      purpose: 'update',
      latestVersion: '1.0.2',
      minSupportedVersion: '1.0.0',
      releaseNotes: 'Test signed DMG release',
      downloadUrl: 'https://remote.example.com/downloads/Polaris-1.0.2.dmg',
      dmgSha256,
      publishedAt: 1796359999000,
    },
    privatePem
  )

  const valid = verifyUpdateManifest(manifest, { publicKeyHex: publicHex })
  assert.equal(valid.ok, true)

  // Missing public key -> fail-closed
  const missingKey = verifyUpdateManifest(manifest, { publicKeyHex: '' })
  assert.equal(missingKey.ok, false)
  assert.equal(missingKey.reason, 'missing-public-key')

  // Tampered signature -> rejected
  const tamperedSig = { ...manifest, signature: manifest.signature.replace(/^./, manifest.signature[0] === 'a' ? 'b' : 'a') }
  assert.equal(verifyUpdateManifest(tamperedSig, { publicKeyHex: publicHex }).ok, false)

  // Tampered dmgSha256 -> rejected
  const tamperedHash = { ...manifest, payload: { ...manifest.payload, dmgSha256: '0'.repeat(64) } }
  assert.equal(verifyUpdateManifest(tamperedHash, { publicKeyHex: publicHex }).ok, false)

  // Wrong purpose -> rejected
  assert.throws(() =>
    signUpdateManifest(
      {
        purpose: 'other',
        latestVersion: '1.0.2',
        minSupportedVersion: '1.0.0',
        releaseNotes: 'bad',
        downloadUrl: 'https://remote.example.com/downloads/Polaris-1.0.2.dmg',
        dmgSha256,
        publishedAt: 1796359999000,
      },
      privatePem
    )
  )

  // Non-HTTPS URL rejected in strict mode
  assert.throws(() =>
    signUpdateManifest(
      {
        purpose: 'update',
        latestVersion: '1.0.2',
        minSupportedVersion: '1.0.0',
        releaseNotes: 'insecure',
        downloadUrl: 'http://remote.example.com/downloads/Polaris-1.0.2.dmg',
        dmgSha256,
        publishedAt: 1796359999000,
      },
      privatePem
    )
  )

  // minSupportedVersion > latestVersion -> rejected
  assert.throws(() =>
    signUpdateManifest(
      {
        purpose: 'update',
        latestVersion: '1.0.0',
        minSupportedVersion: '1.1.0',
        releaseNotes: 'downgrade',
        downloadUrl: 'https://remote.example.com/downloads/Polaris-1.0.0.dmg',
        dmgSha256,
        publishedAt: 1796359999000,
      },
      privatePem
    )
  )

  console.log('[PASS] Update 1. Ed25519 manifest crypto & tamper/downgrade rejection')
}

async function testServerManifestEndpointsAndClientRangeResume() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-update-test-'))
  const prevHome = process.env.EASYREMOTE_HOME
  const prevSeed = process.env.EASYREMOTE_SEED_DEMO
  const prevAllowHttp = process.env.EASYREMOTE_ALLOW_HTTP_UPDATE_FOR_TESTS
  const prevTestPub = process.env.EASYREMOTE_TEST_UPDATE_PUBKEY_HEX

  const { privatePem, publicHex } = generateTestKeypair()
  const dmgData = crypto.randomBytes(128 * 1024)
  const dmgSha256 = crypto.createHash('sha256').update(dmgData).digest('hex')
  const adminToken = 'polaris-admin-test-secret-token'

  process.env.EASYREMOTE_HOME = tmpHome
  process.env.EASYREMOTE_SEED_DEMO = '0'
  process.env.EASYREMOTE_ALLOW_HTTP_UPDATE_FOR_TESTS = '1'
  process.env.EASYREMOTE_TEST_UPDATE_PUBKEY_HEX = publicHex

  const sendHttpJson = (res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  const readBodyJson = (req) =>
    new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : {})
        } catch {
          resolve({})
        }
      })
    })

  const peersByClientId = new Map()
  const commercialExt = await loadCommercialExtension({
    authDeps: {
      peersByClientId,
      authToken: adminToken,
      sendJson: () => {},
      sendHttpJson,
      readBodyJson,
      onPeersUpdated: () => {},
    },
  })
  const authService = commercialExt.authService
  const updateService = createUpdateService({
    authToken: adminToken,
    readBodyJson,
    sendHttpJson,
  })

  const httpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    if (pathname === '/downloads/Polaris-1.0.2.dmg' && req.method === 'GET') {
      const range = req.headers.range
      if (range) {
        const m = String(range).match(/^bytes=(\d+)-$/)
        const start = m ? Number(m[1]) : 0
        if (start >= dmgData.length) {
          res.writeHead(416)
          return res.end()
        }
        const slice = dmgData.subarray(start)
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${dmgData.length - 1}/${dmgData.length}`,
        })
        return res.end(slice)
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(dmgData.length),
      })
      return res.end(dmgData)
    }

    if (await updateService.handleHttpRoutes(req, res, pathname)) return
    if (
      (pathname === API_PATHS.AUTH_LOGIN || pathname === API_PATHS.AUTH_VERIFY) &&
      (await authService.handleAuthHttpRoutes(req, res, pathname, reqUrl))
    ) {
      return
    }
    sendHttpJson(res, 404, { ok: false })
  })

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const port = httpServer.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    let userAccountToken = 'non-admin-user-token'
    if (commercialExt.authEnabled) {
      // Register normal account to ensure account token cannot publish manifests
      const regRes = await fetch(`${baseUrl}${API_PATHS.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'register',
          identifier: 'update_tester@example.com',
          password: 'password123',
          nickname: 'Tester',
        }),
      })
      const regJson = await regRes.json()
      assert.equal(regRes.status, 200)
      userAccountToken = regJson.account.token
    } else {
      console.log('[SKIP] Update 2a. Commercial account token registration: account auth is not enabled (authEnabled=false)')
    }

    // Initial GET -> 404 no-manifest
    const initManifestRes = await fetch(`${baseUrl}${API_PATHS.UPDATE_MANIFEST}`)
    assert.equal(initManifestRes.status, 404)

    const manifestV2 = signUpdateManifest(
      {
        purpose: 'update',
        latestVersion: '1.0.2',
        minSupportedVersion: '1.0.0',
        releaseNotes: 'Range resume + Ed25519 release',
        downloadUrl: `${baseUrl}/downloads/Polaris-1.0.2.dmg`,
        dmgSha256,
        publishedAt: 1796360005000,
      },
      privatePem,
      { allowHttpForTests: true }
    )

    // Publishing with normal user account token MUST be rejected (401)
    const userPubRes = await fetch(`${baseUrl}${API_PATHS.ADMIN_UPDATE_PUBLISH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAccountToken}`,
      },
      body: JSON.stringify({ manifest: manifestV2 }),
    })
    assert.equal(userPubRes.status, 401)

    // Publishing with admin token succeeds (200)
    const adminPubRes = await fetch(`${baseUrl}${API_PATHS.ADMIN_UPDATE_PUBLISH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ manifest: manifestV2 }),
    })
    assert.equal(adminPubRes.status, 200)

    // Replay older publishedAt -> 409 stale-published-at
    const staleManifest = signUpdateManifest(
      {
        purpose: 'update',
        latestVersion: '1.0.1',
        minSupportedVersion: '1.0.0',
        releaseNotes: 'Stale',
        downloadUrl: `${baseUrl}/downloads/Polaris-1.0.2.dmg`,
        dmgSha256,
        publishedAt: 1796360000000,
      },
      privatePem,
      { allowHttpForTests: true }
    )
    const staleRes = await fetch(`${baseUrl}${API_PATHS.ADMIN_UPDATE_PUBLISH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ manifest: staleManifest }),
    })
    assert.equal(staleRes.status, 409)

    // Client updater check -> Range resume download from partial file -> SHA-256 verification
    const updaterHome = path.join(tmpHome, 'client-updates')
    fs.mkdirSync(updaterHome, { recursive: true })
    const partialDmgPath = path.join(updaterHome, 'Polaris-1.0.2.dmg')
    const partialSplit = 32768
    fs.writeFileSync(partialDmgPath, dmgData.subarray(0, partialSplit))

    // The DMG path is macOS-only, so pin the platform: the suite also runs on Linux CI, which has no installer channel.
    const updater = createPolarisUpdater({
      currentVersion: '1.0.0',
      platform: 'darwin',
      publicKeyHex: publicHex,
      paths: {
        baseDir: tmpHome,
        updatesDir: updaterHome,
        configPath: path.join(tmpHome, 'config.json'),
        statePath: path.join(updaterHome, 'update-state.json'),
        progressPath: path.join(updaterHome, 'update-progress.json'),
        lockPath: path.join(updaterHome, 'update-download.lock'),
        auditPath: path.join(updaterHome, 'update-audit.log'),
      },
    })

    const checkRes = await updater.checkForUpdates({
      endpoint: baseUrl,
      trigger: 'manual',
      allowHttpForTests: true,
    })
    assert.equal(checkRes.ok, true)
    assert.equal(checkRes.update.status, 'available')
    assert.equal(checkRes.update.latestVersion, '1.0.2')

    const dlRes = await updater.downloadUpdate({
      allowHttpForTests: true,
      skipCodesignForTests: true,
    })
    assert.equal(dlRes.ok, true)
    assert.equal(dlRes.update.download.phase, 'ready')

    const downloadedBytes = fs.readFileSync(partialDmgPath)
    assert.equal(Buffer.compare(downloadedBytes, dmgData), 0, 'Resumed DMG must match server bytes identically')
    console.log('[PASS] Update 2. Manifest API, admin-only publish, downgrade guard & client HTTP Range resume')
  } finally {
    httpServer.close()
    updateService.close()
    if (prevHome === undefined) delete process.env.EASYREMOTE_HOME
    else process.env.EASYREMOTE_HOME = prevHome
    if (prevSeed === undefined) delete process.env.EASYREMOTE_SEED_DEMO
    else process.env.EASYREMOTE_SEED_DEMO = prevSeed
    if (prevAllowHttp === undefined) delete process.env.EASYREMOTE_ALLOW_HTTP_UPDATE_FOR_TESTS
    else process.env.EASYREMOTE_ALLOW_HTTP_UPDATE_FOR_TESTS = prevAllowHttp
    if (prevTestPub === undefined) delete process.env.EASYREMOTE_TEST_UPDATE_PUBKEY_HEX
    else process.env.EASYREMOTE_TEST_UPDATE_PUBKEY_HEX = prevTestPub
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
}

await testUpdateCryptoAndTamperRejection()
await testServerManifestEndpointsAndClientRangeResume()

async function testServerlessGithubReleaseAutoUpdate() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-gh-update-'))
  const { privatePem, publicHex } = generateTestKeypair()
  const dmgData = crypto.randomBytes(32768)
  const dmgSha256 = crypto.createHash('sha256').update(dmgData).digest('hex')
  let mode = 'signed'

  const ghServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const base = `http://127.0.0.1:${ghServer.address().port}`
    if (reqUrl.pathname === '/repos/ehomekevin/polaris-remote/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (mode === 'signed') {
        res.end(
          JSON.stringify({
            tag_name: 'v1.0.7',
            html_url: 'https://github.com/ehomekevin/polaris-remote/releases/tag/v1.0.7',
            body: 'Signed release via GitHub asset',
            published_at: '2026-12-04T12:00:00Z',
            assets: [
              { name: 'manifest-1.0.7.json', browser_download_url: `${base}/assets/manifest-1.0.7.json` },
              { name: 'Polaris-1.0.7.dmg', browser_download_url: `${base}/assets/Polaris-1.0.7.dmg` },
            ],
          })
        )
      } else {
        res.end(
          JSON.stringify({
            tag_name: 'v1.0.8',
            html_url: 'https://github.com/ehomekevin/polaris-remote/releases/tag/v1.0.8',
            body: 'Unsigned community build',
            published_at: '2026-12-04T13:00:00Z',
            assets: [{ name: 'Polaris-1.0.8.dmg', browser_download_url: `${base}/assets/Polaris-1.0.8.dmg` }],
          })
        )
      }
      return
    }
    if (reqUrl.pathname === '/assets/manifest-1.0.7.json') {
      const signed = signUpdateManifest(
        {
          purpose: 'update',
          latestVersion: '1.0.7',
          minSupportedVersion: '1.0.0',
          releaseNotes: 'Signed GitHub release',
          downloadUrl: `${base}/assets/Polaris-1.0.7.dmg`,
          dmgSha256,
          publishedAt: 1796400000000,
        },
        privatePem,
        { allowHttpForTests: true }
      )
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(signed))
      return
    }
    if (reqUrl.pathname === '/assets/Polaris-1.0.7.dmg') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(dmgData.length) })
      res.end(dmgData)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => ghServer.listen(0, '127.0.0.1', resolve))
  const ghBase = `http://127.0.0.1:${ghServer.address().port}`
  const updatesDir = path.join(tmpHome, 'updates')
  fs.mkdirSync(updatesDir, { recursive: true })
  const makeUpdater = (dirTag, ver = '1.0.0') =>
    createPolarisUpdater({
      currentVersion: ver,
      platform: 'darwin',
      publicKeyHex: publicHex,
      paths: {
        baseDir: path.join(tmpHome, dirTag),
        updatesDir: path.join(tmpHome, dirTag, 'updates'),
        configPath: path.join(tmpHome, dirTag, 'config.json'),
        statePath: path.join(tmpHome, dirTag, 'updates', 'state.json'),
        progressPath: path.join(tmpHome, dirTag, 'updates', 'progress.json'),
        lockPath: path.join(tmpHome, dirTag, 'updates', 'lock'),
        auditPath: path.join(tmpHome, dirTag, 'updates', 'audit.log'),
      },
    })

  try {
    // Priority A: Signed manifest asset attached to GitHub Release -> verified & downloadable
    mode = 'signed'
    const upSigned = makeUpdater('signed')
    const rA = await upSigned.checkForUpdates({
      source: 'github',
      githubApiBaseUrl: ghBase,
      trigger: 'manual',
      allowHttpForTests: true,
    })
    assert.equal(rA.ok, true)
    assert.equal(rA.update.status, 'available')
    assert.equal(rA.update.source, 'github-signed')
    assert.equal(rA.update.verifiedSignature, true)
    assert.equal(rA.update.latestVersion, '1.0.7')
    const dlA = await upSigned.downloadUpdate({ allowHttpForTests: true, skipCodesignForTests: true })
    assert.equal(dlA.ok, true)

    // Priority B: Unsigned GitHub Release -> releaseUrl shown, in-app unsigned download blocked
    mode = 'unsigned'
    const upUnsigned = makeUpdater('unsigned')
    const rB = await upUnsigned.checkForUpdates({
      source: 'github',
      githubApiBaseUrl: ghBase,
      trigger: 'manual',
      allowHttpForTests: true,
    })
    assert.equal(rB.ok, true)
    assert.equal(rB.update.status, 'available')
    assert.equal(rB.update.source, 'github-release')
    assert.equal(rB.update.verifiedSignature, false)
    assert.equal(rB.update.latestVersion, '1.0.8')
    assert.equal(rB.update.releaseUrl, 'https://github.com/ehomekevin/polaris-remote/releases/tag/v1.0.8')
    const dlB = await upUnsigned.downloadUpdate({ allowHttpForTests: true, skipCodesignForTests: true })
    assert.equal(dlB.ok, false)

    console.log('[PASS] Update 3. Serverless GitHub Releases auto-update (signed asset vs unsigned Release link guard)')
  } finally {
    ghServer.close()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
}

await testServerlessGithubReleaseAutoUpdate()

// Windows installs the signed manifest's NSIS installer for its architecture and never fetches the macOS DMG.
async function testWindowsInstallsNsisFromManifest() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-update-win-'))
  const { privatePem, publicHex } = generateTestKeypair()
  const setupBytes = crypto.randomBytes(96 * 1024)
  const setupSha = crypto.createHash('sha256').update(setupBytes).digest('hex')
  const fetched = []
  let served = null
  const server = http.createServer((req, res) => {
    fetched.push(req.url)
    if (req.url === API_PATHS.UPDATE_MANIFEST) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, manifest: served }))
    }
    if (req.url === '/downloads/Polaris-1.1.0-Setup.exe') {
      res.writeHead(200, { 'Content-Length': String(setupBytes.length) })
      return res.end(setupBytes)
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const payload = {
    purpose: 'update',
    latestVersion: '1.1.0',
    minSupportedVersion: '1.0.0',
    releaseNotes: 'Windows in-app update',
    downloadUrl: `${base}/downloads/Polaris-1.1.0.dmg`,
    dmgSha256: crypto.createHash('sha256').update('dmg').digest('hex'),
    publishedAt: 1796700000000,
  }
  const sign = (platforms) => signUpdateManifest(payload, privatePem, { allowHttpForTests: true, platforms })
  const opts = { endpoint: base, allowHttpForTests: true, publicKeyHex: publicHex, trigger: 'manual' }
  const appDir = path.join(tmpHome, 'Polaris')
  fs.mkdirSync(appDir)
  const spawned = []
  const shown = []
  let beforeQuit = 0
  const makeUpdater = () =>
    createPolarisUpdater({
      currentVersion: '1.0.0',
      platform: 'win32',
      arch: 'x64',
      execPath: path.join(appDir, 'Polaris.exe'),
      shell: { showItemInFolder: (p) => shown.push(p) },
      spawnDetached: (file, args) => spawned.push([file, args]),
      onBeforeQuit: () => (beforeQuit += 1),
      publicKeyHex: publicHex,
      paths: {
        baseDir: tmpHome,
        updatesDir: tmpHome,
        configPath: path.join(tmpHome, 'config.json'),
        statePath: path.join(tmpHome, 'update-state.json'),
        progressPath: path.join(tmpHome, 'update-progress.json'),
        lockPath: path.join(tmpHome, 'update-download.lock'),
        auditPath: path.join(tmpHome, 'update-audit.log'),
      },
    })
  try {
    // A release that ships only the DMG offers Windows nothing to install.
    served = sign(undefined)
    let updater = makeUpdater()
    assert.equal((await updater.checkForUpdates(opts)).result, 'ok')
    let dl = await updater.downloadUpdate(opts)
    assert.equal(dl.ok, false)
    assert.equal(dl.noPlatformInstaller, true)

    served = sign({ 'win32-x64': { kind: 'nsis', downloadUrl: `${base}/downloads/Polaris-1.1.0-Setup.exe`, sha256: setupSha } })
    updater = makeUpdater()
    assert.equal((await updater.checkForUpdates(opts)).result, 'ok')
    dl = await updater.downloadUpdate(opts)
    assert.equal(dl.ok, true, dl.error)
    assert.equal(path.basename(dl.dmgPath), 'Polaris-1.1.0-Setup.exe')
    assert.deepEqual(fs.readFileSync(dl.dmgPath), setupBytes)
    assert.equal(fetched.some((u) => u.endsWith('.dmg')), false, 'Windows must never fetch the macOS DMG')
    assert.equal(updater.getState().download.phase, 'ready')

    // Portable copy: no uninstaller beside the exe, so the installer is shown, not run.
    let inst = await updater.installDownloadedUpdate(opts)
    assert.equal(inst.mode, 'finder')
    assert.deepEqual(shown, [dl.dmgPath])
    assert.equal(spawned.length, 0)

    // Installed copy: hand over to the installer silently; the app does not quit by itself.
    fs.writeFileSync(path.join(appDir, 'Uninstall Polaris.exe'), '')
    inst = await updater.installDownloadedUpdate(opts)
    assert.equal(inst.ok, true)
    assert.equal(inst.mode, 'installer')
    assert.deepEqual(spawned, [[dl.dmgPath, ['/S', '--force-run']]])
    assert.equal(beforeQuit, 1)

    // An installer altered on disk after download is refused and discarded.
    fs.writeFileSync(dl.dmgPath, Buffer.concat([setupBytes, Buffer.from('x')]))
    inst = await updater.installDownloadedUpdate(opts)
    assert.equal(inst.ok, false)
    assert.equal(fs.existsSync(dl.dmgPath), false)
    assert.equal(spawned.length, 1)

    // Linux has no installer channel yet.
    const linux = createPolarisUpdater({ currentVersion: '1.0.0', platform: 'linux', paths: makeUpdater().paths })
    assert.equal((await linux.downloadUpdate(opts)).unsupportedPlatform, true)
    console.log('[PASS] Update 4. Windows downloads its signed NSIS installer, never the DMG, and hands over only when installed')
  } finally {
    server.close()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
}

await testWindowsInstallsNsisFromManifest()

// Windows installers ride in the same manifest as the macOS DMG, under a second signature, so clients that only
// know the v1 payload keep verifying and updating exactly as before.
async function testPerPlatformInstallerEntries() {
  const { privatePem, publicHex } = generateTestKeypair()
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
  const payload = {
    purpose: 'update',
    latestVersion: '1.1.0',
    minSupportedVersion: '1.0.0',
    releaseNotes: 'Windows installer joins the manifest',
    downloadUrl: 'https://remote.example.com/downloads/Polaris-1.1.0.dmg',
    dmgSha256: sha('dmg'),
    publishedAt: 1796600000000,
  }
  const winEntry = {
    kind: 'nsis',
    downloadUrl: 'https://remote.example.com/downloads/Polaris-1.1.0-Setup.exe',
    sha256: sha('setup'),
  }
  const v1Only = signUpdateManifest(payload, privatePem)
  const manifest = signUpdateManifest(payload, privatePem, { platforms: { 'win32-x64': winEntry } })

  // Old clients read schema/payload/signature only; Ed25519 is deterministic, so that part is byte-identical.
  assert.equal(manifest.signature, v1Only.signature)
  assert.deepEqual(manifest.payload, v1Only.payload)
  const legacyView = { schema: manifest.schema, payload: manifest.payload, signature: manifest.signature }
  assert.equal(verifyUpdateManifest(legacyView, { publicKeyHex: publicHex }).ok, true)

  const ver = verifyUpdateManifest(manifest, { publicKeyHex: publicHex })
  assert.equal(ver.ok, true)
  assert.deepEqual(selectPlatformAsset(ver, 'win32-x64'), winEntry)
  assert.deepEqual(selectPlatformAsset(ver, 'darwin-arm64'), {
    kind: 'dmg',
    downloadUrl: payload.downloadUrl,
    sha256: payload.dmgSha256,
  })
  assert.equal(selectPlatformAsset(ver, 'win32-arm64'), null, 'a release without that installer offers none')
  assert.equal(selectPlatformAsset(verifyUpdateManifest(v1Only, { publicKeyHex: publicHex }), 'win32-x64'), null)

  const reject = (m) => verifyUpdateManifest(m, { publicKeyHex: publicHex }).reason
  const clone = () => JSON.parse(JSON.stringify(manifest))
  let m = clone()
  m.platforms['win32-x64'].downloadUrl = 'https://evil.example.com/Polaris-Setup.exe'
  assert.equal(reject(m), 'bad-platforms-signature', 'a swapped installer URL rejects the whole manifest')
  m = clone()
  m.platforms['win32-x64'].sha256 = sha('other')
  assert.equal(reject(m), 'bad-platforms-signature')
  m = clone()
  delete m.platformsSignature
  assert.equal(reject(m), 'invalid-platforms-signature-format', 'an unsigned platforms map is not ignored')
  m = clone()
  m.platforms['win32-x64'].kind = 'exe'
  assert.equal(reject(m), 'invalid-platform-kind')
  m = clone()
  m.platforms['darwin-arm64'] = winEntry
  assert.equal(reject(m), 'invalid-platform-entry', 'macOS stays in the v1 payload')
  // The platforms signature binds the release: last version's Windows entry cannot ride a newer payload.
  const newer = signUpdateManifest({ ...payload, latestVersion: '1.2.0', publishedAt: payload.publishedAt + 1 }, privatePem)
  assert.equal(
    reject({ ...newer, platforms: manifest.platforms, platformsSignature: manifest.platformsSignature }),
    'bad-platforms-signature'
  )
  assert.throws(
    () => signUpdateManifest(payload, privatePem, { platforms: { 'win32-x64': { ...winEntry, downloadUrl: 'http://x.example.com/a.exe' } } }),
    /unsafe-platform-url/
  )

  // The update server keeps the entries it verified, and drops anything else at the top level.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-update-plat-'))
  const prevHome = process.env.EASYREMOTE_HOME
  process.env.EASYREMOTE_HOME = tmpHome
  const svc = createUpdateService({ readBodyJson: async () => ({}), sendHttpJson: () => {} })
  try {
    const pub = svc.publishManifest({ ...manifest, extra: 'dropped' }, { publicKeyHex: publicHex })
    assert.equal(pub.ok, true)
    const served = svc.getLatestManifest()
    assert.deepEqual(served, manifest)
    assert.equal(verifyUpdateManifest(served, { publicKeyHex: publicHex }).ok, true)
  } finally {
    svc.close()
    if (prevHome === undefined) delete process.env.EASYREMOTE_HOME
    else process.env.EASYREMOTE_HOME = prevHome
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
  console.log('[PASS] Update 5. Per-platform installers ride a second signature; v1-only clients are unaffected')
}

await testPerPlatformInstallerEntries()
