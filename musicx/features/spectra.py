"""频谱图缓存：尺寸约定、FFmpeg 生成与后台预热。

时间线切到“频谱”视图时，前端按素材时长请求 ``/api/assets/<id>/spectrum``，
由 FFmpeg 的 ``showspectrumpic`` 生成一张 PNG 并缓存在 ``data/spectra/``。
首次生成通常要 1–2 秒，所以素材上传完成后会在后台线程预热同一尺寸的图，
用户切到频谱视图时通常已经命中缓存。

纯逻辑（尺寸换算、缓存路径、命令拼装）与后台任务状态都放在这里，
方便单元测试；路由层只负责把运行时的 FFmpeg/目录传进来。
"""

from __future__ import annotations

import math
import subprocess
import threading
import time
from pathlib import Path

# 与 static/js/timeline.js 的 spectrumEntry 保持一致：
#   desired = clamp(ceil(duration * 60), 1024, 8192)
#   width   = clamp(round(desired / 256) * 256, 256, 8192)
#   height  = 512
MIN_WIDTH = 1024
MAX_WIDTH = 8192
DEFAULT_HEIGHT = 512
MIN_HEIGHT = 64
MAX_HEIGHT = 512
WIDTH_STEP = 256
HEIGHT_STEP = 16

BUILD_TIMEOUT = 180
# 失败后短时间内不再重试，避免坏素材反复占用 FFmpeg
FAIL_BACKOFF = 600.0

_runtime_lock = threading.Lock()
_locks: dict[str, threading.Lock] = {}
_building: set[str] = set()
_failed: dict[str, float] = {}


def clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, int(value)))


def spectrum_size(duration: float, width: int | None = None, height: int | None = None) -> tuple[int, int]:
    """按素材时长推导缓存尺寸；显式传入的尺寸按同一规则取整并夹取。"""
    if width is None:
        try:
            seconds = max(0.0, float(duration or 0))
        except (TypeError, ValueError):
            seconds = 0.0
        width = min(MAX_WIDTH, max(MIN_WIDTH, int(math.ceil(seconds * 60))))
    width = clamp(round(int(width) / WIDTH_STEP) * WIDTH_STEP, MIN_WIDTH, MAX_WIDTH)
    if height is None:
        height = DEFAULT_HEIGHT
    height = clamp(round(int(height) / HEIGHT_STEP) * HEIGHT_STEP, MIN_HEIGHT, MAX_HEIGHT)
    return width, height


def spectrum_image_path(spec_dir: Path | str, asset_id: str, width: int, height: int) -> Path:
    return Path(spec_dir) / f"{asset_id}_{int(width)}x{int(height)}.png"


def spectrum_filter(width: int, height: int) -> str:
    return f"showspectrumpic=s={int(width)}x{int(height)}:legend=0:scale=log:color=intensity"


def build_spectrum_image(
    ffmpeg: str,
    source: Path | str,
    target: Path,
    width: int,
    height: int,
    run=None,
    timeout: float = BUILD_TIMEOUT,
) -> bool:
    """调用 FFmpeg 生成频谱图；成功返回 True，失败或超时返回 False。

    先写到同目录临时文件再原子替换，避免其它线程/请求读到半张图。
    """
    runner = run or subprocess.run
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    # 同一目标并发构建时各自用独立临时文件，最后 rename 覆盖
    temp = target.with_name(f".{target.stem}.{threading.get_ident()}.tmp.png")
    command = [
        ffmpeg, "-v", "error", "-y", "-i", str(source),
        "-lavfi", spectrum_filter(width, height),
        "-frames:v", "1", str(temp),
    ]
    try:
        result = runner(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        ok = getattr(result, "returncode", 1) == 0 and temp.exists()
    except subprocess.TimeoutExpired:
        ok = False
    except OSError:
        ok = False
    if not ok:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        return False
    try:
        temp.replace(target)
    except OSError:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        return False
    return True


def ensure_spectrum_image(
    ffmpeg: str,
    source: Path | str,
    target: Path,
    width: int,
    height: int,
    run=None,
    timeout: float = BUILD_TIMEOUT,
) -> bool:
    """命中缓存直接返回 True；否则在同一素材的锁内生成一次。"""
    target = Path(target)
    if target.exists():
        return True
    with _lock_for(target):
        if target.exists():
            return True
        return build_spectrum_image(ffmpeg, source, target, width, height, run=run, timeout=timeout)


def _lock_for(target: Path) -> threading.Lock:
    key = str(target)
    with _runtime_lock:
        lock = _locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _locks[key] = lock
        return lock


def prewarm_state(asset_id: str) -> str:
    """返回 "building" | "failed" | ""，供路由/测试判断预热状态。"""
    with _runtime_lock:
        if asset_id in _building:
            return "building"
        failed_at = _failed.get(asset_id)
        if failed_at is not None and time.time() - failed_at < FAIL_BACKOFF:
            return "failed"
        return ""


def start_spectrum_prewarm(
    asset_id: str,
    source: Path | str,
    spec_dir: Path | str,
    ffmpeg: str,
    duration: float,
    run=None,
    timeout: float = BUILD_TIMEOUT,
    builder=None,
) -> bool:
    """素材上传后在后台预热默认尺寸的频谱图；同一素材只跑一份。

    返回是否真的启动了新任务（已缓存/已在跑/近期失败时为 False）。
    """
    asset_id = str(asset_id)
    width, height = spectrum_size(duration)
    target = spectrum_image_path(spec_dir, asset_id, width, height)
    if target.exists():
        return False
    with _runtime_lock:
        if asset_id in _building:
            return False
        failed_at = _failed.get(asset_id)
        if failed_at is not None and time.time() - failed_at < FAIL_BACKOFF:
            return False
        _building.add(asset_id)
        _failed.pop(asset_id, None)

    build = builder or build_spectrum_image

    def worker() -> None:
        try:
            ok = build(ffmpeg, source, target, width, height, run=run, timeout=timeout)
        except Exception:  # noqa: BLE001 - 预热失败不能影响上传请求
            ok = False
        with _runtime_lock:
            if not ok:
                _failed[asset_id] = time.time()
            _building.discard(asset_id)

    threading.Thread(target=worker, name=f"spectrum-prewarm-{asset_id[:8]}", daemon=True).start()
    return True


def reset_state() -> None:
    """清空后台任务状态（测试用）。"""
    with _runtime_lock:
        _building.clear()
        _failed.clear()
        _locks.clear()
