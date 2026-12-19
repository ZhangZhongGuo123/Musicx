"""模型目录管理接口 + 目录浏览接口测试。"""

from __future__ import annotations

import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.separation import models_registry as reg
from tests.test_api import ApiCase


class ModelRootsApiTest(ApiCase):
    def setUp(self):
        super().setUp()
        self.mtmp = Path(tempfile.mkdtemp(prefix="musicx-models-api-"))
        self.addCleanup(shutil.rmtree, self.mtmp, True)
        self.root_a = self.mtmp / "root_a"
        self.root_b = self.mtmp / "root_b"
        (self.root_a / "nested").mkdir(parents=True)
        self.root_b.mkdir(parents=True)
        (self.root_a / "a_model.onnx").write_bytes(b"x" * 16)
        (self.root_b / "sub1").mkdir()
        (self.root_b / "sub2").mkdir()
        patches = [
            patch.object(reg, "DATA_DIR", self.mtmp),
            patch.object(reg, "DB_PATH", self.mtmp / "models.db"),
            patch.object(
                reg,
                "default_roots",
                lambda: [{"path": str(self.root_a), "engine": "uvr", "source": "default"}],
            ),
        ]
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        reg.init()

    def test_models_status_exposes_enabled_flag(self):
        reg.scan()
        data = self.client.get("/api/models").get_json()
        root = next(item for item in data["roots"] if item["path"] == str(self.root_a.resolve()))
        self.assertTrue(root["enabled"])
        self.assertEqual(root["model_count"], 1)

    def test_patch_toggles_root_and_rescans(self):
        reg.scan()
        self.assertEqual(reg.status()["total"], 1)
        off = self.client.patch(
            "/api/models/roots", json={"path": str(self.root_a), "enabled": False}
        )
        self.assertEqual(off.status_code, 200, off.get_json())
        data = off.get_json()
        self.assertFalse(data["enabled"])
        status = data["status"]
        root = next(item for item in status["roots"] if item["path"] == str(self.root_a.resolve()))
        self.assertFalse(root["enabled"])
        self.assertEqual(status["total"], 0, "停用的目录不应继续贡献已索引模型")

        on = self.client.patch(
            "/api/models/roots", json={"path": str(self.root_a), "enabled": True}
        )
        self.assertEqual(on.status_code, 200)
        self.assertEqual(on.get_json()["status"]["total"], 1)

    def test_patch_unknown_root_is_404(self):
        res = self.client.patch(
            "/api/models/roots", json={"path": str(self.mtmp / "nope"), "enabled": False}
        )
        self.assertEqual(res.status_code, 404)

    def test_add_and_remove_user_root(self):
        added = self.client.post("/api/models/roots", json={"path": str(self.root_b), "engine": "any"})
        self.assertEqual(added.status_code, 200, added.get_json())
        status = added.get_json()["status"]
        entry = next(item for item in status["roots"] if item["path"] == str(self.root_b.resolve()))
        self.assertEqual(entry["source"], "user")
        self.assertTrue(entry["enabled"])

        removed = self.client.delete(
            "/api/models/roots", json={"path": str(self.root_b)}
        )
        self.assertEqual(removed.status_code, 200, removed.get_json())
        paths = [item["path"] for item in removed.get_json()["status"]["roots"]]
        self.assertNotIn(str(self.root_b.resolve()), paths)

    def test_add_root_rejects_missing_directory(self):
        res = self.client.post("/api/models/roots", json={"path": str(self.mtmp / "missing")})
        self.assertEqual(res.status_code, 400)

    def test_fs_dirs_lists_children_and_parent(self):
        data = self.client.get(f"/api/fs/dirs?path={self.root_b}").get_json()
        self.assertEqual(data["path"], str(self.root_b))
        self.assertEqual([item["name"] for item in data["dirs"]], ["sub1", "sub2"])
        self.assertEqual(data["parent"], str(self.mtmp))

        missing = self.client.get("/api/fs/dirs?path=" + str(self.mtmp / "nope"))
        self.assertEqual(missing.status_code, 400)

        roots = self.client.get("/api/fs/dirs").get_json()
        self.assertTrue(roots["dirs"], "空路径应返回磁盘 / 主目录等起点")
        self.assertEqual(roots["path"], "")


if __name__ == "__main__":
    unittest.main()
