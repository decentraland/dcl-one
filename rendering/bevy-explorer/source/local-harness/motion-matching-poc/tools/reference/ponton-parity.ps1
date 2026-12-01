param(
    [Parameter(Mandatory)] [string] $Scenarios,
    [string] $LocalDirectory = "$PSScriptRoot/../../.local",
    [string] $Unity = "$env:ProgramFiles/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe",
    [string[]] $Case,
    [switch] $Build
)
$ErrorActionPreference='Stop'
$local=(Resolve-Path $LocalDirectory).Path
$exe=Join-Path $local 'ponton-player/PontonReference.exe'
if ($Build -or !(Test-Path $exe)) {
    & "$PSScriptRoot/prepare-ponton.ps1" -LocalDirectory $local
    $project=Join-Path $local 'ponton-reference'
    Copy-Item "$PSScriptRoot/PontonReplay.cs" "$project/Assets/PontonReplay.cs" -Force
    $buildProcess=Start-Process $Unity -WindowStyle Hidden -PassThru -Wait -ArgumentList @(
        '-batchmode','-nographics','-quit','-projectPath',('"'+$project+'"'),
        '-executeMethod','BuildPontonReference.Build','-logFile',('"'+$local+'/ponton-build.log"'))
    if ($buildProcess.ExitCode -ne 0 -or !(Test-Path $exe)) {throw 'Could not build the Ponton native player'}
}
$fixtures=@((Get-ChildItem $Scenarios -Filter '*__fps60.json').FullName)+@("$PSScriptRoot/carousel-circle-keys.json")
$all=@($fixtures | ForEach-Object {Get-Content $_ -Raw | ConvertFrom-Json -AsHashtable})
$sides=node "$PSScriptRoot/lateral-reversals.mjs"
if($LASTEXITCODE){throw 'Could not read the shared lateral scenarios'}
$all+=@($sides | ConvertFrom-Json -AsHashtable)
foreach($s in $all) {
    if($Case -and $s.id -notin $Case) {continue}
    $s.fps=60
    # Unity's default 2D Vector composite normalizes diagonal keyboard input.
    foreach($e in $s.events) {
        $length=[Math]::Sqrt($e.right*$e.right+$e.fwd*$e.fwd)
        if($length -gt 1){$e.right/=$length; $e.fwd/=$length}
    }
    $out=Join-Path $local ('ponton-parity/'+$s.id)
    New-Item -Type Directory -Force $out | Out-Null
    $inputFile=Join-Path $out 'input.json'
    $s|ConvertTo-Json -Depth 8|Set-Content $inputFile -Encoding utf8
    $child=Start-Process $exe -WindowStyle Hidden -PassThru -ArgumentList @(
        '-batchmode','-nographics','-parityScenario',('"'+$inputFile+'"'),'-parityOutput',('"'+$out+'"'),'-logFile',('"'+$out+'/unity.log"'))
    try {
        if(!$child.WaitForExit(120000)) {throw "Native Ponton timed out in $($s.id)"}
        if($child.ExitCode -ne 0){throw "Native Ponton exited $($child.ExitCode) in $($s.id)"}
    } finally {
        if(!$child.HasExited){$child.Kill();$child.WaitForExit()}
        $child.Dispose()
    }
    $trace=Get-Content "$out/trace.json" -Raw|ConvertFrom-Json
    if($trace.scenario -ne $s.id -or [Math]::Abs($trace.frames.Count-$s.duration*60) -gt 1){throw "Incomplete native capture $($s.id)"}
    Write-Output ($s.id+' '+$trace.frames.Count)
}
