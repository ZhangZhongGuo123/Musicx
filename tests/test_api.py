"""接口层回归测试：使用 Flask test_client 走真实路由。

每个用例都在 data/musicx.db 的临时副本上运行，并自建项目，
不会改动真实工程与素材文件。

运行：.venv\\Scripts\\python.exe -m unittest discover -s tests -v
"""

from __future__ import annotations

import shutil
import sqlite3
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import app as musicx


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
        self.asset = musicx.query_one("SELECT * FROM assets WHERE duration >= 6 LIMIT 1")
        self.assertIsNotNone(self.asset, "测试库需要至少一个 6 秒以上的素材")
        self.client = musicx.app.test_client()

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
        self.assertEqual(response.status_code, 200)
        response.close()


class ToolsApiTest(ApiCase):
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

    def test_bad_track_volume_returns_400(self):
        response = self.client.patch(
            f"/api/tracks/{self.track['id']}", json={"volume": "loud"}
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("音量", response.get_json()["error"])


class VideoImportTest(ApiCase):
    """视频容器导入：只留音轨，画面不进 data/。"""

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
        result = subprocess.run(args, capture_output=True)
        if result.returncode != 0:
            self.skipTest(f"本机 FFmpeg 无法生成测试视频：{result.stderr[-200:]}")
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


if __name__ == "__main__":
    unittest.main()
