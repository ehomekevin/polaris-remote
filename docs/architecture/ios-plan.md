# iOS 主控端规划（iPhone / iPad）

状态：路线已改为原生 Swift（见第 0 节），原型在 `ios-native/`。第 1–6 节是最初的 Capacitor 规划稿，保留作对照；与第 0 节冲突时以第 0 节为准。交互目标见 `mobile.md`（Y4），安全前提见 `networking.md` D7。本文回答怎么做、分几步、先做什么。参考对象是 Yosei（yosei.app），只用它公开的官网、帮助页、更新日志和隐私政策。

## 0. 路线更新：原生 Swift + iOS 26（2026-12）

### 0.1 决定

- **放弃 Capacitor 壳，改为纯原生 Swift / SwiftUI，最低 iOS 26。** Yosei 公开资料显示它是原生 App，画面走硬件解码、光标由电脑端画进视频流；要做到同样的跟手度和系统质感，WKWebView 这一层是负担。现有前端照旧服务桌面端，不进 iOS。
- **UI 用 SwiftUI 自带的 Liquid Glass**（`.glassEffect()`、`GlassEffectContainer`、`.buttonStyle(.glass / .glassProminent)`）。评估过 glisse.kelvinzhang.com：它是 React 网页组件库，用不进 Swift，只能当桌面端或视觉参考。
- **协议层原样移植，不改被控端。** `shared/*.mjs` 的 D7（L1 握手、L2 SDP 绑定、L3 隧道、L3b 信令封装）、LAN 配对 v2、register:auth、原生媒体分片与 FEC 都在 Swift 里逐字节重写，用测试向量对齐。

### 0.2 原型现状

| 部分 | 位置 | 验证情况 |
|---|---|---|
| PolarisCore（协议、会话、解码） | `ios-native/Sources/PolarisCore/` | 已验证：`swift run polaris-selftest` 94 项检查全过，含 `tests/fixtures/e2e-vectors.json`（`scripts/gen-e2e-vectors.mjs` 由 JS 参考实现生成）的逐字节对照，以及 H.264 / HEVC 经 VideoToolbox 编码 → Annex-B → 解码的回环 |
| 端到端联调 | `scripts/ios-probe-harness.mjs` + `polaris-probe` | 已验证：真实 `LocalLanHost` + 参考实现的假被控端，跑通 配对 → register:auth → D7 握手（身份 verified）→ 封装 RPC 建虚拟显示器 → 绑定的 offer/answer → 封装输入 → 关闭，结果 PASS |
| 触控板手势 | `PolarisCore/TrackpadModel.swift` | 已验证（selftest）：单指移动、单击/双击、双指右键、长按拖拽、双指滚动 |
| iOS App | `ios-native/App/`（XcodeGen `project.yml`） | **未编译**：本机只有 Command Line Tools，没有 Xcode 和 iOS SDK。只有 `KeyStore.swift` 在 macOS 上做过类型检查。WebRTC 用 stasel/WebRTC（SPM） |
| 真机 / 真被控端 | — | **未做**：没对用户正在跑的 Polaris 跑过探针（会弹接受提示，需先征得同意） |

App 层组成：`WebRTCTransport`（recvonly 音视频 + 6 条数据通道）、`SessionController`（配对 → 信令 → 会话 → 虚拟显示器 → WebRTC → 可选原生 HEVC）、`RemoteSurfaceView`（RTCMTLVideoView 或 AVSampleBufferDisplayLayer、触控转 TrackpadModel、`UIKeyInput` 软键盘走 `text_input` 以支持中文输入法、`pressesBegan` 硬件键盘走 HID → DOM code）、`Views.swift`（玻璃质感的连接页和悬浮控制条）、`KeyStore`（Keychain）。

跑起来需要：装 Xcode 26 → `brew install xcodegen` → `cd ios-native/App && xcodegen generate` → 在 Xcode 里填签名团队 → 真机运行。

### 0.3 与原规划的差异

- **设备密钥暂用软件 Ed25519，存 Keychain（本机、首次解锁后可用）。** 被控端信任库目前只认 Ed25519；Secure Enclave P-256 签名器已写好（`SecureEnclaveP256Signer`），等被控端接受 `p256` 后切换（原 M0 的工作挪到被控端）。
- **光标：** Yosei 让电脑端把光标画进视频流。原生媒体路径已发 `showsCursor: true`；RTP 路径暂时在本地叠一个光标，位置来自 TrackpadModel。是否统一改成流内光标待拍板。
- **未验证的协议点：** 被控端在新建虚拟显示器后如何把采集切到它，协议文档里没写清；Windows 被控端的码流格式没测过；`key_tap` 被控端没有处理器，所以 App 用 `key_event` 按下 + 抬起。

## 1. 现状盘点

### 1.1 现在能跑到哪一步

结论：**iOS 上目前一行也跑不起来。** 仓库里只有打包配置，没有 iOS 工程，也没有面向 iOS 的运行时。

| 部分 | 现状 |
|---|---|
| `capacitor.config.ts` | 有配置（`com.polaris.easyremote`，`webDir: dist`，`contentInset: never`），但 `package.json` 里没有 `@capacitor/*` 依赖，也没执行过 `npx cap add ios`，仓库中没有 `ios/` 目录 |
| `scripts/build-mobile.mjs` / `npm run mobile:sync` | 只校验配置和 manifest，然后执行 `npm run build && npx cap sync` |
| `mobile/README.md` | 安装步骤说明，没有可运行的产物 |
| `public/manifest.webmanifest` | PWA 独立窗口可用，但 PWA 只能当浏览器用，按 D2a 最多是“仅接收副屏”，当不了主控 |

### 1.2 为什么现有前端不能直接装进壳里

渲染进程依赖 Electron 预加载桥 `window.easyRemoteNative`，`src/` 里调用了约 217 个不同的方法（`electron/preload.cjs`）。主控路径真正离不开的有三类：

1. **D7 握手全在主进程。** `e2eControllerFinish`、`e2eBindSign`、`e2eBindVerify`、`e2eCheckCertificate`、`e2eKeys` 都走 IPC 到 `runtime/subsystems/e2eSessions.mjs`，其中用 `node:crypto` 实现 `shared/sessionBinding.mjs`。设备私钥和会话密钥 K 按设计从不进渲染进程。WKWebView 里没有“主进程”，这一层必须由原生代码重新提供。
2. **设备入网和证书。** `deviceCertGet` / `deviceCertClear`、`useDeviceEnrollment.ts` 的 `deviceKeyEnroll` 需要设备私钥签 proof。
3. **其余大多是被控端或桌面专属能力**（虚拟显示器、屏幕录制权限、端口映射、系统热键、文件打开等），主控端用不到，在 iOS 上返回“不支持”即可。

### 1.3 可以复用的部分

| 模块 | 复用方式 |
|---|---|
| `src/services/signalingClient.ts` | 直接用。只连 WS，不依赖 Electron |
| `src/services/webrtcSession.ts`、`peerTransportPool.ts` | 直接用。D7 的签名与校验已经抽成 `bindingHooks`（sign / verify / checkCertificate / onMismatch），iOS 端把这几个钩子接到原生插件即可 |
| `src/services/nativeMediaTransport.ts`、`nativeMediaDecoder.ts`、`webglVideoRenderer.ts` | DataChannel 或 WS 隧道上的 H.264/HEVC 帧，用 WebCodecs 解码再用 WebGL2 绘制。WKWebView 能跑，但 HEVC 和低延迟参数要在真机上确认（见 2.2） |
| `shared/tunnelCryptoWeb.mjs` | 渲染进程用的隧道记录层解密，WebCrypto 实现，可用。密钥仍由原生插件派生后交给它，和 Electron 里的分工一样 |
| `shared/mobileResolution.mjs` | `computeMobileControllerDisplaySpec` 已经算出形状匹配的逻辑尺寸，`AppContext.tsx` 已在连接时调用 |
| `LiveVideoViewport.tsx` | 已有触摸状态机（`touchStateRef`，`touchInputMode` 的 pointer/touch 两种模式，`touchPointerSpeed`）。按 `mobile.md` §4 的要求抽成纯函数 `mapTouchGesture` 后可以两条路线共用同一张手势表和测试 |
| `FloatingControlBar.tsx` | 桌面形态，近 2000 行。移动端要另做一套布局，动作逻辑可以复用 |
| `shared/sessionBinding.mjs`、`shared/tunnelCrypto.mjs` | 是协议的**规范实现**。iOS 原生端要逐字节对齐它们，用它们生成跨语言测试向量 |

### 1.4 缺口

| 缺口 | 说明 |
|---|---|
| iOS 工程与原生插件 | 不存在 |
| `easyRemoteNative` 的 iOS 实现 | 需要一个只含主控能力的子集，其余方法返回不支持；能力探测要能区分“Electron 主控”和“iOS 主控” |
| **P-256 设备密钥在服务端和被控端的支持** | Secure Enclave 只支持 P-256。`sessionBinding.mjs` 已能签和验 P-256，但：`shared/peerTrust.mjs` 的 `normalizeTrustRecord` 遇到 `alg !== 'ed25519'` 直接丢弃记录；`deviceKeyEnroll` 的 proof 只有 `publicKeyHex`，没有算法字段；`server/modules/deviceCa.mjs` 签发证书的主体按 Ed25519 处理。这些正是 P7 要做的事，iOS 是第一个持 P-256 密钥、又要“完全控制”权限的设备 |
| D2a 的设备类别 | 主机必须拒绝给浏览器高于“仅接收副屏”的权限。iOS App 和浏览器都用 P-256，主机不能按算法判断设备类别，需要配对时记录类别，并由用户在电脑上确认 |
| 移动端交互 | 手势表、Mac 键行、移动控制条、听写、应用栈等，`mobile.md` 第 4–9 节全部未实现 |
| 被控端配合 | 焦点查询（自动弹键盘）、应用列表和窗口缩略图、滚动降清晰度、断线保留虚拟显示器 15 秒，部分需要 native addon 新接口 |

## 2. 技术路线

### 2.1 推荐

**第一版：Capacitor 壳 + 原生核心插件 `PolarisCore`（Swift）。** 第二版：在 M3 结束时，根据实测数据决定是否把视频和输入整体迁到原生 SwiftUI。

分工照搬 Electron 现在的安全边界：

- **WKWebView 相当于渲染进程**：React 界面、信令、WebRTC、WebCodecs 解码、手势映射。
- **`PolarisCore` 相当于主进程**：Secure Enclave 设备密钥、D7 握手和绑定、会话密钥、隧道密钥派生、Keychain，以及 WebView 做不好的硬件键盘和触感反馈。

理由：

1. **M1 最快。** 信令、WebRTC、解码、视口和触摸都已经有 TS 实现。直接上原生的话，要先用 Swift 重写约 4000 行网络与媒体代码（`signalingClient` 725 行、`webrtcSession` 2056 行、`nativeMediaTransport` 523 行、`nativeMediaDecoder` 482 行），还要自己编 libwebrtc 的 iOS 版，才能看到第一帧。
2. **原生部分不是一次性投入。** D7 的 Swift 实现（transcript、HKDF、绑定 HMAC、隧道记录层）和 Secure Enclave 密钥，第二版原生 App 照样要用。第一版写完，第二版直接拿来。
3. **协议只有一份真相。** 第一版里协议仍由 TS 实现，跟着桌面端一起演进；只有加密部分是双份实现，用测试向量锁死。直接上原生的话，信令、RPC、媒体分包格式都要维护两份。
4. **符合 `mobile.md` 的分期**，也给 Android 留了路（同一套 WebView 代码，插件另写 Kotlin 版）。

代价也要说清楚：**第一版画面最高 60 帧**（见下表），达不到 Yosei 的 120 帧；外接显示器、Pencil 压感等要等原生。

### 2.2 两条路线逐项对比

| 维度 | Capacitor + 原生核心插件 | 原生 Swift / SwiftUI |
|---|---|---|
| WebRTC | WKWebView 自带 RTCPeerConnection 和 DataChannel，现有代码直接用。ICE、TURN-TLS、Fake-IP 过滤（`shared/iceCandidateFilter.mjs`）全部复用 | 要集成 libwebrtc 的 iOS 版（自行编译或用社区包，几十 MB），再用 Swift 重写会话管理、ICE 策略、候选过滤 |
| 视频解码与绘制 | WebCodecs `VideoDecoder`（iOS 16.4 起），走硬件解码；HEVC 与 `optimizeForLatency` 需要真机用 `isConfigSupported` 确认，不支持时回退 H.264。解码后的帧经 WebGL2 上屏，多一次纹理上传 | VideoToolbox 解码，直接送 `AVSampleBufferDisplayLayer` 或 Metal，零拷贝、更省电，HEVC 4:4:4 和 HDR 更好做 |
| 帧率 | **WebView 里 `requestAnimationFrame` 在 iOS 上限 60 Hz**，ProMotion 用不上 | `CADisplayLink.preferredFrameRateRange` 可到 120 Hz |
| 触控延迟 | 触摸事件在 Web 主线程上派发，比 UIKit 多一跳，且受 60 Hz 节拍限制。触控板模式是相对移动，主要延迟来自网络；如果光标由手机端自己叠加画（见第 5 节问题 4），手感差距不大。直接点模式下差距更明显 | UIKit 触摸可到 120 Hz，有合并触摸和预测触摸，Pencil 可到 240 Hz |
| 软键盘 | 用隐藏的 `<textarea>` 唤起系统键盘；中文拼音等输入法靠 `compositionend` 取最终文字；Mac 键行用 HTML 画在键盘上方，位置跟着 `visualViewport` 走。替换系统的 `inputAccessoryView` 要修改 WKWebView 内部视图，不推荐。“长按空格移动光标”只能从隐藏输入框的选区变化推算成方向键 | `UITextInput` 完整控制：标记文本（输入法组字）、选区移动直接变成方向键、`inputAccessoryView` 放原生键行 |
| 硬件键盘 | WebView 收得到 keydown，但 ⌘ 组合键会被 WebView 自己吃掉一部分（⌘C、⌘V、⌘A 等）。**M2 在插件里覆盖 `pressesBegan`，按 HID 键码上报**，可以补齐 | `UIPress` / `GCKeyboard` 拿 HID 键码，完全掌控 |
| 后台保活 | 两条路线一样：iOS 进入后台几秒后挂起，连接会断。`beginBackgroundTask` 最多争取约 30 秒。规范里“会话保留一段时间”和“AI 任务在跑时不断开”要靠**被控端**保留会话和虚拟显示器，手机回到前台后快速重连并重新握手 | 同左。原生多出实时活动（Live Activity）和小组件，可以在锁屏上显示 AI 任务状态，但需要推送通道（第 4 节 M4） |
| 设备密钥 | 都在 `PolarisCore` 里，见 2.3 | 同左 |
| 首个真机里程碑 | 约为原生路线的三分之一工作量 | 先要完成网络、媒体、协议的 Swift 重写 |
| 长期 | 视频和输入的上限受 WebView 约束；以后迁原生时，界面要重写 | 体验上限最高，与 Yosei 同级；协议要长期维护两份 |

**为什么不做“WebView 界面 + 原生视频层”的混合**：Capacitor 的桥只能传 JSON，二进制要转 base64。几十 Mbps 的视频帧从 JS 交给原生解码太贵。要原生解码，DataChannel 也得在原生里收，这就等于整条媒体链路都在原生，和直接上原生没有本质区别。所以第二版是整体切换，不做半截混合。

### 2.3 设备密钥：Secure Enclave P-256，与 D7 对接

**密钥形态**（与 P7 的 P-256 设备密钥保持一致）：

| 项 | iOS 实现 | 与现有协议的对应 |
|---|---|---|
| 生成 | `SecureEnclave.P256.Signing.PrivateKey`（CryptoKit），访问控制 `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` + `.privateKeyUsage`。私钥不可导出，**不同步、不备份**，刷机或换机需要重新入网 | 与 TV 端 Android 密钥库的 P-256 同一算法 |
| 公钥格式 | `publicKey.x963Representation`：65 字节 `04‖x‖y`，转小写 hex | `normalizeDeviceKey('p256', …)` 要求 `^04[a-f0-9]{128}$`，完全一致 |
| 签名 | `signature(for: data)` 内部做 SHA-256；取 `rawRepresentation`，即 64 字节 `r‖s` | `sessionBinding.mjs` 用 `crypto.sign('sha256', …, { dsaEncoding: 'ieee-p1363' })`，128 位 hex，一致 |
| 存储引用 | SE 私钥的 `dataRepresentation`（加密句柄，只能在本机 SE 用）存进 Keychain | — |
| Face ID | 设备密钥本身**不**放在 Face ID 后面，否则每次连接都要刷脸。Y3 的“开机密码钥匙”另用一把带 `.biometryCurrentSet` 的密钥（M4） | 对应 `mobile.md` §10 |

**和 D7 握手怎么对接**：

```
WKWebView (React)                          PolarisCore (Swift)                       被控端主进程 e2eSessions
─────────────────                          ───────────────────                       ──────────────────────
发起连接 ── controllerBegin(sessionId,  ─▶ 生成临时 X25519（CryptoKit Curve25519，
           hostClientId, ts)                软件密钥，只在内存）
                                            buildControllerTranscript（Swift 实现）
                                            SE 签名
         ◀── peerAuth.e2e { alg:'p256',
             pub, ephPub, sig, ts }
session:request ──────────────────── 经 hub 转发 ────────────────────────────────▶ 验签，回签 hostAuth
session:accept.hostAuth ◀────────────────────────────────────────────────────────
controllerFinish(hostAuth) ──────────────▶ 校验主机公钥是否等于本机记住的那把
                                            （否则 unexpected-host-key）
                                            K = HKDF(X25519, salt = sha256(主机转录))
                                            导出 6 位核验码
         ◀── { verified, code, 不含 K }
offer/answer：bindingHooks.sign/verify ──▶ HMAC(HKDF(K,'polaris-bind-v1|<role>'),
                                            指纹集合, epoch, seq…)
WS 隧道：e2eKeys(tunnelId) ──────────────▶ 只返回 HKDF(K,'polaris-tunnel-v1|…')
                                            派生出的隧道密钥，交给 tunnelCryptoWeb
```

要点：

1. **转录在 Swift 里构造，不接受 WebView 传来的待签字节。** 否则 WebView 一旦被注入脚本，就能把插件当签名机用。这与 Electron 主进程自己拼转录的做法一致。
2. **Swift 端逐字节对齐 `canonicalStringify`、两份转录、HKDF 的 info 串、绑定 HMAC 和隧道记录层。** 用 `shared/*.mjs` 生成一组 JSON 测试向量，放进仓库，Node 测试和 Swift 单元测试都跑同一组，任何一边改了都会失败。
3. **K 只在插件内存里**，会话结束（`e2eEnd`）或 App 进入后台超时后清零。WebView 只拿到隧道密钥和核验码。
4. **入网**：首次启动用 SE 公钥走 `deviceKeyEnroll`（proof 加 `alg: 'p256'`），同账号已有设备批准后拿到设备证书；不登录账号时走局域网配对（P7 的“显示码 + 电脑确认”）。
5. **前置依赖**：被控端信任库、入网接口和设备 CA 先要接受 P-256（第 1.4 节）。这一块和 P7 是同一件事，建议从 P7 里先切出来做（第 5 节问题 2）。

## 3. 分阶段里程碑

### M0 前置：P-256 接入与测试向量

- **范围**：只做 iOS 依赖的那一部分 P7，再加跨语言测试向量。
- **改动**
  - `shared/peerTrust.mjs`：信任记录接受 `alg: 'p256'`；记录增加设备类别字段（`desktop` / `ios` / `browser` / `tv`），权限上限按类别算，浏览器仍然最高“仅接收副屏”。
  - 入网接口和 `deviceKeyEnroll`：proof 带 `alg`，服务端按算法验签。
  - `server/modules/deviceCa.mjs`：证书主体支持 P-256 公钥（CA 自身仍是 Ed25519）。
  - 新增 `tests/fixtures/e2e-vectors.json` 和生成脚本：固定输入下的转录字节、签名验证、K、绑定 HMAC、隧道记录。
- **验收**
  - 用一把 P-256 软件密钥模拟的主控能入网、拿到证书，并与 Mac / Windows 被控端完成 D7 握手，界面显示“已验证身份”。
  - 浏览器类设备即使用 P-256，也拿不到“完全控制”。
  - 现有 Ed25519 设备的行为不变，现有测试全部通过。

### M1 真机跑通：看画面 + 触控板模式 + 键盘

- **范围**：iPhone 真机通过局域网和云端连上 Mac 和 Windows 被控端，看到形状匹配的画面，用触控板模式操作，用软键盘和硬件键盘打字。
- **新增**
  - `ios/`：`npx cap add ios` 生成的工程，加入 `PolarisCore` 插件。
  - `PolarisCore`：SE 设备密钥、入网 proof、D7 L1 握手、L2 绑定、隧道密钥派生、K 的生命周期。
  - `src/platform/iosNative.ts`：iOS 版的 `easyRemoteNative`，只实现主控子集，其余返回不支持；`isElectron` 为 false，另加 `isIosApp`。
  - `src/session/mapTouchGesture.ts`：从 `LiveVideoViewport.tsx` 抽出的纯函数手势表。M1 只接触控板模式需要的手势：轻点、拖动移光标、双指轻点右键、长按拖拽、双指滚动。附单元测试。
  - 移动端会话页的最小外壳：全屏画面、一个可收起的浮钮（断开、切键盘、切模式）。
- **修改**
  - `webrtcSession.ts`：`bindingHooks` 接到插件。
  - `AppContext.tsx`：iOS 上不走 IPC hub，只用云端和局域网 hub。
  - `nativeMediaDecoder.ts`：启动时探测 HEVC，不行就协商 H.264。
- **键盘**：隐藏 textarea 唤起系统键盘，`compositionend` 发文字（覆盖中文输入法），退格和回车单独映射；硬件键盘先走 WebView 的 keydown。
- **验收**
  1. iPhone 真机（至少一台 ProMotion 机型、一台非 ProMotion 机型）在同一 Wi-Fi 下连上 Mac 和 Windows 被控端，也能经云端 hub 和 TURN-TLS 连上。
  2. 被控端创建与手机同形状的虚拟显示器；转屏后 2 秒内重新排版。
  3. 身份徽标显示“已验证”；篡改 SDP 指纹的测试 hub 会被拒绝连接。
  4. 局域网下画面稳定 60 帧，触控板模式下从手指移动到画面上的光标移动，端到端延迟中位数不超过 80 ms（用高速摄像机测，记录基线）。
  5. 触控板模式下能点击、拖拽、右键、滚动；能用系统键盘输入英文和中文拼音；蓝牙键盘能打字。
  6. 私钥不可导出：Keychain 中只有 SE 句柄；卸载重装后需要重新入网。

### M2 交互完整

- **范围**：`mobile.md` 第 3–6 节、第 9 节的剪贴板部分。
- **内容**
  - 完整手势表（三指、四指手势映射到 Mac 的空间切换、调度中心，以及 Windows 的 Win+Tab、Win+Ctrl+方向键），直接点模式，iPad 默认直接点。
  - 跟踪速度、滚动速度、自然滚动三项设置。
  - Mac 键行和 Windows 键行（按被控端系统切换），修饰键单击锁定一次、双击常驻，双字符键长按滑选。
  - 被系统占用的快捷键映射表；`PolarisCore` 覆盖 `pressesBegan`，硬件键盘改为按 HID 键码上报。
  - 自动弹出键盘：被控端新增焦点查询（CDP 读 `document.activeElement`，整机用 AX 焦点元素，native addon 新增接口）。
  - 移动控制条四种位置，iPhone 横屏避开灵动岛；“更大文字 / 更多空间”两档；窗口填满。
  - 打开的应用叠成一摞，以及“全部应用”（被控端新增应用列表 RPC；窗口缩略图放到 M3）。
  - 剪贴板双向同步，带隐私标记的内容不同步。
  - 离开 App 后：被控端保留会话和虚拟显示器（默认 15 秒，有 AI 任务时不移除），手机回前台后自动重连、重新握手。
  - 接力：“在这里用”把会话从别的设备接过来。
- **验收**
  - `mobile.md` §4 的手势表逐项有自动化测试（`mapTouchGesture`）和真机手测记录。
  - iPad 外接妙控键盘时，⌘C、⌘V、⌘Tab 的替代映射全部生效。
  - 被控端输入框获得焦点后 300 ms 内弹出键盘。
  - 切到后台 10 秒再回来，无需手动操作即可恢复画面。

### M3 画质、AI 场景与内测分发

- **内容**
  - 滚动和拖拽时降清晰度、停下后补清晰帧（被控端编码器配合）；文字锐化三档；系统开启低数据模式时自动选省流量。
  - Wi-Fi 切蜂窝：ICE restart 时证书指纹不变，绑定的 seq 继续递增，沿用 D7 已有规则。
  - 听写：`PolarisCore` 封装 `SFSpeechRecognizer`，优先设备端识别；结果卡片，“输入并回车”与插件中心共用同一条注入路径。快捷文本片段。
  - AI 任务横幅：暂停、继续、停止、看它的屏幕。
  - 从照片或文件拖到画面上，被控端在松手位置粘贴，并存到“下载 / 来自 iPhone”。
  - 应用窗口实时缩略图。
  - TestFlight 外部测试。
  - 采集帧率、端到端延迟、耗电和发热数据，为第二版决策提供依据。
- **验收**
  - 4G/5G 下可用；从 Wi-Fi 切到蜂窝后 3 秒内恢复画面。
  - 听写支持中文和英文，不联网时设备端识别仍可用。
  - TestFlight 构建通过 App Store 审核；隐私清单（`PrivacyInfo.xcprivacy`）齐全。
  - 产出一份 M3 数据报告，供第二版决策使用。

### M4 原生能力（第二版起点）

- **内容**：`mobile.md` §10。
  - Face ID 解锁被控端开机密码，按 Y3 的拆分：被控端存加密后的密码，手机存钥匙，钥匙放在 Face ID 后面，不同步。
  - 用 App Intents 做小组件、控制中心按钮、Siri 和快捷指令，一键连接某台电脑。
  - AI 任务的实时活动和小组件。需要推送通道：hub 只发“有事件”的空通知，内容端到端加密，或者只在 App 在前台时更新。
  - Apple Pencil 压感和倾斜、iPad 鼠标、外接显示器、游戏手柄。
  - 可选：App Attest 证明“这是正版 Polaris App”，配对时作为设备类别的佐证。
- **决策点**：根据 M3 的数据，决定是否把视频、输入整体迁到原生 SwiftUI。Pencil、外接显示器、120 帧都会推动这个决定。
- **验收**：每项单独定义，在 M3 结束时补充。

## 4. 与 Yosei 逐项对照

| 项目 | Yosei（公开资料） | Polaris 做法 | 结论 |
|---|---|---|---|
| 平台 | Mac（Apple 芯片，macOS 26+）控制 iPhone/iPad（iOS 26+），两端原生 | 被控端 Mac **和 Windows**；iOS 第一版用 Capacitor 壳 | 改 |
| 账号与服务器 | 不需要账号和服务器 | 有云端 hub 与账号，也支持局域网免账号（D1b） | 改：保留两种模式 |
| 连接方式 | USB-C、同一 Wi-Fi、内置 Tailscale、个人热点、按地址添加 | 局域网直连、公网打洞、TURN（含 TLS）、WS 隧道（D3）；Tailscale 由被控端组网提供 | 照做路径优先级；USB-C 有线不做（M4 后再评估） |
| 配对 | 6 位码 CPace；同 Apple 账号经 iCloud 钥匙串共享公钥，免配对 | 同账号走设备 CA 入网与批准（跨平台，Windows 也能用）；无账号时 P7 的“显示码 + 电脑确认”，识别码首连用 PAKE | 改：用账号体系代替 iCloud 钥匙串。iCloud 只能覆盖 Mac 被控端，列为可选 |
| 会话加密 | Noise XX + X25519，每次连接新密钥；AES-GCM 带重放窗口 | D7：设备密钥签名握手 + X25519 + HKDF，DTLS 指纹绑定，WS 隧道 AES-256-GCM 严格计数 | 照做目标，协议用我们自己的 |
| 私钥存放 | 每台设备的钥匙串，只同步公钥；未提到 Secure Enclave | Secure Enclave P-256，不可导出、不同步 | 照做并加强 |
| Face ID 解锁 Mac | 手机存钥匙放在生物识别后面、不同步；Mac 存加密后的密码 | 同样的拆分（Y3） | 照做（M4） |
| 形状匹配的虚拟显示器 | 有，iPhone 横竖屏、iPad、折叠屏 | `computeMobileControllerDisplaySpec` + 被控端虚拟显示器 | 照做（M1） |
| 帧率与画质档 | ProMotion 最高 120 帧；自动 / 清晰文字 / 省流量 | 第一版 60 帧，三档画质照做 | 改：120 帧等第二版 |
| 外接显示器 | 有（iOS 27） | 第二版 | 后做 |
| 触控模式与手势 | 直接点和触控板，手机默认触控板、平板默认直接点；三指、四指手势 | 同 `mobile.md` §4；补充 Windows 映射 | 照做，加 Windows |
| 键盘 | Mac 键行、应用专属键、自定义快捷键、硬件键盘 | 同；被控端是 Windows 时换成 Windows 键行 | 照做，加 Windows |
| 鼠标与 Pencil | 妙控鼠标；Pencil 笔模式、鼠标模式、数位板模式 | 第二版 | 后做 |
| 听写 | 说完确认再插入，可选带不带回车 | 同；另支持长按改用被控端的系统听写 | 照做 |
| AI 代理 | Claude Code 等代理在单独的 Mac 屏幕上工作，最多 8 个，可暂停 | 插件中心“后台独立操控”；移动端只做状态横幅和查看 | 照做横幅；代理能力在插件中心规划 |
| 剪贴板 | 双向，排除密码管理器内容 | 同；手机到电脑默认点“粘贴”时才发送 | 照做，默认更保守 |
| 文件 | 只支持手机到 Mac，存到下载里的“来自 iPhone/iPad” | 同 | 照做 |
| 小组件、Siri、快捷指令 | 有，含代理小组件 | 第二版（App Intents） | 后做 |
| 后台 | 离开后短暂保留，代理在跑时不断开 | 被控端保留会话和虚拟显示器，手机回前台快速重连 | 照做 |
| 合盖不睡 / 网络唤醒 | 有 | 已有 WoL（D6）和电源策略（`electron/powerPolicy.cjs`） | 已有，移动端加入口 |
| 分析与隐私 | App 内无分析；画面、声音、输入不经服务器 | 媒体走 P2P 或经 D7 加密的中继，中继读不到内容 | 照做 |
| 分发与定价 | Mac 免费；iOS 买断或年订阅，含两周试用；TestFlight 免费 | 先 TestFlight（第 5 节问题 3），定价另议 | 不在本规划范围 |

## 5. 风险与待拍板问题

### 风险

1. **WebCodecs 在 WKWebView 里的表现。** HEVC 是否可用、`optimizeForLatency` 是否生效、长时间解码会不会发热，都要真机验证。兜底是 H.264。M1 第一周先做这个探测。
2. **60 帧上限和触控手感不如 Yosei。** 第一版接受这个差距，靠手机端叠加光标弥补触控板模式的手感；真正解决要等第二版原生。
3. **两份加密实现可能不一致。** 靠测试向量锁死，Node 和 Swift 两边的 CI 都要跑。
4. **App Store 审核。** 远控类 App 通常能过审，但要写清楚隐私清单、本地网络权限说明，以及“不在设备上执行下载的代码”。
5. **P7 进度。** M0 要先改信任库、入网接口和设备 CA，这块和 P7 的规划会话有交集，要协调，避免两边同时改 `peerTrust.mjs`。

### 待拍板问题

1. **第一版的技术路线**
   - A（推荐）：Capacitor 壳 + `PolarisCore` 原生核心插件，M3 后根据数据决定第二版是否整体迁原生。
   - B：直接上原生 SwiftUI，体验上限最高，但真机首帧要晚很多，协议要维护两份。
2. **P-256 的前置依赖怎么处理**
   - A（推荐）：从 P7 里先切出“信任库、入网接口、设备 CA 接受 P-256，并按设备类别限制权限”这一块作为 M0，iOS 和 P7 的浏览器、TV 共用。
   - B：iOS 先用 Keychain 里的软件 Ed25519 密钥绕过，等 P7 完成后再迁移到 Secure Enclave。不推荐：要做密钥迁移，而且早期安装的设备私钥可以被导出。
3. **分发方式**（`mobile.md` 待定 1）
   - A（推荐）：M1–M2 用开发签名和内部 TestFlight，M3 开放外部 TestFlight，第二版再上架 App Store。
   - B：第一版就上架。
4. **触控板模式下光标由谁来画**（`mobile.md` 待定 2）
   - A（推荐）：手机端叠加本地光标，立即响应手指，被控端只接收位置；画面里的系统光标在这块虚拟屏上隐藏。需要坐标同步：被控端回报光标的形状和实际位置，用来纠偏。
   - B：被控端画，实现简单，但手感完全受网络延迟影响。
5. **最低系统版本**
   - A（推荐）：iOS / iPadOS 17 起。WebCodecs 和 WKWebView 的 WebRTC 在这个版本已经稳定，覆盖面也大。
   - B：跟 Yosei 一样 iOS 26 起，可以直接用最新的系统能力，但会少很多用户。

## 6. 架构图清单

供主会话画图使用，分三块：iOS 设备、网络中介、被控端。

### 组件

**iOS 设备（Polaris App）**

| 编号 | 组件 | 所在层 | 说明 |
|---|---|---|---|
| I1 | 设备列表 / 连接页 | WKWebView（React） | 复用现有界面，按移动端重新布局 |
| I2 | `SignalingClient` | WKWebView | 连云端 hub 或被控端局域网 hub |
| I3 | `WebRTCSessionManager` + `PeerTransportPool` | WKWebView | ICE、DataChannel、`bindingHooks` |
| I4 | `NativeMediaTransport` / `NativeMediaDecoder` | WKWebView | 分包重组，WebCodecs 硬件解码 |
| I5 | `WebGLVideoRenderer` + 本地光标层 | WKWebView | 上屏，60 Hz |
| I6 | `mapTouchGesture` + `InputTransformer` | WKWebView | 触摸转成输入事件 |
| I7 | 移动控制条、Mac/Windows 键行、听写卡片 | WKWebView | 新做的移动端界面 |
| I8 | `tunnelCryptoWeb` | WKWebView | WS 隧道记录层解密 |
| I9 | `iosNative.ts`（iOS 版 `easyRemoteNative`） | WKWebView ↔ 桥 | 只含主控能力 |
| N1 | Capacitor 桥 | 边界 | JSON 消息，不传视频帧 |
| N2 | `PolarisCore.DeviceKey` | 原生 | Secure Enclave P-256，入网 proof、握手签名 |
| N3 | `PolarisCore.E2E` | 原生 | 转录构造、X25519、K、绑定 HMAC、隧道密钥派生 |
| N4 | `PolarisCore.Keychain` | 原生 | SE 句柄、设备证书、记住的主机公钥 |
| N5 | `PolarisCore.HardwareInput` | 原生 | `pressesBegan`，HID 键码（M2） |
| N6 | `PolarisCore.Speech` / 剪贴板 / 生命周期 | 原生 | M2–M3 |
| N7 | Secure Enclave | 硬件 | 私钥不出芯片 |

**网络中介**

| 编号 | 组件 | 说明 |
|---|---|---|
| C1 | 云端 hub | 信令转发、账号、设备入网和设备 CA、`peer:resolve` |
| C2 | TURN（UDP / TCP / TLS） | 中继，经 DTLS 加密，读不到内容 |
| C3 | WS 隧道 `/api/v1/tunnel-ws` | 高速中转，D7 L3 加密 |
| C4 | 被控端局域网 hub | 同一局域网时直接发信令 |

**被控端（Mac / Windows，Electron）**

| 编号 | 组件 | 说明 |
|---|---|---|
| H1 | 主进程 `e2eSessions` + `peerTrust` | 验签、回签、K、信任记录（P-256 + 设备类别） |
| H2 | `hostAgent` | 会话、RPC、焦点查询、应用列表 |
| H3 | native addon | 虚拟显示器、采集、编码、输入注入、AX 焦点 |
| H4 | 渲染进程 WebRTC | 发送媒体，接收输入 |

### 数据流（按时间顺序编号）

1. **入网**：N2 生成 SE 密钥 → I9 → C1 `deviceKeyEnroll`（proof 带 `alg: 'p256'`）→ 同账号设备批准 → 设备证书存入 N4。
2. **发现**：I2 → C1 列表或 `peer:resolve`；同一局域网时 I2 → C4。
3. **L1 握手**：I3 请求 → N3 构造转录，N2 在 N7 里签名 → `peerAuth.e2e` 经 C1 / C4 → H1 验签、回签 `hostAuth` → N3 校验主机公钥、算出 K，导出核验码 → I7 显示“已验证”。
4. **显示规格**：I1 用 `computeMobileControllerDisplaySpec` 算尺寸 → 会话请求 → H3 创建同形状的虚拟显示器；转屏时重新排版。
5. **L2 绑定**：I3 每个 offer / answer → N3 计算 HMAC → 经 C1 交换 → 对端校验指纹集合后才 `setRemoteDescription`。
6. **媒体**：H3 编码 → H4 → DataChannel（直连或经 C2，DTLS）→ I4 解码 → I5 上屏；回退时 H1 封装 → C3 → I8 解密 → I4。
7. **输入**：触摸 → I6 → DataChannel（鼠标走不可靠通道）→ H4 → H3 注入；硬件键盘 N5 → I6。
8. **焦点与键盘**：H2 推送焦点变化 → I7 自动弹出键盘（M2）。
9. **剪贴板与听写**：N6 ↔ I7 ↔ DataChannel ↔ H2（M2–M3）。
10. **后台与恢复**：App 进入后台 → N6 通知 → I3 断开，H2 保留会话和虚拟显示器 → 回到前台后重新执行第 3、5、6 步。

图上建议用颜色区分三条信任边界：**N7 / N2 / N3（持有密钥）**、**WKWebView（只拿派生密钥）**、**C1–C4（只转发，读不到内容）**。
