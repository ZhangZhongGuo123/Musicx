"""tasks.py 后台任务框架的回归测试。"""

from __future__ import annotations

import io
import tempfile
import unittest
from pathlib import Path

from musicx.core import tasks


class TaskRegistryTest(unittest.TestCase):
    def setUp(self):
        tasks.TASKS.clear()

    def test_new_and_update_task(self):
        task_id = tasks._new_task("排队")
        self.assertEqual(tasks.TASKS[task_id]["status"], "queued")
        tasks._set_task(task_id, status="running", progress=0.5)
        self.assertEqual(tasks.TASKS[task_id]["status"], "running")
        self.assertEqual(tasks.TASKS[task_id]["progress"], 0.5)

    def test_task_pruning_keeps_finished_history_bounded(self):
        for _ in range(tasks.TASK_KEEP_FINISHED + 5):
            tid = tasks._new_task("done")
            tasks._set_task(tid, status="done")
        tasks._new_task("new")
        finished = [t for t in tasks.TASKS.values() if t["status"] == "done"]
        self.assertLessEqual(len(finished), tasks.TASK_KEEP_FINISHED)

    def test_append_log_truncates(self):
        task_id = tasks._new_task("log")
        for index in range(50):
            tasks._append_task_log(task_id, f"line-{index}", limit=100)
        log = tasks.TASKS[task_id]["log"]
        self.assertLessEqual(len(log), 101)
        self.assertIn("line-49", log)
        self.assertNotIn("line-0", log)

    def test_cancel_sets_flag(self):
        task_id = tasks._new_task("run")
        tasks._set_task(task_id, status="running")
        tasks._cancel_task_async(task_id)
        self.assertTrue(tasks.TASKS[task_id]["cancel_requested"])
        self.assertEqual(tasks.TASKS[task_id]["status"], "cancelling")

    def test_finish_cancelled_cleans_output(self):
        task_id = tasks._new_task("run")
        temp = Path(tempfile.mkdtemp(prefix="musicx-task-"))
        (temp / "stem.wav").write_bytes(b"x")
        tasks._finish_cancelled(task_id, temp)
        self.assertFalse(temp.exists())
        self.assertEqual(tasks.TASKS[task_id]["status"], "cancelled")


class OutputParsingTest(unittest.TestCase):
    def test_iter_process_lines_handles_cr(self):
        stream = io.BytesIO(b"10%\r20%\r30%\nnext line\n")
        self.assertEqual(list(tasks._iter_process_lines(stream)), ["10%", "20%", "30%", "next line"])

    def test_progress_noise_detection(self):
        self.assertTrue(tasks._is_progress_noise("100%|██████████| 3/3"))
        self.assertFalse(tasks._is_progress_noise("Separating track vocals"))
        self.assertFalse(tasks._is_progress_noise("Selected model is a bag of 4 models"))


if __name__ == "__main__":
    unittest.main()
