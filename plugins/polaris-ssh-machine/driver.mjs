import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

let currentConfig = {}
const sessions = new Map()

function sendNotification(method, params) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
}
function sendResult(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}
function sendError(id, message, code = -32000) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

function parseSshConfig() {
  const cfgPath = path.join(os.homedir(), '.ssh', 'config')
  if (!fs.existsSync(cfgPath)) return []
  let text = ''
  try {
    text = fs.readFileSync(cfgPath, 'utf8')
  } catch (err) {
    // OpenSSH on Windows often leaves ~/.ssh/config readable only by Administrators and SYSTEM, which a
    // non-elevated Polaris cannot open (EPERM). Custom hosts still work; the config is skipped.
    process.stderr.write(`[polaris.machine.ssh] skipping ${cfgPath}: ${err?.message || err}\n`)
    return []
  }
  const out = []
  let current = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^Host\s+(.+)$/i)
    if (m) {
      const alias = m[1].trim().split(/\s+/)[0]
      if (!alias || alias.includes('*') || alias.includes('?')) {
        current = null
        continue
      }
      current = { id: `sshcfg:${alias}`, name: alias, host: alias, port: 22, user: '' }
      out.push(current)
      continue
    }
    if (!current) continue
    const hn = line.match(/^HostName\s+(.+)$/i)
    if (hn) current.hostName = hn[1].trim()
    const u = line.match(/^User\s+(.+)$/i)
    if (u) current.user = u[1].trim()
    const p = line.match(/^Port\s+(\d+)$/i)
    if (p) current.port = Number(p[1])
  }
  return out
}

function stopSession(sessionId, reason = 'stopped') {
  const sess = sessions.get(sessionId)
  if (!sess) return
  sessions.delete(sessionId)
  if (sess.proc && !sess.proc.killed) {
    try {
      sess.proc.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  sendNotification('session.stopped', { sessionId, reason })
}

async function handleRequest(req) {
  const { id, method, params = {} } = req
  if (params.config && typeof params.config === 'object') {
    currentConfig = { ...currentConfig, ...params.config }
  }
  switch (method) {
    case 'plugin.health': {
      const count = parseSshConfig().length + (Array.isArray(currentConfig.hosts) ? currentConfig.hosts.length : 0)
      return sendResult(id, { ok: true, status: 'ready', summary: `SSH PTY 驱动就绪（已识别 ${count} 台主机）` })
    }
    case 'plugin.discover': {
      const customHosts = (Array.isArray(currentConfig.hosts) ? currentConfig.hosts : []).map((h, idx) => ({
        id: String(h.id || `${h.user ? `${h.user}@` : ''}${h.host}` || `ssh_${idx}`),
        name: String(h.name || h.host || `SSH 主机 ${idx + 1}`),
        kind: 'ssh',
        status: h.host ? 'online' : 'offline',
        transport: 'ssh-pty',
        sshTarget: `${h.user ? `${h.user}@` : ''}${h.host}`,
        port: Number(h.port || 22),
        description: `SSH · ${h.user ? `${h.user}@` : ''}${h.host}:${h.port || 22}`,
      }))
      const cfgHosts = parseSshConfig().map((h) => ({
        id: h.id,
        name: h.name,
        kind: 'ssh',
        status: 'online',
        transport: 'ssh-config',
        sshTarget: h.name,
        port: h.port || 22,
        description: `~/.ssh/config · ${h.user ? `${h.user}@` : ''}${h.hostName || h.name}:${h.port || 22}`,
      }))
      return sendResult(id, { ok: true, targets: [...customHosts, ...cfgHosts] })
    }
    case 'plugin.launch': {
      const raw = String(params.input || '').trim()
      if (!raw) return sendError(id, '请输入 user@host 或 SSH 别名')
      return sendResult(id, {
        ok: true,
        target: {
          id: `ssh:${raw}`,
          name: raw,
          kind: 'ssh',
          status: 'online',
          transport: 'ssh-pty',
          sshTarget: raw,
          description: `SSH 目标: ${raw}`,
        },
      })
    }
    case 'session.start': {
      const sessionId = String(params.sessionId || `ssh_${Date.now()}`)
      const target = String(params.sshTarget || params.targetId || '').replace(/^sshcfg:|^ssh:/, '')
      if (!target) return sendError(id, '缺少 SSH 目标主机')
      const portArgs = params.port && Number(params.port) !== 22 ? ['-p', String(params.port)] : []
      const sshArgs = ['ssh', '-tt', ...portArgs, target]
      const pyScript = 'import pty,sys; pty.spawn(sys.argv[1:])'
      const proc = spawn(process.platform === 'win32' ? 'ssh' : 'python3', process.platform === 'win32' ? ['-tt', ...portArgs, target] : ['-c', pyScript, ...sshArgs], {
        env: { ...process.env, TERM: 'xterm-256color' },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      sessions.set(sessionId, { sessionId, proc })
      proc.stdout.on('data', (d) => sendNotification('session.terminal', { sessionId, data: d.toString('utf8') }))
      proc.stderr.on('data', (d) => sendNotification('session.terminal', { sessionId, data: d.toString('utf8') }))
      proc.on('exit', (code) => {
        if (sessions.has(sessionId)) stopSession(sessionId, `ssh_exit_${code}`)
      })
      return sendResult(id, { ok: true, sessionId, streamMode: 'terminal' })
    }
    case 'session.input': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess) return sendResult(id, { ok: false })
      const ev = params.event || {}
      const data = ev.data ?? ev.text ?? ''
      if (data) sess.proc.stdin.write(String(data))
      return sendResult(id, { ok: true })
    }
    case 'session.action': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess) return sendResult(id, { ok: false })
      const cmdMap = {
        sys_info: 'uname -a && uptime && df -h\r',
        docker_ps: 'docker ps\r',
        gpu_info: 'nvidia-smi || top -l 1 | head -n 12\r',
        ctrl_c: '\x03',
      }
      const seq = cmdMap[String(params.actionId || '')]
      if (seq) sess.proc.stdin.write(seq)
      return sendResult(id, { ok: true })
    }
    case 'session.resize':
    case 'session.ack':
      return sendResult(id, { ok: true })
    case 'session.stop':
      stopSession(String(params.sessionId || ''), 'client_stop')
      return sendResult(id, { ok: true })
    default:
      return sendError(id, `Unknown method: ${method}`, -32601)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req = null
  try {
    req = JSON.parse(trimmed)
    await handleRequest(req)
  } catch (err) {
    process.stderr.write(`[polaris.machine.ssh] error: ${err?.message || err}\n`)
    // Answer the request anyway: without a reply the host waits out its RPC timeout and reports only that.
    if (req?.id !== undefined && req?.id !== null) sendError(req.id, err?.message || String(err))
  }
})
