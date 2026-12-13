@echo off
chcp 65001 >nul
setlocal

cd /d "%~dp0"

echo [SideGit] Closing running sidegit.exe if any...
taskkill /F /IM sidegit.exe >nul 2>&1
timeout /t 1 /nobreak >nul 2>&1

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

echo [SideGit] Building portable sidegit.exe...
call npx --yes @tauri-apps/cli@2 build --no-bundle
if errorlevel 1 (
  echo.
  echo [SideGit] Build FAILED.
  if not "%~1"=="--no-pause" pause
  exit /b 1
)

echo.
echo [SideGit] Build SUCCEEDED:
echo   %~dp0src-tauri\target\release\sidegit.exe
echo.
if "%~1"=="--no-pause" exit /b 0
pause
