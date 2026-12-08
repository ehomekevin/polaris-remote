# Windows 版本：现状盘点与方案

状态：盘点完成；本分支已修掉不涉及架构选择的问题，能打出 Windows 便携版，并在 Windows 测试机 上做完了第一轮双向端到端测试（见「Windows 测试机 端到端测试」）。Q1–Q4 已拍板（见「已拍板的决定」）。
Windows 测试机：192.0.2.10（Windows 11 26200，x64，中文系统，装了 Clash TUN）。文中的局域网地址是 RFC 5737 文档专用地址，与实机地址无关。

## 一句话结论

Windows 端**能跑起来**：打包后的便携版能在 Windows 测试机 上启动，局域网 Hub 能监听，设备身份也能生成。

被控端现在走 Electron `desktopCapturer` + WebRTC 传画面，靠 PowerShell 辅助进程注入键鼠。这条路能出画面、能操作，但有四个缺口：没有声音，控制不了 UAC 和登录界面，没有虚拟显示器，终端没有 PTY。

仓库里的 Windows 原生媒体引擎（DXGI + Media Foundation）只是**半成品**：它能抓到帧，但从来没把帧送进编码器，所以一帧也不会输出。前端也只对 macOS 被控端启用原生引擎，所以这个引擎目前没有被接入。

## 现状架构（Windows 被控端）

```mermaid
flowchart LR
  subgraph Win["Windows 被控端（Electron）"]
    R["渲染进程<br/>WebRTC 发送端"] -->|getUserMedia<br/>chromeMediaSource=desktop| DC["Electron desktopCapturer<br/>（Chromium 内部 DXGI/WGC）"]
    R -->|INJECT_INPUT IPC| HA["HostAgent 主进程"]
    HA -->|NDJSON stdin/stdout| PS["EasyRemoteWinHelper.ps1<br/>SendInput / DPAPI"]
    HA -.->|"未接入（前端只对 macOS 用原生引擎）"| ENG["easyremote-win-engine.exe<br/>DXGI + MF：半成品，零输出"]
    HA -.->|"源码在、从未编译"| INP["easyremote-win-input.exe"]
    HA --> HUB["LocalLanHost :9446/9447"]
  end
  C["主控端（任意平台）"] <-->|"WebRTC 媒体 + DataChannel 输入"| R
  C <-->|信令| HUB
```

macOS 被控端的对照：画面和系统声音走 ScreenCaptureKit + VideoToolbox 原生引擎，经 WS 隧道发出，再按 E2E 加密；输入走进程内 N-API 插件；虚拟显示器由 N-API 插件创建。

## 功能矩阵

图例：✅ 可用　⚠️ 能用但有明显缺陷　❌ 没有　🔍 代码齐全但没在 Windows 真机验证过

| 功能 | macOS | Windows 主控 | Windows 被控 | 说明 |
|---|---|---|---|---|
| 远控画面 | ✅ 原生 4K（SCK+VT）或 WebRTC | ✅ Windows 测试机 实测：Mac 原生 HEVC 4K + WebGL2，P2P UDP | ⚠️ Windows 测试机 实测 WebRTC 3840×2160、22–60 fps | Windows 原生引擎是半成品，未接入 |
| 系统声音回传 | ✅ 原生引擎 loopback | ✅ 能收 Mac 的 48kHz 音频 | ✅ WebRTC 路径 WASAPI loopback（Windows 测试机 实测） | 原生引擎补上之前，Windows 只有这一路声音 |
| 键鼠注入 | ✅ N-API 插件 | — | ⚠️ PowerShell 辅助进程（本分支修了 4 个 bug；Windows 测试机 锁屏下鼠标定位、按键唤醒已验证） | 受 UIPI 限制：控制不了管理员窗口、UAC 安全桌面、锁屏和登录界面 |
| 主控端系统快捷键 | ✅ | ⚠️ Win 键、Alt+Tab 会被本机截走 | — | 没有低级键盘钩子 |
| 虚拟显示器 / 移动端形状匹配 | ✅ | — | ❌ | 需要 IddCx 驱动 |
| 无线副屏 | ✅ | — | ❌ | 依赖虚拟显示器；`ct_second_screen` 只对 macOS 为真 |
| 隐私幕布 | ✅ | — | ✅ Windows 测试机 实测 | 幕布打开后主控端仍看到真实桌面，说明已被排除出采集 |
| 文件传输 | ✅ | ✅ Windows 测试机 实测面板（直连会话） | ✅ Windows 测试机 实测 RPC | 列目录、新建、读写中文文件名、改名、分块传输带 sha256、删除都通过 |
| 终端 | ✅ Rust PTY 守护 | ✅（远端终端是对方的） | ⚠️ Windows 测试机 实测 PowerShell 管道能执行命令，没有 PTY | Rust 守护只支持 Unix Socket；没有 ConPTY，vim、交互程序、Ctrl-C 都不正常 |
| 远程 Chrome | ✅ | 🔍 | ✅ 启动、画面推流、点击输入、换页（Windows 测试机 实测） | 修复前所有平台换页后画面都会卡住，见第 13 条 |
| 插件：CDP、SSH、VNC、ADB | ✅ | 🔍 | ✅ 远程列出、健康检查、发现目标（Windows 测试机 实测） | 驱动是纯 Node；Windows 测试机 没装 adb，ADB 插件如实报缺 |
| 插件：原生单窗口模式 | ✅ | — | ❌ | 驱动里写死只支持 `darwin` |
| NAS 扫描与唤醒 | ✅ | 🔍 | ✅ 扫描、识别群晖、列共享、查找管理页（Windows 测试机 实测） | 开着 TUN 代理的被控端已过滤假主机 |
| NAS 挂载 | ✅ mount_smbfs | 🔍 | 🔍 `New-SmbMapping` | `ct_nas_files` 对 Windows 为真 |
| 端口映射与端口扫描 | ✅ | 🔍 | ✅ Windows 测试机 实测 | 端口扫描原来要 15.8 秒，超过 RPC 15 秒超时，本分支修到 1.9 秒；映射到 445 正常，自身端口有自环保护 |
| E2E 签名握手与隧道加密 | ✅ | ✅ Windows 测试机 实测 | ✅ Windows 测试机 实测 | 纯 JS；设备私钥用 DPAPI 保护（本分支修了误重建身份的问题） |
| 零 UDP 检测 | ✅ | ✅ 已在 Windows 测试机 验证 | ✅ 已在 Windows 测试机 验证 | 中文版 `route print` 能正确识别 Clash Fake-IP TUN |
| CLI | ✅ | 🔍 命名管道 | ✅ 本机子命令经命名管道可用（Windows 测试机 实测） | 没有打进安装包（macOS 也没有）；`device list` 在所有平台都返回 404 |
| 打包 | ✅ .app + DMG，签名并公证 | ✅ NSIS 安装器（W3），便携 zip 仅内部测试 | 同左 | 现在用自签名证书，SmartScreen 仍会拦，见第 14 条 |
| 自动更新 | ✅ DMG 原子替换 | ✅ 下载已签名清单里的安装包并静默安装（W3） | 同左 | 便携版只检查、下载后在资源管理器里定位，不自动替换 |
| 无人值守 / 开机自启 | ✅ LaunchDaemon | — | ❌ | 没有 Windows 服务 |
| 防火墙入站 | 不需要 | — | ✅ 安装器按程序添加规则（W3） | 只开专用和域网络；便携版仍会弹防火墙窗口 |

## 本分支已修复并验证

1. **PowerShell 输入辅助进程**（`native/windows/EasyRemoteWinHelper.ps1`），每一条都在 Windows 测试机 上复现过，修后通过：
   - 单显示器时 `Get-Displays` 返回的数组被 PowerShell 拆成了单个哈希表，导致显示器边界为 null。结果是**所有鼠标坐标都落到 (0,0)**，`ping` 返回的 `displays` 也不是数组。
   - `[ushort]` 在 Windows 自带的 PowerShell 5.1 里不存在，导致**所有按键事件都失败**。
   - 往下滚时出现负数，转 `[uint32]` 会抛异常，所以**往下滚轮必定失败**；另外原来把像素量乘了 120，放大了 100 倍，水平滚动的方向也是反的。
   - 修饰键：主控端会把修饰键本身作为 `key_event` 发出（例如 `MetaLeft`），脚本直接注入了这个键，同时忽略 `modifiers` 字段，所以 Mac 主控按 Cmd+C 到了 Windows 变成 Win+C。现在修饰键的实际按下状态以每个事件带的 `modifiers` 为准，和 macOS 辅助进程的语义一致；进程退出时会松开所有修饰键。
   - 显示器枚举缓存 2 秒，不再每个鼠标事件都重新枚举一遍。
2. **DPAPI 解密**（`shared/configStore.mjs`）：解密每次都同步起一个 PowerShell，实测约 350ms，超时设的是 2.5s。冷启动慢或杀毒软件扫描时一旦超时，`loadOrCreateDeviceIdentity` 会**悄悄重新生成并覆盖设备私钥**，所有信任关系随之失效。现在改为：结果在进程内缓存，超时放宽到 8s，失败后再以 15s 超时重试一次。
3. **自动更新**（`electron/updater.cjs`）：在 Windows 上原本会把 macOS 的 DMG 下载下来再"打开"它。W0 先改为只检查；W3 起改为下载并运行清单里的 Windows 安装包，见第 14 条。
4. **单实例**（`electron/main.cjs`）：Windows 上第二次启动不再和第一个实例抢 9446 端口，而是把已有窗口调到前台；同时设置 AppUserModelID。
5. **打包**：新增 `npm run pack:win`（`scripts/pack-win-app.mjs`）。在 macOS 上就能组装 Electron win32-x64 运行时，加上应用和 PowerShell 辅助脚本，产出 `dist-app/Polaris-<版本>-Windows-x64.zip`。我在 Windows 测试机 上解压启动过：9446/9447 正常监听，`/health` 正常返回，渲染进程已通过 IPC 接入本机 Hub。
6. **默认云端信令从来没进过发布包**（`src/data/mockData.ts`、`src/context/AppContext.tsx`）：渲染进程用 `(import.meta as any)?.env?.VITE_DEFAULT_SIGNALING_URL` 读构建期变量，Vite 只认 `import.meta.env.X` 这种字面写法，带可选链的写法不会被替换，生产包里拿到的永远是空值。结果是**所有平台的发布包（包括现在 /Applications 里的 macOS 版）首次启动都连 `ws://localhost:9446`**，得用户手动改成云端。现在改为直接写 `import.meta.env`。已有用户保存过的信令地址不受影响。
7. **`pack-win-app.mjs --skip-build`** 现在会检查 `dist/` 里是否带有发版用的默认信令地址；跑过普通 `npm run build`（不带发版环境）之后，会拒绝打包而不是悄悄打出一个只认 localhost 的包。
8. **Windows 端口扫描**（`runtime/subsystems/portScanner.mjs`）：`tasklist /FO CSV` 在 Windows 测试机 上要 5–6 秒，超过它自己的 5 秒超时，于是退回到"每个 PID 起一次 PowerShell"，整次扫描 15.8 秒，超过 RPC 的 15 秒超时，主控端只看到"超时"。现在改为一次 `Get-Process`（约 0.6 秒），`tasklist` 只作后备，去掉逐 PID 的循环。Windows 测试机 实测 1.9 秒。
9. **伙伴协助、直连地址会话打不开工具面板**（所有平台，`src/context/AppContext.tsx` 与 `src/components/tools/*`）：文件传输、终端、Chrome、端口映射、NAS 面板，以及端口扫描、NAS 请求、CDP 隧道、端口规则，都按 `devices` 列表找设备。而 `devices` 只收录同账号、同工作区、互信设备，或主信令本身就在局域网的情况，所以用直连地址或伙伴验证码连上的陌生设备找不到，点了没反应。按产品决定放开：会话开始时记下对端设备，新增 `findDevice(id)`，先查 `devices`，查不到且该设备会话仍开着时用记下的对端。设备列表的展示不变，被控端仍逐个 RPC 做授权。Windows 测试机 → Mac 直连会话实测：文件传输两侧真实目录、终端（Mac 的 Rust PTY）、端口扫描（31 项）都能打开。
10. **远程启动的程序切到前台**（`electron/hostAgent.cjs` 的 `launchApp`，输入助手的 `list_app_windows` / `activate_window`）：做法见下文「前台锁」一条。Windows 测试机 解锁后实测：远程启动记事本，返回 `activated:true`，前台窗口就是新开的记事本。
11. **文字输入（`text_input`）的两个问题**（`native/windows/EasyRemoteWinHelper.ps1`）：
    - **中文乱码**：Windows PowerShell 5.1 按 OEM 代码页（中文系统为 936）解码 stdin、编码 stdout，而 Node 写入的是 UTF-8，结果 `前台锁` 被敲成 `鍓嶅彴閿`。DPAPI 往返中的非 ASCII 文本也受影响。现在改用显式 UTF-8 的 `StreamReader` 读 stdin，并把输出编码设为 UTF-8。
    - **丢字、串字**：`KEYEVENTF_UNICODE` 以 `VK_PACKET` 送达，字符取自目标线程里只保存最后一个 packet 的状态。目标程序来不及取消息时，排队中的 packet 会变成后一个字符，或者直接丢失（`abc test 123` → `abc 22222223`）。Win11 记事本在词边界（空格、标点）处做拼写检查和自动更正，这时最忙，所以丢字几乎都出现在空格之后。现在改为逐字符发送：字符之间隔 10ms，空白和标点之后隔 120ms。`text_input` 只承载输入法上屏、触屏键盘文字和锁屏密码，都是短文本，延迟可以接受。
    - Windows 测试机 实测：把 `abc test 123 Polaris 前台锁, 读回。 émoji😀 end. Hello, world!` 敲进自建的测试文件，Ctrl+S 保存后从磁盘按字节比对，7/7 完全一致（修改前 0/5）。

12. **W1 补完**（2026-12-06）：
    - **`key_tap` 无人处理**（所有平台，`electron/hostAgent.cjs`）：主控的「输入锁屏密码」先发 `key_tap Space` 唤醒、输完再发 `key_tap Enter`，但没有任何输入后端认识 `key_tap`，两下都被丢掉，密码从来不会提交。现在 `sendHelperCommand` 把它展开成一对 `key_event`。Windows 测试机 实测：`line1`、`key_tap Enter`、`line2` 读回 5/5 为 `line1\r\nline2`。在 Windows 锁屏界面上仍然无效，那里需要 W4 的系统服务。
    - **显示模式**（输入助手 `list_display_modes` / `set_display_mode`）：`EnumDisplaySettings` 列出每种分辨率的最高刷新率，下限与 macOS 一样是 1024×600，并标出当前模式，方便会话结束时恢复；切换用 `ChangeDisplaySettingsEx` 动态切换，不写注册表。
    - **快捷键提示**（`src/utils/platformKeys.ts`）：命令面板、缩放、粘贴本来就接受 Ctrl，只是提示写死成 ⌘。现在 macOS 显示 ⌘ ⌃ ⌥ ⇧，其他平台显示 Ctrl、Alt、Shift、Win。Windows 测试机 标题栏已显示 Ctrl K。
    - **系统声音**（`src/services/webrtcSession.ts`）：Windows 上采集桌面时同时要回环音频，驱动不给就只要画面。会话 offer 路径原来有一段写死 `audio:false` 的重复采集，改为复用同一函数；切换显示器和暂停后恢复只换视频轨道，沿用正在发送的音频轨道；只有视频轨道结束才关闭会话，拔掉耳机不会断线。

    - **NAS 扫描的假主机**（所有平台，`runtime/subsystems/lanScanner.mjs`）：Windows 测试机 开着 Clash TUN，代理替整个网段的地址应答 TCP 握手，扫描 2 秒就报出 224 台"设备"，每台都开着 22/80/139/443/445/548，真正的群晖被淹没在里面。同网段真正完成握手的主机一定在 ARP 表里，所以 ARP 表可读时只保留其中的主机，被丢掉的数量作为 `progress.unverified` 返回，NAS 面板会提示"已忽略 N 个由代理代答的地址"；读不到 ARP 表时不过滤。Windows 测试机 实测：20 台真实设备、过滤 203–211 个假地址，识别出测试 NAS（群晖，192.0.2.20）。经 Mac → Windows 测试机 远控会话：扫描 6 秒，`nas:list_shares` 列出共享，`nas:find_admin` 31 秒扫完 65535 个端口，首位候选是 DSM 登录页。测试时临时打开的「允许远程访问局域网」已关回。

13. **W1 补测**（2026-12-06）：
    - **远程 Chrome 换页后画面卡住**（所有平台，`ChromeWorkspace.tsx`、`hostRpcHandler.ts`、`runtime/hostServer.mjs`）：被控端把 Chromium 的截屏确认扣在手里，等主控确认收到才放下一帧。主控确认时发的是 `chrome:frame_ack`，被控端只认协议里的 `chrome:ack_frame`，确认全被拒，两帧后窗口塞满，只剩 3.5 秒一次的超时清理偶尔放出一帧。现在主控发协议名（已发布的被控端都认），被控端同时接受旧名，无界面被控端补上了原本缺失的确认处理。Windows 测试机 实测：首页、换到 example.com、再换到 GitHub 都实时刷新，确认往返 22ms，窗口升到 3，丢帧 0。
    - **插件调用超时**（所有平台，`plugins/*/driver.mjs`）：四个 Node 驱动在处理请求时一旦抛错，只写 stderr 不回复，宿主只能等 10–15 秒超时。Windows 测试机 上 OpenSSH 把 `~/.ssh/config` 设成只有 Administrators 和 SYSTEM 可读，非提权的 Polaris 读取报 EPERM，SSH 插件的所有调用都超时。现在驱动对抛错的请求也回错误，SSH 驱动跳过读不了的配置。Windows 测试机 实测：SSH 插件健康检查从 10 秒超时变为 228ms 返回。
    - **CLI**：在 Windows 测试机 上用自带 Node 从打包目录运行，`version`、`status`、`echo`、`config get`、`proxy detect`、`plugin list`、`lterm list` 都正常，和服务之间的命名管道通。`proxy detect` 在 Windows 上只读环境变量，不读系统代理设置。

14. **W3 安装、签名、更新**（2026-12-06）：
    - **更新清单**（`shared/updateManifest.cjs`）：在原清单旁加可选的 `platforms`（目前只有 `win32-x64` → `{kind:'nsis', downloadUrl, sha256}`）和单独的 `platformsSignature`。第二个签名绑定 `latestVersion` 和 `publishedAt`，不能把旧版本的安装包挪到新清单里。原签名的字节不变，老客户端会忽略新字段；两个字段只要出现一个，就必须一起验过。
    - **Windows 更新流程**（`electron/updater.cjs`）：下载清单里的 `Polaris-<版本>-Setup-x64.exe`，核对 SHA-256（信任根是签名清单，不以 Authenticode 为准），用 `cmd /c start` 经 ShellExecute 运行 `Setup.exe /S --force-run`，这样才会弹 UAC（直接 CreateProcess 会报 740）。应用不自己退出，由安装器关掉它，用户在 UAC 里点了"否"时应用照常运行。便携版（旁边没有 `Uninstall Polaris.exe`）不替换，只在资源管理器里定位下载好的安装包。
    - **安装器**（`electron-builder.win.yml`、`build/installer.nsh`、`scripts/build-win-installer.mjs`）：先用 `pack-win-app.mjs` 组装目录，`rcedit` 写入图标和版本信息，签名 `Polaris.exe`，再交给 electron-builder 的 `--prepackaged` 打 NSIS，所以安装版和便携版是同一套文件。按机器安装到 `C:\Program Files\Polaris`，只弹一次 UAC。安装时按程序路径添加 TCP、UDP 两条入站规则，只开专用和域网络：局域网 Hub 端口会从 9446 退到 9448–9452，WebRTC 用临时端口，按端口开会漏。卸载时删规则和 `~\.easyremote\updates`，保留设备身份和配置。给 W4 的服务注册留了空宏。
    - **签名**（`scripts/win-sign.cjs`）：PowerShell `Set-AuthenticodeSignature`，SHA-256，带 DigiCert 时间戳。证书路径和密码从环境变量读，密码不出现在命令行上。
    - **Windows 测试机 实测**：在 Windows 测试机 上构建，安装包 89.1 MB。导入测试证书前，签名状态为 UnknownError（根证书不受信任），导入后 `Polaris.exe` 和安装包都是 Valid。exe 显示北极星图标，版本 1.0.9，公司为 Polaris。安装包清单声明 `requireAdministrator`。静默安装和覆盖安装都成功：防火墙规则只有一份，桌面和开始菜单都有快捷方式，"应用和功能"里的发布者为 Polaris。安装版在交互桌面启动后，Mac 直接访问 `192.0.2.10:9446/health` 成功，没有防火墙弹窗。在你的桌面会话里用应用内更新的同一条命令（`cmd /c start "" Setup.exe /S --force-run`）运行安装包：UAC 弹出，发布者显示 Polaris，点"是"后约 80 秒装完，程序自动启动。但窗口被压在别的窗口下面：安装器在后台拉起程序，Windows 前台锁不让它抢焦点。现在 Windows 上主窗口首次就绪时会短暂置顶再取消，从后台拉起时前台窗口就是 Polaris（`electron/main.cjs`）。程序运行中静默卸载：进程被关掉，目录、规则、快捷方式和卸载项都删干净，`.easyremote` 保留。
    - **发布**：`ship-release.mjs --win-installer` 把安装包和 DMG 一起上传，并写进清单。最后的线上核对会检查 Windows 条目和下载地址的 Range 206。

## Windows 测试机 端到端测试（2026-12-06）

环境：Mac 主控（开发版，CDP 驱动）↔ Windows 测试机 上的便携版（交互式桌面，CDP 驱动）。Windows 测试机 的 Clash TUN 让它连不上云端 Hub（`curl` 也超时，是这台机器的网络问题，不是应用问题），所以全程走局域网直连地址 `192.0.2.x:9446`，路径选择器自动选了 `lanHostOnly`，媒体走 P2P UDP。

| 方向 | 项目 | 结果 |
|---|---|---|
| Mac → Windows | 发起、被控端确认（仅本次允许） | ✅ |
| | 画面 | ✅ WebRTC 3840×2160，22–60 fps，RTT 7–44 ms |
| | 键鼠 | ✅ 解锁后：鼠标移动、悬停、单击都正确（关掉一个资源管理器窗口；在字符映射表里连续点 5 次「选择」，5 次都生效）；被控端日志里按键事件的 `code`、`key` 和 Shift 修饰键都正确，实际按键落到了当时的前台程序（SketchUp 的工具快捷键随之切换）。文字输入读回：远程启动的程序能切到前台；中英文、标点和 emoji 敲进测试文件后按字节读回 7/7 一致（修复了乱码和丢字，见上面第 11 条） |
| | 文件 | ✅ 全部 RPC 通过，含中文文件名和分块传输 |
| | 终端 | ⚠️ 能执行 PowerShell 命令，没有 PTY |
| | Chrome | ✅ 经 RPC 走通：找到 Chrome 157，headless 启动约 9 秒，开标签页并加载 example.com，列标签，关闭 |
| | 端口扫描 / 映射 | ✅（扫描超时已修） |
| | 隐私幕布 | ✅ 不进采集 |
| | 显示模式列表 | ✅ 4K 屏列出 24 种模式并标出当前模式；切换到当前模式返回成功（没有真的改分辨率，避免打乱 Windows 测试机 上的窗口） |
| | 声音 | ✅ Windows 测试机 播 440Hz 提示音时，主控入站 Opus 电平从 0 升到 0.038，与 Windows 测试机 本机回环测得的 0.0355 一致 |
| Windows → Mac | 发起、Mac 确认 | ✅ |
| | 画面 | ✅ Mac 原生 ScreenCaptureKit + HEVC，Windows 端 WebGL2 渲染，解码 2.5 ms |
| | 声音 | ✅ 48kHz |

测出但没修的问题：

- Windows 端界面上快捷键仍显示 `⌘ K`，应显示 `Ctrl K`。
- **远程启动的程序不会跑到最前面**（Windows 前台锁）：被控端是后台进程，Windows 不允许它把新窗口切到前台，`AppActivate` 和单独调用 `SetForegroundWindow` 都会被拦下。**已修复**：Windows 上的 `launchApp` 先让输入助手记下当前的应用窗口（`list_app_windows`）；启动后每 200ms 比对一次，最多等 8 秒；发现新窗口就让输入助手激活它（`activate_window`：先注入一次空鼠标输入，让自己成为「最后输入」的进程；还不行就挂到前台线程的输入队列上）。返回值带 `activated` 和窗口句柄。没有出现新窗口时不激活，例如浏览器开新标签、单实例程序复用旧窗口、文件在已打开的记事本里新开标签。Windows 测试机 实测：锁屏时返回 `activated:false`（前台是 LockApp，任何程序都抢不到，符合预期）；解锁后返回 `activated:true`。另外，Win11 记事本会恢复上次未保存的标签页，测试打字前要先确认前台是自己的文件。
- 偶尔有一次单击丢失：都发生在鼠标长距离移动后的第一次单击，被控端日志显示移动、按下、抬起三条都收到了且坐标正确，原因还没查清。
- 主控端 Mac 的开发版在测试期间崩溃过一次（2026-12-06 06:06，SIGSEGV，主线程在 macOS 的显示器重配置回调 `displayWillConfigNotifyProc` 里调用了失效指针）。仓库里的原生代码没有注册这个回调，堆栈在 Electron 自身，符号被剥离，暂时无法定位；与 Windows 无关，记为后续问题。
- 主控端设置里 `defaultPrivacyMode` 为 `blank` 时，每次远控都会自动拉起被控端的隐私幕布，这是预期行为，但测试时要注意被控端本地屏幕是黑的。
- 第一次测试时主控端会话消失，但 Windows 测试机 仍显示"正被控制"，之后没再复现。

## 缺口清单

按对"能用"的影响从大到小排列。

1. **被控端系统声音**：已在 WebRTC 路径加上 WASAPI loopback（见第 12 条）。回环会录到被控端放出的所有声音，包括主控麦克风在被控端的回放，开对讲时可能有回声；原生引擎可以用进程排除的回环解决。
2. **UAC、锁屏、登录界面**：普通权限的 Electron 进程既采集不到安全桌面，也注入不了，而且受 UIPI 限制操作不了管理员窗口。要解决需要一个 SYSTEM 级 Windows 服务，按会话拉起采集和注入代理，这是无人值守的核心。
3. **原生媒体引擎**：现有 `EasyRemoteWinEngine.cpp` 缺了 BGRA→NV12 转换和缩放、`ProcessInput` 喂帧、音频、截图正文、`--probe` 和 `--audio-only` 参数。宿主侧已经会用相同参数启动它，前端侧需要放开 `deviceOs === 'macos'` 的限制。
4. **虚拟显示器**：副屏、移动端形状匹配、无头机器都依赖它。需要 IddCx 驱动。
5. **终端 PTY**：需要 ConPTY。Rust 守护的依赖 `portable-pty` 本身支持 ConPTY，但通信层只写了 Unix Socket，还需要加命名管道。
6. **安装器、签名、防火墙**：W3 已补上安装器、防火墙规则、exe 图标和版本信息（第 14 条）。剩余：自签名证书挡不住 SmartScreen，正式分发要换 Azure Trusted Signing 之类的受信证书。
7. **自动更新**：W3 已完成（第 14 条）。CLI 仍没有打进安装包。
8. **主控端快捷键**：Win 键、Alt+Tab、Ctrl+Esc 会被本机截走，需要低级键盘钩子（或接受这个限制）。
9. **还没真机验证的部分**：NAS 挂载（需要 NAS 账号密码，只能由人输入）、插件会话（SSH 终端、VNC 画面）。
10. **被控端锁屏即断线**：锁屏或 UAC 安全桌面下 DXGI 采集失败（`Initialization failed`、读光标 `Error = 5`），会话断开。属于 W4（系统服务）范围。

## 分阶段里程碑

| 阶段 | 目标 | 内容 | 是否等拍板 |
|---|---|---|---|
| **W0**（本分支） | 能打包、能启动 | 便携 zip、输入辅助修复、DPAPI、更新防护、单实例 | 不需要，已完成 |
| **W1** | 有人值守远控可用 | 双向端到端第一轮已完成（见上）；已补：WASAPI loopback 声音、`list_display_modes` / `set_display_mode`、`key_tap`、Windows 上显示 Ctrl、远程 Chrome；NAS 扫描与管理页；远程 Chrome 画面推流、插件、CLI；剩余：NAS 挂载（需人工输入 NAS 密码） | 不需要 |
| **W2** | 原生画质 | 完成 Windows 原生引擎（采集 + 硬编码 + 音频），接入宿主和前端，复用 ER 帧格式与 E2E 隧道 | Q1、Q2 |
| **W3** | 安装、签名、更新 | 已完成：NSIS 安装器（防火墙规则、图标、版本信息）、自签名代码签名、清单里的 `platforms` 条目、Windows 端更新流程、CI 构建；剩余：换受信证书 | Q4 |
| **W4** | 无人值守与高级能力 | Windows 服务（锁屏、登录、UAC）、虚拟显示器（副屏和移动端形状匹配）、ConPTY 终端、主控端键盘钩子 | Q2、Q3 |

## 已拍板的决定（2026-12-06）

全部按推荐方案：

- **Q1**：DXGI Desktop Duplication 作主采集路径，WGC 只补单窗口采集。
- **Q2**：Windows 原生部分（引擎、输入、终端守护、服务）统一用 Rust（windows-rs）。
- **Q3**：先引导用户自行安装第三方 VDD，检测到再启用副屏和形状匹配；签名渠道打通后再集成开源 IddCx 驱动。
- **Q4**：NSIS 安装器（electron-builder，仅 Windows），安装时添加防火墙规则；**证书先用免费的**（自签名证书），Azure Trusted Signing 以后再上。自签名证书挡不住 SmartScreen，只对装了该证书的测试机有效。

以下是当时的选项与理由，留作记录。

## 需要拍板的问题（已拍板，见上）

### Q1 原生采集 API：DXGI Desktop Duplication 还是 Windows.Graphics.Capture（WGC）？

- **A. DXGI Desktop Duplication**：仓库已有骨架。由 SYSTEM 服务在 Winlogon 桌面运行时可以采集 UAC 和登录界面，能拿到脏矩形，延迟最低；缺点是不能采集单个窗口，多 GPU 笔记本需要在对应适配器上创建设备。
- **B. WGC**：能采集单个窗口（插件单窗口模式需要）；缺点是采集不了安全桌面，旧版 Win10 上有黄色边框，需要 Win10 1903 及以上。
- **推荐：A 作为主路径，WGC 只用来补单窗口采集。** 远控必须能看到 UAC 和登录界面，只有 DXGI 做得到。

### Q2 Windows 原生部分用什么语言写？

- **A. C++（CMake + MSVC）**：沿用现有骨架，Media Foundation 和 D3D 的示例最多；在 GitHub Actions `windows-latest` 上编译。
- **B. Rust（windows-rs）**：和 `easyremote-terminal-host` 同一套技术栈，ConPTY 和命名管道可以直接复用 `portable-pty`，内存安全更适合未来的 SYSTEM 服务；缺点是现有 C++ 骨架要重写（它本来也只有约 30% 的完成度）。
- **推荐：B（Rust）。** 引擎、输入辅助、终端守护、未来的服务统一用一种语言和一条 CI；现有 C++ 代码可以当参考，但值不得保留。

### Q3 虚拟显示器驱动怎么选？

- **A. 集成开源 IddCx 驱动**（如 Virtual Display Driver，MIT 许可）：免费，可以改；但内核态和用户态驱动都需要微软签名，自己分发驱动要 EV 证书并走硬件开发者中心提交。
- **B. 引导用户自行安装第三方 VDD**（如 Parsec VDD）：零签名成本，但体验差，许可证也不允许我们随包分发。
- **C. 自研 IddCx 驱动**：可控性最好，成本也最高。
- **推荐：先 B 后 A。** W4 之前副屏和形状匹配只在 macOS 提供；检测到用户已装 VDD 时再启用相关功能，等签名渠道打通后换成 A。

### Q4 分发形式与签名

- **A. NSIS 安装器（electron-builder）+ Azure Trusted Signing**：每台机器安装一次，安装时就能添加防火墙规则和注册服务；Trusted Signing 每月约 10 美元，SmartScreen 信誉积累也快。
- **B. MSIX**：干净的沙箱化安装和更新；但沙箱和"SYSTEM 服务 + 输入注入"冲突，不适合远控。
- **C. 继续发便携 zip**：零成本，但无法添加防火墙规则和服务，SmartScreen 每次都会拦。
- **推荐：A。** 便携 zip 保留给 W1 期间内部测试。引入 electron-builder 只用于 Windows，macOS 继续用现有的 `pack-mac-app.sh` 和公证流程。

## 产物与复现

```bash
npm run pack:win            # 构建前端，组装 dist-app/Polaris-win32-x64，打 zip（内部测试用）
node scripts/pack-win-app.mjs --skip-build   # 复用已有 dist/
npm run dist:win            # 只能在 Windows 上跑：便携目录 → rcedit → 签名 → NSIS 安装器
```

- `npm run dist:win` 产出 `dist-app/Polaris-<版本>-Setup-x64.exe` 和同名 `.sha256`。证书从 `POLARIS_WIN_CERT_PFX`（默认 `~/.polaris-release/win-codesign.pfx`）和 `POLARIS_WIN_CERT_PASSWORD` 读取；没有证书时打出未签名的安装包，设了 `POLARIS_WIN_REQUIRE_SIGN=1` 则直接失败。
- CI：`.github/workflows/windows-release.yml`（手动触发或推 `v*` 标签），在 `windows-latest` 上构建，证书来自仓库 secret `POLARIS_WIN_CERT_PFX_BASE64` 和 `POLARIS_WIN_CERT_PASSWORD`，产物作为 artifact 上传，不直接发布。
- 发布：`node scripts/ship-release.mjs --win-installer <Setup.exe> ...` 把安装包和 DMG 一起上传，并把它写进清单的签名 `platforms` 条目；文件名必须带当前版本号，旁边有 `.sha256` 时会核对。
- 自签名测试证书：`scripts/make-win-test-cert.sh` 生成（私钥只放在 `~/.polaris-release/`，不进仓库）；测试机上用管理员 PowerShell 跑 `scripts/win-trust-test-cert.ps1` 信任它，`-Remove` 撤销。

- 便携版没有 exe 图标和版本资源，没有签名，也不带 Windows 原生 `.exe`（只有在 Windows 上运行 `npm run build:native:win` 编出来后才会被带上）。
- 首次运行时 Windows 防火墙会弹窗，要选"允许专用网络"，否则局域网设备连不上。
