"""轨道层级后端行为：子轨紧跟主轨、整组移动、复制、分离分轨落在主轨下方。"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import app as musicx
from musicx.separation import separation
from tests.test_api import ApiCase


class TrackHierarchyTest(ApiCase):
    def setUp(self):
        super().setUp()
        self.t = musicx.query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position, rowid",
            (self.project["id"],),
        )
        self.assertGreaterEqual(len(self.t), 4)

    def _ordered(self):
        return musicx.query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position, rowid",
            (self.project["id"],),
        )

    def _ids(self):
        return [row["id"] for row in self._ordered()]

    def test_setting_parent_moves_child_below_parent_block(self):
        t1, t2, t3, t4 = [row["id"] for row in self.t[:4]]
        # 把最后一条挂到最后一条之前的 t1 下 → 紧跟 t1
        res = self.client.patch(f"/api/tracks/{t4}", json={"parent_id": t1})
        self.assertEqual(res.status_code, 200, res.get_json())
        self.assertEqual(self._ids()[:4], [t1, t4, t2, t3])
        self.assertEqual(self._ordered()[1]["parent_id"], t1)

        # 再把 t3 挂到 t1 下 → 追加在 t1 现有子轨 t4 后面
        res = self.client.patch(f"/api/tracks/{t3}", json={"parent_id": t1})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self._ids()[:4], [t1, t4, t3, t2])

    def test_move_parent_moves_children_as_block(self):
        t1, t2, t3, t4 = [row["id"] for row in self.t[:4]]
        self.assertEqual(self.client.patch(f"/api/tracks/{t2}", json={"parent_id": t1}).status_code, 200)
        self.assertEqual(self._ids()[:4], [t1, t2, t3, t4])

        # 父轨带子轨整组下移，越过 t3 这一组
        res = self.client.post(f"/api/tracks/{t1}/move", json={"direction": "down"})
        self.assertEqual(res.status_code, 200, res.get_json())
        self.assertEqual(self._ids()[:4], [t3, t1, t2, t4])

        res = self.client.post(f"/api/tracks/{t1}/move", json={"direction": "up"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self._ids()[:4], [t1, t2, t3, t4])

        # 已在最上方还上移 → 400
        res = self.client.post(f"/api/tracks/{t1}/move", json={"direction": "up"})
        self.assertEqual(res.status_code, 400)

    def test_child_moves_only_among_siblings(self):
        t1, t2, t3, t4 = [row["id"] for row in self.t[:4]]
        self.client.patch(f"/api/tracks/{t2}", json={"parent_id": t1})
        self.client.patch(f"/api/tracks/{t3}", json={"parent_id": t1})
        # 顺序：t1, t2, t3, t4
        self.assertEqual(self._ids()[:4], [t1, t2, t3, t4])

        self.assertEqual(
            self.client.post(f"/api/tracks/{t3}/move", json={"direction": "up"}).status_code, 200
        )
        self.assertEqual(self._ids()[:4], [t1, t3, t2, t4], "子轨交换只发生在兄弟之间")

        # 子轨上移时不会跨出父轨：把 t2 上移到最先后再上移应 400
        self.client.post(f"/api/tracks/{t2}/move", json={"direction": "up"})
        self.assertEqual(self._ids()[:4], [t1, t2, t3, t4])
        res = self.client.post(f"/api/tracks/{t2}/move", json={"direction": "up"})
        self.assertEqual(res.status_code, 400, "不能把子轨挪出父轨")
        self.assertEqual(self._ids()[:4], [t1, t2, t3, t4])

    def test_duplicate_lands_after_whole_subtree(self):
        t1, t2, t3, t4 = [row["id"] for row in self.t[:4]]
        self.client.patch(f"/api/tracks/{t2}", json={"parent_id": t1})
        res = self.client.post(f"/api/tracks/{t1}/duplicate")
        self.assertEqual(res.status_code, 201, res.get_json())
        copy_id = res.get_json()["id"]
        self.assertEqual(self._ids()[:5], [t1, t2, copy_id, t3, t4])

    def test_place_stems_creates_child_tracks_right_below_main(self):
        t1, t2, t3, t4 = [row["id"] for row in self.t[:4]]
        clip = {"track_id": t2, "start": 1.5}
        asset = {"project_id": self.project["id"]}
        found = [("vocals", "人声", Path("a.wav")), ("inst", "伴奏", Path("b.wav"))]
        new_assets = [
            {"id": "stem-a", "name": "歌_人声.wav", "duration": 3.0},
            {"id": "stem-b", "name": "歌_伴奏.wav", "duration": 3.0},
        ]
        placed = separation._place_stem_tracks(clip, asset, found, new_assets, True)
        self.assertEqual(placed, 2)
        rows = self._ordered()
        self.assertEqual([r["id"] for r in rows[:6]][:2], [t1, t2])
        self.assertEqual([r["name"] for r in rows[2:4]], ["人声", "伴奏"])
        self.assertTrue(all(r["parent_id"] == t2 for r in rows[2:4]))
        self.assertEqual([r["id"] for r in rows[4:6]], [t3, t4], "主轨后面的其他轨道顺延")

        # 再分离一次：新分轨追加在已有子轨之后，仍属于 t2
        placed = separation._place_stem_tracks(
            clip,
            asset,
            [("other", "其他", Path("c.wav"))],
            [{"id": "stem-c", "name": "歌_其他.wav", "duration": 3.0}],
            True,
        )
        self.assertEqual(placed, 1)
        rows = self._ordered()
        self.assertEqual([r["name"] for r in rows[2:5]], ["人声", "伴奏", "其他"])
        self.assertTrue(all(r["parent_id"] == t2 for r in rows[2:5]))

        clips = musicx.query_all(
            "SELECT * FROM clips WHERE track_id = ?",
            (rows[2]["id"],),
        )
        self.assertEqual(len(clips), 1)
        self.assertAlmostEqual(float(clips[0]["start"]), 1.5)

    def test_place_false_or_empty_assets_is_noop(self):
        self.assertEqual(separation._place_stem_tracks({}, {"project_id": self.project["id"]}, [], [], False), 0)
        self.assertEqual(separation._place_stem_tracks({}, {"project_id": self.project["id"]}, [], [], True), 0)


if __name__ == "__main__":
    unittest.main()
