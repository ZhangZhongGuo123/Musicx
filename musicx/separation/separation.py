"""分轨与分离引擎：Demucs / UVR 检测、后台 worker、再平衡混音。

EXPORT_DIR、ffmpeg 与数据库路径由 configure() 注入；素材登记复用 media，
任务状态复用 tasks，模块不依赖 Flask。
"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import subprocess
import sys
import uuid
from contextlib import closing
from datetime import datetime
from pathlib import Path

from musicx.core import db, status_cache
from musicx.engines import base as engine_base
from musicx.engines import registry as engine_registry
from musicx.separation import models_registry
from musicx.core.tasks import (
    SEPARATE_LOCK,
    TASKS,
    TASK_LOCK,
    TaskCancelled,
    _append_task_log,
    _finish_cancelled,
    _is_progress_noise,
    _iter_process_lines,
    _set_task,
    _task_cancelled,
    _terminate_process,
)
from musicx.core.media import (
    add_asset,
    delete_asset_if_unused,
    safe_file_stem,
    serialize_asset,
)

BASE_DIR = Path(__file__).resolve().parents[2]
DATA_DIR = BASE_DIR / "data"
EXPORT_DIR = DATA_DIR / "derived"
ASSET_DIR = DATA_DIR / "assets"
FFMPEG = "ffmpeg"

_db_path = None


def configure(base_dir: Path, data_dir: Path, export_dir: Path, ffmpeg: str, db_path_getter) -> None:
    global BASE_DIR, DATA_DIR, EXPORT_DIR, ASSET_DIR, FFMPEG, _db_path
    BASE_DIR = Path(base_dir)
    DATA_DIR = Path(data_dir)
    EXPORT_DIR = Path(export_dir)
    ASSET_DIR = DATA_DIR / "assets"
    FFMPEG = ffmpeg
    _db_path = db_path_getter
    # 引擎探测结果的磁盘缓存：重启后仍能秒开工具页 / 分离面板
    status_cache.configure(DATA_DIR / "status_cache.json")


def query_all(sql: str, args: tuple = ()):
    return db.query_all(_db_path(), sql, args)


def query_one(sql: str, args: tuple = ()):
    return db.query_one(_db_path(), sql, args)


def execute(sql: str, args: tuple = ()) -> None:
    db.execute(_db_path(), sql, args)


def now_iso() -> str:
    return db.now_iso()


def serialize_remix(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "source_asset_id": row["source_asset_id"] or "",
        "engine": row["engine"] if "engine" in row.keys() else "",
        "model": row["model"] if "model" in row.keys() else "",
        "stems": json.loads(row["stems"]),
        "gains": json.loads(row["gains"]),
        "mix_asset_id": row["mix_asset_id"],
    }


def save_separation(
    project_id: int,
    source_asset_id: str,
    engine: str,
    model: str,
    stems: list[dict],
) -> None:
    """缓存一次分离结果，重复点同一模型时直接复用。"""
    execute(
        "DELETE FROM separations WHERE source_asset_id = ? AND engine = ? AND model = ?",
        (source_asset_id, engine, model),
    )
    execute(
        "INSERT INTO separations(id, project_id, source_asset_id, engine, model, stems, created_at) "
        "VALUES(?, ?, ?, ?, ?, ?, ?)",
        (
            uuid.uuid4().hex,
            project_id,
            source_asset_id,
            engine,
            model,
            json.dumps(stems, ensure_ascii=False),
            now_iso(),
        ),
    )


def load_separation(source_asset_id: str, engine: str, model: str) -> list[dict] | None:
    """读取缓存的人声/伴奏分轨，素材缺失时视为无效缓存。"""
    row = query_one(
        "SELECT * FROM separations WHERE source_asset_id = ? AND engine = ? AND model = ?",
        (source_asset_id, engine, model),
    )
    if row is None:
        return None
    try:
        stems = json.loads(row["stems"])
    except (TypeError, ValueError):
        return None
    if not isinstance(stems, list) or not stems:
        return None
    for stem in stems:
        asset = query_one("SELECT * FROM assets WHERE id = ?", (str(stem.get("asset_id") or ""),))
        if asset is None or not Path(asset["path"]).exists():
            return None
    return stems


DEMUCS_MODELS = [
    {
        "id": "htdemucs",
        "label": "htdemucs · 4 轨 · 均衡（推荐）",
        "desc": "v4 默认模型：鼓 / 贝斯 / 人声 / 其他四轨，速度与质量均衡，适合大多数歌曲。",
        "signatures": ["955717e8"],
    },
    {
        "id": "htdemucs_ft",
        "label": "htdemucs_ft · 4 轨 · 更精细（慢）",
        "desc": "htdemucs 微调版：4 个模型分别处理一条分轨，人声更干净，耗时约为默认模型的 4 倍。",
        "signatures": ["f7e0c4bc", "d12395a8", "92cfc3b6", "04573f0d"],
    },
    {
        "id": "htdemucs_6s",
        "label": "htdemucs_6s · 6 轨 · 含吉他/钢琴",
        "desc": "在四轨基础上增加吉他和钢琴，共六轨；钢琴分离效果偏弱，需要吉他/钢琴时再用。",
        "signatures": ["5c90dfd2"],
    },
    {
        "id": "hdemucs_mmi",
        "label": "hdemucs_mmi · 4 轨 · 稳定",
        "desc": "v3 混合模型，在 MUSDB 之外又用 800 首歌训练，分离稳定，可作为默认模型的备用。",
        "signatures": ["75fc33f5"],
    },
    {
        "id": "mdx_extra",
        "label": "mdx_extra · 4 轨 · 高质量（慢）",
        "desc": "MDX 集成模型，使用额外数据训练；分离干净但速度较慢，建议使用 GPU。",
        "signatures": ["e51eebcc", "a1d90b5c", "5d2d6c55", "cfa93e08"],
    },
    {
        "id": "mdx",
        "label": "mdx · 4 轨 · 经典",
        "desc": "经典 MDX 四轨集成模型，质量稳定，速度比 htdemucs 慢。",
        "signatures": ["0d19c1c6", "7ecf8ec1", "c511e2ab", "7d865c68"],
    },
    {
        "id": "mdx_extra_q",
        "label": "mdx_extra_q · 4 轨 · 轻量",
        "desc": "mdx_extra 的量化版本，模型更小、加载更快，细节略有损失。",
        "signatures": ["83fc094f", "464b36d7", "14fc6a69", "7fd6ef75"],
    },
    {
        "id": "mdx_q",
        "label": "mdx_q · 4 轨 · 轻量",
        "desc": "MDX 的量化版本，体积小、速度快，质量略低于 mdx。",
        "signatures": ["6b9c2ca1", "b72baf4e", "42e558d4", "305bc58f"],
    },
    {
        "id": "repro_mdx_a",
        "label": "repro_mdx_a · 4 轨 · 实验",
        "desc": "MDX-A 的复现版本（时间网络 + 混合网络），主要用于复现实验，不建议作为首选。",
        "signatures": ["9a6b4851", "1ef250f1", "fa0cb7f9", "902315c2"],
    },
    {
        "id": "repro_mdx_a_hybrid_only",
        "label": "repro_mdx_a · 仅混合网络",
        "desc": "MDX-A 复现版的混合网络分支，实验用途。",
        "signatures": ["fa0cb7f9", "902315c2"],
    },
    {
        "id": "repro_mdx_a_time_only",
        "label": "repro_mdx_a · 仅时间网络",
        "desc": "MDX-A 复现版的时间网络分支，实验用途。",
        "signatures": ["9a6b4851", "1ef250f1"],
    },
]

STEM_LABELS = {
    "vocals": "人声",
    "drums": "鼓",
    "bass": "贝斯",
    "other": "其他",
    "guitar": "吉他",
    "piano": "钢琴",
}



def demucs_paths() -> tuple[Path, Path | None, Path]:
    """定位本项目复用的 Demucs 运行时与模型缓存。"""
    root = BASE_DIR.parent / "Demucs"
    python_env = os.environ.get("MUSICX_DEMUCS_PYTHON")
    if python_env:
        python = Path(python_env)
    else:
        # Setup 安装的独立环境优先；其次复用项目旁的 Demucs 运行时，
        # 再复用自动搜索到的环境，最后退回当前解释器
        managed_python = BASE_DIR / ".venv-demucs" / (
            "Scripts/python.exe" if os.name == "nt" else "bin/python"
        )
        python = managed_python
        if not python.exists():
            python = root / "python311-embed" / "python.exe"
        if not python.exists():
            runtime = models_registry.runtime_for("demucs")
            python = Path(runtime["path"]) if runtime else Path(sys.executable)

    gui_env = os.environ.get("MUSICX_DEMUCS_GUI")
    gui: Path | None = Path(gui_env) if gui_env else None
    if gui is None:
        for candidate in sorted(root.glob("Demucs-GUI*")):
            options = [candidate] + [item for item in candidate.glob("*") if item.is_dir()]
            for option in options:
                if (option / "torch").is_dir() and (option / "torchaudio").is_dir():
                    gui = option
                    break
            if gui is not None:
                break

    models_env = os.environ.get("MUSICX_DEMUCS_MODELS")
    managed_root = models_registry.get_model_root()
    if models_env:
        models = Path(models_env)
    elif managed_root:
        models = Path(managed_root) / "demucs"
    else:
        discovered = models_registry.best_home("demucs")
        models = Path(discovered) if discovered else root / "models"
    return python, gui, models


def demucs_env(gui: Path | None, models: Path) -> dict:
    """Demucs 子进程所需的环境变量与 DLL 搜索路径。"""
    env = os.environ.copy()
    env["TORCH_HOME"] = str(models)
    env["CUDA_MODULE_LOADING"] = "LAZY"
    # 强制子进程用 UTF-8 输出，避免 Windows GBK 把进度条/中文变成问号
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    if gui is not None:
        env["PATH"] = str(gui) + os.pathsep + env.get("PATH", "")
        env["CUDNN_PATH"] = str(gui / "torch" / "lib")
    return env


MODEL_SCAN_TTL = 3600
log = logging.getLogger("musicx.separation")


def ensure_model_index(force: bool = False) -> None:
    """按需建立本地模型索引，一小时内复用上次结果。"""
    last = models_registry.last_scan()
    if not force and last:
        try:
            age = (datetime.now() - datetime.fromisoformat(last)).total_seconds()
        except ValueError:
            age = MODEL_SCAN_TTL + 1
        if age < MODEL_SCAN_TTL:
            return
    try:
        models_registry.scan()
    except Exception as exc:  # noqa: BLE001
        log.warning("扫描本地模型失败：%s", exc)


def demucs_model_info(models_dir: Path) -> list[dict]:
    ensure_model_index()
    checkpoints = models_dir / "hub" / "checkpoints"
    items = []
    for spec in DEMUCS_MODELS:
        signatures = list(spec.get("signatures") or [])
        local = bool(signatures) and checkpoints.is_dir() and all(
            any(checkpoints.glob(f"*{signature}*")) for signature in signatures
        )
        # 本地项目目录没有时，尝试复用用户机器上已有的 torch 缓存
        reuse = None if local else models_registry.demucs_home(signatures)
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "cached": local or bool(reuse),
            "reused_from": reuse or "",
        })
    return items



def check_demucs(force: bool = False) -> dict:
    """检测 Demucs 运行环境；结果走 status_cache（10 分钟新鲜，过期后台刷新）。"""
    return status_cache.cached_status("demucs", force, _probe_demucs)


def _probe_demucs() -> dict:
    python, gui, models = demucs_paths()
    status = {
        "available": False,
        "python": str(python),
        "torch": "",
        "cuda": False,
        "device": "",
        "error": "",
        "models": demucs_model_info(models),
    }
    if not python.exists():
        status["error"] = (
            "Demucs 为可选组件，未找到运行环境；"
            "设置 MUSICX_DEMUCS_PYTHON 指向已安装 demucs 的 Python 即可启用"
        )
    else:
        code = (
            "import json, torch, torchaudio, demucs;"
            "print(json.dumps({"
            "'torch': torch.__version__,"
            "'cuda': torch.cuda.is_available(),"
            "'device': torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'cpu'"
            "}))"
        )
        try:
            result = subprocess.run(
                [str(python), "-c", code],
                env=demucs_env(gui, models),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
            lines = [line for line in result.stdout.strip().splitlines() if line.startswith("{")]
            if result.returncode != 0 or not lines:
                tail = result.stderr.strip().splitlines()
                message = tail[-1] if tail else "Demucs 环境检测失败"
                if "No module named" in result.stderr:
                    message = (
                        "当前 Python 未安装 demucs / torch；"
                        "可在项目虚拟环境执行 pip install demucs，"
                        "或用 MUSICX_DEMUCS_PYTHON 指定已安装 Demucs 的 Python"
                    )
                status["error"] = message[:300]
            else:
                status.update(json.loads(lines[-1]))
                status["available"] = True
        except Exception as exc:  # noqa: BLE001
            status["error"] = str(exc)[:300]
    return status




def remix_args(stems: list[dict], gains: dict, output: Path) -> list[str]:
    """用四条 stem 和各自增益重新混合成一条音频。"""
    args = [FFMPEG, "-y"]
    filters = []
    for index, stem in enumerate(stems):
        asset = query_one("SELECT path FROM assets WHERE id = ?", (stem["asset_id"],))
        if asset is None:
            raise ValueError("分离音轨素材缺失")
        args += ["-i", asset["path"]]
        gain = float(gains.get(stem["stem"], 1.0))
        filters.append(
            f"[{index}:a]volume={gain:.4f},aresample=48000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo"
            f"[s{index}]"
        )
    labels = "".join(f"[s{index}]" for index in range(len(stems)))
    filters.append(f"{labels}amix=inputs={len(stems)}:normalize=0:dropout_transition=0[out]")
    args += [
        "-filter_complex", ";".join(filters),
        "-map", "[out]",
        "-ar", "48000", "-ac", "2",
        "-c:a", "pcm_s16le",
        str(output),
    ]
    return args


def create_remix(
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    found: list,
    new_assets: list[dict],
    engine: str = "",
    model: str = "",
) -> dict:
    """保持单轨的再平衡：生成一条混合素材并替换片段引用。"""
    stems = []
    gains = {}
    for index, (stem, label, _path) in enumerate(found):
        item = new_assets[index]
        stems.append({
            "stem": stem,
            "label": label,
            "asset_id": item["id"],
            "name": item["name"],
        })
        gains[stem] = 1.0

    output_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{output_id}.wav"
    args = remix_args(stems, gains, output)
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        raise RuntimeError("再平衡混音失败：" + (tail[-1] if tail else "未知错误"))

    mix_asset = add_asset(
        output,
        f"{safe_file_stem(asset['filename'])}_再平衡.wav",
        asset["project_id"],
        asset_id=output_id,
        stem_role="mix",
        origin=engine,
    )
    remix_id = uuid.uuid4().hex
    old_remix = query_one("SELECT * FROM remixes WHERE clip_id = ?", (clip["id"],))
    execute("DELETE FROM remixes WHERE clip_id = ?", (clip["id"],))
    execute(
        "INSERT INTO remixes(id, clip_id, source_asset_id, engine, model, stems, gains, "
        "mix_asset_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            remix_id,
            clip["id"],
            asset["id"],
            engine,
            model,
            json.dumps(stems, ensure_ascii=False),
            json.dumps(gains),
            mix_asset["id"],
            now_iso(),
        ),
    )
    new_name = clip["name"]
    if "再平衡" not in new_name:
        new_name = f"{new_name} · 再平衡"
    execute(
        "UPDATE clips SET asset_id = ?, name = ? WHERE id = ?",
        (mix_asset["id"], new_name, clip["id"]),
    )
    if old_remix is not None:
        delete_asset_if_unused(old_remix["mix_asset_id"])
    row = query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
    return {"remix": serialize_remix(row), "asset": mix_asset}


def _separation_worker(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    model: str,
    device: str,
    place: bool,
    mode: str,
) -> None:
    output_root: Path | None = None
    try:
        python, gui, models = demucs_paths()
        output_root = EXPORT_DIR / "separate" / task_id
        output_root.mkdir(parents=True, exist_ok=True)

        spec = next((item for item in DEMUCS_MODELS if item["id"] == model), None)
        signatures = list(spec["signatures"]) if spec else []
        total_models = max(1, len(signatures))
        # 项目目录没有权重时，复用用户机器上已有的 torch 缓存
        reuse = models_registry.demucs_home(signatures) if signatures else None
        if reuse and Path(reuse).is_dir():
            models = Path(reuse)

        args = [
            str(python), "-m", "demucs.separate",
            "-n", model, "-d", device,
            "-o", str(output_root),
            str(asset["path"]),
        ]
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
            return
        checkpoints = models / "hub" / "checkpoints"
        cached = bool(signatures) and all(
            any(checkpoints.glob(f"*{signature}*")) for signature in signatures
        )
        _set_task(
            task_id,
            status="running",
            message=(
                f"正在加载 Demucs 模型（本地缓存，{total_models} 个）…"
                if cached
                else f"首次使用，正在下载 Demucs 模型（{total_models} 个）…"
            ),
        )

        process = subprocess.Popen(
            args,
            env=demucs_env(gui, models),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        _set_task(task_id, process=process)
        assert process.stdout is not None
        bar_index = 0
        last_pct = 0
        for line in _iter_process_lines(process.stdout):
            if _task_cancelled(task_id):
                _terminate_process(process)
                break
            if "TorchAudio's global backend is now deprecated" in line or line.startswith("demucs\\api.py"):
                continue
            match = re.search(r"(\d{1,3})%", line)
            if match:
                pct = min(99, int(match.group(1)))
                # 百分比突然回退说明进入下一个模型，合并成一个总进度
                if pct + 30 < last_pct and bar_index + 1 < total_models:
                    bar_index += 1
                last_pct = pct
                overall = min(0.97, (bar_index + pct / 100.0) / total_models)
                if total_models > 1:
                    message = f"正在分离音轨 · 第 {bar_index + 1}/{total_models} 个模型 · {pct}%"
                else:
                    message = f"正在分离音轨 · {pct}%"
                _set_task(task_id, progress=overall, message=message)
            elif "Separating track" in line:
                _set_task(task_id, message="正在分离音轨…")
            elif "Selected model is a bag of" in line:
                _set_task(task_id, message=f"已加载 {total_models} 个模型，开始分离…")
            if not _is_progress_noise(line):
                _append_task_log(task_id, line)

        process.wait()
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
            return
        if process.returncode != 0:
            with TASK_LOCK:
                task = TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError(tail[-1] if tail else "Demucs 执行失败")

        found: list[tuple[str, str, Path]] = []
        for stem, label in STEM_LABELS.items():
            matches = sorted(output_root.rglob(f"{stem}.wav"))
            if matches:
                found.append((stem, label, matches[0]))
        if not found:
            raise RuntimeError("没有找到分离结果")

        _finish_separation(task_id, clip, asset, found, mode, place, "demucs", model)
    except TaskCancelled:
        _finish_cancelled(task_id, output_root)
    except Exception as exc:  # noqa: BLE001
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
        else:
            _set_task(task_id, status="error", message=str(exc)[:400])
    finally:
        _set_task(task_id, process=None)
        SEPARATE_LOCK.release()


def _place_stem_tracks(
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    found: list[tuple[str, str, Path]],
    new_assets: list[dict],
    place: bool,
) -> int:
    """把分轨创建为原轨道的子轨，位置紧跟在主轨（及其已有子轨）下方。

    之前是"找任意空轨道再挂 parent_id"：分轨可能落到列表另一头、和主轨脱节。
    现在直接在主轨后面插入新轨道并带 parent_id，主轨头部可一键折叠这些子轨。
    """
    if not place or not new_assets:
        return 0
    project_id = asset["project_id"]
    parent_id = ""
    try:
        parent_id = str(clip["track_id"] or "")
    except (KeyError, IndexError):
        parent_id = ""

    tracks = query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position, rowid",
        (project_id,),
    )
    parent = next((item for item in tracks if item["id"] == parent_id), None)
    if parent is None:
        parent_id = ""
        insert_after = max((int(item["position"] or 0) for item in tracks), default=-1)
    else:
        # 主轨下已有子轨（比如再次分离）时，追加在整组子轨的末尾
        block_ids = {parent_id}
        changed = True
        while changed:
            changed = False
            for item in tracks:
                if item["id"] not in block_ids and item["parent_id"] in block_ids:
                    block_ids.add(item["id"])
                    changed = True
        insert_after = max(int(item["position"] or 0) for item in tracks if item["id"] in block_ids)

    count = len(new_assets)
    execute(
        "UPDATE tracks SET position = position + ? WHERE project_id = ? AND position > ?",
        (count, project_id, insert_after),
    )

    placed = 0
    for index, row in enumerate(new_assets):
        label = found[index][1] if index < len(found) else f"分轨 {index + 1}"
        track_id = uuid.uuid4().hex
        execute(
            "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, parent_id) "
            "VALUES(?, ?, ?, ?, 1.0, 0, 0, ?)",
            (track_id, project_id, label, insert_after + 1 + index, parent_id),
        )
        execute(
            "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
            "gain, fade_in, fade_out) VALUES(?, ?, ?, ?, ?, 0, ?, 1, 0, 0)",
            (
                uuid.uuid4().hex,
                track_id,
                row["id"],
                Path(row["name"]).stem,
                float(clip["start"]),
                row["duration"],
            ),
        )
        placed += 1
    return placed


def _finish_separation(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    found: list[tuple[str, str, Path]],
    mode: str,
    place: bool,
    engine: str = "",
    model: str = "",
) -> None:
    """Demucs / UVR 共用的落盘、建素材、建轨道与再平衡逻辑。"""
    _set_task(task_id, progress=0.98, message="正在保存音轨…")
    if _task_cancelled(task_id):
        raise TaskCancelled()
    source_stem = safe_file_stem(asset["filename"])
    new_assets = []
    for _stem, label, path in found:
        if _task_cancelled(task_id):
            raise TaskCancelled()
        new_assets.append(
            add_asset(
                path,
                f"{source_stem}_{label}.wav",
                asset["project_id"],
                stem_role=_stem,
                origin=engine,
            )
        )
    stems_payload = [
        {
            "stem": stem,
            "label": label,
            "asset_id": new_assets[index]["id"],
            "name": new_assets[index]["name"],
        }
        for index, (stem, label, _path) in enumerate(found)
    ]
    save_separation(asset["project_id"], asset["id"], engine, model, stems_payload)
    if _task_cancelled(task_id):
        raise TaskCancelled()

    if mode == "remix":
        created = create_remix(clip, asset, found, new_assets, engine, model)
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="分离完成",
            result={
                "assets": new_assets,
                "placed": 0,
                "mode": "remix",
                "remix": created["remix"],
                "mix_asset": created["asset"],
            },
        )
        return

    placed = _place_stem_tracks(clip, asset, found, new_assets, place)
    _set_task(
        task_id,
        status="done",
        progress=1.0,
        message="分离完成",
        result={"assets": new_assets, "placed": placed, "mode": "tracks"},
    )


# ---------------------------------------------------------------------------
# UVR6 外部运行时（UVR_CLI.exe 无头调用，不再有自己的虚拟环境）
# ---------------------------------------------------------------------------

UVR_MODELS = [
    # ---- 人声 / 伴奏：速度优先，适合日常使用 ----
    {
        "id": "Kim_Vocal_2.onnx",
        "label": "Kim Vocal 2 · 人声/伴奏（常用）",
        "desc": "常用人声/伴奏模型，速度快、人声干净，适合大多数流行歌。",
        "group": "人声 / 伴奏",
    },
    {
        "id": "Kim_Inst.onnx",
        "label": "Kim Inst · 伴奏/人声",
        "desc": "以伴奏为主输出的 Kim 模型，伴奏更完整，适合做卡拉 OK。",
        "group": "人声 / 伴奏",
    },
    {
        "id": "UVR-MDX-NET-Inst_HQ_3.onnx",
        "label": "MDX Inst HQ3 · 人声/伴奏",
        "desc": "MDX 高质量伴奏分离，伴奏保留更完整，速度中等。",
        "group": "人声 / 伴奏",
    },
    {
        "id": "UVR-MDX-NET-Inst_HQ_4.onnx",
        "label": "MDX Inst HQ4 · 人声/伴奏",
        "desc": "Inst HQ3 的升级版，伴奏细节更好，资源占用略高。",
        "group": "人声 / 伴奏",
    },
    {
        "id": "UVR-MDX-NET-Inst_HQ_5.onnx",
        "label": "MDX Inst HQ5 · 人声/伴奏",
        "desc": "HQ 系列最新版，伴奏细节与稳定性更好；建议 GPU。",
        "group": "人声 / 伴奏",
    },
    {
        "id": "UVR-MDX-NET-Voc_FT.onnx",
        "label": "MDX Voc FT · 人声/伴奏",
        "desc": "MDX 微调人声模型，人声突出，适合提取干声。",
        "group": "人声 / 伴奏",
    },
    # ---- 高精度 RoFormer / MDX23C：质量优先 ----
    {
        "id": "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
        "label": "BS-RoFormer 1297 · 人声/伴奏（高精度）",
        "desc": "BS-RoFormer 高精度模型，分离质量好；建议使用 GPU，CPU 很慢。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "model_bs_roformer_ep_368_sdr_12.9628.ckpt",
        "label": "BS-RoFormer 1296 · 人声/伴奏（高精度）",
        "desc": "Viperx 1296：人声 SDR 略高于 1297，人声更干净，速度相近。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt",
        "label": "Mel-Band RoFormer 1143 · 人声/伴奏",
        "desc": "Mel-Band RoFormer，细节好，速度比 BS-RoFormer 略快。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "melband_roformer_inst_v2.ckpt",
        "label": "MelBand Inst V2 · 伴奏/人声（Unwa）",
        "desc": "Unwa 的伴奏强化版，伴奏 SDR 高，适合需要完整伴奏的场景。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "melband_roformer_instvoc_duality_v2.ckpt",
        "label": "MelBand Duality V2 · 人声/伴奏（均衡）",
        "desc": "人声与伴奏同时优化的 Duality V2，兼顾两边质量。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "vocals_mel_band_roformer.ckpt",
        "label": "MelBand Vocals · 人声/其他（Kim 版）",
        "desc": "Kimberley Jensen 人声模型，人声细节强，适合提取主唱。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "mel_band_roformer_kim_ft_unwa.ckpt",
        "label": "MelBand Kim FT · 人声/其他（Unwa 微调）",
        "desc": "在 Kim 人声模型上继续微调，人声更干净、齿音更少。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "melband_roformer_big_beta5e.ckpt",
        "label": "MelBand Big Beta5e · 人声/其他",
        "desc": "大模型 Beta5e，人声分离质量接近当前上限；显存占用较高。",
        "group": "高精度 RoFormer",
    },
    {
        "id": "MDX23C-8KFFT-InstVoc_HQ_2.ckpt",
        "label": "MDX23C 8K FFT HQ2 · 人声/伴奏",
        "desc": "MDX23C 高质量版本，伴奏 SDR 高，速度比 RoFormer 快。",
        "group": "高精度 RoFormer",
    },
    # ---- 多轨 / 分乐器 ----
    {
        "id": "MDX23C-DrumSep-aufr33-jarredou.ckpt",
        "label": "MDX23C DrumSep · 鼓组六件套",
        "desc": "把鼓拆成底鼓 / 军鼓 / 通鼓 / 踩镲 / 叮叮镲 / 吊镲，适合鼓组后期。",
        "group": "多轨 / 分乐器",
    },
    {
        "id": "kuielab_a_drums.onnx",
        "label": "Kuielab Drums · 鼓/非鼓",
        "desc": "MDX 单乐器模型，输出鼓与非鼓两路，适合快速提取鼓组。",
        "group": "多轨 / 分乐器",
    },
    {
        "id": "kuielab_a_bass.onnx",
        "label": "Kuielab Bass · 贝斯/非贝斯",
        "desc": "MDX 单乐器模型，输出贝斯与非贝斯两路，适合贝斯重混。",
        "group": "多轨 / 分乐器",
    },
    # ---- 降噪 / 去混响 / 去回声 ----
    {
        "id": "denoise_mel_band_roformer_aufr33_sdr_27.9959.ckpt",
        "label": "AI 降噪 · 干声/噪声（标准）",
        "desc": "AI 降噪模型：输出干声与噪声，用于去除底噪。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "denoise_mel_band_roformer_aufr33_aggr_sdr_27.9768.ckpt",
        "label": "AI 降噪 · 干声/噪声（激进）",
        "desc": "更激进的降噪版本，底噪更干净，但可能损失少量气息细节。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "UVR-DeNoise.pth",
        "label": "UVR DeNoise · 干声/噪声（VR）",
        "desc": "VR Arch 降噪模型，CPU 也能跑，适合语音与现场录音。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "UVR-DeNoise-Lite.pth",
        "label": "UVR DeNoise Lite · 干声/噪声（轻量）",
        "desc": "轻量降噪模型，速度最快，适合批量预处理。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt",
        "label": "AI 去混响 · 干声/混响",
        "desc": "AI 去混响模型：输出干声与混响，用于减少房间回声。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "deverb_bs_roformer_8_384dim_10depth.ckpt",
        "label": "BS-RoFormer DeReverb · 干声/混响",
        "desc": "BS-RoFormer 去混响模型，保留更多高频细节。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "MDX23C-De-Reverb-aufr33-jarredou.ckpt",
        "label": "MDX23C DeReverb · 干声/混响",
        "desc": "MDX23C 去混响，速度快，适合先粗处理再精修。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "UVR-DeEcho-DeReverb.pth",
        "label": "UVR DeEcho DeReverb · 干声/混响（VR）",
        "desc": "同时处理回声与混响的 VR 模型，适合现场与房间录音。",
        "group": "降噪 / 去混响",
    },
    {
        "id": "mel_band_roformer_bleed_suppressor_v1.ckpt",
        "label": "MelBand Bleed Suppressor · 伴奏/串音",
        "desc": "抑制伴奏里的耳机串音（bleed），适合分轨后的二次清理。",
        "group": "降噪 / 去混响",
    },
    # ---- 卡拉 OK / 主唱和声 ----
    {
        "id": "UVR_MDXNET_KARA_2.onnx",
        "label": "MDX Karaoke 2 · 主唱/和声（CPU 可跑）",
        "desc": "卡拉 OK 模型，CPU 也能跑；主唱与和声分离够用。",
        "group": "卡拉 OK / 主唱和声",
    },
    {
        "id": "5_HP-Karaoke-UVR.pth",
        "label": "HP Karaoke 5 · 主唱/和声（VR）",
        "desc": "经典 VR 卡拉 OK 模型，速度快，适合快速拆分主唱与和声。",
        "group": "卡拉 OK / 主唱和声",
    },
    {
        "id": "mel_band_roformer_karaoke_becruily.ckpt",
        "label": "MelBand Karaoke · 主唱/和声（RoFormer）",
        "desc": "RoFormer 卡拉 OK 模型，和声保留更自然；建议 GPU。",
        "group": "卡拉 OK / 主唱和声",
    },
    # ---- 人群 / 特殊 ----
    {
        "id": "mel_band_roformer_crowd_aufr33_viperx_sdr_8.7144.ckpt",
        "label": "MelBand Crowd · 人群/其他",
        "desc": "分离现场人群声与音乐，适合现场录音与演唱会素材。",
        "group": "人群 / 特殊",
    },
    {
        "id": "UVR-MDX-NET_Crowd_HQ_1.onnx",
        "label": "MDX Crowd HQ1 · 人群/其他",
        "desc": "MDX 人群分离模型，适合从现场录音里提取观众声。",
        "group": "人群 / 特殊",
    },
]

# 二级“人声再分”：把人声 stem 拆成主唱 / 和声。
# karaoke 模型的 Vocals 输出 = 主唱，Instrumental 输出 = 其余（输入是人声时即和声）。
# 顺序按 UVR6 里的可用性排：前两个装好就能直接跑，gabox 需要额外模型卡。
_VOCAL_SPLIT_MODEL_RE = re.compile(
    r"karaoke|kara\d|卡拉|主唱|和声|伴唱|backing\s*vocal|bve|solo\s*voice|lead\s*vocal",
    re.IGNORECASE,
)
_VOCAL_SPLIT_EXCLUDE_RE = re.compile(
    r"男女|男声|女声|合唱|chorus|四部|气声|呼吸|说话人|二重唱|双人|duet",
    re.IGNORECASE,
)
VOCAL_SPLIT_MODELS = [
    {
        "id": "UVR_MDXNET_KARA_2.onnx",
        "label": "MDX Karaoke 2 · 主唱/和声（CPU 可跑）",
        "desc": "MDX 卡拉 OK 模型，CPU 也能跑；主唱与和声分离够用。",
        "engine": "mdx",
    },
    {
        "id": "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt",
        "label": "Viperx Roformer · 主唱/和声（质量高）",
        "desc": "Roformer 卡拉 OK 模型，质量高，速度介于前两者之间。",
        "engine": "roformer",
    },
    {
        "id": "mel_band_roformer_karaoke_gabox.ckpt",
        "label": "Gabox Roformer · 主唱/和声（质量最好）",
        "desc": "RoFormer 卡拉 OK 模型，质量最好；需在 UVR6 里补齐模型卡后才能用。",
        "engine": "roformer",
    },
]

# ---------------------------------------------------------------------------
# PyMSS（可选运行环境 .venv-pymss）
#
# 官方目录内置 300+ 模型；这里保留最常用的一组，工具页会再按官方目录补全
# 大小、分类和本地缓存状态。id 必须与 `pymss list` 的 name 完全一致。
# ---------------------------------------------------------------------------
PYMSS_MODELS = [
    {
        "id": "BS-Roformer-HyperACE_v2_voc",
        "label": "BS-RoFormer HyperACE v2 · 人声/伴奏（推荐）",
        "desc": "当前人声分离质量第一梯队，HyperACE v2 权重；建议 GPU。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "bs_roformer_voc_hyperacev2",
        "label": "BS-RoFormer HyperACE v2 · 人声/伴奏（备选）",
        "desc": "官方示例同款 HyperACE 人声模型，与上一项为不同发布版本。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "mel-band-roformer-deux",
        "label": "Mel-Band RoFormer Deux · 人声/伴奏",
        "desc": "Mel-Band RoFormer Deux：细节自然、人声齿音少，速度中等。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "Mel-Band-Roformer-big",
        "label": "Mel-Band RoFormer Big · 人声/伴奏",
        "desc": "大模型版本，人声与伴奏分离更彻底；显存占用较高。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "model_vocals_mdx23c_sdr_10.17",
        "label": "MDX23C Vocals · 人声/伴奏（快速）",
        "desc": "MDX23C 人声模型，速度明显快于 RoFormer，质量仍然可靠。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "logic_bs_roformer",
        "label": "Logic BS-RoFormer · 人声/伴奏",
        "desc": "社区常用的 BS-RoFormer 变体，人声干净、适配面广。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "scnet_checkpoint_musdb18",
        "label": "SCNet · 四轨（人声/鼓/贝斯/其他）",
        "desc": "SCNet 四轨模型，速度极快，适合先快速分轨再精修。",
        "group": "四轨 / 多轨",
        "stems": 4,
    },
    {
        "id": "HTDemucs4",
        "label": "HTDemucs4 · 四轨（人声/鼓/贝斯/其他）",
        "desc": "Demucs 四轨模型，稳定、通用，可作为 SCNet 的对照。",
        "group": "四轨 / 多轨",
        "stems": 4,
    },
    {
        "id": "checkpoint-multi_state_dict",
        "label": "Bandit v2 Multi · 多轨",
        "desc": "Bandit v2 多轨权重，适合需要鼓/贝斯/人声/其他的完整拆轨。",
        "group": "四轨 / 多轨",
        "stems": 4,
    },
    {
        "id": "model_bandit_plus_dnr_sdr_11.47",
        "label": "Bandit Plus DnR · 人声/伴奏",
        "desc": "Bandit Plus 去噪增强版，人声与伴奏分离兼顾降噪。",
        "group": "人声 / 伴奏",
        "stems": 2,
    },
    {
        "id": "Apollo_LQ_MP3_restoration",
        "label": "Apollo · 音频修复/增强",
        "desc": "Apollo 通用修复模型：低码率 MP3、老旧录音的频宽与细节重建。",
        "group": "修复 / 降噪",
        "stems": 2,
    },
    {
        "id": "UVR-DeNoise",
        "label": "UVR DeNoise · 干声/噪声（VR）",
        "desc": "VR Arch 降噪模型，CPU 可跑，适合语音与现场录音。",
        "group": "修复 / 降噪",
        "stems": 2,
    },
    {
        "id": "UVR-DeNoise-Lite",
        "label": "UVR DeNoise Lite · 干声/噪声（轻量）",
        "desc": "轻量降噪模型，速度最快，适合批量预处理。",
        "group": "修复 / 降噪",
        "stems": 2,
    },
    {
        "id": "UVR-DeEcho-DeReverb",
        "label": "UVR DeEcho DeReverb · 干声/混响",
        "desc": "同时处理回声与混响的 VR 模型，适合现场与房间录音。",
        "group": "修复 / 降噪",
        "stems": 2,
    },
    {
        "id": "UVR-DeReverb-aufr33-jarredou_4band_v4_ms_fullband",
        "label": "UVR DeReverb 4Band · 干声/混响",
        "desc": "四频段去混响，保留更多频段细节；建议 GPU。",
        "group": "修复 / 降噪",
        "stems": 2,
    },
    {
        "id": "Harmonic_Noise_Separation_yxlllc",
        "label": "Harmonic / Noise · 谐波/噪声",
        "desc": "把素材拆成谐波与噪声两部分，适合降噪与纹理处理。",
        "group": "修复 / 降噪",
        "stems": 2,
    },
    {
        "id": "5_HP-Karaoke-UVR",
        "label": "HP Karaoke 5 · 主唱/和声（VR）",
        "desc": "经典 VR 卡拉 OK 模型，速度快，适合快速拆分主唱与和声。",
        "group": "卡拉 OK",
        "stems": 2,
    },
    {
        "id": "6_HP-Karaoke-UVR",
        "label": "HP Karaoke 6 · 主唱/和声（VR）",
        "desc": "Karaoke 6，和声分离更积极，适合和声较多的歌曲。",
        "group": "卡拉 OK",
        "stems": 2,
    },
]

MODEL_CATALOG_TTL = 3600.0

# 多轨模型（如 mvsep_mega_model_bs_roformer_53_stems_v1.ckpt）输出的精确 stem 名
# → (角色, 中文标签)。精确匹配优先于下面的宽泛关键词，否则 53 个乐器里会有
# 45 个被 "vocal" / "guitar" / "bass" / "drum" 等子串吞掉或一起落到「其他」。
# 角色名与前端 STEM_ROLE_LABELS / STEM_DOT_COLORS / isVocalStemClip 对齐。
EXACT_STEM_LABELS: dict[str, tuple[str, str]] = {
    "accordion": ("accordion", "手风琴"),
    "acoustic_guitar": ("acoustic_guitar", "原声吉他"),
    "back_vocal": ("backing", "和声"),
    "banjo": ("banjo", "班卓琴"),
    "bass": ("bass", "贝斯"),
    "bassoon": ("bassoon", "巴松管"),
    "bells": ("bells", "钟铃"),
    "bowed_strings": ("bowed_strings", "弓弦乐"),
    "brass": ("brass", "铜管"),
    "cello": ("cello", "大提琴"),
    "clarinet": ("clarinet", "单簧管"),
    "congas": ("congas", "康加鼓"),
    "digital_piano": ("digital_piano", "电钢琴"),
    "dobro": ("dobro", "多布罗琴"),
    "double_bass": ("double_bass", "低音提琴"),
    "drums": ("drums", "鼓组"),
    "electric_guitar": ("electric_guitar", "电吉他"),
    "flute": ("flute", "长笛"),
    "french_horn": ("french_horn", "圆号"),
    "glockenspiel": ("glockenspiel", "钢片琴"),
    "guitar": ("guitar", "吉他"),
    "harmonica": ("harmonica", "口琴"),
    "harp": ("harp", "竖琴"),
    "harpsichord": ("harpsichord", "羽管键琴"),
    "hh": ("hihat", "踩镲"),
    "hihat": ("hihat", "踩镲"),
    "keys": ("keys", "键盘"),
    "kick": ("kick", "底鼓"),
    "lead_vocal": ("lead", "主唱"),
    "mandolin": ("mandolin", "曼陀林"),
    "marimba": ("marimba", "马林巴"),
    "oboe": ("oboe", "双簧管"),
    "organ": ("organ", "管风琴"),
    "percussion": ("percussion", "打击乐"),
    "piano": ("piano", "钢琴"),
    "saxophone": ("saxophone", "萨克斯"),
    "sitar": ("sitar", "西塔琴"),
    "snare": ("snare", "军鼓"),
    "strings": ("strings", "弦乐"),
    "synth": ("synth", "合成器"),
    "tambourine": ("tambourine", "铃鼓"),
    "timpani": ("timpani", "定音鼓"),
    "toms": ("toms", "嗵鼓"),
    "triangle": ("triangle", "三角铁"),
    "trombone": ("trombone", "长号"),
    "trumpet": ("trumpet", "小号"),
    "tuba": ("tuba", "大号"),
    "ukulele": ("ukulele", "尤克里里"),
    "viola": ("viola", "中提琴"),
    "violin": ("violin", "小提琴"),
    "vocal": ("vocals", "人声"),
    "vocals": ("vocals", "人声"),
    "wind_chimes": ("wind_chimes", "风铃"),
    "wind": ("wind", "管乐"),
    "woodwind": ("woodwind", "木管"),
}

# 输出文件名 → 分轨角色。精确表未命中时按宽泛关键词兜底（兼容旧模型）。
UVR_STEM_RULES = (
    ("vocals", "人声", ("vocal", "voice", "speech")),
    ("instrumental", "伴奏", ("instrumental", "instrument", "accompaniment", "karaoke")),
    ("noreverb", "干声", ("noreverb",)),
    ("reverb", "混响", ("reverb",)),
    ("dry", "干声", ("dry",)),
    ("restored", "修复", ("restor", "enhanc")),
    ("noise", "噪声", ("noise",)),
    ("drums", "鼓", ("drum", "kick", "snare", "tom", "hihat", "ride", "crash")),
    ("bass", "贝斯", ("bass",)),
    ("piano", "钢琴", ("piano",)),
    ("guitar", "吉他", ("guitar",)),
    ("other", "其他", ("other",)),
)


def _normalize_stem_token(text: str) -> str:
    text = re.sub(r"[()\[\]{}]+", " ", text.lower())
    text = re.sub(r"[^a-z0-9]+", "_", text)
    return text.strip("_")



def uvr_paths() -> tuple[Path | None, Path]:
    """返回当前 UVR 家族引擎的可执行文件与模型库目录（兼容旧调用）。"""
    fam = engine_registry.family_status("uvr")
    path = Path(fam["path"]) if fam.get("path") else None
    models_dir = fam.get("models_dir") or ""
    models = Path(models_dir) if models_dir else DATA_DIR / "uvr_models"
    return path, models


def uvr_models_source() -> str:
    return str(engine_registry.family_status("uvr").get("models_source") or "")


def _norm_model(text: str) -> str:
    """把文件名和显示名归一化后比较（去扩展名、去符号、小写）。"""
    return engine_base.normalize_model(text)


def model_index() -> list[dict]:
    """当前 UVR 家族所有引擎的模型，摊平成统一结构。

    名字（``name``）是该引擎真正要传的运行标识：UVR6 是显示名，
    audio-separator 是文件名——由各自的 provider.resolve() 负责换算。
    """
    items: list[dict] = []
    for info in engine_registry.family_models("uvr"):
        items.append({
            "id": info.id,
            "name": info.id,
            "label": info.label,
            "method": info.method or "",
            "file": info.file or info.id,
            "cached": info.cached,
            "ready": bool(info.cached and not info.needs_setup),
            "needs_setup": bool(info.needs_setup),
            "engine": info.engine,
            "arch": info.arch,
            "group": info.group,
        })
    return items


def installed_models(models_dir: Path | None = None) -> list[dict]:
    """已装且可跑的模型（``[needs setup]`` 的算没装）。"""
    return [item for item in model_index() if item["cached"]]


def _catalog_entry(model: str) -> dict | None:
    wanted = _norm_model(model)
    if not wanted:
        return None
    for item in model_index():
        if wanted in {_norm_model(item["name"]), _norm_model(item["file"]), _norm_model(item["id"])}:
            return item
    return None


def resolve_uvr_model(model: str, models_dir: Path | None = None) -> tuple[str, str, str]:
    """把前端传来的模型 id 解析成当前引擎要的运行标识 (名字, method, 文件名)。"""
    fam = engine_registry.family_status("uvr")
    provider = engine_registry.provider(fam.get("active") or "")
    if provider is None:
        return model, "mdx", model
    resolved = provider.resolve(model)
    method = next(
        (item["method"] for item in model_index() if item["name"] == resolved),
        "",
    )
    return resolved, method or "mdx", resolved


def uvr_model_installed(model: str, models_dir: Path | None = None) -> bool:
    """模型是否已装且可跑（``[needs setup]`` 的算没装，不能拿来分离）。"""
    fam = engine_registry.family_status("uvr")
    provider = engine_registry.provider(fam.get("active") or "")
    if provider is None:
        return False
    name = _norm_model(provider.resolve(model))
    if not name:
        return False
    for info in engine_registry.family_models("uvr"):
        alias = str((info.detail or {}).get("alias") or "")
        if name in {_norm_model(info.id), _norm_model(info.file), _norm_model(alias)}:
            return bool(info.cached and not info.needs_setup)
    return False


def _uvr_active_resolver():
    """取当前 UVR 引擎的 resolve 函数 + ready 名称集合（一次探测，循环里复用）。"""
    index = model_index()
    ready = {item["name"] for item in index if item["ready"]}
    fam = engine_registry.family_status("uvr")
    provider = engine_registry.provider(fam.get("active") or "")
    resolve = provider.resolve if provider is not None else (lambda name: name)
    return resolve, ready


def uvr_model_info(models_dir: Path | None = None) -> list[dict]:
    resolve, ready = _uvr_active_resolver()
    items = []
    for spec in UVR_MODELS:
        display = resolve(spec["id"])
        cached = display in ready or spec["id"] in ready
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "group": spec.get("group", "人声 / 伴奏"),
            "uvr6": display,
            "cached": cached,
            "reused_from": "",
        })
    return items


def uvr_vocal_split_model_info(models_dir: Path | None = None) -> list[dict]:
    resolve, ready = _uvr_active_resolver()
    items = []
    for spec in VOCAL_SPLIT_MODELS:
        display = resolve(spec["id"])
        cached = display in ready or spec["id"] in ready
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "engine": spec["engine"],
            "uvr6": display,
            "cached": cached,
            "reused_from": "",
        })
    return items


def check_uvr(force: bool = False) -> dict:
    """检测 UVR 家族引擎（UVR6 / audio-separator）；结果走 status_cache。"""
    return status_cache.cached_status("uvr", force, _probe_uvr)


def _probe_uvr() -> dict:
    fam = engine_registry.family_status("uvr", force=True)
    models_dir = Path(fam.get("models_dir") or "") if fam.get("models_dir") else DATA_DIR / "uvr_models"
    status = {
        "available": bool(fam.get("available")),
        "engine": fam.get("active") or "",
        "python": fam.get("path") or "",
        "version": fam.get("version") or "",
        "device": fam.get("device") or "CPU",
        "cuda": bool(fam.get("cuda")),
        "gpu": fam.get("gpu") or "",
        "torch": fam.get("version") or "",
        "error": fam.get("error") or "",
        "models": uvr_model_info(models_dir),
        "vocal_split_models": uvr_vocal_split_model_info(models_dir),
        "onnx_providers": (
            ["CUDAExecutionProvider", "CPUExecutionProvider"]
            if fam.get("cuda")
            else ["CPUExecutionProvider"]
        ),
        "onnx_cuda": bool(fam.get("cuda")),
        "models_dir": str(models_dir),
        "models_source": fam.get("models_source") or "",
        "installed": fam.get("model_count") or 0,
        "archs": [],
        "providers": fam.get("members") or [],
    }
    if not status["available"]:
        status["error"] = (
            fam.get("error")
            or "未检测到 UVR 引擎：UVR6（自带命令行）或 audio-separator（可直接用 UVR5 的权重）装一个即可"
        )
    return status


def uvr_stem_for(path: Path) -> tuple[str, str]:
    name = path.stem.lower()
    # UVR6 / audio-separator 的旧式输出：<序号>_<歌名>_(Vocals)_<模型>.wav。
    # 括号标签优先，否则 scnet 的 "(Vocals)_bass"（人声低音声部）会被
    # 精确表里的 bass 误判成乐器贝斯。
    if "(instrumental)" in name or "(accompaniment)" in name:
        return "instrumental", "伴奏"
    if "(vocals)" in name or "(vocal)" in name or "(lead" in name:
        return "vocals", "人声"
    if "(backing" in name or "(bve" in name:
        return "vocals", "人声"
    # 多轨模型输出通常是 <asset_id>_<stem>.wav，先精确匹配最后一段；
    # 再试整段文件名，最长后缀优先（bowed_strings 不能被截成 strings）。
    tokens = [token for token in name.split("_") if token]
    candidates = [name]
    for start in range(len(tokens)):
        candidates.append("_".join(tokens[start:]))
    for candidate in candidates:
        key = _normalize_stem_token(candidate)
        if key in EXACT_STEM_LABELS:
            return EXACT_STEM_LABELS[key]
    for stem, label, keywords in UVR_STEM_RULES:
        if any(keyword in name for keyword in keywords):
            return stem, label
    return "other", "其他"


def _stem_base(stem: str) -> str:
    return re.sub(r"_\d+$", "", str(stem or ""))


def _repair_separation_stems(conn: sqlite3.Connection) -> int:
    """修正历史多轨分离记录里重复/被吞掉的分轨名。

    旧版 ``uvr_stem_for`` 只按宽泛关键词归类，53 轨模型输出会被压成
    「其他 / 其他_4 / 贝斯_6 / 人声_28 …」。真正的 stem 名一直留在素材
    磁盘文件名里（``<asset_id>_<stem>.wav``），所以按真实路径重算即可。
    只处理能全部映射成互不重复角色的分离记录，且重复执行无副作用。
    """
    fixed = 0
    rows = conn.execute(
        "SELECT * FROM separations ORDER BY project_id, created_at"
    ).fetchall()
    for sep in rows:
        try:
            items = json.loads(sep["stems"])
        except (TypeError, ValueError):
            continue
        if not isinstance(items, list) or not items:
            continue
        bases = [_stem_base(item.get("stem")) for item in items]
        numbered = any(str(item.get("stem") or "") != _stem_base(item.get("stem") or "") for item in items)
        misparsed = numbered or len(set(bases)) != len(bases)
        if not misparsed:
            continue
        mapped: list[tuple[str, str, sqlite3.Row]] = []
        seen_assets: set[str] = set()
        valid = True
        for item in items:
            asset_id = str(item.get("asset_id") or "")
            asset = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
            if asset is None or asset_id in seen_assets:
                valid = False
                break
            seen_assets.add(asset_id)
            role, label = uvr_stem_for(Path(str(asset["path"] or "")))
            mapped.append((role, label, asset))
        if not valid:
            continue
        roles = [role for role, _label, _asset in mapped]
        # 仅当新规则能给出互不重复的角色时才重写；像 scnet 的四个声部
        # 本来就同属 vocals，保留原记录，避免把显示名改乱。
        if len(set(roles)) != len(roles):
            continue
        source = conn.execute(
            "SELECT filename FROM assets WHERE id = ?", (sep["source_asset_id"],)
        ).fetchone()
        source_stem = safe_file_stem(source["filename"]) if source is not None else ""
        updated_items = []
        for (role, label, asset), item in zip(mapped, items):
            suffix = Path(str(asset["filename"] or "")).suffix or ".wav"
            new_name = f"{source_stem}_{label}{suffix}" if source_stem else str(asset["filename"])
            conn.execute(
                "UPDATE assets SET stem_role = ?, filename = ? WHERE id = ?",
                (role, new_name, asset["id"]),
            )
            conn.execute(
                "UPDATE clips SET name = ? WHERE asset_id = ? AND track_id IN "
                "(SELECT id FROM tracks WHERE project_id = ?)",
                (Path(new_name).stem, asset["id"], sep["project_id"]),
            )
            conn.execute(
                "UPDATE tracks SET name = ? WHERE project_id = ? AND id IN "
                "(SELECT track_id FROM clips WHERE asset_id = ?)",
                (label, sep["project_id"], asset["id"]),
            )
            updated_items.append({
                "stem": role,
                "label": label,
                "asset_id": asset["id"],
                "name": new_name,
            })
        conn.execute(
            "UPDATE separations SET stems = ? WHERE id = ?",
            (json.dumps(updated_items, ensure_ascii=False), sep["id"]),
        )
        fixed += 1
    return fixed


def repair_stem_metadata() -> int:
    """遍历并修复历史分离记录的分轨命名；返回修正的分离记录条数。"""
    with closing(db.connect(_db_path())) as conn, conn:
        return _repair_separation_stems(conn)


# ---------------------------------------------------------------------------
# 模型目录（工具页按官方目录动态展示 + 预下载）
# ---------------------------------------------------------------------------

def _run_json_command(args: list[str], timeout: float = 120.0):
    """运行命令并从输出里提取第一段合法 JSON。

    pymss 会先打印日志再输出 JSON，这里容忍前缀噪音。
    子进程强制 UTF-8 输出：Windows 默认控制台编码是 GBK，中文分类会变成乱码。
    """
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    try:
        result = subprocess.run(
            args,
            capture_output=True,
            timeout=timeout,
            env=env,
        )
    except Exception:  # noqa: BLE001
        return None
    if result.returncode != 0 or not result.stdout.strip():
        return None
    text = _decode_output(result.stdout)
    starts: list[int] = []
    stripped = text.lstrip()
    if stripped[:1] in "[{":
        starts.append(len(text) - len(stripped))
    starts.extend(match.start() for match in re.finditer(r"(?m)^[\[{]", text))
    for start in starts:
        try:
            data = json.loads(text[start:])
        except json.JSONDecodeError:
            continue
        if isinstance(data, (list, dict)):
            return data
    return None


def _decode_output(raw: bytes) -> str:
    """优先按 UTF-8 解码，失败后按 GB18030 兜底，避免旧环境输出中文乱码。"""
    for encoding in ("utf-8", "gb18030"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _venv_script(python: Path, name: str) -> Path | None:
    """返回虚拟环境里的控制台入口脚本（pymss 用）。"""
    candidate = python.parent / (name + (".exe" if os.name == "nt" else ""))
    return candidate if candidate.exists() else None


CATALOG_UVR_KEY = "catalog:uvr"
CATALOG_PYMSS_KEY = "catalog:pymss"


def uvr_catalog(force: bool = False) -> list[dict]:
    """UVR 家族的模型目录 + 已装状态。

    模型来源由引擎层决定：UVR6 用自带的 ``model_catalog.json``（离线可读），
    audio-separator 用 ``--list_models``，两者都拿不到时退回内置常用列表。
    本项目维护的中文标签按文件名贴回去。结果落盘缓存（1 小时新鲜，过期先返旧值后台刷新）。
    """
    data = status_cache.cached_status(
        CATALOG_UVR_KEY,
        force,
        lambda: {"items": _build_uvr_catalog()},
        ttl=MODEL_CATALOG_TTL,
    )
    return data.get("items", [])


def _build_uvr_catalog() -> list[dict]:
    curated: dict[str, dict] = {}
    for spec in UVR_MODELS:
        curated[_norm_model(spec["id"])] = spec

    items: list[dict] = []
    seen: set[str] = set()
    for row in model_index():
        key = _norm_model(row["file"] or row["name"])
        if key in seen:
            continue
        seen.add(key)
        spec = curated.get(key) or curated.get(_norm_model(row["name"]))
        items.append({
            "id": row["name"],
            "label": (spec or {}).get("label") or row["label"],
            "desc": (spec or {}).get("desc", "") or row["arch"],
            "arch": row["arch"],
            "method": row["method"],
            "alias": row["name"],
            "engine": row["engine"],
            "group": (spec or {}).get("group") or row["group"] or "其他",
            "stems": [],
            "target_stem": "",
            "download_files": [row["file"]] if row["file"] else [],
            "download": False,
            "size": 0,
            "cached": row["ready"],
            "needs_setup": row["needs_setup"],
        })

    for key, spec in curated.items():
        if key in seen:
            continue
        seen.add(key)
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "arch": "",
            "method": "",
            "alias": "",
            "engine": "",
            "group": spec.get("group", "人声 / 伴奏"),
            "stems": [],
            "target_stem": "",
            "download_files": [spec["id"]],
            "download": False,
            "size": 0,
            "cached": False,
            "needs_setup": False,
        })

    order = {
        "人声 / 伴奏": 0,
        "高精度 RoFormer": 1,
        "多轨 / 分乐器": 2,
        "降噪 / 去混响": 3,
        "卡拉 OK / 主唱和声": 4,
        "人群 / 特殊": 5,
        "其他": 6,
    }
    items.sort(key=lambda item: (order.get(item["group"], 9), not item["cached"], item["label"].lower()))
    return items


def pymss_paths() -> tuple[Path, Path]:
    root = BASE_DIR / ".venv-pymss"
    python_env = os.environ.get("MUSICX_PYMSS_PYTHON")
    if python_env:
        python = Path(python_env)
    else:
        python = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if not python.exists():
            runtime = models_registry.runtime_for("pymss")
            if runtime:
                python = Path(runtime["path"])
    models_env = os.environ.get("MUSICX_PYMSS_MODELS")
    managed_root = models_registry.get_model_root()
    if models_env:
        models = Path(models_env)
    elif managed_root:
        models = Path(managed_root) / "pymss"
    else:
        models = DATA_DIR / "pymss_models"
    return python, models


def _local_model_names(models_dir: Path) -> list[str]:
    names: list[str] = []
    if not models_dir.is_dir():
        return names
    try:
        for path in models_dir.rglob("*"):
            if path.is_file():
                names.append(path.name.lower())
    except OSError:
        pass
    return names


def pymss_catalog(force: bool = False) -> list[dict]:
    """读取 pymss 官方目录；未安装时退回内置常用模型列表。

    目录走 ``pymss list --json``（起一次子进程要几秒），结果落盘缓存：
    1 小时内直接用；过期先返旧值后台刷新；``force=True``（手动刷新）同步重跑。
    """
    data = status_cache.cached_status(
        CATALOG_PYMSS_KEY,
        force,
        lambda: {"items": _build_pymss_catalog()},
        ttl=MODEL_CATALOG_TTL,
    )
    return data.get("items", [])


def _build_pymss_catalog() -> list[dict]:
    python, models_dir = pymss_paths()
    entries: list[dict] = []
    if python.exists():
        cli = _venv_script(python, "pymss")
        args = (
            [str(cli), "list", "--json"]
            if cli is not None
            else [str(python), "-m", "pymss.cli", "list", "--json"]
        )
        data = _run_json_command(args, timeout=180)
        if isinstance(data, list):
            for row in data:
                if not isinstance(row, dict):
                    continue
                name = str(row.get("name") or "")
                if not name:
                    continue
                relpath = str(row.get("relpath") or "")
                cached = bool(relpath) and (models_dir / relpath).exists()
                entries.append({
                    "id": name,
                    "label": name,
                    "arch": str(row.get("model_type") or row.get("architecture") or ""),
                    "group": (
                        str(row.get("secondary_category_cn") or "")
                        or str(row.get("primary_category_cn") or "")
                        or "全部"
                    ),
                    "stems": [str(row.get("target_stem"))] if row.get("target_stem") else [],
                    "target_stems": [str(row.get("target_stem"))] if row.get("target_stem") else [],
                    "size": int(row.get("size_bytes") or 0),
                    "supported": bool(row.get("supported", True)),
                    "download_files": [relpath] if relpath else [],
                    "cached": cached,
                })

    if not entries:
        names = _local_model_names(models_dir)
        for spec in PYMSS_MODELS:
            needle = spec["id"].lower()
            entries.append({
                "id": spec["id"],
                "label": spec["label"],
                "arch": "",
                "group": spec.get("group", "人声 / 伴奏"),
                "stems": [],
                "size": 0,
                "supported": True,
                "download_files": [],
                "cached": any(needle in name for name in names),
            })

    return entries


def _refresh_pymss_cached_flags(models_dir: Path) -> dict[str, dict]:
    """本地模型文件变了：只重算已缓存目录条目的 cached 标记（不重跑 pymss list）。"""
    data = status_cache.peek(CATALOG_PYMSS_KEY)
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return {}
    for item in items:
        files = item.get("download_files") or []
        relpath = str(files[0]) if files else ""
        if relpath:
            item["cached"] = (models_dir / relpath).exists()
    status_cache.update(CATALOG_PYMSS_KEY, lambda entry: entry.update({"items": items}))
    return {str(item.get("id")): item for item in items if item.get("id")}


def invalidate_model_catalog(engine: str) -> None:
    if engine == "uvr":
        # UVR6 自己的模型库变了：目录和状态缓存一起作废，下次重新探测
        status_cache.invalidate([CATALOG_UVR_KEY, "uvr"])
    elif engine == "pymss":
        python, models_dir = pymss_paths()
        catalog = _refresh_pymss_cached_flags(models_dir)
        # 只是本地多/少了模型文件：重算 models 的 cached 标记即可，
        # 不重跑 torch 探测（否则每次下完模型页面又卡 5 秒）
        fresh_models = pymss_model_info(models_dir, catalog or None)
        status_cache.update("pymss", lambda status: status.update({"models": fresh_models}))


def pymss_model_info(models_dir: Path, catalog: dict | None = None) -> list[dict]:
    """把内置常用模型与官方目录合并，返回是否已下载。"""
    by_norm = {
        _norm_model(str(key)): value for key, value in (catalog or {}).items()
    }
    names: list[str] | None = None
    items = []
    for spec in PYMSS_MODELS:
        entry = (catalog or {}).get(spec["id"]) or by_norm.get(_norm_model(spec["id"])) or {}
        if entry:
            cached = bool(entry.get("cached"))
        else:
            if names is None:
                names = _local_model_names(models_dir)
            needle = spec["id"].lower()
            cached = any(needle in name for name in names)
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "group": spec.get("group", "人声 / 伴奏"),
            "stems": int(spec.get("stems") or 2),
            "cached": cached,
            "reused_from": "",
            "size": int(entry.get("size") or 0),
            "supported": bool(entry.get("supported", True)),
        })
    return items


def check_pymss(force: bool = False) -> dict:
    """检测 PyMSS 运行环境；结果走 status_cache。"""
    return status_cache.cached_status("pymss", force, _probe_pymss)


def _probe_pymss() -> dict:
    python, models = pymss_paths()
    status = {
        "available": False,
        "python": str(python),
        "version": "",
        "device": "CPU",
        "cuda": False,
        "gpu": "",
        "error": "",
        "model_dir": str(models),
        "models": pymss_model_info(models),
    }
    if not python.exists():
        status["error"] = (
            "PyMSS 为可选引擎，未找到 .venv-pymss；"
            "安装后可启用 300+ 主流模型（不影响 Demucs / UVR）"
        )
    else:
        code = (
            "import json, importlib.metadata as m\n"
            "info = {'version': m.version('pymss'), 'cuda': False, 'gpu': ''}\n"
            "try:\n"
            "    import torch\n"
            "    info['cuda'] = bool(torch.cuda.is_available())\n"
            "    if info['cuda']:\n"
            "        info['gpu'] = torch.cuda.get_device_name(0)\n"
            "except Exception:\n"
            "    pass\n"
            "print(json.dumps(info))"
        )
        try:
            result = subprocess.run(
                [str(python), "-c", code],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )
            if result.returncode == 0 and result.stdout.strip():
                lines = result.stdout.strip().splitlines()
                try:
                    info = json.loads(lines[-1])
                except json.JSONDecodeError:
                    info = {"version": lines[-1]}
                status["available"] = True
                status["version"] = str(info.get("version") or "")
                status["cuda"] = bool(info.get("cuda"))
                status["device"] = "CUDA" if status["cuda"] else "CPU"
                status["gpu"] = str(info.get("gpu") or "")
            else:
                tail = result.stderr.strip().splitlines()
                status["error"] = "PyMSS 未安装：" + (
                    tail[-1] if tail else "导入失败"
                )
        except Exception as exc:  # noqa: BLE001
            status["error"] = f"PyMSS 运行环境检测失败：{exc}"
    return status


_UVR6_STAGE = (
    ("loading model", 0.12, "正在加载模型"),
    ("running inference", 0.42, "正在推理"),
    ("saving", 0.78, "正在写入音轨"),
    ("process complete", 0.95, "正在收尾"),
)


def _engine_run(
    task_id: str,
    *,
    model: str,
    source_path: str,
    output_root: Path,
    device: str,
    family: str = "uvr",
    what: str = "UVR",
) -> list[Path]:
    """按能力挑引擎、拿执行计划、跑完收集音轨。

    这里不认识 UVR6 / audio-separator / MSST：只问引擎层"谁现在能用"，
    由 provider 给出命令行、环境变量和产物收集方式。用户装的是哪个版本、
    有没有命令行，都在 resolve() 里消化掉了。
    """
    fam = engine_registry.family_status(family)
    provider = engine_registry.provider(str(fam.get("active") or ""))
    if provider is None:
        _provider, _status, reason = engine_registry.resolve(
            engine_base.CAP_SEPARATE, family=family
        )
        raise RuntimeError(reason or "没有可用的分离引擎")

    name = provider.resolve(model)
    if not getattr(provider, "auto_download", False) and not uvr_model_installed(name):
        raise RuntimeError(
            f"{provider.name} 里还没有模型「{name}」：请先在它的模型管理里装上，"
            "装完回到这里重试（模型库是共用的）"
        )

    source = Path(source_path)
    if not source.is_absolute():
        source = source.resolve()
    output_root.mkdir(parents=True, exist_ok=True)
    plan = provider.plan(
        model=name,
        source=source,
        output_dir=output_root,
        device=device,
    )

    _set_task(
        task_id,
        status="running",
        message=f"{provider.name} · {plan.model_display or name}（{'GPU' if device == 'cuda' else 'CPU'}）…",
        progress=0.02,
    )
    _append_task_log(task_id, f"引擎：{provider.name}（{provider.id}）")
    _append_task_log(task_id, "命令：" + " ".join(plan.argv))

    process = subprocess.Popen(
        plan.argv,
        env=plan.env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        cwd=str(output_root.parent),
    )
    _set_task(task_id, process=process)
    assert process.stdout is not None
    text_parts: list[str] = []
    for line in _iter_process_lines(process.stdout):
        if _task_cancelled(task_id):
            _terminate_process(process)
            break
        text_parts.append(line)
        if plan.interpret is not None:
            step = plan.interpret(line)
            if step is not None:
                progress, label = step
                _set_task(
                    task_id,
                    progress=round(min(0.96, max(0.02, progress)), 3),
                    message=f"{what} · {label}",
                )
        if not _is_progress_noise(line):
            _append_task_log(task_id, line)

    process.wait()
    if _task_cancelled(task_id):
        raise TaskCancelled()
    files = plan.collect(output_root, chr(10).join(text_parts))
    if not files:
        with TASK_LOCK:
            task = TASKS.get(task_id) or {}
        tail = str(task.get("log", "")).strip().splitlines()
        reason = tail[-1] if tail else f"{provider.name} 没有输出音轨"
        raise RuntimeError(reason)
    if process.returncode != 0:
        _append_task_log(
            task_id,
            f"{provider.name} 退出码 {process.returncode}，但已写出 {len(files)} 个文件",
        )
    return files


def _uvr6_run(task_id: str, **kwargs) -> list[Path]:
    """兼容旧调用：UVR 家族的统一入口。"""
    return _engine_run(task_id, family="uvr", **kwargs)


def _uvr_worker(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    model: str,
    mode: str,
    place: bool,
    device: str = "cpu",
) -> None:
    output_root: Path | None = None
    try:
        output_root = EXPORT_DIR / "separate" / task_id
        output_root.mkdir(parents=True, exist_ok=True)
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
            return
        files = _uvr6_run(
            task_id,
            model=model,
            source_path=asset["path"],
            output_root=output_root,
            device=device,
            what="UVR",
        )
        found: list[tuple[str, str, Path]] = []
        used: set[str] = set()
        for path in files:
            stem, label = uvr_stem_for(path)
            if stem in used:
                stem = f"{stem}_{len(found) + 1}"
            used.add(stem)
            found.append((stem, label, path))

        _finish_separation(task_id, clip, asset, found, mode, place, "uvr", model)
    except TaskCancelled:
        _finish_cancelled(task_id, output_root)
    except Exception as exc:  # noqa: BLE001
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
        else:
            _set_task(task_id, status="error", message=str(exc)[:400])
    finally:
        _set_task(task_id, process=None)
        SEPARATE_LOCK.release()


def pymss_infer_args(
    python: Path,
    models_dir: Path,
    model: str,
    source_path: Path | str,
    output_root: Path,
    device: str = "cpu",
) -> list[str]:
    """组装 ``pymss infer`` 命令行。

    ``--model-dir`` 是 infer 子命令自己的参数：必须写在 ``infer`` 后面。
    放到最前面会被 pymss 顶层 argparse 当成子命令名，报
    ``invalid choice: '<models_dir>'``——分离和下载都会静默失败，所以单独抽出来锁住顺序。
    """
    cli = _venv_script(python, "pymss")
    prefix = [str(cli)] if cli is not None else [str(python), "-m", "pymss.cli"]
    return prefix + [
        "infer",
        "--model-dir",
        str(models_dir),
        model,
        "-i",
        str(source_path),
        "-o",
        str(output_root),
        "--save-as-folder",
        "--device",
        "cuda" if device == "cuda" else "cpu",
        "--format",
        "wav",
    ]


def pymss_download_args(python: Path, models_dir: Path, model: str) -> list[str]:
    """组装 ``pymss download`` 命令行；同样要求 ``--model-dir`` 跟在子命令后面。"""
    cli = _venv_script(python, "pymss")
    prefix = [str(cli)] if cli is not None else [str(python), "-m", "pymss.cli"]
    return prefix + ["download", "--model-dir", str(models_dir), model]


def pymss_model_cached(models_dir: Path, model: str, force: bool = False) -> bool:
    """判断 PyMSS 模型文件是否已经落在本地模型目录里。

    优先用官方目录的 relpath 做精确判断（下载后的落点就是 ``models_dir / relpath``），
    查不到条目再退回按文件名模糊匹配，兼容用户手动放进去的权重。
    """
    wanted = str(model or "").strip()
    if not wanted:
        return False
    try:
        for item in pymss_catalog(force=force):
            if item.get("id") != wanted and _norm_model(str(item.get("id") or "")) != _norm_model(wanted):
                continue
            files = item.get("download_files") or []
            relpath = str(files[0]) if files else ""
            if relpath:
                return (Path(models_dir) / relpath).exists()
            break
    except Exception:  # noqa: BLE001
        pass
    stems = [
        name for name in _local_model_names(models_dir)
        if name.endswith(".pth") or name.endswith(".ckpt") or name.endswith(".onnx")
    ]
    needle = Path(wanted).name.lower()
    return any(needle == name or needle in name for name in stems)


def _pymss_download(task_id: str, python: Path, models_dir: Path, model: str) -> int:
    """在分离任务里先跑一遍 ``pymss download``，把下载进度明确报给前端。

    PyMSS 的 ``infer`` 自己也会在缺模型时偷偷下载，但那段时间日志里只有加载信息，
    用户会以为"没下载就开始跑了"。单独跑一次下载，进度和阶段都清楚。
    """
    args = pymss_download_args(python, models_dir, model)
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    env["PYMSS_MODEL_DIR"] = str(models_dir)
    _append_task_log(task_id, "下载命令：" + " ".join(args))
    process = subprocess.Popen(
        args,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    _set_task(task_id, process=process)
    assert process.stdout is not None
    for line in _iter_process_lines(process.stdout):
        if _task_cancelled(task_id):
            _terminate_process(process)
            break
        match = re.search(r"(\d{1,3})%", line)
        if match:
            pct = min(99, int(match.group(1)))
            _set_task(
                task_id,
                status="running",
                progress=round(0.02 + pct / 100.0 * 0.22, 3),
                message=f"正在下载模型 · {pct}%",
            )
            continue
        if not _is_progress_noise(line):
            _append_task_log(task_id, line)
    process.wait()
    _set_task(task_id, process=None)
    return process.returncode


def _pymss_run(
    task_id: str,
    model: str,
    source_path: Path | str,
    output_root: Path,
    device: str = "cpu",
) -> list[Path]:
    """跑一次 PyMSS 推理（缺模型时先下载），返回生成的所有 wav。

    分离与人声拆分共用；取消时抛 TaskCancelled，由调用方收尾。
    """
    python, models_dir = pymss_paths()
    output_root.mkdir(parents=True, exist_ok=True)
    models_dir.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    env["PYMSS_MODEL_DIR"] = str(models_dir)
    if device != "cuda":
        env["CUDA_VISIBLE_DEVICES"] = "-1"

    cached = pymss_model_cached(models_dir, model)
    if not cached:
        # 明确先下载，再推理；下载失败就直接报错，不把 infer 拉起来空跑
        _set_task(
            task_id,
            status="running",
            message="模型未下载，正在下载…",
            progress=0.02,
        )
        _append_task_log(task_id, f"模型「{model}」不在本地，先下载到 {models_dir}")
        code = _pymss_download(task_id, python, models_dir, model)
        if _task_cancelled(task_id):
            raise TaskCancelled()
        if code != 0:
            with TASK_LOCK:
                task = TASKS.get(task_id) or {}
            tail = str(task.get("log", "")).strip().splitlines()
            raise RuntimeError(
                "PyMSS 模型下载失败：" + (tail[-1] if tail else f"退出码 {code}")
            )
        if not pymss_model_cached(models_dir, model, force=True):
            raise RuntimeError(
                f"模型下载后仍没在 {models_dir} 里找到「{model}」的文件，"
                "可能是下载中断，请重试或在工具页手动下载"
            )
        _append_task_log(task_id, f"模型已下载完成：{model}")

    args = pymss_infer_args(
        python,
        models_dir,
        model,
        source_path,
        output_root,
        "cuda" if device == "cuda" else "cpu",
    )
    if _task_cancelled(task_id):
        raise TaskCancelled()
    base_progress = 0.30 if not cached else 0.05
    _set_task(
        task_id,
        status="running",
        message=(
            "正在加载 PyMSS 模型（"
            + ("GPU" if device == "cuda" else "CPU")
            + "）…"
        ),
        progress=base_progress,
    )

    process = subprocess.Popen(
        args,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    _set_task(task_id, process=process)
    assert process.stdout is not None
    for line in _iter_process_lines(process.stdout):
        if _task_cancelled(task_id):
            _terminate_process(process)
            break
        low = line.lower()
        match = re.search(r"(\d{1,3})%", line)
        if match:
            pct = min(99, int(match.group(1)))
            _set_task(
                task_id,
                progress=round(base_progress + pct / 100.0 * (0.97 - base_progress), 3),
                message=f"正在分离音轨 · {pct}%",
            )
        elif "load" in low and "model" in low and not _is_progress_noise(line):
            _set_task(task_id, message="正在加载模型…")
        elif "separat" in low and not _is_progress_noise(line):
            _set_task(task_id, message="正在分离音轨…")
        if not _is_progress_noise(line):
            _append_task_log(task_id, line)

    process.wait()
    if _task_cancelled(task_id):
        raise TaskCancelled()
    if process.returncode != 0:
        with TASK_LOCK:
            task = TASKS.get(task_id) or {}
        tail = str(task.get("log", "")).strip().splitlines()
        raise RuntimeError(tail[-1] if tail else "PyMSS 执行失败")

    files = sorted(output_root.rglob("*.wav"))
    if not files:
        raise RuntimeError("PyMSS 没有生成音轨")
    return files


def _pymss_worker(
    task_id: str,
    clip: sqlite3.Row,
    asset: sqlite3.Row,
    model: str,
    mode: str,
    place: bool,
    device: str = "cpu",
) -> None:
    output_root: Path | None = None
    try:
        output_root = EXPORT_DIR / "separate" / task_id
        files = _pymss_run(task_id, model, asset["path"], output_root, device)

        found: list[tuple[str, str, Path]] = []
        used: set[str] = set()
        for path in files:
            stem, label = uvr_stem_for(path)
            if stem in used:
                stem = f"{stem}_{len(found) + 1}"
            used.add(stem)
            found.append((stem, label, path))

        _finish_separation(task_id, clip, asset, found, mode, place, "pymss", model)
    except TaskCancelled:
        _finish_cancelled(task_id, output_root)
    except Exception as exc:  # noqa: BLE001
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
        else:
            _set_task(task_id, status="error", message=str(exc)[:400])
    finally:
        _set_task(task_id, process=None)
        SEPARATE_LOCK.release()


def _vocal_split_find_files(output_root: Path) -> tuple[Path | None, Path | None]:
    """从 karaoke 模型输出里找出主唱与和声文件。

    UVR6 输出形如 1_歌名_(Vocals).wav / (Instrumental).wav；
    PyMSS 的部分模型会直接输出 vocals.wav / instrumental.wav 或 lead/backing。
    """
    lead = None
    lead_vocal = None
    backing = None
    backing_inst = None
    files = sorted(output_root.rglob("*.wav"))
    for path in files:
        name = path.name.lower()
        if "(backing" in name or "(bve" in name:
            backing = backing or path
        elif "(instrumental)" in name or "(accompaniment)" in name:
            backing_inst = backing_inst or path
        elif "(lead" in name:
            lead = lead or path
        elif "(vocals)" in name or "(vocal)" in name:
            lead_vocal = lead_vocal or path
    if lead is None and lead_vocal is None and backing is None and backing_inst is None:
        # 没有括号标签时按完整单词判断（vocals.wav / instrumental.wav / lead.wav …）
        for path in files:
            tokens = [part for part in re.split(r"[^a-z0-9]+", path.stem.lower()) if part]
            if "backing" in tokens or "harmony" in tokens or "bve" in tokens:
                backing = backing or path
            elif "instrumental" in tokens or "accompaniment" in tokens:
                backing_inst = backing_inst or path
            elif "lead" in tokens:
                lead = lead or path
            elif "vocals" in tokens or "vocal" in tokens or "voice" in tokens:
                lead_vocal = lead_vocal or path
    return (lead or lead_vocal), (backing or backing_inst)


def _vocal_split_model_looks_right(model_id: str, label: str = "", group: str = "") -> bool:
    own = f"{model_id or ''} {label or ''}"
    group_text = str(group or "")
    if _VOCAL_SPLIT_EXCLUDE_RE.search(own) or _VOCAL_SPLIT_EXCLUDE_RE.search(group_text):
        return False
    if _VOCAL_SPLIT_MODEL_RE.search(own):
        return True
    return bool(re.search(r"卡拉|和声|伴唱|主唱", group_text))


def vocal_split_model_allowed(model: str, engine: str = "uvr") -> bool:
    """人声拆分允许的模型：内置的 3 个，加上引擎目录里登记为主唱/和声/卡拉OK 的模型。"""
    wanted = str(model or "").strip()
    if not wanted:
        return False
    if engine == "pymss":
        for item in pymss_catalog():
            if item.get("id") != wanted:
                continue
            return _vocal_split_model_looks_right(
                str(item.get("id") or ""),
                str(item.get("label") or ""),
                str(item.get("group") or ""),
            )
        return False
    if any(spec["id"] == wanted for spec in VOCAL_SPLIT_MODELS):
        return True
    for item in uvr_catalog():
        if wanted not in {item.get("id"), item.get("alias")}:
            continue
        return _vocal_split_model_looks_right(
            str(item.get("id") or ""),
            str(item.get("label") or ""),
            str(item.get("group") or ""),
        )
    # 也接受直接给出的文件名/显示名（例如已装模型的 uvr6 名称）
    return bool(
        _VOCAL_SPLIT_MODEL_RE.search(wanted)
        and not _VOCAL_SPLIT_EXCLUDE_RE.search(wanted)
    )


def _vocal_split_worker(
    task_id: str,
    clip_id: str,
    remix_id: str | None,
    vocals_asset: sqlite3.Row,
    model: str,
    device: str = "cpu",
    engine: str = "uvr",
) -> None:
    """第二段分离：把人声 stem 拆成主唱 / 和声，并写回或新建再平衡。"""
    output_root: Path | None = None
    try:
        output_root = EXPORT_DIR / "vocal_split" / task_id
        output_root.mkdir(parents=True, exist_ok=True)
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
            return
        if engine == "pymss":
            _pymss_run(task_id, model, vocals_asset["path"], output_root, device)
        else:
            _uvr6_run(
                task_id,
                model=model,
                source_path=vocals_asset["path"],
                output_root=output_root,
                device=device,
                what="主唱 / 和声",
            )
        lead_path, backing_path = _vocal_split_find_files(output_root)
        if lead_path is None or backing_path is None:
            raise RuntimeError("模型没有同时输出主唱与和声")

        if _task_cancelled(task_id):
            raise TaskCancelled()
        source_stem = safe_file_stem(vocals_asset["filename"])
        lead_asset = add_asset(
            lead_path,
            f"{source_stem}_主唱.wav",
            vocals_asset["project_id"],
            stem_role="lead",
            origin="vocal-split",
        )
        if _task_cancelled(task_id):
            raise TaskCancelled()
        backing_asset = add_asset(
            backing_path,
            f"{source_stem}_和声.wav",
            vocals_asset["project_id"],
            stem_role="backing",
            origin="vocal-split",
        )

        _set_task(task_id, progress=0.97, message="正在更新再平衡…")
        clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段已不存在")

        # 分轨到轨道的人声片段：直接为它新建一个主唱 / 和声再平衡
        if remix_id is None:
            found = [
                ("lead", "主唱", lead_path),
                ("backing", "和声", backing_path),
            ]
            created = create_remix(
                clip,
                vocals_asset,
                found,
                [lead_asset, backing_asset],
                "vocal-split",
                model,
            )
            save_separation(
                vocals_asset["project_id"],
                vocals_asset["id"],
                "vocal-split",
                model,
                [
                    {
                        "stem": "lead",
                        "label": "主唱",
                        "asset_id": lead_asset["id"],
                        "name": lead_asset["name"],
                    },
                    {
                        "stem": "backing",
                        "label": "和声",
                        "asset_id": backing_asset["id"],
                        "name": backing_asset["name"],
                    },
                ],
            )
            _set_task(
                task_id,
                status="done",
                progress=1.0,
                message="主唱 / 和声拆分完成",
                result={
                    "assets": [lead_asset, backing_asset],
                    "placed": 0,
                    "mode": "remix",
                    "remix": created["remix"],
                    "mix_asset": created["asset"],
                },
            )
            return

        remix = query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
        if remix is None:
            raise RuntimeError("再平衡记录已不存在")

        stems = json.loads(remix["stems"])
        gains = json.loads(remix["gains"])
        vocals_stem = ""
        new_stems = []
        for stem in stems:
            if (
                stem.get("stem") == "vocals"
                or "人声" in str(stem.get("label") or "")
            ):
                if not vocals_stem:
                    vocals_stem = stem.get("stem") or "vocals"
                    new_stems.append({
                        "stem": "lead",
                        "label": "主唱",
                        "asset_id": lead_asset["id"],
                        "name": lead_asset["name"],
                    })
                    new_stems.append({
                        "stem": "backing",
                        "label": "和声",
                        "asset_id": backing_asset["id"],
                        "name": backing_asset["name"],
                    })
                    continue
            new_stems.append(stem)
        if not vocals_stem:
            raise RuntimeError("当前再平衡里找不到人声分轨")

        gains.pop(vocals_stem, None)
        gains["lead"] = 1.0
        gains["backing"] = 1.0

        output_id = uuid.uuid4().hex
        output = ASSET_DIR / f"{output_id}.wav"
        mix_args = remix_args(new_stems, gains, output)
        result = subprocess.run(mix_args, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if result.returncode != 0:
            output.unlink(missing_ok=True)
            tail = result.stderr.strip().splitlines()
            raise RuntimeError("主唱/和声再平衡失败：" + (tail[-1] if tail else "未知错误"))

        old_mix_id = clip["asset_id"]
        mix_asset = add_asset(
            output,
            f"{safe_file_stem(clip['name'])}_再平衡.wav",
            vocals_asset["project_id"],
            asset_id=output_id,
            stem_role="mix",
            origin="vocal-split",
        )
        execute(
            "UPDATE remixes SET stems = ?, gains = ?, mix_asset_id = ? WHERE id = ?",
            (
                json.dumps(new_stems, ensure_ascii=False),
                json.dumps(gains),
                mix_asset["id"],
                remix_id,
            ),
        )
        execute("UPDATE clips SET asset_id = ? WHERE id = ?", (mix_asset["id"], clip_id))
        delete_asset_if_unused(old_mix_id)

        row = query_one("SELECT * FROM remixes WHERE id = ?", (remix_id,))
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message="主唱 / 和声拆分完成",
            result={
                "remix": serialize_remix(row),
                "mix_asset": mix_asset,
                "lead": lead_asset,
                "backing": backing_asset,
            },
        )
    except TaskCancelled:
        _finish_cancelled(task_id, output_root)
    except Exception as exc:  # noqa: BLE001
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
        else:
            _set_task(task_id, status="error", message=str(exc)[:400])
    finally:
        _set_task(task_id, process=None)
        SEPARATE_LOCK.release()


def _cached_separation_result(
    clip: sqlite3.Row,
    source_asset: sqlite3.Row,
    stems: list[dict],
    mode: str,
    place: bool,
    engine: str,
    model: str,
) -> dict:
    """用缓存分轨直接重建再平衡或轨道，不再跑模型。"""
    found: list[tuple[str, str, Path]] = []
    new_assets: list[dict] = []
    for item in stems:
        asset_row = query_one(
            "SELECT * FROM assets WHERE id = ?", (str(item.get("asset_id") or ""),)
        )
        if asset_row is None:
            raise RuntimeError("缓存分轨素材缺失")
        found.append((str(item["stem"]), str(item["label"]), Path(asset_row["path"])))
        new_assets.append(serialize_asset(asset_row))

    if mode == "remix":
        existing = query_one("SELECT * FROM remixes WHERE clip_id = ?", (clip["id"],))
        valid = (
            existing is not None
            and (existing["source_asset_id"] or "") == source_asset["id"]
            and (existing["engine"] if "engine" in existing.keys() else "") == engine
            and (existing["model"] if "model" in existing.keys() else "") == model
        )
        if valid:
            mix_asset = query_one("SELECT * FROM assets WHERE id = ?", (existing["mix_asset_id"],))
            if mix_asset is not None:
                if clip["asset_id"] != existing["mix_asset_id"]:
                    execute(
                        "UPDATE clips SET asset_id = ? WHERE id = ?",
                        (existing["mix_asset_id"], clip["id"]),
                    )
                return {
                    "assets": new_assets,
                    "placed": 0,
                    "mode": "remix",
                    "remix": serialize_remix(existing),
                    "mix_asset": serialize_asset(mix_asset),
                    "cached": True,
                }
        created = create_remix(clip, source_asset, found, new_assets, engine, model)
        return {
            "assets": new_assets,
            "placed": 0,
            "mode": "remix",
            "remix": created["remix"],
            "mix_asset": created["asset"],
            "cached": True,
        }

    placed = _place_stem_tracks(clip, source_asset, found, new_assets, place)
    return {"assets": new_assets, "placed": placed, "mode": "tracks", "cached": True}
