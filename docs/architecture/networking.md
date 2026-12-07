# 组网架构（目标形态与决策记录）

状态：已定稿（2026-12-05）。本文记录组网重构的目标形态和每个决策的理由；迁移步骤见文末。

## 1. 为什么要重构

现状的问题：

- **同一套信令协议手写了两份，安全规则还不一致。**
  - 公网/自建服务器（`server/index.mjs`）和每台设备的 LocalLanHost（`runtime/subsystems/localLanHost.mjs`）各自实现注册、会话请求和转发。
  - LAN 侧没有房间授权，只要消息类型在白名单里就转发。
- **`src/context/AppContext.tsx` 一个文件包揽了全部网络决策**：选端点、带凭据、授权、选路径。
  - 同时持有多类 SignalingClient。
  - "这个 Hub 可不可信"在五处各算一次，已出现凭据外泄的漏洞（`reconnectServer`、端口映射隧道地址）。
- **媒体路径从信令 URL 隐式推断**（`webrtcSession.ts` 的 `lanOnly`）。信令走局域网时会关掉 TURN，遇到 Wi‑Fi 客户端隔离就连不上。
- **URL/IP 分类函数散落多处，规则不一。**
- **副屏自成一套 token、hostKey、配对码和续接规则。**

## 2. 目标分层

```
发现源（UDP 信标 / Tailscale / 云端设备列表 / 直连 URI）
  → 端点注册表：每台设备的候选地址 + 信任等级
  → 连接工厂：唯一创建信令连接的地方，按信任等级决定带哪些凭据
  → 会话授权：以设备密钥为根，查信任名单
  → 路径选择器：决定媒体走哪条路，与信令走哪条路无关
  → 媒体/数据传输：webrtcSession、nativeMediaTransport 只执行，不做决策
```

每一层只有一个决策所有者。

## 3. 决策

### D1 局域网侧：从 Hub 降级为"设备端点"

- **做法**
  - LocalLanHost 只接受针对本机的连接：别人控制本机、本机的副屏接收端。
  - 不再替第三方转发消息，因此不需要房间授权、转发白名单和发送方标记。
- **多设备远控不受影响**
  - 控制端直接连每台目标设备的端点，`PeerTransportPool` 已按此工作。
  - 跨网时经云端 Hub、Tailscale 或直连 URI。
- **唯一的多方 Hub**
  - 只剩云端/自建服务器。
  - 服务器和设备端点共用同一份协议核心（`shared/hub/`），通过注入不同配置区分。
- **理由**：LAN 侧的转发是安全隐患的根源，实际没有"A 只能经过 B 才能连到 C"的场景。

#### D1a 删除"本机只读自测"

本机连本机看自己画面是伪需求。删除的范围：

- `startLocalLoopbackStream` 及其入口按钮；
- 各处 `isLoopback` / `loop_` 会话分支；
- 本机自环采集串流参数。

保留"不能远控自己"的拦截。

#### D1b 被控端内部通道改为 IPC

- **现状**：界面以 WebSocket 客户端身份连回 `127.0.0.1` 上自己的 LocalLanHost，以接收局域网控制请求。
- **改为**：设备端点在主进程里直接用 IPC 把请求交给界面。这样少一个 SignalingClient，也不用在本机走注册和 PoP 认证。

### D2 信任模型：以设备密钥为根

- **身份**：每台设备有自己的密钥对，公钥即身份。设备之间凭信任名单里记录的对方公钥互信，每次连接只校验签名。
- **建立信任的三种入口**：
  1. **同一账号**：云端给设备公钥签名，同账号设备免确认直连。新设备首次加入账号时，需在已有设备上确认一次，防止账号被盗后混入设备。
  2. **识别码 + 一次性验证码**："记住此设备"默认不勾选。临时协助场景多，默认记住容易留下后门。
  3. **局域网配对码**：无需登录、无需联网即可配对。
- **凭据边界**：账号 token 只发给权威云端服务器，永远不发给任何设备。
- **登录要求**：局域网远控免登录；跨网远控需要登录，因为云端牵线、TURN 凭据、高速中转都要账号。
- **云端的角色**：负责牵线，不负责认证。即使云端被攻破，攻击者也只能扰乱牵线，无法控制任何设备，因为控制必须有对方信任的私钥签名。"同账号"入口依赖云端签名，所以用"新设备确认"补上这个缺口。
  - 这一条只有在会话本身也绑定到设备密钥时才成立：签名的握手、DTLS 指纹、WS 隧道和信令兜底都要绑定到同一把会话密钥，见 D7。对端是旧版本、会话没有绑定时，云端仍能篡改 SDP 或读写回退流量，界面会标"未验证身份"。

#### D2a 权限分三级

信任名单中每条记录带权限：

- **完全控制**
- **仅观看**：看别的设备的画面，不能操作。与已删除的本机自测无关。
- **仅接收副屏**

**浏览器只能是副屏接收端**：主机拒绝授予浏览器任何高于"仅接收副屏"的权限。

### D3 路径选择：信令与媒体分离

- **信令**：只负责送达握手消息，走局域网端点、云端 Hub、Tailscale/直连均可。
- **媒体**：由路径选择器独立决定。优先级依次为局域网直连、公网打洞、TURN 中继、TCP 443 中继。
  - WebRTC ICE 会并行探测所有路径，自动优先直连，不会因逐个尝试而变慢。
- **规则**：不再因为信令走局域网就关掉 TURN。只要拿得到 TURN 凭据，就交给 ICE。
- **例外**：
  - 用户策略选了"禁止中继"或"强制中继"；
  - 离线/未登录模式，此时本来就没有 TURN 凭据；
  - **零 UDP 环境**（见 D3b）。

#### D3a WS 隧道保留

`/api/v1/tunnel-ws`（`server/modules/tunnelRelay.mjs`）不并入 TURN，继续承担两项用途：

- **"高速中转"画面**：WebRTC 走 TCP 中继时，丢包重传与它自身的拥塞控制叠加导致卡顿，改为直接转发编码帧。
- **端口映射的二进制数据**。

它是路径选择器的最后一档，也可以由用户策略强制使用，只在云端提供。隧道地址统一由连接工厂拼接，不再在各处自行附带凭据。

隧道不在 DTLS 里，所以会话绑定后，两种用途的每一帧都按 D7 的记录层加密，中转只转发它读不了、改不了的字节。

#### D3b TUN 代理 / Fake-IP 环境约束

见 `docs/uu-deep-architecture-analysis.md` §4.3。

- **问题**：在开启 TUN 代理的机器上，向 Fake-IP 网段（198.18.0.0/15 等）或公网 STUN 发起 UDP 探测，可能冲垮代理，导致整机断网。
- **要求**：路径选择器必须保留 Fake-IP/链路本地候选过滤，`tests/relay-pool.test.mjs` 中的 "Relay 2" 覆盖这一点。检测到此类环境时启用"零 UDP"策略：放弃公网 STUN 和 UDP TURN，保留 TURN-TLS 与 WS 隧道。
- **候选过滤范围**：TUN 代理网卡自己的地址（如 utun / wintun 上的 198.18.0.1）对端永远到不了。`shared/iceCandidateFilter.mjs` 在零 UDP 和正常模式下都丢弃 198.18.0.0/15 与 169.254/16 的候选；所有交换候选的 RTCPeerConnection（远控会话和无线副屏）都在发出、收到和 SDP 三处过滤。"Relay 2b" 覆盖这一点。
- **当前处理**：现有 `lanOnly` 推断可能部分承担了这一职责，拆除前必须先由显式策略接管。

### D4 副屏与 TV 并入统一信任模型

- **接收端身份**
  - 接收端本身就是一台受限设备，持有自己的设备密钥，权限为"仅接收副屏"。
  - 浏览器使用不可导出的 WebCrypto 密钥。清空浏览器数据后需要重新配对，可以接受。
  - TV 通过我们的 TV 应用（`tv-android/`）在 Android 密钥库中生成 ECDSA P-256 密钥。TV 应用最低支持 API 24，系统密钥库要到 Android 13 才支持 Ed25519。
- **多算法**：设备密钥支持 Ed25519 和 P-256 两种算法，公钥带算法标记，主机两种都能校验。
- **配对流程**：接收端显示 6 位码，电脑弹窗显示同一个码，用户核对后在电脑上点同意，双方互相记住公钥。TV 遥控器全程只需按"确定"。之后 TV 开机扫到主机、签名证明身份、主机查信任名单，自动出画面。
- **删除**：副屏独立的会话 token（`ss_…`）、hostKey、副屏配对码、10 分钟续接规则。
- **兼容**：新版保留一个版本的旧 TV 流程兼容，下一个版本删除。

#### D4a P7 落地情况与偏差

P7 已按 D4 落地到设备端点（局域网、Tailscale、直连），有四处和上面的字面设想不同：

1. **局域网浏览器拿不到不可导出的 WebCrypto 密钥。**
   - 原因：局域网接收页是明文 HTTP，非安全上下文里没有 `crypto.subtle`。
   - 做法：HTTPS 页面仍用不可导出的 WebCrypto 密钥（`keyProtection: 'webcrypto'`）。HTTP 页面改用内置的纯 JS 垫片（`server/secondScreenSubtleFallback.js`，noble 系列，MIT），私钥字节存 IndexedDB，标 `software`，主机界面显示"浏览器（弱保护）"。
   - 上限：页面本身经 HTTP 下发，这一档只能做到"首次信任 + 防被动窃听"。
2. **主机多了一把面向接收端的 P-256 身份钥。**
   - 原因：TV 最低 API 24，验不了 Ed25519，也做不了 X25519；旧浏览器同样如此。
   - 做法：主机用 `receiver-host-key.json`（沿用 `encryptSecret`）里的 P-256 钥签握手，kex 用 P-256 ECDH。Ed25519 设备密钥对这把钥签一份 `deviceLink`，能验 Ed25519 的一方可以据此关联设备身份。接收端钉住的是这把 P-256 公钥。
   - 握手：`shared/receiverHandshake.mjs`，域标签 `polaris-ss-hs-v1`。接收端先对 nonce 做承诺，6 位码由双方各自从转录算出，不上线路。Node、浏览器、Java 三处实现共用 `tests/fixtures/receiver-handshake-vectors.json`（TV 侧用 `npm run test:tv-vectors` 在 JVM 上跑）。
3. **TV 的画面逐帧走 Y1 记录层。**
   - 原因：TV 没有 WebRTC，只收 WS 上的 JPEG / H.264 帧。
   - 做法：握手后这条 socket 双向只走 Y1 L3 记录（tunnelId `ss|<hs 前 32 位>`），类型 1 为媒体和 ack，类型 2 为控制 JSON。主机先丢帧再封装，计数器保持严格连续。浏览器的 WebRTC 信令也走这条加密控制通道。
4. **旧路径没有在 P7 删除，放到兼容开关后。**
   - 开关：主进程配置 `legacySecondScreen`（默认开，副屏页可切换），服务端环境变量 `POLARIS_LEGACY_SECOND_SCREEN`。关掉后，没完成握手的 `join` 一律回 `UPGRADE_REQUIRED`。
   - 开着时：旧接收端仍走明文，界面标"旧版接收端 · 未加密"，每次接入记审计，批准不写信任库。
   - 已删除：局域网侧的 hostKey 主机流（改为进程内 `attachLocalHostStream`）和局域网二维码里的 token。对 v2 接收端，`token` 只是认证后下发的会话号，不再是凭据。
   - 留到 P8：`ss_` token、hostKey、hub 配对码、10 分钟续接规则。
   - 云端副屏不在 P7 范围内，继续走 token 路径。

其他约定：
- 信任记录 `alg: 'p256'`、`source: 'receiver-pairing'`、带 `keyProtection`；P-256 钥或 web / tv 运行时一律封顶"仅接收副屏"。服务端 `enroll` 拒绝非 Ed25519 公钥（`DEVICE_KEY_NOT_ENROLLABLE`）。
- 信标带 `capabilities.receiverTrust: 2` 和 `receiverKeyFp`。TV 优先连已钉住的主机；已有钉住主机时，新主机要在遥控器上按一次"确定"；对钉住过的主机不降级到旧流程。
- 电脑找电视：副屏页「搜索电视」在 UDP 9448 上广播，电视回应名称、指纹和状态；点「连接」发一条邀请，电视只会对发邀请的那台电脑（地址必须是发送方 IP）发起正常握手，仍要核对 6 位码。已配对其他电脑的电视要在遥控器上按 OK；正在投屏时不接受邀请；邀请每 3 秒最多一次。配对确认框挂在应用根部，任何页面都会弹出。
- 撤销：信任列表或副屏页的"已配对的接收端"里撤销，主机发加密的 `closed{reason:'revoked'}` 并以 4403 断开，再来需要重新核对配对码。接收端侧都能"忘记这台电脑"：浏览器页面上有按钮，TV 上连按两次 ←。

### D5 云端设备列表按账号可见（peer visibility and resolve）

- **问题**：云端此前把所有在线设备（设备名、9 位设备码、账号 ID、IP、MAC、直连端点）广播给每个连接，多租户云端等于把所有用户的设备暴露给任何登录用户。
- **规则**（`shared/hub/peerVisibility.mjs`）：账号模式且配置了 hub token 的云端（`PEER_SCOPED`）按查看者分级：
  - 同账号：完整字段；
  - 同工作组、或双方都把对方公钥列为信任（`watchKeys`，只认 hub 验证过的设备密钥）：去掉 accountId、ip、macAddress、specs、controlledBy；
  - 其他人：看不到。
  - 没有 hub token 的局域网 / 零服务器 hub 与社区版 token hub 是单租户，保持全量列表。`POLARIS_PEER_VISIBILITY=scoped|global` 可强制开关。
- **设备码查找**：`peer:resolve` / `peer:resolved`（WS）。同账号、同工作组、互信设备照常返回；其他人只有在对方开启协助且协助码正确（或对方没有协助码），或调用方已知对方公钥时才返回，且只给发起会话所需的字段（clientId、名称、系统、能力、主屏）。所有失败统一为 `TARGET_UNAVAILABLE`；按账号（无账号按客户端地址，反向代理后取 X-Real-IP）和按目标设备限流（`shared/hub/rateLimit.mjs`）。
- **会话请求**：对外账号设备的 `session:request` 同样限流，协助码错误与不在线一律回 `TARGET_OFFLINE`；`session:incoming.fromAccountId` 只在同账号时下发。
- **HTTP**：账号 token 是一个租户：`/api/v1/device/list` 只返回本账号设备，`/health` 只给本账号设备数；建房间、改控制模式、按码取设备、设备偏好、代理探测只对 hub token 开放。
- **能力位**：`welcome.capabilities` 与 `/health.capabilities` 带 `peerScope`、`peerResolve`。客户端先查本地列表，查不到且 hub 支持 `peerResolve` 时向 hub 查找。
- **兼容**：1.0.8 及更早的主控端在作用域云端上不能再按设备码连接其他账号的设备（只会查本地列表），需升级。商业版 Cloudflare 边缘参考实现只做了按账号过滤，还没有 `peer:resolve`；社区版边缘是单租户，不变。

### D6 NAS 控制（NAS control，P1–P2）

- **范围**：在被控端扫描它所在的局域网，识别 NAS（群晖、威联通、飞牛、Unraid、TrueNAS，其他有文件共享和网页的设备算通用 NAS），一键打开管理页、远程唤醒（P1），挂载共享文件夹（P2）。关机重启（P3）尚未实现。
- **扫描在被控端执行**（`runtime/subsystems/lanScanner.mjs`）：
  - 目标网段由被控端从自己的网卡算出，只取 RFC1918 私网；CGNAT（Tailscale）、虚拟网卡、公网和 198.18 不扫。
  - 宽于 /22 的网段只扫本机所在的 /24，最多 1024 台主机。
  - 先扫少量标记端口，有响应的主机再扫固定的 NAS 端口表（最多 32 个）并做 HTTP(S) 探测；控制端只能选网段，不能指定 IP 或端口。
  - 同一时间只跑一个扫描，可取消；30 秒内重复发起会复用上次结果。
  - MAC 地址取自扫描后填满的系统邻居表。
- **品牌识别**（`shared/nasFingerprint.mjs`）：按页面标题、正文、跳转、端口和 MAC 厂商前缀打分，纯函数，靠夹具测试。结果只是界面提示，不用于任何安全决策。飞牛和 Unraid 的特征还需要真机校准。
- **RPC**：`nas:subnets`、`nas:scan_start`、`nas:scan_status`（控制端约每秒轮询一次）、`nas:scan_cancel`、`nas:wol`。能力位为 `ct_nas_control`，协商结果为 `nasControl`。仅观看权限调用不了任何 `nas:*`。
- **被控端开关**：「允许远程访问局域网」存在主进程配置的 `nasLanAccess` 里，默认关，由主进程强制检查。本机自己扫描自己的局域网不需要这个开关。
  - 每次扫描和唤醒都会在被控端弹提示。
  - 扫描、唤醒、隧道、开关变更都会记入数据目录下的 `logs/lan-audit.log`。
- **打开管理页**：远端设备上复用端口隧道，把 NAS 的局域网地址映射到控制端本机端口；本机直接连 NAS。页面在软件内的窗口里打开，不跳系统浏览器。
  - 窗口用独立会话 `persist:nas-admin`。这个会话只对回环和局域网地址放行自签名证书，公网链接交给系统浏览器。打开前会检查地址，只允许本机或局域网。
  - 管理端口优先选页面标题对得上品牌的端口，其次是品牌常用端口；回 4xx/5xx 的端口不算。优先 HTTPS；只有 HTTP 时界面会提示：登录密码会经中继明文传输。
- **查找管理页**（`nas:find_admin_start` / `_status` / `_cancel`）：DSM 等管理页改到非默认端口时，对单台 NAS 按 4096 个端口一段走完全部端口。每段扫完就对其中可能是网页的端口做 HTTPS 和 HTTP 探测，按页面像不像该品牌的管理页排序，候选实时返回。连续开放的一长串端口只探测开头两个。
  - 目标必须在被控端自己的局域网里，同一时间只查一台。
  - 也可以手动填端口；选定的端口会记进已保存的 NAS。
- **端口隧道目标限制**（`HostAgent.checkPortTarget`）：
  - 本机回环地址照旧放行；
  - 局域网和组网地址（RFC1918、100.64/10、链路本地、IPv6 ULA）需要打开上面的开关；
  - 公网地址一律拒绝（`PORT_TARGET_PUBLIC`），被控端不再充当开放代理。
  - **兼容**：以前映射到局域网其他主机的规则，现在需要被控端打开开关；映射到公网地址的规则失效。
- **唤醒**：广播地址由被控端按所选网段的真实子网掩码计算，并同时发往 255.255.255.255。保存的 NAS（`settings.savedNas`）记住 MAC，NAS 关机后也能唤醒。
- **文件访问（P2）**（`runtime/subsystems/nasMount.mjs`）：被控端把 NAS 的 SMB 共享挂到本机，文件浏览按绝对路径访问；远端设备在文件传输窗口里从共享目录开始，本机直接在访达 / 资源管理器里打开。
  - **macOS**：`osascript` 的 `mount volume` 挂到 `/Volumes/<共享>`，不需要 root；密码随脚本写进 stdin。列共享用 `expect` 驱动 `smbutil view`，密码放在子进程环境变量 `ER_NAS_PW` 里（同一用户和 root 可见，好于命令行参数）。卸载用 `diskutil unmount`。
  - **Windows**：PowerShell 从 stdin 读脚本，`New-SmbMapping` 不分配盘符，直接用 UNC 路径 `\\<ip>\<共享>`；列共享先对 `IPC$` 认证再 `net view`。
  - Linux 暂不支持（`mount.cifs` 需要 root），能力位 `ct_nas_files` / `nasFiles` 只在 macOS 和 Windows 上为真。WebDAV 退路不做。
  - **RPC**：`nas:list_shares`、`nas:mount`、`nas:unmount`、`nas:mounts`。仅观看权限都不能调用。
  - **密码只走点对点通道**：带密码的 `nas:list_shares` / `nas:mount` 在控制端只经会话的 DataChannel 发送，没有信令回退；被控端按 RPC 到达的通道（`via: 'dc' | 'signal'`）检查，信令来的带密码请求回 `NAS_SECURE_CHANNEL_REQUIRED`。经 TURN 中继的 DataChannel 仍是 DTLS 加密，但只有会话已按 D7 绑定时才算点对点：未绑定会话的 DataChannel 可能是云端改过指纹后搭起来的，被控端此时把它当信令通道（`via: 'signal'`），控制端也拒绝向"未验证身份"的对端发送密码。密码不落盘、不写日志、不进命令行参数。
  - 目标必须是被控端扫描网段里的私网 IPv4，不能是主机名或本机。
  - **何时卸载**：远端挂上的共享在该控制端的会话结束时卸载（ICE 断开有 65 秒宽限），多个控制端共用同一共享时最后一个离开才卸载；本机界面挂的保留到退出。关掉「允许远程访问局域网」、退出软件都会卸载全部；崩溃留下的挂载记在 `nas-mounts.json`（不含凭据），下次启动时清掉。用户自己在系统里挂的共享只复用，不卸载。
  - 每次列共享、挂载、卸载都记审计日志；远端挂载时被控端弹提示。
  - 已知限制：macOS 的挂载会出现在被控端的访达里；文件列表一层最多显示 200 项（超出时界面提示，分页以后做）。

### D7 端到端身份绑定（Y1）

**目标**：云端或局域网 hub 被攻破时，攻击者不能冒充任一端、不能把自己插进 WebRTC 中间，也读不了、改不了经它转发的会话流量。D2 说的"云端只牵线"由此成立。

- **L1 签名握手**（`shared/sessionBinding.mjs`，主进程 `runtime/subsystems/e2eSessions.mjs`）：
  - 主控在 `session:request` 的 `peerAuth.e2e` 里带一个临时 X25519 公钥，用设备密钥（Ed25519 或 P-256）对规范 JSON 转录签名。
  - 被控端在 `session:accept.hostAuth` 里回签：转录包含双方公钥、双方临时公钥、双方 clientId、sessionId、时间戳和主控签名的哈希。
  - 双方得到会话密钥 `K = HKDF(X25519, salt = sha256(被控端转录))`。6 位核验码也由这个转录导出。
  - 主控只接受它对这台设备记住的那把被控端公钥（`unexpected-host-key`）。`hostIdentity.trustedByHost` 只在公钥就是握手里验过的那把时才生效。
  - 会话密钥只在主进程里，渲染进程只拿到派生出来的隧道密钥和封装密钥。
- **L2 DTLS 绑定**：每个 offer 和 answer 带 `bind`，内容为 epoch、seq、ICE restart 标记、本方 SDP 的指纹集合、answer 还带对方 offer 的指纹，再用 `HKDF(K, 'polaris-bind-v1|<role>')` 做 HMAC。
  - **与原计划的偏差**：原计划每个 offer 用设备密钥签名。改用会话密钥的 HMAC，效果相同（K 只有握手双方有），省掉每次协商的签名和验签。
  - 应用远端 SDP 前校验：SDP 里每个指纹都必须在绑定集合里，只有 sha-1 的 SDP 拒绝，seq 必须递增，answer 的 `peerFps` 必须等于我们发出的 offer。ICE restart 时证书指纹必须不变。
  - 连上之后再用 getStats 的 `remoteCertificateId` 核对一次，作为纵深防御。
- **L3 WS 隧道记录层**（`shared/tunnelCrypto.mjs`，渲染进程用 `shared/tunnelCryptoWeb.mjs`，线格式相同）：
  - AES-256-GCM，记录格式为 `type(1) | ctr(8) | 密文 | tag(16)`。每个方向的密钥和 4 字节 nonce 前缀由 `HKDF(K, 'polaris-tunnel-v1|<tunnelId>|c2h|h2c')` 派生。
  - 计数器必须严格连续，丢失、重放或乱序都关闭隧道。每 2^20 条记录用 HKDF 换一次密钥。
  - 高速中转画面：被控端主进程封装，主控渲染进程按序解密，失败时以 4401 关闭。会话已绑定却拿不到密钥时不开隧道，不退回明文。
  - 端口映射：已绑定会话的主控在 `port:open` 里带 `e2eSessionId`，两端主进程都加密。密钥只借给会话绑定时的那个 clientId。这类隧道不退回明文 WS，也不退回 JSON 信令通道。
  - 没有会话的端口隧道暂时仍是明文。`buildTunnelHello` / `verifyTunnelHello` 已实现并有测试，接入留作后续。
- **L3b 信令兜底封装**（`shared/signalSeal.mjs`）：
  - 会话绑定后，发往这个对端的 `relay:frame`、`relay:channel`、`channel:rpc`、`channel:rpc_response`、`channel:event`、`negotiate:info` 在所有 hub 客户端里统一封装（权威云端、IPC 局域网 hub、各会话直连 hub）。
  - hub 仍能看到 type、toClientId、sessionId、requestId，用于路由和授权。这几个字段同时写进密文并在解封时核对，防止把密文挪到别的请求上。
  - 每条消息带随机 nonce 和 seq，接收端用 1024 的滑动窗口防重放。每个对端一条有序链，封装是异步的也不会乱序。
  - 已绑定对端发来的明文可封装消息一律丢弃。例外是 hub 自己回的失败 `channel:rpc_response`，它不带数据。
  - 被控端在发出 accept 之前注册，主控在核对完 accept 之后注册。之间到达的密文最多保留 10 秒，注册后再解封。
- **等级**：
  - `verified`：对方公钥本来就在信任名单里，或经账号证书、工作区证书核对过。
  - `session`：会话已绑定，但这把公钥以前没见过。首次用识别码连接属于这一级，界面显示核验码，由用户口头比对。
  - `unverified`：旧版本对端。
  - 浮动工具栏的盾牌图标和"对端身份"一行显示当前等级。
- **兼容与降级**：
  - 旧版本对端照常放行，标"未验证身份"。与它之间不收发密码类 RPC，被控端把它的数据通道当信令通道。
  - 信任名单里的设备一旦完成过绑定，会记下 `e2eSeenAt`。之后它再发来不带 e2e 的请求，按 `e2e-downgrade` 拒绝。
  - 设置项 `requireE2eBinding`（默认关，暂无界面开关）打开后，一律拒绝未绑定的对端。
  - 能力位 `e2e_bind_v1`，协商结果 `e2eBinding`。
- **续接**：`session:resume` 和续接的 accept 沿用原来的 K，不重新握手。
- **审计**：绑定成功、失败、降级、未绑定隧道请求和被拒的记录写入数据目录下的 `logs/security-audit.log`。
- **服务端**：hub 原样转发 `peerAuth`、`hostAuth`、`bind` 和 `sealed`，因此不需要发服务端版本。
- **仍未覆盖**：
  - 浏览器和 TV 接收端：P7 已覆盖设备端点上的副屏（见 D4a）；经云端的副屏仍未覆盖。
  - 识别码首连的 PAKE。
  - 没有会话的端口隧道（见上）。

## 4. 落地前必须处理的隐藏依赖

1. **`lanOnly` 兼任 TUN 防护**
   - 现状：`isLanUrl(信令URL)` 为真时，`getRtcConfig` 返回空 iceServers（`webrtcSession.ts:69-75`、`:409-411`），并让 `shared/iceCandidateFilter.mjs` 只放行私网 IPv4 host 候选。这是目前唯一的"零公网 UDP"开关。
   - 处理：路径选择器增加显式 `udpPolicy: 'normal' | 'zero-udp'`，由主进程检测 utun 网卡、198.18/15 路由，再结合用户开关决定。检测结果不确定时只把纯局域网会话按 `zero-udp` 处理（与原来的局域网行为一致），跨网会话照常打洞。（P3 已实现）两种策略下都始终保留 Fake-IP 过滤。
2. **TURN 凭据来源**
   - 现状：凭据向信令所在主机索取（`webrtcSession.ts:420-424`），而 LAN 端点返回空列表。
   - 处理：改为固定向权威云端获取。
3. **"他机 LAN 节点作主信令"失效**
   - 现状：`discoverLanSignaling` 的手动切换（`AppContext.tsx:8223-8241`，`node-lan` 骨干节点）依赖转发。
   - 处理：改为"发现后逐台直连"。
   - P5 已处理：发现按钮只扫描局域网设备，不再切换主信令；已把他机 LAN 节点设为主信令的旧配置，启动时探测其 `/health`，自动退回云端或本机端点，并提示一次。
4. **CLI/MCP 本地动作依赖回环注册**
   - 现状：`server/modules/localActionApi.mjs` 在 Hub 的 peer 表里找本机界面下发 `local:action`。
   - 处理：删除回环客户端前，先改为 IPC。
   - P4 已处理：`localActionApi` 的查找改为可注入；LocalLanHost 也挂上 `/api/v1/local/*`，经 IPC 交给本机界面。
5. **独立桌面窗口依赖本机自测会话**（P2 已处理）
   - 原状：独立窗口对本机目标调用 `startLocalLoopbackStream`。
   - 现在：本机目标交给 `startSession`，由自控拦截给出提示。
6. **本机副屏和协助码校验走回环客户端**
   - 现状：`getLanSecondScreenTransport`、hostKey 主机流、`lanClient.setCredentialPolicy({assistCode:true})` 都经过回环客户端。
   - 处理：并入 IPC，协助码改为本地直接校验。
   - P4 已处理：副屏控制消息和协助码都经 IPC 的本机 peer；副屏主机流（hostKey）留到 P7。
   - P7 已处理：局域网端点的副屏主机流改为进程内 `attachLocalHostStream`，局域网侧不再有 `/second-screen-host-ws` 和 hostKey。
7. **信任记录无权限与算法字段**
   - 现状：`shared/peerTrust.mjs` 的 `trustPeer` 只接受 Ed25519。workspace CA 已存在，但本仓库内未找到"云端签设备公钥"的实现。
8. **TV 端无密钥**（P7 已处理）
   - 原状：`MainActivity.java` 只使用 `token`。
   - 现在：TV 在 Android 密钥库里持有 P-256 钥（`ReceiverIdentity`，别名 `polaris_receiver_v1`），握手后画面经 Y1 记录层加密；旧桌面回退旧流程并标"未加密"。见 D4a。

## 5. 分阶段迁移

进度：P0–P5 已完成（2026-12-05）。P5 起 LocalLanHost 只把本机列为会话目标：`registered.host` 与 `host:update` 推送本机状态，访客之间不再转发；兼容单条目 `peers:list` 保留一个版本。

P6 进行中（客户端与服务端代码已完成，待云端部署后联调）：
- 信任记录 schema 2 带 permission（full / view / second-screen），view 在界面和主进程两层拦截输入；schema 1 迁移为 full / legacy。
- 服务端用独立的 Ed25519 设备 CA 签发 30 天账号设备证书（`/api/account/device-keys/*`）。第一台设备直接启用；之后的新设备在旧设备上核对 6 位码，或输入账号密码启用并通知其他设备可撤销。
- 被控端用自己证书来源的 CA（按服务器 origin 钉住，变化即拒绝）核对控制端证书和 accountId，证书有效才走同账号免确认。
- 云端设备列表泄露已修复（D5）：作用域云端只下发本账号设备，其他设备经限流的 `peer:resolve` 按设备码查找。
- 过渡一个版本：无证书的同账号连接仍自动接受并提示一次；`requireDeviceCert` 默认关闭，P8 打开。Cloudflare 边缘版尚无这组路由。

P7 代码已完成（待真机联调）：浏览器和 TV 接收端持 P-256 钥，配对改为"两端显示同一个 6 位码，电脑上确认"；画面和控制在握手后加密；旧路径在兼容开关后保留一个版本。偏差见 D4a。发布顺序：服务端先发，旧客户端和旧 TV 不受影响；然后桌面客户端，新桌面配旧 TV 走兼容开关；最后 TV（versionCode 2）。

| 阶段 | 内容 | 规模 | 需要发布 |
|---|---|---|---|
| P0 | 凭据泄露修复：`reconnectServer` 和端口映射隧道地址加权威检查；账号 token 不再放进 URL，服务端保留一个版本的 query 兼容 | S | 客户端；服务端可选 |
| P1 | 测试解耦：源码正则断言改为行为测试；抽出 `shared/hub/` 骨架，行为不变 | M | 客户端 |
| P2 | 删除本机自测（D1a），包括 `TransportPath` 的 `'loopback'` 和独立窗口本机分支 | S–M | 客户端 |
| P3 | 路径选择器（D3）：`src/services/pathSelector.ts`、`udpPolicy` 与主进程 TUN 检测；`lanOnly` 改为显式参数；TURN 凭据只从云端获取 | M | 客户端；服务端配置 `EASYREMOTE_TURN_TLS_PORT` 后同时下发 `turns:` 与 `turn:?transport=tcp`（`shared/turnUrls.mjs`，Node 服务端与 Cloudflare 边缘共用） |
| P4 | 被控端内部通道改 IPC（D1b）：入站会话、信令帧、副屏、`local:action` 全部走 IPC，删除回环 SignalingClient | L | 客户端 |
| P5 | LocalLanHost 降级为设备端点（D1）：删除转发、peer 广播、第三方查找；发现结果交给 `PeerTransportPool` | M | 客户端 |
| P6 | 信任模型 v2（D2/D2a）：`peerTrust` schema 2，新增 alg、permission、source、remember 字段；服务端签发设备公钥，新设备需确认 | L | 服务端先发，客户端随后 |
| P7 | 副屏与 TV 并入（D4）：浏览器和 TV 使用 P-256 密钥，配对改为"显示码 + 电脑确认"；旧 `ss_` 路径放到兼容开关后 | L | 服务端 + 客户端 + TV |
| P8 | 清理（下一版本）：删除 `ss_` token、hostKey、pairCode、续接规则、URL query 令牌、旧 TV 兼容路径、`node-lan` | S | 服务端 + 客户端 |

**顺序依据**
- P0 先止血。
- P1 让后续的代码搬移可以被测试覆盖。
- P2 删掉约 30 个 loopback 分支，减轻 P4 的工作量。
- P3 必须在 P5 之前，否则直连端点会继续被 `lanOnly` 关掉 TURN。
- P4 必须在 P5 之前，见第 4 节的第 4、5、6 条依赖。
