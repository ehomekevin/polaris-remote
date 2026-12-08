import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)

const AI_KEYWORDS = [
  'claude',
  'codex',
  'orca',
  't3',
  'cursor',
  'antigravity',
  'chatgpt',
  'windsurf',
  'trae',
  'zed',
  'vscode',
  'visual studio code',
  'warp',
  'wechat',
  'feishu',
  'lark',
]

let currentConfig = {}
let nativeAddonCache = null
let nativeAddonTried = false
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

function logInfo(msg) {
  sendNotification('plugin.log', { level: 'info', message: String(msg) })
}

function getMediaEnginePath() {
  return process.env.POLARIS_MEDIA_ENGINE || ''
}

function loadNativeAddon() {
  if (nativeAddonTried) return nativeAddonCache
  nativeAddonTried = true
  const addonPath = process.env.POLARIS_INPUT_ADDON || ''
  if (process.platform !== 'darwin' || !addonPath || !fs.existsSync(addonPath)) return null
  try {
    nativeAddonCache = require(addonPath)
  } catch {
    nativeAddonCache = null
  }
  return nativeAddonCache
}

function loadWsClass() {
  const candidates = [
    process.env.POLARIS_NODE_MODULES ? path.join(process.env.POLARIS_NODE_MODULES, 'ws', 'index.js') : '',
    path.join(process.env.POLARIS_APP_ROOT || '', 'node_modules', 'ws', 'index.js'),
  ].filter(Boolean)
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const mod = require(p)
        return mod.WebSocket || mod.default || mod
      } catch {
        // try next
      }
    }
  }
  return null
}

function isPriorityAiApp(name = '', title = '') {
  const hay = `${name} ${title}`.toLowerCase()
  return AI_KEYWORDS.some((kw) => hay.includes(kw))
}

function parseCdpPorts(raw) {
  return String(raw || '9222,9223,9224,9225,9226,9229,9333')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1023 && n < 65536)
    .slice(0, 16)
}

async function listNativeWindows() {
  if (process.platform !== 'darwin') return { ok: true, windows: [], screenCapturePreflight: false }
  const bin = getMediaEnginePath()
  if (!bin || !fs.existsSync(bin)) {
    return { ok: false, windows: [], error: 'easyremote-media-engine_missing' }
  }
  try {
    const { stdout } = await execFileAsync(bin, ['--list-windows'], { timeout: 6000 })
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}')
    return {
      ok: Boolean(parsed.ok),
      screenCapturePreflight: Boolean(parsed.screenCapturePreflight),
      windows: Array.isArray(parsed.windows) ? parsed.windows : [],
    }
  } catch (err) {
    return { ok: false, windows: [], error: err?.message || String(err) }
  }
}

async function probeCdpPort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(450) })
    if (!res.ok) return []
    const list = await res.json().catch(() => [])
    if (!Array.isArray(list)) return []
    return list
      .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
      .map((t) => ({
        id: `cdp:${port}:${t.id}`,
        name: String(t.title || t.url || `CDP :${port}`),
        appName: String(t.title || `CDP :${port}`),
        kind: 'app-cdp',
        status: 'online',
        transport: 'cdp',
        cdpPort: port,
        cdpTargetId: t.id,
        wsUrl: t.webSocketDebuggerUrl,
        url: t.url,
        isAiPriority: isPriorityAiApp(t.title, t.url),
        description: `CDP 调试通道 (127.0.0.1:${port}) · 零抢占鼠标后台控制`,
      }))
  } catch {
    return []
  }
}

function scanInstalledMacApps(customAppsRaw = '') {
  if (process.platform !== 'darwin') return []
  const dirs = ['/Applications', path.join(os.homedir(), 'Applications')]
  const seen = new Map()
  const customTokens = String(customAppsRaw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.app')) continue
      const appName = entry.name.replace(/\.app$/i, '')
      const fullPath = path.join(dir, entry.name)
      const lower = appName.toLowerCase()
      const aiMatch = isPriorityAiApp(appName) || customTokens.some((t) => lower.includes(t))
      if (!seen.has(lower)) {
        seen.set(lower, {
          id: `app:${fullPath}`,
          name: appName,
          appName,
          appPath: fullPath,
          kind: 'app-installed',
          status: 'installed',
          transport: 'launchable',
          isAiPriority: aiMatch,
          description: aiMatch
            ? `已安装 AI/效率应用 · 支持一键启动或尝试 --remote-debugging-port 启动`
            : `已安装桌面应用 · 支持一键启动并单窗口接入`,
        })
      }
    }
  }

  return Array.from(seen.values()).sort((a, b) => {
    if (a.isAiPriority !== b.isAiPriority) return a.isAiPriority ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
}

async function findExecutableInMacApp(appPath) {
  const macosDir = path.join(appPath, 'Contents', 'MacOS')
  if (!fs.existsSync(macosDir)) return ''
  const files = fs.readdirSync(macosDir).filter((f) => !f.startsWith('.'))
  const baseName = path.basename(appPath, '.app')
  if (files.includes(baseName)) return path.join(macosDir, baseName)
  return files[0] ? path.join(macosDir, files[0]) : ''
}

async function launchAppTarget({ appPath, appName, cdpMode = false, cdpPort = 9225 }) {
  const target = String(appPath || appName || '').trim()
  if (!target) return { ok: false, error: 'missing_appPath' }
  if (process.platform === 'darwin') {
    if (cdpMode && target.endsWith('.app')) {
      const bin = await findExecutableInMacApp(target)
      if (bin) {
        const port = Number(cdpPort || 9225)
        const child = spawn(bin, [`--remote-debugging-port=${port}`], {
          detached: true,
          stdio: 'ignore',
        })
        child.unref()
        for (let i = 0; i < 12; i += 1) {
          await new Promise((r) => setTimeout(r, 350))
          const probed = await probeCdpPort(port)
          if (probed.length > 0) {
            return { ok: true, cdpReady: true, cdpPort: port, target: probed[0] }
          }
        }
        return {
          ok: true,
          cdpReady: false,
          message: '已尝试携带调试端口启动（若应用已先打开或非 Chromium 架构，可直接按运行中窗口接入）',
        }
      }
    }
    await execFileAsync('open', ['-a', target], { timeout: 6000 })
    await new Promise((r) => setTimeout(r, 700))
    return { ok: true, launched: target }
  }
  return { ok: false, error: `暂未实现当前平台自动启动: ${process.platform}` }
}

function sendAddonCommand(cmd) {
  const addon = loadNativeAddon()
  if (!addon || typeof addon.executeCommand !== 'function') {
    return { ok: false, error: 'native_addon_unavailable' }
  }
  try {
    return JSON.parse(addon.executeCommand(JSON.stringify(cmd)))
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }
}

function stopSession(sessionId, reason = 'stopped') {
  const sess = sessions.get(sessionId)
  if (!sess) return
  sessions.delete(sessionId)
  if (sess.boundsTimer) clearInterval(sess.boundsTimer)
  if (sess.proc && !sess.proc.killed) {
    try {
      sess.proc.stdin.write('{"cmd":"stop"}\n')
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (sess.proc && sess.proc.exitCode === null && !sess.proc.killed) {
          sess.proc.kill('SIGTERM')
        }
      } catch {
        // ignore
      }
    }, 250).unref?.()
  }
  if (sess.ws) {
    try {
      sess.ws.close()
    } catch {
      // ignore
    }
  }
  sendNotification('session.stopped', { sessionId, reason })
}

async function startCdpSession({ sessionId, targetId, wsUrl, quality, maxWidth }) {
  const WsCtor = loadWsClass()
  if (!WsCtor) throw new Error('ws_dependency_missing')
  return new Promise((resolve, reject) => {
    const ws = new WsCtor(wsUrl)
    let rpcId = 1
    let seq = 0
    const pendingCdp = new Map()
    const sess = {
      sessionId,
      targetId,
      mode: 'cdp',
      ws,
      lastWidth: 1280,
      lastHeight: 800,
      pendingAckSessionId: null,
      sendCdp(method, params = {}) {
        const id = rpcId++
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pendingCdp.delete(id)
            rej(new Error(`CDP timeout: ${method}`))
          }, 8000)
          pendingCdp.set(id, { res, rej, timer })
          ws.send(JSON.stringify({ id, method, params }))
        })
      },
    }

    const timeout = setTimeout(() => {
      reject(new Error('CDP connect timeout'))
      try {
        ws.close()
      } catch {
        // ignore
      }
    }, 8000)

    ws.on('open', async () => {
      clearTimeout(timeout)
      sessions.set(sessionId, sess)
      try {
        await sess.sendCdp('Page.enable', {})
        await sess.sendCdp('Page.startScreencast', {
          format: 'jpeg',
          quality: Math.min(92, Math.max(35, Number(quality || 76))),
          maxWidth: Math.min(1920, Math.max(640, Number(maxWidth || 1440))),
          maxHeight: 1200,
          everyNthFrame: 1,
        })
        resolve({ ok: true, sessionId, streamMode: 'frames', transport: 'cdp', width: 1280, height: 800 })
      } catch (err) {
        stopSession(sessionId, 'cdp_start_failed')
        reject(err)
      }
    })

    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return
      }
      if (msg.id && pendingCdp.has(msg.id)) {
        const w = pendingCdp.get(msg.id)
        pendingCdp.delete(msg.id)
        clearTimeout(w.timer)
        if (msg.error) w.rej(new Error(msg.error.message || 'cdp_error'))
        else w.res(msg.result)
        return
      }
      if (msg.method === 'Page.screencastFrame' && msg.params?.data) {
        const meta = msg.params.metadata || {}
        const w = Number(meta.deviceWidth || sess.lastWidth || 1280)
        const h = Number(meta.deviceHeight || sess.lastHeight || 800)
        sess.lastWidth = w
        sess.lastHeight = h
        sess.pendingAckSessionId = msg.params.sessionId
        seq += 1
        sendNotification('session.frame', {
          sessionId,
          targetId,
          dataUrl: `data:image/jpeg;base64,${msg.params.data}`,
          width: w,
          height: h,
          frameSeq: seq,
          ts: Date.now(),
        })
        void sess.sendCdp('Page.screencastFrameAck', { sessionId: msg.params.sessionId }).catch(() => {})
      }
    })

    ws.on('close', () => {
      if (sessions.has(sessionId)) stopSession(sessionId, 'cdp_closed')
    })

    ws.on('error', (err) => {
      clearTimeout(timeout)
      logInfo(`CDP error: ${err?.message || err}`)
    })
  })
}

async function startNativeWindowSession({ sessionId, targetId, windowId, pid, appName, bounds, fps, quality, maxWidth }) {
  const bin = getMediaEnginePath()
  if (process.platform !== 'darwin' || !bin || !fs.existsSync(bin)) {
    throw new Error('当前系统尚未启用单窗口采集引擎')
  }
  const winW = Math.max(320, Number(bounds?.width || 1280))
  const winH = Math.max(240, Number(bounds?.height || 800))
  const scale = Math.min(1, Number(maxWidth || 1440) / winW)
  const capW = Math.max(320, Math.round(winW * scale) & ~1)
  const capH = Math.max(240, Math.round(winH * scale) & ~1)

  if (pid > 0 || appName) {
    sendAddonCommand({ type: 'focus_window', pid, appName })
  }

  const args = [
    '--window-id',
    String(windowId),
    '--codec',
    'jpeg',
    '--fps',
    String(Math.min(30, Math.max(5, Number(fps || 15)))),
    '--quality',
    String(Math.min(0.92, Math.max(0.35, Number(quality || 76) / 100))),
    '--width',
    String(capW),
    '--height',
    String(capH),
    '--audio',
    '0',
    '--shows-cursor',
    '1',
  ]

  const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const sess = {
    sessionId,
    targetId,
    mode: 'window',
    windowId: Number(windowId),
    pid: Number(pid || 0),
    appName: String(appName || ''),
    bounds: {
      x: Number(bounds?.x || 0),
      y: Number(bounds?.y || 0),
      width: winW,
      height: winH,
    },
    proc,
    boundsTimer: null,
  }
  sessions.set(sessionId, sess)

  // Refresh live window coordinates periodically in case the user moved or resized the target window
  sess.boundsTimer = setInterval(async () => {
    if (!sessions.has(sessionId)) return
    const res = await listNativeWindows()
    const match = res.windows.find((w) => Number(w.windowId) === sess.windowId)
    if (match) {
      sess.bounds = { x: match.x, y: match.y, width: match.width, height: match.height }
      if (match.pid) sess.pid = match.pid
    }
  }, 1800)

  let binBuf = Buffer.alloc(0)
  let seq = 0
  let startedResolved = false

  return new Promise((resolve, reject) => {
    const startTimeout = setTimeout(() => {
      if (!startedResolved) {
        startedResolved = true
        stopSession(sessionId, 'start_timeout')
        reject(new Error('单窗口采集启动超时，请检查屏幕录制权限'))
      }
    }, 8000)

    proc.stdout.on('data', (chunk) => {
      binBuf = Buffer.concat([binBuf, chunk])
      while (binBuf.length >= 12) {
        if (binBuf[0] !== 0x45 || binBuf[1] !== 0x52) {
          const idx = binBuf.indexOf('ER')
          if (idx < 0) {
            binBuf = Buffer.alloc(0)
            break
          }
          binBuf = binBuf.subarray(idx)
          if (binBuf.length < 12) break
        }
        const packetType = binBuf[2]
        const payloadLen = binBuf.readUInt32BE(8)
        if (binBuf.length < 12 + payloadLen) break
        const payload = binBuf.subarray(12, 12 + payloadLen)
        binBuf = binBuf.subarray(12 + payloadLen)

        if (packetType === 5) {
          let st = {}
          try {
            st = JSON.parse(payload.toString('utf8'))
          } catch {
            continue
          }
          if (st.windowW > 0 && st.windowH > 0) {
            sess.bounds = { x: st.windowX || sess.bounds.x, y: st.windowY || sess.bounds.y, width: st.windowW, height: st.windowH }
          }
          if (st.event === 'started' && !startedResolved) {
            startedResolved = true
            clearTimeout(startTimeout)
            resolve({
              ok: true,
              sessionId,
              streamMode: 'frames',
              transport: 'sck-window',
              width: st.width || capW,
              height: st.height || capH,
            })
          } else if (st.ok === false && !startedResolved) {
            startedResolved = true
            clearTimeout(startTimeout)
            stopSession(sessionId, st.error || 'capture_error')
            reject(new Error(st.error || '单窗口采集启动失败'))
          }
        } else if (packetType === 3) {
          // Media engine packet types: 1 key, 2 delta, 3 JPEG, 4 audio (see src/services/nativeMediaDecoder.ts)
          seq += 1
          sendNotification('session.frame', {
            sessionId,
            targetId,
            dataUrl: `data:image/jpeg;base64,${payload.toString('base64')}`,
            width: capW,
            height: capH,
            frameSeq: seq,
            ts: Date.now(),
          })
        }
      }
    })

    proc.stderr.on('data', (d) => {
      const msg = d.toString('utf8').trim()
      if (msg) logInfo(msg)
    })

    proc.on('exit', (code) => {
      if (!startedResolved) {
        startedResolved = true
        clearTimeout(startTimeout)
        reject(new Error(`单窗口采集引擎退出 (${code})`))
      }
      if (sessions.has(sessionId)) stopSession(sessionId, `engine_exit_${code}`)
    })
  })
}

async function handleInput(sess, ev = {}) {
  if (sess.mode === 'cdp') {
    const x = Math.round(Math.max(0, Math.min(1, Number(ev.nx ?? 0.5))) * (sess.lastWidth || 1280))
    const y = Math.round(Math.max(0, Math.min(1, Number(ev.ny ?? 0.5))) * (sess.lastHeight || 800))
    const kind = String(ev.kind || ev.type || '')
    if (kind === 'mouse_move') {
      await sess.sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: ev.dragging ? 1 : 0 }).catch(() => {})
    } else if (kind === 'mouse_down' || kind === 'mouse_up') {
      await sess.sendCdp('Input.dispatchMouseEvent', {
        type: kind === 'mouse_down' ? 'mousePressed' : 'mouseReleased',
        x,
        y,
        button: ev.button || 'left',
        clickCount: Number(ev.clickCount || 1),
      }).catch(() => {})
    } else if (kind === 'mouse_wheel') {
      await sess.sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: -(Number(ev.dx || 0)),
        deltaY: -(Number(ev.dy || 0)),
      }).catch(() => {})
    } else if (kind === 'text_input' && ev.text) {
      await sess.sendCdp('Input.insertText', { text: String(ev.text) }).catch(() => {})
    } else if (kind === 'key_event') {
      const action = ev.action === 'up' ? 'keyUp' : 'rawKeyDown'
      await sess.sendCdp('Input.dispatchKeyEvent', {
        type: action,
        key: String(ev.key || ev.code || ''),
        code: String(ev.code || ''),
      }).catch(() => {})
      if (action === 'rawKeyDown' && ev.key && ev.key.length === 1 && !(ev.modifiers || []).length) {
        await sess.sendCdp('Input.dispatchKeyEvent', { type: 'char', text: ev.key }).catch(() => {})
      }
    }
    return { ok: true }
  }

  return sendAddonCommand({
    type: 'window_point_input',
    pid: sess.pid,
    winX: sess.bounds.x,
    winY: sess.bounds.y,
    winW: sess.bounds.width,
    winH: sess.bounds.height,
    kind: String(ev.kind || ev.type || 'mouse_move'),
    nx: ev.nx ?? 0.5,
    ny: ev.ny ?? 0.5,
    button: ev.button || 'left',
    dragging: ev.dragging || '',
    dx: ev.dx || 0,
    dy: ev.dy || 0,
    code: ev.code || '',
    action: ev.action || 'down',
    modifiers: Array.isArray(ev.modifiers) ? ev.modifiers : [],
    text: ev.text || '',
  })
}

async function handleAction(sess, actionId) {
  if (sess.mode === 'cdp') {
    if (actionId === 'select_all') {
      await sess.sendCdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4 }).catch(() => {})
      await sess.sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4 }).catch(() => {})
    } else if (actionId === 'submit_enter') {
      await sess.sendCdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => {})
      await sess.sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => {})
    } else if (actionId === 'refresh') {
      await sess.sendCdp('Page.reload', {}).catch(() => {})
    }
    return { ok: true }
  }

  if (actionId === 'focus') {
    return sendAddonCommand({ type: 'focus_window', pid: sess.pid, appName: sess.appName })
  }
  const mod = process.platform === 'darwin' ? ['meta'] : ['ctrl']
  if (actionId === 'select_all') {
    sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'KeyA', action: 'down', modifiers: mod })
    return sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'KeyA', action: 'up', modifiers: mod })
  }
  if (actionId === 'copy') {
    sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'KeyC', action: 'down', modifiers: mod })
    return sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'KeyC', action: 'up', modifiers: mod })
  }
  if (actionId === 'paste') {
    sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'KeyV', action: 'down', modifiers: mod })
    return sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'KeyV', action: 'up', modifiers: mod })
  }
  if (actionId === 'submit_enter') {
    sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'Enter', action: 'down', modifiers: [] })
    return sendAddonCommand({ type: 'window_point_input', pid: sess.pid, kind: 'key_event', code: 'Enter', action: 'up', modifiers: [] })
  }
  return { ok: true }
}

async function handleRequest(req) {
  const { id, method, params = {} } = req
  if (params.config && typeof params.config === 'object') {
    currentConfig = { ...currentConfig, ...params.config }
  }

  switch (method) {
    case 'plugin.health': {
      const winCheck = await listNativeWindows()
      return sendResult(id, {
        ok: true,
        status: winCheck.screenCapturePreflight || process.platform !== 'darwin' ? 'ready' : 'needs-permission',
        summary:
          process.platform === 'darwin'
            ? winCheck.screenCapturePreflight
              ? `单窗口捕获 + CDP 调试双通道就绪（发现 ${winCheck.windows.length} 个窗口）`
              : `已发现 ${winCheck.windows.length} 个窗口 · 开启「屏幕录制」权限即可实时单窗口推流（CDP 模式免权限）`
            : '应用远控驱动就绪（CDP 模式可用）',
      })
    }

    case 'plugin.discover': {
      const ports = parseCdpPorts(currentConfig.cdpPorts)
      const [winRes, cdpLists] = await Promise.all([
        listNativeWindows(),
        Promise.all(ports.map((p) => probeCdpPort(p))),
      ])
      const cdpTargets = cdpLists.flat()
      const nativeTargets = winRes.windows
        .filter((w) => !String(w.appName || '').includes('Polaris') && !String(w.appName || '').includes('北极星'))
        .map((w) => ({
          id: `win:${w.windowId}`,
          name: w.title && w.title !== w.appName ? `${w.appName} — ${w.title}` : w.appName,
          appName: w.appName,
          title: w.title,
          kind: 'app-window',
          status: 'online',
          transport: 'sck-window',
          windowId: w.windowId,
          pid: w.pid,
          bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
          isAiPriority: isPriorityAiApp(w.appName, w.title),
          description: `${w.width}×${w.height} · 单窗口直采 + 坐标控制`,
        }))
        .sort((a, b) => {
          if (a.isAiPriority !== b.isAiPriority) return a.isAiPriority ? -1 : 1
          return a.name.localeCompare(b.name, 'zh-CN')
        })

      const runningNames = new Set(nativeTargets.map((w) => String(w.appName || '').toLowerCase()))
      const installed = scanInstalledMacApps(currentConfig.customApps).filter(
        (app) => !runningNames.has(String(app.appName || '').toLowerCase())
      )

      return sendResult(id, {
        ok: true,
        screenCapturePreflight: winRes.screenCapturePreflight,
        targets: [...cdpTargets, ...nativeTargets, ...installed],
      })
    }

    case 'plugin.launch': {
      const res = await launchAppTarget(params)
      return sendResult(id, res)
    }

    case 'session.start': {
      const sessionId = String(params.sessionId || `app_${Date.now()}`)
      const targetId = String(params.targetId || '')
      try {
        if (targetId.startsWith('cdp:') && params.wsUrl) {
          const out = await startCdpSession({
            sessionId,
            targetId,
            wsUrl: params.wsUrl,
            quality: currentConfig.quality,
            maxWidth: currentConfig.maxWidth,
          })
          return sendResult(id, out)
        }
        let windowId = Number(params.windowId || (targetId.startsWith('win:') ? targetId.slice(4) : 0))
        let pid = Number(params.pid || 0)
        let appName = String(params.appName || '')
        let bounds = params.bounds || null
        if ((!windowId || targetId.startsWith('app:')) && (params.appPath || appName)) {
          await launchAppTarget({ appPath: params.appPath || targetId.replace(/^app:/, ''), appName, cdpMode: false })
          const res = await listNativeWindows()
          const needle = String(appName || path.basename(String(params.appPath || ''), '.app')).toLowerCase()
          const matched = res.windows.find((w) => String(w.appName || '').toLowerCase().includes(needle))
          if (matched) {
            windowId = matched.windowId
            pid = matched.pid
            appName = matched.appName
            bounds = { x: matched.x, y: matched.y, width: matched.width, height: matched.height }
          }
        }
        if (!windowId) {
          return sendError(id, '未找到对应运行中的软件窗口，请先点击启动后再连接')
        }
        const out = await startNativeWindowSession({
          sessionId,
          targetId,
          windowId,
          pid,
          appName,
          bounds,
          fps: currentConfig.fps,
          quality: currentConfig.quality,
          maxWidth: currentConfig.maxWidth,
        })
        return sendResult(id, out)
      } catch (err) {
        return sendError(id, err?.message || String(err))
      }
    }

    case 'session.input': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess) return sendResult(id, { ok: false, error: 'session_not_found' })
      return sendResult(id, await handleInput(sess, params.event || {}))
    }

    case 'session.action': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (!sess) return sendResult(id, { ok: false, error: 'session_not_found' })
      return sendResult(id, await handleAction(sess, String(params.actionId || '')))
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
    process.stderr.write(`[polaris.app.remote] error: ${err?.message || err}\n`)
    // Answer the request anyway: without a reply the host waits out its RPC timeout and reports only that.
    if (req?.id !== undefined && req?.id !== null) sendError(req.id, err?.message || String(err))
  }
})
