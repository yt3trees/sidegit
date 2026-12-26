<#
.SYNOPSIS
  Creates the signing key, prints its public key, or signs the update manifest.
.DESCRIPTION
  Run with PowerShell 7. The private key (ECDSA P-256, PKCS#8 PEM) is read from SIDEGIT_UPDATE_PRIVATE_KEY.
  NewKey writes a new private key to -Path. PublicKey prints the key as hex (X||Y) for the build.
  Sign writes <Path>.sig as hex (r||s, SHA-256).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidateSet('NewKey', 'PublicKey', 'Sign')] [string]$Mode,
    [string]$Path
)
$ErrorActionPreference = 'Stop'
if ($Mode -ne 'PublicKey' -and -not $Path) { throw '-Path is required.' }

if ($Mode -eq 'NewKey') {
    if (Test-Path -LiteralPath $Path) { throw "Already exists: $Path" }
    $key = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
    try { [IO.File]::WriteAllText($Path, $key.ExportPkcs8PrivateKeyPem()) } finally { $key.Dispose() }
    return
}

if ([string]::IsNullOrWhiteSpace($env:SIDEGIT_UPDATE_PRIVATE_KEY)) { throw 'SIDEGIT_UPDATE_PRIVATE_KEY is required.' }
$key = [Security.Cryptography.ECDsa]::Create()
try {
    $key.ImportFromPem($env:SIDEGIT_UPDATE_PRIVATE_KEY)
    if ($key.KeySize -ne 256) { throw 'The key must be ECDSA P-256.' }
    if ($Mode -eq 'PublicKey') {
        $q = $key.ExportParameters($false).Q
        [Convert]::ToHexString([byte[]]($q.X + $q.Y)).ToLowerInvariant()
    } else {
        $signature = $key.SignData([IO.File]::ReadAllBytes($Path), [Security.Cryptography.HashAlgorithmName]::SHA256)
        [IO.File]::WriteAllText("$Path.sig", [Convert]::ToHexString($signature).ToLowerInvariant())
    }
} finally { $key.Dispose() }
