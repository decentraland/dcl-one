param(
    [string]$Source = '.local/night-gasp/live-copy',
    [string]$Output = '.local/night-gasp/motor-probe',
    [string]$Unreal = 'C:/Program Files/Epic Games/UE_5.8',
    [string]$AutoSdk = '.local/night-gasp/autosdk',
    [switch]$RootProbe
)

$ErrorActionPreference = 'Stop'
$sourceProject = (Resolve-Path -LiteralPath $Source).Path
$outputProject = (New-Item -ItemType Directory -Force -Path $Output).FullName
if ($sourceProject -eq $outputProject) { throw 'Use an isolated output project.' }

foreach ($directory in 'Content', 'Build') {
    $link = Join-Path $outputProject $directory
    if (!(Test-Path -LiteralPath $link)) {
        New-Item -ItemType Junction -Path $link -Target (Join-Path $sourceProject $directory) | Out-Null
    }
}
$config = New-Item -ItemType Directory -Force -Path (Join-Path $outputProject 'Config')
Copy-Item -Path (Join-Path $sourceProject 'Config/*') -Destination $config.FullName -Recurse -Force
$project = Join-Path $outputProject 'GameAnimationSample.uproject'
Copy-Item -LiteralPath (Join-Path $sourceProject 'GameAnimationSample.uproject') -Destination $project -Force

$plugin = New-Item -ItemType Directory -Force -Path (Join-Path $outputProject 'Plugins/GaspNativeTrace')
Copy-Item -Recurse -Force -Path (Join-Path $PSScriptRoot 'gasp-native/*') -Destination $plugin.FullName
$private = Join-Path $plugin.FullName 'Source/GaspNativeTrace/Private'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'gasp-mover-ground-probe.h') -Destination (Join-Path $private 'GaspMotorCapture.h') -Force
$tracer = Join-Path $private 'GaspNativeTrace.cpp'
$code = Get-Content -LiteralPath $tracer -Raw
$code = $code.Replace('#include "UnrealClient.h"', "#include `"UnrealClient.h`"`n#include `"GaspMotorCapture.h`"")
$line = 'Record->SetStringField(TEXT("movementMode"), Mover->GetMovementModeName().ToString());'
if (!$code.Contains($line)) { throw 'The trace hook changed upstream.' }
$code = $code.Replace($line, "$line`n            GaspMotorProbe::Add(Record, Mover);")
if ($RootProbe) {
    $build = Join-Path $private '../GaspNativeTrace.Build.cs'
    $rules = (Get-Content -LiteralPath $build -Raw).Replace('"Mover",', '"AnimationWarpingRuntime", "Mover",')
    Set-Content -LiteralPath $build -Value $rules -Encoding UTF8
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'gasp-mover-root-probe.h') -Destination (Join-Path $private 'GaspRootCapture.h') -Force
    $code = $code.Replace('#include "GaspMotorCapture.h"', "#include `"GaspMotorCapture.h`"`n#include `"GaspRootCapture.h`"")
    $line = 'RecordMesh(Mesh, Record);'
    if (!$code.Contains($line)) { throw 'The post-animation hook changed upstream.' }
    $code = $code.Replace($line, "$line`n            GaspRootProbe::Add(Record, Mesh);")
}
Set-Content -LiteralPath $tracer -Value $code -Encoding UTF8

$previousSdk = $env:UE_SDKS_ROOT
try {
    $env:UE_SDKS_ROOT = (Resolve-Path -LiteralPath $AutoSdk).Path
    $log = Join-Path $outputProject 'motor-probe-build.log'
    & (Join-Path $Unreal 'Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.exe') UnrealEditor Win64 Development "-Project=$project" -NoHotReload -NoEngineChanges -NoUBA -NoXGE -WaitMutex -MaxParallelActions=2 "-Log=$log"
    if ($LASTEXITCODE -ne 0) { throw "Motor probe build failed. See $log" }
} finally {
    $env:UE_SDKS_ROOT = $previousSdk
}
