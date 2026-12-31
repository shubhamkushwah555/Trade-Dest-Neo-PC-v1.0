@echo off
title Build Trade Desk Neo Plus Windows EXE
echo ============================================
echo   Trade Desk Neo Plus - Windows EXE Builder
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found! Install Node.js 22 LTS from https://nodejs.org
  pause
  exit /b 1
)

echo [1/3] Installing app dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

echo [2/3] Installing Electron builder tools (build-time only)...
call npm install --no-save electron electron-builder
if errorlevel 1 goto :fail

echo [3/3] Building Windows .exe installer and portable .exe...
call npx electron-builder --win --config electron-builder.yml
if errorlevel 1 goto :fail

echo.
echo [SUCCESS] Your .exe files are ready inside the "release" folder!
echo   - TradeDesk-Neo-Plus-Setup-*.exe    (Installer)
echo   - TradeDesk-Neo-Plus-Portable-*.exe (Portable)
explorer release
pause
exit /b 0

:fail
echo.
echo [ERROR] Build failed. Check the message above and try again.
pause
exit /b 1
