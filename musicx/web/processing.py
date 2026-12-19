"""Effect-rack, batch-processing, and favorite routes."""

from __future__ import annotations

import json
import math
import threading
import uuid

from flask import Blueprint, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_processing", __name__)
FAVORITES_KEY = "fx_favorites"


def _reject_foreign_clips(raw_ids: list) -> object | None:
    project_id = int(runtime.active_project()["id"])
    for raw_id in raw_ids:
        row = runtime.query_one(
            "SELECT t.project_id FROM clips c JOIN tracks t ON t.id = c.track_id "
            "WHERE c.id = ?",
            (str(raw_id),),
        )
        if row is not None and int(row["project_id"]) != project_id:
            return runtime.json_error("片段不属于当前项目", 404)
    return None


def load_favorites() -> list[dict]:
    row = runtime.query_one(
        "SELECT value FROM app_state WHERE key = ?", (FAVORITES_KEY,)
    )
    if row is None:
        return []
    try:
        data = json.loads(row["value"])
    except (TypeError, ValueError):
        return []
    return data if isinstance(data, list) else []


def save_favorites(items: list[dict]) -> None:
    runtime.execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)",
        (FAVORITES_KEY, json.dumps(items, ensure_ascii=False)),
    )


@bp.get("/api/operations")
def api_operations():
    return jsonify([
        {"id": key, **definition}
        for key, definition in runtime.OPERATIONS.items()
    ])


@bp.get("/api/favorites")
def api_get_favorites():
    return jsonify(runtime.load_favorites())


@bp.post("/api/favorites")
def api_create_favorite():
    data = request.get_json(silent=True) or {}
    steps = data.get("steps")
    if not isinstance(steps, list) or not steps:
        return runtime.json_error("效果链是空的")
    try:
        chain = runtime.build_chain(steps)
    except ValueError as exc:
        return runtime.json_error(str(exc))
    if not chain:
        return runtime.json_error("效果链没有可执行的处理（可能全部被旁通）")

    item = {
        "id": uuid.uuid4().hex,
        "name": str(data.get("name") or "").strip() or "未命名收藏",
        "steps": steps,
        "created_at": runtime.now_iso(),
    }
    items = runtime.load_favorites()
    items.insert(0, item)
    runtime.save_favorites(items)
    return jsonify(item), 201


@bp.delete("/api/favorites/<favorite_id>")
def api_delete_favorite(favorite_id: str):
    items = runtime.load_favorites()
    remaining = [item for item in items if item.get("id") != favorite_id]
    if len(remaining) == len(items):
        return runtime.json_error("收藏不存在", 404)
    runtime.save_favorites(remaining)
    return jsonify({"ok": True})


@bp.post("/api/clips/<clip_id>/process/preview")
def api_process_preview(clip_id: str):
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        if isinstance(data.get("steps"), list):
            chain = runtime.build_chain(data["steps"])
        else:
            operation = str(data.get("operation") or "")
            values = runtime.resolve_params(operation, data.get("params") or {})
            chain = runtime.effect_chain(operation, values)
        args = runtime.process_args(
            clip, chain, runtime.EXPORT_DIR / "process_preview.wav"
        )
    except ValueError as exc:
        return runtime.json_error(str(exc))
    return jsonify({"command": runtime.format_command(args)})


@bp.post("/api/clips/<clip_id>/process")
def api_process_clip(clip_id: str):
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        if isinstance(data.get("steps"), list):
            if not data["steps"]:
                return runtime.json_error("效果链是空的")
            chain = runtime.build_chain(data["steps"])
            label = "效果链"
        else:
            operation = str(data.get("operation") or "")
            definition = runtime.OPERATIONS.get(operation)
            if definition is None:
                return runtime.json_error("未知的处理方式")
            values = runtime.resolve_params(operation, data.get("params") or {})
            chain = runtime.effect_chain(operation, values)
            label = definition["label"]
    except ValueError as exc:
        return runtime.json_error(str(exc))
    if not chain:
        return runtime.json_error("效果链没有可执行的处理（可能全部被旁通）")

    try:
        return jsonify(runtime.process_clip_chain(clip, chain, label))
    except LookupError as exc:
        return runtime.json_error(str(exc), 404)
    except RuntimeError as exc:
        return runtime.json_error(str(exc), 500)


@bp.post("/api/clips/<clip_id>/rack")
def api_clip_rack(clip_id: str):
    """Apply the rack from the source asset so repeated requests stay idempotent."""
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    steps = data.get("steps")
    if steps is None:
        steps = []
    if not isinstance(steps, list):
        return runtime.json_error("效果机架格式不正确")
    revision = data.get("revision")
    if revision is not None:
        try:
            revision = float(revision)
        except (TypeError, ValueError):
            return runtime.json_error("机架版本号不合法")
    session_id = str(data.get("session_id") or "")[:128]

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
        return jsonify(
            runtime.apply_clip_rack(
                clip,
                cleaned,
                revision=revision,
                session_id=session_id,
            )
        )
    except LookupError as exc:
        return runtime.json_error(str(exc), 404)
    except ValueError as exc:
        return runtime.json_error(str(exc))
    except RuntimeError as exc:
        return runtime.json_error(str(exc), 500)


@bp.post("/api/clips/loudness-match")
def api_loudness_match():
    """把选中片段批量匹配到目标 LUFS。"""
    if not runtime.has_filter("ebur128"):
        return runtime.json_error("当前 FFmpeg 不支持响度测量", 501)
    data = request.get_json(silent=True) or {}
    clip_ids = data.get("clip_ids")
    if not isinstance(clip_ids, list) or not clip_ids:
        return runtime.json_error("请选择要匹配的片段")
    foreign = _reject_foreign_clips(clip_ids)
    if foreign is not None:
        return foreign
    try:
        target = float(data.get("target_lufs"))
    except (TypeError, ValueError):
        return runtime.json_error("目标响度不合法")
    if not -30.0 <= target <= -5.0:
        return runtime.json_error("目标响度需在 -30 到 -5 LUFS 之间")

    results: list[dict] = []
    failures: list[dict] = []
    for raw_id in clip_ids:
        clip_id = str(raw_id)
        clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            failures.append({"clip_id": clip_id, "error": "片段不存在"})
            continue
        asset = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
        )
        if asset is None:
            failures.append({
                "clip_id": clip_id,
                "error": "片段引用的素材不存在",
            })
            continue
        measured = runtime.measure_lufs(clip, asset)
        if measured is None:
            failures.append({
                "clip_id": clip_id,
                "error": "无法测量响度（可能是静音）",
            })
            continue
        gain = max(-24.0, min(24.0, round(target - measured, 2)))
        try:
            if abs(gain) < 0.05:
                item = {
                    "clip": runtime.serialize_clip(clip),
                    "asset": runtime.serialize_asset(asset),
                    "command": "",
                    "elapsed": 0,
                }
            else:
                item = runtime.process_clip_chain(
                    clip, [f"volume={gain:.2f}dB"], "响度匹配"
                )
            item["clip_id"] = clip_id
            item["measured_lufs"] = round(measured, 2)
            item["gain_db"] = gain
            results.append(item)
        except (LookupError, RuntimeError) as exc:
            failures.append({"clip_id": clip_id, "error": str(exc)})

    if not results:
        message = failures[0]["error"] if failures else "没有可匹配的片段"
        return runtime.json_error(message, 500)
    return jsonify({
        "target_lufs": target,
        "results": results,
        "failures": failures,
    })


@bp.post("/api/clips/<clip_id>/spectral-repair")
def api_spectral_repair(clip_id: str):
    """在频谱视图中对选定时间 × 频率区域做窄带衰减修复。"""
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    if not runtime.has_filter("equalizer"):
        return runtime.json_error("当前 FFmpeg 不支持频谱修复", 501)

    data = request.get_json(silent=True) or {}
    try:
        start = float(data.get("start"))
        end = float(data.get("end"))
        low = float(data.get("low_hz"))
        high = float(data.get("high_hz"))
        gain = float(data.get("gain_db", -36))
    except (TypeError, ValueError):
        return runtime.json_error("参数不合法")

    length = float(clip["src_out"]) - float(clip["src_in"])
    start = max(0.0, min(length, start))
    end = max(start, min(length, end))
    if end - start < 0.01:
        return runtime.json_error("选择的时间范围太小")

    asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
    )
    sample_rate = (
        float(asset["sample_rate"]) if asset and asset["sample_rate"] else 48000.0
    )
    nyquist = sample_rate / 2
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
        return jsonify(runtime.process_clip_chain(clip, chain, "频谱修复"))
    except LookupError as exc:
        return runtime.json_error(str(exc), 404)
    except RuntimeError as exc:
        return runtime.json_error(str(exc), 500)


@bp.post("/api/clips/stretch")
def api_stretch_clips():
    """按比例伸缩片段时长，使用 atempo 保持音高。"""
    data = request.get_json(silent=True) or {}
    clip_ids = data.get("clip_ids")
    if not isinstance(clip_ids, list) or not clip_ids:
        return runtime.json_error("请选择要伸缩的片段")
    foreign = _reject_foreign_clips(clip_ids)
    if foreign is not None:
        return foreign
    try:
        factor = float(data.get("factor"))
    except (TypeError, ValueError):
        return runtime.json_error("伸缩比例不合法")
    if not 0.25 <= factor <= 4.0:
        return runtime.json_error("伸缩比例需在 25%–400% 之间")
    chain = runtime.stretch_chain(factor)
    if not chain:
        return runtime.json_error("伸缩比例没有变化")

    label = f"伸缩{round(factor * 100)}"
    results: list[dict] = []
    failures: list[dict] = []
    for raw_id in clip_ids:
        clip_id = str(raw_id)
        clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            failures.append({"clip_id": clip_id, "error": "片段不存在"})
            continue
        try:
            item = runtime.process_clip_chain(clip, chain, label)
            item["clip_id"] = clip_id
            results.append(item)
        except (LookupError, RuntimeError) as exc:
            failures.append({"clip_id": clip_id, "error": str(exc)})

    if not results:
        message = failures[0]["error"] if failures else "没有可伸缩的片段"
        return runtime.json_error(message, 500)
    return jsonify({"results": results, "failures": failures})


@bp.post("/api/clips/process-batch")
def api_process_batch():
    data = request.get_json(silent=True) or {}
    clip_ids = data.get("clip_ids")
    if not isinstance(clip_ids, list) or not clip_ids:
        return runtime.json_error("请选择要处理的片段")
    foreign = _reject_foreign_clips(clip_ids)
    if foreign is not None:
        return foreign
    steps = data.get("steps")
    if not isinstance(steps, list) or not steps:
        return runtime.json_error("效果链是空的")
    try:
        chain = runtime.build_chain(steps)
    except ValueError as exc:
        return runtime.json_error(str(exc))
    if not chain:
        return runtime.json_error("效果链没有可执行的处理（可能全部被旁通）")

    project_id = int(runtime.active_project()["id"])
    task_id = runtime._new_task(
        f"排队处理 {len(clip_ids)} 个片段…",
        project_id=project_id,
    )
    try:
        threading.Thread(
            target=runtime._batch_process_worker,
            args=(task_id, [str(item) for item in clip_ids], chain),
            daemon=True,
        ).start()
    except Exception as exc:  # noqa: BLE001
        return runtime.json_error(f"无法启动批量处理：{exc}", 500)
    return jsonify({"task_id": task_id}), 202
