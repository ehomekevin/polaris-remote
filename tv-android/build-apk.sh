#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$ROOT_DIR/build"
GEN_DIR="$BUILD_DIR/gen"
OBJ_DIR="$BUILD_DIR/obj"
DEX_DIR="$BUILD_DIR/dex"
APK_UNALIGNED="$BUILD_DIR/polaris-tv-unaligned.apk"
APK_ALIGNED="$BUILD_DIR/polaris-tv-aligned.apk"
APK_OUT="$BUILD_DIR/polaris-tv.apk"

export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
export PATH="$JAVA_HOME/bin:$PATH"

SDK_ROOT="${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}"
ANDROID_JAR="$SDK_ROOT/platforms/android-34/android.jar"
BT_DIR="$SDK_ROOT/build-tools/34.0.0"

AAPT2="$BT_DIR/aapt2"
D8="$BT_DIR/d8"
ZIPALIGN="$BT_DIR/zipalign"
APKSIGNER="$BT_DIR/apksigner"

for bin in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER"; do
  if [[ ! -x "$bin" ]]; then
    echo "Missing build tool: $bin" >&2
    exit 1
  fi
done
if [[ ! -f "$ANDROID_JAR" ]]; then
  echo "Missing android.jar: $ANDROID_JAR" >&2
  exit 1
fi

rm -rf "$BUILD_DIR"
mkdir -p "$GEN_DIR" "$OBJ_DIR" "$DEX_DIR"

echo "[1/5] Compiling Android resources with aapt2..."
"$AAPT2" compile --dir "$ROOT_DIR/res" -o "$BUILD_DIR/res.zip"
"$AAPT2" link \
  -I "$ANDROID_JAR" \
  --manifest "$ROOT_DIR/AndroidManifest.xml" \
  --java "$GEN_DIR" \
  -o "$APK_UNALIGNED" \
  "$BUILD_DIR/res.zip"

echo "[2/5] Compiling Java sources..."
JAVA_FILES=()
while IFS= read -r -d '' f; do
  JAVA_FILES+=("$f")
done < <(find "$ROOT_DIR/src" "$GEN_DIR" -name "*.java" -print0)

javac -source 11 -target 11 -classpath "$ANDROID_JAR" -d "$OBJ_DIR" "${JAVA_FILES[@]}"

echo "[3/5] Converting classes to DEX with d8..."
CLASS_FILES=()
while IFS= read -r -d '' f; do
  CLASS_FILES+=("$f")
done < <(find "$OBJ_DIR" -name "*.class" -print0)

"$D8" --min-api 24 --lib "$ANDROID_JAR" --output "$DEX_DIR" "${CLASS_FILES[@]}"

echo "[4/5] Packaging & aligning APK..."
(
  cd "$DEX_DIR"
  zip -q -u "$APK_UNALIGNED" classes.dex
)
"$ZIPALIGN" -f -p 4 "$APK_UNALIGNED" "$APK_ALIGNED"

KEYSTORE="${POLARIS_TV_KEYSTORE:-$HOME/.easyremote/polaris-tv-dev.keystore}"
KEYSTORE_PASS_FILE="${POLARIS_TV_KEYSTORE_PASS_FILE:-$KEYSTORE.pass}"
mkdir -p "$(dirname "$KEYSTORE")"
# The keystore password is never written into this script: take it from POLARIS_TV_KEYSTORE_PASS, else from the
# side file next to the keystore, else (first run only) generate a random one and store it there with mode 600.
if [[ -z "${POLARIS_TV_KEYSTORE_PASS:-}" ]]; then
  if [[ -f "$KEYSTORE_PASS_FILE" ]]; then
    POLARIS_TV_KEYSTORE_PASS="$(cat "$KEYSTORE_PASS_FILE")"
  elif [[ ! -f "$KEYSTORE" ]]; then
    (umask 077 && openssl rand -hex 24 > "$KEYSTORE_PASS_FILE")
    POLARIS_TV_KEYSTORE_PASS="$(cat "$KEYSTORE_PASS_FILE")"
  else
    echo "Keystore $KEYSTORE exists but no password: set POLARIS_TV_KEYSTORE_PASS or create $KEYSTORE_PASS_FILE." >&2
    exit 1
  fi
fi
export POLARIS_TV_KEYSTORE_PASS
if [[ ! -f "$KEYSTORE" ]]; then
  echo "Generating dev signing keystore at $KEYSTORE..."
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass:env POLARIS_TV_KEYSTORE_PASS \
    -keypass:env POLARIS_TV_KEYSTORE_PASS \
    -alias polaris-tv \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Polaris TV, OU=Engineering, O=Polaris, L=Hangzhou, ST=ZJ, C=CN" >/dev/null 2>&1
fi

echo "[5/5] Signing APK..."
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-pass env:POLARIS_TV_KEYSTORE_PASS \
  --key-pass env:POLARIS_TV_KEYSTORE_PASS \
  --ks-key-alias polaris-tv \
  --out "$APK_OUT" \
  "$APK_ALIGNED"

"$APKSIGNER" verify --print-certs "$APK_OUT"
ls -lh "$APK_OUT"
