@echo off
rem AI Explorer 설치본 빌드
rem   build.bat            버전을 물어본 뒤 빌드 (Enter = package.json 버전)
rem   build.bat 3.5.2      지정 버전으로 빌드
rem 버전이 package.json과 다르면 package.json/package-lock.json도 그 버전으로 맞춥니다.
setlocal
chcp 65001 >nul
cd /d "%~dp0"

for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "CUR=%%v"
if not defined CUR (
  echo [오류] Node.js를 찾을 수 없거나 package.json을 읽지 못했습니다.
  goto :fail
)

set "VER_ARG=%~1"
set "VER=%~1"
if defined VER goto :have_ver
echo 현재 package.json 버전: %CUR%
set /p "VER=빌드할 버전 (Enter = %CUR%): "
if not defined VER set "VER=%CUR%"
:have_ver

if not "%VER%"=="%CUR%" (
  echo package.json 버전 변경: %CUR% -^> %VER%
  call npm version %VER% --no-git-tag-version --allow-same-version >nul
  if errorlevel 1 (
    echo [오류] package.json 버전 변경 실패: %VER%
    goto :fail
  )
)

rem PowerShell 7에서 부르면 그쪽 모듈 경로가 넘어와 Get-FileHash 등이 안 잡히므로 비웁니다.
set "PSModulePath="
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0installer\build.ps1" -Version %VER%
if errorlevel 1 goto :fail

echo.
echo 완료: dist\AIExplorer-Setup-%VER%-x64.exe
call :maybe_pause
exit /b 0

:fail
echo.
echo 빌드 실패
call :maybe_pause
exit /b 1

:maybe_pause
rem 탐색기에서 더블클릭으로 실행했을 때만 창이 바로 닫히지 않게 멈춤.
rem 버전을 넘겨 부르면(스크립트·야간 시험) 키 입력을 기다리지 않는다.
if defined VER_ARG exit /b 0
if defined npm_lifecycle_event exit /b 0
echo %cmdcmdline% | find /i "%~nx0" >nul && pause
exit /b 0
