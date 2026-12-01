param(
    [string]$Engine = "$PSScriptRoot/../../.local/o3de-sdk/o3de_26.10",
    [string]$Project = "$PSScriptRoot/../../.local/o3de-native",
    [int]$TimeoutSeconds = 180,
    [string]$Level = 'levels/motionmatching_controllablecharacter/motionmatching_controllablecharacter.spawnable',
    [switch]$GraphInput,
    [switch]$GroundMotion,
    [string]$Scenario,
    [switch]$ExportBank,
    [switch]$Screenshots,
    [switch]$RecordRightRig,
    [string]$OutputFolder
)
$ErrorActionPreference = "Stop"
$Engine = (Resolve-Path $Engine).Path
$Project = (Resolve-Path $Project).Path
$registry = "$Project/Registry/reference.o3demotionreference_gamelauncher.setreg"
$id = 'running-turns'
$tickCount = 390
$folder = if ($OutputFolder) { [IO.Path]::GetFullPath($OutputFolder) } elseif ($GraphInput) { "$Project/parity" } else { "$Project/stock" }
New-Item -Type Directory -Force $folder | Out-Null
if ($Scenario) {
    $s = Get-Content $Scenario -Raw | ConvertFrom-Json
    if (($s.fps -and $s.fps -ne 60) -or $s.camera_yaw -ne 0 -or !$s.events -or $s.id -notmatch '^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$') { throw "Unsupported LOCOMOTION scenario $Scenario" }
    $id = $s.id
    $from = -[int][math]::Round($s.settle * 60)
    $until = [int][math]::Round($s.duration * 60)
    $tickCount = $until - $from
    $schedulePath = "$folder/$id.edges.txt"
    @(
        "$from $until"
        foreach ($event in $s.events) {
            if ($event.jump) { throw 'Grounded scenarios only' }
            [string]::Format([cultureinfo]::InvariantCulture, '{0} {1} {2}', [int][math]::Round($event.t * 60), $event.right, $event.fwd)
        }
    ) | Set-Content -Encoding ascii $schedulePath
}
$output = "$folder/$id.csv"
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = "$Engine/bin/Windows/profile/Default/O3DE.GameLauncher.exe"
$start.WorkingDirectory = $Project
$start.UseShellExecute = $false
$start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
$start.Environment["O3DE_MM_RECORD"] = $output
if ($Scenario) { $start.Environment["O3DE_MM_EDGES"] = $schedulePath }
if ($ExportBank) { $start.Environment["O3DE_MM_EXPORT"] = $Project }
if ($Screenshots) { $start.Environment["O3DE_MM_SCREENSHOTS"] = "1" }
if ($RecordRightRig) {
    $start.Environment["O3DE_MM_RECORD_RIG"] = "1"
    $rigOutput = "$output.rig.csv"
    if (Test-Path -LiteralPath $rigOutput) {
        # The instrumented launcher owns this output. Empty it so an old run cannot pass.
        Clear-Content -LiteralPath $rigOutput
    }
}
if ($GraphInput) {
    $start.Environment["O3DE_MM_GRAPH_INPUT"] = "1"
    $Level = "assets/levels/graphinput/graphinput.spawnable"
}
foreach ($arg in @("--project-path=$Project","--engine-path=$Engine","--project-user-path=$folder/user","--regset-file=$registry",
    '--regset=/Amazon/AzCore/Bootstrap/connect_to_remote=0', '--regset=/Amazon/AzCore/Bootstrap/wait_for_connect=0',
    '+t_simulationTickDeltaOverride', '16667',
    '+LoadLevel', $Level)) {
    $start.ArgumentList.Add($arg)
}
if ($Screenshots) {
    $start.ArgumentList.Add('+r_displayInfo')
    $start.ArgumentList.Add('0')
}
$process = [Diagnostics.Process]::Start($start)
try {
    if (!$process.WaitForExit(1000 * $TimeoutSeconds)) { throw "O3DE recording timed out. Inspect $Project/user/log/Game.log" }
    if ($process.ExitCode -ne 0) { throw "O3DE launcher exited $($process.ExitCode)" }
    $rows = @(Import-Csv $output)
    if ($rows.Count -ne $tickCount) { throw "Expected $tickCount native ticks, got $($rows.Count)" }
    if ($RecordRightRig -and (!(Test-Path -LiteralPath $rigOutput) -or (Get-Item -LiteralPath $rigOutput).Length -lt 60)) {
        throw 'No native Rin joints written. Rebuild the recorder with o3de-build-probe.ps1.'
    }
    if ($GroundMotion) {
        Write-Output "$($rows.Count) native ground movement samples: $output"
    } else {
        $frames = @($rows | Select-Object -ExpandProperty selectedFrame -Unique)
        if ($frames.Count -lt 2) { throw 'Native matcher did not switch frame' }
        $moving = @($rows | Where-Object { [Math]::Abs([double]$_.rootX) + [Math]::Abs([double]$_.rootY) -gt 0.5 })
        if (!$moving.Count) { throw 'Native matcher stayed at the origin while movement was requested' }
        Write-Output "$($rows.Count) native samples, $($frames.Count) selected frames: $output"
    }
} finally {
    if (!$process.HasExited) { $process.Kill(); $process.WaitForExit() }
    $process.Dispose()
}
