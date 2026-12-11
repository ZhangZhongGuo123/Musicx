"""db.py 连接层的回归测试。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from musicx.core import db


class DbConnectionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-db-"))
        self.path = self.tmp / "test.db"
        db.execute(self.path, "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, True))

    def test_connect_sets_row_factory_and_pragmas(self):
        conn = db.connect(self.path)
        try:
            self.assertEqual(conn.row_factory is not None, True)
            row = conn.execute("PRAGMA busy_timeout").fetchone()
            self.assertGreaterEqual(int(row[0]), 1000)
            row = conn.execute("PRAGMA foreign_keys").fetchone()
            self.assertEqual(int(row[0]), 1)
        finally:
            conn.close()

    def test_query_helpers_roundtrip(self):
        db.execute(self.path, "INSERT INTO items(name) VALUES(?)", ("甲",))
        db.execute(self.path, "INSERT INTO items(name) VALUES(?)", ("乙",))
        rows = db.query_all(self.path, "SELECT name FROM items ORDER BY id")
        self.assertEqual([row["name"] for row in rows], ["甲", "乙"])
        one = db.query_one(self.path, "SELECT name FROM items WHERE id = 2")
        self.assertEqual(one["name"], "乙")
        self.assertIsNone(db.query_one(self.path, "SELECT * FROM items WHERE id = 99"))

    def test_enable_wal_switches_journal_mode(self):
        db.enable_wal(self.path)
        row = db.query_one(self.path, "PRAGMA journal_mode")
        self.assertEqual(str(row[0]).lower(), "wal")

    def test_init_schema_creates_tables_and_is_idempotent(self):
        fresh = self.tmp / "fresh.db"
        db.init_schema(fresh)
        db.init_schema(fresh)
        tables = {
            row["name"]
            for row in db.query_all(fresh, "SELECT name FROM sqlite_master WHERE type='table'")
        }
        expected = {
            "projects", "assets", "tracks", "clips", "remixes",
            "separations", "markers", "lyrics", "app_state",
        }
        self.assertTrue(expected.issubset(tables), expected - tables)

    def test_init_schema_adds_columns_to_legacy_tables(self):
        legacy = self.tmp / "legacy.db"
        db.execute(legacy, "CREATE TABLE projects(id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)")
        db.execute(legacy, "CREATE TABLE assets(id TEXT PRIMARY KEY, project_id INTEGER, filename TEXT, path TEXT, duration REAL, sample_rate INTEGER, channels INTEGER, bitrate INTEGER, codec TEXT, size INTEGER, created_at TEXT)")
        db.execute(legacy, "CREATE TABLE tracks(id TEXT PRIMARY KEY, project_id INTEGER, name TEXT, position INTEGER, volume REAL, muted INTEGER, solo INTEGER)")
        db.execute(legacy, "CREATE TABLE clips(id TEXT PRIMARY KEY, track_id TEXT, asset_id TEXT, name TEXT, start REAL, src_in REAL, src_out REAL, gain REAL, fade_in REAL, fade_out REAL)")
        db.execute(legacy, "CREATE TABLE remixes(id TEXT PRIMARY KEY, clip_id TEXT, stems TEXT, gains TEXT, mix_asset_id TEXT, created_at TEXT)")
        db.execute(legacy, "CREATE TABLE lyrics(project_id INTEGER PRIMARY KEY, title TEXT, artist TEXT, album TEXT, offset_ms INTEGER, export_format TEXT, lines TEXT, updated_at TEXT)")
        db.execute(legacy, "INSERT INTO projects(name, created_at) VALUES('老项目', '2024-01-01')")

        db.init_schema(legacy)

        def columns(table):
            return {row["name"] for row in db.query_all(legacy, f"PRAGMA table_info({table})")}

        self.assertTrue({"bpm", "time_sig", "sample_rate", "bit_depth", "channels"} <= columns("projects"))
        self.assertTrue({"play_path", "stem_role", "origin"} <= columns("assets"))
        self.assertTrue({"envelope"} <= columns("clips"))
        self.assertTrue({"source_asset_id", "engine", "model"} <= columns("remixes"))
        self.assertTrue({"lanes"} <= columns("lyrics"))
        self.assertTrue({"eq", "parent_id"} <= columns("tracks"))

        project = db.query_one(legacy, "SELECT * FROM projects WHERE name = '老项目'")
        self.assertEqual(int(project["sample_rate"]), 48000)
        self.assertEqual(int(project["bit_depth"]), 16)
        self.assertAlmostEqual(float(project["bpm"]), 120.0)


if __name__ == "__main__":
    unittest.main()
