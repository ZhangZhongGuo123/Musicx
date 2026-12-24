"""流式播放 PCM 切片模块与 /api/assets/<id>/pcm 接口的回归测试。

不依赖真实素材：WAV 夹具用标准库 wave / struct 现场生成，
FLAC 回退用例需要本机 FFmpeg，缺失时自动跳过。
"""

from __future__ import annotations

import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

from musicx.audio import pcm_slice
from tests import fixtures


def write_wav(path: Path, *, rate=48000, channels=2, bits=16, frames=480,
              codec_tag: int | None = None, extra_chunks: bytes = b"") -> None:
    """写一段各采样格式的 WAV：codec_tag=None 时由 bits 推导（16/24/32 整数或 f32）。"""
    tag = codec_tag if codec_tag is not None else (3 if bits == -32 else 1)
    if bits == -32:
        bits = 32
    count = frames * channels
    if tag == 1 and bits == 16:
        samples = np.round(np.linspace(-0.5, 0.5, count, dtype=np.float32) * 32767).astype("<i2")
        data = samples.tobytes()
    elif tag == 1 and bits == 24:
        values = np.round(np.linspace(-0.5, 0.5, count, dtype=np.float64) * 8388607).astype(np.int32)
        raw = values.astype("<i4").view(np.uint8).reshape(-1, 4)[:, :3]
        data = raw.tobytes()
    elif tag == 1 and bits == 32:
        samples = np.round(np.linspace(-0.5, 0.5, count, dtype=np.float64) * 2147483647).astype("<i4")
        data = samples.tobytes()
    elif tag == 3 and bits == 32:
        samples = np.linspace(-0.5, 0.5, count, dtype="<f4")
        data = samples.astype("<f4").tobytes()
    else:
        raise ValueError(f"unsupported tag/bits: {tag}/{bits}")
    block_align = channels * (bits // 8)
    fmt_body = struct.pack("<HHIIHH", tag, channels, rate, rate * block_align, block_align, bits)
    chunks = b"fmt " + struct.pack("<I", len(fmt_body)) + fmt_body
    if extra_chunks:
        chunks += extra_chunks
    chunks += b"data" + struct.pack("<I", len(data)) + data
    body = b"WAVE" + chunks
    path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)


def read_float32(raw: bytes) -> np.ndarray:
    return np.frombuffer(raw, dtype="<f4")


class WavSliceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-pcm-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _check_layout(self, **kwargs):
        path = self.tmp / "tone.wav"
        write_wav(path, **kwargs)
        layout = pcm_slice.detect_wav_layout(path)
        self.assertIsNotNone(layout)
        self.assertEqual(layout.rate, kwargs.get("rate", 48000))
        self.assertEqual(layout.channels, kwargs.get("channels", 2))
        return path, layout

    def test_s16_frames_are_float32(self):
        path, layout = self._check_layout(bits=16, frames=480)
        self.assertEqual(layout.codec, "pcm_s16le")
        raw, frames = pcm_slice.read_wav_frames(path, layout, 100, 50)
        self.assertEqual(frames, 50)
        values = read_float32(raw)
        self.assertEqual(len(values), 50 * 2)
        self.assertTrue(np.all(np.abs(values) <= 0.6))

    def test_s24_s32_f32_codecs(self):
        for kwargs, codec in (
            ({"bits": 24}, "pcm_s24le"),
            ({"bits": 32}, "pcm_s32le"),
            ({"bits": -32}, "pcm_f32le"),
        ):
            with self.subTest(codec=codec):
                path, layout = self._check_layout(frames=240, **kwargs)
                self.assertEqual(layout.codec, codec)
                raw, frames = pcm_slice.read_wav_frames(path, layout, 10, 20)
                self.assertEqual(frames, 20)
                self.assertEqual(len(raw), 20 * 2 * 4)
                values = read_float32(raw)
                self.assertTrue(np.all(np.isfinite(values)))

    def test_fact_and_peak_chunks_before_data(self):
        """分轨素材常见 RIFF: fmt + fact + PEAK + data，必须跳过附加块找对 data 偏移。"""
        fact = b"fact" + struct.pack("<I", 4) + struct.pack("<I", 480)
        peak_body = struct.pack("<II", 1, 0) + struct.pack("<f", 0.5) * 2
        peak = b"PEAK" + struct.pack("<I", len(peak_body)) + peak_body
        path, layout = self._check_layout(bits=-32, frames=480, extra_chunks=fact + peak)
        self.assertEqual(layout.data_offset, 12 + 24 + len(fact) + len(peak) + 8)
        raw, frames = pcm_slice.read_wav_frames(path, layout, 0, 480)
        self.assertEqual(frames, 480)
        values = read_float32(raw)
        self.assertAlmostEqual(float(values[0]), -0.5, places=4)
        self.assertAlmostEqual(float(values[-1]), 0.5, places=4)

    def test_seek_is_sample_accurate(self):
        path, layout = self._check_layout(bits=-32, frames=1000, channels=1)
        full, _ = pcm_slice.read_wav_frames(path, layout, 0, 1000)
        window, frames = pcm_slice.read_wav_frames(path, layout, 300, 100)
        self.assertEqual(frames, 100)
        self.assertEqual(window, full[300 * 4:400 * 4])

    def test_tail_is_clamped_and_oob_returns_empty(self):
        path, layout = self._check_layout(frames=100)
        raw, frames = pcm_slice.read_wav_frames(path, layout, 80, 50)
        self.assertEqual(frames, 20)
        self.assertEqual(len(raw), 20 * 2 * 4)
        raw, frames = pcm_slice.read_wav_frames(path, layout, 100, 10)
        self.assertEqual((raw, frames), (b"", 0))

    def test_slice_length_cap(self):
        self.assertEqual(pcm_slice.clamp_slice_frames(48000, 48000 * 60), int(48000 * 30))
        self.assertEqual(pcm_slice.clamp_slice_frames(44100, 100), 100)
        self.assertEqual(pcm_slice.clamp_slice_frames(44100, -5), 0)

    def test_unsupported_formats_return_none(self):
        path = self.tmp / "mono.wav"
        write_wav(path, channels=4, frames=10)
        self.assertIsNone(pcm_slice.detect_wav_layout(path))
        other = self.tmp / "noise.bin"
        other.write_bytes(b"not a wav")
        self.assertIsNone(pcm_slice.detect_wav_layout(other))


class PcmRouteTest(unittest.TestCase):
    """走 Flask test_client 验证路由头部与帧内容。"""

    def setUp(self):
        import sqlite3
        import uuid
        import app as musicx

        self.musicx = musicx
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-pcm-api-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        source = sqlite3.connect(musicx.DB_PATH)
        target = sqlite3.connect(self.tmp / "test.db")
        with target:
            source.backup(target)
        source.close()
        target.close()
        self._original_db = musicx.DB_PATH
        musicx.DB_PATH = self.tmp / "test.db"
        musicx.init_db()
        self.addCleanup(self._restore_db)
        self.project = musicx.create_project("PCM 接口测试")
        musicx.set_active_project(self.project["id"])
        self.client = musicx.app.test_client()
        self.client.environ_base["HTTP_ORIGIN"] = "http://localhost"

        self.wav = self.tmp / "stem.wav"
        write_wav(self.wav, rate=44100, channels=2, bits=-32, frames=44100)
        self.asset_id = uuid.uuid4().hex
        musicx.execute(
            "INSERT INTO assets(id, project_id, filename, path, play_path, duration, "
            "sample_rate, channels, bitrate, codec, size, stem_role, origin, created_at) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                self.asset_id, self.project["id"], "stem.wav", str(self.wav), "",
                1.0, 44100, 2, 44100 * 2 * 32, "pcm_f32le", self.wav.stat().st_size,
                "violin", "pymss", "2026-12-24T00:00:00",
            ),
        )

    def _restore_db(self):
        self.musicx.DB_PATH = self._original_db

    def test_metadata_without_query(self):
        response = self.client.get(f"/api/assets/{self.asset_id}/pcm")
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body["sample_rate"], 44100)
        self.assertEqual(body["channels"], 2)
        self.assertEqual(body["max_seconds"], pcm_slice.MAX_SLICE_SECONDS)

    def test_wav_fast_path_slice_headers_and_bytes(self):
        # 以素材原生采样率取 1 秒窗口：走 WAV 直接 seek
        response = self.client.get(
            f"/api/assets/{self.asset_id}/pcm?rate=44100&start=22050&count=4410"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["X-Start"], "22050")
        self.assertEqual(response.headers["X-Count"], "4410")
        self.assertEqual(response.headers["X-Rate"], "44100")
        self.assertEqual(response.headers["X-Channels"], "2")
        self.assertIn("audio/f32le", response.headers["Content-Type"])
        values = np.frombuffer(response.data, dtype="<f4")
        self.assertEqual(len(values), 4410 * 2)
        # 线性扫频：第 22050 个采样对应 -0.5 + 0.5*2*22050/44100 = 0
        self.assertAlmostEqual(float(values[0]), 0.0, places=2)

    def test_count_is_clamped_to_asset_tail(self):
        response = self.client.get(
            f"/api/assets/{self.asset_id}/pcm?rate=44100&start=43800&count=4410"
        )
        self.assertEqual(response.headers["X-Count"], "300")
        self.assertEqual(len(response.data), 300 * 2 * 4)

    def test_count_over_asset_length_returns_whole_asset(self):
        """请求 60 秒但素材只有 1 秒：先按 30 秒封顶，再被素材尾部截断为整段。"""
        response = self.client.get(
            f"/api/assets/{self.asset_id}/pcm?rate=44100&start=0&count={44100 * 60}"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(int(response.headers["X-Count"]), 44100)
        self.assertEqual(len(response.data), 44100 * 2 * 4)

    def test_unknown_asset_is_404(self):
        response = self.client.get("/api/assets/does-not-exist/pcm")
        self.assertEqual(response.status_code, 404)

    def test_ffmpeg_fallback_resamples(self):
        """非 WAV 文件（FLAC）走 FFmpeg 窗口解码，按目标采样率返回 float32。"""
        if not fixtures.ffmpeg_available():
            self.skipTest("需要本机 FFmpeg / ffprobe")
        flac = self.tmp / "tone.flac"
        result = subprocess.run(
            [self.musicx.FFMPEG, "-v", "error", "-y", "-i", str(self.wav),
             "-c:a", "flac", str(flac)],
            capture_output=True, timeout=30,
        )
        if result.returncode != 0 or not flac.is_file():
            self.skipTest("FFmpeg 无法生成 FLAC 夹具")
        import uuid
        asset_id = uuid.uuid4().hex
        self.musicx.execute(
            "INSERT INTO assets(id, project_id, filename, path, play_path, duration, "
            "sample_rate, channels, bitrate, codec, size, stem_role, origin, created_at) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                asset_id, self.project["id"], "tone.flac", str(flac), "",
                1.0, 44100, 2, 0, "flac", flac.stat().st_size, "", "", "2026-12-24T00:00:00",
            ),
        )
        response = self.client.get(
            f"/api/assets/{asset_id}/pcm?rate=48000&start=0&count=4800"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["X-Rate"], "48000")
        self.assertEqual(int(response.headers["X-Count"]), 4800)
        values = np.frombuffer(response.data, dtype="<f4")
        self.assertEqual(len(values), 4800 * 2)
        self.assertTrue(np.all(np.isfinite(values)))
        self.assertGreater(float(np.max(np.abs(values))), 0.1)


if __name__ == "__main__":
    unittest.main()
