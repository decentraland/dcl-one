param(
    [Parameter(Mandatory, ParameterSetName='Record')][string]$ScenarioDir,
    [Parameter(Mandatory, ParameterSetName='Render')][switch]$RenderActual,
    [Parameter(Mandatory)][string]$OutputFolder,
    [switch]$GroundMotion,
    [int]$TimeoutSeconds = 180,
    [string]$Unity = 'C:/Program Files/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$project = Join-Path $root '.local/carousel-native'
if (!(Test-Path "$project/Assets/CarouselReplayInputs.cs")) { throw 'Prepare the source Unity project with carousel-native.ps1 first' }
if (!$RenderActual) { $env:CAROUSEL_SCENARIOS = (Resolve-Path $ScenarioDir).Path }
$env:CAROUSEL_TRACES = (New-Item -ItemType Directory -Force $OutputFolder).FullName
$env:CAROUSEL_DATA = Join-Path $root '.local/carousel-data'
Copy-Item "$PSScriptRoot/carousel-probe.cs" "$project/Assets/Editor/CarouselProbe.cs" -Force
Copy-Item "$PSScriptRoot/carousel-render.cs" "$project/Assets/Editor/CarouselRender.cs" -Force
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName=$Unity
$start.UseShellExecute=$false
$start.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
$graphics=if ($RenderActual) {'-force-d3d11'} else {'-nographics'}
$method=if ($RenderActual) {'CarouselRender.Export'} else {'CarouselProbe.Record'}
if ($RenderActual) { $start.Environment['CAROUSEL_ACTUAL_RENDER']=$env:CAROUSEL_TRACES }
if ($GroundMotion) { $start.Environment['CAROUSEL_GROUND_MOTION']='1' }
foreach ($arg in @('-batchmode',$graphics,'-quit','-projectPath',$project,'-executeMethod',$method,
                    '-logFile',"$env:CAROUSEL_TRACES/record.log")) { $start.ArgumentList.Add($arg) }
$process=[Diagnostics.Process]::Start($start)
try {
    if (!$process.WaitForExit($TimeoutSeconds * 1000)) { throw 'Carousel Unity recorder timed out' }
    if ($process.ExitCode -ne 0) { throw "Unity recorder exited $($process.ExitCode), see $env:CAROUSEL_TRACES/record.log" }
    if ($RenderActual) { return }
    foreach ($file in Get-ChildItem -LiteralPath $env:CAROUSEL_SCENARIOS -Filter '*.json') {
        $scenario=Get-Content $file -Raw | ConvertFrom-Json
        $trace=Join-Path $env:CAROUSEL_TRACES ($scenario.id+'.jsonl')
        $expected=if ($GroundMotion) { [math]::Round($scenario.duration*50)+[math]::Round($scenario.settle*50) }
          else { [math]::Ceiling(($scenario.duration+$scenario.settle)*50-0.0001) }
        if (@(Get-Content $trace).Count -ne $expected) { throw "Incomplete Unity replay $trace" }
    }
} finally {
    if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
    $process.Dispose()
}
