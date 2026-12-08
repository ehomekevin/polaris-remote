import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { buildLocalAbilityMap } from '../shared/protocol.mjs'
import { loadConfig } from '../shared/configStore.mjs'
import { evaluateStreamerPolicy } from '../shared/streamerPolicy.mjs'
import { FileTransferEngine } from './subsystems/fileTransferEngine.mjs'
import { TmuxController } from './subsystems/tmuxController.mjs'
import { ChromeController } from './subsystems/chromeController.mjs'
import { collectSystemMetrics } from './subsystems/systemMetrics.mjs'
import { SERVICE_CONTROLLED_SOCK } from './service.mjs'
import { callUdsRpc } from './udsRpc.mjs'

const SIGNAL_URL = process.env.EASYREMOTE_SIGNAL_URL || 'ws://127.0.0.1:9446'
const HOST_NAME = process.env.EASYREMOTE_HOST_NAME || `${os.hostname()} (无界面主机)`
const CLIENT_ID =
  process.env.EASYREMOTE_HOST_ID ||
  `er_host_${crypto.createHash('md5').update(os.hostname()).digest('hex').slice(0, 10)}`

function computeCodeId(id) {
  let hash = 0
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) % 900000000
  }
  const num = String(100000000 + Math.abs(hash)).slice(0, 9)
  return num.replace(/(\d{3})(?=\d)/g, '$1 ')
}

function launchApp(appName) {
  const clean = String(appName || '').trim()
  if (!clean) return Promise.resolve({ ok: false, error: 'empty_app_name' })
  return new Promise((resolve) => {
    const proc =
      process.platform === 'darwin'
        ? spawn('open', ['-a', clean], { detached: true, stdio: 'ignore' })
        : process.platform === 'win32'
          ? spawn('cmd.exe', ['/c', 'start', '', clean], { detached: true, stdio: 'ignore' })
          : spawn('xdg-open', [clean], { detached: true, stdio: 'ignore' })
    proc.on('error', (err) => resolve({ ok: false, error: err?.message || String(err) }))
    proc.unref()
    setTimeout(() => resolve({ ok: true, appName: clean }), 150)
  })
}

function powerAction(action) {
  const act = action === 'shutdown' ? 'shutdown' : 'restart'
  return new Promise((resolve) => {
    let cmd
    let args
    if (process.platform === 'darwin') {
      cmd = 'osascript'
      args = ['-e', `tell application "System Events" to ${act === 'shutdown' ? 'shut down' : 'restart'}`]
    } else if (process.platform === 'win32') {
      cmd = 'shutdown'
      args = [act === 'shutdown' ? '/s' : '/r', '/t', '2']
    } else {
      cmd = 'systemctl'
      args = [act === 'shutdown' ? 'poweroff' : 'reboot']
    }
    const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr?.on('data', (d) => { stderr += d.toString() })
    proc.on('exit', (code) => {
      if (code === 0) resolve({ ok: true, action: act })
      else resolve({ ok: false, action: act, error: stderr.trim() || `exit_${code}` })
    })
    proc.on('error', (err) => resolve({ ok: false, error: err?.message || String(err) }))
  })
}

function setSystemMute(muted) {
  return new Promise((resolve) => {
    if (process.platform === 'darwin') {
      const proc = spawn('osascript', ['-e', `set volume ${muted ? 'with' : 'without'} output muted`], {
        stdio: 'ignore',
      })
      proc.on('exit', (code) => resolve({ ok: code === 0, muted: Boolean(muted) }))
      proc.on('error', () => resolve({ ok: false, muted: Boolean(muted) }))
      return
    }
    resolve({ ok: false, error: 'unsupported_headless_platform' })
  })
}

/**
 * Standalone headless controlled host server (mirrors UURemoteServer):
 * keeps FS / Tmux terminal / system metrics RPCs online via EasyRemoteService + Signaling WS
 * even when no GUI window is open.
 */
async function main() {
  const cfg = loadConfig()
  const fsEngine = new FileTransferEngine()
  const termOwners = new Map()
  let chromeOwner = null
  const remoteSockets = new Map()
  const portOwners = new Map()
  const sendEventTo = (toClientId, payload) => {
    if (toClientId && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'channel:event', toClientId, payload }))
    }
  }
  const chrome = new ChromeController({
    onFrame: (frame) => sendEventTo(chromeOwner, { type: 'chrome:frame', ...frame }),
    onState: (state) => sendEventTo(chromeOwner, { type: 'chrome:state', ...state }),
    onStopped: (info) => sendEventTo(chromeOwner, { type: 'chrome:stopped', ...info }),
  })
  const tmux = new TmuxController({
    onOutput: (termId, data) => {
      const owner = termOwners.get(termId)
      if (owner && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'channel:event',
            toClientId: owner,
            payload: { type: 'term:output', termId, data },
          })
        )
      }
    },
    onExit: (termId, code) => {
      const owner = termOwners.get(termId)
      termOwners.delete(termId)
      if (owner && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'channel:event',
            toClientId: owner,
            payload: { type: 'term:exit', termId, code },
          })
        )
      }
    },
  })
  const policy = evaluateStreamerPolicy({ role: 'controlled' })
  const tmuxEnv = await tmux.checkEnv()
  const metrics = await collectSystemMetrics()

  let ws = null
  const connect = () => {
    ws = new WebSocket(SIGNAL_URL)
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'register',
          clientId: CLIENT_ID,
          codeId: computeCodeId(CLIENT_ID),
          name: HOST_NAME,
          os: metrics.platform,
          runtime: 'electron',
          specs: {
            cpu: metrics.cpuModel,
            gpu: 'Headless Host',
            memory: `${metrics.memoryTotalGb} GB`,
            networkCard: metrics.lanIps[0]?.iface || 'en0',
            osVersion: `${os.type()} ${os.release()}`,
          },
          monitors: [{ id: 'headless-0', name: '后台宿主服务', resolution: '0×0', refreshRate: 60, isPrimary: true }],
          allowAssist: true,
          assistCode: cfg.headlessAssistCode || 'SERVER',
          capabilities: {
            screenCapture: false,
            inputInjection: false,
            realFs: true,
            realTerminal: true,
            realPortForward: true,
          },
          abilityMap: buildLocalAbilityMap({
            isElectron: true,
            platform: metrics.platform,
            allowH265: policy.allowH265,
            hasVirtualDisplay: false,
            hasTmux: tmuxEnv.hasTmux,
          }),
        })
      )
      console.log(`[EasyRemoteServer] registered headless host ${CLIENT_ID} -> ${SIGNAL_URL}`)
    })

    ws.on('message', async (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.type === 'channel:rpc' && msg.requestId) {
        const reply = (ok, data, error) => {
          ws.send(
            JSON.stringify({
              type: 'channel:rpc_response',
              toClientId: msg.fromClientId,
              requestId: msg.requestId,
              ok,
              data,
              error,
            })
          )
        }
        try {
          const p = msg.payload || {}
          let res
          switch (msg.action) {
            case 'system:metrics':
              res = await collectSystemMetrics()
              break
            case 'system:launch_app':
              res = await launchApp(p.appName || '')
              break
            case 'system:power_action':
              res = await powerAction(p.action || 'restart')
              break
            case 'system:mute':
              res = await setSystemMute(Boolean(p.muted))
              break
            case 'fs:list':
              res = await fsEngine.listDirectory(p.path || '')
              break
            case 'fs:list_recursive':
              res = await fsEngine.listRecursive(p.path || '')
              break
            case 'fs:mkdir':
              res = await fsEngine.makeDirectory(p.parentDir || '~', p.name || '新建文件夹')
              break
            case 'fs:remove':
              res = await fsEngine.removePath(p.path || '')
              break
            case 'fs:rename':
              res = await fsEngine.renamePath(p.path || '', p.newName || '')
              break
            case 'fs:read_file':
            case 'fs:read':
              res = await fsEngine.readFileBase64(p.path || '', p.offset, p.length)
              break
            case 'fs:write_file':
            case 'fs:write':
              res = await fsEngine.writeFileBase64(p.targetDir || '~/Downloads/EasyRemote', p.fileName || 'file.bin', p.base64 || '')
              break
            case 'fs:transfer_init':
              res = await fsEngine.initTransfer(p)
              break
            case 'fs:transfer_chunk':
              res = await fsEngine.writeChunk(p)
              break
            case 'fs:transfer_complete':
              res = await fsEngine.completeTransfer(p)
              break
            case 'term:check_env':
              res = await tmux.checkEnv()
              break
            case 'term:list':
              res = await tmux.listSessions()
              break
            case 'term:open':
              termOwners.set(p.termId, msg.fromClientId)
              res = await tmux.openSession(p.termId, p.cwd || '~', p.name || '', {
                cols: p.cols,
                rows: p.rows,
                useTmux: p.useTmux,
                attachExisting: p.attachExisting,
              })
              break
            case 'term:attach':
              if (p.termId) termOwners.set(p.termId, msg.fromClientId)
              res = await tmux.attachSession(p.termId, { cols: p.cols, rows: p.rows, replay: p.replay })
              break
            case 'term:resize':
              res = await tmux.resizeSession(p.termId, p.cols, p.rows)
              break
            case 'term:rename':
              res = await tmux.renameSession(p.termId, p.name || '')
              break
            case 'term:input':
              res = await tmux.writeSession(p.termId, p.data || '')
              break
            case 'term:detach':
              if (termOwners.get(p.termId) === msg.fromClientId) termOwners.delete(p.termId)
              res = await tmux.detachSession(p.termId)
              break
            case 'term:kill':
              termOwners.delete(p.termId)
              res = await tmux.killSession(p.termId)
              break
            case 'term:close':
              termOwners.delete(p.termId)
              res = await tmux.closeSession(p.termId, { detachOnly: Boolean(p.detachOnly) })
              break
            case 'chrome:check_env':
              res = await chrome.checkEnv()
              break
            case 'chrome:start':
              chromeOwner = msg.fromClientId
              res = await chrome.start(p)
              break
            case 'chrome:stop':
              res = await chrome.stop()
              break
            case 'chrome:list_tabs':
              res = { ok: true, tabs: await chrome.listTabs() }
              break
            case 'chrome:open_tab':
              res = await chrome.openTab(p.url)
              break
            case 'chrome:close_tab':
              res = await chrome.closeTab(p.targetId)
              break
            case 'chrome:attach':
              chromeOwner = msg.fromClientId
              res = await chrome.attachTab(p.targetId, p)
              break
            case 'chrome:detach':
              if (chromeOwner === msg.fromClientId) chromeOwner = null
              res = chrome.detachTab()
              break
            case 'chrome:navigate':
              res = await chrome.navigate(p.targetId, p.url || '')
              break
            case 'chrome:nav_action':
              res = await chrome.navAction(p.targetId, p.action || 'reload')
              break
            case 'chrome:resize':
              res = await chrome.resizeViewport(p.targetId, p.width, p.height)
              break
            case 'chrome:input':
              res = await chrome.injectInput(p.targetId, p.event || p)
              break
            case 'chrome:ack_frame':
            case 'chrome:frame_ack': // name older controllers send
              res = chrome.ackFrame(p.targetId, { frameSeq: Number(p.frameSeq || 0), ts: p.ts })
              break
            case 'port:open': {
              const connId = p.connId
              portOwners.set(connId, msg.fromClientId)
              res = await new Promise((resolve) => {
                const sock = net.createConnection(
                  { host: p.host || '127.0.0.1', port: Number(p.port) },
                  () => resolve({ ok: true })
                )
                remoteSockets.set(connId, sock)
                sock.on('data', (buf) => {
                  sendEventTo(portOwners.get(connId), {
                    type: 'port:data',
                    connId,
                    base64: buf.toString('base64'),
                  })
                })
                sock.on('close', () => {
                  const owner = portOwners.get(connId)
                  remoteSockets.delete(connId)
                  portOwners.delete(connId)
                  sendEventTo(owner, { type: 'port:closed', connId })
                })
                sock.on('error', (err) => {
                  remoteSockets.delete(connId)
                  portOwners.delete(connId)
                  resolve({ ok: false, error: err.message })
                })
              })
              break
            }
            case 'port:data': {
              const sock = remoteSockets.get(p.connId)
              if (sock && !sock.destroyed && p.base64) {
                sock.write(Buffer.from(p.base64, 'base64'))
              }
              res = { ok: true }
              break
            }
            case 'port:close': {
              const sock = remoteSockets.get(p.connId)
              if (sock) sock.destroy()
              remoteSockets.delete(p.connId)
              portOwners.delete(p.connId)
              res = { ok: true }
              break
            }
            default:
              return reply(false, null, `Unsupported headless RPC: ${msg.action}`)
          }
          reply(true, res)
        } catch (err) {
          reply(false, null, err?.message || String(err))
        }
      }
    })

    ws.on('close', () => setTimeout(connect, 3000))
    ws.on('error', () => {})
  }

  connect()
  setInterval(() => {
    callUdsRpc(SERVICE_CONTROLLED_SOCK, 'service:heartbeat', {
      role: 'controlled',
      codeId: computeCodeId(CLIENT_ID),
      allowAssist: true,
    }).catch(() => {})
  }, 5000)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((err) => {
    console.error('[EasyRemoteServer] fatal:', err)
    process.exit(1)
  })
}
