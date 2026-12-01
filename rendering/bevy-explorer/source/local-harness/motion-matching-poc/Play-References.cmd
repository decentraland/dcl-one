@echo off
setlocal
set "reference=%~dp0.local"
set "holden=%reference%\holden-upstream"
set "ponton=%reference%\ponton-player"
set "voxell=%reference%\voxell-upstream"
set "sousa=%reference%\sousa-reference"
set "simple=%reference%\delfem-mm-upstream"
set "unreal=C:\Program Files\Epic Games\UE_5.8\Engine\Binaries\Win64\UnrealEditor.exe"
set "gasp=C:\DCL\UE5\GameAnimationSample\GameAnimationSample.uproject"
set "kinema=%reference%\day-kinema-output\stock-demo"
set "motionbricks=%reference%\day-motionbricks"
set "lab=http://localhost:5184/?baseDomain=decentraland.zone&realm=http%%3A%%2F%%2F127.0.0.1%%3A8135&position=24%%2C44&portables=http%%3A%%2F%%2Flocalhost%%3A8237&bridgePort=8110&guest=1"

for %%F in (
  "%holden%\controller-playtest.exe"
  "%ponton%\PontonReference.exe"
  "%voxell%\target\debug\bevy_motion_matching.exe"
  "%sousa%\Godot_v4.6-stable_win64.exe"
  "%sousa%\godot-motion-matching-demo-master\playtest.gd"
  "%simple%\build-audit\Release\Runtime_demo_mm.exe"
) do (
  if not exist "%%~F" (
    echo Missing local playtest file: %%~F
    if /i not "%~1"=="--check" pause
    exit /b 1
  )
)
if /i "%~1"=="--check" exit /b 0

:menu
echo.
echo   1  Holden Classic / Learned   WASD, Ctrl to walk, toggle Learned in the panel
echo   2  Ponton Unity               WASD
echo   3  Voxell Bevy                Play Mode ^> Enable Play Mode, WASD + Shift to run
echo   4  Sousa Godot                WASD, Space to jump
echo   5  Simple Motion Matching     WASD + Shift to run, R to reset
echo   6  Naurk GAM                  Browser demo, choose Motion Matching or State Machine
echo   7  Epic Game Animation Sample   Unreal original, WASD, Shift, Ctrl, Space
echo   8  Kinema                      Unity original, WASD, Space
echo   9  NVIDIA MotionBricks         SOMA Scene Preview, WASD, Space for max speed
echo   B  Motion Matching in Bevy    Choose a controller in DEBUG
echo   Q  Quit
choice /c 123456789BQ /n /m "Choose a reference: "
if errorlevel 11 exit /b 0
if errorlevel 10 goto bevy
if errorlevel 9 goto motionbricks
if errorlevel 8 goto kinema
if errorlevel 7 goto gasp
if errorlevel 6 goto naurk
if errorlevel 5 goto simple
if errorlevel 4 goto sousa
if errorlevel 3 goto voxell
if errorlevel 2 goto ponton
if errorlevel 1 goto holden
exit /b 1

:holden
start "" /wait /d "%holden%" "%holden%\controller-playtest.exe"
goto menu

:ponton
start "" /wait /d "%ponton%" "%ponton%\PontonReference.exe" -screen-fullscreen 0 -screen-width 1280 -screen-height 720
goto menu

:voxell
set "BEVY_ASSET_ROOT=%voxell%"
start "" /wait /d "%voxell%" "%voxell%\target\debug\bevy_motion_matching.exe"
set "BEVY_ASSET_ROOT="
goto menu

:sousa
start "" /wait /d "%sousa%\godot-motion-matching-demo-master" "%sousa%\Godot_v4.6-stable_win64.exe" --path "%sousa%\godot-motion-matching-demo-master" --script res://playtest.gd
goto menu

:simple
start "" /wait /d "%simple%" "%simple%\build-audit\Release\Runtime_demo_mm.exe"
goto menu

:naurk
start "" "https://naurk.itch.io/gam-project"
goto menu

:gasp
if not exist "%unreal%" goto missingOptional
if not exist "%gasp%" goto missingOptional
start "" /wait "%unreal%" "%gasp%" -game -Windowed -ResX=1280 -ResY=720
goto menu

:kinema
if not exist "%kinema%\KinemaDemo.exe" goto missingOptional
start "" /wait /d "%kinema%" "%kinema%\KinemaDemo.exe" -screen-fullscreen 0 -screen-width 1280 -screen-height 720
goto menu

:motionbricks
if not exist "%motionbricks%\.venv\Scripts\python.exe" goto missingOptional
start "" /wait /d "%motionbricks%" "%motionbricks%\.venv\Scripts\python.exe" -m app.scene_preview --scene assets/scenes/soma_gym.scene.json
goto menu

:bevy
start "" "%lab%"
goto menu

:missingOptional
echo This local reference is unavailable on this machine.
goto menu
