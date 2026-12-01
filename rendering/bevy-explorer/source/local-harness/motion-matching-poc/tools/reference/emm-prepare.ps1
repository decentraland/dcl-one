param([Parameter(Mandatory)] [string] $LocalDirectory)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$local = (Resolve-Path -LiteralPath $LocalDirectory).Path
$stand = (New-Item -ItemType Directory -Force (Join-Path $local 'emm-capture')).FullName
$upstream = Join-Path $local 'emm-upstream'
$demoRevision = '273928addc94ddf4a3bd7b8bf1ef17c360b0000e'
$lock = git -C $upstream show "${demoRevision}:Unity/Packages/packages-lock.json" | Out-String | ConvertFrom-Json
$packageRevision = $lock.dependencies.'com.jlpm.motionmatching'.hash
if (!$packageRevision) { throw 'Missing upstream MotionMatching package revision' }

# Unity modifies importer metadata, manifests and project settings. Export committed
# trees once so native measurements cannot mutate or inherit a user's source edits.
function Expand-ReferenceTree($repo,$revision,$tree) {
    $stamp = Join-Path $stand "$tree.revision"
    if ((Test-Path $stamp) -and ((Get-Content -Raw $stamp).Trim() -eq $revision) -and
        (Test-Path (Join-Path $stand $tree))) { return }
    $archive = Join-Path $stand "$tree.tar"
    git -C $repo archive --format=tar "--output=$archive" $revision -- $tree
    tar -xf $archive -C $stand
    Remove-Item -LiteralPath $archive
    Set-Content -LiteralPath $stamp -Value $revision
}
Expand-ReferenceTree $upstream $demoRevision 'Unity'
Expand-ReferenceTree (Join-Path $local 'emm-pinned') $packageRevision 'com.jlpm.motionmatching'
$project = Join-Path $stand 'Unity'
$package = Join-Path $stand 'com.jlpm.motionmatching'
$examples = Join-Path $project 'Assets/Examples'
if (!(Test-Path $examples)) { Copy-Item -Recurse -LiteralPath (Join-Path $package 'Samples~/Examples') -Destination $examples }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'emm-export.cs') -Destination (Join-Path $project 'Assets/EmmExport.cs')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'emm-replay.cs') -Destination (Join-Path $project 'Assets/EmmReplay.cs')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'emm-bryce.cs') -Destination (Join-Path $project 'Assets/EmmBryceCapture.cs')
$manifest = Join-Path $project 'Packages/manifest.json'
$settings = Get-Content -Raw $manifest | ConvertFrom-Json
$settings.dependencies.'com.jlpm.motionmatching' = 'file:../../com.jlpm.motionmatching'
# Unity 6000.3 matches URP 17.3. Core matcher, data, character and search stay at authored revisions.
$settings.dependencies.'com.unity.render-pipelines.universal' = '17.3.0'
$settings | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifest
$project
