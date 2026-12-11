"""把多个虚拟环境里完全相同的文件改成硬链接，只留一份字节。

为什么需要它：本项目的历史布局是"一个模型一个环境"，torch 2.11.0+cu128 在
.venv-pymss / .venv-denoise / .venv-uvr 里各存一份（每份 3.7 GB）。这些文件
内容完全一致，只是目录项不同——NTFS 的一个 inode 可以挂多个文件名，改完之后
环境依旧互相隔离（各自的 numpy 版本、各自的 site-packages 互不影响），
但磁盘上只占一份。

安全前提：
* 只合并 **内容完全相同** 的文件（size + sha256 双重校验）；
* 只在同一个卷上合并（跨卷硬链接不存在）；
* 已有硬链接（inode 相同）的跳过；
* 默认 dry-run，``--apply`` 才真的动。

用法::

    python -m musicx.tools.envshare                 # 只看能省多少
    python -m musicx.tools.envshare --apply         # 真的合并
    python -m musicx.tools.envshare --apply .venv-a .venv-b
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENVS = (".venv-pymss", ".venv-denoise", ".venv-whisper")
CHUNK = 1 << 20


def site_packages(venv: Path) -> Path | None:
    candidates = [venv / "Lib" / "site-packages"]
    candidates += sorted(venv.glob("lib/python*/site-packages"))
    for item in candidates:
        if item.is_dir():
            return item
    return None


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            block = handle.read(CHUNK)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def _same_inode(a: os.stat_result, b: os.stat_result) -> bool:
    try:
        return a.st_dev == b.st_dev and a.st_ino == b.st_ino
    except AttributeError:
        return False


def collect(envs: list[Path]) -> dict[str, list[Path]]:
    """相对路径 -> 各环境里的同名文件。"""
    table: dict[str, list[Path]] = {}
    for venv in envs:
        root = site_packages(venv)
        if root is None:
            continue
        for dirpath, _dirnames, filenames in os.walk(root):
            for name in filenames:
                path = Path(dirpath) / name
                try:
                    if not path.is_file():
                        continue
                except OSError:
                    continue
                rel = str(path.relative_to(root))
                table.setdefault(rel, []).append(path)
    return table


def plan(envs: list[Path]) -> tuple[list[tuple[Path, Path, int]], dict]:
    """返回 [(冗余文件, 保留文件, 字节)] 与统计。"""
    table = collect(envs)
    pairs: list[tuple[Path, Path, int]] = []
    stats = {"shared": 0, "candidates": 0, "hash_failed": 0}
    for paths in table.values():
        if len(paths) < 2:
            continue
        try:
            stats_rows = [(path, path.stat()) for path in paths]
        except OSError:
            stats["hash_failed"] += 1
            continue
        keeper, keeper_stat = stats_rows[0]
        for path, path_stat in stats_rows[1:]:
            if path_stat.st_size != keeper_stat.st_size:
                continue
            if _same_inode(path_stat, keeper_stat):
                stats["shared"] += 1
                continue
            stats["candidates"] += 1
            try:
                if _sha256(path) != _sha256(keeper):
                    continue
            except OSError:
                stats["hash_failed"] += 1
                continue
            pairs.append((path, keeper, keeper_stat.st_size))
    return pairs, stats


def apply(pairs: list[tuple[Path, Path, int]], *, keep_backup: bool = False) -> dict:
    """把冗余文件换成指向保留文件的硬链接。"""
    done = 0
    saved = 0
    failed: list[tuple[str, str]] = []
    for redundant, keeper, size in pairs:
        temp = redundant.with_name(redundant.name + ".envshare-tmp")
        try:
            if temp.exists():
                temp.unlink()
            os.link(keeper, temp)
            if keep_backup:
                bail = redundant.with_name(redundant.name + ".envshare-orig")
                os.replace(redundant, bail)
                os.replace(temp, redundant)
                bail.unlink()
            else:
                os.replace(temp, redundant)
        except OSError as exc:
            failed.append((str(redundant), str(exc)))
            try:
                if temp.exists():
                    temp.unlink()
            except OSError:
                pass
            continue
        done += 1
        saved += size
    return {"linked": done, "saved": saved, "failed": failed}


def human(size: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size < 1024 or unit == "TB":
            return f"{size:.1f} {unit}"
        size /= 1024
    return f"{size:.1f} TB"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="合并虚拟环境里完全相同的文件（硬链接）")
    parser.add_argument("envs", nargs="*", help=f"环境目录，默认 {' '.join(DEFAULT_ENVS)}")
    parser.add_argument("--apply", action="store_true", help="真的执行（默认只统计）")
    args = parser.parse_args(argv)

    names = args.envs or list(DEFAULT_ENVS)
    envs = [PROJECT_ROOT / name for name in names]
    missing = [str(path) for path in envs if not path.is_dir()]
    if missing:
        print("跳过的环境（不存在）：" + ", ".join(missing))
    envs = [path for path in envs if path.is_dir()]
    if len(envs) < 2:
        print("至少需要两个存在的环境")
        return 2

    started = time.perf_counter()
    pairs, stats = plan(envs)
    total = sum(size for _a, _b, size in pairs)
    print(f"环境：{', '.join(path.name for path in envs)}")
    print(f"已共享：{stats['shared']} 个文件；可比对重复：{stats['candidates']} 个")
    print(f"可省：{human(total)}（{len(pairs)} 个文件）· 比对耗时 {time.perf_counter() - started:.1f}s")
    if not args.apply:
        print("这是 dry-run；加 --apply 才会真的合并。")
        return 0

    result = apply(pairs)
    print(f"已合并 {result['linked']} 个文件，实际释放 {human(result['saved'])}")
    for path, reason in result["failed"][:10]:
        print(f"  跳过 {path}：{reason}")
    if len(result["failed"]) > 10:
        print(f"  ……另外 {len(result['failed']) - 10} 个失败")
    return 0 if not result["failed"] else 1


if __name__ == "__main__":
    sys.exit(main())
