/**
 * The CLI finds the device behind a device endpoint from `registered.host`, without the single-entry `peers:list`
 * that endpoints send for one more release (P8 removes it). A fake endpoint sends only `registered` with `host`; the
 * CLI must match the device by name and reach the capability check instead of reporting "not found".
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(ROOT, 'cli/easyremote-cli.mjs')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-endpoint-'))
const env = { ...process.env, HOME: home, USERPROFILE: home, EASYREMOTE_HOME: path.join(home, '.easyremote') }

async function runCli(sendPeersList) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((r) => wss.once('listening', r))
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.type !== 'register') return
      const host = { clientId: 'grace_host', codeId: '123 456 789', name: 'Grace-Host', capabilities: { realTerminal: false } }
      ws.send(JSON.stringify({ type: 'registered', peer: { clientId: msg.clientId }, endpoint: 1, host }))
      if (sendPeersList) ws.send(JSON.stringify({ type: 'peers:list', peers: [{ ...host, name: 'stale-copy' }] }))
    })
  })
  const { port } = wss.address()
  const child = spawn(process.execPath, [cli, 'term', '-d', 'Grace-Host', '--signal', `ws://127.0.0.1:${port}`], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => {
      child.kill()
      resolve('timeout')
    }, 15000)
    child.on('exit', (c) => {
      clearTimeout(t)
      resolve(c)
    })
  })
  wss.close()
  return { code, out }
}

try {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const [major, minor, patch] = version.split('.').map(Number)
  const release = JSON.parse(execFileSync(process.execPath, [cli, '--version', '--json'], {
    cwd: home, env, encoding: 'utf8', timeout: 5000,
  }))
  assert.equal(release.version, version, 'CLI version must match package.json outside the repository')
  assert.equal(release.build, major * 10000 + minor * 100 + patch, 'CLI build must match CFBundleVersion')
  console.log('[PASS] CLI reports the release version and build outside the repository')

  for (const sendPeersList of [false, true]) {
    const { code, out } = await runCli(sendPeersList)
    assert.equal(code, 1, out)
    assert.doesNotMatch(out, /未找到匹配的在线设备/, `device found from registered.host (peers:list sent: ${sendPeersList})`)
    assert.match(out, /设备「Grace-Host」当前未开启真实终端能力/, 'the endpoint descriptor wins over the compat list')
  }
  console.log('[PASS] CLI reads the device endpoint descriptor (registered.host) without the compat peers:list')
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
