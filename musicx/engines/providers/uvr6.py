"""引擎 provider：UVR6（整包，自带 torch 与命令行）。"""

from __future__ import annotations

import re
from pathlib import Path

from musicx.engines import base
from musicx.tools import uvr6

_STAGES = (
    ("loading model", 0.12, "正在加载模型"),
    ("running inference", 0.42, "正在推理"),
    ("saving", 0.78, "正在写入音轨"),
    ("process complete", 0.95, "正在收尾"),
)


class Uvr6Provider:
    id = "uvr6"
    name = "UVR6"
    aliases = ("uvr", "uvr6", "ultimate vocal remover 6")
    # 缺模型时这个引擎会不会自己去下载（UVR6 不会，它只管已装的）
    auto_download = False
    capabilities = frozenset({
        base.CAP_SEPARATE,
        base.CAP_MULTISTEM,
        base.CAP_ENSEMBLE,
        base.CAP_DENOISE,
        base.CAP_DEREVERB,
    })

    def probe(self) -> base.EngineStatus:
        exe = uvr6.cli()
        status = base.EngineStatus(
            id=self.id,
            name=self.name,
            kind="exe" if exe else "missing",
            available=False,
            capabilities=self.capabilities,
            path=str(exe) if exe else "",
        )
        if exe is None:
            status.error = "未检测到 UVR6（找不到 UVR_CLI.exe）"
            return status

        status.version = uvr6.version()
        models_dir, source = uvr6.models_dir()
        status.models_dir = str(models_dir)
        status.models_source = source
        device = uvr6.devices()
        status.cuda = bool(device.get("cuda"))
        status.device = "CUDA" if status.cuda else "CPU"
        status.gpu = device.get("gpu", "")
        listing = uvr6.list_models(models_root=models_dir)
        status.model_count = len(listing.get("models") or [])

        if not listing.get("available"):
            status.error = listing.get("error") or "UVR6 命令行不可用"
            return status
        if base.is_outdated(status.version, "6.0"):
            status.outdated = True
            status.min_version = "6.0"
            status.error = f"UVR6 版本 {status.version} 过旧，需要 6.0 以上"
            return status

        status.available = True
        if source != "uvr6":
            status.notes.append("模型库用的是项目自管目录，不是 UVR6 自己的 models/")
        return status

    def models(self) -> list[base.ModelInfo]:
        models_dir, _source = uvr6.models_dir()
        installed = {item["name"]: item for item in uvr6.list_models(models_root=models_dir).get("models") or []}
        installed_keys = {base.normalize_model(name): item for name, item in installed.items()}
        items: list[base.ModelInfo] = []
        seen: set[str] = set()
        for entry in uvr6.catalog():
            name = entry["name"]
            key = base.normalize_model(name)
            if key in seen:
                continue
            seen.add(key)
            alias = entry.get("alias") or ""
            filename = entry.get("file") or ""
            hit = installed_keys.get(key) or installed_keys.get(base.normalize_model(alias))
            on_disk = bool(filename and uvr6.find_model_file(models_dir, filename))
            items.append(base.ModelInfo(
                id=name,
                label=name,
                engine=self.id,
                arch=entry.get("arch", ""),
                method=entry.get("method", ""),
                group=entry.get("group", "其他"),
                file=filename,
                cached=bool((hit and hit.get("ready", True)) or on_disk),
                needs_setup=bool(hit and not hit.get("ready", True)),
                detail={"alias": alias},
            ))
        for name, item in installed.items():
            key = base.normalize_model(name)
            if key in seen:
                continue
            # 目录里已经有了（文件名归一化后相同）就不要重复列一遍
            if any(base.normalize_model(other.file) == key for other in items):
                continue
            seen.add(key)
            items.append(base.ModelInfo(
                id=name,
                label=name,
                engine=self.id,
                arch=item.get("arch", ""),
                method=item.get("method", ""),
                group="其他",
                file=name,
                cached=bool(item.get("ready", True)),
                needs_setup=not item.get("ready", True),
                detail={"installed_only": True},
            ))
        return items

    def resolve(self, model: str) -> str:
        """把任何写法的模型名映射成 ``list-models`` 打印的显示名（--model 要的值）。"""
        models_dir, _source = uvr6.models_dir()
        installed = uvr6.list_models(models_root=models_dir).get("models") or []
        by_key = {base.normalize_model(item["name"]): item["name"] for item in installed}

        # 社区模型的别名（MB-Ro-Kara-…）只有 name mapper 知道，先查它
        alias = uvr6.name_map(models_dir).get(base.stem_of(model), "")
        if alias and base.normalize_model(alias) in by_key:
            return by_key[base.normalize_model(alias)]

        candidates: list[tuple[str, list[str]]] = []
        for entry in uvr6.catalog():
            name = entry["name"]
            names = [name, entry.get("alias") or "", entry.get("file") or ""]
            # 目录里的一条如果已经装了，运行标识要用"已装的那个显示名"
            run_id = next((by_key[key] for key in (base.normalize_model(n) for n in names) if key in by_key), name)
            candidates.append((run_id, names))
        for item in installed:
            candidates.append((item["name"], [item["name"]]))
        return base.pick_model(model, candidates) or model

    def plan(self, *, model: str, source: Path, output_dir: Path, device: str) -> base.RunPlan:
        models_dir, _source = uvr6.models_dir()
        display = self.resolve(model)
        method = _method_of(display, models_dir)
        cpu = device != "cuda"
        argv = uvr6.separate_args(
            method=method,
            model=display,
            source=source,
            output=output_dir,
            models_root=models_dir,
            cpu=cpu,
        )
        env = uvr6.base_env({"CUDA_VISIBLE_DEVICES": "-1"} if cpu else None)
        return base.RunPlan(
            argv=argv,
            env=env,
            output_dir=output_dir,
            collect=_collect,
            model_display=display,
            engine_id=self.id,
            interpret=_interpret,
        )

    def guidance(self) -> str:
        return (
            "UVR6（推荐，自带命令行与模型库）：安装 Ultimate Vocal Remover 6，"
            "或用 MUSICX_UVR6 指向它的安装目录"
        )


def _method_of(display: str, models_dir: Path) -> str:
    """显示名 -> separate --method（vr / mdx / demucs）。"""
    for item in uvr6.list_models(models_root=models_dir).get("models") or []:
        if item["name"] == display and item.get("method"):
            return item["method"]
    for entry in uvr6.catalog():
        if display in {entry.get("name"), entry.get("alias")} and entry.get("method"):
            return entry["method"]
    return "mdx"


def _collect(output_dir: Path, text: str) -> list[Path]:
    """优先用 ``Written:`` 段里的绝对路径，实在没有就退回扫目录。"""
    written = [path for path in uvr6.parse_written(text) if path.exists()]
    return written or base.wavs_in(output_dir)


def _interpret(line: str) -> tuple[float, str] | None:
    low = line.lower()
    current, total = 1, 1
    head = re.search(r"file\s+(\d+)\s*/\s*(\d+)", low)
    if head:
        current = max(1, int(head.group(1)))
        total = max(1, int(head.group(2)))
    for needle, fraction, label in _STAGES:
        if needle in low:
            return ((current - 1) + fraction) / total, f"{label}（{current}/{total}）"
    return None
