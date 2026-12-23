@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Open a folder in AI Explorer from a terminal (installed next to the app,
rem which the installer puts on PATH):
rem   aie                   current folder, CLI picked by the app's pane settings
rem   aie claude            current folder in a claude tab
rem   aie codex D:\repo     that folder in a codex tab
rem Messages stay ASCII: cmd reads this file in the console code page.

rem Read %~dp0 here, before any shift: shift moves %0 too.
set "AIE_HOME=%~dp0"
set "AIE_EXE=%~dp0AI Explorer.exe"
set "AIE_TOOL="
set "AIE_DIR="

:args
if "%~1"=="" goto run
if /i "%~1"=="-h" goto help
if /i "%~1"=="--help" goto help
if "%~1"=="/?" goto help
set "AIE_IS_TOOL="
for %%T in (claude codex agy opencode cursor shell) do if /i "%~1"=="%%T" set "AIE_IS_TOOL=%%T"
if defined AIE_IS_TOOL goto tool
set "AIE_DIR=%~f1"
shift
goto args
:tool
set "AIE_TOOL=%AIE_IS_TOOL%"
shift
goto args

:run
if not exist "%AIE_EXE%" goto noapp
if not defined AIE_DIR set "AIE_DIR=%CD%"
if exist "%AIE_DIR%\" goto found
echo aie: folder not found: "%AIE_DIR%"
exit /b 1
:found
rem A trailing backslash would escape the closing quote ("D:\repo\"), so
rem drop it - except on a drive root, which becomes "C:\." instead.
if not "%AIE_DIR:~-1%"=="\" goto launch
if "%AIE_DIR:~-2%"==":\" goto root
set "AIE_DIR=%AIE_DIR:~0,-1%"
goto launch
:root
set "AIE_DIR=%AIE_DIR%."
:launch
rem Always pass --cwd: the app ignores a bare "." and needs a real path.
rem /d: if this starts the app, it keeps running in the tray - started from
rem the terminal's folder, it would hold that folder open (no rename/delete).
if defined AIE_TOOL goto withtool
start "" /d "%AIE_HOME%." "%AIE_EXE%" --cwd "%AIE_DIR%"
exit /b 0
:withtool
start "" /d "%AIE_HOME%." "%AIE_EXE%" --cwd "%AIE_DIR%" --tool %AIE_TOOL%
exit /b 0

:noapp
echo aie: AI Explorer.exe not found next to this script ("%AIE_HOME%").
exit /b 1

:help
echo Usage: aie [claude^|codex^|agy] [folder]
echo   Opens the folder (default: the current folder) as a tab in AI Explorer.
echo   Without a CLI name, the app picks one from its pane settings.
exit /b 0
