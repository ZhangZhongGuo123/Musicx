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
import platform
import re
import shutil
import sqlite3
import struct
import subprocess
import sys
import threading
import time
import uuid
from array import array
from contextlib import closing
from datetime import datetime
from pathlib import Path

from flask import Flask, Response, abort, g, jsonify, redirect, request, send_file, send_from_directory
from werkzeug.exceptions import HTTPException

from musicx.audio import effects, processing, render, waveform_cache
from musicx.audio.audio import (
    AUDIO_SPEC,
    envelope_expression,
    envelope_json,
    parse_envelope,
    parse_track_eq,
    split_envelope,
)
from musicx.audio.effects import OPERATIONS
from musicx.audio.processing import (
    _batch_process_worker,
    _fft,
    apply_clip_rack,
    measure_lufs,
    process_args,
    process_clip_chain,
)
from musicx.audio.render import (
    EXPORT_BITRATES,
    EXPORT_FORMATS,
    EXPORT_SAMPLE_RATES,
    format_command,
)
from musicx.audio.waveform_cache import (
    WAVE_VERSION,
    asset_peak_gain,
    bucket_peaks,
    compute_peak_window,
    compute_peaks,
    delete_peak_cache,
    ensure_wave_cache,
    is_wave_cache_fresh,
    probe_audio,
    read_wave_meta,
    start_wave_build,
    wave_build_state,
    wave_paths,
    write_peak_cache,
)
from musicx.core import db, history, media
from musicx.core.history import (
    HISTORY_LIMIT,
    _history,
    capture_snapshot,
    push_history,
    restore_snapshot,
)
from musicx.core.media import (
    add_asset,
    delete_asset_if_unused,
    delete_spectra,
    safe_file_stem,
    serialize_asset,
    serialize_clip,
)
from musicx.core.tasks import (
    EXPORT_LOCK,
    FEATURE_LOCK,
    MODEL_LOCK,
    SEPARATE_LOCK,
    TASKS,
    TASK_LOCK,
    TaskCancelled,
    _append_task_log,
    _cancel_task_async,
    _finish_cancelled,
    _is_progress_noise,
    _iter_process_lines,
    _new_task,
    _set_task,
    _task_cancelled,
    _terminate_process,
)
from musicx.features import analysis, denoise, downloader, mastering, transcribe
from musicx.lyrics.lyrics import (
    LYRIC_FORMATS,
    decode_lyric_bytes,
    default_lyric_lane,
    detect_lyric_format,
    lyric_export_text,
    parse_lyric_lines,
    parse_lyric_lanes,
    parse_lyrics_text,
    split_lyric_lanes,
    _lyrics_filename,
)
from musicx.engines import base as engine_base
from musicx.engines import registry as engine_registry
from musicx.separation import models_registry, separation
from musicx.separation.separation import (
    DEMUCS_MODELS,
    PYMSS_MODELS,
    UVR_MODELS,
    VOCAL_SPLIT_MODELS,
    _cached_separation_result,
    _pymss_worker,
    _separation_worker,
    _uvr_worker,
    _vocal_split_worker,
    check_demucs,
    check_pymss,
    check_uvr,
    invalidate_model_catalog,
    load_separation,
    pymss_catalog,
    pymss_paths,
    remix_args,
    serialize_remix,
    uvr_catalog,
)
from musicx.tools import catalog as tools_catalog
from musicx.tools import gpu as tools_gpu
from musicx.tools import installers as tool_installers
from musicx.tools import runtime as tools_runtime
from musicx.tools import uvr6 as tools_uvr6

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


# effects.py 只生成滤镜字符串；可选能力（rubberband）由这里注入
def resolve_params(operation: str, params: dict) -> dict:
    return effects.resolve_params(operation, params)


def effect_chain(operation: str, values: dict) -> list[str]:
    return effects.effect_chain(operation, values, has_filter)


def build_chain(steps: list) -> list[str]:
    return effects.build_chain(steps, has_filter)


def stretch_chain(factor: float) -> list[str]:
    return effects.stretch_chain(factor)

for folder in (ASSET_DIR, PEAK_DIR, SPEC_DIR, EXPORT_DIR):
    folder.mkdir(parents=True, exist_ok=True)

waveform_cache.configure(PEAK_DIR, FFMPEG, FFPROBE)
media.configure(ASSET_DIR, SPEC_DIR, FFMPEG, lambda: DB_PATH)
separation.configure(BASE_DIR, DATA_DIR, EXPORT_DIR, FFMPEG, lambda: DB_PATH)
processing.configure(ASSET_DIR, FFMPEG, lambda: DB_PATH)
history.configure(lambda: DB_PATH)

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 500 * 1024 * 1024
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0


@app.after_request
def disable_frontend_cache(response):
    """前端资源每次重新校验，避免改完代码后浏览器还在用旧版。"""
    if request.path in ("/", "/setup", "/tools") or request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, max-age=0"
        response.headers.pop("Expires", None)
    return response


@app.errorhandler(Exception)
def handle_unexpected_error(exc):
    """统一把未捕获异常转成 JSON，前端不至于只看到 HTML 500 页面。"""
    if isinstance(exc, HTTPException):
        if request.path.startswith("/api/"):
            return jsonify({"error": exc.description or exc.name}), exc.code or 500
        return exc
    app.logger.exception("未处理的异常：%s %s", request.method, request.path)
    return jsonify({"error": f"{type(exc).__name__}: {exc}"[:300]}), 500



# ---------------------------------------------------------------------------
# 数据库（连接与查询助手见 db.py，这里保留与 DB_PATH 绑定的薄封装）
# ---------------------------------------------------------------------------

def now_iso() -> str:
    return db.now_iso()


def connect() -> sqlite3.Connection:
    return db.connect(DB_PATH)


def query_all(sql: str, args: tuple = ()) -> list[sqlite3.Row]:
    return db.query_all(DB_PATH, sql, args)


def query_one(sql: str, args: tuple = ()) -> sqlite3.Row | None:
    return db.query_one(DB_PATH, sql, args)


def execute(sql: str, args: tuple = ()) -> None:
    db.execute(DB_PATH, sql, args)


def init_db() -> None:
    db.init_schema(DB_PATH)
    with closing(connect()) as conn, conn:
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

    backfill_asset_roles()


def backfill_asset_roles() -> None:
    """给历史素材补齐分轨属性，便于前端识别人声 / 主唱 / 和声等。"""
    rows = query_all(
        "SELECT id, filename, stem_role FROM assets "
        "WHERE stem_role IS NULL OR stem_role = ''"
    )
    rules = (
        ("主唱", "lead"),
        ("和声", "backing"),
        ("再平衡", "mix"),
        ("人声", "vocals"),
        ("vocals", "vocals"),
        ("鼓", "drums"),
        ("drums", "drums"),
        ("贝斯", "bass"),
        ("bass", "bass"),
        ("其他", "other"),
        ("other", "other"),
    )
    for row in rows:
        text = str(row["filename"] or "").lower()
        role = ""
        for keyword, value in rules:
            if keyword in text:
                role = value
                break
        if not role:
            continue
        origin = (
            "vocal-split" if role in {"lead", "backing"}
            else ("remix" if role == "mix" else "separate")
        )
        execute(
            "UPDATE assets SET stem_role = ?, origin = ? WHERE id = ?",
            (role, origin, row["id"]),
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
    project = query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        raise RuntimeError("新建项目后无法读取项目记录")
    return project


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


# ---------------------------------------------------------------------------
# 序列化
# ---------------------------------------------------------------------------





# 实时播放（Web Audio）与离线渲染（FFmpeg）共用同一份参数定义。
# 前端通过 /api/project 的 spec 字段读取，避免默认值散落在多个文件里各自漂移。


# ---------------------------------------------------------------------------
# 存储清理：找出没有被数据库引用的残留文件
# ---------------------------------------------------------------------------

# 只清理这些目录里的孤儿文件；EXPORT_DIR 根目录下是用户导出，绝不自动删除
ORPHAN_SCAN_DIRS = {
    "assets": lambda: ASSET_DIR,
    "peaks": lambda: PEAK_DIR,
    "spectra": lambda: SPEC_DIR,
}


def _file_entry(path: Path, now: float) -> dict:
    stat = path.stat()
    return {
        "path": str(path),
        "name": path.name,
        "size": stat.st_size,
        "age_hours": round(max(0.0, now - stat.st_mtime) / 3600, 1),
    }


def _orphan_asset_files(refs: set[str], min_age_hours: float) -> list[dict]:
    now = time.time()
    files = []
    for path in ASSET_DIR.iterdir():
        if not path.is_file():
            continue
        entry = _file_entry(path, now)
        if entry["age_hours"] < min_age_hours:
            continue
        if str(path.resolve()).lower() in refs:
            continue
        files.append(entry)
    return files


def _orphan_cache_files(folder: Path, asset_ids: set[str], min_age_hours: float) -> list[dict]:
    now = time.time()
    files = []
    for path in folder.iterdir():
        if not path.is_file():
            continue
        asset_id = path.name.split(".")[0].split("_")[0]
        if asset_id in asset_ids:
            continue
        entry = _file_entry(path, now)
        if entry["age_hours"] < min_age_hours:
            continue
        files.append(entry)
    return files


def _orphan_derived_files(refs: set[str], min_age_hours: float) -> list[dict]:
    """只扫描分轨/人声拆分产物目录，导出目录根下的成品不动。"""
    now = time.time()
    files = []
    for sub in ("separate", "vocal_split"):
        root = EXPORT_DIR / sub
        if not root.is_dir():
            continue
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            entry = _file_entry(path, now)
            if entry["age_hours"] < min_age_hours:
                continue
            if str(path.resolve()).lower() in refs:
                continue
            files.append(entry)
    return files


def _referenced_paths() -> set[str]:
    refs: set[str] = set()
    for row in query_all("SELECT path, play_path FROM assets"):
        for value in (row["path"], row["play_path"]):
            if value:
                refs.add(str(Path(value).resolve()).lower())
    return refs


def _dir_usage(folder: Path) -> dict:
    total = 0
    count = 0
    if folder.is_dir():
        for path in folder.rglob("*"):
            if path.is_file():
                total += path.stat().st_size
                count += 1
    return {"bytes": total, "files": count}


def scan_storage(min_age_hours: float = 6.0, include_items: bool = True) -> dict:
    """扫描未引用的素材 / 缓存 / 分轨文件。"""
    refs = _referenced_paths()
    asset_ids = {row["id"] for row in query_all("SELECT id FROM assets")}
    categories = {
        "assets": _orphan_asset_files(refs, min_age_hours),
        "peaks": _orphan_cache_files(PEAK_DIR, asset_ids, min_age_hours),
        "spectra": _orphan_cache_files(SPEC_DIR, asset_ids, min_age_hours),
        "derived": _orphan_derived_files(refs, min_age_hours),
    }
    summary = {}
    for name, files in categories.items():
        summary[name] = {
            "count": len(files),
            "bytes": sum(item["size"] for item in files),
        }
        if include_items:
            summary[name]["items"] = sorted(files, key=lambda item: -item["size"])[:50]
    total_count = sum(item["count"] for item in summary.values())
    total_bytes = sum(item["bytes"] for item in summary.values())
    return {
        "min_age_hours": min_age_hours,
        "categories": summary,
        "total": {"count": total_count, "bytes": total_bytes},
        "usage": {
            "assets": _dir_usage(ASSET_DIR),
            "peaks": _dir_usage(PEAK_DIR),
            "spectra": _dir_usage(SPEC_DIR),
            "derived": _dir_usage(EXPORT_DIR),
        },
    }


def cleanup_storage(categories: list[str], min_age_hours: float = 6.0) -> dict:
    """按扫描结果删除孤儿文件，返回实际删除数量与释放字节。"""
    allowed = {*ORPHAN_SCAN_DIRS, "derived"}
    selected = [name for name in categories if name in allowed]
    refs = _referenced_paths()
    asset_ids = {row["id"] for row in query_all("SELECT id FROM assets")}
    files = {
        "assets": _orphan_asset_files(refs, min_age_hours),
        "peaks": _orphan_cache_files(PEAK_DIR, asset_ids, min_age_hours),
        "spectra": _orphan_cache_files(SPEC_DIR, asset_ids, min_age_hours),
        "derived": _orphan_derived_files(refs, min_age_hours),
    }
    removed = 0
    freed = 0
    failed: list[str] = []
    for name in selected:
        for item in files[name]:
            path = Path(item["path"])
            try:
                path.unlink()
            except OSError as exc:
                failed.append(f"{path.name}: {exc}"[:200])
                continue
            removed += 1
            freed += item["size"]
    # 分轨任务目录空了就一并删掉，避免留下大量空目录
    for sub in ("separate", "vocal_split"):
        root = EXPORT_DIR / sub
        if not root.is_dir():
            continue
        for folder in sorted(root.rglob("*"), key=lambda p: len(p.parts), reverse=True):
            if folder.is_dir() and not any(folder.iterdir()):
                folder.rmdir()
    return {"removed": removed, "bytes": freed, "failed": failed, "categories": selected}



# ---------------------------------------------------------------------------
# 撤销 / 重做（内存快照，重启后清空）
# ---------------------------------------------------------------------------

_rack_history_clip: str | None = None


@app.before_request
def prepare_history():
    if request.method not in {"POST", "PATCH", "PUT", "DELETE"}:
        return None
    path = request.path
    if path in {"/api/undo", "/api/redo"}:
        return None
    # 效果机架是"边调边自动应用"，每次旋钮都入栈会把撤销历史淹掉。
    # 这里给每个片段只记一次入口快照：撤销能回到"还没加效果"的那一刻，够用且不吵。
    if path.startswith("/api/clips/") and path.endswith("/rack"):
        clip_id = path.split("/")[3]
        global _rack_history_clip
        if clip_id == _rack_history_clip:
            return None
        _rack_history_clip = clip_id
        project = active_project()
        g.history_snapshot = (project["id"], capture_snapshot(project["id"]))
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
        or (path.startswith("/api/tracks/") and path.endswith("/duplicate"))
        or (path == "/api/assets" and request.method == "POST")
        or path == "/api/assets/from-url"
        or (path.startswith("/api/assets/") and request.method == "DELETE")
        or (path.startswith("/api/remixes/") and request.method == "PATCH")
        or path.endswith("/cleanup-tracks")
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
    global _rack_history_clip
    _rack_history_clip = None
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

def build_render(output_path: Path | None = None, options: dict | None = None) -> dict:
    """查询当前项目并生成渲染命令（拼装逻辑在 render.py）。"""
    project = active_project()
    tracks = query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position",
        (project["id"],),
    )
    if not tracks:
        return render.empty_render()
    placeholders = ",".join("?" for _ in tracks)
    clips = query_all(
        f"""SELECT c.*, a.path AS asset_path
            FROM clips c
            JOIN assets a ON a.id = c.asset_id
            WHERE c.track_id IN ({placeholders})
            ORDER BY c.start""",
        tuple(track["id"] for track in tracks),
    )
    return render.compose_render(
        project=project,
        tracks=tracks,
        clips=clips,
        target=output_path or (EXPORT_DIR / "preview.wav"),
        options=options,
        ffmpeg=FFMPEG,
        filter_available=has_filter,
    )




# ---------------------------------------------------------------------------
# 片段处理
# ---------------------------------------------------------------------------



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
            "parent_id": track["parent_id"] if "parent_id" in track.keys() else "",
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
        "spec": AUDIO_SPEC,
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
            [name, "-version"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15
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



def json_error(message: str, status: int = 400):
    return jsonify({"error": message}), status


SETUP_STATE_KEY = "setup_state"
SETUP_INSTALL_LOCK = threading.Lock()


def _tool_summary(tool_id: str, status: dict) -> dict:
    """把各引擎的检测结果压成工具页需要的轻量状态。"""
    if tool_id == "ffmpeg":
        return {
            "available": bool(status.get("available")),
            "version": status.get("version", ""),
            "path": shutil.which(FFMPEG) or FFMPEG,
            "error": status.get("error", ""),
        }
    if tool_id == "rubberband":
        return {
            "available": bool(status.get("available")),
            "version": "",
            "path": "FFmpeg filter",
            "error": "" if status.get("available") else "当前 FFmpeg 构建未包含 rubberband",
        }
    models = status.get("models") or []
    cuda = bool(status.get("cuda") or status.get("onnx_cuda"))
    gpu_name = status.get("gpu", "")
    if cuda and not gpu_name:
        gpu_name = tools_gpu.detect_gpu().get("name", "")
    return {
        "available": bool(status.get("available")),
        "version": status.get("version", ""),
        "device": status.get("device", ""),
        "cuda": cuda,
        "gpu": gpu_name,
        "runtime": status.get("runtime") or ("GPU" if cuda else "CPU"),
        "path": status.get("python", ""),
        "error": status.get("error", ""),
        "models_total": len(models),
        "models_cached": sum(1 for item in models if item.get("cached")),
    }


def tool_statuses(force: bool = False) -> dict:
    statuses = {
        "ffmpeg": check_ffmpeg(force=force),
        "rubberband": {"available": has_filter("rubberband")},
        "demucs": check_demucs(force=force),
        "uvr": check_uvr(force=force),
        "pymss": check_pymss(force=force),
    }
    for tool_id in ("deepfilter", "matchering", "whisper", "librosa", "ytdlp"):
        statuses[tool_id] = tools_runtime.check_tool(tool_id, force=force)
    return statuses


def load_setup_state() -> dict:
    state = {
        "done": False,
        "skipped": False,
        "profile": "",
        "engine": "",
        "model_root": models_registry.get_model_root(),
        "completed_at": "",
    }
    row = query_one(
        "SELECT value FROM app_state WHERE key = ?", (SETUP_STATE_KEY,)
    )
    if row is not None:
        try:
            saved = json.loads(row["value"])
            if isinstance(saved, dict):
                state.update(saved)
        except (TypeError, ValueError):
            pass
    state["model_root"] = models_registry.get_model_root() or state.get("model_root", "")
    return state


def save_setup_state(state: dict) -> None:
    execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)",
        (SETUP_STATE_KEY, json.dumps(state, ensure_ascii=False)),
    )


def setup_completed() -> bool:
    return bool(load_setup_state().get("done"))


def setup_environment() -> dict:
    disk = shutil.disk_usage(DATA_DIR)
    try:
        from importlib.metadata import version as package_version

        dependencies = {
            "flask": package_version("flask"),
            "numpy": package_version("numpy"),
        }
    except Exception:  # noqa: BLE001
        dependencies = {}
    return {
        "python": {
            "version": platform.python_version(),
            "executable": sys.executable,
            "ok": sys.version_info >= (3, 10),
        },
        "dependencies": dependencies,
        "paths": {
            "base": str(BASE_DIR),
            "data": str(DATA_DIR),
            "export": str(EXPORT_DIR),
        },
        "disk": {"free": disk.free, "total": disk.total},
    }


def _setup_python(venv: Path) -> Path:
    return venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _find_setup_python() -> Path:
    """优先用 Python 3.10-3.12 创建可选引擎环境，torch 轮子更完整。"""
    override = os.environ.get("MUSICX_SETUP_PYTHON")
    if override and Path(override).exists():
        return Path(override)
    launcher = shutil.which("py")
    if launcher:
        for version in ("3.12", "3.11", "3.10"):
            try:
                result = subprocess.run(
                    [launcher, f"-{version}", "-c", "import sys;print(sys.executable)"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=10,
                )
            except Exception:  # noqa: BLE001
                continue
            lines = result.stdout.strip().splitlines()
            path = lines[-1] if lines else ""
            if result.returncode == 0 and path and Path(path).exists():
                return Path(path)
    return Path(sys.executable)


def _setup_env() -> dict:
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    # 让 uv 把缓存放在项目所在盘，装第二个环境时用硬链接而不是复制
    env["UV_CACHE_DIR"] = str(tools_runtime.uv_cache_dir())
    env.setdefault("UV_LINK_MODE", "hardlink")
    return env


def _run_setup_command(task_id: str, args: list[str]) -> int:
    """运行安装命令，把输出实时写进任务日志，支持取消。"""
    process = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=_setup_env(),
    )
    _set_task(task_id, process=process)
    assert process.stdout is not None
    try:
        for line in _iter_process_lines(process.stdout):
            if _task_cancelled(task_id):
                _terminate_process(process)
                break
            _append_task_log(task_id, line)
        process.wait()
    finally:
        _set_task(task_id, process=None)
    return process.returncode


def _setup_stage(task_id: str, message: str, progress: float) -> None:
    _set_task(task_id, status="running", message=message, progress=progress)


def _install_demucs(task_id: str) -> None:
    venv = BASE_DIR / ".venv-demucs"
    python = _setup_python(venv)
    if not python.exists():
        _setup_stage(task_id, "正在创建 Demucs 运行环境…", 0.05)
        base_python = _find_setup_python()
        if base_python == Path(sys.executable) and sys.version_info >= (3, 13):
            _append_task_log(
                task_id,
                "提示：当前 Python 版本较高，torch 可能没有对应轮子；"
                "如安装失败，请安装 Python 3.11/3.12 后重试。",
            )
        if _run_setup_command(task_id, tools_runtime.venv_command(base_python, venv)) != 0:
            raise RuntimeError("创建 Demucs 虚拟环境失败")
        python = _setup_python(venv)
    if not python.exists():
        raise RuntimeError("找不到新建的 Python 解释器")

    _setup_stage(task_id, "正在准备 pip…", 0.15)
    if (bootstrap := tools_runtime.pip_bootstrap_command(python)) and _run_setup_command(task_id, bootstrap) != 0:
        raise RuntimeError("升级 pip 失败")

    gpu_info = tools_gpu.detect_gpu()
    accelerator = "CUDA" if gpu_info.get("cuda") else "CPU"
    _append_task_log(
        task_id,
        f"检测到显卡：{gpu_info.get('name') or '未识别'} · 安装 {accelerator} 版 PyTorch",
    )
    _setup_stage(task_id, f"正在安装 {accelerator} 版 PyTorch…", 0.25)
    plan = tool_installers.torch_install_plan(python, ["torch", "torchaudio"], gpu_info)
    if plan["action"] == "skip":
        _append_task_log(task_id, f"PyTorch 已是 {accelerator} 运行时，跳过重复安装")
    elif _run_setup_command(task_id, plan["args"]) != 0:
        raise RuntimeError(f"安装 {accelerator} 版 PyTorch 失败")

    _setup_stage(task_id, "正在安装 Demucs（首次下载较大，请稍候）…", 0.4)
    if _run_setup_command(task_id, tools_runtime.pip_install_command(python, ["demucs"])) != 0:
        raise RuntimeError("安装 Demucs 失败")

    _setup_stage(task_id, "正在检测 Demucs…", 0.95)
    models_registry.discover(deep=False, budget_seconds=4)
    status = check_demucs(force=True)
    if not status.get("available"):
        raise RuntimeError(status.get("error") or "Demucs 安装后仍不可用")
    _set_task(task_id, result={"component": "demucs", "status": status})


def _install_uvr(task_id: str) -> None:
    """UVR6 是整包应用，这里只做检测与引导，不再自建虚拟环境。

    之前每装一个引擎就要复制一份 PyTorch（.venv-uvr 约 5 GB），UVR6 自带
    torch / onnxruntime，直接驱动它的 UVR_CLI.exe 就够了。
    """
    _setup_stage(task_id, "正在检测 UVR6…", 0.1)
    status = check_uvr(force=True)
    if status.get("available"):
        _append_task_log(
            task_id,
            f"UVR6 {status.get('version') or ''} 已就绪 · 模型库 {status.get('models_dir')}"
            f"（来源：{status.get('models_source')}）",
        )
        _set_task(task_id, result={"component": "uvr", "status": status})
        return

    _append_task_log(
        task_id,
        "未找到 UVR6。请安装 Ultimate Vocal Remover 6（自带 cli 与 gui）到默认位置，"
        "或用环境变量 MUSICX_UVR6 指向 UVR_CLI.exe 所在目录，然后重新检测。",
    )
    # 已经装了但只是没找到/路径不对时，直接把 GUI 拉起来，让用户在里面装模型
    if tools_uvr6.root() is not None:
        tools_uvr6.open_gui()
        _append_task_log(task_id, "已尝试打开 UVR6 图形界面。")
    raise RuntimeError(
        "未检测到 UVR6：装好 Ultimate Vocal Remover 6 后点“重新检测”即可，"
        "Musicx 会复用它自带的 torch 与模型库"
    )


def _install_pymss(task_id: str) -> None:
    venv = BASE_DIR / ".venv-pymss"
    python = _setup_python(venv)
    if not python.exists():
        _setup_stage(task_id, "正在创建 PyMSS 运行环境…", 0.05)
        base_python = _find_setup_python()
        try:
            probe = subprocess.run(
                [str(base_python), "-c", "import sys;print('%d.%d' % sys.version_info[:2])"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
            )
            version = probe.stdout.strip().splitlines()[-1] if probe.stdout.strip() else ""
        except Exception:  # noqa: BLE001
            version = ""
        if version and tuple(int(part) for part in version.split(".")) < (3, 11):
            raise RuntimeError(
                f"PyMSS 需要 Python 3.11 及以上，当前基础解释器为 {version}；"
                "请安装 Python 3.11/3.12 后重试"
            )
        if _run_setup_command(task_id, tools_runtime.venv_command(base_python, venv)) != 0:
            raise RuntimeError("创建 PyMSS 虚拟环境失败")
        python = _setup_python(venv)
    if not python.exists():
        raise RuntimeError("找不到新建的 Python 解释器")

    _setup_stage(task_id, "正在准备 pip…", 0.15)
    if (bootstrap := tools_runtime.pip_bootstrap_command(python)) and _run_setup_command(task_id, bootstrap) != 0:
        raise RuntimeError("升级 pip 失败")

    gpu_info = tools_gpu.detect_gpu()
    accelerator = "CUDA" if gpu_info.get("cuda") else "CPU"
    _append_task_log(
        task_id,
        f"检测到显卡：{gpu_info.get('name') or '未识别'} · 安装 {accelerator} 版 PyTorch",
    )
    _setup_stage(task_id, f"正在安装 {accelerator} 版 PyTorch…", 0.25)
    plan = tool_installers.torch_install_plan(python, ["torch", "torchvision"], gpu_info)
    if plan["action"] == "skip":
        _append_task_log(task_id, f"PyTorch 已是 {accelerator} 运行时，跳过重复安装")
    elif _run_setup_command(task_id, plan["args"]) != 0:
        raise RuntimeError(f"安装 {accelerator} 版 PyTorch 失败")

    _setup_stage(task_id, "正在安装 PyMSS（首次下载较大）…", 0.45)
    if _run_setup_command(task_id, tools_runtime.pip_install_command(python, ["pymss"])) != 0:
        raise RuntimeError("安装 PyMSS 失败")

    _setup_stage(task_id, "正在检测 PyMSS…", 0.95)
    status = check_pymss(force=True)
    if not status.get("available"):
        raise RuntimeError(status.get("error") or "PyMSS 安装后仍不可用")
    _set_task(task_id, result={"component": "pymss", "status": status})


def _install_feature_tool(task_id: str, tool_id: str) -> None:
    """用独立虚拟环境安装 AI 工具（降噪 / 母带 / 识别 / 导入 / 分析）。"""
    base_python = _find_setup_python()
    if base_python == Path(sys.executable) and sys.version_info >= (3, 13):
        _append_task_log(
            task_id,
            "提示：当前基础 Python 版本较高，部分 AI 依赖可能没有对应轮子；"
            "如安装失败，请安装 Python 3.11/3.12 后重试。",
        )
    tool_installers.install_pip_tool(
        task_id,
        tool_id,
        base_python=base_python,
        run_command=_run_setup_command,
        stage=_setup_stage,
        log=_append_task_log,
    )
    _set_task(
        task_id,
        result={
            "component": tool_id,
            "status": tools_runtime.check_tool(tool_id, force=True),
        },
    )


def _refresh_windows_path() -> None:
    """winget 安装后刷新当前进程 PATH，避免必须重启应用。"""
    if os.name != "nt":
        return
    parts = os.environ.get("PATH", "").split(os.pathsep)
    try:
        import winreg

        locations = (
            (winreg.HKEY_CURRENT_USER, "Environment"),
            (
                winreg.HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            ),
        )
        for hive, subkey in locations:
            try:
                with winreg.OpenKey(hive, subkey) as key:
                    try:
                        value = str(winreg.QueryValueEx(key, "Path")[0])
                    except OSError:
                        value = ""
                    if value:
                        parts.extend(os.path.expandvars(value).split(os.pathsep))
            except OSError:
                continue
    except ImportError:
        pass

    local = os.environ.get("LOCALAPPDATA")
    if local:
        package_root = Path(local) / "Microsoft" / "WinGet" / "Packages"
        try:
            for ffmpeg in package_root.glob("Gyan.FFmpeg*/**/bin/ffmpeg.exe"):
                parts.append(str(ffmpeg.parent))
                break
        except OSError:
            pass

    seen: set[str] = set()
    merged: list[str] = []
    for part in parts:
        part = part.strip()
        if not part:
            continue
        key = part.lower()
        if key in seen:
            continue
        seen.add(key)
        merged.append(part)
    os.environ["PATH"] = os.pathsep.join(merged)


def _install_ffmpeg(task_id: str) -> None:
    winget = shutil.which("winget")
    if not winget:
        raise RuntimeError("未找到 winget，请手动安装 FFmpeg：winget install Gyan.FFmpeg")
    _setup_stage(task_id, "正在通过 winget 安装 FFmpeg…", 0.2)
    code = _run_setup_command(
        task_id,
        [
            winget,
            "install",
            "--id",
            "Gyan.FFmpeg",
            "-e",
            "--accept-source-agreements",
            "--accept-package-agreements",
        ],
    )
    if code != 0:
        raise RuntimeError("winget 安装 FFmpeg 失败")
    _setup_stage(task_id, "正在刷新环境并检测 FFmpeg…", 0.9)
    _refresh_windows_path()
    FFMPEG_CACHE["checked_at"] = 0.0
    FFMPEG_CACHE["status"] = None
    status = check_ffmpeg(force=True)
    if not status.get("available"):
        raise RuntimeError("FFmpeg 已安装但当前进程仍未找到，请重启 Musicx")
    _set_task(task_id, result={"component": "ffmpeg", "status": status})


def _setup_install_worker(task_id: str, component: str) -> None:
    try:
        _set_task(task_id, status="running", message="正在准备…", progress=0.02)
        if component == "demucs":
            _install_demucs(task_id)
        elif component == "uvr":
            _install_uvr(task_id)
        elif component == "pymss":
            _install_pymss(task_id)
        elif component == "ffmpeg":
            _install_ffmpeg(task_id)
        elif (tools_catalog.tool(component) or {}).get("pip"):
            _install_feature_tool(task_id, component)
        else:
            raise RuntimeError("不支持的安装组件")
        if _task_cancelled(task_id):
            _set_task(task_id, status="cancelled", message="已取消", process=None)
            return
        _set_task(task_id, status="done", message="安装完成", progress=1.0)
    except Exception as exc:  # noqa: BLE001
        if _task_cancelled(task_id):
            _set_task(task_id, status="cancelled", message="已取消", process=None)
        else:
            _set_task(task_id, status="error", message=str(exc)[:400], process=None)
    finally:
        SETUP_INSTALL_LOCK.release()


@app.get("/")
def index():
    if not setup_completed():
        return redirect("/setup")
    return send_from_directory(app.static_folder, "index.html")


@app.get("/setup")
def setup_page():
    return send_from_directory(app.static_folder, "setup.html")


@app.get("/tools")
def tools_page():
    """工具与模型下载页：首次配置和日常使用都可以进入。"""
    return send_from_directory(app.static_folder, "tools.html")


@app.get("/api/setup/state")
def api_setup_state():
    state = load_setup_state()
    return jsonify({**state, "done": setup_completed(), "environment": setup_environment()})


@app.post("/api/setup/complete")
def api_setup_complete():
    data = request.get_json(silent=True) or {}
    model_root = str(data.get("model_root") or "").strip()
    if model_root:
        try:
            models_registry.set_model_root(model_root)
        except OSError as exc:
            return json_error(f"模型目录不可用：{exc}")

    state = load_setup_state()
    state.update({
        "done": True,
        "skipped": bool(data.get("skipped")),
        "profile": str(data.get("profile") or state.get("profile") or ""),
        "engine": str(data.get("engine") or state.get("engine") or ""),
        "model_root": models_registry.get_model_root(),
        "completed_at": now_iso(),
    })
    save_setup_state(state)
    return jsonify(state)


@app.post("/api/setup/reset")
def api_setup_reset():
    execute("DELETE FROM app_state WHERE key = ?", (SETUP_STATE_KEY,))
    return jsonify({"ok": True})


@app.post("/api/setup/install")
def api_setup_install():
    data = request.get_json(silent=True) or {}
    component = str(data.get("component") or "").lower()
    if component not in {"demucs", "uvr", "pymss", "ffmpeg"}:
        return json_error("不支持的安装组件")
    if not SETUP_INSTALL_LOCK.acquire(blocking=False):
        return json_error("已有安装任务正在进行", 409)
    try:
        task_id = _new_task(f"准备安装 {component}")
        thread = threading.Thread(
            target=_setup_install_worker,
            args=(task_id, component),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        SETUP_INSTALL_LOCK.release()
        return json_error(f"无法启动安装任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@app.get("/api/tools")
def api_tools():
    """工具页数据：工具目录 + 每个工具的本机状态。"""
    force = request.args.get("force", "") in {"1", "true", "yes"}
    statuses = tool_statuses(force=force)
    items = []
    for spec in tools_catalog.catalog():
        item = dict(spec)
        item["status"] = _tool_summary(spec["id"], statuses.get(spec["id"], {}))
        items.append(item)
    return jsonify({
        "tools": items,
        "categories": tools_catalog.CATEGORIES,
        "model_root": models_registry.get_model_root(),
        "system": {"gpu": tools_gpu.detect_gpu()},
        "engines": [item.as_dict() for item in engine_registry.statuses(force=force)],
    })


@app.post("/api/tools/install")
def api_tools_install():
    """安装一个可选工具，安装过程通过 /api/tasks 流式返回。"""
    data = request.get_json(silent=True) or {}
    tool_id = str(data.get("id") or data.get("component") or "").lower()
    if tool_id not in tools_catalog.installable_ids():
        return json_error("不支持安装该工具")
    if not SETUP_INSTALL_LOCK.acquire(blocking=False):
        return json_error("已有安装任务正在进行", 409)
    try:
        task_id = _new_task(f"准备安装 {tool_id}")
        thread = threading.Thread(
            target=_setup_install_worker,
            args=(task_id, tool_id),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        SETUP_INSTALL_LOCK.release()
        return json_error(f"无法启动安装任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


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
        execute("UPDATE tracks SET parent_id = '' WHERE parent_id = ?", (track["id"],))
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

    # 视频容器先抽音轨：data/ 只留音频，播放和解码都不用等整段画面
    display_name = upload.filename
    if media.is_video_name(upload.filename):
        try:
            path = media.extract_audio_track(path, asset_id)
        except RuntimeError as exc:
            path.unlink(missing_ok=True)
            return json_error(str(exc))
        # 素材库里标明这是从视频里抽出来的音轨，扩展名换成实际产物
        display_name = f"{Path(upload.filename).stem}（视频音轨）{path.suffix}"

    try:
        asset = add_asset(path, display_name, active_project()["id"], asset_id=asset_id)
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


@app.get("/api/assets/<asset_id>/wave")
def api_asset_wave(asset_id: str):
    """波形金字塔的元数据：级别目录、采样率、整体增益。

    首次访问长素材时不在请求线程里整首解码（会把这个请求卡十几秒），
    而是丢到后台构建并返回 202，前端稍后重试即可。
    """
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    if not is_wave_cache_fresh(row):
        state = wave_build_state(asset_id)
        if state == "failed":
            return json_error("波形缓存生成失败", 500)
        start_wave_build(row)
        return jsonify({"asset_id": asset_id, "status": "building"}), 202
    meta = read_wave_meta(asset_id)
    if not meta:
        return json_error("波形缓存生成失败", 500)
    return jsonify({
        "asset_id": asset_id,
        "v": meta["v"],
        "rate": meta["rate"],
        "total": meta["total"],
        "duration": meta["duration"],
        "gain": meta["gain"],
        "base_bucket": meta["base_bucket"],
        "pcm": bool(meta.get("pcm")),
        "pcm_rate": meta.get("pcm_rate") or meta["rate"],
        "levels": meta["levels"],
    })


@app.get("/api/assets/<asset_id>/wave/level/<int:level>")
def api_asset_wave_level(asset_id: str, level: int):
    """按桶区间读取某一级的 min/max 数据（int16 交错，4 字节一桶）。"""
    row = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    meta = ensure_wave_cache(row)
    levels = (meta or {}).get("levels") or []
    if level < 0 or level >= len(levels):
        abort(404)
    info = levels[level]
    try:
        start = int(request.args.get("from", 0))
        count = int(request.args.get("count", 2048))
    except (TypeError, ValueError):
        return json_error("参数不合法")
    start = max(0, min(int(info["count"]), start))
    count = max(0, min(int(info["count"]) - start, min(count, 65536)))
    wave_path, _, _ = wave_paths(asset_id)
    try:
        with wave_path.open("rb") as handle:
            handle.seek(int(info["offset"]) + start * 4)
            data = handle.read(count * 4)
    except OSError:
        return json_error("波形缓存缺失", 500)
    response = Response(data, mimetype="application/octet-stream")
    response.headers["X-Bucket"] = str(info["bucket"])
    response.headers["X-From"] = str(start)
    response.headers["X-Count"] = str(len(data) // 4)
    # 素材文件变化会换 .wave 内容，但 URL 不变；用 mtime 做 ETag
    response.headers["ETag"] = f'W"{meta["mtime"]}-{info["bucket"]}-{start}-{count}"'
    response.headers["Cache-Control"] = "public, max-age=600"
    return response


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
            result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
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
    # 只摘数据库行：撤销要能把素材连同文件一起还原。
    # 没有行引用的文件会被存储清理（/api/storage）按孤儿回收，真正释放磁盘。
    execute("DELETE FROM assets WHERE id = ?", (asset_id,))
    return jsonify({"ok": True, "reclaim": "storage-cleanup"})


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
    gain_min, gain_max = AUDIO_SPEC["clip_gain_range"]
    if not gain_min <= merged["gain"] <= gain_max:
        return json_error(f"增益需在 {gain_min:g} 到 {gain_max:g} 之间")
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
    """分离引擎清单：旧字段保持不变，新增引擎层的统一视图。

    每个 check_* 都要起子进程探测（6-10 秒），串行跑一轮能拖到一分钟；
    这里四个互不依赖的检测并行做，打开分离面板不用干等。
    """
    from concurrent.futures import ThreadPoolExecutor

    force = request.args.get("force", "") in {"1", "true", "yes"}
    capability = str(request.args.get("capability") or engine_base.CAP_SEPARATE)
    with ThreadPoolExecutor(max_workers=4) as pool:
        ff_future = pool.submit(check_ffmpeg, force)
        demucs_future = pool.submit(check_demucs, force)
        uvr_future = pool.submit(check_uvr, force)
        pymss_future = pool.submit(check_pymss, force)
        ffmpeg_status = ff_future.result()
        demucs_status = demucs_future.result()
        uvr_status = uvr_future.result()
        pymss_status = pymss_future.result()

    # 引擎层状态走 registry 自己的缓存：check_uvr 已经顺带探测过 uvr6，
    # 这里再 force 重测一遍纯属浪费二十多秒
    providers = engine_registry.statuses(force=False)
    usable = [item for item in providers if item.available and capability in item.capabilities]
    return jsonify({
        "ffmpeg": ffmpeg_status,
        "demucs": demucs_status,
        "rubberband": {"available": has_filter("rubberband")},
        "uvr": uvr_status,
        "pymss": pymss_status,
        # 引擎层：装了什么、能干什么、缺什么
        "capability": capability,
        "capability_label": engine_base.CAPABILITIES.get(capability, capability),
        "providers": [item.as_dict() for item in providers],
        "usable": [item.id for item in usable],
        "active": usable[0].id if usable else "",
        "guidance": "" if usable else engine_registry.guidance(capability),
        "uvr_family": engine_registry.family_status("uvr", force=False),
    })


@app.get("/api/models")
def api_models():
    """本地模型索引概览：扫描目录、已索引文件数量、上次扫描时间。"""
    separation.ensure_model_index()
    return jsonify(models_registry.status())


@app.post("/api/models/scan")
def api_models_scan():
    separation.ensure_model_index(force=True)
    return jsonify(models_registry.status())


@app.post("/api/models/discover")
def api_models_discover():
    """搜索本机已安装的 Demucs / UVR 运行时与模型目录。

    默认只扫高信号位置（几秒内返回）；``deep=true`` 会继续扫描固定磁盘，
    适合在设置页手动触发。
    """
    data = request.get_json(silent=True) or {}
    try:
        budget = float(data["budget"]) if data.get("budget") is not None else None
    except (TypeError, ValueError):
        budget = None
    result = models_registry.discover(
        deep=bool(data.get("deep")),
        budget_seconds=budget,
    )
    separation.ensure_model_index(force=True)
    return jsonify({
        "ok": True,
        "discover": result,
        "status": models_registry.status(),
    })


@app.post("/api/models/roots")
def api_models_add_root():
    data = request.get_json(silent=True) or {}
    path = str(data.get("path") or "").strip()
    if not path:
        return json_error("请提供模型目录路径")
    try:
        item = models_registry.add_root(path, str(data.get("engine") or "any"))
    except ValueError as exc:
        return json_error(str(exc))
    separation.ensure_model_index(force=True)
    return jsonify({"ok": True, "root": item, "status": models_registry.status()})


@app.delete("/api/models/roots")
def api_models_remove_root():
    data = request.get_json(silent=True) or {}
    path = str(data.get("path") or "").strip()
    if not path:
        return json_error("请提供要移除的目录")
    if not models_registry.remove_root(path):
        return json_error("该目录不在手动登记列表中", 404)
    separation.ensure_model_index(force=True)
    return jsonify({"ok": True, "status": models_registry.status()})


def _demucs_catalog() -> list[dict]:
    status = check_demucs()
    items = []
    for model in status.get("models") or []:
        model_id = model.get("id", "")
        if model_id in {"htdemucs", "htdemucs_ft", "hdemucs_mmi"}:
            group = "推荐"
        elif model_id == "htdemucs_6s":
            group = "多轨"
        else:
            group = "更多模型"
        items.append({**model, "group": group, "arch": "Demucs"})
    return items


def _pymss_catalog_enriched(force: bool = False) -> list[dict]:
    """用内置常用模型的展示文案补全官方目录。"""
    labels = {spec["id"]: spec for spec in PYMSS_MODELS}
    items = []
    for item in pymss_catalog(force=force):
        row = dict(item)
        spec = labels.get(row["id"])
        if spec:
            row["label"] = spec["label"]
            row["desc"] = spec.get("desc", "")
            row["group"] = spec.get("group", row.get("group", "人声 / 伴奏"))
        else:
            row.setdefault("desc", row.get("arch", ""))
        row.setdefault("desc", "")
        items.append(row)
    return items


@app.get("/api/models/catalog")
def api_models_catalog():
    """按引擎返回完整模型目录，供工具页浏览与预下载。"""
    engine = str(request.args.get("engine") or "").lower()
    force = request.args.get("force", "") in {"1", "true", "yes"}
    if engine == "demucs":
        items = _demucs_catalog()
    elif engine == "uvr":
        items = uvr_catalog(force=force)
    elif engine == "pymss":
        items = _pymss_catalog_enriched(force=force)
    else:
        return json_error("engine 只能是 demucs / uvr / pymss")
    return jsonify({
        "engine": engine,
        "total": len(items),
        "cached": sum(1 for item in items if item.get("cached")),
        "models": items,
    })


def _model_download_command(engine: str, model: str) -> list[str]:
    if engine == "uvr":
        # UVR6 的权重由它自己的 Download Center 管（带 sha256 校验、模型卡），
        # 我们不重复实现下载器；这里是兜底分支。
        raise RuntimeError(
            "UVR6 的模型要在它自己的 Download Center 里安装：请打开 UVR6，装好后再回来选模型"
        )
    if engine == "pymss":
        python, models_dir = pymss_paths()
        if not python.exists():
            raise RuntimeError("PyMSS 运行环境未安装，请先在工具页安装 PyMSS")
        models_dir.mkdir(parents=True, exist_ok=True)
        cli = python.parent / ("pymss" + (".exe" if os.name == "nt" else ""))
        prefix = [str(cli)] if cli.exists() else [str(python), "-m", "pymss.cli"]
        # --model-dir 是 download 子命令的参数：写在子命令前面会被顶层 argparse
        # 当成未知参数，整个下载直接失败（pymss: error: invalid choice）。
        return prefix + ["download", "--model-dir", str(models_dir), model]
    raise RuntimeError("不支持的模型引擎")


def _model_download_worker(task_id: str, engine: str, model: str) -> None:
    try:
        _set_task(
            task_id,
            status="running",
            message=f"正在下载模型 {model}…",
            progress=0.02,
        )
        args = _model_download_command(engine, model)
        # 不能用 _run_setup_command：它只写日志不推进度，下载大模型时会一直停在 2%。
        # 这里自己读输出，把 tqdm 的百分比映射到任务进度，并支持取消。
        process = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=_setup_env(),
        )
        _set_task(task_id, process=process)
        assert process.stdout is not None
        file_label = model
        try:
            for line in _iter_process_lines(process.stdout):
                if _task_cancelled(task_id):
                    _terminate_process(process)
                    break
                match = re.search(r"(\d{1,3})%", line)
                if match:
                    pct = min(99, int(match.group(1)))
                    # tqdm 行形如 "UVR-DeNoise-Lite.pth: 23%|██▎ ..."
                    head = line.split(":", 1)[0].strip()
                    if head and len(head) < 80 and not head.endswith("%"):
                        file_label = head
                    _set_task(
                        task_id,
                        progress=min(0.97, 0.02 + pct / 100.0 * 0.95),
                        message=f"正在下载 {file_label} · {pct}%",
                    )
                    continue
                if _is_progress_noise(line):
                    continue
                # "downloaded xxx" 这类结果行留在日志里，失败时能看出来是哪个文件
                _append_task_log(task_id, line)
            process.wait()
        finally:
            _set_task(task_id, process=None)
        if _task_cancelled(task_id):
            _set_task(task_id, status="cancelled", message="已取消", process=None)
            return
        if process.returncode != 0:
            with TASK_LOCK:
                task = TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError(tail[-1] if tail else "模型下载失败（无输出）")
        invalidate_model_catalog(engine)
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="模型下载完成",
            process=None,
            result={"engine": engine, "model": model},
        )
    except Exception as exc:  # noqa: BLE001
        _set_task(task_id, status="error", message=str(exc)[:400], process=None)
    finally:
        MODEL_LOCK.release()


@app.post("/api/models/download")
def api_models_download():
    """在后台预下载一个模型，避免首次分离时长时间等待。"""
    data = request.get_json(silent=True) or {}
    engine = str(data.get("engine") or "").lower()
    model = str(data.get("model") or "").strip()
    if engine not in {"uvr", "pymss"}:
        return json_error("engine 只能是 uvr / pymss")
    if not model:
        return json_error("请提供模型 id")

    if engine == "uvr":
        known = {item["id"] for item in uvr_catalog()}
    else:
        known = {item["id"] for item in pymss_catalog()} | {item["id"] for item in PYMSS_MODELS}
    if model not in known:
        return json_error("模型不在当前引擎的目录中")

    if engine == "uvr":
        # UVR6 管着自己的模型库（安装时校验哈希、补模型卡），我们只负责把界面拉起来
        if separation.uvr_model_installed(model):
            return json_error("这个模型已经装好了，直接分离即可")
        opened = tools_uvr6.open_gui()
        message = "已打开 UVR6：请在它的 Download Center 里安装该模型，装完回到这里就能选到"
        if not opened:
            message = (
                "UVR6 的模型要在它自己的 Download Center 里安装；"
                "没找到 UVR6 的图形界面，请先安装或用 MUSICX_UVR6 指定安装目录"
            )
        return json_error(message, 409)

    if not MODEL_LOCK.acquire(blocking=False):
        return json_error("已有模型下载任务，请稍候", 409)
    try:
        task_id = _new_task(f"准备下载 {model}")
        thread = threading.Thread(
            target=_model_download_worker,
            args=(task_id, engine, model),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        MODEL_LOCK.release()
        return json_error(f"无法启动下载任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@app.get("/api/storage")
def api_storage():
    """磁盘占用与可清理的孤儿文件（只扫描，不删除）。"""
    hours = request.args.get("min_age_hours", type=float)
    hours = 6.0 if hours is None else max(0.0, min(720.0, hours))
    return jsonify(scan_storage(hours))


@app.post("/api/storage/cleanup")
def api_storage_cleanup():
    """删除未被数据库引用的素材缓存与分轨产物。"""
    data = request.get_json(silent=True) or {}
    categories = data.get("categories")
    if not isinstance(categories, list) or not categories:
        return json_error("请选择要清理的类型")
    try:
        hours = float(data.get("min_age_hours", 6))
    except (TypeError, ValueError):
        return json_error("时间阈值不合法")
    result = cleanup_storage(
        [str(item) for item in categories],
        max(0.0, min(720.0, hours)),
    )
    if result["removed"] == 0 and result["failed"]:
        return json_error(result["failed"][0], 500)
    return jsonify(result)



@app.post("/api/separate")
def api_separate():
    data = request.get_json(silent=True) or {}
    clip = query_one("SELECT * FROM clips WHERE id = ?", (str(data.get("clip_id") or ""),))
    if clip is None:
        return json_error("片段不存在", 404)
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        return json_error("片段引用的素材不存在", 404)

    engine = str(data.get("engine") or "").lower()
    if engine not in {"demucs", "uvr", "pymss"}:
        engine = "demucs"
    if engine == "uvr":
        default_model = UVR_MODELS[0]["id"] if UVR_MODELS else ""
        engine_models = UVR_MODELS
    elif engine == "pymss":
        default_model = PYMSS_MODELS[0]["id"] if PYMSS_MODELS else ""
        engine_models = PYMSS_MODELS
    else:
        default_model = "htdemucs"
        engine_models = DEMUCS_MODELS
    model = str(data.get("model") or default_model)
    allowed_models: set[str] = set()
    for spec in engine_models:
        model_id = spec.get("id")
        if isinstance(model_id, str):
            allowed_models.add(model_id)
    if model not in allowed_models and engine in {"uvr", "pymss"}:
        # 工具页允许下载官方目录里的全部模型，这里同步放行
        catalog = uvr_catalog() if engine == "uvr" else pymss_catalog()
        allowed_models.update(
            str(item.get("id")) for item in catalog if item.get("id")
        )
    if model not in allowed_models:
        return json_error("不支持的分离模型")
    device = "cuda" if str(data.get("device") or "").lower() == "cuda" else "cpu"
    mode = "remix" if str(data.get("mode") or "").lower() == "remix" else "tracks"

    # 已经有再平衡时，始终用原始素材做分离，避免把混音结果再分离一遍
    remix = query_one("SELECT * FROM remixes WHERE clip_id = ?", (clip["id"],))
    source_asset = asset
    if remix is not None and remix["source_asset_id"]:
        original = query_one("SELECT * FROM assets WHERE id = ?", (remix["source_asset_id"],))
        if original is not None:
            source_asset = original

    cached_stems = load_separation(source_asset["id"], engine, model)
    if cached_stems:
        try:
            result = _cached_separation_result(
                clip,
                source_asset,
                cached_stems,
                mode,
                bool(data.get("place", True)),
                engine,
                model,
            )
        except Exception:  # noqa: BLE001
            execute(
                "DELETE FROM separations WHERE source_asset_id = ? AND engine = ? AND model = ?",
                (source_asset["id"], engine, model),
            )
            cached_stems = None
        if cached_stems:
            task_id = uuid.uuid4().hex
            with TASK_LOCK:
                TASKS[task_id] = {
                    "id": task_id,
                    "status": "done",
                    "progress": 1.0,
                    "message": "已复用上次分离结果",
                    "log": "",
                    "result": result,
                }
            return jsonify({"task_id": task_id, "cached": True}), 202

    if not SEPARATE_LOCK.acquire(blocking=False):
        return json_error("已有分离任务在运行，请稍候", 409)

    if engine == "uvr":
        status = check_uvr()
        if not status.get("available"):
            SEPARATE_LOCK.release()
            return json_error("UVR 不可用：" + str(status.get("error") or "环境未就绪"), 400)
        # UVR6 里 torch 与 onnxruntime 同进程同显卡，一条 CUDA 状态即可
        gpu_ready = bool(status.get("cuda") or status.get("onnx_cuda"))
        if device == "cuda" and not gpu_ready:
            device = "cpu"
    elif engine == "pymss":
        status = check_pymss()
        if not status.get("available"):
            SEPARATE_LOCK.release()
            return json_error("PyMSS 不可用：" + str(status.get("error") or "环境未就绪"), 400)
        if device == "cuda" and not status.get("cuda"):
            device = "cpu"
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
                args=(
                    task_id,
                    clip,
                    source_asset,
                    model,
                    mode,
                    bool(data.get("place", True)),
                    device,
                ),
                daemon=True,
            )
        elif engine == "pymss":
            thread = threading.Thread(
                target=_pymss_worker,
                args=(
                    task_id,
                    clip,
                    source_asset,
                    model,
                    mode,
                    bool(data.get("place", True)),
                    device,
                ),
                daemon=True,
            )
        else:
            thread = threading.Thread(
                target=_separation_worker,
                args=(task_id, clip, source_asset, model, device, bool(data.get("place", True)), mode),
                daemon=True,
            )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        SEPARATE_LOCK.release()
        return json_error(f"无法启动分离任务：{exc}", 500)

    return jsonify({"task_id": task_id}), 202


@app.post("/api/clips/<clip_id>/vocal-split")
def api_vocal_split(clip_id: str):
    """把再平衡里的人声 stem 再拆成主唱 / 和声。"""
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)
    remix = query_one("SELECT * FROM remixes WHERE clip_id = ?", (clip_id,))
    remix_id: str | None = None
    if remix is not None:
        stems = json.loads(remix["stems"])
        if any(stem.get("stem") in {"lead", "backing"} for stem in stems):
            return json_error("已经拆分过主唱 / 和声", 400)
        vocals = next(
            (
                stem for stem in stems
                if stem.get("stem") == "vocals" or "人声" in str(stem.get("label") or "")
            ),
            None,
        )
        if vocals is None:
            return json_error("当前再平衡里没有可拆分的人声分轨", 400)
        vocals_asset = query_one(
            "SELECT * FROM assets WHERE id = ?", (str(vocals.get("asset_id") or ""),)
        )
        remix_id = remix["id"]
    else:
        # 分轨到轨道后，人声轨本身也可以直接再平衡成主唱 / 和声
        vocals_asset = query_one(
            "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
        )
        if vocals_asset is None:
            return json_error("片段素材不存在", 404)
        hint = " ".join(
            [
                str(vocals_asset["filename"] or ""),
                str(vocals_asset["stem_role"] if "stem_role" in vocals_asset.keys() else ""),
                str(clip["name"] or ""),
            ]
        ).lower()
        if "vocals" not in hint and "人声" not in hint and "vocal" not in hint:
            return json_error("这个片段不是人声轨，无法拆分主唱 / 和声", 400)
    if vocals_asset is None or not Path(vocals_asset["path"]).exists():
        return json_error("人声分轨素材不存在", 404)

    data = request.get_json(silent=True) or {}
    model = str(data.get("model") or VOCAL_SPLIT_MODELS[0]["id"])
    allowed_models = {
        model_id
        for spec in VOCAL_SPLIT_MODELS
        if isinstance((model_id := spec.get("id")), str)
    }
    if model not in allowed_models:
        return json_error("不支持的人声拆分模型")

    if remix_id is None:
        cached = load_separation(vocals_asset["id"], "vocal-split", model)
        if cached:
            try:
                result = _cached_separation_result(
                    clip, vocals_asset, cached, "remix", False, "vocal-split", model
                )
                task_id = uuid.uuid4().hex
                with TASK_LOCK:
                    TASKS[task_id] = {
                        "id": task_id,
                        "status": "done",
                        "progress": 1.0,
                        "message": "已复用上次人声拆分结果",
                        "log": "",
                        "result": result,
                    }
                return jsonify({"task_id": task_id, "cached": True}), 202
            except Exception:  # noqa: BLE001
                execute(
                    "DELETE FROM separations WHERE source_asset_id = ? "
                    "AND engine = 'vocal-split' AND model = ?",
                    (vocals_asset["id"], model),
                )

    status = check_uvr()
    if not status.get("available"):
        return json_error("UVR 不可用：" + str(status.get("error") or "环境未就绪"), 400)
    if not SEPARATE_LOCK.acquire(blocking=False):
        return json_error("已有分离任务在运行，请稍候", 409)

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
    gpu_ready = bool(status.get("cuda") or status.get("onnx_cuda"))
    try:
        thread = threading.Thread(
            target=_vocal_split_worker,
            args=(task_id, clip_id, remix_id, vocals_asset, model, "cuda" if gpu_ready else "cpu"),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        SEPARATE_LOCK.release()
        return json_error(f"无法启动人声拆分任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@app.get("/api/tasks/<task_id>")
def api_task(task_id: str):
    task = TASKS.get(task_id)
    if task is None:
        return json_error("任务不存在", 404)
    status = task.get("status")
    return jsonify({
        key: task.get(key)
        for key in ("id", "status", "progress", "message", "log", "result")
    } | {"cancellable": status in {"queued", "running", "cancelling"}})


@app.post("/api/tasks/<task_id>/cancel")
def api_cancel_task(task_id: str):
    task = TASKS.get(task_id)
    if task is None:
        return json_error("任务不存在", 404)
    _cancel_task_async(task_id)
    return jsonify({"ok": True, "status": "cancelling"})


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
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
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


@app.post("/api/clips/<clip_id>/rack")
def api_clip_rack(clip_id: str):
    """片段效果机架的自动应用：从原始素材重算，结果替换片段引用。

    前端参数一动就调这里（带防抖），所以接口必须幂等：同样的机架反复调用，
    结果一致，且每次都从原件出发，不会越叠越糊。
    """
    clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    steps = data.get("steps")
    if steps is None:
        steps = []
    if not isinstance(steps, list):
        return json_error("效果机架格式不正确")

    cleaned: list[dict] = []
    for item in steps:
        if not isinstance(item, dict):
            continue
        operation = str(item.get("operation") or "")
        if not operation:
            continue
        params = item.get("params")
        cleaned.append({
            "operation": operation,
            "params": params if isinstance(params, dict) else {},
            "bypass": bool(item.get("bypass")),
        })

    try:
        return jsonify(apply_clip_rack(clip, cleaned))
    except LookupError as exc:
        return json_error(str(exc), 404)
    except ValueError as exc:
        return json_error(str(exc))
    except RuntimeError as exc:
        return json_error(str(exc), 500)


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
    """返回素材指定时间窗口的原始采样值，供采样级波形显示。

    默认返回 JSON（历史行为）；format=i16 时返回 int16le 二进制，
    并优先从构建金字塔时落盘的 PCM 缓存里 seek 读取，不再启动 ffmpeg。
    """
    asset = query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return json_error("素材不存在", 404)
    rate = int(asset["sample_rate"] or 48000) or 48000
    duration = float(asset["duration"] or 0)
    fmt = (request.args.get("format") or "json").lower()
    binary = fmt == "i16"
    meta = read_wave_meta(asset_id)
    meta_fresh = False
    if isinstance(meta, dict) and meta.get("v") == WAVE_VERSION:
        try:
            stat = Path(asset["path"]).stat()
            meta_fresh = (
                meta.get("mtime") == int(stat.st_mtime)
                and meta.get("size") == stat.st_size
            )
        except OSError:
            meta_fresh = False
    cached_rate = 0
    if meta_fresh:
        try:
            cached_rate = int(meta.get("rate") or 0)
        except (TypeError, ValueError):
            cached_rate = 0
    if binary and cached_rate > 0:
        rate = cached_rate

    max_span = 4.0 if binary else 1.0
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
    if end - start > max_span:
        return json_error("采样窗口过大", 400)

    first = int(round(start * rate))
    count = int(round(end * rate)) - first

    # 1) PCM 缓存命中：直接 seek
    if (
        meta_fresh
        and meta.get("pcm")
        and cached_rate == rate
    ):
        pcm_path = wave_paths(asset_id)[2]
        try:
            with pcm_path.open("rb") as handle:
                handle.seek(first * 2)
                raw = handle.read(count * 2)
        except OSError:
            raw = b""
        if len(raw) >= count * 2:
            if binary:
                response = Response(raw, mimetype="application/octet-stream")
                response.headers["X-Start"] = f"{start:.9f}"
                response.headers["X-Rate"] = str(rate)
                response.headers["X-Count"] = str(count)
                response.headers["Cache-Control"] = "public, max-age=600"
                return response
            values = array("h")
            values.frombytes(raw)
            if sys.byteorder == "big":
                values.byteswap()
            return jsonify({
                "asset_id": asset_id,
                "rate": rate,
                "start": round(start, 9),
                "values": [round(value / 32768.0, 5) for value in values],
            })

    # 2) 兜底：窗口解码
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

    if binary:
        packed = array("h")
        for frame in range(frame_count):
            mix = sum(raw[frame * channels + channel] for channel in range(channels)) / channels
            packed.append(int(max(-32768, min(32767, round(mix * 32767)))))
        if sys.byteorder == "big":
            packed.byteswap()
        response = Response(packed.tobytes(), mimetype="application/octet-stream")
        response.headers["X-Start"] = f"{start:.9f}"
        response.headers["X-Rate"] = str(rate)
        response.headers["X-Count"] = str(len(packed))
        return response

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


def patch_sample_stream(
    source: str | Path,
    target: Path,
    rate: int,
    channels: int,
    index: int,
    value: float,
) -> None:
    """把素材第 index 帧的所有声道改成 value，流式重写整个文件。

    解码 -> 改 4×声道 字节 -> 编码，三段用管道连起来。内存里只有一个读块，
    不会像以前那样把整首 f32（10 分钟立体声 ≈ 230MB，一小时 ≈ 1.4GB）读进 array。
    """
    frame_bytes = max(1, channels * 4)
    block = max(frame_bytes, (1 << 16) // frame_bytes * frame_bytes)
    patched = struct.pack("<" + "f" * channels, *([value] * channels))
    offset = index * frame_bytes

    decode_args = [
        FFMPEG, "-v", "error",
        "-i", str(source),
        "-map", "0:a", "-ac", str(channels), "-ar", str(rate),
        "-f", "f32le", "pipe:1",
    ]
    encode_args = [
        FFMPEG, "-v", "error", "-y",
        "-f", "f32le", "-ar", str(rate), "-ac", str(channels), "-i", "pipe:0",
        "-c:a", "pcm_s16le", str(target),
    ]
    decoder = subprocess.Popen(
        decode_args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    )
    encoder = subprocess.Popen(
        encode_args, stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    assert decoder.stdout is not None and encoder.stdin is not None
    written = 0
    try:
        while True:
            chunk = decoder.stdout.read(block)
            if not chunk:
                break
            if written <= offset < written + len(chunk):
                start = offset - written
                chunk = chunk[:start] + patched + chunk[start + len(patched):]
            encoder.stdin.write(chunk)
            written += len(chunk)
        encoder.stdin.close()
        encoder.wait()
        decoder.wait()
    except (BrokenPipeError, OSError) as exc:
        target.unlink(missing_ok=True)
        raise RuntimeError(f"采样写回失败：{exc}") from exc
    finally:
        for pipe in (decoder.stdout, encoder.stdin):
            try:
                pipe.close()
            except OSError:
                pass
        for process in (decoder, encoder):
            if process.poll() is None:
                process.kill()
    if written <= offset:
        target.unlink(missing_ok=True)
        raise RuntimeError("采样位置超出音频长度")
    if decoder.returncode != 0 or encoder.returncode != 0:
        target.unlink(missing_ok=True)
        raise RuntimeError("采样写回失败")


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

    frame_count = int(round(float(asset["duration"] or 0) * rate))
    if frame_count <= 0:
        return json_error("素材没有可编辑的采样", 400)
    index = max(0, min(frame_count - 1, int(round(src_time * rate))))

    new_asset_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{new_asset_id}.wav"
    try:
        patch_sample_stream(asset["path"], output, rate, channels, index, value)
    except RuntimeError as exc:
        return json_error(str(exc), 500)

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
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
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

    task_id = _new_task(f"排队处理 {len(clip_ids)} 个片段…")
    try:
        thread = threading.Thread(
            target=_batch_process_worker,
            args=(task_id, [str(item) for item in clip_ids], chain),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        return json_error(f"无法启动批量处理：{exc}", 500)
    return jsonify({"task_id": task_id}), 202



def _feature_callbacks(task_id: str) -> dict:
    return {
        "on_line": lambda line: _append_task_log(task_id, line),
        "on_process": lambda process: _set_task(task_id, process=process),
        "cancel_check": lambda: _task_cancelled(task_id),
    }


def _start_feature_task(message: str, worker, args: tuple):
    if not FEATURE_LOCK.acquire(blocking=False):
        return json_error("已有 AI 任务正在运行，请稍候", 409)
    task_id = _new_task(message)
    try:
        threading.Thread(target=worker, args=(task_id, *args), daemon=True).start()
    except Exception as exc:  # noqa: BLE001
        FEATURE_LOCK.release()
        return json_error(f"无法启动 AI 任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


def _finish_feature_error(task_id: str, exc: Exception) -> None:
    if _task_cancelled(task_id) or isinstance(exc, InterruptedError):
        _set_task(task_id, status="cancelled", message="已取消", process=None)
    else:
        _set_task(task_id, status="error", message=str(exc)[:400], process=None)


def _clip_ai_worker(
    task_id: str,
    clip_id: str,
    kind: str,
    reference_source: str = "",
) -> None:
    """AI 降噪 / 参考母带：裁剪片段、调用外部工具、写回新素材。"""
    temp_dir = tools_runtime.TEMP_DIR / task_id
    try:
        _set_task(task_id, status="running", message="正在准备音频…", progress=0.02)
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段不存在")
        asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
        if asset is None:
            raise RuntimeError("片段引用的素材不存在")

        temp_dir.mkdir(parents=True, exist_ok=True)
        source = temp_dir / "source.wav"
        tools_runtime.extract_audio(
            asset["path"],
            source,
            start=float(clip["src_in"]),
            duration=float(clip["src_out"]) - float(clip["src_in"]),
        )
        if _task_cancelled(task_id):
            raise TaskCancelled()

        callbacks = _feature_callbacks(task_id)
        if kind == "denoise":
            _set_task(task_id, message="正在运行 DeepFilterNet 降噪…", progress=0.12)
            output = denoise.denoise_file(source, temp_dir / "denoise", **callbacks)
            label = "AI降噪"
        else:
            if not reference_source:
                raise RuntimeError("缺少参考音频")
            reference = temp_dir / "reference.wav"
            tools_runtime.extract_audio(reference_source, reference)
            _set_task(task_id, message="正在运行 Matchering 母带匹配…", progress=0.12)
            output = mastering.match(
                source,
                reference,
                temp_dir / "mastered.wav",
                **callbacks,
            )
            label = "参考母带"
        if _task_cancelled(task_id):
            raise TaskCancelled()

        _set_task(task_id, progress=0.9, message="正在保存结果…")
        target = ASSET_DIR / f"{uuid.uuid4().hex}.wav"
        shutil.move(str(output), target)
        new_asset = add_asset(
            target,
            f"{safe_file_stem(asset['filename'])}_{label}.wav",
            asset["project_id"],
            stem_role=kind,
            origin=kind,
        )
        execute(
            "UPDATE clips SET asset_id = ?, src_in = 0, src_out = ? WHERE id = ?",
            (new_asset["id"], new_asset["duration"], clip_id),
        )
        new_clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message=f"{label}完成",
            process=None,
            result={"clip": serialize_clip(new_clip), "asset": new_asset},
        )
    except (TaskCancelled, InterruptedError) as exc:
        _finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        _finish_feature_error(task_id, exc)
    finally:
        if reference_source:
            Path(reference_source).unlink(missing_ok=True)
        shutil.rmtree(temp_dir, ignore_errors=True)
        _set_task(task_id, process=None)
        FEATURE_LOCK.release()


def _transcribe_worker(task_id: str, clip_id: str, model: str, language: str) -> None:
    """faster-whisper：把片段人声识别成带全局时间轴的歌词行。"""
    temp_dir = tools_runtime.TEMP_DIR / task_id
    try:
        _set_task(task_id, status="running", message="正在准备音频…", progress=0.03)
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段不存在")
        asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
        if asset is None:
            raise RuntimeError("片段引用的素材不存在")

        temp_dir.mkdir(parents=True, exist_ok=True)
        source = temp_dir / "speech.wav"
        tools_runtime.extract_audio(
            asset["path"],
            source,
            start=float(clip["src_in"]),
            duration=float(clip["src_out"]) - float(clip["src_in"]),
            sample_rate=16000,
            channels=1,
        )
        _set_task(task_id, message="正在识别语音…", progress=0.12)
        data = transcribe.transcribe(
            source,
            model=model,
            language=language,
            **_feature_callbacks(task_id),
        )
        offset = float(clip["start"])
        lines = []
        for item in data.get("lines") or []:
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            start = offset + float(item.get("start") or 0)
            end = offset + float(item.get("end") or 0)
            lines.append({
                "time": round(max(0.0, start), 2),
                "duration": round(max(0.3, end - start), 2),
                "text": text,
            })
        if not lines:
            raise RuntimeError("没有识别到歌词内容")
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message=f"识别完成：{len(lines)} 句",
            process=None,
            result={
                "clip_id": clip_id,
                "lines": lines,
                "language": str(data.get("language") or ""),
            },
        )
    except (TaskCancelled, InterruptedError) as exc:
        _finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        _finish_feature_error(task_id, exc)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        _set_task(task_id, process=None)
        FEATURE_LOCK.release()


def _music_analysis_worker(task_id: str, clip_id: str) -> None:
    """Librosa：调性、BPM、节拍与和弦进行。"""
    temp_dir = tools_runtime.TEMP_DIR / task_id
    try:
        _set_task(task_id, status="running", message="正在准备音频…", progress=0.03)
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段不存在")
        asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
        if asset is None:
            raise RuntimeError("片段引用的素材不存在")

        temp_dir.mkdir(parents=True, exist_ok=True)
        source = temp_dir / "analysis.wav"
        tools_runtime.extract_audio(
            asset["path"],
            source,
            start=float(clip["src_in"]),
            duration=float(clip["src_out"]) - float(clip["src_in"]),
        )
        _set_task(task_id, message="正在分析调性、节拍与和弦…", progress=0.12)
        data = analysis.analyze(source, **_feature_callbacks(task_id))
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="分析完成",
            process=None,
            result={**data, "clip_id": clip_id},
        )
    except (TaskCancelled, InterruptedError) as exc:
        _finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        _finish_feature_error(task_id, exc)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        _set_task(task_id, process=None)
        FEATURE_LOCK.release()


def _url_import_worker(task_id: str, url: str) -> None:
    """yt-dlp：从链接下载音频并登记为素材。"""
    temp_dir = tools_runtime.TEMP_DIR / task_id
    try:
        _set_task(task_id, status="running", message="正在解析链接…", progress=0.05)
        temp_dir.mkdir(parents=True, exist_ok=True)
        path = downloader.download(url, temp_dir, **_feature_callbacks(task_id))
        if _task_cancelled(task_id):
            raise TaskCancelled()
        suffix = path.suffix or ".wav"
        target = ASSET_DIR / f"{uuid.uuid4().hex}{suffix}"
        shutil.move(str(path), target)
        project = active_project()
        asset = add_asset(
            target,
            path.name,
            project["id"],
            origin="url",
        )
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="导入完成",
            process=None,
            result={"asset": asset},
        )
    except (TaskCancelled, InterruptedError) as exc:
        _finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        _finish_feature_error(task_id, exc)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        _set_task(task_id, process=None)
        FEATURE_LOCK.release()


@app.post("/api/clips/<clip_id>/ai-denoise")
def api_ai_denoise(clip_id: str):
    if query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return json_error("片段不存在", 404)
    status = denoise.status()
    if not status.get("available"):
        return json_error(
            "DeepFilterNet 未安装：请先在工具页下载 AI 降噪工具",
            400,
        )
    return _start_feature_task("准备 AI 降噪…", _clip_ai_worker, (clip_id, "denoise"))


@app.post("/api/clips/<clip_id>/master")
def api_master_clip(clip_id: str):
    if query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return json_error("片段不存在", 404)
    status = mastering.status()
    if not status.get("available"):
        return json_error("Matchering 未安装：请先在工具页下载母带工具", 400)
    upload = request.files.get("reference")
    if upload is None:
        return json_error("请选择参考音频文件")
    reference_dir = tools_runtime.TEMP_DIR / "references"
    reference_dir.mkdir(parents=True, exist_ok=True)
    suffix = Path(upload.filename or "reference.wav").suffix or ".wav"
    if suffix.lower() not in {".wav", ".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".aiff", ".aif", ".wma"}:
        return json_error("参考音频格式不支持")
    reference = reference_dir / f"{uuid.uuid4().hex}{suffix}"
    upload.save(reference)
    if reference.stat().st_size == 0:
        reference.unlink(missing_ok=True)
        return json_error("参考音频是空文件")
    return _start_feature_task(
        "准备参考母带…",
        _clip_ai_worker,
        (clip_id, "master", str(reference)),
    )


@app.post("/api/clips/<clip_id>/transcribe")
def api_transcribe_clip(clip_id: str):
    if query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return json_error("片段不存在", 404)
    status = transcribe.status()
    if not status.get("available"):
        return json_error("faster-whisper 未安装：请先在工具页下载歌词识别工具", 400)
    data = request.get_json(silent=True) or {}
    model = str(data.get("model") or "small")
    language = str(data.get("language") or "")
    return _start_feature_task(
        "准备歌词识别…",
        _transcribe_worker,
        (clip_id, model, language),
    )


@app.post("/api/clips/<clip_id>/music-analysis")
def api_music_analysis(clip_id: str):
    if query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return json_error("片段不存在", 404)
    status = analysis.status()
    if not status.get("available"):
        return json_error("Librosa 未安装：请先在工具页下载音乐分析工具", 400)
    return _start_feature_task("准备音乐分析…", _music_analysis_worker, (clip_id,))


@app.post("/api/assets/from-url")
def api_asset_from_url():
    data = request.get_json(silent=True) or {}
    url = str(data.get("url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        return json_error("请提供 http(s) 链接")
    status = downloader.status()
    if not status.get("available"):
        return json_error("yt-dlp 未安装：请先在工具页下载链接导入工具", 400)
    return _start_feature_task("准备下载链接…", _url_import_worker, (url,))


@app.delete("/api/clips/<clip_id>")
def api_delete_clip(clip_id: str):
    if query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return json_error("片段不存在", 404)
    # 删除片段的再平衡记录，避免留下孤儿 remix 导致撤销时主键冲突
    remixes = query_all("SELECT * FROM remixes WHERE clip_id = ?", (clip_id,))
    execute("DELETE FROM remixes WHERE clip_id = ?", (clip_id,))
    execute("DELETE FROM clips WHERE id = ?", (clip_id,))
    for remix in remixes:
        delete_asset_if_unused(remix["mix_asset_id"])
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
        vol_min, vol_max = AUDIO_SPEC["track_volume_range"]
        try:
            volume = float(data["volume"])
        except (TypeError, ValueError):
            return json_error("音量不是合法数字")
        updates["volume"] = max(float(vol_min), min(float(vol_max), volume))
    if "muted" in data:
        updates["muted"] = 1 if data["muted"] else 0
    if "solo" in data:
        updates["solo"] = 1 if data["solo"] else 0
    if "eq" in data:
        updates["eq"] = json.dumps(parse_track_eq(json.dumps(data["eq"])))
    if "parent_id" in data:
        parent_id = str(data.get("parent_id") or "")
        if parent_id:
            if parent_id == track_id:
                return json_error("轨道不能作为自己的子轨", 400)
            parent = query_one("SELECT * FROM tracks WHERE id = ?", (parent_id,))
            if parent is None or parent["project_id"] != track["project_id"]:
                return json_error("父轨道不存在", 404)
            # 防止通过设置父轨形成循环
            cursor = parent
            guard = 0
            while cursor is not None and guard < 64:
                if cursor["id"] == track_id:
                    return json_error("不能形成循环嵌套", 400)
                pid = cursor["parent_id"] if "parent_id" in cursor.keys() else ""
                cursor = query_one("SELECT * FROM tracks WHERE id = ?", (pid,)) if pid else None
                guard += 1
        updates["parent_id"] = parent_id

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
        "parent_id": row["parent_id"] if "parent_id" in row.keys() else "",
    })


@app.post("/api/tracks")
def api_create_track():
    """在当前项目末尾新增一条空白轨道。"""
    project = active_project()
    data = request.get_json(silent=True) or {}
    rows = query_all("SELECT position FROM tracks WHERE project_id = ?", (project["id"],))
    position = max((int(row["position"]) for row in rows), default=-1) + 1
    name = str(data.get("name") or f"轨道 {len(rows) + 1}")[:80]
    parent_id = str(data.get("parent_id") or "")
    if parent_id:
        parent = query_one("SELECT * FROM tracks WHERE id = ?", (parent_id,))
        if parent is None or parent["project_id"] != project["id"]:
            parent_id = ""
    track_id = uuid.uuid4().hex
    execute(
        "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, parent_id) "
        "VALUES(?, ?, ?, ?, 1.0, 0, 0, ?)",
        (track_id, project["id"], name, position, parent_id),
    )
    return jsonify({
        "track": {
            "id": track_id,
            "name": name,
            "position": position,
            "volume": 1.0,
            "muted": False,
            "solo": False,
            "parent_id": parent_id,
        }
    }), 201


@app.post("/api/tracks/<track_id>/duplicate")
def api_duplicate_track(track_id: str):
    """复制轨道及其全部片段（对标 Cubase 的 Duplicate Track）。"""
    track = query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return json_error("轨道不存在", 404)
    project_id = int(track["project_id"])
    source_position = int(track["position"] or 0)
    position = source_position + 1
    new_id = uuid.uuid4().hex
    name = f"{track['name']} 副本"[:80]
    eq = track["eq"] if "eq" in track.keys() else "[]"
    with closing(connect()) as conn, conn:
        # 复制出的轨道紧跟在原轨道下方，和 Cubase 一致
        conn.execute(
            "UPDATE tracks SET position = position + 1 WHERE project_id = ? AND position > ?",
            (project_id, source_position),
        )
        conn.execute(
            "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, parent_id, eq) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_id,
                project_id,
                name,
                position,
                float(track["volume"] or 1.0),
                int(track["muted"] or 0),
                int(track["solo"] or 0),
                track["parent_id"] if "parent_id" in track.keys() else "",
                eq,
            ),
        )
        clips = conn.execute(
            "SELECT * FROM clips WHERE track_id = ? ORDER BY start", (track_id,)
        ).fetchall()
        for clip in clips:
            conn.execute(
                "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
                "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    uuid.uuid4().hex,
                    new_id,
                    clip["asset_id"],
                    clip["name"],
                    float(clip["start"] or 0),
                    float(clip["src_in"] or 0),
                    float(clip["src_out"] or 0),
                    float(clip["gain"] or 1.0),
                    float(clip["fade_in"] or 0),
                    float(clip["fade_out"] or 0),
                    clip["envelope"] if "envelope" in clip.keys() else "[]",
                ),
            )
    row = query_one("SELECT * FROM tracks WHERE id = ?", (new_id,))
    return jsonify({
        "id": row["id"],
        "name": row["name"],
        "position": row["position"],
        "volume": float(row["volume"] or 1.0),
        "muted": bool(row["muted"]),
        "solo": bool(row["solo"]),
        "parent_id": row["parent_id"] if "parent_id" in row.keys() else "",
        "eq": parse_track_eq(row["eq"]),
        "clips": len(clips),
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
    # 删除父轨时把子轨提升为顶层，避免出现孤儿缩进
    execute("UPDATE tracks SET parent_id = '' WHERE parent_id = ?", (track_id,))
    execute("DELETE FROM tracks WHERE id = ?", (track_id,))
    return jsonify({"ok": True, "deleted_clips": len(clips)})


# ---------------------------------------------------------------------------
# 歌词轨：存储、导入解析、格式转换
# ---------------------------------------------------------------------------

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


@app.get("/api/lyrics")
def api_get_lyrics():
    project = active_project()
    return jsonify(load_lyrics(project["id"]))


@app.put("/api/lyrics")
def api_put_lyrics():
    project = active_project()
    data = request.get_json(silent=True) or {}
    return jsonify(save_lyrics(project["id"], data))


def _looks_binary_lyric(raw: bytes) -> bool:
    """判断歌词文件是不是加密/二进制格式（官方 KRC、QRC 等）。

    正常的 LRC/SRT/TXT 是纯文本，即便带 NUL（UTF-16 编码）也能按 BOM 认出来，
    所以先放过带 UTF-16/UTF-32 BOM 的文件，再按控制字符占比判断。
    """
    # UTF-16/32 的 BOM 是正经文本，不能被当成二进制
    if raw[:4] in (b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff"):
        return False
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return False

    sample = raw[:4096]
    if not sample:
        return False
    if b"\x00" in sample:
        return True
    control = sum(1 for byte in sample if byte < 0x09 or (0x0E <= byte < 0x20))
    return control / len(sample) > 0.1


@app.post("/api/lyrics/import")
def api_import_lyrics():
    project = active_project()
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return json_error("请选择歌词文件")
    raw = upload.read()
    if len(raw) > 2 * 1024 * 1024:
        return json_error("歌词文件过大")
    # 官方 KRC / QRC 是加密或带二进制头的，直接解码只会得到一堆乱码。
    # 明确拒绝，比让用户看到乱码歌词更有用。
    if _looks_binary_lyric(raw):
        return json_error(
            "这个歌词文件是加密或二进制的（官方 KRC/QRC 常见），无法直接解析。"
            "请导出成 LRC 或 SRT 后再导入。"
        )
    text = decode_lyric_bytes(raw)
    parsed = parse_lyrics_text(text)
    extension = Path(upload.filename).suffix.lower().lstrip(".")
    detected = detect_lyric_format(text)
    if detected in ("lrc", "srt"):
        export_format = detected
    elif extension in LYRIC_FORMATS:
        export_format = extension
    else:
        export_format = "lrc"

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


def _export_worker(task_id: str, project_id: int, options: dict, payload: dict) -> None:
    """后台渲染导出，通过 -progress 汇报百分比。"""
    output: Path | None = None
    try:
        project = active_project()
        if project["id"] != project_id:
            raise RuntimeError("导出期间切换了项目，请重新导出")

        fmt = options["format"]
        spec = EXPORT_FORMATS[fmt]
        base = re.sub(
            r'[\\/:*?"<>|]+', "_", str(payload.get("filename") or "").strip()
        )[:80]
        if not base:
            base = f"mix_{datetime.now():%Y%m%d_%H%M%S}"
        name = f"{base}.{spec['ext']}"
        counter = 2
        while (EXPORT_DIR / name).exists():
            name = f"{base}_{counter}.{spec['ext']}"
            counter += 1
        output = EXPORT_DIR / name

        render = build_render(output, options=options)
        if render["clip_count"] == 0:
            raise ValueError("时间线为空，无法导出")

        lyrics = load_lyrics(project["id"])
        has_lyrics = bool(lyrics["lines"]) or any(
            lane.get("lines") for lane in lyrics.get("lanes") or []
        )
        lyric_fmt = str(lyrics["export_format"] or "lrc").lower()
        if lyric_fmt not in LYRIC_FORMATS:
            lyric_fmt = "lrc"
        lyric_text = lyric_export_text(lyrics, lyric_fmt) if has_lyrics else ""

        metadata = []
        title = lyrics["title"] or project["name"]
        if title:
            metadata.extend(["-metadata", f"title={title}"])
        if lyrics["artist"]:
            metadata.extend(["-metadata", f"artist={lyrics['artist']}"])
        if lyrics["album"]:
            metadata.extend(["-metadata", f"album={lyrics['album']}"])

        embed_lyrics = bool(payload.get("embed_lyrics", True)) and spec["lyrics"]
        embedded = bool(embed_lyrics and lyric_text)
        if embedded:
            # lyrics 写入容器歌词标签，comment 兼容更多播放器
            metadata.extend([
                "-metadata", f"lyrics={lyric_text}",
                "-metadata", f"comment={lyric_text}",
            ])

        args = render["args"][:]
        args[1:1] = ["-progress", "pipe:1", "-nostats"]
        if metadata:
            args[-1:-1] = metadata

        duration = max(0.01, float(render["duration"] or 0.0))
        started = time.perf_counter()
        _set_task(task_id, status="running", message="正在渲染 0%")
        process = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        _set_task(task_id, process=process)
        assert process.stdout is not None
        last_pct = -1
        for line in _iter_process_lines(process.stdout):
            if _task_cancelled(task_id):
                _terminate_process(process)
                break
            if line.startswith("out_time="):
                try:
                    hours, minutes, seconds = line.split("=", 1)[1].split(":")
                    current = int(hours) * 3600 + int(minutes) * 60 + float(seconds)
                except ValueError:
                    continue
                pct = int(min(0.99, current / duration) * 100)
                if pct != last_pct:
                    last_pct = pct
                    _set_task(
                        task_id,
                        progress=min(0.99, current / duration),
                        message=f"正在渲染 {pct}%",
                    )
                continue
            if "=" in line and line.split("=", 1)[0] in {
                "frame", "fps", "stream_0_0_q", "bitrate", "total_size",
                "out_time_us", "out_time_ms", "dup_frames", "drop_frames",
                "speed", "progress",
            }:
                continue
            _append_task_log(task_id, line)

        process.wait()
        elapsed = time.perf_counter() - started
        if _task_cancelled(task_id):
            try:
                output.unlink(missing_ok=True)
            except OSError:
                pass
            _set_task(task_id, status="cancelled", message="已取消", process=None)
            return
        if process.returncode != 0:
            with TASK_LOCK:
                task = TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError("渲染失败：" + (tail[-1] if tail else "未知错误"))

        lyrics_file = None
        if bool(payload.get("export_lyrics")) and has_lyrics:
            lfmt = str(payload.get("lyrics_format") or lyric_fmt).lower()
            if lfmt not in LYRIC_FORMATS:
                lfmt = "lrc"
            lname = _lyrics_filename(lyrics, lfmt)
            lstem = Path(lname).stem
            lcounter = 2
            while (EXPORT_DIR / lname).exists():
                lname = f"{lstem}_{lcounter}.{lfmt}"
                lcounter += 1
            (EXPORT_DIR / lname).write_text(
                lyric_export_text(lyrics, lfmt), encoding="utf-8"
            )
            lyrics_file = lname

        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="导出完成",
            process=None,
            result={
                "file": name,
                "url": f"/api/exports/{name}",
                "format": fmt,
                "format_label": spec["label"],
                "sample_rate": options["sample_rate"],
                "channels": options["channels"],
                "bit_depth": options["bit_depth"],
                "bitrate": options["bitrate"],
                "elapsed": round(elapsed, 2),
                "duration": render["duration"],
                "command": render["command"],
                "lyrics_embedded": embedded,
                "lyrics_supported": spec["lyrics"],
                "lyrics_format": lyric_fmt if lyric_text else None,
                "lyrics_file": lyrics_file,
                "lyrics_url": f"/api/exports/{lyrics_file}" if lyrics_file else None,
            },
        )
    except Exception as exc:  # noqa: BLE001
        if output is not None:
            try:
                output.unlink(missing_ok=True)
            except OSError:
                pass
        _set_task(task_id, status="error", message=str(exc)[:400], process=None)
    finally:
        EXPORT_LOCK.release()


@app.post("/api/export")
def api_export():
    """导出音频缩混：支持 WAV / FLAC / MP3 / M4A / OGG，可选嵌入歌词。"""
    project = active_project()
    data = request.get_json(silent=True) or {}

    fmt = str(data.get("format") or "wav").lower()
    if fmt not in EXPORT_FORMATS:
        return json_error("不支持的导出格式")
    spec = EXPORT_FORMATS[fmt]

    try:
        sample_rate = int(data.get("sample_rate") or project["sample_rate"] or 48000)
        channels = int(data.get("channels") or project["channels"] or 2)
        bit_depth = int(data.get("bit_depth") or project["bit_depth"] or 16)
        bitrate = int(data.get("bitrate") or 320)
    except (TypeError, ValueError):
        return json_error("导出参数不合法")
    if sample_rate not in EXPORT_SAMPLE_RATES:
        sample_rate = int(project["sample_rate"] or 48000)
    channels = 1 if channels == 1 else 2
    if fmt == "flac":
        bit_depth = 24 if bit_depth >= 24 else 16
    elif fmt != "wav":
        bit_depth = 16
    if bit_depth not in {16, 24, 32}:
        bit_depth = 16
    if bitrate not in EXPORT_BITRATES:
        bitrate = 320

    options = {
        "format": fmt,
        "sample_rate": sample_rate,
        "channels": channels,
        "bit_depth": bit_depth,
        "bitrate": bitrate,
    }
    if not EXPORT_LOCK.acquire(blocking=False):
        return json_error("已有导出任务在运行，请稍候", 409)

    task_id = _new_task("排队导出…")
    try:
        thread = threading.Thread(
            target=_export_worker,
            args=(task_id, project["id"], options, {
                "filename": data.get("filename") or "",
                "embed_lyrics": data.get("embed_lyrics", True),
                "export_lyrics": data.get("export_lyrics"),
                "lyrics_format": data.get("lyrics_format"),
            }),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        EXPORT_LOCK.release()
        return json_error(f"无法启动导出任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202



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
models_registry.init()


if __name__ == "__main__":
    status = check_ffmpeg()
    if not status["available"]:
        print(f"[Musicx] FFmpeg 暂不可用：{status['error']}", file=sys.stderr)
        print("[Musicx] 可启动后在 Setup 页点击安装，或手动执行：" + status["install"], file=sys.stderr)
    port = int(os.environ.get("MUSICX_PORT") or os.environ.get("PORT") or 5000)
    print(f"[Musicx] 服务已启动：http://127.0.0.1:{port}")
    if os.environ.get("MUSICX_NO_BROWSER", "") not in {"1", "true", "yes"}:
        def open_browser() -> None:
            import webbrowser

            try:
                webbrowser.open(f"http://127.0.0.1:{port}/")
            except Exception:  # noqa: BLE001
                pass

        threading.Timer(1.2, open_browser).start()
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
