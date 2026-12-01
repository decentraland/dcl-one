# Run in a Visual Studio Developer PowerShell with Emscripten enabled.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$local = Join-Path $root '.local'
$sousa = "$local/sousa-reference"
$sousaGodot = "$sousa/Godot_v4.6-stable_win64_console.exe"
$sousaDemo = "$sousa/godot-motion-matching-demo-master"
if (!(Test-Path -LiteralPath $sousaGodot) -or !(Test-Path -LiteralPath "$sousaDemo/project.godot")) {
    throw "Install Godot 4.6 at $sousaGodot, then import the official Sousa demo at $sousaDemo."
}
$simple = Join-Path $local 'delfem-mm-upstream'
$holden = Join-Path $local 'holden-upstream'
$voxell = Join-Path $local 'voxell-upstream'
$simpleBuild = Join-Path $local 'simple-port-build'
$holdenBuild = Join-Path $local 'holden-port-build'
$common = @('-std=c++17','-O3','-fexceptions','--no-entry','-sNO_DISABLE_EXCEPTION_CATCHING',
    '-sWASM=0','-sMODULARIZE','-sEXPORT_ES6','-sENVIRONMENT=shell','-sFORCE_FILESYSTEM','-sNO_EXIT_RUNTIME')

node "$PSScriptRoot/prepare-simple-port.mjs" $simple $simpleBuild
node "$PSScriptRoot/prepare-holden-port.mjs" $holden $holdenBuild

Push-Location $simpleBuild
try {
    cl /nologo /O2 /EHsc /std:c++17 "/I$simple/Source" "/I$simple/3rd_party/delfem2/include" simple-port.cpp
    $clips = foreach ($index in '01','02','03','05','06','08','10') {
        foreach ($suffix in '','_mirror') {
            "$simple/data/LocomotionFlat${index}_000${suffix}.bvh"
        }
    }
    & './simple-port.exe' @clips
    # Packed database, player and search scratch peak at 99.6 MiB.
    em++ simple-port.cpp -Icompat "-I$simple/Source" "-I$simple/3rd_party/delfem2/include" @common '-sINITIAL_MEMORY=109051904' '-sEXPORTED_FUNCTIONS=_initialize,_reset,_step,_state,_orientations,_debug_path,_set_option' '-sEXPORTED_RUNTIME_METHODS=FS,HEAPF32' -o simple-core.mjs
} finally {
    Pop-Location
}
Push-Location $holdenBuild
try {
    cl /nologo /O2 /EHsc /std:c++17 /D__restrict__=__restrict "/I$holden" holden-port.cpp
    # Classic uses 67.6 MiB. Loaded neural weights bring the high-water mark to 72.8 MiB.
    em++ holden-port.cpp "-I$holden" @common '-sINITIAL_MEMORY=79691776' '-sEXPORTED_FUNCTIONS=_initialize,_reset,_step,_state,_set_learned,_skeleton,_orientations,_debug_path,_set_option' '-sEXPORTED_RUNTIME_METHODS=FS,HEAPF32,HEAP32' -o holden-core.mjs
} finally {
    Pop-Location
}
node "$PSScriptRoot/test-simple-port.mjs"
node "$PSScriptRoot/simple-skin.mjs"
$nativeSimple = "$local/simple-side-review/capture/rendered-poses.txt"
if (Test-Path $nativeSimple) {
    node "$PSScriptRoot/simple-skin-test.mjs" $nativeSimple
} else {
    node "$PSScriptRoot/simple-skin-test.mjs"
}
node "$PSScriptRoot/test-holden-port.mjs"
$blender = 'C:/Program Files/Blender Foundation/Blender 5.2/blender.exe'
& $blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/holden-mesh.py" -- "$holden/resources/character.bin" "$holdenBuild/Holden.glb"
if (-not (Test-Path "$local/dcl-retarget-look/wearables.json")) {
    & "$PSScriptRoot/fetch-dcl-retarget-look.ps1"
}
$unity = "$env:ProgramFiles/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe"
$pontonData = "$local/ponton-port-data"
if (!(Test-Path "$pontonData/Joe.glb") -or !(Test-Path "$pontonData/joe-bind.ts") -or !(Test-Path "$pontonData/JLData.mmpose")) {
    if (!(Test-Path $unity)) { throw "The source Ponton/Joe export requires Unity 6000.3.9f1 at $unity." }
    if (!(Test-Path "$local/ponton-upstream/.git")) {
        git -C $local init ponton-upstream
        git -C "$local/ponton-upstream" fetch --depth 1 https://github.com/JLPM22/MotionMatching.git 35fc8ee9a0fd97f12de458ea81eaef7c8219d87a
        git -C "$local/ponton-upstream" checkout --detach FETCH_HEAD
    }
    $pontonProject = "$local/ponton-reference"
    & "$PSScriptRoot/prepare-ponton.ps1" -LocalDirectory $local
    Copy-Item -LiteralPath "$PSScriptRoot/emm-bryce.cs" -Destination "$pontonProject/Assets/JoeCapture.cs"
    foreach ($method in 'PontonExport.Export','EmmBryceCapture.StartExport') {
        $flags = if ($method -eq 'PontonExport.Export') { '-quit' } else { '-pontonJoe' }
        $argsUnity = @('-batchmode','-nographics','-projectPath',('"' + $pontonProject + '"'),
            '-executeMethod',$method,$flags,'-logFile',('"' + "$local/joe-$method.log" + '"'))
        $child = Start-Process $unity -ArgumentList $argsUnity -WindowStyle Hidden -Wait -PassThru
        if ($child.ExitCode -ne 0) { throw "Joe/Ponton export failed in ${method}: see $local/joe-$method.log" }
    }
    uv run --with numpy --with scipy --with pillow "$PSScriptRoot/emm-bryce.py" $local Joe
}
$dressed = "$local/dcl-retarget-look/DressedBaseMale.glb"
& $blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/compose-dcl-retarget-look.py" -- "$local/dcl-retarget-look" $dressed
& $blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/dcl-reference-rig.py" -- $dressed "$simpleBuild/simple.db" "$holden/resources/character.bin" "$local/ponton-port-data/bind.json" "$voxell/assets/glb/model_skeleton_mixamo.glb" "$voxell/assets/motion_data/motion_data.json" "$local/dcl-retarget"
New-Item -ItemType Directory -Force -Path "$local/sousa-port-data" | Out-Null
& $sousaGodot --headless --path $sousaDemo --script "$PSScriptRoot/sousa-sample.gd" -- "$local/sousa-port-data"
New-Item -ItemType Directory -Force -Path "$local/sousa-skin" | Out-Null
& $sousaGodot --headless --path $sousaDemo --script "$PSScriptRoot/sousa-skin-export.gd" -- "$local/sousa-skin"
node "$PSScriptRoot/sousa-skin.mjs"
if (!(Test-Path -LiteralPath "$local/orpan-upstream/index.html")) {
    git -C $local clone https://github.com/OrpanAp/Motion-Matching-Playground.git orpan-upstream
    git -C "$local/orpan-upstream" checkout --detach c462a66ab998540059b8dca267a007d3f3098b55
}
node "$PSScriptRoot/orpan-build.mjs"
if (!(Test-Path -LiteralPath "$local/carousel-data/meta.json") -or
    !(Test-Path -LiteralPath "$local/carousel-data/ch24.glb") -or
    !(Test-Path -LiteralPath "$local/carousel-data/ch24-bind.json")) {
    & "$PSScriptRoot/carousel-native.ps1"
}
& $blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/player-clips.py"
& $blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/simple-foot-fit.py"
if (!(Test-Path -LiteralPath "$local/emm-port-data/meta.json") -or !(Test-Path -LiteralPath "$local/emm-port-data/Bryce.glb")) {
    & "$PSScriptRoot/emm-build.ps1" -LocalDirectory $local -Blender $blender
} else {
    & $blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/emm-clips.py"
}
& "$PSScriptRoot/o3de-build-lab.ps1" -Blender $blender
node "$PSScriptRoot/stage-references.mjs"
node "$PSScriptRoot/test-player-clips.mjs"
pnpm --dir "$local/references-scene" run build --production
