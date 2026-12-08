export const PLUGIN_PROTOCOL_VERSION = 1

export const PLUGIN_CATEGORIES = [
  { id: 'app-remote', label: 'AI 与桌面应用', desc: '单窗口直采与 CDP 无干扰操控任意桌面与 AI 软件' },
  { id: 'mobile', label: '手机与平板', desc: 'Android ADB / scrcpy 与移动设备投屏触控' },
  { id: 'kvm-web', label: '硬件 KVM / Web 屏', desc: 'PiKVM / NanoKVM / noVNC / IPMI / Web 控制台' },
  { id: 'desktop-protocol', label: 'VNC / RDP 协议', desc: '跨平台无客户端桌面直连协议' },
  { id: 'machine-headless', label: '服务器与嵌入式', desc: 'SSH / 树莓派 / Docker / 串口与无头设备' },
  { id: 'custom', label: '开发者自定义', desc: '基于 PUPP v1 协议接入的任意硬件或软件屏' },
]

export const PLUGIN_CATEGORY_IDS = PLUGIN_CATEGORIES.map((c) => c.id)

export const PLUGIN_DRIVER_TYPES = ['stdio-driver', 'webview-bridge']
export const PLUGIN_RUNTIMES = ['node', 'python3', 'binary']

export const PLUGIN_PERMISSIONS = [
  'screen-capture',
  'input-control',
  'subprocess',
  'network',
  'usb-serial',
  'clipboard',
  'filesystem',
]

export const PLUGIN_PERMISSION_LABELS = {
  'screen-capture': { label: '屏幕/窗口采集', risk: 'high', desc: '读取本机或目标窗口的画面帧与窗口元数据' },
  'input-control': { label: '键鼠/触控注入', risk: 'high', desc: '向目标窗口、应用或设备发送鼠标、键盘或触控指令' },
  subprocess: { label: '启动外部子进程', risk: 'high', desc: '调用 adb / ssh / 目标应用程序或原生采集引擎' },
  network: { label: '网络访问', risk: 'medium', desc: '连接局域网/公网 IP、CDP 调试端口、VNC/KVM 或 SSH 主机' },
  'usb-serial': { label: 'USB / 串口硬件', risk: 'medium', desc: '访问 USB ADB、采集卡或 CH9329/串口硬件外设' },
  clipboard: { label: '剪贴板读写', risk: 'medium', desc: '同步或注入文本与复制粘贴快捷指令' },
  filesystem: { label: '本地配置与文件读取', risk: 'low', desc: '扫描已安装应用目录或读取 SSH 配置与用户预设' },
}

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/
const VALID_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const VALID_FIELD_TYPES = new Set(['string', 'number', 'boolean', 'password', 'json', 'select'])

/**
 * Validates and normalizes a raw `polaris-plugin.json` manifest object.
 */
export function validatePluginManifest(raw) {
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['清单必须是 JSON 对象'] }
  }

  const id = String(raw.id || '').trim()
  if (!VALID_ID_RE.test(id)) {
    errors.push('插件 id 必须为 3-64 位小写字母、数字、点、短横线或下划线')
  }

  const name = String(raw.name || '').trim()
  if (!name || name.length > 64) {
    errors.push('插件 name 不能为空且不超过 64 个字符')
  }

  const version = String(raw.version || '').trim()
  if (!VALID_SEMVER_RE.test(version)) {
    errors.push('插件 version 必须符合 x.y.z 语义化版本号格式')
  }

  const driverType = String(raw.driverType || '').trim()
  if (!PLUGIN_DRIVER_TYPES.includes(driverType)) {
    errors.push(`driverType 必须为 ${PLUGIN_DRIVER_TYPES.join(' | ')}`)
  }

  const category = String(raw.category || 'custom').trim()
  if (!PLUGIN_CATEGORY_IDS.includes(category)) {
    errors.push(`category 无效: ${category}`)
  }

  const runtime = String(raw.runtime || 'node').trim()
  if (driverType === 'stdio-driver' && !PLUGIN_RUNTIMES.includes(runtime)) {
    errors.push(`runtime 必须为 ${PLUGIN_RUNTIMES.join(' | ')}`)
  }

  const entry = String(raw.entry || '').trim()
  if (driverType === 'stdio-driver') {
    if (!entry) {
      errors.push('stdio-driver 插件必须提供 entry 入口文件路径')
    } else if (entry.startsWith('/') || entry.startsWith('\\') || entry.split(/[\\/]/).includes('..')) {
      errors.push('entry 必须是插件目录内的相对路径，不能包含 .. 或绝对路径')
    }
  }

  const rawPerms = Array.isArray(raw.permissions) ? raw.permissions : []
  const permissions = []
  for (const p of rawPerms) {
    const cleanP = String(p || '').trim()
    if (!PLUGIN_PERMISSIONS.includes(cleanP)) {
      errors.push(`未知权限声明: ${cleanP}`)
    } else if (!permissions.includes(cleanP)) {
      permissions.push(cleanP)
    }
  }

  const rawSchema = Array.isArray(raw.configSchema) ? raw.configSchema : []
  const configSchema = []
  for (const item of rawSchema) {
    if (!item || typeof item !== 'object') {
      errors.push('configSchema 每一项必须为对象')
      continue
    }
    const key = String(item.key || '').trim()
    const label = String(item.label || key).trim()
    const type = String(item.type || 'string').trim()
    if (!key) {
      errors.push('configSchema 项缺少 key')
      continue
    }
    if (!VALID_FIELD_TYPES.has(type)) {
      errors.push(`configSchema.${key}.type 无效: ${type}`)
      continue
    }
    configSchema.push({
      key,
      label,
      type,
      ...(item.default !== undefined ? { default: item.default } : {}),
      ...(item.placeholder ? { placeholder: String(item.placeholder) } : {}),
      ...(item.description ? { description: String(item.description) } : {}),
      ...(item.required ? { required: true } : {}),
      ...(Array.isArray(item.options) ? { options: item.options } : {}),
    })
  }

  const rawActions = Array.isArray(raw.quickActions) ? raw.quickActions : []
  const quickActions = rawActions
    .filter((a) => a && typeof a === 'object' && String(a.id || '').trim())
    .map((a) => ({
      id: String(a.id).trim(),
      label: String(a.label || a.id).trim(),
      ...(a.icon ? { icon: String(a.icon).trim() } : {}),
      ...(a.shortcut ? { shortcut: String(a.shortcut).trim() } : {}),
      ...(a.confirm ? { confirm: Boolean(a.confirm) } : {}),
    }))

  const caps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {}
  const capabilities = {
    discover: caps.discover !== false,
    launch: Boolean(caps.launch),
    video: driverType === 'webview-bridge' ? false : caps.video !== false,
    terminal: Boolean(caps.terminal),
    webview: driverType === 'webview-bridge' || Boolean(caps.webview),
    input: caps.input !== false,
    remoteRelay: caps.remoteRelay !== false,
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  return {
    ok: true,
    errors: [],
    manifest: {
      protocolVersion: Number(raw.protocolVersion || PLUGIN_PROTOCOL_VERSION),
      id,
      name,
      version,
      description: String(raw.description || '').trim(),
      author: String(raw.author || 'Community Developer').trim(),
      homepage: String(raw.homepage || '').trim(),
      icon: String(raw.icon || 'Blocks').trim(),
      category,
      driverType,
      runtime: driverType === 'stdio-driver' ? runtime : 'webview',
      entry,
      permissions,
      configSchema,
      quickActions,
      capabilities,
      streamMode: String(raw.streamMode || (driverType === 'webview-bridge' ? 'webview' : capabilities.terminal && !capabilities.video ? 'terminal' : 'frames')).trim(),
      launchHint: String(raw.launchHint || '').trim(),
      presets: Array.isArray(raw.presets) ? raw.presets : [],
    },
  }
}

/**
 * Merges raw persisted plugin config against schema defaults and coerces scalar/json values.
 */
export function normalizePluginConfig(configSchema = [], rawConfig = {}) {
  const out = {}
  const source = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  for (const field of Array.isArray(configSchema) ? configSchema : []) {
    const key = field.key
    if (!key) continue
    let val = source[key] !== undefined ? source[key] : field.default
    if (field.type === 'number') {
      const n = Number(val)
      val = Number.isFinite(n) ? n : Number(field.default || 0)
    } else if (field.type === 'boolean') {
      if (typeof val === 'string') {
        val = val === 'true' || val === '1'
      } else {
        val = Boolean(val)
      }
    } else if (field.type === 'json') {
      if (typeof val === 'string') {
        try {
          val = JSON.parse(val)
        } catch {
          val = field.default !== undefined ? field.default : []
        }
      } else if (val === undefined) {
        val = field.default !== undefined ? field.default : []
      }
    } else if (val === undefined || val === null) {
      val = ''
    } else {
      val = String(val)
    }
    out[key] = val
  }
  for (const [k, v] of Object.entries(source)) {
    if (out[k] === undefined) {
      out[k] = v
    }
  }
  return out
}

/**
 * Generates runnable scaffold files for a new Polaris universal-control plugin.
 */
export function buildPluginScaffoldFiles({
  id = 'dev.custom.screen',
  name = '自定义远控插件',
  description = '基于 PUPP v1 协议的自定义画面采集与操控插件',
  author = 'Polaris Developer',
  category = 'custom',
  driverType = 'stdio-driver',
  runtime = 'node',
  permissions = ['screen-capture', 'input-control', 'network'],
  targetUrl = 'http://127.0.0.1:8080',
} = {}) {
  const cleanId = String(id || 'dev.custom.screen').trim().toLowerCase()
  const cleanName = String(name || '自定义远控插件').trim()
  const cleanDesc = String(description || '').trim()
  const cleanAuthor = String(author || 'Polaris Developer').trim()
  const cleanCategory = PLUGIN_CATEGORY_IDS.includes(category) ? category : 'custom'
  const cleanDriver = PLUGIN_DRIVER_TYPES.includes(driverType) ? driverType : 'stdio-driver'
  const cleanRuntime = cleanDriver === 'stdio-driver' && PLUGIN_RUNTIMES.includes(runtime) ? runtime : 'node'
  const cleanPerms = Array.isArray(permissions)
    ? permissions.filter((p) => PLUGIN_PERMISSIONS.includes(p))
    : ['network']

  const entry =
    cleanDriver === 'webview-bridge'
      ? ''
      : cleanRuntime === 'python3'
        ? 'driver.py'
        : 'driver.mjs'

  const manifest = {
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    id: cleanId,
    name: cleanName,
    version: '0.1.0',
    description: cleanDesc,
    author: cleanAuthor,
    category: cleanCategory,
    driverType: cleanDriver,
    ...(cleanDriver === 'stdio-driver' ? { runtime: cleanRuntime, entry } : {}),
    permissions: cleanPerms,
    capabilities: {
      discover: true,
      launch: cleanDriver === 'stdio-driver',
      video: cleanDriver === 'stdio-driver',
      webview: cleanDriver === 'webview-bridge',
      input: true,
      remoteRelay: true,
    },
    configSchema:
      cleanDriver === 'webview-bridge'
        ? [
            {
              key: 'endpoints',
              label: 'Web 控制台 / 屏幕列表',
              type: 'json',
              default: [
                {
                  id: 'default-screen',
                  name: cleanName,
                  url: targetUrl,
                  kind: 'web',
                  description: '内嵌受控 Web 屏幕地址',
                },
              ],
              description: '支持配置多台设备的 Web 控制台 / noVNC / MJPEG / KVM 地址',
            },
          ]
        : [
            {
              key: 'fps',
              label: '帧率上限 (FPS)',
              type: 'number',
              default: 15,
              description: '采集推送帧率上限',
            },
            {
              key: 'endpoint',
              label: '目标地址 / 参数',
              type: 'string',
              default: '127.0.0.1',
              placeholder: '例如 192.168.1.100 或串口设备路径',
            },
          ],
    quickActions:
      cleanDriver === 'webview-bridge'
        ? [
            { id: 'reload', label: '刷新画面', icon: 'RotateCw' },
            { id: 'open_external', label: '浏览器打开', icon: 'ExternalLink' },
          ]
        : [
            { id: 'refresh', label: '刷新帧', icon: 'RotateCw' },
            { id: 'ping_action', label: '发送测试指令', icon: 'Zap' },
          ],
  }

  const files = {
    'polaris-plugin.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'README.md': `# ${cleanName} (${cleanId})\n\n${cleanDesc}\n\n## 本地开发测试\n1. 本插件遵循 PUPP v1 协议（JSON-RPC 2.0 over stdio）。\n2. 在 Polaris「插件中心 → 开发者工作台」可点击热重载与查看实时日志。\n3. 入口文件：\`${entry || 'polaris-plugin.json (WebView Bridge)'}\`\n`,
  }

  if (cleanDriver === 'stdio-driver' && cleanRuntime === 'node') {
    files['driver.mjs'] = `import readline from 'node:readline'

const sessions = new Map()
let currentConfig = {}

function sendNotification(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n')
}

function sendResult(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}

function sendError(id, message, code = -32000) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n')
}

function buildSvgFrameDataUrl(session) {
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  const svg = \`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#f6f9fe"/>
        <stop offset="100%" stop-color="#e8f1fd"/>
      </linearGradient>
    </defs>
    <rect width="960" height="540" fill="url(#bg)"/>
    <rect x="40" y="36" width="880" height="468" rx="20" fill="#ffffff" stroke="#d5e2f5" stroke-width="2"/>
    <text x="72" y="96" font-family="system-ui, -apple-system, sans-serif" font-size="26" font-weight="700" fill="#0f172a">${cleanName}</text>
    <text x="72" y="132" font-family="monospace" font-size="14" fill="#2563eb">PUPP v1 · ${cleanId} · \${now}</text>
    <text x="72" y="182" font-family="system-ui, -apple-system, sans-serif" font-size="16" fill="#475569">目标设备: \${session.targetId} · 已推送帧数: \${session.seq}</text>
    <text x="72" y="216" font-family="monospace" font-size="15" fill="#0f172a">最后交互: \${session.lastEvent || '在屏幕区域点击或按键即可实时回传坐标'}</text>
    <circle cx="\${Math.round(session.cursorX * 960)}" cy="\${Math.round(session.cursorY * 540)}" r="12" fill="#2563eb" fill-opacity="0.22" stroke="#2563eb" stroke-width="2.5"/>
  </svg>\`
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64')
}

function stopSession(sessionId, reason = 'stopped') {
  const s = sessions.get(sessionId)
  if (!s) return
  if (s.timer) clearInterval(s.timer)
  sessions.delete(sessionId)
  sendNotification('session.stopped', { sessionId, reason })
}

async function handleRequest(req) {
  const { id, method, params = {} } = req
  if (params.config && typeof params.config === 'object') {
    currentConfig = { ...currentConfig, ...params.config }
  }
  switch (method) {
    case 'plugin.health':
      return sendResult(id, { ok: true, status: 'ready', summary: 'Node PUPP 驱动就绪', runtime: process.version })
    case 'plugin.discover':
      return sendResult(id, {
        ok: true,
        targets: [
          {
            id: 'demo-screen-1',
            name: '${cleanName} 示例屏',
            kind: '${cleanCategory}',
            status: 'online',
            transport: 'stdio-svg-demo',
            description: '可直接连接并在视口内测试鼠标坐标与快捷指令',
          },
        ],
      })
    case 'plugin.launch':
      return sendResult(id, { ok: true, message: '插件已就绪', endpoint: currentConfig.endpoint || '127.0.0.1' })
    case 'session.start': {
      const sessionId = String(params.sessionId || \`ps_\${Date.now()}\`)
      const targetId = String(params.targetId || 'demo-screen-1')
      const fps = Math.max(1, Math.min(30, Number(currentConfig.fps || 10)))
      const sess = { sessionId, targetId, seq: 0, cursorX: 0.5, cursorY: 0.5, lastEvent: '会话已建立', timer: null }
      sessions.set(sessionId, sess)
      const pushFrame = () => {
        if (!sessions.has(sessionId)) return
        sess.seq += 1
        sendNotification('session.frame', {
          sessionId,
          targetId,
          dataUrl: buildSvgFrameDataUrl(sess),
          width: 960,
          height: 540,
          frameSeq: sess.seq,
          ts: Date.now(),
        })
      }
      pushFrame()
      sess.timer = setInterval(pushFrame, Math.round(1000 / fps))
      return sendResult(id, { ok: true, sessionId, streamMode: 'frames', width: 960, height: 540 })
    }
    case 'session.input': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (sess && params.event) {
        if (typeof params.event.nx === 'number') sess.cursorX = params.event.nx
        if (typeof params.event.ny === 'number') sess.cursorY = params.event.ny
        sess.lastEvent = \`\${params.event.kind || params.event.type || 'input'} (\${sess.cursorX.toFixed(2)}, \${sess.cursorY.toFixed(2)})\`
      }
      return sendResult(id, { ok: true })
    }
    case 'session.action': {
      const sess = sessions.get(String(params.sessionId || ''))
      if (sess) sess.lastEvent = \`动作触发: \${params.actionId}\`
      return sendResult(id, { ok: true, actionId: params.actionId })
    }
    case 'session.resize':
    case 'session.ack':
      return sendResult(id, { ok: true })
    case 'session.stop':
      stopSession(String(params.sessionId || ''), 'client_stop')
      return sendResult(id, { ok: true })
    default:
      return sendError(id, \`Unknown method: \${method}\`, -32601)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const req = JSON.parse(trimmed)
    await handleRequest(req)
  } catch (err) {
    process.stderr.write(\`[driver] error: \${err?.message || err}\\n\`)
  }
})
`
  } else if (cleanDriver === 'stdio-driver' && cleanRuntime === 'python3') {
    files['driver.py'] = `import base64
import json
import sys
import time

sessions = {}
current_config = {}


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    sys.stdout.flush()


def send_frame(session):
    session["seq"] += 1
    now_str = time.strftime("%H:%M:%S")
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <rect width="960" height="540" fill="#f6f9fe"/>
  <rect x="40" y="36" width="880" height="468" rx="20" fill="#ffffff" stroke="#d5e2f5" stroke-width="2"/>
  <text x="72" y="96" font-family="sans-serif" font-size="26" font-weight="700" fill="#0f172a">${cleanName} (Python)</text>
  <text x="72" y="134" font-family="monospace" font-size="14" fill="#2563eb">${cleanId} · {now_str} · 帧 #{session['seq']}</text>
  <text x="72" y="186" font-family="sans-serif" font-size="16" fill="#475569">最近事件: {session['last_event']}</text>
  <circle cx="{int(session['cx'] * 960)}" cy="{int(session['cy'] * 540)}" r="12" fill="#2563eb" fill-opacity="0.25" stroke="#2563eb" stroke-width="2"/>
</svg>"""
    b64 = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    emit({
        "jsonrpc": "2.0",
        "method": "session.frame",
        "params": {
            "sessionId": session["sessionId"],
            "targetId": session["targetId"],
            "dataUrl": f"data:image/svg+xml;base64,{b64}",
            "width": 960,
            "height": 540,
            "frameSeq": session["seq"],
            "ts": int(time.time() * 1000),
        },
    })


for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    req_id = req.get("id")
    method = req.get("method")
    params = req.get("params") or {}
    if isinstance(params.get("config"), dict):
        current_config.update(params["config"])

    if method == "plugin.health":
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True, "status": "ready", "summary": "Python PUPP 驱动就绪"}})
    elif method == "plugin.discover":
        emit({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "ok": True,
                "targets": [{
                    "id": "py-demo-1",
                    "name": "${cleanName} (Python 示例)",
                    "kind": "${cleanCategory}",
                    "status": "online",
                    "transport": "python-stdio",
                    "description": "Python 驱动示例屏幕",
                }],
            },
        })
    elif method == "session.start":
        sid = str(params.get("sessionId") or f"py_{int(time.time())}")
        sess = {"sessionId": sid, "targetId": str(params.get("targetId") or "py-demo-1"), "seq": 0, "cx": 0.5, "cy": 0.5, "last_event": "会话已启动"}
        sessions[sid] = sess
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True, "sessionId": sid, "streamMode": "frames", "width": 960, "height": 540}})
        send_frame(sess)
    elif method == "session.input":
        sid = str(params.get("sessionId") or "")
        ev = params.get("event") or {}
        if sid in sessions:
            if isinstance(ev.get("nx"), (int, float)):
                sessions[sid]["cx"] = float(ev["nx"])
            if isinstance(ev.get("ny"), (int, float)):
                sessions[sid]["cy"] = float(ev["ny"])
            sessions[sid]["last_event"] = str(ev.get("kind") or ev.get("type") or "input")
            send_frame(sessions[sid])
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
    elif method == "session.action":
        sid = str(params.get("sessionId") or "")
        if sid in sessions:
            sessions[sid]["last_event"] = f"action:{params.get('actionId')}"
            send_frame(sessions[sid])
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
    elif method in ("session.resize", "session.ack"):
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
    elif method == "session.stop":
        sid = str(params.get("sessionId") or "")
        sessions.pop(sid, None)
        emit({"jsonrpc": "2.0", "method": "session.stopped", "params": {"sessionId": sid, "reason": "client_stop"}})
        emit({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
    else:
        emit({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unknown method: {method}"}})
`
  }

  return files
}
