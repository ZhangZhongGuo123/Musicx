"""Musicx 本地音频工作站：后端入口。

职责：
- 管理项目、素材、轨道、片段（SQLite）
- 调用 ffprobe 读取元信息，调用 ffmpeg 计算波形峰值
- 根据时间线生成 ffmpeg 命令并渲染导出
"""

from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from array import array
from contextlib import closing
from datetime import datetime
from pathlib import Path

from flask import Flask, abort, g, jsonify, request, send_file, send_from_directory

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
ASSET_DIR = DATA_DIR / "assets"
PEAK_DIR = DATA_DIR / "peaks"
SPEC_DIR = DATA_DIR / "spectra"
EXPORT_DIR = DATA_DIR / "derived"
DB_PATH = DATA_DIR / "musicx.db"

# 允许通过环境变量指定自定义的 ffmpeg 路径
FFMPEG = os.environ.get("MUSICX_FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("MUSICX_FFPROBE", "ffprobe")

_ffmpeg_filter_cache: set[str] | None = None


def ffmpeg_filters() -> set[str]:
    """列出当前 FFmpeg 构建支持的滤镜，用于可选能力的降级。"""
    global _ffmpeg_filter_cache
    if _ffmpeg_filter_cache is None:
        try:
            result = subprocess.run(
                [FFMPEG, "-hide_banner", "-filters"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            names = set()
            for line in result.stdout.splitlines():
                parts = line.split()
                if len(parts) >= 2:
                    names.add(parts[1])
            _ffmpeg_filter_cache = names
        except Exception:  # noqa: BLE001
            _ffmpeg_filter_cache = set()
    return _ffmpeg_filter_cache


def has_filter(name: str) -> bool:
    return name in ffmpeg_filters()

# 波形峰值分辨率：每秒采样多少个峰值点
PEAKS_PER_SEC = 600

for folder in (ASSET_DIR, PEAK_DIR, SPEC_DIR, EXPORT_DIR):
    folder.mkdir(parents=True, exist_ok=True)

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 500 * 1024 * 1024
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0


@app.after_request
def disable_frontend_cache(response):
    """前端资源每次重新校验，避免改完代码后浏览器还在用旧版。"""
    if request.path == "/" or request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, max-age=0"
        response.headers.pop("Expires", None)
    return response

SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    bpm REAL NOT NULL DEFAULT 120,
    time_sig TEXT NOT NULL DEFAULT '4/4',
    sample_rate INTEGER NOT NULL DEFAULT 48000,
    bit_depth INTEGER NOT NULL DEFAULT 16,
    channels INTEGER NOT NULL DEFAULT 2,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    path TEXT NOT NULL,
    play_path TEXT NOT NULL DEFAULT '',
    duration REAL NOT NULL DEFAULT 0,
    sample_rate INTEGER NOT NULL DEFAULT 0,
    channels INTEGER NOT NULL DEFAULT 0,
    bitrate INTEGER NOT NULL DEFAULT 0,
    codec TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    volume REAL NOT NULL DEFAULT 1.0,
    muted INTEGER NOT NULL DEFAULT 0,
    solo INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS clips (
    id TEXT PRIMARY KEY,
    track_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    name TEXT NOT NULL,
    start REAL NOT NULL DEFAULT 0,
    src_in REAL NOT NULL DEFAULT 0,
    src_out REAL NOT NULL DEFAULT 0,
    gain REAL NOT NULL DEFAULT 1.0,
    fade_in REAL NOT NULL DEFAULT 0,
    fade_out REAL NOT NULL DEFAULT 0,
    envelope TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_clips_track ON clips(track_id);

CREATE TABLE IF NOT EXISTS remixes (
    id TEXT PRIMARY KEY,
    clip_id TEXT NOT NULL,
    source_asset_id TEXT NOT NULL DEFAULT '',
    stems TEXT NOT NULL,
    gains TEXT NOT NULL,
    mix_asset_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remixes_clip ON remixes(clip_id);

CREATE TABLE IF NOT EXISTS markers (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    time REAL NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_markers_project ON markers(project_id);

CREATE TABLE IF NOT EXISTS lyrics (
    project_id INTEGER PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    album TEXT NOT NULL DEFAULT '',
    offset_ms INTEGER NOT NULL DEFAULT 0,
    export_format TEXT NOT NULL DEFAULT 'lrc',
    lines TEXT NOT NULL DEFAULT '[]',
    lanes TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


# ---------------------------------------------------------------------------
# 数据库
# ---------------------------------------------------------------------------

def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def query_all(sql: str, args: tuple = ()) -> list[sqlite3.Row]:
    with closing(connect()) as conn:
        return conn.execute(sql, args).fetchall()


def query_one(sql: str, args: tuple = ()) -> sqlite3.Row | None:
    with closing(connect()) as conn:
        return conn.execute(sql, args).fetchone()


def execute(sql: str, args: tuple = ()) -> None:
    with closing(connect()) as conn, conn:
        conn.execute(sql, args)


def init_db() -> None:
    with closing(connect()) as conn, conn:
        conn.executescript(SCHEMA)
        # 旧库迁移：补上节拍相关字段
        columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(projects)").fetchall()
        }
        if "bpm" not in columns:
            conn.execute("ALTER TABLE projects ADD COLUMN bpm REAL NOT NULL DEFAULT 120")
        if "time_sig" not in columns:
            conn.execute("ALTER TABLE projects ADD COLUMN time_sig TEXT NOT NULL DEFAULT '4/4'")
        if "sample_rate" not in columns:
            conn.execute(
                "ALTER TABLE projects ADD COLUMN sample_rate INTEGER NOT NULL DEFAULT 48000"
            )
        if "bit_depth" not in columns:
            conn.execute(
                "ALTER TABLE projects ADD COLUMN bit_depth INTEGER NOT NULL DEFAULT 16"
            )
        if "channels" not in columns:
            conn.execute(
                "ALTER TABLE projects ADD COLUMN channels INTEGER NOT NULL DEFAULT 2"
            )

        asset_columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(assets)").fetchall()
        }
        if "play_path" not in asset_columns:
            conn.execute("ALTER TABLE assets ADD COLUMN play_path TEXT NOT NULL DEFAULT ''")

        clip_columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(clips)").fetchall()
        }
        if "envelope" not in clip_columns:
            conn.execute("ALTER TABLE clips ADD COLUMN envelope TEXT NOT NULL DEFAULT '[]'")

        remix_columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(remixes)").fetchall()
        }
        if "source_asset_id" not in remix_columns:
            conn.execute(
                "ALTER TABLE remixes ADD COLUMN source_asset_id TEXT NOT NULL DEFAULT ''"
            )
        lyric_columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(lyrics)").fetchall()
        }
        if "lanes" not in lyric_columns:
            conn.execute("ALTER TABLE lyrics ADD COLUMN lanes TEXT NOT NULL DEFAULT '[]'")
        track_columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(tracks)").fetchall()
        }
        if "eq" not in track_columns:
            conn.execute("ALTER TABLE tracks ADD COLUMN eq TEXT NOT NULL DEFAULT '[]'")
        project = conn.execute("SELECT id FROM projects ORDER BY id LIMIT 1").fetchone()
        if project is None:
            cursor = conn.execute(
                "INSERT INTO projects(name, created_at) VALUES(?, ?)",
                ("未命名项目", now_iso()),
            )
            project_id = cursor.lastrowid
            for index in range(4):
                conn.execute(
                    "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo) "
                    "VALUES(?, ?, ?, ?, ?, 0, 0)",
                    (uuid.uuid4().hex, project_id, f"轨道 {index + 1}", index, 1.0),
                )
        else:
            project_id = project["id"]

        state = conn.execute(
            "SELECT value FROM app_state WHERE key = 'current_project_id'"
        ).fetchone()
        current = None
        if state is not None:
            try:
                current = conn.execute(
                    "SELECT id FROM projects WHERE id = ?", (int(state["value"]),)
                ).fetchone()
            except (TypeError, ValueError):
                current = None
        if current is None:
            conn.execute(
                "INSERT OR REPLACE INTO app_state(key, value) VALUES('current_project_id', ?)",
                (str(project_id),),
            )


def set_active_project(project_id: int) -> None:
    execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES('current_project_id', ?)",
        (str(project_id),),
    )


def create_project(name: str) -> sqlite3.Row:
    with closing(connect()) as conn, conn:
        cursor = conn.execute(
            "INSERT INTO projects(name, created_at) VALUES(?, ?)",
            (name, now_iso()),
        )
        project_id = cursor.lastrowid
        for index in range(4):
            conn.execute(
                "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo) "
                "VALUES(?, ?, ?, ?, ?, 0, 0)",
                (uuid.uuid4().hex, project_id, f"轨道 {index + 1}", index, 1.0),
            )
    return query_one("SELECT * FROM projects WHERE id = ?", (project_id,))


def active_project() -> sqlite3.Row:
    state = query_one("SELECT value FROM app_state WHERE key = 'current_project_id'")
    project = None
    if state is not None:
        try:
            project = query_one("SELECT * FROM projects WHERE id = ?", (int(state["value"]),))
        except (TypeError, ValueError):
            project = None
    if project is None:
        project = query_one("SELECT * FROM projects ORDER BY id LIMIT 1")
        if project is None:
            project = create_project("未命名项目")
        set_active_project(project["id"])
    return project


# ---------------------------------------------------------------------------
# 音频工具
# ---------------------------------------------------------------------------

def probe_audio(path: Path) -> dict:
    """用 ffprobe 读取第一条音频流的元信息。"""
    command = [
        FFPROBE, "-v", "error", "-select_streams", "a:0",
        "-show_entries",
        "stream=codec_name,sample_rate,channels,bit_rate:format=duration,size",
        "-of", "json", str(path),
    ]
    result = subprocess.run(command, capture_output=True, text=True)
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


# ---------------------------------------------------------------------------
# 序列化
# ---------------------------------------------------------------------------

def serialize_asset(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["filename"],
        "duration": float(row["duration"]),
        "sample_rate": int(row["sample_rate"]),
        "channels": int(row["channels"]),
        "bitrate": int(row["bitrate"]),
        "codec": row["codec"],
        "size": int(row["size"]),
        "url": f"/api/assets/{row['id']}/file",
        "peaks_url": f"/api/assets/{row['id']}/peaks",
        "peaks_per_sec": PEAKS_PER_SEC,
    }


def parse_envelope(raw) -> list[dict]:
    """解析片段音量包络，点格式 {"t": 相对秒, "gain": 0~2}。"""
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    points: list[dict] = []
    for item in data:
        try:
            t = max(0.0, float(item["t"]))
            gain = min(2.0, max(0.0, float(item["gain"])))
        except (KeyError, TypeError, ValueError):
            continue
        points.append({"t": t, "gain": gain})
    points.sort(key=lambda point: point["t"])
    return points


def envelope_json(value) -> str:
    """校验并序列化前端传来的包络点列表。"""
    if value is None:
        return "[]"
    if not isinstance(value, list):
        raise ValueError("包络格式不正确")
    cleaned: list[dict] = []
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("包络点不合法")
        try:
            t = float(item.get("t"))
            gain = float(item.get("gain"))
        except (TypeError, ValueError):
            raise ValueError("包络点不合法") from None
        if t < 0 or not 0 <= gain <= 2:
            raise ValueError("包络点需在范围内")
        cleaned.append({"t": round(t, 4), "gain": round(gain, 4)})
    cleaned.sort(key=lambda point: point["t"])
    return json.dumps(cleaned)


def envelope_expression(points: list[dict], length: float) -> str:
    """把包络点转成 ffmpeg volume 的分段线性表达式（t 为片段内秒数）。"""
    usable = [point for point in points if point["t"] <= length + 1e-6]
    if not usable:
        return ""
    if len(usable) == 1:
        return f"{usable[0]['gain']:.4f}"
    expression = f"{usable[-1]['gain']:.4f}"
    for index in range(len(usable) - 2, -1, -1):
        left = usable[index]
        right = usable[index + 1]
        span = max(right["t"] - left["t"], 1e-6)
        slope = (right["gain"] - left["gain"]) / span
        segment = (
            f"{left['gain']:.4f}+({slope:.5f})*(t-{left['t']:.4f})"
        )
        expression = f"if(lt(t,{right['t']:.4f}),{segment},{expression})"
    # 第一个点之前保持首点音量
    expression = f"if(lt(t,{usable[0]['t']:.4f}),{usable[0]['gain']:.4f},{expression})"
    return expression


def split_envelope(raw, offset: float) -> tuple[str, str]:
    """在片段内 offset 秒处切开包络，返回左右两段 JSON。"""
    points = parse_envelope(raw)
    if not points:
        return "[]", "[]"

    def value_at(t: float) -> float:
        if t <= points[0]["t"]:
            return points[0]["gain"]
        if t >= points[-1]["t"]:
            return points[-1]["gain"]
        for left, right in zip(points, points[1:]):
            if left["t"] <= t <= right["t"]:
                span = max(right["t"] - left["t"], 1e-6)
                return left["gain"] + (right["gain"] - left["gain"]) * (t - left["t"]) / span
        return points[-1]["gain"]

    cut_gain = round(value_at(offset), 4)
    left_points = [point for point in points if point["t"] < offset - 1e-6]
    right_points = [
        {"t": round(point["t"] - offset, 4), "gain": point["gain"]}
        for point in points
        if point["t"] > offset + 1e-6
    ]
    left_points.append({"t": round(offset, 4), "gain": cut_gain})
    right_points.insert(0, {"t": 0.0, "gain": cut_gain})
    return json.dumps(left_points), json.dumps(right_points)


def parse_track_eq(value) -> list[dict]:
    """解析轨道均衡 JSON，异常数据按空处理。"""
    try:
        data = json.loads(value or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    bands = []
    for item in data[:4]:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type") or "peaking")
        if kind not in {"lowshelf", "peaking", "highshelf"}:
            kind = "peaking"
        try:
            freq = max(20.0, min(20000.0, float(item.get("freq", 1000))))
            gain = max(-18.0, min(18.0, float(item.get("gain", 0))))
            q = max(0.1, min(10.0, float(item.get("q", 0.8))))
        except (TypeError, ValueError):
            continue
        bands.append({
            "type": kind,
            "freq": round(freq, 1),
            "gain": round(gain, 2),
            "q": round(q, 2),
        })
    return bands


def eq_filters_for_bands(bands: list[dict]) -> list[str]:
    """把轨道 EQ 频段转换为 FFmpeg 滤镜。"""
    filters = []
    for band in bands:
        gain = float(band.get("gain", 0) or 0)
        if abs(gain) < 0.01:
            continue
        freq = float(band.get("freq", 1000))
        q = float(band.get("q", 0.8))
        kind = band.get("type", "peaking")
        if kind == "lowshelf" and has_filter("lowshelf"):
            filters.append(f"lowshelf=f={freq:.1f}:g={gain:.1f}")
        elif kind == "highshelf" and has_filter("highshelf"):
            filters.append(f"highshelf=f={freq:.1f}:g={gain:.1f}")
        else:
            filters.append(f"equalizer=f={freq:.1f}:t=q:w={q:.2f}:g={gain:.1f}")
    return filters


def serialize_clip(row: sqlite3.Row) -> dict:
    length = max(0.0, float(row["src_out"]) - float(row["src_in"]))
    raw_envelope = row["envelope"] if "envelope" in row.keys() else "[]"
    return {
        "id": row["id"],
        "track_id": row["track_id"],
        "asset_id": row["asset_id"],
        "name": row["name"],
        "start": float(row["start"]),
        "src_in": float(row["src_in"]),
        "src_out": float(row["src_out"]),
        "gain": float(row["gain"]),
        "fade_in": float(row["fade_in"]),
        "fade_out": float(row["fade_out"]),
        "envelope": parse_envelope(raw_envelope),
        "length": length,
        "end": float(row["start"]) + length,
    }


def serialize_remix(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "source_asset_id": row["source_asset_id"] or "",
        "stems": json.loads(row["stems"]),
        "gains": json.loads(row["gains"]),
        "mix_asset_id": row["mix_asset_id"],
    }


# 浏览器可直接播放的容器与编码；其余格式导入时转成 48kHz WAV 供试听
PLAYABLE_EXTS = {".wav", ".mp3", ".flac", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".weba", ".webm"}
PLAYABLE_CODECS = {
    "mp3", "aac", "flac", "vorbis", "opus",
    "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_u8",
}


def ensure_playable(path: Path, codec: str, asset_id: str) -> str:
    """为浏览器不支持的格式生成试听副本，返回副本路径（不需要时为空字符串）。"""
    if path.suffix.lower() in PLAYABLE_EXTS and (codec or "").lower() in PLAYABLE_CODECS:
        return ""
    target = ASSET_DIR / f"{asset_id}_preview.wav"
    command = [
        FFMPEG, "-v", "error", "-y", "-i", str(path),
        "-vn", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", str(target),
    ]
    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0 or not target.exists():
        target.unlink(missing_ok=True)
        return ""
    return str(target)


def add_asset(path: Path, display_name: str, project_id: int, asset_id: str | None = None) -> dict:
    """把已存在的音频文件登记为素材（用于处理产物、分离音轨、再平衡混音）。"""
    asset_id = asset_id or uuid.uuid4().hex
    meta = probe_audio(path)
    play_path = ensure_playable(path, meta["codec"], asset_id)
    try:
        peaks = compute_peaks(path, meta["duration"])
    except Exception:  # noqa: BLE001
        peaks = []
    write_peak_cache(asset_id, peaks)
    execute(
        "INSERT INTO assets(id, project_id, filename, path, play_path, duration, sample_rate, "
        "channels, bitrate, codec, size, created_at) "
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            asset_id,
            project_id,
            display_name,
            str(path),
            play_path,
            meta["duration"],
            meta["sample_rate"],
            meta["channels"],
            meta["bitrate"],
            meta["codec"],
            meta["size"],
            now_iso(),
        ),
    )
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    return serialize_asset(row)


def delete_spectra(asset_id: str) -> None:
    """清理素材对应的频谱缓存图片。"""
    for file in SPEC_DIR.glob(f"{asset_id}_*.png"):
        file.unlink(missing_ok=True)


def delete_asset_if_unused(asset_id: str | None) -> None:
    """删除不再被片段或再平衡引用的中间混音素材。"""
    if not asset_id:
        return
    if query_one("SELECT id FROM clips WHERE asset_id = ? LIMIT 1", (asset_id,)):
        return
    if query_one("SELECT id FROM remixes WHERE mix_asset_id = ? LIMIT 1", (asset_id,)):
        return
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        return
    Path(row["path"]).unlink(missing_ok=True)
    if row["play_path"]:
        Path(row["play_path"]).unlink(missing_ok=True)
    delete_peak_cache(asset_id)
    delete_spectra(asset_id)
    execute("DELETE FROM assets WHERE id = ?", (asset_id,))


# ---------------------------------------------------------------------------
# 撤销 / 重做（内存快照，重启后清空）
# ---------------------------------------------------------------------------

HISTORY_LIMIT = 50
_history: dict[int, dict[str, list[dict]]] = {}


def capture_snapshot(project_id: int) -> dict:
    tracks = [
        dict(row)
        for row in query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position", (project_id,)
        )
    ]
    clips: list[dict] = []
    remixes: list[dict] = []
    if tracks:
        placeholders = ",".join("?" for _ in tracks)
        clip_rows = query_all(
            f"SELECT * FROM clips WHERE track_id IN ({placeholders})",
            tuple(track["id"] for track in tracks),
        )
        clips = [dict(row) for row in clip_rows]
        if clips:
            clip_placeholders = ",".join("?" for _ in clips)
            remixes = [
                dict(row)
                for row in query_all(
                    f"SELECT * FROM remixes WHERE clip_id IN ({clip_placeholders})",
                    tuple(clip["id"] for clip in clips),
                )
            ]
    markers = [
        dict(row)
        for row in query_all(
            "SELECT * FROM markers WHERE project_id = ? ORDER BY time", (project_id,)
        )
    ]
    lyric_row = query_one("SELECT * FROM lyrics WHERE project_id = ?", (project_id,))
    return {
        "tracks": tracks,
        "clips": clips,
        "remixes": remixes,
        "markers": markers,
        "lyrics": dict(lyric_row) if lyric_row is not None else None,
    }


def restore_snapshot(project_id: int, snapshot: dict) -> None:
    with closing(connect()) as conn, conn:
        track_ids = [
            row["id"]
            for row in conn.execute(
                "SELECT id FROM tracks WHERE project_id = ?", (project_id,)
            ).fetchall()
        ]
        if track_ids:
            placeholders = ",".join("?" for _ in track_ids)
            conn.execute(
                "DELETE FROM remixes WHERE clip_id IN "
                f"(SELECT id FROM clips WHERE track_id IN ({placeholders}))",
                tuple(track_ids),
            )
            conn.execute(
                f"DELETE FROM clips WHERE track_id IN ({placeholders})", tuple(track_ids)
            )
        conn.execute("DELETE FROM tracks WHERE project_id = ?", (project_id,))
        for track in snapshot["tracks"]:
            conn.execute(
                "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, eq) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    track["id"],
                    project_id,
                    track["name"],
                    track["position"],
                    track["volume"],
                    track["muted"],
                    track["solo"],
                    track.get("eq") or "[]",
                ),
            )
        for clip in snapshot["clips"]:
            conn.execute(
                "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
                "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    clip["id"],
                    clip["track_id"],
                    clip["asset_id"],
                    clip["name"],
                    clip["start"],
                    clip["src_in"],
                    clip["src_out"],
                    clip["gain"],
                    clip["fade_in"],
                    clip["fade_out"],
                    clip.get("envelope") or "[]",
                ),
            )
        conn.execute("DELETE FROM markers WHERE project_id = ?", (project_id,))
        for marker in snapshot.get("markers", []):
            conn.execute(
                "INSERT INTO markers(id, project_id, time, name, created_at) "
                "VALUES(?, ?, ?, ?, ?)",
                (
                    marker["id"],
                    project_id,
                    marker["time"],
                    marker["name"],
                    marker["created_at"],
                ),
            )
        for remix in snapshot["remixes"]:
            conn.execute(
                "INSERT INTO remixes(id, clip_id, source_asset_id, stems, gains, "
                "mix_asset_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
                (
                    remix["id"],
                    remix["clip_id"],
                    remix["source_asset_id"],
                    remix["stems"],
                    remix["gains"],
                    remix["mix_asset_id"],
                    remix["created_at"],
                ),
            )
        conn.execute("DELETE FROM lyrics WHERE project_id = ?", (project_id,))
        lyric = snapshot.get("lyrics")
        if lyric:
            conn.execute(
                "INSERT INTO lyrics(project_id, title, artist, album, offset_ms, "
                "export_format, lines, lanes, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    project_id,
                    lyric.get("title") or "",
                    lyric.get("artist") or "",
                    lyric.get("album") or "",
                    int(lyric.get("offset_ms") or 0),
                    lyric.get("export_format") or "lrc",
                    lyric.get("lines") or "[]",
                    lyric.get("lanes") or "[]",
                    lyric.get("updated_at") or now_iso(),
                ),
            )


def push_history(project_id: int, snapshot: dict) -> None:
    stack = _history.setdefault(project_id, {"undo": [], "redo": []})
    stack["undo"].append(snapshot)
    if len(stack["undo"]) > HISTORY_LIMIT:
        stack["undo"].pop(0)
    stack["redo"].clear()


@app.before_request
def prepare_history():
    if request.method not in {"POST", "PATCH", "PUT", "DELETE"}:
        return None
    path = request.path
    if path in {"/api/undo", "/api/redo"}:
        return None
    editable = (
        path == "/api/separate"
        or path == "/api/clips"
        or (path.startswith("/api/clips/") and not path.endswith("/preview"))
        or path == "/api/markers"
        or path.startswith("/api/markers/")
        or path == "/api/tracks"
        or (path.startswith("/api/tracks/") and request.method == "DELETE")
        or (path.startswith("/api/tracks/") and path.endswith("/move"))
        or (path == "/api/lyrics" and request.method == "PUT")
        or path == "/api/lyrics/import"
    )
    if not editable:
        return None
    project = active_project()
    g.history_snapshot = (project["id"], capture_snapshot(project["id"]))
    return None


@app.after_request
def commit_history(response):
    pending = getattr(g, "history_snapshot", None)
    if pending is not None and response.status_code < 400:
        push_history(pending[0], pending[1])
    return response


@app.post("/api/undo")
def api_undo():
    project_id = active_project()["id"]
    stack = _history.get(project_id)
    if not stack or not stack["undo"]:
        return json_error("没有可撤销的操作", 400)
    current = capture_snapshot(project_id)
    restore_snapshot(project_id, stack["undo"].pop())
    stack["redo"].append(current)
    if len(stack["redo"]) > HISTORY_LIMIT:
        stack["redo"].pop(0)
    return jsonify(project_state())


@app.post("/api/redo")
def api_redo():
    project_id = active_project()["id"]
    stack = _history.get(project_id)
    if not stack or not stack["redo"]:
        return json_error("没有可重做的操作", 400)
    current = capture_snapshot(project_id)
    restore_snapshot(project_id, stack["redo"].pop())
    stack["undo"].append(current)
    if len(stack["undo"]) > HISTORY_LIMIT:
        stack["undo"].pop(0)
    return jsonify(project_state())


# ---------------------------------------------------------------------------
# 命令生成
# ---------------------------------------------------------------------------

def quote_arg(value: str) -> str:
    if any(char in value for char in ' ;,[]') or "\\" in value or "/" in value:
        return '"' + value.replace('"', '\\"') + '"'
    return value


def format_command(args: list[str]) -> str:
    return " ".join(
        args[0] if index == 0 else quote_arg(str(arg))
        for index, arg in enumerate(args)
    )


def build_render(output_path: Path | None = None) -> dict:
    """把时间线转换成 ffmpeg filter_complex。"""
    project = active_project()
    sample_rate = int(project["sample_rate"] or 48000)
    channels = int(project["channels"] or 2)
    bit_depth = int(project["bit_depth"] or 16)
    codec = {24: "pcm_s24le", 32: "pcm_s32le"}.get(bit_depth, "pcm_s16le")
    channel_layout = "stereo" if channels == 2 else "mono"
    tracks = query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position",
        (project["id"],),
    )
    empty = {"command": "", "duration": 0.0, "clip_count": 0, "args": []}
    if not tracks:
        return empty

    solo_mode = any(bool(track["solo"]) for track in tracks)
    active_ids = {
        track["id"]
        for track in tracks
        if (bool(track["solo"]) if solo_mode else not bool(track["muted"]))
    }
    if not active_ids:
        return empty

    track_volume = {
        track["id"]: float(track["volume"] if track["volume"] is not None else 1.0)
        for track in tracks
    }
    track_eq = {
        track["id"]: parse_track_eq(track["eq"] if "eq" in track.keys() else "[]")
        for track in tracks
    }

    placeholders = ",".join("?" for _ in active_ids)
    rows = query_all(
        f"""SELECT c.*, a.path AS asset_path
            FROM clips c
            JOIN assets a ON a.id = c.asset_id
            WHERE c.track_id IN ({placeholders})
            ORDER BY c.start""",
        tuple(active_ids),
    )
    rows = [row for row in rows if float(row["src_out"]) - float(row["src_in"]) > 0.001]
    if not rows:
        return empty

    # 同一个素材可能被多个片段引用，输入只声明一次
    input_index: dict[str, int] = {}
    input_paths: list[str] = []
    for row in rows:
        if row["asset_id"] not in input_index:
            input_index[row["asset_id"]] = len(input_paths)
            input_paths.append(row["asset_path"])

    usage: dict[str, int] = {}
    for row in rows:
        usage[row["asset_id"]] = usage.get(row["asset_id"], 0) + 1

    filters: list[str] = []
    labels: dict[str, list[str]] = {}
    for asset_id, count in usage.items():
        index = input_index[asset_id]
        if count == 1:
            labels[asset_id] = [f"[{index}:a]"]
        else:
            outputs = "".join(f"[s{index}_{n}]" for n in range(count))
            filters.append(f"[{index}:a]asplit={count}{outputs}")
            labels[asset_id] = [f"[s{index}_{n}]" for n in range(count)]

    cursor = {asset_id: 0 for asset_id in usage}
    duration = 0.0
    for number, row in enumerate(rows):
        src_in = float(row["src_in"])
        src_out = float(row["src_out"])
        start = float(row["start"])
        length = src_out - src_in
        gain = float(row["gain"] or 1.0) * track_volume.get(row["track_id"], 1.0)
        fade_in = float(row["fade_in"] or 0)
        fade_out = float(row["fade_out"] or 0)

        chain = [
            f"atrim=start={src_in:.6f}:end={src_out:.6f}",
            "asetpts=PTS-STARTPTS",
            f"aresample={sample_rate}",
            f"aformat=sample_fmts=fltp:channel_layouts={channel_layout}",
        ]
        if abs(gain - 1.0) > 1e-4:
            chain.append(f"volume={gain:.4f}")
        envelope_points = parse_envelope(row["envelope"] if "envelope" in row.keys() else "[]")
        envelope_expr = envelope_expression(envelope_points, length)
        if envelope_expr:
            chain.append(f"volume='{envelope_expr}':eval=frame")
        if fade_in > 0:
            chain.append(f"afade=t=in:st=0:d={min(fade_in, length):.4f}")
        if fade_out > 0:
            begin = max(0.0, length - fade_out)
            chain.append(f"afade=t=out:st={begin:.4f}:d={min(fade_out, length):.4f}")
        chain.extend(eq_filters_for_bands(track_eq.get(row["track_id"], [])))
        if start > 0.0005:
            delay = int(round(start * 1000))
            chain.append(f"adelay={delay}:all=1")

        label = labels[row["asset_id"]][cursor[row["asset_id"]]]
        cursor[row["asset_id"]] += 1
        filters.append(f"{label}{','.join(chain)}[a{number}]")
        duration = max(duration, start + length)

    if len(rows) == 1:
        filters.append("[a0]anull[out]")
    else:
        inputs = "".join(f"[a{number}]" for number in range(len(rows)))
        filters.append(
            f"{inputs}amix=inputs={len(rows)}:normalize=0:dropout_transition=0,"
            "alimiter=limit=0.95[out]"
        )

    filter_complex = ";".join(filters)
    target = output_path or (EXPORT_DIR / "preview.wav")
    args = [FFMPEG, "-y"]
    for path in input_paths:
        args += ["-i", path]
    args += [
        "-filter_complex", filter_complex,
        "-map", "[out]",
        "-ar", str(sample_rate), "-ac", str(channels),
        "-c:a", codec,
        str(target),
    ]
    return {
        "command": format_command(args),
        "duration": round(duration, 3),
        "clip_count": len(rows),
        "args": args,
    }


# ---------------------------------------------------------------------------
# 片段处理
# ---------------------------------------------------------------------------

OPERATIONS: dict[str, dict] = {
    "gain": {
        "label": "增益",
        "category": "音量",
        "desc": "整体提升或衰减音量，不做动态处理。",
        "params": [
            {"key": "db", "label": "增益 (dB)", "min": -24, "max": 24, "step": 0.5, "default": 0},
        ],
    },
    "normalize": {
        "label": "响度归一化",
        "category": "音量",
        "desc": "按 EBU R128 标准统一响度，适合发布。",
        "params": [
            {"key": "i", "label": "目标响度 (LUFS)", "min": -30, "max": -5, "step": 0.5, "default": -16},
            {"key": "tp", "label": "峰值上限 (dBTP)", "min": -3, "max": 0, "step": 0.1, "default": -1.5},
        ],
    },
    "compressor": {
        "label": "动态压缩",
        "category": "动态",
        "desc": "压小动态范围，让整体响度更稳定。",
        "params": [
            {"key": "threshold_db", "label": "阈值 (dB)", "min": -50, "max": 0, "step": 1, "default": -18},
            {"key": "ratio", "label": "压缩比", "min": 1, "max": 20, "step": 0.5, "default": 3},
            {"key": "makeup", "label": "补偿增益", "min": 1, "max": 4, "step": 0.1, "default": 1},
        ],
    },
    "limiter": {
        "label": "峰值限幅",
        "category": "动态",
        "desc": "限制瞬态峰值，防止削波。放在处理链最后更合适。",
        "params": [
            {"key": "ceiling", "label": "峰值上限 (dB)", "min": -12, "max": 0, "step": 0.5, "default": -1},
        ],
    },
    "gate": {
        "label": "噪声门",
        "category": "动态",
        "desc": "低于门限的声音直接压掉，适合清理呼吸声和底噪。",
        "params": [
            {"key": "threshold_db", "label": "门限 (dB)", "min": -80, "max": -10, "step": 1, "default": -40},
            {"key": "ratio", "label": "压缩比", "min": 1, "max": 10, "step": 0.5, "default": 2},
        ],
    },
    "dynaudnorm": {
        "label": "动态响度",
        "category": "动态",
        "desc": "按窗口自动调整响度，适合忽大忽小的录音。",
        "params": [
            {"key": "framelen", "label": "窗口 (ms)", "min": 10, "max": 2000, "step": 10, "default": 500},
            {"key": "gauss", "label": "平滑度", "min": 3, "max": 31, "step": 1, "default": 15},
        ],
    },
    "highpass": {
        "label": "高通滤波",
        "category": "均衡与滤波",
        "desc": "切掉低频轰鸣、桌面震动等噪音。",
        "params": [
            {"key": "frequency", "label": "截止频率 (Hz)", "min": 20, "max": 2000, "step": 5, "default": 80},
        ],
    },
    "lowpass": {
        "label": "低通滤波",
        "category": "均衡与滤波",
        "desc": "切掉高频嘶声，让声音更柔和。",
        "params": [
            {"key": "frequency", "label": "截止频率 (Hz)", "min": 1000, "max": 20000, "step": 100, "default": 12000},
        ],
    },
    "eq": {
        "label": "三段均衡",
        "category": "均衡与滤波",
        "desc": "分别调整低频、中频、高频的增益。",
        "params": [
            {"key": "low", "label": "低频 (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "mid", "label": "中频 (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "high", "label": "高频 (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
        ],
    },
    "eq5": {
        "label": "五段均衡",
        "category": "均衡与滤波",
        "desc": "60 / 250 / 1k / 4k / 12k 五个频段，做更细的音色调整。",
        "params": [
            {"key": "low", "label": "60 Hz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "lowmid", "label": "250 Hz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "mid", "label": "1 kHz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "highmid", "label": "4 kHz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "high", "label": "12 kHz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
        ],
    },
    "denoise": {
        "label": "FFT 降噪",
        "category": "修复",
        "desc": "频谱降噪，适合底噪明显的录音。",
        "params": [
            {"key": "nr", "label": "降噪强度", "min": 6, "max": 30, "step": 1, "default": 12},
            {"key": "nf", "label": "噪声门限 (dB)", "min": -80, "max": -20, "step": 1, "default": -25},
        ],
    },
    "deesser": {
        "label": "去齿音",
        "category": "修复",
        "desc": "压制人声里的 s / sh 高频刺耳声。",
        "params": [
            {"key": "intensity", "label": "强度", "min": 0, "max": 1, "step": 0.05, "default": 0.5},
        ],
    },
    "declick": {
        "label": "去爆音 / 咔哒声",
        "category": "修复",
        "desc": "修复黑胶转录或录音中的咔哒、爆点。",
        "params": [
            {"key": "window", "label": "检测窗口", "min": 10, "max": 100, "step": 1, "default": 55},
            {"key": "threshold", "label": "灵敏度", "min": 1, "max": 100, "step": 1, "default": 2},
        ],
    },
    "reverb": {
        "label": "混响 / 延迟",
        "category": "空间",
        "desc": "加入空间反射感，适合人声和氛围。",
        "params": [
            {"key": "decay", "label": "衰减", "min": 0, "max": 0.9, "step": 0.05, "default": 0.4},
            {"key": "delay", "label": "延迟 (ms)", "min": 10, "max": 200, "step": 5, "default": 60},
        ],
    },
    "stereo": {
        "label": "立体声加宽",
        "category": "空间",
        "desc": "拉开左右声道，让声场更宽。",
        "params": [
            {"key": "amount", "label": "强度", "min": 0, "max": 1, "step": 0.05, "default": 0.5},
        ],
    },
    "chorus": {
        "label": "合唱",
        "category": "空间",
        "desc": "复制并轻微延迟声音，做出多人齐奏的厚度。",
        "params": [
            {"key": "delay", "label": "延迟 (ms)", "min": 20, "max": 80, "step": 1, "default": 50},
            {"key": "rate", "label": "速度 (Hz)", "min": 0.1, "max": 2, "step": 0.05, "default": 0.5},
        ],
    },
    "flanger": {
        "label": "镶边",
        "category": "空间",
        "desc": "短延迟叠加产生扫频金属感，适合吉他和合成器。",
        "params": [
            {"key": "delay", "label": "延迟 (ms)", "min": 0, "max": 30, "step": 0.5, "default": 2.5},
            {"key": "depth", "label": "深度", "min": 0, "max": 10, "step": 0.5, "default": 2},
            {"key": "regen", "label": "反馈", "min": -95, "max": 95, "step": 1, "default": 0},
        ],
    },
    "phaser": {
        "label": "相位效果",
        "category": "空间",
        "desc": "轻微移动的相位扫频，比镶边更柔和。",
        "params": [
            {"key": "delay", "label": "延迟", "min": 0, "max": 5, "step": 0.1, "default": 3},
            {"key": "decay", "label": "衰减", "min": 0, "max": 0.99, "step": 0.05, "default": 0.4},
            {"key": "speed", "label": "速度 (Hz)", "min": 0.1, "max": 2, "step": 0.05, "default": 0.5},
        ],
    },
    "speed": {
        "label": "变速 / 变调",
        "category": "时间与音高",
        "desc": "同时改变速度和音高，会改变片段时长。",
        "params": [
            {"key": "tempo", "label": "速度倍率", "min": 0.5, "max": 2, "step": 0.01, "default": 1},
            {"key": "pitch", "label": "音高倍率", "min": 0.5, "max": 2, "step": 0.01, "default": 1},
        ],
    },
    "atempo": {
        "label": "变速（保持音高）",
        "category": "时间与音高",
        "desc": "只改变速度、不改变音高，适合调整节奏。",
        "params": [
            {"key": "tempo", "label": "速度倍率", "min": 0.5, "max": 2, "step": 0.01, "default": 1},
        ],
    },
    "pitch": {
        "label": "变调（保持速度）",
        "category": "时间与音高",
        "desc": "按半音升降音高，时长不变。Rubber Band 不可用时自动用采样率法替代。",
        "params": [
            {"key": "semitones", "label": "半音", "min": -12, "max": 12, "step": 1, "default": 0},
        ],
    },
    "reverse": {
        "label": "倒放",
        "category": "时间与音高",
        "desc": "把整个片段反向播放。",
        "params": [],
    },
}


def resolve_params(operation: str, params: dict) -> dict:
    definition = OPERATIONS.get(operation)
    if definition is None:
        raise ValueError("未知的处理方式")
    values = {}
    for spec in definition["params"]:
        try:
            value = float(params.get(spec["key"], spec["default"]))
        except (TypeError, ValueError):
            value = float(spec["default"])
        values[spec["key"]] = max(float(spec["min"]), min(float(spec["max"]), value))
    return values


def effect_chain(operation: str, values: dict) -> list[str]:
    if operation == "gain":
        if abs(values["db"]) < 0.01:
            return []
        return [f"volume={values['db']:.1f}dB"]
    if operation == "denoise":
        return [f"afftdn=nr={values['nr']:.0f}:nf={values['nf']:.0f}"]
    if operation == "highpass":
        return [f"highpass=f={values['frequency']:.0f}"]
    if operation == "lowpass":
        return [f"lowpass=f={values['frequency']:.0f}"]
    if operation == "eq":
        chain = []
        if abs(values["low"]) > 0.01:
            chain.append(f"bass=g={values['low']:.1f}")
        if abs(values["mid"]) > 0.01:
            chain.append(f"equalizer=f=1000:t=q:w=1:g={values['mid']:.1f}")
        if abs(values["high"]) > 0.01:
            chain.append(f"treble=g={values['high']:.1f}")
        return chain
    if operation == "eq5":
        chain = []
        for key, frequency in (
            ("low", 60), ("lowmid", 250), ("mid", 1000),
            ("highmid", 4000), ("high", 12000),
        ):
            if abs(values[key]) > 0.01:
                chain.append(f"equalizer=f={frequency}:t=q:w=1:g={values[key]:.1f}")
        return chain
    if operation == "compressor":
        threshold = 10 ** (values["threshold_db"] / 20)
        return [
            f"acompressor=threshold={threshold:.4f}:ratio={values['ratio']:.2f}"
            f":attack=5:release=120:makeup={values['makeup']:.2f}"
        ]
    if operation == "limiter":
        ceiling = 10 ** (values["ceiling"] / 20)
        return [f"alimiter=limit={ceiling:.4f}:attack=5:release=50"]
    if operation == "gate":
        threshold = 10 ** (values["threshold_db"] / 20)
        return [
            f"agate=threshold={threshold:.5f}:ratio={values['ratio']:.1f}"
            ":attack=10:release=150"
        ]
    if operation == "dynaudnorm":
        return [f"dynaudnorm=f={values['framelen']:.0f}:g={values['gauss']:.0f}"]
    if operation == "deesser":
        return [f"deesser=i={values['intensity']:.2f}:m=0.5:f=0.5"]
    if operation == "declick":
        return [f"adeclick=w={values['window']:.0f}:t={values['threshold']:.0f}"]
    if operation == "reverb":
        delay = values["delay"]
        decay = values["decay"]
        return [
            f"aecho=0.8:0.9:{delay:.0f}|{delay * 2:.0f}"
            f":{decay:.2f}|{decay * 0.5:.2f}"
        ]
    if operation == "stereo":
        amount = values["amount"]
        return [
            f"stereowiden=delay=20:feedback={0.3 * amount:.2f}"
            f":crossfeed={0.3 * amount:.2f}:drymix={1 - 0.2 * amount:.2f}"
        ]
    if operation == "chorus":
        rate = values["rate"]
        delay = values["delay"]
        return [
            f"chorus=0.6:0.9:{delay:.0f}|{delay * 1.4:.0f}"
            f":0.4|0.32:0.25|0.4:{rate:.2f}|{rate * 0.8:.2f}"
        ]
    if operation == "flanger":
        return [
            f"flanger=delay={values['delay']:.1f}:depth={values['depth']:.1f}"
            f":regen={values['regen']:.0f}:width=71:phase=25"
        ]
    if operation == "phaser":
        return [
            f"aphaser=in_gain=0.4:out_gain=0.74:delay={values['delay']:.1f}"
            f":decay={values['decay']:.2f}:speed={values['speed']:.2f}:type=t"
        ]
    if operation == "normalize":
        return [f"loudnorm=I={values['i']:.1f}:TP={values['tp']:.1f}:LRA=11"]
    if operation == "speed":
        if abs(values["tempo"] - 1) < 0.001 and abs(values["pitch"] - 1) < 0.001:
            return []
        if has_filter("rubberband"):
            return [
                f"rubberband=tempo={values['tempo']:.3f}:pitch={values['pitch']:.3f}"
            ]
        # 没有 rubberband 时，速度用 atempo，音高用采样率法
        chain = []
        if abs(values["tempo"] - 1) >= 0.001:
            chain.append(f"atempo={values['tempo']:.3f}")
        if abs(values["pitch"] - 1) >= 0.001:
            chain.append(f"asetrate=48000*{values['pitch']:.4f}")
            chain.append("aresample=48000")
            chain.append(f"atempo={1 / values['pitch']:.4f}")
        return chain
    if operation == "atempo":
        if abs(values["tempo"] - 1) < 0.001:
            return []
        return [f"atempo={values['tempo']:.3f}"]
    if operation == "pitch":
        semitones = values["semitones"]
        if abs(semitones) < 0.01:
            return []
        factor = 2 ** (semitones / 12)
        if has_filter("rubberband"):
            return [f"rubberband=pitch={factor:.4f}"]
        return [
            f"asetrate=48000*{factor:.4f}",
            "aresample=48000",
            f"atempo={1 / factor:.4f}",
        ]
    if operation == "reverse":
        return ["areverse"]
    return []


def safe_file_stem(filename: str) -> str:
    """生成安全的文件名主干，避免历史素材名里的斜杠截断。"""
    cleaned = str(filename).replace("/", "").replace("\\", "").strip()
    stem = Path(cleaned).stem.strip()
    return stem or "素材"


def process_args(clip: sqlite3.Row, chain: list[str], output: Path) -> list[str]:
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        raise ValueError("片段引用的素材不存在")

    filters = [
        f"atrim=start={float(clip['src_in']):.6f}:end={float(clip['src_out']):.6f}",
        "asetpts=PTS-STARTPTS",
        "aresample=48000",
    ]
    filters.extend(chain)
    filters.append("aresample=48000")
    return [
        FFMPEG, "-y", "-i", asset["path"], "-vn",
        "-af", ",".join(filters),
        "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
        str(output),
    ]


def project_state() -> dict:
    project = active_project()

    assets = query_all(
        "SELECT * FROM assets WHERE project_id = ? ORDER BY created_at",
        (project["id"],),
    )
    tracks = query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position",
        (project["id"],),
    )
    remix_by_clip = {
        row["clip_id"]: row for row in query_all("SELECT * FROM remixes")
    }
    markers = query_all(
        "SELECT * FROM markers WHERE project_id = ? ORDER BY time, created_at",
        (project["id"],),
    )

    result_tracks = []
    for track in tracks:
        clips = query_all(
            "SELECT * FROM clips WHERE track_id = ? ORDER BY start, id",
            (track["id"],),
        )
        clip_items = []
        for clip in clips:
            item = serialize_clip(clip)
            remix = remix_by_clip.get(clip["id"])
            if remix is not None:
                item["remix"] = serialize_remix(remix)
            clip_items.append(item)
        result_tracks.append({
            "id": track["id"],
            "name": track["name"],
            "position": int(track["position"]),
            "volume": float(track["volume"]),
            "muted": bool(track["muted"]),
            "solo": bool(track["solo"]),
            "eq": parse_track_eq(track["eq"] if "eq" in track.keys() else "[]"),
            "clips": clip_items,
        })

    render = build_render()
    projects = query_all("SELECT id, name FROM projects ORDER BY id")
    return {
        "project": {
            "id": project["id"],
            "name": project["name"],
            "bpm": float(project["bpm"] or 120.0),
            "time_sig": str(project["time_sig"] or "4/4"),
            "sample_rate": int(project["sample_rate"] or 48000),
            "bit_depth": int(project["bit_depth"] or 16),
            "channels": int(project["channels"] or 2),
        },
        "projects": [{"id": item["id"], "name": item["name"]} for item in projects],
        "active_project_id": project["id"],
        "assets": [serialize_asset(asset) for asset in assets],
        "markers": [
            {"id": row["id"], "time": float(row["time"]), "name": row["name"]}
            for row in markers
        ],
        "tracks": result_tracks,
        "lyrics": load_lyrics(project["id"]),
        "render": {
            "command": render["command"],
            "duration": render["duration"],
            "clip_count": render["clip_count"],
        },
    }


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# 引擎检测
# ---------------------------------------------------------------------------

FFMPEG_CACHE: dict[str, object] = {"checked_at": 0.0, "status": None}


def check_tool(name: str) -> dict:
    """检测外部命令是否可执行，返回版本号或错误信息。"""
    try:
        result = subprocess.run(
            [name, "-version"], capture_output=True, text=True, timeout=15
        )
    except FileNotFoundError:
        return {"available": False, "version": "", "error": f"未找到 {name}"}
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "version": "", "error": str(exc)[:200]}

    if result.returncode != 0:
        lines = (result.stderr or result.stdout).strip().splitlines()
        return {
            "available": False,
            "version": "",
            "error": (lines[-1] if lines else f"{name} 执行失败")[:200],
        }

    lines = result.stdout.strip().splitlines()
    return {"available": True, "version": lines[0] if lines else "", "error": ""}


def check_ffmpeg(force: bool = False) -> dict:
    """检测 ffmpeg / ffprobe，结果缓存两分钟。"""
    now = time.time()
    cached = FFMPEG_CACHE["status"]
    if not force and cached is not None and now - float(FFMPEG_CACHE["checked_at"]) < 120:
        return cached  # type: ignore[return-value]

    ffmpeg = check_tool(FFMPEG)
    ffprobe = check_tool(FFPROBE)
    available = bool(ffmpeg["available"] and ffprobe["available"])
    error = ffmpeg["error"] or ffprobe["error"]
    if not available:
        error = (
            (error or "FFmpeg 不可用")
            + "；请安装 FFmpeg 并加入 PATH，"
            + "或用 MUSICX_FFMPEG / MUSICX_FFPROBE 指定可执行文件路径"
        )
    if os.name == "nt":
        install = "winget install Gyan.FFmpeg"
    elif sys.platform == "darwin":
        install = "brew install ffmpeg"
    else:
        install = "sudo apt install ffmpeg"
    status = {
        "available": available,
        "path": FFMPEG,
        "version": ffmpeg["version"],
        "ffprobe": ffprobe,
        "error": error,
        "install": install,
    }
    FFMPEG_CACHE["checked_at"] = now
    FFMPEG_CACHE["status"] = status
    return status


# ---------------------------------------------------------------------------
# Demucs 分轨引擎
# ---------------------------------------------------------------------------

DEMUCS_MODELS = [
    {"id": "htdemucs", "label": "htdemucs · 4 轨", "signatures": ["955717e8"]},
    {
        "id": "htdemucs_ft",
        "label": "htdemucs_ft · 4 轨（更准）",
        "signatures": ["f7e0c4bc", "d12395a8", "92cfc3b6", "04573f0d"],
    },
    {"id": "htdemucs_6s", "label": "htdemucs_6s · 6 轨", "signatures": ["5c90dfd2"]},
]

STEM_LABELS = {
    "vocals": "人声",
    "drums": "鼓",
    "bass": "贝斯",
    "other": "其他",
    "guitar": "吉他",
    "piano": "钢琴",
}

SEPARATE_LOCK = threading.Lock()
TASK_LOCK = threading.Lock()
TASKS: dict[str, dict] = {}
DEMUCS_CACHE: dict[str, object] = {"checked_at": 0.0, "status": None}


def demucs_paths() -> tuple[Path, Path | None, Path]:
    """定位本项目复用的 Demucs 运行时与模型缓存。"""
    root = BASE_DIR.parent / "Demucs"
    python_env = os.environ.get("MUSICX_DEMUCS_PYTHON")
    if python_env:
        python = Path(python_env)
    else:
        python = root / "python311-embed" / "python.exe"
        # 没有随项目提供的运行时，退回当前解释器（适用于 pip install demucs）
        if not python.exists():
            python = Path(sys.executable)

    gui_env = os.environ.get("MUSICX_DEMUCS_GUI")
    gui: Path | None = Path(gui_env) if gui_env else None
    if gui is None:
        for candidate in sorted(root.glob("Demucs-GUI*")):
            options = [candidate] + [item for item in candidate.glob("*") if item.is_dir()]
            for option in options:
                if (option / "torch").is_dir() and (option / "torchaudio").is_dir():
                    gui = option
                    break
            if gui is not None:
                break

    models_env = os.environ.get("MUSICX_DEMUCS_MODELS")
    models = Path(models_env) if models_env else root / "models"
    return python, gui, models


def demucs_env(gui: Path | None, models: Path) -> dict:
    """Demucs 子进程所需的环境变量与 DLL 搜索路径。"""
    env = os.environ.copy()
    env["TORCH_HOME"] = str(models)
    env["CUDA_MODULE_LOADING"] = "LAZY"
    if gui is not None:
        env["PATH"] = str(gui) + os.pathsep + env.get("PATH", "")
        env["CUDNN_PATH"] = str(gui / "torch" / "lib")
    return env


def demucs_model_info(models_dir: Path) -> list[dict]:
    checkpoints = models_dir / "hub" / "checkpoints"
    items = []
    for spec in DEMUCS_MODELS:
        cached = False
        if checkpoints.is_dir():
            cached = all(
                any(checkpoints.glob(f"*{signature}*"))
                for signature in spec["signatures"]
            )
        items.append({"id": spec["id"], "label": spec["label"], "cached": cached})
    return items


def check_demucs(force: bool = False) -> dict:
    """检测 Demucs 运行环境，结果缓存两分钟。"""
    now = time.time()
    cached = DEMUCS_CACHE["status"]
    if not force and cached is not None and now - float(DEMUCS_CACHE["checked_at"]) < 120:
        return cached  # type: ignore[return-value]

    python, gui, models = demucs_paths()
    status = {
        "available": False,
        "python": str(python),
        "torch": "",
        "cuda": False,
        "device": "",
        "error": "",
        "models": demucs_model_info(models),
    }
    if not python.exists():
        status["error"] = (
            "Demucs 为可选组件，未找到运行环境；"
            "设置 MUSICX_DEMUCS_PYTHON 指向已安装 demucs 的 Python 即可启用"
        )
    else:
        code = (
            "import json, torch, torchaudio, demucs;"
            "print(json.dumps({"
            "'torch': torch.__version__,"
            "'cuda': torch.cuda.is_available(),"
            "'device': torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'cpu'"
            "}))"
        )
        try:
            result = subprocess.run(
                [str(python), "-c", code],
                env=demucs_env(gui, models),
                capture_output=True,
                text=True,
                timeout=120,
            )
            lines = [line for line in result.stdout.strip().splitlines() if line.startswith("{")]
            if result.returncode != 0 or not lines:
                tail = result.stderr.strip().splitlines()
                message = tail[-1] if tail else "Demucs 环境检测失败"
                if "No module named" in result.stderr:
                    message = (
                        "当前 Python 未安装 demucs / torch；"
                        "可在项目虚拟环境执行 pip install demucs，"
                        "或用 MUSICX_DEMUCS_PYTHON 指定已安装 Demucs 的 Python"
                    )
                status["error"] = message[:300]
            else:
                status.update(json.loads(lines[-1]))
                status["available"] = True
        except Exception as exc:  # noqa: BLE001
            status["error"] = str(exc)[:300]

    DEMUCS_CACHE["checked_at"] = now
    DEMUCS_CACHE["status"] = status
    return status


def _set_task(task_id: str, **fields) -> None:
    with TASK_LOCK:
        task = TASKS.get(task_id)
        if task is not None:
            task.update(fields)


def remix_args(stems: list[dict], gains: dict, output: Path) -> list[str]:
    """用四条 stem 和各自增益重新混合成一条音频。"""
    args = [FFMPEG, "-y"]
    filters = []
    for index, stem in enumerate(stems):
        asset = query_one("SELECT path FROM assets WHERE id = ?", (stem["asset_id"],))
        if asset is None:
            raise ValueError("分离音轨素材缺失")
        args += ["-i", asset["path"]]
        gain = float(gains.get(stem["stem"], 1.0))
        filters.append(
            f"[{index}:a]volume={gain:.4f},aresample=48000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo"
            f"[s{index}]"
        )
    labels = "".join(f"[s{index}]" for index in range(len(stems)))
    filters.append(f"{labels}amix=inputs={len(stems)}:normalize=0:dropout_transition=0[out]")
    args += [
        "-filter_complex", ";".join(filters),
        "-map", "[out]",
        "-ar", "48000", "-ac", "2",
        "-c:a", "pcm_s16le",
        str(output),
    ]
    return args


def create_remix(clip: sqlite3.Row, asset: sqlite3.Row, found: list, new_assets: list[dict]) -> dict:
    """保持单轨的再平衡：生成一条混合素材并替换片段引用。"""
    stems = []
    gains = {}
    for index, (stem, label, _path) in enumerate(found):
        item = new_assets[index]
        stems.append({
            "stem": stem,
            "label": label,
            "asset_id": item["id"],
            "name": item["name"],
        })
        gains[stem] = 1.0

    output_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{output_id}.wav"
    args = remix_args(stems, gains, output)
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        raise RuntimeError("再平衡混音失败：" + (tail[-1] if tail else "未知错误"))

    mix_asset = add_asset(
        output,
        f"{safe_file_stem(asset['filename'])}_再平衡.wav",
        asset["project_id"],
        asset_id=output_id,
    )
    remix_id = uuid.uuid4().hex
    old_remix = query_one("SELECT * FROM remixes WHERE clip_id = ?", (clip["id"],))
    execute("DELETE FROM remixes WHERE clip_id = ?", (clip["id"],))
    execute(
        "INSERT INTO remixes(id, clip_id, source_asset_id, stems, gains, mix_asset_id, created_at) "
        "VALUES(?, ?, ?, ?, ?, ?, ?)",
        (
            remix_id,
            clip["id"],
            asset["id"],
            json.dumps(stems, ensure_ascii=False),
            json.dumps(gains),
            mix_asset["id"],
            now_iso(),
        ),
    )
    new_name = clip["name"]
    if "再平衡" not in new_name:
        new_name = f"{new_name} · 再平衡"
    execute(
        "UPDATE clips SET asset_id = ?, name = ? WHERE id = ?",
        (mix_asset["id"], new_name, clip["id"]),
    )
    if old_remix is not None:
        delete_asset_if_unused(old_remix["mix_asset_id"])
    row = query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
    return {"remix": serialize_remix(row), "asset": mix_asset}


def _separation_worker(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    model: str,
    device: str,
    place: bool,
    mode: str,
) -> None:
    try:
        python, gui, models = demucs_paths()
        output_root = EXPORT_DIR / "separate" / task_id
        output_root.mkdir(parents=True, exist_ok=True)

        args = [
            str(python), "-m", "demucs.separate",
            "-n", model, "-d", device,
            "-o", str(output_root),
            str(asset["path"]),
        ]
        _set_task(task_id, status="running", message="正在加载 Demucs 模型…")

        process = subprocess.Popen(
            args,
            env=demucs_env(gui, models),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        assert process.stdout is not None
        for raw in process.stdout:
            line = raw.strip()
            if not line:
                continue
            if "TorchAudio's global backend is now deprecated" in line or line.startswith("demucs\\api.py"):
                continue
            match = re.search(r"(\d+)%", line)
            if match:
                progress = min(0.97, int(match.group(1)) / 100.0)
                _set_task(task_id, progress=progress, message="正在分离音轨…")
            elif "Separating track" in line:
                _set_task(task_id, message="正在分离音轨…")
            with TASK_LOCK:
                task = TASKS.get(task_id)
                if task is not None:
                    task["log"] = (task["log"] + "\n" + line)[-4000:]

        process.wait()
        if process.returncode != 0:
            with TASK_LOCK:
                task = TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError(tail[-1] if tail else "Demucs 执行失败")

        found: list[tuple[str, str, Path]] = []
        for stem, label in STEM_LABELS.items():
            matches = sorted(output_root.rglob(f"{stem}.wav"))
            if matches:
                found.append((stem, label, matches[0]))
        if not found:
            raise RuntimeError("没有找到分离结果")

        _finish_separation(task_id, clip, asset, found, mode, place)
    except Exception as exc:  # noqa: BLE001
        _set_task(task_id, status="error", message=str(exc)[:400])
    finally:
        SEPARATE_LOCK.release()


def _finish_separation(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    found: list[tuple[str, str, Path]],
    mode: str,
    place: bool,
) -> None:
    """Demucs / UVR 共用的落盘、建素材、建轨道与再平衡逻辑。"""
    _set_task(task_id, progress=0.98, message="正在保存音轨…")
    source_stem = safe_file_stem(asset["filename"])
    new_assets = [
        add_asset(path, f"{source_stem}_{label}.wav", asset["project_id"])
        for _stem, label, path in found
    ]

    if mode == "remix":
        created = create_remix(clip, asset, found, new_assets)
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="分离完成",
            result={
                "assets": new_assets,
                "placed": 0,
                "mode": "remix",
                "remix": created["remix"],
                "mix_asset": created["asset"],
            },
        )
        return

    placed = 0
    if place:
        empty_tracks = query_all(
            "SELECT * FROM tracks t WHERE t.project_id = ? AND NOT EXISTS ("
            "SELECT 1 FROM clips c WHERE c.track_id = t.id) ORDER BY t.position",
            (asset["project_id"],),
        )
        missing = len(new_assets) - len(empty_tracks)
        if missing > 0:
            existing = query_all(
                "SELECT * FROM tracks WHERE project_id = ? ORDER BY position",
                (asset["project_id"],),
            )
            next_position = (max(int(item["position"]) for item in existing) + 1) if existing else 0
            for offset in range(missing):
                execute(
                    "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo) "
                    "VALUES(?, ?, ?, ?, ?, 0, 0)",
                    (
                        uuid.uuid4().hex,
                        asset["project_id"],
                        f"轨道 {next_position + 1}",
                        next_position,
                        1.0,
                    ),
                )
                next_position += 1
            empty_tracks = query_all(
                "SELECT * FROM tracks t WHERE t.project_id = ? AND NOT EXISTS ("
                "SELECT 1 FROM clips c WHERE c.track_id = t.id) ORDER BY t.position",
                (asset["project_id"],),
            )

        for index, (row, track) in enumerate(zip(new_assets, empty_tracks)):
            label = found[index][1]
            execute("UPDATE tracks SET name = ? WHERE id = ?", (label, track["id"]))
            execute(
                "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
                "gain, fade_in, fade_out) VALUES(?, ?, ?, ?, ?, 0, ?, 1, 0, 0)",
                (
                    uuid.uuid4().hex,
                    track["id"],
                    row["id"],
                    Path(row["name"]).stem,
                    float(clip["start"]),
                    row["duration"],
                ),
            )
            placed += 1

    _set_task(
        task_id,
        status="done",
        progress=1.0,
        message="分离完成",
        result={"assets": new_assets, "placed": placed, "mode": "tracks"},
    )


# ---------------------------------------------------------------------------
# UVR（audio-separator，可选运行环境 .venv-uvr）
# ---------------------------------------------------------------------------

UVR_MODELS = [
    {"id": "UVR-MDX-NET-Inst_HQ_3.onnx", "label": "MDX Inst HQ3 · 人声/伴奏"},
    {"id": "UVR-MDX-NET-Voc_FT.onnx", "label": "MDX Voc FT · 人声/伴奏"},
    {"id": "Kim_Vocal_2.onnx", "label": "Kim Vocal 2 · 人声/伴奏"},
    {"id": "UVR-MDX-NET-Inst_HQ_4.onnx", "label": "MDX Inst HQ4 · 人声/伴奏"},
    {"id": "model_bs_roformer_ep_317_sdr_12.9755.ckpt", "label": "BS-RoFormer · 人声/伴奏"},
    {"id": "model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt", "label": "Mel-Band RoFormer · 人声/伴奏"},
    {"id": "denoise_mel_band_roformer_aufr33_sdr_27.9959.ckpt", "label": "AI 降噪 · 干声/噪声"},
    {"id": "dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt", "label": "AI 去混响 · 干声/混响"},
]

UVR_STEM_RULES = (
    ("vocals", "人声", ("vocal", "voice", "speech")),
    ("instrumental", "伴奏", ("instrumental", "instrument", "accompaniment", "karaoke")),
    ("noreverb", "干声", ("noreverb",)),
    ("reverb", "混响", ("reverb",)),
    ("dry", "干声", ("dry",)),
    ("drums", "鼓", ("drum",)),
    ("bass", "贝斯", ("bass",)),
    ("piano", "钢琴", ("piano",)),
    ("guitar", "吉他", ("guitar",)),
    ("other", "其他", ("other",)),
)

UVR_CACHE: dict[str, object] = {"checked_at": 0.0, "status": None}


def uvr_paths() -> tuple[Path, Path, Path]:
    root = BASE_DIR / ".venv-uvr"
    python_env = os.environ.get("MUSICX_UVR_PYTHON")
    if python_env:
        python = Path(python_env)
    else:
        python = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    models_env = os.environ.get("MUSICX_UVR_MODELS")
    models = Path(models_env) if models_env else DATA_DIR / "uvr_models"
    return python, models, BASE_DIR / "uvr_runner.py"


def uvr_model_info(models_dir: Path) -> list[dict]:
    return [
        {
            "id": spec["id"],
            "label": spec["label"],
            "cached": (models_dir / spec["id"]).exists(),
        }
        for spec in UVR_MODELS
    ]


def check_uvr(force: bool = False) -> dict:
    """检测 audio-separator 运行环境，结果缓存两分钟。"""
    now = time.time()
    cached = UVR_CACHE["status"]
    if not force and cached is not None and now - float(UVR_CACHE["checked_at"]) < 120:
        return cached  # type: ignore[return-value]

    python, models, runner = uvr_paths()
    status = {
        "available": False,
        "python": str(python),
        "version": "",
        "device": "CPU",
        "error": "",
        "models": uvr_model_info(models),
    }
    if not python.exists() or not runner.exists():
        status["error"] = (
            "UVR 为可选引擎，未找到 .venv-uvr；"
            "安装 audio-separator 后可启用（不影响 Demucs）"
        )
    else:
        code = "import importlib.metadata as m; print(m.version('audio-separator'))"
        try:
            result = subprocess.run(
                [str(python), "-c", code],
                capture_output=True,
                text=True,
                timeout=60,
            )
            if result.returncode == 0 and result.stdout.strip():
                status["available"] = True
                status["version"] = result.stdout.strip().splitlines()[-1]
            else:
                tail = result.stderr.strip().splitlines()
                status["error"] = "audio-separator 未安装：" + (
                    tail[-1] if tail else "导入失败"
                )
        except Exception as exc:  # noqa: BLE001
            status["error"] = f"UVR 运行环境检测失败：{exc}"

    UVR_CACHE["checked_at"] = now
    UVR_CACHE["status"] = status
    return status


def uvr_stem_for(path: Path) -> tuple[str, str]:
    name = path.stem.lower()
    for stem, label, keywords in UVR_STEM_RULES:
        if any(keyword in name for keyword in keywords):
            return stem, label
    return "other", "其他"


def _uvr_worker(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    model: str,
    mode: str,
    place: bool,
) -> None:
    try:
        python, models_dir, runner = uvr_paths()
        output_root = EXPORT_DIR / "separate" / task_id
        output_root.mkdir(parents=True, exist_ok=True)
        models_dir.mkdir(parents=True, exist_ok=True)

        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["TORCH_HOME"] = str(models_dir)

        args = [
            str(python), str(runner),
            "--model", model,
            "--input", asset["path"],
            "--output", str(output_root),
            "--models", str(models_dir),
        ]
        _set_task(task_id, status="running", message="正在加载 UVR 模型（首次会下载）…")

        process = subprocess.Popen(
            args,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        assert process.stdout is not None
        outputs: list[str] = []
        for raw in process.stdout:
            line = raw.strip()
            if not line:
                continue
            if line.startswith("RESULT:"):
                try:
                    outputs = json.loads(line[len("RESULT:"):])
                except json.JSONDecodeError:
                    outputs = []
                continue
            match = re.search(r"(\d+)%", line)
            if match:
                _set_task(
                    task_id,
                    progress=min(0.97, int(match.group(1)) / 100.0),
                    message="正在分离音轨…",
                )
            with TASK_LOCK:
                task = TASKS.get(task_id)
                if task is not None:
                    task["log"] = (task["log"] + "\n" + line)[-4000:]

        process.wait()
        if process.returncode != 0:
            with TASK_LOCK:
                task = TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError(tail[-1] if tail else "audio-separator 执行失败")

        files = [Path(item) for item in outputs if Path(item).exists()]
        if not files:
            files = sorted(output_root.rglob("*.wav"))
        if not files:
            raise RuntimeError("UVR 没有生成音轨")

        found: list[tuple[str, str, Path]] = []
        used: set[str] = set()
        for path in files:
            stem, label = uvr_stem_for(path)
            if stem in used:
                stem = f"{stem}_{len(found) + 1}"
            used.add(stem)
            found.append((stem, label, path))

        _finish_separation(task_id, clip, asset, found, mode, place)
    except Exception as exc:  # noqa: BLE001
        _set_task(task_id, status="error", message=str(exc)[:400])
    finally:
        SEPARATE_LOCK.release()


def json_error(message: str, status: int = 400):
    return jsonify({"error": message}), status


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/project")
def api_project():
    return jsonify(project_state())


@app.get("/api/projects")
def api_projects():
    projects = query_all("SELECT id, name FROM projects ORDER BY id")
    return jsonify({
        "projects": [{"id": item["id"], "name": item["name"]} for item in projects],
        "active_project_id": active_project()["id"],
    })


@app.post("/api/projects")
def api_create_project():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name") or "新项目").strip()[:80] or "新项目"
    project = create_project(name)
    set_active_project(project["id"])
    return jsonify({"project": {"id": project["id"], "name": project["name"]}}), 201


@app.post("/api/projects/<int:project_id>/activate")
def api_activate_project(project_id: int):
    project = query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return json_error("项目不存在", 404)
    set_active_project(project_id)
    return jsonify({"ok": True, "active_project_id": project_id})


@app.post("/api/projects/<int:project_id>/cleanup-tracks")
def api_cleanup_tracks(project_id: int):
    project = query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return json_error("项目不存在", 404)
    tracks = query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position", (project_id,)
    )
    empty = []
    for track in tracks:
        if query_one("SELECT 1 FROM clips WHERE track_id = ? LIMIT 1", (track["id"],)) is None:
            empty.append(track)
    # 至少保留一条空轨道，方便继续拖入素材
    to_delete = empty[:-1] if empty else []
    for track in to_delete:
        execute("DELETE FROM tracks WHERE id = ?", (track["id"],))
    return jsonify({
        "deleted": len(to_delete),
        "remaining": len(tracks) - len(to_delete),
    })


@app.patch("/api/projects/<int:project_id>")
def api_update_project(project_id: int):
    project = query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return json_error("项目不存在", 404)
    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}

    if "name" in data:
        name = str(data.get("name") or "").strip()[:80]
        if not name:
            return json_error("项目名不能为空")
        updates["name"] = name

    if "bpm" in data:
        try:
            bpm = float(data["bpm"])
        except (TypeError, ValueError):
            return json_error("BPM 格式不正确")
        if not 20 <= bpm <= 300:
            return json_error("BPM 需在 20 - 300 之间")
        updates["bpm"] = round(bpm, 3)

    if "time_sig" in data:
        time_sig = str(data.get("time_sig") or "").strip()
        if re.fullmatch(r"\d{1,2}/\d{1,2}", time_sig) is None:
            return json_error("拍号格式应为 4/4 这样的形式")
        updates["time_sig"] = time_sig

    if "sample_rate" in data:
        try:
            sample_rate = int(data["sample_rate"])
        except (TypeError, ValueError):
            return json_error("采样率格式不正确")
        if sample_rate not in {22050, 32000, 44100, 48000, 88200, 96000}:
            return json_error("不支持该采样率")
        updates["sample_rate"] = sample_rate

    if "bit_depth" in data:
        try:
            bit_depth = int(data["bit_depth"])
        except (TypeError, ValueError):
            return json_error("位深格式不正确")
        if bit_depth not in {16, 24, 32}:
            return json_error("位深只支持 16 / 24 / 32")
        updates["bit_depth"] = bit_depth

    if "channels" in data:
        try:
            channels = int(data["channels"])
        except (TypeError, ValueError):
            return json_error("声道数格式不正确")
        if channels not in {1, 2}:
            return json_error("声道只支持 1 或 2")
        updates["channels"] = channels

    if not updates:
        return json_error("没有需要更新的字段")

    assignments = ", ".join(f"{key} = ?" for key in updates)
    execute(
        f"UPDATE projects SET {assignments} WHERE id = ?",
        (*updates.values(), project_id),
    )
    row = query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    return jsonify({
        "ok": True,
        "project": {
            "id": row["id"],
            "name": row["name"],
            "bpm": float(row["bpm"] or 120.0),
            "time_sig": str(row["time_sig"] or "4/4"),
            "sample_rate": int(row["sample_rate"] or 48000),
            "bit_depth": int(row["bit_depth"] or 16),
            "channels": int(row["channels"] or 2),
        },
    })


@app.delete("/api/projects/<int:project_id>")
def api_delete_project(project_id: int):
    project = query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return json_error("项目不存在", 404)
    active = active_project()
    assets = query_all("SELECT * FROM assets WHERE project_id = ?", (project_id,))
    track_ids = [
        row["id"] for row in query_all(
            "SELECT id FROM tracks WHERE project_id = ?", (project_id,)
        )
    ]
    if track_ids:
        placeholders = ",".join("?" for _ in track_ids)
        execute(f"DELETE FROM clips WHERE track_id IN ({placeholders})", tuple(track_ids))
    execute("DELETE FROM remixes WHERE clip_id NOT IN (SELECT id FROM clips)")
    execute("DELETE FROM markers WHERE project_id = ?", (project_id,))
    execute("DELETE FROM lyrics WHERE project_id = ?", (project_id,))
    execute("DELETE FROM tracks WHERE project_id = ?", (project_id,))
    execute("DELETE FROM assets WHERE project_id = ?", (project_id,))
    execute("DELETE FROM projects WHERE id = ?", (project_id,))
    for asset in assets:
        Path(asset["path"]).unlink(missing_ok=True)
        if asset["play_path"]:
            Path(asset["play_path"]).unlink(missing_ok=True)
        delete_peak_cache(asset["id"])
        delete_spectra(asset["id"])
    if active["id"] == project_id:
        remaining = query_one("SELECT * FROM projects ORDER BY id LIMIT 1")
        if remaining is None:
            remaining = create_project("未命名项目")
        set_active_project(remaining["id"])
    return jsonify({"ok": True, "active_project_id": active_project()["id"]})


@app.get("/api/project/render")
def api_render():
    render = build_render()
    return jsonify({
        "command": render["command"],
        "duration": render["duration"],
        "clip_count": render["clip_count"],
    })


@app.post("/api/assets")
def api_upload_asset():
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return json_error("没有收到文件")

    suffix = Path(upload.filename).suffix.lower() or ".bin"
    asset_id = uuid.uuid4().hex
    path = ASSET_DIR / f"{asset_id}{suffix}"
    upload.save(path)

    try:
        asset = add_asset(path, upload.filename, active_project()["id"], asset_id=asset_id)
    except Exception as exc:  # noqa: BLE001
        path.unlink(missing_ok=True)
        return json_error(f"无法读取音频：{exc}")
    return jsonify(asset), 201


@app.get("/api/assets/<asset_id>/file")
def api_asset_file(asset_id: str):
    row = query_one("SELECT path, play_path FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    return send_file(row["play_path"] or row["path"], conditional=True)


@app.get("/api/assets/<asset_id>/peaks")
def api_asset_peaks(asset_id: str):
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    start = request.args.get("start", type=float)
    end = request.args.get("end", type=float)
    buckets = request.args.get("buckets", type=int)
    if start is not None and end is not None and buckets:
        start = max(0.0, start)
        end = min(float(row["duration"]), end)
        if end <= start:
            return jsonify([])
        peaks = compute_peak_window(
            Path(row["path"]),
            start,
            end - start,
            min(4000, max(64, buckets)),
            int(row["sample_rate"]),
            normalize=False,
        )
        # 用整段素材的固定最大峰值做归一化，播放/滚动时细节波形不会忽高忽低
        if peaks:
            gain = asset_peak_gain(asset_id, Path(row["path"]))
            peaks = [round(min(1.0, value / gain), 3) for value in peaks]
        return jsonify(peaks)
    peak_path = PEAK_DIR / f"{asset_id}.json"
    marker = PEAK_DIR / f"{asset_id}.v2"
    if peak_path.exists() and marker.exists():
        return send_file(peak_path, mimetype="application/json")
    # 旧峰值的分桶没有覆盖完整时长（长音频会横向压缩），首次请求时重建
    try:
        peaks = compute_peaks(Path(row["path"]), float(row["duration"]))
        write_peak_cache(asset_id, peaks)
        return jsonify(peaks)
    except Exception:  # noqa: BLE001
        if peak_path.exists():
            return send_file(peak_path, mimetype="application/json")
        return jsonify([])


@app.get("/api/assets/<asset_id>/spectrum")
def api_asset_spectrum(asset_id: str):
    """按素材生成频谱图并缓存，供时间线切换频谱视图使用。"""
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    if not has_filter("showspectrumpic"):
        return json_error("当前 FFmpeg 不支持频谱图生成", 501)

    duration = float(row["duration"]) or 0.0
    width = request.args.get("width", type=int) or int(
        min(8192, max(1024, duration * 60))
    )
    width = max(256, min(8192, int(round(width / 256.0)) * 256))
    height = request.args.get("height", type=int) or 240
    height = max(64, min(512, int(round(height / 16.0)) * 16))

    target = SPEC_DIR / f"{asset_id}_{width}x{height}.png"
    if not target.exists():
        command = [
            FFMPEG, "-v", "error", "-y", "-i", row["path"],
            "-lavfi",
            f"showspectrumpic=s={width}x{height}:legend=0:scale=log:color=intensity",
            "-frames:v", "1", str(target),
        ]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=180)
            ok = result.returncode == 0 and target.exists()
        except subprocess.TimeoutExpired:
            ok = False
        if not ok:
            target.unlink(missing_ok=True)
            return json_error("频谱图生成失败", 500)
    return send_file(target, mimetype="image/png", conditional=True)


@app.delete("/api/assets/<asset_id>")
def api_delete_asset(asset_id: str):
    asset = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return json_error("素材不存在", 404)
    if query_one("SELECT id FROM clips WHERE asset_id = ? LIMIT 1", (asset_id,)):
        return json_error("素材正在被片段使用，请先删除相关片段", 400)
    for remix in query_all("SELECT * FROM remixes"):
        if any(stem["asset_id"] == asset_id for stem in json.loads(remix["stems"])):
            return json_error("素材属于再平衡分轨，无法删除", 400)
    Path(asset["path"]).unlink(missing_ok=True)
    if asset["play_path"]:
        Path(asset["play_path"]).unlink(missing_ok=True)
    delete_peak_cache(asset_id)
    delete_spectra(asset_id)
    execute("DELETE FROM assets WHERE id = ?", (asset_id,))
    return jsonify({"ok": True})


@app.post("/api/markers")
def api_create_marker():
    data = request.get_json(silent=True) or {}
    try:
        at = max(0.0, float(data.get("time") or 0))
    except (TypeError, ValueError):
        return json_error("标记位置不合法")
    project = active_project()
    name = str(data.get("name") or "").strip()[:120]
    if not name:
        count = query_one(
            "SELECT COUNT(*) AS total FROM markers WHERE project_id = ?",
            (project["id"],),
        )
        name = f"标记 {int(count['total']) + 1}"
    marker_id = uuid.uuid4().hex
    execute(
        "INSERT INTO markers(id, project_id, time, name, created_at) VALUES(?, ?, ?, ?, ?)",
        (marker_id, project["id"], at, name, now_iso()),
    )
    return jsonify({"id": marker_id, "time": at, "name": name}), 201


@app.patch("/api/markers/<marker_id>")
def api_update_marker(marker_id: str):
    marker = query_one("SELECT * FROM markers WHERE id = ?", (marker_id,))
    if marker is None:
        return json_error("标记不存在", 404)
    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}
    if "time" in data:
        try:
            updates["time"] = max(0.0, float(data["time"]))
        except (TypeError, ValueError):
            return json_error("标记位置不合法")
    if "name" in data:
        name = str(data["name"]).strip()[:120]
        if name:
            updates["name"] = name
    if updates:
        assignments = ", ".join(f"{key} = ?" for key in updates)
        execute(
            f"UPDATE markers SET {assignments} WHERE id = ?",
            (*updates.values(), marker_id),
        )
    row = query_one("SELECT * FROM markers WHERE id = ?", (marker_id,))
    return jsonify(
        {"id": row["id"], "time": float(row["time"]), "name": row["name"]}
    )


@app.delete("/api/markers/<marker_id>")
def api_delete_marker(marker_id: str):
    marker = query_one("SELECT id FROM markers WHERE id = ?", (marker_id,))
    if marker is None:
        return json_error("标记不存在", 404)
    execute("DELETE FROM markers WHERE id = ?", (marker_id,))
    return jsonify({"ok": True})


@app.post("/api/clips")
def api_create_clip():
    data = request.get_json(silent=True) or {}
    track = query_one("SELECT * FROM tracks WHERE id = ?", (str(data.get("track_id") or ""),))
    asset = query_one("SELECT * FROM assets WHERE id = ?", (str(data.get("asset_id") or ""),))
    if track is None or asset is None:
        return json_error("轨道或素材不存在", 404)

    clip_id = uuid.uuid4().hex
    duration = float(asset["duration"])
    try:
        start = max(0.0, float(data.get("start") or 0))
        src_in = max(0.0, min(float(data.get("src_in") or 0), duration))
        src_out = min(max(src_in + 0.01, float(data.get("src_out") or duration)), duration)
        gain_value = data.get("gain")
        gain = min(4.0, max(0.0, float(1.0 if gain_value is None else gain_value)))
        fade_in = max(0.0, float(data.get("fade_in") or 0))
        fade_out = max(0.0, float(data.get("fade_out") or 0))
    except (TypeError, ValueError):
        return json_error("片段参数不合法")
    try:
        envelope = envelope_json(data.get("envelope"))
    except ValueError as error:
        return json_error(str(error))
    name = str(data.get("name") or Path(asset["filename"]).stem)[:120]
    execute(
        "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
        "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            clip_id, track["id"], asset["id"], name, start,
            src_in, src_out, gain, fade_in, fade_out, envelope,
        ),
    )
    row = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    return jsonify(serialize_clip(row)), 201


@app.patch("/api/clips/<clip_id>")
def api_patch_clip(clip_id: str):
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}
    for field in ("start", "src_in", "src_out", "gain", "fade_in", "fade_out"):
        if field in data:
            try:
                updates[field] = float(data[field])
            except (TypeError, ValueError):
                return json_error(f"字段 {field} 不是数字")
    if "name" in data:
        updates["name"] = str(data["name"])[:120]
    if "envelope" in data:
        try:
            updates["envelope"] = envelope_json(data["envelope"])
        except ValueError as error:
            return json_error(str(error))
    if "track_id" in data:
        track = query_one("SELECT id FROM tracks WHERE id = ?", (str(data["track_id"]),))
        if track is None:
            return json_error("目标轨道不存在", 404)
        updates["track_id"] = track["id"]

    merged = dict(clip)
    merged.update(updates)
    asset = query_one("SELECT duration FROM assets WHERE id = ?", (merged["asset_id"],))
    if merged["start"] < 0:
        return json_error("起点不能为负")
    if merged["src_in"] < 0 or merged["src_out"] - merged["src_in"] < 0.05:
        return json_error("入点/出点不合法")
    if asset is not None and merged["src_out"] > float(asset["duration"]) + 0.05:
        return json_error("出点超出素材时长")
    if not 0 <= merged["gain"] <= 4:
        return json_error("增益需在 0 到 4 之间")
    if merged["fade_in"] < 0 or merged["fade_out"] < 0:
        return json_error("淡入淡出不能为负")

    if updates:
        assignments = ", ".join(f"{field} = ?" for field in updates)
        execute(
            f"UPDATE clips SET {assignments} WHERE id = ?",
            (*updates.values(), clip_id),
        )
    row = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    return jsonify(serialize_clip(row))


@app.get("/api/engines")
def api_engines():
    return jsonify({
        "ffmpeg": check_ffmpeg(),
        "demucs": check_demucs(),
        "rubberband": {"available": has_filter("rubberband")},
        "uvr": check_uvr(),
    })


@app.post("/api/separate")
def api_separate():
    data = request.get_json(silent=True) or {}
    clip = query_one("SELECT * FROM clips WHERE id = ?", (str(data.get("clip_id") or ""),))
    if clip is None:
        return json_error("片段不存在", 404)
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        return json_error("片段引用的素材不存在", 404)

    engine = "uvr" if str(data.get("engine") or "").lower() == "uvr" else "demucs"
    default_model = UVR_MODELS[0]["id"] if engine == "uvr" and UVR_MODELS else "htdemucs"
    model = str(data.get("model") or default_model)
    allowed_models = {
        spec["id"] for spec in (UVR_MODELS if engine == "uvr" else DEMUCS_MODELS)
    }
    if model not in allowed_models:
        return json_error("不支持的分离模型")
    device = "cuda" if str(data.get("device") or "").lower() == "cuda" else "cpu"
    mode = "remix" if str(data.get("mode") or "").lower() == "remix" else "tracks"

    if not SEPARATE_LOCK.acquire(blocking=False):
        return json_error("已有分离任务在运行，请稍候", 409)

    if engine == "uvr":
        status = check_uvr()
        if not status.get("available"):
            SEPARATE_LOCK.release()
            return json_error("UVR 不可用：" + str(status.get("error") or "环境未就绪"), 400)
    else:
        status = check_demucs()
        if not status.get("available"):
            SEPARATE_LOCK.release()
            return json_error("Demucs 不可用：" + str(status.get("error") or "环境未就绪"), 400)
        if device == "cuda" and not status.get("cuda"):
            device = "cpu"

    task_id = uuid.uuid4().hex
    with TASK_LOCK:
        TASKS[task_id] = {
            "id": task_id,
            "status": "queued",
            "progress": 0.0,
            "message": "排队中…",
            "log": "",
            "result": None,
        }

    try:
        if engine == "uvr":
            thread = threading.Thread(
                target=_uvr_worker,
                args=(task_id, clip, asset, model, mode, bool(data.get("place", True))),
                daemon=True,
            )
        else:
            thread = threading.Thread(
                target=_separation_worker,
                args=(task_id, clip, asset, model, device, bool(data.get("place", True)), mode),
                daemon=True,
            )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        SEPARATE_LOCK.release()
        return json_error(f"无法启动分离任务：{exc}", 500)

    return jsonify({"task_id": task_id}), 202


@app.get("/api/tasks/<task_id>")
def api_task(task_id: str):
    task = TASKS.get(task_id)
    if task is None:
        return json_error("任务不存在", 404)
    return jsonify({
        key: task.get(key)
        for key in ("id", "status", "progress", "message", "log", "result")
    })


@app.patch("/api/remixes/<remix_id>")
def api_update_remix(remix_id: str):
    remix = query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
    if remix is None:
        return json_error("再平衡记录不存在", 404)
    clip = query_one("SELECT * FROM clips WHERE id = ?", (remix["clip_id"],))
    if clip is None:
        return json_error("片段不存在", 404)
    current_asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if current_asset is None:
        return json_error("混音素材不存在", 404)

    data = request.get_json(silent=True) or {}
    incoming = data.get("gains") or {}
    stems = json.loads(remix["stems"])
    gains = {}
    for stem in stems:
        try:
            value = float(incoming.get(stem["stem"], 1.0))
        except (TypeError, ValueError):
            value = 1.0
        gains[stem["stem"]] = max(0.0, min(2.0, value))

    output_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{output_id}.wav"
    try:
        args = remix_args(stems, gains, output)
    except ValueError as exc:
        return json_error(str(exc))

    started = time.perf_counter()
    result = subprocess.run(args, capture_output=True, text=True)
    elapsed = time.perf_counter() - started
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        return json_error("再平衡渲染失败：" + (tail[-1] if tail else "未知错误"), 500)

    base = safe_file_stem(current_asset["filename"])
    if base.endswith("_再平衡"):
        base = base[:-len("_再平衡")]
    mix_asset = add_asset(
        output,
        f"{base}_再平衡.wav",
        current_asset["project_id"],
        asset_id=output_id,
    )
    execute(
        "UPDATE remixes SET gains = ?, mix_asset_id = ? WHERE id = ?",
        (json.dumps(gains), mix_asset["id"], remix_id),
    )
    execute("UPDATE clips SET asset_id = ? WHERE id = ?", (mix_asset["id"], clip["id"]))
    delete_asset_if_unused(current_asset["id"])
    row = query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
    return jsonify({
        "remix": serialize_remix(row),
        "asset": mix_asset,
        "command": format_command(args),
        "elapsed": round(elapsed, 2),
    })


@app.get("/api/operations")
def api_operations():
    return jsonify([
        {"id": key, **definition}
        for key, definition in OPERATIONS.items()
    ])


# ---------------------------------------------------------------------------
# 效果链收藏（跨项目共享，不参与项目撤销历史）
# ---------------------------------------------------------------------------

FAVORITES_KEY = "fx_favorites"


def load_favorites() -> list[dict]:
    row = query_one("SELECT value FROM app_state WHERE key = ?", (FAVORITES_KEY,))
    if row is None:
        return []
    try:
        data = json.loads(row["value"])
    except (TypeError, ValueError):
        return []
    return data if isinstance(data, list) else []


def save_favorites(items: list[dict]) -> None:
    execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)",
        (FAVORITES_KEY, json.dumps(items, ensure_ascii=False)),
    )


@app.get("/api/favorites")
def api_get_favorites():
    return jsonify(load_favorites())


@app.post("/api/favorites")
def api_create_favorite():
    data = request.get_json(silent=True) or {}
    steps = data.get("steps")
    if not isinstance(steps, list) or not steps:
        return json_error("效果链是空的")
    try:
        chain = build_chain(steps)
    except ValueError as exc:
        return json_error(str(exc))
    if not chain:
        return json_error("效果链没有可执行的处理（可能全部被旁通）")

    item = {
        "id": uuid.uuid4().hex,
        "name": str(data.get("name") or "").strip() or "未命名收藏",
        "steps": steps,
        "created_at": now_iso(),
    }
    items = load_favorites()
    items.insert(0, item)
    save_favorites(items)
    return jsonify(item), 201


@app.delete("/api/favorites/<favorite_id>")
def api_delete_favorite(favorite_id: str):
    items = load_favorites()
    remaining = [item for item in items if item.get("id") != favorite_id]
    if len(remaining) == len(items):
        return json_error("收藏不存在", 404)
    save_favorites(remaining)
    return jsonify({"ok": True})


def build_chain(steps: list) -> list[str]:
    """把效果机架的多步处理拼成一条 FFmpeg 滤镜链。"""
    chain: list[str] = []
    for step in steps:
        if not isinstance(step, dict) or step.get("bypass"):
            continue
        operation = str(step.get("operation") or "")
        if operation not in OPERATIONS:
            raise ValueError("未知的处理方式")
        values = resolve_params(operation, step.get("params") or {})
        chain.extend(effect_chain(operation, values))
    return chain


@app.post("/api/clips/<clip_id>/process/preview")
def api_process_preview(clip_id: str):
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        if isinstance(data.get("steps"), list):
            chain = build_chain(data["steps"])
        else:
            operation = str(data.get("operation") or "")
            values = resolve_params(operation, data.get("params") or {})
            chain = effect_chain(operation, values)
        args = process_args(clip, chain, EXPORT_DIR / "process_preview.wav")
    except ValueError as exc:
        return json_error(str(exc))
    return jsonify({"command": format_command(args)})


def process_clip_chain(clip: sqlite3.Row, chain: list[str], label: str) -> dict:
    """对单个片段执行效果链，生成新素材并把片段指向它。"""
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        raise LookupError("片段引用的素材不存在")

    new_asset_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{new_asset_id}.wav"
    args = process_args(clip, chain, output)

    started = time.perf_counter()
    result = subprocess.run(args, capture_output=True, text=True)
    elapsed = time.perf_counter() - started
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        raise RuntimeError("处理失败：" + (tail[-1] if tail else "未知错误"))

    try:
        meta = probe_audio(output)
    except Exception as exc:  # noqa: BLE001
        output.unlink(missing_ok=True)
        raise RuntimeError(f"处理结果无法读取：{exc}") from exc

    try:
        peaks = compute_peaks(output, meta["duration"])
    except Exception:  # noqa: BLE001
        peaks = []
    write_peak_cache(new_asset_id, peaks)

    safe_label = label.replace("/", "").replace("\\", "").replace(" ", "")
    display_name = f"{safe_file_stem(asset['filename'])}_{safe_label}.wav"
    execute(
        "INSERT INTO assets(id, project_id, filename, path, duration, sample_rate, "
        "channels, bitrate, codec, size, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            new_asset_id,
            asset["project_id"],
            display_name,
            str(output),
            meta["duration"],
            meta["sample_rate"],
            meta["channels"],
            meta["bitrate"],
            meta["codec"],
            meta["size"],
            now_iso(),
        ),
    )
    execute(
        "UPDATE clips SET asset_id = ?, src_in = 0, src_out = ? WHERE id = ?",
        (new_asset_id, meta["duration"], clip["id"]),
    )

    new_clip = query_one("SELECT * FROM clips WHERE id = ?", (clip["id"],))
    new_asset = query_one("SELECT * FROM assets WHERE id = ?", (new_asset_id,))
    return {
        "clip": serialize_clip(new_clip),
        "asset": serialize_asset(new_asset),
        "command": format_command(args),
        "elapsed": round(elapsed, 2),
    }


@app.post("/api/clips/<clip_id>/process")
def api_process_clip(clip_id: str):
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        if isinstance(data.get("steps"), list):
            if not data["steps"]:
                return json_error("效果链是空的")
            chain = build_chain(data["steps"])
            label = "效果链"
        else:
            operation = str(data.get("operation") or "")
            definition = OPERATIONS.get(operation)
            if definition is None:
                return json_error("未知的处理方式")
            values = resolve_params(operation, data.get("params") or {})
            chain = effect_chain(operation, values)
            label = definition["label"]
    except ValueError as exc:
        return json_error(str(exc))
    if not chain:
        return json_error("效果链没有可执行的处理（可能全部被旁通）")

    try:
        return jsonify(process_clip_chain(clip, chain, label))
    except LookupError as exc:
        return json_error(str(exc), 404)
    except RuntimeError as exc:
        return json_error(str(exc), 500)


def measure_lufs(clip: sqlite3.Row, asset: sqlite3.Row) -> float | None:
    """用 EBU R128 测量片段范围的综合响度（LUFS）。"""
    length = float(clip["src_out"]) - float(clip["src_in"])
    args = [
        FFMPEG, "-hide_banner", "-nostats",
        "-ss", f"{float(clip['src_in']):.6f}",
        "-t", f"{length:.6f}",
        "-i", asset["path"],
        "-map", "0:a",
        "-af", "ebur128=framelog=quiet",
        "-f", "null", "-",
    ]
    result = subprocess.run(args, capture_output=True, text=True)
    matches = re.findall(r"I:\s*(-?[\d.]+|-inf)\s*LUFS", result.stderr or "")
    for value in reversed(matches):
        if value not in {"-inf", "inf"}:
            try:
                return float(value)
            except ValueError:
                continue
    return None


@app.post("/api/clips/loudness-match")
def api_loudness_match():
    """把选中片段批量匹配到目标 LUFS。"""
    if not has_filter("ebur128"):
        return json_error("当前 FFmpeg 不支持响度测量", 501)
    data = request.get_json(silent=True) or {}
    clip_ids = data.get("clip_ids")
    if not isinstance(clip_ids, list) or not clip_ids:
        return json_error("请选择要匹配的片段")
    try:
        target = float(data.get("target_lufs"))
    except (TypeError, ValueError):
        return json_error("目标响度不合法")
    if not -30.0 <= target <= -5.0:
        return json_error("目标响度需在 -30 到 -5 LUFS 之间")

    results: list[dict] = []
    failures: list[dict] = []
    for raw_id in clip_ids:
        clip_id = str(raw_id)
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            failures.append({"clip_id": clip_id, "error": "片段不存在"})
            continue
        asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
        if asset is None:
            failures.append({"clip_id": clip_id, "error": "片段引用的素材不存在"})
            continue
        measured = measure_lufs(clip, asset)
        if measured is None:
            failures.append({"clip_id": clip_id, "error": "无法测量响度（可能是静音）"})
            continue
        gain = max(-24.0, min(24.0, round(target - measured, 2)))
        try:
            if abs(gain) < 0.05:
                item = {
                    "clip": serialize_clip(clip),
                    "asset": serialize_asset(asset),
                    "command": "",
                    "elapsed": 0,
                }
            else:
                item = process_clip_chain(clip, [f"volume={gain:.2f}dB"], "响度匹配")
            item["clip_id"] = clip_id
            item["measured_lufs"] = round(measured, 2)
            item["gain_db"] = gain
            results.append(item)
        except (LookupError, RuntimeError) as exc:
            failures.append({"clip_id": clip_id, "error": str(exc)})

    if not results:
        message = failures[0]["error"] if failures else "没有可匹配的片段"
        return json_error(message, 500)
    return jsonify({
        "target_lufs": target,
        "results": results,
        "failures": failures,
    })


def _fft(values: list[complex]) -> None:
    """原地基 2 迭代 FFT，避免引入 numpy 依赖。"""
    n = len(values)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j |= bit
        if i < j:
            values[i], values[j] = values[j], values[i]

    length = 2
    while length <= n:
        angle = -2.0 * math.pi / length
        wlen = complex(math.cos(angle), math.sin(angle))
        half = length // 2
        for start in range(0, n, length):
            w = 1 + 0j
            for k in range(start, start + half):
                u = values[k]
                v = values[k + half] * w
                values[k] = u + v
                values[k + half] = u - v
                w *= wlen
        length <<= 1


@app.get("/api/clips/<clip_id>/frequency")
def api_clip_frequency(clip_id: str):
    """分析片段平均频谱，返回对数频率曲线与主要峰值。"""
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        return json_error("片段引用的素材不存在", 404)

    length = float(clip["src_out"]) - float(clip["src_in"])
    if length <= 0:
        return json_error("片段长度为 0")
    analyzed = min(length, 10.0)
    rate = 48000
    args = [
        FFMPEG, "-v", "error",
        "-ss", f"{float(clip['src_in']):.6f}",
        "-t", f"{analyzed:.6f}",
        "-i", asset["path"],
        "-map", "0:a",
        "-ac", "1", "-ar", str(rate),
        "-f", "f32le", "-",
    ]
    result = subprocess.run(args, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        return json_error("频谱分析失败：无法解码音频", 500)

    samples = array("f")
    samples.frombytes(result.stdout[: (len(result.stdout) // 4) * 4])
    if sys.byteorder == "big":
        samples.byteswap()
    if len(samples) < 512:
        return json_error("片段太短，无法分析频谱")

    size = 4096
    while size > len(samples):
        size >>= 1
    hop = size // 2
    window = [
        0.5 - 0.5 * math.cos(2.0 * math.pi * index / (size - 1))
        for index in range(size)
    ]

    max_frames = 8
    available = (len(samples) - size) // hop + 1
    frame_count = max(1, min(max_frames, available))
    step = max(1, available // frame_count)
    power = [0.0] * (size // 2)

    for frame in range(frame_count):
        offset = frame * step * hop
        chunk = samples[offset: offset + size]
        if len(chunk) < size:
            break
        buffer = [
            complex(float(chunk[index]) * window[index], 0.0)
            for index in range(size)
        ]
        _fft(buffer)
        for bin_index in range(1, size // 2):
            magnitude = 2.0 * abs(buffer[bin_index]) / size
            power[bin_index] += magnitude * magnitude

    dbs = []
    for value in power:
        magnitude = math.sqrt(max(value / frame_count, 1e-18))
        dbs.append(20.0 * math.log10(max(magnitude, 1e-9)))

    bin_hz = rate / size
    nyquist = rate / 2
    fmax = min(20000.0, nyquist)
    points = []
    for index in range(256):
        freq = 20.0 * math.pow(fmax / 20.0, index / 255.0)
        bin_index = min(len(dbs) - 1, max(1, int(round(freq / bin_hz))))
        points.append({"f": round(freq, 1), "db": round(dbs[bin_index], 1)})

    max_db = max(dbs[1:])
    candidates = []
    for bin_index in range(2, len(dbs) - 1):
        freq = bin_index * bin_hz
        if freq < 30 or freq > fmax:
            continue
        db = dbs[bin_index]
        if db >= dbs[bin_index - 1] and db >= dbs[bin_index + 1] and db >= max_db - 55:
            candidates.append((db, freq))
    candidates.sort(reverse=True)

    peaks = []
    for db, freq in candidates:
        if all(abs(math.log2(freq / item["freq"])) > 0.16 for item in peaks):
            peaks.append({"freq": round(freq, 1), "db": round(db, 1)})
        if len(peaks) >= 5:
            break

    return jsonify({
        "clip_id": clip_id,
        "duration": round(length, 3),
        "analyzed_seconds": round(analyzed, 3),
        "floor_db": -120,
        "points": points,
        "peaks": peaks,
    })


@app.get("/api/assets/<asset_id>/samples")
def api_asset_samples(asset_id: str):
    """返回素材指定时间窗口的原始采样值，供采样级波形显示。"""
    asset = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return json_error("素材不存在", 404)
    rate = int(asset["sample_rate"] or 48000) or 48000
    duration = float(asset["duration"] or 0)
    try:
        start = float(request.args.get("start", 0))
        end = float(request.args.get("end", start + 0.1))
    except (TypeError, ValueError):
        return json_error("时间参数不合法")
    start = max(0.0, start)
    end = min(duration if duration > 0 else end, end)
    # 对齐到采样边界，保证每次窗口解码的第一帧就是返回的 start，
    # 连续滚动时采样曲线不会因为半采样偏移而左右抖动。
    start = round(start * rate) / rate
    end = round(end * rate) / rate
    if end <= start:
        return json_error("时间范围不合法")
    if end - start > 1.0:
        return json_error("采样窗口过大", 400)

    # 保留原始声道数再自行混音，避免 ffmpeg 的 -ac 1 立体声降混带来 +3dB 增益
    channels = max(1, int(asset["channels"] or 1))
    args = [
        FFMPEG, "-v", "error",
        "-ss", f"{start:.6f}",
        "-t", f"{end - start:.6f}",
        "-i", asset["path"],
        "-map", "0:a",
        "-ac", str(channels), "-ar", str(rate),
        "-f", "f32le", "-",
    ]
    result = subprocess.run(args, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        return json_error("采样读取失败", 500)
    raw = array("f")
    raw.frombytes(result.stdout[: (len(result.stdout) // 4) * 4])
    if sys.byteorder == "big":
        raw.byteswap()
    frame_count = len(raw) // channels
    values = [
        round(sum(raw[frame * channels + channel] for channel in range(channels)) / channels, 5)
        for frame in range(frame_count)
    ]
    return jsonify({
        "asset_id": asset_id,
        "rate": rate,
        "start": round(start, 6),
        "values": values,
    })


@app.post("/api/clips/<clip_id>/sample-edit")
def api_sample_edit(clip_id: str):
    """把片段某个采样点的值改为指定幅度（破坏性，生成新素材）。"""
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        return json_error("片段引用的素材不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        src_time = float(data.get("src_time"))
        value = float(data.get("value"))
    except (TypeError, ValueError):
        return json_error("采样参数不合法")
    rate = int(asset["sample_rate"] or 48000) or 48000
    channels = int(asset["channels"] or 1) or 1
    value = max(-1.0, min(1.0, value))

    raw_path = EXPORT_DIR / f"sample_{uuid.uuid4().hex}.f32"
    decode_args = [
        FFMPEG, "-v", "error", "-y",
        "-i", asset["path"],
        "-map", "0:a",
        "-ac", str(channels), "-ar", str(rate),
        "-f", "f32le", str(raw_path),
    ]
    decoded = subprocess.run(decode_args, capture_output=True, text=True)
    if decoded.returncode != 0 or not raw_path.exists():
        raw_path.unlink(missing_ok=True)
        return json_error("采样读取失败", 500)

    try:
        samples = array("f")
        samples.frombytes(raw_path.read_bytes())
        if sys.byteorder == "big":
            samples.byteswap()
        frame_count = len(samples) // channels
        if frame_count <= 0:
            return json_error("素材没有可编辑的采样", 400)
        index = max(0, min(frame_count - 1, int(round(src_time * rate))))
        for channel in range(channels):
            samples[index * channels + channel] = value
        with raw_path.open("wb") as handle:
            samples.tofile(handle)

        new_asset_id = uuid.uuid4().hex
        output = ASSET_DIR / f"{new_asset_id}.wav"
        encode_args = [
            FFMPEG, "-v", "error", "-y",
            "-f", "f32le", "-ar", str(rate), "-ac", str(channels),
            "-i", str(raw_path),
            "-c:a", "pcm_s16le", str(output),
        ]
        encoded = subprocess.run(encode_args, capture_output=True, text=True)
        if encoded.returncode != 0 or not output.exists():
            output.unlink(missing_ok=True)
            return json_error("采样写回失败", 500)

        try:
            meta = probe_audio(output)
        except Exception as exc:  # noqa: BLE001
            output.unlink(missing_ok=True)
            return json_error(f"采样结果无法读取：{exc}", 500)
        try:
            peaks = compute_peaks(output, meta["duration"])
        except Exception:  # noqa: BLE001
            peaks = []
        write_peak_cache(new_asset_id, peaks)
        display_name = f"{safe_file_stem(asset['filename'])}_样本编辑.wav"
        execute(
            "INSERT INTO assets(id, project_id, filename, path, duration, sample_rate, "
            "channels, bitrate, codec, size, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_asset_id,
                asset["project_id"],
                display_name,
                str(output),
                meta["duration"],
                meta["sample_rate"],
                meta["channels"],
                meta["bitrate"],
                meta["codec"],
                meta["size"],
                now_iso(),
            ),
        )
        execute(
            "UPDATE clips SET asset_id = ? WHERE id = ?",
            (new_asset_id, clip_id),
        )
    finally:
        raw_path.unlink(missing_ok=True)

    new_clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    new_asset = query_one("SELECT * FROM assets WHERE id = ?", (new_asset_id,))
    return jsonify({
        "clip": serialize_clip(new_clip),
        "asset": serialize_asset(new_asset),
        "src_time": src_time,
        "value": value,
        "sample_index": index,
    })


@app.get("/api/assets/<asset_id>/bpm")
def api_asset_bpm(asset_id: str):
    """多频带谱通量 + 自相关的速度估计，可指定片段分析范围。"""
    asset = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return json_error("素材不存在", 404)
    try:
        import numpy as np
    except ImportError:  # pragma: no cover
        return json_error("BPM 检测需要 numpy", 500)

    duration = float(asset["duration"] or 0)
    try:
        start = max(0.0, float(request.args.get("start", 0) or 0))
        end_arg = request.args.get("end", type=float)
    except (TypeError, ValueError):
        return json_error("时间范围不合法")
    end = min(duration, end_arg) if end_arg is not None else duration
    if duration > 0:
        start = min(start, max(0.0, duration - 0.5))
        end = max(start, end)
    if end - start < 2.0:
        return json_error("选中范围太短（至少 2 秒）", 400)
    limit = min(120.0, end - start)

    rate = 22050
    args = [
        FFMPEG, "-v", "error",
        "-ss", f"{start:.3f}",
        "-t", f"{limit:.3f}",
        "-i", asset["path"],
        "-map", "0:a",
        "-ac", "1", "-ar", str(rate),
        "-f", "f32le", "-",
    ]
    result = subprocess.run(args, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        return json_error("无法解码音频进行测速", 500)

    samples = np.frombuffer(
        result.stdout[: (len(result.stdout) // 4) * 4], dtype="<f4"
    ).astype(np.float32)
    if samples.size < rate:
        return json_error("音频太短，无法检测 BPM")

    frame = 2048
    hop = 256
    count = 1 + (samples.size - frame) // hop
    if count < 16:
        return json_error("音频太短，无法检测 BPM")
    frames = np.lib.stride_tricks.sliding_window_view(samples, frame)[::hop][:count]
    window = np.hanning(frame).astype(np.float32)
    spectrum = np.abs(np.fft.rfft(frames * window, axis=1))
    logspec = np.log1p(spectrum * 10.0)
    flux = np.maximum(np.diff(logspec, axis=0), 0.0)

    # 频带加权：突出鼓点与低频瞬态，压低持续人声和声带来的平滑能量
    freqs = np.fft.rfftfreq(frame, 1.0 / rate)
    weight = np.ones(freqs.shape, dtype=np.float32)
    weight[freqs < 40] = 0.2
    weight[(freqs >= 200) & (freqs <= 3000)] = 1.6
    weight[freqs > 8000] = 0.6
    envelope = (flux * weight).sum(axis=1).astype(np.float32)
    envelope -= envelope.mean()
    envelope = np.maximum(envelope, 0.0)
    envelope = np.convolve(envelope, np.array([0.2, 0.6, 0.2], dtype=np.float32), mode="same")

    threshold = float(envelope.mean()) * 0.3
    active = np.nonzero(envelope > threshold)[0]
    if active.size > 32:
        envelope = envelope[active[0]: active[-1] + 1]
    if envelope.size < 32:
        return json_error("音频太短，无法检测 BPM")

    fps = rate / hop
    envelope = envelope - envelope.mean()
    max_lag = int(math.ceil(fps * 60.0 / 40.0))
    size = 1
    while size < envelope.size * 2:
        size *= 2
    ac_spectrum = np.fft.rfft(envelope, n=size)
    autocorr = np.fft.irfft(ac_spectrum * np.conj(ac_spectrum), n=size)[: max_lag + 1]
    autocorr = autocorr / (float(autocorr[0]) + 1e-9)

    def ac_at(lag: float) -> float:
        index = int(round(lag))
        return float(autocorr[index]) if 0 <= index < autocorr.size else 0.0

    def comb(lag: float) -> float:
        return (
            ac_at(lag)
            + 0.6 * ac_at(lag * 2)
            + 0.3 * ac_at(lag * 4)
            + 0.25 * ac_at(lag / 2)
            + 0.15 * ac_at(lag / 3)
        )

    lags = np.arange(1, max_lag + 1, dtype=np.float64)
    bpms = 60.0 * fps / lags
    valid = (bpms >= 45.0) & (bpms <= 220.0)
    lags = lags[valid]
    bpms = bpms[valid]
    if lags.size == 0:
        return json_error("无法估计速度", 500)

    scores = np.array([
        comb(float(lag)) * math.exp(-0.5 * (math.log2(float(bpm) / 105.0) / 0.85) ** 2)
        for lag, bpm in zip(lags, bpms)
    ])
    best_index = int(np.argmax(scores))
    best_lag = float(lags[best_index])
    best_score = float(scores[best_index])
    best_bpm = 60.0 * fps / best_lag

    # 半速/倍速校正：优先落在 60-145 的常用音乐速度区间
    if best_bpm > 145.0 and best_lag * 2 <= max_lag:
        half_score = comb(best_lag * 2) * math.exp(
            -0.5 * (math.log2((best_bpm / 2.0) / 105.0) / 0.85) ** 2
        )
        if half_score >= 0.45 * best_score:
            best_lag *= 2.0
            best_score = half_score
            best_bpm /= 2.0
    elif best_bpm < 60.0 and best_lag / 2 >= 1:
        double_score = comb(best_lag / 2) * math.exp(
            -0.5 * (math.log2((best_bpm * 2.0) / 105.0) / 0.85) ** 2
        )
        if double_score >= 0.45 * best_score:
            best_lag /= 2.0
            best_score = double_score
            best_bpm *= 2.0

    previous = ac_at(best_lag - 1)
    current = ac_at(best_lag)
    following = ac_at(best_lag + 1)
    denominator = previous - 2.0 * current + following
    refined = best_lag
    if abs(denominator) > 1e-12:
        refined += max(-0.5, min(0.5, 0.5 * (previous - following) / denominator))
    detected = max(40.0, min(220.0, 60.0 * fps / refined))

    return jsonify({
        "bpm": round(detected, 1),
        "analyzed_seconds": round(samples.size / rate, 2),
        "confidence": round(best_score, 3),
        "start": round(start, 3),
    })


@app.get("/api/clips/<clip_id>/diagnose")
def api_diagnose_clip(clip_id: str):
    """扫描片段范围的削波、静音、直流偏移等常见问题。"""
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        return json_error("片段引用的素材不存在", 404)

    length = float(clip["src_out"]) - float(clip["src_in"])
    if length <= 0:
        return json_error("片段长度为 0")

    args = [
        FFMPEG, "-hide_banner", "-nostats",
        "-ss", f"{float(clip['src_in']):.6f}",
        "-t", f"{length:.6f}",
        "-i", asset["path"],
        "-af", "astats=metadata=1:reset=0,silencedetect=noise=-50dB:d=0.35",
        "-f", "null", "-",
    ]
    result = subprocess.run(args, capture_output=True, text=True)
    output = result.stderr or ""
    if result.returncode != 0:
        tail = output.strip().splitlines()
        return json_error("诊断失败：" + (tail[-1] if tail else "未知错误"), 500)

    def last_float(pattern: str) -> float | None:
        matches = re.findall(pattern, output)
        if not matches:
            return None
        value = matches[-1]
        if value in {"-inf", "inf", "nan"}:
            return None
        try:
            return float(value)
        except ValueError:
            return None

    peak_db = last_float(r"Peak level dB:\s*(-?[\d.]+|-inf)")
    rms_db = last_float(r"RMS level dB:\s*(-?[\d.]+|-inf)")
    dc_offset = last_float(r"DC offset:\s*(-?[\d.]+)")
    peak_count = int(last_float(r"Peak count:\s*(\d+)") or 0)
    # 只有峰值到达满幅（0 dBFS）时才按削波统计采样数
    clipping = peak_count if peak_db is not None and peak_db >= -0.05 else 0

    silences = []
    silence_start = None
    for match in re.finditer(r"silence_(start|end):\s*([\d.]+)", output):
        kind, value = match.group(1), float(match.group(2))
        if kind == "start":
            silence_start = value
        elif silence_start is not None:
            silences.append({
                "start": round(silence_start, 3),
                "end": round(value, 3),
                "duration": round(max(0.0, value - silence_start), 3),
            })
            silence_start = None
    if silence_start is not None:
        silences.append({
            "start": round(silence_start, 3),
            "end": round(length, 3),
            "duration": round(max(0.0, length - silence_start), 3),
        })
    silence_total = round(sum(item["duration"] for item in silences), 3)

    warnings = []
    if clipping > 0:
        warnings.append(f"检测到削波（{clipping} 个满幅采样点）")
    elif peak_db is not None and peak_db > -0.2:
        warnings.append("峰值接近 0 dBFS，注意削波风险")
    if silence_total >= 0.35:
        warnings.append(f"包含 {silence_total:.2f} 秒静音")
    if dc_offset is not None and abs(dc_offset) > 0.02:
        warnings.append("存在明显直流偏移")
    if not warnings:
        warnings.append("未发现明显问题")

    return jsonify({
        "clip_id": clip_id,
        "duration": round(length, 3),
        "peak_db": None if peak_db is None else round(peak_db, 2),
        "rms_db": None if rms_db is None else round(rms_db, 2),
        "dc_offset": None if dc_offset is None else round(dc_offset, 5),
        "clipping": clipping,
        "silences": silences[:20],
        "silence_total": silence_total,
        "warnings": warnings,
    })


@app.post("/api/clips/<clip_id>/spectral-repair")
def api_spectral_repair(clip_id: str):
    """在频谱视图中对选定时间 × 频率区域做窄带衰减修复。"""
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)
    if not has_filter("equalizer"):
        return json_error("当前 FFmpeg 不支持频谱修复", 501)

    data = request.get_json(silent=True) or {}
    try:
        start = float(data.get("start"))
        end = float(data.get("end"))
        low = float(data.get("low_hz"))
        high = float(data.get("high_hz"))
        gain = float(data.get("gain_db", -36))
    except (TypeError, ValueError):
        return json_error("参数不合法")

    length = float(clip["src_out"]) - float(clip["src_in"])
    start = max(0.0, min(length, start))
    end = max(start, min(length, end))
    if end - start < 0.01:
        return json_error("选择的时间范围太小")

    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    nyquist = (float(asset["sample_rate"]) if asset and asset["sample_rate"] else 48000.0) / 2
    low = max(20.0, min(nyquist * 0.98, low))
    high = max(low * 1.05, min(nyquist * 0.98, high))
    gain = max(-80.0, min(0.0, gain))

    center = math.sqrt(low * high)
    width = high - low
    chain = [
        f"equalizer=f={center:.1f}:width_type=h:width={width:.1f}:"
        f"g={gain:.1f}:enable='between(t,{start:.4f},{end:.4f})'"
    ]
    try:
        return jsonify(process_clip_chain(clip, chain, "频谱修复"))
    except LookupError as exc:
        return json_error(str(exc), 404)
    except RuntimeError as exc:
        return json_error(str(exc), 500)


def stretch_chain(factor: float) -> list[str]:
    """factor 为时长倍率（2 表示拉长到两倍），内部换算成 1/factor 的 atempo 串联。"""
    steps: list[str] = []
    remaining = 1.0 / factor
    while remaining > 2.0:
        steps.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5:
        steps.append("atempo=0.5")
        remaining /= 0.5
    if abs(remaining - 1.0) > 0.001:
        steps.append(f"atempo={remaining:.5f}")
    return steps


@app.post("/api/clips/stretch")
def api_stretch_clips():
    """按比例伸缩片段时长，使用 atempo 保持音高。"""
    data = request.get_json(silent=True) or {}
    clip_ids = data.get("clip_ids")
    if not isinstance(clip_ids, list) or not clip_ids:
        return json_error("请选择要伸缩的片段")
    try:
        factor = float(data.get("factor"))
    except (TypeError, ValueError):
        return json_error("伸缩比例不合法")
    if not 0.25 <= factor <= 4.0:
        return json_error("伸缩比例需在 25%–400% 之间")
    chain = stretch_chain(factor)
    if not chain:
        return json_error("伸缩比例没有变化")

    label = f"伸缩{round(factor * 100)}"
    results: list[dict] = []
    failures: list[dict] = []
    for raw_id in clip_ids:
        clip_id = str(raw_id)
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            failures.append({"clip_id": clip_id, "error": "片段不存在"})
            continue
        try:
            item = process_clip_chain(clip, chain, label)
            item["clip_id"] = clip_id
            results.append(item)
        except (LookupError, RuntimeError) as exc:
            failures.append({"clip_id": clip_id, "error": str(exc)})

    if not results:
        message = failures[0]["error"] if failures else "没有可伸缩的片段"
        return json_error(message, 500)
    return jsonify({"results": results, "failures": failures})


@app.post("/api/clips/process-batch")
def api_process_batch():
    data = request.get_json(silent=True) or {}
    clip_ids = data.get("clip_ids")
    if not isinstance(clip_ids, list) or not clip_ids:
        return json_error("请选择要处理的片段")
    steps = data.get("steps")
    if not isinstance(steps, list) or not steps:
        return json_error("效果链是空的")
    try:
        chain = build_chain(steps)
    except ValueError as exc:
        return json_error(str(exc))
    if not chain:
        return json_error("效果链没有可执行的处理（可能全部被旁通）")

    results: list[dict] = []
    failures: list[dict] = []
    for raw_id in clip_ids:
        clip_id = str(raw_id)
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            failures.append({"clip_id": clip_id, "error": "片段不存在"})
            continue
        try:
            item = process_clip_chain(clip, chain, "效果链")
            item["clip_id"] = clip_id
            results.append(item)
        except (LookupError, RuntimeError) as exc:
            failures.append({"clip_id": clip_id, "error": str(exc)})

    if not results:
        message = failures[0]["error"] if failures else "没有可处理的片段"
        return json_error(message, 500)
    return jsonify({"results": results, "failures": failures})


@app.delete("/api/clips/<clip_id>")
def api_delete_clip(clip_id: str):
    if query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return json_error("片段不存在", 404)
    execute("DELETE FROM clips WHERE id = ?", (clip_id,))
    return jsonify({"ok": True})


@app.post("/api/clips/<clip_id>/split")
def api_split_clip(clip_id: str):
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        at = round(float(data.get("at")), 3)
    except (TypeError, ValueError):
        return json_error("切割位置不合法")

    length = float(clip["src_out"]) - float(clip["src_in"])
    offset = at - float(clip["start"])
    if offset <= 0.02 or offset >= length - 0.02:
        return json_error("播放头不在片段内部")

    new_src_in = float(clip["src_in"]) + offset
    left_envelope, right_envelope = split_envelope(
        clip["envelope"] if "envelope" in clip.keys() else "[]", offset
    )
    execute(
        "UPDATE clips SET src_out = ?, fade_out = 0, envelope = ? WHERE id = ?",
        (new_src_in, left_envelope, clip_id),
    )

    right_id = uuid.uuid4().hex
    execute(
        "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
        "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
        (
            right_id,
            clip["track_id"],
            clip["asset_id"],
            clip["name"],
            at,
            new_src_in,
            clip["src_out"],
            clip["gain"],
            clip["fade_out"],
            right_envelope,
        ),
    )
    left = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    right = query_one("SELECT * FROM clips WHERE id = ?", (right_id,))
    return jsonify({"left": serialize_clip(left), "right": serialize_clip(right)})


@app.post("/api/clips/<clip_id>/glue")
def api_glue_clip(clip_id: str):
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)

    start = float(clip["start"])
    src_in = float(clip["src_in"])
    src_out = float(clip["src_out"])
    length = src_out - src_in

    best = None
    for row in query_all("SELECT * FROM clips WHERE track_id = ?", (clip["track_id"],)):
        if row["id"] == clip_id or row["asset_id"] != clip["asset_id"]:
            continue
        other_start = float(row["start"])
        other_in = float(row["src_in"])
        other_out = float(row["src_out"])
        other_length = other_out - other_in
        # 右边的片段与当前片段首尾相接
        if abs(other_in - src_out) <= 0.03 and abs(other_start - (start + length)) <= 0.03:
            best = row
            break
        # 左边的片段与当前片段首尾相接
        if abs(other_out - src_in) <= 0.03 and abs((other_start + other_length) - start) <= 0.03:
            best = row

    if best is None:
        return json_error("没有可粘合的首尾相接片段", 400)

    if float(best["start"]) < start:
        base, tail = best, clip
    else:
        base, tail = clip, best

    base_envelope = parse_envelope(base["envelope"] if "envelope" in base.keys() else "[]")
    tail_envelope = parse_envelope(tail["envelope"] if "envelope" in tail.keys() else "[]")
    if tail_envelope:
        shift = float(tail["start"]) - float(base["start"])
        base_envelope = base_envelope + [
            {"t": round(point["t"] + shift, 4), "gain": point["gain"]}
            for point in tail_envelope
        ]

    execute(
        "UPDATE clips SET src_out = ?, fade_in = ?, fade_out = ?, envelope = ? WHERE id = ?",
        (
            float(tail["src_out"]),
            float(base["fade_in"]),
            float(tail["fade_out"]),
            json.dumps(base_envelope),
            base["id"],
        ),
    )
    execute("DELETE FROM clips WHERE id = ?", (tail["id"],))
    merged = query_one("SELECT * FROM clips WHERE id = ?", (base["id"],))
    return jsonify({"clip": serialize_clip(merged)})


@app.patch("/api/tracks/<track_id>")
def api_patch_track(track_id: str):
    track = query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return json_error("轨道不存在", 404)

    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}
    if "name" in data:
        updates["name"] = str(data["name"])[:80]
    if "volume" in data:
        updates["volume"] = max(0.0, min(1.5, float(data["volume"])))
    if "muted" in data:
        updates["muted"] = 1 if data["muted"] else 0
    if "solo" in data:
        updates["solo"] = 1 if data["solo"] else 0
    if "eq" in data:
        updates["eq"] = json.dumps(parse_track_eq(json.dumps(data["eq"])))

    if updates:
        assignments = ", ".join(f"{field} = ?" for field in updates)
        execute(
            f"UPDATE tracks SET {assignments} WHERE id = ?",
            (*updates.values(), track_id),
        )
    row = query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    return jsonify({
        "id": row["id"],
        "name": row["name"],
        "volume": float(row["volume"]),
        "muted": bool(row["muted"]),
        "solo": bool(row["solo"]),
        "eq": parse_track_eq(row["eq"]),
    })


@app.post("/api/tracks")
def api_create_track():
    """在当前项目末尾新增一条空白轨道。"""
    project = active_project()
    data = request.get_json(silent=True) or {}
    rows = query_all("SELECT position FROM tracks WHERE project_id = ?", (project["id"],))
    position = max((int(row["position"]) for row in rows), default=-1) + 1
    name = str(data.get("name") or f"轨道 {len(rows) + 1}")[:80]
    track_id = uuid.uuid4().hex
    execute(
        "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo) "
        "VALUES(?, ?, ?, ?, 1.0, 0, 0)",
        (track_id, project["id"], name, position),
    )
    return jsonify({
        "track": {
            "id": track_id,
            "name": name,
            "position": position,
            "volume": 1.0,
            "muted": False,
            "solo": False,
        }
    }), 201


@app.post("/api/tracks/<track_id>/move")
def api_move_track(track_id: str):
    """把轨道上移或下移一位，交换排序位置。"""
    track = query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return json_error("轨道不存在", 404)
    data = request.get_json(silent=True) or {}
    direction = str(data.get("direction") or "")
    if direction not in {"up", "down"}:
        return json_error("方向参数不合法")

    tracks = query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position, rowid",
        (track["project_id"],),
    )
    index = next((i for i, item in enumerate(tracks) if item["id"] == track_id), -1)
    if index < 0:
        return json_error("轨道不存在", 404)
    target = index - 1 if direction == "up" else index + 1
    if target < 0 or target >= len(tracks):
        return json_error("已经到边界，无法继续移动", 400)

    first = tracks[index]
    second = tracks[target]
    execute("UPDATE tracks SET position = ? WHERE id = ?", (int(second["position"]), first["id"]))
    execute("UPDATE tracks SET position = ? WHERE id = ?", (int(first["position"]), second["id"]))
    return jsonify({"ok": True})


@app.delete("/api/tracks/<track_id>")
def api_delete_track(track_id: str):
    """删除轨道及其片段，素材保留在文件库中以便撤销或复用。"""
    track = query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return json_error("轨道不存在", 404)
    clips = query_all("SELECT * FROM clips WHERE track_id = ?", (track_id,))
    for clip in clips:
        execute("DELETE FROM remixes WHERE clip_id = ?", (clip["id"],))
    execute("DELETE FROM clips WHERE track_id = ?", (track_id,))
    execute("DELETE FROM tracks WHERE id = ?", (track_id,))
    return jsonify({"ok": True, "deleted_clips": len(clips)})


# ---------------------------------------------------------------------------
# 歌词轨：存储、导入解析、格式转换
# ---------------------------------------------------------------------------

LYRIC_FORMATS = {"lrc", "srt", "txt"}

# 平台歌词里的制作人员行（不是歌词正文）
_LYRIC_CREDIT_PATTERN = re.compile(
    r"^\s*(制作人|作词|作曲|编曲|词|曲|produce|executive\s+produce|sound\s+produce|"
    r"recording(?:\s*(?:&|and|\+)\s*mix)?|mix(?:\s*(?:&|and|\+)\s*mastering)?|mastering|"
    r"guitar|drum|piano|strings|arranger|composer|lyricist)"
    r"\s*[:：]",
    re.I,
)


def is_credit_lyric(text: str) -> bool:
    return bool(_LYRIC_CREDIT_PATTERN.match(text or ""))


def strip_lyric_markup(text: str) -> str:
    """去掉 SRT 常见的 <i>/<b> 与 {\an8} 等标记。"""
    cleaned = re.sub(r"<[^>]+>", "", text)
    cleaned = re.sub(r"\{\\[^}]*\}", "", cleaned)
    return cleaned.strip()


def parse_lyric_lines(raw) -> list[dict]:
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    lines = []
    for item in data[:2000]:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        value = item.get("time")
        time_value = None
        if value is not None:
            try:
                time_value = max(0.0, min(86400.0, float(value)))
            except (TypeError, ValueError):
                time_value = None
        lines.append({"time": time_value, "text": text[:500]})
    lines.sort(key=lambda entry: (entry["time"] is None, entry["time"] or 0.0))
    return lines


def load_lyrics(project_id: int) -> dict:
    row = query_one("SELECT * FROM lyrics WHERE project_id = ?", (project_id,))
    if row is None:
        project = query_one("SELECT name FROM projects WHERE id = ?", (project_id,))
        return {
            "project_id": project_id,
            "title": project["name"] if project else "",
            "artist": "",
            "album": "",
            "offset_ms": 0,
            "export_format": "lrc",
            "lines": [],
            "lanes": [],
        }
    lines = parse_lyric_lines(row["lines"])
    lanes = parse_lyric_lanes(row["lanes"] if "lanes" in row.keys() else "[]")
    if not lanes and lines:
        lanes = [default_lyric_lane(lines)]
    return {
        "project_id": project_id,
        "title": row["title"] or "",
        "artist": row["artist"] or "",
        "album": row["album"] or "",
        "offset_ms": int(row["offset_ms"] or 0),
        "export_format": row["export_format"] or "lrc",
        "lines": lanes[0]["lines"] if lanes else lines,
        "lanes": lanes,
    }


def save_lyrics(project_id: int, data: dict) -> dict:
    offset_ms = int(data.get("offset_ms") or 0)
    offset_ms = max(-60000, min(60000, offset_ms))
    export_format = str(data.get("export_format") or "lrc").lower()
    if export_format not in LYRIC_FORMATS:
        export_format = "lrc"
    raw_lanes = data.get("lanes")
    if raw_lanes is None:
        raw_lanes = data.get("lines") or []
        lanes = [default_lyric_lane(parse_lyric_lines(json.dumps(raw_lanes)))]
    else:
        lanes = parse_lyric_lanes(json.dumps(raw_lanes))
    primary = lanes[0]["lines"] if lanes else []
    execute(
        "INSERT OR REPLACE INTO lyrics(project_id, title, artist, album, offset_ms, "
        "export_format, lines, lanes, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            project_id,
            str(data.get("title") or "")[:200],
            str(data.get("artist") or "")[:200],
            str(data.get("album") or "")[:200],
            offset_ms,
            export_format,
            json.dumps(primary, ensure_ascii=False),
            json.dumps(lanes, ensure_ascii=False),
            now_iso(),
        ),
    )
    return load_lyrics(project_id)


LYRIC_LANE_KINDS = {"original", "translation", "transliteration", "custom"}
LYRIC_LANE_NAMES = {
    "original": "原文",
    "translation": "翻译",
    "transliteration": "音译",
    "custom": "歌词",
}


def default_lyric_lane(lines: list[dict]) -> dict:
    return {
        "id": uuid.uuid4().hex[:8],
        "name": "歌词",
        "kind": "original",
        "offset_ms": 0,
        "lines": lines,
    }


def parse_lyric_lanes(raw) -> list[dict]:
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    lanes: list[dict] = []
    for item in data[:8]:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "custom").lower()
        if kind not in LYRIC_LANE_KINDS:
            kind = "custom"
        try:
            lane_offset = int(item.get("offset_ms") or 0)
        except (TypeError, ValueError):
            lane_offset = 0
        lane_offset = max(-60000, min(60000, lane_offset))
        lanes.append(
            {
                "id": str(item.get("id") or uuid.uuid4().hex[:8])[:24],
                "name": str(item.get("name") or LYRIC_LANE_NAMES[kind])[:40],
                "kind": kind,
                "offset_ms": lane_offset,
                "lines": parse_lyric_lines(json.dumps(item.get("lines") or [])),
            }
        )
    return lanes


def split_lyric_lanes(lines: list[dict]) -> list[dict]:
    """把同一时间点的多行歌词拆成多条歌词轨（原文 / 翻译 / 音译）。"""
    if not lines:
        return []
    groups: list[tuple[float | None, list[dict]]] = []
    for item in lines:
        value = item.get("time")
        if value is None:
            if groups and groups[-1][0] is None:
                groups[-1][1].append(item)
            else:
                groups.append((None, [item]))
            continue
        if groups and groups[-1][0] is not None and abs(value - groups[-1][0]) <= 0.06:
            groups[-1][1].append(item)
        else:
            groups.append((value, [item]))
    widest = max((len(items) for _, items in groups), default=1)
    duplicates = sum(1 for _, items in groups if len(items) > 1)
    if widest < 2 or duplicates < max(3, len(groups) // 10):
        return [default_lyric_lane(lines)]
    names = ["原文", "翻译", "音译"]
    kinds = ["original", "translation", "transliteration"]
    lanes = []
    for index in range(widest):
        lanes.append(
            {
                "id": uuid.uuid4().hex[:8],
                "name": names[index] if index < len(names) else f"歌词轨 {index + 1}",
                "kind": kinds[index] if index < len(kinds) else "custom",
                "offset_ms": 0,
                "lines": [],
            }
        )
    for _, items in groups:
        for index, item in enumerate(items):
            lanes[min(index, len(lanes) - 1)]["lines"].append(item)
    return lanes


def decode_lyric_bytes(raw: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-16", "gb18030", "utf-8"):
        try:
            return raw.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="replace")


def parse_lyrics_text(text: str) -> dict:
    """解析 LRC / SRT / KRC / QRC / 纯文本，统一成时间 + 文本行。"""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    raw_lines = text.split("\n")
    meta = {"title": "", "artist": "", "album": "", "offset_ms": 0}
    for raw in raw_lines:
        match = re.match(r"^\s*\[(ti|ar|al|by|offset):([^\]]*)\]\s*$", raw, re.I)
        if not match:
            continue
        key = match.group(1).lower()
        value = match.group(2).strip()
        if key == "ti":
            meta["title"] = value
        elif key == "ar":
            meta["artist"] = value
        elif key == "al":
            meta["album"] = value
        elif key == "offset":
            try:
                meta["offset_ms"] = int(float(value))
            except ValueError:
                pass

    lines: list[dict] = []
    # 网易云等平台的 JSON 行歌词（.lrc/.krc 里混入的 {"t":..,"c":[{"tx":..}]}）
    json_lines: list[dict] = []
    for raw in raw_lines:
        stripped = raw.strip()
        if not (stripped.startswith("{") and stripped.endswith("}")):
            continue
        try:
            item = json.loads(stripped)
        except (TypeError, ValueError):
            continue
        if not isinstance(item, dict) or "t" not in item or "c" not in item:
            continue
        try:
            time_value = float(item["t"]) / 1000.0
        except (TypeError, ValueError):
            continue
        parts = []
        for segment in item.get("c") or []:
            if isinstance(segment, dict):
                parts.append(str(segment.get("tx") or ""))
        content = "".join(parts).strip()
        if content:
            json_lines.append({"time": time_value, "text": content})

    srt_mode = bool(re.search(r"\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->", text))
    word_mode = any(re.match(r"^\[\d+,\d+\]", raw.strip()) for raw in raw_lines)

    if srt_mode:
        for block in re.split(r"\n\s*\n", text.strip()):
            block_lines = [item for item in block.split("\n") if item.strip()]
            timing = next((item for item in block_lines if "-->" in item), None)
            if timing is None:
                continue
            match = re.search(
                r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->", timing
            )
            if not match:
                continue
            start = (
                int(match.group(1)) * 3600
                + int(match.group(2)) * 60
                + int(match.group(3))
                + int(match.group(4).ljust(3, "0")[:3]) / 1000.0
            )
            content = " ".join(
                item for item in block_lines
                if "-->" not in item and not item.strip().isdigit()
            ).strip()
            if content:
                lines.append({"time": start, "text": content})
    elif word_mode:
        for raw in raw_lines:
            match = re.match(r"^\[(\d+),(\d+)\](.*)$", raw.strip())
            if not match:
                continue
            content = match.group(3).strip()
            if not content or content.startswith("{"):
                continue
            if "<" in content:
                content = re.sub(r"<[^>]*>", "", content)
            else:
                content = re.sub(r"\(\d+,\d+\)", "", content)
            content = content.strip()
            if content:
                lines.append({"time": int(match.group(1)) / 1000.0, "text": content})
    elif re.search(r"\[\d{1,3}:\d{2}", text):
        for raw in raw_lines:
            matches = list(
                re.finditer(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]", raw)
            )
            if not matches:
                continue
            content = raw[matches[-1].end():].strip()
            if not content:
                continue
            for match in matches:
                fraction = (match.group(3) or "0").ljust(3, "0")[:3]
                seconds = (
                    int(match.group(1)) * 60
                    + int(match.group(2))
                    + int(fraction) / 1000.0
                )
                lines.append({"time": seconds, "text": content})
    else:
        for raw in raw_lines:
            content = raw.strip()
            if not content:
                continue
            if content.startswith("[") and content.endswith("]"):
                continue
            if content.startswith("{") and content.endswith("}"):
                continue
            lines.append({"time": None, "text": content})

    lines.extend(json_lines)

    cleaned: list[dict] = []
    for item in lines:
        content = strip_lyric_markup(str(item.get("text") or ""))
        if not content:
            continue
        if is_credit_lyric(content):
            continue
        # 跳过平台自动加在开头的“歌名 - 歌手”标题行
        base_title = (meta["title"] or "").split(" (")[0].strip()
        if (
            base_title
            and " - " in content
            and base_title in content
            and (item["time"] is None or item["time"] < 5)
        ):
            continue
        cleaned.append({"time": item["time"], "text": content})

    deduped: list[dict] = []
    seen: set[tuple] = set()
    for item in sorted(
        cleaned, key=lambda entry: (entry["time"] is None, entry["time"] or 0.0)
    ):
        key = (item["time"], item["text"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(item)
    return {"meta": meta, "lines": deduped}


def lyric_export_text(lyrics: dict, fmt: str) -> str:
    fmt = fmt.lower() if fmt else "lrc"
    if fmt not in LYRIC_FORMATS:
        fmt = "lrc"
    offset = max(-60000, min(60000, int(lyrics.get("offset_ms") or 0))) / 1000.0
    lanes = lyrics.get("lanes") or []
    prepared: list[dict] = []
    if lanes:
        for lane in lanes:
            lane_offset = max(-60000, min(60000, int(lane.get("offset_ms") or 0))) / 1000.0
            fallback = 0.0
            for item in lane.get("lines") or []:
                value = item.get("time")
                time_value = fallback if value is None else float(value)
                time_value = max(0.0, time_value + offset + lane_offset)
                prepared.append({"time": time_value, "text": str(item.get("text") or "")})
                fallback = time_value + 4.0
    else:
        fallback = 0.0
        for item in lyrics.get("lines") or []:
            value = item.get("time")
            time_value = fallback if value is None else float(value)
            time_value = max(0.0, time_value + offset)
            prepared.append({"time": time_value, "text": str(item.get("text") or "")})
            fallback = time_value + 4.0
    prepared.sort(key=lambda entry: entry["time"])

    if fmt == "txt":
        return "\n".join(item["text"] for item in prepared)

    if fmt == "srt":
        # 同一时间点的多轨歌词合并到一个字幕块里，保留双行/翻译
        cues: list[dict] = []
        for item in prepared:
            if cues and abs(cues[-1]["time"] - item["time"]) <= 0.05:
                cues[-1]["texts"].append(item["text"])
            else:
                cues.append({"time": item["time"], "texts": [item["text"]]})
        blocks = []
        for index, cue in enumerate(cues):
            end = cues[index + 1]["time"] if index + 1 < len(cues) else cue["time"] + 4.0
            blocks.append(
                f"{index + 1}\n{_srt_time(cue['time'])} --> {_srt_time(end)}\n"
                + "\n".join(cue["texts"])
            )
        return "\n\n".join(blocks)

    header = []
    if lyrics.get("title"):
        header.append(f"[ti:{lyrics['title']}]")
    if lyrics.get("artist"):
        header.append(f"[ar:{lyrics['artist']}]")
    if lyrics.get("album"):
        header.append(f"[al:{lyrics['album']}]")
    header.append("[by:Musicx]")
    header.append("[offset:0]")
    body = [
        f"[{int(item['time'] // 60):02d}:{item['time'] % 60:05.2f}]{item['text']}"
        for item in prepared
    ]
    return "\n".join(header + body)


def _srt_time(seconds: float) -> str:
    total = max(0.0, seconds)
    hours = int(total // 3600)
    minutes = int((total % 3600) // 60)
    secs = int(total % 60)
    millis = int(round((total - int(total)) * 1000))
    if millis >= 1000:
        secs += 1
        millis -= 1000
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def _lyrics_filename(lyrics: dict, fmt: str) -> str:
    base = re.sub(r'[\\/:*?"<>|]+', "_", lyrics.get("title") or "lyrics").strip() or "lyrics"
    return f"{base}.{fmt}"


@app.get("/api/lyrics")
def api_get_lyrics():
    project = active_project()
    return jsonify(load_lyrics(project["id"]))


@app.put("/api/lyrics")
def api_put_lyrics():
    project = active_project()
    data = request.get_json(silent=True) or {}
    return jsonify(save_lyrics(project["id"], data))


@app.post("/api/lyrics/import")
def api_import_lyrics():
    project = active_project()
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return json_error("请选择歌词文件")
    raw = upload.read()
    if len(raw) > 2 * 1024 * 1024:
        return json_error("歌词文件过大")
    parsed = parse_lyrics_text(decode_lyric_bytes(raw))
    extension = Path(upload.filename).suffix.lower().lstrip(".")
    export_format = extension if extension in LYRIC_FORMATS else "lrc"

    # 无内嵌标签时，从文件名「歌名 - 歌手」推断标题与歌手
    title = parsed["meta"]["title"]
    artist = parsed["meta"]["artist"]
    stem = Path(upload.filename).stem
    if not title or not artist:
        parts = [part.strip() for part in stem.split(" - ", 1)]
        if len(parts) == 2:
            if not title:
                title = parts[0]
            if not artist:
                artist = parts[1]
    lanes = split_lyric_lanes(parsed["lines"])
    saved = save_lyrics(project["id"], {
        "title": title or project["name"],
        "artist": artist,
        "album": parsed["meta"]["album"],
        "offset_ms": parsed["meta"]["offset_ms"],
        "export_format": export_format,
        "lanes": lanes,
    })
    saved["imported_lines"] = len(parsed["lines"])
    saved["imported_lanes"] = len(lanes)
    return jsonify(saved)


@app.post("/api/lyrics/export")
def api_export_lyrics():
    project = active_project()
    data = request.get_json(silent=True) or {}
    fmt = str(data.get("format") or "lrc").lower()
    if fmt not in LYRIC_FORMATS:
        return json_error("不支持的歌词格式")
    lyrics = load_lyrics(project["id"])
    has_lyrics = bool(lyrics["lines"]) or any(
        lane.get("lines") for lane in lyrics.get("lanes") or []
    )
    if not has_lyrics:
        return json_error("还没有歌词内容")
    return jsonify({
        "filename": _lyrics_filename(lyrics, fmt),
        "format": fmt,
        "content": lyric_export_text(lyrics, fmt),
    })


@app.post("/api/export")
def api_export():
    render = build_render()
    if render["clip_count"] == 0:
        return json_error("时间线为空，无法导出")

    name = f"mix_{datetime.now():%Y%m%d_%H%M%S}.wav"
    output = EXPORT_DIR / name
    render = build_render(output)

    project = active_project()
    lyrics = load_lyrics(project["id"])
    metadata = []
    title = lyrics["title"] or project["name"]
    if title:
        metadata.extend(["-metadata", f"title={title}"])
    if lyrics["artist"]:
        metadata.extend(["-metadata", f"artist={lyrics['artist']}"])
    if lyrics["album"]:
        metadata.extend(["-metadata", f"album={lyrics['album']}"])
    has_lyrics = bool(lyrics["lines"]) or any(
        lane.get("lines") for lane in lyrics.get("lanes") or []
    )
    lyric_text = lyric_export_text(lyrics, lyrics["export_format"]) if has_lyrics else ""
    if lyric_text:
        metadata.extend(["-metadata", f"comment={lyric_text}"])
    args = render["args"][:]
    if metadata:
        args[-1:-1] = metadata

    started = time.perf_counter()
    result = subprocess.run(args, capture_output=True, text=True)
    elapsed = time.perf_counter() - started
    if result.returncode != 0:
        tail = result.stderr.strip().splitlines()
        return json_error("渲染失败：" + (tail[-1] if tail else "未知错误"), 500)

    return jsonify({
        "file": name,
        "url": f"/api/exports/{name}",
        "elapsed": round(elapsed, 2),
        "duration": render["duration"],
        "command": render["command"],
        "lyrics_embedded": bool(lyric_text),
        "lyrics_format": lyrics["export_format"] if lyric_text else None,
    })


@app.get("/api/exports/<path:filename>")
def api_export_file(filename: str):
    return send_from_directory(EXPORT_DIR, filename, conditional=True)


@app.get("/api/health")
def api_health():
    ffmpeg = check_ffmpeg()
    return jsonify({
        "ok": True,
        "ffmpeg": FFMPEG,
        "ffprobe": FFPROBE,
        "ffmpeg_ready": ffmpeg["available"],
    })


init_db()


if __name__ == "__main__":
    status = check_ffmpeg()
    if not status["available"]:
        print(f"[Musicx] FFmpeg 不可用：{status['error']}", file=sys.stderr)
        print(f"[Musicx] 安装命令：{status['install']}", file=sys.stderr)
        print("[Musicx] 导入、波形、试听和导出都会失败，请先安装 FFmpeg。", file=sys.stderr)
    port = int(os.environ.get("MUSICX_PORT") or os.environ.get("PORT") or 5000)
    print(f"[Musicx] 服务已启动：http://127.0.0.1:{port}")
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
