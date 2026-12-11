"""片段处理：效果链执行、响度测量、FFT 与批量任务。

素材目录、ffmpeg 与数据库路径由 configure() 注入；素材登记复用 media。
"""

from __future__ import annotations

import math
import re
import sqlite3
import subprocess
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
