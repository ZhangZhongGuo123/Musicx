"""Musicx 本地音频工作站：后端入口。

职责：
- 管理项目、素材、轨道、片段（SQLite）
- 调用 ffprobe 读取元信息，调用 ffmpeg 计算波形峰值
- 根据时间线生成 ffmpeg 命令并渲染导出
"""

from __future__ import annotations

import hmac
import json
import os
import sqlite3
import subprocess
import sys
import threading
import uuid
from contextlib import closing
from datetime import datetime
from pathlib import Path

from flask import (
    Flask,
    Response,
    abort,
    g,
    has_request_context,
    jsonify,
    redirect,
    request,
    send_file,
    send_from_directory,
)
from werkzeug.exceptions import HTTPException, RequestEntityTooLarge

from musicx.background.features import (
    _clip_ai_worker,
    _feature_callbacks,
    _finish_feature_error,
    _music_analysis_worker,
    _start_feature_task,
    _transcribe_worker,
    _url_import_worker,
)
from musicx.background.install import (
    SETUP_INSTALL_LOCK,
    _find_setup_python,
    _install_demucs,
    _install_feature_tool,
    _install_ffmpeg,
    _install_pymss,
    _install_uvr,
    _refresh_windows_path,
    _run_setup_command,
    _setup_env,
    _setup_install_worker,
    _setup_python,
    _setup_stage,
)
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
from musicx.core import db, history, media, status_cache, storage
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
from musicx.core.storage import cleanup_storage, scan_storage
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
from musicx.features import analysis, bilibili, denoise, downloader, mastering, transcribe
from musicx.lyrics.lyrics import (
    LYRIC_FORMATS,
    classify_lyric_lane_kind,
    decode_lyric_bytes,
    default_lyric_lane,
    detect_lyric_format,
    lyric_export_text,
    parse_lyric_lines,
    parse_lyric_lanes,
    parse_lyrics_import,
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
    vocal_split_model_allowed,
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
from musicx.tools import status as tool_status
from musicx.tools import uvr6 as tools_uvr6
from musicx.tools.status import (
    SETUP_STATE_KEY,
    _probe_ffmpeg,
    _tool_summary,
    check_ffmpeg,
    check_tool,
    load_setup_state,
    save_setup_state,
    setup_completed,
    setup_environment,
    tool_statuses,
)
from musicx.web import analysis as analysis_routes
from musicx.web import ai_tasks as ai_task_routes
from musicx.web import assets as asset_routes
from musicx.web import editing as editing_routes
from musicx.web import exports as export_routes
from musicx.web import imports as import_routes
from musicx.web import lyrics as lyric_routes
from musicx.web import processing as processing_routes
from musicx.web import projects as project_routes
from musicx.web import tools as tool_routes
from musicx.web.access import is_local_host, is_same_origin
from musicx.web.analysis import patch_sample_stream
from musicx.web.editing import (
    _move_track_under_parent,
    _project_tracks_ordered,
    _subtree_ids,
    _track_parent,
    _write_track_positions,
)
from musicx.web.exports import _export_worker
from musicx.web.lyrics import _looks_binary_lyric, load_lyrics, save_lyrics
from musicx.web.processing import FAVORITES_KEY, load_favorites, save_favorites
from musicx.web.runtime import runtime as web_runtime
from musicx.web.tools import _model_download_command, _model_download_worker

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
storage.configure(
    lambda: ASSET_DIR,
    lambda: PEAK_DIR,
    lambda: SPEC_DIR,
    lambda: EXPORT_DIR,
    lambda sql, args=(): query_all(sql, args),
    history.referenced_asset_refs,
)
tool_status.configure(
    ffmpeg_path=lambda: FFMPEG,
    ffprobe_path=lambda: FFPROBE,
    check_tool=lambda name: check_tool(name),
    probe_ffmpeg=lambda: _probe_ffmpeg(),
    check_ffmpeg=lambda force=False: check_ffmpeg(force=force),
    has_filter=lambda name: has_filter(name),
    check_demucs=lambda force=False: check_demucs(force=force),
    check_uvr=lambda force=False: check_uvr(force=force),
    check_pymss=lambda force=False: check_pymss(force=force),
    check_optional_tool=lambda tool_id, force=False: tools_runtime.check_tool(
        tool_id, force=force
    ),
    detect_gpu=lambda: tools_gpu.detect_gpu(),
    query_one=lambda sql, args=(): query_one(sql, args),
    execute=lambda sql, args=(): execute(sql, args),
    model_root=lambda: models_registry.get_model_root(),
    load_setup_state=lambda: load_setup_state(),
    base_dir=lambda: BASE_DIR,
    data_dir=lambda: DATA_DIR,
    export_dir=lambda: EXPORT_DIR,
)

app = Flask(__name__, static_folder="static", static_url_path="/static")
# 单次请求体上限（Werkzeug 413）；大文件走 /api/uploads/chunk 分片上传，
# 每片远小于该上限。部署时可用 MUSICX_MAX_UPLOAD_MB 调整单次上限，
# 用 MUSICX_MAX_TOTAL_UPLOAD_MB 调整单个文件总大小上限，反向代理也需同步放开。
def _upload_limit_mb(name: str, default: int) -> int:
    try:
        value = float(os.environ.get(name, "") or default)
        return max(1, min(65536, int(value)))
    except (TypeError, ValueError):
        return default


app.config["MAX_CONTENT_LENGTH"] = _upload_limit_mb("MUSICX_MAX_UPLOAD_MB", 500) * 1024 * 1024
app.config["MAX_TOTAL_UPLOAD_BYTES"] = _upload_limit_mb("MUSICX_MAX_TOTAL_UPLOAD_MB", 4096) * 1024 * 1024
app.config["UPLOAD_CHUNK_SIZE"] = 16 * 1024 * 1024
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
# Keep the access credential out of the environment inherited by child tools.
app.config["MUSICX_ACCESS_PASSWORD"] = os.environ.pop(
    "MUSICX_ACCESS_PASSWORD", ""
)
web_runtime.bind(sys.modules[__name__])
app.register_blueprint(project_routes.bp)
app.register_blueprint(asset_routes.bp)
app.register_blueprint(editing_routes.bp)
app.register_blueprint(ai_task_routes.bp)
app.register_blueprint(processing_routes.bp)
app.register_blueprint(analysis_routes.bp)
app.register_blueprint(lyric_routes.bp)
app.register_blueprint(import_routes.bp)
app.register_blueprint(tool_routes.bp)
app.register_blueprint(export_routes.bp)


@app.after_request
def disable_frontend_cache(response):
    """前端资源每次重新校验，避免改完代码后浏览器还在用旧版。"""
    if request.path in ("/", "/setup", "/projects", "/editor", "/tools") or request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, max-age=0"
        response.headers.pop("Expires", None)
    return response


@app.before_request
def protect_local_access():
    if not is_local_host(request.host):
        return jsonify({"error": "不允许通过非本机 Host 访问"}), 403

    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        origin = request.headers.get("Origin", "")
        if not origin or not is_same_origin(origin, request.host_url):
            return jsonify({"error": "已阻止跨站写入请求"}), 403

    password = str(app.config.get("MUSICX_ACCESS_PASSWORD") or "")
    if not password:
        return None

    credentials = request.authorization
    username_ok = hmac.compare_digest(
        (
            credentials.username.encode("utf-8")
            if credentials and credentials.username
            else b""
        ),
        b"musicx",
    )
    password_ok = hmac.compare_digest(
        (
            credentials.password.encode("utf-8")
            if credentials and credentials.password
            else b""
        ),
        password.encode("utf-8"),
    )
    if username_ok and password_ok:
        return None

    response = jsonify({"error": "需要 Musicx 局域网访问凭据"})
    response.status_code = 401
    response.headers["WWW-Authenticate"] = (
        'Basic realm="Musicx", charset="UTF-8"'
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@app.errorhandler(RequestEntityTooLarge)
def handle_request_too_large(exc):
    """413 用中文给出可执行的超限原因，不再把 Werkzeug 英文原文透传给用户。"""
    limit_mb = round(app.config["MAX_CONTENT_LENGTH"] / 1024 / 1024)
    total_mb = round(app.config["MAX_TOTAL_UPLOAD_BYTES"] / 1024 / 1024)
    return jsonify({
        "error": (
            f"单次请求超过 {limit_mb} MB 上限；大文件请改用分片上传"
            f"（单文件上限 {total_mb} MB），部署时可调高 MUSICX_MAX_UPLOAD_MB"
            " 与反向代理的 client_max_body_size"
        ),
        "code": "upload_too_large",
        "max_request_bytes": app.config["MAX_CONTENT_LENGTH"],
        "max_total_bytes": app.config["MAX_TOTAL_UPLOAD_BYTES"],
    }), 413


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
    separation.repair_stem_metadata()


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


PROJECT_HEADER = "X-Project-Id"


def request_project_id() -> int | None:
    """浏览器标签通过请求头声明的项目 id，保证多标签页各自写入自己的项目。"""
    if not has_request_context():
        return None
    raw = str(request.headers.get(PROJECT_HEADER) or "").strip()
    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def active_project() -> sqlite3.Row:
    project = None
    requested_id = request_project_id()
    if requested_id is not None:
        project = query_one("SELECT * FROM projects WHERE id = ?", (requested_id,))
    state = query_one("SELECT value FROM app_state WHERE key = 'current_project_id'")
    if project is None and state is not None:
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
# 撤销 / 重做（内存快照，重启后清空）
# ---------------------------------------------------------------------------

_rack_history_lock = threading.Lock()
_rack_history_clips: set[tuple[int, str]] = set()


def claim_rack_history(project_id: int, clip_id: str) -> bool:
    key = (int(project_id), str(clip_id))
    with _rack_history_lock:
        if key in _rack_history_clips:
            return False
        _rack_history_clips.add(key)
        return True


def release_rack_history(project_id: int, clip_id: str) -> None:
    with _rack_history_lock:
        _rack_history_clips.discard((int(project_id), str(clip_id)))


def reset_rack_history(project_id: int | None = None) -> None:
    with _rack_history_lock:
        if project_id is None:
            _rack_history_clips.clear()
        else:
            target = int(project_id)
            _rack_history_clips.difference_update(
                [key for key in _rack_history_clips if key[0] == target]
            )


@app.before_request
def enforce_project_scope():
    """带项目请求头时，只能访问该项目的资源。"""
    parts = request.path.strip("/").split("/")
    kind = parts[1] if len(parts) >= 3 and parts[0] == "api" else ""
    item_id = parts[2] if kind else ""
    # 激活项目也是失效标签页的恢复入口，不能要求旧请求头仍然存在。
    if (
        len(parts) >= 4
        and parts[0] == "api"
        and parts[1] == "projects"
        and parts[3] == "activate"
    ):
        return None
    raw_project_id = str(request.headers.get(PROJECT_HEADER) or "").strip()
    if not raw_project_id:
        if request.method not in {"POST", "PATCH", "PUT", "DELETE"}:
            return None
        if kind not in {"clips", "tracks", "markers", "assets", "remixes"}:
            return None
        project_id = int(active_project()["id"])
    else:
        try:
            project_id = int(raw_project_id)
        except ValueError:
            return json_error("项目不存在", 404)
        if query_one("SELECT id FROM projects WHERE id = ?", (project_id,)) is None:
            return json_error("项目不存在", 404)

    if kind:
        if kind == "clips":
            row = query_one(
                "SELECT t.project_id FROM clips c JOIN tracks t ON t.id = c.track_id "
                "WHERE c.id = ?",
                (item_id,),
            )
            if row is not None and row["project_id"] != project_id:
                return json_error("片段不属于当前项目", 404)
        elif kind == "tracks":
            row = query_one(
                "SELECT project_id FROM tracks WHERE id = ?", (item_id,)
            )
            if row is not None and row["project_id"] != project_id:
                return json_error("轨道不属于当前项目", 404)
        elif kind == "markers":
            row = query_one(
                "SELECT project_id FROM markers WHERE id = ?", (item_id,)
            )
            if row is not None and row["project_id"] != project_id:
                return json_error("标记不属于当前项目", 404)
        elif kind == "assets":
            row = query_one(
                "SELECT project_id FROM assets WHERE id = ?", (item_id,)
            )
            if row is not None and row["project_id"] != project_id:
                return json_error("素材不属于当前项目", 404)
        elif kind == "remixes":
            row = query_one(
                "SELECT t.project_id FROM remixes r "
                "JOIN clips c ON c.id = r.clip_id "
                "JOIN tracks t ON t.id = c.track_id WHERE r.id = ?",
                (item_id,),
            )
            if row is not None and row["project_id"] != project_id:
                return json_error("再平衡记录不属于当前项目", 404)
        elif kind == "projects":
            try:
                target_project_id = int(item_id)
            except ValueError:
                return None
            if target_project_id != project_id:
                return json_error("项目不属于当前上下文", 404)
    return None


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
        project = active_project()
        if not claim_rack_history(int(project["id"]), clip_id):
            return None
        g.rack_history_key = (int(project["id"]), clip_id)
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
    elif response.status_code >= 400:
        rack_key = getattr(g, "rack_history_key", None)
        if rack_key is not None:
            release_rack_history(*rack_key)
    return response


# ---------------------------------------------------------------------------

def build_render(
    output_path: Path | None = None,
    options: dict | None = None,
    project_id: int | None = None,
) -> dict:
    """查询项目并生成渲染命令（拼装逻辑在 render.py）。"""
    project = (
        query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
        if project_id is not None
        else active_project()
    )
    if project is None:
        raise LookupError("项目不存在")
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
            "color": track["color"] if "color" in track.keys() else "",
            "clips": clip_items,
        })

    # 素材层级：分离 / 人声拆分产出的子素材与其来源素材关联，供素材库折叠展示。
    # 先看 separations（每个来源分离出的 stems），再用片段上的 remix 补上再平衡素材。
    asset_items = [serialize_asset(asset) for asset in assets]
    asset_ids = {item["id"] for item in asset_items}
    parent_of: dict[str, str] = {}

    def _link_asset(child_id, parent_id) -> None:
        if not child_id or not parent_id or child_id == parent_id:
            return
        if child_id in asset_ids and parent_id in asset_ids:
            parent_of.setdefault(str(child_id), str(parent_id))

    for sep in query_all(
        "SELECT * FROM separations WHERE project_id = ?", (project["id"],)
    ):
        source_id = sep["source_asset_id"] or ""
        if source_id not in asset_ids:
            continue
        try:
            stems = json.loads(sep["stems"] or "[]")
        except (TypeError, ValueError):
            continue
        if isinstance(stems, list):
            for stem in stems:
                if isinstance(stem, dict):
                    _link_asset(stem.get("asset_id"), source_id)

    for track in result_tracks:
        for clip_item in track["clips"]:
            remix = clip_item.get("remix")
            if not isinstance(remix, dict):
                continue
            source_id = remix.get("source_asset_id") or ""
            if source_id not in asset_ids:
                source_id = clip_item.get("asset_id") or ""
            for stem in remix.get("stems") or []:
                if isinstance(stem, dict):
                    _link_asset(stem.get("asset_id"), source_id)
            _link_asset(remix.get("mix_asset_id"), source_id)

    # 兜底断开循环引用（例如异常数据把父子指反）
    for child_id in list(parent_of):
        seen = {child_id}
        cursor = parent_of.get(child_id)
        guard = 0
        while cursor and guard < 32:
            if cursor in seen:
                parent_of.pop(child_id, None)
                break
            seen.add(cursor)
            cursor = parent_of.get(cursor)
            guard += 1

    for item in asset_items:
        item["parent_asset_id"] = parent_of.get(item["id"], "")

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
        "assets": asset_items,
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

def json_error(message: str, status: int = 400):
    return jsonify({"error": message}), status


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


def run_server() -> None:
    status = check_ffmpeg()
    if not status["available"]:
        print(f"[Musicx] FFmpeg 暂不可用：{status['error']}", file=sys.stderr)
        print("[Musicx] 可启动后在 Setup 页点击安装，或手动执行：" + status["install"], file=sys.stderr)
    host = os.environ.get("MUSICX_HOST", "127.0.0.1").strip().lower()
    if host not in {"127.0.0.1", "localhost", "0.0.0.0"}:
        print("[Musicx] MUSICX_HOST 只支持 127.0.0.1、localhost 或 0.0.0.0。", file=sys.stderr)
        raise SystemExit(2)
    access_password = str(app.config["MUSICX_ACCESS_PASSWORD"])
    if host == "0.0.0.0" and len(access_password) < 12:
        print(
            "[Musicx] 局域网模式必须设置至少 12 个字符的 MUSICX_ACCESS_PASSWORD。",
            file=sys.stderr,
        )
        raise SystemExit(2)
    try:
        port = int(os.environ.get("MUSICX_PORT") or os.environ.get("PORT") or 5000)
    except ValueError:
        print("[Musicx] MUSICX_PORT 必须是 1 到 65535 之间的整数。", file=sys.stderr)
        raise SystemExit(2) from None
    if not 1 <= port <= 65535:
        print("[Musicx] MUSICX_PORT 必须是 1 到 65535 之间的整数。", file=sys.stderr)
        raise SystemExit(2)
    browser_url = f"http://127.0.0.1:{port}/"
    print(f"[Musicx] 服务已启动：{browser_url}")
    if host == "0.0.0.0":
        print(
            "[Musicx] 局域网模式已启用：认证凭据使用未加密 HTTP 传输，"
            "仅限可信网络；不要暴露到公网。",
            file=sys.stderr,
        )
    if os.environ.get("MUSICX_NO_BROWSER", "") not in {"1", "true", "yes"}:
        def open_browser() -> None:
            import webbrowser

            try:
                webbrowser.open(browser_url)
            except Exception:  # noqa: BLE001
                pass

        threading.Timer(1.2, open_browser).start()
    app.run(host=host, port=port, debug=False, threaded=True)


if __name__ == "__main__":
    run_server()
