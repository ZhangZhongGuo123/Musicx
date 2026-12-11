"""processing.py 片段处理的回归测试（不真正调用 ffmpeg）。"""

from __future__ import annotations

import types
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.audio import processing


class ProcessArgsTest(unittest.TestCase):
    def test_builds_trim_and_chain(self):
        with patch.object(processing, "query_one", return_value={"path": "/tmp/a.wav"}), \
             patch.object(processing, "FFMPEG", "ffmpeg"):
            args = processing.process_args(
                {"asset_id": "a1", "src_in": 1.0, "src_out": 3.0},
                ["volume=2.0dB"],
                Path("/tmp/out.wav"),
            )
        command = " ".join(args)
        self.assertIn("atrim=start=1.000000:end=3.000000", command)
        self.assertIn("volume=2.0dB", command)
        self.assertTrue(args[0] == "ffmpeg")
        self.assertEqual(args[-1], str(Path("/tmp/out.wav")))

    def test_missing_asset_raises(self):
        with patch.object(processing, "query_one", return_value=None):
            with self.assertRaises(ValueError):
                processing.process_args({"asset_id": "x", "src_in": 0, "src_out": 1}, [], Path("/tmp/o.wav"))


class LoudnessTest(unittest.TestCase):
    def test_parses_last_valid_lufs(self):
        fake = types.SimpleNamespace(
            returncode=0,
            stderr="I: -30.0 LUFS\nI: -inf LUFS\nI: -14.5 LUFS\n",
        )
        with patch.object(processing.subprocess, "run", return_value=fake), \
             patch.object(processing, "FFMPEG", "ffmpeg"):
            value = processing.measure_lufs(
                {"src_in": 0.0, "src_out": 2.0},
                {"path": "/tmp/a.wav"},
            )
        self.assertAlmostEqual(value, -14.5, places=2)

    def test_returns_none_without_measurement(self):
        fake = types.SimpleNamespace(returncode=0, stderr="no loudness here")
        with patch.object(processing.subprocess, "run", return_value=fake):
            self.assertIsNone(
                processing.measure_lufs({"src_in": 0.0, "src_out": 1.0}, {"path": "/tmp/a.wav"})
            )


class FftTest(unittest.TestCase):
    def test_impulse_transforms_to_flat_spectrum(self):
        values = [1 + 0j, 0j, 0j, 0j]
        processing._fft(values)
        for item in values:
            self.assertAlmostEqual(item.real, 1.0, places=6)
            self.assertAlmostEqual(item.imag, 0.0, places=6)


if __name__ == "__main__":
    unittest.main()
