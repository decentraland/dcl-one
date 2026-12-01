param([string]$Blender = "$env:ProgramFiles/Blender Foundation/Blender 5.2/blender.exe")
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$local = (Resolve-Path "$PSScriptRoot/../../.local").Path
$source = Join-Path $local 'o3de-upstream'
$engine = Join-Path $local 'o3de-sdk/o3de_26.10'
$native = Join-Path $local 'o3de-native'
$port = Join-Path $local 'o3de-port-data'
$revision = 'b6122815be0e5cd2a76d91d58773e744229f1e81'
if (!(Test-Path "$source/.git")) {
    git -C $local clone --depth 1 --single-branch --branch 2610.0 --no-checkout --filter=blob:none --sparse https://github.com/o3de/o3de.git o3de-upstream
    # Materialize only the demo's exact LFS files; o3de-import verifies their object IDs.
    git -C $source -c filter.lfs.smudge= -c filter.lfs.process= -c filter.lfs.required=false sparse-checkout set Gems/MotionMatching
    git -C $source -c filter.lfs.smudge= -c filter.lfs.process= -c filter.lfs.required=false checkout --detach $revision
}
if ((git -C $source rev-parse HEAD) -ne $revision) { throw 'Expected the stock O3DE 26.10 Motion Matching Gem.' }
uv run --no-project "$PSScriptRoot/o3de-import.py" --fetch
$rawBank = 'local-poses.f32','rig.csv','clips.csv','match-frames.csv','match-features.f32','pose-gap-features.csv','kd-columns.csv','kd-nodes.csv','kd-frames.u32'
$bankReady = -not $rawBank.Where({ !(Test-Path "$native/$_") -or (Get-Item "$native/$_").Length -eq 0 })
if ($bankReady) {
    $last = (Import-Csv "$native/clips.csv")[-1]
    $frames = [long]$last.first + [long]$last.count
    $joints = (Import-Csv "$native/rig.csv").Count
    $featureRows = ([IO.File]::ReadAllLines("$native/match-frames.csv")).Length - 1
    $bankReady = ((Get-Item "$native/local-poses.f32").Length -eq $frames * $joints * 40) -and
        ((Get-Item "$native/match-features.f32").Length -eq $featureRows * 59 * 4)
}
if (!$bankReady) {
    $processor = "$engine/bin/Windows/profile/Default/AssetProcessorBatch.exe"
    if (!(Test-Path $processor)) {
        $archive = Join-Path $local 'o3de-portable.zip'
        $checksum = '873414DE835C29BA962CA04A3B3B356E14D01B508929E0F93B5EB128ABD70370'
        if (!(Test-Path $archive)) {
            Invoke-WebRequest 'https://o3debinaries.org/main/Latest/Windows/o3de_windows_2610_0-portable.zip' -OutFile "$archive.part"
            if ((Get-FileHash "$archive.part").Hash -ne $checksum) { throw 'Unexpected O3DE 26.10 SDK archive' }
            Move-Item -LiteralPath "$archive.part" -Destination $archive
        }
        if ((Get-FileHash $archive).Hash -ne $checksum) { throw 'O3DE 26.10 SDK checksum mismatch' }
        $sdk = (New-Item -ItemType Directory -Force "$local/o3de-sdk").FullName
        tar -xf $archive -C $sdk
    }
    & "$PSScriptRoot/o3de-stage.ps1" -Project $native -Engine $engine
    & "$PSScriptRoot/o3de-build-probe.ps1" -Project $native -Checkout $source -Engine $engine
    $log = "$native/asset-build.log"
    $job = Start-Process $processor -ArgumentList @(('--project-path="' + $native + '"'),
        ('--engine-path="' + $engine + '"'),'--platforms=pc','--enableRandomListeningPort') -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput $log
    $cache = "$native/Cache/pc"
    $required = 'assets/levels/graphinput/graphinput.spawnable','character/rinmm.actor','character/rinmm.fbx.azmodel','character/rinmm.fbx.skinmeta'
    $missing = @($required.Where({ !(Test-Path "$cache/$_") }))
    if ($missing.Count -or @(Get-ChildItem "$cache/animations" -Filter '*.motion' -ErrorAction SilentlyContinue).Count -lt 17) {
        throw "Missing native graph or motions. AssetProcessor exit $($job.ExitCode), see $log."
    }
    & "$PSScriptRoot/o3de-record.ps1" -Engine $engine -Project $native -GraphInput -ExportBank
}
node "$PSScriptRoot/o3de-pack.mjs"
& $Blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/o3de-clips.py"
& $Blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/o3de-skin-export.py"
& $Blender -b --factory-startup --python-exit-code 1 --python "$PSScriptRoot/o3de-skin.py"
uv run --with numpy --with scipy "$PSScriptRoot/o3de-skin-test.py"
