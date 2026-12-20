# Run from the installed resources folder under the same Windows account as Preview.
# Default is verification only. Never replace an existing service or delete a key.
[CmdletBinding(DefaultParameterSetName='Verify')]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedHelperSha256,
    [Parameter(ParameterSetName='Install')][switch]$Install,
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
$service = Get-PaySwapService
if ($Install) {
    if ($service -or (Test-Path -LiteralPath $state)) {
        throw 'Existing PaySwap service or state directory. Refusing to overwrite it. Verify the matching version separately.'
    }
    if (Get-Process -Name 'ZCode Preview' -ErrorAction SilentlyContinue) { throw 'Quit Preview including the tray, then retry.' }
    & $helper --svc-install --image $image --client-helper $helper
    if ($LASTEXITCODE -ne 0) { throw 'Setup failed. Preserve the existing state and inspect service registration.' }
    $service = Get-PaySwapService
}
if (-not $service) { throw 'Service missing. Use -Install only on a clean Windows test system.' }
$config = Get-Content -Raw -LiteralPath (Join-Path $state 'custodian-config.json') -Encoding UTF8 | ConvertFrom-Json
$expectedCommand = '"' + $serviceImage + '" --svc-run --image "' + $image + '"'
if ($service.StartName -ne 'LocalSystem' -or $service.PathName -ne $expectedCommand -or
    $config.image -ne $image -or $config.clientHelper -ne $helper -or
    $config.userSid -ne $identity.User.Value -or $config.serviceImage -ne $serviceImage -or
    (Get-PaySwapDigest $serviceImage) -ne $hash) {
    throw 'Different version, path, account or service binding. Preserve existing keys. Do not reinstall over it.'
}
if ($Start -and $service.State -eq 'Stopped') { Start-Service -Name $serviceName }
$deadline = [DateTime]::UtcNow.AddSeconds(20)
do {
    $service = Get-PaySwapService
    if ($service.State -eq 'Running' -and (Test-Path -LiteralPath $endpoint -PathType Leaf)) {
        [pscustomobject]$checks
        Write-Host 'Service and installed files match. Launch Preview normally and confirm a masked test account read.'
        return
    }
    Start-Sleep -Milliseconds 300
} while ([DateTime]::UtcNow -lt $deadline)
throw 'Verified service is not ready. If stopped after reboot, use -Start under the original user.'
