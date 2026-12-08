# Polaris Universal Control Plugin SDK (PUPP v1)

Polaris **插件中心与万能远控协议（PUPP v1，Polaris Universal Plugin Protocol）** 让任何开发者都可以用 **Node.js、Python、Rust、Go 或零代码 WebView** 为 Polaris 扩展新的屏幕源、设备控制协议或硬件外设，使其无缝获得 Polaris 的远程穿透、P2P/Relay 中继、统一控制面板与 AI 软件隔离操控能力。

---

## 1. 插件架构总览

Polaris 支持两种插件驱动模型：

1. **`stdio-driver`（外部独立进程驱动，JSON-RPC 2.0 over stdin/stdout）**
   - 每个已启用的插件以独立 OS 子进程运行，不会污染或阻塞 Polaris 主进程。
   - 当插件是跨平台或使用 Node.js 编写时，Polaris 在 Electron 打包客户端中自动通过 `ELECTRON_RUN_AS_NODE=1` 拉起，因此 **即使用户电脑未安装 Node.js 也能直接运行开发者编写的 Node 插件**。
   - 若被控端开启了远程 P2P / 信令连接，控制端可以直接通过 Polaris 节点中继发现并操控被控端上的所有插件会话，无需插件作者处理任何 NAT 穿透或网络打洞代码。
2. **`webview-bridge`（零代码 Web 屏幕桥接）**
   - 直接将硬件 KVM（PiKVM / NanoKVM / JetKVM）、Proxmox noVNC、IPMI / iLO / iDRAC、ROS Foxglove 或内部 Web 控制台挂载为插件目标。

---

## 2. 插件目录结构与清单 (`polaris-plugin.json`)

每个插件是一个独立文件夹（用户自定义插件位于 `~/.easyremote/plugins/<plugin-id>/`）：

```text
dev.my.screen/
├── polaris-plugin.json   # 必填：清单、权限声明、配置表单、快捷动作按钮
└── driver.mjs            # stdio-driver 必填入口文件（或 driver.py / 可执行二进制）
```

### 清单核心字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `protocolVersion` | `1` | 固定为 `1` |
| `id` | `string` | 唯一 ID（3–64 位小写字母、数字、`.`, `-`, `_`），例如 `dev.my.capture` |
| `name` | `string` | 显示名称 |
| `version` | `string` | SemVer 版本号，例如 `0.1.0` |
| `category` | `string` | `app-remote` \| `mobile` \| `kvm-web` \| `desktop-protocol` \| `machine-headless` \| `custom` |
| `driverType` | `string` | `stdio-driver` \| `webview-bridge` |
| `runtime` | `string` | `stdio-driver` 时填写 `node` \| `python3` \| `binary` |
| `entry` | `string` | 相对插件目录的入口文件名 |
| `streamMode` | `string` | `frames`（图像流 + 键鼠）\| `terminal`（交互终端）\| `webview` |
| `permissions` | `string[]` | 权限声明：`screen-capture`, `input-control`, `subprocess`, `network`, `usb-serial`, `clipboard`, `filesystem` |
| `configSchema` | `Array` | 自动在 UI 渲染的表单配置项（支持 `string`, `number`, `boolean`, `password`, `json`, `select`） |
| `quickActions` | `Array` | 会话顶部快捷动作按钮 `{ id, label, icon?, shortcut?, confirm? }` |
| `launchHint` | `string` | 可选：顶部快捷直连框提示语 |

---

## 3. stdio JSON-RPC 2.0 通信规范

Polaris 宿主通过 **换行分隔 JSON（NDJSON）** 向插件 `stdin` 发送请求，插件向 `stdout` 写入响应（Response）与异步推流通知（Notification）。**请将调试日志写入 `stderr`，不要把非 JSON 文本写到 `stdout`。**

### 宿主 → 插件 Request 方法

| Method | Params | 返回 Result |
| --- | --- | --- |
| `plugin.health` | `{ config }` | `{ ok: true, status: "ready", summary: "..." }` |
| `plugin.discover` | `{ config }` | `{ ok: true, targets: PluginDiscoveredTarget[] }` |
| `plugin.launch` | `{ ...params, config }` | `{ ok: true, target?, message? }` |
| `session.start` | `{ sessionId, targetId, config, ...target }` | `{ ok: true, sessionId, streamMode, width?, height? }` |
| `session.input` | `{ sessionId, targetId, event }` | `{ ok: true }` |
| `session.action` | `{ sessionId, targetId, actionId }` | `{ ok: true }` |
| `session.resize` | `{ sessionId, width, height }` | `{ ok: true }` |
| `session.ack` | `{ sessionId, frameSeq }` | `{ ok: true }` |
| `session.stop` | `{ sessionId }` | `{ ok: true }` |

### 插件 → 宿主 Notification（无 `id` 字段）

- **`session.frame`**（当 `streamMode === 'frames'`）:
  ```json
  {
    "jsonrpc": "2.0",
    "method": "session.frame",
    "params": {
      "sessionId": "ps_123",
      "dataUrl": "data:image/jpeg;base64,...",
      "width": 1440,
      "height": 900,
      "frameSeq": 42,
      "ts": 1730000000000
    }
  }
  ```
- **`session.terminal`**（当 `streamMode === 'terminal'`）:
  ```json
  {
    "jsonrpc": "2.0",
    "method": "session.terminal",
    "params": { "sessionId": "ps_123", "data": "\u001b[32mok\u001b[0m\r\n" }
  }
  ```
- **`session.state` / `session.stopped`**: 通知状态变更或会话退出 `{ "sessionId": "ps_123", "reason": "exit" }`。

### 归一化输入事件 (`session.input` -> `params.event`)

- 鼠标移动：`{ kind: "mouse_move", nx: 0..1, ny: 0..1, dragging: "" | "left" | "right" }`
- 鼠标按下/松开：`{ kind: "mouse_down" | "mouse_up", nx: 0..1, ny: 0..1, button: "left" | "right" | "middle", clickCount: 1 }`
- 滚轮滚动：`{ kind: "mouse_wheel", nx: 0..1, ny: 0..1, dx, dy }`
- 键盘按键：`{ kind: "key_event", action: "down" | "up", key, code, modifiers: ["meta"|"ctrl"|"alt"|"shift"] }`
- 文本注入（适合中文输入法 / AI Prompt / ADB 文本）：`{ kind: "text_input", text }`
- 终端字节流（`terminal` 模式）：`{ data }`

---

## 4. 操控 AI 软件与独立窗口的最佳实践

内置插件 **`polaris.app.remote`** 已实现双模单窗口操控：
1. **CDP 零抢占后台模式**：若桌面/Electron AI 应用（Claude、Codex、Orca、T3、Cursor 等）开启 `--remote-debugging-port`（如 9222–9333），驱动通过 `Page.startScreencast` + `Input.dispatch*` 后台运行，**完全不占用宿主物理鼠标指针**。
2. **ScreenCaptureKit 单窗口直采 + 窗口坐标系注入**：针对原生桌面窗口，环境变量 `POLARIS_MEDIA_ENGINE` 指向 `easyremote-media-engine`（支持 `--list-windows` 与 `--window-id <id> --fps 15 --quality 76 --max-width 1440` 输出帧），`POLARIS_INPUT_ADDON` 指向原生活动注入库。

---

## 5. CLI 与快速开始

使用 CLI 查看已加载插件或直接生成新插件脚手架：

```bash
# 查看当前全部内置与用户插件
node cli/easyremote-cli.mjs plugin list --json

# 生成 Node.js 远控插件脚手架
node cli/easyremote-cli.mjs plugin init dev.my.screen --name "我的屏幕插件"

# 生成 Python 3 硬件采集/串口控制脚手架
node cli/easyremote-cli.mjs plugin init dev.my.kvm --name "CH9329 硬件屏" --runtime python3 --category kvm-web
```

也可在 Polaris 客户端左侧导航进入 **「插件中心 -> 开发者工作台」** 可视化生成脚手架、热重载并实时查看标准错误日志与控制画面。

---

## 6. 发布插件到 GitHub 与社区市场

1. 将包含 `polaris-plugin.json` 和入口代码的目录推送到 GitHub 仓库。
2. 任何用户都可以直接在 **「插件中心 -> 插件市场 -> GitHub 仓库安装」** 中输入 `owner/repo` 一键安装并立即开启远程节点控制。
3. 如需列入 Polaris 官方社区仓库清单，可在 PR 中向 `site/plugins/registry.json` 追加元数据条目。
