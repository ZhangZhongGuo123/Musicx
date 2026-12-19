"""Lyrics storage, import, and export routes."""

from __future__ import annotations

import json
from pathlib import Path

from flask import Blueprint, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_lyrics", __name__)


def load_lyrics(project_id: int) -> dict:
    row = runtime.query_one("SELECT * FROM lyrics WHERE project_id = ?", (project_id,))
    if row is None:
        project = runtime.query_one("SELECT name FROM projects WHERE id = ?", (project_id,))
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
    lines = runtime.parse_lyric_lines(row["lines"])
    lanes = runtime.parse_lyric_lanes(
        row["lanes"] if "lanes" in row.keys() else "[]"
    )
    if not lanes and lines:
        lanes = [runtime.default_lyric_lane(lines)]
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
    if export_format not in runtime.LYRIC_FORMATS:
        export_format = "lrc"
    raw_lanes = data.get("lanes")
    if raw_lanes is None:
        raw_lanes = data.get("lines") or []
        lanes = [
            runtime.default_lyric_lane(
                runtime.parse_lyric_lines(json.dumps(raw_lanes))
            )
        ]
    else:
        lanes = runtime.parse_lyric_lanes(json.dumps(raw_lanes))
    primary = lanes[0]["lines"] if lanes else []
    runtime.execute(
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
            runtime.now_iso(),
        ),
    )
    return load_lyrics(project_id)


@bp.get("/api/lyrics")
def api_get_lyrics():
    project = runtime.active_project()
    return jsonify(runtime.load_lyrics(project["id"]))


@bp.put("/api/lyrics")
def api_put_lyrics():
    project = runtime.active_project()
    data = request.get_json(silent=True) or {}
    return jsonify(runtime.save_lyrics(project["id"], data))


def _looks_binary_lyric(raw: bytes) -> bool:
    """判断歌词文件是不是加密/二进制格式（官方 KRC、QRC 等）。"""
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


@bp.post("/api/lyrics/import")
def api_import_lyrics():
    project = runtime.active_project()
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return runtime.json_error("请选择歌词文件")
    raw = upload.read()
    if len(raw) > 2 * 1024 * 1024:
        return runtime.json_error("歌词文件过大")
    if _looks_binary_lyric(raw):
        return runtime.json_error(
            "这个歌词文件是加密或二进制的（官方 KRC/QRC 常见），无法直接解析。"
            "请导出成 LRC 或 SRT 后再导入。"
        )
    text = runtime.decode_lyric_bytes(raw)
    parsed = runtime.parse_lyrics_text(text)
    extension = Path(upload.filename).suffix.lower().lstrip(".")
    detected = runtime.detect_lyric_format(text)
    if detected in ("lrc", "srt"):
        export_format = detected
    elif extension in runtime.LYRIC_FORMATS:
        export_format = extension
    else:
        export_format = "lrc"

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
    lanes = runtime.split_lyric_lanes(parsed["lines"])
    saved = runtime.save_lyrics(project["id"], {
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


@bp.post("/api/lyrics/export")
def api_export_lyrics():
    project = runtime.active_project()
    data = request.get_json(silent=True) or {}
    fmt = str(data.get("format") or "lrc").lower()
    if fmt not in runtime.LYRIC_FORMATS:
        return runtime.json_error("不支持的歌词格式")
    lyrics = runtime.load_lyrics(project["id"])
    has_lyrics = bool(lyrics["lines"]) or any(
        lane.get("lines") for lane in lyrics.get("lanes") or []
    )
    if not has_lyrics:
        return runtime.json_error("还没有歌词内容")
    return jsonify({
        "filename": runtime._lyrics_filename(lyrics, fmt),
        "format": fmt,
        "content": runtime.lyric_export_text(lyrics, fmt),
    })
