"""yt-dlp 链接导入：普通音频链接与 B 站视频链接。"""

from __future__ import annotations

import re
from pathlib import Path

from musicx.features import bilibili
from musicx.tools import catalog, runtime

_PROGRESS_RE = re.compile(r"\[download\]\s+(\d{1,3}(?:\.\d+)?)%")


def status(force: bool = False) -> dict:
    return runtime.check_tool("ytdlp", force=force)


def available() -> bool:
    return bool(status().get("available"))


def build_args(
    python: Path,
    output_dir: Path,
    *,
    info: dict,
    cookie: str = "",
) -> list[str]:
    """拼 yt-dlp 参数；B 站链接额外带登录 Cookie 并保留中文标题。"""
    is_bili = bool(info.get("bilibili"))
    # B 站标题基本是中文；--restrict-filenames 会把标题里的非 ASCII 去掉，
    # 这里改用 yt-dlp 自带的非法字符清理，并在模板里把标题截到 80 字（约 240 字节）。
    # 注意不能用 --trim-filenames：它按整条路径长度扣减，绝对路径会直接把标题截没
    template = output_dir / ("%(title).80s.%(ext)s" if is_bili else "%(title)s.%(ext)s")
    args = [
        str(python),
        "-m",
        "yt_dlp",
        "-f",
        "bestaudio/best",
        "--no-playlist",
        "--no-warnings",
        "--newline",
        "--progress",
        "--print",
        "after_move:filepath",
        "-o",
        str(template),
    ]
    if is_bili:
        if cookie:
            args += ["--cookies", str(bilibili.write_cookie_file(cookie, output_dir))]
    else:
        args += ["--restrict-filenames"]
    args.append(info["url"])
    return args


def download(
    url: str,
    output_dir: Path,
    *,
    on_line=None,
    on_process=None,
    on_progress=None,
    cancel_check=None,
) -> Path:
    spec = catalog.tool("ytdlp") or {}
    python = runtime.venv_python(spec.get("venv") or ".venv-fetch")
    if not python.exists():
        raise RuntimeError("yt-dlp 未安装，请先在工具页安装")
    output_dir.mkdir(parents=True, exist_ok=True)

    info = bilibili.normalize_input(url)
    cookie = bilibili.cookie_string() if info.get("bilibili") else ""
    args = build_args(python, output_dir, info=info, cookie=cookie)

    paths: list[str] = []
    tail: list[str] = []
    last_pct = -1.0

    def handle(line: str) -> None:
        nonlocal last_pct
        if on_line is not None:
            on_line(line)
        text = line.strip()
        if text:
            tail.append(text)
            if len(tail) > 20:
                del tail[:-20]
        match = _PROGRESS_RE.search(text)
        if match and on_progress is not None:
            try:
                pct = max(0.0, min(100.0, float(match.group(1))))
            except ValueError:
                pct = 0.0
            if pct >= 100.0 or pct - last_pct >= 0.5:
                last_pct = pct
                on_progress(pct / 100.0)
        candidate = text.strip('"')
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
        detail = "\n".join(tail[-10:])
        if info.get("bilibili"):
            hint = bilibili.friendly_error(detail)
            if hint:
                raise RuntimeError(hint)
        last = next((ln for ln in reversed(tail) if "ERROR" in ln), tail[-1] if tail else "")
        last = re.sub(r"^ERROR:\s*", "", last)[:160]
        raise RuntimeError(f"链接下载失败：{last}" if last else "链接下载失败")
    if paths:
        return Path(paths[-1])
    files = sorted(
        (path for path in output_dir.rglob("*") if path.is_file()),
        key=lambda path: path.stat().st_mtime,
    )
    if not files:
        raise RuntimeError("下载完成但没有找到音频文件")
    return files[-1]
