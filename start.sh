#!/usr/bin/env bash
# Musicx 一键启动（Linux / macOS）：首次运行创建 .venv、安装依赖，然后启动服务。
# Windows 用同目录的 start.bat。
#
# 可选环境变量：
#   PYTHON=python3.12   指定解释器（默认 python3）
#   MUSICX_PORT=5000    指定端口
#   MUSICX_HOST=...     绑定地址（局域网模式必须同时设置 MUSICX_ACCESS_PASSWORD）
#   MUSICX_NO_BROWSER=1 不自动打开浏览器

set -euo pipefail

cd "$(dirname "$0")"

PY="${PYTHON:-python3}"

if ! command -v "$PY" >/dev/null 2>&1; then
  echo "[Musicx] 找不到 Python：$PY。请先安装 Python 3.10 或更新版本。" >&2
  exit 1
fi

if [ ! -x .venv/bin/python ]; then
  echo "[Musicx] 首次启动：创建 Python 虚拟环境 .venv ..."
  "$PY" -m venv .venv
fi

if ! .venv/bin/python -c "import flask, numpy, segno" >/dev/null 2>&1; then
  echo "[Musicx] 安装基础依赖（requirements.txt）..."
  .venv/bin/python -m pip install -q --disable-pip-version-check -r requirements.txt
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "[Musicx] 提示：未在 PATH 中找到 ffmpeg。素材探测、波形、导出和频谱都需要它，"
  echo "         请先安装 FFmpeg（例如 apt install ffmpeg / brew install ffmpeg），"
  echo "         或设置 MUSICX_FFMPEG / MUSICX_FFPROBE 指向可执行文件。"
fi

echo "[Musicx] 启动服务，首次使用请在浏览器完成配置。"
exec .venv/bin/python -m musicx.launcher
