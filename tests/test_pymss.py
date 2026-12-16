"""PyMSS 命令行组装回归测试。

踩过的坑：`--model-dir` 是子命令参数，写到最前面会被 pymss 顶层 argparse 当成
子命令名（invalid choice），下载与分离都会在启动瞬间失败。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import app as musicx
from musicx.engines.providers import pymss as pymss_provider
from musicx.separation import separation


class PymssInferArgsTest(unittest.TestCase):
    def test_model_dir_follows_infer_subcommand(self):
        args = separation.pymss_infer_args(
            Path("/env/Scripts/python.exe"),
            Path("/models/pymss"),
            "UVR-DeNoise-Lite.pth",
            "/tmp/in.wav",
            Path("/tmp/out"),
            "cpu",
        )
        self.assertIn("infer", args)
        self.assertLess(args.index("infer"), args.index("--model-dir"))
        self.assertEqual(args[args.index("--model-dir") + 1], str(Path("/models/pymss")))
        self.assertGreater(args.index("UVR-DeNoise-Lite.pth"), args.index("--model-dir"))
        self.assertIn("--format", args)

    def test_device_flag_reflects_request(self):
        cpu = separation.pymss_infer_args(
            Path("py"), Path("m"), "x.pth", "in.wav", Path("o"), "cpu"
        )
        gpu = separation.pymss_infer_args(
            Path("py"), Path("m"), "x.pth", "in.wav", Path("o"), "cuda"
        )
        self.assertEqual(cpu[cpu.index("--device") + 1], "cpu")
        self.assertEqual(gpu[gpu.index("--device") + 1], "cuda")


class PymssDownloadCommandTest(unittest.TestCase):
    def test_download_puts_model_dir_after_subcommand(self):
        fake_python = Path(sys.executable)
        with patch.object(musicx, "pymss_paths", return_value=(fake_python, Path("/m/pymss"))):
            args = musicx._model_download_command("pymss", "UVR-DeNoise-Lite.pth")
        self.assertIn("download", args)
        self.assertLess(args.index("download"), args.index("--model-dir"))
        self.assertEqual(args[args.index("--model-dir") + 1], str(Path("/m/pymss")))
        self.assertEqual(args[-1], "UVR-DeNoise-Lite.pth")

    def test_missing_runtime_is_a_clear_error(self):
        with patch.object(
            musicx, "pymss_paths", return_value=(Path("/nowhere/python.exe"), Path("/m"))
        ):
            with self.assertRaises(RuntimeError) as ctx:
                musicx._model_download_command("pymss", "x.pth")
        self.assertIn("PyMSS 运行环境未安装", str(ctx.exception))


class PymssProviderPlanTest(unittest.TestCase):
    def test_plan_reuses_shared_arg_builder(self):
        provider = pymss_provider.PymssProvider()
        with (
            patch.object(provider, "_python", return_value=Path("/env/python.exe")),
            patch.object(provider, "_models_dir", return_value=Path("/m/pymss")),
        ):
            plan = provider.plan(
                model="UVR-DeNoise-Lite.pth",
                source=Path("/tmp/in.wav"),
                output_dir=Path("/tmp/out"),
                device="cuda",
            )
        self.assertIn("infer", plan.argv)
        self.assertLess(plan.argv.index("infer"), plan.argv.index("--model-dir"))
        self.assertEqual(plan.argv[plan.argv.index("--device") + 1], "cuda")


if __name__ == "__main__":
    unittest.main()
