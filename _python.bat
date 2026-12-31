@echo off
where py >nul 2>&1
if not errorlevel 1 (
    py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
    if not errorlevel 1 (
        set "TD_PY=py -3"
        exit /b 0
    )
)
where python >nul 2>&1
if not errorlevel 1 (
    python -c "import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
    if not errorlevel 1 (
        set "TD_PY=python"
        exit /b 0
    )
)
echo Please install Python 3.11 or newer from https://www.python.org/downloads/windows/
echo During installation select Add Python to PATH.
exit /b 1
