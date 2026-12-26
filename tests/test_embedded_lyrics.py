"""内嵌字幕自动填充歌词轨：真实 ffmpeg 合成 MKV/MP4 走 /api/assets 导入。

需要 ffmpeg + ffprobe 才能合成与探测；缺失时跳过媒体用例。
"""

from __future__ import annotations

import io
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path

import app as musicx
from musicx.lyrics import embedded as embedded_module
from tests import fixtures

FFMPEG_READY = fixtures.ffmpeg_available()

ASS_TEXT = """[Script Info]
Title: 内嵌字幕测试
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: orig,Default,20
Style: ts,Default,20

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.23,0:00:04.17,orig,,0,0,0,,{\\kf74}君{\\kf17}と{\\kf80}夏{\\kf200}の{\\kf60}終{\\kf80}わ{\\kf30}り
Dialogue: 0,0:00:00.23,0:00:04.17,ts,,0,0,0,,与你在夏末结束之时
"""

SRT_TEXT = """1
00:00:00,230 --> 00:00:02,170
君と夏の終わり
与你在夏末结束之时

2
00:00:02,170 --> 00:00:04,170
大きな希望
远大的希望
"""


class EmbeddedSubtitleUnitTest(unittest.TestCase):
    def test_missing_file_probe_and_extract_return_empty(self):
        tmp = Path(tempfile.mkdtemp(prefix="musicx-emb-unit-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        missing = tmp / "nope.mkv"
        self.assertEqual(embedded_module.list_subtitle_streams(missing), [])
        self.assertEqual(
            embedded_module.extract_subtitle_text(
                missing, {"order": 0, "codec": "ass"}
            ),
            "",
        )
        self.assertEqual(
            embedded_module.extract_subtitle_text(
                missing, {"order": 0, "codec": "hdmv_pgs_subtitle"}
            ),
            "",
            "位图字幕不尝试转文本",
        )


@unittest.skipUnless(FFMPEG_READY, "需要 ffmpeg 与 ffprobe")
class EmbeddedSubtitleUploadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-emb-upload-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        source = sqlite3.connect(musicx.DB_PATH)
        target = sqlite3.connect(self.tmp / "test.db")
        with target:
            source.backup(target)
        source.close()
        target.close()

        assets = self.tmp / "assets"
        peaks = self.tmp / "peaks"
        spec = self.tmp / "spectra"
        for folder in (assets, peaks, spec):
            folder.mkdir(parents=True, exist_ok=True)

        self._orig = {
            "db": musicx.DB_PATH,
            "asset": musicx.ASSET_DIR,
            "peak": musicx.PEAK_DIR,
            "spec": musicx.SPEC_DIR,
            "media_asset": musicx.media.ASSET_DIR,
            "media_spec": musicx.media.SPEC_DIR,
            "peaks": musicx.waveform_cache.PEAK_DIR,
        }
        musicx.DB_PATH = self.tmp / "test.db"
        musicx.ASSET_DIR = assets
        musicx.PEAK_DIR = peaks
        musicx.SPEC_DIR = spec
        musicx.media.configure(
            assets, spec, musicx.FFMPEG, lambda: musicx.DB_PATH
        )
        musicx.waveform_cache.configure(peaks, musicx.FFMPEG, musicx.FFPROBE)
        self.addCleanup(self._restore)
        musicx.init_db()

        self.project = musicx.create_project("内嵌字幕测试")
        musicx.set_active_project(self.project["id"])
        self.client = musicx.app.test_client()
        self.client.environ_base["HTTP_ORIGIN"] = "http://localhost"

    def _restore(self):
        musicx.DB_PATH = self._orig["db"]
        musicx.ASSET_DIR = self._orig["asset"]
        musicx.PEAK_DIR = self._orig["peak"]
        musicx.SPEC_DIR = self._orig["spec"]
        musicx.media.configure(
            self._orig["media_asset"],
            self._orig["media_spec"],
            musicx.FFMPEG,
            lambda: musicx.DB_PATH,
        )
        musicx.waveform_cache.configure(
            self._orig["peaks"], musicx.FFMPEG, musicx.FFPROBE
        )

    def _build_media(self, name: str, sub_path: Path, subtitle_codec: str, language: str = "jpn") -> Path:
        out = self.tmp / name
        subprocess.run(
            [
                musicx.FFMPEG,
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=5",
                "-i",
                str(sub_path),
                "-map",
                "0:a",
                "-map",
                "1:s",
                "-c:a",
                "aac",
                "-c:s",
                subtitle_codec,
                "-metadata:s:s:0",
                f"language={language}",
                str(out),
            ],
            check=True,
            capture_output=True,
        )
        return out

    def _upload(self, path: Path):
        return self.client.post(
            "/api/assets",
            data={"file": (io.BytesIO(path.read_bytes()), path.name)},
            content_type="multipart/form-data",
        )

    def test_embedded_ass_mkv_fills_lyrics_lanes_and_words(self):
        ass = self.tmp / "subs.ass"
        ass.write_text(ASS_TEXT, encoding="utf-8-sig")
        mkv = self._build_media("embedded-ass.mkv", ass, "ass")

        response = self._upload(mkv)
        self.assertEqual(response.status_code, 201, response.get_json())
        asset = response.get_json()
        summary = asset.get("embedded_lyrics") or {}
        self.assertTrue(summary.get("saved"), summary)
        self.assertEqual(summary.get("lines"), 2)

        lyrics = self.client.get("/api/lyrics").get_json()
        kinds = [lane["kind"] for lane in lyrics["lanes"]]
        self.assertIn("original", kinds)
        self.assertIn("translation", kinds)
        words = sum(
            len(line.get("words") or [])
            for lane in lyrics["lanes"]
            for line in lane["lines"]
        )
        self.assertGreaterEqual(words, 3, "ASS 的 {\\kf} 逐字时间应保留")
        self.assertTrue(any(line["text"].strip() for line in lyrics["lines"]))

        # 原视频已被抽音轨流程替换为音频，内嵌字幕在删除前已抽取
        stored = musicx.query_one(
            "SELECT path FROM assets WHERE id = ?", (asset["id"],)
        )
        self.assertTrue(Path(stored["path"]).exists())

    def test_embedded_srt_mp4_does_not_overwrite_existing_lyrics(self):
        existing = self.client.put(
            "/api/lyrics",
            json={
                "title": "已有歌词",
                "lanes": [
                    {
                        "kind": "original",
                        "name": "原文",
                        "lines": [{"time": 1.0, "text": "已有歌词不要覆盖"}],
                    }
                ],
            },
        )
        self.assertEqual(existing.status_code, 200)

        srt = self.tmp / "subs.srt"
        srt.write_text(SRT_TEXT, encoding="utf-8-sig")
        mp4 = self._build_media("embedded-srt.mp4", srt, "mov_text", "chi")

        response = self._upload(mp4)
        self.assertEqual(response.status_code, 201, response.get_json())
        summary = response.get_json().get("embedded_lyrics") or {}
        self.assertFalse(summary.get("saved"), "已有歌词时不能覆盖")
        self.assertEqual(summary.get("lines"), 4)

        lyrics = self.client.get("/api/lyrics").get_json()
        self.assertEqual(lyrics["title"], "已有歌词")
        self.assertEqual(
            [line["text"] for line in lyrics["lines"]],
            ["已有歌词不要覆盖"],
        )

    def test_embedded_srt_mp4_fills_empty_project_lanes(self):
        srt = self.tmp / "subs.srt"
        srt.write_text(SRT_TEXT, encoding="utf-8-sig")
        mp4 = self._build_media("embedded-srt.mp4", srt, "mov_text", "chi")

        response = self._upload(mp4)
        self.assertEqual(response.status_code, 201, response.get_json())
        summary = response.get_json().get("embedded_lyrics") or {}
        self.assertTrue(summary.get("saved"), summary)
        self.assertEqual(summary.get("lines"), 4)
        kinds = [lane["kind"] for lane in summary.get("lanes") or []]
        self.assertIn("original", kinds)
        self.assertIn("translation", kinds)

        lyrics = self.client.get("/api/lyrics").get_json()
        self.assertEqual(len(lyrics["lanes"]), 2)
        self.assertEqual(
            sum(len(lane["lines"]) for lane in lyrics["lanes"]), 4
        )


if __name__ == "__main__":
    unittest.main()
