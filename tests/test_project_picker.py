"""工程选择页的路由、最近工程与空状态回归测试（不触碰真实 data/ 目录）。"""

from __future__ import annotations

import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path

import app as musicx


class PickerCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-picker-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        source = sqlite3.connect(musicx.DB_PATH)
        target = sqlite3.connect(self.tmp / "test.db")
        with target:
            source.backup(target)
        source.close()
        target.close()
        self._original_db = musicx.DB_PATH
        musicx.DB_PATH = self.tmp / "test.db"
        self.addCleanup(self._restore_db)
        musicx.init_db()
        musicx.execute("DELETE FROM app_state WHERE key = 'recent_project_ids'")
        # 临时库复制自真实库时可能尚未标记首次配置完成，这里统一置为已完成
        musicx.execute(
            "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, '{\"done\": true}')",
            (musicx.SETUP_STATE_KEY,),
        )
        self.client = musicx.app.test_client()
        self.client.environ_base["HTTP_ORIGIN"] = "http://localhost"

    def _restore_db(self):
        musicx.DB_PATH = self._original_db


class PickerRoutesTest(PickerCase):
    def test_setup_gate_redirects_picker_and_editor(self):
        original_key = musicx.SETUP_STATE_KEY
        saved = musicx.query_one(
            "SELECT value FROM app_state WHERE key = ?", (original_key,)
        )
        musicx.execute("DELETE FROM app_state WHERE key = ?", (original_key,))
        try:
            for route in ("/", "/projects", "/editor"):
                response = self.client.get(route)
                self.assertEqual(response.status_code, 302)
                self.assertEqual(response.headers["Location"], "/setup")
                response.close()
        finally:
            if saved is not None:
                musicx.execute(
                    "INSERT INTO app_state(key, value) VALUES(?, ?)",
                    (original_key, saved["value"]),
                )

    def test_root_redirects_to_picker_and_editor_is_reachable(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers["Location"], "/projects")
        response.close()
        for route in ("/projects", "/editor"):
            page = self.client.get(route)
            self.assertEqual(page.status_code, 200)
            self.assertIn(b"MUSICX", page.data)
            page.close()

    def test_picker_and_editor_pages_are_not_cached(self):
        for route in ("/projects", "/editor"):
            response = self.client.get(route)
            self.assertIn("no-store", response.headers.get("Cache-Control", ""))
            response.close()


class PickerProjectsApiTest(PickerCase):
    def test_recent_projects_follow_activation_order(self):
        first = self.client.post("/api/projects", json={"name": "工程 A"}).get_json()["project"]
        second = self.client.post("/api/projects", json={"name": "工程 B"}).get_json()["project"]
        self.client.post(f"/api/projects/{first['id']}/activate")
        data = self.client.get("/api/projects").get_json()
        self.assertEqual([item["id"] for item in data["recent_projects"]],
                         [first["id"], second["id"]])
        self.assertEqual(data["active_project_id"], first["id"])
        all_ids = {item["id"] for item in data["projects"]}
        self.assertTrue({first["id"], second["id"]}.issubset(all_ids))
        self.assertTrue(all(item.get("created_at") for item in data["projects"]))

    def test_empty_project_list_does_not_auto_create(self):
        musicx.execute("DELETE FROM projects")
        musicx.execute("DELETE FROM app_state WHERE key = 'current_project_id'")
        data = self.client.get("/api/projects").get_json()
        self.assertEqual(data["projects"], [])
        self.assertEqual(data["recent_projects"], [])
        self.assertIsNone(data["active_project_id"])
        self.assertEqual(musicx.query_one("SELECT COUNT(*) AS total FROM projects")["total"], 0)

        created = self.client.post("/api/projects", json={"name": "第一个工程"})
        self.assertEqual(created.status_code, 201)
        data = self.client.get("/api/projects").get_json()
        self.assertEqual(len(data["projects"]), 1)
        self.assertEqual(data["recent_projects"][0]["name"], "第一个工程")

    def test_deleted_project_removed_from_recent_and_restore_active(self):
        created = self.client.post("/api/projects", json={"name": "待删工程"}).get_json()["project"]
        removed = self.client.delete(f"/api/projects/{created['id']}")
        self.assertEqual(removed.status_code, 200)
        data = self.client.get("/api/projects").get_json()
        self.assertNotIn(created["id"], [item["id"] for item in data["recent_projects"]])
        self.assertIsNotNone(data["active_project_id"])
        self.assertIn(data["active_project_id"], [item["id"] for item in data["projects"]])
