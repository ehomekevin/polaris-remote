#!/usr/bin/env bash
# Builds the development-only input probe (C0). Same toolchain and signing key as build-apk.sh; output in probe/build.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$ROOT_DIR/build"
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
export PATH="$JAVA_HOME/bin:$PATH"
SDK_ROOT="${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}"
ANDROID_JAR="$SDK_ROOT/platforms/android-34/android.jar"
BT_DIR="$SDK_ROOT/build-tools/34.0.0"
KEYSTORE="${POLARIS_TV_KEYSTORE:-$HOME/.easyremote/polaris-tv-dev.keystore}"
KEYSTORE_PASS_FILE="${POLARIS_TV_KEYSTORE_PASS_FILE:-$KEYSTORE.pass}"
if [[ -z "${POLARIS_TV_KEYSTORE_PASS:-}" ]]; then
  [[ -f "$KEYSTORE_PASS_FILE" ]] || { echo "No keystore password: run ../build-apk.sh once first." >&2; exit 1; }
  POLARIS_TV_KEYSTORE_PASS="$(cat "$KEYSTORE_PASS_FILE")"
fi
export POLARIS_TV_KEYSTORE_PASS

rm -rf "$BUILD_DIR" && mkdir -p "$BUILD_DIR/obj" "$BUILD_DIR/dex"
"$BT_DIR/aapt2" link -I "$ANDROID_JAR" --manifest "$ROOT_DIR/AndroidManifest.xml" -o "$BUILD_DIR/unaligned.apk"
javac -source 11 -target 11 -classpath "$ANDROID_JAR" -d "$BUILD_DIR/obj" $(find "$ROOT_DIR/src" -name '*.java')
"$BT_DIR/d8" --min-api 24 --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex" $(find "$BUILD_DIR/obj" -name '*.class')
(cd "$BUILD_DIR/dex" && zip -q -u "$BUILD_DIR/unaligned.apk" classes.dex)
"$BT_DIR/zipalign" -f -p 4 "$BUILD_DIR/unaligned.apk" "$BUILD_DIR/aligned.apk"
"$BT_DIR/apksigner" sign --ks "$KEYSTORE" --ks-pass env:POLARIS_TV_KEYSTORE_PASS --key-pass env:POLARIS_TV_KEYSTORE_PASS \
  --ks-key-alias polaris-tv --out "$BUILD_DIR/polaris-tv-probe.apk" "$BUILD_DIR/aligned.apk"
ls -lh "$BUILD_DIR/polaris-tv-probe.apk"
