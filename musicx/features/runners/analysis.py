"""Librosa 子进程入口：调性、BPM、节拍与和弦进行。"""

from __future__ import annotations

import argparse
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--sample-rate", type=int, default=22050)
    args = parser.parse_args()

    try:
        import librosa
        import numpy as np
    except Exception as exc:  # noqa: BLE001
        print(f"导入 librosa 失败：{exc}", file=sys.stderr)
        return 2

    print("正在解码音频…", flush=True)
    try:
        audio, sr = librosa.load(args.audio, sr=args.sample_rate, mono=True)
    except Exception as exc:  # noqa: BLE001
        print(f"音频解码失败：{exc}", file=sys.stderr)
        return 1
    if audio.size == 0:
        print("音频为空", file=sys.stderr)
        return 1

    print("正在检测节拍…", flush=True)
    tempo, beat_frames = librosa.beat.beat_track(y=audio, sr=sr)
    tempo_value = float(np.atleast_1d(tempo)[0]) if np.size(tempo) else 0.0
    beats = librosa.frames_to_time(beat_frames, sr=sr)

    print("正在检测调性…", flush=True)
    chroma = librosa.feature.chroma_cqt(y=audio, sr=sr)
    chroma_mean = chroma.mean(axis=1)
    notes = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
    major_profile = np.array(
        [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
    )
    minor_profile = np.array(
        [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
    )
    best_key = notes[0]
    best_scale = "major"
    best_score = -2.0
    for index in range(12):
        for scale, profile in (("major", major_profile), ("minor", minor_profile)):
            rotated = np.roll(profile, index)
            try:
                score = float(np.corrcoef(chroma_mean, rotated)[0, 1])
            except Exception:  # noqa: BLE001
                score = -1.0
            if score > best_score:
                best_score = score
                best_key = notes[index]
                best_scale = scale

    print("正在检测和弦…", flush=True)
    hop = 2048
    chord_chroma = librosa.feature.chroma_cqt(y=audio, sr=sr, hop_length=hop)
    if chord_chroma.size:
        smooth = np.apply_along_axis(
            lambda row: np.convolve(row, np.ones(11) / 11.0, mode="same"),
            1,
            chord_chroma,
        )
        templates = []
        matrix = []
        for index in range(12):
            for suffix, intervals in (("", (0, 4, 7)), ("m", (0, 3, 7))):
                template = np.zeros(12)
                for step in intervals:
                    template[(index + step) % 12] = 1.0
                template /= np.linalg.norm(template)
                templates.append(notes[index] + suffix)
                matrix.append(template)
        matrix = np.array(matrix)
        norms = np.linalg.norm(smooth, axis=0)
        norms[norms == 0] = 1.0
        normalized = smooth / norms
        scores = matrix @ normalized
        best_indices = np.argmax(scores, axis=0)
        times = librosa.frames_to_time(
            np.arange(best_indices.shape[0]), sr=sr, hop_length=hop
        )
        progression = []
        for frame_index, template_index in enumerate(best_indices):
            label = templates[template_index] if template_index < len(templates) else ""
            if not label:
                continue
            start = float(times[frame_index])
            if progression and progression[-1]["label"] == label:
                progression[-1]["end"] = round(start, 2)
            else:
                progression.append({
                    "start": round(start, 2),
                    "end": round(start, 2),
                    "label": label,
                })
            if len(progression) >= 240:
                break
        # 合并过短的和弦段，避免 UI 里出现大量 0.1 秒碎片
        cleaned = []
        for segment in progression:
            if cleaned and segment["end"] - segment["start"] < 0.5:
                cleaned[-1]["end"] = segment["end"]
            else:
                cleaned.append(segment)
        progression = []
        for segment in cleaned:
            if progression and progression[-1]["label"] == segment["label"]:
                progression[-1]["end"] = segment["end"]
            else:
                progression.append(segment)
    else:
        progression = []

    # 拍号建议：按"每小节几拍"分组统计重音位置，取周期性最强的一组。
    # 只是给用户的参考值，最终仍由用户在测速对话框里确认。
    time_signature = 4
    time_signature_confidence = 0.0
    try:
        if beats.size >= 8:
            print("正在估计拍号…", flush=True)
            onset_env = librosa.onset.onset_strength(y=audio, sr=sr)
            onset_times = librosa.times_like(onset_env, sr=sr)
            strengths = np.interp(beats, onset_times, onset_env)
            strengths = strengths - float(strengths.mean())
            spread = float(strengths.std()) or 1.0
            best_n = 4
            best_score = 0.0
            for candidate in (2, 3, 4, 5, 6):
                if strengths.size < candidate * 2:
                    continue
                accents = np.array([
                    float(strengths[offset::candidate].mean())
                    for offset in range(candidate)
                    if strengths[offset::candidate].size
                ])
                if accents.size < 2:
                    continue
                score = float(accents.max() - accents.min())
                if score > best_score:
                    best_score = score
                    best_n = candidate
            time_signature = int(best_n)
            time_signature_confidence = round(min(1.0, best_score / (spread * 2.0)), 2)
    except Exception:  # noqa: BLE001
        time_signature = 4
        time_signature_confidence = 0.0

    payload = {
        "key": best_key,
        "scale": best_scale,
        "key_strength": round(best_score, 4),
        "bpm": round(tempo_value, 2),
        "beat_confidence": 0.0,
        "beats": [round(float(item), 3) for item in list(beats)[:400]],
        "chords": progression,
        "time_signature": time_signature,
        "time_signature_confidence": time_signature_confidence,
        "duration": round(audio.size / float(sr), 2),
    }
    print("RESULT:" + json.dumps(payload, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
