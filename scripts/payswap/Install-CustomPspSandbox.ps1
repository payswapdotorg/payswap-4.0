# Run only after verifying a release with sandbox-package.mjs profile on a trusted machine.
# The public review mode has no side effects. No key is ever accepted through arguments.
[CmdletBinding(DefaultParameterSetName='Review')]
param(
  [Parameter(Mandatory)][string]$Profile,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedProfileSha256,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_-]{1,128}$')][string]$Merchant,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$')][string]$KnownReference,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9_.-]{4,48}$')][string]$SandboxKeyPrefix,
  [Parameter(Mandatory,ParameterSetName='Install')][switch]$Install,
  [Parameter(Mandatory,ParameterSetName='Install')][string]$ConfirmedApiOrigin
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$path = (Resolve-Path -LiteralPath $Profile).Path
if ((Get-Item -LiteralPath $path).Length -gt 32768) { throw 'Oversized profile.' }
$bytes = [IO.File]::ReadAllBytes($path)
$hash = [Security.Cryptography.SHA256]::Create()
try { $actual = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-','') } finally { $hash.Dispose() }
if ($actual -ne $ExpectedProfileSha256) { throw 'Profile differs from the independently reviewed digest.' }
$doc = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
$m = $doc.mapping
if ($m.format -cne 'sandbox-https-json-v1' -or $doc.policyDigest -cnotmatch '^[0-9a-f]{64}$' -or
    $doc.bindingDigest -cnotmatch '^[0-9a-f]{64}$' -or $m.apiOrigin -cnotmatch '^https://[a-z0-9.-]+\.[a-z]{2,63}$' -or
    $doc.maxAmountMinor -notmatch '^[1-9][0-9]{0,15}$' -or
    [DateTimeOffset]::Parse($doc.expiresAt) -le [DateTimeOffset]::UtcNow) { throw 'Invalid or expired approval.' }
if ($SandboxKeyPrefix -notmatch 'test|sandbox|demo' -and $m.apiOrigin -notmatch '^https://(sandbox|test|demo)[.-]') {
  throw 'Use a documented test-only prefix or a dedicated test API hostname.'
}
[string[]]$fields = @($doc.policyDigest,$doc.bindingDigest,$doc.expiresAt,$m.apiOrigin,$m.checkoutPath,$m.lookupPath,
  $m.region,$m.currency,$doc.exponent,$m.unit,$doc.maxAmountMinor,$Merchant,$KnownReference,$m.writeReference,
  $m.writeAmount,$m.writeCurrency,$m.writeEmail,$m.writeRedirect,$m.redirectUrl,$SandboxKeyPrefix)
foreach ($field in $fields) { if ($field -match '[\r\n]') { throw 'Invalid profile field.' } }
if (-not $Install) {
  return [PSCustomObject]@{Provider=$m.providerId; Revision=$doc.revision; PublicFields=$fields}
}
if ($ConfirmedApiOrigin -cne $m.apiOrigin) { throw 'Confirm the exact independently verified test endpoint.' }
$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator access required.' }
$root = 'C:\ProgramData\payswap'
$directory = Get-Item -LiteralPath $root
if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link.' }
$trusted = @('S-1-5-18','S-1-5-32-544')
$rootAcl = Get-Acl -LiteralPath $root
if ($rootAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'Untrusted custodian directory owner.' }
foreach ($rule in $rootAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
  if ($rule.IdentityReference.Value -in $trusted -or $rule.AccessControlType -ne 'Allow' -or
      $rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
  if ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership') {
    throw 'Unsafe custodian directory permissions.'
  }
}
$dest = Join-Path $root ('sandbox-psp-' + $doc.policyDigest + '.bin')
if (Test-Path -LiteralPath $dest) { throw 'Profile already exists. Review and retire the old binding first.' }
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
foreach ($sid in $trusted) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','Allow'))
}
$acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
Add-Type -AssemblyName System.Security
Write-Host ("Reviewed sandbox {0} / {1} / merchant {2} / max {3} {4} minor units" -f $m.providerId,$m.apiOrigin,$Merchant,$doc.maxAmountMinor,$m.currency)
$secure = Read-Host 'Enter only the sandbox bearer key' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  if (-not $secret.StartsWith($SandboxKeyPrefix,[StringComparison]::Ordinal) -or $secret -cnotmatch '^[A-Za-z0-9._~+/=-]{12,512}$') {
    throw 'Unexpected sandbox key format.'
  }
  $stored = @($fields) + $secret
  # Signed no-input credential check and optional account id path follow the key (fields 22 and 23).
  if ($m.PSObject.Properties['credentialCheckPath'] -and $m.credentialCheckPath) {
    $accountId = if ($m.PSObject.Properties['accountIdPath'] -and $m.accountIdPath) { [string]$m.accountIdPath } else { '' }
    $stored = $stored + @([string]$m.credentialCheckPath, $accountId)
  }
  foreach ($field in $stored) { if ($field -match '[\r\n]') { throw 'Invalid profile field.' } }
  $plain = [Text.Encoding]::UTF8.GetBytes(($stored -join [char]10))
  try {
    $blob = [Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
  } finally { [Array]::Clear($plain,0,$plain.Length) }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  $secure.Dispose()
  $secret = $null
}
# Windows PowerShell 5.1 creates this file with its final restrictive ACL atomically.
$stream = [IO.FileStream]::new($dest,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,
  [IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough,$acl)
try { $stream.Write($blob,0,$blob.Length) } finally { $stream.Dispose() }
Write-Host 'Sandbox account provisioned. Connect it through Settings and choose the operations to allow.'
