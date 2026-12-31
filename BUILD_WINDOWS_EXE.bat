@echo off
setlocal
cd /d "%~dp0"
title Build Trade Desk Neo Plus Windows EXE
echo ============================================
echo   Trade Desk Neo Plus - Windows EXE Builder
echo ============================================
echo.

REM Check for '&' in folder path (Windows cmd.exe breaks npm/electron-builder shims on '&')
echo "%~dp0" | findstr "&" >nul
if not errorlevel 1 (
  echo [WARNING] Your folder path contains an "&" symbol:
  echo   %~dp0
  echo Windows cmd.exe often breaks build tools when a folder name has "&".
  echo Please rename/move this folder to a simple path like:
  echo   C:\TradeDesk
  echo and run BUILD_WINDOWS_EXE.bat again.
  echo.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found! Install Node.js 22 LTS from https://nodejs.org
  pause
  exit /b 1
)

echo [1/4] Installing app dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

echo [2/4] Installing Electron builder tools (build-time only)...
call npm install --no-save --no-audit --no-fund electron electron-builder
if errorlevel 1 goto :fail

echo [3/4] Ensuring Electron runtime binary is ready...
if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  if exist "%~dp0node_modules\electron\install.js" (
    node "%~dp0node_modules\electron\install.js"
    if errorlevel 1 goto :fail
  )
)

echo [4/4] Building Windows .exe installer and portable .exe...
node "%~dp0node_modules\electron-builder\cli.js" --win --config "%~dp0electron-builder.yml"
if errorlevel 1 goto :fail

echo.
echo [SUCCESS] Your .exe files are ready inside the "release" folder!
echo   - TradeDesk-Neo-Plus-Setup-*.exe    (Installer)
echo   - TradeDesk-Neo-Plus-Portable-*.exe (Portable)
explorer "%~dp0release"
pause
exit /b 0

:fail
echo.
echo [ERROR] Build failed. Check the message above and try again.
pause
exit /b 1
