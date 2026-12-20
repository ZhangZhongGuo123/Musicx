"""B 站链接解析、登录态与 yt-dlp 参数的单元测试。"""

from __future__ import annotations

import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.features import bilibili, downloader


class BilibiliParseTest(unittest.TestCase):
    def test_share_text_with_short_link(self):
        raw = "【【猫和老鼠】名场面合集】 https://b23.tv/AbCd123 复制此链接，打开哔哩哔哩"
        info = bilibili.normalize_input(raw, resolve=False)
        self.assertTrue(info["bilibili"])
        self.assertEqual(info["kind"], "short")
        self.assertEqual(info["id"], "AbCd123")
        self.assertEqual(info["url"], "https://b23.tv/AbCd123")

    def test_bare_bv_and_full_url_strip_tracking(self):
        for raw in (
            "BV1GJ411x7h7",
            "【MV】 https://www.bilibili.com/video/BV1GJ411x7h7?spm_id_from=333.337&vd_source=abc#reply",
            "https://www.bilibili.com/video/BV1GJ411x7h7/",
        ):
            info = bilibili.normalize_input(raw, resolve=False)
            self.assertEqual(info["kind"], "video", raw)
            self.assertEqual(info["id"], "BV1GJ411x7h7")
            self.assertEqual(info["url"], "https://www.bilibili.com/video/BV1GJ411x7h7/")

    def test_mobile_link_keeps_part_number(self):
        info = bilibili.normalize_input(
            "https://m.bilibili.com/video/BV1GJ411x7h7?p=3&share_source=copy_web",
            resolve=False,
        )
        self.assertEqual(info["url"], "https://www.bilibili.com/video/BV1GJ411x7h7/?p=3")
        self.assertEqual(info["part"], 3)

    def test_av_ep_ss_ids(self):
        self.assertEqual(
            bilibili.normalize_input("av170001", resolve=False)["url"],
            "https://www.bilibili.com/video/av170001/",
        )
        self.assertEqual(
            bilibili.normalize_input("ep395211", resolve=False)["url"],
            "https://www.bilibili.com/bangumi/play/ep395211",
        )
        info = bilibili.normalize_input(
            "https://www.bilibili.com/bangumi/play/ss12345?from=search",
            resolve=False,
        )
        self.assertEqual(info["kind"], "bangumi")
        self.assertEqual(info["url"], "https://www.bilibili.com/bangumi/play/ss12345")

    def test_other_url_and_unicode_direct_link(self):
        info = bilibili.normalize_input("https://example.com/歌曲.mp3", resolve=False)
        self.assertFalse(info["bilibili"])
        self.assertEqual(info["url"], "https://example.com/歌曲.mp3")
        info2 = bilibili.normalize_input("https://soundcloud.com/foo/bar", resolve=False)
        self.assertEqual(info2["kind"], "other")

    def test_invalid_input(self):
        for raw in ("", "   ", "随便一段文字", "ftp://example.com/a.mp3"):
            with self.assertRaises(ValueError, msg=raw):
                bilibili.normalize_input(raw, resolve=False)

    def test_short_link_resolved_to_canonical_video(self):
        with patch.object(
            bilibili,
            "resolve_short",
            return_value="https://m.bilibili.com/video/BV1GJ411x7h7?p=2&share_source=x",
        ) as mocked:
            info = bilibili.normalize_input("https://b23.tv/abc")
        mocked.assert_called_once()
        self.assertEqual(info["kind"], "video")
        self.assertEqual(info["url"], "https://www.bilibili.com/video/BV1GJ411x7h7/?p=2")

    def test_other_bilibili_page_kept_as_is(self):
        raw = "https://www.bilibili.com/watchlater/#/list"
        info = bilibili.normalize_input(raw, resolve=False)
        self.assertEqual(info["kind"], "page")
        self.assertTrue(info["bilibili"])

    def test_friendly_error_mapping(self):
        self.assertIn("大会员", bilibili.friendly_error("ERROR: you have to become a premium member"))
        self.assertIn("登录", bilibili.friendly_error("This video is only available for registered users"))
        self.assertIn("地区", bilibili.friendly_error("The uploader has not made this video available in your country"))
        self.assertEqual(bilibili.friendly_error("some unknown failure"), "")


class BilibiliAuthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.auth_path = root / "bilibili_auth.json"
        self.legacy_path = root / "legacy_auth.json"
        self.nav = {"logged_in": True, "uname": "测试用户", "vip": True}
        for patcher in (
            patch.object(bilibili, "auth_file", return_value=self.auth_path),
            patch.object(bilibili, "legacy_auth_files", return_value=[self.legacy_path]),
            patch.object(bilibili, "_nav_info", side_effect=lambda cookie: dict(self.nav)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        bilibili._AUTH_CACHE.update(at=0.0, info=None)

    def test_legacy_cookie_is_reused(self):
        self.legacy_path.write_text(json.dumps({"cookie": "SESSDATA=abc"}), encoding="utf-8")
        status = bilibili.auth_status(force=True)
        self.assertTrue(status["logged_in"])
        self.assertTrue(status["vip"])
        self.assertEqual(status["source"], "yutto-gui")
        self.assertEqual(bilibili.cookie_string(), "SESSDATA=abc")

    def test_save_and_logout_tombstone_blocks_legacy(self):
        self.legacy_path.write_text(json.dumps({"cookie": "SESSDATA=abc"}), encoding="utf-8")
        bilibili.save_auth("SESSDATA=xyz; bili_jct=tok", "测试用户")
        self.assertEqual(bilibili.auth_status(force=True)["source"], "musicx")
        bilibili.logout()
        # 退出后即使旧下载器里还有 Cookie，也按未登录处理
        self.assertFalse(bilibili.auth_status(force=True)["logged_in"])
        self.assertEqual(bilibili.cookie_string(), "")

    def test_expired_cookie_flagged(self):
        bilibili.save_auth("SESSDATA=old", "测试用户")
        self.nav = {"logged_in": False, "code": -101}
        status = bilibili.auth_status(force=True)
        self.assertFalse(status["logged_in"])
        self.assertTrue(status.get("expired"))

    def test_cookie_file_netscape_format(self):
        with tempfile.TemporaryDirectory() as d:
            path = bilibili.write_cookie_file(
                "SESSDATA=abc; bili_jct=xyz; DedeUserID=42", Path(d)
            )
            text = path.read_text(encoding="utf-8")
        self.assertIn("# Netscape HTTP Cookie File", text)
        self.assertIn(".bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tabc", text)
        self.assertIn("\tDedeUserID\t42", text)

    def test_qr_generate_and_poll_success(self):
        with patch.object(
            bilibili,
            "_http_json",
            return_value={"data": {"url": "https://example.com/qr", "qrcode_key": "KEY123"}},
        ):
            qr = bilibili.qr_generate()
        self.assertTrue(qr["ok"])
        self.assertEqual(qr["key"], "KEY123")
        self.assertIn("<svg", qr["svg"])

        poll_payload = {
            "data": {
                "code": 0,
                "url": "https://www.bilibili.com/?SESSDATA=sess%2C1&DedeUserID=7&bili_jct=jct&foo=bar",
            }
        }
        with patch.object(bilibili, "_http_json", return_value=poll_payload):
            polled = bilibili.qr_poll("KEY123")
        self.assertEqual(polled["code"], 0)
        self.assertEqual(polled["uname"], "测试用户")
        saved = json.loads(self.auth_path.read_text(encoding="utf-8"))
        self.assertIn("SESSDATA=sess%2C1", saved["cookie"])
        self.assertIn("bili_jct=jct", saved["cookie"])
        self.assertNotIn("foo=bar", saved["cookie"])

    @unittest.skipUnless(os.name == "posix", "文件权限收紧仅在 POSIX 上生效")
    def test_saved_auth_file_is_private(self):
        # 已存在的宽权限文件也要被收紧，不能只在新建时设 0600
        self.auth_path.write_text("{}", encoding="utf-8")
        os.chmod(self.auth_path, 0o644)

        bilibili.save_auth("SESSDATA=secret; bili_jct=tok", "测试用户")

        self.assertEqual(stat.S_IMODE(self.auth_path.stat().st_mode), 0o600)
        self.assertIn("SESSDATA=secret", self.auth_path.read_text(encoding="utf-8"))

    @unittest.skipUnless(os.name == "posix", "文件权限收紧仅在 POSIX 上生效")
    def test_cookie_file_is_private(self):
        with tempfile.TemporaryDirectory() as d:
            path = bilibili.write_cookie_file(
                "SESSDATA=abc; bili_jct=xyz; DedeUserID=42", Path(d)
            )
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertIn("SESSDATA\tabc", path.read_text(encoding="utf-8"))

    def test_qr_poll_waiting_and_expired(self):
        with patch.object(bilibili, "_http_json", return_value={"data": {"code": 86101}}):
            self.assertEqual(bilibili.qr_poll("k")["message"], "等待扫码")
        with patch.object(bilibili, "_http_json", return_value={"data": {"code": 86038}}):
            self.assertIn("过期", bilibili.qr_poll("k")["message"])


class DownloaderArgsTest(unittest.TestCase):
    def test_bilibili_args_keep_chinese_title_and_cookie(self):
        with tempfile.TemporaryDirectory() as d:
            info = {"url": "https://www.bilibili.com/video/BV1GJ411x7h7/", "bilibili": True}
            args = downloader.build_args(Path("py"), Path(d), info=info, cookie="SESSDATA=abc")
            cookies = Path(args[args.index("--cookies") + 1])
            self.assertTrue(cookies.exists())
            self.assertIn("SESSDATA\tabc", cookies.read_text(encoding="utf-8"))
        self.assertIn("%(title).80s.%(ext)s", args[args.index("-o") + 1])
        self.assertIn("--progress", args)
        self.assertNotIn("--restrict-filenames", args)
        self.assertNotIn("--trim-filenames", args)
        self.assertEqual(args[-1], info["url"])

    def test_non_bilibili_args_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            info = {"url": "https://example.com/a.mp3", "bilibili": False}
            args = downloader.build_args(Path("py"), Path(d), info=info, cookie="")
        self.assertIn("--restrict-filenames", args)
        self.assertNotIn("--cookies", args)
        self.assertEqual(args[-1], "https://example.com/a.mp3")


if __name__ == "__main__":
    unittest.main()
