# Reviewed one-time repair for a custodian state root left in a legacy permission state.
#
# P8 Windows MVP, 25 December 2026. On the original payment PC the installer's bundled precheck
# refused before cleanup (installer exit 3, helper exit 2, svc-maint-unprotected-path). The state
# root C:\ProgramData\payswap carries no explicit entry at all. It inherits everything from
# C:\ProgramData, including a FullControl entry for the installing user, which is the folder owner.
# The native audit tolerates inherited entries on the state root only when they are inherit-only
# or hold no destructive right. The supported shape from the native --svc-install is a protected
# DACL: SYSTEM and Administrators full control on this folder, subfolders and files, and the
# installing user ReadAndExecute on this folder only. No maintenance command re-asserts it.
#
# Laws (normative):
# 1. "conform" means exactly what the native audit accepts on the state root. Report mode applies
#    that audit to explicit and inherited entries and changes nothing.
# 2. Apply only when the audit fails and the failure is fully explained: every offending entry is
#    an Allow for the installing user, and the root has no Deny entry. Anything else is refused.
# 3. Apply rebuilds the DACL to the supported shape: explicit entries cleared, inheritance blocked,
#    SYSTEM and Administrators full control, the installing user ReadAndExecute on this folder only.
#    The owner is not changed. Binding, key slots, service image and ledger are not opened.
# 4. Verify by repeating the audit. Never exit the caller's process.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$State,
    [switch]$Apply
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$systemSid = 'S-1-5-18'
$administratorsSid = 'S-1-5-32-544'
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
$all = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
$explicit = @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))
$denied = @($all | Where-Object { $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny })
# 与原生 AssertProtectedPath 的状态根目录判据逐条相同：Allow 且非 SYSTEM/Administrators，
# 既非继承-only 又含破坏性权利的条目才构成拒绝。
$offending = @($all | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        $_.IdentityReference.Value -ne $systemSid -and $_.IdentityReference.Value -ne $administratorsSid -and
        (($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) -and
        (($_.FileSystemRights -band $destructive) -ne 0)
    })
$shape = ' count=' + $offending.Count + ' foreign=' + @($offending | Where-Object { $_.IdentityReference.Value -ne $userSid }).Count +
    ' deny=' + $denied.Count + ' explicit=' + $explicit.Count + ' protected=' + $acl.AreAccessRulesProtected
if ($offending.Count -eq 0) {
    Write-Output 'state-root-acl:conform'
    return
}
if (-not $Apply) {
    Write-Output ('state-root-acl:nonconform' + $shape)
    return
}
$foreign = @($offending | Where-Object { $_.IdentityReference.Value -ne $userSid })
# 法则 2：只有「全部冒犯条目都是安装用户的 Allow、且没有 Deny」才是已识别的旧版形态。
if ($foreign.Count -ne 0) { throw ('A destructive entry belongs to another identity (' + $foreign.Count + ' entries).') }
if ($denied.Count -ne 0) { throw ('The state root carries ' + $denied.Count + ' Deny entries.') }
if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Applying the repair requires an administrator.'
}
# 法则 3：重建为原生 --svc-install 的受支持形态。只动 DACL 与继承开关，不改所有者。
$rebuilt = Get-Acl -LiteralPath $State
foreach ($group in @($rebuilt.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Group-Object { $_.IdentityReference.Value })) {
    $rebuilt.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new($group.Name))
}
$rebuilt.SetAccessRuleProtection($true, $false)
$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
foreach ($sid in @($systemSid, $administratorsSid)) {
    $rebuilt.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid),
            [Security.AccessControl.FileSystemRights]::FullControl, $inherit,
            [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
}
$rebuilt.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new($userSid),
        [Security.AccessControl.FileSystemRights]::ReadAndExecute, [Security.AccessControl.AccessControlType]::Allow))
Set-Acl -LiteralPath $State -AclObject $rebuilt
# 法则 4：按同一审计复核。
$after = @((Get-Acl -LiteralPath $State).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        $_.IdentityReference.Value -ne $systemSid -and $_.IdentityReference.Value -ne $administratorsSid -and
        (($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) -and
        (($_.FileSystemRights -band $destructive) -ne 0)
    })
if ($after.Count -ne 0) { throw ('The audit still refuses the state root after the repair (' + $after.Count + ' entries).') }
Write-Output ('state-root-acl:repaired' + $shape)
