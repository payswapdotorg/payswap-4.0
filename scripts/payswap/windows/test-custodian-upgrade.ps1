# Disposable Windows CI only. Real SCM + two independent builds of the shipping helper.
# The inert app resources below are path fixtures. The installer job runs real Preview.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$state = 'C:\ProgramData\payswap'
$name = 'PayswapCustodianSvc'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    (Test-Path -LiteralPath $state) -or (Get-Service -Name $name -ErrorAction SilentlyContinue)) {
    throw 'Requires an empty GitHub-hosted Windows runner'
}
$svcFile = Join-Path $state 'svc-bin\payswap-custodian-svc.exe'
$configPath = Join-Path $state 'custodian-config.json'
$root = Join-Path $env:RUNNER_TEMP 'Custodian test\ZCode Preview'
$resources = Join-Path $root 'resources'
$peer = Join-Path $resources 'payswap-broker-peer'
$plugin = Join-Path $resources 'glm\packages\payswap-plugin'
$setup = Join-Path $resources 'PaySwap-Setup.ps1'
foreach ($dir in @($peer, "$plugin\dist", "$plugin\.zcode-plugin")) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
}
Copy-Item -LiteralPath 'packages/desktop/build/PaySwap-Setup.ps1' -Destination $setup
Set-Content -LiteralPath "$root\ZCode Preview.exe" -Value 'path fixture'
Set-Content -LiteralPath "$resources\glm\zcode.cjs" -Value 'path fixture'
Set-Content -LiteralPath "$plugin\dist\server.mjs" -Value 'path fixture'
Set-Content -LiteralPath "$plugin\.zcode-plugin\plugin.json" -Value '{"version": "0.2.0"}'
function New-HelperBuild {
    node apps/zcode-cli/packages/cli/scripts/prepare-payswap-broker-peer-helper.mjs --target win-x64 | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Helper build failed' }
    Copy-Item 'packages/desktop/bundled-tools/win32-x64/payswap-broker-peer/*' -Destination $peer -Force
    (Get-FileHash -LiteralPath "$peer\payswap-broker-peer-helper.exe").Hash
}
function Assert-ServiceState([string]$Digest, [string]$Status) {
    if ((Get-FileHash -LiteralPath $svcFile).Hash -ne $Digest -or
        (Get-FileHash -LiteralPath $configPath).Hash -ne $configHash -or
        (Get-Service -Name $name).Status.ToString() -ne $Status) {
        throw 'Unexpected service digest, configuration change or wrong service state'
    }
}
$previous = New-HelperBuild
& $setup -ExpectedHelperSha256 $previous -Install
$configHash = (Get-FileHash -LiteralPath $configPath).Hash
$originalPid = (Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId
$next = New-HelperBuild
if ($previous -eq $next) { throw 'Upgrade test requires distinct real builds' }
$alternate = Join-Path $env:RUNNER_TEMP 'Different install'
Copy-Item -LiteralPath $root -Destination $alternate -Recurse
$otherSetup = Join-Path $alternate 'resources\PaySwap-Setup.ps1'
foreach ($case in @(
    @{ Script = $setup; Digest = ('0' * 64); Error = 'previous service digest' },
    @{ Script = $otherSetup; Digest = $previous; Error = 'service binding' }
)) {
    try {
        & $case.Script -ExpectedHelperSha256 $next -Upgrade -ExpectedCurrentSha256 $case.Digest
        throw 'Unsafe upgrade accepted'
    } catch {
        if ($_.Exception.Message -notmatch $case.Error) { throw }
    }
    Assert-ServiceState $previous 'Running'
    if ((Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId -ne $originalPid) {
        throw 'Refusal must not restart the original service'
    }
}
Write-Host 'Wrong previous digest and wrong app path refused without stopping service.'

# 在真实服务换版并启动后注入一次核验错误，覆盖旧脚本 try 块之外的回滚缺口。
foreach ($initial in @('Running','Stopped')) {
    if ($initial -eq 'Stopped') { Stop-Service -Name $name }
    & {
        $injection = @{ fired = $false }
        function Get-CimInstance($ClassName, $Filter) {
            $actual = CimCmdlets\Get-CimInstance -ClassName $ClassName -Filter $Filter
            if (-not $injection.fired -and $actual.State -eq 'Running' -and
                (Get-FileHash -LiteralPath $svcFile).Hash -eq $next) {
                $injection.fired = $true
                throw 'injected post-start failure'
            }
            $actual
        }
        try {
            & $setup -ExpectedHelperSha256 $next -Upgrade -ExpectedCurrentSha256 $previous
            throw 'Failed upgrade returned success'
        } catch {
            if (-not $injection.fired -or $_.Exception.Message -notmatch 'rolled back.*injected post-start failure') { throw }
        }
    }
    Assert-ServiceState $previous $initial
    Write-Host "Post-start failure restored previous binary, exact config and $initial state."
}
& $setup -ExpectedHelperSha256 $next -Upgrade -ExpectedCurrentSha256 $previous
Assert-ServiceState $next 'Running'
& $setup -ExpectedHelperSha256 $next
Write-Host 'Stopped service upgraded and verified.'
$last = New-HelperBuild
if ($last -eq $next) { throw 'Running test requires distinct real builds' }
& $setup -ExpectedHelperSha256 $last -Upgrade -ExpectedCurrentSha256 $next
Assert-ServiceState $last 'Running'
& $setup -ExpectedHelperSha256 $last
Write-Host 'Running service upgraded and verified. Original config preserved.'

# ---------------------------------------------------------------------------
# 2026-12-22 native deployment-surface regression: the real-PC failure shape
# (Restricted effective policy refuses to load script files) plus the native
# entry completing verify/upgrade/recovery under that same restricted policy.
# CI hosts permit scripts by default -- here the effective policy is reproduced
# explicitly with -ExecutionPolicy Restricted (five scopes Undefined ->
# Restricted): first prove the old entry is refused without touching state,
# then prove the native commands do not depend on the script host. The policy
# demonstration is identical before and after.
# ---------------------------------------------------------------------------
# PS 5.1 pitfall (custodian-upgrade CI run 51034495267): with $ErrorActionPreference=Stop
# and the Actions host redirecting stderr, a native child's stderr lines are wrapped into
# NativeCommandError terminating records and thrown before the exit-code assertions run.
# The regression's native calls are SUPPOSED to produce stderr tokens / refusal
# text. This wrapper drops to Continue only for the call; exit-code and text
# assertions are unaffected and everything outside keeps Stop.
function Invoke-ExpectingStderr([scriptblock]$Native) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Native } finally { $ErrorActionPreference = $previous }
}
$policyBefore = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
$restricted = New-HelperBuild
if ($restricted -eq $last) { throw 'Restricted regression requires distinct real builds' }

# (1) The old deployment entry must be refused under Restricted (the observed
# real-PC shape) and the refusal must not change any state.
# Capture the pid immediately before the refused call: the battery's earlier
# rollback arms and upgrades legitimately restart the service, so the
# battery-start pid is a stale baseline (CI run 51036096132 threw on it).
$pidBeforeRefusal = (Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId
$refusedOutput = Invoke-ExpectingStderr { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -File $setup -ExpectedHelperSha256 $restricted -Upgrade -ExpectedCurrentSha256 $last 2>&1 } | Out-String
if ($LASTEXITCODE -eq 0) { throw 'Restricted policy unexpectedly allowed the setup script' }
if ($refusedOutput -notmatch 'running scripts is disabled|not digitally signed|cannot be loaded') { throw "Unexpected refusal output: $refusedOutput" }
Assert-ServiceState $last 'Running'
if ((Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId -ne $pidBeforeRefusal) { throw 'Script refusal must not touch the service' }
$policyAfter = (& powershell.exe -NoProfile -NonInteractive -Command 'Get-ExecutionPolicy') -join ','
if ($policyAfter -ne $policyBefore) { throw 'Effective execution policy changed during the deployment regression' }
Write-Host 'Setup script refused under Restricted policy; service and policy untouched.'

# (2) The native entry works inside the same Restricted-policy PowerShell
# session (the script host no longer enters the deployment path). The mixed
# state (resources already $restricted, service still $last) is exactly the
# --svc-upgrade recovery input.
$helperExe = Join-Path $peer 'payswap-broker-peer-helper.exe'
Invoke-ExpectingStderr { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -Command "& '$helperExe' --svc-verify --precheck; exit `$LASTEXITCODE" }
if ($LASTEXITCODE -ne 0) { throw 'Native precheck refused the mixed state' }
# 修复回归：缺少插件、错误清单或并发部署必须在停服务之前拒绝。
$info = Join-Path $plugin '.zcode-plugin\plugin.json'
$manifest = Join-Path $peer 'manifest.json'
$lock = Join-Path $state 'svc-bin\setup.lock'
foreach ($case in @('missing-plugin','invalid-version','busy')) {
    $original = [IO.File]::ReadAllBytes($manifest)
    try {
        if ($case -eq 'missing-plugin') { Move-Item -LiteralPath $info -Destination "$info.saved" }
        if ($case -eq 'invalid-version') {
            $bad = [IO.File]::ReadAllText($manifest).Replace('"version": 1', '"version": 1.5')
            [IO.File]::WriteAllText($manifest, $bad)
        }
        if ($case -eq 'busy') { $held = [IO.File]::Open($lock, 'CreateNew', 'ReadWrite', 'None') }
        Invoke-ExpectingStderr { & $helperExe --svc-upgrade --expected-helper-sha256 $restricted --expected-current-sha256 $last }
        if ($LASTEXITCODE -ne 2) { throw "Did not refuse before service mutation ($case)" }
    } finally {
        if ($case -eq 'missing-plugin') { Move-Item -LiteralPath "$info.saved" -Destination $info }
        if ($case -eq 'invalid-version') { [IO.File]::WriteAllBytes($manifest, $original) }
        if ($case -eq 'busy') { $held.Dispose(); Remove-Item -LiteralPath $lock }
    }
    Assert-ServiceState $last 'Running'
    if ((Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId -ne $pidBeforeRefusal) {
        throw "Native refusal restarted the service ($case)"
    }
}
Write-Host 'Missing plugin, invalid manifest and setup lock refused without a restart.'
& $helperExe --svc-upgrade --expected-helper-sha256 $restricted --expected-current-sha256 $last
if ($LASTEXITCODE -ne 0) { throw 'Native upgrade failed' }
Assert-ServiceState $restricted 'Running'
$proof = & $helperExe --svc-verify --expected-helper-sha256 $restricted
if ($LASTEXITCODE -ne 0 -or $proof -notmatch 'pluginVersion=0\.2\.0$') { throw 'Native verify failed after native upgrade' }
Write-Host 'Native entry recovered the mixed state under a Restricted-policy host and verified.'

# (3) Native refusal surface: a wrong previous digest must be refused without
# touching the service (same guarantee as the script route).
$helperDigestNow = (Get-FileHash -LiteralPath $helperExe).Hash
Invoke-ExpectingStderr { & $helperExe --svc-upgrade --expected-helper-sha256 $helperDigestNow --expected-current-sha256 ('0' * 64) }
if ($LASTEXITCODE -eq 0) { throw 'Native upgrade accepted a wrong previous digest' }
Assert-ServiceState $restricted 'Running'
Write-Host 'Native upgrade refused a wrong previous digest without touching the service.'

# (4) Stopped-state native upgrade (same semantics as the script -Upgrade
# stopped arm: swap, then start and verify).
$fifth = New-HelperBuild
if ($fifth -eq $restricted) { throw 'Stopped native upgrade requires distinct real builds' }
Stop-Service -Name $name
# 让服务能写入新端点，但短暂阻止维护进程读取它，以真实换版后的就绪失败验证回滚。
$guard = [IO.File]::Open((Join-Path $state 'custodian-endpoint.json'), 'Open', 'Read', 'Write')
try {
    $result = Invoke-ExpectingStderr { & $helperExe --svc-upgrade --expected-helper-sha256 $fifth --expected-current-sha256 $restricted 2>&1 } | Out-String
    if ($LASTEXITCODE -ne 3 -or $result -notmatch 'svc-upgrade:rolled-back reason=svc-maint-service-not-ready') {
        throw "Expected post-swap readiness rollback, got exit $LASTEXITCODE ($result)"
    }
} finally { $guard.Dispose() }
Assert-ServiceState $restricted 'Stopped'
if (Get-ChildItem -LiteralPath (Split-Path $svcFile) -Filter '*.stage') { throw 'Stage left behind after rollback' }
Write-Host 'Native post-swap readiness failure restored the previous stopped image and configuration.'
Invoke-ExpectingStderr { & $helperExe --svc-upgrade --expected-helper-sha256 $fifth --expected-current-sha256 $restricted }
if ($LASTEXITCODE -ne 0) { throw 'Native stopped upgrade failed' }
Assert-ServiceState $fifth 'Running'
Write-Host 'Native upgrade started and verified a stopped service.'

# (5) Stopped-state --svc-start (setup -Start mirror).
Stop-Service -Name $name
Invoke-ExpectingStderr { & $helperExe --svc-start --expected-helper-sha256 $fifth }
if ($LASTEXITCODE -ne 0) { throw 'Native start failed' }
Assert-ServiceState $fifth 'Running'
Write-Host 'Native start verified a stopped service.'

# (6) A helper from a foreign install directory must be refused by the precheck
# (config clientHelper does not match its own image).
Invoke-ExpectingStderr { & "$alternate\resources\payswap-broker-peer\payswap-broker-peer-helper.exe" --svc-verify --precheck }
if ($LASTEXITCODE -eq 0) { throw 'Native precheck accepted a foreign install directory' }
Assert-ServiceState $fifth 'Running'
Write-Host 'Native precheck refused the alternate install directory. Original config preserved.'
# PS 5.1 -File maps \$? to the host exit code: the battery's last pipeline is case (6)'s
# EXPECTED refusal (exit 2), so without an explicit exit the run reports failure after
# every assertion passed (CI run 51052082213). End the battery deliberately.
exit 0
