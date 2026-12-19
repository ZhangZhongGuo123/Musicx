"""片段效果机架（自动应用）的回归测试：不真的调用 ffmpeg。"""

from __future__ import annotations

import json
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from musicx.audio import processing

SOURCE_ROW = {
    "id": "src1",
    "project_id": 1,
    "filename": "src.wav",
    "path": "/tmp/src.wav",
    "play_path": "",
    "duration": 10.0,
    "sample_rate": 48000,
    "channels": 2,
    "bitrate": 0,
    "codec": "pcm_s16le",
    "size": 1,
    "stem_role": "",
    "origin": "",
    "created_at": "2026-01-01T00:00:00",
}


def make_clip(**overrides):
    clip = {
        "id": "c1",
        "track_id": "t1",
        "asset_id": "src1",
        "name": "片段",
        "start": 0.0,
        "src_in": 1.5,
        "src_out": 6.5,
        "gain": 1.0,
        "fade_in": 0.0,
        "fade_out": 0.0,
        "envelope": "[]",
        "rack": "",
        "rack_source_id": "",
    }
    clip.update(overrides)
    return clip


class RackRevertTest(unittest.TestCase):
    def test_empty_chain_goes_back_to_source_and_drops_render(self):
        clip = make_clip(
            asset_id="render1",
            rack='[{"operation": "gain", "params": {"db": 3}, "bypass": false}]',
            rack_source_id="src1",
        )
        statements: list[tuple[str, tuple]] = []

        def fake_query(sql, args=()):
            if "FROM assets" in sql:
                return SOURCE_ROW
            if "FROM clips" in sql:
                return make_clip(asset_id="src1")
            return None

        with (
            patch.object(processing, "query_one", side_effect=fake_query),
            patch.object(
                processing,
                "execute",
                side_effect=lambda sql, args=(): statements.append((sql, args)),
            ),
            patch.object(processing.media, "delete_asset_if_unused") as prune,
        ):
            result = processing.apply_clip_rack(clip, [])

        self.assertTrue(result["reverted"])
        self.assertEqual(result["clip"]["asset_id"], "src1")
        self.assertTrue(result["clip"]["rack"] == [])
        self.assertTrue(any("UPDATE clips SET asset_id" in sql for sql, _ in statements))
        prune.assert_called_once_with("render1")

    def test_all_bypassed_steps_behave_like_empty(self):
        clip = make_clip(asset_id="render1", rack="[]", rack_source_id="src1")

        def fake_query(sql, args=()):
            if "FROM clips" in sql:
                return make_clip(asset_id="src1")
            return SOURCE_ROW

        with (
            patch.object(processing, "query_one", side_effect=fake_query),
            patch.object(processing, "execute"),
            patch.object(processing.media, "delete_asset_if_unused"),
        ):
            result = processing.apply_clip_rack(
                clip,
                [{"operation": "gain", "params": {"db": 6}, "bypass": True}],
            )
        self.assertTrue(result["reverted"])


class RackRenderTest(unittest.TestCase):
    def _run(self, clip, steps):
        statements: list[tuple[str, tuple]] = []
        inserted: list[tuple] = []

        def fake_execute(sql, args=()):
            statements.append((sql, args))
            if sql.startswith("INSERT INTO assets"):
                inserted.append(args)

        updated = make_clip(
            asset_id="new1",
            rack=json.dumps(steps, ensure_ascii=False),
            rack_source_id="src1",
        )

        def fake_query(sql, args=()):
            if "FROM clips" in sql:
                return updated
            return SOURCE_ROW

        fake_run = types.SimpleNamespace(returncode=0, stderr="", stdout="")
        with (
            patch.object(processing, "query_one", side_effect=fake_query),
            patch.object(processing, "execute", side_effect=fake_execute),
            patch.object(processing.subprocess, "run", return_value=fake_run),
            patch.object(processing, "probe_audio", return_value={
                "duration": 10.0,
                "sample_rate": 48000,
                "channels": 2,
                "bitrate": 0,
                "codec": "pcm_s16le",
                "size": 100,
            }),
            patch.object(processing, "compute_peaks", return_value=[]),
            patch.object(processing, "write_peak_cache"),
            patch.object(processing.media, "delete_asset_if_unused") as prune,
        ):
            result = processing.apply_clip_rack(clip, steps)
        return result, statements, inserted, prune

    def test_renders_from_source_and_keeps_trim(self):
        clip = make_clip()

        result, statements, inserted, prune = self._run(
            clip,
            [{"operation": "gain", "params": {"db": 3}, "bypass": False}],
        )

        self.assertFalse(result["reverted"])
        self.assertEqual(len(inserted), 1)
        update = next(sql for sql, _ in statements if sql.startswith("UPDATE clips SET asset_id"))
        self.assertIn("src_in = ?", update)
        self.assertIn("rack_source_id = ?", update)
        args = next(args for sql, args in statements if sql.startswith("UPDATE clips SET asset_id"))
        # 裁剪保留：src_in 1.5 / src_out 6.5 原样写回，机架 JSON 与原件 id 一起落库
        self.assertEqual(args[1], 1.5)
        self.assertEqual(args[2], 6.5)
        self.assertEqual(args[4], "src1")
        # 首次应用时旧素材就是原件，不能删
        prune.assert_not_called()

    def test_second_apply_prunes_previous_render(self):
        clip = make_clip(
            asset_id="render1",
            rack='[{"operation": "gain", "params": {"db": 1}, "bypass": false}]',
            rack_source_id="src1",
        )

        result, statements, inserted, prune = self._run(
            clip,
            [{"operation": "gain", "params": {"db": 2}, "bypass": False}],
        )

        self.assertFalse(result["reverted"])
        prune.assert_called_once_with("render1")


class RackRevisionTest(unittest.TestCase):
    def test_older_revision_does_not_override_newer_result(self):
        clip = make_clip(id="revision-clip", asset_id="src1")
        statements: list[tuple[str, tuple]] = []

        def fake_query(sql, args=()):
            if "FROM clips" in sql:
                return make_clip(id="revision-clip", asset_id="src1")
            return SOURCE_ROW

        processing._rack_last_revision.pop(("revision-clip", ""), None)
        with (
            patch.object(processing, "query_one", side_effect=fake_query),
            patch.object(
                processing,
                "execute",
                side_effect=lambda sql, args=(): statements.append((sql, args)),
            ),
            patch.object(processing.media, "delete_asset_if_unused"),
        ):
            first = processing.apply_clip_rack(clip, [], revision=10)
            self.assertFalse(first.get("stale"))
            count = len(statements)
            stale = processing.apply_clip_rack(clip, [], revision=9)
        self.assertTrue(stale.get("stale"))
        self.assertEqual(len(statements), count, "过期版本不应再执行渲染/写库")

    def test_revisions_are_scoped_to_one_browser_session(self):
        clip = make_clip(id="separate-session-clip", asset_id="src1")
        statements: list[tuple[str, tuple]] = []

        def fake_query(sql, args=()):
            if "FROM clips" in sql:
                return make_clip(id="separate-session-clip", asset_id="src1")
            return SOURCE_ROW

        processing._rack_last_revision.pop(
            ("separate-session-clip", "old-tab"), None
        )
        processing._rack_last_revision.pop(
            ("separate-session-clip", "new-tab"), None
        )
        with (
            patch.object(processing, "query_one", side_effect=fake_query),
            patch.object(
                processing,
                "execute",
                side_effect=lambda sql, args=(): statements.append((sql, args)),
            ),
            patch.object(processing.media, "delete_asset_if_unused"),
        ):
            older_tab = processing.apply_clip_rack(
                clip, [], revision=10, session_id="old-tab"
            )
            newer_tab = processing.apply_clip_rack(
                clip, [], revision=100, session_id="new-tab"
            )
            older_tab_again = processing.apply_clip_rack(
                clip, [], revision=11, session_id="old-tab"
            )

        self.assertFalse(older_tab.get("stale"))
        self.assertFalse(newer_tab.get("stale"))
        self.assertFalse(
            older_tab_again.get("stale"),
            "另一个标签页较大的版本号不应使本标签页后续编辑永久过期",
        )


class RackRenderArgsTest(unittest.TestCase):
    def test_renders_whole_source_without_trim(self):
        args = processing._source_render_args(
            SOURCE_ROW,
            ["volume=3.0dB"],
            Path("/tmp/out.wav"),
        )
        command = " ".join(args)
        self.assertIn("-i /tmp/src.wav", command)
        self.assertIn("volume=3.0dB", command)
        self.assertNotIn("atrim", command)


if __name__ == "__main__":
    unittest.main()
