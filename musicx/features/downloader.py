"""yt-dlp 链接导入。"""

from __future__ import annotations

from pathlib import Path

from musicx.tools import catalog, runtime


def status(force: bool = False) -> dict:
    return runtime.check_tool("ytdlp", force=force)


def available() -> bool:
    return bool(status().get("available"))


def download(
    url: str,
    output_dir: Path,
    *,
    on_line=None,
    on_process=None,
    cancel_check=None,
) -> Path:
    spec = catalog.tool("ytdlp") or {}
    python = runtime.venv_python(spec.get("venv") or ".venv-fetch")
    if not python.exists():
        raise RuntimeError("yt-dlp 未安装，请先在工具页安装")
    output_dir.mkdir(parents=True, exist_ok=True)
    template = str(output_dir / "%(title)s.%(ext)s")
    args = [
        str(python),
        "-m",
        "yt_dlp",
        "-f",
        "bestaudio/best",
        "--no-playlist",
        "--restrict-filenames",
        "--no-warnings",
        "--print",
        "after_move:filepath",
        "-o",
        template,
        url,
    ]
    paths: list[str] = []

    def handle(line: str) -> None:
        if on_line is not None:
            on_line(line)
        candidate = line.strip().strip('"')
        if candidate and Path(candidate).exists():
            paths.append(candidate)

    code = runtime.run_stream(
        args,
        on_line=handle,
        on_process=on_process,
        cancel_check=cancel_check,
        timeout=3600,
    )
    if cancel_check is not None and cancel_check():
        raise InterruptedError("已取消")
    if code != 0:
        raise RuntimeError("链接下载失败")
    if paths:
        return Path(paths[-1])
    files = sorted(
        (path for path in output_dir.rglob("*") if path.is_file()),
        key=lambda path: path.stat().st_mtime,
    )
    if not files:
        raise RuntimeError("下载完成但没有找到音频文件")
    return files[-1]
