"""Late-bound access to the application module used by route blueprints.

The original single-file application exposed many helpers and mutable paths at
module level, and tests patch those attributes directly. Blueprints use this
small proxy so requests keep observing the current module attributes instead
of capturing stale values at import time.
"""

from __future__ import annotations

from typing import Any


class RuntimeProxy:
    def __init__(self) -> None:
        self._module: Any = None

    def bind(self, module: Any) -> None:
        self._module = module

    def __getattr__(self, name: str) -> Any:
        if self._module is None:
            raise RuntimeError("Musicx route runtime has not been bound")
        return getattr(self._module, name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name == "_module":
            object.__setattr__(self, name, value)
            return
        if self._module is None:
            raise RuntimeError("Musicx route runtime has not been bound")
        setattr(self._module, name, value)


runtime = RuntimeProxy()
