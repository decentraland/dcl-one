param(
    [Parameter(Mandatory)][string]$Upstream,
    [Parameter(Mandatory)][string]$QuaterniusGlb,
    [Parameter(Mandatory)][string]$Godot,
    [string]$Output = '.local/night-itsashn'
)

$ErrorActionPreference = 'Stop'
$upstreamPath = (Resolve-Path -LiteralPath $Upstream).Path
$glbPath = (Resolve-Path -LiteralPath $QuaterniusGlb).Path
$godotPath = (Resolve-Path -LiteralPath $Godot).Path
$expected = 'BE684571ED655A1B892C2C07E6E2AECA053B606C442D34004ADAF1D944090D01'
if ((Get-FileHash -LiteralPath $glbPath -Algorithm SHA256).Hash -ne $expected) {
    throw 'Expected the CC0 UAL1_Standard_RM.glb from Quaternius Universal Animation Library Standard v3.0.'
}
$native = New-Item -ItemType Directory -Force -Path (Join-Path $Output 'native')
$data = New-Item -ItemType Directory -Force -Path (Join-Path $Output 'data')
$logDir = $native.Parent.FullName
if ($upstreamPath -eq $native.FullName) { throw 'Use a separate directory for the generated Godot project.' }
foreach ($file in @('addons', 'demo', 'project.godot', 'LICENSE')) {
    Copy-Item -Recurse -Force -LiteralPath (Join-Path $upstreamPath $file) -Destination $native.FullName
}
Copy-Item -Force -LiteralPath $glbPath -Destination (Join-Path $native 'demo/assets/character.glb')
Copy-Item -Force -LiteralPath (Join-Path $PSScriptRoot 'itsashn-bake.gd'), (Join-Path $PSScriptRoot 'itsashn-oracle.gd') -Destination $native.FullName

function Invoke-Godot([string]$Log, [string[]]$Arguments) {
    & $godotPath --headless --log-file (Join-Path $logDir $Log) --path $native.FullName @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Godot failed. See $Log." }
}
Invoke-Godot 'itsashn-import.log' @('--import')
Invoke-Godot 'itsashn-build.log' @('-s', 'demo/build_demo.gd')
Invoke-Godot 'itsashn-bake.log' @('-s', 'itsashn-bake.gd', '--', "out=$($data.FullName)")
& node (Join-Path $PSScriptRoot 'itsashn-strip-rig.mjs') $glbPath (Join-Path $data 'ItsAshn.glb')
if ($LASTEXITCODE -ne 0) { throw 'ItsAshn rig export failed.' }
