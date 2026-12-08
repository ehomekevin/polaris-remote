# Polaris Remote 移动端原生套壳构建指南 (Capacitor iOS / Android)

本目录和根目录下的 `capacitor.config.ts`、`public/manifest.webmanifest` 与 `scripts/build-mobile.mjs` 为 **北极星 Polaris** 提供 iOS / Android 原生壳与 PWA 独立全屏打包能力。

## 1. 本地预检（无需 Xcode / Android Studio）
```bash
node scripts/build-mobile.mjs --dry-run
```

## 2. 安装 Capacitor 原生壳（仅需首次初始化执行）
```bash
npm install @capacitor/core @capacitor/cli @capacitor/ios @capacitor/android
npx cap add ios
npx cap add android
```

## 3. 同步前端打包产物到原生工程
```bash
npm run mobile:sync
```

## 4. iOS 真机 / TestFlight 关键权限配置 (`ios/App/App/Info.plist`)
- 保持全屏安全区自适应：`capacitor.config.ts` 已设置 `ios.contentInset: 'never'`。
- 若启用控制端语音麦透传，请在 `Info.plist` 添加 `NSMicrophoneUsageDescription`。
- 推荐启用局域网 mDNS / 直连能力时添加 `NSLocalNetworkUsageDescription`。

## 5. Android APK / Play 构建提示
- `capacitor.config.ts` 已开启 `server.androidScheme: 'https'` 与 `android.captureInput: true`，确保 Safari/Chrome WebCodecs、Clipboard 与蓝牙键鼠 Pointer 事件在独立全屏窗口稳定工作。
