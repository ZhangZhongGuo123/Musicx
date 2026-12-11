"""UVR6 外部运行时。

UVR6 是 PyInstaller 打好的整包应用，自带 torch / onnxruntime / ffmpeg，
所以本项目不再为 UVR 建虚拟环境，只负责：

* 找到 ``UVR_CLI.exe``（无头入口）与它自己的模型库；
* 用 ``list-models`` / ``devices`` 探测已装模型与显卡；
* 读 ``uvr6/data/model_catalog.json`` 当作模型目录；
* 用 ``separate`` 跑分离，输出从 ``Written:`` 段解析。

只依赖标准库，不 import Flask / 数据库，避免循环依赖。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path

CLI_NAME = "UVR_CLI.exe"
GUI_NAME = "UVR.exe"
APP_DIR_NAME = "Ultimate Vocal Remover 6"

# 归档目录（UVR6 要求 models/ 下按架构分目录，不能是扁平库）
ARCH_DIRS = {
    "VR Arc": "VR_Models",
    "MDX-Net": "MDX_Net_Models",
    "Demucs": "Demucs_Models",
    "Apollo": "Apollo_Models",
    "MedleyVox": "MedleyVox_Models",
    "UniverSR": "UniverSR_Models",
    "AudioSR": "AudioSR_Models",
}

# list-models 的架构名 -> separate --method
ARCH_METHOD = {
    "VR Arc": "vr",
    "MDX-Net": "mdx",
    "Demucs": "demucs",
}

_MODEL_TYPE_GROUP = {
    "Vocals": "人声 / 伴奏",
    "Instrumental": "人声 / 伴奏",
    "Vocals / Instrumental": "人声 / 伴奏",
    "Instrumental / Vocals": "人声 / 伴奏",
    "Multi-Stem": "多轨 / 分乐器",
    "Drums": "多轨 / 分乐器",
    "Bass": "多轨 / 分乐器",
    "Percussion": "多轨 / 分乐器",
    "Guitar": "多轨 / 分乐器",
    "Keys": "多轨 / 分乐器",
    "Strings": "多轨 / 分乐器",
    "Wind": "多轨 / 分乐器",
    "Synthesizer": "多轨 / 分乐器",
    "Orchestra": "多轨 / 分乐器",
    "Denoise": "降噪 / 去混响",
    "Dereverb": "降噪 / 去混响",
    "Specialty": "降噪 / 去混响",
    "Karaoke": "卡拉 OK / 主唱和声",
    "Backing Vocals": "卡拉 OK / 主唱和声",
}

_TTL = 120.0
_cache: dict[str, tuple[float, object]] = {}


# ---------------------------------------------------------------------------
# 定位
# ---------------------------------------------------------------------------

def _as_root(value: str | os.PathLike | None) -> Path | None:
    """接受的输入可以是 UVR_CLI.exe、UVR.exe 或安装目录。"""
    if not value:
        return None
    path = Path(value).expanduser()
    try:
        if path.is_file():
            return path.parent
        if path.is_dir():
            return path
    except OSError:
        return None
    return None


def _registry_roots() -> list[Path]:
    """从卸载信息里读 UVR6 的 InstallLocation（ installer 会写进去 ）。"""
    if os.name != "nt":
        return []
    try:
        import winreg
    except ImportError:
        return []
    found: list[Path] = []
    locations = (
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    )
    for hive, subkey in locations:
        try:
            with winreg.OpenKey(hive, subkey) as key:
                for index in range(winreg.QueryInfoKey(key)[0]):
                    try:
                        with winreg.OpenKey(key, winreg.EnumKey(key, index)) as item:
                            try:
                                display = str(winreg.QueryValueEx(item, "DisplayName")[0] or "")
                            except OSError:
                                continue
                            low = display.lower()
                            if "vocal remover" not in low and "uvr" not in low:
                                continue
                            try:
                                install = str(winreg.QueryValueEx(item, "InstallLocation")[0] or "")
                            except OSError:
                                install = ""
                            root = _as_root(install.strip()) if install else None
                            if root is not None:
                                found.append(root)
                    except OSError:
                        continue
        except OSError:
            continue
    return found


def _builtin_roots() -> list[Path]:
    roots: list[Path] = []
    for env_name in ("LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA"):
        base = os.environ.get(env_name)
        if not base:
            continue
        for sub in (("Programs", APP_DIR_NAME), ("Programs", "UVR6"), (APP_DIR_NAME,)):
            roots.append(Path(base).joinpath(*sub))
    # AppData 被重定向到别的盘时，卸载信息里通常仍指向真实位置；这里只做兜底
    for drive in ("C:", "D:", "E:"):
        roots.append(Path(f"{drive}/Users/{os.environ.get('USERNAME', '')}/AppData/Local/Programs/{APP_DIR_NAME}"))
    return roots


def roots() -> list[Path]:
    """按优先级返回候选安装目录，去重且只留存在的。"""
    seen: set[str] = set()
    result: list[Path] = []
    candidates = [
        _as_root(os.environ.get("MUSICX_UVR6")),
        _as_root(os.environ.get("MUSICX_UVR6_ROOT")),
        *_registry_roots(),
        *_builtin_roots(),
    ]
    which = os.environ.get("PATH", "")
    for part in which.split(os.pathsep):
        if part and (Path(part) / CLI_NAME).exists():
            candidates.append(Path(part))
    for item in candidates:
        if item is None:
            continue
        try:
            key = str(item.resolve()).lower()
        except OSError:
            key = str(item).lower()
        if key in seen:
            continue
        seen.add(key)
        if (item / CLI_NAME).exists():
            result.append(item)
    return result


def cli() -> Path | None:
    override = os.environ.get("MUSICX_UVR6_CLI")
    if override:
        path = Path(override).expanduser()
        if path.is_file():
            return path
    found = roots()
    if not found:
        return None
    candidate = found[0] / CLI_NAME
    return candidate if candidate.exists() else None


def root() -> Path | None:
    path = cli()
    return path.parent if path else None


def data_dir() -> Path | None:
    app_root = root()
    if app_root is None:
        return None
    for sub in ("uvr6/data", "_internal/uvr6/data", "data"):
        candidate = app_root / sub
        if (candidate / "model_catalog.json").exists():
            return candidate
    return None


def version() -> str:
    app_root = root()
    if app_root is None:
        return ""
    for sub in ("uvr6/version.py", "_internal/uvr6/version.py"):
        path = app_root / sub
        if not path.exists():
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        # version.py 里 __version__ = VERSION，真正的字符串在 VERSION 上
        for pattern in (r'__version__\s*=\s*["\']([^"\']+)', r'^VERSION\s*=\s*["\']([^"\']+)'):
            match = re.search(pattern, text, re.MULTILINE)
            if match:
                return match.group(1)
    return ""


# ---------------------------------------------------------------------------
# 模型库
# ---------------------------------------------------------------------------

def managed_models_dir() -> Path:
    """没有装 UVR6 时用的自管模型库（同样按 UVR6 的架构目录组织）。"""
    from musicx.separation import models_registry

    configured = models_registry.get_model_root()
    if configured:
        return Path(configured) / "uvr6"
    return models_registry.DATA_DIR / "uvr6_models"


def models_dir() -> tuple[Path, str]:
    """返回 (模型库目录, 来源)。

    来源：
    * ``env``     —— MUSICX_UVR6_MODELS / UVR_MODELS_DIR 显式指定
    * ``uvr6``    —— 复用 UVR6 自己的模型库（推荐，GUI 与 Musicx 共用一份）
    * ``managed`` —— 项目自管库（没装 UVR6，或 UVR6 那份是空的）
    """
    for name in ("MUSICX_UVR6_MODELS", "UVR_MODELS_DIR"):
        value = os.environ.get(name)
        if value:
            return Path(value).expanduser(), "env"
    app_root = root()
    if app_root is not None:
        own = app_root / "models"
        if own.is_dir() and any(own.iterdir()):
            return own, "uvr6"
    return managed_models_dir(), "managed"


def arch_dir(models_root: Path, arch: str) -> Path:
    return models_root / ARCH_DIRS.get(arch, "Other_Models")


def find_model_file(models_root: Path, filename: str) -> Path | None:
    """按文件名在架构子目录里找权重（也兼容老的扁平库）。"""
    if not filename:
        return None
    direct = models_root / filename
    if direct.exists():
        return direct
    for folder in ARCH_DIRS.values():
        candidate = models_root / folder / filename
        if candidate.exists():
            return candidate
    try:
        for candidate in models_root.rglob(filename):
            if candidate.is_file():
                return candidate
    except OSError:
        return None
    return None


# ---------------------------------------------------------------------------
# 子进程
# ---------------------------------------------------------------------------

def base_env(extra: dict | None = None) -> dict:
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    env.pop("AUDIO_SEPARATOR_MODEL_DIR", None)
    if extra:
        env.update({key: str(value) for key, value in extra.items()})
    return env


def run(args: list[str], *, timeout: float = 120.0) -> subprocess.CompletedProcess:
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=base_env(),
    )


def global_args(models_root: Path | None = None) -> list[str]:
    """``UVR_CLI.exe`` 的全局参数必须写在子命令前面。"""
    exe = cli()
    if exe is None:
        return []
    args = [str(exe)]
    target = models_root
    if target is None:
        target, _source = models_dir()
    args += ["--models-dir", str(target)]
    return args


# ---------------------------------------------------------------------------
# 探测
# ---------------------------------------------------------------------------

def list_models(force: bool = False, models_root: Path | None = None) -> dict:
    """跑 ``list-models``，返回 {available, models:[{arch,name,file,known}], error}。"""
    key = f"models:{models_root or ''}"
    now = time.time()
    if not force:
        cached = _cache.get(key)
        if cached and now - cached[0] < _TTL:
            return cached[1]  # type: ignore[return-value]

    result: dict = {"available": False, "models": [], "error": "", "archs": []}
    prefix = global_args(models_root)
    if not prefix:
        result["error"] = "未检测到 UVR6（找不到 UVR_CLI.exe）"
        _cache[key] = (now, result)
        return result

    try:
        proc = run(prefix + ["list-models"], timeout=90)
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"UVR6 探测失败：{exc}"
        _cache[key] = (now, result)
        return result
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()
        result["error"] = (tail[-1] if tail else "list-models 执行失败")[:300]
        _cache[key] = (now, result)
        return result

    arch = ""
    for raw in (proc.stdout or "").splitlines():
        line = raw.rstrip()
        if not line.strip():
            continue
        header = re.match(r"^(\S.*?)\s*\((\d+)\)\s*:$", line)
        if header and not line.startswith(" "):
            arch = header.group(1).strip()
            if arch not in result["archs"]:
                result["archs"].append(arch)
            continue
        if not line.startswith(" "):
            continue
        item = _parse_model_line(line)
        if not item:
            continue
        item["arch"] = arch
        item["method"] = ARCH_METHOD.get(arch, "")
        result["models"].append(item)

    result["available"] = True
    _cache[key] = (now, result)
    return result


def _parse_model_line(line: str) -> dict | None:
    """``  UVR-MDX-NET Inst HQ 5  [known]`` -> {name, status, ready}。

    末尾的方括号是 UVR6 的状态标记：``known`` 可以直接跑，
    ``needs setup`` 表示缺配置（要在 GUI 里补模型卡），不能拿来做分离。
    """
    text = line.strip()
    if not text:
        return None
    name = text
    status = ""
    if text.endswith("]"):
        index = text.rfind("  [")
        if index > 0:
            name = text[:index].strip()
            status = text[index + 3 : -1].strip().lower()
    if not name:
        return None
    ready = status not in {"needs setup", "needs_setup", "broken", "invalid"}
    return {"name": name, "known": bool(status), "status": status, "ready": ready, "file": ""}


def devices(force: bool = False) -> dict:
    """跑 ``devices``，拿到 torch 版本与可见 GPU。"""
    key = "devices"
    now = time.time()
    if not force:
        cached = _cache.get(key)
        if cached and now - cached[0] < _TTL:
            return cached[1]  # type: ignore[return-value]

    info = {"cuda": False, "gpu": "", "torch": "", "raw": "", "error": ""}
    prefix = global_args()
    if not prefix:
        info["error"] = "未检测到 UVR6"
        _cache[key] = (now, info)
        return info
    try:
        proc = run(prefix + ["devices"], timeout=120)
    except Exception as exc:  # noqa: BLE001
        info["error"] = f"devices 执行失败：{exc}"
        _cache[key] = (now, info)
        return info
    text = (proc.stdout or "") + (proc.stderr or "")
    info["raw"] = text.strip()[:2000]
    first = text.strip().splitlines()[0] if text.strip() else ""
    match = re.search(r"torch\s+(\S+)", first)
    if match:
        info["torch"] = match.group(1)
    cuda = re.search(r"CUDA:\s*(.+)", first)
    if cuda:
        name = cuda.group(1).strip()
        if name and "not available" not in name.lower() and name.lower() != "cpu":
            info["cuda"] = True
            info["gpu"] = name.split("(")[0].strip()
    if proc.returncode != 0 and not info["torch"]:
        tail = text.strip().splitlines()
        info["error"] = (tail[-1] if tail else "devices 执行失败")[:300]
    _cache[key] = (now, info)
    return info


# ---------------------------------------------------------------------------
# 模型目录（读 UVR6 自带的 catalog，不联网）
# ---------------------------------------------------------------------------

def _read_json(path: Path) -> dict:
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def name_file_map(data_dir_path: Path) -> dict[str, str]:
    """UVR5/6 Download Center 的 ``显示名 -> 文件名`` 表。"""
    mapping: dict[str, str] = {}
    for name in ("download_checks.json", "download_checks_uvr6.json"):
        data = _read_json(data_dir_path / name)
        for key, value in data.items():
            if not isinstance(value, dict):
                continue
            for display, filename in value.items():
                if isinstance(filename, str) and filename:
                    mapping.setdefault(display, filename)
    return mapping


def stem(text: str) -> str:
    name = str(text or "").strip().lower().replace("\\", "/").rsplit("/", 1)[-1]
    for suffix in (".onnx", ".ckpt", ".pth", ".th", ".safetensors", ".pt"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def name_map(models_root: Path | None = None) -> dict[str, str]:
    """``文件名(去扩展名) -> 显示名``。

    UVR6 的 ``list-models`` 打印的是显示名，而目录里登记的是文件名；两者之间的
    对应关系写在 name mapper 里。它有两个来源，都要读：

    * 随包发布的 ``uvr6/data/<arch>_model_name_mapper.json``（键可能带扩展名）
    * 模型库里的 ``models/<arch>/model_data/model_name_mapper.json``（键是文件名去扩展名）
    """
    mapping: dict[str, str] = {}

    folder = data_dir()
    if folder is not None:
        for path in folder.glob("*model_name_mapper.json"):
            for key, value in _read_json(path).items():
                if isinstance(value, str) and value:
                    mapping.setdefault(stem(key), value)

    roots: list[Path] = []
    if models_root is not None:
        roots.append(models_root)
    else:
        roots.append(models_dir()[0])
    for root in roots:
        for path in root.glob("*/model_data/model_name_mapper.json"):
            for key, value in _read_json(path).items():
                if isinstance(value, str) and value:
                    mapping.setdefault(stem(key), value)
    return mapping


def catalog(force: bool = False) -> list[dict]:
    """UVR6 的模型目录：显示名、架构、类型、对应文件名。"""
    now = time.time()
    cached = _cache.get("catalog")
    if not force and cached and now - cached[0] < max(_TTL, 600):
        return cached[1]  # type: ignore[return-value]

    folder = data_dir()
    items: list[dict] = []
    if folder is not None:
        files = name_file_map(folder)
        aliases = name_map()
        data = _read_json(folder / "model_catalog.json")
        for entry in data.get("models") or []:
            if not isinstance(entry, dict):
                continue
            match = entry.get("match") or {}
            name = str(match.get("name") or "").strip()
            if not name:
                continue
            arch = str(match.get("arch") or "").strip()
            model_type = str(entry.get("model_type") or "").strip()
            filename = files.get(name, "")
            items.append({
                "name": name,
                "file": filename,
                "alias": aliases.get(stem(filename), "") if filename else "",
                "arch": arch,
                "method": ARCH_METHOD.get(arch, ""),
                "network": str(entry.get("network") or ""),
                "model_type": model_type,
                "categories": [str(item) for item in (entry.get("categories") or [])],
                "group": _MODEL_TYPE_GROUP.get(model_type, "其他"),
                "size": 0,
                "download": entry.get("download") or {},
            })
    _cache["catalog"] = (now, items)
    return items


def invalidate() -> None:
    _cache.clear()


def group_for(model_type: str) -> str:
    return _MODEL_TYPE_GROUP.get(model_type, "其他")


# ---------------------------------------------------------------------------
# 动作
# ---------------------------------------------------------------------------

def open_gui() -> bool:
    """拉起 UVR6 图形界面，让用户在自己熟悉的界面里装模型。"""
    app_root = root()
    if app_root is None:
        return False
    exe = app_root / GUI_NAME
    if not exe.exists():
        return False
    try:
        if os.name == "nt":
            os.startfile(str(exe))  # noqa: S606  (Windows 专用，等价于双击)
        else:
            subprocess.Popen([str(exe)], cwd=str(app_root))
    except OSError:
        return False
    return True


def separate_args(
    *,
    method: str,
    model: str,
    source: Path,
    output: Path,
    models_root: Path | None = None,
    cpu: bool = False,
    file_format: str = "WAV",
) -> list[str]:
    """构造无头分离命令行。

    ``--defaults`` 是必须的：不加会读 UVR6 GUI 保存的设置，其中最坑的是
    "输出到输入目录"，会把结果写到音频旁边而不是我们指定的目录。
    """
    prefix = global_args(models_root)
    if not prefix:
        raise RuntimeError("未检测到 UVR6（找不到 UVR_CLI.exe）")
    args = prefix + ["separate", "--method", method, "--model", model]
    args += ["--output", str(output), "--format", file_format, "--defaults"]
    if cpu:
        args.append("--cpu")
    args.append(str(source))
    return args


WRITTEN_RE = re.compile(r"^\s{2,}(.+\.(?:wav|flac|mp3))\s*$", re.IGNORECASE)


def parse_written(text: str) -> list[Path]:
    """从 ``Written:`` 段里取出绝对路径。"""
    paths: list[Path] = []
    collecting = False
    for line in text.splitlines():
        if line.strip().lower().startswith("written:"):
            collecting = True
            continue
        if not collecting:
            continue
        if not line.strip():
            if paths:
                break
            continue
        match = WRITTEN_RE.match(line)
        if match:
            paths.append(Path(match.group(1).strip()))
        elif paths:
            break
    return paths
