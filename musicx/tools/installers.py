"""可选工具的安装器。

安装流程只依赖注入进来的命令执行器，不直接依赖 Flask 或任务表，
方便测试和后续把 Demucs / UVR 的安装也迁到这里。
"""

from __future__ import annotations

from pathlib import Path

from musicx.tools import catalog, gpu, runtime


def torch_state(python: Path, packages: list[str]) -> str:
    """判断环境里的 PyTorch 状态：missing / partial:cpu / partial:cuda:x / cpu / cuda:x。"""
    modules = [str(item) for item in packages]
    code = (
        "import importlib.util\n"
        f"mods = {modules!r}\n"
        "if importlib.util.find_spec('torch') is None:\n"
        "    print('missing')\n"
        "else:\n"
        "    import torch\n"
        "    missing = [m for m in mods if importlib.util.find_spec(m) is None]\n"
        "    prefix = 'partial:' if missing else ''\n"
        "    cuda = torch.version.cuda\n"
        "    print(prefix + ('cuda:' + cuda if cuda else 'cpu'))\n"
    )
    try:
        result = runtime.run_capture([str(python), "-c", code], timeout=90)
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip().splitlines()[-1]
    except Exception:  # noqa: BLE001
        pass
    return "missing"


def torch_install_plan(python: Path, packages: list[str], gpu_info: dict) -> dict:
    """构造 PyTorch 安装计划，避免 CPU 版被当成“已安装”而跳过 GPU 升级。"""
    state = torch_state(python, packages) if python.exists() else "missing"
    cuda_available = bool(gpu_info.get("cuda"))
    if state.startswith("cuda:"):
        return {"action": "skip", "args": [], "state": state}
    if state.startswith("partial:"):
        if cuda_available and state.endswith("cpu"):
            return _force_plan(python, packages, gpu_info, state)
        return _plain_plan(python, packages, gpu_info, state)
    if state == "cpu":
        if cuda_available:
            return _force_plan(python, packages, gpu_info, state)
        return {"action": "skip", "args": [], "state": state}
    return _plain_plan(python, packages, gpu_info, state)


def _plain_plan(python: Path, packages: list[str], gpu_info: dict, state: str) -> dict:
    return {
        "action": "install",
        "args": runtime.pip_install_command(
            python,
            packages,
            index_url=gpu.torch_index_url(gpu_info),
        ),
        "state": state,
    }


def _force_plan(python: Path, packages: list[str], gpu_info: dict, state: str) -> dict:
    """已装 CPU 版时必须强制重装，否则包管理器认为版本已满足直接跳过。"""
    return {
        "action": "reinstall",
        "args": runtime.pip_install_command(
            python,
            packages,
            index_url=gpu.torch_index_url(gpu_info),
            reinstall=True,
        ),
        "state": state,
    }


def install_pip_tool(
    task_id: str,
    tool_id: str,
    *,
    base_python,
    run_command,
    stage,
    log=None,
) -> str:
    """在独立虚拟环境里 pip 安装一个工具，返回 Python 路径。"""
    spec = catalog.tool(tool_id)
    if spec is None:
        raise RuntimeError(f"未知工具：{tool_id}")
    venv_name = spec.get("venv")
    packages = spec.get("pip") or []
    if not venv_name or not packages:
        raise RuntimeError(f"{spec.get('name') or tool_id} 没有配置安装信息")

    python = runtime.venv_python(venv_name)
    if not python.exists():
        stage(task_id, f"正在创建 {spec['name']} 运行环境…", 0.05)
        code = run_command(task_id, runtime.venv_command(Path(base_python), runtime.venv_path(venv_name)))
        if code != 0:
            raise RuntimeError(f"创建 {spec['name']} 虚拟环境失败")
        python = runtime.venv_python(venv_name)
    if not python.exists():
        raise RuntimeError("找不到新建的 Python 解释器")

    stage(task_id, "正在准备 pip…", 0.15)
    bootstrap = runtime.pip_bootstrap_command(python)
    if bootstrap and run_command(task_id, bootstrap) != 0:
        raise RuntimeError("升级 pip 失败")

    stage(task_id, f"正在安装 {spec['name']}（首次下载较大，请稍候）…", 0.3)
    gpu_info = gpu.detect_gpu()
    accelerator = "CUDA" if gpu_info.get("cuda") else "CPU"
    if log is not None:
        log(task_id, f"检测到显卡：{gpu_info.get('name') or '未识别'} · 安装 {accelerator} 版本")
    torch_packages = spec.get("torch_packages") or []
    if torch_packages:
        plan = torch_install_plan(python, [str(item) for item in torch_packages], gpu_info)
        if plan["action"] == "skip":
            if log is not None:
                log(task_id, f"PyTorch 已使用 {accelerator} 运行时，跳过重复安装")
        else:
            if log is not None:
                reason = "重装为 CUDA 版" if plan["action"] == "reinstall" else "安装"
                log(task_id, f"{reason} PyTorch：" + " ".join(str(item) for item in torch_packages) + f"（{accelerator}）")
            if run_command(task_id, plan["args"]) != 0:
                raise RuntimeError(f"安装 {accelerator} 版 PyTorch 失败")

    packages = list(spec.get("pip") or [])
    if gpu_info.get("cuda"):
        packages.extend(spec.get("cuda_pip") or [])
    if log is not None:
        log(task_id, "安装命令：" + " ".join(packages))
    for package in packages:
        if run_command(task_id, runtime.pip_install_command(python, [package])) != 0:
            raise RuntimeError(f"安装 {package} 失败")

    stage(task_id, f"正在检测 {spec['name']}…", 0.95)
    runtime.invalidate_tool(tool_id)
    status = runtime.check_tool(tool_id, force=True)
    if not status.get("available"):
        raise RuntimeError(status.get("error") or f"{spec['name']} 安装后仍不可用")
    return str(python)
