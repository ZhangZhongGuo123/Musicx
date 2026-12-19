"""本地 AI 模型索引。

目的：用户机器上往往已经有 Demucs / UVR 的权重（可能来自 Demucs-GUI、
audio-separator、UVR5 等工具）。本模块扫描这些常见目录，把模型文件登记
到独立的 data/models.db，供 app.py 在检测和分离时直接复用，避免重复下载。

只负责“找文件 + 判断是哪个模型”，不负责下载，也不反过来 import app。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[2]
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "models.db"

# 模型权重常见后缀；只索引这些，避免把整个目录树扫一遍
MODEL_EXTENSIONS = {".onnx", ".ckpt", ".pth", ".pt", ".th", ".bin", ".safetensors"}

MAX_SCAN_DEPTH = 3
MAX_FILES_PER_ROOT = 4000
HASH_BYTES = 1 << 20  # 只哈希文件头 1 MiB，足够得到 sha256 前缀

SCHEMA = """
CREATE TABLE IF NOT EXISTS model_files (
    path TEXT PRIMARY KEY,
    engine TEXT NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    sha TEXT NOT NULL DEFAULT '',
    home TEXT NOT NULL DEFAULT '',
    spec_id TEXT NOT NULL DEFAULT '',
    scanned_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_files_engine ON model_files(engine);
CREATE INDEX IF NOT EXISTS idx_model_files_name ON model_files(name);

CREATE TABLE IF NOT EXISTS model_roots (
    path TEXT PRIMARY KEY,
    engine TEXT NOT NULL DEFAULT 'any',
    source TEXT NOT NULL DEFAULT 'user',
    added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_root_prefs (
    path TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS runtimes (
    engine TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'python',
    path TEXT NOT NULL,
    home TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'discovered',
    found_at TEXT NOT NULL,
    PRIMARY KEY (engine, path)
);
"""

_lock = threading.Lock()


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def init() -> None:
    with closing(connect()) as conn, conn:
        conn.executescript(SCHEMA)
        # 旧库没有 source 列，补上后再按来源区分内置 / 用户 / 自动发现
        columns = {row[1] for row in conn.execute("PRAGMA table_info(model_roots)")}
        if "source" not in columns:
            conn.execute(
                "ALTER TABLE model_roots ADD COLUMN source TEXT NOT NULL DEFAULT 'user'"
            )


def _env_roots() -> list[str]:
    """MUSICX_MODEL_DIRS：用 os.pathsep 分隔的额外扫描目录。"""
    raw = os.environ.get("MUSICX_MODEL_DIRS", "")
    return [item for item in raw.split(os.pathsep) if item.strip()]


def default_roots() -> list[dict]:
    """内置扫描位置，engine 用来决定这些目录下的文件归属。

    Demucs 走 torch 的 TORCH_HOME 布局：<home>/hub/checkpoints/*.th，
    因此这里登记的是 torch home 而不是 checkpoints 本身。
    """
    home = Path.home()
    cache = home / ".cache"
    local = os.environ.get("LOCALAPPDATA")
    xdg = os.environ.get("XDG_CACHE_HOME")

    torch_homes = [
        os.environ.get("TORCH_HOME", ""),
        # 与本项目 Demucs 运行时并排的模型目录（见 app.demucs_paths）
        str(BASE_DIR.parent / "Demucs" / "models"),
        str(BASE_DIR / "Demucs" / "models"),
        str(cache / "torch"),
        str(Path(local) / "torch") if local else "",
        str(Path(xdg) / "torch") if xdg else "",
    ]
    uvr_dirs = [
        os.environ.get("MUSICX_UVR_MODELS", ""),
        os.environ.get("MUSICX_UVR6_MODELS", ""),
        str(DATA_DIR / "uvr_models"),
        str(DATA_DIR / "uvr6_models"),
        str(cache / "audio-separator-models"),
        str(cache / "uvr5_weights"),
        str(cache / "uvr"),
    ]
    # UVR6 的共用模型库（装了就复用它的，权重不复制第二份）
    try:
        from musicx.tools import uvr6

        uvr_dirs.append(str(uvr6.models_dir()[0]))
    except Exception:  # noqa: BLE001
        pass
    # ~/.cache 下名字带 uvr / separator 的目录也纳入（不同工具命名不一致）
    if cache.is_dir():
        try:
            for child in cache.iterdir():
                if not child.is_dir():
                    continue
                name = child.name.lower()
                if "uvr" in name or "separator" in name:
                    uvr_dirs.append(str(child))
        except OSError:
            pass

    root_items: list[dict] = []
    seen: set[str] = set()
    for path in torch_homes + uvr_dirs + _env_roots():
        if not path:
            continue
        resolved = str(Path(path).expanduser())
        if resolved in seen:
            continue
        seen.add(resolved)
        if resolved in torch_homes:
            root_items.append({"path": resolved, "engine": "demucs", "source": "default"})
        elif resolved in uvr_dirs:
            root_items.append({"path": resolved, "engine": "uvr", "source": "default"})
        else:
            root_items.append({"path": resolved, "engine": "any", "source": "env"})
    return root_items


def user_roots() -> list[dict]:
    with closing(connect()) as conn:
        rows = conn.execute(
            "SELECT path, engine, source FROM model_roots ORDER BY added_at"
        ).fetchall()
    return [
        {
            "path": row["path"],
            "engine": row["engine"],
            "source": row["source"] or "user",
        }
        for row in rows
    ]


def _norm_root(path: str) -> str:
    try:
        return str(Path(path).expanduser().resolve())
    except OSError:
        return str(Path(path).expanduser())


def root_entry(path: str) -> dict | None:
    """按路径查一个扫描目录（容忍大小写 / 斜杠差异）。"""
    wanted = _norm_root(path)
    for item in roots():
        if item["path"] == path or _norm_root(item["path"]) == wanted:
            return item
    return None


def root_prefs() -> dict[str, bool]:
    """读取每个扫描目录的启用开关（没记录过的默认启用）。"""
    try:
        with closing(connect()) as conn:
            rows = conn.execute(
                "SELECT path, enabled FROM model_root_prefs"
            ).fetchall()
    except sqlite3.Error:
        return {}
    return {row["path"]: bool(row["enabled"]) for row in rows}


def set_root_enabled(path: str, enabled: bool) -> str:
    """启用/停用某个扫描目录；目录本身不动，下次扫描时生效。"""
    target = _norm_root(path)
    with closing(connect()) as conn, conn:
        conn.execute(
            "INSERT OR REPLACE INTO model_root_prefs(path, enabled, updated_at) "
            "VALUES(?, ?, ?)",
            (target, 1 if enabled else 0, now_iso()),
        )
    return target


def roots() -> list[dict]:
    """合并内置与用户添加的目录，按路径去重（用户配置优先），附带启用开关。"""
    merged: dict[str, dict] = {}
    for item in default_roots():
        merged.setdefault(item["path"], item)
    for item in user_roots():
        merged[item["path"]] = item
    prefs = root_prefs()
    result = []
    for path, item in merged.items():
        enabled = prefs.get(path)
        if enabled is None:
            enabled = prefs.get(_norm_root(path), True)
        result.append({**item, "enabled": bool(enabled)})
    return result


def add_root(path: str, engine: str = "any", source: str = "user") -> dict:
    target = Path(path).expanduser()
    if not target.is_dir():
        raise ValueError("目录不存在")
    if engine not in {"demucs", "uvr", "any"}:
        raise ValueError("engine 只能是 demucs / uvr / any")
    if source not in {"user", "discovered", "managed"}:
        raise ValueError("source 只能是 user / discovered / managed")
    resolved = str(target.resolve())
    with closing(connect()) as conn, conn:
        conn.execute(
            "INSERT OR REPLACE INTO model_roots(path, engine, source, added_at) "
            "VALUES(?, ?, ?, ?)",
            (resolved, engine, source, now_iso()),
        )
        # 重新添加一个曾停用的目录 = 重新启用
        conn.execute(
            "INSERT OR REPLACE INTO model_root_prefs(path, enabled, updated_at) "
            "VALUES(?, 1, ?)",
            (resolved, now_iso()),
        )
    return {"path": resolved, "engine": engine, "source": source, "enabled": True}


MODEL_ROOT_KEY = "model_root"


def set_model_root(path: str | None) -> str:
    """设置统一模型总库，并在其中准备 demucs / uvr 两个子目录。"""
    with closing(connect()) as conn, conn:
        conn.execute("DELETE FROM model_roots WHERE source = 'managed'")
        if not path:
            conn.execute("DELETE FROM model_meta WHERE key = ?", (MODEL_ROOT_KEY,))
            return ""
        target = Path(path).expanduser()
        target.mkdir(parents=True, exist_ok=True)
        for name, engine in (("demucs", "demucs"), ("uvr", "uvr")):
            folder = target / name
            folder.mkdir(parents=True, exist_ok=True)
            conn.execute(
                "INSERT OR REPLACE INTO model_roots(path, engine, source, added_at) "
                "VALUES(?, ?, 'managed', ?)",
                (str(folder.resolve()), engine, now_iso()),
            )
        resolved = str(target.resolve())
        conn.execute(
            "INSERT OR REPLACE INTO model_meta(key, value) VALUES(?, ?)",
            (MODEL_ROOT_KEY, resolved),
        )
    return resolved


def get_model_root() -> str:
    try:
        with closing(connect()) as conn:
            row = conn.execute(
                "SELECT value FROM model_meta WHERE key = ?", (MODEL_ROOT_KEY,)
            ).fetchone()
    except sqlite3.Error:
        return ""
    return row["value"] if row else ""


def remove_root(path: str) -> bool:
    target = _norm_root(path)
    with closing(connect()) as conn, conn:
        cursor = conn.execute("DELETE FROM model_roots WHERE path = ?", (target,))
        conn.execute("DELETE FROM model_root_prefs WHERE path = ?", (target,))
    return cursor.rowcount > 0


def _hash_prefix(path: Path) -> str:
    try:
        with path.open("rb") as handle:
            return hashlib.sha256(handle.read(HASH_BYTES)).hexdigest()
    except OSError:
        return ""


def _classify(engine: str, ext: str) -> str:
    if engine in {"demucs", "uvr"}:
        return engine
    # 用户添加的通用目录按后缀猜测
    if ext == ".onnx":
        return "uvr"
    return "demucs"


def _torch_home(path: Path) -> str:
    """checkpoints 文件反推 TORCH_HOME，其他位置退回所在目录。"""
    parts = {part.lower(): part_index for part_index, part in enumerate(path.parts)}
    if path.parent.name.lower() == "checkpoints" and "hub" in parts:
        return str(path.parent.parent.parent)
    if path.parent.name.lower() == "hub":
        return str(path.parent.parent)
    return str(path.parent)


def _iter_models(root: Path, depth: int = 0):
    if depth > MAX_SCAN_DEPTH:
        return
    try:
        entries = list(root.iterdir())
    except OSError:
        return
    for entry in entries:
        name = entry.name
        if name.startswith("."):
            continue
        if entry.is_dir():
            yield from _iter_models(entry, depth + 1)
        elif entry.suffix.lower() in MODEL_EXTENSIONS:
            yield entry


def scan() -> dict:
    """扫描全部目录并更新索引，返回统计信息。"""
    with _lock:
        started = time.perf_counter()
        found = 0
        skipped = 0
        records: list[tuple] = []
        live_paths: set[str] = set()
        root_items = [item for item in roots() if item.get("enabled", True)]
        incomplete_roots: set[Path] = set()

        for root in root_items:
            root_path = Path(root["path"])
            if not root_path.is_dir():
                continue
            count = 0
            for file_path in _iter_models(root_path):
                if count >= MAX_FILES_PER_ROOT:
                    skipped += 1
                    incomplete_roots.add(root_path.resolve())
                    break
                count += 1
                try:
                    stat = file_path.stat()
                except OSError:
                    continue
                resolved = str(file_path.resolve())
                live_paths.add(resolved)
                ext = file_path.suffix.lower()
                engine = _classify(root["engine"], ext)
                sha = _hash_prefix(file_path) if engine == "demucs" else ""
                home = _torch_home(file_path) if engine == "demucs" else str(file_path.parent)
                records.append((
                    resolved,
                    engine,
                    file_path.name,
                    ext,
                    stat.st_size,
                    stat.st_mtime,
                    sha,
                    home,
                    now_iso(),
                ))
                found += 1

        with closing(connect()) as conn, conn:
            # 增量写入：先清掉本次扫描范围内已不存在的旧记录
            existing = {
                row["path"]
                for row in conn.execute("SELECT path FROM model_files").fetchall()
            }
            for path in existing - live_paths:
                candidate = Path(path).resolve()
                if any(candidate.is_relative_to(item) for item in incomplete_roots):
                    continue
                conn.execute("DELETE FROM model_files WHERE path = ?", (path,))
            conn.executemany(
                "INSERT OR REPLACE INTO model_files"
                "(path, engine, name, ext, size, mtime, sha, home, spec_id, scanned_at) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?, '', ?)",
                records,
            )
            conn.execute(
                "INSERT OR REPLACE INTO model_meta(key, value) VALUES('last_scan', ?)",
                (now_iso(),),
            )

        return {
            "models": found,
            "skipped": skipped,
            "elapsed": round(time.perf_counter() - started, 2),
            "roots": len(root_items),
        }


def last_scan() -> str:
    with closing(connect()) as conn:
        row = conn.execute("SELECT value FROM model_meta WHERE key = 'last_scan'").fetchone()
    return row["value"] if row else ""


def index(engine: str | None = None) -> list[dict]:
    sql = "SELECT * FROM model_files"
    args: tuple = ()
    if engine:
        sql += " WHERE engine = ?"
        args = (engine,)
    sql += " ORDER BY engine, name"
    with closing(connect()) as conn:
        return [dict(row) for row in conn.execute(sql, args).fetchall()]


def demucs_home(signatures: list[str]) -> str | None:
    """返回同时包含全部 signature 前缀的 TORCH_HOME；找不到返回 None。

    Demucs 的权重文件名形如 ``955717e8-8726e21a.th``，前 8 位就是仓库里的
    signature；这个前缀不是文件内容的 sha256，所以按文件名匹配而不是按哈希。
    """
    if not signatures:
        return None
    with closing(connect()) as conn:
        rows = conn.execute(
            "SELECT name, home FROM model_files WHERE engine = 'demucs'"
        ).fetchall()
    if not rows:
        return None
    homes: dict[str, set[str]] = {}
    for row in rows:
        name = row["name"].lower()
        for signature in signatures:
            if signature.lower() in name:
                homes.setdefault(row["home"], set()).add(signature)
    wanted = set(signatures)
    for home, matched in homes.items():
        if matched >= wanted:
            return home
    return None


def uvr_dir(filename: str) -> str | None:
    """按文件名找 UVR 模型所在目录（UVR6 用 --models-dir 指定目录）。

    UVR 的模型 id 就是文件名，按名字精确匹配即可；不限定 engine，避免用户把
    RoFormer 的 .ckpt 放在“通用目录”里被误分类后找不到。
    """
    with closing(connect()) as conn:
        row = conn.execute(
            "SELECT home FROM model_files WHERE name = ? COLLATE NOCASE "
            "ORDER BY size DESC LIMIT 1",
            (filename,),
        ).fetchone()
    return row["home"] if row else None


# ---------------------------------------------------------------------------
# 本机已有运行时 / 模型自动发现
# ---------------------------------------------------------------------------

RUNTIME_EXE_NAMES = {
    "demucs.exe": "demucs",
    "demucs": "demucs",
    "audio-separator.exe": "uvr",
    "audio-separator": "uvr",
    "audio_separator.exe": "uvr",
    "uvr5.exe": "uvr",
    "uvr.exe": "uvr",
    "uvr_cli.exe": "uvr",
    "pymss.exe": "pymss",
    "pymss": "pymss",
}

APP_KEYWORDS = (
    "demucs",
    "uvr",
    "vocal remover",
    "audio-separator",
    "audio_separator",
    "roformer",
    "pymss",
)

SKIP_DIR_NAMES = {
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "__pycache__",
    "site-packages",
    "dist-info",
    "windows",
    "winsxs",
    "system32",
    "syswow64",
    "installer",
    "package cache",
    "$recycle.bin",
    "$windows.~bt",
    "$windows.~ws",
    "temp",
    "tmp",
    "crashdumps",
    "microsoft",
    "packages",
}

MAX_ENTRIES_PER_DIR = 1500
# 模型权重都远大于 1 MiB；这个阈值用来排除 Python 的 .pth 路径配置等小文件
MIN_DISCOVERY_MODEL_BYTES = 1 << 20

# Demucs 权重文件名前 8 位就是官方模型 signature；用于确认“这确实是 Demucs 模型”
DEMUCS_SIGNATURES = (
    "955717e8",
    "f7e0c4bc",
    "d12395a8",
    "92cfc3b6",
    "04573f0d",
    "5c90dfd2",
    "75fc33f5",
    "e51eebcc",
    "a1d90b5c",
    "5d2d6c55",
    "cfa93e08",
    "0d19c1c6",
    "7ecf8ec1",
    "c511e2ab",
    "7d865c68",
    "83fc094f",
    "464b36d7",
    "14fc6a69",
    "7fd6ef75",
    "6b9c2ca1",
    "b72baf4e",
    "42e558d4",
    "305bc58f",
    "9a6b4851",
    "1ef250f1",
    "fa0cb7f9",
    "902315c2",
)

UVR_MODEL_HINTS = (
    "uvr",
    "mdx",
    "roformer",
    "karaoke",
    "denoise",
    "dereverb",
    "vocal",
    "inst_hq",
    "mel_band",
    "bs_roformer",
)


class _SearchState:
    def __init__(self, deadline: float) -> None:
        self.deadline = deadline
        self.visited = 0
        self.truncated = False
        self.seen_dirs: set[str] = set()
        self.models: dict[str, str] = {}
        self.runtimes: dict[tuple[str, str], dict] = {}
        self.pythons: set[str] = set()

    def expired(self) -> bool:
        return time.perf_counter() >= self.deadline


def _classify_path(path: Path) -> str:
    """按后缀和文件名判断一个权重属于 Demucs 还是 UVR。

    ``.pth`` / ``.pt`` / ``.bin`` 在 Python 环境里很常见，不能只凭后缀认定，
    必须文件名里出现明确关键词，否则返回空字符串表示“无法判断”。
    """
    suffix = path.suffix.lower()
    name = path.name.lower()
    if suffix in {".onnx", ".ckpt"}:
        return "uvr"
    if any(hint in name for hint in UVR_MODEL_HINTS):
        return "uvr"
    if suffix == ".th":
        return "demucs"
    if any(hint in name for hint in ("demucs", "htdemucs", "hdemucs")):
        return "demucs"
    if suffix in {".pth", ".pt", ".bin", ".safetensors"}:
        return ""
    return "demucs"


def _is_recognized_model(path: Path, engine: str) -> bool:
    """确认文件确实是目标引擎的模型，避免把别的 AI 项目权重当成模型目录。"""
    name = path.name.lower()
    if engine == "demucs":
        return any(signature in name for signature in DEMUCS_SIGNATURES) or "demucs" in name
    return any(hint in name for hint in UVR_MODEL_HINTS)


def _runtime_home(python: Path) -> str:
    if python.parent.name.lower() in {"scripts", "bin"}:
        return str(python.parent.parent)
    return str(python.parent)


def _python_packages(python: Path) -> set[str]:
    """用目录名快速判断 Python 环境里装了什么，不启动子进程。"""
    names: set[str] = set()
    roots = [python.parent]
    if python.parent.name.lower() in {"scripts", "bin"}:
        roots.append(python.parent.parent)
    for root in roots:
        try:
            for child in root.iterdir():
                if child.is_dir():
                    names.add(child.name.lower())
        except OSError:
            pass
        for site in (root / "Lib" / "site-packages", root / "lib" / "site-packages"):
            if not site.is_dir():
                continue
            try:
                for child in site.iterdir():
                    if child.is_dir():
                        names.add(child.name.lower())
            except OSError:
                pass
            # PyInstaller / 嵌入式环境常用 .pth 把运行时目录挂进来，
            # 例如 Demucs-GUI 的 demucs_gui_runtime.pth
            try:
                for pth in site.glob("*.pth"):
                    try:
                        if pth.stat().st_size > 65536:
                            continue
                        text = pth.read_text(encoding="utf-8", errors="ignore")
                    except OSError:
                        continue
                    for line in text.splitlines():
                        line = line.strip()
                        if not line or line.startswith(("#", "import ")):
                            continue
                        target = Path(line)
                        if not target.is_absolute():
                            target = site / line
                        if not target.is_dir():
                            continue
                        try:
                            for child in target.iterdir():
                                if child.is_dir():
                                    names.add(child.name.lower())
                        except OSError:
                            pass
            except OSError:
                pass
    return names


def _runtime_from_python(python: Path) -> dict | None:
    if python.name.lower() not in {"python.exe", "python", "python3"}:
        return None
    if not python.exists():
        return None
    packages = _python_packages(python)
    engine = ""
    if "demucs" in packages:
        engine = "demucs"
    elif (
        "torch" in packages
        and "torchaudio" in packages
        and "demucs" in str(python).lower()
    ):
        # Demucs-GUI 的嵌入式运行时不带 demucs 包目录，用 torch + 路径名判断
        engine = "demucs"
    elif "audio_separator" in packages or "audio-separator" in packages:
        engine = "uvr"
    elif "pymss" in packages:
        engine = "pymss"
    if not engine:
        return None
    return {
        "engine": engine,
        "kind": "python",
        "path": str(python),
        "home": _runtime_home(python),
        "source": "discovered",
    }


def _read_registry_value(key, name: str) -> str:
    try:
        import winreg

        return str(winreg.QueryValueEx(key, name)[0] or "")
    except (OSError, ImportError, TypeError):
        return ""


def _registry_app_dirs() -> list[Path]:
    """从 Windows 卸载信息里找 Demucs / UVR 的安装目录。"""
    if os.name != "nt":
        return []
    try:
        import winreg
    except ImportError:
        return []

    found: list[Path] = []
    targets = (
        "demucs",
        "uvr",
        "ultimate vocal remover",
        "audio-separator",
        "audio_separator",
        "vocal remover",
    )
    locations = (
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (
            winreg.HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
    )
    for hive, subkey in locations:
        try:
            with winreg.OpenKey(hive, subkey) as key:
                for index in range(winreg.QueryInfoKey(key)[0]):
                    try:
                        name = winreg.EnumKey(key, index)
                        with winreg.OpenKey(key, name) as item:
                            display = _read_registry_value(item, "DisplayName").lower()
                            if not any(target in display for target in targets):
                                continue
                            install = _read_registry_value(item, "InstallLocation")
                            if install:
                                found.append(Path(install))
                            icon = _read_registry_value(item, "DisplayIcon")
                            if icon:
                                found.append(Path(icon.split(",")[0]).parent)
                    except OSError:
                        continue
        except OSError:
            continue
    return found


def _windows_drives() -> list[Path]:
    """枚举本机固定 / 可移动磁盘，跳过网络盘避免扫描卡住。"""
    if os.name != "nt":
        return []
    try:
        import ctypes

        mask = ctypes.windll.kernel32.GetLogicalDrives()
        drive_type = ctypes.windll.kernel32.GetDriveTypeW
        drive_type.argtypes = [ctypes.c_wchar_p]
        drive_type.restype = ctypes.c_uint
        drives = []
        for index in range(26):
            if not mask & (1 << index):
                continue
            path = f"{chr(65 + index)}:\\"
            # 2 = 可移动，3 = 固定；网络盘为 4，直接跳过
            if drive_type(path) in (2, 3):
                drives.append(Path(path))
        return drives
    except Exception:  # noqa: BLE001
        return []


def _search_bases(deep: bool) -> list[tuple[Path, int]]:
    home = Path.home()
    local = os.environ.get("LOCALAPPDATA")
    roaming = os.environ.get("APPDATA")
    items: list[tuple[Path, int]] = []

    def add(path: Path | str | None, depth: int) -> None:
        if not path:
            return
        candidate = Path(path)
        if candidate.is_dir():
            items.append((candidate, depth))

    for name in (
        "Demucs",
        "Demucs-GUI",
        "demucs",
        "UVR5",
        "UVR",
        "Ultimate Vocal Remover",
        "Ultimate Vocal Remover 6",
        "audio-separator",
        "PyMSS",
        "pymss",
    ):
        add(home / name, 4)
    for name in ("Desktop", "Downloads", "Documents"):
        add(home / name, 3)
    if local:
        add(Path(local) / "Programs", 3)
        add(Path(local), 2)
    if roaming:
        add(Path(roaming), 2)
    for env_name in ("ProgramFiles", "ProgramFiles(x86)"):
        add(os.environ.get(env_name), 3)
    add(BASE_DIR.parent, 3)
    add(BASE_DIR, 2)
    # 项目自己的虚拟环境是隐藏目录，BFS 会跳过，单独加进来
    for venv in (".venv", ".venv-demucs", ".venv-pymss", ".venv-tools"):
        add(BASE_DIR / venv / ("Scripts" if os.name == "nt" else "bin"), 1)
    for item in _env_roots():
        add(item, 3)
    for item in default_roots():
        add(item["path"], 3)
    for item in user_roots():
        add(item["path"], 3)
    for path in _registry_app_dirs():
        add(path, 4)
    for command in RUNTIME_EXE_NAMES:
        found = shutil.which(command)
        if found:
            add(Path(found).parent, 1)
    if deep:
        for drive in _windows_drives():
            add(drive, 4)

    dedup: dict[str, tuple[Path, int]] = {}
    for path, depth in items:
        try:
            key = str(path.resolve())
        except OSError:
            key = str(path)
        previous = dedup.get(key)
        if previous is None or depth > previous[1]:
            dedup[key] = (path, depth)
    return list(dedup.values())


def _inspect_file(path: Path, state: _SearchState) -> None:
    name = path.name
    lower = name.lower()
    if path.suffix.lower() in MODEL_EXTENSIONS:
        try:
            if path.stat().st_size < MIN_DISCOVERY_MODEL_BYTES:
                return
        except OSError:
            return
        engine = _classify_path(path)
        if not engine or not _is_recognized_model(path, engine):
            return
        home = _torch_home(path) if engine == "demucs" else str(path.parent)
        existing = state.models.get(home)
        state.models[home] = "any" if existing and existing != engine else engine
        return
    if lower in {"python.exe", "python", "python3"}:
        state.pythons.add(str(path))
        return
    engine = RUNTIME_EXE_NAMES.get(lower)
    if not engine and lower.endswith(".exe"):
        if "demucs" in lower:
            engine = "demucs"
        elif "uvr" in lower or "vocal" in lower:
            engine = "uvr"
        elif "pymss" in lower:
            engine = "pymss"
    if not engine:
        return
    home = _runtime_home(path) if lower in {"demucs", "audio-separator"} else str(path.parent)
    state.runtimes[(engine, str(path))] = {
        "engine": engine,
        "kind": "exe",
        "path": str(path),
        "home": home,
        "source": "discovered",
    }


def _walk(base: Path, max_depth: int, state: _SearchState) -> None:
    stack: list[tuple[Path, int]] = [(base, 0)]
    while stack:
        if state.expired():
            state.truncated = True
            return
        current, depth = stack.pop()
        try:
            key = str(current.resolve())
        except OSError:
            key = str(current)
        if key in state.seen_dirs:
            continue
        state.seen_dirs.add(key)
        state.visited += 1
        try:
            with os.scandir(current) as entries:
                for count, entry in enumerate(entries):
                    if count >= MAX_ENTRIES_PER_DIR:
                        state.truncated = True
                        break
                    if state.expired():
                        state.truncated = True
                        return
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            name = entry.name
                            if name.startswith(".") or name.lower() in SKIP_DIR_NAMES:
                                continue
                            if depth < max_depth:
                                stack.append((Path(entry.path), depth + 1))
                            continue
                        if entry.is_file(follow_symlinks=False):
                            _inspect_file(Path(entry.path), state)
                    except OSError:
                        continue
        except OSError:
            continue


def discover(deep: bool = False, budget_seconds: float | None = None) -> dict:
    """搜索本机已安装的 Demucs / UVR 运行时和模型目录。

    ``deep=False`` 只扫高信号位置（环境变量、卸载信息、常见安装目录、PATH），
    适合启动时自动跑；``deep=True`` 会继续扫描所有固定磁盘，适合设置页手动触发。
    找到的目录和运行时写入数据库，后续 ``scan()`` 会直接索引并复用，不再重复下载。
    """
    with _lock:
        started = time.perf_counter()
        if budget_seconds is None:
            budget = 25.0 if deep else 6.0
        else:
            budget = float(budget_seconds)
        budget = max(1.0, min(120.0, budget))
        state = _SearchState(started + budget)

        for base, depth in _search_bases(deep):
            if state.expired():
                state.truncated = True
                break
            _walk(base, depth, state)

        for raw in list(state.pythons):
            info = _runtime_from_python(Path(raw))
            if info is not None:
                state.runtimes[(info["engine"], info["path"])] = info

        stamp = now_iso()
        with closing(connect()) as conn, conn:
            for home, engine in state.models.items():
                # 手动登记的目录保留 user 来源，不被自动搜索覆盖
                existing = conn.execute(
                    "SELECT source FROM model_roots WHERE path = ?", (home,)
                ).fetchone()
                if existing is not None and (existing["source"] or "user") in {
                    "user",
                    "managed",
                }:
                    continue
                conn.execute(
                    "INSERT OR REPLACE INTO model_roots(path, engine, source, added_at) "
                    "VALUES(?, ?, 'discovered', ?)",
                    (home, engine, stamp),
                )
            for info in state.runtimes.values():
                conn.execute(
                    "INSERT OR REPLACE INTO runtimes"
                    "(engine, kind, path, home, source, found_at) "
                    "VALUES(?, ?, ?, ?, 'discovered', ?)",
                    (
                        info["engine"],
                        info["kind"],
                        info["path"],
                        info["home"],
                        stamp,
                    ),
                )

        return {
            "deep": deep,
            "elapsed": round(time.perf_counter() - started, 2),
            "visited": state.visited,
            "truncated": state.truncated,
            "roots": [
                {"path": path, "engine": engine, "source": "discovered"}
                for path, engine in state.models.items()
            ],
            "runtimes": list(state.runtimes.values()),
        }


def runtimes(engine: str | None = None) -> list[dict]:
    sql = "SELECT * FROM runtimes"
    args: tuple = ()
    if engine:
        sql += " WHERE engine = ?"
        args = (engine,)
    sql += " ORDER BY engine, kind DESC, found_at DESC"
    try:
        with closing(connect()) as conn:
            return [dict(row) for row in conn.execute(sql, args).fetchall()]
    except sqlite3.Error:
        return []


def runtime_for(engine: str) -> dict | None:
    """返回可用的 Python 运行时；没有可用项时返回 None。"""
    for row in runtimes(engine):
        if row["kind"] == "python" and Path(row["path"]).exists():
            return row
    return None


def best_home(engine: str) -> str | None:
    """按已索引模型数量选出该引擎最合适的模型目录。"""
    try:
        with closing(connect()) as conn:
            row = conn.execute(
                "SELECT home, COUNT(*) AS count FROM model_files "
                "WHERE engine = ? AND home != '' "
                "GROUP BY home ORDER BY count DESC LIMIT 1",
                (engine,),
            ).fetchone()
    except sqlite3.Error:
        return None
    return row["home"] if row else None


def _root_model_count(path: str, files: list[str]) -> int:
    prefix = path.rstrip("\\/") + os.sep
    lowered = prefix.lower()
    return sum(1 for item in files if item.lower().startswith(lowered))


def status() -> dict:
    with closing(connect()) as conn:
        total = conn.execute("SELECT COUNT(*) FROM model_files").fetchone()[0]
        by_engine = {
            row["engine"]: row["count"]
            for row in conn.execute(
                "SELECT engine, COUNT(*) AS count FROM model_files GROUP BY engine"
            ).fetchall()
        }
        files = [row["path"] for row in conn.execute("SELECT path FROM model_files")]
    root_items = []
    for item in roots():
        is_dir = Path(item["path"]).is_dir()
        root_items.append({
            **item,
            "exists": is_dir,
            "model_count": _root_model_count(item["path"], files) if is_dir else 0,
        })
    return {
        "db": str(DB_PATH),
        "total": total,
        "by_engine": by_engine,
        "last_scan": last_scan(),
        "model_root": get_model_root(),
        "roots": root_items,
        "runtimes": runtimes(),
    }
