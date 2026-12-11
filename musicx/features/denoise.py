"""DeepFilterNet3 降噪：调用独立虚拟环境里的 deepFilter CLI。"""

from __future__ import annotations

from pathlib import Path

from musicx.tools import catalog, runtime


def status(force: bool = False) -> dict:
    return runtime.check_tool("deepfilter", force=force)


def available() -> bool:
    return bool(status().get("available"))


def denoise_file(
    input_path: Path,
    output_dir: Path,
    *,
    on_line=None,
    on_process=None,
    cancel_check=None,
) -> Path:
    """处理一个 WAV，返回降噪结果路径。"""
    spec = catalog.tool("deepfilter") or {}
    venv_name = spec.get("venv") or ".venv-denoise"
    python = runtime.venv_python(venv_name)
    if not python.exists():
        raise RuntimeError("DeepFilterNet 未安装，请先在工具页安装")

    output_dir.mkdir(parents=True, exist_ok=True)
    output_file = output_dir / "denoised.wav"
    runner = Path(__file__).resolve().parent / "runners" / "denoise.py"
    args = [
        str(python),
        str(runner),
        "--input",
        str(input_path),
        "--output",
        str(output_file),
    ]
    code = runtime.run_stream(
        args,
        on_line=on_line,
        on_process=on_process,
        cancel_check=cancel_check,
        timeout=1800,
    )
    if cancel_check is not None and cancel_check():
        raise InterruptedError("已取消")
    if code != 0 or not output_file.exists():
        raise RuntimeError("DeepFilterNet 处理失败")
    return output_file
