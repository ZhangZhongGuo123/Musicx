"""Tool detection, setup state, and environment summaries.

The application injects runtime callbacks for patched paths, engine probes,
and database helpers. This keeps compatibility with the tests and legacy
``app.py`` patch points while removing that orchestration from the entry file.
"""

from __future__ import annotations

import json
import os
import platform
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

from musicx.core import status_cache


SETUP_STATE_KEY = "setup_state"
_callbacks: dict[str, Callable[..., object]] = {}


def configure(**callbacks: Callable[..., object]) -> None:
    _callbacks.update(callbacks)


def _callback(name: str, fallback: Callable[..., object]) -> Callable[..., object]:
    return _callbacks.get(name, fallback)


def check_tool(name: str) -> dict:
    """Check whether an external executable runs and return a compact status."""
    try:
        result = subprocess.run(
            [name, "-version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
    except FileNotFoundError:
        return {"available": False, "version": "", "error": f"未找到 {name}"}
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "version": "", "error": str(exc)[:200]}

    if result.returncode != 0:
        lines = (result.stderr or result.stdout).strip().splitlines()
        return {
            "available": False,
            "version": "",
            "error": (lines[-1] if lines else f"{name} 执行失败")[:200],
        }

    lines = result.stdout.strip().splitlines()
    return {"available": True, "version": lines[0] if lines else "", "error": ""}


def _probe_ffmpeg() -> dict:
    check = _callback("check_tool", check_tool)
    ffmpeg_path = _callback("ffmpeg_path", lambda: "ffmpeg")()
    ffprobe_path = _callback("ffprobe_path", lambda: "ffprobe")()
    ffmpeg = check(ffmpeg_path)
    ffprobe = check(ffprobe_path)
    available = bool(ffmpeg["available"] and ffprobe["available"])
    error = ffmpeg["error"] or ffprobe["error"]
    if not available:
        error = (
            (error or "FFmpeg 不可用")
            + "；请安装 FFmpeg 并加入 PATH，"
            + "或用 MUSICX_FFMPEG / MUSICX_FFPROBE 指定可执行文件路径"
        )
    if os.name == "nt":
        install = "winget install Gyan.FFmpeg"
    elif sys.platform == "darwin":
        install = "brew install ffmpeg"
    else:
        install = "sudo apt install ffmpeg"
    return {
        "available": available,
        "path": ffmpeg_path,
        "version": ffmpeg["version"],
        "ffprobe": ffprobe,
        "error": error,
        "install": install,
    }


def check_ffmpeg(force: bool = False) -> dict:
    """Probe FFmpeg through the status cache (persistent + stale-while-revalidate)."""
    probe = _callback("probe_ffmpeg", _probe_ffmpeg)
    return status_cache.cached_status("ffmpeg", force, probe)


def _tool_summary(tool_id: str, status: dict) -> dict:
    """Reduce a full engine probe to the lightweight tool-page status."""
    if tool_id == "ffmpeg":
        ffmpeg_path = _callback("ffmpeg_path", lambda: "ffmpeg")()
        return {
            "available": bool(status.get("available")),
            "version": status.get("version", ""),
            "path": shutil.which(ffmpeg_path) or ffmpeg_path,
            "error": status.get("error", ""),
        }
    if tool_id == "rubberband":
        return {
            "available": bool(status.get("available")),
            "version": "",
            "path": "FFmpeg filter",
            "error": "" if status.get("available") else "当前 FFmpeg 构建未包含 rubberband",
        }
    models = status.get("models") or []
    cuda = bool(status.get("cuda") or status.get("onnx_cuda"))
    gpu_name = status.get("gpu", "")
    if cuda and not gpu_name:
        detect_gpu = _callback("detect_gpu", lambda: {"name": ""})
        gpu_name = detect_gpu().get("name", "")
    return {
        "available": bool(status.get("available")),
        "version": status.get("version", ""),
        "device": status.get("device", ""),
        "cuda": cuda,
        "gpu": gpu_name,
        "runtime": status.get("runtime") or ("GPU" if cuda else "CPU"),
        "path": status.get("python", ""),
        "error": status.get("error", ""),
        "models_total": len(models),
        "models_cached": sum(1 for item in models if item.get("cached")),
    }


def tool_statuses(force: bool = False) -> dict:
    """Collect all tool and engine statuses with their probes running in parallel."""
    check_ffmpeg_fn = _callback("check_ffmpeg", check_ffmpeg)
    has_filter = _callback("has_filter", lambda name: False)
    check_demucs = _callback("check_demucs", lambda force=False: {})
    check_uvr = _callback("check_uvr", lambda force=False: {})
    check_pymss = _callback("check_pymss", lambda force=False: {})
    check_optional = _callback("check_optional_tool", lambda tool_id, force=False: {})
    checks = {
        "ffmpeg": lambda: check_ffmpeg_fn(force=force),
        "rubberband": lambda: {"available": bool(has_filter("rubberband"))},
        "demucs": lambda: check_demucs(force=force),
        "uvr": lambda: check_uvr(force=force),
        "pymss": lambda: check_pymss(force=force),
        "deepfilter": lambda: check_optional("deepfilter", force=force),
        "matchering": lambda: check_optional("matchering", force=force),
        "whisper": lambda: check_optional("whisper", force=force),
        "librosa": lambda: check_optional("librosa", force=force),
        "ytdlp": lambda: check_optional("ytdlp", force=force),
    }
    with ThreadPoolExecutor(max_workers=len(checks)) as pool:
        futures = {key: pool.submit(fn) for key, fn in checks.items()}
        return {key: future.result() for key, future in futures.items()}


def load_setup_state() -> dict:
    query_one = _callback("query_one", lambda sql, args=(): None)
    model_root = _callback("model_root", lambda: "")()
    state = {
        "done": False,
        "skipped": False,
        "profile": "",
        "engine": "",
        "model_root": model_root,
        "completed_at": "",
    }
    row = query_one(
        "SELECT value FROM app_state WHERE key = ?",
        (SETUP_STATE_KEY,),
    )
    if row is not None:
        try:
            saved = json.loads(row["value"])
            if isinstance(saved, dict):
                state.update(saved)
        except (TypeError, ValueError):
            pass
    state["model_root"] = _callback("model_root", lambda: "")() or state.get("model_root", "")
    return state


def save_setup_state(state: dict) -> None:
    execute = _callback("execute", lambda sql, args=(): None)
    execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)",
        (SETUP_STATE_KEY, json.dumps(state, ensure_ascii=False)),
    )


def setup_completed() -> bool:
    load = _callback("load_setup_state", load_setup_state)
    return bool(load().get("done"))


def setup_environment() -> dict:
    disk = shutil.disk_usage(_callback("data_dir", lambda: ".")())
    try:
        from importlib.metadata import version as package_version

        dependencies = {
            "flask": package_version("flask"),
            "numpy": package_version("numpy"),
        }
    except Exception:  # noqa: BLE001
        dependencies = {}
    return {
        "python": {
            "version": platform.python_version(),
            "executable": sys.executable,
            "ok": sys.version_info >= (3, 10),
        },
        "dependencies": dependencies,
        "paths": {
            "base": str(_callback("base_dir", lambda: ".")()),
            "data": str(_callback("data_dir", lambda: ".")()),
            "export": str(_callback("export_dir", lambda: ".")()),
        },
        "disk": {"free": disk.free, "total": disk.total},
    }
