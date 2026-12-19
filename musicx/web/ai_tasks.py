"""Separation, remix, task polling, and AI feature routes."""

from __future__ import annotations

import json
import subprocess
import threading
import time
import uuid
from pathlib import Path

from flask import Blueprint, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_ai_tasks", __name__)


def _task_in_active_project(task: dict) -> bool:
    raw_project_id = task.get("project_id")
    if raw_project_id is None:
        return True
    return int(raw_project_id) == int(runtime.active_project()["id"])


@bp.post("/api/separate")
def api_separate():
    data = request.get_json(silent=True) or {}
    clip = runtime.query_one(
        "SELECT c.*, t.project_id AS project_id FROM clips c "
        "JOIN tracks t ON t.id = c.track_id WHERE c.id = ?",
        (str(data.get("clip_id") or ""),),
    )
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    clip_project_id = (
        clip["project_id"] if "project_id" in clip.keys() else None
    )
    if clip_project_id is not None and int(clip_project_id) != int(
        runtime.active_project()["id"]
    ):
        return runtime.json_error("片段不属于当前项目", 404)
    task_project_id = int(
        clip_project_id
        if clip_project_id is not None
        else runtime.active_project()["id"]
    )
    asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
    )
    if asset is None:
        return runtime.json_error("片段引用的素材不存在", 404)

    engine = str(data.get("engine") or "").lower()
    if engine not in {"demucs", "uvr", "pymss"}:
        engine = "demucs"
    if engine == "uvr":
        default_model = runtime.UVR_MODELS[0]["id"] if runtime.UVR_MODELS else ""
        engine_models = runtime.UVR_MODELS
    elif engine == "pymss":
        default_model = runtime.PYMSS_MODELS[0]["id"] if runtime.PYMSS_MODELS else ""
        engine_models = runtime.PYMSS_MODELS
    else:
        default_model = "htdemucs"
        engine_models = runtime.DEMUCS_MODELS
    model = str(data.get("model") or default_model)
    allowed_models: set[str] = set()
    for spec in engine_models:
        model_id = spec.get("id")
        if isinstance(model_id, str):
            allowed_models.add(model_id)
    if model not in allowed_models and engine in {"uvr", "pymss"}:
        catalog = runtime.uvr_catalog() if engine == "uvr" else runtime.pymss_catalog()
        allowed_models.update(
            str(item.get("id")) for item in catalog if item.get("id")
        )
    if model not in allowed_models:
        return runtime.json_error("不支持的分离模型")
    device = "cuda" if str(data.get("device") or "").lower() == "cuda" else "cpu"
    mode = "remix" if str(data.get("mode") or "").lower() == "remix" else "tracks"

    remix = runtime.query_one(
        "SELECT * FROM remixes WHERE clip_id = ?", (clip["id"],)
    )
    source_asset = asset
    if remix is not None and remix["source_asset_id"]:
        original = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (remix["source_asset_id"],)
        )
        if original is not None:
            source_asset = original

    cached_stems = runtime.load_separation(source_asset["id"], engine, model)
    if cached_stems:
        try:
            result = runtime._cached_separation_result(
                clip,
                source_asset,
                cached_stems,
                mode,
                bool(data.get("place", True)),
                engine,
                model,
            )
        except Exception:  # noqa: BLE001
            runtime.execute(
                "DELETE FROM separations WHERE source_asset_id = ? AND engine = ? AND model = ?",
                (source_asset["id"], engine, model),
            )
            cached_stems = None
        if cached_stems:
            task_id = uuid.uuid4().hex
            with runtime.TASK_LOCK:
                runtime.TASKS[task_id] = {
                    "id": task_id,
                    "status": "done",
                    "progress": 1.0,
                    "message": "已复用上次分离结果",
                    "log": "",
                    "result": result,
                    "project_id": task_project_id,
                }
            return jsonify({"task_id": task_id, "cached": True}), 202

    if not runtime.SEPARATE_LOCK.acquire(blocking=False):
        return runtime.json_error("已有分离任务在运行，请稍候", 409)

    if engine == "uvr":
        status = runtime.check_uvr()
        if not status.get("available"):
            runtime.SEPARATE_LOCK.release()
            return runtime.json_error(
                "UVR 不可用：" + str(status.get("error") or "环境未就绪"), 400
            )
        gpu_ready = bool(status.get("cuda") or status.get("onnx_cuda"))
        if device == "cuda" and not gpu_ready:
            device = "cpu"
    elif engine == "pymss":
        status = runtime.check_pymss()
        if not status.get("available"):
            runtime.SEPARATE_LOCK.release()
            return runtime.json_error(
                "PyMSS 不可用：" + str(status.get("error") or "环境未就绪"), 400
            )
        if device == "cuda" and not status.get("cuda"):
            device = "cpu"
    else:
        status = runtime.check_demucs()
        if not status.get("available"):
            runtime.SEPARATE_LOCK.release()
            return runtime.json_error(
                "Demucs 不可用：" + str(status.get("error") or "环境未就绪"), 400
            )
        if device == "cuda" and not status.get("cuda"):
            device = "cpu"

    task_id = uuid.uuid4().hex
    with runtime.TASK_LOCK:
        runtime.TASKS[task_id] = {
            "id": task_id,
            "status": "queued",
            "progress": 0.0,
            "message": "排队中…",
            "log": "",
            "result": None,
            "project_id": task_project_id,
        }

    try:
        if engine == "uvr":
            target = runtime._uvr_worker
            args = (
                task_id,
                clip,
                source_asset,
                model,
                mode,
                bool(data.get("place", True)),
                device,
            )
        elif engine == "pymss":
            target = runtime._pymss_worker
            args = (
                task_id,
                clip,
                source_asset,
                model,
                mode,
                bool(data.get("place", True)),
                device,
            )
        else:
            target = runtime._separation_worker
            args = (
                task_id,
                clip,
                source_asset,
                model,
                device,
                bool(data.get("place", True)),
                mode,
            )
        threading.Thread(target=target, args=args, daemon=True).start()
    except Exception as exc:  # noqa: BLE001
        runtime.SEPARATE_LOCK.release()
        return runtime.json_error(f"无法启动分离任务：{exc}", 500)

    return jsonify({"task_id": task_id}), 202


@bp.post("/api/clips/<clip_id>/vocal-split")
def api_vocal_split(clip_id: str):
    """把再平衡里的人声 stem 再拆成主唱 / 和声。"""
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    remix = runtime.query_one(
        "SELECT * FROM remixes WHERE clip_id = ?", (clip_id,)
    )
    remix_id: str | None = None
    if remix is not None:
        stems = json.loads(remix["stems"])
        if any(stem.get("stem") in {"lead", "backing"} for stem in stems):
            return runtime.json_error("已经拆分过主唱 / 和声", 400)
        vocals = next(
            (
                stem
                for stem in stems
                if stem.get("stem") == "vocals"
                or "人声" in str(stem.get("label") or "")
            ),
            None,
        )
        if vocals is None:
            return runtime.json_error("当前再平衡里没有可拆分的人声分轨", 400)
        vocals_asset = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (str(vocals.get("asset_id") or ""),)
        )
        remix_id = remix["id"]
    else:
        vocals_asset = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
        )
        if vocals_asset is None:
            return runtime.json_error("片段素材不存在", 404)
        hint = " ".join(
            [
                str(vocals_asset["filename"] or ""),
                str(
                    vocals_asset["stem_role"]
                    if "stem_role" in vocals_asset.keys()
                    else ""
                ),
                str(clip["name"] or ""),
            ]
        ).lower()
        if "vocals" not in hint and "人声" not in hint and "vocal" not in hint:
            return runtime.json_error("这个片段不是人声轨，无法拆分主唱 / 和声", 400)
    if vocals_asset is None or not Path(vocals_asset["path"]).exists():
        return runtime.json_error("人声分轨素材不存在", 404)

    data = request.get_json(silent=True) or {}
    task_project_id = int(runtime.active_project()["id"])
    engine = str(data.get("engine") or "uvr").strip().lower()
    if engine not in {"uvr", "pymss"}:
        return runtime.json_error("不支持的人声拆分引擎")
    model = str(data.get("model") or runtime.VOCAL_SPLIT_MODELS[0]["id"])
    if not runtime.vocal_split_model_allowed(model, engine):
        return runtime.json_error("不支持的人声拆分模型")

    if remix_id is None:
        cached = runtime.load_separation(vocals_asset["id"], "vocal-split", model)
        if cached:
            try:
                result = runtime._cached_separation_result(
                    clip,
                    vocals_asset,
                    cached,
                    "remix",
                    False,
                    "vocal-split",
                    model,
                )
                task_id = uuid.uuid4().hex
                with runtime.TASK_LOCK:
                    runtime.TASKS[task_id] = {
                        "id": task_id,
                        "status": "done",
                        "progress": 1.0,
                        "message": "已复用上次人声拆分结果",
                        "log": "",
                        "result": result,
                        "project_id": task_project_id,
                    }
                return jsonify({"task_id": task_id, "cached": True}), 202
            except Exception:  # noqa: BLE001
                runtime.execute(
                    "DELETE FROM separations WHERE source_asset_id = ? "
                    "AND engine = 'vocal-split' AND model = ?",
                    (vocals_asset["id"], model),
                )

    status = runtime.check_pymss() if engine == "pymss" else runtime.check_uvr()
    if not status.get("available"):
        engine_name = "PyMSS" if engine == "pymss" else "UVR"
        return runtime.json_error(
            f"{engine_name} 不可用：" + str(status.get("error") or "环境未就绪"), 400
        )
    if not runtime.SEPARATE_LOCK.acquire(blocking=False):
        return runtime.json_error("已有分离任务在运行，请稍候", 409)

    task_id = uuid.uuid4().hex
    with runtime.TASK_LOCK:
        runtime.TASKS[task_id] = {
            "id": task_id,
            "status": "queued",
            "progress": 0.0,
            "message": "排队中…",
            "log": "",
            "result": None,
            "project_id": task_project_id,
        }
    gpu_ready = bool(status.get("cuda") or status.get("onnx_cuda"))
    try:
        thread = threading.Thread(
            target=runtime._vocal_split_worker,
            args=(
                task_id,
                clip_id,
                remix_id,
                vocals_asset,
                model,
                "cuda" if gpu_ready else "cpu",
                engine,
            ),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        runtime.SEPARATE_LOCK.release()
        return runtime.json_error(f"无法启动人声拆分任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@bp.get("/api/tasks/<task_id>")
def api_task(task_id: str):
    task = runtime.TASKS.get(task_id)
    if task is None or not _task_in_active_project(task):
        return runtime.json_error("任务不存在", 404)
    status = task.get("status")
    return jsonify({
        key: task.get(key)
        for key in ("id", "status", "progress", "message", "log", "result")
    } | {"cancellable": status in {"queued", "running", "cancelling"}})


@bp.post("/api/tasks/<task_id>/cancel")
def api_cancel_task(task_id: str):
    task = runtime.TASKS.get(task_id)
    if task is None or not _task_in_active_project(task):
        return runtime.json_error("任务不存在", 404)
    runtime._cancel_task_async(task_id)
    return jsonify({"ok": True, "status": "cancelling"})


@bp.patch("/api/remixes/<remix_id>")
def api_update_remix(remix_id: str):
    remix = runtime.query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
    if remix is None:
        return runtime.json_error("再平衡记录不存在", 404)
    clip = runtime.query_one(
        "SELECT * FROM clips WHERE id = ?", (remix["clip_id"],)
    )
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    current_asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
    )
    if current_asset is None:
        return runtime.json_error("混音素材不存在", 404)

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
    output = runtime.ASSET_DIR / f"{output_id}.wav"
    try:
        args = runtime.remix_args(stems, gains, output)
    except ValueError as exc:
        return runtime.json_error(str(exc))

    started = time.perf_counter()
    result = subprocess.run(
        args, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )
    elapsed = time.perf_counter() - started
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        return runtime.json_error(
            "再平衡渲染失败：" + (tail[-1] if tail else "未知错误"), 500
        )

    base = runtime.safe_file_stem(current_asset["filename"])
    if base.endswith("_再平衡"):
        base = base[:-len("_再平衡")]
    mix_asset = runtime.add_asset(
        output,
        f"{base}_再平衡.wav",
        current_asset["project_id"],
        asset_id=output_id,
    )
    runtime.execute(
        "UPDATE remixes SET gains = ?, mix_asset_id = ? WHERE id = ?",
        (json.dumps(gains), mix_asset["id"], remix_id),
    )
    runtime.execute(
        "UPDATE clips SET asset_id = ? WHERE id = ?",
        (mix_asset["id"], clip["id"]),
    )
    runtime.delete_asset_if_unused(current_asset["id"])
    row = runtime.query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
    return jsonify({
        "remix": runtime.serialize_remix(row),
        "asset": mix_asset,
        "command": runtime.format_command(args),
        "elapsed": round(elapsed, 2),
    })


@bp.post("/api/clips/<clip_id>/ai-denoise")
def api_ai_denoise(clip_id: str):
    if runtime.query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return runtime.json_error("片段不存在", 404)
    status = runtime.denoise.status()
    if not status.get("available"):
        return runtime.json_error(
            "DeepFilterNet 未安装：请先在工具页下载 AI 降噪工具", 400
        )
    return runtime._start_feature_task(
        "准备 AI 降噪…",
        runtime._clip_ai_worker,
        (clip_id, "denoise"),
        int(runtime.active_project()["id"]),
    )


@bp.post("/api/clips/<clip_id>/master")
def api_master_clip(clip_id: str):
    if runtime.query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return runtime.json_error("片段不存在", 404)
    status = runtime.mastering.status()
    if not status.get("available"):
        return runtime.json_error(
            "Matchering 未安装：请先在工具页下载母带工具", 400
        )
    upload = request.files.get("reference")
    if upload is None:
        return runtime.json_error("请选择参考音频文件")
    reference_dir = runtime.tools_runtime.TEMP_DIR / "references"
    reference_dir.mkdir(parents=True, exist_ok=True)
    suffix = Path(upload.filename or "reference.wav").suffix or ".wav"
    if suffix.lower() not in {
        ".wav", ".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".aiff", ".aif", ".wma"
    }:
        return runtime.json_error("参考音频格式不支持")
    reference = reference_dir / f"{uuid.uuid4().hex}{suffix}"
    upload.save(reference)
    if reference.stat().st_size == 0:
        reference.unlink(missing_ok=True)
        return runtime.json_error("参考音频是空文件")
    return runtime._start_feature_task(
        "准备参考母带…",
        runtime._clip_ai_worker,
        (clip_id, "master", str(reference)),
        int(runtime.active_project()["id"]),
    )


@bp.post("/api/clips/<clip_id>/transcribe")
def api_transcribe_clip(clip_id: str):
    if runtime.query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return runtime.json_error("片段不存在", 404)
    status = runtime.transcribe.status()
    if not status.get("available"):
        return runtime.json_error(
            "faster-whisper 未安装：请先在工具页下载歌词识别工具", 400
        )
    data = request.get_json(silent=True) or {}
    model = str(data.get("model") or "small")
    language = str(data.get("language") or "")
    return runtime._start_feature_task(
        "准备歌词识别…",
        runtime._transcribe_worker,
        (clip_id, model, language),
        int(runtime.active_project()["id"]),
    )


@bp.post("/api/clips/<clip_id>/music-analysis")
def api_music_analysis(clip_id: str):
    if runtime.query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return runtime.json_error("片段不存在", 404)
    status = runtime.analysis.status()
    if not status.get("available"):
        return runtime.json_error(
            "Librosa 未安装：请先在工具页下载音乐分析工具", 400
        )
    return runtime._start_feature_task(
        "准备音乐分析…",
        runtime._music_analysis_worker,
        (clip_id,),
        int(runtime.active_project()["id"]),
    )
