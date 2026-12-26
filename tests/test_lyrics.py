"""歌词解析模块 lyrics.py 的回归测试。"""

from __future__ import annotations

import unittest

import app as musicx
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


class LyricDurationTest(unittest.TestCase):
    """结束时间 / 持续时间：解析要保留、导出要尊重。"""

    def test_srt_parse_keeps_duration(self):
        text = (
            "1\n00:00:01,000 --> 00:00:03,500\n第一句\n\n"
            "2\n00:00:05,000 --> 00:00:06,000\n第二句\n"
        )
        parsed = lyrics.parse_lyrics_text(text)
        self.assertAlmostEqual(parsed["lines"][0]["duration"], 2.5)
        self.assertAlmostEqual(parsed["lines"][1]["duration"], 1.0)

    def test_duration_survives_lane_roundtrip(self):
        lanes = lyrics.parse_lyric_lanes(
            '[{"id": "l1", "name": "原文", "kind": "original", "offset_ms": 0, '
            '"lines": [{"time": 1.0, "text": "a", "duration": 2.5, "end": 3.5}]}]'
        )
        self.assertEqual(len(lanes), 1)
        self.assertAlmostEqual(lanes[0]["lines"][0]["duration"], 2.5)
        self.assertAlmostEqual(lanes[0]["lines"][0]["end"], 3.5)

    def test_end_without_duration_derives_it(self):
        lines = lyrics.parse_lyric_lines('[{"time": 2.0, "text": "a", "end": 4.25}]')
        self.assertAlmostEqual(lines[0]["duration"], 2.25)

    def test_srt_export_uses_explicit_duration(self):
        # 第二句在 20s 才开始，第一句自己只有 1s：不能一直挂到第二句
        data = lyric_data(
            [
                {"time": 1.0, "text": "短句", "duration": 1.0},
                {"time": 20.0, "text": "后面还有一句"},
            ],
            "srt",
        )
        text = lyrics.lyric_export_text(data, "srt")
        self.assertIn("00:00:01,000 --> 00:00:02,000", text)
        # 没有显式时长的句子仍沿用"到下一句为止"的旧行为
        self.assertIn("00:00:20,000 --> 00:00:24,000", text)

    def test_srt_export_end_without_duration(self):
        data = lyric_data([{"time": 1.0, "text": "只有结束", "end": 3.0}], "srt")
        text = lyrics.lyric_export_text(data, "srt")
        self.assertIn("00:00:01,000 --> 00:00:03,000", text)

    def test_txt_export_unaffected_by_duration(self):
        data = lyric_data([{"time": 1.0, "text": "一句", "duration": 9.0}], "txt")
        self.assertEqual(lyrics.lyric_export_text(data, "txt"), "一句")


class BinaryLyricGuardTest(unittest.TestCase):
    """加密/二进制歌词要明确拒绝，别解析成一堆乱码。"""

    def test_plain_lrc_is_not_binary(self):
        self.assertFalse(musicx._looks_binary_lyric("[00:01.00]第一句".encode("utf-8")))

    def test_srt_is_not_binary(self):
        text = "1\n00:00:01,000 --> 00:00:02,000\n第一句\n"
        self.assertFalse(musicx._looks_binary_lyric(text.encode("utf-8")))

    def test_utf16_with_bom_is_not_binary(self):
        # UTF-16 正文天然带 NUL，不能被误判
        raw = "[00:01.00]第一句".encode("utf-16")
        self.assertTrue(raw.count(b"\x00") > 0)
        self.assertFalse(musicx._looks_binary_lyric(raw))

    def test_gb18030_is_not_binary(self):
        self.assertFalse(musicx._looks_binary_lyric("[00:01.00]中文歌词".encode("gb18030")))

    def test_encrypted_krc_is_binary(self):
        raw = b"krc1" + bytes(range(0, 60)) + b"\xff\xfe\x00\x01"
        self.assertTrue(musicx._looks_binary_lyric(raw))

    def test_empty_file_is_not_binary(self):
        self.assertFalse(musicx._looks_binary_lyric(b""))


class MultiLaneFormatTest(unittest.TestCase):
    """LDDC 逐字 LRC / ASS / 双行 SRT 等多语言并行格式。"""

    def test_lddc_inline_word_lrc(self):
        text = (
            "[ti:secret base]\n"
            "[00:00.230]ki mi to na tsu [00:00.973]no o wa ri [00:04.170]\n"
            "[00:00.230]君と夏の終わり[00:04.170]\n"
            "[00:00.230]与你在夏末结束之时[00:04.170]\n"
            "[00:04.170]o o ki na [00:04.837]ki bo u [00:07.170]\n"
            "[00:04.170]大きな希望[00:07.170]\n"
            "[00:04.170]远大的希望[00:07.170]\n"
        )
        self.assertEqual(lyrics.detect_lyric_format(text), "lrc")
        result = lyrics.parse_lyrics_import(text)
        self.assertEqual([lane["kind"] for lane in result["lanes"]],
                         ["original", "transliteration", "translation"])
        translit = result["lanes"][1]["lines"][0]
        self.assertEqual(translit["text"], "ki mi to na tsu no o wa ri")
        self.assertAlmostEqual(translit["duration"], 3.94)
        self.assertEqual(translit["words"][0]["text"], "ki mi to na tsu ")
        self.assertAlmostEqual(translit["words"][0]["time"], 0.23)
        self.assertAlmostEqual(translit["words"][0]["duration"], 0.743)
        self.assertEqual(result["lanes"][0]["lines"][0]["text"], "君と夏の終わり")

    def test_ass_style_and_karaoke(self):
        text = (
            "[Script Info]\nTitle: secret base\n"
            "[V4+ Styles]\nFormat: Name, Fontname\n"
            "Style: orig,Arial\nStyle: roma,Arial\nStyle: ts,Arial\n"
            "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
            "Dialogue: 0,00:00:00.23,00:00:04.17,orig,,0,0,0,,{\\kf35}君{\\kf15}と{\\kf50}夏\n"
            "Dialogue: 0,00:00:00.23,00:00:04.17,ts,,0,0,0,,与你在夏末\n"
        )
        self.assertEqual(lyrics.detect_lyric_format(text), "ass")
        result = lyrics.parse_lyrics_import(text)
        self.assertEqual([lane["kind"] for lane in result["lanes"]], ["original", "translation"])
        orig = result["lanes"][0]["lines"][0]
        self.assertEqual(orig["text"], "君と夏")
        self.assertAlmostEqual(orig["duration"], 3.94)
        self.assertEqual([word["text"] for word in orig["words"]], ["君", "と", "夏"])
        self.assertAlmostEqual(orig["words"][1]["time"], 0.58)
        self.assertAlmostEqual(orig["words"][1]["duration"], 0.15)
        self.assertAlmostEqual(orig["words"][2]["time"], 0.73)

    def test_srt_two_lines_split_to_lanes(self):
        text = (
            "1\n00:00:00,230 --> 00:00:04,170\n君と夏の終わり\n与你在夏末结束之时\n\n"
            "2\n00:00:04,170 --> 00:00:07,170\n大きな希望\n远大的希望\n"
        )
        result = lyrics.parse_lyrics_import(text)
        self.assertEqual([lane["kind"] for lane in result["lanes"]], ["original", "translation"])
        self.assertEqual(len(result["lanes"][0]["lines"]), 2)
        self.assertEqual(result["lanes"][1]["lines"][0]["text"], "与你在夏末结束之时")

    def test_words_survive_lane_roundtrip(self):
        lanes = lyrics.parse_lyric_lanes(
            '[{"id":"l1","name":"原文","kind":"original","offset_ms":0,"lines":'
            '[{"time":1.0,"text":"ab","duration":2.0,"words":'
            '[{"text":"a","time":1.0,"duration":0.8},{"text":"b","time":1.8,"duration":1.2}]}]}]'
        )
        self.assertEqual(len(lanes[0]["lines"][0]["words"]), 2)
        self.assertAlmostEqual(lanes[0]["lines"][0]["words"][1]["time"], 1.8)

    def test_export_keeps_lane_order(self):
        data = lyric_data([], "srt", lanes=[
            {"id": "a", "name": "原文", "kind": "original", "offset_ms": 0,
             "lines": [{"time": 0.23, "text": "君と夏の終わり"}]},
            {"id": "b", "name": "音译", "kind": "transliteration", "offset_ms": 0,
             "lines": [{"time": 0.23, "text": "ki mi to na tsu"}]},
            {"id": "c", "name": "翻译", "kind": "translation", "offset_ms": 0,
             "lines": [{"time": 0.23, "text": "与你在夏末"}]},
        ])
        text = lyrics.lyric_export_text(data, "srt")
        self.assertIn("君と夏の終わり\nki mi to na tsu\n与你在夏末", text)

    def test_metadata_fragment_is_filtered(self):
        text = (
            "[00:00.000]secret [00:00.006]base [00:00.012]~ [00:00.018]ZONE [00:00.024]song "
            "[00:00.030]name [00:00.036]ver [00:00.042]x [00:00.048]y [00:00.054]z [00:00.060]\n"
            "[00:00.551]君 [00:00.973]と [00:04.170]\n"
            "[00:00.551]这个有你的夏天[00:02.645]\n"
        )
        result = lyrics.parse_lyrics_import(text)
        self.assertTrue(all("secretbase" not in lane["lines"][0]["text"] if lane["lines"] else True
                            for lane in result["lanes"]))


if __name__ == "__main__":
    unittest.main()
