"""Bilibili authentication and link-import routes."""

from __future__ import annotations

from flask import Blueprint, jsonify, request

from musicx.web.runtime import runtime


bp = Blueprint("musicx_imports", __name__)


@bp.get("/api/bilibili/auth")
def api_bilibili_auth():
    return jsonify(runtime.bilibili.auth_status())


@bp.get("/api/bilibili/login/qr")
def api_bilibili_login_qr():
    return jsonify(runtime.bilibili.qr_generate())


@bp.get("/api/bilibili/login/poll")
def api_bilibili_login_poll():
    key = str(request.args.get("key") or "").strip()
    if not key:
        return jsonify({"code": -1, "message": "缺少二维码 key"})
    return jsonify(runtime.bilibili.qr_poll(key))


@bp.post("/api/bilibili/logout")
def api_bilibili_logout():
    runtime.bilibili.logout()
    return jsonify({"ok": True})


@bp.post("/api/assets/from-url")
def api_asset_from_url():
    data = request.get_json(silent=True) or {}
    raw = str(data.get("url") or "").strip()
    try:
        # 接口层只做本地解析；短链留给下载 worker 再展开。
        info = runtime.bilibili.normalize_input(raw, resolve=False)
    except ValueError as exc:
        return runtime.json_error(str(exc), 400)
    status = runtime.downloader.status()
    if not status.get("available"):
        return runtime.json_error(
            "yt-dlp 未安装：请先在工具页下载链接导入工具", 400
        )
    project_id = runtime.active_project()["id"]
    return runtime._start_feature_task(
        "准备下载链接…",
        runtime._url_import_worker,
        (info["url"], project_id),
        project_id,
    )
