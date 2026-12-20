"""B 站登录与链接导入接口测试。"""

from __future__ import annotations

import unittest
from unittest.mock import patch

import app as musicx
from tests.test_api import ApiCase


class BilibiliApiTest(ApiCase):
    def test_from_url_accepts_share_text_and_normalizes(self):
        with (
            patch.object(musicx, "_start_feature_task") as start,
            # 这里验证的是链接规整与任务派发，不要求本机真的装了 yt-dlp
            patch.object(musicx.downloader, "status", return_value={"available": True}),
        ):
            start.return_value = {"task_id": "t1"}
            res = self.client.post(
                "/api/assets/from-url",
                json={"url": "【标题】 https://www.bilibili.com/video/BV1GJ411x7h7?p=2&spm_id_from=333 分享"},
            )
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["task_id"], "t1")
        args = start.call_args[0]
        self.assertIs(args[1], musicx._url_import_worker)
        self.assertEqual(args[2][0], "https://www.bilibili.com/video/BV1GJ411x7h7/?p=2")
        self.assertEqual(args[2][1], self.project["id"])

    def test_from_url_accepts_bare_bv_and_short_link_without_network(self):
        for raw, expected in (
            ("BV1GJ411x7h7", "https://www.bilibili.com/video/BV1GJ411x7h7/"),
            ("https://b23.tv/AbCd123", "https://b23.tv/AbCd123"),
            ("ep395211", "https://www.bilibili.com/bangumi/play/ep395211"),
        ):
            with (
                patch.object(musicx, "_start_feature_task") as start,
                patch.object(
                    musicx.downloader, "status", return_value={"available": True}
                ),
            ):
                start.return_value = {"task_id": "t"}
                res = self.client.post("/api/assets/from-url", json={"url": raw})
            self.assertEqual(res.status_code, 200, res.get_json())
            self.assertEqual(start.call_args[0][2][0], expected, raw)
            self.assertEqual(start.call_args[0][2][1], self.project["id"], raw)

    def test_from_url_rejects_non_link_text(self):
        res = self.client.post("/api/assets/from-url", json={"url": "随便一段话"})
        self.assertEqual(res.status_code, 400)
        self.assertIn("链接", res.get_json()["error"])

    def test_from_url_requires_ytdlp(self):
        with patch.object(musicx.downloader, "status", return_value={"available": False}):
            res = self.client.post(
                "/api/assets/from-url", json={"url": "https://b23.tv/AbCd123"}
            )
        self.assertEqual(res.status_code, 400)
        self.assertIn("yt-dlp", res.get_json()["error"])

    def test_bilibili_auth_qr_poll_logout_endpoints(self):
        with patch.object(
            musicx.bilibili,
            "auth_status",
            return_value={"logged_in": False, "uname": "", "vip": False, "source": ""},
        ):
            res = self.client.get("/api/bilibili/auth")
        self.assertEqual(res.status_code, 200)
        self.assertFalse(res.get_json()["logged_in"])

        with patch.object(
            musicx.bilibili,
            "qr_generate",
            return_value={"ok": True, "key": "K1", "svg": "<svg></svg>"},
        ):
            res = self.client.get("/api/bilibili/login/qr")
        self.assertEqual(res.get_json()["key"], "K1")
        self.assertIn("<svg", res.get_json()["svg"])

        with patch.object(
            musicx.bilibili,
            "qr_poll",
            return_value={"code": 86101, "message": "等待扫码"},
        ) as polled:
            res = self.client.get("/api/bilibili/login/poll?key=K1")
        self.assertEqual(res.get_json()["message"], "等待扫码")
        polled.assert_called_once_with("K1")

        res = self.client.get("/api/bilibili/login/poll")
        self.assertEqual(res.get_json()["code"], -1)

        with patch.object(musicx.bilibili, "logout") as logout:
            res = self.client.post("/api/bilibili/logout")
        self.assertEqual(res.status_code, 200)
        logout.assert_called_once()


if __name__ == "__main__":
    unittest.main()
