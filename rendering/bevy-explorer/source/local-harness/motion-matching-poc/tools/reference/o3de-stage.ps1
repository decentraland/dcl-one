param(
    [string]$Engine = "$PSScriptRoot/../../.local/o3de-sdk/o3de_26.10",
    [string]$Project = "$PSScriptRoot/../../.local/o3de-native"
)
$ErrorActionPreference = "Stop"
$Engine = (Resolve-Path $Engine).Path
$Project = [IO.Path]::GetFullPath($Project)
$template = Join-Path $Engine 'Templates/ScriptOnlyProject/Template'
$config = Get-Content "$template/project.json" -Raw | ConvertFrom-Json
$config.project_name = "O3DEMotionReference"
$config.display_name = $config.project_name
$config.project_id = "{36A5A107-C874-4EC4-8AC2-B920147416E1}"
$config.engine = (Get-Content "$Engine/engine.json" -Raw | ConvertFrom-Json).engine_name
$config.version = "1.0.0"
$config.gem_names += "MotionMatching"
New-Item -ItemType Directory -Force -Path "$Project/Registry", "$Project/Assets" | Out-Null
$config | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 "$Project/project.json"
Copy-Item -Recurse -Force "$template/Config", "$template/Registry", "$template/ShaderLib" $Project

# An independent AnimGraph test drives GoalPos directly, allowing motion search
# and pose output to be compared without the camera or ScriptCanvas thumbstick.
$source = "$Engine/Gems/MotionMatching/Assets"
$scene = Get-Content "$source/Levels/MotionMatching_ControllableCharacter/MotionMatching_ControllableCharacter.prefab" -Raw | ConvertFrom-Json -AsHashtable
$character = Get-Content "$source/ControllableCharacter/MotionMatching_ControllableCharacter.prefab" -Raw | ConvertFrom-Json -AsHashtable
foreach ($entity in $character.Entities.Values) {
    foreach ($key in @($entity.Components.Keys)) {
        # Isolate EMotionFX root extraction. The neighboring PhysX character
        # controller discards tiny displacements through its minimum move path.
        if ($entity.Components[$key]['$type'] -in 'EditorScriptCanvasComponent','EditorCharacterControllerComponent') {
            $entity.Components.Remove($key)
        }
    }
}
New-Item -ItemType Directory -Force "$Project/Assets/Levels/GraphInput" | Out-Null
$character | ConvertTo-Json -Depth 100 | Set-Content -Encoding utf8 "$Project/Assets/GraphCharacter.prefab"
foreach ($instance in $scene.Instances.Values) { $instance.Source = "Assets/GraphCharacter.prefab" }
$scene | ConvertTo-Json -Depth 100 | Set-Content -Encoding utf8 "$Project/Assets/Levels/GraphInput/GraphInput.prefab"

# Prebuilt launchers and AssetBuilder use generated module lists. The stock
# script-only project includes EMotionFX, but does not activate MotionMatching.
foreach ($target in 'assetbuilder', 'assetprocessorbatch', 'assetprocessor', 'editor', 'o3de_gamelauncher') {
    $game = $target -eq 'o3de_gamelauncher'
    $module = if ($game) { 'MotionMatching.dll' } else { 'Gem.MotionMatching.Editor.dll' }
    $moduleTarget = if ($game) { 'MotionMatching' } else { 'MotionMatching.Editor' }
    $override = @{ O3DE = @{ Gems = @{ MotionMatching = @{ Targets = @{ $moduleTarget = @{ Modules = @($module) } } } } } }
    if ($game) {
        # The generic launcher replaces O3DE_ with the project name.
        $stock = Get-Content "$Engine/bin/Windows/profile/Default/Registry/cmake_dependencies.$target.setreg" -Raw | ConvertFrom-Json -AsHashtable
        $stock.O3DE.Gems.MotionMatching = $override.O3DE.Gems.MotionMatching
        $override = $stock
        $target = $config.project_name.ToLowerInvariant() + '_gamelauncher'
    }
    # The portable SDK's generic launcher/asset tools omit ScriptCanvas. The
    # original prefab uses it for both the thumbstick input and the camera.
    foreach ($gem in 'ScriptEvents','ExpressionEvaluation','GraphCanvas','ScriptCanvas','StartingPointInput','CameraFramework','DebugDraw') {
        $suffix = if (!$game -and (Test-Path "$Engine/bin/Windows/profile/Default/$gem.Editor.dll")) { '.Editor' } else { '' }
        $dll = "$gem$suffix.dll"
        if (Test-Path "$Engine/bin/Windows/profile/Default/$dll") {
            $override.O3DE.Gems[$gem] = @{ Targets = @{ "$gem$suffix" = @{ Modules = @($dll) } } }
        }
    }
    # Rin's official .assetinfo puts a PhysX collider group ahead of the
    # skinned MeshGroup. Without its serializer the remaining group is skipped.
    $physx = if ($game) { 'PhysX5' } else { 'PhysX5.Editor' }
    $override.O3DE.Gems.PhysX5 = @{ Targets = @{ $physx = @{ Modules = @("$physx.Gem.dll") } } }
    if ($game -and (Test-Path "$Engine/bin/Windows/profile/Default/MotionReferenceProbe.dll")) {
        $override.O3DE.Gems.MotionReferenceProbe = @{ Targets = @{ MotionReferenceProbe = @{ Modules = @("MotionReferenceProbe.dll") } } }
    }
    $override | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 "$Project/Registry/reference.$target.setreg"
}
Write-Output $Project
