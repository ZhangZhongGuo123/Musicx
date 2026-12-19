@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo [Musicx] First launch: creating the base Python environment...
  python -m venv .venv || goto :error
)

".venv\Scripts\python.exe" -c "import flask, numpy, segno" >nul 2>nul
if errorlevel 1 (
  echo [Musicx] Installing base dependencies...
  ".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -r requirements.txt || goto :error
)

echo [Musicx] Starting the server. Complete first-time setup in the browser.
".venv\Scripts\python.exe" -m musicx.launcher
if errorlevel 1 (
  echo [Musicx] Startup failed or was cancelled.
  exit /b 1
)
goto :eof

:error
echo [Musicx] Startup failed. Please install Python 3.10 or later.
pause
