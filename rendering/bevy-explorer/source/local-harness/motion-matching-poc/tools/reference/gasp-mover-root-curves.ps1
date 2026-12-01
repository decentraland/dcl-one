param(
    [string]$Timings = '.local/night-gasp/mover-rework/planar-timing-v3',
    [string]$Output = '.local/night-gasp/mover-rework/planar-timing-v4',
    [string]$ProbeProject = '.local/night-gasp/motor-probe-root',
    [string]$Proof = '.local/night-gasp/motor-probe-rich-curves-v2',
    [string]$Tape = '.local/night-gasp/motor-probe-captures/mover-linked-directions.tape.json',
    [string]$Unreal = 'C:/Program Files/Epic Games/UE_5.8'
)

$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'gasp-mover-ground-probe.ps1') -Output $ProbeProject -Unreal $Unreal -RootProbe
$game = (Resolve-Path -LiteralPath (Join-Path $ProbeProject 'GameAnimationSample.uproject')).Path
$editor = Join-Path $Unreal 'Engine/Binaries/Win64/UnrealEditor-Cmd.exe'
$proofDirectory = (New-Item -ItemType Directory -Force -Path $Proof).FullName
$tapePath = Join-Path $proofDirectory 'curves.tape.json'
$nativePath = Join-Path $proofDirectory 'curves.native.json'
$assetPath = Join-Path $proofDirectory 'curves.assets.txt'

$sourceTape = Get-Content -LiteralPath $Tape -Raw | ConvertFrom-Json
$sourceTape.frames = @($sourceTape.frames[0])
$sourceTape.captureTicks = @()
$sourceTape | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $tapePath -Encoding utf8
$metadata = Get-Content -LiteralPath (Join-Path $Timings 'clip-timing.json') -Raw | ConvertFrom-Json
$metadata.PSObject.Properties.Name | Set-Content -LiteralPath $assetPath -Encoding utf8

$previousManifest = $env:MM_GASP_CURVE_ASSETS
$previousOutput = $env:MM_GASP_RICH_CURVES
try {
    $env:MM_GASP_CURVE_ASSETS = $assetPath
    $env:MM_GASP_RICH_CURVES = $nativePath
    $trace = Join-Path $proofDirectory 'curves.ndjson'
    $log = Join-Path $proofDirectory 'curves.log'
    & $editor $game -game -unattended -NoSplash -NoSound -NoScreenMessages -NoP4 -NoLiveCoding -Deterministic -FPS=60 -nullrhi -stdout "-abslog=$log" "-GaspTape=$tapePath" "-GaspTrace=$trace" -GaspBootFrames=30 -GaspPawnContains=SandboxCharacter_Mover *> "$log.console.log"
    if ($LASTEXITCODE -ne 0) { throw "Native curve capture failed. See $log" }
    & node (Join-Path $PSScriptRoot 'gasp-mover-merge-rich-curves.mjs') $Timings $nativePath $Output
    if ($LASTEXITCODE -ne 0) { throw 'Native curve merge failed.' }
} finally {
    $env:MM_GASP_CURVE_ASSETS = $previousManifest
    $env:MM_GASP_RICH_CURVES = $previousOutput
}
