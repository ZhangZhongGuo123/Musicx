"""分轨与分离引擎：Demucs / UVR 检测、后台 worker、再平衡混音。

EXPORT_DIR、ffmpeg 与数据库路径由 configure() 注入；素材登记复用 media，
任务状态复用 tasks，模块不依赖 Flask。
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import typing
import uuid
from datetime import datetime
from pathlib import Path

import db
import media
import models_registry
import tasks
from tasks import (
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
from media import (
    add_asset,
    delete_asset_if_unused,
    safe_file_stem,
    serialize_asset,
)

BASE_DIR = Path(__file__).resolve().parent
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
        python = root / "python311-embed" / "python.exe"
        # 没有随项目提供的运行时，优先复用自动搜索到的 Demucs 环境，
        # 再退回当前解释器（适用于 pip install demucs）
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
    if models_env:
        models = Path(models_env)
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
    """检测 Demucs 运行环境，结果缓存两分钟。"""
    now = time.time()
    cached = DEMUCS_CACHE["status"]
    if not force and cached is not None and now - float(DEMUCS_CACHE["checked_at"]) < 120:
        return cached  # type: ignore[return-value]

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

    DEMUCS_CACHE["checked_at"] = now
    DEMUCS_CACHE["status"] = status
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
    """把分轨放到空轨道，返回放置数量。"""
    if not place:
        return 0
    placed = 0
    empty_tracks = query_all(
        "SELECT * FROM tracks t WHERE t.project_id = ? AND NOT EXISTS ("
        "SELECT 1 FROM clips c WHERE c.track_id = t.id) ORDER BY t.position",
        (asset["project_id"],),
    )
    missing = len(new_assets) - len(empty_tracks)
    if missing > 0:
        existing = query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position",
            (asset["project_id"],),
        )
        next_position = (max(int(item["position"]) for item in existing) + 1) if existing else 0
        for _offset in range(missing):
            execute(
                "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo) "
                "VALUES(?, ?, ?, ?, ?, 0, 0)",
                (
                    uuid.uuid4().hex,
                    asset["project_id"],
                    f"轨道 {next_position + 1}",
                    next_position,
                    1.0,
                ),
            )
            next_position += 1
        empty_tracks = query_all(
            "SELECT * FROM tracks t WHERE t.project_id = ? AND NOT EXISTS ("
            "SELECT 1 FROM clips c WHERE c.track_id = t.id) ORDER BY t.position",
            (asset["project_id"],),
        )

    for index, (row, track) in enumerate(zip(new_assets, empty_tracks)):
        label = found[index][1]
        # 分离出的分轨挂到原轨道下面，时间线里显示为一级缩进的子轨
        parent_id = clip["track_id"] if track["id"] != clip["track_id"] else ""
        execute(
            "UPDATE tracks SET name = ?, parent_id = ? WHERE id = ?",
            (label, parent_id, track["id"]),
        )
        execute(
            "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
            "gain, fade_in, fade_out) VALUES(?, ?, ?, ?, ?, 0, ?, 1, 0, 0)",
            (
                uuid.uuid4().hex,
                track["id"],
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
# UVR（audio-separator，可选运行环境 .venv-uvr）
# ---------------------------------------------------------------------------

UVR_MODELS = [
    {
        "id": "Kim_Vocal_2.onnx",
        "label": "Kim Vocal 2 · 人声/伴奏（常用）",
        "desc": "常用人声/伴奏模型，速度快、人声干净，适合大多数流行歌。",
    },
    {
        "id": "UVR-MDX-NET-Inst_HQ_3.onnx",
        "label": "MDX Inst HQ3 · 人声/伴奏",
        "desc": "MDX 高质量伴奏分离，伴奏保留更完整，速度中等。",
    },
    {
        "id": "UVR-MDX-NET-Voc_FT.onnx",
        "label": "MDX Voc FT · 人声/伴奏",
        "desc": "MDX 微调人声模型，人声突出，适合提取干声。",
    },
    {
        "id": "UVR-MDX-NET-Inst_HQ_4.onnx",
        "label": "MDX Inst HQ4 · 人声/伴奏",
        "desc": "Inst HQ3 的升级版，伴奏细节更好，资源占用略高。",
    },
    {
        "id": "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
        "label": "BS-RoFormer · 人声/伴奏（高精度）",
        "desc": "BS-RoFormer 高精度模型，分离质量好；建议使用 GPU，CPU 很慢。",
    },
    {
        "id": "model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt",
        "label": "Mel-Band RoFormer · 人声/伴奏",
        "desc": "Mel-Band RoFormer，细节好，速度比 BS-RoFormer 略快。",
    },
    {
        "id": "denoise_mel_band_roformer_aufr33_sdr_27.9959.ckpt",
        "label": "AI 降噪 · 干声/噪声",
        "desc": "AI 降噪模型：输出干声与噪声，用于去除底噪。",
    },
    {
        "id": "dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt",
        "label": "AI 去混响 · 干声/混响",
        "desc": "AI 去混响模型：输出干声与混响，用于减少房间回声。",
    },
]

# 二级“人声再分”：把人声 stem 拆成主唱 / 和声。
# karaoke 模型的 Vocals 输出 = 主唱，Instrumental 输出 = 其余（输入是人声时即和声）。
VOCAL_SPLIT_MODELS = [
    {
        "id": "UVR_MDXNET_KARA_2.onnx",
        "label": "MDX Karaoke 2 · 主唱/和声（CPU 可跑）",
        "desc": "MDX 卡拉 OK 模型，CPU 也能跑；主唱与和声分离够用。",
        "engine": "mdx",
    },
    {
        "id": "mel_band_roformer_karaoke_gabox.ckpt",
        "label": "Gabox Roformer · 主唱/和声（质量最好）",
        "desc": "RoFormer 卡拉 OK 模型，质量最好；建议使用 GPU，CPU 很慢。",
        "engine": "roformer",
    },
    {
        "id": "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt",
        "label": "Viperx Roformer · 主唱/和声（质量高）",
        "desc": "Roformer 卡拉 OK 模型，质量高，速度介于前两者之间。",
        "engine": "roformer",
    },
]

UVR_STEM_RULES = (
    ("vocals", "人声", ("vocal", "voice", "speech")),
    ("instrumental", "伴奏", ("instrumental", "instrument", "accompaniment", "karaoke")),
    ("noreverb", "干声", ("noreverb",)),
    ("reverb", "混响", ("reverb",)),
    ("dry", "干声", ("dry",)),
    ("drums", "鼓", ("drum",)),
    ("bass", "贝斯", ("bass",)),
    ("piano", "钢琴", ("piano",)),
    ("guitar", "吉他", ("guitar",)),
    ("other", "其他", ("other",)),
)

UVR_CACHE: dict[str, object] = {"checked_at": 0.0, "status": None}
DEMUCS_CACHE: dict[str, object] = {"checked_at": 0.0, "status": None}


def uvr_paths() -> tuple[Path, Path, Path]:
    root = BASE_DIR / ".venv-uvr"
    python_env = os.environ.get("MUSICX_UVR_PYTHON")
    if python_env:
        python = Path(python_env)
    else:
        python = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        # 项目环境不存在时，复用自动搜索到的 audio-separator 环境
        if not python.exists():
            runtime = models_registry.runtime_for("uvr")
            if runtime:
                python = Path(runtime["path"])
    models_env = os.environ.get("MUSICX_UVR_MODELS")
    if models_env:
        models = Path(models_env)
    else:
        discovered = models_registry.best_home("uvr")
        models = Path(discovered) if discovered else DATA_DIR / "uvr_models"
    return python, models, BASE_DIR / "uvr_runner.py"


def uvr_model_info(models_dir: Path) -> list[dict]:
    ensure_model_index()
    items = []
    for spec in UVR_MODELS:
        local = (models_dir / spec["id"]).exists()
        reuse = None if local else models_registry.uvr_dir(spec["id"])
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "cached": local or bool(reuse),
            "reused_from": reuse or "",
        })
    return items


def uvr_vocal_split_model_info(models_dir: Path) -> list[dict]:
    ensure_model_index()
    items = []
    for spec in VOCAL_SPLIT_MODELS:
        local = (models_dir / spec["id"]).exists()
        reuse = None if local else models_registry.uvr_dir(spec["id"])
        items.append({
            "id": spec["id"],
            "label": spec["label"],
            "desc": spec.get("desc", ""),
            "engine": spec["engine"],
            "cached": local or bool(reuse),
            "reused_from": reuse or "",
        })
    return items



def check_uvr(force: bool = False) -> dict:
    """检测 audio-separator 运行环境，结果缓存两分钟。"""
    now = time.time()
    cached = UVR_CACHE["status"]
    if not force and cached is not None and now - float(UVR_CACHE["checked_at"]) < 120:
        return cached  # type: ignore[return-value]

    python, models, runner = uvr_paths()
    status = {
        "available": False,
        "python": str(python),
        "version": "",
        "device": "CPU",
        "cuda": False,
        "error": "",
        "models": uvr_model_info(models),
        "vocal_split_models": uvr_vocal_split_model_info(models),
        "onnx_providers": [],
        "onnx_cuda": False,
    }
    if not python.exists() or not runner.exists():
        status["error"] = (
            "UVR 为可选引擎，未找到 .venv-uvr；"
            "安装 audio-separator 后可启用（不影响 Demucs）"
        )
    else:
        code = (
            "import json, importlib.metadata as m\n"
            "info = {'version': m.version('audio-separator'), 'cuda': False, 'gpu': ''}\n"
            "try:\n"
            "    import torch\n"
            "    info['cuda'] = bool(torch.cuda.is_available())\n"
            "    if info['cuda']:\n"
            "        info['gpu'] = torch.cuda.get_device_name(0)\n"
            "except Exception:\n"
            "    pass\n"
            "try:\n"
            "    import onnxruntime as ort\n"
            "    info['onnx_providers'] = ort.get_available_providers()\n"
            "except Exception:\n"
            "    info['onnx_providers'] = []\n"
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
                status["available"] = True
                try:
                    info = json.loads(lines[-1])
                except json.JSONDecodeError:
                    info = {"version": lines[-1]}
                status["version"] = str(info.get("version") or "")
                status["cuda"] = bool(info.get("cuda"))
                status["device"] = "CUDA" if status["cuda"] else "CPU"
                status["gpu"] = str(info.get("gpu") or "")
                providers = list(info.get("onnx_providers") or [])
                status["onnx_providers"] = providers
                status["onnx_cuda"] = "CUDAExecutionProvider" in providers
            else:
                tail = result.stderr.strip().splitlines()
                status["error"] = "audio-separator 未安装：" + (
                    tail[-1] if tail else "导入失败"
                )
        except Exception as exc:  # noqa: BLE001
            status["error"] = f"UVR 运行环境检测失败：{exc}"

    UVR_CACHE["checked_at"] = now
    UVR_CACHE["status"] = status
    return status


def uvr_stem_for(path: Path) -> tuple[str, str]:
    name = path.stem.lower()
    for stem, label, keywords in UVR_STEM_RULES:
        if any(keyword in name for keyword in keywords):
            return stem, label
    return "other", "其他"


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
        python, models_dir, runner = uvr_paths()
        output_root = EXPORT_DIR / "separate" / task_id
        output_root.mkdir(parents=True, exist_ok=True)
        # 项目模型目录里没有这个模型时，复用索引里找到的已有副本
        reuse = None if (models_dir / model).exists() else models_registry.uvr_dir(model)
        if reuse and Path(reuse).is_dir():
            models_dir = Path(reuse)
        models_dir.mkdir(parents=True, exist_ok=True)

        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["TORCH_HOME"] = str(models_dir)
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        env["NO_COLOR"] = "1"
        # 用户选 CPU 时彻底隐藏 GPU，避免 audio-separator 自动选中 CUDA
        if device != "cuda":
            env["CUDA_VISIBLE_DEVICES"] = "-1"
        # 避免外部环境变量把模型目录重定向到临时目录，导致每次重新下载
        env.pop("AUDIO_SEPARATOR_MODEL_DIR", None)

        args = [
            str(python), str(runner),
            "--model", model,
            "--input", asset["path"],
            "--output", str(output_root),
            "--models", str(models_dir),
            "--device", "cuda" if device == "cuda" else "cpu",
        ]
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
            return
        cached = (models_dir / model).exists()
        _set_task(
            task_id,
            status="running",
            message=(
                "正在加载 UVR 模型（本地缓存，"
                + ("GPU" if device == "cuda" else "CPU")
                + "）…"
                if cached
                else "首次使用，正在下载 UVR 模型…"
            ),
        )

        process = subprocess.Popen(
            args,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        _set_task(task_id, process=process)
        assert process.stdout is not None
        outputs: list[str] = []
        for line in _iter_process_lines(process.stdout):
            if _task_cancelled(task_id):
                _terminate_process(process)
                break
            if line.startswith("RESULT:"):
                try:
                    outputs = json.loads(line[len("RESULT:"):])
                except json.JSONDecodeError:
                    outputs = []
                continue
            low = line.lower()
            match = re.search(r"(\d{1,3})%", line)
            if match:
                pct = min(99, int(match.group(1)))
                if "download" in low or "fetch" in low:
                    label = "正在下载 UVR 模型"
                elif "separat" in low or "process" in low or "infer" in low:
                    label = "正在分离音轨"
                else:
                    label = "UVR 处理中"
                _set_task(
                    task_id,
                    progress=min(0.97, pct / 100.0),
                    message=f"{label} · {pct}%",
                )
            elif "separat" in low and not _is_progress_noise(line):
                _set_task(task_id, message="正在分离音轨…")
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
            raise RuntimeError(tail[-1] if tail else "audio-separator 执行失败")

        files = [Path(item) for item in outputs if Path(item).exists()]
        if not files:
            files = sorted(output_root.rglob("*.wav"))
        if not files:
            raise RuntimeError("UVR 没有生成音轨")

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


def _vocal_split_find_files(output_root: Path) -> tuple[Path | None, Path | None]:
    """从 karaoke 模型输出里找出主唱与和声文件。"""
    lead = None
    backing = None
    for path in sorted(output_root.rglob("*.wav")):
        name = path.name.lower()
        # audio-separator 的输出名形如 xxx_(Vocals)_模型名.wav
        if "(vocals)" in name:
            lead = lead or path
        elif "(instrumental)" in name:
            backing = backing or path
    return lead, backing


def _vocal_split_worker(
    task_id: str,
    clip_id: str,
    remix_id: str | None,
    vocals_asset: sqlite3.Row,
    model: str,
    device: str = "cpu",
) -> None:
    """第二段分离：把人声 stem 拆成主唱 / 和声，并写回或新建再平衡。"""
    output_root: Path | None = None
    try:
        python, models_dir, runner = uvr_paths()
        output_root = EXPORT_DIR / "vocal_split" / task_id
        output_root.mkdir(parents=True, exist_ok=True)
        # 主唱 / 和声模型同样优先复用本地已有副本
        reuse = None if (models_dir / model).exists() else models_registry.uvr_dir(model)
        if reuse and Path(reuse).is_dir():
            models_dir = Path(reuse)
        models_dir.mkdir(parents=True, exist_ok=True)

        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["TORCH_HOME"] = str(models_dir)
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        env["NO_COLOR"] = "1"
        if device != "cuda":
            env["CUDA_VISIBLE_DEVICES"] = "-1"
        env.pop("AUDIO_SEPARATOR_MODEL_DIR", None)

        args = [
            str(python), str(runner),
            "--model", model,
            "--input", vocals_asset["path"],
            "--output", str(output_root),
            "--models", str(models_dir),
            "--device", "cuda" if device == "cuda" else "cpu",
        ]
        if _task_cancelled(task_id):
            _finish_cancelled(task_id, output_root)
            return
        cached = (models_dir / model).exists()
        _set_task(
            task_id,
            status="running",
            message=(
                "正在加载主唱 / 和声模型（本地缓存）…"
                if cached
                else "首次使用，正在下载主唱 / 和声模型…"
            ),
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
                if "download" in low or "fetch" in low:
                    label = "正在下载主唱 / 和声模型"
                elif "separat" in low or "process" in low or "infer" in low:
                    label = "正在拆分主唱 / 和声"
                else:
                    label = "UVR 处理中"
                _set_task(
                    task_id,
                    progress=min(0.95, pct / 100.0),
                    message=f"{label} · {pct}%",
                )
            elif "separat" in low and not _is_progress_noise(line):
                _set_task(task_id, message="正在拆分主唱 / 和声…")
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
            raise RuntimeError(tail[-1] if tail else "主唱/和声拆分失败")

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
