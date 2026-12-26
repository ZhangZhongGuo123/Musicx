"""素材管理：登记、试听副本、序列化、删除。

数据库路径通过 getter 注入，保证测试里修改 app.DB_PATH 后这里也生效。
"""

from __future__ import annotations

import json
import subprocess
import sqlite3
import uuid
from pathlib import Path

from musicx.core import db
from musicx.audio.audio import parse_envelope
from musicx.audio.waveform_cache import (
    compute_peaks,
    probe_audio,
    start_wave_build,
    write_peak_cache,
)

ASSET_DIR = Path("data") / "assets"
SPEC_DIR = Path("data") / "spectra"
FFMPEG = "ffmpeg"
PEAKS_PER_SEC = 600

_db_path = None


def configure(asset_dir: Path, spec_dir: Path, ffmpeg: str, db_path_getter) -> None:
    global ASSET_DIR, SPEC_DIR, FFMPEG, _db_path
    ASSET_DIR = Path(asset_dir)
    SPEC_DIR = Path(spec_dir)
    FFMPEG = ffmpeg
    _db_path = db_path_getter


def query_one(sql: str, args: tuple = ()):
    return db.query_one(_db_path(), sql, args)


def execute(sql: str, args: tuple = ()) -> None:
    db.execute(_db_path(), sql, args)


def now_iso() -> str:
    return db.now_iso()


def safe_file_stem(filename: str) -> str:
    """生成安全的文件名主干，避免历史素材名里的斜杠截断。"""
    cleaned = str(filename).replace("/", "").replace("\\", "").strip()
    stem = Path(cleaned).stem.strip()
    return stem or "素材"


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
        "stem_role": row["stem_role"] if "stem_role" in row.keys() else "",
        "origin": row["origin"] if "origin" in row.keys() else "",
        "url": f"/api/assets/{row['id']}/file",
        "peaks_url": f"/api/assets/{row['id']}/peaks",
        "peaks_per_sec": PEAKS_PER_SEC,
    }


# 浏览器可直接播放的容器与编码；其余格式导入时转成 48kHz WAV 供试听
PLAYABLE_EXTS = {".wav", ".mp3", ".flac", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".weba", ".webm"}
PLAYABLE_CODECS = {
    "mp3", "aac", "flac", "vorbis", "opus",
    "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_u8",
}

# 带画面的容器：导入时只取音轨，把视频流丢掉，避免 data/ 被几百 MB 的画面撑大
VIDEO_EXTS = {
    ".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".wmv", ".flv",
    ".ts", ".m2ts", ".mts", ".mpg", ".mpeg", ".vob", ".ogv", ".3gp", ".rmvb", ".rm",
}
# 无损音轨抽成 WAV 保留原始精度，其余转 AAC
LOSSLESS_CODECS = {"flac", "alac", "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_u8", "truehd", "mlp"}


def is_video_name(filename: str) -> bool:
    return Path(str(filename or "")).suffix.lower() in VIDEO_EXTS


# 可能内嵌字幕轨的容器：所有带画面的容器，外加 Matroska 音频（.mka）
SUBTITLE_CONTAINER_EXTS = VIDEO_EXTS | {".mka"}


def has_embedded_subtitle_container(filename: str) -> bool:
    """扩展名是否属于可能内嵌字幕轨的容器（探测前先做廉价过滤）。"""
    return Path(str(filename or "")).suffix.lower() in SUBTITLE_CONTAINER_EXTS


def extract_audio_track(source: Path, asset_id: str) -> Path:
    """把视频容器里的第一条音轨抽成独立音频文件，返回新路径。

    - 不超过双声道的 AAC 音轨直接拷贝进 m4a，不重新编码；
    - 无损音轨（FLAC / PCM / ALAC）抽成 WAV，保住原始精度；
    - 其它编码（AC3 / DTS / Opus / 多声道 AAC…）转成 256k 立体声 AAC。

    多声道一律下混成双声道：时间线的增益、波形与采样编辑都按立体声处理，
    留着 5.1 只会让这几处逻辑各自去猜声道布局。
    """
    try:
        meta = probe_audio(source)
    except RuntimeError:
        raise RuntimeError("这个视频里没有可用的音轨") from None
    codec = (meta.get("codec") or "").lower()
    channels = int(meta.get("channels") or 0)

    if codec == "aac" and 0 < channels <= 2:
        target = ASSET_DIR / f"{asset_id}.m4a"
        command = [
            FFMPEG, "-v", "error", "-y", "-i", str(source),
            "-map", "0:a:0", "-vn", "-c:a", "copy", str(target),
        ]
    elif codec in LOSSLESS_CODECS and 0 < channels <= 2:
        target = ASSET_DIR / f"{asset_id}.wav"
        command = [
            FFMPEG, "-v", "error", "-y", "-i", str(source),
            "-map", "0:a:0", "-vn", "-c:a", "pcm_s24le", str(target),
        ]
    else:
        target = ASSET_DIR / f"{asset_id}.m4a"
        command = [
            FFMPEG, "-v", "error", "-y", "-i", str(source),
            "-map", "0:a:0", "-vn", "-ac", "2",
            "-c:a", "aac", "-b:a", "256k", str(target),
        ]

    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0 or not target.exists() or target.stat().st_size == 0:
        target.unlink(missing_ok=True)
        tail = (result.stderr or b"").decode("utf-8", "replace").strip().splitlines()
        reason = tail[-1] if tail else "FFmpeg 抽取音轨失败"
        raise RuntimeError(f"无法从视频中提取音轨：{reason}")
    # 取到音轨后就不再保留原始视频
    source.unlink(missing_ok=True)
    return target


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



def add_asset(
    path: Path,
    display_name: str,
    project_id: int,
    asset_id: str | None = None,
    stem_role: str = "",
    origin: str = "",
) -> dict:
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
        "channels, bitrate, codec, size, stem_role, origin, created_at) "
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
            stem_role,
            origin,
            now_iso(),
        ),
    )
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        raise RuntimeError("登记素材后无法读取素材记录")
    # 波形金字塔放到后台构建：首次请求不用再整首解码卡住 HTTP 线程
    start_wave_build(row)
    return serialize_asset(row)


def delete_spectra(asset_id: str) -> None:
    """清理素材对应的频谱缓存图片。"""
    for file in SPEC_DIR.glob(f"{asset_id}_*.png"):
        file.unlink(missing_ok=True)


def delete_asset_if_unused(asset_id: str | None) -> None:
    """摘除不再被片段或再平衡引用的中间混音素材。

    只删数据库行，**不删磁盘文件**：撤销 / 重做只恢复数据库，如果这里把文件
    物理删掉，撤销回来的片段就会指向一个不存在的文件（静默哑掉）。
    这些文件已经没有任何行引用，会被存储清理当作孤儿文件回收。
    """
    if not asset_id:
        return
    if query_one("SELECT id FROM clips WHERE asset_id = ? LIMIT 1", (asset_id,)):
        return
    if query_one("SELECT id FROM remixes WHERE mix_asset_id = ? LIMIT 1", (asset_id,)):
        return
    execute("DELETE FROM assets WHERE id = ?", (asset_id,))


def parse_rack(raw) -> list[dict]:
    """效果机架 JSON → 步骤数组；坏数据按空机架处理，不让接口崩。"""
    if not raw:
        return []
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    steps = []
    for item in data:
        if not isinstance(item, dict):
            continue
        operation = str(item.get("operation") or "")
        if not operation:
            continue
        params = item.get("params")
        steps.append({
            "operation": operation,
            "params": params if isinstance(params, dict) else {},
            "bypass": bool(item.get("bypass")),
        })
    return steps


def serialize_clip(row: sqlite3.Row) -> dict:
    length = max(0.0, float(row["src_out"]) - float(row["src_in"]))
    raw_envelope = row["envelope"] if "envelope" in row.keys() else "[]"
    raw_rack = row["rack"] if "rack" in row.keys() else ""
    rack_source = row["rack_source_id"] if "rack_source_id" in row.keys() else ""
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
        "rack": parse_rack(raw_rack),
        "rack_source_id": rack_source or "",
        "length": length,
        "end": float(row["start"]) + length,
    }
