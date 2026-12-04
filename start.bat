@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo [Musicx] 创建虚拟环境...
  python -m venv .venv || goto :error
)

echo [Musicx] 安装依赖...
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -r requirements.txt || goto :error

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [Musicx] 未检测到 FFmpeg，导入、波形、试听和导出都需要它。
  echo [Musicx] 安装命令：winget install Gyan.FFmpeg
)

echo [Musicx] 启动服务...
".venv\Scripts\python.exe" app.py %*
goto :eof

:error
echo [Musicx] 启动失败，请确认已安装 Python 3.10 及以上版本。
pause
