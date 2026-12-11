"""UVR 分离入口：在独立的 .venv-uvr 环境中调用 audio-separator。

由 app.py 以子进程方式启动，标准输出最后一行是 ``RESULT:[...]``，
列出生成的音轨文件路径；其余输出写入任务日志。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


_DLL_DIRECTORY_HANDLES: list[object] = []


def _cuda_dll_dirs() -> list[Path]:
    """收集 PyTorch 自带的 CUDA / cuDNN 目录（torch/lib 与 nvidia/*/bin）。"""
    dirs: list[Path] = []
    try:
        import torch
    except Exception:  # noqa: BLE001
        return dirs
    if not torch.cuda.is_available():
        return dirs
    dirs.append(Path(torch.__file__).resolve().parent / "lib")
    nvidia = Path(torch.__file__).resolve().parent.parent / "nvidia"
    if nvidia.is_dir():
        dirs.extend(sorted(path / "bin" for path in nvidia.iterdir() if (path / "bin").is_dir()))
    return [path for path in dirs if path.is_dir()]


def prepare_gpu(device: str) -> None:
    """让 onnxruntime 能找到 PyTorch 自带的 CUDA / cuDNN 运行库。

    onnxruntime-gpu 本身不带这些 DLL，Windows 上先把 torch 的 nvidia 目录
    注册进 DLL 搜索路径，再创建 InferenceSession，否则会静默退回 CPU。
    """
    if device == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
        return
    dirs = _cuda_dll_dirs()
    if os.name == "nt":
        for path in dirs:
            try:
                _DLL_DIRECTORY_HANDLES.append(os.add_dll_directory(str(path)))
            except OSError:
                pass
    if dirs:
        os.environ["PATH"] = os.pathsep.join(str(path) for path in dirs) + os.pathsep + os.environ.get("PATH", "")
    try:
        import onnxruntime as ort
    except Exception:  # noqa: BLE001
        return
    preload = getattr(ort, "preload_dlls", None)
    if callable(preload):
        try:
            preload()
        except Exception as exc:  # noqa: BLE001
            print(f"预加载 CUDA 运行库失败：{exc}", file=sys.stderr)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--models", required=True)
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    args = parser.parse_args()

    prepare_gpu(args.device)

    try:
        from audio_separator.separator import Separator
    except Exception as exc:  # noqa: BLE001
        print(f"导入 audio-separator 失败：{exc}", file=sys.stderr)
        return 2

    try:
        separator = Separator(
            model_file_dir=args.models,
            output_dir=args.output,
            output_format="WAV",
            log_level=20,
        )
        separator.load_model(model_filename=args.model)
        outputs = separator.separate(args.input)
    except Exception as exc:  # noqa: BLE001
        print(f"分离失败：{exc}", file=sys.stderr)
        return 1

    paths: list[str] = []
    for item in outputs or []:
        path = Path(item)
        if not path.is_absolute():
            path = Path(args.output) / path
        if path.exists():
            paths.append(str(path))

    print("RESULT:" + json.dumps(paths, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
