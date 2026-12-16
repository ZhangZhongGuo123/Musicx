"""PyMSS 模型缓存判断与下载命令的回归测试。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.separation import separation


class PymssDownloadArgsTest(unittest.TestCase):
    def test_download_args_order(self):
        args = separation.pymss_download_args(
            Path("/env/Scripts/python.exe"), Path("/models/pymss"), "UVR-DeNoise-Lite.pth"
        )
        self.assertIn("download", args)
        self.assertLess(args.index("download"), args.index("--model-dir"))
        self.assertEqual(args[args.index("--model-dir") + 1], str(Path("/models/pymss")))
        self.assertEqual(args[-1], "UVR-DeNoise-Lite.pth")


class PymssModelCachedTest(unittest.TestCase):
    CATALOG = [
        {
            "id": "UVR-DeNoise-Lite.pth",
            "download_files": ["legacy_vr/vr_denoise/UVR-DeNoise-Lite.pth"],
            "cached": False,
        }
    ]

    def test_uses_relpath_for_exact_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            models = Path(tmp)
            with patch.object(separation, "pymss_catalog", return_value=self.CATALOG):
                self.assertFalse(separation.pymss_model_cached(models, "UVR-DeNoise-Lite.pth"))
                target = models / "legacy_vr" / "vr_denoise" / "UVR-DeNoise-Lite.pth"
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"w")
                self.assertTrue(separation.pymss_model_cached(models, "UVR-DeNoise-Lite.pth"))

    def test_matches_curated_id_without_extension(self):
        with tempfile.TemporaryDirectory() as tmp:
            models = Path(tmp)
            target = models / "legacy_vr" / "vr_denoise" / "UVR-DeNoise-Lite.pth"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"w")
            with patch.object(separation, "pymss_catalog", return_value=self.CATALOG):
                # 前端内置列表的 id 没有扩展名，归一化后应命中同一条目
                self.assertTrue(separation.pymss_model_cached(models, "UVR-DeNoise-Lite"))

    def test_falls_back_to_filename_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            models = Path(tmp)
            (models / "custom").mkdir()
            (models / "custom" / "MyModel.ckpt").write_bytes(b"x")
            with patch.object(separation, "pymss_catalog", return_value=[]):
                self.assertTrue(separation.pymss_model_cached(models, "MyModel.ckpt"))
                self.assertFalse(separation.pymss_model_cached(models, "Other.ckpt"))

    def test_empty_name_is_never_cached(self):
        self.assertFalse(separation.pymss_model_cached(Path("/nowhere"), ""))


if __name__ == "__main__":
    unittest.main()
