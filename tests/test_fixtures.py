"""测试夹具自身的回归：生成的 WAV 可读、时长正确，登记结果符合 assets 约定。"""

from __future__ import annotations

import shutil
import sqlite3
import tempfile
import unittest
import wave
from contextlib import closing
from pathlib import Path

from musicx.core import db
from tests import fixtures


class FixtureWavTest(unittest.TestCase):
    def test_generated_wav_is_readable_and_has_expected_duration(self):
        path = fixtures.fixture_wav()
        self.assertTrue(path.is_file())
        self.assertEqual(fixtures.fixture_wav(), path, "同一进程内应复用夹具文件")

        with wave.open(str(path), "rb") as handle:
            self.assertEqual(handle.getnchannels(), fixtures.FIXTURE_CHANNELS)
            self.assertEqual(handle.getsampwidth(), 2)
            self.assertEqual(handle.getframerate(), fixtures.FIXTURE_SAMPLE_RATE)
            total_frames = handle.getnframes()
            self.assertEqual(
                total_frames,
                int(fixtures.FIXTURE_DURATION * fixtures.FIXTURE_SAMPLE_RATE),
            )
            duration = total_frames / handle.getframerate()
            frames = handle.readframes(total_frames)
        self.assertEqual(duration, fixtures.FIXTURE_DURATION)
        self.assertEqual(
            len(frames), total_frames * fixtures.FIXTURE_CHANNELS * 2
        )
        self.assertTrue(any(frames), "夹具不应是静音文件")

    def test_fixture_is_kept_out_of_project_data_dir(self):
        data_dir = (Path(__file__).resolve().parents[1] / "data").resolve()
        path = fixtures.fixture_wav().resolve()
        self.assertNotIn(data_dir, path.parents)


class FixtureRegistrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-fixture-db-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.db_path = self.tmp / "test.db"
        db.init_schema(self.db_path)
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(
                "INSERT INTO projects(name, created_at) VALUES(?, ?)",
                ("夹具测试", "2026-12-20T00:00:00"),
            )
            self.project_id = conn.execute(
                "SELECT id FROM projects ORDER BY id LIMIT 1"
            ).fetchone()[0]

    def test_inserted_row_matches_assets_contract(self):
        row = fixtures.insert_fixture_asset(self.db_path, self.project_id)
        self.assertEqual(int(row["project_id"]), self.project_id)
        self.assertEqual(row["filename"], fixtures.FIXTURE_FILENAME)
        self.assertEqual(float(row["duration"]), fixtures.FIXTURE_DURATION)
        self.assertEqual(int(row["sample_rate"]), fixtures.FIXTURE_SAMPLE_RATE)
        self.assertEqual(int(row["channels"]), fixtures.FIXTURE_CHANNELS)
        self.assertEqual(row["codec"], fixtures.FIXTURE_CODEC)
        self.assertEqual(int(row["bitrate"]), fixtures.FIXTURE_BITRATE)
        # play_path 留空：WAV 可直接播放，/file 路由会回退到 path
        self.assertEqual(row["play_path"], "")
        path = Path(row["path"])
        self.assertTrue(path.is_file())
        self.assertEqual(int(row["size"]), path.stat().st_size)

        with wave.open(str(path), "rb") as handle:
            self.assertEqual(handle.getnframes() / handle.getframerate(), fixtures.FIXTURE_DURATION)

    def test_each_registration_gets_a_distinct_asset_row(self):
        first = fixtures.insert_fixture_asset(self.db_path, self.project_id)
        second = fixtures.insert_fixture_asset(self.db_path, self.project_id)
        self.assertNotEqual(first["id"], second["id"])
        with closing(sqlite3.connect(self.db_path)) as conn:
            count = conn.execute(
                "SELECT COUNT(*) FROM assets WHERE project_id = ?", (self.project_id,)
            ).fetchone()[0]
        self.assertEqual(count, 2)


if __name__ == "__main__":
    unittest.main()
