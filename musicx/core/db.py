"""SQLite 连接与查询助手。

数据库路径由调用方显式传入（app.DB_PATH），这样：
- 连接逻辑只有一份实现；
- 测试可以把路径指向临时库，不需要改动真实数据；
- 模块本身不持有全局路径，避免两处状态不同步。
"""

from __future__ import annotations

import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path


SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    bpm REAL NOT NULL DEFAULT 120,
    time_sig TEXT NOT NULL DEFAULT '4/4',
    sample_rate INTEGER NOT NULL DEFAULT 48000,
    bit_depth INTEGER NOT NULL DEFAULT 16,
    channels INTEGER NOT NULL DEFAULT 2,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    path TEXT NOT NULL,
    play_path TEXT NOT NULL DEFAULT '',
    duration REAL NOT NULL DEFAULT 0,
    sample_rate INTEGER NOT NULL DEFAULT 0,
    channels INTEGER NOT NULL DEFAULT 0,
    bitrate INTEGER NOT NULL DEFAULT 0,
    codec TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    stem_role TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    volume REAL NOT NULL DEFAULT 1.0,
    muted INTEGER NOT NULL DEFAULT 0,
    solo INTEGER NOT NULL DEFAULT 0,
    parent_id TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS clips (
    id TEXT PRIMARY KEY,
    track_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    name TEXT NOT NULL,
    start REAL NOT NULL DEFAULT 0,
    src_in REAL NOT NULL DEFAULT 0,
    src_out REAL NOT NULL DEFAULT 0,
    gain REAL NOT NULL DEFAULT 1.0,
    fade_in REAL NOT NULL DEFAULT 0,
    fade_out REAL NOT NULL DEFAULT 0,
    envelope TEXT NOT NULL DEFAULT '[]',
    rack TEXT NOT NULL DEFAULT '',
    rack_source_id TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_clips_track ON clips(track_id);

CREATE TABLE IF NOT EXISTS remixes (
    id TEXT PRIMARY KEY,
    clip_id TEXT NOT NULL,
    source_asset_id TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    stems TEXT NOT NULL,
    gains TEXT NOT NULL,
    mix_asset_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remixes_clip ON remixes(clip_id);

CREATE TABLE IF NOT EXISTS separations (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    source_asset_id TEXT NOT NULL,
    engine TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    stems TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_separations_key
    ON separations(source_asset_id, engine, model);

CREATE TABLE IF NOT EXISTS markers (
    id TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL,
    time REAL NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_markers_project ON markers(project_id);

CREATE TABLE IF NOT EXISTS lyrics (
    project_id INTEGER PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    album TEXT NOT NULL DEFAULT '',
    offset_ms INTEGER NOT NULL DEFAULT 0,
    export_format TEXT NOT NULL DEFAULT 'lrc',
    lines TEXT NOT NULL DEFAULT '[]',
    lanes TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def connect(path: str | Path, timeout: float = 10.0) -> sqlite3.Connection:
    """打开连接：Row 工厂 + 外键 + busy_timeout，避免并发写直接报 locked。"""
    conn = sqlite3.connect(path, timeout=timeout)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def query_all(path: str | Path, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
    with closing(connect(path)) as conn:
        return conn.execute(sql, args).fetchall()


def query_one(path: str | Path, sql: str, args: tuple = ()) -> sqlite3.Row | None:
    with closing(connect(path)) as conn:
        return conn.execute(sql, args).fetchone()


def execute(path: str | Path, sql: str, args: tuple = ()) -> None:
    with closing(connect(path)) as conn, conn:
        conn.execute(sql, args)


def enable_wal(path: str | Path) -> None:
    """建库时调用：WAL 让后台任务与请求线程可以同时读写。"""
    with closing(connect(path)) as conn, conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")


# 旧库缺少的列 -> ALTER TABLE 语句片段。新库由 SCHEMA 直接建全，不需要执行。
_MIGRATIONS: dict[str, dict[str, str]] = {
    "projects": {
        "bpm": "REAL NOT NULL DEFAULT 120",
        "time_sig": "TEXT NOT NULL DEFAULT '4/4'",
        "sample_rate": "INTEGER NOT NULL DEFAULT 48000",
        "bit_depth": "INTEGER NOT NULL DEFAULT 16",
        "channels": "INTEGER NOT NULL DEFAULT 2",
    },
    "assets": {
        "play_path": "TEXT NOT NULL DEFAULT ''",
        "stem_role": "TEXT NOT NULL DEFAULT ''",
        "origin": "TEXT NOT NULL DEFAULT ''",
    },
    "clips": {
        "envelope": "TEXT NOT NULL DEFAULT '[]'",
        # 效果机架：rack 存用户调好的链，rack_source_id 指回未经处理的原始素材，
        # 每次重渲染都从原件出发，避免"越叠越糊"
        "rack": "TEXT NOT NULL DEFAULT ''",
        "rack_source_id": "TEXT NOT NULL DEFAULT ''",
    },
    "remixes": {
        "source_asset_id": "TEXT NOT NULL DEFAULT ''",
        "engine": "TEXT NOT NULL DEFAULT ''",
        "model": "TEXT NOT NULL DEFAULT ''",
    },
    "lyrics": {
        "lanes": "TEXT NOT NULL DEFAULT '[]'",
    },
    "tracks": {
        "eq": "TEXT NOT NULL DEFAULT '[]'",
        "parent_id": "TEXT NOT NULL DEFAULT ''",
        "color": "TEXT NOT NULL DEFAULT ''",
    },
}


def add_missing_columns(conn: sqlite3.Connection, table: str, columns: dict[str, str]) -> None:
    existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    for name, definition in columns.items():
        if name not in existing:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")


def init_schema(path: str | Path) -> None:
    """建表 + 补齐旧库缺列；可重复调用。"""
    with closing(connect(path)) as conn, conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.executescript(SCHEMA)
        for table, columns in _MIGRATIONS.items():
            add_missing_columns(conn, table, columns)

