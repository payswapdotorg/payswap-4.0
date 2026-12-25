# Run from installed resources, elevated as the same Windows user as Preview.
# Verify by default. -Install is for an empty PC. -Upgrade changes only the
# protected service image and requires both trusted digests. Never remove keys.
# PaySwap-Native-Deployment-Entry: resources\payswap-broker-peer\payswap-broker-peer-helper.exe --svc-verify --precheck
# 2026-12-22 deployment gap: on client hosts whose effective execution policy is
# Restricted (all scopes Undefined), Windows refuses to load this script before any
# upgrade code runs. The marker above lets the installer run the installed helper's
# --svc-verify --precheck before replacing Preview; --svc-upgrade / --svc-verify /
# --svc-start are the policy-independent deployment route for such hosts (same
# guarantees; see windows-payment-journeys.md#fresh-windows-x64-setup).
[CmdletBinding(DefaultParameterSetName='Verify')]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedHelperSha256,
    [Parameter(ParameterSetName='Install')][switch]$Install,
    [Parameter(Mandatory=$true,ParameterSetName='Upgrade')][switch]$Upgrade,
    [Parameter(Mandatory=$true,ParameterSetName='Upgrade')][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedCurrentSha256,
    [Parameter(ParameterSetName='Start')][switch]$Start
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open an elevated PowerShell under the same Windows user who runs Preview.'
}
$root = Split-Path -Parent $PSScriptRoot
$image = Join-Path $root 'ZCode Preview.exe'
$peer = Join-Path $PSScriptRoot 'payswap-broker-peer'
$helper = Join-Path $peer 'payswap-broker-peer-helper.exe'
$plugin = Join-Path $PSScriptRoot 'glm\packages\payswap-plugin'
$cli = Join-Path $PSScriptRoot 'glm\zcode.cjs'
$server = Join-Path $plugin 'dist\server.mjs'
$state = 'C:\ProgramData\payswap'
$serviceImage = Join-Path $state 'svc-bin\payswap-custodian-svc.exe'
$serviceName = 'PayswapCustodianSvc'
$endpoint = Join-Path $state 'custodian-endpoint.json'
function Get-PaySwapDigest([string]$File) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw 'Incomplete installation. Check the release bundle.' }
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash
}
function Get-PaySwapService {
    Get-CimInstance -ClassName Win32_Service -Filter "Name='PayswapCustodianSvc'"
}
$manifest = Get-Content -Raw -LiteralPath (Join-Path $peer 'manifest.json') | ConvertFrom-Json
$pluginInfo = Get-Content -Raw -LiteralPath (Join-Path $plugin '.zcode-plugin\plugin.json') | ConvertFrom-Json
$hash = Get-PaySwapDigest $helper
if ($manifest.version -ne 1 -or $manifest.target -ne 'win-x64' -or
    $manifest.helper.binaryName -ne (Split-Path -Leaf $helper) -or
    $manifest.helper.sha256 -ne $hash -or $ExpectedHelperSha256 -ne $hash) {
    throw 'Unexpected helper or release digest. No service changes made.'
}
$checks = [ordered]@{
    PreviewSha256 = Get-PaySwapDigest $image
    HelperSha256 = $hash
    CliSha256 = Get-PaySwapDigest $cli
    PluginVersion = $pluginInfo.version
    PluginSha256 = Get-PaySwapDigest $server
}
$serviceDir = Split-Path -Parent $serviceImage
$configPath = Join-Path $state 'custodian-config.json'
$expectedCommand = '"' + $serviceImage + '" --svc-run --image "' + $image + '"'
$timeout = [TimeSpan]::FromSeconds(20)

function Assert-ProtectedPath([string]$Path) {
    if (([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Unexpected link in custodian storage.'
    }
    $acl = Get-Acl -LiteralPath $Path
    $trusted = @('S-1-5-18','S-1-5-32-544')
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or $trusted -contains $rule.IdentityReference.Value) { continue }
        # 旧版根目录可继承 ProgramData 的读取权限，但不得允许替换受保护子项。
        if ($Path -eq $state) {
            if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
            $unsafe = [Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
            if (-not ($rule.FileSystemRights -band $unsafe)) { continue }
        }
        throw 'Unexpected permissions on protected custodian storage.'
    }
}
function Assert-Binding {
    $current = Get-PaySwapService
    if (-not $current -or $current.StartName -ne 'LocalSystem' -or $current.PathName -ne $expectedCommand) {
        throw 'Unexpected service binding. Preserve existing keys and inspect the registered service.'
    }
    foreach ($path in @($state,$serviceDir,$serviceImage,$configPath)) { Assert-ProtectedPath $path }
    # 原生读取器匹配紧凑 JSON 标记。重写为缩进 JSON 会丢失用户和客户端绑定。
    $raw = [IO.File]::ReadAllText($configPath)
    $config = $raw | ConvertFrom-Json
    if ($config.image -ne $image -or $config.clientHelper -ne $helper -or
        $config.userSid -ne $identity.User.Value -or $config.serviceImage -ne $serviceImage -or
        -not $raw.Contains('"userSid":"' + $config.userSid + '"') -or
        -not $raw.Contains('"clientHelper":"' + $config.clientHelper.Replace('\','\\') + '"')) {
        throw 'Unexpected service binding. Use the original account and Preview directory.'
    }
    $current
}
function Assert-AppClosed {
    if (Get-Process -Name 'ZCode Preview' -ErrorAction SilentlyContinue) {
        throw 'Quit Preview including the tray, then retry.'
    }
}
function Get-EndpointStamp {
    if (-not [IO.File]::Exists($endpoint)) { return $null }
    if ([IO.File]::GetAttributes($endpoint) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected endpoint link.' }
    # 服务每次启动生成新端点，不把上次遗留的文件当作就绪证据，不输出端点内容。
    try {
        if ([IO.File]::ReadAllText($endpoint) -cmatch '^\{"pipe":"payswap-custodian-v1","token":"[a-f0-9]{64}"\}$') {
            return [IO.File]::GetLastWriteTimeUtc($endpoint).Ticks
        }
    } catch [IO.IOException] { return $null }
}
function Confirm-Service([string]$Digest, [bool]$StartIfStopped) {
    $current = Assert-Binding
    if ((Get-PaySwapDigest $serviceImage) -ne $Digest) { throw 'Unexpected installed service digest.' }
    $before = $null
    if ($current.State -eq 'Stopped') {
        if (-not $StartIfStopped) { throw 'Verified service stopped. Use -Start under the original user.' }
        $before = Get-EndpointStamp
        (Get-Service -Name $serviceName).Start()
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $current = Get-PaySwapService
        if ($current.State -eq 'Running') {
            $stamp = Get-EndpointStamp
            if ($stamp -and $stamp -ne $before) {
                $verified = Assert-Binding
                if ($verified.State -ne 'Running' -or $verified.ProcessId -ne $current.ProcessId -or
                    (Get-PaySwapDigest $serviceImage) -ne $Digest) { throw 'Service changed during verification.' }
                return
            }
        }
        Start-Sleep -Milliseconds 250
    } while ($timer.Elapsed -lt $timeout)
    throw 'Service failed to publish a ready endpoint before the deadline.'
}
function Stop-Custodian {
    $controller = Get-Service -Name $serviceName
    if ($controller.Status -eq 'StartPending') { $controller.WaitForStatus('Running', $timeout) }
    if ($controller.Status -eq 'Running') {
        if ($controller.DependentServices.Count) { throw 'Unexpected dependent services.' }
        $controller.Stop()
    }
    $controller.WaitForStatus('Stopped', $timeout)
    # 服务状态先变为 Stopped，原进程仍可能短暂持有映像。等待解锁，绝不强杀。
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $probe = [IO.File]::Open($serviceImage, 'Open', 'ReadWrite', 'None')
            $probe.Dispose()
            return
        } catch [IO.IOException] { Start-Sleep -Milliseconds 200 }
    } while ($timer.Elapsed -lt $timeout)
    throw 'Service image still locked after stop.'
}
function Invoke-CustodianUpgrade {
    Assert-AppClosed
    $initial = Assert-Binding
    if ($initial.State -notin @('Running','Stopped')) { throw 'Wait for the service transition to finish.' }
    if ((Get-PaySwapDigest $serviceImage) -ne $ExpectedCurrentSha256) { throw 'Unexpected previous service digest.' }
    $originalConfig = Get-PaySwapDigest $configPath
    $wasRunning = $initial.State -eq 'Running'
    $swap = $hash -ne $ExpectedCurrentSha256
    $stage = Join-Path $serviceDir ([Guid]::NewGuid().ToString('N') + '.stage')
    $backup = $stage + '.previous'
    if ($swap) {
        [IO.File]::Copy($helper,$stage,$false)
        Set-Acl -LiteralPath $stage -AclObject (Get-Acl -LiteralPath $serviceImage)
        Assert-ProtectedPath $stage
        if ((Get-PaySwapDigest $stage) -ne $hash) { throw 'Staged helper digest mismatch.' }
    }
    Assert-AppClosed
    # 停止、替换、重启和最终核验属于同一次升级。任一步失败都恢复先前服务状态。
    try {
        if ($swap) {
            Stop-Custodian
            if ((Get-PaySwapDigest $serviceImage) -ne $ExpectedCurrentSha256) { throw 'Service image changed.' }
            [IO.File]::Replace($stage,$serviceImage,$backup)
            if ((Get-PaySwapDigest $backup) -ne $ExpectedCurrentSha256) { throw 'Unexpected backup digest.' }
        }
        Confirm-Service $hash $true
        if ((Get-PaySwapDigest $configPath) -ne $originalConfig) { throw 'Configuration changed during upgrade.' }
    } catch {
        $failure = $_.Exception.Message
        try {
            $null = Assert-Binding
            if ([IO.File]::Exists($backup)) {
                if ((Get-PaySwapDigest $backup) -ne $ExpectedCurrentSha256) { throw 'Invalid rollback image.' }
                Stop-Custodian
                [IO.File]::Replace($backup,$serviceImage,$stage)
            } elseif (-not $wasRunning) {
                Stop-Custodian
            }
            if ((Get-PaySwapDigest $serviceImage) -ne $ExpectedCurrentSha256 -or
                (Get-PaySwapDigest $configPath) -ne $originalConfig) { throw 'Rollback verification failed.' }
            if ($wasRunning) { Confirm-Service $ExpectedCurrentSha256 $true }
            if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
        } catch {
            throw "Rollback incomplete. Preserve service files for recovery. $($_.Exception.Message) Original error: $failure"
        }
        throw "Upgrade failed and was rolled back. Original error: $failure"
    }
    if ($swap) { Write-Host "Previous verified service image retained at $backup" }
}

$service = Get-PaySwapService
if ($Install) {
    if ($service -or (Test-Path -LiteralPath $state)) {
        throw 'Existing PaySwap service or state directory. Refusing to overwrite it. Review the in-place upgrade procedure.'
    }
    Assert-AppClosed
    & $helper --svc-install --image $image --client-helper $helper
    if ($LASTEXITCODE -ne 0) { throw 'Setup failed. Preserve existing state and inspect service registration.' }
} elseif (-not $service) {
    throw 'Service missing. Use -Install only on a clean Windows test system.'
}
if ($Upgrade -or $Start) {
    $null = Assert-Binding
    $lockPath = Join-Path $serviceDir 'setup.lock'
    $lock = [IO.FileStream]::new($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    try {
        if ($Upgrade) { Invoke-CustodianUpgrade }
        else { Confirm-Service $hash $true }
    } finally { $lock.Dispose() }
} else {
    Confirm-Service $hash $false
}
[pscustomobject]$checks
Write-Host 'Service and installed files match. Launch Preview normally and confirm a masked test account read.'
