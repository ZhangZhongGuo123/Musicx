"""效果机架接口 + 撤销历史的交互测试。"""

from __future__ import annotations

import unittest
from unittest.mock import patch

import app as musicx
from tests.test_api import ApiCase


class RackHistoryTest(ApiCase):
    def test_undo_restores_rack_and_source(self):
        clip = self._create_clip()
        rack = '[{"operation": "gain", "params": {"db": 3}, "bypass": false}]'
        musicx.execute(
            "UPDATE clips SET rack = ?, rack_source_id = ? WHERE id = ?",
            (rack, self.asset["id"], clip["id"]),
        )
        # 触发一次会入栈的编辑：快照里应该带着机架
        patched = self.client.patch(f"/api/clips/{clip['id']}", json={"gain": 0.8})
        self.assertEqual(patched.status_code, 200)
        musicx.execute(
            "UPDATE clips SET rack = '', rack_source_id = '' WHERE id = ?", (clip["id"],)
        )

        undone = self.client.post("/api/undo")
        self.assertEqual(undone.status_code, 200)
        row = musicx.query_one(
            "SELECT rack, rack_source_id FROM clips WHERE id = ?", (clip["id"],)
        )
        self.assertIn("gain", row["rack"], "撤销后机架必须回来")
        self.assertEqual(row["rack_source_id"], self.asset["id"])

    def test_auto_apply_pushes_only_one_snapshot_per_clip(self):
        clip = self._create_clip()
        project_id = self.project["id"]
        before = len(musicx._history.get(project_id, {}).get("undo", []))
        fake = {
            "clip": {
                **clip,
                "rack": [{"operation": "gain", "params": {"db": 1}, "bypass": False}],
            },
            "asset": {"id": self.asset["id"], "name": "x.wav"},
            "reverted": False,
            "command": "",
            "elapsed": 0.1,
        }
        steps = [{"operation": "gain", "params": {"db": 1}, "bypass": False}]
        with patch.object(musicx, "apply_clip_rack", return_value=fake):
            for _ in range(3):
                response = self.client.post(
                    f"/api/clips/{clip['id']}/rack", json={"steps": steps}
                )
                self.assertEqual(response.status_code, 200, response.get_json())

        after = len(musicx._history.get(project_id, {}).get("undo", []))
        self.assertEqual(after - before, 1, "连续自动应用只应记录一次撤销入口")

    def test_rack_endpoint_rejects_bad_payload(self):
        clip = self._create_clip()
        response = self.client.post(f"/api/clips/{clip['id']}/rack", json={"steps": "nope"})
        self.assertEqual(response.status_code, 400)

    def test_rack_endpoint_404_for_unknown_clip(self):
        response = self.client.post("/api/clips/not-a-clip/rack", json={"steps": []})
        self.assertEqual(response.status_code, 404)


if __name__ == "__main__":
    unittest.main()
