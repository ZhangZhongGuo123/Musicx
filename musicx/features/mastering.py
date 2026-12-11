"""Matchering 参考母带匹配。"""

from __future__ import annotations

from pathlib import Path

from musicx.tools import catalog, runtime


def status(force: bool = False) -> dict:
    return runtime.check_tool("matchering", force=force)


def available() -> bool:
    return bool(status().get("available"))


def match(
    target: Path,
    reference: Path,
    output: Path,
    *,
    on_line=None,
    on_process=None,
    cancel_check=None,
) -> Path:
    spec = catalog.tool("matchering") or {}
    python = runtime.venv_python(spec.get("venv") or ".venv-mastering")
    if not python.exists():
        raise RuntimeError("Matchering 未安装，请先在工具页安装")
    runner = Path(__file__).resolve().parent / "runners" / "mastering.py"
    output.parent.mkdir(parents=True, exist_ok=True)
    args = [
        str(python),
        str(runner),
        "--target",
        str(target),
        "--reference",
        str(reference),
        "--output",
        str(output),
    ]
    code = runtime.run_stream(
        args,
        on_line=on_line,
        on_process=on_process,
        cancel_check=cancel_check,
        timeout=3600,
    )
    if cancel_check is not None and cancel_check():
        raise InterruptedError("已取消")
    if code != 0 or not output.exists():
        raise RuntimeError("Matchering 处理失败")
    return output
