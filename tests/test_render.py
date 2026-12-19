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

    def test_range_outside_timeline_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "循环区间"):
            compose(
                [track()],
                [clip()],
                range_start=3.0,
                range_end=4.0,
            )

    def test_mix_has_no_hidden_limiter(self):
        # 实时播放（Web Audio）里没有母带限幅，导出也不能偷偷加：
        # 否则同一时间线会随片段数变化而变小 0.45dB、峰值被压。
        single = compose([track()], [clip()])
        mixed = compose([track()], [clip("a1", start=0.0), clip("a2", start=1.0)])
        for result in (single, mixed):
            self.assertNotIn("alimiter", result["command"])

    def test_track_eq_shelf_matches_web_audio_slope(self):
        # Web Audio 的搁架固定 S=1（等价 Q≈0.7071）；FFmpeg 默认 width=0.5 会明显更钝，
        # 导出必须显式写 w，播放和导出曲线才一致。
        from musicx.audio.audio import eq_filters_for_bands, parse_track_eq

        bands = parse_track_eq(
            '[{"type":"lowshelf","freq":80,"gain":6,"q":0.7},'
            '{"type":"peaking","freq":1000,"gain":3,"q":1.2},'
            '{"type":"highshelf","freq":12000,"gain":-4,"q":0.7}]'
        )
        filters = eq_filters_for_bands(bands, lambda name: True)
        self.assertEqual(filters, [
            "lowshelf=f=80.0:g=6.0:w=0.7071",
            "equalizer=f=1000.0:t=q:w=1.20:g=3.0",
            "highshelf=f=12000.0:g=-4.0:w=0.7071",
        ])

    def test_track_eq_filters_include_cutoffs_notches_and_bypass(self):
        from musicx.audio.audio import eq_filters_for_bands, parse_track_eq

        bands = parse_track_eq(
            '[{"type":"highpass","freq":80,"slope":24},'
            '{"type":"lowpass","freq":16000,"slope":48},'
            '{"type":"notch","freq":1000,"q":4},'
            '{"type":"bandpass","freq":500,"q":2},'
            '{"type":"peaking","freq":2000,"gain":8,"enabled":false}]'
        )
        filters = eq_filters_for_bands(bands, lambda _name: True)
        self.assertEqual(filters, [
            "highpass=f=80.0:t=q:w=0.541196:p=2",
            "highpass=f=80.0:t=q:w=1.306563:p=2",
            "lowpass=f=16000.0:t=q:w=0.509796:p=2",
            "lowpass=f=16000.0:t=q:w=0.601345:p=2",
            "lowpass=f=16000.0:t=q:w=0.899976:p=2",
            "lowpass=f=16000.0:t=q:w=2.562915:p=2",
            "bandreject=f=1000.0:t=q:w=4.00",
            "bandpass=f=500.0:t=q:w=2.00",
        ])

    def test_track_eq_reports_missing_cutoff_filter(self):
        from musicx.audio.audio import eq_filters_for_bands

        with self.assertRaisesRegex(ValueError, "缺少 highpass 滤镜"):
            eq_filters_for_bands([{
                "type": "highpass",
                "freq": 80,
                "gain": 0,
                "q": 0.7,
                "slope": 12,
            }])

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
