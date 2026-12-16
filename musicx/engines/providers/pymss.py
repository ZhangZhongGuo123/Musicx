"""引擎 provider：PyMSS（pip 包，自带目录与 CLI）。"""

from __future__ import annotations

import json
import os
from pathlib import Path

from musicx.engines import base

MIN_VERSION = "2.0"


class PymssProvider:
    id = "pymss"
    name = "PyMSS"
    aliases = ("pymss", "pymss 2")
    # 缺模型时这个引擎会不会自己去下载（UVR6 不会，它只管已装的）
    auto_download = True
    capabilities = frozenset({base.CAP_SEPARATE, base.CAP_MULTISTEM, base.CAP_DENOISE})

    def _python(self) -> Path | None:
        override = os.environ.get("MUSICX_PYMSS_PYTHON")
        if override:
            path = Path(override).expanduser()
            if path.is_file():
                return path
            found = base.existing(path / "Scripts/python.exe", path / "bin/python")
            if found:
                return found
        root = _root() / ".venv-pymss"
        found = base.existing(root / "Scripts/python.exe", root / "bin/python")
        if found:
            return found
        try:
            from musicx.separation import models_registry

            runtime = models_registry.runtime_for("pymss")
            if runtime:
                return Path(runtime["path"])
        except Exception:  # noqa: BLE001
            pass
        return None

    def _models_dir(self) -> Path:
        value = os.environ.get("MUSICX_PYMSS_MODELS")
        if value:
            return Path(value).expanduser()
        try:
            from musicx.separation import models_registry

            managed = models_registry.get_model_root()
            if managed:
                return Path(managed) / "pymss"
        except Exception:  # noqa: BLE001
            pass
        return _root() / "data" / "pymss_models"

    def _cli(self, python: Path) -> list[str]:
        candidate = python.parent / ("pymss.exe" if os.name == "nt" else "pymss")
        return [str(candidate)] if candidate.exists() else [str(python), "-m", "pymss.cli"]

    def probe(self) -> base.EngineStatus:
        python = self._python()
        models_dir = self._models_dir()
        status = base.EngineStatus(
            id=self.id,
            name=self.name,
            kind="python" if python else "missing",
            available=False,
            capabilities=self.capabilities,
            path=str(python or ""),
            models_dir=str(models_dir),
            models_source="managed",
        )
        if python is None:
            status.error = "未检测到 PyMSS 运行环境"
            return status
        code, out = base.run_capture(
            [str(python), "-c", "import importlib.metadata as m;print(m.version('pymss'))"],
            timeout=60,
        )
        if code != 0:
            status.error = "找到 Python 但 import pymss 失败：" + out.strip()[-160:]
            return status
        status.version = base.first_version(out)
        if base.is_outdated(status.version, MIN_VERSION):
            status.outdated = True
            status.min_version = MIN_VERSION
            status.error = f"PyMSS {status.version} 过旧"
            return status
        device = self._device(python)
        status.cuda = bool(device.get("cuda"))
        status.device = "CUDA" if status.cuda else "CPU"
        status.gpu = device.get("gpu", "")
        status.model_count = len(self.models())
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
        python = self._python()
        if python is None:
            return []
        models_dir = self._models_dir()
        rc, out = base.run_capture(self._cli(python) + ["list", "--json"], timeout=180)
        rows: list[dict] = []
        if rc == 0:
            start = out.find("[")
            if start == -1:
                start = out.find("{")
            if start != -1:
                try:
                    data = json.loads(out[start:])
                    rows = data if isinstance(data, list) else list(data.values())
                except ValueError:
                    rows = []
        items: list[base.ModelInfo] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            name = str(row.get("name") or row.get("id") or "")
            if not name:
                continue
            items.append(base.ModelInfo(
                id=name,
                label=str(row.get("label") or name),
                engine=self.id,
                arch=str(row.get("arch") or row.get("model_type") or ""),
                file=name,
                cached=any(models_dir.rglob(f"*{name}*")) if models_dir.is_dir() else False,
            ))
        return items

    def resolve(self, model: str) -> str:
        return model

    def plan(self, *, model: str, source: Path, output_dir: Path, device: str) -> base.RunPlan:
        python = self._python()
        if python is None:
            raise RuntimeError("PyMSS 不可用：找不到运行环境")
        models_dir = self._models_dir()
        models_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)
        env = base.base_env({
            "PYMSS_MODEL_DIR": str(models_dir),
            "CUDA_VISIBLE_DEVICES": "-1" if device != "cuda" else "0",
        })
        # 命令行交给 separation.pymss_infer_args 统一拼：--model-dir 必须跟在
        # infer 子命令后面，两处各拼一份迟早再踩一次同样的坑。
        from musicx.separation.separation import pymss_infer_args

        argv = pymss_infer_args(
            python,
            models_dir,
            model,
            source,
            output_dir,
            "cuda" if device == "cuda" else "cpu",
        )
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
        return "PyMSS：在工具页安装（模型按需下载，支持 300+ 模型）"


def _root() -> Path:
    return Path(__file__).resolve().parents[3]


def _collect(output_dir: Path, text: str) -> list[Path]:
    return base.wavs_in(output_dir)


def _interpret(line: str) -> tuple[float, str] | None:
    import re

    match = re.search(r"(\d{1,3})%", line)
    if not match:
        return None
    pct = min(99, int(match.group(1)))
    return min(0.95, pct / 100.0), f"正在分离音轨 · {pct}%"
