import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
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

function resolveAdbBinary() {
  const candidates = [
    String(currentConfig.adbPath || '').trim(),
    'adb',
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
  ].filter(Boolean)
  for (const c of candidates) {
    if (c === 'adb' || fs.existsSync(c)) return c
  }
  return ''
}

async function runAdb(adb, args, opts = {}) {
  return execFileAsync(adb, args, {
    timeout: opts.timeout || 8000,
    encoding: opts.binary ? 'buffer' : 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
}

async function discoverAndroidDevices(adb) {
  const { stdout } = await runAdb(adb, ['devices', '-l'])
  const lines = String(stdout || '').split(/\r?\n/).slice(1)
  const targets = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    const serial = parts[0]
    const state = parts[1] || 'offline'
    const modelMatch = trimmed.match(/model:([^\s]+)/)
    const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : serial
    let width = 1080
    let height = 2400
    if (state === 'device') {
      try {
        const sizeRes = await runAdb(adb, ['-s', serial, 'shell', 'wm', 'size'], { timeout: 3000 })
        const m = String(sizeRes.stdout || '').match(/(\d+)x(\d+)/)
        if (m) {
          width = Number(m[1])
          height = Number(m[2])
        }
      } catch {
        // ignore wm size failure
      }
    }
    targets.push({
      id: serial,
      name: `${model} (${serial})`,
      kind: 'android-adb',
      status: state === 'device' ? 'online' : 'offline',
      transport: serial.includes(':') ? 'adb-wifi' : 'adb-usb',
      width,
      height,
      description: `Android ${width}×${height} · 状态: ${state}`,
    })
  }
  return targets
}

function stopSession(sessionId, reason = 'stopped') {
  const sess = sessions.get(sessionId)
  if (!sess) return
  sess.stopped = true
  sessions.delete(sessionId)
  sendNotification('session.stopped', { sessionId, reason })
}

async function startCaptureLoop(sess, adb) {
  const minInterval = Math.round(1000 / Math.max(1, Math.min(15, Number(currentConfig.fps || 6))))
  while (!sess.stopped && sessions.has(sess.sessionId)) {
    const t0 = Date.now()
    try {
      const { stdout } = await runAdb(adb, ['-s', sess.serial, 'exec-out', 'screencap', '-p'], {
        binary: true,
        timeout: 6000,
      })
      if (Buffer.isBuffer(stdout) && stdout.length > 64) {
        sess.seq += 1
        sendNotification('session.frame', {
          sessionId: sess.sessionId,
          targetId: sess.serial,
          dataUrl: `data:image/png;base64,${stdout.toString('base64')}`,
          width: sess.width,
          height: sess.height,
          frameSeq: sess.seq,
          ts: Date.now(),
        })
      }
    } catch (err) {
      sendNotification('plugin.log', { level: 'stderr', message: `screencap error: ${err?.message || err}` })
      await new Promise((r) => setTimeout(r, 800))
    }
    const elapsed = Date.now() - t0
    if (elapsed < minInterval) {
      await new Promise((r) => setTimeout(r, minInterval - elapsed))
    }
  }
}

async function handleRequest(req) {
  const { id, method, params = {} } = req
  if (params.config && typeof params.config === 'object') {
    currentConfig = { ...currentConfig, ...params.config }
  }
  const adb = resolveAdbBinary()

  switch (method) {
    case 'plugin.health': {
      if (!adb) {
        return sendResult(id, { ok: true, status: 'missing-binary', summary: '未检测到 adb，可执行 brew install android-platform-tools' })
      }
      try {
        const { stdout } = await runAdb(adb, ['version'], { timeout: 3000 })
        const ver = String(stdout || '').split('\n')[0] || 'adb'
        return sendResult(id, { ok: true, status: 'ready', summary: `已就绪: ${ver}` })
      } catch {
        return sendResult(id, { ok: true, status: 'missing-binary', summary: 'adb 未就绪，请在插件设置配置 adbPath' })
      }
    }

    case 'plugin.discover': {
      if (!adb) return sendResult(id, { ok: true, targets: [] })
      try {
        return sendResult(id, { ok: true, targets: await discoverAndroidDevices(adb) })
      } catch (err) {
        return sendResult(id, { ok: false, targets: [], error: err?.message || String(err) })
      }
    }

    case 'plugin.launch': {
      if (!adb) return sendError(id, '未检测到 adb 命令')
      const endpoint = String(params.input || params.address || '').trim()
      if (!endpoint) return sendError(id, '请输入无线调试地址，如 192.168.1.88:5555')
      const { stdout } = await runAdb(adb, ['connect', endpoint], { timeout: 8000 })
      return sendResult(id, { ok: true, message: String(stdout || '').trim() })
    }

    case 'session.start': {
      if (!adb) return sendError(id, '未检测到 adb，无法启动 Android 远控')
      const serial = String(params.targetId || '')
      const sessionId = String(params.sessionId || `adb_${Date.now()}`)
      const sess = {
        sessionId,
        serial,
        width: Number(params.width || 1080),
        height: Number(params.height || 2400),
        seq: 0,
        downPt: null,
        stopped: false,
      }
      sessions.set(sessionId, sess)
      void startCaptureLoop(sess, adb)
      return sendResult(id, { ok: true, sessionId, streamMode: 'frames', width: sess.width, height: sess.height })
    }

    case 'session.input': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess || !adb) return sendResult(id, { ok: false })
      const ev = params.event || {}
      const px = Math.round(Math.max(0, Math.min(1, Number(ev.nx ?? 0.5))) * sess.width)
      const py = Math.round(Math.max(0, Math.min(1, Number(ev.ny ?? 0.5))) * sess.height)
      const kind = String(ev.kind || ev.type || '')
      if (kind === 'mouse_down') {
        sess.downPt = { x: px, y: py, ts: Date.now() }
      } else if (kind === 'mouse_up') {
        const start = sess.downPt
        sess.downPt = null
        if (start && Math.hypot(px - start.x, py - start.y) > 22) {
          void runAdb(adb, ['-s', sess.serial, 'shell', 'input', 'swipe', String(start.x), String(start.y), String(px), String(py), '180']).catch(() => {})
        } else {
          void runAdb(adb, ['-s', sess.serial, 'shell', 'input', 'tap', String(px), String(py)]).catch(() => {})
        }
      } else if (kind === 'mouse_wheel') {
        const dy = Number(ev.dy || 0)
        const y2 = dy > 0 ? Math.min(sess.height - 1, py + 260) : Math.max(0, py - 260)
        void runAdb(adb, ['-s', sess.serial, 'shell', 'input', 'swipe', String(px), String(py), String(px), String(y2), '160']).catch(() => {})
      } else if (kind === 'text_input' && ev.text) {
        const safe = String(ev.text).replace(/ /g, '%s')
        void runAdb(adb, ['-s', sess.serial, 'shell', 'input', 'text', safe]).catch(() => {})
      } else if (kind === 'key_event' && ev.action !== 'up') {
        const code = String(ev.code || '')
        const keyMap = { Enter: '66', Backspace: '67', Escape: '4', ArrowUp: '19', ArrowDown: '20', ArrowLeft: '21', ArrowRight: '22' }
        if (keyMap[code]) {
          void runAdb(adb, ['-s', sess.serial, 'shell', 'input', 'keyevent', keyMap[code]]).catch(() => {})
        }
      }
      return sendResult(id, { ok: true })
    }

    case 'session.action': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess || !adb) return sendResult(id, { ok: false })
      const actionMap = { home: '3', back: '4', recent: '187', power: '26', vol_up: '24', vol_down: '25' }
      const kc = actionMap[String(params.actionId || '')]
      if (kc) await runAdb(adb, ['-s', sess.serial, 'shell', 'input', 'keyevent', kc]).catch(() => {})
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
    process.stderr.write(`[polaris.android.adb] error: ${err?.message || err}\n`)
    // Answer the request anyway: without a reply the host waits out its RPC timeout and reports only that.
    if (req?.id !== undefined && req?.id !== null) sendError(req.id, err?.message || String(err))
  }
})
