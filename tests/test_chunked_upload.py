"""分片上传与 413 上限提示的回归测试（不触碰真实 data/ 目录）。"""

from __future__ import annotations

import importlib.util
import io
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path

import app as musicx

# 直接按文件路径加载同目录夹具，避免本机 site-packages 里同名 tests 包抢占导入
_FIXTURES_PATH = Path(__file__).resolve().parent / "fixtures.py"
_spec = importlib.util.spec_from_file_location("musicx_test_fixtures", _FIXTURES_PATH)
fixtures = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fixtures)

FFMPEG_READY = fixtures.ffmpeg_available()


class UploadCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-upload-"))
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
        self.project = musicx.create_project("上传测试")
        musicx.set_active_project(self.project["id"])
        self.client = musicx.app.test_client()
        # protect_local_access() 对写请求校验同源 Origin，test_client 不会自动带
        self.client.environ_base["HTTP_ORIGIN"] = "http://localhost"
        self._original_asset_dir = musicx.ASSET_DIR
        self.assets = self.tmp / "assets"
        self.assets.mkdir(parents=True, exist_ok=True)
        musicx.ASSET_DIR = self.assets
        self.addCleanup(self._restore_asset_dir)

    def _restore_db(self):
        musicx.DB_PATH = self._original_db

    def _restore_asset_dir(self):
        musicx.ASSET_DIR = self._original_asset_dir


class UploadConfigTest(UploadCase):
    def test_upload_config_exposes_chunk_size_and_limits(self):
        response = self.client.get("/api/upload/config")
        self.assertEqual(response.status_code, 200)
        data = response.get_json()
        self.assertEqual(data["chunk_size"], musicx.app.config["UPLOAD_CHUNK_SIZE"])
        self.assertEqual(data["max_request_bytes"], musicx.app.config["MAX_CONTENT_LENGTH"])
        self.assertEqual(data["max_total_bytes"], musicx.app.config["MAX_TOTAL_UPLOAD_BYTES"])
        self.assertLess(data["chunk_size"], data["max_request_bytes"])

    def test_request_too_large_returns_actionable_json(self):
        original = musicx.app.config["MAX_CONTENT_LENGTH"]
        musicx.app.config["MAX_CONTENT_LENGTH"] = 1024
        try:
            response = self.client.post(
                "/api/assets",
                data={"file": (io.BytesIO(b"x" * 4096), "big.mp4")},
                content_type="multipart/form-data",
            )
            self.assertEqual(response.status_code, 413)
            body = response.get_json()
            self.assertEqual(body["code"], "upload_too_large")
            self.assertIn("MUSICX_MAX_UPLOAD_MB", body["error"])
            self.assertIn("client_max_body_size", body["error"])
            self.assertEqual(body["max_request_bytes"], 1024)
        finally:
            musicx.app.config["MAX_CONTENT_LENGTH"] = original


class ChunkedUploadTest(UploadCase):
    def setUp(self):
        super().setUp()
        self.upload_id = "a" * 32

    def _send_chunk(self, index: int, total: int, payload: bytes):
        return self.client.post(
            "/api/uploads/chunk",
            data={
                "upload_id": self.upload_id,
                "chunk_index": str(index),
                "total_chunks": str(total),
                "file": (io.BytesIO(payload), f"chunk-{index}.bin"),
            },
            content_type="multipart/form-data",
        )

    def test_chunk_retry_missing_part_and_cancel(self):
        first = self._send_chunk(0, 2, b"hello")
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.get_json()["received_bytes"], 5)
        retry = self._send_chunk(0, 2, b"hello!")
        self.assertEqual(retry.status_code, 200)
        self.assertEqual(retry.get_json()["received_bytes"], 6)

        incomplete = self.client.post(
            "/api/uploads/complete",
            json={"upload_id": self.upload_id, "filename": "x.mp4", "total_chunks": 2},
        )
        self.assertEqual(incomplete.status_code, 400)
        self.assertIn("分片不完整", incomplete.get_json()["error"])

        cancelled = self.client.delete(f"/api/uploads/{self.upload_id}")
        self.assertEqual(cancelled.status_code, 200)
        self.assertFalse((self.assets / ".uploads" / self.upload_id).exists())

    def test_bad_upload_id_rejected(self):
        response = self.client.post(
            "/api/uploads/chunk",
            data={"upload_id": "../evil", "chunk_index": "0", "total_chunks": "1"},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 400)

    @unittest.skipUnless(FFMPEG_READY, "需要 ffmpeg 与 ffprobe")
    def test_chunked_upload_reassembles_exact_bytes_and_registers_asset(self):
        raw = fixtures.fixture_wav().read_bytes()
        chunk_size = len(raw) // 3
        chunks = [raw[i:i + chunk_size] for i in range(0, len(raw), chunk_size)]
        for index, payload in enumerate(chunks):
            response = self._send_chunk(index, len(chunks), payload)
            self.assertEqual(response.status_code, 200)

        completion = self.client.post(
            "/api/uploads/complete",
            json={
                "upload_id": self.upload_id,
                "filename": "chunked_fixture.wav",
                "total_chunks": len(chunks),
            },
        )
        self.assertEqual(completion.status_code, 201)
        asset = completion.get_json()
        self.assertAlmostEqual(float(asset["duration"]), 8.0, delta=0.2)
        self.assertEqual(asset["size"], len(raw))
        stored = musicx.query_one("SELECT path FROM assets WHERE id = ?", (asset["id"],))
        self.assertEqual(Path(stored["path"]).read_bytes(), raw)
        self.assertFalse((self.assets / ".uploads" / self.upload_id).exists())
