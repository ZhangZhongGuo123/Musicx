"""Guard Blueprint runtime references after incremental app.py extraction."""

from __future__ import annotations

import ast
import unittest
from pathlib import Path

import app as musicx
from musicx.audio import processing as processing_audio
from musicx.background import features as feature_workers
from musicx.background import install as install_workers
from musicx.core import status_cache
from musicx.separation import separation
from musicx.web import exports as export_routes
from musicx.web import tools as tool_routes


class RuntimeBindingsTest(unittest.TestCase):
    def test_blueprint_runtime_references_exist_on_app_module(self):
        missing = []
        for root in (Path("musicx/web"), Path("musicx/background")):
            for path in sorted(root.glob("*.py")):
                tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
                aliases = {
                    alias.asname or alias.name
                    for node in ast.walk(tree)
                    if isinstance(node, ast.ImportFrom)
                    and node.module == "musicx.web.runtime"
                    for alias in node.names
                    if alias.name == "runtime"
                }
                for node in ast.walk(tree):
                    if (
                        isinstance(node, ast.Attribute)
                        and isinstance(node.value, ast.Name)
                        and node.value.id in aliases
                        and not hasattr(musicx, node.attr)
                    ):
                        missing.append(f"{path}:{node.lineno}:{node.attr}")
        self.assertEqual(missing, [])

    def test_background_worker_dependencies_keep_compatible_identity(self):
        expected = {
            "_clip_ai_worker": feature_workers._clip_ai_worker,
            "_music_analysis_worker": feature_workers._music_analysis_worker,
            "_transcribe_worker": feature_workers._transcribe_worker,
            "_url_import_worker": feature_workers._url_import_worker,
            "_setup_install_worker": install_workers._setup_install_worker,
            "_batch_process_worker": processing_audio._batch_process_worker,
            "_separation_worker": separation._separation_worker,
            "_pymss_worker": separation._pymss_worker,
            "_uvr_worker": separation._uvr_worker,
            "_vocal_split_worker": separation._vocal_split_worker,
            "_model_download_command": tool_routes._model_download_command,
            "_model_download_worker": tool_routes._model_download_worker,
            "_export_worker": export_routes._export_worker,
        }
        for name, worker in expected.items():
            with self.subTest(name=name):
                self.assertIs(getattr(musicx, name), worker)
        self.assertIs(musicx.status_cache, status_cache)


if __name__ == "__main__":
    unittest.main()
