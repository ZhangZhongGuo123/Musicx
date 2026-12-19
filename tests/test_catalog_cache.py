"""模型目录（pymss 官方目录）的磁盘缓存：TTL 内复用、重启可读、force 才重跑子进程。"""

from __future__ import annotations

import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.core import status_cache
from musicx.separation import separation
from musicx.separation.separation import PYMSS_MODELS


class PymssCatalogCacheTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-catalog-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self._prev = status_cache._file()
        status_cache.configure(self.tmp / "status_cache.json")
        self.addCleanup(lambda: status_cache.configure(self._prev))

        self.models_dir = self.tmp / "models"
        self.models_dir.mkdir()
        self.fake_python = self.tmp / "python.exe"
        self.fake_python.write_bytes(b"")
        self.calls: list[list[str]] = []
        self.rows = [
            {
                "name": "Demo-Model.pth",
                "relpath": "group1/Demo-Model.pth",
                "size_bytes": 2048,
                "supported": True,
                "model_type": "vr",
                "secondary_category_cn": "修复 / 降噪",
                "primary_category_cn": "修复",
                "target_stem": "vocals",
            }
        ]
        patches = [
            patch.object(
                separation, "pymss_paths", lambda: (self.fake_python, self.models_dir)
            ),
            patch.object(separation, "_venv_script", lambda *a, **k: None),
            patch.object(separation, "_run_json_command", side_effect=self._json),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def _json(self, args, timeout=120):
        self.calls.append(list(args))
        return [dict(row) for row in self.rows]

    def test_catalog_cached_in_memory_and_across_restart(self):
        first = separation.pymss_catalog()
        self.assertEqual(len(first), 1)
        self.assertEqual(len(self.calls), 1)
        self.assertIn("list", self.calls[0])
        self.assertIn("--json", self.calls[0])
        self.assertFalse(first[0]["cached"])
        self.assertEqual(first[0]["target_stems"], ["vocals"])

        separation.pymss_catalog()
        self.assertEqual(len(self.calls), 1, "TTL 内不应再起 pymss 子进程")

        # 模拟重启进程：清空内存缓存，只保留磁盘文件
        status_cache.configure(self.tmp / "status_cache.json")
        third = separation.pymss_catalog()
        self.assertEqual(len(third), 1)
        self.assertEqual(len(self.calls), 1, "重启后应直接读磁盘缓存")

        forced = separation.pymss_catalog(force=True)
        self.assertEqual(len(forced), 1)
        self.assertEqual(len(self.calls), 2, "force=True 才重新跑 pymss list")

    def test_invalidate_refreshes_cached_flags_without_subprocess(self):
        separation.pymss_catalog()
        status_cache.store("pymss", {"available": True, "models": []})
        target = self.models_dir / "group1" / "Demo-Model.pth"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"w")

        separation.invalidate_model_catalog("pymss")

        self.assertEqual(len(self.calls), 1, "下载完模型后不应重跑 pymss list")
        catalog = separation.pymss_catalog()
        self.assertTrue(catalog[0]["cached"], "目录条目 cached 应就地翻成 True")
        self.assertIsNotNone(status_cache.peek("pymss"))

    def test_pymss_model_info_matches_curated_id_via_normalized_catalog(self):
        spec = PYMSS_MODELS[0]
        catalog = {spec["id"] + ".pth": {"cached": True, "size": 1234, "supported": True}}
        items = separation.pymss_model_info(self.models_dir, catalog)
        hit = next(item for item in items if item["id"] == spec["id"])
        self.assertTrue(hit["cached"], "内置 id 无扩展名，应按归一化名匹配到目录条目")
        self.assertEqual(hit["size"], 1234)

    def test_pymss_model_info_falls_back_to_local_scan_without_catalog(self):
        spec = PYMSS_MODELS[0]
        target = self.models_dir / "x" / (spec["id"].lower() + ".pth")
        target.parent.mkdir(parents=True)
        target.write_bytes(b"w")
        items = separation.pymss_model_info(self.models_dir, {})
        hit = next(item for item in items if item["id"] == spec["id"])
        self.assertTrue(hit["cached"])


if __name__ == "__main__":
    unittest.main()
