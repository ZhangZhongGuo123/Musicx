"""撤销 / 重做：整库快照栈（仅内存，重启后清空）。

数据库路径通过 getter 注入，模块不依赖 Flask；HTTP 钩子仍在 app.py。

快照必须包含 assets：素材行是所有片段的根，只恢复片段不恢复素材的话，
撤销出来的片段会指向已经不存在的素材（静默哑掉，导出时被 JOIN 丢掉）。
磁盘文件不在这里处理。删除素材只摘数据库行，存储清理会把撤销 / 重做快照
中的素材仍视为存活引用，直到对应历史真正过期。
"""

from __future__ import annotations

import json
import threading
from contextlib import closing

from musicx.core import db

_db_path = None


def configure(db_path_getter) -> None:
    global _db_path
    _db_path = db_path_getter


def query_all(sql: str, args: tuple = ()):
    return db.query_all(_db_path(), sql, args)


def query_one(sql: str, args: tuple = ()):
    return db.query_one(_db_path(), sql, args)


def execute(sql: str, args: tuple = ()) -> None:
    db.execute(_db_path(), sql, args)


def connect():
    return db.connect(_db_path())


def now_iso() -> str:
    return db.now_iso()


HISTORY_LIMIT = 50
_history: dict[int, dict[str, list[dict]]] = {}
_undo_lock = threading.RLock()


def referenced_asset_refs() -> tuple[set[str], set[str]]:
    """返回撤销 / 重做栈仍可能恢复的素材 id 和原始路径。"""
    asset_ids: set[str] = set()
    paths: set[str] = set()
    with _undo_lock:
        for stack in _history.values():
            for bucket in ("undo", "redo"):
                for snapshot in stack.get(bucket, []):
                    for asset in snapshot.get("assets", []):
                        asset_id = str(asset.get("id") or "")
                        if asset_id:
                            asset_ids.add(asset_id)
                        for field in ("path", "play_path"):
                            value = str(asset.get(field) or "")
                            if value:
                                paths.add(value)
    return asset_ids, paths


def capture_snapshot(project_id: int) -> dict:
    with _undo_lock:
        return _capture_snapshot(project_id)


def _capture_snapshot(project_id: int) -> dict:
    assets = [
        dict(row)
        for row in query_all(
            "SELECT * FROM assets WHERE project_id = ? ORDER BY created_at, id", (project_id,)
        )
    ]
    tracks = [
        dict(row)
        for row in query_all(
            "SELECT * FROM tracks WHERE project_id = ? ORDER BY position", (project_id,)
        )
    ]
    clips: list[dict] = []
    remixes: list[dict] = []
    if tracks:
        placeholders = ",".join("?" for _ in tracks)
        clip_rows = query_all(
            f"SELECT * FROM clips WHERE track_id IN ({placeholders})",
            tuple(track["id"] for track in tracks),
        )
        clips = [dict(row) for row in clip_rows]
        if clips:
            clip_placeholders = ",".join("?" for _ in clips)
            remixes = [
                dict(row)
                for row in query_all(
                    f"SELECT * FROM remixes WHERE clip_id IN ({clip_placeholders})",
                    tuple(clip["id"] for clip in clips),
                )
            ]
    markers = [
        dict(row)
        for row in query_all(
            "SELECT * FROM markers WHERE project_id = ? ORDER BY time", (project_id,)
        )
    ]
    lyric_row = query_one("SELECT * FROM lyrics WHERE project_id = ?", (project_id,))
    return {
        "assets": assets,
        "tracks": tracks,
        "clips": clips,
        "remixes": remixes,
        "markers": markers,
        "lyrics": dict(lyric_row) if lyric_row is not None else None,
    }


def restore_snapshot(project_id: int, snapshot: dict) -> None:
    with _undo_lock, closing(connect()) as conn, conn:
        track_ids = [
            row["id"]
            for row in conn.execute(
                "SELECT id FROM tracks WHERE project_id = ?", (project_id,)
            ).fetchall()
        ]
        if track_ids:
            placeholders = ",".join("?" for _ in track_ids)
            conn.execute(
                "DELETE FROM remixes WHERE clip_id IN "
                f"(SELECT id FROM clips WHERE track_id IN ({placeholders}))",
                tuple(track_ids),
            )
            conn.execute(
                f"DELETE FROM clips WHERE track_id IN ({placeholders})", tuple(track_ids)
            )
        conn.execute("DELETE FROM tracks WHERE project_id = ?", (project_id,))
        # 清掉历史遗留下来的孤儿 remix（片段已不存在），否则恢复快照会主键冲突
        conn.execute("DELETE FROM remixes WHERE clip_id NOT IN (SELECT id FROM clips)")

        # 素材行也回到快照状态：撤销出来的片段必须能找回它引用的素材。
        # 只动数据库，不碰磁盘文件（文件由存储清理按“无引用且超过阈值”回收）。
        snapshot_assets = snapshot.get("assets") or []
        asset_ids = [str(item["id"]) for item in snapshot_assets]
        alive_assets = set(asset_ids)
        existing_assets = [
            str(row["id"])
            for row in conn.execute(
                "SELECT id FROM assets WHERE project_id = ?", (project_id,)
            ).fetchall()
        ]
        stale_assets = [asset_id for asset_id in existing_assets if asset_id not in alive_assets]
        # 分批删除：SQLite 的绑定变量数量有上限，素材多的时候不能一条 IN 塞完
        for start in range(0, len(stale_assets), 400):
            chunk = stale_assets[start:start + 400]
            marks = ",".join("?" for _ in chunk)
            conn.execute(f"DELETE FROM assets WHERE id IN ({marks})", tuple(chunk))
        for asset in snapshot_assets:
            conn.execute(
                "INSERT OR REPLACE INTO assets(id, project_id, filename, path, play_path, duration, "
                "sample_rate, channels, bitrate, codec, size, stem_role, origin, created_at) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    asset["id"],
                    project_id,
                    asset.get("filename") or "",
                    asset.get("path") or "",
                    asset.get("play_path") or "",
                    float(asset.get("duration") or 0),
                    int(asset.get("sample_rate") or 0),
                    int(asset.get("channels") or 0),
                    int(asset.get("bitrate") or 0),
                    asset.get("codec") or "",
                    int(asset.get("size") or 0),
                    asset.get("stem_role") or "",
                    asset.get("origin") or "",
                    asset.get("created_at") or now_iso(),
                ),
            )
        # 分轨缓存如果指向已不存在的分轨素材，留着会让下次分离直接报“缓存分轨素材缺失”
        for record in conn.execute(
            "SELECT id, stems FROM separations WHERE project_id = ?", (project_id,)
        ).fetchall():
            try:
                stems = json.loads(record["stems"] or "[]")
            except (TypeError, ValueError):
                stems = []
            if not isinstance(stems, list) or any(
                str((item or {}).get("asset_id") or "") not in alive_assets
                for item in stems
            ):
                conn.execute("DELETE FROM separations WHERE id = ?", (record["id"],))

        for track in snapshot["tracks"]:
            conn.execute(
                "INSERT INTO tracks(id, project_id, name, position, volume, muted, solo, "
                "eq, parent_id, color) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    track["id"],
                    project_id,
                    track["name"],
                    track["position"],
                    track["volume"],
                    track["muted"],
                    track["solo"],
                    track.get("eq") or "[]",
                    track.get("parent_id") or "",
                    track.get("color") or "",
                ),
            )
        for clip in snapshot["clips"]:
            conn.execute(
                "INSERT INTO clips(id, track_id, asset_id, name, start, src_in, src_out, "
                "gain, fade_in, fade_out, envelope, rack, rack_source_id) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    clip["id"],
                    clip["track_id"],
                    clip["asset_id"],
                    clip["name"],
                    clip["start"],
                    clip["src_in"],
                    clip["src_out"],
                    clip["gain"],
                    clip["fade_in"],
                    clip["fade_out"],
                    clip.get("envelope") or "[]",
                    # 效果机架必须跟着快照回来：否则撤销后片段还是"已渲染"的样子却没有机架，
                    # 再调效果就会从渲染结果继续叠，越叠越糊
                    clip.get("rack") or "",
                    clip.get("rack_source_id") or "",
                ),
            )
        conn.execute("DELETE FROM markers WHERE project_id = ?", (project_id,))
        for marker in snapshot.get("markers", []):
            conn.execute(
                "INSERT INTO markers(id, project_id, time, name, created_at) "
                "VALUES(?, ?, ?, ?, ?)",
                (
                    marker["id"],
                    project_id,
                    marker["time"],
                    marker["name"],
                    marker["created_at"],
                ),
            )
        for remix in snapshot["remixes"]:
            conn.execute(
                "INSERT INTO remixes(id, clip_id, source_asset_id, engine, model, stems, gains, "
                "mix_asset_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    remix["id"],
                    remix["clip_id"],
                    remix["source_asset_id"],
                    remix.get("engine") or "",
                    remix.get("model") or "",
                    remix["stems"],
                    remix["gains"],
                    remix["mix_asset_id"],
                    remix["created_at"],
                ),
            )
        conn.execute("DELETE FROM lyrics WHERE project_id = ?", (project_id,))
        lyric = snapshot.get("lyrics")
        if lyric:
            conn.execute(
                "INSERT INTO lyrics(project_id, title, artist, album, offset_ms, "
                "export_format, lines, lanes, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    project_id,
                    lyric.get("title") or "",
                    lyric.get("artist") or "",
                    lyric.get("album") or "",
                    int(lyric.get("offset_ms") or 0),
                    lyric.get("export_format") or "lrc",
                    lyric.get("lines") or "[]",
                    lyric.get("lanes") or "[]",
                    lyric.get("updated_at") or now_iso(),
                ),
            )


def push_history(project_id: int, snapshot: dict) -> None:
    with _undo_lock:
        stack = _history.setdefault(project_id, {"undo": [], "redo": []})
        stack["undo"].append(snapshot)
        if len(stack["undo"]) > HISTORY_LIMIT:
            stack["undo"].pop(0)
        stack["redo"].clear()


def undo(project_id: int) -> dict | None:
    """原子地撤销一步：恢复快照、迁移 redo 栈都在同一把锁内完成。"""
    with _undo_lock:
        stack = _history.get(project_id)
        if not stack or not stack["undo"]:
            return None
        snapshot = stack["undo"][-1]
        current = _capture_snapshot(project_id)
        restore_snapshot(project_id, snapshot)
        stack["undo"].pop()
        stack["redo"].append(current)
        if len(stack["redo"]) > HISTORY_LIMIT:
            stack["redo"].pop(0)
        return snapshot


def redo(project_id: int) -> dict | None:
    with _undo_lock:
        stack = _history.get(project_id)
        if not stack or not stack["redo"]:
            return None
        snapshot = stack["redo"][-1]
        current = _capture_snapshot(project_id)
        restore_snapshot(project_id, snapshot)
        stack["redo"].pop()
        stack["undo"].append(current)
        if len(stack["undo"]) > HISTORY_LIMIT:
            stack["undo"].pop(0)
        return snapshot


def drop_project(project_id: int) -> None:
    with _undo_lock:
        _history.pop(project_id, None)
