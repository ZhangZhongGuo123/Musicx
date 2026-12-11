"""render.py 渲染命令拼装的回归测试（纯函数，不碰数据库）。"""

from __future__ import annotations

import unittest
from pathlib import Path

from musicx.audio import render

PROJECT = {
    "id": 1,
    "sample_rate": 48000,
    "channels": 2,
    "bit_depth": 16,
}


def track(track_id="t1", *, solo=False, muted=False, eq=None):
    return {
        "id": track_id,
        "project_id": 1,
        "name": track_id,
        "volume": 1.0,
        "muted": muted,
        "solo": solo,
        "eq": eq or "[]",
    }


def clip(asset_id="a1", track_id="t1", **overrides):
    data = {
        "asset_id": asset_id,
        "asset_path": f"/tmp/{asset_id}.wav",
        "track_id": track_id,
        "src_in": 0.0,
        "src_out": 2.0,
        "start": 0.0,
        "gain": 1.0,
        "fade_in": 0.0,
        "fade_out": 0.0,
        "envelope": "[]",
    }
    data.update(overrides)
    return data


def compose(tracks, clips, **options):
    return render.compose_render(
        project=PROJECT,
        tracks=tracks,
        clips=clips,
        target=Path("/tmp/out.wav"),
        options=options or None,
        ffmpeg="ffmpeg",
    )


class ComposeRenderTest(unittest.TestCase):
    def test_single_clip(self):
        result = compose([track()], [clip()])
        self.assertEqual(result["clip_count"], 1)
        command = result["command"]
        self.assertIn("anull", command)
        self.assertNotIn("amix", command)
        self.assertIn("atrim=start=0.000000:end=2.000000", command)

    def test_two_assets_are_mixed(self):
        result = compose(
            [track()],
            [clip("a1", start=0.0), clip("a2", start=1.0)],
        )
        self.assertEqual(result["clip_count"], 2)
        self.assertIn("amix=inputs=2", result["command"])
        self.assertEqual(result["command"].count("-i "), 2)

    def test_same_asset_is_split(self):
        result = compose(
            [track()],
            [clip("a1", start=0.0), clip("a1", start=3.0)],
        )
        self.assertIn("asplit=2", result["command"])
        self.assertEqual(result["command"].count("-i "), 1)

    def test_muted_and_solo_tracks(self):
        muted = compose([track("t1", muted=True)], [clip()])
        self.assertEqual(muted["clip_count"], 0)

        selected = compose(
            [track("t1", muted=True), track("t2", solo=True)],
            [clip("a1", "t1"), clip("a2", "t2")],
        )
        self.assertEqual(selected["clip_count"], 1)

    def test_empty_timeline(self):
        self.assertEqual(compose([], [])["clip_count"], 0)
        self.assertEqual(compose([track()], [])["clip_count"], 0)

    def test_mix_has_no_hidden_limiter(self):
        # 实时播放（Web Audio）里没有母带限幅，导出也不能偷偷加：
        # 否则同一时间线会随片段数变化而变小 0.45dB、峰值被压。
        single = compose([track()], [clip()])
        mixed = compose([track()], [clip("a1", start=0.0), clip("a2", start=1.0)])
        for result in (single, mixed):
            self.assertNotIn("alimiter", result["command"])

    def test_codec_arguments(self):
        result = compose([track()], [clip()], format="mp3", bitrate=192)
        self.assertIn("libmp3lame", result["command"])
        self.assertIn("192k", result["command"])

        flac = compose([track()], [clip()], format="flac", bit_depth=24)
        self.assertIn("sample_fmt s32", flac["command"])


class CommandFormatTest(unittest.TestCase):
    def test_quote_arg(self):
        self.assertEqual(render.quote_arg("plain"), "plain")
        self.assertEqual(render.quote_arg("a b"), '"a b"')
        self.assertEqual(render.quote_arg("C:/x.wav"), '"C:/x.wav"')

    def test_format_command(self):
        command = render.format_command(["ffmpeg", "-i", "C:/a b.wav"])
        self.assertEqual(command, 'ffmpeg -i "C:/a b.wav"')


if __name__ == "__main__":
    unittest.main()
