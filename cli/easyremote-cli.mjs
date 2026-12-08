#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { WebSocket } from 'ws'
import { loadConfig, saveConfig } from '../shared/configStore.mjs'
import { evaluateStreamerPolicy } from '../shared/streamerPolicy.mjs'
import { DAEMON_SOCKET_PATH } from '../runtime/daemon.mjs'
import { SERVICE_CONTROLLER_SOCK } from '../runtime/service.mjs'
import { PluginManager } from '../runtime/subsystems/pluginManager.mjs'
import { detectSystemProxy, testProxy } from '../runtime/subsystems/proxyManager.mjs'
import { collectSystemMetrics } from '../runtime/subsystems/systemMetrics.mjs'
import { TmuxController } from '../runtime/subsystems/tmuxController.mjs'
import { callUdsRpc } from '../runtime/udsRpc.mjs'

const rawArgs = process.argv.slice(2)
const jsonMode = rawArgs.includes('--json')

function parseFlagsAndPositionals(argv) {
  const positionals = []
  const flags = {
    device: '',
    signal: '',
    cwd: '~',
    attach: false,
    visible: false,
    port: '',
    remotePort: '',
    url: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') continue
    if (a === '--attach' || a === '-a') {
      flags.attach = true
      continue
    }
    if (a === '--visible') {
      flags.visible = true
      continue
    }
    if ((a === '-d' || a === '--device') && i + 1 < argv.length) {
      flags.device = argv[++i]
      continue
    }
    if (a.startsWith('--device=')) {
      flags.device = a.slice('--device='.length)
      continue
    }
    if ((a === '-s' || a === '--signal') && i + 1 < argv.length) {
      flags.signal = argv[++i]
      continue
    }
    if (a.startsWith('--signal=')) {
      flags.signal = a.slice('--signal='.length)
      continue
    }
    if (a === '--cwd' && i + 1 < argv.length) {
      flags.cwd = argv[++i]
      continue
    }
    if (a.startsWith('--cwd=')) {
      flags.cwd = a.slice('--cwd='.length)
      continue
    }
    if ((a === '-p' || a === '--port') && i + 1 < argv.length) {
      flags.port = argv[++i]
      continue
    }
    if (a.startsWith('--port=')) {
      flags.port = a.slice('--port='.length)
      continue
    }
    if (a === '--remote-port' && i + 1 < argv.length) {
      flags.remotePort = argv[++i]
      continue
    }
    if (a.startsWith('--remote-port=')) {
      flags.remotePort = a.slice('--remote-port='.length)
      continue
    }
    if (a === '--url' && i + 1 < argv.length) {
      flags.url = argv[++i]
      continue
    }
    if (a.startsWith('--url=')) {
      flags.url = a.slice('--url='.length)
      continue
    }
    positionals.push(a)
  }
  return { flags, positionals }
}

const { flags, positionals } = parseFlagsAndPositionals(rawArgs)
const [cmd, sub, arg3, arg4] = positionals

function printOut(payload) {
  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2))
  } else if (typeof payload === 'string') {
    console.log(payload)
  } else {
    console.log(payload)
  }
}

function resolveSignalWsUrl() {
  const cfg = loadConfig()
  const raw =
    flags.signal ||
    process.env.EASYREMOTE_SIGNAL_URL ||
    cfg.signalingUrl ||
    'ws://127.0.0.1:9446'
  if (raw.startsWith('http://')) return `ws://${raw.slice(7)}`
  if (raw.startsWith('https://')) return `wss://${raw.slice(8)}`
  return raw
}

function resolveSignalHttpUrl(wsUrl) {
  try {
    const u = new URL(wsUrl)
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
    u.pathname = ''
    u.search = ''
    return u.toString().replace(/\/$/, '')
  } catch {
    return 'http://127.0.0.1:9446'
  }
}

function matchPeer(peers, target) {
  const q = String(target || '').trim()
  if (!q) return null
  const qCompact = q.replace(/\s+/g, '')
  const exact = peers.find(
    (p) =>
      p.clientId === q ||
      String(p.codeId || '').replace(/\s+/g, '') === qCompact ||
      String(p.name || '').toLowerCase() === q.toLowerCase()
  )
  if (exact) return exact
  const partial = peers.filter(
    (p) =>
      String(p.name || '').toLowerCase().includes(q.toLowerCase()) ||
      String(p.ip || '').includes(q)
  )
  if (partial.length === 0) return null
  return partial.find((p) => p.capabilities?.realTerminal) || partial[0]
}

async function createRemoteBridge(wsUrl) {
  const ws = new WebSocket(wsUrl)
  const pendingRpc = new Map()
  const outListeners = new Set()
  const exitListeners = new Set()
  const eventListeners = new Set()
  let latestPeers = []
  let endpointHost = false

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`连接信令超时: ${wsUrl}`)), 6000)
    ws.on('open', () => {
      const ephId = `er_cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      ws.send(
        JSON.stringify({
          type: 'register',
          clientId: ephId,
          codeId: '000 000 000',
          name: `easyremote-cli (${os.hostname()})`,
          os: process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'macos',
          runtime: 'electron',
          ephemeral: true,
          specs: { cpu: '', gpu: '', memory: '', networkCard: '', osVersion: '' },
          monitors: [],
          allowAssist: false,
          assistCode: '',
          capabilities: {
            screenCapture: false,
            inputInjection: false,
            realFs: false,
            realTerminal: false,
            realPortForward: false,
          },
        })
      )
    })

    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      // A device endpoint (P5+) describes only its own device in `registered.host` / `host:update`; its single-entry
      // `peers:list` is a compatibility copy that P8 removes. A hub (cloud or self-hosted) sends `peers:list`.
      if ((msg.type === 'registered' || msg.type === 'host:update') && msg.host?.clientId) {
        endpointHost = true
        latestPeers = [msg.host]
        clearTimeout(timeout)
        resolve()
        return
      }
      if (msg.type === 'peers:list' && Array.isArray(msg.peers)) {
        if (endpointHost) return
        latestPeers = msg.peers
        clearTimeout(timeout)
        resolve()
        return
      }
      if (msg.type === 'registered' && !latestPeers.length) {
        // Wait briefly for peers:list, otherwise resolve on registered
        setTimeout(() => {
          clearTimeout(timeout)
          resolve()
        }, 120)
        return
      }
      if (msg.type === 'channel:rpc_response' && msg.requestId) {
        const pending = pendingRpc.get(msg.requestId)
        if (pending) {
          clearTimeout(pending.timer)
          pendingRpc.delete(msg.requestId)
          if (msg.ok) pending.resolve(msg.data)
          else pending.reject(new Error(msg.error || 'RPC failed'))
        }
        return
      }
      if (msg.type === 'channel:event' && msg.payload) {
        for (const fn of eventListeners) fn(msg.payload)
        if (msg.payload.type === 'term:output') {
          for (const fn of outListeners) fn(msg.payload)
        } else if (msg.payload.type === 'term:exit') {
          for (const fn of exitListeners) fn(msg.payload)
        }
      }
    })

    ws.on('error', (err) => {
      clearTimeout(timeout)
      reject(err)
    })
  })

  if (latestPeers.length === 0) {
    try {
      const res = await fetch(`${resolveSignalHttpUrl(wsUrl)}/api/v1/device/list`)
      const data = await res.json()
      if (Array.isArray(data.devices)) latestPeers = data.devices
    } catch {
      // ignore fallback error
    }
  }

  const rpc = (toClientId, action, payload = {}) =>
    new Promise((resolve, reject) => {
      const requestId = `cli_rpc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      const timer = setTimeout(() => {
        pendingRpc.delete(requestId)
        reject(new Error(`RPC ${action} 超时`))
      }, 15000)
      pendingRpc.set(requestId, { resolve, reject, timer })
      ws.send(JSON.stringify({ type: 'channel:rpc', toClientId, requestId, action, payload }))
    })

  return {
    peers: latestPeers,
    rpc,
    onOutput: (fn) => {
      outListeners.add(fn)
      return () => outListeners.delete(fn)
    },
    onExit: (fn) => {
      exitListeners.add(fn)
      return () => exitListeners.delete(fn)
    },
    onEvent: (fn) => {
      eventListeners.add(fn)
      return () => eventListeners.delete(fn)
    },
    close: () => {
      try {
        ws.close()
      } catch {
        // ignore
      }
    },
  }
}

async function runInteractiveRemoteTty(bridge, targetClientId, termId, initialScrollback) {
  if (initialScrollback) {
    process.stdout.write(initialScrollback)
  }
  if (!jsonMode && process.stdout.isTTY) {
    process.stderr.write(`\x1b[90m[已连接远端终端 ${termId} · 按 Ctrl+] 断开并保持后台运行]\x1b[0m\r\n`)
  }

  return new Promise((resolve) => {
    let finished = false
    const cleanup = (detach) => {
      if (finished) return
      finished = true
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false)
        } catch {
          // ignore
        }
        process.stdin.pause()
      }
      process.stdin.removeListener('data', onStdinData)
      process.stdout.removeListener('resize', onResize)
      unsubOut()
      unsubExit()
      const finish = () => {
        bridge.close()
        resolve()
      }
      if (detach) {
        bridge.rpc(targetClientId, 'term:detach', { termId }).catch(() => {}).finally(finish)
      } else {
        finish()
      }
    }

    const unsubOut = bridge.onOutput((ev) => {
      if (ev.termId === termId && typeof ev.data === 'string') {
        process.stdout.write(ev.data)
      }
    })
    const unsubExit = bridge.onExit((ev) => {
      if (ev.termId === termId) {
        process.stdout.write(`\r\n[远端终端已退出 code=${ev.code ?? 0}]\r\n`)
        cleanup(false)
      }
    })

    const onResize = () => {
      const cols = process.stdout.columns || 100
      const rows = process.stdout.rows || 30
      bridge.rpc(targetClientId, 'term:resize', { termId, cols, rows }).catch(() => {})
    }

    const onStdinData = (buf) => {
      // Ctrl+] (0x1d) detaches cleanly
      if (buf.includes(0x1d)) {
        process.stdout.write('\r\n[已分离远端终端会话，进程保持后台运行]\r\n')
        cleanup(true)
        return
      }
      bridge.rpc(targetClientId, 'term:input', { termId, data: buf.toString('utf8') }).catch(() => {})
    }

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
    }
    process.stdin.resume()
    process.stdin.on('data', onStdinData)
    process.stdout.on('resize', onResize)
  })
}

async function handleRemoteTermCommand() {
  if (!flags.device) {
    console.error('请通过 -d <设备名|DeviceID|ClientID> 指定目标设备')
    process.exit(1)
  }
  const wsUrl = resolveSignalWsUrl()
  const bridge = await createRemoteBridge(wsUrl)
  const peer = matchPeer(bridge.peers, flags.device)
  if (!peer) {
    bridge.close()
    console.error(`未找到匹配的在线设备: ${flags.device}`)
    process.exit(1)
  }
  if (!peer.capabilities?.realTerminal) {
    bridge.close()
    console.error(`设备「${peer.name}」当前未开启真实终端能力（请确认桌面端/宿主服务已运行）`)
    process.exit(1)
  }

  const action = sub || 'list'
  const findSessionId = async (query) => {
    const listRes = await bridge.rpc(peer.clientId, 'term:list', {})
    const sessions = listRes?.sessions || []
    return sessions.find((s) => s.id === query || s.name === query) || null
  }

  try {
    if (action === 'list') {
      const res = await bridge.rpc(peer.clientId, 'term:list', {})
      if (jsonMode) {
        printOut({ ok: true, device: peer.name, clientId: peer.clientId, ...res })
      } else {
        const list = res?.sessions || []
        console.log(`设备 ${peer.name} (${peer.ip}) 终端会话 [${list.length}] (tmux=${Boolean(res?.hasTmux)}, pty=${Boolean(res?.hasPty)}):`)
        for (const s of list) {
          console.log(`  - ${s.name}  (id=${s.id}, ${s.isTmux ? 'tmux' : 'pty'}, ${s.attached ? 'attached' : 'detached'})`)
        }
      }
      bridge.close()
      return
    }

    if (action === 'new') {
      const name = arg3 || `cli_${Date.now().toString(36).slice(-4)}`
      const termId = `rterm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      const cols = process.stdout.columns || 100
      const rows = process.stdout.rows || 30
      const res = await bridge.rpc(peer.clientId, 'term:open', {
        termId,
        cwd: flags.cwd || '~',
        name,
        cols,
        rows,
        attachExisting: true,
      })
      if (flags.attach) {
        await runInteractiveRemoteTty(bridge, peer.clientId, res.termId || termId, res.scrollback || '')
        return
      }
      printOut({ ok: true, device: peer.name, ...res })
      await bridge.rpc(peer.clientId, 'term:detach', { termId: res.termId || termId }).catch(() => {})
      bridge.close()
      return
    }

    if (action === 'attach') {
      const target = arg3
      if (!target) {
        console.error('请指定要挂载的会话名或 ID: easyremote-cli term -d <target> attach <name>')
        process.exit(1)
      }
      const matched = await findSessionId(target)
      const cols = process.stdout.columns || 100
      const rows = process.stdout.rows || 30
      const termId = matched?.id || target
      const res = matched
        ? await bridge.rpc(peer.clientId, 'term:attach', { termId, cols, rows, replay: true })
        : await bridge.rpc(peer.clientId, 'term:open', {
            termId,
            cwd: flags.cwd || '~',
            name: target,
            cols,
            rows,
            attachExisting: true,
          })
      if (!res?.ok) {
        throw new Error(res?.error || '挂载远端会话失败')
      }
      await runInteractiveRemoteTty(bridge, peer.clientId, res.termId || termId, res.scrollback || '')
      return
    }

    if (action === 'rename') {
      if (!arg3 || !arg4) {
        console.error('用法: easyremote-cli term -d <target> rename <oldName|id> <newName>')
        process.exit(1)
      }
      const matched = await findSessionId(arg3)
      const res = await bridge.rpc(peer.clientId, 'term:rename', {
        termId: matched?.id || arg3,
        name: arg4,
      })
      printOut(res)
      bridge.close()
      return
    }

    if (action === 'kill') {
      if (!arg3) {
        console.error('用法: easyremote-cli term -d <target> kill <name|id>')
        process.exit(1)
      }
      const matched = await findSessionId(arg3)
      const res = await bridge.rpc(peer.clientId, 'term:kill', {
        termId: matched?.id || arg3,
      })
      printOut(res)
      bridge.close()
      return
    }

    if (action === 'has') {
      if (!arg3) {
        console.error('用法: easyremote-cli term -d <target> has <name|id>')
        process.exit(1)
      }
      const matched = await findSessionId(arg3)
      const exists = Boolean(matched)
      printOut({ ok: exists, exists, session: matched || null })
      bridge.close()
      process.exit(exists ? 0 : 1)
    }

    console.error(`Unknown term subcommand: ${action}`)
    bridge.close()
    process.exit(1)
  } catch (err) {
    bridge.close()
    console.error(err?.message || err)
    process.exit(1)
  }
}

async function handleLocalTermCommand() {
  const tmux = new TmuxController()
  const env = await tmux.checkEnv()
  const action = sub || 'list'

  if (action === 'list') {
    const res = await tmux.listSessions()
    if (jsonMode) return printOut(res)
    console.log(`本机终端会话 [${res.sessions.length}] (tmux=${res.hasTmux}, pty=${res.hasPty}):`)
    for (const s of res.sessions) {
      console.log(`  - ${s.name} (id=${s.id}, ${s.isTmux ? 'tmux' : 'pty'})`)
    }
    return
  }

  if (action === 'new') {
    const name = arg3 || `local_${Date.now().toString(36).slice(-4)}`
    if (env.hasTmux && env.tmuxPath) {
      const tmuxArgs = flags.attach ? ['new-session', '-A', '-s', name] : ['new-session', '-d', '-s', name]
      const r = spawnSync(env.tmuxPath, tmuxArgs, { stdio: flags.attach ? 'inherit' : 'pipe' })
      if (r.status !== 0) process.exit(r.status || 1)
      if (!flags.attach) printOut({ ok: true, name, isTmux: true })
      return
    }
    // Without tmux, attach directly with interactive shell
    const sh = env.defaultShell || '/bin/zsh'
    const r = spawnSync(sh, process.platform === 'win32' ? [] : ['-il'], { stdio: 'inherit' })
    process.exit(r.status || 0)
  }

  if (action === 'attach') {
    const name = arg3 || 'default'
    if (env.hasTmux && env.tmuxPath) {
      const r = spawnSync(env.tmuxPath, ['new-session', '-A', '-s', name], { stdio: 'inherit' })
      process.exit(r.status || 0)
    }
    const sh = env.defaultShell || '/bin/zsh'
    const r = spawnSync(sh, process.platform === 'win32' ? [] : ['-il'], { stdio: 'inherit' })
    process.exit(r.status || 0)
  }

  if (action === 'rename') {
    if (!arg3 || !arg4) {
      console.error('用法: easyremote-cli lterm rename <oldName> <newName>')
      process.exit(1)
    }
    const res = await tmux.renameSession(`tmux:${arg3}`, arg4)
    return printOut(res)
  }

  if (action === 'kill') {
    if (!arg3) {
      console.error('用法: easyremote-cli lterm kill <name>')
      process.exit(1)
    }
    const res = await tmux.killSession(`tmux:${arg3}`)
    return printOut(res)
  }

  if (action === 'has') {
    if (!arg3) {
      console.error('用法: easyremote-cli lterm has <name>')
      process.exit(1)
    }
    const list = await tmux.listSessions()
    const found = (list.sessions || []).find((s) => s.name === arg3 || s.id === arg3)
    printOut({ ok: Boolean(found), exists: Boolean(found), session: found || null })
    process.exit(found ? 0 : 1)
  }

  console.error(`Unknown lterm subcommand: ${action}`)
  process.exit(1)
}

async function handleChromeCommand() {
  if (!flags.device) {
    console.error('请通过 -d <设备名|DeviceID|ClientID> 指定目标设备')
    process.exit(1)
  }
  const wsUrl = resolveSignalWsUrl()
  const bridge = await createRemoteBridge(wsUrl)
  const peer = matchPeer(bridge.peers, flags.device)
  if (!peer) {
    bridge.close()
    console.error(`未找到匹配的在线设备: ${flags.device}`)
    process.exit(1)
  }

  const action = sub || 'status'
  try {
    if (action === 'status') {
      const env = await bridge.rpc(peer.clientId, 'chrome:check_env', {})
      const tabsRes = env?.running ? await bridge.rpc(peer.clientId, 'chrome:list_tabs', {}) : { tabs: [] }
      printOut({ ok: true, device: peer.name, ...env, tabs: tabsRes?.tabs || [] })
      bridge.close()
      return
    }

    if (action === 'start') {
      const res = await bridge.rpc(peer.clientId, 'chrome:start', {
        headless: !flags.visible,
        port: flags.port ? Number(flags.port) : undefined,
        initialUrl: flags.url || arg3 || undefined,
      })
      printOut({ ok: Boolean(res?.ok), device: peer.name, ...res })
      bridge.close()
      return
    }

    if (action === 'stop') {
      const res = await bridge.rpc(peer.clientId, 'chrome:stop', {})
      printOut({ ok: Boolean(res?.ok), device: peer.name, ...res })
      bridge.close()
      return
    }

    if (action === 'tabs') {
      const res = await bridge.rpc(peer.clientId, 'chrome:list_tabs', {})
      if (jsonMode) {
        printOut({ ok: true, device: peer.name, tabs: res?.tabs || [] })
      } else {
        const list = res?.tabs || []
        console.log(`设备 ${peer.name} 远程 Chrome 标签页 [${list.length}]:`)
        for (const t of list) {
          console.log(`  - [${t.id}] ${t.title}  (${t.url})`)
        }
      }
      bridge.close()
      return
    }

    if (action === 'open') {
      const targetUrl = arg3 || flags.url || 'https://www.baidu.com'
      const res = await bridge.rpc(peer.clientId, 'chrome:open_tab', { url: targetUrl })
      printOut({ ok: Boolean(res?.ok), device: peer.name, ...res })
      bridge.close()
      return
    }

    if (action === 'close') {
      if (!arg3) {
        console.error('用法: easyremote-cli chrome -d <target> close <targetId>')
        process.exit(1)
      }
      const res = await bridge.rpc(peer.clientId, 'chrome:close_tab', { targetId: arg3 })
      printOut({ ok: Boolean(res?.ok), device: peer.name, ...res })
      bridge.close()
      return
    }

    if (action === 'tunnel') {
      const env = await bridge.rpc(peer.clientId, 'chrome:check_env', {})
      let remotePort = flags.remotePort ? Number(flags.remotePort) : Number(env?.port || 9229)
      if (!env?.running) {
        const started = await bridge.rpc(peer.clientId, 'chrome:start', {
          headless: !flags.visible,
          initialUrl: flags.url || 'https://www.baidu.com',
        })
        if (!started?.ok) throw new Error(started?.error || '启动远端 Chrome 失败')
        remotePort = Number(started.port || remotePort)
      }
      const localPort = flags.port ? Number(flags.port) : 9222
      const sockets = new Map()

      bridge.onEvent((ev) => {
        if (ev.type === 'port:data') {
          const entry = sockets.get(ev.connId)
          if (entry?.sock && !entry.sock.destroyed && ev.base64) {
            entry.sock.write(Buffer.from(ev.base64, 'base64'))
          }
        } else if (ev.type === 'port:closed') {
          const entry = sockets.get(ev.connId)
          if (entry) {
            sockets.delete(ev.connId)
            entry.sock.destroy()
          }
        }
      })

      const srv = net.createServer((sock) => {
        const connId = `cli_cdp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        const state = { sock, ready: false, queue: [] }
        sockets.set(connId, state)

        bridge
          .rpc(peer.clientId, 'port:open', { connId, host: '127.0.0.1', port: remotePort })
          .then((res) => {
            if (!res?.ok) {
              sockets.delete(connId)
              sock.destroy()
              return
            }
            state.ready = true
            while (state.queue.length > 0) {
              const b64 = state.queue.shift()
              bridge.rpc(peer.clientId, 'port:data', { connId, base64: b64 }).catch(() => {})
            }
          })
          .catch(() => {
            sockets.delete(connId)
            sock.destroy()
          })

        sock.on('data', (buf) => {
          const b64 = buf.toString('base64')
          if (!state.ready) state.queue.push(b64)
          else bridge.rpc(peer.clientId, 'port:data', { connId, base64: b64 }).catch(() => {})
        })
        sock.on('close', () => {
          if (sockets.has(connId)) {
            sockets.delete(connId)
            bridge.rpc(peer.clientId, 'port:close', { connId }).catch(() => {})
          }
        })
        sock.on('error', () => sock.destroy())
      })

      await new Promise((resolve, reject) => {
        srv.once('error', reject)
        srv.listen(localPort, '127.0.0.1', resolve)
      })

      const info = {
        ok: true,
        device: peer.name,
        localUrl: `http://127.0.0.1:${localPort}`,
        remoteCdp: `127.0.0.1:${remotePort}`,
      }
      if (jsonMode) {
        console.log(JSON.stringify(info))
      } else {
        console.log(`CDP Tunnel ready: http://127.0.0.1:${localPort} (Playwright/DevTools) -> ${peer.name}:127.0.0.1:${remotePort} (按 Ctrl+C 停止)`)
      }

      await new Promise((resolve) => {
        const stopAll = () => {
          for (const e of sockets.values()) e.sock.destroy()
          srv.close(() => {
            bridge.close()
            resolve()
          })
          setTimeout(() => {
            bridge.close()
            process.exit(0)
          }, 250).unref()
        }
        process.once('SIGINT', stopAll)
        process.once('SIGTERM', stopAll)
      })
      process.exit(0)
      return
    }

    console.error(`Unknown chrome subcommand: ${action}`)
    bridge.close()
    process.exit(1)
  } catch (err) {
    bridge.close()
    console.error(err?.message || err)
    process.exit(1)
  }
}

async function run() {
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(`EasyRemote Command Line Tool (1:1 uuyc-cli parity)

USAGE: easyremote-cli <subcommand> [--json]

SUBCOMMANDS:
  version                             Print version, architecture & policy info
  status                              System status, daemon/service/signaling health
  echo [msg]                          Test IPC communication with EasyRemoteService
  device list                         Query online peers from signaling server
  assist allow <on|off>               Toggle remote assist permission in service/config
  config get                          Print current ~/.easyremote/config.json (redacted secrets)
  config set <k> <v>                  Save a key/value into persistent config
  proxy detect                        Detect macOS/OS system proxy via scutil
  proxy test <host> <port>            Test TCP proxy reachability
  term -d <target> list               List remote terminal / tmux sessions on target device
  term -d <target> new [name] [-a]    Create remote PTY/tmux session (add -a/--attach for live TTY)
  term -d <target> attach <name|id>   Attach interactively to remote PTY session (Ctrl+] to detach)
  term -d <target> rename <id> <name> Rename remote terminal session
  term -d <target> kill <name|id>     Terminate remote terminal session
  term -d <target> has <name|id>      Check whether remote terminal session exists
  lterm <list|new|attach|rename|kill|has>
                                      Manage local terminal / tmux sessions
  chrome -d <target> status           Check remote Chrome binary, CDP port & active tabs
  chrome -d <target> start [--visible] [--url <url>]
                                      Start remote Chrome (headless by default)
  chrome -d <target> stop             Stop remote Chrome process
  chrome -d <target> tabs             List remote Chrome page tabs
  chrome -d <target> open <url>       Open a new tab on remote Chrome
  chrome -d <target> close <targetId> Close a remote Chrome tab
  chrome -d <target> tunnel [--port 9222]
                                      Expose remote Chrome CDP over local TCP port
  plugin list                         List built-in and user-installed PUPP v1 plugins
  plugin init <id> [--name <name>] [--runtime node|python3]
                                      Scaffold a new developer plugin under ~/.easyremote/plugins
`)
    return
  }

  if (cmd === 'term') {
    await handleRemoteTermCommand()
    return
  }

  if (cmd === 'lterm') {
    await handleLocalTermCommand()
    return
  }

  if (cmd === 'chrome') {
    await handleChromeCommand()
    return
  }

  if (cmd === 'version' || cmd === '--version') {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const [major, minor, patch] = version.split('.').map(Number)
    const build = major * 10000 + minor * 100 + patch
    const policy = evaluateStreamerPolicy()
    return printOut({
      ok: true,
      name: 'EasyRemote',
      version,
      build,
      policyVersion: policy.configVersion,
      platform: process.platform,
      arch: process.arch,
    })
  }

  if (cmd === 'echo') {
    const msg = sub || 'ping'
    try {
      const res = await callUdsRpc(SERVICE_CONTROLLER_SOCK, 'service:echo', { msg })
      return printOut(res)
    } catch {
      return printOut({ ok: true, echo: msg, fallback: 'local-cli', serviceOnline: false })
    }
  }

  if (cmd === 'status') {
    let service = { ok: false }
    let daemon = { ok: false }
    try {
      service = await callUdsRpc(SERVICE_CONTROLLER_SOCK, 'service:status', {})
    } catch {
      service = { ok: false, error: 'service_not_running' }
    }
    try {
      daemon = await callUdsRpc(DAEMON_SOCKET_PATH, 'daemon:diagnostics', {})
    } catch {
      daemon = { ok: false, error: 'daemon_not_running' }
    }
    const metrics = await collectSystemMetrics()
    return printOut({
      ok: Boolean(service.ok || daemon.ok),
      service,
      daemon,
      metrics,
      streamerPolicy: evaluateStreamerPolicy(),
    })
  }

  if (cmd === 'device' && sub === 'list') {
    try {
      const res = await callUdsRpc(SERVICE_CONTROLLER_SOCK, 'service:deviceList', {})
      return printOut(res)
    } catch {
      const httpUrl = resolveSignalHttpUrl(resolveSignalWsUrl())
      const res = await fetch(`${httpUrl}/api/v1/device/list`)
      return printOut(await res.json())
    }
  }

  if (cmd === 'assist' && sub === 'allow') {
    const allow = arg3 === 'on' || arg3 === 'true'
    saveConfig({ allowAssist: allow })
    try {
      await callUdsRpc(SERVICE_CONTROLLER_SOCK, 'service:setAssist', { allowAssist: allow })
    } catch {
      // service may be offline
    }
    return printOut({ ok: true, allowAssist: allow })
  }

  if (cmd === 'config' && sub === 'get') {
    const cfg = loadConfig()
    const redacted = {
      ...cfg,
      clientSecurityLockPassword: cfg.clientSecurityLockPassword ? '***' : '',
      proxyPassword: cfg.proxyPassword ? '***' : '',
    }
    return printOut({ ok: true, config: redacted })
  }

  if (cmd === 'config' && sub === 'set' && arg3) {
    let val = arg4
    if (val === 'true') val = true
    else if (val === 'false') val = false
    else if (val !== undefined && /^\d+$/.test(val)) val = Number(val)
    const next = saveConfig({ [arg3]: val })
    return printOut({ ok: true, updatedKey: arg3, updatedAt: next.updatedAt })
  }

  if (cmd === 'proxy' && sub === 'detect') {
    return printOut({ ok: true, systemProxy: await detectSystemProxy() })
  }

  if (cmd === 'proxy' && sub === 'test') {
    return printOut(await testProxy({ host: arg3, port: arg4 }))
  }

  if (cmd === 'plugin') {
    const cliDir = path.dirname(fileURLToPath(import.meta.url))
    const repoRoot = path.resolve(cliDir, '..')
    const manager = new PluginManager({
      appRoot: repoRoot,
      builtinPluginsDir: path.join(repoRoot, 'plugins'),
    })
    try {
      if (sub === 'list') {
        const res = manager.listPlugins()
        return printOut({
          ok: true,
          userPluginsDir: res.userPluginsDir,
          count: res.plugins.length,
          plugins: res.plugins.map((p) => ({
            id: p.id,
            name: p.name,
            version: p.version,
            category: p.category,
            driverType: p.driverType,
            runtime: p.runtime,
            enabled: p.enabled,
            isBuiltin: p.isBuiltin,
          })),
        })
      }
      if (sub === 'init') {
        const readArg = (name) => {
          const idx = rawArgs.indexOf(name)
          return idx >= 0 && idx + 1 < rawArgs.length ? rawArgs[idx + 1] : undefined
        }
        const pluginId = String(arg3 || readArg('--id') || '').trim()
        if (!pluginId) {
          console.error('Usage: easyremote-cli plugin init <plugin-id> [--name <name>] [--runtime node|python3]')
          process.exit(1)
        }
        const res = manager.scaffoldPlugin({
          id: pluginId,
          name: readArg('--name') || `Polaris 插件 (${pluginId})`,
          runtime: readArg('--runtime') || 'node',
          category: readArg('--category') || 'custom',
          driverType: readArg('--driver') || 'stdio-driver',
          targetUrl: readArg('--url') || 'http://127.0.0.1:8080',
        })
        if (!res?.ok) {
          console.error(res?.error || 'Scaffold failed')
          process.exit(1)
        }
        return printOut({
          ok: true,
          pluginDir: res.pluginDir,
          pluginId: res.plugin?.id,
        })
      }
    } finally {
      manager.dispose()
    }
  }

  console.error(`Unknown command: ${positionals.join(' ')}`)
  process.exit(1)
}

run().catch((err) => {
  console.error(err?.message || err)
  process.exit(1)
})
