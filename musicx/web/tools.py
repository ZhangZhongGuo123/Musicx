"""Setup, tool, model catalog, and storage-maintenance routes."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from flask import Blueprint, current_app, jsonify, redirect, request, send_from_directory

from musicx.engines import base as engine_base
from musicx.engines import registry as engine_registry
from musicx.separation import models_registry, separation
from musicx.tools import catalog as tools_catalog
from musicx.tools import gpu as tools_gpu
from musicx.tools import uvr6 as tools_uvr6
from musicx.web.runtime import runtime


bp = Blueprint("musicx_tools", __name__)


@bp.get("/")
def index():
    """启动入口：首次配置未完成去 /setup，否则先到工程选择页。"""
    if not runtime.setup_completed():
        return redirect("/setup")
    return redirect("/projects")


@bp.get("/projects")
def projects_page():
    """工程选择页：新建/打开工程后再进入编辑器。"""
    if not runtime.setup_completed():
        return redirect("/setup")
    return send_from_directory(current_app.static_folder, "projects.html")


@bp.get("/editor")
def editor_page():
    """编辑器页面；已有工程打开逻辑保持不变。"""
    if not runtime.setup_completed():
        return redirect("/setup")
    return send_from_directory(current_app.static_folder, "index.html")


@bp.get("/setup")
def setup_page():
    return send_from_directory(current_app.static_folder, "setup.html")


@bp.get("/tools")
def tools_page():
    """工具与模型下载页：首次配置和日常使用都可以进入。"""
    return send_from_directory(current_app.static_folder, "tools.html")


@bp.get("/api/setup/state")
def api_setup_state():
    state = runtime.load_setup_state()
    return jsonify({
        **state,
        "done": runtime.setup_completed(),
        "environment": runtime.setup_environment(),
    })


@bp.post("/api/setup/complete")
def api_setup_complete():
    data = request.get_json(silent=True) or {}
    model_root = str(data.get("model_root") or "").strip()
    if model_root:
        try:
            models_registry.set_model_root(model_root)
        except OSError as exc:
            return runtime.json_error(f"模型目录不可用：{exc}")

    state = runtime.load_setup_state()
    state.update({
        "done": True,
        "skipped": bool(data.get("skipped")),
        "profile": str(data.get("profile") or state.get("profile") or ""),
        "engine": str(data.get("engine") or state.get("engine") or ""),
        "model_root": models_registry.get_model_root(),
        "completed_at": runtime.now_iso(),
    })
    runtime.save_setup_state(state)
    return jsonify(state)


@bp.post("/api/setup/reset")
def api_setup_reset():
    runtime.execute(
        "DELETE FROM app_state WHERE key = ?", (runtime.SETUP_STATE_KEY,)
    )
    return jsonify({"ok": True})


@bp.post("/api/setup/install")
def api_setup_install():
    data = request.get_json(silent=True) or {}
    component = str(data.get("component") or "").lower()
    if component not in {"demucs", "uvr", "pymss", "ffmpeg"}:
        return runtime.json_error("不支持的安装组件")
    if not runtime.SETUP_INSTALL_LOCK.acquire(blocking=False):
        return runtime.json_error("已有安装任务正在进行", 409)
    try:
        task_id = runtime._new_task(f"准备安装 {component}")
        thread = threading.Thread(
            target=runtime._setup_install_worker,
            args=(task_id, component),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        runtime.SETUP_INSTALL_LOCK.release()
        return runtime.json_error(f"无法启动安装任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@bp.get("/api/tools")
def api_tools():
    """工具页数据：工具目录 + 每个工具的本机状态。"""
    force = request.args.get("force", "") in {"1", "true", "yes"}
    with ThreadPoolExecutor(max_workers=3) as pool:
        statuses_future = pool.submit(runtime.tool_statuses, force)
        engines_future = pool.submit(engine_registry.statuses, force)
        gpu_future = pool.submit(tools_gpu.detect_gpu)
        statuses = statuses_future.result()
        provider_statuses = engines_future.result()
        gpu = gpu_future.result()
    items = []
    for spec in tools_catalog.catalog():
        item = dict(spec)
        item["status"] = runtime._tool_summary(
            spec["id"], statuses.get(spec["id"], {})
        )
        items.append(item)
    return jsonify({
        "tools": items,
        "categories": tools_catalog.CATEGORIES,
        "model_root": models_registry.get_model_root(),
        "system": {"gpu": gpu},
        "engines": [item.as_dict() for item in provider_statuses],
    })


@bp.post("/api/tools/install")
def api_tools_install():
    """安装一个可选工具，安装过程通过 /api/tasks 流式返回。"""
    data = request.get_json(silent=True) or {}
    tool_id = str(data.get("id") or data.get("component") or "").lower()
    if tool_id not in tools_catalog.installable_ids():
        return runtime.json_error("不支持安装该工具")
    if not runtime.SETUP_INSTALL_LOCK.acquire(blocking=False):
        return runtime.json_error("已有安装任务正在进行", 409)
    try:
        task_id = runtime._new_task(f"准备安装 {tool_id}")
        thread = threading.Thread(
            target=runtime._setup_install_worker,
            args=(task_id, tool_id),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        runtime.SETUP_INSTALL_LOCK.release()
        return runtime.json_error(f"无法启动安装任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@bp.get("/api/engines")
def api_engines():
    """分离引擎清单：旧字段保持不变，新增引擎层的统一视图。"""
    force = request.args.get("force", "") in {"1", "true", "yes"}
    capability = str(request.args.get("capability") or engine_base.CAP_SEPARATE)
    with ThreadPoolExecutor(max_workers=8) as pool:
        ff_future = pool.submit(runtime.check_ffmpeg, force)
        demucs_future = pool.submit(runtime.check_demucs, force)
        uvr_future = pool.submit(runtime.check_uvr, force)
        pymss_future = pool.submit(runtime.check_pymss, force)
        providers_future = pool.submit(engine_registry.statuses, force)
        # AI 处理分类面板要显示"引擎是否就绪"，这些工具单独探测
        denoise_future = pool.submit(runtime.denoise.status, force)
        mastering_future = pool.submit(runtime.mastering.status, force)
        transcribe_future = pool.submit(runtime.transcribe.status, force)
        ffmpeg_status = ff_future.result()
        demucs_status = demucs_future.result()
        uvr_status = uvr_future.result()
        pymss_status = pymss_future.result()
        providers = providers_future.result()
        denoise_status = denoise_future.result()
        mastering_status = mastering_future.result()
        transcribe_status = transcribe_future.result()
    usable = [
        item for item in providers
        if item.available and capability in item.capabilities
    ]
    return jsonify({
        "ffmpeg": ffmpeg_status,
        "demucs": demucs_status,
        "rubberband": {"available": runtime.has_filter("rubberband")},
        "uvr": uvr_status,
        "pymss": pymss_status,
        "denoise": denoise_status,
        "mastering": mastering_status,
        "transcribe": transcribe_status,
        "capability": capability,
        "capability_label": engine_base.CAPABILITIES.get(capability, capability),
        "providers": [item.as_dict() for item in providers],
        "usable": [item.id for item in usable],
        "active": usable[0].id if usable else "",
        "guidance": "" if usable else engine_registry.guidance(capability),
        "uvr_family": engine_registry.family_status("uvr", force=False),
    })


@bp.get("/api/models")
def api_models():
    """本地模型索引概览：扫描目录、已索引文件数量、上次扫描时间。"""
    separation.ensure_model_index()
    return jsonify(models_registry.status())


@bp.post("/api/models/scan")
def api_models_scan():
    separation.ensure_model_index(force=True)
    separation.invalidate_model_catalog("uvr")
    return jsonify(models_registry.status())


@bp.post("/api/models/discover")
def api_models_discover():
    """搜索本机已安装运行时与模型目录。"""
    data = request.get_json(silent=True) or {}
    try:
        budget = float(data["budget"]) if data.get("budget") is not None else None
    except (TypeError, ValueError):
        budget = None
    result = models_registry.discover(
        deep=bool(data.get("deep")),
        budget_seconds=budget,
    )
    separation.ensure_model_index(force=True)
    return jsonify({
        "ok": True,
        "discover": result,
        "status": models_registry.status(),
    })


@bp.post("/api/models/roots")
def api_models_add_root():
    data = request.get_json(silent=True) or {}
    path = str(data.get("path") or "").strip()
    if not path:
        return runtime.json_error("请提供模型目录路径")
    try:
        item = models_registry.add_root(path, str(data.get("engine") or "any"))
    except ValueError as exc:
        return runtime.json_error(str(exc))
    separation.ensure_model_index(force=True)
    separation.invalidate_model_catalog("uvr")
    return jsonify({"ok": True, "root": item, "status": models_registry.status()})


@bp.patch("/api/models/roots")
def api_models_root_enabled():
    """启用或停用一个模型扫描目录。"""
    data = request.get_json(silent=True) or {}
    path = str(data.get("path") or "").strip()
    if not path:
        return runtime.json_error("请提供模型目录路径")
    entry = models_registry.root_entry(path)
    if entry is None:
        return runtime.json_error("未登记的模型目录", 404)
    enabled = bool(data.get("enabled", True))
    models_registry.set_root_enabled(entry["path"], enabled)
    separation.ensure_model_index(force=True)
    separation.invalidate_model_catalog("uvr")
    return jsonify({
        "ok": True,
        "path": entry["path"],
        "enabled": enabled,
        "status": models_registry.status(),
    })


@bp.delete("/api/models/roots")
def api_models_remove_root():
    data = request.get_json(silent=True) or {}
    path = str(data.get("path") or "").strip()
    if not path:
        return runtime.json_error("请提供要移除的目录")
    if not models_registry.remove_root(path):
        return runtime.json_error("该目录不在手动登记列表中", 404)
    separation.ensure_model_index(force=True)
    separation.invalidate_model_catalog("uvr")
    return jsonify({"ok": True, "status": models_registry.status()})


@bp.get("/api/fs/dirs")
def api_fs_dirs():
    """只读文件夹浏览器，不创建或删除任何内容。"""
    raw = str(request.args.get("path") or "").strip()
    if not raw:
        roots = []
        if os.name == "nt":
            for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
                drive = Path(f"{letter}:\\")
                try:
                    if drive.exists():
                        roots.append({"name": f"{letter}:", "path": str(drive)})
                except OSError:
                    continue
        else:
            roots.append({"name": "/", "path": "/"})
        home = Path.home()
        if home.is_dir():
            roots.append({"name": f"主目录（{home.name}）", "path": str(home)})
        return jsonify({"path": "", "parent": "", "dirs": roots, "truncated": False})

    target = Path(raw).expanduser()
    if not target.is_dir():
        return runtime.json_error("目录不存在")
    try:
        entries = sorted(
            (child for child in target.iterdir() if child.is_dir()),
            key=lambda child: child.name.lower(),
        )
    except OSError as exc:
        return runtime.json_error(f"无法读取目录：{exc}")
    dirs = [{"name": child.name, "path": str(child)} for child in entries[:500]]
    parent = str(target.parent) if target.parent != target else ""
    return jsonify({
        "path": str(target),
        "parent": parent,
        "dirs": dirs,
        "truncated": len(entries) > 500,
    })


_PICK_DIR_SCRIPT = r"""
import sys
try:
    import tkinter as tk
    from tkinter import filedialog
except Exception as exc:  # noqa: BLE001
    sys.stderr.write(str(exc))
    sys.exit(2)
root = tk.Tk()
root.withdraw()
try:
    root.wm_attributes("-topmost", True)
except Exception:  # noqa: BLE001
    pass
root.update()
path = filedialog.askdirectory(title="选择目录", mustexist=True)
sys.stdout.write(path or "")
"""


@bp.post("/api/fs/pick-dir")
def api_fs_pick_dir():
    """打开系统原生的文件夹选择窗口，返回选中目录的绝对路径。

    浏览器出于安全限制拿不到所选文件夹的完整路径，所以这里由本机进程弹出
    原生目录对话框；用户取消时 path 为空字符串。
    """
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    try:
        proc = subprocess.run(
            [sys.executable, "-c", _PICK_DIR_SCRIPT],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
            creationflags=creationflags,
        )
    except subprocess.TimeoutExpired:
        return runtime.json_error("选择文件夹超时，请重试或直接填写路径")
    except OSError as exc:
        return runtime.json_error(f"无法打开系统文件夹选择窗口：{exc}")
    if proc.returncode != 0:
        lines = [line for line in (proc.stderr or "").splitlines() if line.strip()]
        detail = lines[-1] if lines else "未知错误"
        return runtime.json_error(f"系统文件夹选择不可用：{detail}")
    path = (proc.stdout or "").strip()
    return jsonify({"ok": True, "path": path, "cancelled": not bool(path)})


def _demucs_catalog() -> list[dict]:
    status = runtime.check_demucs()
    items = []
    for model in status.get("models") or []:
        model_id = model.get("id", "")
        if model_id in {"htdemucs", "htdemucs_ft", "hdemucs_mmi"}:
            group = "推荐"
        elif model_id == "htdemucs_6s":
            group = "多轨"
        else:
            group = "更多模型"
        items.append({**model, "group": group, "arch": "Demucs"})
    return items


def _pymss_catalog_enriched(force: bool = False) -> list[dict]:
    """用内置常用模型的展示文案补全官方目录。"""
    labels = {spec["id"]: spec for spec in runtime.PYMSS_MODELS}
    items = []
    for item in runtime.pymss_catalog(force=force):
        row = dict(item)
        spec = labels.get(row["id"])
        if spec:
            row["label"] = spec["label"]
            row["desc"] = spec.get("desc", "")
            row["group"] = spec.get("group", row.get("group", "人声 / 伴奏"))
        else:
            row.setdefault("desc", row.get("arch", ""))
        row.setdefault("desc", "")
        items.append(row)
    return items


@bp.get("/api/models/catalog")
def api_models_catalog():
    """按引擎返回完整模型目录，供工具页浏览与预下载。"""
    engine = str(request.args.get("engine") or "").lower()
    force = request.args.get("force", "") in {"1", "true", "yes"}
    if engine == "demucs":
        items = _demucs_catalog()
    elif engine == "uvr":
        items = runtime.uvr_catalog(force=force)
    elif engine == "pymss":
        items = _pymss_catalog_enriched(force=force)
    else:
        return runtime.json_error("engine 只能是 demucs / uvr / pymss")
    return jsonify({
        "engine": engine,
        "total": len(items),
        "cached": sum(1 for item in items if item.get("cached")),
        "models": items,
    })


def _model_download_command(engine: str, model: str) -> list[str]:
    if engine == "uvr":
        raise RuntimeError(
            "UVR6 的模型要在它自己的 Download Center 里安装：请打开 UVR6，装好后再回来选模型"
        )
    if engine == "pymss":
        python, models_dir = runtime.pymss_paths()
        if not python.exists():
            raise RuntimeError("PyMSS 运行环境未安装，请先在工具页安装 PyMSS")
        models_dir.mkdir(parents=True, exist_ok=True)
        cli = python.parent / ("pymss" + (".exe" if os.name == "nt" else ""))
        prefix = [str(cli)] if cli.exists() else [str(python), "-m", "pymss.cli"]
        return prefix + ["download", "--model-dir", str(models_dir), model]
    raise RuntimeError("不支持的模型引擎")


def _model_download_worker(task_id: str, engine: str, model: str) -> None:
    try:
        runtime._set_task(
            task_id,
            status="running",
            message=f"正在下载模型 {model}…",
            progress=0.02,
        )
        args = runtime._model_download_command(engine, model)
        process = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=runtime._setup_env(),
        )
        runtime._set_task(task_id, process=process)
        assert process.stdout is not None
        file_label = model
        try:
            for line in runtime._iter_process_lines(process.stdout):
                if runtime._task_cancelled(task_id):
                    runtime._terminate_process(process)
                    break
                match = re.search(r"(\d{1,3})%", line)
                if match:
                    pct = min(99, int(match.group(1)))
                    head = line.split(":", 1)[0].strip()
                    if head and len(head) < 80 and not head.endswith("%"):
                        file_label = head
                    runtime._set_task(
                        task_id,
                        progress=min(0.97, 0.02 + pct / 100.0 * 0.95),
                        message=f"正在下载 {file_label} · {pct}%",
                    )
                    continue
                if runtime._is_progress_noise(line):
                    continue
                runtime._append_task_log(task_id, line)
            process.wait()
        finally:
            runtime._set_task(task_id, process=None)
        if runtime._task_cancelled(task_id):
            runtime._set_task(task_id, status="cancelled", message="已取消", process=None)
            return
        if process.returncode != 0:
            with runtime.TASK_LOCK:
                task = runtime.TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError(tail[-1] if tail else "模型下载失败（无输出）")
        runtime.invalidate_model_catalog(engine)
        runtime._set_task(
            task_id,
            status="done",
            progress=1.0,
            message="模型下载完成",
            process=None,
            result={"engine": engine, "model": model},
        )
    except Exception as exc:  # noqa: BLE001
        runtime._set_task(
            task_id, status="error", message=str(exc)[:400], process=None
        )
    finally:
        runtime.MODEL_LOCK.release()


@bp.post("/api/models/download")
def api_models_download():
    """在后台预下载一个模型，避免首次分离时长时间等待。"""
    data = request.get_json(silent=True) or {}
    engine = str(data.get("engine") or "").lower()
    model = str(data.get("model") or "").strip()
    if engine not in {"uvr", "pymss"}:
        return runtime.json_error("engine 只能是 uvr / pymss")
    if not model:
        return runtime.json_error("请提供模型 id")

    if engine == "uvr":
        known = {item["id"] for item in runtime.uvr_catalog()}
    else:
        known = {
            item["id"] for item in runtime.pymss_catalog()
        } | {item["id"] for item in runtime.PYMSS_MODELS}
    if model not in known:
        return runtime.json_error("模型不在当前引擎的目录中")

    if engine == "uvr":
        if separation.uvr_model_installed(model):
            return runtime.json_error("这个模型已经装好了，直接分离即可")
        opened = tools_uvr6.open_gui()
        message = "已打开 UVR6：请在它的 Download Center 里安装该模型，装完回到这里就能选到"
        if not opened:
            message = (
                "UVR6 的模型要在它自己的 Download Center 里安装；"
                "没找到 UVR6 的图形界面，请先安装或用 MUSICX_UVR6 指定安装目录"
            )
        return runtime.json_error(message, 409)

    if not runtime.MODEL_LOCK.acquire(blocking=False):
        return runtime.json_error("已有模型下载任务，请稍候", 409)
    try:
        task_id = runtime._new_task(f"准备下载 {model}")
        thread = threading.Thread(
            target=runtime._model_download_worker,
            args=(task_id, engine, model),
            daemon=True,
        )
        thread.start()
    except Exception as exc:  # noqa: BLE001
        runtime.MODEL_LOCK.release()
        return runtime.json_error(f"无法启动下载任务：{exc}", 500)
    return jsonify({"task_id": task_id}), 202


@bp.get("/api/storage")
def api_storage():
    """磁盘占用与可清理的孤儿文件（只扫描，不删除）。"""
    hours = request.args.get("min_age_hours", type=float)
    hours = 6.0 if hours is None else max(0.0, min(720.0, hours))
    return jsonify(runtime.scan_storage(hours))


@bp.post("/api/storage/cleanup")
def api_storage_cleanup():
    """删除未引用的文件及过期、可重建的 PCM 缓存。"""
    data = request.get_json(silent=True) or {}
    categories = data.get("categories")
    if not isinstance(categories, list) or not categories:
        return runtime.json_error("请选择要清理的类型")
    try:
        hours = float(data.get("min_age_hours", 6))
    except (TypeError, ValueError):
        return runtime.json_error("时间阈值不合法")
    result = runtime.cleanup_storage(
        [str(item) for item in categories],
        max(0.0, min(720.0, hours)),
    )
    if result["removed"] == 0 and result["failed"]:
        return runtime.json_error(result["failed"][0], 500)
    return jsonify(result)
