"""DeepFilterNet3 子进程入口（兼容 torchaudio 2.x）。"""

from __future__ import annotations

import argparse
import sys
import types


def _patch_torchaudio_backend() -> None:
    """DeepFilterNet 0.5.x 仍导入 torchaudio.backend.common，2.x 已移除。"""
    import importlib

    import torchaudio

    backend_common = "torchaudio.backend.common"
    try:
        if hasattr(importlib.import_module(backend_common), "AudioMetaData"):
            return
    except Exception:  # noqa: BLE001
        pass

    class AudioMetaData:  # noqa: D101
        pass

    backend = types.ModuleType("torchaudio.backend")
    common = types.ModuleType(backend_common)
    common.AudioMetaData = AudioMetaData
    backend.common = common
    sys.modules["torchaudio.backend"] = backend
    sys.modules[backend_common] = common
    torchaudio.backend = backend


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--post-filter", action="store_true")
    args = parser.parse_args()

    _patch_torchaudio_backend()

    try:
        import torch
    except Exception as exc:  # noqa: BLE001
        print(f"导入 torch 失败：{exc}", file=sys.stderr)
        return 2
    try:
        import soundfile as sf
    except Exception as exc:  # noqa: BLE001
        print(f"导入 soundfile 失败：{exc}", file=sys.stderr)
        return 2

    try:
        from df.enhance import enhance, init_df
    except Exception as exc:  # noqa: BLE001
        print(f"导入 DeepFilterNet 失败：{exc}", file=sys.stderr)
        return 2

    print("正在加载 DeepFilterNet3 模型…", flush=True)
    try:
        model, df_state, _suffix = init_df(
            post_filter=args.post_filter,
            log_file=None,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"模型加载失败：{exc}", file=sys.stderr)
        return 1

    print("正在读取音频…", flush=True)
    try:
        data, sample_rate = sf.read(args.input, always_2d=True, dtype="float32")
        audio = torch.from_numpy(data.T)
    except Exception as exc:  # noqa: BLE001
        print(f"音频读取失败：{exc}", file=sys.stderr)
        return 1

    if audio.dim() == 1:
        audio = audio.unsqueeze(0)
    if int(sample_rate) != 48000:
        import torchaudio

        audio = torchaudio.functional.resample(audio, int(sample_rate), 48000)

    print("正在降噪…", flush=True)
    try:
        with torch.no_grad():
            enhanced = enhance(model, df_state, audio, pad=True)
    except Exception as exc:  # noqa: BLE001
        print(f"降噪失败：{exc}", file=sys.stderr)
        return 1

    try:
        samples = enhanced.detach().cpu().numpy()
        sf.write(args.output, samples.T, 48000)
    except Exception as exc:  # noqa: BLE001
        print(f"结果保存失败：{exc}", file=sys.stderr)
        return 1

    print("RESULT:ok", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
