"""时间线 -> FFmpeg 渲染命令。

compose_render 是纯函数：项目、轨道、片段都由调用方查好后传入，本模块
不访问数据库；可选滤镜能力通过 filter_available 注入，便于测试。
"""

from __future__ import annotations

import math
from pathlib import Path

from musicx.audio.audio import (
    AUDIO_SPEC,
    envelope_expression,
    eq_filters_for_bands,
    parse_envelope,
    parse_track_eq,
)

EXPORT_FORMATS = {
    "wav": {"label": "WAV", "ext": "wav", "lyrics": False, "lossless": True},
    "flac": {"label": "FLAC", "ext": "flac", "lyrics": True, "lossless": True},
    "mp3": {"label": "MP3", "ext": "mp3", "lyrics": True, "lossless": False},
    "m4a": {"label": "M4A (AAC)", "ext": "m4a", "lyrics": True, "lossless": False},
    "ogg": {"label": "OGG (Vorbis)", "ext": "ogg", "lyrics": True, "lossless": False},
}

EXPORT_SAMPLE_RATES = {22050, 32000, 44100, 48000, 88200, 96000, 192000}
EXPORT_BITRATES = {96, 128, 160, 192, 256, 320}


def empty_render() -> dict:
    return {"command": "", "duration": 0.0, "clip_count": 0, "args": []}


def quote_arg(value: str) -> str:
    if any(char in value for char in ' ;,[]') or "\\" in value or "/" in value:
        return '"' + value.replace('"', '\\"') + '"'
    return value


def format_command(args: list[str]) -> str:
    return " ".join(
        args[0] if index == 0 else quote_arg(str(arg))
        for index, arg in enumerate(args)
    )


def export_codec_args(fmt: str, bit_depth: int, bitrate: int) -> list[str]:
    """按导出格式生成编码参数。"""
    if fmt == "flac":
        return ["-c:a", "flac", "-sample_fmt", "s32" if bit_depth >= 24 else "s16"]
    if fmt == "mp3":
        return ["-c:a", "libmp3lame", "-b:a", f"{bitrate}k", "-id3v2_version", "3"]
    if fmt == "m4a":
        return ["-c:a", "aac", "-b:a", f"{bitrate}k"]
    if fmt == "ogg":
        return ["-c:a", "libvorbis", "-b:a", f"{bitrate}k"]
    codec = {24: "pcm_s24le", 32: "pcm_s32le"}.get(bit_depth, "pcm_s16le")
    return ["-c:a", codec]


def compose_render(
    *,
    project,
    tracks,
    clips,
    target: Path,
    options: dict | None = None,
    ffmpeg: str = "ffmpeg",
    filter_available=None,
) -> dict:
    """把时间线转换成 ffmpeg filter_complex。"""
    filter_available = filter_available or (lambda name: False)
    opts = options or {}
    fmt = str(opts.get("format") or "wav").lower()
    if fmt not in EXPORT_FORMATS:
        fmt = "wav"
    sample_rate = int(opts.get("sample_rate") or project["sample_rate"] or 48000)
    if sample_rate not in EXPORT_SAMPLE_RATES:
        sample_rate = int(project["sample_rate"] or 48000)
    channels = int(opts.get("channels") or project["channels"] or 2)
    channels = 1 if channels == 1 else 2
    bit_depth = int(opts.get("bit_depth") or project["bit_depth"] or 16)
    bitrate = int(opts.get("bitrate") or 320)
    if bitrate not in EXPORT_BITRATES:
        bitrate = 320
    try:
        master_volume = float(opts.get("master_volume", 1.0))
    except (TypeError, ValueError):
        master_volume = 1.0
    if not (0.0 <= master_volume <= 1.5):
        master_volume = 1.0
    # 循环区间导出：只截取指定时间范围（导出对话框勾选「仅导出循环区间」时传入）
    range_start = None
    range_end = None
    raw_start = opts.get("range_start")
    raw_end = opts.get("range_end")
    if raw_start is not None or raw_end is not None:
        if raw_start is None or raw_end is None:
            raise ValueError("循环区间参数不完整")
        try:
            parsed_start = float(raw_start)
            parsed_end = float(raw_end)
        except (TypeError, ValueError) as exc:
            raise ValueError("循环区间参数不合法") from exc
        if (
            not math.isfinite(parsed_start)
            or not math.isfinite(parsed_end)
            or parsed_start < 0
            or parsed_end <= parsed_start + 0.01
        ):
            raise ValueError("循环区间参数不合法")
        range_start = parsed_start
        range_end = parsed_end
    channel_layout = "stereo" if channels == 2 else "mono"
    if not tracks:
        return empty_render()

    solo_mode = any(bool(track["solo"]) for track in tracks)
    active_ids = {
        track["id"]
        for track in tracks
        if (bool(track["solo"]) if solo_mode else not bool(track["muted"]))
    }
    if not active_ids:
        return empty_render()

    track_volume = {
        track["id"]: float(track["volume"] if track["volume"] is not None else 1.0)
        for track in tracks
    }
    track_eq = {
        track["id"]: parse_track_eq(track["eq"] if "eq" in track.keys() else "[]")
        for track in tracks
    }

    rows = [row for row in clips if row["track_id"] in active_ids]
    rows = [row for row in rows if float(row["src_out"]) - float(row["src_in"]) > 0.001]
    rows.sort(key=lambda row: float(row["start"]))
    if not rows:
        return empty_render()

    # 同一个素材可能被多个片段引用，输入只声明一次
    input_index: dict[str, int] = {}
    input_paths: list[str] = []
    for row in rows:
        if row["asset_id"] not in input_index:
            input_index[row["asset_id"]] = len(input_paths)
            input_paths.append(row["asset_path"])

    usage: dict[str, int] = {}
    for row in rows:
        usage[row["asset_id"]] = usage.get(row["asset_id"], 0) + 1

    filters: list[str] = []
    labels: dict[str, list[str]] = {}
    for asset_id, count in usage.items():
        index = input_index[asset_id]
        if count == 1:
            labels[asset_id] = [f"[{index}:a]"]
        else:
            outputs = "".join(f"[s{index}_{n}]" for n in range(count))
            filters.append(f"[{index}:a]asplit={count}{outputs}")
            labels[asset_id] = [f"[s{index}_{n}]" for n in range(count)]

    cursor = {asset_id: 0 for asset_id in usage}
    duration = 0.0
    for number, row in enumerate(rows):
        src_in = float(row["src_in"])
        src_out = float(row["src_out"])
        start = float(row["start"])
        length = src_out - src_in
        gain = float(row["gain"] or 1.0) * track_volume.get(row["track_id"], 1.0)
        fade_in = float(row["fade_in"] or 0)
        fade_out = float(row["fade_out"] or 0)

        chain = [
            f"atrim=start={src_in:.6f}:end={src_out:.6f}",
            "asetpts=PTS-STARTPTS",
            f"aresample={sample_rate}",
            f"aformat=sample_fmts=fltp:channel_layouts={channel_layout}",
        ]
        if abs(gain - 1.0) > 1e-4:
            chain.append(f"volume={gain:.4f}")
        envelope_points = parse_envelope(row["envelope"] if "envelope" in row.keys() else "[]")
        envelope_expr = envelope_expression(envelope_points, length)
        if envelope_expr:
            chain.append(f"volume='{envelope_expr}':eval=frame")
        if fade_in > 0:
            curve = AUDIO_SPEC["fade"]["curve"]
            chain.append(
                f"afade=t=in:st=0:d={min(fade_in, length):.4f}:curve={curve}"
            )
        if fade_out > 0:
            begin = max(0.0, length - fade_out)
            curve = AUDIO_SPEC["fade"]["curve"]
            chain.append(
                f"afade=t=out:st={begin:.4f}:d={min(fade_out, length):.4f}:curve={curve}"
            )
        chain.extend(eq_filters_for_bands(track_eq.get(row["track_id"], []), filter_available))
        if start > 0.0005:
            delay = int(round(start * 1000))
            chain.append(f"adelay={delay}:all=1")

        label = labels[row["asset_id"]][cursor[row["asset_id"]]]
        cursor[row["asset_id"]] += 1
        filters.append(f"{label}{','.join(chain)}[a{number}]")
        duration = max(duration, start + length)

    if len(rows) == 1:
        filters.append("[a0]anull[out]")
    else:
        inputs = "".join(f"[a{number}]" for number in range(len(rows)))
        # 这里只做求和，不加母带限幅器：实时播放（Web Audio）没有对应的动态处理，
        # 偷偷限幅会让「导出比播放小 0.45dB、峰值被压」，而且结果随片段数变化。
        # 峰值由用户用轨道音量 / 片段增益控制，与播放听到的完全一致。
        filters.append(
            f"{inputs}amix=inputs={len(rows)}:normalize=0:dropout_transition=0[out]"
        )

    # 循环区间：先裁剪时间范围，再套总电平，保证范围外的声音不会漏出去
    out_label = "[out]"
    if range_start is not None and range_end is not None:
        trimmed_start = max(0.0, range_start)
        trimmed_end = min(range_end, duration) if duration > 0 else range_end
        if trimmed_end - trimmed_start <= 0.01:
            raise ValueError("循环区间不在项目时间线内")
        filters.append(
            f"[out]atrim=start={trimmed_start:.6f}:end={trimmed_end:.6f},"
            "asetpts=PTS-STARTPTS[range]"
        )
        out_label = "[range]"
        duration = trimmed_end - trimmed_start

    # 混音面板的总电平：与播放端 masterGain 使用同一个倍数，试听和导出保持一致
    if abs(master_volume - 1.0) > 1e-4:
        filters.append(f"{out_label}volume={master_volume:.4f}[master]")
        out_label = "[master]"

    filter_complex = ";".join(filters)
    args = [ffmpeg, "-y"]
    for path in input_paths:
        args += ["-i", path]
    args += [
        "-filter_complex", filter_complex,
        "-map", out_label,
        "-ar", str(sample_rate), "-ac", str(channels),
        *export_codec_args(fmt, bit_depth, bitrate),
        str(target),
    ]
    return {
        "command": format_command(args),
        "duration": round(duration, 3),
        "clip_count": len(rows),
        "args": args,
        "format": fmt,
        "sample_rate": sample_rate,
        "channels": channels,
        "bit_depth": bit_depth,
        "bitrate": bitrate,
    }
