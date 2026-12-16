"""分离引擎的抽象层：能力、探测、模型、执行计划。

为什么要有这一层：用户的机器上可能是 UVR6、也可能是 UVR5（只有 GUI，没有命令行）、
装着 audio-separator 的 Python 环境、Demucs-GUI 的嵌入式运行时、PyMSS、
或者 MSST（Music-Source-Separation-Training）。这些工具的模型格式、模型目录、
命令行都不一样，但**我们要的能力是一样的**：给人声/伴奏、给多轨、给降噪。

所以上层只问"谁能做分离"，不关心是谁做的：

    provider, status, reason = registry.resolve("separate", prefer="uvr")
    plan = provider.plan(model=..., source=..., output_dir=..., device="cuda")
    run(plan.argv, plan.env) → plan.collect(output_dir) → [Path, ...]

版本不一致、没装、装了但缺命令行，都在 EngineStatus 里说清楚，
由 registry 负责降级：`uvr6 → audio-separator → pymss → demucs → msst`。

只依赖标准库；探测失败不抛异常，一律落到 "不可用 + 原因 + 修复建议"。
"""

from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Protocol, runtime_checkable

# 能力名：上层用这些字符串提问，provider 自己声明支持哪些
CAP_SEPARATE = "separate"      # 一首歌拆成人声/伴奏
CAP_MULTISTEM = "multistem"    # 四轨、六轨、鼓组拆分
CAP_ENSEMBLE = "ensemble"      # 多模型融合
CAP_DENOISE = "denoise"        # 专门的降噪模型
CAP_DEREVERB = "dereverb"      # 去混响

CAPABILITIES = {
    CAP_SEPARATE: "人声 / 伴奏分离",
    CAP_MULTISTEM: "多轨 / 分乐器",
    CAP_ENSEMBLE: "多模型融合",
    CAP_DENOISE: "AI 降噪",
    CAP_DEREVERB: "AI 去混响",
}


@dataclass
class EngineStatus:
    """一个引擎此刻的状态。永远可构造，缺什么写在 error / notes 里。"""

    id: str
    name: str
    kind: str                       # "exe" | "python" | "missing"
    available: bool
    version: str = ""
    path: str = ""
    models_dir: str = ""
    models_source: str = ""         # uvr6 | managed | env | discovered
    cuda: bool = False
    device: str = "CPU"
    gpu: str = ""
    capabilities: frozenset[str] = frozenset()
    model_count: int = 0
    error: str = ""
    notes: list[str] = field(default_factory=list)
    outdated: bool = False          # 装了但版本太老
    min_version: str = ""

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "kind": self.kind,
            "available": self.available,
            "version": self.version,
            "path": self.path,
            "models_dir": self.models_dir,
            "models_source": self.models_source,
            "cuda": self.cuda,
            "device": self.device,
            "gpu": self.gpu,
            "capabilities": sorted(self.capabilities),
            "model_count": self.model_count,
            "error": self.error,
            "notes": list(self.notes),
            "outdated": self.outdated,
            "min_version": self.min_version,
        }


@dataclass
class ModelInfo:
    """跨引擎统一的模型描述。id 在引擎内唯一，全局唯一靠 (engine, id)。"""

    id: str
    label: str
    engine: str
    arch: str = ""
    method: str = ""
    group: str = "其他"
    file: str = ""
    size: int = 0
    cached: bool = False
    needs_setup: bool = False
    detail: dict = field(default_factory=dict)

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "engine": self.engine,
            "arch": self.arch,
            "method": self.method,
            "group": self.group,
            "file": self.file,
            "size": self.size,
            "cached": self.cached,
            "needs_setup": self.needs_setup,
            "detail": dict(self.detail),
        }


@dataclass
class RunPlan:
    """一次分离要跑什么：命令行、环境变量、产物怎么收。"""

    argv: list[str]
    env: dict
    output_dir: Path
    # collect(输出目录, 控制台全文) -> 产物列表；不同引擎的命名/清单方式不一样
    collect: Callable[[Path, str], list[Path]]
    model_display: str = ""
    engine_id: str = ""
    # 进度解析：把一行输出翻译成 (0-1 的进度, 中文提示) ；None 表示不提进度
    interpret: Callable[[str], tuple[float, str] | None] | None = None


@runtime_checkable
class EngineProvider(Protocol):
    id: str
    name: str
    aliases: tuple[str, ...]
    capabilities: frozenset[str]

    def probe(self) -> EngineStatus: ...
    def models(self) -> list[ModelInfo]: ...
    def resolve(self, model: str) -> str: ...
    def plan(self, *, model: str, source: Path, output_dir: Path, device: str) -> RunPlan: ...
    def guidance(self) -> str: ...


# ---------------------------------------------------------------------------
# 共用小工具
# ---------------------------------------------------------------------------

def base_env(extra: dict | None = None) -> dict:
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    env["PYTHONWARNINGS"] = "ignore"
    if extra:
        env.update({key: str(value) for key, value in extra.items()})
    return env


def run_capture(argv: list[str], *, timeout: float = 60.0, env: dict | None = None) -> tuple[int, str]:
    """跑一条命令，返回 (退出码, 合并输出)。失败也返回，不抛。"""
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=env or base_env(),
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return 2, f"{type(exc).__name__}: {exc}"
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def first_version(text: str, pattern: str = r"(\d+\.\d+(?:\.\d+)?(?:[+-][\w.]+)?)") -> str:
    match = re.search(pattern, text or "")
    return match.group(1) if match else ""


def version_tuple(text: str) -> tuple[int, ...]:
    nums = re.findall(r"\d+", text or "")
    return tuple(int(item) for item in nums[:3]) if nums else ()


def is_outdated(found: str, minimum: str) -> bool:
    if not found or not minimum:
        return False
    return version_tuple(found) < version_tuple(minimum)


def wavs_in(folder: Path) -> list[Path]:
    """默认的产物收集：目录里的音频文件，按名字排序。"""
    if not folder.is_dir():
        return []
    suffixes = (".wav", ".flac", ".mp3")
    return sorted(
        (path for path in folder.rglob("*") if path.suffix.lower() in suffixes and path.is_file()),
        key=lambda path: path.name.lower(),
    )


def existing(*candidates: str | os.PathLike | None) -> Path | None:
    for item in candidates:
        if not item:
            continue
        path = Path(item).expanduser()
        try:
            if path.exists():
                return path
        except OSError:
            continue
    return None


def which_any(names: list[str], extra_dirs: list[Path] | None = None) -> Path | None:
    """在额外目录和 PATH 里找一个可执行文件。"""
    import shutil

    for folder in extra_dirs or []:
        for name in names:
            candidate = folder / name
            if candidate.exists():
                return candidate
    for name in names:
        found = shutil.which(name)
        if found:
            return Path(found)
    return None


# ---------------------------------------------------------------------------
# 模型名的归一化与匹配
#
# 同一个模型在不同工具里叫法不同：UVR6 的 list-models 打印显示名（还是别名，
# 比如 MB-Ro-Kara-Aufr33-Viperx），audio-separator 用文件名，MSST 用相对路径。
# 用户手里还可能是旧版的文件名。匹配只能靠"去扩展名 + 去符号 + 小写"再比。
# ---------------------------------------------------------------------------

MODEL_SUFFIXES = (".onnx", ".ckpt", ".pth", ".th", ".safetensors", ".pt", ".bin")


def normalize_model(text: str) -> str:
    name = str(text or "").strip().lower().replace("\\", "/").rsplit("/", 1)[-1]
    for suffix in MODEL_SUFFIXES:
        if name.endswith(suffix):
            name = name[: -len(suffix)]
            break
    return re.sub(r"[^0-9a-z]+", " ", name).strip()


def stem_of(text: str) -> str:
    name = str(text or "").strip().lower().replace("\\", "/").rsplit("/", 1)[-1]
    for suffix in MODEL_SUFFIXES:
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def pick_model(query: str, candidates: list[tuple[str, list[str]]]) -> str | None:
    """在候选里找 query。

    ``candidates`` 是 ``[(run_id, [可匹配的名字...])]``，先精确后宽松：
    1. 任一名与 query 归一化后相等；
    2. 一个是另一个的子串，且长度够（避免 "1" 这种误配）。
    """
    wanted = normalize_model(query)
    if not wanted:
        return None
    for run_id, names in candidates:
        if any(normalize_model(name) == wanted for name in names if name):
            return run_id
    for run_id, names in candidates:
        for name in names:
            other = normalize_model(name)
            if len(wanted) >= 8 and len(other) >= 8 and (other in wanted or wanted in other):
                return run_id
    return None
