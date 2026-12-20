"""Tool status extraction: callbacks, summaries, setup state, and compatibility."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import app as musicx
from musicx.background import install as install_workers
from musicx.core import status_cache
from musicx.tools import status as tool_status


class ToolStatusTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self._previous_cache_file = status_cache._file()
        status_cache.configure(Path(self.tmp.name) / "status_cache.json")
        self._previous_callbacks = tool_status._callbacks.copy()
        tool_status._callbacks.clear()
        self.addCleanup(self._restore_runtime)

    def _restore_runtime(self):
        tool_status._callbacks.clear()
        tool_status._callbacks.update(self._previous_callbacks)
        status_cache.configure(self._previous_cache_file)

    def test_check_tool_reports_version_and_failure(self):
        with patch.object(tool_status.subprocess, "run") as run:
            run.return_value = SimpleNamespace(
                returncode=0,
                stdout="ffmpeg version 7.0\nsecond line\n",
                stderr="",
            )
            result = tool_status.check_tool("ffmpeg-custom")
            self.assertEqual(
                result,
                {"available": True, "version": "ffmpeg version 7.0", "error": ""},
            )
            self.assertEqual(run.call_args.args[0], ["ffmpeg-custom", "-version"])

            run.return_value = SimpleNamespace(
                returncode=1,
                stdout="",
                stderr="first\nlast failure\n",
            )
            failed = tool_status.check_tool("ffmpeg-custom")
            self.assertFalse(failed["available"])
            self.assertEqual(failed["error"], "last failure")

    def test_probe_ffmpeg_resolves_configured_callbacks_after_reconfiguration(self):
        calls = []

        def check(name):
            calls.append(name)
            return {"available": True, "version": f"{name} version", "error": ""}

        tool_status.configure(
            ffmpeg_path=lambda: "custom-ffmpeg",
            ffprobe_path=lambda: "custom-ffprobe",
            check_tool=check,
        )
        result = tool_status._probe_ffmpeg()
        self.assertTrue(result["available"])
        self.assertEqual(result["path"], "custom-ffmpeg")
        self.assertEqual(result["version"], "custom-ffmpeg version")
        self.assertEqual(result["ffprobe"]["version"], "custom-ffprobe version")
        self.assertEqual(calls, ["custom-ffmpeg", "custom-ffprobe"])

        tool_status.configure(
            ffmpeg_path=lambda: "next-ffmpeg",
            check_tool=lambda name: {
                "available": False,
                "version": "",
                "error": f"missing {name}",
            },
        )
        failed = tool_status._probe_ffmpeg()
        self.assertFalse(failed["available"])
        self.assertEqual(failed["path"], "next-ffmpeg")
        self.assertIn("missing next-ffmpeg", failed["error"])
        self.assertIn("MUSICX_FFMPEG", failed["error"])
        self.assertTrue(failed["install"])

    def test_check_ffmpeg_uses_cache_and_force_refreshes(self):
        probes = []

        def probe_one():
            probes.append("one")
            return {"available": True, "version": "one"}

        tool_status.configure(probe_ffmpeg=probe_one)
        self.assertEqual(tool_status.check_ffmpeg()["version"], "one")
        self.assertEqual(tool_status.check_ffmpeg()["version"], "one")
        self.assertEqual(probes, ["one"])

        tool_status.configure(
            probe_ffmpeg=lambda: probes.append("two") or {
                "available": False,
                "version": "two",
            }
        )
        refreshed = tool_status.check_ffmpeg(force=True)
        self.assertEqual(refreshed["version"], "two")
        self.assertEqual(probes, ["one", "two"])

    def test_tool_summary_compacts_ffmpeg_rubberband_and_engine_status(self):
        gpu_calls = []
        tool_status.configure(
            ffmpeg_path=lambda: "custom-ffmpeg",
            detect_gpu=lambda: gpu_calls.append(1) or {"name": "Test GPU"},
        )
        with patch.object(tool_status.shutil, "which", return_value=None):
            ffmpeg = tool_status._tool_summary(
                "ffmpeg", {"available": True, "version": "7.0", "error": ""}
            )
        self.assertEqual(ffmpeg, {
            "available": True,
            "version": "7.0",
            "path": "custom-ffmpeg",
            "error": "",
        })

        rubberband = tool_status._tool_summary("rubberband", {"available": False})
        self.assertEqual(rubberband["path"], "FFmpeg filter")
        self.assertIn("rubberband", rubberband["error"])

        engine = tool_status._tool_summary("demucs", {
            "available": True,
            "version": "4.0",
            "device": "cuda",
            "onnx_cuda": True,
            "python": "C:/runtime/python.exe",
            "models": [{"cached": True}, {"cached": False}],
        })
        self.assertEqual(engine["gpu"], "Test GPU")
        self.assertEqual(engine["runtime"], "GPU")
        self.assertEqual(engine["models_total"], 2)
        self.assertEqual(engine["models_cached"], 1)
        self.assertEqual(gpu_calls, [1])

    def test_tool_statuses_forwards_force_and_collects_every_probe(self):
        seen = {}

        def engine(name):
            def check(force=False):
                seen[name] = force
                return {"available": True}
            return check

        def optional(tool_id, force=False):
            seen[tool_id] = force
            return {"available": True, "id": tool_id}

        tool_status.configure(
            check_ffmpeg=engine("ffmpeg"),
            has_filter=lambda name: True,
            check_demucs=engine("demucs"),
            check_uvr=engine("uvr"),
            check_pymss=engine("pymss"),
            check_optional_tool=optional,
        )
        result = tool_status.tool_statuses(force=True)
        self.assertEqual(
            set(result),
            {
                "ffmpeg",
                "rubberband",
                "demucs",
                "uvr",
                "pymss",
                "deepfilter",
                "matchering",
                "whisper",
                "librosa",
                "ytdlp",
            },
        )
        self.assertTrue(result["rubberband"]["available"])
        for name in ("ffmpeg", "demucs", "uvr", "pymss", "deepfilter",
                     "matchering", "whisper", "librosa", "ytdlp"):
            self.assertTrue(seen[name], name)

    def test_setup_state_reads_overrides_model_root_and_saves_json(self):
        queries = []
        writes = []
        stored = {
            "done": True,
            "profile": "normal",
            "engine": "demucs",
            "model_root": "stale-models",
        }
        tool_status.configure(
            query_one=lambda sql, args=(): queries.append((sql, args)) or {
                "value": json.dumps(stored)
            },
            execute=lambda sql, args=(): writes.append((sql, args)),
            model_root=lambda: "active-models",
        )
        state = tool_status.load_setup_state()
        self.assertTrue(state["done"])
        self.assertEqual(state["profile"], "normal")
        self.assertEqual(state["model_root"], "active-models")
        self.assertEqual(queries[0][1], (tool_status.SETUP_STATE_KEY,))

        state["skipped"] = True
        tool_status.save_setup_state(state)
        self.assertIn("INSERT OR REPLACE", writes[0][0])
        saved_value = writes[0][1][1]
        self.assertIn('"skipped": true', saved_value)

        tool_status.configure(load_setup_state=lambda: {"done": True})
        self.assertTrue(tool_status.setup_completed())

    def test_setup_environment_reports_configured_paths_and_disk(self):
        disk = SimpleNamespace(free=1234, total=5678)
        tool_status.configure(
            base_dir=lambda: Path("C:/app"),
            data_dir=lambda: Path("C:/app/data"),
            export_dir=lambda: Path("C:/app/export"),
        )
        with patch.object(tool_status.shutil, "disk_usage", return_value=disk):
            environment = tool_status.setup_environment()
        # 期望值按当前平台的分隔符构造：Windows 为 C:\app，POSIX 为 C:/app
        self.assertEqual(environment["paths"], {
            "base": str(Path("C:/app")),
            "data": str(Path("C:/app/data")),
            "export": str(Path("C:/app/export")),
        })
        self.assertEqual(environment["disk"], {"free": 1234, "total": 5678})
        self.assertIn("python", environment)


class ToolStatusCompatibilityTest(unittest.TestCase):
    def test_app_patch_points_are_resolved_after_module_configuration(self):
        fake_versions = {
            "patched-ffmpeg": "ffmpeg patched",
            "patched-ffprobe": "ffprobe patched",
        }

        def check(name):
            return {"available": True, "version": fake_versions[name], "error": ""}

        with (
            patch.object(musicx, "FFMPEG", "patched-ffmpeg"),
            patch.object(musicx, "FFPROBE", "patched-ffprobe"),
            patch.object(musicx, "check_tool", side_effect=check),
        ):
            result = musicx._probe_ffmpeg()
        self.assertTrue(result["available"])
        self.assertEqual(result["version"], "ffmpeg patched")
        self.assertEqual(result["ffprobe"]["version"], "ffprobe patched")

    def test_health_route_uses_patched_check_ffmpeg(self):
        with patch.object(
            musicx,
            "check_ffmpeg",
            return_value={"available": True},
        ) as check_ffmpeg:
            response = musicx.app.test_client().get("/api/health")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.get_json()["ffmpeg_ready"])
        check_ffmpeg.assert_called_once_with()

    def test_ffmpeg_install_reaches_status_cache_through_runtime(self):
        with (
            patch.object(install_workers.shutil, "which", return_value="winget"),
            patch.object(musicx, "_setup_stage") as stage,
            patch.object(musicx, "_run_setup_command", return_value=0),
            patch.object(musicx, "_refresh_windows_path") as refresh_path,
            patch.object(musicx.status_cache, "invalidate") as invalidate,
            patch.object(
                musicx,
                "check_ffmpeg",
                return_value={"available": True, "version": "7.0"},
            ) as check_ffmpeg,
            patch.object(musicx, "_set_task") as set_task,
        ):
            musicx._install_ffmpeg("install-task")

        self.assertGreaterEqual(stage.call_count, 2)
        refresh_path.assert_called_once_with()
        invalidate.assert_called_once_with(["ffmpeg"])
        check_ffmpeg.assert_called_once_with(force=True)
        self.assertEqual(
            set_task.call_args.kwargs["result"],
            {"component": "ffmpeg", "status": {"available": True, "version": "7.0"}},
        )


if __name__ == "__main__":
    unittest.main()
