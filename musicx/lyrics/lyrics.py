"""歌词解析与导出：纯文本处理，不依赖数据库和 Flask。

由 app.py 负责持久化（load_lyrics / save_lyrics），这里只做格式识别、
解析、合并轨道与导出文本生成。
"""

from __future__ import annotations

import json
import re
import uuid


LYRIC_FORMATS = {"lrc", "srt", "txt"}

LYRIC_LANE_KINDS = {"original", "translation", "transliteration", "custom"}
LYRIC_LANE_NAMES = {
    "original": "原文",
    "translation": "翻译",
    "transliteration": "音译",
    "custom": "歌词",
}

# 平台歌词里的制作人员行（不是歌词正文）
_LYRIC_CREDIT_PATTERN = re.compile(
    r"^\s*(制作人|作词|作曲|编曲|词|曲|produce|executive\s+produce|sound\s+produce|"
    r"recording(?:\s*(?:&|and|\+)\s*mix)?|mix(?:\s*(?:&|and|\+)\s*mastering)?|mastering|"
    r"guitar|drum|piano|strings|arranger|composer|lyricist)"
    r"\s*[:：]",
    re.I,
)


def is_credit_lyric(text: str) -> bool:
    return bool(_LYRIC_CREDIT_PATTERN.match(text or ""))


def strip_lyric_markup(text: str) -> str:
    """去掉 SRT/逐字歌词常见的标签与逐字时间标记。"""
    cleaned = re.sub(r"<[^>]+>", "", text)
    cleaned = re.sub(r"\{\\[^}]*\}", "", cleaned)
    # 网易云 yrc 等逐字格式：(起始毫秒,时长毫秒,0)文字
    cleaned = re.sub(r"\(\d{1,7},\d{1,7}(?:,\d{1,3})?\)", "", cleaned)
    return cleaned.strip()


def detect_lyric_format(text: str) -> str:
    """根据内容自动判断歌词格式，兼容网易云的 JSON 行 LRC。"""
    sample = text or ""
    if re.search(r"\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->", sample):
        return "srt"
    if re.search(r"\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]", sample):
        return "lrc"
    if re.search(r"\[\d+,\d+\]", sample):
        return "lrc"
    if re.search(r'^\s*\{\s*"t"\s*:', sample, re.M):
        return "lrc"
    return "txt"


def parse_lyric_lines(raw) -> list[dict]:
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    lines = []
    for item in data[:2000]:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        value = item.get("time")
        time_value = None
        if value is not None:
            try:
                time_value = max(0.0, min(86400.0, float(value)))
            except (TypeError, ValueError):
                time_value = None
        entry = {"time": time_value, "text": text[:500]}
        # 保留格式里自带的结束时间/时长（SRT、逐字歌词等），用于时间线显示真实长度
        for key in ("duration", "end"):
            raw_value = item.get(key)
            if raw_value is None:
                continue
            try:
                number = float(raw_value)
            except (TypeError, ValueError):
                continue
            if number > 0:
                entry[key] = round(number, 3)
        if "duration" not in entry and "end" in entry and time_value is not None:
            entry["duration"] = round(max(0.0, entry["end"] - time_value), 3)
        lines.append(entry)
    lines.sort(key=lambda entry: (entry["time"] is None, entry["time"] or 0.0))
    return lines


def default_lyric_lane(lines: list[dict]) -> dict:
    return {
        "id": uuid.uuid4().hex[:8],
        "name": "歌词",
        "kind": "original",
        "offset_ms": 0,
        "lines": lines,
    }


def parse_lyric_lanes(raw) -> list[dict]:
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    lanes: list[dict] = []
    for item in data[:8]:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "custom").lower()
        if kind not in LYRIC_LANE_KINDS:
            kind = "custom"
        try:
            lane_offset = int(item.get("offset_ms") or 0)
        except (TypeError, ValueError):
            lane_offset = 0
        lane_offset = max(-60000, min(60000, lane_offset))
        lanes.append(
            {
                "id": str(item.get("id") or uuid.uuid4().hex[:8])[:24],
                "name": str(item.get("name") or LYRIC_LANE_NAMES[kind])[:40],
                "kind": kind,
                "offset_ms": lane_offset,
                "lines": parse_lyric_lines(json.dumps(item.get("lines") or [])),
            }
        )
    return lanes


def split_lyric_lanes(lines: list[dict]) -> list[dict]:
    """把同一时间点的多行歌词拆成多条歌词轨（原文 / 翻译 / 音译）。"""
    if not lines:
        return []
    groups: list[tuple[float | None, list[dict]]] = []
    for item in lines:
        value = item.get("time")
        if value is None:
            if groups and groups[-1][0] is None:
                groups[-1][1].append(item)
            else:
                groups.append((None, [item]))
            continue
        if groups and groups[-1][0] is not None and abs(value - groups[-1][0]) <= 0.06:
            groups[-1][1].append(item)
        else:
            groups.append((value, [item]))
    widest = max((len(items) for _, items in groups), default=1)
    duplicates = sum(1 for _, items in groups if len(items) > 1)
    if widest < 2 or duplicates < max(3, len(groups) // 10):
        return [default_lyric_lane(lines)]
    names = ["原文", "翻译", "音译"]
    kinds = ["original", "translation", "transliteration"]
    lanes = []
    for index in range(widest):
        lanes.append(
            {
                "id": uuid.uuid4().hex[:8],
                "name": names[index] if index < len(names) else f"歌词轨 {index + 1}",
                "kind": kinds[index] if index < len(kinds) else "custom",
                "offset_ms": 0,
                "lines": [],
            }
        )
    for _, items in groups:
        for index, item in enumerate(items):
            lanes[min(index, len(lanes) - 1)]["lines"].append(item)
    return lanes


def decode_lyric_bytes(raw: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-16", "gb18030", "utf-8"):
        try:
            return raw.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="replace")


def _json_lyric_items(text: str, depth: int = 0) -> list[dict]:
    """解析整份 JSON 歌词（网易云 API 返回的 lrc/yrc/klyric 等）。"""
    if depth > 2:
        return []
    stripped = text.strip()
    if not stripped or stripped[0] not in "[{":
        return []
    try:
        data = json.loads(stripped)
    except (TypeError, ValueError):
        return []

    def convert(node) -> list[dict]:
        items: list[dict] = []
        if isinstance(node, list):
            for entry in node:
                items.extend(convert(entry))
            return items
        if not isinstance(node, dict):
            return items
        if "t" in node and "c" in node:
            try:
                time_value = float(node["t"]) / 1000.0
            except (TypeError, ValueError):
                return items
            parts = []
            for segment in node.get("c") or []:
                if isinstance(segment, dict):
                    parts.append(str(segment.get("tx") or ""))
            content = "".join(parts).strip()
            if content:
                items.append({"time": time_value, "text": content})
            return items
        for key in ("lrc", "lyric", "yrc", "klyric"):
            value = node.get(key)
            if isinstance(value, str):
                items.extend(parse_lyrics_text(value, _json_depth=depth + 1)["lines"])
            elif isinstance(value, dict) and isinstance(value.get("lyric"), str):
                items.extend(parse_lyrics_text(value["lyric"], _json_depth=depth + 1)["lines"])
            if items:
                return items
        if isinstance(node.get("lines"), list):
            items.extend(convert(node["lines"]))
        return items

    return convert(data)


def parse_lyrics_text(text: str, _json_depth: int = 0) -> dict:
    """解析 LRC / SRT / KRC / QRC / 纯文本，统一成时间 + 文本行。"""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    raw_lines = text.split("\n")
    meta = {"title": "", "artist": "", "album": "", "offset_ms": 0}
    for raw in raw_lines:
        match = re.match(r"^\s*\[(ti|ar|al|by|offset):([^\]]*)\]\s*$", raw, re.I)
        if not match:
            continue
        key = match.group(1).lower()
        value = match.group(2).strip()
        if key == "ti":
            meta["title"] = value
        elif key == "ar":
            meta["artist"] = value
        elif key == "al":
            meta["album"] = value
        elif key == "offset":
            try:
                meta["offset_ms"] = int(float(value))
            except ValueError:
                pass

    lines: list[dict] = []
    # 网易云等平台的 JSON 行歌词（.lrc/.krc 里混入的 {"t":..,"c":[{"tx":..}]}）
    whole_json = _json_lyric_items(text, _json_depth)
    json_lines: list[dict] = list(whole_json)
    if not whole_json:
        for raw in raw_lines:
            stripped = raw.strip()
            if not (stripped.startswith("{") and stripped.endswith("}")):
                continue
            try:
                item = json.loads(stripped)
            except (TypeError, ValueError):
                continue
            if not isinstance(item, dict) or "t" not in item or "c" not in item:
                continue
            try:
                time_value = float(item["t"]) / 1000.0
            except (TypeError, ValueError):
                continue
            parts = []
            for segment in item.get("c") or []:
                if isinstance(segment, dict):
                    parts.append(str(segment.get("tx") or ""))
            content = "".join(parts).strip()
            if content:
                json_lines.append({"time": time_value, "text": content})

    srt_mode = bool(re.search(r"\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->", text))
    word_mode = any(re.match(r"^\[\d+,\d+\]", raw.strip()) for raw in raw_lines)

    if whole_json:
        # 整份 JSON（网易云 API 的 lrc/yrc 等）已经解析完成，不再按普通 LRC 解析
        pass
    elif srt_mode:
        for block in re.split(r"\n\s*\n", text.strip()):
            block_lines = [item for item in block.split("\n") if item.strip()]
            timing = next((item for item in block_lines if "-->" in item), None)
            if timing is None:
                continue
            match = re.search(
                r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->", timing
            )
            if not match:
                continue
            start = (
                int(match.group(1)) * 3600
                + int(match.group(2)) * 60
                + int(match.group(3))
                + int(match.group(4).ljust(3, "0")[:3]) / 1000.0
            )
            end_match = re.search(
                r"-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})", timing
            )
            end = start
            if end_match:
                end = (
                    int(end_match.group(1)) * 3600
                    + int(end_match.group(2)) * 60
                    + int(end_match.group(3))
                    + int(end_match.group(4).ljust(3, "0")[:3]) / 1000.0
                )
            content = " ".join(
                item for item in block_lines
                if "-->" not in item and not item.strip().isdigit()
            ).strip()
            if content:
                entry = {"time": start, "text": content}
                if end > start:
                    entry["duration"] = round(end - start, 3)
                lines.append(entry)
    elif word_mode:
        for raw in raw_lines:
            match = re.match(r"^\[(\d+),(\d+)\](.*)$", raw.strip())
            if not match:
                continue
            content = match.group(3).strip()
            if not content or content.startswith("{"):
                continue
            if "<" in content:
                content = re.sub(r"<[^>]*>", "", content)
            else:
                content = re.sub(r"\(\d+,\d+\)", "", content)
            content = content.strip()
            if content:
                entry = {"time": int(match.group(1)) / 1000.0, "text": content}
                try:
                    word_duration = int(match.group(2)) / 1000.0
                except (TypeError, ValueError):
                    word_duration = 0.0
                if word_duration > 0:
                    entry["duration"] = round(word_duration, 3)
                lines.append(entry)
    elif re.search(r"\[\d{1,3}:\d{2}", text):
        for raw in raw_lines:
            matches = list(
                re.finditer(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]", raw)
            )
            if not matches:
                continue
            content = raw[matches[-1].end():].strip()
            if not content:
                continue
            for match in matches:
                fraction = (match.group(3) or "0").ljust(3, "0")[:3]
                seconds = (
                    int(match.group(1)) * 60
                    + int(match.group(2))
                    + int(fraction) / 1000.0
                )
                lines.append({"time": seconds, "text": content})
    else:
        for raw in raw_lines:
            content = raw.strip()
            if not content:
                continue
            if content.startswith("[") and content.endswith("]"):
                continue
            if content.startswith("{") and content.endswith("}"):
                continue
            lines.append({"time": None, "text": content})

    lines.extend(json_lines)

    cleaned: list[dict] = []
    for item in lines:
        content = strip_lyric_markup(str(item.get("text") or ""))
        if not content:
            continue
        if is_credit_lyric(content):
            continue
        # 跳过平台自动加在开头的“歌名 - 歌手”标题行
        base_title = (meta["title"] or "").split(" (")[0].strip()
        if (
            base_title
            and " - " in content
            and base_title in content
            and (item["time"] is None or item["time"] < 5)
        ):
            continue
        entry = {"time": item["time"], "text": content}
        for key in ("duration", "end"):
            if key in item:
                entry[key] = item[key]
        cleaned.append(entry)

    deduped: list[dict] = []
    seen: set[tuple] = set()
    for item in sorted(
        cleaned, key=lambda entry: (entry["time"] is None, entry["time"] or 0.0)
    ):
        key = (item["time"], item["text"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(item)
    return {"meta": meta, "lines": deduped}


def lyric_export_text(lyrics: dict, fmt: str) -> str:
    fmt = fmt.lower() if fmt else "lrc"
    if fmt not in LYRIC_FORMATS:
        fmt = "lrc"
    offset = max(-60000, min(60000, int(lyrics.get("offset_ms") or 0))) / 1000.0
    lanes = lyrics.get("lanes") or []
    prepared: list[dict] = []
    if lanes:
        for lane in lanes:
            lane_offset = max(-60000, min(60000, int(lane.get("offset_ms") or 0))) / 1000.0
            fallback = 0.0
            for item in lane.get("lines") or []:
                value = item.get("time")
                time_value = fallback if value is None else float(value)
                time_value = max(0.0, time_value + offset + lane_offset)
                entry = {"time": time_value, "text": str(item.get("text") or "")}
                duration = _positive_float(item.get("duration"))
                end = _positive_float(item.get("end"))
                if duration:
                    entry["duration"] = duration
                elif end and end - float(item.get("time") or 0) > 0:
                    entry["duration"] = end - float(item.get("time") or 0)
                prepared.append(entry)
                fallback = time_value + (entry.get("duration") or 4.0)
    else:
        fallback = 0.0
        for item in lyrics.get("lines") or []:
            value = item.get("time")
            time_value = fallback if value is None else float(value)
            time_value = max(0.0, time_value + offset)
            entry = {"time": time_value, "text": str(item.get("text") or "")}
            duration = _positive_float(item.get("duration"))
            end = _positive_float(item.get("end"))
            if duration:
                entry["duration"] = duration
            elif end and end - float(item.get("time") or 0) > 0:
                entry["duration"] = end - float(item.get("time") or 0)
            prepared.append(entry)
            fallback = time_value + (entry.get("duration") or 4.0)
    prepared.sort(key=lambda entry: entry["time"])

    if fmt == "txt":
        return "\n".join(item["text"] for item in prepared)

    if fmt == "srt":
        # 同一时间点的多轨歌词合并到一个字幕块里，保留双行/翻译
        cues: list[dict] = []
        for item in prepared:
            if cues and abs(cues[-1]["time"] - item["time"]) <= 0.05:
                cues[-1]["texts"].append(item["text"])
                if item.get("duration"):
                    cues[-1]["duration"] = max(cues[-1].get("duration") or 0, item["duration"])
            else:
                cues.append({
                    "time": item["time"],
                    "texts": [item["text"]],
                    "duration": item.get("duration"),
                })
        blocks = []
        for index, cue in enumerate(cues):
            if cue.get("duration"):
                # 手动量好的时长优先：字幕不会因为下一句更晚才开始而一直挂着
                end = cue["time"] + cue["duration"]
            elif index + 1 < len(cues):
                end = cues[index + 1]["time"]
            else:
                end = cue["time"] + 4.0
            if end <= cue["time"]:
                end = cue["time"] + 0.5
            blocks.append(
                f"{index + 1}\n{_srt_time(cue['time'])} --> {_srt_time(end)}\n"
                + "\n".join(cue["texts"])
            )
        return "\n\n".join(blocks)

    header = []
    if lyrics.get("title"):
        header.append(f"[ti:{lyrics['title']}]")
    if lyrics.get("artist"):
        header.append(f"[ar:{lyrics['artist']}]")
    if lyrics.get("album"):
        header.append(f"[al:{lyrics['album']}]")
    header.append("[by:Musicx]")
    header.append("[offset:0]")
    body = [
        f"[{int(item['time'] // 60):02d}:{item['time'] % 60:05.2f}]{item['text']}"
        for item in prepared
    ]
    return "\n".join(header + body)


def _srt_time(seconds: float) -> str:
    total = max(0.0, seconds)
    hours = int(total // 3600)
    minutes = int((total % 3600) // 60)
    secs = int(total % 60)
    millis = int(round((total - int(total)) * 1000))
    if millis >= 1000:
        secs += 1
        millis -= 1000
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def _positive_float(value) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if number > 0 else 0.0


def _lyrics_filename(lyrics: dict, fmt: str) -> str:
    base = re.sub(r'[\\/:*?"<>|]+', "_", lyrics.get("title") or "lyrics").strip() or "lyrics"
    return f"{base}.{fmt}"
