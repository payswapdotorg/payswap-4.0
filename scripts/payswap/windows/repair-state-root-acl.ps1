# Reviewed one-time repair for a custodian state root provisioned by an earlier generation.
#
# P8 Windows MVP, 25 December 2026. The original payment PC's installer upgrade was refused
# by its own bundled precheck (installer exit 3, helper exit 2, svc-maint-unprotected-path):
# C:\ProgramData\payswap granted the installing user FullControl through an explicit ACE and
# inherited the ProgramData entries. The supported shape from the native --svc-install is a
# protected DACL holding SYSTEM and Administrators full control plus the user ReadAndExecute.
# No maintenance command re-asserts the state root, so this is the only supported repair.
#
# Laws (normative):
# 1. Exactly one change: the installing user's destructive ACE on the state root becomes
#    ReadAndExecute, this folder only. Nothing else is added, removed or rewritten.
# 2. Refuse anything not recognised: no destructive user ACE, more than one, a missing state
#    root or a non-admin caller. Never guess which entry to change.
# 3. Touch the folder's permissions only. Binding, key slots, service image and ledger are
#    not opened for writing and stay byte-identical; the caller verifies their digests.
# 4. Inherited entries are left alone. The precheck already tolerates the non-destructive ones
#    on the state root, and widening this repair would exceed what the refusal established.
# 5. Without -Apply this script only reports. It never exits the caller's process.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$State,
    [switch]$Apply
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$destructive = [Security.AccessControl.FileSystemRights]::Delete -bor
    [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
    [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
    [Security.AccessControl.FileSystemRights]::TakeOwnership

if (-not (Test-Path -LiteralPath $State -PathType Container)) { throw 'State root is missing.' }
if (((Get-Item -LiteralPath $State -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'State root is a reparse point.'
}
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = Get-Acl -LiteralPath $State
# 与原生 AssertProtectedPath 同一判据：仅显式 ACE 中属于安装用户且含破坏性权利的条目。
$offending = @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        $_.IdentityReference.Value -eq $userSid -and
        ($_.FileSystemRights -band $destructive) -ne 0
    })
if ($offending.Count -eq 0) {
    Write-Output 'state-root-acl:conform'
    return
}
if (-not $Apply) {
    Write-Output ('state-root-acl:nonconform count=' + $offending.Count)
    return
}
if ($offending.Count -ne 1) { throw ('Expected exactly one destructive rule for the installing user, found ' + $offending.Count + '.') }
if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Applying the repair requires an administrator.'
}
# 法则 1：只改这一条 —— 原样移除后，以受支持形态（仅此文件夹、ReadAndExecute）加回。
foreach ($rule in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) {
    if ($rule.IdentityReference.Value -eq $userSid -and
        ($rule.FileSystemRights -band $destructive) -ne 0 -and
        $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) {
        [void]$acl.RemoveAccessRuleSpecific($rule)
    }
}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($userSid),
        [Security.AccessControl.FileSystemRights]::ReadAndExecute,
        [Security.AccessControl.AccessControlType]::Allow))
Set-Acl -LiteralPath $State -AclObject $acl
$remaining = @((Get-Acl -LiteralPath $State).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        $_.IdentityReference.Value -eq $userSid -and
        ($_.FileSystemRights -band $destructive) -ne 0
    })
if ($remaining.Count -ne 0) { throw 'The destructive rule is still present after the repair.' }
Write-Output 'state-root-acl:repaired'
