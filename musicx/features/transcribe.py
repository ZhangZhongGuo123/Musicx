"""faster-whisper 歌词识别。"""

from __future__ import annotations

import json
import os
from pathlib import Path

from musicx.tools import catalog, runtime


def status(force: bool = False) -> dict:
    return runtime.check_tool("whisper", force=force)


def available() -> bool:
    return bool(status().get("available"))


def transcribe(
    audio_path: Path,
    *,
    model: str = "small",
    language: str = "",
    model_dir: Path | None = None,
    on_line=None,
    on_process=None,
    cancel_check=None,
) -> dict:
    spec = catalog.tool("whisper") or {}
    python = runtime.venv_python(spec.get("venv") or ".venv-whisper")
    if not python.exists():
        raise RuntimeError("faster-whisper 未安装，请先在工具页安装")
    runner = Path(__file__).resolve().parent / "runners" / "whisper.py"
    cache_dir = Path(model_dir or (runtime.DATA_DIR / "whisper_models"))
    cache_dir.mkdir(parents=True, exist_ok=True)
    args = [
        str(python),
        str(runner),
        "--audio",
        str(audio_path),
        "--model",
        model or "small",
        "--model-dir",
        str(cache_dir),
    ]
    if language:
        args += ["--language", language]

    result_lines: list[str] = []

    def handle(line: str) -> None:
        if line.startswith("RESULT:"):
            result_lines.append(line[len("RESULT:"):])
        elif on_line is not None:
            on_line(line)

    code = runtime.run_stream(
        args,
        env=runtime.tool_env({
            # 国内网络直连 HuggingFace 经常超时，默认走镜像；可用环境变量覆盖。
            "HF_ENDPOINT": os.environ.get("HF_ENDPOINT") or "https://hf-mirror.com",
        }),
        on_line=handle,
        on_process=on_process,
        cancel_check=cancel_check,
        timeout=5400,
    )
    if cancel_check is not None and cancel_check():
        raise InterruptedError("已取消")
    if code != 0 or not result_lines:
        raise RuntimeError("歌词识别失败")
    return json.loads(result_lines[-1])
