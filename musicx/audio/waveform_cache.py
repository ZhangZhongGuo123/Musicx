"""音频探测与波形缓存：ffprobe 元信息 + 多级峰值金字塔 + PCM 切片。

模块不依赖 Flask / DB；PEAK_DIR 与 ffmpeg 路径由 configure() 注入。
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import threading
import time
from array import array
from pathlib import Path

PEAK_DIR = Path("data") / "peaks"
FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"
PEAKS_PER_SEC = 600


def configure(peak_dir: Path, ffmpeg: str, ffprobe: str) -> None:
    global PEAK_DIR, FFMPEG, FFPROBE
    PEAK_DIR = Path(peak_dir)
    FFMPEG = ffmpeg
    FFPROBE = ffprobe


def probe_audio(path: Path) -> dict:
    """用 ffprobe 读取第一条音频流的元信息。"""
    command = [
        FFPROBE, "-v", "error", "-select_streams", "a:0",
        "-show_entries",
        "stream=codec_name,sample_rate,channels,bit_rate:format=duration,size",
        "-of", "json", str(path),
    ]
    result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode != 0:
        message = result.stderr.strip().splitlines()[-1] if result.stderr.strip() else "ffprobe 执行失败"
        raise RuntimeError(message)

    payload = json.loads(result.stdout or "{}")
    streams = payload.get("streams") or []
    if not streams:
        raise RuntimeError("文件中没有音频流")

    stream = streams[0]
    container = payload.get("format") or {}
    duration = float(container.get("duration") or 0)
    if duration <= 0:
        raise RuntimeError("无法读取音频时长")

    return {
        "duration": round(duration, 3),
        "sample_rate": int(stream.get("sample_rate") or 0),
        "channels": int(stream.get("channels") or 0),
        "bitrate": int(stream.get("bit_rate") or container.get("bit_rate") or 0),
        "codec": str(stream.get("codec_name") or ""),
        "size": int(container.get("size") or path.stat().st_size),
    }


def write_peak_cache(asset_id: str, peaks: list[float]) -> None:
    (PEAK_DIR / f"{asset_id}.json").write_text(
        json.dumps(peaks, separators=(",", ":")), encoding="utf-8"
    )
    (PEAK_DIR / f"{asset_id}.v2").write_text("2", encoding="utf-8")


def delete_peak_cache(asset_id: str) -> None:
    (PEAK_DIR / f"{asset_id}.json").unlink(missing_ok=True)
    (PEAK_DIR / f"{asset_id}.v2").unlink(missing_ok=True)
    (PEAK_DIR / f"{asset_id}.gain").unlink(missing_ok=True)
    # 同步清理波形金字塔与 PCM 切片缓存
    (PEAK_DIR / f"{asset_id}.wave").unlink(missing_ok=True)
    (PEAK_DIR / f"{asset_id}.wave.json").unlink(missing_ok=True)
    (PEAK_DIR / f"{asset_id}.pcm").unlink(missing_ok=True)


def compute_peaks(path: Path, duration: float) -> list[float]:
    """解码为单声道 8kHz PCM，再按时间分桶取振幅峰值。"""
    command = [
        FFMPEG, "-v", "error", "-i", str(path),
        "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1",
    ]
    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0:
        raise RuntimeError("ffmpeg 解码失败")

    samples = array("h")
    samples.frombytes(result.stdout)
    if sys.byteorder == "big":
        samples.byteswap()

    return bucket_peaks(samples, int(duration * PEAKS_PER_SEC))


def compute_peak_window(
    path: Path,
    start: float,
    duration: float,
    buckets: int,
    sample_rate: int,
    normalize: bool = True,
) -> list[float]:
    """按时间窗口解码原始采样，用于高倍缩放到音频帧。

    固定用 8kHz 解码，与整段粗略峰值保持同一套滤波与幅度基准，
    否则高倍缩放的细节波形会和普通缩放的波形高度不一致。
    """
    rate = 8000
    command = [
        FFMPEG, "-v", "error",
        "-ss", f"{max(0.0, start):.6f}",
        "-t", f"{max(0.0005, duration):.6f}",
        "-i", str(path),
        "-ac", "1", "-ar", str(rate), "-f", "s16le", "pipe:1",
    ]
    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0:
        return []

    samples = array("h")
    samples.frombytes(result.stdout)
    if sys.byteorder == "big":
        samples.byteswap()
    return bucket_peaks(samples, buckets, normalize=normalize)


_peak_gain_cache: dict[str, float] = {}


def asset_peak_gain(asset_id: str, path: Path) -> float:
    """整段素材在 8kHz 下的最大绝对采样值，作为波形显示的固定基准。"""
    if asset_id in _peak_gain_cache:
        return _peak_gain_cache[asset_id]
    gain_path = PEAK_DIR / f"{asset_id}.gain"
    if gain_path.exists():
        try:
            gain = float(gain_path.read_text(encoding="utf-8").strip())
            if gain > 0.001:
                _peak_gain_cache[asset_id] = gain
                return gain
        except (OSError, ValueError):
            pass
    result = subprocess.run(
        [
            FFMPEG, "-v", "error", "-i", str(path),
            "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1",
        ],
        capture_output=True,
    )
    samples = array("h")
    samples.frombytes(result.stdout[: (len(result.stdout) // 2) * 2])
    if sys.byteorder == "big":
        samples.byteswap()
    peak = 0.0
    if samples:
        peak = max(abs(min(samples)), abs(max(samples))) / 32768.0
    gain = peak if peak > 0.001 else 1.0
    _peak_gain_cache[asset_id] = gain
    try:
        gain_path.write_text(f"{gain:.6f}", encoding="utf-8")
    except OSError:
        pass
    return gain


# ---------------------------------------------------------------------------
# 波形金字塔（多级 min/max + 单声道 PCM 切片）
#
# 时间线渲染只读这两份缓存：任何缩放级别都能在 O(视口宽度) 内拿到数据，
# 渲染路径里不再调用 ffmpeg，滚动/缩放不会因为解码卡住画面。
# 文件布局：
#   {id}.wave      全部级别的 int16 最小值/最大值交错数据（每桶 4 字节）
#   {id}.wave.json 级别目录、采样率、总样本数、整体增益、源文件指纹
#   {id}.pcm       全片单声道 int16，采样级视图按窗口直接 seek 读取
# ---------------------------------------------------------------------------

WAVE_VERSION = 3
# 基础层最多多少个桶，用来控制缓存体积（约 420k 桶 ≈ 1.7 MB）
WAVE_MAX_BUCKETS = 420_000
# PCM 缓存上限，超出后降低解码采样率（此时采样级视图退回 ffmpeg 窗口解码）
WAVE_MAX_PCM_BYTES = 192 * 1024 * 1024

_wave_locks: dict[str, threading.Lock] = {}
_wave_lock_guard = threading.Lock()


def wave_paths(asset_id: str) -> tuple[Path, Path, Path]:
    return (
        PEAK_DIR / f"{asset_id}.wave",
        PEAK_DIR / f"{asset_id}.wave.json",
        PEAK_DIR / f"{asset_id}.pcm",
    )


def _wave_lock(asset_id: str) -> threading.Lock:
    with _wave_lock_guard:
        lock = _wave_locks.get(asset_id)
        if lock is None:
            lock = threading.Lock()
            _wave_locks[asset_id] = lock
        return lock


def read_wave_meta(asset_id: str) -> dict | None:
    _, meta_path, _ = wave_paths(asset_id)
    try:
        return json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def decode_mono_pcm(path: Path, rate: int) -> array:
    """把整个素材解码成单声道 int16（一次性，构建缓存时用）。"""
    command = [
        FFMPEG, "-v", "error",
        "-i", str(path),
        "-map", "0:a", "-ac", "1", "-ar", str(rate),
        "-f", "s16le", "pipe:1",
    ]
    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        raise RuntimeError("ffmpeg 解码失败")
    samples = array("h")
    samples.frombytes(result.stdout[: (len(result.stdout) // 2) * 2])
    if sys.byteorder == "big":
        samples.byteswap()
    return samples


def _level_min_max(data, bucket: int):
    """按桶切分取 min/max；有 numpy 走向量化，没有就用纯 Python 兜底。"""
    try:
        import numpy as np
    except ImportError:  # pragma: no cover - numpy 在依赖里，兜底只为稳健
        counts = (len(data) + bucket - 1) // bucket
        mins = array("h")
        maxs = array("h")
        for index in range(counts):
            chunk = data[index * bucket: (index + 1) * bucket]
            if not chunk:
                mins.append(0)
                maxs.append(0)
                continue
            mins.append(min(chunk))
            maxs.append(max(chunk))
        return mins, maxs
    values = np.asarray(data)
    starts = np.arange(0, values.size, bucket, dtype=np.int64)
    return (
        np.minimum.reduceat(values, starts).astype(np.int16, copy=False),
        np.maximum.reduceat(values, starts).astype(np.int16, copy=False),
    )


def build_wave_cache(
    asset_id: str,
    path: Path,
    native_rate: int,
    require_pcm: bool = False,
) -> dict | None:
    """解码一次素材，生成波形金字塔（以及可选的 PCM 切片文件）。"""
    try:
        stat = path.stat()
    except OSError:
        return None

    rate = int(native_rate or 48000) or 48000
    if rate < 8000:
        rate = 8000
    duration = 0.0
    try:
        meta = probe_audio(path)
        duration = float(meta.get("duration") or 0)
        detected = int(meta.get("sample_rate") or 0)
        if detected > 0:
            rate = detected
    except Exception:  # noqa: BLE001
        duration = 0.0

    if duration > 0 and duration * rate * 2 > WAVE_MAX_PCM_BYTES:
        rate = max(8000, int(WAVE_MAX_PCM_BYTES / max(duration, 1.0) / 2))

    try:
        samples = decode_mono_pcm(path, rate)
    except RuntimeError:
        return None
    total = len(samples)
    if total <= 0:
        return None

    peak = 0
    if total:
        # 用整体最大绝对值做固定基准：任何缩放级别、任何窗口，振幅都不会跳
        peak = max(abs(max(samples)), abs(min(samples)))
    gain = (peak / 32768.0) if peak else 1.0
    if gain < 0.001:
        gain = 1.0

    # 基础桶大小：控制基础层体积
    base_bucket = 16
    while total / base_bucket > WAVE_MAX_BUCKETS:
        base_bucket *= 2

    wave_path, meta_path, pcm_path = wave_paths(asset_id)
    tmp_wave = wave_path.with_suffix(".wave.tmp")
    tmp_meta = meta_path.with_suffix(".json.tmp")
    tmp_pcm = pcm_path.with_suffix(".pcm.tmp")

    levels: list[dict] = []
    offset = 0
    try:
        with tmp_wave.open("wb") as handle:
            bucket = base_bucket
            current_min, current_max = _level_min_max(samples, bucket)
            while True:
                count = int(len(current_min))
                if count <= 0:
                    break
                payload = _pack_level(current_min, current_max)
                handle.write(payload)
                levels.append({
                    "bucket": bucket,
                    "count": count,
                    "offset": offset,
                    "seconds": round(bucket / rate, 9),
                })
                offset += len(payload)
                if count <= 2 or bucket >= total:
                    break
                # 每一级都比上一级粗 8 倍：交错成 [min,max...] 后按 16 个元素一桶
                current_min, current_max = _level_min_max(
                    _interleave_level(current_min, current_max),
                    16,
                )
                bucket *= 8
    except OSError:
        tmp_wave.unlink(missing_ok=True)
        return None

    # PCM 切片：采样级视图直接 seek，不再启动 ffmpeg
    pcm_written = False
    if require_pcm:
        try:
            with tmp_pcm.open("wb") as handle:
                handle.write(samples.tobytes())
            pcm_written = True
        except OSError:
            tmp_pcm.unlink(missing_ok=True)

    new_meta = {
        "v": WAVE_VERSION,
        "rate": rate,
        "total": total,
        "duration": round(total / rate, 6),
        "gain": round(gain, 6),
        "base_bucket": base_bucket,
        "levels": levels,
        "pcm": pcm_written,
        "pcm_rate": rate,
        "mtime": int(stat.st_mtime),
        "size": stat.st_size,
    }
    try:
        tmp_meta.write_text(json.dumps(new_meta, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp_wave, wave_path)
        if pcm_written:
            os.replace(tmp_pcm, pcm_path)
        else:
            pcm_path.unlink(missing_ok=True)
        os.replace(tmp_meta, meta_path)
    except OSError:
        tmp_meta.unlink(missing_ok=True)
        return None
    return new_meta


def _interleave_level(mins, maxs) -> array:
    """把上一级的 min/max 交错成一维数组，供下一级继续降采样。"""
    try:
        import numpy as np
    except ImportError:  # pragma: no cover
        flat = array("h")
        length = min(len(mins), len(maxs))
        for index in range(length):
            flat.append(int(mins[index]))
            flat.append(int(maxs[index]))
        return flat
    lo = np.asarray(mins, dtype=np.int16)
    hi = np.asarray(maxs, dtype=np.int16)
    length = min(lo.size, hi.size)
    flat = np.empty(length * 2, dtype=np.int16)
    flat[0::2] = lo[:length]
    flat[1::2] = hi[:length]
    return flat


def _pack_level(mins, maxs) -> bytes:
    try:
        import numpy as np
    except ImportError:  # pragma: no cover
        flat = _interleave_level(mins, maxs)
        if sys.byteorder == "big":
            flat.byteswap()
        return flat.tobytes()
    lo = np.asarray(mins, dtype="<i2")
    hi = np.asarray(maxs, dtype="<i2")
    length = min(lo.size, hi.size)
    pairs = np.empty(length * 2, dtype="<i2")
    pairs[0::2] = lo[:length]
    pairs[1::2] = hi[:length]
    return pairs.tobytes()


def is_wave_cache_fresh(row, require_pcm: bool = False) -> bool:
    """缓存是否与磁盘上的素材一致（mtime + 大小 + 版本）。"""
    try:
        stat = Path(row["path"]).stat()
    except OSError:
        return False
    meta = read_wave_meta(str(row["id"]))
    return bool(
        meta
        and meta.get("v") == WAVE_VERSION
        and meta.get("mtime") == int(stat.st_mtime)
        and meta.get("size") == stat.st_size
        and (meta.get("pcm") or not require_pcm)
    )


# 后台构建状态：正在构建 / 最近一次构建失败（失败要退避，否则前端会一直重试）
_building: set[str] = set()
_build_failed: dict[str, float] = {}
_build_state_lock = threading.Lock()
WAVE_BUILD_FAIL_BACKOFF = 10.0


def wave_build_state(asset_id: str) -> str:
    """返回 "building" | "failed" | ""，供 HTTP 层决定 202 还是 500。"""
    with _build_state_lock:
        if asset_id in _building:
            return "building"
        failed_at = _build_failed.get(asset_id)
        if failed_at is not None and time.time() - failed_at < WAVE_BUILD_FAIL_BACKOFF:
            return "failed"
        return ""


def start_wave_build(row, require_pcm: bool = False) -> None:
    """在后台线程构建波形金字塔，同一个素材只跑一份。"""
    asset_id = str(row["id"])
    if is_wave_cache_fresh(row, require_pcm=require_pcm):
        return
    with _build_state_lock:
        if asset_id in _building:
            return
        _building.add(asset_id)
        _build_failed.pop(asset_id, None)

    def worker() -> None:
        try:
            meta = ensure_wave_cache(row, require_pcm=require_pcm)
            with _build_state_lock:
                if meta is None:
                    _build_failed[asset_id] = time.time()
        except Exception:  # noqa: BLE001
            with _build_state_lock:
                _build_failed[asset_id] = time.time()
        finally:
            with _build_state_lock:
                _building.discard(asset_id)

    threading.Thread(target=worker, name=f"wave-build-{asset_id[:8]}", daemon=True).start()


def ensure_wave_cache(row, require_pcm: bool = False) -> dict | None:
    """拿到最新可用的金字塔元数据，必要时构建/重建。"""
    asset_id = str(row["id"])
    path = Path(row["path"])
    try:
        stat = path.stat()
    except OSError:
        return None
    meta = read_wave_meta(asset_id)
    fresh = (
        meta
        and meta.get("v") == WAVE_VERSION
        and meta.get("mtime") == int(stat.st_mtime)
        and meta.get("size") == stat.st_size
        and (meta.get("pcm") or not require_pcm)
    )
    if fresh:
        return meta
    lock = _wave_lock(asset_id)
    with lock:
        meta = read_wave_meta(asset_id)
        fresh = (
            meta
            and meta.get("v") == WAVE_VERSION
            and meta.get("mtime") == int(stat.st_mtime)
            and meta.get("size") == stat.st_size
            and (meta.get("pcm") or not require_pcm)
        )
        if fresh:
            return meta
        return build_wave_cache(
            asset_id,
            path,
            int(row["sample_rate"] or 0),
            require_pcm=require_pcm,
        )


def bucket_peaks(samples: array, buckets: int, normalize: bool = True) -> list[float]:
    """把 PCM 采样按桶取峰值并归一化（按比例分桶，保证覆盖完整时长）。"""
    total = len(samples)
    buckets = max(1, int(buckets))
    if total <= 0:
        return []
    peaks: list[float] = []
    for index in range(buckets):
        lo = index * total // buckets
        hi = (index + 1) * total // buckets
        chunk = samples[lo:hi]
        if not chunk:
            peaks.append(0.0)
            continue
        amplitude = max(abs(min(chunk)), abs(max(chunk))) / 32768.0
        peaks.append(round(amplitude, 3))

    # 归一化到 0~1，保证不同响度的素材在时间线上都有清晰可见的波形
    if normalize:
        peak_max = max(peaks) if peaks else 0.0
        if peak_max > 0.001:
            peaks = [round(min(1.0, value / peak_max), 3) for value in peaks]
    return peaks
