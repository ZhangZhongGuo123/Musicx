"""片段处理：效果链执行、响度测量、FFT 与批量任务。

素材目录、ffmpeg 与数据库路径由 configure() 注入；素材登记复用 media。
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
import subprocess
import threading
import time
import uuid
from pathlib import Path

from musicx.core import db, media, tasks
from musicx.core.media import safe_file_stem, serialize_asset, serialize_clip
from musicx.audio.render import format_command
from musicx.core.tasks import _set_task, _task_cancelled
from musicx.audio.waveform_cache import compute_peaks, probe_audio, write_peak_cache

ASSET_DIR = Path("data") / "assets"
FFMPEG = "ffmpeg"

_db_path = None
_rack_locks_guard = threading.Lock()
_rack_locks: dict[str, threading.Lock] = {}
_rack_last_revision: dict[tuple[str, str], float] = {}


def _clip_rack_lock(clip_id: str) -> threading.Lock:
    with _rack_locks_guard:
        lock = _rack_locks.get(clip_id)
        if lock is None:
            lock = threading.Lock()
            _rack_locks[clip_id] = lock
        return lock


def configure(asset_dir: Path, ffmpeg: str, db_path_getter) -> None:
    global ASSET_DIR, FFMPEG, _db_path
    ASSET_DIR = Path(asset_dir)
    FFMPEG = ffmpeg
    _db_path = db_path_getter


def query_one(sql: str, args: tuple = ()):
    return db.query_one(_db_path(), sql, args)


def execute(sql: str, args: tuple = ()) -> None:
    db.execute(_db_path(), sql, args)


def now_iso() -> str:
    return db.now_iso()


def process_args(clip: sqlite3.Row, chain: list[str], output: Path) -> list[str]:
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        raise ValueError("片段引用的素材不存在")

    filters = [
        f"atrim=start={float(clip['src_in']):.6f}:end={float(clip['src_out']):.6f}",
        "asetpts=PTS-STARTPTS",
        "aresample=48000",
    ]
    filters.extend(chain)
    filters.append("aresample=48000")
    return [
        FFMPEG, "-y", "-i", asset["path"], "-vn",
        "-af", ",".join(filters),
        "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
        str(output),
    ]


def _source_render_args(source: sqlite3.Row, chain: list[str], output: Path) -> list[str]:
    """整段渲染原始素材：不裁剪，保证渲染结果与原件等长，片段裁剪仍然有效。"""
    filters = ["aresample=48000", *chain, "aresample=48000"]
    return [
        FFMPEG, "-y", "-i", source["path"], "-vn",
        "-af", ",".join(filters),
        "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
        str(output),
    ]


def apply_clip_rack(
    clip: sqlite3.Row,
    steps: list[dict],
    label: str = "效果",
    revision: float | None = None,
    session_id: str = "",
) -> dict:
    """把片段的效果机架渲染成素材，并把片段指过去（自动应用的后端）。

    两条规则：
    - 机架为空（或全部旁通）：回到 ``rack_source_id`` 指向的原件，等于"关掉所有效果"，
      不产生新文件。
    - 有可执行效果：**永远从原件出发**重新渲染，写一个新素材。因为每次重算的输入
      都是未处理的原件，反复调参不会叠加失真、也不会越改越糊——这是"自动应用"
      能安全存在的前提。

    同一片段的多请求串行执行；携带 revision 时，较旧的请求不会覆盖较新的结果。
    """
    clip_id = str(clip["id"])
    session_key = str(session_id or "")[:128]
    with _clip_rack_lock(clip_id):
        result = _apply_clip_rack_locked(
            clip, steps, label, revision, session_key
        )
        if revision is not None and not result.get("stale"):
            key = (clip_id, session_key)
            previous = _rack_last_revision.get(key)
            if previous is None or revision > previous:
                _rack_last_revision[key] = revision
        return result


def _apply_clip_rack_locked(
    clip: sqlite3.Row,
    steps: list[dict],
    label: str,
    revision: float | None,
    session_id: str = "",
) -> dict:
    from musicx.audio.effects import build_chain

    if revision is not None:
        fresh = query_one("SELECT * FROM clips WHERE id = ?", (clip["id"],))
        if fresh is None:
            raise LookupError("片段不存在")
        clip = fresh
        last = _rack_last_revision.get((str(clip["id"]), session_id))
        if last is not None and revision < last:
            current_asset = query_one(
                "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
            )
            if current_asset is None:
                raise LookupError("片段引用的素材不存在")
            return {
                "clip": serialize_clip(clip),
                "asset": serialize_asset(current_asset),
                "reverted": False,
                "stale": True,
                "command": "",
                "elapsed": 0.0,
            }

    current = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if current is None:
        raise LookupError("片段引用的素材不存在")

    source_id = str(clip["rack_source_id"] or "") if "rack_source_id" in clip.keys() else ""
    source = query_one("SELECT * FROM assets WHERE id = ?", (source_id,)) if source_id else None
    if source is None:
        source, source_id = current, str(current["id"])

    chain = build_chain(steps)
    if not chain:
        had_render = bool(clip["rack"]) if "rack" in clip.keys() else False
        previous_id = str(clip["asset_id"])
        execute(
            "UPDATE clips SET asset_id = ?, rack = '', rack_source_id = '' WHERE id = ?",
            (source_id, clip["id"]),
        )
        if had_render and previous_id not in {"", source_id}:
            media.delete_asset_if_unused(previous_id)
        restored = query_one("SELECT * FROM clips WHERE id = ?", (clip["id"],))
        return {
            "clip": serialize_clip(restored),
            "asset": serialize_asset(source),
            "reverted": True,
            "command": "",
            "elapsed": 0.0,
        }

    new_asset_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{new_asset_id}.wav"
    args = _source_render_args(source, chain, output)

    started = time.perf_counter()
    result = subprocess.run(
        args, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )
    elapsed = time.perf_counter() - started
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        raise RuntimeError("效果渲染失败：" + (tail[-1] if tail else "未知错误"))

    try:
        meta = probe_audio(output)
    except Exception as exc:  # noqa: BLE001
        output.unlink(missing_ok=True)
        raise RuntimeError(f"渲染结果无法读取：{exc}") from exc

    try:
        peaks = compute_peaks(output, meta["duration"])
    except Exception:  # noqa: BLE001
        peaks = []
    write_peak_cache(new_asset_id, peaks)

    safe_label = label.replace("/", "").replace("\\", "").replace(" ", "")
    # 原件本身就是上一次的渲染结果时，别叠成 xxx_效果_效果.wav
    base_name = safe_file_stem(source["filename"])
    suffix = f"_{safe_label}"
    display_name = f"{base_name if base_name.endswith(suffix) else base_name + suffix}.wav"
    execute(
        "INSERT INTO assets(id, project_id, filename, path, duration, sample_rate, "
        "channels, bitrate, codec, size, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            new_asset_id,
            source["project_id"],
            display_name,
            str(output),
            meta["duration"],
            meta["sample_rate"],
            meta["channels"],
            meta["bitrate"],
            meta["codec"],
            meta["size"],
            now_iso(),
        ),
    )
    # 保留用户的裁剪：渲染结果与原素材等长，只在超出时收敛
    duration = float(meta["duration"])
    src_in = max(0.0, min(float(clip["src_in"]), duration))
    src_out = float(clip["src_out"]) or duration
    src_out = max(src_in, min(src_out, duration))
    execute(
        "UPDATE clips SET asset_id = ?, src_in = ?, src_out = ?, rack = ?, "
        "rack_source_id = ? WHERE id = ?",
        (
            new_asset_id,
            src_in,
            src_out,
            json.dumps(steps, ensure_ascii=False),
            source_id,
            clip["id"],
        ),
    )

    # 上一次自动应用生成的素材已经没人引用了，顺手摘掉它的数据库行，
    # 免得用户每转一次旋钮就在素材库里多一条（文件由存储清理按孤儿回收）。
    previous_id = str(clip["asset_id"])
    previous_was_render = bool(clip["rack"]) if "rack" in clip.keys() else False
    if previous_was_render and previous_id not in {source_id, new_asset_id}:
        media.delete_asset_if_unused(previous_id)

    new_clip = query_one("SELECT * FROM clips WHERE id = ?", (clip["id"],))
    new_asset = query_one("SELECT * FROM assets WHERE id = ?", (new_asset_id,))
    return {
        "clip": serialize_clip(new_clip),
        "asset": serialize_asset(new_asset),
        "reverted": False,
        "command": format_command(args),
        "elapsed": round(elapsed, 2),
    }


def process_clip_chain(clip: sqlite3.Row, chain: list[str], label: str) -> dict:
    """对单个片段执行效果链，生成新素材并把片段指向它。"""
    asset = query_one("SELECT * FROM assets WHERE id = ?", (clip["asset_id"],))
    if asset is None:
        raise LookupError("片段引用的素材不存在")

    new_asset_id = uuid.uuid4().hex
    output = ASSET_DIR / f"{new_asset_id}.wav"
    args = process_args(clip, chain, output)

    started = time.perf_counter()
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    elapsed = time.perf_counter() - started
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        tail = result.stderr.strip().splitlines()
        raise RuntimeError("处理失败：" + (tail[-1] if tail else "未知错误"))

    try:
        meta = probe_audio(output)
    except Exception as exc:  # noqa: BLE001
        output.unlink(missing_ok=True)
        raise RuntimeError(f"处理结果无法读取：{exc}") from exc

    try:
        peaks = compute_peaks(output, meta["duration"])
    except Exception:  # noqa: BLE001
        peaks = []
    write_peak_cache(new_asset_id, peaks)

    safe_label = label.replace("/", "").replace("\\", "").replace(" ", "")
    display_name = f"{safe_file_stem(asset['filename'])}_{safe_label}.wav"
    execute(
        "INSERT INTO assets(id, project_id, filename, path, duration, sample_rate, "
        "channels, bitrate, codec, size, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            new_asset_id,
            asset["project_id"],
            display_name,
            str(output),
            meta["duration"],
            meta["sample_rate"],
            meta["channels"],
            meta["bitrate"],
            meta["codec"],
            meta["size"],
            now_iso(),
        ),
    )
    execute(
        "UPDATE clips SET asset_id = ?, src_in = 0, src_out = ? WHERE id = ?",
        (new_asset_id, meta["duration"], clip["id"]),
    )

    new_clip = query_one("SELECT * FROM clips WHERE id = ?", (clip["id"],))
    new_asset = query_one("SELECT * FROM assets WHERE id = ?", (new_asset_id,))
    return {
        "clip": serialize_clip(new_clip),
        "asset": serialize_asset(new_asset),
        "command": format_command(args),
        "elapsed": round(elapsed, 2),
    }


def measure_lufs(clip: sqlite3.Row, asset: sqlite3.Row) -> float | None:
    """用 EBU R128 测量片段范围的综合响度（LUFS）。"""
    length = float(clip["src_out"]) - float(clip["src_in"])
    args = [
        FFMPEG, "-hide_banner", "-nostats",
        "-ss", f"{float(clip['src_in']):.6f}",
        "-t", f"{length:.6f}",
        "-i", asset["path"],
        "-map", "0:a",
        "-af", "ebur128=framelog=quiet",
        "-f", "null", "-",
    ]
    result = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    matches = re.findall(r"I:\s*(-?[\d.]+|-inf)\s*LUFS", result.stderr or "")
    for value in reversed(matches):
        if value not in {"-inf", "inf"}:
            try:
                return float(value)
            except ValueError:
                continue
    return None


def _fft(values: list[complex]) -> None:
    """原地基 2 迭代 FFT，避免引入 numpy 依赖。"""
    n = len(values)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j |= bit
        if i < j:
            values[i], values[j] = values[j], values[i]

    length = 2
    while length <= n:
        angle = -2.0 * math.pi / length
        wlen = complex(math.cos(angle), math.sin(angle))
        half = length // 2
        for start in range(0, n, length):
            w = 1 + 0j
            for k in range(start, start + half):
                u = values[k]
                v = values[k + half] * w
                values[k] = u + v
                values[k + half] = u - v
                w *= wlen
        length <<= 1


def _batch_process_worker(task_id: str, clip_ids: list, chain: list[str]) -> None:
    """后台执行批量效果链，逐条汇报进度，支持取消。"""
    results: list[dict] = []
    failures: list[dict] = []
    total = max(1, len(clip_ids))
    try:
        for index, raw_id in enumerate(clip_ids):
            if _task_cancelled(task_id):
                _set_task(
                    task_id,
                    status="cancelled",
                    message=f"已取消（完成 {index}/{total}）",
                )
                return
            clip_id = str(raw_id)
            clip = query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
            if clip is None:
                failures.append({"clip_id": clip_id, "error": "片段不存在"})
            else:
                try:
                    item = process_clip_chain(clip, chain, "效果链")
                    item["clip_id"] = clip_id
                    results.append(item)
                except (LookupError, RuntimeError) as exc:
                    failures.append({"clip_id": clip_id, "error": str(exc)})
            _set_task(
                task_id,
                progress=min(0.99, (index + 1) / total),
                message=f"已处理 {index + 1}/{total}",
            )
        _set_task(
            task_id,
            status="done",
            progress=1.0,
            message=(
                f"批量处理完成：成功 {len(results)} 个"
                + (f"，失败 {len(failures)} 个" if failures else "")
            ),
            result={"results": results, "failures": failures},
        )
    except Exception as exc:  # noqa: BLE001
        _set_task(task_id, status="error", message=str(exc)[:400])
