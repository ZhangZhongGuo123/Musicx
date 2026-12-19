"""引擎抽象层的单元测试：不依赖本机装了什么。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.core import status_cache
from musicx.engines import base, registry


class FakeProvider:
    """最小 provider：只回答"我在不在"，不真的跑任何东西。"""

    def __init__(
        self,
        engine_id: str,
        *,
        available: bool = True,
        capabilities=None,
        version: str = "1.0.0",
        error: str = "",
        outdated: bool = False,
    ) -> None:
        self.id = engine_id
        self.name = engine_id.upper()
        self.aliases = ()
        self.capabilities = frozenset(capabilities or {base.CAP_SEPARATE})
        self.auto_download = False
        self._available = available
        self._version = version
        self._error = error
        self._outdated = outdated

    def probe(self) -> base.EngineStatus:
        return base.EngineStatus(
            id=self.id,
            name=self.name,
            kind="exe" if self._available else "missing",
            available=self._available,
            version=self._version,
            capabilities=self.capabilities,
            error=self._error,
            outdated=self._outdated,
            min_version="2.0" if self._outdated else "",
        )

    def models(self):
        return []

    def resolve(self, model: str) -> str:
        return model

    def plan(self, **kwargs):
        raise NotImplementedError

    def guidance(self) -> str:
        return f"安装 {self.id} 的方法"


class RegistryTest(unittest.TestCase):
    def setUp(self):
        # provider 状态已持久化进 status_cache：测试用假 provider 会覆盖真实 id，
        # 这里改用临时缓存文件，避免污染 data/status_cache.json
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        previous = status_cache._file()
        status_cache.configure(Path(self._tmp.name) / "status_cache.json")
        self.addCleanup(lambda: status_cache.configure(previous))

    def install(self, providers):
        patcher = patch.object(registry, "providers", return_value=providers)
        patcher.start()
        self.addCleanup(patcher.stop)
        registry.invalidate()

    def test_picks_the_first_available_in_preference_order(self):
        self.install([
            FakeProvider("uvr6", available=False, error="没装"),
            FakeProvider("audio_separator", available=True, version="0.40.0"),
        ])
        provider, status, reason = registry.resolve(base.CAP_SEPARATE)
        self.assertEqual(reason, "")
        self.assertEqual(provider.id, "audio_separator")
        self.assertEqual(status.version, "0.40.0")
        self.assertTrue(status.notes, "降级时应当留下原因")

    def test_no_engine_gives_actionable_reason(self):
        self.install([FakeProvider("uvr6", available=False, error="没装")])
        provider, status, reason = registry.resolve(base.CAP_SEPARATE)
        self.assertIsNone(provider)
        self.assertIn("没有可用的分离引擎", reason)
        self.assertIn("安装 uvr6 的方法", reason)
        self.assertIn("没装", reason)

    def test_family_restricts_candidates(self):
        self.install([
            FakeProvider("uvr6", available=False, error="没装"),
            FakeProvider("audio_separator", available=False, error="也没装"),
            FakeProvider("pymss", available=True),
        ])
        provider, _status, _reason = registry.resolve(base.CAP_SEPARATE, family="uvr")
        self.assertIsNone(provider, "UVR 家族都不可用时不能悄悄换成 PyMSS")

        provider, _status, _reason = registry.resolve(base.CAP_SEPARATE)
        self.assertEqual(provider.id, "pymss")

    def test_capability_filter(self):
        self.install([
            FakeProvider("demucs", capabilities={base.CAP_SEPARATE}),
            FakeProvider("uvr6", capabilities={base.CAP_SEPARATE, base.CAP_ENSEMBLE}),
        ])
        provider, _status, reason = registry.resolve(base.CAP_ENSEMBLE)
        self.assertEqual(provider.id, "uvr6")
        self.assertEqual(reason, "")

        provider, _status, reason = registry.resolve(base.CAP_DEREVERB)
        self.assertIsNone(provider)
        self.assertIn("没有任何引擎支持", reason)

    def test_outdated_engine_is_reported(self):
        self.install([FakeProvider("uvr6", available=False, outdated=True, error="脚本格式变了")])
        _provider, _status, reason = registry.resolve(base.CAP_SEPARATE)
        self.assertIn("版本过旧", reason)
        self.assertIn("2.0", reason)

    def test_family_status_prefers_available_member(self):
        self.install([
            FakeProvider("uvr6", available=False, error="没装"),
            FakeProvider("audio_separator", available=True, version="0.40.0"),
        ])
        family = registry.family_status("uvr")
        self.assertTrue(family["available"])
        self.assertEqual(family["active"], "audio_separator")
        self.assertEqual(len(family["members"]), 2)

    def test_family_status_all_missing(self):
        self.install([
            FakeProvider("uvr6", available=False, error="没装 UVR6"),
            FakeProvider("audio_separator", available=False, error="没装 audio-separator"),
        ])
        family = registry.family_status("uvr")
        self.assertFalse(family["available"])
        self.assertEqual(family["active"], "")
        self.assertIn("没装 UVR6", family["error"])


class ModelMatchingTest(unittest.TestCase):
    def test_extension_and_symbols_are_ignored(self):
        self.assertEqual(
            base.normalize_model("UVR-MDX-NET-Inst_HQ_5.onnx"),
            base.normalize_model("uvr mdx net inst hq 5"),
        )

    def test_pick_prefers_exact_then_loose(self):
        candidates = [
            ("MDX-Net Model: UVR-MDX-NET Inst HQ 5", ["UVR-MDX-NET-Inst_HQ_5.onnx"]),
            ("MB-Ro-Kara-Aufr33-Viperx", ["mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt"]),
        ]
        self.assertEqual(
            base.pick_model("UVR-MDX-NET-Inst_HQ_5.onnx", candidates),
            "MDX-Net Model: UVR-MDX-NET Inst HQ 5",
        )
        self.assertEqual(
            base.pick_model("mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt", candidates),
            "MB-Ro-Kara-Aufr33-Viperx",
        )
        self.assertIsNone(base.pick_model("完全不相干的名字", candidates))

    def test_short_queries_do_not_match_loosely(self):
        candidates = [("Some Long Model Name Here", ["some_long_model_name_here.ckpt"])]
        self.assertIsNone(base.pick_model("1", candidates))
        self.assertIsNone(base.pick_model("model", candidates))


class VersionTest(unittest.TestCase):
    def test_version_compare(self):
        self.assertTrue(base.is_outdated("0.19.9", "0.20"))
        self.assertFalse(base.is_outdated("0.20.0", "0.20"))
        self.assertFalse(base.is_outdated("", "0.20"))

    def test_first_version_from_noisy_output(self):
        self.assertEqual(base.first_version("torch 2.11.0+cu128 | CUDA: x"), "2.11.0+cu128")
        self.assertEqual(base.first_version("no digits here"), "")


if __name__ == "__main__":
    unittest.main()
