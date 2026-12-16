"""引擎 provider：audio-separator（UVR5 用户的实际通用出口）。

为什么它重要：UVR5 本体只有 GUI，没有命令行，没法被驱动；但 UVR5 的权重
（.pth / .onnx / .ckpt）是**通用的**，audio-separator 能直接加载它们。
所以"用户只装了 UVR5"这件事，在这里被翻译成"找到 audio-separator 就还能干活"。

定位顺序：环境变量 MUSICX_AUDIO_SEPARATOR（exe / venv 目录 / python 都行）
→ 项目里的 .venv-sep / .venv-uvr → PATH → 自动发现到的运行时。

执行方式优先走 Python API（0.16 以来稳定）而不是命令行参数（各版本差异大），
只有拿不到 Python 时才用 console script。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from musicx.engines import base

MIN_VERSION = "0.20"


class AudioSeparatorProvider:
    id = "audio_separator"
    name = "audio-separator"
    aliases = ("uvr", "audio-separator", "uvr5", "uvr 5")
    # 缺模型时这个引擎会不会自己去下载（UVR6 不会，它只管已装的）
    auto_download = True
    capabilities = frozenset({
        base.CAP_SEPARATE,
        base.CAP_MULTISTEM,
        base.CAP_DENOISE,
        base.CAP_DEREVERB,
    })

    # ------------------------------------------------------------------ 定位

    def _python(self) -> Path | None:
        """能 import audio_separator 的解释器。"""
        override = os.environ.get("MUSICX_AUDIO_SEPARATOR")
        if override:
            path = Path(override).expanduser()
            if path.is_file() and path.suffix.lower() in {".exe", ""} and "python" in path.name.lower():
                return path
            if path.is_dir():
                candidate = base.existing(
                    path / "Scripts/python.exe",
                    path / "bin/python",
                    path / "python.exe",
                )
                if candidate:
                    return candidate
        for name in (".venv-sep", ".venv-uvr"):
            root = _project_root() / name
            candidate = base.existing(root / "Scripts/python.exe", root / "bin/python")
            if candidate:
                return candidate
        try:
            from musicx.separation import models_registry

            runtime = models_registry.runtime_for("uvr")
            if runtime and runtime.get("kind") == "python":
                path = Path(runtime["path"])
                if (path.parent.parent / "Lib/site-packages/audio_separator").exists() or (
                    path.parent.parent / "lib/python3.12/site-packages/audio_separator"
                ).exists():
                    return path
        except Exception:  # noqa: BLE001
            pass
        return None

    def _exe(self) -> Path | None:
        override = os.environ.get("MUSICX_AUDIO_SEPARATOR")
        if override:
            path = Path(override).expanduser()
            if path.is_file() and path.name.lower().startswith("audio"):
                return path
            if path.is_dir():
                candidate = base.existing(path / "Scripts/audio-separator.exe", path / "bin/audio-separator")
                if candidate:
                    return candidate
        return base.which_any(
            ["audio-separator.exe", "audio-separator"],
            [
                _project_root() / ".venv-sep" / "Scripts",
                _project_root() / ".venv-uvr" / "Scripts",
            ],
        )

    def _models_dir(self) -> tuple[Path, str]:
        for name in ("MUSICX_UVR_MODELS", "MUSICX_UVR6_MODELS"):
            value = os.environ.get(name)
            if value:
                return Path(value).expanduser(), "env"
        try:
            from musicx.separation import models_registry

            managed = models_registry.get_model_root()
            if managed:
                return Path(managed) / "uvr", "managed"
            discovered = models_registry.best_home("uvr")
            if discovered:
                return Path(discovered), "discovered"
        except Exception:  # noqa: BLE001
            pass
        return _project_root() / "data" / "uvr_models", "managed"

    # ------------------------------------------------------------------ 探测

    def probe(self) -> base.EngineStatus:
        python = self._python()
        exe = self._exe()
        models_dir, source = self._models_dir()
        status = base.EngineStatus(
            id=self.id,
            name=self.name,
            kind="python" if python else ("exe" if exe else "missing"),
            available=False,
            capabilities=self.capabilities,
            path=str(python or exe or ""),
            models_dir=str(models_dir),
            models_source=source,
        )
        if python is None and exe is None:
            status.error = "未检测到 audio-separator（也没有可复用的 UVR5 运行环境）"
            return status

        if python is not None:
            code, out = base.run_capture(
                [str(python), "-c", "import importlib.metadata as m;print(m.version('audio-separator'))"],
                timeout=60,
            )
            status.version = base.first_version(out) if code == 0 else ""
            if code == 0:
                kind = self._device(python)
                status.cuda = bool(kind.get("cuda"))
                status.device = "CUDA" if status.cuda else "CPU"
                status.gpu = kind.get("gpu", "")
            else:
                status.error = "找到 Python 但 import audio_separator 失败：" + out.strip()[-160:]
                return status
        else:
            code, out = base.run_capture([str(exe), "--version"], timeout=30)
            status.version = base.first_version(out) if code == 0 else ""

        if not status.version:
            status.notes.append("读不到版本号，按可用处理")
        elif base.is_outdated(status.version, MIN_VERSION):
            status.outdated = True
            status.min_version = MIN_VERSION
            status.error = f"audio-separator {status.version} 过旧，建议升级到 {MIN_VERSION} 以上"
            return status

        status.model_count = len(self.models())
        status.available = True
        if not models_dir.is_dir():
            status.notes.append(f"模型目录还不存在：{models_dir}（首次分离时会创建）")
        return status

    def _device(self, python: Path) -> dict:
        code = (
            "import json\n"
            "info={'cuda':False,'gpu':''}\n"
            "try:\n"
            "    import torch\n"
            "    info['cuda']=bool(torch.cuda.is_available())\n"
            "    if info['cuda']:\n"
            "        info['gpu']=torch.cuda.get_device_name(0)\n"
            "except Exception:\n"
            "    pass\n"
            "print(json.dumps(info))"
        )
        code_rc, out = base.run_capture([str(python), "-c", code], timeout=90)
        if code_rc != 0:
            return {}
        try:
            return json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {}

    # ------------------------------------------------------------------ 模型

    def models(self) -> list[base.ModelInfo]:
        python = self._python()
        exe = self._exe()
        models_dir, _source = self._models_dir()
        rows: list[dict] = []
        if python is not None:
            code = (
                "import json,sys\n"
                "try:\n"
                "    from audio_separator.utils.cli import main\n"
                "    argv=['audio-separator','--list_models','--list_format','json']\n"
                "    sys.argv=argv\n"
                "    main()\n"
                "except SystemExit:\n"
                "    pass\n"
            )
            rc, out = base.run_capture([str(python), "-c", code], timeout=180)
            rows = _parse_json_rows(out) if rc == 0 else []
        elif exe is not None:
            rc, out = base.run_capture([str(exe), "--list_models", "--list_format", "json"], timeout=180)
            rows = _parse_json_rows(out) if rc == 0 else []

        items: list[base.ModelInfo] = []
        for row in rows:
            filename = str(row.get("filename") or "")
            if not filename:
                continue
            files = [str(name) for name in (row.get("download_files") or [])] or [filename]
            cached = all((models_dir / name).exists() for name in files)
            items.append(base.ModelInfo(
                id=filename,
                label=str(row.get("friendly") or filename),
                engine=self.id,
                arch=str(row.get("arch") or ""),
                method="",
                group=_group_of(row),
                file=filename,
                cached=cached,
            ))
        if items:
            return items

        # 目录清单拿不到（老版本 / 没装模块），退回扫目录
        if models_dir.is_dir():
            for path in sorted(models_dir.rglob("*")):
                if path.suffix.lower() in {".onnx", ".ckpt", ".pth", ".th"} and path.is_file():
                    items.append(base.ModelInfo(
                        id=path.name,
                        label=path.stem,
                        engine=self.id,
                        file=path.name,
                        cached=True,
                    ))
        return items

    # ------------------------------------------------------------------ 执行

    def resolve(self, model: str) -> str:
        """audio-separator 的 ``-m`` 收文件名；用户可能给友好名或旧文件名。"""
        candidates = [
            (item.id, [item.id, item.label, item.file])
            for item in self.models()
        ]
        return base.pick_model(model, candidates) or model

    def plan(self, *, model: str, source: Path, output_dir: Path, device: str) -> base.RunPlan:
        python = self._python()
        exe = self._exe()
        models_dir, _source = self._models_dir()
        models_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)
        env = base.base_env({"CUDA_VISIBLE_DEVICES": "-1"} if device != "cuda" else None)
        env["AUDIO_SEPARATOR_MODEL_DIR"] = str(models_dir)
        model = self.resolve(model)

        if python is not None:
            script = _api_script(model, models_dir, output_dir, source)
            argv = [str(python), "-c", script]
            display = model
        elif exe is not None:
            argv = [
                str(exe),
                str(source),
                "-m",
                model,
                "--model_file_dir",
                str(models_dir),
                "--output_dir",
                str(output_dir),
                "--output_format",
                "WAV",
            ]
            display = model
        else:
            raise RuntimeError("audio-separator 不可用：没有可执行的 Python，也没有命令行脚本")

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
            "audio-separator（UVR5 权重也能直接用）：在工具页安装，或"
            "「pip install audio-separator」后用 MUSICX_AUDIO_SEPARATOR 指向该环境"
        )


def _project_root() -> Path:
    return Path(__file__).resolve().parents[3]


def _api_script(model: str, models_dir: Path, output_dir: Path, source: Path) -> str:
    """用 Python API 而不是命令行参数：0.16 以来接口没变过。"""
    return (
        "import json\n"
        "from audio_separator.separator import Separator\n"
        f"sep = Separator(model_file_dir={str(models_dir)!r}, output_dir={str(output_dir)!r},"
        " output_format='WAV', log_level=20)\n"
        f"sep.load_model(model_filename={model!r})\n"
        f"out = sep.separate({str(source)!r})\n"
        "print('RESULT:' + json.dumps(out))\n"
    )


def _parse_json_rows(text: str) -> list[dict]:
    """audio-separator 的 --list_models json：{架构: {友好名: {...}}}。"""
    start = text.find("{")
    while start != -1:
        try:
            data = json.loads(text[start:])
        except ValueError:
            start = text.find("{", start + 1)
            continue
        rows: list[dict] = []
        if isinstance(data, dict):
            for arch, bucket in data.items():
                if not isinstance(bucket, dict):
                    continue
                for friendly, info in bucket.items():
                    if not isinstance(info, dict):
                        continue
                    row = dict(info)
                    row.setdefault("friendly", friendly)
                    row.setdefault("arch", arch)
                    rows.append(row)
        return rows
    return []


def _collect(output_dir: Path, text: str) -> list[Path]:
    paths: list[Path] = []
    for line in text.splitlines():
        if not line.startswith("RESULT:"):
            continue
        try:
            data = json.loads(line[len("RESULT:"):])
        except ValueError:
            continue
        for item in data or []:
            path = Path(item)
            if not path.is_absolute():
                path = output_dir / path
            if path.exists():
                paths.append(path)
    return paths or base.wavs_in(output_dir)


def _interpret(line: str) -> tuple[float, str] | None:
    import re

    if line.startswith("RESULT:"):
        return 0.95, "正在收尾"
    match = re.search(r"(\d{1,3})%", line)
    if not match:
        return None
    pct = min(99, int(match.group(1)))
    low = line.lower()
    if "download" in low or "fetch" in low:
        label = "正在下载模型"
    elif "separat" in low or "infer" in low or "process" in low:
        label = "正在分离音轨"
    else:
        label = "处理中"
    return min(0.95, pct / 100.0), f"{label} · {pct}%"


def _group_of(row: dict) -> str:
    text = " ".join([
        str(row.get("filename") or ""),
        str(row.get("target_stem") or ""),
        " ".join(str(item) for item in (row.get("stems") or [])),
    ]).lower()
    if "crowd" in text:
        return "人群 / 特殊"
    if any(word in text for word in ("reverb", "echo", "deecho", "dereverb")):
        return "降噪 / 去混响"
    if any(word in text for word in ("noise", "dry", "denoise")):
        return "降噪 / 去混响"
    if "karaoke" in text:
        return "卡拉 OK / 主唱和声"
    if any(word in text for word in ("drum", "bass", "piano", "guitar", "kick", "snare")):
        return "多轨 / 分乐器"
    if any(word in text for word in ("roformer", "conformer", "mdx23c")):
        return "高精度 RoFormer"
    return "人声 / 伴奏"
