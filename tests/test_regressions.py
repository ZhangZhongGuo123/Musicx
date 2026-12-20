from __future__ import annotations

import sqlite3
import struct
import sys
import tempfile
import types
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import app as musicx
from musicx.separation import models_registry, separation
from musicx.tools import installers as tool_installers
from musicx.audio import waveform_cache


class ModelScanTest(unittest.TestCase):
    def test_scan_limit_does_not_remove_unvisited_models(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            base = Path(temp_dir)
            root = base / "models"
            root.mkdir()
            paths = [root / "one.onnx", root / "two.onnx"]
            for path in paths:
                path.write_bytes(b"model")

            with (
                patch.object(models_registry, "DATA_DIR", base),
                patch.object(models_registry, "DB_PATH", base / "models.db"),
                patch.object(
                    models_registry,
                    "roots",
                    return_value=[{"path": str(root), "engine": "uvr"}],
                ),
                patch.object(models_registry, "MAX_FILES_PER_ROOT", 1),
            ):
                models_registry.init()
                with closing(sqlite3.connect(models_registry.DB_PATH)) as conn, conn:
                    conn.executemany(
                        "INSERT INTO model_files"
                        "(path, engine, name, ext, size, mtime, sha, home, spec_id, scanned_at) "
                        "VALUES(?, 'uvr', ?, '.onnx', 5, 0, '', '', '', 'old')",
                        [(str(path.resolve()), path.name) for path in paths],
                    )

                result = models_registry.scan()

                with closing(sqlite3.connect(models_registry.DB_PATH)) as conn:
                    indexed = {
                        row[0]
                        for row in conn.execute("SELECT path FROM model_files")
                    }
                self.assertEqual(result["skipped"], 1)
                self.assertEqual(indexed, {str(path.resolve()) for path in paths})

    def test_scan_removes_index_entries_from_removed_root(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            base = Path(temp_dir)
            root = base / "models"
            root.mkdir()
            model_path = root / "cached.onnx"
            model_path.write_bytes(b"model")
            configured_roots = [{"path": str(root), "engine": "uvr"}]

            with (
                patch.object(models_registry, "DATA_DIR", base),
                patch.object(models_registry, "DB_PATH", base / "models.db"),
                patch.object(
                    models_registry,
                    "roots",
                    side_effect=lambda: configured_roots.copy(),
                ),
            ):
                models_registry.init()
                models_registry.scan()
                configured_roots.clear()
                models_registry.scan()

                with closing(sqlite3.connect(models_registry.DB_PATH)) as conn:
                    indexed = conn.execute(
                        "SELECT COUNT(*) FROM model_files"
                    ).fetchone()[0]
                self.assertEqual(indexed, 0)


class ModelDiscoveryTest(unittest.TestCase):
    def _build_fake_apps(self, base: Path) -> tuple[Path, Path]:
        demucs = base / "Demucs"
        checkpoints = demucs / "models" / "hub" / "checkpoints"
        checkpoints.mkdir(parents=True)
        (checkpoints / "955717e8-8726e21a.th").write_bytes(b"demucs")
        python = demucs / "python311-embed" / "python.exe"
        python.parent.mkdir(parents=True)
        python.write_bytes(b"")
        (python.parent / "Lib" / "site-packages" / "demucs").mkdir(parents=True)

        uvr = base / "UVR5"
        models = uvr / "models"
        models.mkdir(parents=True)
        (models / "Kim_Vocal_2.onnx").write_bytes(b"uvr")
        (uvr / "UVR5.exe").write_bytes(b"")

        return demucs, uvr

    def test_discover_finds_runtimes_and_model_roots(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            base = Path(temp_dir)
            demucs_root, uvr_root = self._build_fake_apps(base)

            with (
                patch.object(models_registry, "DATA_DIR", base),
                patch.object(models_registry, "DB_PATH", base / "models.db"),
                patch.object(models_registry, "default_roots", return_value=[]),
                patch.object(models_registry, "MIN_DISCOVERY_MODEL_BYTES", 0),
                patch.object(
                    models_registry,
                    "_search_bases",
                    return_value=[(demucs_root, 4), (uvr_root, 4)],
                ),
            ):
                models_registry.init()
                result = models_registry.discover(deep=False, budget_seconds=10)

                root_paths = {item["path"] for item in result["roots"]}
                self.assertIn(str((demucs_root / "models").resolve()), root_paths)
                self.assertIn(str((uvr_root / "models").resolve()), root_paths)

                engines = {(item["engine"], item["kind"]) for item in result["runtimes"]}
                self.assertIn(("demucs", "python"), engines)
                self.assertIn(("uvr", "exe"), engines)

                runtime = models_registry.runtime_for("demucs")
                self.assertIsNotNone(runtime)
                self.assertTrue(runtime["path"].endswith("python.exe"))

                models_registry.scan()
                self.assertEqual(
                    models_registry.best_home("demucs"),
                    str((demucs_root / "models").resolve()),
                )
                self.assertEqual(
                    models_registry.best_home("uvr"),
                    str((uvr_root / "models").resolve()),
                )

    def test_discover_is_idempotent(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            base = Path(temp_dir)
            demucs_root, uvr_root = self._build_fake_apps(base)

            with (
                patch.object(models_registry, "DATA_DIR", base),
                patch.object(models_registry, "DB_PATH", base / "models.db"),
                patch.object(models_registry, "default_roots", return_value=[]),
                patch.object(models_registry, "MIN_DISCOVERY_MODEL_BYTES", 0),
                patch.object(
                    models_registry,
                    "_search_bases",
                    return_value=[(demucs_root, 4), (uvr_root, 4)],
                ),
            ):
                models_registry.init()
                models_registry.discover(budget_seconds=10)
                models_registry.discover(budget_seconds=10)

                with closing(sqlite3.connect(models_registry.DB_PATH)) as conn:
                    roots = conn.execute(
                        "SELECT COUNT(*) FROM model_roots WHERE source = 'discovered'"
                    ).fetchone()[0]
                    runtimes = conn.execute("SELECT COUNT(*) FROM runtimes").fetchone()[0]
                self.assertEqual(roots, 2)
                self.assertEqual(runtimes, 2)


class TorchVariantPlanTest(unittest.TestCase):
    """有显卡时不能让 CPU 版 PyTorch 被当成“已安装”跳过升级。"""

    python = Path(sys.executable)
    cuda_gpu = {"cuda": True, "name": "NVIDIA GeForce RTX 5060", "vendor": "NVIDIA"}
    cpu_gpu = {"cuda": False, "name": "Intel UHD", "vendor": "Intel"}

    def plan(self, state, gpu_info):
        with patch.object(tool_installers, "torch_state", return_value=state):
            return tool_installers.torch_install_plan(self.python, ["torch", "torchaudio"], gpu_info)

    def test_cpu_install_is_forced_to_gpu(self):
        plan = self.plan("cpu", self.cuda_gpu)
        self.assertEqual(plan["action"], "reinstall")
        # pip 用 --force-reinstall，uv 用 --reinstall，两者都表示"重装覆盖"
        flags = set(plan["args"])
        self.assertTrue(
            {"--force-reinstall", "--reinstall"} & flags,
            f"缺少重装参数：{plan['args']}",
        )
        self.assertIn("https://download.pytorch.org/whl/cu128", plan["args"])

    def test_cuda_install_is_skipped(self):
        plan = self.plan("cuda:12.8", self.cuda_gpu)
        self.assertEqual(plan["action"], "skip")
        self.assertEqual(plan["args"], [])

    def test_cpu_install_without_gpu_is_skipped(self):
        plan = self.plan("cpu", self.cpu_gpu)
        self.assertEqual(plan["action"], "skip")

    def test_missing_torch_installs_without_force(self):
        plan = self.plan("missing", self.cuda_gpu)
        self.assertEqual(plan["action"], "install")
        flags = set(plan["args"])
        self.assertFalse({"--force-reinstall", "--reinstall"} & flags)


class ModelIdValidationTest(unittest.TestCase):
    def test_non_string_model_ids_are_ignored(self):
        with (
            patch.object(
                musicx,
                "query_one",
                side_effect=[
                    {"id": "clip-id", "asset_id": "asset-id"},
                    {"id": "asset-id"},
                ],
            ),
            patch.object(musicx, "active_project", return_value={"id": 1}),
            patch.object(musicx, "capture_snapshot", return_value={}),
            patch.object(musicx, "UVR_MODELS", [{"id": ["invalid"], "label": "bad"}]),
        ):
            response = musicx.app.test_client().post(
                "/api/separate",
                json={"clip_id": "clip-id", "engine": "uvr"},
                headers={"Origin": "http://localhost"},
            )

        self.assertEqual(response.status_code, 400)


class WaveSampleRateTest(unittest.TestCase):
    def test_binary_samples_use_fresh_wave_cache_rate(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            audio_path = Path(temp_dir) / "audio.wav"
            audio_path.write_bytes(b"source")
            stat = audio_path.stat()
            asset = {
                "id": "asset-id",
                "path": str(audio_path),
                "sample_rate": 48000,
                "channels": 1,
                "duration": 4.0,
            }
            metadata = {
                "v": musicx.WAVE_VERSION,
                "rate": 8000,
                "mtime": int(stat.st_mtime),
                "size": stat.st_size,
                "pcm": False,
            }
            decoded = struct.pack("<f", 0.25) * 4000

            with (
                patch.object(musicx, "query_one", return_value=asset),
                patch.object(musicx, "read_wave_meta", return_value=metadata),
                patch.object(
                    musicx.subprocess,
                    "run",
                    return_value=types.SimpleNamespace(
                        returncode=0,
                        stdout=decoded,
                    ),
                ) as run,
            ):
                response = musicx.app.test_client().get(
                    "/api/assets/asset-id/samples"
                    "?start=1&end=1.5&format=i16"
                )

            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["X-Rate"], "8000")
            self.assertEqual(len(response.data), 4000 * 2)
            command = run.call_args.args[0]
            self.assertEqual(command[command.index("-ar") + 1], "8000")


class WaveCacheRegressionTest(unittest.TestCase):
    def test_compute_peaks_uses_expected_bucket_rate(self):
        with patch.object(
            waveform_cache.subprocess,
            "run",
            return_value=types.SimpleNamespace(returncode=0, stdout=b"\x00\x40"),
        ):
            peaks = waveform_cache.compute_peaks(Path("unused.wav"), 0.002)
        self.assertEqual(peaks, [1.0])

    def test_peak_window_decodes_samples(self):
        with patch.object(
            waveform_cache.subprocess,
            "run",
            return_value=types.SimpleNamespace(returncode=0, stdout=b"\x00\x40"),
        ):
            peaks = waveform_cache.compute_peak_window(
                Path("unused.wav"), 0, 0.1, 1, 48000
            )
        self.assertEqual(peaks, [1.0])

    def test_build_cache_writes_wave_and_metadata(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            base = Path(temp_dir)
            source = base / "source.wav"
            source.write_bytes(b"source")
            cache = base / "cache"
            cache.mkdir()
            samples = waveform_cache.array("h", [100, -100, 200, -200])

            with (
                patch.object(waveform_cache, "PEAK_DIR", cache),
                patch.object(
                    waveform_cache,
                    "probe_audio",
                    return_value={"duration": 0.001, "sample_rate": 8000},
                ),
                patch.object(
                    waveform_cache,
                    "decode_mono_pcm",
                    return_value=samples,
                ),
            ):
                meta = waveform_cache.build_wave_cache(
                    "asset", source, 8000, require_pcm=True
                )
                paths = waveform_cache.wave_paths("asset")
                self.assertIsNotNone(meta)
                self.assertTrue(paths[0].exists())
                self.assertTrue(paths[1].exists())
                self.assertTrue(paths[2].exists())

    def test_build_cache_does_not_persist_pcm_by_default(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            base = Path(temp_dir)
            source = base / "source.wav"
            source.write_bytes(b"source")
            cache = base / "cache"
            cache.mkdir()
            samples = waveform_cache.array("h", [100, -100, 200, -200])

            with (
                patch.object(waveform_cache, "PEAK_DIR", cache),
                patch.object(
                    waveform_cache,
                    "probe_audio",
                    return_value={"duration": 0.001, "sample_rate": 8000},
                ),
                patch.object(
                    waveform_cache,
                    "decode_mono_pcm",
                    return_value=samples,
                ),
            ):
                meta = waveform_cache.build_wave_cache("asset", source, 8000)
                paths = waveform_cache.wave_paths("asset")
                self.assertIsNotNone(meta)
                self.assertFalse(meta["pcm"])
                self.assertTrue(paths[0].exists())
                self.assertTrue(paths[1].exists())
                self.assertFalse(paths[2].exists())


class SeparationRuntimeBindingsTest(unittest.TestCase):
    def test_remix_worker_bindings_are_available(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            remix_row = {
                "id": "remix-id",
                "source_asset_id": "asset-id",
                "engine": "uvr",
                "model": "model.onnx",
                "stems": "[]",
                "gains": "{}",
                "mix_asset_id": "mix-id",
            }
            with (
                patch.object(separation, "ASSET_DIR", Path(temp_dir)),
                patch.object(
                    separation.subprocess,
                    "run",
                    return_value=types.SimpleNamespace(returncode=0, stderr=""),
                ),
                patch.object(
                    separation,
                    "add_asset",
                    return_value={"id": "mix-id", "name": "mix.wav"},
                ),
                patch.object(
                    separation,
                    "query_one",
                    side_effect=[{"mix_asset_id": "old-mix"}, remix_row],
                ),
                patch.object(separation, "execute"),
                patch.object(separation, "delete_asset_if_unused"),
                patch.object(
                    separation,
                    "serialize_remix",
                    return_value={"id": "remix-id"},
                ),
            ):
                result = separation.create_remix(
                    {"id": "clip-id", "name": "source"},
                    {"id": "asset-id", "filename": "source.wav", "project_id": 1},
                    [],
                    [],
                )

        self.assertEqual(result["remix"]["id"], "remix-id")

    def test_stem_placement_has_database_query_helper(self):
        with patch.object(separation, "query_all", return_value=[]):
            placed = separation._place_stem_tracks({}, {"project_id": 1}, [], [], True)
        self.assertEqual(placed, 0)


class WaveMetaRouteTest(unittest.TestCase):
    """首次访问不在请求线程里解码：返回 202 让前端轮询。"""

    def test_stale_cache_returns_202_and_starts_background_build(self):
        asset = {"id": "asset-id", "path": "unused.wav", "sample_rate": 48000,
                 "channels": 2, "duration": 10.0}
        with (
            patch.object(musicx, "query_one", return_value=asset),
            patch.object(musicx, "is_wave_cache_fresh", return_value=False),
            patch.object(musicx, "wave_build_state", return_value=""),
            patch.object(musicx, "start_wave_build") as start,
        ):
            response = musicx.app.test_client().get("/api/assets/asset-id/wave")

        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.get_json()["status"], "building")
        start.assert_called_once()

    def test_build_failure_returns_500(self):
        asset = {"id": "asset-id", "path": "unused.wav", "sample_rate": 48000,
                 "channels": 2, "duration": 10.0}
        with (
            patch.object(musicx, "query_one", return_value=asset),
            patch.object(musicx, "is_wave_cache_fresh", return_value=False),
            patch.object(musicx, "wave_build_state", return_value="failed"),
        ):
            response = musicx.app.test_client().get("/api/assets/asset-id/wave")

        self.assertEqual(response.status_code, 500)


if __name__ == "__main__":
    unittest.main()
