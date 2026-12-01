param(
    [Parameter(Mandatory)] [string] $LocalDirectory,
    [Parameter(Mandatory)] [string] $Scenarios,
    [Parameter(Mandatory)] [string] $Unity,
    [string[]] $Case
)
$ErrorActionPreference = 'Stop'
$local = (Resolve-Path $LocalDirectory).Path
$project = & "$PSScriptRoot/emm-prepare.ps1" $local
$suite = Join-Path $local 'emm-parity'
New-Item -ItemType Directory -Force $suite | Out-Null
$files = @((Get-ChildItem $Scenarios -Filter '*__fps60.json').FullName)
# No 360 case in scenarios-anim-h. Four quarter-turns use the same input timeline and 60 Hz clock.
$circle = Get-Content -Raw (Join-Path $Scenarios 'turn90-full-run-W__fps60.json') | ConvertFrom-Json
$circle.id = 'emm-square360-posts'
$circle.duration = 6.0
$circle.events = @(
    @{ t=0; fwd=1; right=0 }, @{ t=2.2; fwd=0; right=1 }, @{ t=3; fwd=-1; right=0 },
    @{ t=3.8; fwd=0; right=-1 }, @{ t=4.6; fwd=1; right=0 }, @{ t=5.4; fwd=0; right=0 }
)
$circlePath = Join-Path $suite 'emm-square360-posts.json'
$circle | ConvertTo-Json -Depth 6 | Set-Content $circlePath
$files += $circlePath
$files += Join-Path $PSScriptRoot 'emm-early-reversal.json'
$lateralModule = Join-Path $PSScriptRoot 'lateral-reversals.mjs'
$lateralJson = node $lateralModule
if ($LASTEXITCODE -ne 0) { throw 'Failed to read the shared D to A scenarios' }
foreach ($lateral in ($lateralJson | ConvertFrom-Json)) {
    $path = Join-Path $suite ($lateral.id + '.json')
    $lateral | ConvertTo-Json -Depth 6 | Set-Content $path
    $files += $path
}
$failures = @()
foreach ($file in $files) {
    $scenario = Get-Content -Raw $file | ConvertFrom-Json
    if ($Case -and $scenario.id -notin $Case) { continue }
    $dest = Join-Path $suite $scenario.id
    New-Item -ItemType Directory -Force $dest | Out-Null
    $argsUnity = @('-batchmode','-nographics','-projectPath',('"' + $project + '"'),'-logFile',
        ('"' + (Join-Path $dest 'unity.log') + '"'),'-executeMethod','EmmExport.Replay',
        '-parityScenario',('"' + $file + '"'),'-parityOutput',('"' + $dest + '"'))
    $child = Start-Process $Unity -ArgumentList $argsUnity -WindowStyle Hidden -Wait -PassThru
    if ($child.ExitCode -ne 0) { throw "Unity failed for $($scenario.id)" }
    $result = & {
        $PSNativeCommandUseErrorActionPreference = $false
        node (Join-Path $PSScriptRoot 'emm-test.mjs') (Join-Path $dest 'trace.json') $file $local
    }
    $result | Set-Content (Join-Path $dest 'comparison.json')
    if ($LASTEXITCODE -ne 0) { $failures += $scenario.id }
    $result
}
if ($failures.Count) { throw "Pose parity failed for $($failures -join ', ')" }
