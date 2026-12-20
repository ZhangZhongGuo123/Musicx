"""Orphan-file scanning and storage reclamation.

The application owns the concrete paths and database helpers. They are
injected through ``configure`` so this module stays independent from Flask and
continues to observe test-time patches to ``app.py`` module attributes.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Callable


ORPHAN_SCAN_DIRS = frozenset({"assets", "peaks", "spectra"})
_CLEANUP_CATEGORIES = ORPHAN_SCAN_DIRS | {"derived", "pcm"}

_asset_dir: Callable[[], Path] | None = None
_peak_dir: Callable[[], Path] | None = None
_spectra_dir: Callable[[], Path] | None = None
_export_dir: Callable[[], Path] | None = None
_query_all: Callable[..., list] | None = None
_history_refs: Callable[[], tuple[set[str], set[str]]] | None = None


def configure(
    asset_dir: Callable[[], Path],
    peak_dir: Callable[[], Path],
    spectra_dir: Callable[[], Path],
    export_dir: Callable[[], Path],
    query_all: Callable[..., list],
    history_refs: Callable[[], tuple[set[str], set[str]]] | None = None,
) -> None:
    global _asset_dir, _peak_dir, _spectra_dir, _export_dir, _query_all, _history_refs
    _asset_dir = asset_dir
    _peak_dir = peak_dir
    _spectra_dir = spectra_dir
    _export_dir = export_dir
    _query_all = query_all
    _history_refs = history_refs


def _paths() -> tuple[Path, Path, Path, Path]:
    if not all((_asset_dir, _peak_dir, _spectra_dir, _export_dir, _query_all)):
        raise RuntimeError("Musicx storage runtime has not been configured")
    return _asset_dir(), _peak_dir(), _spectra_dir(), _export_dir()


def _file_entry(path: Path, now: float) -> dict:
    stat = path.stat()
    return {
        "path": str(path),
        "name": path.name,
        "size": stat.st_size,
        "age_hours": round(max(0.0, now - stat.st_mtime) / 3600, 1),
    }


def _orphan_asset_files(
    asset_dir: Path,
    refs: set[str],
    min_age_hours: float,
) -> list[dict]:
    now = time.time()
    files = []
    for path in asset_dir.iterdir():
        if not path.is_file():
            continue
        entry = _file_entry(path, now)
        if entry["age_hours"] < min_age_hours:
            continue
        if str(path.resolve()).lower() in refs:
            continue
        files.append(entry)
    return files


def _orphan_cache_files(
    folder: Path,
    asset_ids: set[str],
    min_age_hours: float,
) -> list[dict]:
    now = time.time()
    files = []
    for path in folder.iterdir():
        if not path.is_file():
            continue
        if path.suffix.lower() == ".pcm":
            continue
        asset_id = path.name.split(".")[0].split("_")[0]
        if asset_id in asset_ids:
            continue
        entry = _file_entry(path, now)
        if entry["age_hours"] < min_age_hours:
            continue
        files.append(entry)
    return files


def _stale_pcm_files(folder: Path, min_age_hours: float) -> list[dict]:
    """PCM is a rebuildable sample-view cache, even when its asset is active."""
    now = time.time()
    files = []
    if not folder.is_dir():
        return files
    for path in folder.glob("*.pcm"):
        if not path.is_file():
            continue
        entry = _file_entry(path, now)
        if entry["age_hours"] >= min_age_hours:
            files.append(entry)
    return files


def _orphan_derived_files(
    export_dir: Path,
    refs: set[str],
    min_age_hours: float,
) -> list[dict]:
    """Scan only separation outputs; exported mixes at the root are user files."""
    now = time.time()
    files = []
    for sub in ("separate", "vocal_split"):
        root = export_dir / sub
        if not root.is_dir():
            continue
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            entry = _file_entry(path, now)
            if entry["age_hours"] < min_age_hours:
                continue
            if str(path.resolve()).lower() in refs:
                continue
            files.append(entry)
    return files


def _referenced_paths(extra_paths: set[str] | None = None) -> set[str]:
    assert _query_all is not None
    refs: set[str] = set()
    for row in _query_all("SELECT path, play_path FROM assets"):
        for value in (row["path"], row["play_path"]):
            if value:
                refs.add(str(Path(value).resolve()).lower())
    for value in extra_paths or ():
        if value:
            refs.add(str(Path(value).resolve()).lower())
    return refs


def _dir_usage(folder: Path, suffix: str | None = None) -> dict:
    total = 0
    count = 0
    if folder.is_dir():
        for path in folder.rglob("*"):
            if path.is_file() and (suffix is None or path.suffix.lower() == suffix):
                total += path.stat().st_size
                count += 1
    return {"bytes": total, "files": count}


def _scan_categories(min_age_hours: float) -> tuple[dict[str, list[dict]], tuple[Path, ...]]:
    asset_dir, peak_dir, spectra_dir, export_dir = _paths()
    assert _query_all is not None
    history_asset_ids, history_paths = (
        _history_refs() if _history_refs is not None else (set(), set())
    )
    refs = _referenced_paths(history_paths)
    asset_ids = {
        row["id"] for row in _query_all("SELECT id FROM assets")
    } | history_asset_ids
    categories = {
        "assets": _orphan_asset_files(asset_dir, refs, min_age_hours),
        "peaks": _orphan_cache_files(peak_dir, asset_ids, min_age_hours),
        "pcm": _stale_pcm_files(peak_dir, min_age_hours),
        "spectra": _orphan_cache_files(spectra_dir, asset_ids, min_age_hours),
        "derived": _orphan_derived_files(export_dir, refs, min_age_hours),
    }
    return categories, (asset_dir, peak_dir, spectra_dir, export_dir)


def scan_storage(min_age_hours: float = 6.0, include_items: bool = True) -> dict:
    """Return unreferenced assets, caches, and separation outputs."""
    categories, paths = _scan_categories(min_age_hours)
    summary = {}
    for name, files in categories.items():
        summary[name] = {
            "count": len(files),
            "bytes": sum(item["size"] for item in files),
        }
        if include_items:
            summary[name]["items"] = sorted(files, key=lambda item: -item["size"])[:50]
    total_count = sum(item["count"] for item in summary.values())
    total_bytes = sum(item["bytes"] for item in summary.values())
    return {
        "min_age_hours": min_age_hours,
        "categories": summary,
        "total": {"count": total_count, "bytes": total_bytes},
        "usage": {
            "assets": _dir_usage(paths[0]),
            "peaks": _dir_usage(paths[1]),
            "pcm": _dir_usage(paths[1], ".pcm"),
            "spectra": _dir_usage(paths[2]),
            "derived": _dir_usage(paths[3]),
        },
    }


def cleanup_storage(categories: list[str], min_age_hours: float = 6.0) -> dict:
    """Delete selected orphan files and stale rebuildable PCM caches."""
    selected = [name for name in categories if name in _CLEANUP_CATEGORIES]
    files, paths = _scan_categories(min_age_hours)
    export_dir = paths[3]
    removed = 0
    freed = 0
    failed: list[str] = []
    for name in selected:
        for item in files[name]:
            path = Path(item["path"])
            try:
                path.unlink()
            except OSError as exc:
                failed.append(f"{path.name}: {exc}"[:200])
                continue
            removed += 1
            freed += item["size"]
    # Remove empty separation task directories after their orphaned files are gone.
    for sub in ("separate", "vocal_split"):
        root = export_dir / sub
        if not root.is_dir():
            continue
        for folder in sorted(root.rglob("*"), key=lambda path: len(path.parts), reverse=True):
            if folder.is_dir() and not any(folder.iterdir()):
                folder.rmdir()
    return {"removed": removed, "bytes": freed, "failed": failed, "categories": selected}
