"""Installer workers for optional audio engines and tools."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

from musicx.web.runtime import runtime


SETUP_INSTALL_LOCK = threading.Lock()


def _setup_python(venv: Path) -> Path:
    return venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _find_setup_python() -> Path:
    """优先用 Python 3.10-3.12 创建可选引擎环境，torch 轮子更完整。"""
    override = os.environ.get("MUSICX_SETUP_PYTHON")
    if override and Path(override).exists():
        return Path(override)
    launcher = shutil.which("py")
    if launcher:
        for version in ("3.12", "3.11", "3.10"):
            try:
                result = subprocess.run(
                    [launcher, f"-{version}", "-c", "import sys;print(sys.executable)"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=10,
                )
            except Exception:  # noqa: BLE001
                continue
            lines = result.stdout.strip().splitlines()
            path = lines[-1] if lines else ""
            if result.returncode == 0 and path and Path(path).exists():
                return Path(path)
    return Path(sys.executable)


def _setup_env() -> dict:
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["NO_COLOR"] = "1"
    # 让 uv 把缓存放在项目所在盘，装第二个环境时用硬链接而不是复制
    env["UV_CACHE_DIR"] = str(runtime.tools_runtime.uv_cache_dir())
    env.setdefault("UV_LINK_MODE", "hardlink")
    return env


def _run_setup_command(task_id: str, args: list[str]) -> int:
    """运行安装命令，把输出实时写进任务日志，支持取消。"""
    process = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=runtime._setup_env(),
    )
    runtime._set_task(task_id, process=process)
    assert process.stdout is not None
    try:
        for line in runtime._iter_process_lines(process.stdout):
            if runtime._task_cancelled(task_id):
                runtime._terminate_process(process)
                break
            runtime._append_task_log(task_id, line)
        process.wait()
    finally:
        runtime._set_task(task_id, process=None)
    return process.returncode


def _setup_stage(task_id: str, message: str, progress: float) -> None:
    runtime._set_task(task_id, status="running", message=message, progress=progress)


def _install_demucs(task_id: str) -> None:
    venv = runtime.BASE_DIR / ".venv-demucs"
    python = runtime._setup_python(venv)
    if not python.exists():
        runtime._setup_stage(task_id, "正在创建 Demucs 运行环境…", 0.05)
        base_python = runtime._find_setup_python()
        if base_python == Path(sys.executable) and sys.version_info >= (3, 13):
            runtime._append_task_log(
                task_id,
                "提示：当前 Python 版本较高，torch 可能没有对应轮子；"
                "如安装失败，请安装 Python 3.11/3.12 后重试。",
            )
        command = runtime.tools_runtime.venv_command(base_python, venv)
        if runtime._run_setup_command(task_id, command) != 0:
            raise RuntimeError("创建 Demucs 虚拟环境失败")
        python = runtime._setup_python(venv)
    if not python.exists():
        raise RuntimeError("找不到新建的 Python 解释器")

    runtime._setup_stage(task_id, "正在准备 pip…", 0.15)
    bootstrap = runtime.tools_runtime.pip_bootstrap_command(python)
    if bootstrap and runtime._run_setup_command(task_id, bootstrap) != 0:
        raise RuntimeError("升级 pip 失败")

    gpu_info = runtime.tools_gpu.detect_gpu()
    accelerator = "CUDA" if gpu_info.get("cuda") else "CPU"
    runtime._append_task_log(
        task_id,
        f"检测到显卡：{gpu_info.get('name') or '未识别'} · 安装 {accelerator} 版 PyTorch",
    )
    runtime._setup_stage(task_id, f"正在安装 {accelerator} 版 PyTorch…", 0.25)
    plan = runtime.tool_installers.torch_install_plan(
        python, ["torch", "torchaudio"], gpu_info
    )
    if plan["action"] == "skip":
        runtime._append_task_log(
            task_id, f"PyTorch 已是 {accelerator} 运行时，跳过重复安装"
        )
    elif runtime._run_setup_command(task_id, plan["args"]) != 0:
        raise RuntimeError(f"安装 {accelerator} 版 PyTorch 失败")

    runtime._setup_stage(
        task_id, "正在安装 Demucs（首次下载较大，请稍候）…", 0.4
    )
    install_command = runtime.tools_runtime.pip_install_command(python, ["demucs"])
    if runtime._run_setup_command(task_id, install_command) != 0:
        raise RuntimeError("安装 Demucs 失败")

    runtime._setup_stage(task_id, "正在检测 Demucs…", 0.95)
    runtime.models_registry.discover(deep=False, budget_seconds=4)
    runtime.engine_registry.invalidate()
    status = runtime.check_demucs(force=True)
    if not status.get("available"):
        raise RuntimeError(status.get("error") or "Demucs 安装后仍不可用")
    runtime._set_task(task_id, result={"component": "demucs", "status": status})


def _install_uvr(task_id: str) -> None:
    """UVR6 是整包应用，这里只做检测与引导，不再自建虚拟环境。"""
    runtime._setup_stage(task_id, "正在检测 UVR6…", 0.1)
    runtime.engine_registry.invalidate()
    status = runtime.check_uvr(force=True)
    if status.get("available"):
        runtime._append_task_log(
            task_id,
            f"UVR6 {status.get('version') or ''} 已就绪 · 模型库 {status.get('models_dir')}"
            f"（来源：{status.get('models_source')}）",
        )
        runtime._set_task(task_id, result={"component": "uvr", "status": status})
        return

    runtime._append_task_log(
        task_id,
        "未找到 UVR6。请安装 Ultimate Vocal Remover 6（自带 cli 与 gui）到默认位置，"
        "或用环境变量 MUSICX_UVR6 指向 UVR_CLI.exe 所在目录，然后重新检测。",
    )
    if runtime.tools_uvr6.root() is not None:
        runtime.tools_uvr6.open_gui()
        runtime._append_task_log(task_id, "已尝试打开 UVR6 图形界面。")
    raise RuntimeError(
        "未检测到 UVR6：装好 Ultimate Vocal Remover 6 后点“重新检测”即可，"
        "Musicx 会复用它自带的 torch 与模型库"
    )


def _install_pymss(task_id: str) -> None:
    venv = runtime.BASE_DIR / ".venv-pymss"
    python = runtime._setup_python(venv)
    if not python.exists():
        runtime._setup_stage(task_id, "正在创建 PyMSS 运行环境…", 0.05)
        base_python = runtime._find_setup_python()
        try:
            probe = subprocess.run(
                [
                    str(base_python),
                    "-c",
                    "import sys;print('%d.%d' % sys.version_info[:2])",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
            )
            version = probe.stdout.strip().splitlines()[-1] if probe.stdout.strip() else ""
        except Exception:  # noqa: BLE001
            version = ""
        if version and tuple(int(part) for part in version.split(".")) < (3, 11):
            raise RuntimeError(
                f"PyMSS 需要 Python 3.11 及以上，当前基础解释器为 {version}；"
                "请安装 Python 3.11/3.12 后重试"
            )
        command = runtime.tools_runtime.venv_command(base_python, venv)
        if runtime._run_setup_command(task_id, command) != 0:
            raise RuntimeError("创建 PyMSS 虚拟环境失败")
        python = runtime._setup_python(venv)
    if not python.exists():
        raise RuntimeError("找不到新建的 Python 解释器")

    runtime._setup_stage(task_id, "正在准备 pip…", 0.15)
    bootstrap = runtime.tools_runtime.pip_bootstrap_command(python)
    if bootstrap and runtime._run_setup_command(task_id, bootstrap) != 0:
        raise RuntimeError("升级 pip 失败")

    gpu_info = runtime.tools_gpu.detect_gpu()
    accelerator = "CUDA" if gpu_info.get("cuda") else "CPU"
    runtime._append_task_log(
        task_id,
        f"检测到显卡：{gpu_info.get('name') or '未识别'} · 安装 {accelerator} 版 PyTorch",
    )
    runtime._setup_stage(task_id, f"正在安装 {accelerator} 版 PyTorch…", 0.25)
    plan = runtime.tool_installers.torch_install_plan(
        python, ["torch", "torchvision"], gpu_info
    )
    if plan["action"] == "skip":
        runtime._append_task_log(
            task_id, f"PyTorch 已是 {accelerator} 运行时，跳过重复安装"
        )
    elif runtime._run_setup_command(task_id, plan["args"]) != 0:
        raise RuntimeError(f"安装 {accelerator} 版 PyTorch 失败")

    runtime._setup_stage(task_id, "正在安装 PyMSS（首次下载较大）…", 0.45)
    install_command = runtime.tools_runtime.pip_install_command(python, ["pymss"])
    if runtime._run_setup_command(task_id, install_command) != 0:
        raise RuntimeError("安装 PyMSS 失败")

    runtime._setup_stage(task_id, "正在检测 PyMSS…", 0.95)
    runtime.engine_registry.invalidate()
    status = runtime.check_pymss(force=True)
    if not status.get("available"):
        raise RuntimeError(status.get("error") or "PyMSS 安装后仍不可用")
    runtime._set_task(task_id, result={"component": "pymss", "status": status})


def _install_feature_tool(task_id: str, tool_id: str) -> None:
    """用独立虚拟环境安装 AI 工具（降噪 / 母带 / 识别 / 导入 / 分析）。"""
    base_python = runtime._find_setup_python()
    if base_python == Path(sys.executable) and sys.version_info >= (3, 13):
        runtime._append_task_log(
            task_id,
            "提示：当前基础 Python 版本较高，部分 AI 依赖可能没有对应轮子；"
            "如安装失败，请安装 Python 3.11/3.12 后重试。",
        )
    runtime.tool_installers.install_pip_tool(
        task_id,
        tool_id,
        base_python=base_python,
        run_command=runtime._run_setup_command,
        stage=runtime._setup_stage,
        log=runtime._append_task_log,
    )
    runtime._set_task(
        task_id,
        result={
            "component": tool_id,
            "status": runtime.tools_runtime.check_tool(tool_id, force=True),
        },
    )


def _refresh_windows_path() -> None:
    """winget 安装后刷新当前进程 PATH，避免必须重启应用。"""
    if os.name != "nt":
        return
    parts = os.environ.get("PATH", "").split(os.pathsep)
    try:
        import winreg

        locations = (
            (winreg.HKEY_CURRENT_USER, "Environment"),
            (
                winreg.HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            ),
        )
        for hive, subkey in locations:
            try:
                with winreg.OpenKey(hive, subkey) as key:
                    try:
                        value = str(winreg.QueryValueEx(key, "Path")[0])
                    except OSError:
                        value = ""
                    if value:
                        parts.extend(os.path.expandvars(value).split(os.pathsep))
            except OSError:
                continue
    except ImportError:
        pass

    local = os.environ.get("LOCALAPPDATA")
    if local:
        package_root = Path(local) / "Microsoft" / "WinGet" / "Packages"
        try:
            for ffmpeg in package_root.glob("Gyan.FFmpeg*/**/bin/ffmpeg.exe"):
                parts.append(str(ffmpeg.parent))
                break
        except OSError:
            pass

    seen: set[str] = set()
    merged: list[str] = []
    for part in parts:
        part = part.strip()
        if not part:
            continue
        key = part.lower()
        if key in seen:
            continue
        seen.add(key)
        merged.append(part)
    os.environ["PATH"] = os.pathsep.join(merged)


def _install_ffmpeg(task_id: str) -> None:
    winget = shutil.which("winget")
    if not winget:
        raise RuntimeError(
            "未找到 winget，请手动安装 FFmpeg：winget install Gyan.FFmpeg"
        )
    runtime._setup_stage(task_id, "正在通过 winget 安装 FFmpeg…", 0.2)
    code = runtime._run_setup_command(
        task_id,
        [
            winget,
            "install",
            "--id",
            "Gyan.FFmpeg",
            "-e",
            "--accept-source-agreements",
            "--accept-package-agreements",
        ],
    )
    if code != 0:
        raise RuntimeError("winget 安装 FFmpeg 失败")
    runtime._setup_stage(task_id, "正在刷新环境并检测 FFmpeg…", 0.9)
    runtime._refresh_windows_path()
    runtime.status_cache.invalidate(["ffmpeg"])
    status = runtime.check_ffmpeg(force=True)
    if not status.get("available"):
        raise RuntimeError("FFmpeg 已安装但当前进程仍未找到，请重启 Musicx")
    runtime._set_task(task_id, result={"component": "ffmpeg", "status": status})


def _setup_install_worker(task_id: str, component: str) -> None:
    try:
        runtime._set_task(
            task_id, status="running", message="正在准备…", progress=0.02
        )
        if component == "demucs":
            runtime._install_demucs(task_id)
        elif component == "uvr":
            runtime._install_uvr(task_id)
        elif component == "pymss":
            runtime._install_pymss(task_id)
        elif component == "ffmpeg":
            runtime._install_ffmpeg(task_id)
        elif (runtime.tools_catalog.tool(component) or {}).get("pip"):
            runtime._install_feature_tool(task_id, component)
        else:
            raise RuntimeError("不支持的安装组件")
        if runtime._task_cancelled(task_id):
            runtime._set_task(
                task_id, status="cancelled", message="已取消", process=None
            )
            return
        runtime._set_task(
            task_id, status="done", message="安装完成", progress=1.0
        )
    except Exception as exc:  # noqa: BLE001
        if runtime._task_cancelled(task_id):
            runtime._set_task(
                task_id, status="cancelled", message="已取消", process=None
            )
        else:
            runtime._set_task(
                task_id,
                status="error",
                message=str(exc)[:400],
                process=None,
            )
    finally:
        runtime.SETUP_INSTALL_LOCK.release()
