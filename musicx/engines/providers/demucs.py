"""引擎 provider：Demucs（pip 环境、Demucs-GUI 的嵌入式运行时都能用）。

Demucs 的模型不在本地目录里挑，而是 ``-n htdemucs`` 这样的名字，权重由 torch hub
按需下载并缓存。所以这里的"模型目录"其实是 TORCH_HOME。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from musicx.engines import base

MIN_VERSION = "4.0"

MODELS = (
    ("htdemucs", "HTDemucs · 四轨（默认）"),
    ("htdemucs_ft", "HTDemucs FT · 四轨（微调，质量更好）"),
    ("htdemucs_6s", "HTDemucs 6s · 六轨（含吉他/钢琴）"),
    ("hdemucs_mmi", "HDemucs MMI · 四轨"),
    ("mdx_extra", "MDX Extra · 四轨"),
    ("mdx_extra_q", "MDX Extra Q · 四轨（体积小）"),
)


class DemucsProvider:
    id = "demucs"
    name = "Demucs"
    aliases = ("demucs", "htdemucs")
    # 缺模型时这个引擎会不会自己去下载（UVR6 不会，它只管已装的）
    auto_download = True
    capabilities = frozenset({base.CAP_SEPARATE, base.CAP_MULTISTEM})

    def _python(self) -> Path | None:
        for name in ("MUSICX_DEMUCS_PYTHON", "MUSICX_DEMUCS"):
            value = os.environ.get(name)
            if value:
                path = Path(value).expanduser()
                if path.is_file():
                    return path
                found = base.existing(path / "Scripts/python.exe", path / "bin/python", path / "python.exe")
                if found:
                    return found
        root = _root()
        found = base.existing(
            root / ".venv-demucs" / "Scripts/python.exe",
            root / ".venv-demucs" / "bin/python",
            root.parent / "Demucs" / "python311-embed" / "python.exe",
        )
        if found:
            return found
        try:
            from musicx.separation import models_registry

            runtime = models_registry.runtime_for("demucs")
            if runtime:
                return Path(runtime["path"])
        except Exception:  # noqa: BLE001
            pass
        return None

    def _torch_home(self) -> Path:
        value = os.environ.get("MUSICX_DEMUCS_MODELS")
        if value:
            return Path(value).expanduser()
        try:
            from musicx.separation import models_registry

            managed = models_registry.get_model_root()
            if managed:
                return Path(managed) / "demucs"
            discovered = models_registry.best_home("demucs")
            if discovered:
                return Path(discovered)
        except Exception:  # noqa: BLE001
            pass
        return _root().parent / "Demucs" / "models"

    def probe(self) -> base.EngineStatus:
        python = self._python()
        torch_home = self._torch_home()
        status = base.EngineStatus(
            id=self.id,
            name=self.name,
            kind="python" if python else "missing",
            available=False,
            capabilities=self.capabilities,
            path=str(python or ""),
            models_dir=str(torch_home),
            models_source="managed",
        )
        if python is None:
            status.error = "未检测到 Demucs 运行环境"
            return status
        code, out = base.run_capture(
            [str(python), "-c", "import importlib.metadata as m;print(m.version('demucs'))"],
            timeout=60,
        )
        if code != 0:
            # Demucs-GUI 的嵌入式运行时有 demucs 包，但没有 dist-info（读不到版本号）
            probe, probe_out = base.run_capture(
                [str(python), "-c", "import demucs;print(getattr(demucs,'__version__',''))"],
                timeout=90,
            )
            if probe != 0:
                status.error = "找到 Python 但 import demucs 失败：" + probe_out.strip()[-160:]
                return status
            status.version = base.first_version(probe_out)
            status.notes.append("运行时没有版本元数据（多为 Demucs-GUI 的嵌入式 Python），按可用处理")
        else:
            status.version = base.first_version(out)
        if status.version and base.is_outdated(status.version, MIN_VERSION):
            status.outdated = True
            status.min_version = MIN_VERSION
            status.error = f"Demucs {status.version} 过旧"
            return status
        device = self._device(python)
        status.cuda = bool(device.get("cuda"))
        status.device = "CUDA" if status.cuda else "CPU"
        status.gpu = device.get("gpu", "")
        status.model_count = len(MODELS)
        status.available = True
        return status

    def _device(self, python: Path) -> dict:
        code = (
            "import json\n"
            "i={'cuda':False,'gpu':''}\n"
            "try:\n"
            "    import torch\n"
            "    i['cuda']=bool(torch.cuda.is_available())\n"
            "    i['gpu']=torch.cuda.get_device_name(0) if i['cuda'] else ''\n"
            "except Exception:\n"
            "    pass\n"
            "print(json.dumps(i))"
        )
        rc, out = base.run_capture([str(python), "-c", code], timeout=90)
        if rc != 0:
            return {}
        try:
            return json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {}

    def models(self) -> list[base.ModelInfo]:
        torch_home = self._torch_home()
        cache = torch_home / "hub" / "checkpoints"
        items: list[base.ModelInfo] = []
        for name, label in MODELS:
            cached = False
            if cache.is_dir():
                cached = any(cache.glob("*.th")) or any(cache.glob("*.bin"))
            items.append(base.ModelInfo(
                id=name,
                label=label,
                engine=self.id,
                arch="Demucs",
                file=name,
                cached=cached,
            ))
        return items

    def resolve(self, model: str) -> str:
        return model

    def plan(self, *, model: str, source: Path, output_dir: Path, device: str) -> base.RunPlan:
        python = self._python()
        if python is None:
            raise RuntimeError("Demucs 不可用：找不到运行环境")
        output_dir.mkdir(parents=True, exist_ok=True)
        torch_home = self._torch_home()
        env = base.base_env({
            "TORCH_HOME": str(torch_home),
            "PYTHONPATH": _pythonpath(python, env_extra=torch_home),
        })
        argv = [
            str(python), "-m", "demucs.separate",
            "-n", model,
            "-o", str(output_dir),
            "--filename", "{stem}.{ext}",
            "-d", "cuda" if device == "cuda" else "cpu",
            str(source),
        ]
        return base.RunPlan(
            argv=argv,
            env=env,
            output_dir=output_dir,
            collect=_collect,
            model_display=model,
            engine_id=self.id,
            interpret=_interpret,
        )

    def guidance(self) -> str:
        return "Demucs：在工具页安装（四轨/六轨，Meta 的 HTDemucs 系列）"


def _root() -> Path:
    return Path(__file__).resolve().parents[3]


def _pythonpath(python: Path, *, env_extra: Path | None = None) -> str:
    """Demucs-GUI 的嵌入式运行时靠 .pth 挂载包目录，子进程里补一下。"""
    parts: list[str] = []
    home = python.parent.parent
    for candidate in (home / "Lib" / "site-packages", home):
        if candidate.is_dir():
            parts.append(str(candidate))
    existing = os.environ.get("PYTHONPATH", "")
    if existing:
        parts.append(existing)
    return os.pathsep.join(parts)


def _collect(output_dir: Path, text: str) -> list[Path]:
    return base.wavs_in(output_dir)


def _interpret(line: str) -> tuple[float, str] | None:
    import re

    match = re.search(r"(\d{1,3})%", line)
    if not match:
        return None
    pct = min(99, int(match.group(1)))
    return min(0.95, pct / 100.0), f"正在分离音轨 · {pct}%"
