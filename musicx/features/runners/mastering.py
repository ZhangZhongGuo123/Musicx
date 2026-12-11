"""Matchering 子进程入口。"""

from __future__ import annotations

import argparse
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", required=True)
    parser.add_argument("--reference", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    try:
        import matchering as mg
    except Exception as exc:  # noqa: BLE001
        print(f"导入 matchering 失败：{exc}", file=sys.stderr)
        return 2

    print("正在分析目标与参考音频…", flush=True)
    try:
        result = mg.process(
            target=args.target,
            reference=args.reference,
            results=[mg.pcm24(args.output)],
        )
    except Exception as exc:  # noqa: BLE001
        print(f"母带匹配失败：{exc}", file=sys.stderr)
        return 1

    if not getattr(result, "success", True):
        print("Matchering 返回失败", file=sys.stderr)
        return 1
    print("RESULT:ok", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
