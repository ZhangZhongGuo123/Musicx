"""Project and timeline-marker routes."""

from __future__ import annotations

import json
import re
import uuid
from contextlib import closing

from flask import Blueprint, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_projects", __name__)


@bp.post("/api/undo")
def api_undo():
    project_id = runtime.active_project()["id"]
    runtime.reset_rack_history(project_id)
    if runtime.history.undo(project_id) is None:
        return runtime.json_error("没有可撤销的操作", 400)
    return jsonify(runtime.project_state())


@bp.post("/api/redo")
def api_redo():
    project_id = runtime.active_project()["id"]
    runtime.reset_rack_history(project_id)
    if runtime.history.redo(project_id) is None:
        return runtime.json_error("没有可重做的操作", 400)
    return jsonify(runtime.project_state())


@bp.get("/api/project")
def api_project():
    return jsonify(runtime.project_state())


RECENT_PROJECTS_KEY = "recent_project_ids"
RECENT_PROJECTS_LIMIT = 8


def _recent_project_ids() -> list[int]:
    row = runtime.query_one(
        "SELECT value FROM app_state WHERE key = ?", (RECENT_PROJECTS_KEY,)
    )
    if row is None:
        return []
    try:
        parsed = json.loads(row["value"])
        if not isinstance(parsed, list):
            return []
        return [int(item) for item in parsed if isinstance(item, int) and not isinstance(item, bool)]
    except (TypeError, ValueError):
        return []


def _touch_recent_project(project_id: int) -> None:
    """最近打开列表存在 app_state，不改数据库表结构或工程配置格式。"""
    ids = [int(project_id)] + [item for item in _recent_project_ids() if item != int(project_id)]
    runtime.execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)",
        (RECENT_PROJECTS_KEY, json.dumps(ids[:RECENT_PROJECTS_LIMIT])),
    )


@bp.get("/api/projects")
def api_projects():
    """只读列出工程与最近打开记录；无工程时不自动创建，交给选择页处理空状态。"""
    rows = runtime.query_all("SELECT id, name, created_at FROM projects ORDER BY id")
    projects = [
        {"id": item["id"], "name": item["name"], "created_at": item["created_at"]}
        for item in rows
    ]
    by_id = {item["id"]: item for item in projects}
    state = runtime.query_one(
        "SELECT value FROM app_state WHERE key = 'current_project_id'"
    )
    try:
        active_id = int(state["value"]) if state is not None else None
    except (TypeError, ValueError):
        active_id = None
    if active_id not in by_id:
        active_id = None
    recent = [by_id[pid] for pid in _recent_project_ids() if pid in by_id]
    return jsonify({
        "projects": projects,
        "recent_projects": recent,
        "active_project_id": active_id,
    })


@bp.post("/api/projects")
def api_create_project():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name") or "新项目").strip()[:80] or "新项目"
    project = runtime.create_project(name)
    runtime.set_active_project(project["id"])
    _touch_recent_project(project["id"])
    return jsonify({"project": {"id": project["id"], "name": project["name"]}}), 201


@bp.post("/api/projects/<int:project_id>/activate")
def api_activate_project(project_id: int):
    project = runtime.query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return runtime.json_error("项目不存在", 404)
    runtime.set_active_project(project_id)
    _touch_recent_project(project_id)
    return jsonify({"ok": True, "active_project_id": project_id})


@bp.post("/api/projects/<int:project_id>/cleanup-tracks")
def api_cleanup_tracks(project_id: int):
    project = runtime.query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return runtime.json_error("项目不存在", 404)
    tracks = runtime.query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position", (project_id,)
    )
    empty = []
    for track in tracks:
        if runtime.query_one(
            "SELECT 1 FROM clips WHERE track_id = ? LIMIT 1", (track["id"],)
        ) is None:
            empty.append(track)
    # 至少保留一条空轨道，方便继续拖入素材
    to_delete = empty[:-1] if empty else []
    for track in to_delete:
        runtime.execute(
            "UPDATE tracks SET parent_id = '' WHERE parent_id = ?", (track["id"],)
        )
        runtime.execute("DELETE FROM tracks WHERE id = ?", (track["id"],))
    return jsonify({
        "deleted": len(to_delete),
        "remaining": len(tracks) - len(to_delete),
    })


@bp.patch("/api/projects/<int:project_id>")
def api_update_project(project_id: int):
    project = runtime.query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return runtime.json_error("项目不存在", 404)
    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}

    if "name" in data:
        name = str(data.get("name") or "").strip()[:80]
        if not name:
            return runtime.json_error("项目名不能为空")
        updates["name"] = name

    if "bpm" in data:
        try:
            bpm = float(data["bpm"])
        except (TypeError, ValueError):
            return runtime.json_error("BPM 格式不正确")
        if not 20 <= bpm <= 300:
            return runtime.json_error("BPM 需在 20 - 300 之间")
        updates["bpm"] = round(bpm, 3)

    if "time_sig" in data:
        time_sig = str(data.get("time_sig") or "").strip()
        if re.fullmatch(r"\d{1,2}/\d{1,2}", time_sig) is None:
            return runtime.json_error("拍号格式应为 4/4 这样的形式")
        updates["time_sig"] = time_sig

    if "sample_rate" in data:
        try:
            sample_rate = int(data["sample_rate"])
        except (TypeError, ValueError):
            return runtime.json_error("采样率格式不正确")
        if sample_rate not in {22050, 32000, 44100, 48000, 88200, 96000}:
            return runtime.json_error("不支持该采样率")
        updates["sample_rate"] = sample_rate

    if "bit_depth" in data:
        try:
            bit_depth = int(data["bit_depth"])
        except (TypeError, ValueError):
            return runtime.json_error("位深格式不正确")
        if bit_depth not in {16, 24, 32}:
            return runtime.json_error("位深只支持 16 / 24 / 32")
        updates["bit_depth"] = bit_depth

    if "channels" in data:
        try:
            channels = int(data["channels"])
        except (TypeError, ValueError):
            return runtime.json_error("声道数格式不正确")
        if channels not in {1, 2}:
            return runtime.json_error("声道只支持 1 或 2")
        updates["channels"] = channels

    if not updates:
        return runtime.json_error("没有需要更新的字段")

    assignments = ", ".join(f"{key} = ?" for key in updates)
    runtime.execute(
        f"UPDATE projects SET {assignments} WHERE id = ?",
        (*updates.values(), project_id),
    )
    row = runtime.query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    return jsonify({
        "ok": True,
        "project": {
            "id": row["id"],
            "name": row["name"],
            "bpm": float(row["bpm"] or 120.0),
            "time_sig": str(row["time_sig"] or "4/4"),
            "sample_rate": int(row["sample_rate"] or 48000),
            "bit_depth": int(row["bit_depth"] or 16),
            "channels": int(row["channels"] or 2),
        },
    })


@bp.delete("/api/projects/<int:project_id>")
def api_delete_project(project_id: int):
    project = runtime.query_one("SELECT * FROM projects WHERE id = ?", (project_id,))
    if project is None:
        return runtime.json_error("项目不存在", 404)
    assets = runtime.query_all(
        "SELECT * FROM assets WHERE project_id = ?", (project_id,)
    )
    state = runtime.query_one(
        "SELECT value FROM app_state WHERE key = 'current_project_id'"
    )
    try:
        stored_active_id = int(state["value"]) if state is not None else None
    except (TypeError, ValueError):
        stored_active_id = None

    # 项目及其关联记录在同一个事务里删除，中途失败会整体回滚。
    with closing(runtime.connect()) as conn, conn:
        conn.execute(
            "DELETE FROM remixes WHERE clip_id IN ("
            "SELECT c.id FROM clips c JOIN tracks t ON t.id = c.track_id "
            "WHERE t.project_id = ?)",
            (project_id,),
        )
        conn.execute(
            "DELETE FROM clips WHERE track_id IN "
            "(SELECT id FROM tracks WHERE project_id = ?)",
            (project_id,),
        )
        conn.execute("DELETE FROM separations WHERE project_id = ?", (project_id,))
        conn.execute("DELETE FROM markers WHERE project_id = ?", (project_id,))
        conn.execute("DELETE FROM lyrics WHERE project_id = ?", (project_id,))
        conn.execute("DELETE FROM tracks WHERE project_id = ?", (project_id,))
        conn.execute("DELETE FROM assets WHERE project_id = ?", (project_id,))
        conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
        if stored_active_id == project_id:
            remaining = conn.execute(
                "SELECT id FROM projects ORDER BY id LIMIT 1"
            ).fetchone()
            if remaining is None:
                cursor = conn.execute(
                    "INSERT INTO projects(name, created_at) VALUES(?, ?)",
                    ("未命名项目", runtime.now_iso()),
                )
                remaining_id = cursor.lastrowid
                for index in range(4):
                    conn.execute(
                        "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo) "
                        "VALUES(?, ?, ?, ?, ?, 0, 0)",
                        (
                            uuid.uuid4().hex,
                            remaining_id,
                            f"轨道 {index + 1}",
                            index,
                            1.0,
                        ),
                    )
            else:
                remaining_id = remaining["id"]
            conn.execute(
                "INSERT OR REPLACE INTO app_state(key, value) "
                "VALUES('current_project_id', ?)",
                (str(remaining_id),),
            )

    runtime.execute(
        "INSERT OR REPLACE INTO app_state(key, value) VALUES(?, ?)",
        (
            RECENT_PROJECTS_KEY,
            json.dumps([pid for pid in _recent_project_ids() if pid != project_id]),
        ),
    )
    # 物理文件和缓存延后回收，避免误删被其他项目仍引用的文件。
    runtime.history.drop_project(project_id)
    runtime.reset_rack_history(project_id)
    for asset in assets:
        runtime.delete_peak_cache(asset["id"])
        runtime.delete_spectra(asset["id"])
    return jsonify({
        "ok": True,
        "active_project_id": runtime.active_project()["id"],
        "reclaim": "storage-cleanup",
    })


@bp.get("/api/project/render")
def api_render():
    result = runtime.build_render()
    return jsonify({
        "command": result["command"],
        "duration": result["duration"],
        "clip_count": result["clip_count"],
    })


@bp.post("/api/markers")
def api_create_marker():
    data = request.get_json(silent=True) or {}
    try:
        at = max(0.0, float(data.get("time") or 0))
    except (TypeError, ValueError):
        return runtime.json_error("标记位置不合法")
    project = runtime.active_project()
    name = str(data.get("name") or "").strip()[:120]
    if not name:
        count = runtime.query_one(
            "SELECT COUNT(*) AS total FROM markers WHERE project_id = ?",
            (project["id"],),
        )
        name = f"标记 {int(count['total']) + 1}"
    marker_id = uuid.uuid4().hex
    runtime.execute(
        "INSERT INTO markers(id, project_id, time, name, created_at) VALUES(?, ?, ?, ?, ?)",
        (marker_id, project["id"], at, name, runtime.now_iso()),
    )
    return jsonify({"id": marker_id, "time": at, "name": name}), 201


@bp.patch("/api/markers/<marker_id>")
def api_update_marker(marker_id: str):
    marker = runtime.query_one("SELECT * FROM markers WHERE id = ?", (marker_id,))
    if marker is None:
        return runtime.json_error("标记不存在", 404)
    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}
    if "time" in data:
        try:
            updates["time"] = max(0.0, float(data["time"]))
        except (TypeError, ValueError):
            return runtime.json_error("标记位置不合法")
    if "name" in data:
        name = str(data["name"]).strip()[:120]
        if name:
            updates["name"] = name
    if updates:
        assignments = ", ".join(f"{key} = ?" for key in updates)
        runtime.execute(
            f"UPDATE markers SET {assignments} WHERE id = ?",
            (*updates.values(), marker_id),
        )
    row = runtime.query_one("SELECT * FROM markers WHERE id = ?", (marker_id,))
    return jsonify(
        {"id": row["id"], "time": float(row["time"]), "name": row["name"]}
    )


@bp.delete("/api/markers/<marker_id>")
def api_delete_marker(marker_id: str):
    marker = runtime.query_one("SELECT id FROM markers WHERE id = ?", (marker_id,))
    if marker is None:
        return runtime.json_error("标记不存在", 404)
    runtime.execute("DELETE FROM markers WHERE id = ?", (marker_id,))
    return jsonify({"ok": True})
