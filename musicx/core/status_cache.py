"""引擎 / 工具探测结果缓存：内存 + 磁盘 + 过期后台刷新。

为什么需要：每次探测都要起子进程（UVR6 列模型、PyMSS/Demucs import torch、
测量 GPU），单次 5-20 秒。原来只有内存里 2 分钟 TTL，一过期或重启进程，
工具页和分离面板就会各自重新等一遍。

策略（stale-while-revalidate）：
- TTL 内：直接用内存结果；
- 过期但磁盘里还有旧结果（7 天内）：**立刻返回旧的**，同时后台线程刷新，
  下一次请求就是新的；
- 没有缓存或 ``force=True``：同步探测并写盘。

磁盘文件默认 ``data/status_cache.json``，由 ``configure()`` 注入路径；
没调用 configure 时退化为纯内存缓存（单元测试方便）。
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

TTL = 600.0                 # 10 分钟内视为新鲜
STALE_MAX = 7 * 24 * 3600   # 超过 7 天的磁盘结果直接丢弃，宁可重测

_lock = threading.RLock()
_state: dict = {"path": None}
_mem: dict[str, dict] = {}
_refreshing: dict[str, object] = {}
_generation = 0
_key_generations: dict[str, int] = {}


def _cache_version(key: str) -> tuple[int, int]:
    return _generation, _key_generations.get(key, 0)


def configure(path: str | Path | None) -> None:
    """设置磁盘缓存文件路径；传 None 表示只用内存。"""
    global _generation
    with _lock:
        _generation += 1
        _state["path"] = Path(path) if path else None
        _mem.clear()
        _refreshing.clear()
        _key_generations.clear()


def _file() -> Path | None:
    return _state["path"]


def _load_disk() -> dict:
    path = _file()
    if path is None or not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_disk_entry(key: str, entry: dict) -> None:
    path = _file()
    if path is None:
        return
    with _lock:
        data = _load_disk()
        data[key] = entry
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_name(path.name + ".tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, path)
        except OSError:
            # 写盘失败不影响这次请求，最多下次重测
            pass


def _entry(key: str) -> dict | None:
    with _lock:
        entry = _mem.get(key)
        if entry is not None:
            return entry
        disk = _load_disk().get(key)
        if isinstance(disk, dict) and "status" in disk and "checked_at" in disk:
            _mem[key] = disk
            return disk
    return None


def _make_entry(status: dict, checked_at: float | None = None) -> dict:
    return {
        "checked_at": time.time() if checked_at is None else float(checked_at),
        "status": status,
    }


def _store_entry_locked(key: str, entry: dict) -> None:
    _mem[key] = entry
    _write_disk_entry(key, entry)


def store(key: str, status: dict, checked_at: float | None = None) -> dict:
    entry = _make_entry(status, checked_at)
    with _lock:
        _store_entry_locked(key, entry)
    return status


def _store_if_current(
    key: str,
    status: dict,
    version: tuple[int, int],
) -> bool:
    entry = _make_entry(status)
    with _lock:
        if _cache_version(key) != version:
            return False
        _store_entry_locked(key, entry)
        return True


def peek(key: str) -> dict | None:
    """只读缓存（不触发探测），没有就返回 None。"""
    entry = _entry(key)
    return entry["status"] if entry else None


def _spawn_refresh(key: str, probe) -> None:
    with _lock:
        if key in _refreshing:
            return
        token = object()
        _refreshing[key] = token
        version = _cache_version(key)

    def run() -> None:
        try:
            status = probe()
        except Exception:  # noqa: BLE001
            pass
        else:
            _store_if_current(key, status, version)
        finally:
            with _lock:
                if _refreshing.get(key) is token:
                    del _refreshing[key]

    threading.Thread(target=run, daemon=True, name=f"status-refresh:{key}").start()


def cached_status(key: str, force: bool, probe, *, ttl: float = TTL) -> dict:
    """取探测结果：新鲜的直接返回；过期的先返回旧的并后台刷新。"""
    if not force:
        entry = _entry(key)
        if entry is not None:
            age = time.time() - float(entry.get("checked_at") or 0)
            if age < ttl:
                return entry["status"]  # type: ignore[return-value]
            if age < STALE_MAX:
                _spawn_refresh(key, probe)
                return entry["status"]  # type: ignore[return-value]
    with _lock:
        version = _cache_version(key)
    status = probe()
    _store_if_current(key, status, version)
    return status


def update(key: str, mutator) -> bool:
    """就地修补缓存里的 status（例如模型下载完只更新 models 字段），不触发重探测。"""
    entry = _entry(key)
    if entry is None:
        return False
    try:
        mutator(entry["status"])
    except Exception:  # noqa: BLE001
        return False
    with _lock:
        _mem[key] = entry
    _write_disk_entry(key, entry)
    return True


def invalidate(keys=None) -> None:
    """清掉指定 key（或全部）的内存与磁盘缓存。"""
    global _generation
    with _lock:
        if keys is None:
            _generation += 1
            _key_generations.clear()
            _mem.clear()
            path = _file()
            if path is not None:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
            return
        data = _load_disk()
        for key in keys:
            _key_generations[key] = _key_generations.get(key, 0) + 1
            _mem.pop(key, None)
            data.pop(key, None)
        path = _file()
        if path is not None:
            try:
                path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            except OSError:
                pass
