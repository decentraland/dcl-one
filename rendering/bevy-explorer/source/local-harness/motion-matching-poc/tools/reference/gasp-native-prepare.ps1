param(
    [Parameter(Mandatory)][string]$Project,
    [string]$Unreal = 'C:/Program Files/Epic Games/UE_5.8',
    [string]$AutoSdk = '.local/night-gasp/autosdk'
)

$ErrorActionPreference = 'Stop'
$projectFile = Get-Item -LiteralPath $Project
if ($projectFile.Extension -ne '.uproject') { throw 'Pass the test project .uproject.' }
$build = Join-Path $Unreal 'Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.exe'
if (!(Test-Path -LiteralPath $build -PathType Leaf)) { throw 'UnrealBuildTool.exe is missing.' }
$kit = Join-Path $AutoSdk 'HostWin64/Win64/Windows Kits/NETFXSDK/4.6.2'
$hasLocalSdk = Test-Path -LiteralPath (Join-Path $kit 'Include/um/mscoree.h') -PathType Leaf
if ($hasLocalSdk -and !(Test-Path -LiteralPath (Join-Path $kit 'Lib/um/x64/mscoree.lib') -PathType Leaf)) {
    throw 'The project-local NETFXSDK 4.6.2 is missing its x64 import libraries.'
}

$plugins = New-Item -ItemType Directory -Force -Path (Join-Path $projectFile.DirectoryName 'Plugins/GaspNativeTrace')
$source = Join-Path $PSScriptRoot 'gasp-native'
Copy-Item -Recurse -Force -Path (Join-Path $source '*') -Destination $plugins.FullName
$logs = New-Item -ItemType Directory -Force -Path (Join-Path $projectFile.DirectoryName 'Saved/Logs')
$priorSdkRoot = $env:UE_SDKS_ROOT
try {
    if ($hasLocalSdk) { $env:UE_SDKS_ROOT = (Resolve-Path -LiteralPath $AutoSdk).Path }
    & $build UnrealEditor Win64 Development "-Project=$($projectFile.FullName)" -NoHotReload -NoEngineChanges -NoUBA -NoXGE -MaxParallelActions=2 "-Log=$($logs.FullName)/GaspNativeTrace-Build.log"
    if ($LASTEXITCODE -ne 0) { throw "UnrealBuildTool exited with status $LASTEXITCODE." }
} finally {
    $env:UE_SDKS_ROOT = $priorSdkRoot
}
