"""Asset upload, waveform, spectrum, and deletion routes."""

from __future__ import annotations

import hashlib
import json
import math
import re
import shutil
import uuid
from pathlib import Path

from flask import Blueprint, Response, abort, current_app, jsonify, request, send_file

from musicx.audio import pcm_slice
from musicx.features import spectra
from musicx.lyrics import embedded as embedded_subtitles
from musicx.lyrics.lyrics import LYRIC_LANE_NAMES, LYRIC_LANE_ORDER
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


def _lane_signature(lines: list[dict]) -> str:
    sample = json.dumps(
        [
            [
                round(float(item.get("time") or 0), 2),
                str(item.get("text") or "").strip(),
                len(item.get("words") or []),
            ]
            for item in lines[:40]
        ],
        ensure_ascii=False,
    )
    digest = hashlib.md5(sample.encode("utf-8")).hexdigest()
    return f"{len(lines)}:{digest}"


def _collect_embedded_lyrics(path: Path) -> tuple[dict, list[dict]] | None:
    """抽取内嵌字幕流与容器歌词标签并解析成多语言歌词轨；失败或无内嵌歌词返回 None。"""
    try:
        streams = embedded_subtitles.extract_embedded_lyric_sources(
            path, ffmpeg=runtime.FFMPEG, ffprobe=runtime.FFPROBE
        )
    except Exception:  # noqa: BLE001 - 内嵌歌词只是增强，不能影响音频上传
        return None
    if not streams:
        return None
    meta = {"title": "", "artist": "", "album": "", "offset_ms": 0}
    lanes: list[dict] = []
    signatures: set[str] = set()
    used_kinds: dict[str, int] = {}
    for stream in streams:
        text = str(stream.get("text") or "")
        if not text.strip():
            continue
        try:
            parsed = runtime.parse_lyrics_import(text)
        except Exception:  # noqa: BLE001 - 某条字幕流损坏时跳过，继续处理其它流
            continue
        parsed_meta = parsed.get("meta") or {}
        for key in meta:
            if not meta[key] and parsed_meta.get(key):
                meta[key] = parsed_meta[key]
        for lane in parsed.get("lanes") or []:
            lines = [
                line
                for line in (lane.get("lines") or [])
                if str(line.get("text") or "").strip()
            ]
            if not lines:
                continue
            kind = str(lane.get("kind") or "custom")
            base_name = str(lane.get("name") or "")
            if kind not in LYRIC_LANE_NAMES:
                kind = "custom"
            signature = _lane_signature(lines)
            if signature in signatures:
                continue
            signatures.add(signature)
            count = used_kinds.get(kind, 0)
            used_kinds[kind] = count + 1
            name = base_name or LYRIC_LANE_NAMES[kind]
            if count:
                tag = str(stream.get("title") or "").strip() or str(
                    stream.get("language") or ""
                ).strip()
                name = f"{name} · {tag}" if tag else f"{name} {count + 1}"
            lanes.append(
                {
                    "id": uuid.uuid4().hex[:8],
                    "name": name[:40],
                    "kind": kind,
                    "offset_ms": int(lane.get("offset_ms") or 0),
                    "lines": lines,
                }
            )
    if not lanes:
        return None
    # 单条轨（如中文 MP3 歌词标签）保留默认「原文」；多条并列时才按内容判语言分工
    if len(lanes) > 1:
        for lane in lanes:
            if lane["kind"] not in ("custom", "original"):
                continue
            inferred = runtime.classify_lyric_lane_kind(lane["lines"])
            if inferred != "custom" and inferred != lane["kind"]:
                lane["kind"] = inferred
                lane["name"] = LYRIC_LANE_NAMES[inferred]
        name_counts: dict[str, int] = {}
        for lane in lanes:
            base = lane["name"]
            seen = name_counts.get(base, 0)
            name_counts[base] = seen + 1
            if seen:
                lane["name"] = f"{base} {seen + 1}"[:40]
    lanes.sort(key=lambda lane: LYRIC_LANE_ORDER.get(lane["kind"], 3))
    return meta, lanes


def _store_embedded_lyrics(
    collected: tuple[dict, list[dict]], filename: str, project_id: int
) -> dict:
    """把提取到的内嵌歌词写入工程歌词；已有歌词时不覆盖。"""
    meta, lanes = collected
    existing = runtime.load_lyrics(project_id)
    has_existing = bool(existing.get("lines")) or any(
        lane.get("lines") for lane in (existing.get("lanes") or [])
    )
    saved = False
    if not has_existing:
        title = str(meta.get("title") or "").strip() or Path(filename).stem
        runtime.save_lyrics(
            project_id,
            {
                "title": title,
                "artist": meta.get("artist") or "",
                "album": meta.get("album") or "",
                "offset_ms": int(meta.get("offset_ms") or 0),
                "export_format": "lrc",
                "lanes": lanes,
            },
        )
        saved = True
    return {
        "saved": saved,
        "lines": sum(len(lane["lines"]) for lane in lanes),
        "lanes": [
            {"kind": lane["kind"], "name": lane["name"], "lines": len(lane["lines"])}
            for lane in lanes
        ],
    }


def _register_asset(path: Path, filename: str, asset_id: str):
    """视频抽音轨 + 登记素材 + 预热频谱，直传与分片上传共用。"""
    project_id = runtime.active_project()["id"]
    # 内嵌歌词（字幕流 / MP3·FLAC·M4A 歌词标签）必须在抽音轨删除原视频之前抽取
    collected_lyrics = _collect_embedded_lyrics(path)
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
            path, display_name, project_id, asset_id=asset_id
        )
    except Exception as exc:  # noqa: BLE001
        path.unlink(missing_ok=True)
        return runtime.json_error(f"无法读取音频：{exc}")
    _prewarm_spectrum(asset, path)
    if collected_lyrics:
        asset["embedded_lyrics"] = _store_embedded_lyrics(
            collected_lyrics, filename, project_id
        )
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


@bp.get("/api/assets/<asset_id>/pcm")
def api_asset_pcm(asset_id: str):
    """流式播放用的 PCM 切片：按帧号直接返回小端 float32 交错采样。

    大工程（53 轨 × 3 分钟）整轨解码要 3.7 GB 内存，浏览器放不下。播放引擎
    按长度约 4 秒的窗口取「素材秒」对应的绝对帧区间，每块只有几十 KB，
    用 WAV 直接 seek 读取；非 WAV 或特殊编码回退到 FFmpeg 窗口解码。

    参数：
      rate   目标采样率（默认素材采样率，限制 8000–192000）
      start  起点（帧，按 rate 计，接受小数，向下取整）
      count  帧数（上限 30 秒）
    响应：audio/f32le 原始小端 float32；X-Start/X-Count/X-Rate/X-Channels。
    没有查询参数时只返回可用元信息（JSON），方便调用方先探测。
    """
    row = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if row is None:
        abort(404)

    arg_rate = request.args.get("rate", type=int)
    arg_start = request.args.get("start", type=float)
    arg_count = request.args.get("count", type=int)
    if arg_rate is None and arg_start is None and arg_count is None:
        return jsonify({
            "asset_id": asset_id,
            "duration": float(row["duration"] or 0),
            "sample_rate": int(row["sample_rate"] or 48000),
            "channels": int(row["channels"] or 2),
            "max_seconds": pcm_slice.MAX_SLICE_SECONDS,
        })

    layout = pcm_slice.detect_wav_layout(Path(row["path"]))
    native_rate = int((layout.rate if layout else row["sample_rate"]) or 48000) or 48000
    native_channels = int((layout.channels if layout else row["channels"]) or 1) or 1
    rate = int(arg_rate or native_rate)
    if rate not in {8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000, 192000}:
        # 只接受常见采样率，避免任意值把 WAV 快速路径废掉
        rate = native_rate
    if arg_start is None:
        start = 0.0
    else:
        start = max(0.0, float(arg_start))
    if arg_start is not None and not math.isfinite(start):
        return runtime.json_error("起点不合法", 400)
    duration = float(row["duration"] or 0) or (
        (layout.total_frames / layout.rate) if layout else 0.0
    )
    total_frames = int(math.floor(duration * rate + 1e-6))
    first = min(total_frames, int(math.floor(start)))
    count = int(arg_count or 0)
    if count <= 0:
        count = int(round(4.0 * rate))
    count = pcm_slice.clamp_slice_frames(rate, count)
    count = min(count, max(0, total_frames - first))
    if count <= 0:
        response = Response(b"", mimetype="audio/f32le")
        response.headers["X-Start"] = str(first)
        response.headers["X-Count"] = "0"
        response.headers["X-Rate"] = str(rate)
        response.headers["X-Channels"] = str(native_channels)
        response.headers["Cache-Control"] = "public, max-age=600"
        return response

    payload = b""
    # 快速路径：目标采样率与声道和素材一致时，直接读磁盘 WAV 的 data 区
    if layout is not None and rate == layout.rate and layout.channels == native_channels:
        payload, frames = pcm_slice.read_wav_frames(Path(row["path"]), layout, first, count)
    else:
        source = row["play_path"] or row["path"]
        args = [
            runtime.FFMPEG, "-v", "error",
            "-ss", f"{first / rate:.6f}",
            "-t", f"{(count + 2) / rate:.6f}",
            "-i", source,
            "-map", "0:a",
            "-ac", str(native_channels),
            "-ar", str(rate),
            "-f", "f32le",
            "-",
        ]
        result = runtime.subprocess.run(args, capture_output=True)
        if result.returncode != 0:
            return runtime.json_error("PCM 切片解码失败", 500)
        payload = result.stdout[: (len(result.stdout) // (4 * native_channels)) * 4 * native_channels]
        frames = len(payload) // (4 * native_channels)
    payload = payload[: count * 4 * native_channels]
    frames = min(frames, count)
    response = Response(payload, mimetype="audio/f32le")
    response.headers["X-Start"] = str(first)
    response.headers["X-Count"] = str(frames)
    response.headers["X-Rate"] = str(rate)
    response.headers["X-Channels"] = str(native_channels)
    # 同一素材的窗口内容不会变，素材变更后靠 id/文件指纹失效；直接用长缓存减少重复读盘
    response.headers["Cache-Control"] = "public, max-age=3600"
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
