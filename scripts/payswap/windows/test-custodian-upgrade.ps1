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
Set-Content -LiteralPath "$plugin\.zcode-plugin\plugin.json" -Value '{"version":"fixture"}'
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
