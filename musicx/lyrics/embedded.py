"""内嵌歌词提取：上传音视频时探测内嵌字幕流与容器歌词标签，供歌词轨自动填充。

- 字幕流：只处理文本字幕（ASS/SSA/SRT/WebVTT/mov_text 等）；PGS/DVD 位图字幕
  无法转成文字，直接跳过。
- 容器标签：MP3 的 ID3 歌词（USLT / TXXX，ffprobe 暴露为 format_tags）、FLAC/OGG
  的 LYRICS/UNSYNCEDLYRICS、M4A/MP4 的 lyrics 等；只接受带时间轴的文本
  （LRC / SRT / ASS / 网易云 JSON 行），纯文本歌词标签忽略。
任何失败都返回空结果，不能影响媒体本身导入。
"""

from __future__ import annotations

import json
import re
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
# 常规歌词标签键（小写）；其它标签只要内容看起来是带时间轴的歌词也会被采纳
LYRIC_TAG_KEYS = {
    "lyrics",
    "lyric",
    "unsyncedlyrics",
    "unsynced_lyrics",
    "syncedlyrics",
    "synced_lyrics",
    "synclyrics",
    "sync_lyrics",
    "lrc",
    "lyrics_lrc",
    "lyrics-unsynced",
    "lyrics-synced",
}
_TIMED_LYRIC_PATTERN = re.compile(
    r"\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]"
    r"|\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->"
    r"|^\s*\[\s*\d+\s*,\s*\d+\s*\]"
    r"|^\s*\{\s*\"t\"\s*:",
    re.M,
)
MAX_STREAMS = 4
MAX_TAGS = 4
MAX_SOURCES = 8
MAX_TEXT_BYTES = 2 * 1024 * 1024
PROBE_TIMEOUT = 15
EXTRACT_TIMEOUT = 30


def looks_like_timed_lyrics(text: str) -> bool:
    """内容是否带时间轴（LRC/SRT/ASS/网易云 JSON 行），纯文本歌词不算。"""
    value = str(text or "")
    if not value.strip():
        return False
    if "[Script Info]" in value or re.search(r"^\s*Dialogue:", value, re.M):
        return True
    return bool(_TIMED_LYRIC_PATTERN.search(value))


def _probe_payload(path: Path | str, ffprobe: str = "ffprobe") -> dict:
    """一次 ffprobe 同时取字幕流与全部标签（OGG 等把歌词放在音频流标签里）。"""
    command = [
        ffprobe,
        "-v",
        "error",
        "-show_entries",
        "format_tags:stream_tags:stream=index,codec_name,codec_type",
        "-of",
        "json",
        str(path),
    ]
    try:
        result = subprocess.run(command, capture_output=True, timeout=PROBE_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return {}
    if result.returncode != 0:
        return {}
    try:
        payload = json.loads((result.stdout or b"{}").decode("utf-8", "replace"))
    except ValueError:
        return {}
    return payload if isinstance(payload, dict) else {}


def _parse_streams(payload: dict) -> list[dict]:
    streams: list[dict] = []
    for stream in payload.get("streams") or []:
        if not isinstance(stream, dict):
            continue
        if str(stream.get("codec_type") or "").lower() != "subtitle":
            continue
        codec = str(stream.get("codec_name") or "").lower()
        tags = stream.get("tags") if isinstance(stream.get("tags"), dict) else {}
        streams.append(
            {
                "order": len(streams),
                "index": stream.get("index"),
                "codec": codec,
                "language": str(tags.get("language") or "").strip(),
                "title": str(tags.get("title") or "").strip(),
                "text": codec in TEXT_SUBTITLE_CODECS,
            }
        )
    return streams


def _parse_lyric_tags(payload: dict) -> list[dict]:
    tag_maps: list[dict] = []
    format_info = payload.get("format") if isinstance(payload.get("format"), dict) else {}
    if isinstance(format_info.get("tags"), dict):
        tag_maps.append(format_info["tags"])
    for stream in payload.get("streams") or []:
        if isinstance(stream, dict) and isinstance(stream.get("tags"), dict):
            tag_maps.append(stream["tags"])
    found: list[dict] = []
    seen_text: set[str] = set()
    for tags in tag_maps:
        for raw_key, raw_value in tags.items():
            if not isinstance(raw_value, str):
                continue
            text = raw_value.replace("\r\n", "\n").replace("\r", "\n").strip()
            if not text:
                continue
            key = str(raw_key or "").strip().lower()
            # 纯文本（无时间轴）歌词标签无法对齐时间线，忽略；已知歌词键排在前面
            if not looks_like_timed_lyrics(text):
                continue
            normalized = text[:MAX_TEXT_BYTES]
            if normalized in seen_text:
                continue
            seen_text.add(normalized)
            found.append({"key": key, "text": normalized})
    found.sort(key=lambda item: 0 if item["key"] in LYRIC_TAG_KEYS else 1)
    return found


def probe_embedded_lyrics(path: Path | str, ffprobe: str = "ffprobe") -> dict:
    """返回 {'streams': [...], 'tags': [...]}：字幕流描述与带时间轴的歌词标签。"""
    payload = _probe_payload(path, ffprobe)
    return {"streams": _parse_streams(payload), "tags": _parse_lyric_tags(payload)}


def list_subtitle_streams(path: Path | str, ffprobe: str = "ffprobe") -> list[dict]:
    """列出容器里的字幕流（按副标题流顺序编号，供 0:s:<order> 使用）。"""
    return probe_embedded_lyrics(path, ffprobe)["streams"]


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
    """只提取字幕流（保留给旧调用方/测试）。"""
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


def extract_embedded_lyric_sources(
    path: Path | str,
    ffmpeg: str = "ffmpeg",
    ffprobe: str = "ffprobe",
) -> list[dict]:
    """提取所有内嵌歌词来源：字幕流优先，其后是容器歌词标签。

    每项含 source（'subtitle' | 'tag'）、codec/key、language、title、text；
    相同文本（例如 MP3 同时写进 lyrics 与 comment 的 LRC）只保留一次。
    """
    probe = probe_embedded_lyrics(path, ffprobe)
    sources: list[dict] = []
    seen_text: set[str] = set()

    for stream in probe["streams"]:
        if not stream["text"] or len(sources) >= MAX_SOURCES:
            continue
        text = extract_subtitle_text(path, stream, ffmpeg)
        normalized = text.strip()
        if not normalized or normalized in seen_text:
            continue
        seen_text.add(normalized)
        sources.append(
            {
                "source": "subtitle",
                "codec": stream["codec"],
                "language": stream.get("language") or "",
                "title": stream.get("title") or "",
                "text": text,
            }
        )

    for tag in probe["tags"][:MAX_TAGS]:
        if len(sources) >= MAX_SOURCES:
            break
        text = tag["text"]
        normalized = text.strip()
        if not normalized or normalized in seen_text:
            continue
        seen_text.add(normalized)
        sources.append(
            {
                "source": "tag",
                "codec": f"tag:{tag['key']}",
                "language": "",
                "title": tag["key"],
                "text": text,
            }
        )
    return sources
