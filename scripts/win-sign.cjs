// Authenticode-signs a Windows file with the Polaris code-signing PFX, using PowerShell's built-in
// Set-AuthenticodeSignature (no Windows SDK needed). Windows only.
//
//   POLARIS_WIN_CERT_PFX       path to the .pfx (default: ~/.polaris-release/win-codesign.pfx)
//   POLARIS_WIN_CERT_PASSWORD  its password (read from the environment by PowerShell, never put on a command line)
//   POLARIS_WIN_TIMESTAMP_URL  RFC 3161 server; default DigiCert, empty string to skip timestamping
//   POLARIS_WIN_REQUIRE_SIGN=1 fail instead of skipping when no certificate is configured (release builds)
//
// electron-builder calls the default export for the installer and uninstaller (electron-builder.win.yml ->
// win.signtoolOptions.sign); build-win-installer.mjs calls signFile() for Polaris.exe.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

function certPath() {
  return process.env.POLARIS_WIN_CERT_PFX || path.join(os.homedir(), '.polaris-release', 'win-codesign.pfx')
}

const PS_SIGN = `
$ErrorActionPreference = 'Stop'
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($env:POLARIS_SIGN_PFX, $env:POLARIS_WIN_CERT_PASSWORD)
$p = @{ FilePath = $env:POLARIS_SIGN_FILE; Certificate = $cert; HashAlgorithm = 'SHA256' }
if ($env:POLARIS_SIGN_TS) { $p.TimestampServer = $env:POLARIS_SIGN_TS }
$r = Set-AuthenticodeSignature @p
# A self-signed root that this machine does not trust reports UnknownError, yet the file is signed.
if (-not $r.SignerCertificate -or $r.SignerCertificate.Thumbprint -ne $cert.Thumbprint) { throw "not signed: $($r.Status) $($r.StatusMessage)" }
Write-Output "$($r.Status) $($cert.Thumbprint)"
`

/** Signs `file` in place; returns false (and logs) when no certificate is configured and signing is optional. */
function signFile(file) {
  if (process.platform !== 'win32') throw new Error('win-sign: Authenticode signing runs on Windows only')
  const pfx = certPath()
  if (!fs.existsSync(pfx)) {
    if (process.env.POLARIS_WIN_REQUIRE_SIGN === '1') throw new Error(`win-sign: certificate not found: ${pfx}`)
    console.log(`[win-sign] no certificate at ${pfx}, ${path.basename(file)} left unsigned`)
    return false
  }
  const ts = process.env.POLARIS_WIN_TIMESTAMP_URL ?? 'http://timestamp.digicert.com'
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_SIGN], {
    env: { ...process.env, POLARIS_SIGN_PFX: pfx, POLARIS_SIGN_FILE: file, POLARIS_SIGN_TS: ts },
    encoding: 'utf8',
  })
  console.log(`[win-sign] ${path.basename(file)}: ${out.trim()}`)
  return true
}

module.exports = async function sign(configuration) {
  signFile(configuration.path)
}
module.exports.signFile = signFile
