@echo off
cd /d "%~dp0"
call _python.bat
if errorlevel 1 (pause & exit /b 1)
%TD_PY% server\server.py start --offline
pause
