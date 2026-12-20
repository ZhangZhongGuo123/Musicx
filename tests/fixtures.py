"""测试夹具：在素材库为空时自动生成一段可用的 WAV 素材。

全新克隆没有 ``data/musicx.db`` 的历史素材，但接口层与数据库层的用例都需要
至少一条时长不小于 6 秒的素材记录。这里用标准库 ``wave`` 在系统临时目录里
生成一段 8 秒正弦波，并按 ``assets`` 表结构直接登记，避免：

- 依赖真实素材库或把夹具写进项目的 ``data/``；
- 依赖 FFmpeg 才能生成测试音频；
- 调用 ``add_asset`` 顺带写入波形缓存。

夹具文件在进程退出时自动清理；同一进程内多次取用会复用同一个文件。
"""

from __future__ import annotations

import array
import atexit
import math
import os
import shutil
import sqlite3
import sys
import tempfile
import uuid
import wave
from contextlib import closing
from datetime import datetime
from pathlib import Path

FIXTURE_DURATION = 8.0
FIXTURE_SAMPLE_RATE = 48000
FIXTURE_CHANNELS = 2
FIXTURE_FREQUENCY = 440.0
FIXTURE_FILENAME = "fixture_tone.wav"
FIXTURE_CODEC = "pcm_s16le"
FIXTURE_BITRATE = FIXTURE_SAMPLE_RATE * FIXTURE_CHANNELS * 16
FIXTURE_AMPLITUDE = 0.25

_fixture_wav: Path | None = None


def fixture_wav() -> Path:
    """生成并缓存 8 秒测试 WAV，返回其绝对路径。"""
    global _fixture_wav
    if _fixture_wav is not None and _fixture_wav.exists():
        return _fixture_wav

    folder = Path(tempfile.mkdtemp(prefix="musicx-fixture-"))
    atexit.register(shutil.rmtree, folder, True)
    path = folder / FIXTURE_FILENAME

    frames = int(FIXTURE_DURATION * FIXTURE_SAMPLE_RATE)
    samples = array.array("h")
    amplitude = FIXTURE_AMPLITUDE * 32767
    for index in range(frames):
        value = int(round(amplitude * math.sin(
            2 * math.pi * FIXTURE_FREQUENCY * index / FIXTURE_SAMPLE_RATE
        )))
        # 双声道写入相同采样，和真实立体声素材一样能直接读取 / 播放
        samples.append(value)
        samples.append(value)
    if sys.byteorder == "big":
        samples.byteswap()

    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(FIXTURE_CHANNELS)
        handle.setsampwidth(2)
        handle.setframerate(FIXTURE_SAMPLE_RATE)
        handle.writeframes(samples.tobytes())

    _fixture_wav = path
    return path


def insert_fixture_asset(db_path: str | Path, project_id: int) -> sqlite3.Row:
    """把测试 WAV 登记到 ``assets`` 表并返回整行记录。

    ``play_path`` 留空：WAV 可直接被浏览器播放，``/api/assets/<id>/file`` 会回退到
    ``path``；这与真实导入 WAV 时的登记结果一致。
    """
    path = fixture_wav()
    asset_id = uuid.uuid4().hex
    stat = path.stat()
    created_at = datetime.now().isoformat(timespec="seconds")
    with closing(sqlite3.connect(db_path)) as conn, conn:
        conn.row_factory = sqlite3.Row
        conn.execute(
            "INSERT INTO assets(id, project_id, filename, path, play_path, duration, "
            "sample_rate, channels, bitrate, codec, size, stem_role, origin, created_at) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                asset_id,
                int(project_id),
                FIXTURE_FILENAME,
                str(path),
                "",
                FIXTURE_DURATION,
                FIXTURE_SAMPLE_RATE,
                FIXTURE_CHANNELS,
                FIXTURE_BITRATE,
                FIXTURE_CODEC,
                stat.st_size,
                "",
                "",
                created_at,
            ),
        )
        row = conn.execute(
            "SELECT * FROM assets WHERE id = ?", (asset_id,)
        ).fetchone()
    if row is None:
        raise RuntimeError("登记测试夹具素材后无法读取记录")
    return row


def ffmpeg_available() -> bool:
    """测试机是否同时具备 ffmpeg 与 ffprobe（供真实媒体处理用例决定是否跳过）。"""
    ffmpeg = os.environ.get("MUSICX_FFMPEG", "ffmpeg")
    ffprobe = os.environ.get("MUSICX_FFPROBE", "ffprobe")
    return bool(shutil.which(ffmpeg) and shutil.which(ffprobe))
