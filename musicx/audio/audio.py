"""音频参数与包络：EQ 频段、音量包络的分段线性换算。

实时播放与离线渲染共用 AUDIO_SPEC；模块不依赖 Flask / DB。可选滤镜
能力通过 filter_available 回调注入。
"""

from __future__ import annotations

import json


def _no_filter(name: str) -> bool:
    return False


AUDIO_SPEC = {
    "track_eq": {
        "bands": [
            {"type": "lowshelf", "freq": 80, "gain": 0, "q": 0.7},
            {"type": "peaking", "freq": 500, "gain": 0, "q": 1.0},
            {"type": "peaking", "freq": 3000, "gain": 0, "q": 1.0},
            {"type": "highshelf", "freq": 12000, "gain": 0, "q": 0.7},
        ],
        "freq_range": [20, 20000],
        "q_range": [0.1, 10],
        "gain_range": [-18, 18],
    },
    # 淡入淡出：tri 在 FFmpeg 里就是线性振幅，与前端 gain ramp 一致
    "fade": {"curve": "tri", "linear_amplitude": True},
    "envelope": {"gain_range": [0, 2]},
    "clip_gain_range": [0, 4],
    "track_volume_range": [0, 1.5],
}


def parse_track_eq(value) -> list[dict]:
    """解析轨道均衡 JSON，异常数据按空处理。"""
    try:
        data = json.loads(value or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    spec = AUDIO_SPEC["track_eq"]
    freq_min, freq_max = spec["freq_range"]
    gain_min, gain_max = spec["gain_range"]
    q_min, q_max = spec["q_range"]
    bands = []
    for item in data[: len(spec["bands"])]:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type") or "peaking")
        if kind not in {"lowshelf", "peaking", "highshelf"}:
            kind = "peaking"
        try:
            freq = max(float(freq_min), min(float(freq_max), float(item.get("freq", 1000))))
            gain = max(float(gain_min), min(float(gain_max), float(item.get("gain", 0))))
            q = max(float(q_min), min(float(q_max), float(item.get("q", 0.8))))
        except (TypeError, ValueError):
            continue
        bands.append({
            "type": kind,
            "freq": round(freq, 1),
            "gain": round(gain, 2),
            "q": round(q, 2),
        })
    return bands


def eq_filters_for_bands(bands: list[dict], filter_available=None) -> list[str]:
    filter_available = filter_available or _no_filter
    """把轨道 EQ 频段转换为 FFmpeg 滤镜。"""
    filters = []
    for band in bands:
        gain = float(band.get("gain", 0) or 0)
        if abs(gain) < 0.01:
            continue
        freq = float(band.get("freq", 1000))
        q = float(band.get("q", 0.8))
        kind = band.get("type", "peaking")
        if kind == "lowshelf" and filter_available("lowshelf"):
            filters.append(f"lowshelf=f={freq:.1f}:g={gain:.1f}")
        elif kind == "highshelf" and filter_available("highshelf"):
            filters.append(f"highshelf=f={freq:.1f}:g={gain:.1f}")
        else:
            filters.append(f"equalizer=f={freq:.1f}:t=q:w={q:.2f}:g={gain:.1f}")
    return filters


def parse_envelope(raw) -> list[dict]:
    """解析片段音量包络，点格式 {"t": 相对秒, "gain": 0~2}。"""
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    points: list[dict] = []
    gain_min, gain_max = AUDIO_SPEC["envelope"]["gain_range"]
    for item in data:
        try:
            t = max(0.0, float(item["t"]))
            gain = min(float(gain_max), max(float(gain_min), float(item["gain"])))
        except (KeyError, TypeError, ValueError):
            continue
        points.append({"t": t, "gain": gain})
    points.sort(key=lambda point: point["t"])
    return points


def envelope_json(value) -> str:
    """校验并序列化前端传来的包络点列表。"""
    if value is None:
        return "[]"
    if not isinstance(value, list):
        raise ValueError("包络格式不正确")
    gain_min, gain_max = AUDIO_SPEC["envelope"]["gain_range"]
    cleaned: list[dict] = []
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("包络点不合法")
        try:
            t = float(item.get("t"))
            gain = float(item.get("gain"))
        except (TypeError, ValueError):
            raise ValueError("包络点不合法") from None
        if t < 0 or not gain_min <= gain <= gain_max:
            raise ValueError("包络点需在范围内")
        cleaned.append({"t": round(t, 4), "gain": round(gain, 4)})
    cleaned.sort(key=lambda point: point["t"])
    return json.dumps(cleaned)


def envelope_expression(points: list[dict], length: float) -> str:
    """把包络点转成 ffmpeg volume 的分段线性表达式（t 为片段内秒数）。"""
    usable = [point for point in points if point["t"] <= length + 1e-6]
    if not usable:
        return ""
    if len(usable) == 1:
        return f"{usable[0]['gain']:.4f}"
    expression = f"{usable[-1]['gain']:.4f}"
    for index in range(len(usable) - 2, -1, -1):
        left = usable[index]
        right = usable[index + 1]
        span = max(right["t"] - left["t"], 1e-6)
        slope = (right["gain"] - left["gain"]) / span
        segment = (
            f"{left['gain']:.4f}+({slope:.5f})*(t-{left['t']:.4f})"
        )
        expression = f"if(lt(t,{right['t']:.4f}),{segment},{expression})"
    # 第一个点之前保持首点音量
    expression = f"if(lt(t,{usable[0]['t']:.4f}),{usable[0]['gain']:.4f},{expression})"
    return expression


def split_envelope(raw, offset: float) -> tuple[str, str]:
    """在片段内 offset 秒处切开包络，返回左右两段 JSON。"""
    points = parse_envelope(raw)
    if not points:
        return "[]", "[]"

    def value_at(t: float) -> float:
        if t <= points[0]["t"]:
            return points[0]["gain"]
        if t >= points[-1]["t"]:
            return points[-1]["gain"]
        for left, right in zip(points, points[1:]):
            if left["t"] <= t <= right["t"]:
                span = max(right["t"] - left["t"], 1e-6)
                return left["gain"] + (right["gain"] - left["gain"]) * (t - left["t"]) / span
        return points[-1]["gain"]

    cut_gain = round(value_at(offset), 4)
    left_points = [point for point in points if point["t"] < offset - 1e-6]
    right_points = [
        {"t": round(point["t"] - offset, 4), "gain": point["gain"]}
        for point in points
        if point["t"] > offset + 1e-6
    ]
    left_points.append({"t": round(offset, 4), "gain": cut_gain})
    right_points.insert(0, {"t": 0.0, "gain": cut_gain})
    return json.dumps(left_points), json.dumps(right_points)
