"""separation.py 纯逻辑部分的回归测试（不启动子进程）。"""

from __future__ import annotations

import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.separation import separation


class StemNamingTest(unittest.TestCase):
    def test_vocals_and_instrumental(self):
        self.assertEqual(separation.uvr_stem_for(Path("song_(Vocals)_model.wav")), ("vocals", "人声"))
        self.assertEqual(
            separation.uvr_stem_for(Path("song_(Instrumental)_model.wav")),
            ("instrumental", "伴奏"),
        )

    def test_unknown_falls_back_to_other(self):
        stem, label = separation.uvr_stem_for(Path("song_stem_9.wav"))
        self.assertEqual((stem, label), ("other", "其他"))

    def test_53_stem_model_names_are_distinct(self):
        """mvsep_mega_model_bs_roformer_53_stems_v1 的真实输出全部精确识别。"""
        names = [
            "accordion", "acoustic-guitar", "back-vocal", "banjo", "bass", "bassoon",
            "bells", "bowed_strings", "brass", "cello", "clarinet", "congas",
            "digital-piano", "dobro", "double-bass", "drums", "electric-guitar",
            "flute", "french-horn", "glockenspiel", "guitar", "harmonica", "harp",
            "harpsichord", "hh", "keys", "kick", "lead-vocal", "mandolin", "marimba",
            "oboe", "organ", "percussion", "piano", "saxophone", "sitar", "snare",
            "strings", "synth", "tambourine", "timpani", "toms", "triangle",
            "trombone", "trumpet", "tuba", "ukulele", "viola", "violin", "vocal",
            "wind-chimes", "wind", "woodwind",
        ]
        self.assertEqual(len(names), 53)
        results = [separation.uvr_stem_for(Path(f"867c10bf_{name}.wav")) for name in names]
        self.assertEqual(len(set(results)), 53, "53 个 stem 必须各有独立角色与标签")
        self.assertEqual(results[0], ("accordion", "手风琴"))
        self.assertEqual(results[2], ("backing", "和声"))
        self.assertEqual(results[7], ("bowed_strings", "弓弦乐"))
        self.assertEqual(results[24], ("hihat", "踩镲"))
        self.assertEqual(results[27], ("lead", "主唱"))
        self.assertEqual(results[37], ("strings", "弦乐"))
        self.assertEqual(results[49], ("vocals", "人声"))
        self.assertEqual(results[50], ("wind_chimes", "风铃"))
        self.assertEqual(results[52], ("woodwind", "木管"))
        self.assertNotIn("其他", [label for _stem, label in results])


class StemRepairTest(unittest.TestCase):
    """历史 53 轨工程被压成「其他 / 其他_4 / 贝斯_6」后的命名修复。"""

    def _make_db(self, tmp: Path):
        import sqlite3
        from musicx.core import db

        path = tmp / "repair.db"
        conn = db.connect(path)
        with conn:
            conn.executescript(db.SCHEMA)
            conn.execute(
                "INSERT INTO projects(id, name, created_at) VALUES(98, '星茶会', '2026-01-01')"
            )
            conn.execute(
                "INSERT INTO tracks(id, project_id, name, position) "
                "VALUES('t0', 98, '轨道 1', 0)"
            )
            # 父轨上的源素材 + 三条被压扁的分轨（真实路径仍是 stem 名）
            for asset_id, filename, stored_role in (
                ("src", "星茶会 - 灰澈.flac", ""),
                ("a1", "星茶会 - 灰澈_其他.wav", "other"),
                ("a2", "星茶会 - 灰澈_其他.wav", "other_4"),
                ("a3", "星茶会 - 灰澈_贝斯.wav", "bass_6"),
            ):
                conn.execute(
                    "INSERT INTO assets(id, project_id, filename, path, duration, "
                    "sample_rate, channels, stem_role, origin, created_at) "
                    "VALUES(?, 98, ?, ?, 10, 44100, 2, ?, 'pymss', '2026-01-01')",
                    (asset_id, filename, str(tmp / f"{asset_id}_raw.wav"), stored_role),
                )
            # 覆盖真实磁盘路径：修复只看 asset.path 的文件名
            for asset_id, real_name in (
                ("a1", "867c10bf_accordion.wav"),
                ("a2", "867c10bf_acoustic-guitar.wav"),
                ("a3", "867c10bf_bassoon.wav"),
            ):
                actual = tmp / real_name
                actual.write_bytes(b"")
                conn.execute(
                    "UPDATE assets SET path = ? WHERE id = ?", (str(actual), asset_id)
                )
            for index, asset_id in enumerate(("a1", "a2", "a3"), start=1):
                conn.execute(
                    "INSERT INTO tracks(id, project_id, name, position, parent_id) "
                    "VALUES(?, 98, '其他', ?, 't0')",
                    (f"t{index}", index),
                )
                conn.execute(
                    "INSERT INTO clips(id, track_id, asset_id, name, start, src_out) "
                    "VALUES(?, ?, ?, '星茶会 - 灰澈_其他', 0, 10)",
                    (f"c{index}", f"t{index}", asset_id),
                )
            conn.execute(
                "INSERT INTO separations(id, project_id, source_asset_id, engine, model, stems, created_at) "
                "VALUES('s1', 98, 'src', 'pymss', 'mvsep_mega_model_bs_roformer_53_stems_v1.ckpt', ?, '2026-01-01')",
                (
                    '[{"stem":"other","label":"其他","asset_id":"a1","name":"星茶会 - 灰澈_其他.wav"},'
                    '{"stem":"other_4","label":"其他","asset_id":"a2","name":"星茶会 - 灰澈_其他.wav"},'
                    '{"stem":"bass_6","label":"贝斯","asset_id":"a3","name":"星茶会 - 灰澈_贝斯.wav"}]',
                ),
            )
        return conn

    def test_repair_restores_real_stem_names_and_is_idempotent(self):
        import json
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            conn = self._make_db(Path(tmp))
            try:
                self.assertEqual(separation._repair_separation_stems(conn), 1)
                assets = {
                    row["id"]: row
                    for row in conn.execute("SELECT * FROM assets WHERE project_id = 98")
                }
                self.assertEqual(assets["a1"]["stem_role"], "accordion")
                self.assertEqual(assets["a1"]["filename"], "星茶会 - 灰澈_手风琴.wav")
                self.assertEqual(assets["a2"]["stem_role"], "acoustic_guitar")
                self.assertEqual(assets["a2"]["filename"], "星茶会 - 灰澈_原声吉他.wav")
                self.assertEqual(assets["a3"]["stem_role"], "bassoon")
                self.assertEqual(assets["a3"]["filename"], "星茶会 - 灰澈_巴松管.wav")
                tracks = {
                    row["id"]: row["name"]
                    for row in conn.execute("SELECT id, name FROM tracks WHERE project_id = 98")
                }
                self.assertEqual(tracks["t1"], "手风琴")
                self.assertEqual(tracks["t2"], "原声吉他")
                self.assertEqual(tracks["t3"], "巴松管")
                self.assertEqual(tracks["t0"], "轨道 1")
                clips = {
                    row["track_id"]: row["name"]
                    for row in conn.execute("SELECT track_id, name FROM clips")
                }
                self.assertEqual(clips["t1"], "星茶会 - 灰澈_手风琴")
                stems = json.loads(
                    conn.execute("SELECT stems FROM separations WHERE id = 's1'").fetchone()["stems"]
                )
                self.assertEqual([item["stem"] for item in stems], ["accordion", "acoustic_guitar", "bassoon"])
                self.assertEqual(stems[0]["name"], "星茶会 - 灰澈_手风琴.wav")
                self.assertEqual(separation._repair_separation_stems(conn), 0)
            finally:
                conn.close()


class ModelListTest(unittest.TestCase):
    def test_demucs_models_have_signatures(self):
        ids = [item["id"] for item in separation.DEMUCS_MODELS]
        self.assertEqual(len(ids), len(set(ids)))
        for item in separation.DEMUCS_MODELS:
            self.assertTrue(item["signatures"], item["id"])
            self.assertTrue(item["label"])

    def test_uvr_and_vocal_models_are_unique(self):
        for models in (separation.UVR_MODELS, separation.VOCAL_SPLIT_MODELS):
            ids = [item["id"] for item in models]
            self.assertEqual(len(ids), len(set(ids)))
            for item in models:
                self.assertTrue(
                    item["id"].endswith((".onnx", ".ckpt", ".pth")), item["id"]
                )
                self.assertTrue(item.get("group") or item.get("engine"))

    def test_pymss_models_are_unique(self):
        ids = [item["id"] for item in separation.PYMSS_MODELS]
        self.assertEqual(len(ids), len(set(ids)))
        for item in separation.PYMSS_MODELS:
            self.assertTrue(item["label"])
            self.assertTrue(item.get("group"))


class CatalogEncodingTest(unittest.TestCase):
    """模型目录的中文分类不能被 GBK 控制台编码弄成乱码。"""

    def test_gbk_output_is_decoded_without_mojibake(self):
        text = "卡拉OK/和声 · 人声/伴奏"
        self.assertEqual(separation._decode_output(text.encode("gbk")), text)

    def test_utf8_output_is_preferred(self):
        text = "人声/伴奏 · 四轨分离"
        self.assertEqual(separation._decode_output(text.encode("utf-8")), text)


class RemixArgsTest(unittest.TestCase):
    def test_builds_mix_command(self):
        fake_rows = {"a1": {"path": "/tmp/a.wav"}, "a2": {"path": "/tmp/b.wav"}}

        def fake_query(sql, args=()):
            return fake_rows.get(args[0])

        stems = [
            {"stem": "vocals", "asset_id": "a1"},
            {"stem": "instrumental", "asset_id": "a2"},
        ]
        with patch.object(separation, "query_one", side_effect=fake_query), \
             patch.object(separation, "FFMPEG", "ffmpeg"):
            args = separation.remix_args(stems, {"vocals": 0.5}, Path("/tmp/out.wav"))

        command = " ".join(args)
        self.assertIn("-i /tmp/a.wav", command)
        self.assertIn("-i /tmp/b.wav", command)
        self.assertIn("volume=0.5000", command)
        self.assertIn("amix=inputs=2", command)

    def test_missing_asset_raises(self):
        with patch.object(separation, "query_one", return_value=None):
            with self.assertRaises(ValueError):
                separation.remix_args([{"stem": "vocals", "asset_id": "x"}], {}, Path("/tmp/o.wav"))


class RemixSerializeTest(unittest.TestCase):
    def test_serialize_remix(self):
        row = {
            "id": "r1",
            "source_asset_id": "a1",
            "engine": "uvr",
            "model": "m.onnx",
            "stems": '[{"stem": "vocals", "asset_id": "s1"}]',
            "gains": '{"vocals": 0.8}',
            "mix_asset_id": "m1",
        }
        data = separation.serialize_remix(row)
        self.assertEqual(data["id"], "r1")
        self.assertEqual(data["stems"][0]["stem"], "vocals")
        self.assertAlmostEqual(data["gains"]["vocals"], 0.8)


if __name__ == "__main__":
    unittest.main()
