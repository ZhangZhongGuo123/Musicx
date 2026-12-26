"""内嵌字幕提取：上传视频/容器时探测字幕流并抽出文本，供歌词轨自动填充。

只处理文本字幕（ASS/SSA/SRT/WebVTT/mov_text 等）；PGS/DVD 位图字幕无法转成
文字，直接跳过。任何失败都返回空结果，不能影响媒体本身导入。
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

# ffmpeg 能转成 ASS/SRT 文本的字幕编码；hdmv_pgs_subtitle、dvd_subtitle 等位图字幕不在内
TEXT_SUBTITLE_CODECS = {
    "ass",
    "ssa",
    "subrip",
    "srt",
    "webvtt",
    "mov_text",
    "text",
    "microdvd",
    "jacosub",
    "sami",
    "realtext",
    "subviewer",
    "subviewer1",
    "vplayer",
    "mpl2",
    "pjs",
    "stl",
}
ASS_CODECS = {"ass", "ssa"}
MAX_STREAMS = 4
MAX_TEXT_BYTES = 2 * 1024 * 1024
PROBE_TIMEOUT = 15
EXTRACT_TIMEOUT = 30


def list_subtitle_streams(path: Path | str, ffprobe: str = "ffprobe") -> list[dict]:
    """列出容器里的字幕流（按副标题流顺序编号，供 0:s:<order> 使用）。"""
    command = [
        ffprobe,
        "-v",
        "error",
        "-select_streams",
        "s",
        "-show_entries",
        "stream=index,codec_name:stream_tags=language,title",
        "-of",
        "json",
        str(path),
    ]
    try:
        result = subprocess.run(command, capture_output=True, timeout=PROBE_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    try:
        payload = json.loads((result.stdout or b"{}").decode("utf-8", "replace"))
    except ValueError:
        return []
    streams: list[dict] = []
    for order, stream in enumerate(payload.get("streams") or []):
        if not isinstance(stream, dict):
            continue
        codec = str(stream.get("codec_name") or "").lower()
        tags = stream.get("tags") if isinstance(stream.get("tags"), dict) else {}
        streams.append(
            {
                "order": order,
                "index": stream.get("index"),
                "codec": codec,
                "language": str(tags.get("language") or "").strip(),
                "title": str(tags.get("title") or "").strip(),
                "text": codec in TEXT_SUBTITLE_CODECS,
            }
        )
    return streams


def extract_subtitle_text(
    path: Path | str, stream: dict, ffmpeg: str = "ffmpeg"
) -> str:
    """把指定字幕流抽成 ASS/SRT 文本；位图字幕或转码失败返回空串。"""
    codec = str(stream.get("codec") or "").lower()
    if codec not in TEXT_SUBTITLE_CODECS:
        return ""
    try:
        order = int(stream.get("order") or 0)
    except (TypeError, ValueError):
        return ""
    if codec in ASS_CODECS:
        target = ["-c:s", "ass", "-f", "ass"]
    else:
        target = ["-c:s", "srt", "-f", "srt"]
    command = [
        ffmpeg,
        "-v",
        "error",
        "-i",
        str(path),
        "-map",
        f"0:s:{order}",
        *target,
        "pipe:1",
    ]
    try:
        result = subprocess.run(command, capture_output=True, timeout=EXTRACT_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return ""
    if result.returncode != 0:
        return ""
    raw = (result.stdout or b"")[:MAX_TEXT_BYTES]
    return (
        raw.decode("utf-8-sig", "replace")
        .replace("\r\n", "\n")
        .replace("\r", "\n")
        .strip()
    )


def extract_embedded_subtitles(
    path: Path | str,
    ffmpeg: str = "ffmpeg",
    ffprobe: str = "ffprobe",
    limit: int = MAX_STREAMS,
) -> list[dict]:
    """提取容器内所有文本字幕流（最多 limit 条），返回含原文的流描述列表。"""
    extracted: list[dict] = []
    for stream in list_subtitle_streams(path, ffprobe):
        if not stream["text"]:
            continue
        if len(extracted) >= limit:
            break
        text = extract_subtitle_text(path, stream, ffmpeg)
        if text:
            extracted.append({**stream, "text": text})
    return extracted
