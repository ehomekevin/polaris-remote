# Polaris iOS 主控端（原型）

SwiftUI + Liquid Glass，最低 iOS 26。协议和解码都在上一级的 `PolarisCore` 包里，已在 macOS 上测过（`swift run polaris-selftest`、`node scripts/ios-probe-harness.mjs`）。本目录的 App 层**还没编译过**，需要 Xcode。

```bash
brew install xcodegen
cd ios-native/App && xcodegen generate && open Polaris.xcodeproj
```

在 Xcode 里给 Polaris target 选签名团队，然后在真机上运行。首次连接：电脑上的 Polaris 打开「添加手机」，把地址和配对码填进 App。

| 文件 | 作用 |
|---|---|
| `Polaris/WebRTCTransport.swift` | `PeerTransport` 的 WebRTC 实现（stasel/WebRTC） |
| `Polaris/SessionController.swift` | 配对 → 信令 → D7 会话 → 虚拟显示器 → WebRTC → 输入 |
| `Polaris/RemoteSurfaceView.swift` | 画面、触控板手势、软键盘 / 硬件键盘 |
| `Polaris/Views.swift` | 连接页、会话页、玻璃控制条 |
| `Polaris/KeyStore.swift` | Keychain 里的设备密钥和已配对电脑的公钥 |
