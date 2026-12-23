"""Asset upload, waveform, spectrum, and deletion routes."""

from __future__ import annotations

import json
import re
import shutil
import uuid
from pathlib import Path

from flask import Blueprint, Response, abort, current_app, jsonify, request, send_file

from musicx.features import spectra
from musicx.web.runtime import runtime


bp = Blueprint("musicx_assets", __name__)


@bp.get("/api/upload/config")
def api_upload_config():
    """暴露上传上限与分片大小，前端据此预校验并决定直传还是分片。"""
    return jsonify({
        "chunk_size": int(current_app.config["UPLOAD_CHUNK_SIZE"]),
        "max_request_bytes": int(current_app.config["MAX_CONTENT_LENGTH"]),
        "max_total_bytes": int(current_app.config["MAX_TOTAL_UPLOAD_BYTES"]),
    })


def _upload_temp_dir(upload_id: str) -> Path:
    return runtime.ASSET_DIR / ".uploads" / upload_id


def _parse_chunk_meta():
    upload_id = str(request.form.get("upload_id") or "")
    if not re.fullmatch(r"[a-f0-9]{16,64}", upload_id):
        return None, None, None, "上传会话标识不合法"
    try:
        index = int(request.form.get("chunk_index"))
        total = int(request.form.get("total_chunks"))
    except (TypeError, ValueError):
        return None, None, None, "分片序号不合法"
    if total < 1 or total > 4096 or not 0 <= index < total:
        return None, None, None, "分片序号超出范围"
    return upload_id, index, total, None


@bp.post("/api/uploads/chunk")
def api_upload_chunk():
    """接收单个分片；允许同序号重传（覆盖），避免弱网重试后整段作废。"""
    upload_id, index, total, error = _parse_chunk_meta()
    if error:
        return runtime.json_error(error, 400)
    upload = request.files.get("file")
    if upload is None:
        return runtime.json_error("没有收到分片", 400)

    folder = _upload_temp_dir(upload_id)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{index}.part"
    target.write_bytes(upload.read())
    received = sum(item.stat().st_size for item in folder.glob("*.part"))
    max_total = int(current_app.config["MAX_TOTAL_UPLOAD_BYTES"])
    if received > max_total:
        shutil.rmtree(folder, ignore_errors=True)
        return runtime.json_error(
            f"文件超过上限（{round(max_total / 1024 / 1024)} MB）", 413
        )
    return jsonify({
        "ok": True,
        "upload_id": upload_id,
        "chunk_index": index,
        "total_chunks": total,
        "received_bytes": received,
    })


@bp.post("/api/uploads/complete")
def api_upload_complete():
    """把分片按序流式拼成完整文件，再走与原直传完全一致的抽音轨/登记流程。"""
    data = request.get_json(silent=True) or {}
    upload_id = str(data.get("upload_id") or "")
    filename = str(data.get("filename") or "").strip()
    if not re.fullmatch(r"[a-f0-9]{16,64}", upload_id) or not filename:
        return runtime.json_error("上传参数不合法", 400)
    try:
        total = int(data.get("total_chunks"))
    except (TypeError, ValueError):
        return runtime.json_error("分片总数不合法", 400)
    if total < 1 or total > 4096:
        return runtime.json_error("分片总数超出范围", 400)

    folder = _upload_temp_dir(upload_id)
    parts = [folder / f"{index}.part" for index in range(total)]
    if not all(part.is_file() for part in parts):
        return runtime.json_error("分片不完整，请重新上传", 400)

    suffix = Path(filename).suffix.lower() or ".bin"
    asset_id = uuid.uuid4().hex
    path = runtime.ASSET_DIR / f"{asset_id}{suffix}"
    max_total = int(current_app.config["MAX_TOTAL_UPLOAD_BYTES"])
    written = 0
    try:
        with path.open("wb") as out:
            for part in parts:
                with part.open("rb") as handle:
                    while True:
                        block = handle.read(1024 * 1024)
                        if not block:
                            break
                        written += len(block)
                        if written > max_total:
                            raise RuntimeError("文件超过上传上限")
                        out.write(block)
    except RuntimeError as exc:
        path.unlink(missing_ok=True)
        return runtime.json_error(str(exc), 413)
    finally:
        shutil.rmtree(folder, ignore_errors=True)
    return _register_asset(path, filename, asset_id)


@bp.delete("/api/uploads/<upload_id>")
def api_cancel_upload(upload_id: str):
    """用户取消上传或前端放弃时清理临时分片。"""
    if not re.fullmatch(r"[a-f0-9]{16,64}", upload_id):
        return runtime.json_error("上传会话标识不合法", 400)
    shutil.rmtree(_upload_temp_dir(upload_id), ignore_errors=True)
    return jsonify({"ok": True})


def _register_asset(path: Path, filename: str, asset_id: str):
    """视频抽音轨 + 登记素材 + 预热频谱，直传与分片上传共用。"""
    # 视频容器先抽音轨：data/ 只留音频，播放和解码都不用等整段画面。
    display_name = filename
    if runtime.media.is_video_name(filename):
        try:
            path = runtime.media.extract_audio_track(path, asset_id)
        except RuntimeError as exc:
            path.unlink(missing_ok=True)
            return runtime.json_error(str(exc))
        display_name = f"{Path(filename).stem}（视频音轨）{path.suffix}"

    try:
        asset = runtime.add_asset(
            path, display_name, runtime.active_project()["id"], asset_id=asset_id
        )
    except Exception as exc:  # noqa: BLE001
        path.unlink(missing_ok=True)
        return runtime.json_error(f"无法读取音频：{exc}")
    _prewarm_spectrum(asset, path)
    return jsonify(asset), 201


@bp.post("/api/assets")
def api_upload_asset():
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return runtime.json_error("没有收到文件")
    suffix = Path(upload.filename).suffix.lower() or ".bin"
    asset_id = uuid.uuid4().hex
    path = runtime.ASSET_DIR / f"{asset_id}{suffix}"
    upload.save(path)
    return _register_asset(path, upload.filename, asset_id)


def _prewarm_spectrum(asset: dict, path: Path) -> None:
    """上传成功后后台预热频谱图，切到频谱视图时通常已命中缓存。

    预热失败不能影响上传结果：所有异常都在这里吞掉，页面仍会在首次请求
    频谱时按原逻辑同步生成（失败则显示“频谱不可用”）。
    """
    if not asset or not asset.get("id"):
        return
    try:
        if not runtime.has_filter("showspectrumpic"):
            return
        spectra.start_spectrum_prewarm(
            asset_id=str(asset["id"]),
            source=path,
            spec_dir=runtime.SPEC_DIR,
            ffmpeg=runtime.FFMPEG,
            duration=float(asset.get("duration") or 0),
        )
    except Exception:  # noqa: BLE001 - 预热是尽力而为
        return


@bp.get("/api/assets/<asset_id>/file")
def api_asset_file(asset_id: str):
    row = runtime.query_one(
        "SELECT path, play_path FROM assets WHERE id = ?", (asset_id,)
    )
    if row is None:
        abort(404)
    return send_file(row["play_path"] or row["path"], conditional=True)


@bp.get("/api/assets/<asset_id>/peaks")
def api_asset_peaks(asset_id: str):
    row = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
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
        peaks = runtime.compute_peak_window(
            Path(row["path"]),
            start,
            end - start,
            min(4000, max(64, buckets)),
            int(row["sample_rate"]),
            normalize=False,
        )
        # 用整段素材的固定最大峰值做归一化，滚动时波形细节保持一致。
        if peaks:
            gain = runtime.asset_peak_gain(asset_id, Path(row["path"]))
            peaks = [round(min(1.0, value / gain), 3) for value in peaks]
        return jsonify(peaks)
    peak_path = runtime.PEAK_DIR / f"{asset_id}.json"
    marker = runtime.PEAK_DIR / f"{asset_id}.v2"
    if peak_path.exists() and marker.exists():
        return send_file(peak_path, mimetype="application/json")
    try:
        peaks = runtime.compute_peaks(Path(row["path"]), float(row["duration"]))
        runtime.write_peak_cache(asset_id, peaks)
        return jsonify(peaks)
    except Exception:  # noqa: BLE001
        if peak_path.exists():
            return send_file(peak_path, mimetype="application/json")
        return jsonify([])


@bp.get("/api/assets/<asset_id>/wave")
def api_asset_wave(asset_id: str):
    """波形金字塔元数据；长素材后台构建，首次请求返回 202。"""
    row = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    if not runtime.is_wave_cache_fresh(row):
        state = runtime.wave_build_state(asset_id)
        if state == "failed":
            return runtime.json_error("波形缓存生成失败", 500)
        runtime.start_wave_build(row)
        return jsonify({"asset_id": asset_id, "status": "building"}), 202
    meta = runtime.read_wave_meta(asset_id)
    if not meta:
        return runtime.json_error("波形缓存生成失败", 500)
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


@bp.get("/api/assets/<asset_id>/wave/level/<int:level>")
def api_asset_wave_level(asset_id: str, level: int):
    """按桶区间读取某一级的 min/max 数据（int16 交错，4 字节一桶）。"""
    row = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    meta = runtime.ensure_wave_cache(row)
    levels = (meta or {}).get("levels") or []
    if level < 0 or level >= len(levels):
        abort(404)
    info = levels[level]
    try:
        start = int(request.args.get("from", 0))
        count = int(request.args.get("count", 2048))
    except (TypeError, ValueError):
        return runtime.json_error("参数不合法")
    start = max(0, min(int(info["count"]), start))
    count = max(0, min(int(info["count"]) - start, min(count, 65536)))
    wave_path, _, _ = runtime.wave_paths(asset_id)
    try:
        with wave_path.open("rb") as handle:
            handle.seek(int(info["offset"]) + start * 4)
            data = handle.read(count * 4)
    except OSError:
        return runtime.json_error("波形缓存缺失", 500)
    response = Response(data, mimetype="application/octet-stream")
    response.headers["X-Bucket"] = str(info["bucket"])
    response.headers["X-From"] = str(start)
    response.headers["X-Count"] = str(len(data) // 4)
    response.headers["ETag"] = f'W"{meta["mtime"]}-{info["bucket"]}-{start}-{count}"'
    response.headers["Cache-Control"] = "public, max-age=600"
    return response


@bp.get("/api/assets/<asset_id>/spectrum")
def api_asset_spectrum(asset_id: str):
    """按素材生成频谱图并缓存，供时间线切换频谱视图使用。"""
    row = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)
    if not runtime.has_filter("showspectrumpic"):
        return runtime.json_error("当前 FFmpeg 不支持频谱图生成", 501)

    width, height = spectra.spectrum_size(
        float(row["duration"]) or 0.0,
        request.args.get("width", type=int),
        request.args.get("height", type=int) or 240,
    )
    target = spectra.spectrum_image_path(runtime.SPEC_DIR, asset_id, width, height)
    ok = spectra.ensure_spectrum_image(
        runtime.FFMPEG,
        row["path"],
        target,
        width,
        height,
        run=runtime.subprocess.run,
    )
    if not ok:
        return runtime.json_error("频谱图生成失败", 500)
    return send_file(target, mimetype="image/png", conditional=True)


@bp.delete("/api/assets/<asset_id>")
def api_delete_asset(asset_id: str):
    asset = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return runtime.json_error("素材不存在", 404)
    if runtime.query_one(
        "SELECT id FROM clips WHERE asset_id = ? LIMIT 1", (asset_id,)
    ):
        return runtime.json_error("素材正在被片段使用，请先删除相关片段", 400)
    for remix in runtime.query_all("SELECT * FROM remixes"):
        if any(stem["asset_id"] == asset_id for stem in json.loads(remix["stems"])):
            return runtime.json_error("素材属于再平衡分轨，无法删除", 400)
    # 只摘数据库行：撤销要能还原素材，物理文件交给存储清理回收。
    runtime.execute("DELETE FROM assets WHERE id = ?", (asset_id,))
    return jsonify({"ok": True, "reclaim": "storage-cleanup"})
