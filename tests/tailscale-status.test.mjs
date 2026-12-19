import assert from 'node:assert/strict'
import { HostAgent } from '../electron/hostAgent.cjs'
import { getTailscaleStatus } from '../runtime/subsystems/tailscaleService.mjs'

// Finder launches are not terminal sessions. Model the app binary returning no CLI output.
const inherited = process.env.TAILSCALE_BE_CLI
let command
const status = await getTailscaleStatus({}, async (_bin, args, options) => {
  command = { args, env: options.env }
  const cli = process.platform !== 'darwin' || options.env?.TAILSCALE_BE_CLI === '1'
  return { stdout: cli ? '{"BackendState":"Running"}' : '' }
})
assert.deepEqual(command?.args, ['status', '--json'])
assert.equal(status.running, true)
assert.equal(process.env.TAILSCALE_BE_CLI, inherited)
if (process.platform === 'darwin') assert.equal(command.env.HOME, process.env.HOME)

async function diagnose(run) {
  const subs = {
    tailscaleService: { getTailscaleStatus: (opts) => getTailscaleStatus(opts, run) },
    lanDiscovery: { discoverLanSignalingServers: async () => ({ servers: [] }) },
    nodeProber: { probeStunServers: async () => ({ servers: [] }) },
  }
  const agent = { ensureSubsystems: async () => subs }
  const result = await HostAgent.prototype.networkDiagnose.call(agent)
  return result.hops.tailscale
}

for (const stdout of ['', 'invalid JSON', '{}']) {
  const hop = await diagnose(async () => ({ stdout }))
  assert.equal(hop.running, false)
  assert.equal(hop.probeFailed, true)
  assert.match(hop.summary, /检测失败/)
}
const timedOut = await diagnose(async () => { throw new Error('timeout') })
assert.equal(timedOut.probeFailed, true)
assert.match(timedOut.summary, /检测失败/)
const stopped = await diagnose(async () => ({ stdout: '{"BackendState":"Stopped"}' }))
assert.equal(stopped.probeFailed, false)
assert.match(stopped.summary, /未连接/)
const missing = await diagnose(async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) })
assert.equal(missing.installed, false)
assert.equal(missing.probeFailed, false)
assert.match(missing.summary, /未安装/)
console.log('[PASS] Tailscale CLI environment, status failures, stopped and missing client')
