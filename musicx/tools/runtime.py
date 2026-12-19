"""工具运行时：虚拟环境定位、版本探测与可流式读取的子进程执行。

只依赖标准库，不导入 Flask / 数据库；安装器与 AI 能力共用这一层。
"""

from __future__ import annotations

from musicx.core import status_cache
import codecs
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = PROJECT_ROOT / "data"
TEMP_DIR = PROJECT_ROOT / "temp"
ASSET_DIR = DATA_DIR / "assets"

_STATUS_CACHE: dict[str, dict] = {}
_STATUS_TTL = 600.0


def venv_path(venv_name: str) -> Path:
    return PROJECT_ROOT / venv_name


# ---------------------------------------------------------------------------
# 包管理器：优先 uv，退回去 pip
#
# uv 的价值不在"快"，而在**硬链接**：同一个 torch 轮子在缓存里只存一份，
# 装进第二个环境时链接过去而不是复制。本项目要同时装 pymss / deepfilter /
# whisper 几个环境，torch 各 3.7 GB，用 pip 就是三份，用 uv 只有一份。
# 硬链接要求缓存与虚拟环境在同一个卷上，所以缓存目录默认放在项目旁边，
# 而不是 %LOCALAPPDATA%（那通常在 C:）。
# ---------------------------------------------------------------------------

UV_CACHE_ENV = "UV_CACHE_DIR"


def uv_bin() -> Path | None:
    """找项目自带的 uv（装在宿主 .venv 里），其次找 PATH。"""
    local = venv_path(".venv") / ("Scripts/uv.exe" if os.name == "nt" else "bin/uv")
    if local.exists():
        return local
    which = shutil.which("uv")
    return Path(which) if which else None


def uv_cache_dir() -> Path:
    override = os.environ.get(UV_CACHE_ENV)
    if override:
        return Path(override)
    return PROJECT_ROOT / ".uv-cache"


def uv_env(extra: dict | None = None) -> dict:
    env = os.environ.copy()
    env[UV_CACHE_ENV] = str(uv_cache_dir())
    env.setdefault("UV_LINK_MODE", "hardlink")
    if extra:
        env.update({key: str(value) for key, value in extra.items()})
    return env


def venv_command(base_python: Path, venv: Path) -> list[str]:
    """创建虚拟环境的命令：有 uv 用 uv，没有就用标准库。"""
    uv = uv_bin()
    if uv is not None:
        return [str(uv), "venv", "--python", str(base_python), str(venv)]
    return [str(base_python), "-m", "venv", str(venv)]


def pip_bootstrap_command(python: Path) -> list[str]:
    """升级 pip：uv 不需要这一步，返回空列表。"""
    if uv_bin() is not None:
        return []
    return [str(python), "-m", "pip", "install", "--upgrade", "pip"]


def pip_install_command(
    python: Path,
    packages: list[str],
    *,
    index_url: str | None = None,
    reinstall: bool = False,
) -> list[str]:
    uv = uv_bin()
    if uv is not None:
        args = [str(uv), "pip", "install", "--python", str(python)]
        if index_url:
            args += ["--index-url", index_url]
        if reinstall:
            args.append("--reinstall")
        return args + list(packages)
    args = [str(python), "-m", "pip", "install"]
    if index_url:
        args += ["--index-url", index_url]
    if reinstall:
        args.append("--force-reinstall")
    return args + list(packages)


def pip_uninstall_command(python: Path, packages: list[str]) -> list[str]:
    uv = uv_bin()
    if uv is not None:
        return [str(uv), "pip", "uninstall", "--python", str(python), *packages]
    return [str(python), "-m", "pip", "uninstall", "-y", *packages]


def venv_python(venv_name: str) -> Path:
    suffix = "Scripts/python.exe" if os.name == "nt" else "bin/python"
    return venv_path(venv_name) / suffix


def venv_script(venv_name: str, name: str) -> Path | None:
    suffix = ".exe" if os.name == "nt" else ""
    candidate = venv_path(venv_name) / "Scripts" / (name + suffix) if os.name == "nt" else venv_path(venv_name) / "bin" / (name + suffix)
    return candidate if candidate.exists() else None


def tool_env(extra: dict | None = None) -> dict:
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    if extra:
        env.update({key: str(value) for key, value in extra.items()})
    return env


def _iter_lines(stream):
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    buffer = ""
    while True:
        chunk = stream.read1(4096)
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


def _terminate(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                capture_output=True,
                timeout=15,
            )
        else:
            process.terminate()
    except Exception:  # noqa: BLE001
        try:
            process.kill()
        except Exception:  # noqa: BLE001
            pass


def run_stream(
    args: list[str],
    *,
    env: dict | None = None,
    on_line=None,
    on_process=None,
    cancel_check=None,
    timeout: float | None = None,
) -> int:
    """运行子进程并逐行回调；支持取消与超时，返回退出码。"""
    process = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env or tool_env(),
    )
    if on_process is not None:
        on_process(process)
    deadline = time.perf_counter() + timeout if timeout else None
    try:
        assert process.stdout is not None
        for line in _iter_lines(process.stdout):
            if cancel_check is not None and cancel_check():
                _terminate(process)
                break
            if deadline is not None and time.perf_counter() > deadline:
                _terminate(process)
                raise TimeoutError("处理超时")
            if on_line is not None:
                on_line(line)
        process.wait(timeout=30)
    finally:
        if process.poll() is None:
            _terminate(process)
    return process.returncode


def run_capture(args: list[str], *, timeout: float = 120, env: dict | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
    )


def _has_cuda_libs(python: Path) -> bool:
    """粗略检查 ctranslate2 需要的 CUDA 运行库是否已就位。"""
    needed = (
        {"cublas64_12.dll", "cudnn64_9.dll"}
        if os.name == "nt"
        else {"libcublas.so.12", "libcudnn.so.9"}
    )
    roots = [python.parent.parent]
    candidates: list[Path] = []
    for root in roots:
        candidates.extend(root.glob("Lib/site-packages/nvidia/*/bin"))
        candidates.extend(root.glob("lib/python*/site-packages/nvidia/*/bin"))
    cuda_path = os.environ.get("CUDA_PATH")
    if cuda_path:
        candidates.append(Path(cuda_path) / "bin")
    for part in os.environ.get("PATH", "").split(os.pathsep):
        if part:
            candidates.append(Path(part))
    found: set[str] = set()
    for folder in candidates:
        for name in needed:
            try:
                if (folder / name).exists():
                    found.add(name)
            except OSError:
                continue
    return needed <= found


def check_tool(tool_id: str, force: bool = False) -> dict:
    """检查工具虚拟环境与包版本；结果走 status_cache（磁盘持久化 + 过期后台刷新）。"""
    return status_cache.cached_status(
        f"tool:{tool_id}",
        force,
        lambda: _probe_tool(tool_id),
        ttl=_STATUS_TTL,
    )


def _probe_tool(tool_id: str) -> dict:
    from musicx.tools import catalog

    spec = catalog.tool(tool_id) or {}
    venv_name = spec.get("venv") or ""
    python = venv_python(venv_name) if venv_name else Path("")
    status = {
        "available": False,
        "version": "",
        "python": str(python) if venv_name else "",
        "venv": venv_name,
        "error": "",
    }
    if not venv_name or not python.exists():
        status["error"] = f"{spec.get('name') or tool_id} 未安装：请先在工具页下载"
    else:
        package = spec.get("package") or spec.get("module") or tool_id
        code = "import json, importlib.metadata as m\n"
        required = spec.get("require_modules") or []
        if required:
            code += "import " + ", ".join(str(item) for item in required) + "\n"
        gpu_check = spec.get("gpu_check")
        if gpu_check == "torch":
            code += "import torch\n"
        elif gpu_check == "ctranslate2":
            code += "import ctranslate2\n"
        code += f"info = {{'version': m.version({package!r}), 'cuda': False, 'gpu': ''}}\n"
        if gpu_check == "torch":
            code += (
                "try:\n"
                "    info['cuda'] = bool(torch.cuda.is_available())\n"
                "    if info['cuda']:\n"
                "        info['gpu'] = torch.cuda.get_device_name(0)\n"
                "except Exception:\n"
                "    pass\n"
            )
        elif gpu_check == "ctranslate2":
            cuda_libs = _has_cuda_libs(python)
            code += (
                "try:\n"
                "    info['cuda'] = bool(ctranslate2.get_supported_compute_types('cuda'))\n"
                f"    info['cuda'] = bool(info['cuda']) and {cuda_libs!r}\n"
                "except Exception:\n"
                "    info['cuda'] = False\n"
            )
        code += "print(json.dumps(info))"
        try:
            result = run_capture([str(python), "-c", code], timeout=60)
            if result.returncode == 0 and result.stdout.strip():
                status["available"] = True
                try:
                    info = json.loads(result.stdout.strip().splitlines()[-1])
                except (ValueError, IndexError):
                    info = {"version": result.stdout.strip().splitlines()[-1]}
                status["version"] = str(info.get("version") or "")
                status["cuda"] = bool(info.get("cuda"))
                status["gpu"] = str(info.get("gpu") or "")
                status["runtime"] = "GPU" if status["cuda"] else "CPU"
            else:
                tail = result.stderr.strip().splitlines()
                status["error"] = (tail[-1] if tail else "导入失败")[:300]
        except Exception as exc:  # noqa: BLE001
            status["error"] = str(exc)[:300]

    return status


def invalidate_tool(tool_id: str) -> None:
    _STATUS_CACHE.pop(tool_id, None)
    status_cache.invalidate([f"tool:{tool_id}"])


def ffmpeg_bin() -> str:
    return os.environ.get("MUSICX_FFMPEG", "ffmpeg")


def extract_audio(
    source: str,
    output: Path,
    *,
    start: float = 0.0,
    duration: float | None = None,
    sample_rate: int = 48000,
    channels: int = 2,
) -> None:
    """用 FFmpeg 把片段范围解码成统一格式，供 AI 工具读取。"""
    output.parent.mkdir(parents=True, exist_ok=True)
    args = [ffmpeg_bin(), "-y"]
    if start > 0:
        args += ["-ss", f"{start:.6f}"]
    if duration is not None:
        args += ["-t", f"{max(0.01, duration):.6f}"]
    args += [
        "-i",
        source,
        "-vn",
        "-ar",
        str(sample_rate),
        "-ac",
        str(channels),
        "-c:a",
        "pcm_s16le",
        str(output),
    ]
    result = run_capture(args, timeout=600)
    if result.returncode != 0:
        tail = result.stderr.strip().splitlines()
        raise RuntimeError("片段解码失败：" + (tail[-1] if tail else "未知错误"))
