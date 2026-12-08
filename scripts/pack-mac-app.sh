#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

PRIVATE_RELEASE_ENV="${POLARIS_RELEASE_ENV:-$HOME/.polaris-release/release.env}"
if [ -f "$PRIVATE_RELEASE_ENV" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    key="${line%%=*}"
    val="${line#*=}"
    if [ -n "$key" ] && [ -z "${!key:-}" ]; then
      export "$key=$val"
    fi
  done < "$PRIVATE_RELEASE_ENV"
fi

ELECTRON_APP="$ROOT_DIR/node_modules/electron/dist/Electron.app"
OUT_DIR="$ROOT_DIR/dist-app"
APP_BUNDLE="$OUT_DIR/Polaris.app"
ZIP_BUNDLE="$OUT_DIR/Polaris-macOS-arm64.zip"
RESOURCES_APP="$APP_BUNDLE/Contents/Resources/app"
DEFAULT_CLOUD_SIGNAL="${VITE_DEFAULT_SIGNALING_URL:-ws://localhost:9446}"
REQUESTED_EDITION="$(printf '%s' "${POLARIS_EDITION:-auto}" | tr '[:upper:]' '[:lower:]')"

case "$REQUESTED_EDITION" in
  ""|auto)
    if [ -d "$ROOT_DIR/private/commercial" ]; then
      RESOLVED_EDITION="commercial"
    else
      RESOLVED_EDITION="community"
    fi
    ;;
  commercial)
    if [ ! -d "$ROOT_DIR/private/commercial" ]; then
      echo "错误：已指定 POLARIS_EDITION=commercial，但未找到 $ROOT_DIR/private/commercial"
      exit 1
    fi
    RESOLVED_EDITION="commercial"
    ;;
  community)
    RESOLVED_EDITION="community"
    ;;
  *)
    echo "错误：无效的 POLARIS_EDITION='$REQUESTED_EDITION'（可选: community | commercial | auto）"
    exit 1
    ;;
esac

echo "构建版本模式: $RESOLVED_EDITION"

if [ ! -f "$ELECTRON_APP/Contents/Info.plist" ] || [ ! -d "$ELECTRON_APP/Contents/Frameworks" ] || [ ! -x "$ELECTRON_APP/Contents/MacOS/Electron" ]; then
  echo "Electron.app 不完整或未下载：$ELECTRON_APP"
  exit 1
fi

echo "1) 构建原生媒体与输入辅助二进制..."
npm run build:native

echo "1b) 校验原生二进制最低兼容 macOS 版本 (minos <= 13.0)..."
for bin in \
  "$ROOT_DIR/native/bin/easyremote_input.node" \
  "$ROOT_DIR/native/bin/easyremote-input-helper" \
  "$ROOT_DIR/native/bin/easyremote-media-engine" \
  "$ROOT_DIR/native/bin/easyremote-terminal-host"; do
  [ -f "$bin" ] || continue
  minos="$(otool -l "$bin" | awk '/cmd LC_BUILD_VERSION/{f=1} f && $1=="minos"{print $2; exit}')"
  if [ -z "$minos" ]; then
    echo "错误：$bin 缺少 LC_BUILD_VERSION minos 字段，拒绝打包！"
    exit 1
  fi
  major="${minos%%.*}"
  if [ "$major" -gt 13 ]; then
    echo "错误：$bin 部署目标为 macOS $minos（高于 13.0），会导致旧版 macOS 启动闪退/黑屏，拒绝打包！"
    exit 1
  fi
  echo "  [OK] $(basename "$bin") -> minos $minos"
done

echo "1c) 校验原生媒体引擎可在本机 dyld 正常启动 (--probe)..."
"$ROOT_DIR/native/bin/easyremote-media-engine" --probe >/dev/null
echo "  [OK] easyremote-media-engine --probe"

echo "2) 构建前端生产包 (版本: $RESOLVED_EDITION · 默认云端信令: $DEFAULT_CLOUD_SIGNAL)..."
POLARIS_EDITION="$RESOLVED_EDITION" \
VITE_DEFAULT_SIGNALING_URL="$DEFAULT_CLOUD_SIGNAL" \
VITE_ALIYUN_SIGNALING_URL="${VITE_ALIYUN_SIGNALING_URL:-}" \
VITE_TURN_URL="${VITE_TURN_URL:-}" \
npm run build

echo "3) 组装北极星 Polaris.app..."
rm -rf "$APP_BUNDLE" "$ZIP_BUNDLE"
mkdir -p "$OUT_DIR"
ditto "$ELECTRON_APP" "$APP_BUNDLE"

rm -rf "$APP_BUNDLE/Contents/Resources/default_app.asar"
mkdir -p "$RESOURCES_APP"

for item in package.json dist electron runtime server shared config plugins; do
  if [ -e "$ROOT_DIR/$item" ]; then
    ditto "$ROOT_DIR/$item" "$RESOURCES_APP/$item"
  fi
done

if [ "$RESOLVED_EDITION" = "commercial" ] && [ -d "$ROOT_DIR/private/commercial" ]; then
  mkdir -p "$RESOURCES_APP/private"
  ditto "$ROOT_DIR/private/commercial" "$RESOURCES_APP/private/commercial"
fi

if [ -n "${POLARIS_UPDATE_PUBKEY_HEX:-}" ] || [ -n "${POLARIS_TEAM_ID:-}" ] || [ -n "${POLARIS_ENDPOINT:-}" ]; then
  mkdir -p "$RESOURCES_APP/config"
  node -e '
    const fs = require("node:fs");
    const out = {
      updatePublicKeyHex: String(process.env.POLARIS_UPDATE_PUBKEY_HEX || "").trim(),
      teamId: String(process.env.POLARIS_TEAM_ID || "").trim(),
      updateEndpoint: String(process.env.POLARIS_ENDPOINT || "").trim(),
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(out, null, 2) + "\n", "utf8");
  ' "$RESOURCES_APP/config/release-build.json"
fi

mkdir -p "$RESOURCES_APP/native"
ditto "$ROOT_DIR/native/bin" "$RESOURCES_APP/native/bin"
ditto "$ROOT_DIR/node_modules/ws" "$RESOURCES_APP/node_modules/ws"

ICON_PNG="$ROOT_DIR/public/brand/polaris-icon.png"
if [ -f "$ICON_PNG" ] && command -v swift >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  TMP_ICON_DIR="$(mktemp -d)"
  ICONSET_DIR="$TMP_ICON_DIR/Polaris.iconset"
  MASTER_PNG="$TMP_ICON_DIR/master_1024.png"
  mkdir -p "$ICONSET_DIR"
  swift - "$ICON_PNG" "$MASTER_PNG" <<'SWIFT'
import Cocoa
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let inPath = CommandLine.arguments[1]
let outPath = CommandLine.arguments[2]
let S = 1024
let cs = CGColorSpaceCreateDeviceRGB()
let info = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
var buf = [UInt8](repeating: 0, count: S * S * 4)
guard let ctx = CGContext(data: &buf, width: S, height: S, bitsPerComponent: 8, bytesPerRow: S * 4, space: cs, bitmapInfo: info) else { exit(1) }
ctx.interpolationQuality = .high

// macOS Big Sur/Sequoia squircle outer inset (100px padding on 1024 canvas)
let rect = CGRect(x: 100, y: 100, width: 824, height: 824)
let path = CGPath(roundedRect: rect, cornerWidth: 185, cornerHeight: 185, transform: nil)
ctx.saveGState()
ctx.addPath(path)
ctx.clip()

let colors = [
  CGColor(red: 0.090, green: 0.145, blue: 0.329, alpha: 1.0),
  CGColor(red: 0.055, green: 0.078, blue: 0.135, alpha: 1.0),
] as CFArray
if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0.0, 1.0]) {
  ctx.drawLinearGradient(grad, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 100), options: [])
}

if let url = URL(fileURLWithPath: inPath) as CFURL?,
   let src = CGImageSourceCreateWithURL(url, nil),
   let star = CGImageSourceCreateImageAtIndex(src, 0, nil) {
  let starBox = CGRect(x: 222, y: 222, width: 580, height: 580)
  ctx.draw(star, in: starBox)
}
ctx.restoreGState()

ctx.addPath(path)
ctx.setStrokeColor(CGColor(red: 0.376, green: 0.647, blue: 0.980, alpha: 0.38))
ctx.setLineWidth(6)
ctx.strokePath()

if let cgOut = ctx.makeImage(),
   let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: outPath) as CFURL, UTType.png.identifier as CFString, 1, nil) {
  CGImageDestinationAddImage(dest, cgOut, nil)
  CGImageDestinationFinalize(dest)
}
SWIFT
  for sz in 16 32 128 256 512; do
    sips -z $sz $sz "$MASTER_PNG" --out "$ICONSET_DIR/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z $sz2 $sz2 "$MASTER_PNG" --out "$ICONSET_DIR/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET_DIR" -o "$APP_BUNDLE/Contents/Resources/electron.icns"
  rm -rf "$TMP_ICON_DIR"
fi

APP_VERSION="$(node -p "require('./package.json').version")"
BUILD_NUMBER="$(node -e "const p=require('./package.json').version.split('.').map(Number);console.log(p[0]*10000+p[1]*100+p[2])")"
PLIST="$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.polaris.remote" "$PLIST" || true
/usr/libexec/PlistBuddy -c "Set :CFBundleName Polaris" "$PLIST" || true
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName 北极星 Polaris" "$PLIST" || true
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $APP_VERSION" "$PLIST" || true
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$PLIST" || true
/usr/libexec/PlistBuddy -c "Set :CFBundleIconFile electron.icns" "$PLIST" || true
/usr/libexec/PlistBuddy -c "Add :NSScreenCaptureUsageDescription string '北极星 Polaris 需要屏幕录制权限以推送远程桌面和无线副屏画面。'" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSAudioCaptureUsageDescription string '北极星 Polaris 需要采集系统音频以回传被控端声音。'" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Delete :NSBluetoothAlwaysUsageDescription" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Delete :NSBluetoothPeripheralUsageDescription" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Delete :NSCameraUsageDescription" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :NSSupportsAutomaticGraphicsSwitching bool true" "$PLIST" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :NSSupportsAutomaticGraphicsSwitching true" "$PLIST" 2>/dev/null || true

echo "4) Ad-hoc 代码签名..."
codesign --force --deep --sign - "$APP_BUNDLE"

echo "5) 生成可分发桌面端安装包..."
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_BUNDLE"

echo "打包完成：$APP_BUNDLE"
echo "分发安装包：$ZIP_BUNDLE ($(du -sh "$ZIP_BUNDLE" | awk '{print $1}'))"
