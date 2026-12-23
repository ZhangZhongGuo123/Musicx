"""接口层回归测试：使用 Flask test_client 走真实路由。

每个用例都在 data/musicx.db 的临时副本上运行，并自建项目，
不会改动真实工程与素材文件。全新克隆没有历史素材时，会自动生成一段
8 秒测试 WAV（见 tests/fixtures.py），不依赖 data/ 里的任何演示素材。

运行：.venv\\Scripts\\python.exe -m unittest discover -s tests -v
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import app as musicx
from tests import fixtures

# 真实媒体处理用例（上传探测、视频取音轨）需要 ffmpeg + ffprobe；缺失时跳过
FFMPEG_READY = fixtures.ffmpeg_available()


def png_encoder_available() -> bool:
    """频谱图需要 PNG 编码器；部分精简版 FFmpeg 不含 libpng，相关用例跳过。"""
    if not FFMPEG_READY:
        return False
    import re
    import subprocess

    try:
        out = subprocess.run(
            [musicx.FFMPEG, "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            timeout=20,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    return re.search(r"\bpng\b", out) is not None


class ApiCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="musicx-api-"))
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

        self.project = musicx.create_project("接口测试")
        musicx.set_active_project(self.project["id"])
        self.tracks = musicx.query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position",
            (self.project["id"],),
        )
        self.track = self.tracks[0]
        source_asset = musicx.query_one("SELECT * FROM assets WHERE duration >= 6 LIMIT 1")
        if source_asset is None or not Path(source_asset["path"]).is_file():
            # 全新克隆没有素材库（或登记的素材文件已不存在）：用自动生成的夹具兜底。
            # 夹具直接登记到当前测试项目，其他用例仍可在空素材库上自给自足。
            self.asset = fixtures.insert_fixture_asset(
                musicx.DB_PATH, self.project["id"]
            )
        else:
            # 复制一份素材到测试项目，项目归属校验要求轨道与素材属于同一项目
            asset_id = uuid.uuid4().hex
            musicx.execute(
                "INSERT INTO assets(id, project_id, filename, path, play_path, duration, "
                "sample_rate, channels, bitrate, codec, size, stem_role, origin, created_at) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    asset_id,
                    self.project["id"],
                    source_asset["filename"],
                    source_asset["path"],
                    source_asset["play_path"],
                    source_asset["duration"],
                    source_asset["sample_rate"],
                    source_asset["channels"],
                    source_asset["bitrate"],
                    source_asset["codec"],
                    source_asset["size"],
                    source_asset["stem_role"],
                    source_asset["origin"],
                    source_asset["created_at"],
                ),
            )
            self.asset = musicx.query_one("SELECT * FROM assets WHERE id = ?", (asset_id,))
        self.assertIsNotNone(self.asset, "测试项目需要至少一个可用的素材")
        self.client = musicx.app.test_client()
        self.client.environ_base["HTTP_ORIGIN"] = "http://localhost"

    def _restore_db(self):
        musicx.DB_PATH = self._original_db

    def _clip_count(self, track_id: str | None = None) -> int:
        if track_id is None:
            track_id = self.track["id"]
        row = musicx.query_one(
            "SELECT COUNT(*) AS n FROM clips WHERE track_id = ?", (track_id,)
        )
        return int(row["n"])

    def _create_clip(self, **extra) -> dict:
        payload = {
            "track_id": self.track["id"],
            "asset_id": self.asset["id"],
            "start": 0,
            "src_in": 0,
            "src_out": 3,
        }
        payload.update(extra)
        response = self.client.post("/api/clips", json=payload)
        self.assertEqual(response.status_code, 201, response.get_json())
        return response.get_json()


class SetupApiTest(ApiCase):
    def setUp(self):
        super().setUp()
        musicx.execute(
            "DELETE FROM app_state WHERE key = ?", (musicx.SETUP_STATE_KEY,)
        )

    def test_setup_gate_and_completion(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers["Location"], "/setup")

        state = self.client.get("/api/setup/state").get_json()
        self.assertFalse(state["done"])
        self.assertTrue(state["environment"]["python"]["ok"])

        with patch.object(musicx.separation, "ensure_model_index"):
            saved = self.client.post(
                "/api/setup/complete",
                json={"engine": "demucs", "profile": "normal"},
            )
        self.assertEqual(saved.status_code, 200)
        self.assertTrue(saved.get_json()["done"])
        self.assertEqual(saved.get_json()["engine"], "demucs")

        response = self.client.get("/")
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers["Location"], "/projects")
        for route in ("/projects", "/editor"):
            page = self.client.get(route)
            self.assertEqual(page.status_code, 200)
            page.close()


class ToolsApiTest(ApiCase):
    def test_engines_exposes_lyrics_transcribe_status(self):
        with (
            patch.object(musicx, "check_ffmpeg", return_value={"available": True}),
            patch.object(musicx, "check_demucs", return_value={"available": False}),
            patch.object(musicx, "check_uvr", return_value={"available": False}),
            patch.object(musicx, "check_pymss", return_value={"available": False}),
            patch.object(musicx, "has_filter", return_value=True),
            patch.object(musicx.denoise, "status", return_value={"available": False}),
            patch.object(musicx.mastering, "status", return_value={"available": False}),
            patch.object(musicx.transcribe, "status", return_value={"available": True}),
            patch("musicx.web.tools.engine_registry.statuses", return_value=[]),
        ):
            response = self.client.get("/api/engines")
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertEqual(payload["transcribe"], {"available": True})

    def test_tools_page_and_catalog(self):
        page = self.client.get("/tools")
        self.assertEqual(page.status_code, 200)
        page.close()

        catalog = self.client.get("/api/tools").get_json()
        ids = [item["id"] for item in catalog["tools"]]
        for tool_id in (
            "ffmpeg",
            "demucs",
            "uvr",
            "pymss",
            "deepfilter",
            "matchering",
            "whisper",
            "librosa",
            "ytdlp",
        ):
            self.assertIn(tool_id, ids)
        ffmpeg = next(item for item in catalog["tools"] if item["id"] == "ffmpeg")
        self.assertTrue(ffmpeg["required"])
        self.assertIn("status", ffmpeg)

        demucs = self.client.get("/api/models/catalog?engine=demucs")
        self.assertEqual(demucs.status_code, 200)
        self.assertTrue(demucs.get_json()["models"])

    def test_tools_validation(self):
        bad_install = self.client.post("/api/tools/install", json={"id": "unknown"})
        self.assertEqual(bad_install.status_code, 400)

        bad_catalog = self.client.get("/api/models/catalog?engine=unknown")
        self.assertEqual(bad_catalog.status_code, 400)

        bad_download = self.client.post(
            "/api/models/download", json={"engine": "uvr", "model": "not-a-model"}
        )
        self.assertEqual(bad_download.status_code, 400)

    def test_valid_model_download_starts_worker(self):
        model = musicx.PYMSS_MODELS[0]["id"]

        class FakeLock:
            def __init__(self):
                self.acquired = False

            def acquire(self, blocking=False):
                self.acquired = blocking is False
                return True

            def release(self):
                self.acquired = False

        lock = FakeLock()
        with (
            patch.object(musicx, "pymss_catalog", return_value=[]),
            patch.object(musicx, "MODEL_LOCK", lock),
            patch.object(musicx, "_new_task", return_value="download-task"),
            patch("musicx.web.tools.threading.Thread") as thread_class,
        ):
            response = self.client.post(
                "/api/models/download",
                json={"engine": "pymss", "model": model},
            )

        self.assertEqual(response.status_code, 202, response.get_json())
        self.assertEqual(response.get_json(), {"task_id": "download-task"})
        self.assertTrue(lock.acquired)
        thread_class.assert_called_once()
        thread = thread_class.return_value
        self.assertIs(
            thread_class.call_args.kwargs["target"],
            musicx._model_download_worker,
        )
        self.assertEqual(
            thread_class.call_args.kwargs["args"],
            ("download-task", "pymss", model),
        )
        thread.start.assert_called_once_with()


class ProjectApiTest(ApiCase):
    def test_project_crud_and_validation(self):
        created = self.client.post("/api/projects", json={"name": "新工程"})
        self.assertEqual(created.status_code, 201)
        project_id = created.get_json()["project"]["id"]

        listed = self.client.get("/api/projects").get_json()
        self.assertIn(project_id, [item["id"] for item in listed["projects"]])

        renamed = self.client.patch(
            f"/api/projects/{project_id}", json={"name": "改名工程", "bpm": 128}
        )
        self.assertEqual(renamed.status_code, 200)
        self.assertEqual(renamed.get_json()["project"]["bpm"], 128)

        bad = self.client.patch(f"/api/projects/{project_id}", json={"bpm": 999})
        self.assertEqual(bad.status_code, 400)
        self.assertIn("BPM", bad.get_json()["error"])

        activated = self.client.post(f"/api/projects/{project_id}/activate")
        self.assertEqual(activated.status_code, 200)
        self.assertEqual(
            self.client.get("/api/projects").get_json()["active_project_id"], project_id
        )

        deleted = self.client.delete(f"/api/projects/{project_id}")
        self.assertEqual(deleted.status_code, 200)
        remaining = self.client.get("/api/projects").get_json()["projects"]
        self.assertNotIn(project_id, [item["id"] for item in remaining])

    def test_missing_project_returns_json_404(self):
        response = self.client.get("/api/projects")
        self.assertEqual(response.status_code, 200)
        bad = self.client.post("/api/projects/999999/activate")
        self.assertEqual(bad.status_code, 404)
        self.assertIn("error", bad.get_json())

    def test_assets_expose_separation_parent_for_folding(self):
        import json as _json

        stem_id = uuid.uuid4().hex
        musicx.execute(
            "INSERT INTO assets(id, project_id, filename, path, play_path, duration, "
            "sample_rate, channels, bitrate, codec, size, stem_role, origin, created_at) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                stem_id,
                self.project["id"],
                "测试_分离_人声.wav",
                self.asset["path"],
                self.asset["play_path"],
                self.asset["duration"],
                self.asset["sample_rate"],
                self.asset["channels"],
                self.asset["bitrate"],
                self.asset["codec"],
                self.asset["size"],
                "vocals",
                "uvr",
                "2026-12-19T00:00:00",
            ),
        )
        musicx.execute(
            "INSERT INTO separations(id, project_id, source_asset_id, engine, model, stems, created_at) "
            "VALUES(?, ?, ?, ?, ?, ?, ?)",
            (
                uuid.uuid4().hex,
                self.project["id"],
                self.asset["id"],
                "uvr",
                "test-model",
                _json.dumps([
                    {"stem": "vocals", "label": "人声", "asset_id": stem_id, "name": "测试_分离_人声.wav"},
                ], ensure_ascii=False),
                "2026-12-19T00:00:00",
            ),
        )

        payload = self.client.get("/api/project").get_json()
        assets = {item["id"]: item for item in payload["assets"]}
        self.assertIn(stem_id, assets)
        self.assertEqual(assets[stem_id]["parent_asset_id"], self.asset["id"])
        self.assertEqual(assets[self.asset["id"]]["parent_asset_id"], "")


class ExportTaskTest(ApiCase):
    def test_valid_export_starts_worker(self):
        class FakeLock:
            def __init__(self):
                self.acquired = False

            def acquire(self, blocking=False):
                self.acquired = blocking is False
                return True

            def release(self):
                self.acquired = False

        lock = FakeLock()
        with (
            patch.object(musicx, "EXPORT_LOCK", lock),
            patch.object(musicx, "_new_task", return_value="export-task"),
            patch("musicx.web.exports.threading.Thread") as thread_class,
        ):
            response = self.client.post("/api/export", json={"format": "wav"})

        self.assertEqual(response.status_code, 202, response.get_json())
        self.assertEqual(response.get_json(), {"task_id": "export-task"})
        self.assertTrue(lock.acquired)
        thread_class.assert_called_once()
        self.assertIs(
            thread_class.call_args.kwargs["target"],
            musicx._export_worker,
        )
        self.assertEqual(
            thread_class.call_args.kwargs["args"][:2],
            ("export-task", self.project["id"]),
        )
        thread_class.return_value.start.assert_called_once_with()

    def test_loop_range_outside_timeline_is_rejected(self):
        self._create_clip(src_out=3)

        response = self.client.post(
            "/api/export",
            json={
                "format": "wav",
                "range_start": 10,
                "range_end": 12,
            },
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn("循环区间", response.get_json()["error"])


class ClipApiTest(ApiCase):
    def test_create_patch_and_delete(self):
        clip = self._create_clip()
        self.assertEqual(clip["start"], 0)
        self.assertAlmostEqual(clip["src_out"], 3.0, places=3)

        patched = self.client.patch(
            f"/api/clips/{clip['id']}",
            json={"start": 1.5, "gain": 0.5, "fade_in": 0.4},
        )
        self.assertEqual(patched.status_code, 200)
        data = patched.get_json()
        self.assertAlmostEqual(data["start"], 1.5, places=3)
        self.assertAlmostEqual(data["gain"], 0.5, places=3)
        self.assertAlmostEqual(data["fade_in"], 0.4, places=3)

        invalid = self.client.patch(f"/api/clips/{clip['id']}", json={"gain": 9})
        self.assertEqual(invalid.status_code, 400)
        self.assertEqual(self._clip_count(), 1)

        removed = self.client.delete(f"/api/clips/{clip['id']}")
        self.assertEqual(removed.status_code, 200)
        self.assertEqual(self._clip_count(), 0)

    def test_split_and_glue_roundtrip(self):
        clip = self._create_clip()
        split = self.client.post(f"/api/clips/{clip['id']}/split", json={"at": 1.5})
        self.assertEqual(split.status_code, 200, split.get_json())
        self.assertEqual(self._clip_count(), 2)

        glue = self.client.post(f"/api/clips/{clip['id']}/glue")
        self.assertEqual(glue.status_code, 200, glue.get_json())
        self.assertEqual(self._clip_count(), 1)

    def test_split_out_of_range_is_rejected(self):
        clip = self._create_clip()
        response = self.client.post(f"/api/clips/{clip['id']}/split", json={"at": 10})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self._clip_count(), 1)


class TrackApiTest(ApiCase):
    def test_track_eq_persists_eight_bands_and_enable_state(self):
        bands = [
            {"type": "highpass", "freq": 35, "gain": 0, "q": 0.7, "slope": 48},
            {"type": "lowshelf", "freq": 90, "gain": 2, "q": 0.7},
            {"type": "peaking", "freq": 320, "gain": -3, "q": 1.4},
            {"type": "notch", "freq": 700, "gain": 0, "q": 4},
            {"type": "bandpass", "freq": 1200, "gain": 0, "q": 2},
            {"type": "peaking", "freq": 3000, "gain": 1.5, "q": 2},
            {"type": "highshelf", "freq": 9000, "gain": -2, "q": 0.7},
            {
                "type": "lowpass",
                "freq": 18000,
                "gain": 0,
                "q": 0.7,
                "slope": 12,
                "enabled": False,
            },
        ]
        response = self.client.patch(
            f"/api/tracks/{self.track['id']}",
            json={"eq": bands},
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        saved_bands = response.get_json()["eq"]
        self.assertEqual(len(saved_bands), 8)
        self.assertEqual(saved_bands[0]["slope"], 48)
        self.assertFalse(saved_bands[-1]["enabled"])
        stored = musicx.query_one(
            "SELECT eq FROM tracks WHERE id = ?", (self.track["id"],)
        )
        self.assertEqual(musicx.parse_track_eq(stored["eq"]), saved_bands)

    def test_track_lifecycle(self):
        created = self.client.post("/api/tracks", json={"name": "旁白"})
        self.assertEqual(created.status_code, 201)
        track_id = created.get_json()["track"]["id"]

        patched = self.client.patch(
            f"/api/tracks/{track_id}",
            json={
                "volume": 0.6,
                "eq": [{"type": "peaking", "freq": 1000, "gain": 3.5, "q": 1}],
            },
        )
        self.assertEqual(patched.status_code, 200)
        stored = musicx.query_one("SELECT volume, eq FROM tracks WHERE id = ?", (track_id,))
        self.assertAlmostEqual(float(stored["volume"]), 0.6, places=3)
        self.assertIn("1000", stored["eq"])

        duplicated = self.client.post(f"/api/tracks/{track_id}/duplicate")
        self.assertEqual(duplicated.status_code, 201)
        state = self.client.get("/api/project").get_json()
        self.assertEqual(len(state["tracks"]), len(self.tracks) + 2)

        moved = self.client.post(f"/api/tracks/{track_id}/move", json={"direction": "up"})
        self.assertEqual(moved.status_code, 200)

        deleted = self.client.delete(f"/api/tracks/{track_id}")
        self.assertEqual(deleted.status_code, 200)

    def test_delete_track_removes_its_clips(self):
        clip = self._create_clip()
        self.assertEqual(self._clip_count(), 1)
        response = self.client.delete(f"/api/tracks/{self.track['id']}")
        self.assertEqual(response.status_code, 200)
        row = musicx.query_one("SELECT COUNT(*) AS n FROM clips WHERE id = ?", (clip["id"],))
        self.assertEqual(int(row["n"]), 0)


class HistoryApiTest(ApiCase):
    def test_undo_redo_clip_creation(self):
        self._create_clip()
        self.assertEqual(self._clip_count(), 1)

        undone = self.client.post("/api/undo")
        self.assertEqual(undone.status_code, 200)
        self.assertEqual(self._clip_count(), 0)

        redone = self.client.post("/api/redo")
        self.assertEqual(redone.status_code, 200)
        self.assertEqual(self._clip_count(), 1)


class AssetApiTest(ApiCase):
    @unittest.skipUnless(FFMPEG_READY, "需要 ffmpeg 与 ffprobe")
    def test_upload_registers_asset(self):
        import io
        import wave

        from musicx.core import media as media_module
        from musicx.audio import waveform_cache

        assets = self.tmp / "assets"
        spec = self.tmp / "spectra"
        peaks = self.tmp / "peaks"
        for folder in (assets, spec, peaks):
            folder.mkdir(parents=True, exist_ok=True)

        original = (media_module.ASSET_DIR, media_module.SPEC_DIR, waveform_cache.PEAK_DIR)
        original_app_asset_dir = musicx.ASSET_DIR

        def restore():
            media_module.configure(original[0], original[1], "ffmpeg", lambda: musicx.DB_PATH)
            waveform_cache.configure(original[2], "ffmpeg", "ffprobe")
            musicx.ASSET_DIR = original_app_asset_dir

        self.addCleanup(restore)
        media_module.configure(assets, spec, "ffmpeg", lambda: musicx.DB_PATH)
        waveform_cache.configure(peaks, "ffmpeg", "ffprobe")
        # 上传接口按 app.ASSET_DIR 落盘，这里一并指向临时目录
        musicx.ASSET_DIR = assets

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(48000)
            handle.writeframes(b"\x00\x00" * 4800)
        buffer.seek(0)
        response = self.client.post(
            "/api/assets",
            data={"file": (buffer, "tiny.wav")},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 201, response.get_json())
        asset = response.get_json()
        self.assertEqual(asset["name"], "tiny.wav")
        self.assertAlmostEqual(asset["duration"], 0.1, places=1)
        stored = musicx.query_one("SELECT * FROM assets WHERE id = ?", (asset["id"],))
        self.assertIsNotNone(stored)
        self.assertTrue((peaks / f"{asset['id']}.json").exists())
        self.assertTrue((assets / f"{asset['id']}.wav").exists())

    @unittest.skipUnless(FFMPEG_READY, "需要 ffmpeg 与 ffprobe")
    def test_upload_prewarms_spectrum_cache(self):
        import io
        import wave

        from musicx.core import media as media_module
        from musicx.audio import waveform_cache

        assets = self.tmp / "assets"
        spec = self.tmp / "spectra"
        peaks = self.tmp / "peaks"
        for folder in (assets, spec, peaks):
            folder.mkdir(parents=True, exist_ok=True)

        original = (media_module.ASSET_DIR, media_module.SPEC_DIR, waveform_cache.PEAK_DIR)
        original_app_asset_dir = musicx.ASSET_DIR
        original_spec_dir = musicx.SPEC_DIR

        def restore():
            media_module.configure(original[0], original[1], "ffmpeg", lambda: musicx.DB_PATH)
            waveform_cache.configure(original[2], "ffmpeg", "ffprobe")
            musicx.ASSET_DIR = original_app_asset_dir
            musicx.SPEC_DIR = original_spec_dir

        self.addCleanup(restore)
        media_module.configure(assets, spec, "ffmpeg", lambda: musicx.DB_PATH)
        waveform_cache.configure(peaks, "ffmpeg", "ffprobe")
        musicx.ASSET_DIR = assets
        musicx.SPEC_DIR = spec

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(48000)
            handle.writeframes(b"\x00\x00" * 4800)
        buffer.seek(0)
        with patch("musicx.web.assets.spectra.start_spectrum_prewarm", return_value=True) as prewarm:
            response = self.client.post(
                "/api/assets",
                data={"file": (buffer, "tiny.wav")},
                content_type="multipart/form-data",
            )
        self.assertEqual(response.status_code, 201, response.get_json())
        asset = response.get_json()
        prewarm.assert_called_once()
        kwargs = prewarm.call_args.kwargs
        self.assertEqual(kwargs["asset_id"], asset["id"])
        self.assertEqual(Path(kwargs["spec_dir"]), spec)
        self.assertAlmostEqual(float(kwargs["duration"]), 0.1, places=1)

    @unittest.skipUnless(FFMPEG_READY, "需要 ffmpeg 与 ffprobe")
    def test_spectrum_endpoint_serves_cached_png(self):
        import io
        import wave

        from musicx.core import media as media_module
        from musicx.audio import waveform_cache

        if not musicx.has_filter("showspectrumpic"):
            self.skipTest("当前 FFmpeg 不含 showspectrumpic")
        if not png_encoder_available():
            self.skipTest("当前 FFmpeg 不含 PNG 编码器")

        assets = self.tmp / "assets"
        spec = self.tmp / "spectra"
        peaks = self.tmp / "peaks"
        for folder in (assets, spec, peaks):
            folder.mkdir(parents=True, exist_ok=True)

        original = (media_module.ASSET_DIR, media_module.SPEC_DIR, waveform_cache.PEAK_DIR)
        original_app_asset_dir = musicx.ASSET_DIR
        original_spec_dir = musicx.SPEC_DIR

        def restore():
            media_module.configure(original[0], original[1], "ffmpeg", lambda: musicx.DB_PATH)
            waveform_cache.configure(original[2], "ffmpeg", "ffprobe")
            musicx.ASSET_DIR = original_app_asset_dir
            musicx.SPEC_DIR = original_spec_dir

        self.addCleanup(restore)
        media_module.configure(assets, spec, "ffmpeg", lambda: musicx.DB_PATH)
        waveform_cache.configure(peaks, "ffmpeg", "ffprobe")
        musicx.ASSET_DIR = assets
        musicx.SPEC_DIR = spec

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(48000)
            handle.writeframes(b"\x00\x00" * 4800)
        buffer.seek(0)
        with patch("musicx.web.assets.spectra.start_spectrum_prewarm", return_value=False):
            response = self.client.post(
                "/api/assets",
                data={"file": (buffer, "tiny.wav")},
                content_type="multipart/form-data",
            )
        asset = response.get_json()
        target = spec / f"{asset['id']}_1024x512.png"
        self.assertFalse(target.exists())

        spectrum = self.client.get(f"/api/assets/{asset['id']}/spectrum?width=1024&height=512")
        self.assertEqual(
            spectrum.status_code,
            200,
            f"status={spectrum.status_code} body={spectrum.data[:120]!r}",
        )
        self.assertEqual(spectrum.mimetype, "image/png")
        self.assertTrue(target.exists())
        self.assertEqual(spectrum.data[:8], b"\x89PNG\r\n\x1a\n")

        # 第二次请求直接命中缓存（不再调用 FFmpeg 也能返回同一张图）
        cached = self.client.get(f"/api/assets/{asset['id']}/spectrum?width=1024&height=512")
        self.assertEqual(cached.status_code, 200)
        self.assertEqual(cached.data, spectrum.data)


class LyricsApiTest(ApiCase):
    def test_save_and_export_lrc(self):
        saved = self.client.put("/api/lyrics", json={
            "title": "测试歌",
            "export_format": "lrc",
            "lines": [{"time": 1.0, "text": "第一句"}, {"time": 2.5, "text": "第二句"}],
        })
        self.assertEqual(saved.status_code, 200, saved.get_json())
        loaded = self.client.get("/api/lyrics").get_json()
        self.assertEqual(loaded["title"], "测试歌")
        self.assertEqual(len(loaded["lines"]), 2)

        exported = self.client.post("/api/lyrics/export", json={"format": "lrc"})
        self.assertEqual(exported.status_code, 200)
        content = exported.get_json()["content"]
        self.assertIn("[00:01.00]第一句", content)
        self.assertIn("[00:02.50]第二句", content)

    def test_export_without_lyrics_returns_400(self):
        response = self.client.post("/api/lyrics/export", json={"format": "lrc"})
        self.assertEqual(response.status_code, 400)
        self.assertIn("歌词", response.get_json()["error"])

    def test_import_lrc_file(self):
        import io

        content = "[ti:导入测试]\n[00:01.00]第一句\n[00:03.50]第二句\n".encode("utf-8")
        response = self.client.post(
            "/api/lyrics/import",
            data={"file": (io.BytesIO(content), "demo.lrc")},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        payload = response.get_json()
        self.assertEqual(payload["imported_lines"], 2)
        self.assertEqual(payload["title"], "导入测试")
        self.assertGreaterEqual(len(payload["lanes"]), 1)

    def test_import_encrypted_krc_is_rejected(self):
        import io

        # 官方 .krc 是加密的二进制，别解析成乱码歌词
        content = b"krc1" + bytes(range(0, 80)) + b"\xff\xfe\x00\x01"
        response = self.client.post(
            "/api/lyrics/import",
            data={"file": (io.BytesIO(content), "demo.krc")},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 400, response.get_json())
        self.assertIn("加密", response.get_json()["error"])

    def test_import_utf16_lyrics_still_works(self):
        import io

        content = "[00:01.00]第一句\n[00:03.00]第二句\n".encode("utf-16")
        response = self.client.post(
            "/api/lyrics/import",
            data={"file": (io.BytesIO(content), "utf16.lrc")},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(response.get_json()["imported_lines"], 2)


class MetaApiTest(ApiCase):
    def test_health_and_operations(self):
        health = self.client.get("/api/health")
        self.assertEqual(health.status_code, 200)
        self.assertTrue(health.get_json()["ok"])

        operations = self.client.get("/api/operations")
        self.assertEqual(operations.status_code, 200)
        ids = [item["id"] for item in operations.get_json()]
        self.assertIn("gain", ids)
        self.assertIn("eq5", ids)

    def test_unknown_api_path_returns_json(self):
        response = self.client.get("/api/does-not-exist")
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.mimetype, "application/json")


class AssetHistoryTest(ApiCase):
    """素材生命周期与撤销的一致性：撤销必须能把素材一起还回来。"""

    def setUp(self):
        super().setUp()
        musicx._history.clear()
        self.addCleanup(musicx._history.clear)

    def _insert_asset(self, name="mix.wav"):
        asset_id = uuid.uuid4().hex
        file_path = self.tmp / f"{asset_id}.wav"
        file_path.write_bytes(b"RIFF" + b"\x00" * 32)
        musicx.execute(
            "INSERT INTO assets(id, project_id, filename, path, duration, sample_rate, "
            "channels, bitrate, codec, size, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (
                asset_id,
                self.project["id"],
                name,
                str(file_path),
                3.0,
                48000,
                2,
                0,
                "pcm_s16le",
                36,
                musicx.now_iso(),
            ),
        )
        return asset_id, file_path

    def test_undo_restores_asset_of_deleted_remix_clip(self):
        asset_id, file_path = self._insert_asset()
        clip = self._create_clip(asset_id=asset_id)
        musicx.execute(
            "INSERT INTO remixes(id, clip_id, source_asset_id, engine, model, stems, gains, "
            "mix_asset_id, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (
                uuid.uuid4().hex,
                clip["id"],
                "",
                "demucs",
                "htdemucs",
                "[]",
                "{}",
                asset_id,
                musicx.now_iso(),
            ),
        )

        deleted = self.client.delete(f"/api/clips/{clip['id']}")
        self.assertEqual(deleted.status_code, 200)
        # 素材行被摘掉，但文件必须留着，否则撤销后片段就是哑的
        self.assertIsNone(musicx.query_one("SELECT id FROM assets WHERE id = ?", (asset_id,)))
        self.assertTrue(file_path.exists(), "删除片段不应物理删除素材文件")

        undone = self.client.post("/api/undo")
        self.assertEqual(undone.status_code, 200)
        self.assertIsNotNone(
            musicx.query_one("SELECT id FROM assets WHERE id = ?", (asset_id,)),
            "撤销必须还原片段引用的素材行",
        )
        state = self.client.get("/api/project").get_json()
        self.assertEqual(state["render"]["clip_count"], 1, "撤销后片段应重新参与渲染")

    def test_undo_restores_deleted_asset(self):
        asset_id, file_path = self._insert_asset("unused.wav")

        self.assertEqual(self.client.delete(f"/api/assets/{asset_id}").status_code, 200)
        self.assertIsNone(musicx.query_one("SELECT id FROM assets WHERE id = ?", (asset_id,)))
        self.assertTrue(file_path.exists())

        self.assertEqual(self.client.post("/api/undo").status_code, 200)
        self.assertIsNotNone(musicx.query_one("SELECT id FROM assets WHERE id = ?", (asset_id,)))

        # 重做再删一次，素材行应该重新消失
        self.assertEqual(self.client.post("/api/redo").status_code, 200)
        self.assertIsNone(musicx.query_one("SELECT id FROM assets WHERE id = ?", (asset_id,)))

    def test_cleanup_keeps_asset_referenced_by_undo_history(self):
        original_asset_dir = musicx.ASSET_DIR
        asset_dir = self.tmp / "asset-cleanup"
        asset_dir.mkdir()
        musicx.ASSET_DIR = asset_dir
        self.addCleanup(setattr, musicx, "ASSET_DIR", original_asset_dir)

        asset_id, original_path = self._insert_asset("undo-needed.wav")
        file_path = asset_dir / original_path.name
        original_path.replace(file_path)
        musicx.execute(
            "UPDATE assets SET path = ? WHERE id = ?", (str(file_path), asset_id)
        )
        self.assertEqual(
            self.client.delete(f"/api/assets/{asset_id}").status_code,
            200,
        )
        self.assertTrue(file_path.exists())
        stale = 1
        os.utime(file_path, (stale, stale))

        cleaned = self.client.post(
            "/api/storage/cleanup",
            json={"categories": ["assets"], "min_age_hours": 0},
        )
        self.assertEqual(cleaned.status_code, 200, cleaned.get_json())
        self.assertTrue(
            file_path.exists(),
            "撤销历史仍能恢复该素材，清理不能删除它的文件",
        )

        self.assertEqual(self.client.post("/api/undo").status_code, 200)
        self.assertIsNotNone(
            musicx.query_one("SELECT id FROM assets WHERE id = ?", (asset_id,))
        )
        self.assertTrue(file_path.exists())

    def test_duplicate_track_is_undoable(self):
        self._create_clip()
        before = len(self.client.get("/api/project").get_json()["tracks"])

        duplicated = self.client.post(f"/api/tracks/{self.track['id']}/duplicate")
        self.assertEqual(duplicated.status_code, 201)
        after = len(self.client.get("/api/project").get_json()["tracks"])
        self.assertEqual(after, before + 1)

        self.assertEqual(self.client.post("/api/undo").status_code, 200)
        restored = len(self.client.get("/api/project").get_json()["tracks"])
        self.assertEqual(restored, before)

    def test_undo_preserves_track_color(self):
        musicx.execute(
            "UPDATE tracks SET color = ? WHERE id = ?",
            ("#ff0000", self.track["id"]),
        )

        self.assertEqual(
            self.client.post(f"/api/tracks/{self.track['id']}/duplicate").status_code,
            201,
        )
        self.assertEqual(self.client.post("/api/undo").status_code, 200)

        track = musicx.query_one(
            "SELECT color FROM tracks WHERE id = ?", (self.track["id"],)
        )
        self.assertEqual(track["color"], "#ff0000")

    def test_bad_track_volume_returns_400(self):
        response = self.client.patch(
            f"/api/tracks/{self.track['id']}", json={"volume": "loud"}
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("音量", response.get_json()["error"])


@unittest.skipUnless(FFMPEG_READY, "需要 ffmpeg 与 ffprobe")
class VideoImportTest(ApiCase):
    """视频容器导入：只留音轨，画面不进 data/。

    真实媒体处理需要 ffmpeg / ffprobe；生成测试视频还需要带 libx264 的构建。
    本机 FFmpeg 缺少 libx264 时，单个视频用例会在 _make_video 里 skip。
    """

    def setUp(self):
        super().setUp()
        from musicx.audio import waveform_cache
        from musicx.core import media as media_module

        self.assets = self.tmp / "assets"
        for folder in (self.assets, self.tmp / "spectra", self.tmp / "peaks"):
            folder.mkdir(parents=True, exist_ok=True)

        original = (media_module.ASSET_DIR, media_module.SPEC_DIR, waveform_cache.PEAK_DIR)
        original_app_asset_dir = musicx.ASSET_DIR

        def restore():
            media_module.configure(original[0], original[1], "ffmpeg", lambda: musicx.DB_PATH)
            waveform_cache.configure(original[2], "ffmpeg", "ffprobe")
            musicx.ASSET_DIR = original_app_asset_dir

        self.addCleanup(restore)
        media_module.configure(self.assets, self.tmp / "spectra", "ffmpeg", lambda: musicx.DB_PATH)
        waveform_cache.configure(self.tmp / "peaks", "ffmpeg", "ffprobe")
        musicx.ASSET_DIR = self.assets

    def _make_video(self, name, *, duration=1.0, codec="aac", audio=True):
        import subprocess

        target = self.tmp / name
        args = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=c=black:s=64x48:d={duration}", "-c:v", "libx264", "-pix_fmt", "yuv420p"]
        if audio:
            args = [
                "ffmpeg", "-v", "error", "-y",
                "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
                "-f", "lavfi", "-i", f"color=c=black:s=64x48:d={duration}",
                "-map", "1:v", "-map", "0:a", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-c:a", codec,
            ]
        args.append(str(target))
        try:
            result = subprocess.run(args, capture_output=True)
        except OSError as exc:
            self.skipTest(f"无法调用 FFmpeg 生成测试视频：{exc}")
        if result.returncode != 0:
            detail = (result.stderr or b"").decode("utf-8", "replace")[-200:]
            self.skipTest(f"本机 FFmpeg 无法生成测试视频：{detail}")
        return target

    def test_mp4_upload_extracts_audio_track(self):
        video = self._make_video("clip.mp4")
        with video.open("rb") as handle:
            response = self.client.post(
                "/api/assets",
                data={"file": (handle, "clip.mp4")},
                content_type="multipart/form-data",
            )
        self.assertEqual(response.status_code, 201, response.get_json())
        asset = response.get_json()
        self.assertIn("视频音轨", asset["name"])
        self.assertAlmostEqual(asset["duration"], 1.0, places=1)

        stored = musicx.query_one("SELECT * FROM assets WHERE id = ?", (asset["id"],))
        stored_path = Path(stored["path"])
        self.assertEqual(stored_path.suffix, ".m4a")
        self.assertTrue(stored_path.exists(), "视频应被替换成抽取后的音轨")
        # 原始 .mp4 不能留在素材目录里
        self.assertFalse((self.assets / f"{asset['id']}.mp4").exists())

    def test_video_without_audio_is_rejected(self):
        video = self._make_video("silent.mp4", audio=False)
        with video.open("rb") as handle:
            response = self.client.post(
                "/api/assets",
                data={"file": (handle, "silent.mp4")},
                content_type="multipart/form-data",
            )
        self.assertEqual(response.status_code, 400)
        self.assertIn("音轨", response.get_json()["error"])
        # 失败时要清掉落盘的临时视频，不能留垃圾
        self.assertEqual(list(self.assets.glob("*.mp4")), [])

    def test_audio_upload_is_untouched(self):
        import io
        import wave

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(48000)
            handle.writeframes(b"\x00\x00" * 4800)
        buffer.seek(0)
        response = self.client.post(
            "/api/assets",
            data={"file": (buffer, "plain.wav")},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 201, response.get_json())
        self.assertEqual(response.get_json()["name"], "plain.wav")


class ProjectIsolationTest(ApiCase):
    def test_create_clip_rejects_other_project_asset(self):
        other = musicx.create_project("另一个项目")
        other_tracks = musicx.query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position", (other["id"],)
        )
        response = self.client.post(
            "/api/clips",
            json={
                "track_id": other_tracks[0]["id"],
                "asset_id": self.asset["id"],
                "start": 0,
                "src_in": 0,
                "src_out": 3,
            },
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("同一项目", response.get_json()["error"])

    def test_patch_clip_rejects_moving_to_other_project_track(self):
        clip = self._create_clip()
        other = musicx.create_project("另一个项目")
        other_track = musicx.query_one(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position LIMIT 1",
            (other["id"],),
        )
        response = self.client.patch(
            f"/api/clips/{clip['id']}", json={"track_id": other_track["id"]}
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("其他项目", response.get_json()["error"])

    def test_request_header_scopes_project_context(self):
        other = musicx.create_project("标签页项目")
        self.assertEqual(
            self.client.get(
                "/api/project", headers={"X-Project-Id": str(other["id"])}
            ).get_json()["project"]["id"],
            other["id"],
        )
        created = self.client.post(
            "/api/tracks",
            headers={"X-Project-Id": str(other["id"])},
            json={"name": "标签页轨道"},
        )
        self.assertEqual(created.status_code, 201)
        stored = musicx.query_one(
            "SELECT project_id FROM tracks WHERE id = ?",
            (created.get_json()["track"]["id"],),
        )
        self.assertEqual(stored["project_id"], other["id"])
        # 不能通过另一个项目的请求头操作当前项目的片段
        clip = self._create_clip()
        blocked = self.client.patch(
            f"/api/clips/{clip['id']}",
            headers={"X-Project-Id": str(other["id"])},
            json={"gain": 0.5},
        )
        self.assertEqual(blocked.status_code, 404)

    def test_header_rejects_nested_clip_resources_from_other_project(self):
        other = musicx.create_project("隔离中的另一个项目")
        headers = {"X-Project-Id": str(other["id"])}

        created = self.client.post(
            "/api/clips",
            headers=headers,
            json={
                "track_id": self.track["id"],
                "asset_id": self.asset["id"],
                "start": 0,
                "src_in": 0,
                "src_out": 3,
            },
        )
        self.assertEqual(created.status_code, 404)
        self.assertEqual(self._clip_count(), 0)

        clip = self._create_clip()
        stretched = self.client.post(
            "/api/clips/stretch",
            headers=headers,
            json={"clip_ids": [clip["id"]], "factor": 2},
        )
        self.assertEqual(stretched.status_code, 404)

        separated = self.client.post(
            "/api/separate",
            headers=headers,
            json={"clip_id": clip["id"]},
        )
        self.assertEqual(separated.status_code, 404)

    def test_header_rejects_foreign_markers_assets_and_projects(self):
        other = musicx.create_project("隔离中的另一个项目")
        headers = {"X-Project-Id": str(other["id"])}
        marker = self.client.post(
            "/api/markers", json={"time": 1, "name": "原标记"}
        ).get_json()

        patched_marker = self.client.patch(
            f"/api/markers/{marker['id']}",
            headers=headers,
            json={"name": "不应生效"},
        )
        self.assertEqual(patched_marker.status_code, 404)
        self.assertEqual(
            musicx.query_one(
                "SELECT name FROM markers WHERE id = ?", (marker["id"],)
            )["name"],
            "原标记",
        )

        deleted_asset = self.client.delete(
            f"/api/assets/{self.asset['id']}", headers=headers
        )
        self.assertEqual(deleted_asset.status_code, 404)
        self.assertIsNotNone(
            musicx.query_one(
                "SELECT id FROM assets WHERE id = ?", (self.asset["id"],)
            )
        )

        renamed_project = self.client.patch(
            f"/api/projects/{self.project['id']}",
            headers=headers,
            json={"name": "不应生效"},
        )
        self.assertEqual(renamed_project.status_code, 404)
        self.assertEqual(
            musicx.query_one(
                "SELECT name FROM projects WHERE id = ?", (self.project["id"],)
            )["name"],
            self.project["name"],
        )

    def test_task_polling_and_cancel_are_scoped_to_project(self):
        other = musicx.create_project("任务隔离中的另一个项目")
        task_id = uuid.uuid4().hex
        musicx.TASKS[task_id] = {
            "id": task_id,
            "status": "running",
            "progress": 0.5,
            "message": "处理中",
            "log": "",
            "result": None,
            "project_id": self.project["id"],
        }
        self.addCleanup(musicx.TASKS.pop, task_id, None)
        headers = {"X-Project-Id": str(other["id"])}

        polled = self.client.get(f"/api/tasks/{task_id}", headers=headers)
        cancelled = self.client.post(f"/api/tasks/{task_id}/cancel", headers=headers)

        self.assertEqual(polled.status_code, 404)
        self.assertEqual(cancelled.status_code, 404)
        self.assertFalse(musicx.TASKS[task_id].get("cancel_requested"))
        self.assertEqual(
            self.client.get(
                f"/api/tasks/{task_id}",
                headers={"X-Project-Id": str(self.project["id"])},
            ).status_code,
            200,
        )

    def test_unknown_project_header_does_not_fall_back(self):
        response = self.client.get(
            "/api/project", headers={"X-Project-Id": "99999999"}
        )
        self.assertEqual(response.status_code, 404)

        recovered = self.client.post(
            f"/api/projects/{self.project['id']}/activate",
            headers={"X-Project-Id": "99999999"},
        )
        self.assertEqual(recovered.status_code, 200)

    def test_delete_project_is_atomic_and_defers_file_removal(self):
        clip = self._create_clip()
        project_id = self.project["id"]
        asset_path = Path(self.asset["path"])
        conn = sqlite3.connect(musicx.DB_PATH)
        conn.execute(
            "CREATE TRIGGER fail_project_delete BEFORE DELETE ON projects "
            "BEGIN SELECT RAISE(ABORT, 'boom'); END"
        )
        conn.commit()
        conn.close()

        failed = self.client.delete(f"/api/projects/{project_id}")
        self.assertEqual(failed.status_code, 500)
        self.assertIsNotNone(
            musicx.query_one("SELECT id FROM projects WHERE id = ?", (project_id,))
        )
        self.assertIsNotNone(
            musicx.query_one("SELECT id FROM clips WHERE id = ?", (clip["id"],))
        )

        conn = sqlite3.connect(musicx.DB_PATH)
        conn.execute("DROP TRIGGER fail_project_delete")
        conn.commit()
        conn.close()
        deleted = self.client.delete(f"/api/projects/{project_id}")
        self.assertEqual(deleted.status_code, 200)
        self.assertIsNone(
            musicx.query_one("SELECT id FROM projects WHERE id = ?", (project_id,))
        )
        self.assertIsNone(
            musicx.query_one("SELECT id FROM clips WHERE id = ?", (clip["id"],))
        )
        self.assertIsNone(
            musicx.query_one("SELECT id FROM assets WHERE id = ?", (self.asset["id"],))
        )
        # 物理文件延迟交给存储清理回收，不在删除项目时立即 unlink
        self.assertTrue(asset_path.exists())


if __name__ == "__main__":
    unittest.main()
