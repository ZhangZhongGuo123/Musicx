"""歌词解析与导出：纯文本处理，不依赖数据库和 Flask。

由 app.py 负责持久化（load_lyrics / save_lyrics），这里只做格式识别、
解析、合并轨道与导出文本生成。
"""

from __future__ import annotations

import json
import re
import uuid


LYRIC_FORMATS = {"lrc", "srt", "txt"}
LYRIC_IMPORT_FORMATS = LYRIC_FORMATS | {"ass"}

LYRIC_LANE_KINDS = {"original", "translation", "transliteration", "custom"}
LYRIC_LANE_NAMES = {
    "original": "原文",
    "translation": "翻译",
    "transliteration": "音译",
    "custom": "歌词",
}
LYRIC_LANE_ORDER = {"original": 0, "transliteration": 1, "translation": 2, "custom": 3}

_LRC_TIME_TAG = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_ASS_TIMESTAMP = re.compile(
    r"(\d{1,2}):(\d{2}):(\d{2})[.:](\d{1,3})"
)
_ASS_STYLE_KIND = {
    "orig": "original",
    "original": "original",
    "roma": "transliteration",
    "romaji": "transliteration",
    "translit": "transliteration",
    "transliteration": "transliteration",
    "ts": "translation",
    "trans": "translation",
    "translation": "translation",
    "cn": "translation",
    "zh": "translation",
}
_KANA_PATTERN = re.compile(r"[\u3040-\u30ff]")
_HAN_PATTERN = re.compile(r"[\u3400-\u9fff]")
_LATIN_WORD_PATTERN = re.compile(r"[A-Za-z]{1,8}(?:\s+[A-Za-z]{1,8}){2,}")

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


def strip_lyric_markup(text: str, keep_space: bool = False) -> str:
    """去掉 SRT/逐字歌词常见的标签与逐字时间标记。"""
    cleaned = re.sub(r"<[^>]+>", "", text)
    cleaned = re.sub(r"\{\\[^}]*\}", "", cleaned)
    # 网易云 yrc 等逐字格式：(起始毫秒,时长毫秒,0)文字
    cleaned = re.sub(r"\(\d{1,7},\d{1,7}(?:,\d{1,3})?\)", "", cleaned)
    # 行内 LRC 逐字时间戳：[mm:ss.xxx]（通常是 LDDC 导出的行内标签）
    cleaned = _LRC_TIME_TAG.sub("", cleaned)
    return cleaned if keep_space else cleaned.strip()


def detect_lyric_format(text: str) -> str:
    """根据内容自动判断歌词格式，兼容网易云的 JSON 行 LRC 与 ASS 字幕。"""
    sample = text or ""
    if re.search(r"^\s*\[Script Info\]", sample, re.M) or re.search(
        r"^\s*Dialogue:\s*\d+\s*,\s*\d{1,2}:\d{2}:\d{2}", sample, re.M
    ):
        return "ass"
    if re.search(r"\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->", sample):
        return "srt"
    if re.search(r"\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]", sample):
        return "lrc"
    if re.search(r"\[\d+,\d+\]", sample):
        return "lrc"
    if re.search(r'^\s*\{\s*"t"\s*:', sample, re.M):
        return "lrc"
    return "txt"


def _normalize_words(raw) -> list[dict]:
    """规整逐字歌词数据：统一为绝对秒 time + duration，供前端卡拉 OK 高亮使用。"""
    if not isinstance(raw, list):
        return []
    words: list[dict] = []
    for item in raw[:200]:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "")
        if not text.strip():
            continue
        try:
            value = item.get("time")
            if value is None:
                value = item.get("start")
            time_value = float(value)
        except (TypeError, ValueError):
            continue
        if not (0 <= time_value <= 86400):
            continue
        try:
            duration = float(item.get("duration") or 0)
        except (TypeError, ValueError):
            duration = 0.0
        words.append({
            "text": text,
            "time": round(time_value, 3),
            "duration": round(max(0.0, min(60.0, duration)), 3),
        })
    return words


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
        words = _normalize_words(item.get("words"))
        if words:
            entry["words"] = words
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
    # 全部组都是并列行时，即使总组数很少也要拆轨；大文件仍要求达到最低重复比例，
    # 避免偶尔一两处重复行被误判成多语言轨。
    if widest < 2 or (duplicates < max(3, len(groups) // 10) and duplicates < len(groups)):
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


def _ass_seconds(match: re.Match) -> float:
    hours, minutes, secs = int(match.group(1)), int(match.group(2)), int(match.group(3))
    millis = int((match.group(4) or "0").ljust(3, "0")[:3])
    return hours * 3600 + minutes * 60 + secs + millis / 1000.0


def _parse_ass_karaoke(text: str) -> tuple[str, list[dict]]:
    """解析 ASS 的 {\\kN} / {\\kfN} / {\\KN} 逐字标签，返回纯文本与相对秒逐字时间。"""
    tags = list(re.finditer(r"\{\\([kK])f?(\d+)\}", text))
    if not tags:
        return strip_lyric_markup(text), []
    words: list[dict] = []
    cursor = 0.0
    for index, match in enumerate(tags):
        seg_end = tags[index + 1].start() if index + 1 < len(tags) else len(text)
        segment = strip_lyric_markup(text[match.end():seg_end], keep_space=True)
        duration = int(match.group(2)) / 100.0
        if segment.strip():
            words.append({
                "text": segment,
                "time": round(cursor, 3),
                "duration": round(duration, 3),
            })
        cursor += duration
    return "".join(word["text"] for word in words).strip(), words


def _parse_ass_text(text: str) -> dict:
    """解析 ASS v4+：按 Style 保留语言分工与逐字时间。"""
    meta = {"title": "", "artist": "", "album": "", "offset_ms": 0}
    styles: dict[str, str] = {}
    in_styles = False
    lines: list[dict] = []
    for raw in text.splitlines():
        line = raw.strip()
        lower = line.lower()
        if lower.startswith("[script info]"):
            in_styles = False
            continue
        if lower.startswith("[v4+ styles]") or lower.startswith("[v4 styles]"):
            in_styles = True
            continue
        if line.startswith("[") and line.endswith("]"):
            in_styles = False
            continue
        if in_styles and lower.startswith("style:"):
            fields = [part.strip() for part in line.split(":", 1)[1].split(",")]
            if fields and fields[0]:
                styles[fields[0].lower()] = fields[0]
            continue
        if lower.startswith("title:"):
            meta["title"] = line.split(":", 1)[1].strip()
            continue
        if not lower.startswith("dialogue:"):
            continue
        parts = raw.split(",", 9)
        if len(parts) < 10:
            continue
        start_match = _ASS_TIMESTAMP.search(parts[1])
        end_match = _ASS_TIMESTAMP.search(parts[2])
        if not start_match or not end_match:
            continue
        start, end = _ass_seconds(start_match), _ass_seconds(end_match)
        style_name = styles.get(parts[3].strip().lower(), parts[3].strip())
        plain, words = _parse_ass_karaoke(parts[9])
        plain = strip_lyric_markup(plain)
        if not plain:
            continue
        entry = {"time": round(start, 3), "text": plain, "end": round(end, 3)}
        if end > start:
            entry["duration"] = round(end - start, 3)
        if words:
            entry["words"] = [
                {**word, "time": round(start + word["time"], 3)} for word in words
            ]
        entry["_style"] = style_name
        entry["_kind"] = _ASS_STYLE_KIND.get(style_name.lower(), "custom")
        lines.append(entry)
    lines.sort(key=lambda entry: (entry["time"], LYRIC_LANE_ORDER.get(entry["_kind"], 3)))
    return {"meta": meta, "lines": lines, "styles": styles}


def _parse_lrc_line(raw: str) -> list[dict]:
    """解析单行 LRC：兼容 [start]text[end] 与 [t0]字[t1]字... 行内逐字标签。"""
    matches = list(_LRC_TIME_TAG.finditer(raw))
    if not matches:
        return []
    times = [
        int(match.group(1)) * 60
        + int(match.group(2))
        + int((match.group(3) or "0").ljust(3, "0")[:3]) / 1000.0
        for match in matches
    ]
    segments = []
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(raw)
        # 逐字 LRC 把词间空格留在片段末尾，不能 strip，否则整句会粘连
        segments.append(strip_lyric_markup(raw[match.end():end], keep_space=True))

    if not any(seg.strip() for seg in segments):
        return []
    start, end = times[0], times[-1]
    # 标准 LRC 或 [start]text[end]：正文只在首时间戳之后，末时间戳标记结束
    if not any(seg.strip() for seg in segments[1:]):
        entry = {"time": round(start, 3), "text": segments[0].strip()}
        if len(times) >= 2 and end > start:
            entry["duration"] = round(end - start, 3)
            entry["end"] = round(end, 3)
        return [entry]

    # 行内逐字 LRC：每个标签对应紧随其后的文字
    units: list[dict] = []
    for index, seg in enumerate(segments):
        if not seg.strip():
            if units:
                units[-1]["text"] += " "
            continue
        units.append({"text": seg, "time": round(times[index], 3)})
    if not units:
        return []
    words = []
    for index, unit in enumerate(units):
        word_end = units[index + 1]["time"] if index + 1 < len(units) else end
        words.append({
            "text": unit["text"],
            "time": unit["time"],
            "duration": round(max(0.0, word_end - unit["time"]), 3),
        })
    text = "".join(word["text"] for word in words).strip()
    if not text:
        return []
    entry = {"time": round(start, 3), "text": text}
    if end > start:
        entry["duration"] = round(end - start, 3)
        entry["end"] = round(end, 3)
    if len(words) >= 2:
        entry["words"] = words
    return [entry]


def _classify_text_kind(texts: list[str]) -> str | None:
    """按文本内容判别语言轨类型：日文原文 / 罗马音 / 中文翻译。"""
    sample = " ".join(texts[:6])
    if not sample:
        return None
    kana = len(_KANA_PATTERN.findall(sample))
    han = len(_HAN_PATTERN.findall(sample))
    if kana >= 2:
        return "original"
    if _LATIN_WORD_PATTERN.search(sample) and kana == 0:
        return "transliteration"
    if han >= 4 and kana == 0:
        return "translation"
    return None


def classify_lyric_lane_kind(lines: list[dict]) -> str:
    """按句式采样推断歌词轨语言类型（原文 / 音译 / 翻译）；判断不了时返回 custom。"""
    texts = [str(item.get("text") or "") for item in (lines or [])[:8]]
    return _classify_text_kind(texts) or "custom"


def order_and_classify_lanes(lanes: list[dict]) -> list[dict]:
    """多并列歌词轨：按内容修正 kind 并固定为 原文 → 音译 → 翻译 的顺序。"""
    if len(lanes) < 2:
        return lanes
    classified = []
    for lane in lanes:
        texts = [
            str(item.get("text") or "")
            for item in (lane.get("lines") or [])[:8]
        ]
        kind = _classify_text_kind(texts) or lane.get("kind") or "custom"
        if kind not in LYRIC_LANE_KINDS:
            kind = "custom"
        classified.append({**lane, "kind": kind, "name": LYRIC_LANE_NAMES[kind]})
    classified.sort(key=lambda lane: LYRIC_LANE_ORDER.get(lane["kind"], 3))
    seen: dict[str, int] = {}
    for lane in classified:
        count = seen.get(lane["kind"], 0)
        seen[lane["kind"]] = count + 1
        if count:
            lane["name"] = f"{lane['name']} {count + 1}"
    return classified


def _ass_lanes(lines: list[dict]) -> list[dict]:
    """把 ASS 的 Dialogue 按 Style 分组为语言轨。"""
    grouped: dict[str, list[dict]] = {}
    for item in lines:
        kind = item.get("_kind", "custom")
        clean = {key: value for key, value in item.items() if not key.startswith("_")}
        grouped.setdefault(kind, []).append(clean)
    lanes = []
    for kind in sorted(grouped, key=lambda value: LYRIC_LANE_ORDER.get(value, 3)):
        lanes.append({
            "id": uuid.uuid4().hex[:8],
            "name": LYRIC_LANE_NAMES.get(kind, "歌词"),
            "kind": kind,
            "offset_ms": 0,
            "lines": grouped[kind],
        })
    return lanes


def parse_lyrics_import(text: str) -> dict:
    """导入入口：返回 meta / lines / lanes，ASS 与多语言并列 LRC/SRT 均保留语言分工。"""
    if detect_lyric_format(text) == "ass":
        parsed = _parse_ass_text(text)
        return {
            "meta": parsed["meta"],
            "lines": [
                {key: value for key, value in item.items() if not key.startswith("_")}
                for item in parsed["lines"]
            ],
            "lanes": _ass_lanes(parsed["lines"]),
        }
    parsed = parse_lyrics_text(text)
    lanes = order_and_classify_lanes(split_lyric_lanes(parsed["lines"]))
    return {"meta": parsed["meta"], "lines": parsed["lines"], "lanes": lanes}


def parse_lyrics_text(text: str, _json_depth: int = 0) -> dict:
    """解析 LRC / SRT / KRC / QRC / 纯文本，统一成时间 + 文本行。"""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if detect_lyric_format(text) == "ass":
        parsed = _parse_ass_text(text)
        return {
            "meta": parsed["meta"],
            "lines": [
                {key: value for key, value in item.items() if not key.startswith("_")}
                for item in parsed["lines"]
            ],
        }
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
            content_lines = [
                strip_lyric_markup(item).strip()
                for item in block_lines
                if "-->" not in item and not item.strip().isdigit()
            ]
            for content in content_lines:
                if not content:
                    continue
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
            lines.extend(_parse_lrc_line(raw))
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
        # LDDC 从 ASS 逐字特效导出的开头元数据碎片：句长极短却被切成大量字级时间
        if (
            item["time"] is not None
            and item["time"] < 6
            and 0 < float(item.get("duration") or 0) < 0.6
            and len(item.get("words") or []) >= 6
        ):
            continue
        entry = {"time": item["time"], "text": content}
        for key in ("duration", "end"):
            if key in item:
                entry[key] = item[key]
        words = _normalize_words(item.get("words"))
        if words:
            entry["words"] = words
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
                entry = {"time": time_value, "text": str(item.get("text") or ""), "_order": len(prepared)}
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
            entry = {"time": time_value, "text": str(item.get("text") or ""), "_order": len(prepared)}
            duration = _positive_float(item.get("duration"))
            end = _positive_float(item.get("end"))
            if duration:
                entry["duration"] = duration
            elif end and end - float(item.get("time") or 0) > 0:
                entry["duration"] = end - float(item.get("time") or 0)
            prepared.append(entry)
            fallback = time_value + (entry.get("duration") or 4.0)
    # 同时间的多语言行严格保持 lane 顺序（原文 / 音译 / 翻译），不让三语错位
    prepared.sort(key=lambda entry: (entry["time"], entry["_order"]))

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
