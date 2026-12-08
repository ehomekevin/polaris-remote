<div align="center">

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-lockup-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-lockup-light.png" />
  <img src="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-lockup-light.png" alt="北极星 Polaris" width="320" />
</picture>

<br /><br />

**面向个人工作站、混合云主机与开发团队的开源超低延迟远程桌面**

*True 4K Hardware Streaming · Dual-Stack P2P & Multi-Relay · Developer Remote Workbench*

<p>
  <strong>简体中文</strong> &nbsp;/&nbsp; <a href="./README.en.md">English</a>
</p>

<p>
  <a href="https://github.com/ehomekevin/polaris-remote/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/ehomekevin/polaris-remote/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=9CC2FF&label=CI&labelColor=13151A" alt="CI Status" />
  </a>
  <a href="https://github.com/ehomekevin/polaris-remote/releases">
    <img src="https://img.shields.io/badge/release-v1.0.9-5E97FF?style=flat-square&logo=apple&logoColor=F4F5F7&labelColor=13151A" alt="Version v1.0.9" />
  </a>
  <img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Web-1C1F26?style=flat-square&labelColor=13151A" alt="Platform macOS Web" />
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-059669?style=flat-square&labelColor=13151A" alt="MIT License" />
  </a>
  <a href="https://x.com/Egg_2rich">
    <img src="https://img.shields.io/badge/X-@Egg__2rich-0C0D10?style=flat-square&logo=x&logoColor=F4F5F7&labelColor=13151A" alt="X @Egg_2rich" />
  </a>
</p>

<p>
  <a href="https://polaris-remote.pages.dev"><strong>官网与产品介绍</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/ehomekevin/polaris-remote/releases/latest/download/Polaris-macOS-arm64.dmg"><strong>下载 macOS 版 (.dmg)</strong></a> &nbsp;·&nbsp;
  <a href="#核心能力">核心能力</a> &nbsp;·&nbsp;
  <a href="#为什么选择-polaris">方案对比</a> &nbsp;·&nbsp;
  <a href="#架构与传输拓扑">架构拓扑</a> &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a> &nbsp;·&nbsp;
  <a href="#自托管部署">自托管部署</a> &nbsp;·&nbsp;
  <a href="#公开路线图">路线图</a> &nbsp;·&nbsp;
  <a href="https://x.com/Egg_2rich">X (@Egg_2rich)</a>
</p>

<br />

<img src="https://raw.githubusercontent.com/ehomekevin/polaris-remote/main/public/brand/polaris-hero-preview.png" alt="Polaris Remote Obsidian Workstation Console" width="100%" />

<sub>Obsidian 暗夜工作台 · 原生 4K / 120Hz 硬件串流、实时链路遥测、多屏拓扑与开发者扩展工具栏</sub>

</div>

<br />

---

## 核心能力

**北极星 Polaris**（`Polaris Remote`）将原生 macOS 硬件音视频采集、低延迟浏览器解码、双栈穿透以及开发者工作台收口在一套可完全自托管的开源架构中，零商业锁定。

> **开源社区版说明**：本仓库为 MIT 协议的完整核心引擎，面向自托管与二次开发定制，默认采用设备码、访问 Token 与局域网/双栈直连（不含商业托管账号体系）。

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>原生 4K 硬件媒体引擎</h4>
      <ul>
        <li><strong>零拷贝硬件管线</strong>：Swift <code>ScreenCaptureKit</code> + <code>VideoToolbox</code> 硬编 H.264 / HEVC，支持 Retina 真 4K / HiDPI 推流。</li>
        <li><strong>高性能端侧解码</strong>：客户端采用 <code>WebCodecs</code> + <code>WebGL2 CAS</code> 锐化与 <code>AudioWorklet</code> 低延迟音频回放。</li>
        <li><strong>静帧与静音省流</strong>：基于 <code>dirtyRects</code> 智能跳帧（<code>--still-skip</code>）与 350ms 音频静音门限，大幅压低中转流量。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>双栈穿透与弱网抗抖动</h4>
      <ul>
        <li><strong>代理安全的 ICE 过滤</strong>：放行公网 IPv6（<code>2xxx:</code>/<code>3xxx:</code>）与 Tailscale / EasyTier 网段（<code>100.64.0.0/10</code>），自动隔离 Fake-IP（<code>198.18/19</code>）。</li>
        <li><strong>无感恢复与软 BWE</strong>：断连自动 <code>ICE Restart</code>、独立无序 <code>MOUSE_MOVE_CHANNEL</code> 消队头阻塞、AIMD 动态码率调节。</li>
        <li><strong>分级中继与 BYO TURN</strong>：无缝整合 Cloudflare Realtime 免费 TURN、自建 <code>coturn</code> 节点或第三方 ICE JSON。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>内置开发者远程工具箱</h4>
      <ul>
        <li><strong>无头远程 Chrome（CDP）</strong>：独立浏览器控制 + Held-ACK 滑动窗口背压，不抢占宿主机光标。</li>
        <li><strong>二进制 TCP 端口隧道</strong>：自动扫描远端监听端口（Vite / Next.js / 服务端口），原生二进制 WebSocket 一键映射本地。</li>
        <li><strong>持久化终端与无线副屏</strong>：Rust PTY 守护进程（兼容 <code>tmux</code> 回退）、端内文件互传，以及 iPad/手机无线副屏（只显示画面）。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>零信任安全与原子更新</h4>
      <ul>
        <li><strong>本地加密凭据库</strong>：设备码 / 服务端鉴权 Token 与本地凭据隔离；敏感 Token、解锁密码与 TURN 凭据均以 <code>secrets.enc</code> 密文存储。</li>
        <li><strong>多维隐私防护</strong>：远端防窥黑屏、断开自动锁屏、OS 级置顶小窗（PiP）与细粒度权限巡检。</li>
        <li><strong>Ed25519 + Apple 公证</strong>：防降级签名清单、HTTP <code>Range</code> 断点续传与 <code>codesign</code> Team ID 强校验原地替换。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 为什么选择 Polaris

| 维度 | 传统商业远控 | 开源 VNC / RDP | **北极星 Polaris** |
| :--- | :--- | :--- | :--- |
| **高刷与画质成本** | 高分辨率 / 60+ FPS 通常需付费会员 | 软件编码，高帧率或 Retina 下占用高 | **原生 `ScreenCaptureKit` + `VideoToolbox` 真 4K** |
| **穿透与组网能力** | 强制绑定官方中转与账号体系 | 需自行配端口映射或额外 VPN | **局域网 + IPv6 + Tailscale 直连，带 Fake-IP 隔离** |
| **中继扩展与成本** | 无法自建，限速或按流量收费 | 无内置 NAT 中继池 | **免费 Cloudflare TURN / 自建 Coturn / BYO JSON** |
| **开发者工作流** | 多为纯桌面投屏 | 缺少开发者辅助工具 | **二进制 TCP 端口隧道 + 远程 Chrome CDP + Rust PTY** |
| **隐私与数据主权** | 闭源服务端，托管不可控 | 缺乏现代更新与密钥封装 | **100% 可自托管 · 本地加密存储 · Ed25519 验签更新** |

---

## 架构与传输拓扑

```mermaid
%%{init: {'theme': 'base', 'themeVariables': { 'primaryColor': '#13151A', 'primaryTextColor': '#F4F5F7', 'primaryBorderColor': '#5E97FF', 'lineColor': '#64748B', 'secondaryColor': '#0C0D10', 'tertiaryColor': '#1C1F26', 'clusterBkg': '#0C0D10', 'clusterBorder': '#2A2F3A' }}}%%
flowchart LR
  subgraph Ctrl["主控端 · Electron 35 / Web"]
    UI["React 19 UI · WebGL2 CAS · WebCodecs"]
    TUN_C["二进制端口隧道 · 远程 Chrome · PTY"]
  end

  subgraph Signal["信令与控制面"]
    SIG["Node.js 22 信令 / CF Workers DO"]
    OSS["Ed25519 清单 / 阿里云 OSS 热备"]
  end

  subgraph Path["智能传输通道 · L1 → L3 优选"]
    L1["L1 · 局域网 / IPv6 / Tailscale 直连"]
    L2["L2 · Cloudflare Realtime / BYO TURN"]
    L3["L3 · 自建 Coturn 多节点池 & WS TCP"]
  end

  subgraph Host["被控端 · macOS Native"]
    NAT["Swift ScreenCaptureKit + VideoToolbox"]
    INP["ObjC++ CGEvent 输入注入 & 虚拟屏"]
    SUB["端口扫描 / Chrome CDP / Rust PTY"]
  end

  UI <-->|"信令 / ICE 协商"| SIG
  SIG -.->|"更新清单 / 备份"| OSS
  UI <-->|"WebRTC + 5 条 DataChannel"| Path
  Path <-->|"4K 硬件媒体流 + 鼠标通道"| NAT
  Path <-->|"键鼠 / 剪贴板 / 文件"| INP
  TUN_C <-->|"/api/v1/tunnel-ws"| SUB
```

| 层级 | 技术栈 |
| :--- | :--- |
| **桌面与前端** | Electron 35 · React 19 · TypeScript · Tailwind CSS v4 · WebCodecs / WebGL2 |
| **macOS 原生引擎** | Swift (`ScreenCaptureKit` / `VideoToolbox`) · Objective-C++ Addon (`ApplicationServices` / `IOKit`) |
| **扩展子系统** | Rust PTY Daemon (`portable-pty` + `alacritty_terminal`) · Chrome CDP Screencast · 二进制 TCP 隧道 |
| **信令与边缘节点** | Node.js 22 · SQLite WAL · `ws` · 可选 Cloudflare Workers + Durable Objects (`SQLite`) |
| **NAT 穿透与中继** | `coturn` Docker · Cloudflare Realtime TURN · 客户端自定义 BYO TURN/STUN |

---

## 快速开始

### 环境要求

- **Node.js** `>= 20`（推荐 **Node.js 22**）
- **macOS** + Xcode Command Line Tools（用于编译原生采集与输入组件：`xcode-select --install`）

### 安装、运行与测试

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/ehomekevin/polaris-remote.git
cd polaris-remote
npm install

# 2. 编译 macOS 原生音视频与输入组件（macOS 环境）
npm run build:native

# 3. 启动本地信令 (:9446) + Web 前端 (:5173)，或直接启动 Electron 桌面端
npm run dev
npm run electron:dev

# 4. 构建与全套契约回归测试
npm run build
npm run test:contracts
```

> `npm run test:contracts` 覆盖 117 个 IPC 通道契约、5 类核心状态机、端口扫描与 Held-ACK 背压、二进制 TCP 隧道、Rust PTY 守护进程、Ed25519 防降级验签、IPv6/Tailscale 候选过滤与自定义 TURN 解析。

---

## 自托管部署

<details>
<summary><strong>方案 A · Docker + 宿主机 Nginx 主节点部署（推荐）</strong></summary>

完整配置见 [deploy/aliyun-ecs/.env.example](./deploy/aliyun-ecs/.env.example)、[deploy/aliyun-ecs/docker-compose.nginx.yml](./deploy/aliyun-ecs/docker-compose.nginx.yml) 与 [deploy/aliyun-ecs/nginx-easyremote.conf](./deploy/aliyun-ecs/nginx-easyremote.conf)：

1. 复制环境变量模板并填写 `EASYREMOTE_DOMAIN`、`EASYREMOTE_PUBLIC_IP`、`EASYREMOTE_AUTH_TOKEN` 与 `EASYREMOTE_TURN_SECRET`：
   ```bash
   cp deploy/aliyun-ecs/.env.example .env
   ```
2. 替换 `nginx-easyremote.conf` 中的示例域名与 TLS 证书路径并重载宿主机 Nginx。
3. 启动信令与带带宽配额限制的 `coturn` 容器：
   ```bash
   docker compose --env-file .env -f deploy/aliyun-ecs/docker-compose.nginx.yml up -d --build
   ```

</details>

<details>
<summary><strong>方案 B · 横向扩展多地区独立 Coturn 节点</strong></summary>

使用 [deploy/relay-node/docker-compose.coturn.yml](./deploy/relay-node/docker-compose.coturn.yml) 可在任意海外或 CN2 GIA VPS 一键拉起独立 UDP/TCP `coturn`，并在主服务端 `.env` 注册 `EASYREMOTE_CN2_TURN_URL` / `EASYREMOTE_CN2_TURN_SECRET` 或 `EASYREMOTE_EXTRA_RELAYS_JSON`。

</details>

<details>
<summary><strong>方案 C · Cloudflare Workers + Durable Objects 边缘信令</strong></summary>

无需传统云主机即可部署全球边缘信令入口，详见 [deploy/cloudflare-edge/README.md](./deploy/cloudflare-edge/README.md)：

```bash
cd deploy/cloudflare-edge
npm install
npx wrangler login
npx wrangler secret put EASYREMOTE_AUTH_TOKEN
npm run deploy
```

</details>

<details>
<summary><strong>方案 D · 免服务端 · 客户端自带免费第三方 TURN（BYO TURN）</strong></summary>

在客户端 **「偏好安全 → 网络 → 第三方中继池」** 直接粘贴 **Cloudflare Realtime TURN**、**Metered Open Relay** 或标准 ICE JSON / `turn:` 列表：本地 `secrets.enc` 加密保管、优先进入 WebRTC ICE 候选池，并支持一键 `RTCPeerConnection` 实测。

</details>

<details>
<summary><strong>方案 E · 打包公证、Ed25519 自动更新与 OSS 热备</strong></summary>

仓库不包含任何私人证书、Team ID、域名或更新私钥。所有发布配置均保存在仓库外 `~/.polaris-release/release.env`（详见 [docs/versioning.md](./docs/versioning.md)）：

```bash
npm run release:keygen -- --write-pubkey
npm run release:bump -- patch
npm run release:ship            # Dry-run 预检
npm run release:ship -- --yes   # 正式构建、Apple 公证、上传并签发更新清单
```

服务端另提供零外部依赖的 Aliyun OSS 客户端，支持 SQLite WAL `VACUUM INTO` 每日热备（[deploy/aliyun-ecs/backup-sqlite-oss.sh](./deploy/aliyun-ecs/backup-sqlite-oss.sh)）。

</details>

---

## 公开路线图

- [x] macOS `ScreenCaptureKit` + `VideoToolbox` 真 4K/HEVC 硬件采集与静音门限
- [x] Obsidian 暗夜钛银与暖白画廊双主题、OS 级置顶小窗（PiP）与多设备 Tab
- [x] IPv6 / Tailscale 双栈过滤、无感 `ICE Restart`、独立 `MOUSE_MOVE_CHANNEL` 与软 BWE
- [x] 二进制 TCP 端口隧道、远端服务端口自动扫描、远程 Chrome CDP 与 Rust PTY
- [x] Ed25519 签名自动更新、多级 TURN 池与客户端 BYO TURN 实测
- [ ] Windows 原生采集 / Win32 `SendInput` 服务化与安装包适配
- [ ] Linux（X11 / Wayland / Portal）桌面采集、输入与键鼠剪贴板支持
- [ ] 多屏硬件级虚拟显示器（Virtual Display）动态拓扑增强

---

## 文档导航

| 文档 | 说明 |
| :--- | :--- |
| [README.en.md](./README.en.md) | 英文版项目说明（English Documentation） |
| [docs/versioning.md](./docs/versioning.md) | 三段式语义化版本号与发版公证流程规范 |
| [deploy/aliyun-ecs/README.md](./deploy/aliyun-ecs/README.md) | 主节点 Nginx + Coturn 端口与安全组配置 |
| [deploy/cloudflare-edge/README.md](./deploy/cloudflare-edge/README.md) | Cloudflare Workers 边缘信令部署指南 |
| [.github/CONTRIBUTING.md](./.github/CONTRIBUTING.md) | 贡献流程、测试清单与隐私脱敏规范 |

---

<div align="center">

由 <a href="https://x.com/Egg_2rich"><strong>@Egg_2rich</strong></a> 开源维护 &nbsp;·&nbsp; <a href="https://github.com/ehomekevin/polaris-remote/issues/new?template=bug_report.yml">反馈问题</a> &nbsp;·&nbsp; <a href="https://github.com/ehomekevin/polaris-remote/issues/new?template=feature_request.yml">功能建议</a> &nbsp;·&nbsp; <a href="./.github/CONTRIBUTING.md">参与贡献</a> &nbsp;·&nbsp; <a href="./LICENSE">MIT License</a>

</div>
