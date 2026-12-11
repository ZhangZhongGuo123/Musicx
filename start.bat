@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo [Musicx] 首次启动：创建基础运行环境...
  python -m venv .venv || goto :error
)

".venv\Scripts\python.exe" -c "import flask, numpy" >nul 2>nul
if errorlevel 1 (
  echo [Musicx] 安装基础依赖...
  ".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -r requirements.txt || goto :error
)

echo [Musicx] 启动服务，首次配置请在浏览器 Setup 页完成...
".venv\Scripts\python.exe" app.py %*
goto :eof

:error
echo [Musicx] 启动失败，请确认已安装 Python 3.10 及以上版本。
pause
