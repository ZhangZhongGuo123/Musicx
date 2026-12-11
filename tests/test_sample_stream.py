"""采样点编辑的流式实现：内存占用恒定，写入值正确。

需要本机 ffmpeg；没有就跳过（其余测试不依赖它）。
"""

from __future__ import annotations

import array
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import app as musicx

FFMPEG = shutil.which("ffmpeg")


@unittest.skipUnless(FFMPEG, "需要 ffmpeg")
class SampleStreamTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-sample-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _make_stereo(self, seconds: float = 0.5, rate: int = 8000) -> Path:
        source = self.tmp / "source.wav"
        subprocess.run(
            [
                FFMPEG, "-v", "error", "-y",
                "-f", "lavfi", "-i",
                f"sine=frequency=440:sample_rate={rate}:duration={seconds}",
                "-ac", "2", "-c:a", "pcm_s16le", str(source),
            ],
            check=True,
        )
        return source

    def _decode_stereo(self, path: Path, rate: int) -> array.array:
        result = subprocess.run(
            [FFMPEG, "-v", "error", "-i", str(path), "-f", "f32le", "pipe:1"],
            check=True,
            capture_output=True,
        )
        values = array.array("f")
        values.frombytes(result.stdout)
        if sys.byteorder == "big":
            values.byteswap()
        return values

    def test_patch_hits_requested_frame_on_all_channels(self):
        rate = 8000
        source = self._make_stereo(rate=rate)
        target = self.tmp / "out.wav"
        index = 1234

        musicx.patch_sample_stream(str(source), target, rate, 2, index, 0.5)

        values = self._decode_stereo(target, rate)
        left = values[index * 2]
        right = values[index * 2 + 1]
        self.assertAlmostEqual(left, 0.5, places=2)
        self.assertAlmostEqual(right, 0.5, places=2)
        # 相邻采样不应被破坏
        self.assertLess(abs(values[index * 2 - 2]), 0.99)

    def test_negative_value_is_written(self):
        rate = 8000
        source = self._make_stereo(rate=rate)
        target = self.tmp / "negative.wav"

        musicx.patch_sample_stream(str(source), target, rate, 2, 100, -0.75)

        values = self._decode_stereo(target, rate)
        self.assertAlmostEqual(values[200], -0.75, places=2)

    def test_corrupt_source_fails_without_leaving_file(self):
        bad = self.tmp / "bad.wav"
        bad.write_bytes(b"not audio at all")
        target = self.tmp / "never.wav"
        with self.assertRaises(RuntimeError):
            musicx.patch_sample_stream(str(bad), target, 48000, 2, 0, 0.1)
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
