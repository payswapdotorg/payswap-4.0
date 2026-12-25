# Disposable Windows runner only. No merchant credentials or provider calls.
[CmdletBinding(DefaultParameterSetName='Upgrade')]
param(
    [Parameter(Mandatory=$true,ParameterSetName='Fresh')][switch]$Fresh,
    [Parameter(Mandatory=$true,ParameterSetName='Upgrade')][string]$ServiceDirectory,
    [Parameter(Mandatory=$true,ParameterSetName='Upgrade')][string]$PreviousDirectory,
    # 25 December：复现原始收款机状态根目录的旧版权限（安装用户 FullControl + 继承 ProgramData 条目），
    # 证明安装器预检在清理前拒绝，再证明经审阅的一次性修复放行后续升级。
    [Parameter(ParameterSetName='Upgrade')][switch]$LegacyStateRootAcl,
    [Parameter(Mandatory=$true,ParameterSetName='Current')][string]$CurrentDirectory,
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
$baseline = @{
    Directory = $ServiceDirectory
    Commit = '4e9690111a4a1f580f9b03986f63ae1dbc0e6161'
    Installer = '0ABC579B62FE744B80FE664D7EF126DEE12B079DA772FF9F82301A9A7DB1C225'
    Helper = 'F07D0031AC999CB79EA642631C50BBCEFF5E4C644317A6BD381B17A2C5753A91'
    Setup = '34CC8648CA6748E56AD7CFED4C4AF6512979F1F91AE3739484DD158AA7961EEC'
}
$previous = @{
    Directory = $PreviousDirectory
    Commit = '79a8dfc3891dcf4deefacd3447197bd2a19e9957'
    Installer = 'ABFB610163CBBA89D324463BB544BA26E4F3FF3484C991422CE9118764A56DFE'
    Helper = 'F5B04687B7076C99574CFA2F04D1494225509382489B5D8E7FD9FA5E08F32FEC'
    Setup = 'DDA96082BB030D7C95614655E22E2A0BF1FF1D819A868690BD4E3AA058DC8381'
}
$currentBuild = @{
    Directory = $CurrentDirectory
    Commit = '7de7ed76d30e8bae66a3934ac996608fa4f0be47'
    Installer = '463B23C088410BFFDF4DC092CAE3859C36A9DA8223160C2BC69251468E069712'
    Helper = 'FE3EDF37EF0C62300D038B22F35A1B5D58C4A430BA9F83BD53DABF379B944867'
    Setup = '000CA03A8D12D35E0522138529717713BE13D4AE4073C0F39B5E7D211FEF3A6A'
}
$candidate = @{
    Directory = $CandidateDirectory
    Commit = '62494a593d9e9b6217773c8ef1fdf4186d71eab8'
    Installer = '878BF52D6403B8D1D602E7F02CCA01C210CAEDD9B57D10DA61A8028288D49C81'
    Helper = '378A6904E1AD1E0FE8749F0FA48E03428E5F1C1369CF48B3F29F73B49725540E'
    Setup = '000CA03A8D12D35E0522138529717713BE13D4AE4073C0F39B5E7D211FEF3A6A'
}
Confirm-Release $candidate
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
function Confirm-NewRegistration {
    # 只接受本次启动后新增且属于该进程的注册记录，禁止复用旧日志。
    $log = Join-Path $state 'custodian-diag.log'
    $oldLines = @(Get-Content -LiteralPath $log -ErrorAction SilentlyContinue).Count
    $app = Start-Process -FilePath (Join-Path $root 'ZCode Preview.exe') -PassThru
    $pattern = 'custodian:register-ok parent=' + $app.Id + '\b'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited) { throw 'Preview exited before registration.' }
        $recent = Get-Content -LiteralPath $log -ErrorAction SilentlyContinue | Select-Object -Skip $oldLines
        if ($recent -match $pattern) {
            Assert-Digest $config $configHash
            if (-not $Fresh) { Assert-Digest $marker $markerHash }
            Write-Host 'New Preview process registered with the verified service. No signed-in payment attempted.'
            return
        }
        Start-Sleep -Seconds 2
    } while ($timer.Elapsed.TotalMinutes -lt 2)
    throw 'No new registration for the launched Preview process.'
}

function Install-NativeService($Release) {
    $env:PREVIEW_TEST_PEER = $peer
    $env:PREVIEW_TEST_IMAGE = Join-Path $root 'ZCode Preview.exe'
    $env:PREVIEW_TEST_NEW = $Release.Helper
    $provision = @'
$ErrorActionPreference = 'Stop'
if ((Get-ExecutionPolicy) -ne 'Restricted') { throw 'Wrong effective policy' }
& $env:PREVIEW_TEST_PEER --svc-install --image $env:PREVIEW_TEST_IMAGE
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $env:PREVIEW_TEST_PEER --svc-verify --expected-helper-sha256 $env:PREVIEW_TEST_NEW
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ((Get-ExecutionPolicy) -ne 'Restricted') { throw 'Child policy changed' }
exit 0
'@
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -Command $provision
    if ($LASTEXITCODE -ne 0) { throw "Native first-time setup failed with exit $LASTEXITCODE" }
    Assert-Digest $binary $Release.Helper
}

# 原检查在允许脚本的宿主中首次安装。单独的空白 runner 验证实际受限策略下的原生入口。
if ($Fresh) {
    Install-Preview $candidate
    $policyBefore = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
    Install-NativeService $candidate
    $configHash = (Get-FileHash -LiteralPath $config).Hash
    if ((Get-Service -Name $service).Status -ne 'Running') { throw 'First start failed' }
    Write-Host 'Native first-time provisioning and verification passed under Restricted.'
    Stop-Service -Name $service -ErrorAction Stop
    if ((Get-Service -Name $service).Status -ne 'Stopped') { throw 'Expected a stopped service' }
    $resume = @'
$ErrorActionPreference = 'Stop'
if ((Get-ExecutionPolicy) -ne 'Restricted') { throw 'Wrong effective policy' }
& $env:PREVIEW_TEST_PEER --svc-start --expected-helper-sha256 $env:PREVIEW_TEST_NEW
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $env:PREVIEW_TEST_PEER --svc-verify --expected-helper-sha256 $env:PREVIEW_TEST_NEW
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ((Get-ExecutionPolicy) -ne 'Restricted') { throw 'Child policy changed' }
exit 0
'@
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -Command $resume
    if ($LASTEXITCODE -ne 0) { throw "Native restart failed with exit $LASTEXITCODE" }
    Assert-Digest $binary $candidate.Helper
    Assert-Digest $config $configHash
    if ((Get-Service -Name $service).Status -ne 'Running') { throw 'Service did not restart' }
    $policyAfter = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
    if ($policyAfter -ne $policyBefore) { throw 'Parent execution policy changed' }
    Write-Host 'Native restart and verification passed under Restricted. Original binding preserved.'
    Confirm-NewRegistration
    return
}

# 已登记工程机的桌面与服务同代且在线，不能把旧机的三代混合场景当成这条升级的证据。
$runningUpgrade = $PSCmdlet.ParameterSetName -eq 'Current'
if ($runningUpgrade) {
    $baseline = $currentBuild
    $previous = $currentBuild
    Confirm-Release $currentBuild
    if ($candidate.Helper -eq $currentBuild.Helper) { throw 'Need a distinct upgrade candidate.' }
    Write-Host 'Engineering installation and replacement match the reviewed builds.'
} else {
    Confirm-Release $baseline
    Confirm-Release $previous
    if (@(@($baseline.Helper,$previous.Helper,$candidate.Helper) | Select-Object -Unique).Count -ne 3) {
        throw 'Need three distinct helper versions.'
    }
    Write-Host 'All three retained installers match the reviewed builds.'
}

Install-Preview $baseline
if ($runningUpgrade) {
    Install-NativeService $baseline
} else {
    & $setup -ExpectedHelperSha256 $baseline.Helper -Install
    Assert-Digest $binary $baseline.Helper
}
$configHash = (Get-FileHash -LiteralPath $config).Hash
New-Item -ItemType Directory -Path $profilePath -Force | Out-Null
$marker = Join-Path $profilePath 'payswap-upgrade-test.txt'
[IO.File]::WriteAllText($marker, [Guid]::NewGuid().ToString('N'))
$markerHash = (Get-FileHash -LiteralPath $marker).Hash

$initialStatus = if ($runningUpgrade) { 'Running' } else { 'Stopped' }
if (-not $runningUpgrade) { Stop-Service -Name $service -ErrorAction Stop }
function Assert-OriginalState {
    if ((Get-Service -Name $service).Status -ne $initialStatus) { throw 'Unexpected original service state' }
    Assert-Digest $binary $baseline.Helper
    Assert-Digest $config $configHash
    Assert-Digest $marker $markerHash
}
if (-not $runningUpgrade) { Install-Preview $previous }
Assert-OriginalState
function Invoke-ExpectingStderr([scriptblock]$Native) {
    # 局部变量不得叫 $previous：scriptblock 在本函数作用域内调用，PowerShell
    # 动态作用域会让 $previous 遮蔽脚本作用域的发布版 pin（CI run 51058802275
    # 报 The property 'Helper' cannot be found —— 命中的是本函数的字符串局部）。
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Native } finally { $ErrorActionPreference = $savedPreference }
}
$policyBefore = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
if (-not $runningUpgrade) {
    $refusedOutput = Invoke-ExpectingStderr { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -File $setup -ExpectedHelperSha256 $previous.Helper -Upgrade -ExpectedCurrentSha256 $baseline.Helper 2>&1 } | Out-String
    if ($LASTEXITCODE -eq 0) { throw 'Restricted policy unexpectedly allowed the setup script' }
    if ($refusedOutput -notmatch 'running scripts is disabled|not digitally signed|cannot be loaded') { throw 'Unexpected script refusal' }
    Assert-OriginalState
    Write-Host 'Restricted refused the intermediate setup. Original stopped service, binding and profile preserved.'
}

# 25 December：原始收款机的状态根目录没有任何显式条目 —— 全部继承自 C:\ProgramData，其中含安装用户
# 的 FullControl（它是文件夹所有者）。托管复现从未带有它。安装器的自带预检必须在清理前拒绝；经审阅的
# 一次性修复把它重建为原生 --svc-install 的受支持形态（阻断继承；SYSTEM/Administrators 完全控制；
# 安装用户仅此文件夹 ReadAndExecute），其后升级照常进行。
if ($LegacyStateRootAcl) {
    $installingUser = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $sidType = [Security.Principal.SecurityIdentifier]
    $stateParent = Split-Path $state -Parent
    # 清空显式条目并恢复继承，再把一条可继承的安装用户 FullControl 放到父目录：
    # 状态根目录得到的因此是**继承**条目（显式条目数为 0），与原始收款机一致。
    $legacy = Get-Acl -LiteralPath $state
    foreach ($group in @($legacy.GetAccessRules($true, $false, $sidType) | Group-Object { $_.IdentityReference.Value })) {
        $legacy.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new($group.Name))
    }
    $legacy.SetAccessRuleProtection($false, $false)
    Set-Acl -LiteralPath $state -AclObject $legacy
    $parentAcl = Get-Acl -LiteralPath $stateParent
    $parentAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $installingUser,
        [Security.AccessControl.FileSystemRights]::FullControl,
        [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit,
        [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow))
    Set-Acl -LiteralPath $stateParent -AclObject $parentAcl
    $candidateInstaller = Join-Path $candidate.Directory 'ZCode Preview-3.17.2-win-x64.exe'
    $refused = Start-Process -FilePath $candidateInstaller -ArgumentList "/S /D=$root" -PassThru -Wait
    if ($refused.ExitCode -ne 3) { throw "Expected the precheck to refuse the unprotected state root, exit $($refused.ExitCode)" }
    Assert-Digest $peer $previous.Helper
    Assert-OriginalState
    Write-Host 'Precheck refused the legacy state-root permission before cleanup.'
    $repairScript = Join-Path $PSScriptRoot 'repair-state-root-acl.ps1'
    $repairReport = (& $repairScript -State $state | Out-String).Trim()
    if ($repairReport -notmatch '^state-root-acl:nonconform count=[1-9]\d* foreign=0 deny=0 explicit=0 protected=False$') { throw "Unexpected repair report: $repairReport" }
    Assert-OriginalState
    $repairResult = (& $repairScript -State $state -Apply | Out-String).Trim()
    if ($repairResult -notmatch '^state-root-acl:repaired count=[1-9]\d* foreign=0 deny=0 explicit=0 protected=False$') { throw "Unexpected repair result: $repairResult" }
    Assert-OriginalState
    Write-Host ('Reviewed repair restored the supported state-root permission (' + $repairResult + '). Original service, binding and profile preserved.')
}

# 不依赖旧桌面是否有预检标记。并发部署必须在旧桌面清理之前被新版安装器拒绝。
$lock = Join-Path $state 'svc-bin\setup.lock'
$held = [IO.File]::Open($lock, 'CreateNew', 'ReadWrite', 'None')
try {
    $file = Join-Path $candidate.Directory 'ZCode Preview-3.17.2-win-x64.exe'
    $denied = Start-Process -FilePath $file -ArgumentList "/S /D=$root" -PassThru -Wait
    if ($denied.ExitCode -ne 3) { throw 'Expected installer refusal on concurrent maintenance' }
    Assert-Digest $peer $previous.Helper
    Assert-Digest $setup $previous.Setup
    Assert-OriginalState
} finally { $held.Dispose(); Remove-Item -LiteralPath $lock }
Write-Host 'Incoming installer rejected contention before replacing the older desktop.'
Install-Preview $candidate
Assert-OriginalState

# 子进程实际用 Restricted 执行原生恢复。不要退回 Actions 宿主下的脚本路径。
$env:PREVIEW_TEST_PEER = $peer
$env:PREVIEW_TEST_NEW = $candidate.Helper
$env:PREVIEW_TEST_OLD = $baseline.Helper
$commands = @'
$ErrorActionPreference = 'Stop'
if ((Get-ExecutionPolicy) -ne 'Restricted') { throw 'Wrong effective policy' }
& $env:PREVIEW_TEST_PEER --svc-upgrade --expected-helper-sha256 $env:PREVIEW_TEST_NEW --expected-current-sha256 $env:PREVIEW_TEST_OLD
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $env:PREVIEW_TEST_PEER --svc-verify --expected-helper-sha256 $env:PREVIEW_TEST_NEW
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ((Get-ExecutionPolicy) -ne 'Restricted') { throw 'Child policy changed' }
exit 0
'@
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -Command $commands
if ($LASTEXITCODE -ne 0) { throw "Restricted native recovery failed with exit $LASTEXITCODE" }
if ((Get-Service -Name $service).Status -ne 'Running') { throw 'Service failed to start' }
Assert-Digest $binary $candidate.Helper
Assert-Digest $config $configHash
Assert-Digest $marker $markerHash
$policyAfter = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
if ($policyAfter -ne $policyBefore) { throw 'Parent execution policy changed' }
Write-Host 'Native recovery and verification passed under Restricted. Binding and profile marker preserved.'
if ($LegacyStateRootAcl) {
    $conform = (& (Join-Path $PSScriptRoot 'repair-state-root-acl.ps1') -State $state | Out-String).Trim()
    if ($conform -ne 'state-root-acl:conform') { throw "State-root permission regressed after the upgrade: $conform" }
    Write-Host 'State-root permission conforms after the upgrade.'
}

Confirm-NewRegistration
