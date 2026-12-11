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
