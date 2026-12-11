"""faster-whisper 子进程入口：输出带时间轴的歌词行。"""

from __future__ import annotations

import argparse
import json
import os
import site
import sys
import sysconfig
from pathlib import Path


def _add_cuda_dlls() -> None:
    """把 pip 安装的 nvidia-* 运行库加入 DLL 搜索路径，ctranslate2 才能用 GPU。"""
    folders: list[Path] = []
    roots: list[str] = []
    try:
        roots.extend(site.getsitepackages())
    except Exception:  # noqa: BLE001
        pass
    purelib = sysconfig.get_paths().get("purelib")
    if purelib:
        roots.append(purelib)
    for root in roots:
        try:
            folders.extend(Path(root).glob("nvidia/*/bin"))
        except OSError:
            continue
    cuda_path = os.environ.get("CUDA_PATH")
    if cuda_path:
        folders.append(Path(cuda_path) / "bin")
    if not folders:
        return
    if os.name == "nt":
        for folder in folders:
            try:
                os.add_dll_directory(str(folder))
            except OSError:
                pass
        os.environ["PATH"] = os.pathsep.join(str(folder) for folder in folders) + os.pathsep + os.environ.get("PATH", "")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--model-dir", default="")
    parser.add_argument("--language", default="")
    parser.add_argument("--device", default="auto")
    args = parser.parse_args()

    _add_cuda_dlls()
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:  # noqa: BLE001
        print(f"导入 faster-whisper 失败：{exc}", file=sys.stderr)
        return 2

    segments = None
    info = None
    if args.device == "cpu":
        devices = ["cpu"]
    elif args.device == "cuda":
        devices = ["cuda", "cpu"]
    else:
        devices = ["cuda", "cpu"]
    for device in devices:
        compute_type = "float16" if device == "cuda" else "int8"
        try:
            print(f"正在加载 Whisper 模型（{args.model} · {device}）…", flush=True)
            model = WhisperModel(
                args.model,
                device=device,
                compute_type=compute_type,
                download_root=args.model_dir or None,
            )
            print("正在识别语音…", flush=True)
            segments, info = model.transcribe(
                args.audio,
                language=args.language or None,
                vad_filter=True,
                beam_size=5,
            )
            # 生成器在迭代时才真正执行推理
            segments = list(segments)
            break
        except Exception as exc:  # noqa: BLE001
            print(f"{device} 识别失败：{exc}", flush=True)
            if device == "cpu":
                print("Whisper 识别失败", file=sys.stderr)
                return 1
    if segments is None or info is None:
        print("Whisper 识别失败", file=sys.stderr)
        return 1

    lines = []
    for segment in segments:
        text = str(segment.text or "").strip()
        if not text:
            continue
        lines.append({
            "start": round(float(segment.start), 3),
            "end": round(float(segment.end), 3),
            "text": text,
        })

    payload = {
        "language": str(getattr(info, "language", "") or ""),
        "duration": float(getattr(info, "duration", 0.0) or 0.0),
        "lines": lines,
    }
    print("RESULT:" + json.dumps(payload, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
