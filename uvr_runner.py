"""UVR 分离入口：在独立的 .venv-uvr 环境中调用 audio-separator。

由 app.py 以子进程方式启动，标准输出最后一行是 ``RESULT:[...]``，
列出生成的音轨文件路径；其余输出写入任务日志。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--models", required=True)
    args = parser.parse_args()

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
