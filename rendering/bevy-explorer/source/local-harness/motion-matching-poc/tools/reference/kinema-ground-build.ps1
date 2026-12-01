param(
    [string]$Unity = 'C:/Program Files/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe',
    [switch]$ExportOnly,
    [switch]$ExportVisual
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = (Resolve-Path -LiteralPath "$PSScriptRoot/../..").Path
$source = Join-Path $root '.local/day-kinema'
$output = Join-Path $root '.local/ground-parity/kinema-build'
$project = Join-Path $root '.local/ground-parity/kinema-unity'
if (!(Test-Path -LiteralPath $Unity) -or !(Test-Path -LiteralPath $source)) {
    throw 'The recorded Kinema demo source and Unity 6000.3.9f1 are required.'
}

New-Item -ItemType Directory -Force -Path $project,$output | Out-Null
foreach ($part in 'Assets','Packages','ProjectSettings','Library/PackageCache') {
    $from = Join-Path $source $part
    if (!(Test-Path -LiteralPath $from)) { continue }
    & robocopy $from (Join-Path $project $part) /E /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8) { throw "Kinema copy failed on $part" }
}

$scripts = Join-Path $project 'Assets/ControllerGround'
$editorScripts = Join-Path $scripts 'Editor'
New-Item -ItemType Directory -Force -Path $editorScripts | Out-Null
Copy-Item -LiteralPath "$PSScriptRoot/kinema-ground-capture.cs" -Destination (Join-Path $scripts 'KinemaGroundCapture.cs')
Copy-Item -LiteralPath "$PSScriptRoot/kinema-ground-build.cs" -Destination (Join-Path $editorScripts 'KinemaGroundBuild.cs')
$method = if ($ExportVisual) { 'KinemaGroundBuild.ExportVisual' } elseif ($ExportOnly) { 'KinemaGroundBuild.Export' } else { 'KinemaGroundBuild.Build' }
$log = Join-Path $output $(if ($ExportVisual) { 'visual-export.log' } elseif ($ExportOnly) { 'export.log' } else { 'editor.log' })
$arguments = @(
    '-batchmode', '-nographics', '-projectPath', ('"' + $project + '"'),
    '-executeMethod', $method, '-kinemaGroundBuildOut', ('"' + $output + '"'),
    '-logFile', ('"' + $log + '"')
)
$process = Start-Process -FilePath $Unity -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "Kinema Unity command exited $($process.ExitCode). Inspect $log" }
Write-Output $output
