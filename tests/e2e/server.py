"""Mission: temporary Musicx server for the zero-dependency E2E smoke test.

Starts the real Flask app against an isolated temporary data directory
(SQLite DB, assets, peaks, spectra, derived exports, model index), marks the
first-run setup wizard as completed and seeds the default project + 4 tracks,
so the browser test can exercise the workspace UI without touching the real
``data/musicx.db`` or any developer data.

Run from the repository root (or anywhere; the repo root is added to
``sys.path``)::

    python tests/e2e/server.py

Environment variables:
    MUSICX_E2E_PORT       port to listen on (default 5099; 127.0.0.1 only)
    MUSICX_E2E_TMP_DIR    directory used for the temporary data files. When
                          set, the caller (appearance_smoke.mjs) owns cleanup;
                          otherwise a fresh temp directory is created and
                          removed when this process exits normally.

``app.py`` calls ``init_db()`` and ``models_registry.init()`` at import time
(module level), and the startup route redirects ``/`` to ``/setup`` until the
setup state is marked done. To keep everything isolated, this helper redirects
the database/model paths *before* importing ``app``: the import-time schema
setup then runs on the temp DB instead of the real ``data/musicx.db``. After
import the real ``musicx.core.db`` helpers are restored, ``app``'s paths are
re-pointed at the temp directory, the setup state is saved and the app is
served with ``app.run(...)``.

No FFmpeg / audio assets are required: the appearance smoke test never imports
media. The process also sets MUSICX_NO_BROWSER=1 so no browser is launched.
"""

from __future__ import annotations

import atexit
import logging
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Never open a browser from this helper, and ignore any access password that
# happens to be exported in the developer shell (the E2E browser has no creds).
os.environ["MUSICX_NO_BROWSER"] = "1"
os.environ.pop("MUSICX_ACCESS_PASSWORD", None)

DEFAULT_PORT = 5099


def _log(message: str) -> None:
    print(f"[e2e-server] {message}", flush=True)


def _port_from_env() -> int:
    raw = os.environ.get("MUSICX_E2E_PORT", "").strip()
    if not raw:
        return DEFAULT_PORT
    try:
        port = int(raw)
    except ValueError:
        raise SystemExit(f"MUSICX_E2E_PORT must be an integer, got {raw!r}") from None
    if not 1 <= port <= 65535:
        raise SystemExit(f"MUSICX_E2E_PORT must be between 1 and 65535, got {port}")
    return port


def _prepare_temp_root() -> tuple[Path, bool]:
    """Create the temp data root; return (root, owned_by_us)."""
    raw = os.environ.get("MUSICX_E2E_TMP_DIR", "").strip()
    if raw:
        root = Path(raw).expanduser().resolve()
        root.mkdir(parents=True, exist_ok=True)
        return root, False
    return Path(tempfile.mkdtemp(prefix="musicx-e2e-")), True


def _build_paths(root: Path) -> dict[str, Path]:
    data_dir = root / "data"
    return {
        "root": root,
        "data": data_dir,
        "assets": data_dir / "assets",
        "peaks": data_dir / "peaks",
        "spectra": data_dir / "spectra",
        "derived": data_dir / "derived",
        "db": data_dir / "musicx.db",
        "models_dir": data_dir / "models",
        "models_db": data_dir / "models" / "models.db",
    }


# ---------------------------------------------------------------------------
# Phase 1: temp paths + pre-import redirection
#
# NOTE: the stdlib-only helpers above are deliberately defined before importing
# any project module. Do not move the app import above this block.
# ---------------------------------------------------------------------------

TMP_ROOT, TMP_OWNED = _prepare_temp_root()
PATHS = _build_paths(TMP_ROOT)
for _folder in (
    PATHS["data"],
    PATHS["assets"],
    PATHS["peaks"],
    PATHS["spectra"],
    PATHS["derived"],
    PATHS["models_dir"],
):
    _folder.mkdir(parents=True, exist_ok=True)

if PATHS["db"].exists():
    # A stale DB in a caller-provided directory would keep old state.
    PATHS["db"].unlink()

from musicx.core import db as _core_db  # noqa: E402
from musicx.separation import models_registry as _models_registry  # noqa: E402

_DB_PATH_FUNCS = ("init_schema", "connect", "query_all", "query_one", "execute")
_ORIGINAL_DB_FUNCS = {name: getattr(_core_db, name) for name in _DB_PATH_FUNCS}


def _redirect_db_paths(db_path: Path) -> None:
    """Make every path-taking musicx.core.db helper use ``db_path``.

    ``app.py`` calls ``db.init_schema(DB_PATH)``, ``db.connect(DB_PATH)`` etc.
    through the module object, so the module-level functions are enough to keep
    the import-time ``init_db()`` away from the real data directory.
    """
    _core_db.init_schema = lambda path: _ORIGINAL_DB_FUNCS["init_schema"](db_path)
    _core_db.connect = lambda path, timeout=10.0: _ORIGINAL_DB_FUNCS["connect"](db_path, timeout)
    _core_db.query_all = lambda path, sql, args=(): _ORIGINAL_DB_FUNCS["query_all"](db_path, sql, args)
    _core_db.query_one = lambda path, sql, args=(): _ORIGINAL_DB_FUNCS["query_one"](db_path, sql, args)
    _core_db.execute = lambda path, sql, args=(): _ORIGINAL_DB_FUNCS["execute"](db_path, sql, args)


def _restore_db_paths() -> None:
    for name, func in _ORIGINAL_DB_FUNCS.items():
        setattr(_core_db, name, func)


_redirect_db_paths(PATHS["db"])
# models_registry.init() also runs at app import time; point it at the temp dir.
_models_registry.DATA_DIR = PATHS["models_dir"]
_models_registry.DB_PATH = PATHS["models_db"]

import app as musicx_app  # noqa: E402  (import-time init_db() now hits the temp DB)

_restore_db_paths()

from musicx.audio import processing, waveform_cache  # noqa: E402
from musicx.core import history, media, storage  # noqa: E402
from musicx.separation import separation  # noqa: E402
from musicx.tools import status as tool_status  # noqa: E402


# ---------------------------------------------------------------------------
# Phase 2: isolate every path-holding module and re-run the setup on temp
# ---------------------------------------------------------------------------


def _isolate_data_dirs() -> None:
    """Point every path-holding module at the temp directory.

    ``app.py`` derives ``DATA_DIR`` / ``*_DIR`` / ``DB_PATH`` at import time and
    hands *callables* to most modules, so patching the module attributes is
    enough for those. A few modules captured concrete ``Path`` values at
    configure time (waveform cache, separation, media, processing), so they are
    re-configured explicitly here. ``models_registry`` is already redirected
    before import. All of this runs before ``init_db()``.
    """
    musicx_app.DATA_DIR = PATHS["data"]
    musicx_app.ASSET_DIR = PATHS["assets"]
    musicx_app.PEAK_DIR = PATHS["peaks"]
    musicx_app.SPEC_DIR = PATHS["spectra"]
    musicx_app.EXPORT_DIR = PATHS["derived"]
    musicx_app.DB_PATH = PATHS["db"]

    waveform_cache.configure(PATHS["peaks"], musicx_app.FFMPEG, musicx_app.FFPROBE)
    media.configure(PATHS["assets"], PATHS["spectra"], musicx_app.FFMPEG, lambda: musicx_app.DB_PATH)
    processing.configure(PATHS["assets"], musicx_app.FFMPEG, lambda: musicx_app.DB_PATH)
    history.configure(lambda: musicx_app.DB_PATH)
    separation.configure(
        musicx_app.BASE_DIR,
        PATHS["data"],
        PATHS["derived"],
        musicx_app.FFMPEG,
        lambda: musicx_app.DB_PATH,
    )
    storage.configure(
        lambda: musicx_app.ASSET_DIR,
        lambda: musicx_app.PEAK_DIR,
        lambda: musicx_app.SPEC_DIR,
        lambda: musicx_app.EXPORT_DIR,
        lambda sql, args=(): musicx_app.query_all(sql, args),
        history.referenced_asset_refs,
    )
    _models_registry.DATA_DIR = PATHS["models_dir"]
    _models_registry.DB_PATH = PATHS["models_db"]


def _mark_setup_done() -> None:
    """Mark first-run setup as done so GET / serves the workspace, not /setup."""
    state = tool_status.load_setup_state()
    state.update(
        {
            "done": True,
            "skipped": True,
            "profile": "e2e",
            "completed_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
    )
    tool_status.save_setup_state(state)
    loaded = tool_status.load_setup_state()
    if not loaded.get("done"):
        raise SystemExit("[e2e-server] failed to persist setup state")
    _log(f"setup state: done={loaded.get('done')} profile={loaded.get('profile')}")


def _cleanup() -> None:
    if not TMP_OWNED:
        return
    try:
        shutil.rmtree(TMP_ROOT, ignore_errors=True)
    except Exception:  # noqa: BLE001 - best effort on exit
        pass


def main() -> None:
    port = _port_from_env()
    atexit.register(_cleanup)

    _isolate_data_dirs()
    _log(f"temp data dir: {PATHS['data']}")
    # Import-time init_db()/models_registry.init() already ran on the temp DB;
    # repeat explicitly in case a future app.py stops doing module-level setup.
    _models_registry.init()
    musicx_app.init_db()
    _mark_setup_done()
    _log(f"db: {musicx_app.DB_PATH}")

    # Quiet the per-request access log; keep warnings/errors visible.
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    musicx_app.app.logger.setLevel(logging.WARNING)

    _log(f"ready: http://127.0.0.1:{port}/")
    try:
        musicx_app.app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
    except KeyboardInterrupt:
        pass
    finally:
        _log("stopping")


if __name__ == "__main__":
    main()
