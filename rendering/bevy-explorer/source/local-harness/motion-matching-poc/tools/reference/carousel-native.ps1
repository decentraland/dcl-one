param(
  [string]$Unity = 'C:/Program Files/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe',
  [string]$ScenarioDir = 'C:/DCL/ONE/.agent-work/locomotion/scenarios-anim-h',
  [switch]$Render
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$up = Join-Path $root '.local/carousel-upstream'
$native = Join-Path $root '.local/carousel-native'
if (!(Test-Path "$up/.git")) {
  git -C "$root/.local" clone https://github.com/CarouselDancing/motion-matching-demo carousel-upstream
  if ($LASTEXITCODE) { throw 'Carousel clone failed' }
  git -C $up checkout --detach e674576ec2a0c3c1b629381d8246aa0e55552b2b
  if ($LASTEXITCODE) { throw 'Pinned Carousel revision unavailable' }
}
if ((git -C $up rev-parse HEAD) -ne 'e674576ec2a0c3c1b629381d8246aa0e55552b2b') { throw 'Unexpected Carousel revision' }
git -C $up -c url.https://github.com/.insteadOf=git@github.com: submodule update --init mm_demo/Assets/MotionMatching
if ($LASTEXITCODE) { throw 'Carousel package checkout failed' }
$db = Join-Path $root '.local/holden-upstream/resources/database.bin'
if ((Get-FileHash $db).Hash -ne '1212e97aee2c1bdf80caf60d9bf8c151d4c2d4631b285dc88a7ccb756daeb4d8') { throw 'Required original LFS database is missing' }
New-Item "$native/Assets/Editor","$native/Assets/Resources","$native/Packages","$root/.local/carousel-data","$root/.local/carousel-traces" -ItemType Directory -Force | Out-Null
& {
  # Successful robocopy status is a bitmask (0..7). Other native tools keep the caller's policy.
  $PSNativeCommandUseErrorActionPreference = $false
  & robocopy "$up/mm_demo/Assets" "$native/Assets" /E /XD .git /XF .git /NFL /NDL /NJH /NJS /NP
  if ($LASTEXITCODE -ge 8) { throw "Source copy failed with robocopy status $LASTEXITCODE" }
}
Copy-Item "$up/mm_demo/ProjectSettings" "$native" -Recurse -Force
Copy-Item $db "$native/Assets/Resources/loco_database.bin.txt" -Force
Copy-Item "$PSScriptRoot/carousel-probe.cs" "$native/Assets/Editor/CarouselProbe.cs" -Force
Copy-Item "$PSScriptRoot/carousel-render.cs" "$native/Assets/Editor/CarouselRender.cs" -Force
Copy-Item "$PSScriptRoot/carousel-skin.cs" "$native/Assets/Editor/CarouselSkin.cs" -Force
Set-Content "$native/Packages/manifest.json" '{"dependencies":{"com.unity.ugui":"2.0.0","com.unity.modules.animation":"1.0.0","com.unity.modules.physics":"1.0.0","com.unity.modules.imgui":"1.0.0","com.unity.modules.jsonserialize":"1.0.0"}}'
$controller = "$native/Assets/MotionMatching/Scripts/LocomotionController.cs"
$original = [IO.File]::ReadAllText($controller)
$instrumented = $original.Replace('Input.GetAxis("Vertical")','CarouselReplayInputs.vertical').Replace('Input.GetAxis("Horizontal")','CarouselReplayInputs.horizontal')
if ($instrumented -eq $original) { throw 'Input seam no longer matches original' }
[IO.File]::WriteAllText($controller,$instrumented)
[IO.File]::WriteAllText("$native/Assets/CarouselReplayInputs.cs",'public static class CarouselReplayInputs { public static float horizontal, vertical; }')
$env:CAROUSEL_DATA = "$root/.local/carousel-data"
$env:CAROUSEL_TRACES = "$root/.local/carousel-traces"
$fixtures = New-Item "$root/.local/carousel-fixtures" -ItemType Directory -Force
Copy-Item (Join-Path $ScenarioDir "*.json") $fixtures.FullName -Force
Copy-Item "$PSScriptRoot/carousel-circle-keys.json" $fixtures.FullName -Force
foreach ($scenario in (node "$PSScriptRoot/lateral-reversals.mjs" | ConvertFrom-Json)) {
    $scenario | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $fixtures.FullName ($scenario.id+'.json'))
}
$env:CAROUSEL_SCENARIOS = $fixtures.FullName
$log = "$root/.local/carousel-native.log"
$p = Start-Process -PassThru -Wait -WindowStyle Hidden -FilePath $Unity -ArgumentList @('-batchmode','-nographics','-quit','-accept-apiupdate','-projectPath',("`"$native`""),'-executeMethod','CarouselProbe.Export','-logFile',("`"$log`""))
if ($p.ExitCode -ne 0) { throw "Unity exited $($p.ExitCode). See $log" }

& uv run --with pillow "$PSScriptRoot/carousel-skin.py"
if($LASTEXITCODE) { throw "Ch24 glTF packing failed" }
if ($Render) {
  $renderLog = "$root/.local/carousel-render.log"
  $renderProcess = Start-Process -PassThru -Wait -WindowStyle Hidden -FilePath $Unity -ArgumentList @('-batchmode','-force-d3d11','-quit','-projectPath',("`"$native`""),'-executeMethod','CarouselRender.Export','-logFile',("`"$renderLog`""))
  if ($renderProcess.ExitCode -ne 0) { throw "Ch24 GPU reference render failed. See $renderLog" }
}
