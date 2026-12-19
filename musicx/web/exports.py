"""Audio export worker and download routes."""

from __future__ import annotations

import math
import re
import threading
import time
from datetime import datetime
from pathlib import Path

from flask import Blueprint, jsonify, request, send_from_directory

from musicx.web.runtime import runtime


bp = Blueprint("musicx_exports", __name__)


def _export_worker(
    task_id: str, project_id: int, options: dict, payload: dict
) -> None:
    """后台渲染导出，通过 -progress 汇报百分比。"""
    output: Path | None = None
    try:
        project = runtime.query_one(
            "SELECT * FROM projects WHERE id = ?", (project_id,)
        )
        if project is None:
            raise RuntimeError("导出前项目已被删除")

        fmt = options["format"]
        spec = runtime.EXPORT_FORMATS[fmt]
        base = re.sub(
            r'[\\/:*?"<>|]+', "_", str(payload.get("filename") or "").strip()
        )[:80]
        if not base:
            base = f"mix_{datetime.now():%Y%m%d_%H%M%S}"
        name = f"{base}.{spec['ext']}"
        counter = 2
        while (runtime.EXPORT_DIR / name).exists():
            name = f"{base}_{counter}.{spec['ext']}"
            counter += 1
        output = runtime.EXPORT_DIR / name

        render_result = runtime.build_render(
            output, options=options, project_id=project_id
        )
        if render_result["clip_count"] == 0:
            raise ValueError("时间线为空，无法导出")

        lyrics = runtime.load_lyrics(project_id)
        has_lyrics = bool(lyrics["lines"]) or any(
            lane.get("lines") for lane in lyrics.get("lanes") or []
        )
        lyric_fmt = str(lyrics["export_format"] or "lrc").lower()
        if lyric_fmt not in runtime.LYRIC_FORMATS:
            lyric_fmt = "lrc"
        lyric_text = (
            runtime.lyric_export_text(lyrics, lyric_fmt) if has_lyrics else ""
        )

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
            metadata.extend([
                "-metadata", f"lyrics={lyric_text}",
                "-metadata", f"comment={lyric_text}",
            ])

        args = render_result["args"][:]
        args[1:1] = ["-progress", "pipe:1", "-nostats"]
        if metadata:
            args[-1:-1] = metadata

        duration = max(0.01, float(render_result["duration"] or 0.0))
        started = time.perf_counter()
        runtime._set_task(task_id, status="running", message="正在渲染 0%")
        process = runtime.subprocess.Popen(
            args,
            stdout=runtime.subprocess.PIPE,
            stderr=runtime.subprocess.STDOUT,
        )
        runtime._set_task(task_id, process=process)
        assert process.stdout is not None
        last_pct = -1
        for line in runtime._iter_process_lines(process.stdout):
            if runtime._task_cancelled(task_id):
                runtime._terminate_process(process)
                break
            if line.startswith("out_time="):
                try:
                    hours, minutes, seconds = line.split("=", 1)[1].split(":")
                    current = (
                        int(hours) * 3600 + int(minutes) * 60 + float(seconds)
                    )
                except ValueError:
                    continue
                pct = int(min(0.99, current / duration) * 100)
                if pct != last_pct:
                    last_pct = pct
                    runtime._set_task(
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
            runtime._append_task_log(task_id, line)

        process.wait()
        elapsed = time.perf_counter() - started
        if runtime._task_cancelled(task_id):
            try:
                output.unlink(missing_ok=True)
            except OSError:
                pass
            runtime._set_task(
                task_id, status="cancelled", message="已取消", process=None
            )
            return
        if process.returncode != 0:
            with runtime.TASK_LOCK:
                task = runtime.TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError("渲染失败：" + (tail[-1] if tail else "未知错误"))

        lyrics_file = None
        if bool(payload.get("export_lyrics")) and has_lyrics:
            lfmt = str(payload.get("lyrics_format") or lyric_fmt).lower()
            if lfmt not in runtime.LYRIC_FORMATS:
                lfmt = "lrc"
            lname = runtime._lyrics_filename(lyrics, lfmt)
            lstem = Path(lname).stem
            lcounter = 2
            while (runtime.EXPORT_DIR / lname).exists():
                lname = f"{lstem}_{lcounter}.{lfmt}"
                lcounter += 1
            (runtime.EXPORT_DIR / lname).write_text(
                runtime.lyric_export_text(lyrics, lfmt), encoding="utf-8"
            )
            lyrics_file = lname

        runtime._set_task(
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
                "duration": render_result["duration"],
                "command": render_result["command"],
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
        runtime._set_task(
            task_id, status="error", message=str(exc)[:400], process=None
        )
    finally:
        runtime.EXPORT_LOCK.release()


@bp.post("/api/export")
def api_export():
    """导出音频缩混，支持多种格式并可选嵌入歌词。"""
    project = runtime.active_project()
    data = request.get_json(silent=True) or {}

    fmt = str(data.get("format") or "wav").lower()
    if fmt not in runtime.EXPORT_FORMATS:
        return runtime.json_error("不支持的导出格式")
    spec = runtime.EXPORT_FORMATS[fmt]

    try:
        sample_rate = int(
            data.get("sample_rate") or project["sample_rate"] or 48000
        )
        channels = int(data.get("channels") or project["channels"] or 2)
        bit_depth = int(data.get("bit_depth") or project["bit_depth"] or 16)
        bitrate = int(data.get("bitrate") or 320)
    except (TypeError, ValueError):
        return runtime.json_error("导出参数不合法")
    if sample_rate not in runtime.EXPORT_SAMPLE_RATES:
        sample_rate = int(project["sample_rate"] or 48000)
    channels = 1 if channels == 1 else 2
    if fmt == "flac":
        bit_depth = 24 if bit_depth >= 24 else 16
    elif fmt != "wav":
        bit_depth = 16
    if bit_depth not in {16, 24, 32}:
        bit_depth = 16
    if bitrate not in runtime.EXPORT_BITRATES:
        bitrate = 320
    try:
        master_volume = float(data.get("master_volume", 1.0))
    except (TypeError, ValueError):
        master_volume = 1.0
    if not (0.0 <= master_volume <= 1.5):
        master_volume = 1.0

    options = {
        "format": fmt,
        "sample_rate": sample_rate,
        "channels": channels,
        "bit_depth": bit_depth,
        "bitrate": bitrate,
        "master_volume": master_volume,
    }
    # 可选：仅导出循环区间。无效范围直接拒绝，不能在渲染层静默退回整曲。
    if "range_start" in data or "range_end" in data:
        try:
            range_start = float(data.get("range_start"))
            range_end = float(data.get("range_end"))
        except (TypeError, ValueError):
            return runtime.json_error("循环区间参数不合法")
        if (
            not math.isfinite(range_start)
            or not math.isfinite(range_end)
            or range_start < 0
            or range_end <= range_start + 0.01
        ):
            return runtime.json_error("循环区间参数不合法")
        timeline_duration = float(
            runtime.build_render(project_id=project["id"])["duration"]
        )
        overlap = max(0.0, min(range_end, timeline_duration) - range_start)
        if overlap <= 0.01:
            return runtime.json_error("循环区间不在项目时间线内")
        options["range_start"] = range_start
        options["range_end"] = range_end
    if not runtime.EXPORT_LOCK.acquire(blocking=False):
        return runtime.json_error("已有导出任务在运行，请稍候", 409)

    task_id = runtime._new_task("排队导出…", project_id=project["id"])
    try:
        thread = threading.Thread(
            target=runtime._export_worker,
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
        runtime.EXPORT_LOCK.release()
        return runtime.json_error(f"无法启动导出任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@bp.get("/api/exports/<path:filename>")
def api_export_file(filename: str):
    return send_from_directory(runtime.EXPORT_DIR, filename, conditional=True)
