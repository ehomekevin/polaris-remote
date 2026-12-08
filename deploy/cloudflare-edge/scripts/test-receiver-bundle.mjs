// Exercise the CLI directly so npm lifecycle hooks cannot repair a stale receiver before the test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const edgeDir = 'deploy/cloudflare-edge'
const wrangler = path.join(repo, edgeDir, 'node_modules/wrangler/bin/wrangler.js')

for (const enabled of [false, true]) {
  test(`Wrangler deploy bundles cloud second screen ${enabled ? 'enabled' : 'disabled by default'} despite the opposite previous build`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-receiver-bundle-'))
    const cwd = path.join(root, edgeDir)
    const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' }
    delete env.VITE_CLOUD_SECOND_SCREEN
    if (enabled) env.VITE_CLOUD_SECOND_SCREEN = 'true'
    try {
      for (const file of [
        'package.json', 'shared', 'scripts/second-screen-receiver-build.mjs',
        'server/secondScreenClient.html', 'server/secondScreenTrust.js', 'server/secondScreenSubtleFallback.js',
        edgeDir + '/package.json', edgeDir + '/wrangler.jsonc', edgeDir + '/src', edgeDir + '/scripts/sync-second-screen.mjs',
      ]) {
        fs.cpSync(path.join(repo, file), path.join(root, file), { recursive: true })
      }
      for (const dir of [cwd, root]) {
        execFileSync(process.execPath, ['scripts/sync-second-screen.mjs'], {
          cwd, env: { ...env, VITE_CLOUD_SECOND_SCREEN: String(!enabled) },
        })
        const config = dir === root ? ['--config', path.join(edgeDir, 'wrangler.jsonc')] : []
        const out = path.join(dir, 'out')
        execFileSync(process.execPath, [wrangler, 'deploy', ...config, '--dry-run', '--outdir', out], { cwd: dir, env })
        const bundle = fs.readFileSync(path.join(out, 'index.js'), 'utf8')
        const flags = [...bundle.matchAll(/const cloudSecondScreenEnabled = (true|false); \/\/ VITE_CLOUD_SECOND_SCREEN/g)]
        assert.deepEqual(flags.map(match => match[1]), [String(enabled)])
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}
