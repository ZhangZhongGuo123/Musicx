"""Musicx 核心纯逻辑与渲染链的回归测试。

全新克隆没有 data/musicx.db 素材时，会在临时目录生成 8 秒 WAV 夹具并登记，
因此不依赖真实素材库。

运行：.venv\\Scripts\\python.exe -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
import uuid
from pathlib import Path

import app as musicx
from tests import fixtures


class PureLogicTest(unittest.TestCase):
    def test_envelope_expression_keeps_first_point(self):
        expr = musicx.envelope_expression(
            [{"t": 0.0, "gain": 0.5}, {"t": 2.0, "gain": 1.0}], 2.0
        )
        self.assertTrue(expr.startswith("if(lt(t,0.0000),"))
        self.assertIn("if(lt(t,2.0000),", expr)

    def test_envelope_expression_empty(self):
        self.assertEqual(musicx.envelope_expression([], 3.0), "")

    def test_parse_track_eq_clamps_and_filters(self):
        bands = musicx.parse_track_eq(json.dumps([
            {"type": "nope", "freq": 999999, "gain": 99, "q": 0},
            "bad",
        ]))
        self.assertEqual(len(bands), 1)
        band = bands[0]
        self.assertEqual(band["type"], "peaking")
        self.assertEqual(band["freq"], 20000.0)
        self.assertEqual(band["gain"], 24.0)
        self.assertEqual(band["q"], 0.1)

    def test_parse_track_eq_invalid_json(self):
        self.assertEqual(musicx.parse_track_eq("not json"), [])

    def test_parse_track_eq_supports_eight_bands_and_new_filter_types(self):
        bands = musicx.parse_track_eq(json.dumps([
            {"type": "highpass", "freq": 40, "slope": 48, "enabled": False},
            {"type": "notch", "freq": 700, "q": 14},
            {"type": "bandpass", "freq": 1200, "q": 2.5},
            *[{"type": "peaking", "freq": 1000 + index} for index in range(7)],
        ]))
        self.assertEqual(len(bands), 8)
        self.assertEqual(
            bands[0],
            {
                "type": "highpass",
                "freq": 40.0,
                "gain": 0.0,
                "q": 0.8,
                "enabled": False,
                "slope": 48,
            },
        )
        self.assertEqual(bands[1]["type"], "notch")
        self.assertEqual(bands[1]["q"], 10.0)
        self.assertEqual(bands[2]["type"], "bandpass")
        self.assertEqual(bands[3]["slope"], 24)

    def test_lrc_parse_and_export(self):
        parsed = musicx.parse_lyrics_text("[ti:测试]\n[00:01.50]第一句\n[00:03.00]第二句\n")
        self.assertEqual(parsed["meta"]["title"], "测试")
        self.assertEqual(len(parsed["lines"]), 2)
        self.assertAlmostEqual(parsed["lines"][0]["time"], 1.5)
        text = musicx.lyric_export_text({
            "title": "测试",
            "artist": "",
            "album": "",
            "offset_ms": 0,
            "export_format": "lrc",
            "lines": parsed["lines"],
            "lanes": [],
        }, "lrc")
        self.assertIn("[00:01.50]第一句", text)


class DatabaseTest(unittest.TestCase):
    """在临时库上验证，不触碰 data/musicx.db。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        source = sqlite3.connect(musicx.DB_PATH)
        target = sqlite3.connect(self.tmp / "test.db")
        with target:
            source.backup(target)
        source.close()
        target.close()
        self._original_db = musicx.DB_PATH
        musicx.DB_PATH = self.tmp / "test.db"
        musicx.init_db()

        self.project = musicx.create_project("测试项目")
        musicx.set_active_project(self.project["id"])
        self.track = musicx.query_one(
            "SELECT * FROM tracks WHERE project_id = ?", (self.project["id"],)
        )
        self.asset = musicx.query_one("SELECT * FROM assets LIMIT 1")
        if self.asset is None:
            # 全新克隆没有素材库：登记自动生成的 WAV 夹具，渲染链用例照常可跑
            self.asset = fixtures.insert_fixture_asset(
                musicx.DB_PATH, self.project["id"]
            )

    def tearDown(self):
        musicx.DB_PATH = self._original_db

    def _add_clip(self, **overrides) -> str:
        clip_id = uuid.uuid4().hex
        values = {
            "start": 0.0,
            "src_in": 0.0,
            "src_out": 2.0,
            "gain": 1.0,
            "fade_in": 0.5,
            "fade_out": 0.3,
            "envelope": "[]",
        }
        values.update(overrides)
        musicx.execute(
            "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
            "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                clip_id, self.track["id"], self.asset["id"], "片段",
                values["start"], values["src_in"], values["src_out"],
                values["gain"], values["fade_in"], values["fade_out"],
                values["envelope"],
            ),
        )
        return clip_id

    def test_build_render_uses_shared_fade_and_eq(self):
        self._add_clip()
        musicx.execute(
            "UPDATE tracks SET eq = ? WHERE id = ?",
            (json.dumps([{"type": "peaking", "freq": 1000, "gain": 3, "q": 1}]), self.track["id"]),
        )
        render = musicx.build_render(self.tmp / "out.wav")
        command = render["command"]
        self.assertEqual(render["clip_count"], 1)
        self.assertIn("afade=t=in:st=0:d=0.5000:curve=tri", command)
        self.assertIn("afade=t=out:", command)
        self.assertIn("equalizer=f=1000.0", command)

    def test_build_render_empty_timeline(self):
        render = musicx.build_render(self.tmp / "out.wav")
        self.assertEqual(render["clip_count"], 0)


class StorageGcTest(DatabaseTest):
    def test_orphans_are_detected_and_removed(self):
        self._add_clip()
        original = (musicx.ASSET_DIR, musicx.PEAK_DIR, musicx.SPEC_DIR, musicx.EXPORT_DIR)
        self.addCleanup(self._restore_dirs, original)
        base = self.tmp / "storage"
        musicx.ASSET_DIR = base / "assets"
        musicx.PEAK_DIR = base / "peaks"
        musicx.SPEC_DIR = base / "spectra"
        musicx.EXPORT_DIR = base / "derived"
        for folder in (musicx.ASSET_DIR, musicx.PEAK_DIR, musicx.SPEC_DIR,
                       musicx.EXPORT_DIR / "separate" / "t1"):
            folder.mkdir(parents=True, exist_ok=True)

        referenced = musicx.ASSET_DIR / "keep.wav"
        referenced.write_bytes(b"x" * 100)
        musicx.execute(
            "INSERT OR REPLACE INTO assets(id, project_id, filename, path, play_path, created_at) "
            "VALUES(?, ?, ?, ?, '', ?)",
            ("keep", self.project["id"], "keep.wav", str(referenced), musicx.now_iso()),
        )

        old_orphan = musicx.ASSET_DIR / ("a" * 32 + ".wav")
        old_orphan.write_bytes(b"y" * 5000)
        stale = time.time() - 7 * 3600
        os.utime(old_orphan, (stale, stale))

        fresh_orphan = musicx.ASSET_DIR / ("b" * 32 + ".wav")
        fresh_orphan.write_bytes(b"z" * 3000)

        derived_orphan = musicx.EXPORT_DIR / "separate" / "t1" / "stem.wav"
        derived_orphan.write_bytes(b"d" * 2000)
        os.utime(derived_orphan, (stale, stale))

        stale_pcm = musicx.PEAK_DIR / "keep.pcm"
        stale_pcm.write_bytes(b"p" * 4000)
        os.utime(stale_pcm, (stale, stale))
        fresh_pcm = musicx.PEAK_DIR / "keep-fresh.pcm"
        fresh_pcm.write_bytes(b"f" * 1000)

        report = musicx.scan_storage(6.0, include_items=False)
        self.assertEqual(report["categories"]["assets"]["count"], 1)
        self.assertEqual(report["categories"]["derived"]["count"], 1)
        self.assertEqual(report["categories"]["pcm"]["count"], 1)
        self.assertEqual(report["usage"]["pcm"]["bytes"], 5000)

        result = musicx.cleanup_storage(["assets", "derived", "pcm"], 6.0)
        self.assertEqual(result["removed"], 3)
        self.assertTrue(referenced.exists())
        self.assertFalse(old_orphan.exists())
        self.assertTrue(fresh_orphan.exists())
        self.assertFalse(derived_orphan.exists())
        self.assertFalse(stale_pcm.exists())
        self.assertTrue(fresh_pcm.exists())

    def _restore_dirs(self, original):
        (musicx.ASSET_DIR, musicx.PEAK_DIR, musicx.SPEC_DIR, musicx.EXPORT_DIR) = original


if __name__ == "__main__":
    unittest.main()
