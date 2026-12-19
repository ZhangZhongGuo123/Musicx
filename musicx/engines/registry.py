"""引擎注册表：探测、排序、降级。

上层只问能力，不问具体工具：

    from musicx.engines import registry
    provider, status, reason = registry.resolve("separate")
    if provider is None:
        return json_error(reason)          # 原因里已经包含"装哪个、怎么装"

排序是固定的优先级（同能力下）：UVR6 → audio-separator(UVR5 权重) → PyMSS → Demucs → MSST。
用户显式选了某个引擎（prefer），就先试它，失败再按优先级降级，并把降级原因带回去，
不静默换引擎。
"""

from __future__ import annotations

import time

from musicx.core import status_cache
from musicx.engines import base

_PREFERENCE = ("uvr6", "audio_separator", "pymss", "demucs", "msst")

# 引擎家族：前端说的 "uvr" 到底指哪几个实现
_FAMILIES = {
    "uvr": ("uvr6", "audio_separator"),
    "uvr6": ("uvr6",),
    "audio-separator": ("audio_separator",),
    "audio_separator": ("audio_separator",),
    "pymss": ("pymss",),
    "demucs": ("demucs",),
    "msst": ("msst",),
}

# 每个 provider 的探测结果存在 status_cache（内存 + data/status_cache.json），
# 查 uvr 家族时只读 uvr 家族的条目，不会把 pymss / demucs 一起拖进来重测
_TTL = status_cache.TTL
_cache: dict = {"providers": None}


def _provider_key(provider_id: str) -> str:
    return f"provider:{provider_id}"


def _status_from_dict(data: dict) -> base.EngineStatus:
    return base.EngineStatus(
        id=str(data.get("id") or ""),
        name=str(data.get("name") or ""),
        kind=str(data.get("kind") or "missing"),
        available=bool(data.get("available")),
        version=str(data.get("version") or ""),
        path=str(data.get("path") or ""),
        models_dir=str(data.get("models_dir") or ""),
        models_source=str(data.get("models_source") or ""),
        cuda=bool(data.get("cuda")),
        device=str(data.get("device") or "CPU"),
        gpu=str(data.get("gpu") or ""),
        capabilities=frozenset(data.get("capabilities") or ()),
        model_count=int(data.get("model_count") or 0),
        error=str(data.get("error") or ""),
        notes=list(data.get("notes") or []),
        outdated=bool(data.get("outdated")),
        min_version=str(data.get("min_version") or ""),
    )


def _build() -> list:
    """按优先级构造 provider 实例（导入失败的要跳过，而不是让整个注册表挂掉）。"""
    from musicx.engines.providers import audio_separator, demucs, msst, pymss, uvr6

    classes = (
        uvr6.Uvr6Provider,
        audio_separator.AudioSeparatorProvider,
        pymss.PymssProvider,
        demucs.DemucsProvider,
        msst.MsstProvider,
    )
    providers = []
    for cls in classes:
        try:
            providers.append(cls())
        except Exception:  # noqa: BLE001
            continue
    return providers


def providers() -> list:
    if _cache["providers"] is None:
        _cache["providers"] = _build()
    return _cache["providers"]  # type: ignore[return-value]


def _family_ids(family: str | None) -> tuple[str, ...]:
    if not family:
        return ()
    return _FAMILIES.get(str(family).lower(), (str(family),))


def _probe_one(provider) -> base.EngineStatus:
    """探测单个 provider：永不抛异常，失败也返回一条带原因的状态。"""
    try:
        return provider.probe()
    except Exception as exc:  # noqa: BLE001
        return base.EngineStatus(
            id=provider.id,
            name=provider.name,
            kind="missing",
            available=False,
            capabilities=provider.capabilities,
            error=f"探测失败：{exc}",
        )


def _provider_status(provider, force: bool = False) -> base.EngineStatus:
    data = status_cache.cached_status(
        _provider_key(provider.id),
        force,
        lambda: _probe_one(provider).as_dict(),
        ttl=_TTL,
    )
    return _status_from_dict(data)


def _probe_many(targets: list, force: bool = False) -> list[base.EngineStatus]:
    """并行取一组 provider 的状态：内存/磁盘缓存直接秒回，没缓存的才起子进程。

    每个探测要起子进程（pymss/demucs 还得 import torch，单次 6-10 秒），
    并行后冷启动总耗时约等于最慢的那个；结果写进 status_cache，重启后依然有效。
    """
    from concurrent.futures import ThreadPoolExecutor

    if not targets:
        return []
    with ThreadPoolExecutor(max_workers=min(5, len(targets))) as pool:
        return list(pool.map(lambda provider: _provider_status(provider, force), targets))


def statuses(force: bool = False) -> list[base.EngineStatus]:
    return _probe_many(providers(), force)


def provider(engine_id: str):
    """按 id 取 provider 实例。"""
    return next((p for p in providers() if p.id == engine_id), None)


def status(engine_id: str, force: bool = False) -> base.EngineStatus | None:
    current = provider(engine_id)
    if current is None:
        return None
    return _probe_many([current], force)[0]


def invalidate() -> None:
    known = set(_PREFERENCE)
    if _cache["providers"] is not None:
        known.update(p.id for p in _cache["providers"])
    _cache["providers"] = None
    status_cache.invalidate([_provider_key(engine_id) for engine_id in known])


def _ordered(capability: str, prefer: str | None, family: str | None) -> list:
    wanted = _family_ids(prefer) or _family_ids(family)
    items = [p for p in providers() if capability in p.capabilities]
    if wanted:
        items = [p for p in items if p.id in wanted]
    order = {engine: index for index, engine in enumerate(_PREFERENCE)}
    return sorted(items, key=lambda item: order.get(item.id, 99))


def resolve(
    capability: str = base.CAP_SEPARATE,
    *,
    prefer: str | None = None,
    family: str | None = None,
    force: bool = False,
):
    """按能力挑一个可用引擎。

    返回 ``(provider, status, reason)``：找到时 reason 为空；找不到时 provider 为 None，
    reason 是一段能直接展示给用户的话（含安装指引，以及"你选的那个为什么用不了"）。
    """
    candidates = _ordered(capability, prefer, family)
    if not candidates:
        return None, None, (
            f"当前没有任何引擎支持「{base.CAPABILITIES.get(capability, capability)}」"
        )

    tried: list[tuple[base.EngineStatus, str]] = []
    for provider in candidates:
        current = status(provider.id, force=force)
        if current is None:
            continue
        if current.available:
            if tried:
                # 降级了：把前面失败的原因带上，但不阻断
                note = "；".join(f"{item.name}：{why}" for item, why in tried if why)
                current.notes = [*current.notes, f"已降级到 {current.name}（{note}）"]
            return provider, current, ""
        why = current.error or "不可用"
        if current.outdated:
            why = f"版本过旧（需要 {current.min_version} 以上）：{why}"
        tried.append((current, why))

    details = "；".join(f"{item.name}：{why}" for item, why in tried)
    return None, None, (
        f"没有可用的分离引擎。已尝试：{details}。\n"
        + guidance(capability)
    )


def guidance(capability: str = base.CAP_SEPARATE) -> str:
    """没装任何引擎时给用户的说明书（按推荐顺序）。"""
    lines = ["可选装任意一个，装好后会自动识别，不需要再来配置："]
    seen: set[str] = set()
    for provider in _ordered(capability, None, None):
        if provider.id in seen:
            continue
        seen.add(provider.id)
        try:
            text = provider.guidance()
        except Exception:  # noqa: BLE001
            text = ""
        if text:
            lines.append(f"· {text}")
    return "\n".join(lines)


def family_status(family: str = "uvr", force: bool = False) -> dict:
    """一个家族的合并状态：给前端"UVR 引擎"这一张卡片用。"""
    ids = _family_ids(family)
    members = [p for p in providers() if p.id in ids]
    items = _probe_many(members, force) if members else []
    usable = next((item for item in items if item.available), None)
    primary = usable or (items[0] if items else None)
    merged = primary.as_dict() if primary else {"id": family, "available": False}
    merged.update({
        "family": family,
        "available": bool(usable),
        "active": usable.id if usable else "",
        "members": [item.as_dict() for item in items],
        "models": [],
        "error": "" if usable else (primary.error if primary else "未检测到可用的 UVR 引擎"),
    })
    return merged


def models(engine_id: str, force: bool = False) -> list[base.ModelInfo]:
    provider = next((p for p in providers() if p.id == engine_id), None)
    if provider is None:
        return []
    current = status(engine_id, force=force)
    if current is None or not current.available:
        return []
    try:
        return provider.models()
    except Exception:  # noqa: BLE001
        return []


def _model_key(item: base.ModelInfo) -> str:
    import re

    text = (item.file or item.id or "").lower()
    for suffix in (".onnx", ".ckpt", ".pth", ".th", ".safetensors", ".pt"):
        if text.endswith(suffix):
            text = text[: -len(suffix)]
            break
    return re.sub(r"[^0-9a-z]+", " ", text).strip()


def family_models(family: str = "uvr", force: bool = False) -> list[base.ModelInfo]:
    """家族内所有引擎的模型合并（uvr6 的目录 + audio-separator 的目录）。"""
    collected: list[base.ModelInfo] = []
    seen: set[str] = set()
    for engine_id in _family_ids(family):
        for item in models(engine_id, force=force):
            key = _model_key(item)
            if key and key in seen:
                continue
            seen.add(key)
            collected.append(item)
    return collected
