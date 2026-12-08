# 角色与分工：谁开发、谁审、谁能合、谁验真机

本文明确 Polaris Remote（`ehomekevin/easyremote`）的研发交接边界、审批门槛、CI 检查项与真机验收口径。PR 描述统一使用 [.github/PULL_REQUEST_TEMPLATE.md](../.github/PULL_REQUEST_TEMPLATE.md)，共用测试资源与分支合并纪律见 [AGENTS.md](../AGENTS.md)。

## 一页速查

| 环节 | 负责角色 | 执行规则 |
|---|---|---|
| **谁开发** | 项目负责人派发 worker | 按开发机默认分派 Antigravity 或 Codex；高风险改动先派 Codex，两轮不过再升级 Claude（更换模型或人员沿用该 PR 轮次） |
| **谁审** | 协调方指派专用审查机上的 Codex | 同一 PR 第三轮修复复审仍未通过即转三方会审，不派第四轮补丁；更换模型或人员沿用该 PR 轮次 |
| **谁能合** | 所有 PR 均由协调方取得主人批准后，由项目负责人执行合并 | CI 须全绿，核心改动另需代码审查通过，界面/文档类不留例外；工作线 worker 不自行合并；开源仓同步每次先问主人 |
| **高危与对外操作** | 主人 | 收费、上线、部署、发版、登录线上服务器一律须主人批准 |
| **谁验真机** | 各平台固定真机验收人：待定（见第 5 节） | 按各平台已有测试脚本与验收标准执行，未定义部分标明待定 |

---

## 1. 谁开发

- **派发与统筹**：由**项目负责人**按工作包拆分并派发 worker（内部机器编号与 bot 调度映射仅维护于私有仓的私有调度说明，不同步至开源仓）。
- **模型分派与高风险升级规则**：
  - 常规工作包由项目负责人按开发机默认分派 **Antigravity** 或 **Codex**。
  - 涉及**并发、事务、权限、资金、数据迁移**的高风险改动，先派 **Codex**；两轮复审未过再升级 **Claude**。
  - **更换模型或人员沿用该 PR 轮次**（例如前两轮由 Codex 修复未过，第 3 轮换 Claude 接手仍计为该 PR 第 3 轮，不归零重算）。
- **交付边界**：
  - 基于最新 `origin/main` 建分支，一个 PR 只处理一个工作包的明确增量；跨工作包必须拆成独立 PR，并在依赖栏列出关联 PR；不直接向本地 `main` 提交或合并。
  - PR 描述必须按 [.github/PULL_REQUEST_TEMPLATE.md](../.github/PULL_REQUEST_TEMPLATE.md) 填写完整（范围、依赖、验证、限制、工作包验收编号和证据、blocked 原因、当前轮次与复审结果）。
  - 作者负责盯住自己开的 PR 直到 CI 全绿且具备可合并状态；CI 失败自行修复，但不自行合并 PR。

---

## 2. 谁审

- **审查执行**：由**协调方（协调助理）**指派**专用审查机上的 Codex** 负责代码审查。
- **审查三轮上限**（与 [AGENTS.md](../AGENTS.md#审查三轮上限) 一致）：
  - 同一 PR 第三轮修复复审仍未通过，立即转三方会审；Opus、Codex、Antigravity 各出根因方案，汇总共识后派一个 worker 修，不派第四轮补丁。更换模型或人员沿用该 PR 轮次。
  - 三方会审由协调方（协调助理）组织。

---

## 3. 谁能合（与必须主人批准的操作）

- **所有 PR 统一合并路径（不留例外）**：任何 PR（包括核心改动、界面改动、纯文档与模板改动）合入 `main` 前，均须 **CI 全绿**，并由**协调方（协调助理）取得主人批准**，再由**项目负责人**执行合并。
- **核心改动额外门槛**（组网与安全、被控端与虚拟显示器、发布与更新等）：除 CI 全绿与主人批准外，**另需代码审查通过**。
- **工作线边界**：工作线 worker 不得自行合并 PR，也不得直接提交或合并到本地 `main`。
- **多线冲突排期**：两条工作线都改到共用核心时，由项目负责人安排先后顺序，后合入的一方先同步 `origin/main` 再合并。
- **开源仓库同步**：同步到 `ehomekevin/polaris-remote`（`npm run repo:sync`）**每次同步前必须先问主人批准**，由项目负责人在 `main` 全绿时执行；各工作线会话不得自行运行 `npm run repo:sync`。
- **一律须主人批准的高危 / 对外操作**（任何 bot 或 worker 不得越权执行）：
  - 收费（计费、定价、支付相关）
  - 上线
  - 部署
  - 发版
  - 登录线上服务器

---

## 4. CI 检查清单

以下信息实读自仓库 `.github/workflows/` 目录：

| Workflow 文件 | Workflow 名称 | 触发条件 | Job ID | Job 显示名称 | Runner | 是否 PR 必过 |
|---|---|---|---|---|---|---|
| `.github/workflows/ci.yml` | `CI` | `push`、`pull_request`（`main`） | `build-and-contracts` | `Build & Contract Tests` | `ubuntu-latest`（Node 22 + Rust stable） | **是（所有 PR 必过）** |
| `.github/workflows/ci.yml` | `CI` | `push`、`pull_request`（`main`） | `cloudflare-edge-typecheck` | `Cloudflare Edge Worker Typecheck` | `ubuntu-latest`（Node 22） | **是（所有 PR 必过）** |
| `.github/workflows/windows-release.yml` | `Windows installer` | `workflow_dispatch`、`push` 标签 `v*` | `nsis` | `NSIS installer (x64)` | `windows-latest`（Node 22） | 否（发版/手动触发） |

各 PR 必过 Job 实际执行内容：

1. **`Build & Contract Tests`**（`build-and-contracts`）：
   - `npm ci`
   - `npm run build:terminal-host`（构建 `native/easyremote-terminal-host`）
   - `npm run build`（`tsc -b && vite build`）
   - 私有仓必备商业文件存在性校验（仅 `ehomekevin/easyremote`：`private/commercial/cloudflare-edge-index.ts`、`private/commercial/index.mjs`）
   - 独立 TURN pilot 测试（存在 `private/ops/turn-tls/test-leases.py` 时运行 `test-scope.py`、`test-host-inventory.py`、`test-fail-closed.sh`、`test-lifecycle.sh`、`test-leases.py`）
   - `npm run test:contracts`（11 套契约与回归测试：`protocol-contract`、`update-system`、`relay-pool`、`oss-backup-release`、`path-selector`、`signaling-reconnect`、`edge-ws-auth`、`display-reconfig-gate`、`cli-endpoint-host`、`cloud-second-screen`、`exit-cleanup`）
   - 开源快照契约回归（按 `scripts/sync-public-repo.mjs` 规则移除私有同步排除路径后再跑一遍 `npm run test:contracts`）
2. **`Cloudflare Edge Worker Typecheck`**（`cloudflare-edge-typecheck`，工作目录 `deploy/cloudflare-edge`）：
   - `npm run typecheck`
   - `npm run test:room-routing`（验证 Durable Object 房间隔离路由）
   - `npm run test:receiver-bundle`（校验最终 Wrangler 产物中的接收端标记）

> 注：截至本页编写时，GitHub `main` 分支未配置分支保护规则，上述两项 `CI` 检查全绿由作者盯守并在合并前由合并方核对。

---

## 5. 谁验真机：真实设备与验收标准

以下设备和验收标准均整理自仓库现有文档与测试脚本；仓库内未明确约定的均标为 **待定**，不作臆测。

| 平台 / 设备 | 实际测试设备 | 谁验真机 | 已有自动化 / 联调脚本 | 真机验收标准（来源） |
|---|---|---|---|---|
| **macOS 被控端**（原生媒体、输入、虚拟显示器） | 开发用 Mac 主机（9446 端口与虚拟显示器为独占共用资源，须按 [AGENTS.md](../AGENTS.md#共用测试资源) 先排期） | **待定**（仅规定共用资源由项目负责人排期，未定固定验收人） | `npm run build:native`、`npm run test:contracts:native-media`、`npx electron scripts/virtual-display-host-repro.cjs`、`tests/exit-cleanup.test.mjs` | **虚拟显示器与资源回收（`AGENTS.md` + `scripts/virtual-display-host-repro.cjs`）**：多轮创建/横竖屏切换/移除手机比例虚拟屏零崩溃（退出码 0）；结束后 9446 端口释放、自启实例与子进程全部退出、虚拟屏消失且物理主屏无残留镜像、`/Library/ColorSync/Profiles/Displays/` `.icc` 数无异常增长且间隔 5 秒复采无 `colorsyncd` / `colorsync.useragent` 持续高 CPU。<br>**全功能常规真机验收清单（音视频画质、穿透、公证更新等）**：**待定**。 |
| **Windows 端**（被控端 / 主控端 / NSIS 安装器） | 独立 Windows 测试机（不占用共用 Mac 资源；详见 [AGENTS.md](../AGENTS.md) 与 [windows.md](./architecture/windows.md)） | **待定**（涉及 UAC 与 NAS 密码人工输入，仓库未指定固定验收人） | `npm run pack:win`、`npm run dist:win`、`Windows installer` workflow | **W1 双向端到端（`docs/architecture/windows.md`）**：Mac ↔ Windows 局域网直连确认接入、WebRTC 3840×2160 画面、键鼠与修饰键、`text_input` 中英文/标点/emoji 读回一致、WASAPI loopback 声音、文件传输（中文名与分块 SHA-256）、远程 Chrome 换页刷新不卡死、端口扫描/映射、隐私幕布不进采集、显示模式列举/切换、NAS 扫描过滤 TUN 假主机与管理页查找、插件健康检查、CLI 命名管道；Windows → Mac 原生 HEVC + WebGL2 渲染与 48kHz 声音。<br>**W3 安装与更新（`docs/architecture/windows.md`）**：NSIS 静默/覆盖安装、防火墙规则去重且免弹窗通 `:9446/health`、应用内更新弹 UAC 后自动重启并置顶、静默卸载清理程序与规则并保留 `~/.easyremote`。<br>**NAS 挂载、插件交互会话（SSH 终端 / VNC 画面）及 W2/W4 正式验收标准**：**待定**。 |
| **iOS 主控端**（iPhone / iPad） | iPhone / iPad 真机（原生 Swift + iOS 26 路线；M1 要求至少一台 ProMotion 机型与一台非 ProMotion 机型，M2 涉及 iPad 外接妙控键盘；见 [ios-plan.md](./architecture/ios-plan.md)） | **待定**（当前开发机无 Xcode 26 / iOS SDK，尚未开展真机测试；对运行中 Polaris 跑探针须先征得同意） | `cd ios-native && swift run polaris-selftest`（94 项测试向量与 VideoToolbox 回环）、`node scripts/ios-probe-harness.mjs`（真实 `LocalLanHost` + 假被控端全流程） | **M0–M3 阶段标准（`docs/architecture/ios-plan.md` §3）**：<br>• M0：P-256 模拟主控入网拿证并完成 D7 握手，浏览器类设备封顶仅副屏。<br>• M1：iPhone 真机（含 ProMotion/非 ProMotion）局域网与云端/TURN-TLS 连 Mac/Windows；形状匹配虚拟屏且转屏 ≤ 2 秒重排；身份徽标「已验证」且拒收篡改 SDP；局域网稳定 60 fps、触控板端到端延迟中位数 ≤ 80 ms；点击/拖拽/右键/滚动及中英文软键盘与蓝牙键盘可用；私钥不可导出且卸载重装需重新入网。<br>• M2：`mobile.md` §4 手势表逐项单测与真机手测、iPad 妙控键盘映射、输入框焦点弹出键盘 ≤ 300 ms、切后台 10 秒自动恢复。<br>• M3：4G/5G 可用且 Wi-Fi 切蜂窝 ≤ 3 秒恢复、设备端中英文听写、TestFlight 审核与隐私清单齐全。<br>**M4 原生能力验收标准与原生 Swift iOS 26 实机基线**：**待定**。 |
| **Android TV**（副屏接收端 / 局域网遥控端） | Android TV 真机（API 24+，运行 `tv-android/` 构建的 `com.polaris.tv` APK；输入探针 `tv-android/probe/`） | **待定** | `npm run test:tv-vectors`（JVM 验证 `ReceiverHandshake` / `RecordLayer` / `HostPins` / `InvitePolicy` / `InputMapper`）、`tv-android/build-apk.sh`、`tv-android/probe/build-probe.sh` | **协议与交互要点（`docs/architecture/networking.md` D4/D4a + `ProbeActivity.java`）**：UDP 9447/9448 发现与电脑邀请、6 位码配对（遥控器只需按确定）、钉住主机后自动连且不降级旧流程、Y1 记录层加密推帧、主机撤销以 4403 断开且连按两次 ← 可「忘记这台电脑」；开发期用 `ProbeActivity` 核验 USB 键鼠事件、右键/ESC 与指针捕获。<br>**完整真机验收清单（目标机型、帧率/延迟指标、控制模式全量回归）**：**待定**。 |
| **无线副屏**（浏览器 / PWA 接收端） | 支持浏览器的平板、手机或另一台电脑浏览器（访问 `/second-screen`；默认经设备端点局域网直连，App 云端副屏默认关闭） | **待定** | `node tests/cloud-second-screen.test.mjs`（统一执行副屏 UI、设备直连传输、浏览器拒收输入及接收页与 Worker 内嵌一致性断言） | **协议与安全要点（`docs/architecture/networking.md` D4a）**：HTTPS 用不可导出 WebCrypto 密钥，局域网 HTTP 降级软件垫片并标示「浏览器（弱保护）」；6 位码配对、权限封顶「仅接收副屏」、支持主机撤销断开与接收端「忘记这台电脑」；macOS 被控端同步执行虚拟显示器回收核查。<br>**真机验收清单（目标终端型号、分辨率/帧率/延迟基线）**：**待定**。 |
| **Linux 被控端** | **待定**（仓库仅有 `native/linux/` 辅助运行时脚本） | **待定** | **待定** | **待定** |
