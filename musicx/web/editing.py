"""Clip and track editing routes."""

from __future__ import annotations

import json
import re
import uuid
from contextlib import closing
from pathlib import Path

from flask import Blueprint, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_editing", __name__)


@bp.post("/api/clips")
def api_create_clip():
    project = runtime.active_project()
    data = request.get_json(silent=True) or {}
    track = runtime.query_one(
        "SELECT * FROM tracks WHERE id = ?", (str(data.get("track_id") or ""),)
    )
    asset = runtime.query_one(
        "SELECT * FROM assets WHERE id = ?", (str(data.get("asset_id") or ""),)
    )
    if track is None or asset is None:
        return runtime.json_error("轨道或素材不存在", 404)
    if track["project_id"] != asset["project_id"]:
        return runtime.json_error("轨道与素材不属于同一项目", 400)
    if int(track["project_id"]) != int(project["id"]):
        return runtime.json_error("轨道或素材不属于当前项目", 404)

    clip_id = uuid.uuid4().hex
    duration = float(asset["duration"])
    try:
        start = max(0.0, float(data.get("start") or 0))
        src_in = max(0.0, min(float(data.get("src_in") or 0), duration))
        src_out = min(max(src_in + 0.01, float(data.get("src_out") or duration)), duration)
        gain_value = data.get("gain")
        gain = min(4.0, max(0.0, float(1.0 if gain_value is None else gain_value)))
        fade_in = max(0.0, float(data.get("fade_in") or 0))
        fade_out = max(0.0, float(data.get("fade_out") or 0))
    except (TypeError, ValueError):
        return runtime.json_error("片段参数不合法")
    try:
        envelope = runtime.envelope_json(data.get("envelope"))
    except ValueError as error:
        return runtime.json_error(str(error))
    name = str(data.get("name") or Path(asset["filename"]).stem)[:120]
    runtime.execute(
        "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
        "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            clip_id,
            track["id"],
            asset["id"],
            name,
            start,
            src_in,
            src_out,
            gain,
            fade_in,
            fade_out,
            envelope,
        ),
    )
    row = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    return jsonify(runtime.serialize_clip(row)), 201


@bp.patch("/api/clips/<clip_id>")
def api_patch_clip(clip_id: str):
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}
    for field in ("start", "src_in", "src_out", "gain", "fade_in", "fade_out"):
        if field in data:
            try:
                updates[field] = float(data[field])
            except (TypeError, ValueError):
                return runtime.json_error(f"字段 {field} 不是数字")
    if "name" in data:
        updates["name"] = str(data["name"])[:120]
    if "envelope" in data:
        try:
            updates["envelope"] = runtime.envelope_json(data["envelope"])
        except ValueError as error:
            return runtime.json_error(str(error))
    if "track_id" in data:
        track = runtime.query_one(
            "SELECT id, project_id FROM tracks WHERE id = ?", (str(data["track_id"]),)
        )
        if track is None:
            return runtime.json_error("目标轨道不存在", 404)
        source_track = runtime.query_one(
            "SELECT project_id FROM tracks WHERE id = ?", (clip["track_id"],)
        )
        if source_track is None:
            return runtime.json_error("片段所属轨道不存在", 404)
        if track["project_id"] != source_track["project_id"]:
            return runtime.json_error("不能把片段移动到其他项目的轨道", 400)
        updates["track_id"] = track["id"]

    merged = dict(clip)
    merged.update(updates)
    asset = runtime.query_one("SELECT duration FROM assets WHERE id = ?", (merged["asset_id"],))
    if merged["start"] < 0:
        return runtime.json_error("起点不能为负")
    if merged["src_in"] < 0 or merged["src_out"] - merged["src_in"] < 0.05:
        return runtime.json_error("入点/出点不合法")
    if asset is not None and merged["src_out"] > float(asset["duration"]) + 0.05:
        return runtime.json_error("出点超出素材时长")
    gain_min, gain_max = runtime.AUDIO_SPEC["clip_gain_range"]
    if not gain_min <= merged["gain"] <= gain_max:
        return runtime.json_error(f"增益需在 {gain_min:g} 到 {gain_max:g} 之间")
    if merged["fade_in"] < 0 or merged["fade_out"] < 0:
        return runtime.json_error("淡入淡出不能为负")

    if updates:
        assignments = ", ".join(f"{field} = ?" for field in updates)
        runtime.execute(
            f"UPDATE clips SET {assignments} WHERE id = ?",
            (*updates.values(), clip_id),
        )
    row = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    return jsonify(runtime.serialize_clip(row))


@bp.delete("/api/clips/<clip_id>")
def api_delete_clip(clip_id: str):
    if runtime.query_one("SELECT id FROM clips WHERE id = ?", (clip_id,)) is None:
        return runtime.json_error("片段不存在", 404)
    # 删除片段的再平衡记录，避免留下孤儿 remix 导致撤销时主键冲突
    remixes = runtime.query_all("SELECT * FROM remixes WHERE clip_id = ?", (clip_id,))
    runtime.execute("DELETE FROM remixes WHERE clip_id = ?", (clip_id,))
    runtime.execute("DELETE FROM clips WHERE id = ?", (clip_id,))
    for remix in remixes:
        runtime.delete_asset_if_unused(remix["mix_asset_id"])
    return jsonify({"ok": True})


@bp.post("/api/clips/<clip_id>/split")
def api_split_clip(clip_id: str):
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)

    data = request.get_json(silent=True) or {}
    try:
        at = round(float(data.get("at")), 3)
    except (TypeError, ValueError):
        return runtime.json_error("切割位置不合法")

    length = float(clip["src_out"]) - float(clip["src_in"])
    offset = at - float(clip["start"])
    if offset <= 0.02 or offset >= length - 0.02:
        return runtime.json_error("播放头不在片段内部")

    new_src_in = float(clip["src_in"]) + offset
    left_envelope, right_envelope = runtime.split_envelope(
        clip["envelope"] if "envelope" in clip.keys() else "[]", offset
    )
    runtime.execute(
        "UPDATE clips SET src_out = ?, fade_out = 0, envelope = ? WHERE id = ?",
        (new_src_in, left_envelope, clip_id),
    )

    right_id = uuid.uuid4().hex
    runtime.execute(
        "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
        "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
        (
            right_id,
            clip["track_id"],
            clip["asset_id"],
            clip["name"],
            at,
            new_src_in,
            clip["src_out"],
            clip["gain"],
            clip["fade_out"],
            right_envelope,
        ),
    )
    left = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    right = runtime.query_one("SELECT * FROM clips WHERE id = ?", (right_id,))
    return jsonify({
        "left": runtime.serialize_clip(left),
        "right": runtime.serialize_clip(right),
    })


@bp.post("/api/clips/<clip_id>/glue")
def api_glue_clip(clip_id: str):
    clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
    if clip is None:
        return runtime.json_error("片段不存在", 404)

    start = float(clip["start"])
    src_in = float(clip["src_in"])
    src_out = float(clip["src_out"])
    length = src_out - src_in

    best = None
    for row in runtime.query_all(
        "SELECT * FROM clips WHERE track_id = ?", (clip["track_id"],)
    ):
        if row["id"] == clip_id or row["asset_id"] != clip["asset_id"]:
            continue
        other_start = float(row["start"])
        other_in = float(row["src_in"])
        other_out = float(row["src_out"])
        other_length = other_out - other_in
        if abs(other_in - src_out) <= 0.03 and abs(other_start - (start + length)) <= 0.03:
            best = row
            break
        if abs(other_out - src_in) <= 0.03 and abs((other_start + other_length) - start) <= 0.03:
            best = row

    if best is None:
        return runtime.json_error("没有可粘合的首尾相接片段", 400)

    if float(best["start"]) < start:
        base, tail = best, clip
    else:
        base, tail = clip, best

    base_envelope = runtime.parse_envelope(
        base["envelope"] if "envelope" in base.keys() else "[]"
    )
    tail_envelope = runtime.parse_envelope(
        tail["envelope"] if "envelope" in tail.keys() else "[]"
    )
    if tail_envelope:
        shift = float(tail["start"]) - float(base["start"])
        base_envelope = base_envelope + [
            {"t": round(point["t"] + shift, 4), "gain": point["gain"]}
            for point in tail_envelope
        ]

    runtime.execute(
        "UPDATE clips SET src_out = ?, fade_in = ?, fade_out = ?, envelope = ? WHERE id = ?",
        (
            float(tail["src_out"]),
            float(base["fade_in"]),
            float(tail["fade_out"]),
            json.dumps(base_envelope),
            base["id"],
        ),
    )
    runtime.execute("DELETE FROM clips WHERE id = ?", (tail["id"],))
    merged = runtime.query_one("SELECT * FROM clips WHERE id = ?", (base["id"],))
    return jsonify({"clip": runtime.serialize_clip(merged)})


def _project_tracks_ordered(project_id: int) -> list:
    return runtime.query_all(
        "SELECT * FROM tracks WHERE project_id = ? ORDER BY position, rowid",
        (project_id,),
    )


def _track_parent(item) -> str:
    return item["parent_id"] if "parent_id" in item.keys() else ""


def _subtree_ids(tracks: list, root_id: str) -> set[str]:
    """root 轨道及其所有后代轨道的 id（防环最多 64 层）。"""
    ids = {root_id}
    for _ in range(64):
        added = False
        for item in tracks:
            parent_id = _track_parent(item)
            if item["id"] not in ids and parent_id and parent_id in ids:
                ids.add(item["id"])
                added = True
        if not added:
            break
    return ids


def _write_track_positions(project_id: int, ordered: list) -> None:
    with closing(runtime.connect()) as conn, conn:
        for position, item in enumerate(ordered):
            conn.execute(
                "UPDATE tracks SET position = ? WHERE id = ? AND project_id = ?",
                (position, item["id"], project_id),
            )


def _move_track_under_parent(project_id: int, track_id: str, parent_id: str) -> None:
    """设置父轨后，把该轨道（连同其子轨）挪到父轨整组的正下方。"""
    tracks = _project_tracks_ordered(project_id)
    by_id = {item["id"]: item for item in tracks}
    if parent_id not in by_id or track_id not in by_id:
        return
    moving_ids = _subtree_ids(tracks, track_id)
    parent_ids = _subtree_ids(tracks, parent_id) - moving_ids
    if not parent_ids:
        return
    moving = [item for item in tracks if item["id"] in moving_ids]
    rest = [item for item in tracks if item["id"] not in moving_ids]
    insert_at = max(index for index, item in enumerate(rest) if item["id"] in parent_ids) + 1
    _write_track_positions(project_id, rest[:insert_at] + moving + rest[insert_at:])


@bp.patch("/api/tracks/<track_id>")
def api_patch_track(track_id: str):
    track = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return runtime.json_error("轨道不存在", 404)

    data = request.get_json(silent=True) or {}
    updates: dict[str, object] = {}
    if "name" in data:
        updates["name"] = str(data["name"])[:80]
    if "volume" in data:
        vol_min, vol_max = runtime.AUDIO_SPEC["track_volume_range"]
        try:
            volume = float(data["volume"])
        except (TypeError, ValueError):
            return runtime.json_error("音量不是合法数字")
        updates["volume"] = max(float(vol_min), min(float(vol_max), volume))
    if "muted" in data:
        updates["muted"] = 1 if data["muted"] else 0
    if "solo" in data:
        updates["solo"] = 1 if data["solo"] else 0
    if "eq" in data:
        updates["eq"] = json.dumps(runtime.parse_track_eq(json.dumps(data["eq"])))
    if "color" in data:
        # 只接受 #RRGGBB / #RGB；空字符串表示恢复默认轨道配色
        color = str(data.get("color") or "").strip()
        if color and not re.fullmatch(r"#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?", color):
            return runtime.json_error("轨道颜色格式不正确")
        updates["color"] = color.lower()
    if "parent_id" in data:
        parent_id = str(data.get("parent_id") or "")
        if parent_id:
            if parent_id == track_id:
                return runtime.json_error("轨道不能作为自己的子轨", 400)
            parent = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (parent_id,))
            if parent is None or parent["project_id"] != track["project_id"]:
                return runtime.json_error("父轨道不存在", 404)
            cursor = parent
            guard = 0
            while cursor is not None and guard < 64:
                if cursor["id"] == track_id:
                    return runtime.json_error("不能形成循环嵌套", 400)
                pid = cursor["parent_id"] if "parent_id" in cursor.keys() else ""
                cursor = (
                    runtime.query_one("SELECT * FROM tracks WHERE id = ?", (pid,))
                    if pid
                    else None
                )
                guard += 1
        updates["parent_id"] = parent_id

    if updates:
        assignments = ", ".join(f"{field} = ?" for field in updates)
        runtime.execute(
            f"UPDATE tracks SET {assignments} WHERE id = ?",
            (*updates.values(), track_id),
        )
        if updates.get("parent_id"):
            _move_track_under_parent(
                track["project_id"], track_id, str(updates["parent_id"])
            )
    row = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    return jsonify({
        "id": row["id"],
        "name": row["name"],
        "volume": float(row["volume"]),
        "muted": bool(row["muted"]),
        "solo": bool(row["solo"]),
        "eq": runtime.parse_track_eq(row["eq"]),
        "parent_id": row["parent_id"] if "parent_id" in row.keys() else "",
        "color": row["color"] if "color" in row.keys() else "",
    })


@bp.post("/api/tracks")
def api_create_track():
    """在当前项目末尾新增一条空白轨道。"""
    project = runtime.active_project()
    data = request.get_json(silent=True) or {}
    rows = runtime.query_all(
        "SELECT position FROM tracks WHERE project_id = ?", (project["id"],)
    )
    position = max((int(row["position"]) for row in rows), default=-1) + 1
    name = str(data.get("name") or f"轨道 {len(rows) + 1}")[:80]
    parent_id = str(data.get("parent_id") or "")
    if parent_id:
        parent = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (parent_id,))
        if parent is None or parent["project_id"] != project["id"]:
            parent_id = ""
    track_id = uuid.uuid4().hex
    runtime.execute(
        "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, parent_id) "
        "VALUES(?, ?, ?, ?, 1.0, 0, 0, ?)",
        (track_id, project["id"], name, position, parent_id),
    )
    if parent_id:
        _move_track_under_parent(project["id"], track_id, parent_id)
    return jsonify({
        "track": {
            "id": track_id,
            "name": name,
            "position": position,
            "volume": 1.0,
            "muted": False,
            "solo": False,
            "parent_id": parent_id,
        }
    }), 201


@bp.post("/api/tracks/<track_id>/duplicate")
def api_duplicate_track(track_id: str):
    """复制轨道及其全部片段（对标 Cubase 的 Duplicate Track）。"""
    track = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return runtime.json_error("轨道不存在", 404)
    project_id = int(track["project_id"])
    tracks = _project_tracks_ordered(project_id)
    block_ids = _subtree_ids(tracks, track_id)
    insert_after = max(
        (int(item["position"] or 0) for item in tracks if item["id"] in block_ids),
        default=int(track["position"] or 0),
    )
    position = insert_after + 1
    new_id = uuid.uuid4().hex
    name = f"{track['name']} 副本"[:80]
    eq = track["eq"] if "eq" in track.keys() else "[]"
    color = track["color"] if "color" in track.keys() else ""
    with closing(runtime.connect()) as conn, conn:
        conn.execute(
            "UPDATE tracks SET position = position + 1 WHERE project_id = ? AND position > ?",
            (project_id, insert_after),
        )
        conn.execute(
            "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, parent_id, eq, color) "
            "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                new_id,
                project_id,
                name,
                position,
                float(track["volume"] or 1.0),
                int(track["muted"] or 0),
                int(track["solo"] or 0),
                track["parent_id"] if "parent_id" in track.keys() else "",
                eq,
                color,
            ),
        )
        clips = conn.execute(
            "SELECT * FROM clips WHERE track_id = ? ORDER BY start", (track_id,)
        ).fetchall()
        for clip in clips:
            conn.execute(
                "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
                "gain, fade_in, fade_out, envelope) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    uuid.uuid4().hex,
                    new_id,
                    clip["asset_id"],
                    clip["name"],
                    float(clip["start"] or 0),
                    float(clip["src_in"] or 0),
                    float(clip["src_out"] or 0),
                    float(clip["gain"] or 1.0),
                    float(clip["fade_in"] or 0),
                    float(clip["fade_out"] or 0),
                    clip["envelope"] if "envelope" in clip.keys() else "[]",
                ),
            )
    row = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (new_id,))
    return jsonify({
        "id": row["id"],
        "name": row["name"],
        "position": row["position"],
        "volume": float(row["volume"] or 1.0),
        "muted": bool(row["muted"]),
        "solo": bool(row["solo"]),
        "parent_id": row["parent_id"] if "parent_id" in row.keys() else "",
        "eq": runtime.parse_track_eq(row["eq"]),
        "clips": len(clips),
    }), 201


@bp.post("/api/tracks/<track_id>/move")
def api_move_track(track_id: str):
    """把轨道上移或下移一位，并保持父子轨道整组连续。"""
    track = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return runtime.json_error("轨道不存在", 404)
    data = request.get_json(silent=True) or {}
    direction = str(data.get("direction") or "")
    if direction not in {"up", "down"}:
        return runtime.json_error("方向参数不合法")

    project_id = int(track["project_id"])
    tracks = _project_tracks_ordered(project_id)
    by_id = {item["id"]: item for item in tracks}
    if track_id not in by_id:
        return runtime.json_error("轨道不存在", 404)
    parent_id = _track_parent(track)
    if parent_id and parent_id in by_id:
        siblings = [item for item in tracks if _track_parent(item) == parent_id]
    else:
        siblings = [
            item
            for item in tracks
            if not _track_parent(item) or _track_parent(item) not in by_id
        ]
    index = next((i for i, item in enumerate(siblings) if item["id"] == track_id), -1)
    if index < 0:
        return runtime.json_error("轨道不存在", 404)
    target_index = index - 1 if direction == "up" else index + 1
    if target_index < 0 or target_index >= len(siblings):
        return runtime.json_error("已经到边界，无法继续移动", 400)
    other = siblings[target_index]

    a_ids = _subtree_ids(tracks, track_id)
    b_ids = _subtree_ids(tracks, other["id"])
    if a_ids & b_ids or a_ids == b_ids:
        return runtime.json_error("轨道层级异常，无法移动", 400)
    first_index = min(
        i for i, item in enumerate(tracks) if item["id"] in a_ids or item["id"] in b_ids
    )
    before = [
        item
        for item in tracks[:first_index]
        if item["id"] not in a_ids and item["id"] not in b_ids
    ]
    after = [
        item
        for item in tracks[first_index:]
        if item["id"] not in a_ids and item["id"] not in b_ids
    ]
    a_items = [item for item in tracks if item["id"] in a_ids]
    b_items = [item for item in tracks if item["id"] in b_ids]
    a_first = min(i for i, item in enumerate(tracks) if item["id"] in a_ids)
    b_first = min(i for i, item in enumerate(tracks) if item["id"] in b_ids)
    ordered = (
        before + b_items + a_items + after
        if a_first < b_first
        else before + a_items + b_items + after
    )
    _write_track_positions(project_id, ordered)
    return jsonify({"ok": True})


@bp.delete("/api/tracks/<track_id>")
def api_delete_track(track_id: str):
    """删除轨道及其片段，素材保留在文件库中以便撤销或复用。"""
    track = runtime.query_one("SELECT * FROM tracks WHERE id = ?", (track_id,))
    if track is None:
        return runtime.json_error("轨道不存在", 404)
    clips = runtime.query_all(
        "SELECT * FROM clips WHERE track_id = ?", (track_id,)
    )
    for clip in clips:
        runtime.execute("DELETE FROM remixes WHERE clip_id = ?", (clip["id"],))
    runtime.execute("DELETE FROM clips WHERE track_id = ?", (track_id,))
    runtime.execute("UPDATE tracks SET parent_id = '' WHERE parent_id = ?", (track_id,))
    runtime.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
    return jsonify({"ok": True, "deleted_clips": len(clips)})
