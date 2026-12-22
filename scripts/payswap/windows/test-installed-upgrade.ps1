# Disposable Windows runner only. No merchant credentials or provider calls.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$PreviousDirectory,
    [Parameter(Mandatory=$true)][string]$CandidateDirectory
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$state = 'C:\ProgramData\payswap'
$root = Join-Path $env:RUNNER_TEMP 'PaySwap existing installation\ZCode Preview'
$profilePath = Join-Path $env:APPDATA 'ZCode Preview'
$service = 'PayswapCustodianSvc'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    (Test-Path -LiteralPath $state) -or (Test-Path -LiteralPath $root) -or
    (Test-Path -LiteralPath $profilePath) -or (Get-Service -Name $service -ErrorAction SilentlyContinue) -or
    (Get-Process -Name 'ZCode Preview' -ErrorAction SilentlyContinue)) {
    throw 'Requires an empty GitHub-hosted Windows runner.'
}

function Assert-Digest([string]$Path, [string]$Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw 'File does not match the reviewed release digest.'
    }
}
function Confirm-Release($Release) {
    $info = Get-Content -LiteralPath (Join-Path $Release.Directory 'windows-preview.json') -Raw | ConvertFrom-Json
    if ($info.commit -ne $Release.Commit -or $info.installerSha256 -ne $Release.Installer -or
        $info.helperSha256 -ne $Release.Helper -or $info.setupSha256 -ne $Release.Setup -or
        $info.file -ne 'ZCode Preview-3.17.2-win-x64.exe') { throw 'Wrong preview artifact.' }
    Assert-Digest (Join-Path $Release.Directory $info.file) $Release.Installer
}
$previous = @{
    Directory = $PreviousDirectory
    Commit = '79a8dfc3891dcf4deefacd3447197bd2a19e9957'
    Installer = 'ABFB610163CBBA89D324463BB544BA26E4F3FF3484C991422CE9118764A56DFE'
    Helper = 'F5B04687B7076C99574CFA2F04D1494225509382489B5D8E7FD9FA5E08F32FEC'
    Setup = 'DDA96082BB030D7C95614655E22E2A0BF1FF1D819A868690BD4E3AA058DC8381'
}
$candidate = @{
    Directory = $CandidateDirectory
    Commit = '239688cdf1bd93b3001dccddc11f84b24cc1fbfa'
    Installer = '661635B2BE5810E17004F2C15AD3D47937B373F95906EE45AD9052BEC5DABE0F'
    Helper = '61F94ED0725570F999B972FC80234A54A3AAD39F24ED02A6CD9153C9071B2EBD'
    Setup = '000CA03A8D12D35E0522138529717713BE13D4AE4073C0F39B5E7D211FEF3A6A'
}
Confirm-Release $previous
Confirm-Release $candidate
if ($previous.Helper -eq $candidate.Helper) { throw 'Need two different helper versions.' }
Write-Host 'Both retained installers match the reviewed builds.'

$setup = Join-Path $root 'resources\PaySwap-Setup.ps1'
$peer = Join-Path $root 'resources\payswap-broker-peer\payswap-broker-peer-helper.exe'
$binary = Join-Path $state 'svc-bin\payswap-custodian-svc.exe'
$config = Join-Path $state 'custodian-config.json'
function Install-Preview($Release) {
    $file = Join-Path $Release.Directory 'ZCode Preview-3.17.2-win-x64.exe'
    $installer = Start-Process -FilePath $file -ArgumentList "/S /D=$root" -PassThru -Wait
    if ($installer.ExitCode -ne 0) { throw 'NSIS installation failed.' }
    Assert-Digest $setup $Release.Setup
    Assert-Digest $peer $Release.Helper
}
Install-Preview $previous
& $setup -ExpectedHelperSha256 $previous.Helper -Install
Assert-Digest $binary $previous.Helper
$configHash = (Get-FileHash -LiteralPath $config).Hash
New-Item -ItemType Directory -Path $profilePath -Force | Out-Null
$marker = Join-Path $profilePath 'payswap-upgrade-test.txt'
[IO.File]::WriteAllText($marker, [Guid]::NewGuid().ToString('N'))
$markerHash = (Get-FileHash -LiteralPath $marker).Hash

# 同一安装目录原位更新。先核实 NSIS 未改动旧服务和用户数据，再执行受保护的服务升级。
Install-Preview $candidate
Assert-Digest $binary $previous.Helper
Assert-Digest $config $configHash
Assert-Digest $marker $markerHash
# 2026-12-22 deployment-gap regression: in the mixed state (candidate desktop
# + previous service) under a Restricted effective policy, the old deployment
# entry is refused before any upgrade code runs and the refusal does not touch
# the protected service -- matching the 2026-12-21 real-PC observation. The
# policy demonstration is identical before and after. The protected upgrade
# then proceeds as before.
# PS 5.1 pitfall (custodian-upgrade CI run 51034495267): with $ErrorActionPreference=Stop
# and the Actions host redirecting stderr, a native child's stderr lines are wrapped into
# NativeCommandError terminating records and thrown before the exit-code assertions run.
# The regression's native calls are SUPPOSED to produce stderr tokens / refusal
# text. This wrapper drops to Continue only for the call; exit-code and text
# assertions are unaffected and everything outside keeps Stop.
function Invoke-ExpectingStderr([scriptblock]$Native) {
    # 局部变量不得叫 $previous：scriptblock 在本函数作用域内调用，PowerShell
    # 动态作用域会让 $previous 遮蔽脚本作用域的发布版 pin（CI run 51058802275
    # 报 The property 'Helper' cannot be found —— 命中的是本函数的字符串局部）。
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Native } finally { $ErrorActionPreference = $savedPreference }
}
$policyBefore = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
$refusedOutput = Invoke-ExpectingStderr { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -File $setup -ExpectedHelperSha256 $candidate.Helper -Upgrade -ExpectedCurrentSha256 $previous.Helper 2>&1 } | Out-String
if ($LASTEXITCODE -eq 0) { throw 'Restricted policy unexpectedly allowed the setup script' }
if ($refusedOutput -notmatch 'running scripts is disabled|not digitally signed|cannot be loaded') { throw "Unexpected refusal output: $refusedOutput" }
Assert-Digest $binary $previous.Helper
Assert-Digest $config $configHash
Assert-Digest $marker $markerHash
$policyAfter = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
if ($policyAfter -ne $policyBefore) { throw 'Effective execution policy changed' }
& $setup -ExpectedHelperSha256 $candidate.Helper -Upgrade -ExpectedCurrentSha256 $previous.Helper
& $setup -ExpectedHelperSha256 $candidate.Helper
Assert-Digest $binary $candidate.Helper
Assert-Digest $config $configHash
Assert-Digest $marker $markerHash
Write-Host 'In-place desktop and service upgrades preserved binding and profile marker.'

# 只接受本次启动后新增且属于该进程的注册记录，禁止复用旧日志。
$log = Join-Path $state 'custodian-diag.log'
$oldLines = @(Get-Content -LiteralPath $log -ErrorAction SilentlyContinue).Count
$app = Start-Process -FilePath (Join-Path $root 'ZCode Preview.exe') -PassThru
$pattern = 'custodian:register-ok parent=' + $app.Id + '\b'
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
    if ($app.HasExited) { throw 'Upgraded Preview exited before registration.' }
    $recent = Get-Content -LiteralPath $log -ErrorAction SilentlyContinue | Select-Object -Skip $oldLines
    if ($recent -match $pattern) {
        Assert-Digest $config $configHash
        Assert-Digest $marker $markerHash
        Write-Host 'New Preview process registered with the upgraded service. No signed-in payment attempted.'
        return
    }
    Start-Sleep -Seconds 2
} while ($timer.Elapsed.TotalMinutes -lt 2)
throw 'No new registration for the upgraded Preview process.'
