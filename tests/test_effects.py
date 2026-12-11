"""effects.py 参数与滤镜链生成的回归测试。"""

from __future__ import annotations

import unittest

from musicx.audio import effects


class ResolveParamsTest(unittest.TestCase):
    def test_clamps_to_spec_range(self):
        values = effects.resolve_params("gain", {"db": 100})
        self.assertEqual(values["db"], 24)
        values = effects.resolve_params("gain", {"db": -100})
        self.assertEqual(values["db"], -24)

    def test_invalid_value_falls_back_to_default(self):
        values = effects.resolve_params("gain", {"db": "abc"})
        self.assertEqual(values["db"], 0)

    def test_unknown_operation(self):
        with self.assertRaises(ValueError):
            effects.resolve_params("nope", {})


class EffectChainTest(unittest.TestCase):
    def test_gain_chain(self):
        self.assertEqual(effects.effect_chain("gain", {"db": 6}, lambda name: False),
                         ["volume=6.0dB"])
        self.assertEqual(effects.effect_chain("gain", {"db": 0}, lambda name: False), [])

    def test_pitch_uses_rubberband_when_available(self):
        values = effects.resolve_params("pitch", {"semitones": 12})
        available = effects.effect_chain("pitch", values, lambda name: name == "rubberband")
        fallback = effects.effect_chain("pitch", values, lambda name: False)
        self.assertEqual(available, ["rubberband=pitch=2.0000"])
        self.assertTrue(any("asetrate" in item for item in fallback))
        self.assertTrue(any("atempo" in item for item in fallback))

    def test_build_chain_skips_bypass_and_rejects_unknown(self):
        steps = [
            {"operation": "gain", "params": {"db": 3}},
            {"operation": "highpass", "params": {"frequency": 80}, "bypass": True},
        ]
        chain = effects.build_chain(steps, lambda name: False)
        self.assertEqual(chain, ["volume=3.0dB"])

        with self.assertRaises(ValueError):
            effects.build_chain([{"operation": "nope"}], lambda name: False)

    def test_stretch_chain_halves_speed(self):
        self.assertEqual(effects.stretch_chain(2.0), ["atempo=0.50000"])

    def test_operations_metadata_is_complete(self):
        for key, definition in effects.OPERATIONS.items():
            self.assertIn("label", definition, key)
            for spec in definition["params"]:
                self.assertLessEqual(spec["min"], spec["default"], key)
                self.assertLessEqual(spec["default"], spec["max"], key)


if __name__ == "__main__":
    unittest.main()
