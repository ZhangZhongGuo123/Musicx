"""Librosa 音乐分析：调性、和弦与节拍。

Essentia 在 Windows 没有官方 wheel，这里使用同为行业标准的 librosa，
分析逻辑与结果结构保持一致。
"""

from __future__ import annotations

import json
from pathlib import Path

from musicx.tools import catalog, runtime


def status(force: bool = False) -> dict:
    return runtime.check_tool("librosa", force=force)


def available() -> bool:
    return bool(status().get("available"))


def analyze(
    audio_path: Path,
    *,
    on_line=None,
    on_process=None,
    cancel_check=None,
) -> dict:
    spec = catalog.tool("librosa") or {}
    python = runtime.venv_python(spec.get("venv") or ".venv-analysis")
    if not python.exists():
        raise RuntimeError("Librosa 未安装，请先在工具页安装")
    runner = Path(__file__).resolve().parent / "runners" / "analysis.py"
    args = [str(python), str(runner), "--audio", str(audio_path)]
    result_lines: list[str] = []

    def handle(line: str) -> None:
        if line.startswith("RESULT:"):
            result_lines.append(line[len("RESULT:"):])
        elif on_line is not None:
            on_line(line)

    code = runtime.run_stream(
        args,
        on_line=handle,
        on_process=on_process,
        cancel_check=cancel_check,
        timeout=3600,
    )
    if cancel_check is not None and cancel_check():
        raise InterruptedError("已取消")
    if code != 0 or not result_lines:
        raise RuntimeError("音乐分析失败")
    return json.loads(result_lines[-1])
