param(
    [string] $LocalDirectory = "$PSScriptRoot/../../.local",
    [string] $Unity = "$env:ProgramFiles/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe",
    [string] $Blender = "$env:ProgramFiles/Blender Foundation/Blender 5.2/blender.exe"
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$local = (New-Item -ItemType Directory -Force $LocalDirectory).FullName
$dest = Join-Path $local 'emm-port-data'
if (!(Test-Path -LiteralPath $Unity)) { throw "Set -Unity to an installed Unity 6000.3 editor." }
if (!(Test-Path -LiteralPath $Blender)) { throw "Set -Blender to an installed Blender with NumPy and mathutils." }
function Get-PinnedSource($name, $url, $revision) {
    $repo = Join-Path $local $name
    if (!(Test-Path -LiteralPath (Join-Path $repo '.git'))) {
        git -C $local init $name
        git -C $repo fetch --depth 1 $url $revision
        git -C $repo checkout --detach FETCH_HEAD
    }
    if ((git -C $repo rev-parse HEAD) -ne $revision) { throw "$repo differs from the author's pinned revision" }
}
Get-PinnedSource 'emm-upstream' 'https://github.com/UPC-ViRVIG/Environment-aware-Motion-Matching.git' '273928addc94ddf4a3bd7b8bf1ef17c360b0000e'
Get-PinnedSource 'emm-pinned' 'https://github.com/JLPM22/MotionMatching.git' '95f903c7bc45b983b1984497029ea13c36a8be27'
$project = & "$PSScriptRoot/emm-prepare.ps1" $local
# The playable project's 39 takes are included in Unity/Assets. DataEMM.zip is the separate archival BVH download.
$corpus = Join-Path $project 'Assets/EnvironmentMotionMatching/Animations'
if (!(Test-Path "$corpus/MMData/EnvironmentObstaclesMMData.asset") -or !(Get-ChildItem $corpus -Recurse -Filter '*.txt')) {
    throw "Missing the author's bundled recordings in $corpus. Restore the unmodified Unity project from https://github.com/UPC-ViRVIG/Environment-aware-Motion-Matching."
}
function Run-Editor($method,$log,$flags) {
    $arguments=@('-batchmode','-nographics','-projectPath',('"' + $project + '"'),'-logFile',
        ('"' + (Join-Path $local $log) + '"'),'-executeMethod',$method)+$flags
    $child=Start-Process $Unity -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    if ($child.ExitCode -ne 0) { throw "Unity $method failed. See $local/$log" }
}
Run-Editor 'EmmExport.Export' 'emm-build-export.log' @('-quit')
uv run --with numpy "$PSScriptRoot/emm-pack.py" $dest
Run-Editor 'EmmBryceCapture.StartExport' 'emm-build-bryce.log' @('-emmBryce')
uv run --with numpy --with scipy --with pillow "$PSScriptRoot/emm-bryce.py" $local
$child=Start-Process $Blender -ArgumentList @('-b','--factory-startup','--python-exit-code','1','--python',
    ('"' + (Join-Path $PSScriptRoot 'emm-clips.py') + '"'),'--',('"' + $local + '"')) -WindowStyle Hidden -Wait -PassThru
if ($child.ExitCode -ne 0) { throw "EMM player bank failed. Build the shared DCL/Ponton bind and DressedBaseMale.glb first." }
$bank=Get-Content -Raw "$dest/player-clips.json" | ConvertFrom-Json
if ($bank.Count -eq 0 -or $bank[-1].last -ne 101025) { throw 'Incomplete EMM player animation bank' }
