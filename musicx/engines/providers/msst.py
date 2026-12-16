"""引擎 provider：MSST（Music-Source-Separation-Training）。

MSST 不是一个安装包，而是一个训练/推理仓库：模型是"ckpt + yaml 配置"成对出现，
入口是仓库根目录的 ``inference.py``，而且必须用 ``--input_folder`` 喂目录。
所以这个 provider 做三件事：

* 在环境变量 MUSICX_MSST 或常见位置找到仓库；
* 把 ``pretrained/`` 下的 ckpt 与 ``configs/**/*.yaml`` 按文件名配对成模型；
* 执行前把源文件放进一个临时目录（MSST 只吃文件夹），跑完再收集产物。

配不上 yaml 的 ckpt 会标成 needs_setup —— 缺配置硬跑只会报一堆 KeyError。
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

from musicx.engines import base

# 文件名关键词 -> inference.py 的 --model_type
MODEL_TYPES = (
    ("mel_band_roformer", "mel_band_roformer"),
    ("bs_roformer", "bs_roformer"),
    ("roformer", "bs_roformer"),
    ("scnet", "scnet"),
    ("bandit", "bandit"),
    ("conformer", "conformer"),
    ("mdx23c", "mdx23c"),
    ("demucs", "demucs"),
)

SEARCH_DIRS = ("MSST", "Music-Source-Separation-Training", "music-source-separation-training", "msst")


class MsstProvider:
    id = "msst"
    name = "MSST"
    aliases = ("msst", "music-source-separation-training")
    # 缺模型时这个引擎会不会自己去下载（UVR6 不会，它只管已装的）
    auto_download = False
    capabilities = frozenset({base.CAP_SEPARATE, base.CAP_MULTISTEM, base.CAP_ENSEMBLE})

    def _repo(self) -> Path | None:
        for name in ("MUSICX_MSST", "MUSICX_MSST_HOME"):
            value = os.environ.get(name)
            if value:
                path = Path(value).expanduser()
                if (path / "inference.py").exists():
                    return path
                if (path / "MSST inference.py").exists():
                    return path
        roots = [_root(), _root().parent, Path.home()]
        for root in roots:
            for name in SEARCH_DIRS:
                candidate = root / name
                if (candidate / "inference.py").exists():
                    return candidate
        return None

    def _python(self) -> Path | None:
        repo = self._repo()
        if repo is None:
            return None
        for name in ("MUSICX_MSST_PYTHON",):
            value = os.environ.get(name)
            if value:
                path = Path(value).expanduser()
                if path.is_file():
                    return path
        found = base.existing(
            repo / ".venv/Scripts/python.exe",
            repo / ".venv/bin/python",
            repo / "venv/Scripts/python.exe",
        )
        return found

    def _models_dir(self) -> Path:
        repo = self._repo()
        if repo is None:
            return _root() / "data" / "msst_models"
        for name in ("pretrained", "models", "checkpoints"):
            if (repo / name).is_dir():
                return repo / name
        return repo / "pretrained"

    def probe(self) -> base.EngineStatus:
        repo = self._repo()
        python = self._python()
        status = base.EngineStatus(
            id=self.id,
            name=self.name,
            kind="python" if python else ("exe" if repo else "missing"),
            available=False,
            capabilities=self.capabilities,
            path=str(python or repo or ""),
            models_dir=str(self._models_dir()),
            models_source="managed",
        )
        if repo is None:
            status.error = "未检测到 MSST 仓库（inference.py）"
            return status
        if python is None:
            status.error = "找到 MSST 仓库，但不知道用哪个 Python 跑它（可设 MUSICX_MSST_PYTHON）"
            return status
        code, out = base.run_capture(
            [str(python), "-c", "import torch;print(torch.__version__);print(torch.cuda.is_available())"],
            timeout=120,
        )
        if code != 0:
            status.error = "MSST 的 Python 跑不起来：" + out.strip()[-160:]
            return status
        lines = [line.strip() for line in out.strip().splitlines() if line.strip()]
        status.version = lines[0] if lines else ""
        status.cuda = len(lines) > 1 and lines[1].lower() == "true"
        status.device = "CUDA" if status.cuda else "CPU"
        status.model_count = len(self.models())
        status.available = True
        status.notes.append("MSST 需要 ckpt 与 yaml 配置成对，缺配置的模型不会出现在可用列表里")
        return status

    def models(self) -> list[base.ModelInfo]:
        repo = self._repo()
        if repo is None:
            return []
        models_dir = self._models_dir()
        configs = {path.stem.lower(): path for path in _iter_configs(repo)}
        items: list[base.ModelInfo] = []
        if not models_dir.is_dir():
            return items
        for path in sorted(models_dir.rglob("*")):
            if path.suffix.lower() not in {".ckpt", ".pth", ".th", ".pt", ".safetensors"}:
                continue
            stem = path.stem
            config = configs.get(stem.lower())
            model_type = _model_type_for(stem)
            items.append(base.ModelInfo(
                id=str(path.relative_to(models_dir)),
                label=stem,
                engine=self.id,
                arch=model_type or "",
                method=model_type or "",
                file=str(path),
                cached=True,
                needs_setup=config is None or not model_type,
                detail={
                    "config": str(config) if config else "",
                    "model_type": model_type,
                    "reason": "" if (config and model_type) else "缺少 yaml 配置或无法判断模型类型",
                },
            ))
        return items

    def resolve(self, model: str) -> str:
        return model

    def plan(self, *, model: str, source: Path, output_dir: Path, device: str) -> base.RunPlan:
        repo = self._repo()
        python = self._python()
        if repo is None or python is None:
            raise RuntimeError("MSST 不可用：找不到仓库或 Python")
        models_dir = self._models_dir()
        target = models_dir / model
        if not target.exists():
            target = Path(model)
        info = next((item for item in self.models() if item.id == model or item.file == str(target)), None)
        if info is None:
            raise RuntimeError(f"MSST 里没有找到模型：{model}")
        if info.needs_setup:
            raise RuntimeError(f"MSST 模型 {info.label} 还不可用：{info.detail.get('reason')}")

        staging = output_dir / "_input"
        staging.mkdir(parents=True, exist_ok=True)
        staged = staging / source.name
        try:
            if not staged.exists() or staged.stat().st_size != source.stat().st_size:
                shutil.copy2(source, staged)
        except OSError as exc:
            raise RuntimeError(f"MSST 需要把文件放进输入目录，复制失败：{exc}") from exc

        output_dir.mkdir(parents=True, exist_ok=True)
        argv = [
            str(python), str(repo / "inference.py"),
            "--model_type", str(info.detail.get("model_type") or info.method),
            "--config_path", str(info.detail.get("config")),
            "--start_check_point", str(target),
            "--input_folder", str(staging),
            "--store_dir", str(output_dir),
            "--device", "cuda:0" if device == "cuda" else "cpu",
            "--extract_instrumental",
        ]
        env = base.base_env({"CUDA_VISIBLE_DEVICES": "0" if device == "cuda" else "-1"})
        return base.RunPlan(
            argv=argv,
            env=env,
            output_dir=output_dir,
            collect=_collect,
            model_display=info.label,
            engine_id=self.id,
            interpret=_interpret,
        )

    def guidance(self) -> str:
        return (
            "MSST（Music-Source-Separation-Training）：克隆官方仓库后设 MUSICX_MSST 指向它，"
            "模型放 pretrained/ 并配上同名 yaml"
        )


def _root() -> Path:
    return Path(__file__).resolve().parents[3]


def _iter_configs(repo: Path):
    for folder in ("configs", "config"):
        root = repo / folder
        if not root.is_dir():
            continue
        for path in root.rglob("*.yaml"):
            yield path


def _model_type_for(stem: str) -> str:
    low = stem.lower()
    for keyword, model_type in MODEL_TYPES:
        if keyword in low:
            return model_type
    return ""


def _collect(output_dir: Path, text: str) -> list[Path]:
    return [path for path in base.wavs_in(output_dir) if "_input" not in path.parts]


def _interpret(line: str) -> tuple[float, str] | None:
    import re

    if "it/s]" in line or "s/it]" in line:
        match = re.search(r"(\d{1,3})%", line)
        if match:
            pct = min(99, int(match.group(1)))
            return min(0.95, pct / 100.0), f"正在推理 · {pct}%"
    if "using device" in line.lower():
        return 0.1, "正在加载模型"
    return None
