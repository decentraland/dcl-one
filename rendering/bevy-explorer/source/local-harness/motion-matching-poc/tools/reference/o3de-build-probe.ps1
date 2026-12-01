param(
    [string]$Engine = "$PSScriptRoot/../../.local/o3de-sdk/o3de_26.10",
    [string]$Checkout = "$PSScriptRoot/../../.local/o3de-upstream",
    [string]$Project = "$PSScriptRoot/../../.local/o3de-native"
)
$ErrorActionPreference = "Stop"
$Engine = (Resolve-Path $Engine).Path
$Checkout = (Resolve-Path $Checkout).Path
$Project = (Resolve-Path $Project).Path
$sdkBin = "$Engine/bin/Windows/profile/Default"
$lib = "$Engine/lib/Windows/profile/Default"
$vswhere = "${env:ProgramFiles(x86)}/Microsoft Visual Studio/Installer/vswhere.exe"
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw "MSVC x64 build tools missing" }
$argsFile = "$Project/probe-build.rsp"
$overlay = "$Project/probe-headers"
New-Item -ItemType Directory -Force $overlay | Out-Null
# Permit a read-only inspection of the shipped Gem's internal matcher state.
# Only C++ access specifiers change in these local copies. The native Gem DLL
# still performs all search, playback and blending.
foreach ($header in 'KdTree.h','MotionMatchingInstance.h') {
    $original = Get-Content "$Checkout/Gems/MotionMatching/Code/Source/$header" -Raw
    $original.Replace('private:', 'public:') | Set-Content -Encoding utf8 "$overlay/$header"
}
$rapid = 'RapidJSON-1.1.0-rev1-multiplatform'
if (!(Test-Path "$Project/$rapid/RapidJSON/include/rapidjson/rapidjson.h")) {
    $archive = "$Project/$rapid.tar.xz"
    Invoke-WebRequest "https://prod.packages.o3debinaries.org/$rapid.tar.xz" -OutFile $archive
    if ((Get-FileHash $archive).Hash -ne '2f5e26ecf86c3b7a262753e7da69ac59928e78e9534361f3d00c1ad5879e4023') { throw 'RapidJSON archive hash mismatch' }
    New-Item -ItemType Directory -Force "$Project/$rapid" | Out-Null
    tar.exe -xf $archive -C "$Project/$rapid"
}
$includes = @(
    $overlay,
    "$Project/$rapid/RapidJSON/include",
    "$Engine/Code/Framework/AzCore", "$Engine/Code/Framework/AzCore/Platform/Windows",
    "$Engine/Code/Framework/AzFramework", "$Engine/Code/Framework/AzFramework/Platform/Windows",
    "$Engine/Code/Framework/AtomCore",
    "$Engine/Code/Legacy/CryCommon", "$Engine/Gems/EMotionFX/Code",
    "$Engine/Gems/EMotionFX/Code/Include", "$Engine/Gems/EMotionFX/Code/Source",
    "$Engine/Gems/StartingPointInput/Code/Include",
    "$Checkout/Gems/MotionMatching/Code/Source", "$Checkout/Gems/MotionMatching/Code/Include",
    "$Engine/Gems/ImGui/Code/Include", "$Engine/Gems/Atom/RPI/Code/Include", "$Engine/Gems/Atom/RHI/Code/Include",
    "$Engine/Gems/Atom/Feature/Common/Code/Include",
    "$Engine/Gems/Atom/RHI/Code/Platform/Windows", "$Engine/Gems/Atom/Utils/Code/Include",
    "$Engine/Gems/Atom/Asset/Shader/Code/Include"
)
$compilerFlags = '/nologo /LD /std:c++20 /Zc:preprocessor /permissive- /EHsc /MD /O2 /D_WINDOWS /DNDEBUG /D_PROFILE /DAZ_PROFILE_BUILD /DAZ_ENABLE_TRACING /DEMFX_DEVELOPMENT_BUILD /DEMFX_ANIMGRAPH_PROFILER_ENABLED /DWIN32_LEAN_AND_MEAN /DNOMINMAX'
@(
    $compilerFlags
    $includes | ForEach-Object { '/I"' + $_ + '"' }
    '/Fo"' + $Project + '/probe.obj"'
    '"' + $PSScriptRoot + '/o3de-probe.cpp"'
    '/link /OPT:REF /OUT:"' + $sdkBin + '/MotionReferenceProbe.dll" /IMPLIB:"' + $Project + '/probe.lib" /LIBPATH:"' + $lib + '" MotionMatching.Static.lib EMotionFXStaticLib.lib ImGui.imguilib.lib ImGui.ImGuiLYUtils.lib Atom_Feature_Common.Public.lib Atom_RPI.Public.lib Atom_RHI.Reflect.lib AtomCore.lib AzCore.lib AzFramework.lib'
) | Set-Content -Encoding ascii $argsFile
$bat = "$Project/probe-build.cmd"
@('@echo off', "call `"$vs/Common7/Tools/VsDevCmd.bat`" -no_logo -arch=x64 -host_arch=x64", "cl @`"$argsFile`"") | Set-Content -Encoding ascii $bat
& $bat
if ($LASTEXITCODE -ne 0) { throw "Probe compilation failed ($LASTEXITCODE)" }
$file = "$Project/Registry/reference.o3demotionreference_gamelauncher.setreg"
$registry = Get-Content $file -Raw | ConvertFrom-Json -AsHashtable
$registry.O3DE.Gems.MotionReferenceProbe = @{ Targets = @{ MotionReferenceProbe = @{ Modules = @("MotionReferenceProbe.dll") } } }
$registry | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 $file
