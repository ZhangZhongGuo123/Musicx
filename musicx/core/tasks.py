"""后台任务框架：任务表、取消、子进程终止与输出行解析。

分轨 / 导出 / 批量处理共用。模块不依赖 Flask，也不持有项目数据。
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import uuid
from pathlib import Path


SEPARATE_LOCK = threading.Lock()
EXPORT_LOCK = threading.Lock()
MODEL_LOCK = threading.Lock()
FEATURE_LOCK = threading.Lock()
TASK_LOCK = threading.Lock()
TASKS: dict[str, dict] = {}
TASK_KEEP_FINISHED = 60

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_PROGRESS_NOISE_RE = re.compile(r"(\d{1,3})%\|")


def _clean_process_lines(chunk: str):
    """把子进程的一块输出拆成干净的行（兼容 tqdm 的 \\r 刷新与 ANSI 颜色）。"""
    text = _ANSI_RE.sub("", chunk)
    for part in re.split(r"[\r\n]+", text):
        line = part.strip()
        if line:
            yield line


def _is_progress_noise(line: str) -> bool:
    """判断一行是否是 tqdm 进度条（用于只把真正有用的信息写进任务日志）。"""
    if _PROGRESS_NOISE_RE.search(line):
        return True
    low = line.lower()
    if "it/s]" in low or "s/it]" in low:
        return True
    symbols = sum(1 for ch in line if ch in "█▉▊▋▌▍▎▏?|─━")
    return len(line) > 8 and symbols / len(line) > 0.5


def _append_task_log(task_id: str, line: str, limit: int = 4000) -> None:
    with TASK_LOCK:
        task = TASKS.get(task_id)
        if task is not None:
            task["log"] = (task["log"] + "\n" + line)[-limit:]


def _iter_process_lines(stream, encoding: str = "utf-8"):
    """以二进制方式实时读取子进程输出，按 \\r / \\n 切行。

    直接用文本模式迭代会等到换行才返回，tqdm 的 \\r 进度会一次性涌出，
    看起来就像进度条跳了四遍；这里逐块读取，进度能实时刷新。
    """
    import codecs

    decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
    buffer = ""
    while True:
        try:
            chunk = stream.read1(4096)
        except AttributeError:
            chunk = stream.read(4096)
        if not chunk:
            break
        buffer += decoder.decode(chunk)
        parts = re.split(r"[\r\n]+", buffer)
        buffer = parts.pop()
        for part in parts:
            line = part.strip()
            if line:
                yield line
    buffer += decoder.decode(b"", final=True)
    for part in re.split(r"[\r\n]+", buffer):
        line = part.strip()
        if line:
            yield line


def _set_task(task_id: str, **fields) -> None:
    with TASK_LOCK:
        task = TASKS.get(task_id)
        if task is not None:
            task.update(fields)


def _new_task(message: str, **extra) -> str:
    """注册一个后台任务，并顺手淘汰过期的历史任务。"""
    task_id = uuid.uuid4().hex
    with TASK_LOCK:
        TASKS[task_id] = {
            "id": task_id,
            "status": "queued",
            "progress": 0.0,
            "message": message,
            "log": "",
            "result": None,
            **extra,
        }
        finished = [
            key for key, value in TASKS.items()
            if value.get("status") in {"done", "error", "cancelled"}
        ]
        for key in finished[:-TASK_KEEP_FINISHED]:
            TASKS.pop(key, None)
    return task_id


class TaskCancelled(Exception):
    """用户主动取消任务。"""


def _task_cancelled(task_id: str) -> bool:
    with TASK_LOCK:
        return bool(TASKS.get(task_id, {}).get("cancel_requested"))


def _terminate_process(process: subprocess.Popen | None) -> None:
    """强制结束分离子进程（Windows 下连子进程树一起结束）。"""
    if process is None or process.poll() is not None:
        return
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
        else:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
    except Exception:  # noqa: BLE001
        try:
            process.kill()
        except Exception:  # noqa: BLE001
            pass


def _cancel_task_async(task_id: str) -> None:
    with TASK_LOCK:
        task = TASKS.get(task_id)
        if task is None:
            return
        task["cancel_requested"] = True
        if task.get("status") not in {"done", "error", "cancelled"}:
            task["status"] = "cancelling"
            task["message"] = "正在取消…"
        process = task.get("process")
    if process is not None:
        threading.Thread(
            target=_terminate_process, args=(process,), daemon=True
        ).start()


def _finish_cancelled(task_id: str, output_root: Path | None = None) -> None:
    if output_root is not None:
        shutil.rmtree(output_root, ignore_errors=True)
    _set_task(
        task_id,
        status="cancelled",
        message="已取消",
        process=None,
        progress=0.0,
    )
