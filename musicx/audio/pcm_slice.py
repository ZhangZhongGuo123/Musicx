"""素材 PCM 窗口切片：WAV 直接按帧 seek，避免为大工程整轨解码。

大工程（例如 53 轨分轨、每轨 3 分钟）整轨解码要 3.7 GB 浮点 PCM，
浏览器放不下。流式播放只按时间窗取几百 KB 的原始 float32 交错采样：

- WAV（含带 fact / PEAK 等附加块的分轨文件）解析出 data 区偏移后按帧号
  seek 读取，再转 float32；不经过 FFmpeg，单次切片是毫秒级；
- 其它容器/编码（FLAC、MP3、GStreamer 之类的压缩格式）由调用方回退到
  FFmpeg 窗口解码。

模块不依赖 Flask / DB，路径与采样参数都由调用方传入。
"""

from __future__ import annotations

import os
import struct
from dataclasses import dataclass
from pathlib import Path

import numpy as np


@dataclass(frozen=True)
class WavLayout:
    codec: str  # pcm_s16le / pcm_s24le / pcm_s32le / pcm_f32le
    rate: int
    channels: int
    bits: int
    frame_stride: int
    data_offset: int
    total_frames: int


# 支持的 WAV 采样格式：codec → (numpy 读取类型, 缩放系数)
_CODECS: dict[tuple[int, int], str] = {
    (1, 16): "pcm_s16le",
    (1, 24): "pcm_s24le",
    (1, 32): "pcm_s32le",
    (3, 32): "pcm_f32le",
}
# 一次切片最多 30 秒（避免误请求把几十 MB 一次性读进内存）
MAX_SLICE_SECONDS = 30.0

_layout_cache: dict[str, tuple[int, int, WavLayout | None]] = {}


def _parse_wav_layout(path: Path) -> WavLayout | None:
    try:
        size = path.stat().st_size
        with path.open("rb") as handle:
            header = handle.read(12)
            if len(header) < 12 or header[:4] != b"RIFF" or header[8:12] != b"WAVE":
                return None
            fmt: tuple[int, int, int, int] | None = None
            data_offset = 0
            data_bytes = 0
            while True:
                chunk = handle.read(8)
                if len(chunk) < 8:
                    break
                chunk_id = chunk[:4]
                chunk_size = struct.unpack("<I", chunk[4:])[0]
                body_pos = handle.tell()
                if chunk_id == b"fmt ":
                    body = handle.read(min(chunk_size, 64))
                    if len(body) < 16:
                        return None
                    tag, channels, rate, _, block_align, bits = struct.unpack(
                        "<HHIIHH", body[:16]
                    )
                    # WAVE_FORMAT_EXTENSIBLE：真实格式在 SubFormat GUID 的前 2 字节
                    if tag == 0xFFFE and len(body) >= 26:
                        tag = struct.unpack("<H", body[24:26])[0]
                    fmt = (tag, channels, rate, bits)
                elif chunk_id == b"data":
                    data_offset = body_pos
                    # 流式写入的文件 data 大小可能是 0 或 0xFFFFFFFF：按文件尾算
                    if chunk_size in (0, 0xFFFFFFFF):
                        data_bytes = max(0, size - data_offset)
                    else:
                        data_bytes = min(chunk_size, max(0, size - data_offset))
                    break
                # 奇数长度的块按 RIFF 规范补齐 1 字节
                handle.seek(body_pos + chunk_size + (chunk_size & 1))
            if fmt is None or data_offset <= 0 or data_bytes <= 0:
                return None
            tag, channels, rate, bits = fmt
            codec = _CODECS.get((tag, bits))
            if codec is None or channels not in (1, 2) or rate <= 0:
                return None
            frame_stride = channels * (bits // 8)
            total_frames = data_bytes // frame_stride
            if total_frames <= 0:
                return None
            return WavLayout(
                codec=codec,
                rate=rate,
                channels=channels,
                bits=bits,
                frame_stride=frame_stride,
                data_offset=data_offset,
                total_frames=total_frames,
            )
    except OSError:
        return None


def detect_wav_layout(path: Path) -> WavLayout | None:
    """解析并缓存 WAV 布局；文件被替换（mtime / 大小变化）时自动失效。"""
    key = str(path)
    try:
        stat = path.stat()
    except OSError:
        return None
    cached = _layout_cache.get(key)
    if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
        return cached[2]
    layout = _parse_wav_layout(path)
    if len(_layout_cache) > 256:
        _layout_cache.clear()
    _layout_cache[key] = (stat.st_mtime_ns, stat.st_size, layout)
    return layout


def _to_float32(raw: bytes, layout: WavLayout) -> np.ndarray:
    """把原始采样字节转换成小端 float32（-1..1）。"""
    codec = layout.codec
    if codec == "pcm_f32le":
        return np.frombuffer(raw, dtype="<f4").astype("<f4", copy=False)
    if codec == "pcm_s16le":
        return (np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0).astype("<f4")
    if codec == "pcm_s32le":
        return (np.frombuffer(raw, dtype="<i4").astype(np.float64) / 2147483648.0).astype("<f4")
    # pcm_s24le：3 字节有符号整数，补成 int32 后缩放
    bytes24 = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
    low = bytes24[:, 0].astype(np.int32)
    mid = bytes24[:, 1].astype(np.int32) << 8
    high = bytes24[:, 2].astype(np.int8).astype(np.int32) << 16
    return ((low | mid | high).astype(np.float32) / 8388608.0).astype("<f4")


def read_wav_frames(
    path: Path, layout: WavLayout, first_frame: int, count: int
) -> tuple[bytes, int]:
    """按绝对帧号读取 count 帧，返回 (小端 f32le 字节, 实际帧数)。

    超出素材尾部的部分会被裁掉；起点越界返回空字节与 0 帧。
    """
    first = max(0, int(first_frame))
    if first >= layout.total_frames:
        return b"", 0
    limit = layout.total_frames - first
    want = max(0, min(int(count), limit))
    if want <= 0:
        return b"", 0
    offset = layout.data_offset + first * layout.frame_stride
    length = want * layout.frame_stride
    try:
        with path.open("rb") as handle:
            handle.seek(offset)
            raw = handle.read(length)
    except OSError:
        return b"", 0
    frames = len(raw) // layout.frame_stride
    if frames <= 0:
        return b"", 0
    raw = raw[: frames * layout.frame_stride]
    values = _to_float32(raw, layout)
    return values.astype("<f4", copy=False).tobytes(), frames


def clamp_slice_frames(rate: int, count: int) -> int:
    """限制单次请求的帧数，避免异常请求占用过多内存。"""
    max_frames = max(1, int(rate * MAX_SLICE_SECONDS))
    return max(0, min(int(count), max_frames))
