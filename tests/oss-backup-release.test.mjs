import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import {
  buildPublicObjectUrl,
  putObjectFile,
  resolveOssConfig,
  signOssRequest,
} from '../shared/ossClient.mjs'
import { runSqliteOssBackup } from '../scripts/backup-sqlite-oss.mjs'
import { BUILTIN_SECRET_REGEXES, runPrivacyGate } from '../scripts/sync-public-repo.mjs'

const ROOT = path.resolve(new URL('..', import.meta.url).pathname)

function createMockOssServer() {
  const objects = new Map()
  const requests = []

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const key = decodeURIComponent(reqUrl.pathname.replace(/^\/+/, ''))
      requests.push({
        method: req.method,
        path: reqUrl.pathname,
        query: reqUrl.search,
        key,
        headers: req.headers,
        bytes: body.length,
      })

      const auth = String(req.headers.authorization || '')
      if (!auth.startsWith('OSS test-key-id:')) {
        res.writeHead(403, { 'Content-Type': 'application/xml' })
        res.end('<Error><Code>AccessDenied</Code><Message>Missing mock OSS auth</Message></Error>')
        return
      }

      if (req.method === 'PUT' && key) {
        objects.set(key, {
          body,
          acl: req.headers['x-oss-object-acl'] || 'default',
          contentType: req.headers['content-type'] || '',
          lastModified: new Date().toUTCString(),
        })
        res.writeHead(200, { ETag: `"${crypto.createHash('md5').update(body).digest('hex')}"` })
        res.end()
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/') {
        const prefix = reqUrl.searchParams.get('prefix') || ''
        const rows = []
        for (const [k, v] of objects.entries()) {
          if (!prefix || k.startsWith(prefix)) {
            rows.push(
              `<Contents><Key>${k}</Key><LastModified>${v.lastModified}</LastModified><Size>${v.body.length}</Size></Contents>`
            )
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${rows.join('')}</ListBucketResult>`
        )
        return
      }

      if (req.method === 'DELETE' && key) {
        objects.delete(key)
        res.writeHead(204)
        res.end()
        return
      }

      res.writeHead(404)
      res.end()
    })
  })

  return { server, objects, requests }
}

async function testOssSigningAndUrls() {
  const sigA = signOssRequest({
    method: 'PUT',
    bucket: 'demo-bucket',
    key: 'polaris/backups/test.sqlite.gz',
    contentType: 'application/gzip',
    date: 'Thu, 04 Dec 2026 06:00:00 GMT',
    ossHeaders: { 'x-oss-meta-b': '2', 'x-oss-object-acl': 'private', 'x-ignore': '1' },
    accessKeyId: 'ak-id',
    accessKeySecret: 'ak-secret',
  })
  const sigB = signOssRequest({
    method: 'PUT',
    bucket: 'demo-bucket',
    key: 'polaris/backups/test.sqlite.gz',
    contentType: 'application/gzip',
    date: 'Thu, 04 Dec 2026 06:00:00 GMT',
    ossHeaders: { 'X-OSS-OBJECT-ACL': 'private', 'x-oss-meta-b': '2' },
    accessKeyId: 'ak-id',
    accessKeySecret: 'ak-secret',
  })
  assert.equal(sigA, sigB, 'x-oss-* header casing/order normalization must be deterministic')
  assert.match(sigA, /^OSS ak-id:[A-Za-z0-9+/=]+$/)

  const cfg = resolveOssConfig(
    {
      POLARIS_OSS_BUCKET: 'demo-bucket',
      POLARIS_OSS_REGION: 'oss-cn-wulanchabu',
      POLARIS_OSS_INTERNAL: 'true',
      POLARIS_OSS_ACCESS_KEY_ID: 'ak-id',
      POLARIS_OSS_ACCESS_KEY_SECRET: 'ak-secret',
      POLARIS_OSS_PUBLIC_BASE_URL: 'https://dl.example.com/',
    },
    { preferPublic: true }
  )
  assert.equal(cfg.configured, true)
  assert.equal(cfg.internal, false, 'preferPublic must disable -internal endpoint for client downloads')
  assert.equal(
    buildPublicObjectUrl(cfg, 'polaris/releases/Polaris-1.0.1.dmg'),
    'https://dl.example.com/polaris/releases/Polaris-1.0.1.dmg'
  )

  console.log('[PASS] OSS 1. Aliyun OSS REST v1 HMAC-SHA1 signing & endpoint/URL resolution')
}

async function testSqliteWalOnlineBackupAndPruning(tempDir) {
  const { server, objects, requests } = createMockOssServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const endpoint = `http://127.0.0.1:${port}`

  try {
    const dbPath = path.join(tempDir, 'polaris.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('CREATE TABLE accounts (account_id TEXT PRIMARY KEY, nickname TEXT NOT NULL);')
    db.prepare('INSERT INTO accounts (account_id, nickname) VALUES (?, ?)').run('926773051', '测试账号')

    // Seed old and recent backups in mock OSS to test keepDays + minKeep=3 guard
    const seedFile = path.join(tempDir, 'seed.txt')
    fs.writeFileSync(seedFile, 'seed')
    const env = {
      OSS_BUCKET: 'demo-bucket',
      OSS_ENDPOINT: endpoint,
      OSS_ACCESS_KEY_ID: 'test-key-id',
      OSS_ACCESS_KEY_SECRET: 'test-key-secret',
      OSS_BACKUP_PREFIX: 'polaris/backups/',
    }
    const cfg = resolveOssConfig(env)
    for (const oldStamp of [
      '20250101-010000',
      '20250102-010000',
      '20261201-010000',
      '20261202-010000',
    ]) {
      await putObjectFile(cfg, {
        key: `polaris/backups/polaris-sqlite-${oldStamp}.sqlite.gz`,
        filePath: seedFile,
        contentType: 'application/gzip',
        acl: 'private',
      })
    }

    // Keep an active open write handle (WAL uncommitted transaction check: closed/committed rows present)
    const result = await runSqliteOssBackup({
      dbPath,
      keepDays: 30,
      minKeep: 3,
      nowMs: Date.UTC(2026, 11, 4, 6, 40, 0),
      env,
    })
    db.close()

    assert.equal(result.ok, true)
    assert.equal(result.oss, true)
    assert.equal(result.integrity, 'ok')
    assert.equal(result.pruned, 2, 'Should prune only backups older than 30d while keeping >=3 newest backups')
    assert.equal(result.totalBackups, 3)

    const uploaded = objects.get(result.key)
    assert.ok(uploaded, 'Backed up object must exist in mock OSS')
    assert.equal(uploaded.acl, 'default', 'SQLite backup should inherit private bucket default ACL without requiring PutObjectAcl')

    // Decompress gzipped SQLite and verify data & integrity
    const restoredPath = path.join(tempDir, 'restored.sqlite')
    fs.writeFileSync(restoredPath, zlib.gunzipSync(uploaded.body))
    const restoredDb = new DatabaseSync(restoredPath, { readOnly: true })
    const row = restoredDb.prepare('SELECT account_id, nickname FROM accounts').get()
    restoredDb.close()
    assert.equal(row.account_id, '926773051')
    assert.equal(row.nickname, '测试账号')
    assert.ok(requests.some((r) => r.method === 'DELETE' && r.key.includes('20250101-010000')))
    assert.ok(!objects.has('polaris/backups/polaris-sqlite-20250101-010000.sqlite.gz'))
    assert.ok(objects.has('polaris/backups/polaris-sqlite-20261201-010000.sqlite.gz'))

    console.log('[PASS] OSS 2. WAL SQLite online VACUUM INTO backup, integrity_check, gzip restore & retention pruning')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function testShipReleaseOssDryRunAndHygiene(tempDir) {
  const { privateKey } = crypto.generateKeyPairSync('ed25519')
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const pubDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  const pubHex = pubDer.subarray(12).toString('hex')
  const keyPath = path.join(tempDir, 'update-signing.key')
  fs.writeFileSync(keyPath, privPem, { mode: 0o600 })

  const proc = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts', 'ship-release.mjs'),
      '--build-host',
      'mock-builder',
      '--endpoint',
      'https://updates.example.com',
      '--key',
      keyPath,
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        POLARIS_RELEASE_ENV: path.join(tempDir, 'nonexistent.env'),
        POLARIS_UPDATE_PUBKEY_HEX: pubHex,
        POLARIS_OSS_BUCKET: 'mock-release-bucket',
        POLARIS_OSS_REGION: 'oss-cn-wulanchabu',
        POLARIS_OSS_ACCESS_KEY_ID: 'dummy-ak',
        POLARIS_OSS_ACCESS_KEY_SECRET: 'dummy-secret',
        POLARIS_OSS_RELEASE_PREFIX: 'polaris/releases/',
      },
    }
  )
  assert.equal(proc.status, 0, `ship-release dry-run failed: ${proc.stderr}\n${proc.stdout}`)
  const jsonStart = proc.stdout.indexOf('{')
  const jsonEnd = proc.stdout.lastIndexOf('}')
  const summary = JSON.parse(proc.stdout.slice(jsonStart, jsonEnd + 1))
  assert.equal(summary.mode, 'DRY_RUN')
  assert.equal(summary.storage, 'oss')
  assert.equal(summary.ossBucket, 'mock-release-bucket')
  assert.match(summary.downloadUrl, /^https:\/\/mock-release-bucket\.oss-cn-wulanchabu\.aliyuncs\.com\/polaris\/releases\/Polaris-.*\.dmg$/)
  assert.ok(!proc.stdout.includes('dummy-secret'), 'Secrets must never leak in ship-release summary')

  // Public hygiene check on new/modified OSS files (load off-repo blocklist dynamically when available)
  const blocklistPath =
    process.env.POLARIS_PRIVACY_BLOCKLIST ||
    path.join(os.homedir(), '.polaris-release', 'privacy-blocklist.txt')
  const dynamicPatterns = []
  if (fs.existsSync(blocklistPath)) {
    for (const line of fs.readFileSync(blocklistPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      dynamicPatterns.push(new RegExp(trimmed, 'i'))
    }
  }
  for (const rel of [
    'shared/ossClient.mjs',
    'scripts/backup-sqlite-oss.mjs',
    'scripts/ship-release.mjs',
    'deploy/aliyun-ecs/backup-sqlite-oss.sh',
    'deploy/aliyun-ecs/.env.example',
  ]) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.equal(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|LTAI[A-Za-z0-9]{12,}/.test(text),
      false,
      `${rel} must not contain private keys or real access key IDs`
    )
    for (const re of dynamicPatterns) {
      assert.equal(re.test(text), false, `${rel} matched privacy blocklist /${re.source}/`)
    }
  }

  console.log('[PASS] OSS 3. ship-release.mjs OSS dry-run & repo hygiene check')
}

async function testPrivacyGateKeystorePasswords(tempDir) {
  // Literal samples are assembled from pieces so this (public) test file never matches the gate itself.
  const SP = '-store' + 'pass'
  const KP = '-key' + 'pass'
  const KS = '--ks' + '-pass'
  const KEYP = '--key' + '-pass'
  const blocked = [
    `    ${SP} hunter2 \\`,
    `    ${KP} hunter2 \\`,
    `keytool -importkeystore -src${SP.slice(1)} hunter2`,
    `  ${KS} pass:hunter2 \\`,
    `  ${KEYP} "pass:hunter2"`,
    `  ${KS}=pass:hunter2`,
    `    store${'Password'} "hunter2"`,
    `    key${'Password'} = 'hunter2'`,
  ]
  const allowed = [
    '    -storepass:env POLARIS_TV_KEYSTORE_PASS \\',
    '    -keypass:file "$HOME/.easyremote/tv.pass" \\',
    '    -storepass "$POLARIS_TV_KEYSTORE_PASS" \\',
    '    -keypass $PASS \\',
    '  --ks-pass env:POLARIS_TV_KEYSTORE_PASS \\',
    '  --key-pass file:/run/secrets/tv.pass \\',
    '  --ks-pass pass:$PASS \\',
    '    storePassword System.getenv("POLARIS_TV_KEYSTORE_PASS")',
    '    storePassword "$keystorePass"',
  ]
  const hits = (line) => BUILTIN_SECRET_REGEXES.some((re) => re.test(line))
  for (const line of blocked) assert.equal(hits(line), true, `gate must flag hardcoded keystore password: ${line}`)
  for (const line of allowed) assert.equal(hits(line), false, `gate must allow keystore password from env/file/var: ${line}`)

  const dir = fs.mkdtempSync(path.join(tempDir, 'gate-'))
  fs.writeFileSync(path.join(dir, 'build.sh'), `#!/bin/sh\napksigner sign \\\n${blocked[3]}\n`)
  fs.writeFileSync(path.join(dir, 'ok.sh'), `#!/bin/sh\napksigner sign \\\n${allowed[4]}\n`)
  const prevBlocklist = process.env.POLARIS_PRIVACY_BLOCKLIST
  process.env.POLARIS_PRIVACY_BLOCKLIST = path.join(dir, 'no-blocklist.txt')
  try {
    const gate = runPrivacyGate(dir, ['build.sh', 'ok.sh'])
    assert.equal(gate.ok, false)
    assert.deepEqual(gate.violations.map((v) => `${v.file}:${v.line}`), ['build.sh:3'])
    // The gate and the TV build script that motivated the rule must themselves pass the built-in checks.
    const self = runPrivacyGate(ROOT, ['scripts/sync-public-repo.mjs', 'tv-android/build-apk.sh', 'tests/oss-backup-release.test.mjs'])
    assert.deepEqual(self.violations, [])
  } finally {
    if (prevBlocklist === undefined) delete process.env.POLARIS_PRIVACY_BLOCKLIST
    else process.env.POLARIS_PRIVACY_BLOCKLIST = prevBlocklist
  }

  console.log('[PASS] OSS 4. privacy gate blocks hardcoded keystore passwords')
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-oss-test-'))
  try {
    await testOssSigningAndUrls()
    await testSqliteWalOnlineBackupAndPruning(tempDir)
    await testShipReleaseOssDryRunAndHygiene(tempDir)
    await testPrivacyGateKeystorePasswords(tempDir)
    console.log('ALL OSS BACKUP & RELEASE TESTS PASSED!')
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('OSS TEST SUITE FAILED:', err)
  process.exit(1)
})
