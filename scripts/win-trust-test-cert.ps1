# Trusts the Polaris self-signed test code-signing certificate on this Windows machine, so Polaris test builds
# show a verified publisher instead of "Unknown publisher". Run from an elevated PowerShell. Test machines only:
# anyone holding the matching private key can then sign code this machine trusts.
#   powershell -ExecutionPolicy Bypass -File scripts\win-trust-test-cert.ps1 [-CertPath <file.cer>] [-Remove]
param([string]$CertPath = (Join-Path $PSScriptRoot '..\build\polaris-test-codesign.cer'), [switch]$Remove)
$ErrorActionPreference = 'Stop'
$cer = $CertPath
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2((Resolve-Path $cer).Path)
foreach ($store in 'Root', 'TrustedPublisher') {
  $s = New-Object System.Security.Cryptography.X509Certificates.X509Store($store, 'LocalMachine')
  $s.Open('ReadWrite')
  if ($Remove) { $s.Remove($cert) } else { $s.Add($cert) }
  $s.Close()
  "{0} LocalMachine\{1}: {2}" -f ($(if ($Remove) { 'removed from' } else { 'added to' })), $store, $cert.Thumbprint
}
