param(
    [string]$LocalDirectory = "$PSScriptRoot/../../.local",
    [string]$Unity = "$env:ProgramFiles/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe"
)
$ErrorActionPreference = 'Stop'
$local = (Resolve-Path -LiteralPath $LocalDirectory).Path
$project = & "$PSScriptRoot/prepare-ponton.ps1" -LocalDirectory $local
$destination = Join-Path $local 'ponton-rig-player/PontonReference.exe'
$log = Join-Path $local 'ponton-rig-build.log'
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $Unity
$start.UseShellExecute = $false
$start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
foreach ($arg in @('-batchmode','-nographics','-quit','-projectPath',$project,
    '-executeMethod','BuildPontonReference.Build','-parityBuildTarget',$destination,'-logFile',$log)) {
    $start.ArgumentList.Add($arg)
}
$process = [Diagnostics.Process]::Start($start)
try {
    if (!$process.WaitForExit(300000)) { throw "Ponton rig build timed out. See $log" }
    if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath $destination)) {
        throw "Ponton rig build failed, exit $($process.ExitCode). See $log"
    }
    Write-Output $destination
} finally {
    if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
    $process.Dispose()
}
