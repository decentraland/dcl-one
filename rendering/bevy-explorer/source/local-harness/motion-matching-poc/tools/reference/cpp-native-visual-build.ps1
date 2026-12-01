param([switch]$Rig)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
$local=(Resolve-Path (Join-Path $PSScriptRoot '../../.local')).Path
$out=Join-Path $local 'cpp-native-visual'
$upstream=Join-Path $local 'delfem-mm-upstream'
$third=Join-Path $upstream '3rd_party'
$viewerBuild=Join-Path $out 'viewer-build'
$cmake=(Get-Command cmake -ErrorAction SilentlyContinue).Source
if (!$cmake) {
    $vswhere="${env:ProgramFiles(x86)}/Microsoft Visual Studio/Installer/vswhere.exe"
    $cmake=(& $vswhere -latest -products '*' -find 'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe')
}
if (!$cmake) { throw 'CMake is required to build the original Simple viewer.' }
& $cmake -S "$upstream/Source" -B $viewerBuild -G 'Visual Studio 17 2022' -A x64
& $cmake --build $viewerBuild --config Release --target ImGui --parallel
$holden=Join-Path $local 'holden-upstream'
$deps=Join-Path $local 'holden-deps'
$ray=Join-Path $deps 'raylib-5.0_win64_msvc16'
New-Item -ItemType Directory -Force $deps | Out-Null
function Get-PinnedViewerFile($destination,$url,$sha256) {
    if (!(Test-Path -LiteralPath $destination)) { Invoke-WebRequest $url -OutFile $destination }
    if ((Get-FileHash -LiteralPath $destination).Hash -ne $sha256) { throw "Unexpected dependency checksum: $destination" }
}
Get-PinnedViewerFile "$deps/raygui.h" 'https://raw.githubusercontent.com/raysan5/raygui/4.0/src/raygui.h' '36491F2067A5FF18E366F950DDE2945BBCF9F75C1AB560FF9C8CA3AB6C7D0145'
Get-PinnedViewerFile "$ray.zip" 'https://github.com/raysan5/raylib/releases/download/5.0/raylib-5.0_win64_msvc16.zip' 'DCB0A3A5E246D475C711E84B3356AF0E9B06702FAEF4E0A34749B9E9BDBD07F0'
if (!(Test-Path -LiteralPath "$ray/lib/raylib.lib")) { Expand-Archive -LiteralPath "$ray.zip" -DestinationPath $deps }
node "$PSScriptRoot/cpp-native-visual.mjs" prepare simple
node "$PSScriptRoot/cpp-native-visual.mjs" prepare classic
$srcDir=(Join-Path $upstream 'Source').Replace('\','/')
$defines=@('-DNDEBUG','-D_USE_MATH_DEFINES','-DNOMINMAX','-D_CRT_SECURE_NO_WARNINGS','-DDFM2_HEADER_ONLY=ON',('-DPATH_SOURCE_DIR="'+$srcDir+'"'))
$includes=@("-I$srcDir","-I$third/glfw/include","-I$third/delfem2/include","-I$third/imguiglfw/include")
$suffix=if($Rig){'-rig-view'}else{'-view'}
clang++ -O2 -std=c++17 -w @defines @includes "$out/simple-view.cpp" "$viewerBuild/Release/ImGui.lib" "$viewerBuild/glfw/src/Release/glfw3.lib" -lopengl32 -lglu32 -lgdi32 -lwinmm -lshell32 -luser32 -o "$out/simple$suffix.exe"
clang++ -O2 -std=c++17 -w -DPLATFORM_DESKTOP "-I$holden" "-I$local/holden-deps" "-I$ray/include" "$out/classic-view.cpp" "$ray/lib/raylib.lib" -lopengl32 -lgdi32 -lwinmm -luser32 -lshell32 -o "$out/classic$suffix.exe"
