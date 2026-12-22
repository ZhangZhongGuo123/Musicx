# syntax=docker/dockerfile:1

# Musicx 容器镜像：Flask 后端 + FFmpeg；前端是原生 ES Module，无需 Node 构建。
# 快速开始见 README 的「一键启动与 Docker」一节。
#
# 注意：容器内必须监听 0.0.0.0 才能被端口映射访问，因此必须提供
# MUSICX_ACCESS_PASSWORD（至少 12 个字符），否则程序会拒绝启动。

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MUSICX_HOST=0.0.0.0 \
    MUSICX_NO_BROWSER=1

# FFmpeg 是必需运行时；--no-install-recommends 控制镜像体积
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 先装依赖，利用 Docker 层缓存：只改前端/后端代码时不必重装 Python 包
COPY requirements.txt ./
RUN python -m pip install --upgrade pip \
    && python -m pip install -r requirements.txt

COPY . .

# 非 root 运行；data/ 是工程、素材、缓存与频谱图的唯一持久化目录
RUN useradd --create-home --uid 10001 musicx \
    && mkdir -p /app/data \
    && chown -R musicx:musicx /app

USER musicx
VOLUME ["/app/data"]
EXPOSE 5000

CMD ["python", "app.py"]
