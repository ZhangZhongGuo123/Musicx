"""效果机架：处理参数定义与 FFmpeg 滤镜链生成。

只负责“参数 -> 滤镜字符串”，不碰项目、数据库或子进程。可选能力
（rubberband 等）通过 filter_available 回调注入，模块本身不依赖 app。
"""

from __future__ import annotations


def _no_filter(name: str) -> bool:
    """未注入能力探测时的默认：视为没有可选滤镜，走降级路径。"""
    return False


OPERATIONS: dict[str, dict] = {
    "gain": {
        "label": "增益",
        "category": "音量",
        "desc": "整体提升或衰减音量，不做动态处理。",
        "params": [
            {"key": "db", "label": "增益 (dB)", "min": -24, "max": 24, "step": 0.5, "default": 0},
        ],
    },
    "normalize": {
        "label": "响度归一化",
        "category": "音量",
        "desc": "按 EBU R128 标准统一响度，适合发布。",
        "params": [
            {"key": "i", "label": "目标响度 (LUFS)", "min": -30, "max": -5, "step": 0.5, "default": -16},
            {"key": "tp", "label": "峰值上限 (dBTP)", "min": -3, "max": 0, "step": 0.1, "default": -1.5},
        ],
    },
    "compressor": {
        "label": "动态压缩",
        "category": "动态",
        "desc": "压小动态范围，让整体响度更稳定。",
        "params": [
            {"key": "threshold_db", "label": "阈值 (dB)", "min": -50, "max": 0, "step": 1, "default": -18},
            {"key": "ratio", "label": "压缩比", "min": 1, "max": 20, "step": 0.5, "default": 3},
            {"key": "makeup", "label": "补偿增益", "min": 1, "max": 4, "step": 0.1, "default": 1},
        ],
    },
    "limiter": {
        "label": "峰值限幅",
        "category": "动态",
        "desc": "限制瞬态峰值，防止削波。放在处理链最后更合适。",
        "params": [
            {"key": "ceiling", "label": "峰值上限 (dB)", "min": -12, "max": 0, "step": 0.5, "default": -1},
        ],
    },
    "gate": {
        "label": "噪声门",
        "category": "动态",
        "desc": "低于门限的声音直接压掉，适合清理呼吸声和底噪。",
        "params": [
            {"key": "threshold_db", "label": "门限 (dB)", "min": -80, "max": -10, "step": 1, "default": -40},
            {"key": "ratio", "label": "压缩比", "min": 1, "max": 10, "step": 0.5, "default": 2},
        ],
    },
    "dynaudnorm": {
        "label": "动态响度",
        "category": "动态",
        "desc": "按窗口自动调整响度，适合忽大忽小的录音。",
        "params": [
            {"key": "framelen", "label": "窗口 (ms)", "min": 10, "max": 2000, "step": 10, "default": 500},
            {"key": "gauss", "label": "平滑度", "min": 3, "max": 31, "step": 1, "default": 15},
        ],
    },
    "highpass": {
        "label": "高通滤波",
        "category": "均衡与滤波",
        "desc": "切掉低频轰鸣、桌面震动等噪音。",
        "params": [
            {"key": "frequency", "label": "截止频率 (Hz)", "min": 20, "max": 2000, "step": 5, "default": 80},
        ],
    },
    "lowpass": {
        "label": "低通滤波",
        "category": "均衡与滤波",
        "desc": "切掉高频嘶声，让声音更柔和。",
        "params": [
            {"key": "frequency", "label": "截止频率 (Hz)", "min": 1000, "max": 20000, "step": 100, "default": 12000},
        ],
    },
    "eq": {
        "label": "三段均衡",
        "category": "均衡与滤波",
        "desc": "分别调整低频、中频、高频的增益。",
        "params": [
            {"key": "low", "label": "低频 (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "mid", "label": "中频 (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "high", "label": "高频 (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
        ],
    },
    "eq5": {
        "label": "五段均衡",
        "category": "均衡与滤波",
        "desc": "60 / 250 / 1k / 4k / 12k 五个频段，做更细的音色调整。",
        "params": [
            {"key": "low", "label": "60 Hz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "lowmid", "label": "250 Hz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "mid", "label": "1 kHz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "highmid", "label": "4 kHz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
            {"key": "high", "label": "12 kHz (dB)", "min": -12, "max": 12, "step": 0.5, "default": 0},
        ],
    },
    "denoise": {
        "label": "FFT 降噪",
        "category": "修复",
        "desc": "频谱降噪，适合底噪明显的录音。",
        "params": [
            {"key": "nr", "label": "降噪强度", "min": 6, "max": 30, "step": 1, "default": 12},
            {"key": "nf", "label": "噪声门限 (dB)", "min": -80, "max": -20, "step": 1, "default": -25},
        ],
    },
    "deesser": {
        "label": "去齿音",
        "category": "修复",
        "desc": "压制人声里的 s / sh 高频刺耳声。",
        "params": [
            {"key": "intensity", "label": "强度", "min": 0, "max": 1, "step": 0.05, "default": 0.5},
        ],
    },
    "declick": {
        "label": "去爆音 / 咔哒声",
        "category": "修复",
        "desc": "修复黑胶转录或录音中的咔哒、爆点。",
        "params": [
            {"key": "window", "label": "检测窗口", "min": 10, "max": 100, "step": 1, "default": 55},
            {"key": "threshold", "label": "灵敏度", "min": 1, "max": 100, "step": 1, "default": 2},
        ],
    },
    "reverb": {
        "label": "混响 / 延迟",
        "category": "空间",
        "desc": "加入空间反射感，适合人声和氛围。",
        "params": [
            {"key": "decay", "label": "衰减", "min": 0, "max": 0.9, "step": 0.05, "default": 0.4},
            {"key": "delay", "label": "延迟 (ms)", "min": 10, "max": 200, "step": 5, "default": 60},
        ],
    },
    "stereo": {
        "label": "立体声加宽",
        "category": "空间",
        "desc": "拉开左右声道，让声场更宽。",
        "params": [
            {"key": "amount", "label": "强度", "min": 0, "max": 1, "step": 0.05, "default": 0.5},
        ],
    },
    "chorus": {
        "label": "合唱",
        "category": "空间",
        "desc": "复制并轻微延迟声音，做出多人齐奏的厚度。",
        "params": [
            {"key": "delay", "label": "延迟 (ms)", "min": 20, "max": 80, "step": 1, "default": 50},
            {"key": "rate", "label": "速度 (Hz)", "min": 0.1, "max": 2, "step": 0.05, "default": 0.5},
        ],
    },
    "flanger": {
        "label": "镶边",
        "category": "空间",
        "desc": "短延迟叠加产生扫频金属感，适合吉他和合成器。",
        "params": [
            {"key": "delay", "label": "延迟 (ms)", "min": 0, "max": 30, "step": 0.5, "default": 2.5},
            {"key": "depth", "label": "深度", "min": 0, "max": 10, "step": 0.5, "default": 2},
            {"key": "regen", "label": "反馈", "min": -95, "max": 95, "step": 1, "default": 0},
        ],
    },
    "phaser": {
        "label": "相位效果",
        "category": "空间",
        "desc": "轻微移动的相位扫频，比镶边更柔和。",
        "params": [
            {"key": "delay", "label": "延迟", "min": 0, "max": 5, "step": 0.1, "default": 3},
            {"key": "decay", "label": "衰减", "min": 0, "max": 0.99, "step": 0.05, "default": 0.4},
            {"key": "speed", "label": "速度 (Hz)", "min": 0.1, "max": 2, "step": 0.05, "default": 0.5},
        ],
    },
    "speed": {
        "label": "变速 / 变调",
        "category": "时间与音高",
        "desc": "同时改变速度和音高，会改变片段时长。",
        "params": [
            {"key": "tempo", "label": "速度倍率", "min": 0.5, "max": 2, "step": 0.01, "default": 1},
            {"key": "pitch", "label": "音高倍率", "min": 0.5, "max": 2, "step": 0.01, "default": 1},
        ],
    },
    "atempo": {
        "label": "变速（保持音高）",
        "category": "时间与音高",
        "desc": "只改变速度、不改变音高，适合调整节奏。",
        "params": [
            {"key": "tempo", "label": "速度倍率", "min": 0.5, "max": 2, "step": 0.01, "default": 1},
        ],
    },
    "pitch": {
        "label": "变调（保持速度）",
        "category": "时间与音高",
        "desc": "按半音升降音高，时长不变。Rubber Band 不可用时自动用采样率法替代。",
        "params": [
            {"key": "semitones", "label": "半音", "min": -12, "max": 12, "step": 1, "default": 0},
        ],
    },
    "reverse": {
        "label": "倒放",
        "category": "时间与音高",
        "desc": "把整个片段反向播放。",
        "params": [],
    },
}


def resolve_params(operation: str, params: dict) -> dict:
    definition = OPERATIONS.get(operation)
    if definition is None:
        raise ValueError("未知的处理方式")
    values = {}
    for spec in definition["params"]:
        try:
            value = float(params.get(spec["key"], spec["default"]))
        except (TypeError, ValueError):
            value = float(spec["default"])
        values[spec["key"]] = max(float(spec["min"]), min(float(spec["max"]), value))
    return values


def effect_chain(operation: str, values: dict, filter_available=None) -> list[str]:
    filter_available = filter_available or _no_filter
    if operation == "gain":
        if abs(values["db"]) < 0.01:
            return []
        return [f"volume={values['db']:.1f}dB"]
    if operation == "denoise":
        return [f"afftdn=nr={values['nr']:.0f}:nf={values['nf']:.0f}"]
    if operation == "highpass":
        return [f"highpass=f={values['frequency']:.0f}"]
    if operation == "lowpass":
        return [f"lowpass=f={values['frequency']:.0f}"]
    if operation == "eq":
        chain = []
        if abs(values["low"]) > 0.01:
            chain.append(f"bass=g={values['low']:.1f}")
        if abs(values["mid"]) > 0.01:
            chain.append(f"equalizer=f=1000:t=q:w=1:g={values['mid']:.1f}")
        if abs(values["high"]) > 0.01:
            chain.append(f"treble=g={values['high']:.1f}")
        return chain
    if operation == "eq5":
        chain = []
        for key, frequency in (
            ("low", 60), ("lowmid", 250), ("mid", 1000),
            ("highmid", 4000), ("high", 12000),
        ):
            if abs(values[key]) > 0.01:
                chain.append(f"equalizer=f={frequency}:t=q:w=1:g={values[key]:.1f}")
        return chain
    if operation == "compressor":
        threshold = 10 ** (values["threshold_db"] / 20)
        return [
            f"acompressor=threshold={threshold:.4f}:ratio={values['ratio']:.2f}"
            f":attack=5:release=120:makeup={values['makeup']:.2f}"
        ]
    if operation == "limiter":
        ceiling = 10 ** (values["ceiling"] / 20)
        return [f"alimiter=limit={ceiling:.4f}:attack=5:release=50"]
    if operation == "gate":
        threshold = 10 ** (values["threshold_db"] / 20)
        return [
            f"agate=threshold={threshold:.5f}:ratio={values['ratio']:.1f}"
            ":attack=10:release=150"
        ]
    if operation == "dynaudnorm":
        return [f"dynaudnorm=f={values['framelen']:.0f}:g={values['gauss']:.0f}"]
    if operation == "deesser":
        return [f"deesser=i={values['intensity']:.2f}:m=0.5:f=0.5"]
    if operation == "declick":
        return [f"adeclick=w={values['window']:.0f}:t={values['threshold']:.0f}"]
    if operation == "reverb":
        delay = values["delay"]
        decay = values["decay"]
        return [
            f"aecho=0.8:0.9:{delay:.0f}|{delay * 2:.0f}"
            f":{decay:.2f}|{decay * 0.5:.2f}"
        ]
    if operation == "stereo":
        amount = values["amount"]
        return [
            f"stereowiden=delay=20:feedback={0.3 * amount:.2f}"
            f":crossfeed={0.3 * amount:.2f}:drymix={1 - 0.2 * amount:.2f}"
        ]
    if operation == "chorus":
        rate = values["rate"]
        delay = values["delay"]
        return [
            f"chorus=0.6:0.9:{delay:.0f}|{delay * 1.4:.0f}"
            f":0.4|0.32:0.25|0.4:{rate:.2f}|{rate * 0.8:.2f}"
        ]
    if operation == "flanger":
        return [
            f"flanger=delay={values['delay']:.1f}:depth={values['depth']:.1f}"
            f":regen={values['regen']:.0f}:width=71:phase=25"
        ]
    if operation == "phaser":
        return [
            f"aphaser=in_gain=0.4:out_gain=0.74:delay={values['delay']:.1f}"
            f":decay={values['decay']:.2f}:speed={values['speed']:.2f}:type=t"
        ]
    if operation == "normalize":
        return [f"loudnorm=I={values['i']:.1f}:TP={values['tp']:.1f}:LRA=11"]
    if operation == "speed":
        if abs(values["tempo"] - 1) < 0.001 and abs(values["pitch"] - 1) < 0.001:
            return []
        if filter_available("rubberband"):
            return [
                f"rubberband=tempo={values['tempo']:.3f}:pitch={values['pitch']:.3f}"
            ]
        # 没有 rubberband 时，速度用 atempo，音高用采样率法
        chain = []
        if abs(values["tempo"] - 1) >= 0.001:
            chain.append(f"atempo={values['tempo']:.3f}")
        if abs(values["pitch"] - 1) >= 0.001:
            chain.append(f"asetrate=48000*{values['pitch']:.4f}")
            chain.append("aresample=48000")
            chain.append(f"atempo={1 / values['pitch']:.4f}")
        return chain
    if operation == "atempo":
        if abs(values["tempo"] - 1) < 0.001:
            return []
        return [f"atempo={values['tempo']:.3f}"]
    if operation == "pitch":
        semitones = values["semitones"]
        if abs(semitones) < 0.01:
            return []
        factor = 2 ** (semitones / 12)
        if filter_available("rubberband"):
            return [f"rubberband=pitch={factor:.4f}"]
        return [
            f"asetrate=48000*{factor:.4f}",
            "aresample=48000",
            f"atempo={1 / factor:.4f}",
        ]
    if operation == "reverse":
        return ["areverse"]
    return []


def build_chain(steps: list, filter_available=None) -> list[str]:
    """把效果机架的多步处理拼成一条 FFmpeg 滤镜链。"""
    chain: list[str] = []
    for step in steps:
        if not isinstance(step, dict) or step.get("bypass"):
            continue
        operation = str(step.get("operation") or "")
        if operation not in OPERATIONS:
            raise ValueError("未知的处理方式")
        values = resolve_params(operation, step.get("params") or {})
        chain.extend(effect_chain(operation, values, filter_available))
    return chain


def stretch_chain(factor: float) -> list[str]:
    """factor 为时长倍率（2 表示拉长到两倍），内部换算成 1/factor 的 atempo 串联。"""
    steps: list[str] = []
    remaining = 1.0 / factor
    while remaining > 2.0:
        steps.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5:
        steps.append("atempo=0.5")
        remaining /= 0.5
    if abs(remaining - 1.0) > 0.001:
        steps.append(f"atempo={remaining:.5f}")
    return steps
