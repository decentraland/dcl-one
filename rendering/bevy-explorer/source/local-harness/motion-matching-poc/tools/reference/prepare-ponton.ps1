param(
    [Parameter(Mandatory)] [string] $LocalDirectory,
    [string] $Scenario
)

$ErrorActionPreference = 'Stop'
$local = (Resolve-Path -LiteralPath $LocalDirectory).Path
$upstream = Join-Path $local 'ponton-upstream'
$project = Join-Path $local 'ponton-reference'
$package = Join-Path $local 'ponton-build-package'
$original = Join-Path $upstream 'com.jlpm.motionmatching'

if (!(Test-Path -LiteralPath $project)) {
    Copy-Item -LiteralPath (Join-Path $upstream 'minimalproject') -Destination $project -Recurse
    Copy-Item -LiteralPath (Join-Path $original 'Samples~/Examples') -Destination (Join-Path $project 'Assets/Examples') -Recurse
}
if (!(Test-Path -LiteralPath $package)) {
    Copy-Item -LiteralPath $original -Destination $package -Recurse
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'PontonReplay.cs') -Destination (Join-Path $project 'Assets/PontonReplay.cs')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'PontonExport.cs') -Destination (Join-Path $project 'Assets/PontonExport.cs')
if ($Scenario) {
    $replay = Join-Path $project 'turn180-full-run-W.json'
    if ((Resolve-Path -LiteralPath $Scenario).Path -ne $replay) { Copy-Item -LiteralPath $Scenario -Destination $replay }
}

# Compile the player with the same behavior as the sample in the Editor.
$obstacle = Get-Content -Raw -LiteralPath (Join-Path $original 'Runtime/Unity/Obstacle.cs')
$gizmosStart = '        protected virtual void OnDrawGizmos()'
if (!$obstacle.Contains($gizmosStart)) { throw 'Expected the upstream Obstacle gizmo method' }
$obstacle = $obstacle.Replace($gizmosStart, "#if UNITY_EDITOR`n$gizmosStart")
$gizmosEnd = $obstacle.LastIndexOf('        }') + '        }'.Length
$obstacle.Insert($gizmosEnd, "`n#endif") | Set-Content -LiteralPath (Join-Path $package 'Runtime/Unity/Obstacle.cs') -Encoding utf8NoBOM

$debug = Get-Content -Raw -LiteralPath (Join-Path $original 'Runtime/Features/FeatureDebug.cs')
$runtimeHelper = '    public static float3 Get3DValuePositionOrDirectionFeature('
$editorHelper = '    private static void DrawTrajectoryPoint('
if (!$debug.Contains($runtimeHelper) -or !$debug.Contains($editorHelper)) { throw 'Expected the upstream FeatureDebug methods' }
$debug.Replace($runtimeHelper, "#endif`n$runtimeHelper").Replace($editorHelper, "#if UNITY_EDITOR`n$editorHelper") |
    Set-Content -LiteralPath (Join-Path $package 'Runtime/Features/FeatureDebug.cs') -Encoding utf8NoBOM

$example = 'Scripts/Custom/Custom2DFeatureExtractor.cs'
$extractor = Get-Content -Raw -LiteralPath (Join-Path $original "Samples~/Examples/$example")
$draw = '        GizmosExtensions.DrawWireSphere(worldHeadPos, radius);'
if (!$extractor.Contains($draw)) { throw 'Expected the upstream example extractor gizmo' }
$extractor.Replace($draw, "#if UNITY_EDITOR`n$draw`n#endif") |
    Set-Content -LiteralPath (Join-Path $project "Assets/Examples/$example") -Encoding utf8NoBOM

$manifest = Join-Path $project 'Packages/manifest.json'
(Get-Content -Raw -LiteralPath $manifest) -replace '"com.jlpm.motionmatching": "file:[^"]+"', '"com.jlpm.motionmatching": "file:../../ponton-build-package"' |
    Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
Write-Output $project
