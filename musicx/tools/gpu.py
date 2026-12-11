"""GPU 检测与运行时版本选择。

安装器根据本机 GPU 自动选择 CUDA 版或 CPU 版 PyTorch / onnxruntime，
避免在独显机器上装到 CPU 版本后仍然显示“已安装”。
"""

from __future__ import annotations

import os
import re
import subprocess
import time

_CACHE: dict[str, object] = {"checked_at": 0.0, "gpu": None}
_TTL = 120.0


def _run(args: list[str], timeout: float = 10) -> str:
    try:
        result = subprocess.run(
            args,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        return result.stdout if result.returncode == 0 else ""
    except Exception:  # noqa: BLE001
        return ""


def _nvidia() -> dict | None:
    output = _run(
        [
            "nvidia-smi",
            "--query-gpu=name,driver_version,memory.total",
            "--format=csv,noheader",
        ]
    )
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if not lines:
        return None
    parts = [part.strip() for part in lines[0].split(",")]
    name = parts[0] if parts else "NVIDIA GPU"
    driver = parts[1] if len(parts) > 1 else ""
    memory = parts[2] if len(parts) > 2 else ""
    match = re.search(r"(\d+)\.(\d+)", driver)
    cuda = bool(match and (int(match.group(1)) >= 12))
    return {
        "vendor": "NVIDIA",
        "name": name,
        "driver": driver,
        "memory": memory,
        "cuda": cuda,
        "backend": "cuda",
    }


def _generic_video() -> dict | None:
    """没有 nvidia-smi 时识别显卡厂商，至少能在界面上提示 CPU 安装的原因。"""
    if os.name == "nt":
        output = _run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                "Get-CimInstance Win32_VideoController | "
                "Select-Object -ExpandProperty Name",
            ]
        )
        names = [line.strip() for line in output.splitlines() if line.strip()]
        name = next((item for item in names if "Microsoft" not in item), names[0] if names else "")
    else:
        output = _run(["sh", "-c", "lspci 2>/dev/null | grep -Ei 'vga|3d' | head -n 1"])
        name = output.strip()
    if not name:
        return None
    lower = name.lower()
    if "nvidia" in lower:
        return {"vendor": "NVIDIA", "name": name, "driver": "", "memory": "", "cuda": False, "backend": "cpu"}
    if "amd" in lower or "radeon" in lower:
        return {"vendor": "AMD", "name": name, "driver": "", "memory": "", "cuda": False, "backend": "cpu"}
    if "intel" in lower:
        return {"vendor": "Intel", "name": name, "driver": "", "memory": "", "cuda": False, "backend": "cpu"}
    return {"vendor": "Unknown", "name": name, "driver": "", "memory": "", "cuda": False, "backend": "cpu"}


def detect_gpu(force: bool = False) -> dict:
    """返回 {vendor,name,cuda,backend,torch_index}；结果缓存两分钟。"""
    now = time.time()
    cached = _CACHE.get("gpu")
    if not force and cached is not None and now - float(_CACHE["checked_at"]) < _TTL:
        return cached  # type: ignore[return-value]

    gpu = _nvidia() or _generic_video() or {
        "vendor": "",
        "name": "",
        "driver": "",
        "memory": "",
        "cuda": False,
        "backend": "cpu",
    }
    gpu["torch_index"] = torch_index_url(gpu)
    _CACHE["checked_at"] = now
    _CACHE["gpu"] = gpu
    return gpu


def torch_index_url(gpu: dict | None = None) -> str:
    override = os.environ.get("MUSICX_TORCH_INDEX")
    if override:
        return override
    gpu = gpu if gpu is not None else detect_gpu()
    if gpu.get("cuda"):
        return "https://download.pytorch.org/whl/cu128"
    return "https://download.pytorch.org/whl/cpu"


def variant(gpu: dict | None = None) -> str:
    gpu = gpu or detect_gpu()
    return "cuda" if gpu.get("cuda") else "cpu"
