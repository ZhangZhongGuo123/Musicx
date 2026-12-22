"""频谱缓存单元测试：尺寸约定、FFmpeg 生成、后台预热状态机。

与前端 `static/js/timeline.js` 的 `spectrumPreviewSize` 共用同一套尺寸规则，
`tests/frontend_modules_test.mjs` 里有对应的 Node 用例，两侧数值必须一致。
"""

from __future__ import annotations

import shutil
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

from musicx.features import spectra


class FakeRun:
    """替身 subprocess.run：按需生成目标文件并记录命令。"""

    def __init__(self, succeed: bool = True, raise_timeout: bool = False, write: bool = True):
        self.succeed = succeed
        self.raise_timeout = raise_timeout
        self.write = write
        self.calls: list[list[str]] = []

    def __call__(self, command, **kwargs):
        self.calls.append(list(command))
        if self.raise_timeout:
            raise spectra.subprocess.TimeoutExpired(command, kwargs.get("timeout", 1))
        if self.succeed and self.write:
            Path(command[-1]).write_bytes(b"\x89PNG\r\n\x1a\nfake")
        return SimpleNamespace(returncode=0 if self.succeed else 1, stdout="", stderr="boom")


class SpectrumSizeTest(unittest.TestCase):
    def test_尺寸按秒数换算并与前端一致(self):
        cases = {
            0: (1024, 512),
            0.5: (1024, 512),
            12: (1024, 512),
            20: (1280, 512),
            30: (1792, 512),
            60: (3584, 512),
            120: (7168, 512),
            300: (8192, 512),
            9999: (8192, 512),
        }
        for duration, expected in cases.items():
            with self.subTest(duration=duration):
                self.assertEqual(spectra.spectrum_size(duration), expected)

    def test_非法时长回落最小尺寸(self):
        for value in (None, "", "abc", -5):
            with self.subTest(value=value):
                self.assertEqual(spectra.spectrum_size(value), (1024, 512))

    def test_显式宽高按同一步长取整并夹取(self):
        self.assertEqual(spectra.spectrum_size(12, 1024, 512), (1024, 512))
        self.assertEqual(spectra.spectrum_size(12, 1300, 520), (1280, 512))
        self.assertEqual(spectra.spectrum_size(12, 100, 10), (1024, 64))
        self.assertEqual(spectra.spectrum_size(12, 99999, 999), (8192, 512))
        self.assertEqual(spectra.spectrum_size(12, None, 240), (1024, 240))

    def test_缓存目录与滤镜字符串(self):
        path = spectra.spectrum_image_path(Path("data") / "spectra", "abc", 1024, 512)
        self.assertEqual(path, Path("data") / "spectra" / "abc_1024x512.png")
        self.assertEqual(
            spectra.spectrum_filter(2048, 512),
            "showspectrumpic=s=2048x512:legend=0:scale=log:color=intensity",
        )


class BuildSpectrumTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-spectra-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.source = self.tmp / "source.wav"
        self.source.write_bytes(b"RIFF")
        self.target = self.tmp / "spectra" / "asset_1024x512.png"
        spectra.reset_state()

    def test_成功时原子写入目标文件(self):
        run = FakeRun()
        self.assertTrue(spectra.build_spectrum_image("ffmpeg", self.source, self.target, 1024, 512, run=run))
        self.assertTrue(self.target.exists())
        self.assertEqual(len(run.calls), 1)
        command = run.calls[0]
        self.assertEqual(command[0], "ffmpeg")
        self.assertIn("-lavfi", command)
        self.assertEqual(command[-1].endswith(".tmp.png"), True)
        self.assertEqual(list(self.target.parent.glob(".*.tmp.png")), [])

    def test_失败或超时返回False且不留临时文件(self):
        for run in (FakeRun(succeed=False), FakeRun(raise_timeout=True), FakeRun(succeed=True, write=False)):
            with self.subTest(run=run):
                self.assertFalse(
                    spectra.build_spectrum_image("ffmpeg", self.source, self.target, 1024, 512, run=run)
                )
                self.assertFalse(self.target.exists())
                self.assertEqual(list(self.target.parent.glob(".*.tmp.png")), [])

    def test_缓存命中不重复调用FFmpeg(self):
        self.target.parent.mkdir(parents=True, exist_ok=True)
        self.target.write_bytes(b"cached")
        run = FakeRun()
        self.assertTrue(spectra.ensure_spectrum_image("ffmpeg", self.source, self.target, 1024, 512, run=run))
        self.assertEqual(run.calls, [])


class PrewarmTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-prewarm-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        spectra.reset_state()

    def _wait_idle(self, timeout=3.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if spectra.prewarm_state("asset") != "building":
                return
            time.sleep(0.01)
        self.fail("预热任务未在超时内结束")

    def test_同一素材只跑一份且成功后不再启动(self):
        started = []
        gate = threading.Event()

        def builder(ffmpeg, source, target, width, height, **kwargs):
            started.append((width, height))
            gate.wait(2)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"png")
            return True

        first = spectra.start_spectrum_prewarm(
            "asset", self.tmp / "a.wav", self.tmp / "spectra", "ffmpeg", 30, builder=builder
        )
        second = spectra.start_spectrum_prewarm(
            "asset", self.tmp / "a.wav", self.tmp / "spectra", "ffmpeg", 30, builder=builder
        )
        self.assertTrue(first)
        self.assertFalse(second)
        self.assertEqual(spectra.prewarm_state("asset"), "building")
        gate.set()
        self._wait_idle()
        self.assertEqual(started, [(1792, 512)])
        self.assertEqual(spectra.prewarm_state("asset"), "")
        # 已有缓存文件时不再启动（宽高需与时长换算一致）
        self.assertFalse(
            spectra.start_spectrum_prewarm(
                "asset", self.tmp / "a.wav", self.tmp / "spectra", "ffmpeg", 30, builder=builder
            )
        )

    def test_失败进入退避且期间不再重试(self):
        def builder(*args, **kwargs):
            return False

        self.assertTrue(
            spectra.start_spectrum_prewarm(
                "asset", self.tmp / "a.wav", self.tmp / "spectra", "ffmpeg", 12, builder=builder
            )
        )
        self._wait_idle()
        self.assertEqual(spectra.prewarm_state("asset"), "failed")
        self.assertFalse(
            spectra.start_spectrum_prewarm(
                "asset", self.tmp / "a.wav", self.tmp / "spectra", "ffmpeg", 12, builder=builder
            )
        )
        spectra.reset_state()
        self.assertEqual(spectra.prewarm_state("asset"), "")

    def test_构建抛异常也标记失败而不影响调用方(self):
        def builder(*args, **kwargs):
            raise RuntimeError("ffmpeg exploded")

        self.assertTrue(
            spectra.start_spectrum_prewarm(
                "asset", self.tmp / "a.wav", self.tmp / "spectra", "ffmpeg", 12, builder=builder
            )
        )
        self._wait_idle()
        self.assertEqual(spectra.prewarm_state("asset"), "failed")


if __name__ == "__main__":
    unittest.main()
