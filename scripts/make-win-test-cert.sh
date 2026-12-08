#!/usr/bin/env bash
# Creates the self-signed Authenticode certificate for Windows test builds (decision Q4: a free self-signed
# certificate until Azure Trusted Signing). It does not get past SmartScreen; it only makes signatures verify on
# machines that imported build/polaris-test-codesign.cer with scripts/win-trust-test-cert.ps1.
#
#   private key + PFX -> ~/.polaris-release/win-codesign.pfx (0600), password appended to release.env as
#                        POLARIS_WIN_CERT_PASSWORD. Never commit either; CI gets them as secrets.
#   public cert       -> build/polaris-test-codesign.cer (commit this)
# Refuses to overwrite an existing PFX.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${POLARIS_RELEASE_DIR:-$HOME/.polaris-release}"
PFX="$DIR/win-codesign.pfx"
CER="$ROOT/build/polaris-test-codesign.cer"
[ -e "$PFX" ] && { echo "已存在 $PFX，不覆盖" >&2; exit 1; }
mkdir -p "$DIR" && chmod 700 "$DIR"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/cert.cnf" <<'CNF'
[req]
distinguished_name = dn
prompt = no
x509_extensions = ext
[dn]
CN = Polaris Test Code Signing
O = Polaris
[ext]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = codeSigning
subjectKeyIdentifier = hash
CNF
openssl req -x509 -newkey rsa:3072 -sha256 -days 1095 -nodes -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -config "$TMP/cert.cnf" 2>/dev/null
PASS="$(openssl rand -hex 24)"
# 3DES/SHA1 PBE: Windows PowerShell 5.1 (.NET Framework) on every Windows 10 build can open it.
openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -name "Polaris Test Code Signing" \
  -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 -passout "pass:$PASS" -out "$PFX"
chmod 600 "$PFX"
printf '\n# Windows Authenticode test certificate (scripts/make-win-test-cert.sh)\nPOLARIS_WIN_CERT_PASSWORD=%s\n' "$PASS" >> "$DIR/release.env"
openssl x509 -in "$TMP/cert.pem" -outform der -out "$CER"
echo "PFX: $PFX"
echo "公钥证书: $CER"
openssl x509 -in "$TMP/cert.pem" -noout -subject -enddate -fingerprint -sha1
