"""模型扫描目录管理：启用/停用、添加/移除、按目录统计模型数量。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.separation import models_registry as reg


class ModelRootsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-roots-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, True))
        self.db = self.tmp / "models.db"
        self.root_a = self.tmp / "root_a"
        self.root_b = self.tmp / "root_b"
        self.extra = self.tmp / "extra"
        for folder, name in (
            (self.root_a / "sub", "a_model.onnx"),
            (self.root_b, "b_model.onnx"),
            (self.extra / "deep", "c_model.ckpt"),
        ):
            folder.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(b"x" * 32)
        self.defaults = [
            {"path": str(self.root_a), "engine": "uvr", "source": "default"},
            {"path": str(self.root_b), "engine": "uvr", "source": "default"},
        ]
        for patcher in (
            patch.object(reg, "DATA_DIR", self.tmp),
            patch.object(reg, "DB_PATH", self.db),
            patch.object(reg, "default_roots", lambda: [dict(item) for item in self.defaults]),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        reg.init()

    def _root(self, status, path):
        return next(item for item in status["roots"] if item["path"] == str(path.resolve()))

    def test_scan_indexes_enabled_roots_and_counts_per_root(self):
        result = reg.scan()
        self.assertEqual(result["models"], 2)
        status = reg.status()
        self.assertEqual(status["total"], 2)
        a = self._root(status, self.root_a)
        b = self._root(status, self.root_b)
        self.assertTrue(a["enabled"])
        self.assertEqual(a["model_count"], 1)
        self.assertEqual(b["model_count"], 1)
        self.assertTrue(a["exists"])

    def test_disabling_root_excludes_it_from_next_scan(self):
        reg.scan()
        reg.set_root_enabled(str(self.root_a), False)
        reg.scan()
        status = reg.status()
        self.assertEqual(status["total"], 1)
        a = self._root(status, self.root_a)
        self.assertFalse(a["enabled"])
        self.assertEqual(a["model_count"], 0)

    def test_add_root_enables_and_counts(self):
        reg.scan()
        item = reg.add_root(str(self.extra), "any")
        self.assertTrue(item["enabled"])
        reg.scan()
        status = reg.status()
        extra = self._root(status, self.extra)
        self.assertEqual(extra["source"], "user")
        self.assertEqual(extra["engine"], "any")
        self.assertEqual(extra["model_count"], 1)
        self.assertEqual(status["total"], 3)

    def test_add_root_after_disable_reenables_it(self):
        reg.set_root_enabled(str(self.root_a), False)
        reg.add_root(str(self.root_a), "uvr")
        self.assertTrue(reg.root_entry(str(self.root_a))["enabled"])

    def test_remove_root_clears_pref_and_files_on_rescan(self):
        reg.add_root(str(self.extra), "uvr")
        reg.scan()
        self.assertTrue(reg.remove_root(str(self.extra)))
        reg.scan()
        status = reg.status()
        self.assertNotIn(str(self.extra.resolve()), [item["path"] for item in status["roots"]])
        self.assertEqual(status["total"], 2)
        self.assertFalse(reg.remove_root(str(self.root_a)), "内置目录不在 model_roots 表里，不能移除")

    def test_root_entry_tolerates_different_path_spelling(self):
        entry = reg.root_entry(str(self.root_a / ".." / self.root_a.name))
        self.assertIsNotNone(entry)
        self.assertEqual(entry["path"], str(self.root_a.resolve()))


if __name__ == "__main__":
    unittest.main()
