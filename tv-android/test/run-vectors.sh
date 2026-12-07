#!/usr/bin/env bash
# Checks the TV's android-free classes (ReceiverHandshake, RecordLayer, HostPins, InvitePolicy, InputMapper) against
# the shared vectors in tests/fixtures/receiver-handshake-vectors.json and receiver-control-vectors.json on a plain
# JVM: no Android SDK needed.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "$ROOT_DIR/.." && pwd)"
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
export PATH="$JAVA_HOME/bin:$PATH"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Flatten the JSON vectors to a properties file (plus the host fingerprint as Node computes it).
node --input-type=module - "$REPO_DIR" "$WORK/vectors.properties" <<'JS'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const [repo, out] = process.argv.slice(2)
const v = JSON.parse(fs.readFileSync(path.join(repo, 'tests/fixtures/receiver-handshake-vectors.json'), 'utf8'))
const { computePublicKeyFingerprint } = await import(pathToFileURL(path.join(repo, 'shared/peerTrust.mjs')).href)
const lines = []
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
const walk = (o, p) => {
  for (const [k, x] of Object.entries(o)) {
    if (Array.isArray(x)) { lines.push(`${p}${k}.length=${x.length}`); x.forEach((e, i) => (e && typeof e === 'object' ? walk(e, `${p}${k}.${i}.`) : lines.push(`${p}${k}.${i}=${esc(e)}`))) }
    else if (x && typeof x === 'object') walk(x, `${p}${k}.`)
    else lines.push(`${p}${k}=${esc(x)}`)
  }
}
walk(v, '')
walk(JSON.parse(fs.readFileSync(path.join(repo, 'tests/fixtures/receiver-control-vectors.json'), 'utf8')), 'ctl.')
lines.push(`hostFingerprint=${computePublicKeyFingerprint(v.host.publicKeyHex)}`)
fs.writeFileSync(out, lines.join('\n') + '\n')
JS

mkdir -p "$WORK/classes"
javac -source 11 -target 11 -Xlint:-options -d "$WORK/classes" \
  "$ROOT_DIR/src/com/polaris/tv/ReceiverHandshake.java" \
  "$ROOT_DIR/src/com/polaris/tv/RecordLayer.java" \
  "$ROOT_DIR/src/com/polaris/tv/HostPins.java" \
  "$ROOT_DIR/src/com/polaris/tv/InvitePolicy.java" \
  "$ROOT_DIR/src/com/polaris/tv/InputMapper.java" \
  "$ROOT_DIR/test/ReceiverVectorsTest.java"
java -cp "$WORK/classes" ReceiverVectorsTest "$WORK/vectors.properties"
javac -source 11 -target 11 -Xlint:-options -d "$WORK/classes" \
  "$ROOT_DIR/src/com/polaris/tv/HandshakeDeadline.java" "$ROOT_DIR/test/HandshakeDeadlineTest.java"
java -ea -cp "$WORK/classes" com.polaris.tv.HandshakeDeadlineTest
