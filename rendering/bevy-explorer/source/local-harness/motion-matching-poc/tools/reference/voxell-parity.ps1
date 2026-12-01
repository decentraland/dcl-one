param(
    [string]$Scenarios = 'C:/DCL/ONE/.agent-work/locomotion/scenarios-anim-h',
    [string[]]$Cases,
    [switch]$Build,
    [switch]$BuildRig,
    [switch]$Pictures
)
$ErrorActionPreference = 'Stop'
$local = (Resolve-Path "$PSScriptRoot/../../.local").Path
$upstream = Join-Path $local 'voxell-upstream'
if ($BuildRig) {
    New-Item -ItemType Directory -Force "$upstream/src/bin" | Out-Null
    Copy-Item "$PSScriptRoot/voxell-replay.rs" "$upstream/src/bin/rig_replay.rs" -Force
    cargo build --offline --manifest-path "$upstream/Cargo.toml" --bin rig_replay
    if ($LASTEXITCODE) { throw 'Could not build the native Voxell rig recorder' }
    return
}
$exe = Join-Path $upstream 'target/debug/parity_replay.exe'
if ($Build -or !(Test-Path $exe)) {
    New-Item -ItemType Directory -Force "$upstream/src/bin" | Out-Null
    Copy-Item "$PSScriptRoot/voxell-replay.rs" "$upstream/src/bin/parity_replay.rs" -Force
    cargo build --offline --manifest-path "$upstream/Cargo.toml" --bin parity_replay
    if ($LASTEXITCODE) { throw 'Could not build the native Voxell replay' }
}
$out = (New-Item -ItemType Directory -Force "$local/voxell-parity").FullName
$circle = Get-Content "$PSScriptRoot/carousel-circle-keys.json" -Raw | ConvertFrom-Json
$circle | Add-Member -NotePropertyName fps -NotePropertyValue 60 -Force
$circle | ConvertTo-Json -Depth 5 | Set-Content "$out/circle-keys.json"
$files = @((Get-ChildItem -LiteralPath $Scenarios -Filter '*__fps60.json').FullName) + "$out/circle-keys.json"
$sideJson = node "$PSScriptRoot/lateral-reversals.mjs"
if ($LASTEXITCODE) { throw 'Could not read the shared lateral scenarios' }
foreach ($side in ($sideJson | ConvertFrom-Json)) {
    $path = Join-Path $out ($side.id+'.json')
    $side | ConvertTo-Json -Depth 5 | Set-Content $path
    $files += $path
}
if ('voxell-running-turns' -in $Cases) { $files += "$PSScriptRoot/voxell-running-turns.json" }
$env:BEVY_ASSET_ROOT = $upstream
$failed = @()
foreach ($file in $files) {
    $scenario = Get-Content -Raw $file | ConvertFrom-Json
    $name = $scenario.id
    if ($Cases -and $name -notin $Cases) { continue }
    $dest = (New-Item -ItemType Directory -Force "$out/$name").FullName
    $arguments = @(('"' + $file + '"'), ('"' + $dest + '"'))
    if (!$Pictures) { $arguments += '--no-pictures' }
    $p = Start-Process $exe -ArgumentList $arguments -WorkingDirectory $upstream -WindowStyle Hidden -PassThru `
        -RedirectStandardError "$dest/native.log" -RedirectStandardOutput "$dest/native.stdout"
    if (!$p.WaitForExit(100000)) {
        $p.Kill()
        throw "Native Voxell timed out in $name. See $dest/native.log"
    }
    if ($p.ExitCode) { throw "Native Voxell failed in $name. See $dest/native.log" }
    $result = node "$PSScriptRoot/test-voxell-port.mjs" "$dest/trace.json" $file
    if ($LASTEXITCODE) { $failed += $name }
    $result | Set-Content "$dest/synthetic.json"
    Write-Output "$name $result"
}
if ($failed) { throw "Voxell synthetic parity diverged in $($failed -join ', ')" }
