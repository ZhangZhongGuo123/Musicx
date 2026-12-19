"""status_cache：探测结果缓存（新鲜命中 / 过期后台刷新 / 落盘 / 就地修补）。"""

from __future__ import annotations

import tempfile
import threading
import time
import unittest
from pathlib import Path

from musicx.core import status_cache


class StatusCacheTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = Path(self._tmp.name) / "status_cache.json"
        self._prev = status_cache._file()
        status_cache.configure(self.path)
        self.addCleanup(lambda: status_cache.configure(self._prev))

    def test_fresh_hit_skips_probe(self):
        calls = []
        value = status_cache.cached_status("k", False, lambda: calls.append(1) or {"ok": True})
        again = status_cache.cached_status("k", False, lambda: calls.append(2) or {"ok": False})
        self.assertEqual(value, {"ok": True})
        self.assertEqual(again, {"ok": True})
        self.assertEqual(len(calls), 1)

    def test_persisted_across_restart(self):
        status_cache.cached_status("k", False, lambda: {"ok": True})
        self.assertTrue(self.path.exists())
        # 模拟重启：清空内存，同一个文件路径重新 configure
        status_cache.configure(self.path)
        calls = []
        value = status_cache.cached_status("k", False, lambda: calls.append(1) or {"ok": False})
        self.assertEqual(value, {"ok": True})
        self.assertEqual(calls, [], "重启后应直接命中磁盘缓存")

    def test_stale_returns_old_and_refreshes_in_background(self):
        status_cache.store("k", {"v": 1}, checked_at=time.time() - status_cache.TTL - 10)
        refreshed = []
        value = status_cache.cached_status(
            "k", False, lambda: refreshed.append(1) or {"v": 2}
        )
        self.assertEqual(value, {"v": 1}, "过期也应先返回旧值，不能卡住页面")
        deadline = time.time() + 3
        while not refreshed and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(refreshed, [1])
        # 后台刷新完成后，内存里应已是新值
        deadline = time.time() + 3
        while time.time() < deadline:
            if status_cache.peek("k") == {"v": 2}:
                break
            time.sleep(0.02)
        self.assertEqual(status_cache.peek("k"), {"v": 2})

    def test_force_probes_synchronously(self):
        status_cache.store("k", {"v": 1})
        value = status_cache.cached_status("k", True, lambda: {"v": 2})
        self.assertEqual(value, {"v": 2})

    def test_update_mutates_without_probe(self):
        status_cache.cached_status("k", False, lambda: {"models": [1], "other": 2})
        ok = status_cache.update("k", lambda status: status.update({"models": [1, 2]}))
        self.assertTrue(ok)
        self.assertEqual(status_cache.peek("k"), {"models": [1, 2], "other": 2})

    def test_invalidate_clears_only_named_keys(self):
        status_cache.cached_status("a", False, lambda: {"v": "a"})
        status_cache.cached_status("b", False, lambda: {"v": "b"})
        status_cache.invalidate(["a"])
        self.assertIsNone(status_cache.peek("a"))
        self.assertEqual(status_cache.peek("b"), {"v": "b"})

    def test_invalidate_discards_an_inflight_background_refresh(self):
        status_cache.store(
            "k",
            {"v": "old"},
            checked_at=time.time() - status_cache.TTL - 10,
        )
        started = threading.Event()
        release = threading.Event()

        def slow_probe():
            started.set()
            release.wait(2)
            return {"v": "stale-refresh"}

        self.assertEqual(
            status_cache.cached_status("k", False, slow_probe),
            {"v": "old"},
        )
        self.assertTrue(started.wait(1), "后台刷新没有启动")
        status_cache.invalidate(["k"])
        self.assertIsNone(status_cache.peek("k"))

        release.set()
        deadline = time.time() + 2
        while time.time() < deadline:
            with status_cache._lock:
                if "k" not in status_cache._refreshing:
                    break
            time.sleep(0.01)

        self.assertIsNone(
            status_cache.peek("k"),
            "失效之前启动的刷新不能在完成后重新写回旧状态",
        )


if __name__ == "__main__":
    unittest.main()
