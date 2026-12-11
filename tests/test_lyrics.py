"""歌词解析模块 lyrics.py 的回归测试。"""

from __future__ import annotations

import unittest

from musicx.lyrics import lyrics


def lyric_data(lines, fmt="lrc", **extra):
    data = {
        "title": "测试歌",
        "artist": "",
        "album": "",
        "offset_ms": 0,
        "export_format": fmt,
        "lines": lines,
        "lanes": [],
    }
    data.update(extra)
    return data


class LyricParseTest(unittest.TestCase):
    def test_srt_parse(self):
        text = "1\n00:00:01,500 --> 00:00:03,000\n第一句\n\n2\n00:00:04,000 --> 00:00:05,000\n第二句\n"
        parsed = lyrics.parse_lyrics_text(text)
        self.assertEqual(len(parsed["lines"]), 2)
        self.assertAlmostEqual(parsed["lines"][0]["time"], 1.5)
        self.assertEqual(parsed["lines"][0]["text"], "第一句")

    def test_credit_lines_are_filtered(self):
        parsed = lyrics.parse_lyrics_text(
            "[00:00.50]作词 : 某人\n[00:01.00]真正的第一句\n[00:02.00]第二句\n"
        )
        texts = [line["text"] for line in parsed["lines"]]
        self.assertEqual(texts, ["真正的第一句", "第二句"])

    def test_empty_and_invalid_input(self):
        self.assertEqual(lyrics.parse_lyrics_text("")["lines"], [])
        # 没有时间标签的行保留为“未定时”，供 TXT 歌词使用
        untimed = lyrics.parse_lyrics_text("完全没有时间标签的一段话")["lines"]
        self.assertEqual(len(untimed), 1)
        self.assertIsNone(untimed[0]["time"])

    def test_detect_format(self):
        self.assertEqual(lyrics.detect_lyric_format("[00:01.00]a"), "lrc")
        self.assertEqual(
            lyrics.detect_lyric_format("1\n00:00:01,000 --> 00:00:02,000\na"), "srt"
        )


class LyricExportTest(unittest.TestCase):
    def test_srt_export(self):
        text = lyrics.lyric_export_text(
            lyric_data([{"time": 1.5, "text": "第一句"}], "srt"), "srt"
        )
        self.assertIn("00:00:01,500 -->", text)
        self.assertIn("第一句", text)

    def test_filename_is_sanitized(self):
        name = lyrics._lyrics_filename({"title": 'a/b:c*"d'}, "lrc")
        self.assertEqual(name, "a_b_c_d.lrc")


class LyricLaneTest(unittest.TestCase):
    def test_split_lanes_detects_translation(self):
        lines = []
        for index in range(10):
            moment = float(index * 2)
            lines.append({"time": moment, "text": f"原文 {index}"})
            lines.append({"time": moment, "text": f"translation {index}"})
        lanes = lyrics.split_lyric_lanes(lines)
        self.assertEqual(len(lanes), 2)
        self.assertEqual(lanes[0]["name"], "原文")
        self.assertEqual(lanes[1]["name"], "翻译")
        self.assertEqual(len(lanes[0]["lines"]), 10)
        self.assertEqual(len(lanes[1]["lines"]), 10)

    def test_split_lanes_keeps_single_lane(self):
        lines = [{"time": float(i), "text": f"第 {i} 句"} for i in range(5)]
        lanes = lyrics.split_lyric_lanes(lines)
        self.assertEqual(len(lanes), 1)
        self.assertEqual(lanes[0]["kind"], "original")


if __name__ == "__main__":
    unittest.main()
