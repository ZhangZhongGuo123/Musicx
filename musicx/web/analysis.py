"""Frequency, sample, BPM, and clip diagnostic routes."""

from __future__ import annotations

import math
import re
import struct
import sys
import uuid
from array import array
from pathlib import Path

from flask import Blueprint, Response, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_analysis", __name__)


@bp.get("/api/clips/<clip_id>/frequency")
def api_clip_frequency(clip_id: str):
    """分析片段平均频谱，返回对数频率曲线与主要峰值。"""
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
    )
    if asset is None:
        return runtime.json_error("片段引用的素材不存在", 404)

    length = float(clip["src_out"]) - float(clip["src_in"])
    if length <= 0:
        return runtime.json_error("片段长度为 0")
    analyzed = min(length, 10.0)
    rate = 48000
    args = [
        runtime.FFMPEG,
        "-v",
        "error",
        "-ss",
        f"{float(clip['src_in']):.6f}",
        "-t",
        f"{analyzed:.6f}",
        "-i",
        asset["path"],
        "-map",
        "0:a",
        "-ac",
        "1",
        "-ar",
        str(rate),
        "-f",
        "f32le",
        "-",
    ]
    result = runtime.subprocess.run(args, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        return runtime.json_error("频谱分析失败：无法解码音频", 500)

    samples = array("f")
    samples.frombytes(result.stdout[: (len(result.stdout) // 4) * 4])
    if sys.byteorder == "big":
        samples.byteswap()
    if len(samples) < 512:
        return runtime.json_error("片段太短，无法分析频谱")

    size = 4096
    while size > len(samples):
        size >>= 1
    hop = size // 2
    window = [
        0.5 - 0.5 * math.cos(2.0 * math.pi * index / (size - 1))
        for index in range(size)
    ]

    max_frames = 8
    available = (len(samples) - size) // hop + 1
    frame_count = max(1, min(max_frames, available))
    step = max(1, available // frame_count)
    power = [0.0] * (size // 2)

    for frame in range(frame_count):
        offset = frame * step * hop
        chunk = samples[offset: offset + size]
        if len(chunk) < size:
            break
        buffer = [
            complex(float(chunk[index]) * window[index], 0.0)
            for index in range(size)
        ]
        runtime._fft(buffer)
        for bin_index in range(1, size // 2):
            magnitude = 2.0 * abs(buffer[bin_index]) / size
            power[bin_index] += magnitude * magnitude

    dbs = []
    for value in power:
        magnitude = math.sqrt(max(value / frame_count, 1e-18))
        dbs.append(20.0 * math.log10(max(magnitude, 1e-9)))

    bin_hz = rate / size
    nyquist = rate / 2
    fmax = min(20000.0, nyquist)
    # 512 个对数频点，在相邻 FFT bin 之间做线性插值（之前 256 点按最近 bin 取值，
    # 低端会出现一段一段的水平台阶，曲线也容易漏掉窄峰）。
    points = []
    point_count = 512
    last_bin = len(dbs) - 1
    for index in range(point_count):
        freq = 20.0 * math.pow(fmax / 20.0, index / (point_count - 1))
        exact = freq / bin_hz
        low = max(1, min(last_bin, int(math.floor(exact))))
        high = min(last_bin, low + 1)
        mix = max(0.0, min(1.0, exact - low))
        db = dbs[low] * (1.0 - mix) + dbs[high] * mix
        points.append({"f": round(freq, 1), "db": round(db, 1)})

    max_db = max(dbs[1:])
    candidates = []
    for bin_index in range(2, len(dbs) - 1):
        freq = bin_index * bin_hz
        if freq < 30 or freq > fmax:
            continue
        left, mid, right = dbs[bin_index - 1], dbs[bin_index], dbs[bin_index + 1]
        if not (mid >= left and mid >= right and mid >= max_db - 55):
            continue
        # 抛物线插值：峰值不落在 bin 中心，频率和 dB 估计都更准
        denom = left - 2.0 * mid + right
        delta = 0.5 * (left - right) / denom if abs(denom) > 1e-9 else 0.0
        delta = max(-0.5, min(0.5, delta))
        peak_freq = (bin_index + delta) * bin_hz
        peak_db = mid - 0.25 * (left - right) * delta
        if peak_freq < 30 or peak_freq > fmax:
            continue
        candidates.append((peak_db, peak_freq))
    candidates.sort(reverse=True)

    peaks = []
    for db, freq in candidates:
        if all(abs(math.log2(freq / item["freq"])) > 0.16 for item in peaks):
            peaks.append({"freq": round(freq, 1), "db": round(db, 1)})
        if len(peaks) >= 5:
            break

    return jsonify({
        "clip_id": clip_id,
        "duration": round(length, 3),
        "analyzed_seconds": round(analyzed, 3),
        "floor_db": -120,
        "points": points,
        "peaks": peaks,
    })


@bp.get("/api/assets/<asset_id>/samples")
def api_asset_samples(asset_id: str):
    """返回素材指定时间窗口的原始采样值，供采样级波形显示。"""
    asset = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return runtime.json_error("素材不存在", 404)
    rate = int(asset["sample_rate"] or 48000) or 48000
    duration = float(asset["duration"] or 0)
    fmt = (request.args.get("format") or "json").lower()
    binary = fmt == "i16"
    meta = runtime.read_wave_meta(asset_id)
    meta_fresh = False
    if isinstance(meta, dict) and meta.get("v") == runtime.WAVE_VERSION:
        try:
            stat = Path(asset["path"]).stat()
            meta_fresh = (
                meta.get("mtime") == int(stat.st_mtime)
                and meta.get("size") == stat.st_size
            )
        except OSError:
            meta_fresh = False
    cached_rate = 0
    if meta_fresh:
        try:
            cached_rate = int(meta.get("rate") or 0)
        except (TypeError, ValueError):
            cached_rate = 0
    if binary and cached_rate > 0:
        rate = cached_rate

    max_span = 4.0 if binary else 1.0
    try:
        start = float(request.args.get("start", 0))
        end = float(request.args.get("end", start + 0.1))
    except (TypeError, ValueError):
        return runtime.json_error("时间参数不合法")
    start = max(0.0, start)
    end = min(duration if duration > 0 else end, end)
    start = round(start * rate) / rate
    end = round(end * rate) / rate
    if end <= start:
        return runtime.json_error("时间范围不合法")
    if end - start > max_span:
        return runtime.json_error("采样窗口过大", 400)

    first = int(round(start * rate))
    count = int(round(end * rate)) - first

    if meta_fresh and meta.get("pcm") and cached_rate == rate:
        pcm_path = runtime.wave_paths(asset_id)[2]
        try:
            with pcm_path.open("rb") as handle:
                handle.seek(first * 2)
                raw = handle.read(count * 2)
        except OSError:
            raw = b""
        if len(raw) >= count * 2:
            if binary:
                response = Response(raw, mimetype="application/octet-stream")
                response.headers["X-Start"] = f"{start:.9f}"
                response.headers["X-Rate"] = str(rate)
                response.headers["X-Count"] = str(count)
                response.headers["Cache-Control"] = "public, max-age=600"
                return response
            values = array("h")
            values.frombytes(raw)
            if sys.byteorder == "big":
                values.byteswap()
            return jsonify({
                "asset_id": asset_id,
                "rate": rate,
                "start": round(start, 9),
                "values": [round(value / 32768.0, 5) for value in values],
            })

    channels = max(1, int(asset["channels"] or 1))
    args = [
        runtime.FFMPEG,
        "-v",
        "error",
        "-ss",
        f"{start:.6f}",
        "-t",
        f"{end - start:.6f}",
        "-i",
        asset["path"],
        "-map",
        "0:a",
        "-ac",
        str(channels),
        "-ar",
        str(rate),
        "-f",
        "f32le",
        "-",
    ]
    result = runtime.subprocess.run(args, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        return runtime.json_error("采样读取失败", 500)
    raw = array("f")
    raw.frombytes(result.stdout[: (len(result.stdout) // 4) * 4])
    if sys.byteorder == "big":
        raw.byteswap()
    frame_count = len(raw) // channels

    if binary:
        packed = array("h")
        for frame in range(frame_count):
            mix = (
                sum(raw[frame * channels + channel] for channel in range(channels))
                / channels
            )
            packed.append(int(max(-32768, min(32767, round(mix * 32767)))))
        if sys.byteorder == "big":
            packed.byteswap()
        response = Response(packed.tobytes(), mimetype="application/octet-stream")
        response.headers["X-Start"] = f"{start:.9f}"
        response.headers["X-Rate"] = str(rate)
        response.headers["X-Count"] = str(len(packed))
        return response

    values = [
        round(
            sum(raw[frame * channels + channel] for channel in range(channels))
            / channels,
            5,
        )
        for frame in range(frame_count)
    ]
    return jsonify({
        "asset_id": asset_id,
        "rate": rate,
        "start": round(start, 6),
        "values": values,
    })


def patch_sample_stream(
    source: str | Path,
    target: Path,
    rate: int,
    channels: int,
    index: int,
    value: float,
) -> None:
    """把素材第 index 帧的所有声道改成 value，流式重写整个文件。"""
    frame_bytes = max(1, channels * 4)
    block = max(frame_bytes, (1 << 16) // frame_bytes * frame_bytes)
    patched = struct.pack("<" + "f" * channels, *([value] * channels))
    offset = index * frame_bytes

    decode_args = [
        runtime.FFMPEG,
        "-v",
        "error",
        "-i",
        str(source),
        "-map",
        "0:a",
        "-ac",
        str(channels),
        "-ar",
        str(rate),
        "-f",
        "f32le",
        "pipe:1",
    ]
    encode_args = [
        runtime.FFMPEG,
        "-v",
        "error",
        "-y",
        "-f",
        "f32le",
        "-ar",
        str(rate),
        "-ac",
        str(channels),
        "-i",
        "pipe:0",
        "-c:a",
        "pcm_s16le",
        str(target),
    ]
    decoder = runtime.subprocess.Popen(
        decode_args,
        stdout=runtime.subprocess.PIPE,
        stderr=runtime.subprocess.DEVNULL,
    )
    encoder = runtime.subprocess.Popen(
        encode_args,
        stdin=runtime.subprocess.PIPE,
        stdout=runtime.subprocess.DEVNULL,
        stderr=runtime.subprocess.DEVNULL,
    )
    assert decoder.stdout is not None and encoder.stdin is not None
    written = 0
    try:
        while True:
            chunk = decoder.stdout.read(block)
            if not chunk:
                break
            if written <= offset < written + len(chunk):
                start = offset - written
                chunk = chunk[:start] + patched + chunk[start + len(patched):]
            encoder.stdin.write(chunk)
            written += len(chunk)
        encoder.stdin.close()
        encoder.wait()
        decoder.wait()
    except (BrokenPipeError, OSError) as exc:
        target.unlink(missing_ok=True)
        raise RuntimeError(f"采样写回失败：{exc}") from exc
    finally:
        for pipe in (decoder.stdout, encoder.stdin):
            try:
                pipe.close()
            except OSError:
                pass
        for process in (decoder, encoder):
            if process.poll() is None:
                process.kill()
    if written <= offset:
        target.unlink(missing_ok=True)
        raise RuntimeError("采样位置超出音频长度")
    if decoder.returncode != 0 or encoder.returncode != 0:
        target.unlink(missing_ok=True)
        raise RuntimeError("采样写回失败")


@bp.post("/api/clips/<clip_id>/sample-edit")
def api_sample_edit(clip_id: str):
    """把片段某个采样点的值改为指定幅度（破坏性，生成新素材）。"""
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
    )
    if asset is None:
        return runtime.json_error("片段引用的素材不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        src_time = float(data.get("src_time"))
        value = float(data.get("value"))
    except (TypeError, ValueError):
        return runtime.json_error("采样参数不合法")
    rate = int(asset["sample_rate"] or 48000) or 48000
    channels = int(asset["channels"] or 1) or 1
    value = max(-1.0, min(1.0, value))

    frame_count = int(round(float(asset["duration"] or 0) * rate))
    if frame_count <= 0:
        return runtime.json_error("素材没有可编辑的采样", 400)
    index = max(0, min(frame_count - 1, int(round(src_time * rate))))

    new_asset_id = uuid.uuid4().hex
    output = runtime.ASSET_DIR / f"{new_asset_id}.wav"
    try:
        runtime.patch_sample_stream(
            asset["path"], output, rate, channels, index, value
        )
    except RuntimeError as exc:
        return runtime.json_error(str(exc), 500)

    try:
        meta = runtime.probe_audio(output)
    except Exception as exc:  # noqa: BLE001
        output.unlink(missing_ok=True)
        return runtime.json_error(f"采样结果无法读取：{exc}", 500)
    try:
        peaks = runtime.compute_peaks(output, meta["duration"])
    except Exception:  # noqa: BLE001
        peaks = []
    runtime.write_peak_cache(new_asset_id, peaks)
    display_name = f"{runtime.safe_file_stem(asset['filename'])}_样本编辑.wav"
    runtime.execute(
        "INSERT INTO assets(id, project_id, filename, path, duration, sample_rate, "
        "channels, bitrate, codec, size, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            new_asset_id,
            asset["project_id"],
            display_name,
            str(output),
            meta["duration"],
            meta["sample_rate"],
            meta["channels"],
            meta["bitrate"],
            meta["codec"],
            meta["size"],
            runtime.now_iso(),
        ),
    )
    runtime.execute(
        "UPDATE clips SET asset_id = ? WHERE id = ?",
        (new_asset_id, clip_id),
    )

    new_clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    new_asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (new_asset_id,)
    )
    return jsonify({
        "clip": runtime.serialize_clip(new_clip),
        "asset": runtime.serialize_asset(new_asset),
        "src_time": src_time,
        "value": value,
        "sample_index": index,
    })


@bp.get("/api/assets/<asset_id>/bpm")
def api_asset_bpm(asset_id: str):
    """多频带谱通量 + 自相关的速度估计，可指定片段分析范围。"""
    asset = runtime.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
    if asset is None:
        return runtime.json_error("素材不存在", 404)
    try:
        import numpy as np
    except ImportError:  # pragma: no cover
        return runtime.json_error("BPM 检测需要 numpy", 500)

    duration = float(asset["duration"] or 0)
    try:
        start = max(0.0, float(request.args.get("start", 0) or 0))
        end_arg = request.args.get("end", type=float)
    except (TypeError, ValueError):
        return runtime.json_error("时间范围不合法")
    end = min(duration, end_arg) if end_arg is not None else duration
    if duration > 0:
        start = min(start, max(0.0, duration - 0.5))
        end = max(start, end)
    if end - start < 2.0:
        return runtime.json_error("选中范围太短（至少 2 秒）", 400)
    limit = min(120.0, end - start)

    rate = 22050
    args = [
        runtime.FFMPEG,
        "-v",
        "error",
        "-ss",
        f"{start:.3f}",
        "-t",
        f"{limit:.3f}",
        "-i",
        asset["path"],
        "-map",
        "0:a",
        "-ac",
        "1",
        "-ar",
        str(rate),
        "-f",
        "f32le",
        "-",
    ]
    result = runtime.subprocess.run(args, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        return runtime.json_error("无法解码音频进行测速", 500)

    samples = np.frombuffer(
        result.stdout[: (len(result.stdout) // 4) * 4], dtype="<f4"
    ).astype(np.float32)
    if samples.size < rate:
        return runtime.json_error("音频太短，无法检测 BPM")

    frame = 2048
    hop = 256
    count = 1 + (samples.size - frame) // hop
    if count < 16:
        return runtime.json_error("音频太短，无法检测 BPM")
    frames = np.lib.stride_tricks.sliding_window_view(samples, frame)[::hop][:count]
    window = np.hanning(frame).astype(np.float32)
    spectrum = np.abs(np.fft.rfft(frames * window, axis=1))
    logspec = np.log1p(spectrum * 10.0)
    flux = np.maximum(np.diff(logspec, axis=0), 0.0)

    freqs = np.fft.rfftfreq(frame, 1.0 / rate)
    weight = np.ones(freqs.shape, dtype=np.float32)
    weight[freqs < 40] = 0.2
    weight[(freqs >= 200) & (freqs <= 3000)] = 1.6
    weight[freqs > 8000] = 0.6
    envelope = (flux * weight).sum(axis=1).astype(np.float32)
    envelope -= envelope.mean()
    envelope = np.maximum(envelope, 0.0)
    envelope = np.convolve(
        envelope,
        np.array([0.2, 0.6, 0.2], dtype=np.float32),
        mode="same",
    )

    threshold = float(envelope.mean()) * 0.3
    active = np.nonzero(envelope > threshold)[0]
    if active.size > 32:
        envelope = envelope[active[0]: active[-1] + 1]
    if envelope.size < 32:
        return runtime.json_error("音频太短，无法检测 BPM")

    fps = rate / hop
    envelope = envelope - envelope.mean()
    max_lag = int(math.ceil(fps * 60.0 / 40.0))
    size = 1
    while size < envelope.size * 2:
        size *= 2
    ac_spectrum = np.fft.rfft(envelope, n=size)
    autocorr = np.fft.irfft(ac_spectrum * np.conj(ac_spectrum), n=size)[: max_lag + 1]
    autocorr = autocorr / (float(autocorr[0]) + 1e-9)

    def ac_at(lag: float) -> float:
        index = int(round(lag))
        return float(autocorr[index]) if 0 <= index < autocorr.size else 0.0

    def comb(lag: float) -> float:
        return (
            ac_at(lag)
            + 0.6 * ac_at(lag * 2)
            + 0.3 * ac_at(lag * 4)
            + 0.25 * ac_at(lag / 2)
            + 0.15 * ac_at(lag / 3)
        )

    lags = np.arange(1, max_lag + 1, dtype=np.float64)
    bpms = 60.0 * fps / lags
    valid = (bpms >= 45.0) & (bpms <= 220.0)
    lags = lags[valid]
    bpms = bpms[valid]
    if lags.size == 0:
        return runtime.json_error("无法估计速度", 500)

    scores = np.array([
        comb(float(lag))
        * math.exp(-0.5 * (math.log2(float(bpm) / 105.0) / 0.85) ** 2)
        for lag, bpm in zip(lags, bpms)
    ])
    best_index = int(np.argmax(scores))
    best_lag = float(lags[best_index])
    best_score = float(scores[best_index])
    best_bpm = 60.0 * fps / best_lag

    if best_bpm > 145.0 and best_lag * 2 <= max_lag:
        half_score = comb(best_lag * 2) * math.exp(
            -0.5 * (math.log2((best_bpm / 2.0) / 105.0) / 0.85) ** 2
        )
        if half_score >= 0.45 * best_score:
            best_lag *= 2.0
            best_score = half_score
            best_bpm /= 2.0
    elif best_bpm < 60.0 and best_lag / 2 >= 1:
        double_score = comb(best_lag / 2) * math.exp(
            -0.5 * (math.log2((best_bpm * 2.0) / 105.0) / 0.85) ** 2
        )
        if double_score >= 0.45 * best_score:
            best_lag /= 2.0
            best_score = double_score
            best_bpm *= 2.0

    previous = ac_at(best_lag - 1)
    current = ac_at(best_lag)
    following = ac_at(best_lag + 1)
    denominator = previous - 2.0 * current + following
    refined = best_lag
    if abs(denominator) > 1e-12:
        refined += max(
            -0.5,
            min(0.5, 0.5 * (previous - following) / denominator),
        )
    detected = max(40.0, min(220.0, 60.0 * fps / refined))

    return jsonify({
        "bpm": round(detected, 1),
        "analyzed_seconds": round(samples.size / rate, 2),
        "confidence": round(best_score, 3),
        "start": round(start, 3),
    })


@bp.get("/api/clips/<clip_id>/diagnose")
def api_diagnose_clip(clip_id: str):
    """扫描片段范围的削波、静音、直流偏移等常见问题。"""
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)
    asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
    )
    if asset is None:
        return runtime.json_error("片段引用的素材不存在", 404)

    length = float(clip["src_out"]) - float(clip["src_in"])
    if length <= 0:
        return runtime.json_error("片段长度为 0")

    args = [
        runtime.FFMPEG,
        "-hide_banner",
        "-nostats",
        "-ss",
        f"{float(clip['src_in']):.6f}",
        "-t",
        f"{length:.6f}",
        "-i",
        asset["path"],
        "-af",
        "astats=metadata=1:reset=0,silencedetect=noise=-50dB:d=0.35",
        "-f",
        "null",
        "-",
    ]
    result = runtime.subprocess.run(
        args,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    output = result.stderr or ""
    if result.returncode != 0:
        tail = output.strip().splitlines()
        return runtime.json_error(
            "诊断失败：" + (tail[-1] if tail else "未知错误"), 500
        )

    def last_float(pattern: str) -> float | None:
        matches = re.findall(pattern, output)
        if not matches:
            return None
        value = matches[-1]
        if value in {"-inf", "inf", "nan"}:
            return None
        try:
            return float(value)
        except ValueError:
            return None

    peak_db = last_float(r"Peak level dB:\s*(-?[\d.]+|-inf)")
    rms_db = last_float(r"RMS level dB:\s*(-?[\d.]+|-inf)")
    dc_offset = last_float(r"DC offset:\s*(-?[\d.]+)")
    peak_count = int(last_float(r"Peak count:\s*(\d+)") or 0)
    clipping = peak_count if peak_db is not None and peak_db >= -0.05 else 0

    silences = []
    silence_start = None
    for match in re.finditer(r"silence_(start|end):\s*([\d.]+)", output):
        kind, value = match.group(1), float(match.group(2))
        if kind == "start":
            silence_start = value
        elif silence_start is not None:
            silences.append({
                "start": round(silence_start, 3),
                "end": round(value, 3),
                "duration": round(max(0.0, value - silence_start), 3),
            })
            silence_start = None
    if silence_start is not None:
        silences.append({
            "start": round(silence_start, 3),
            "end": round(length, 3),
            "duration": round(max(0.0, length - silence_start), 3),
        })
    silence_total = round(sum(item["duration"] for item in silences), 3)

    warnings = []
    if clipping > 0:
        warnings.append(f"检测到削波（{clipping} 个满幅采样点）")
    elif peak_db is not None and peak_db > -0.2:
        warnings.append("峰值接近 0 dBFS，注意削波风险")
    if silence_total >= 0.35:
        warnings.append(f"包含 {silence_total:.2f} 秒静音")
    if dc_offset is not None and abs(dc_offset) > 0.02:
        warnings.append("存在明显直流偏移")
    if not warnings:
        warnings.append("未发现明显问题")

    return jsonify({
        "clip_id": clip_id,
        "duration": round(length, 3),
        "peak_db": None if peak_db is None else round(peak_db, 2),
        "rms_db": None if rms_db is None else round(rms_db, 2),
        "dc_offset": None if dc_offset is None else round(dc_offset, 5),
        "clipping": clipping,
        "silences": silences[:20],
        "silence_total": silence_total,
        "warnings": warnings,
    })
