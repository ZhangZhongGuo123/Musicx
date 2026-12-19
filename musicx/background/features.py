"""Background workers for AI feature tasks and link imports."""

from __future__ import annotations

import shutil
import threading
import uuid
from pathlib import Path

from musicx.web.runtime import runtime


def _feature_callbacks(task_id: str) -> dict:
    return {
        "on_line": lambda line: runtime._append_task_log(task_id, line),
        "on_process": lambda process: runtime._set_task(task_id, process=process),
        "cancel_check": lambda: runtime._task_cancelled(task_id),
    }


def _start_feature_task(
    message: str,
    worker,
    args: tuple,
    project_id: int | None = None,
):
    if not runtime.FEATURE_LOCK.acquire(blocking=False):
        return runtime.json_error("已有 AI 任务正在运行，请稍候", 409)
    extra = {"project_id": int(project_id)} if project_id is not None else {}
    task_id = runtime._new_task(message, **extra)
    try:
        threading.Thread(target=worker, args=(task_id, *args), daemon=True).start()
    except Exception as exc:  # noqa: BLE001
        runtime.FEATURE_LOCK.release()
        return runtime.json_error(f"无法启动 AI 任务：{exc}", 500)
    return runtime.jsonify({"task_id": task_id}), 202


def _finish_feature_error(task_id: str, exc: Exception) -> None:
    if runtime._task_cancelled(task_id) or isinstance(exc, InterruptedError):
        runtime._set_task(
            task_id, status="cancelled", message="已取消", process=None
        )
    else:
        runtime._set_task(
            task_id, status="error", message=str(exc)[:400], process=None
        )


def _clip_ai_worker(
    task_id: str,
    clip_id: str,
    kind: str,
    reference_source: str = "",
) -> None:
    """AI 降噪 / 参考母带：裁剪片段、调用外部工具、写回新素材。"""
    temp_dir = runtime.tools_runtime.TEMP_DIR / task_id
    try:
        runtime._set_task(
            task_id, status="running", message="正在准备音频…", progress=0.02
        )
        clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段不存在")
        asset = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
        )
        if asset is None:
            raise RuntimeError("片段引用的素材不存在")

        temp_dir.mkdir(parents=True, exist_ok=True)
        source = temp_dir / "source.wav"
        runtime.tools_runtime.extract_audio(
            asset["path"],
            source,
            start=float(clip["src_in"]),
            duration=float(clip["src_out"]) - float(clip["src_in"]),
        )
        if runtime._task_cancelled(task_id):
            raise runtime.TaskCancelled()

        callbacks = runtime._feature_callbacks(task_id)
        if kind == "denoise":
            runtime._set_task(
                task_id,
                message="正在运行 DeepFilterNet 降噪…",
                progress=0.12,
            )
            output = runtime.denoise.denoise_file(
                source, temp_dir / "denoise", **callbacks
            )
            label = "AI降噪"
        else:
            if not reference_source:
                raise RuntimeError("缺少参考音频")
            reference = temp_dir / "reference.wav"
            runtime.tools_runtime.extract_audio(reference_source, reference)
            runtime._set_task(
                task_id,
                message="正在运行 Matchering 母带匹配…",
                progress=0.12,
            )
            output = runtime.mastering.match(
                source,
                reference,
                temp_dir / "mastered.wav",
                **callbacks,
            )
            label = "参考母带"
        if runtime._task_cancelled(task_id):
            raise runtime.TaskCancelled()

        runtime._set_task(task_id, progress=0.9, message="正在保存结果…")
        target = runtime.ASSET_DIR / f"{uuid.uuid4().hex}.wav"
        shutil.move(str(output), target)
        new_asset = runtime.add_asset(
            target,
            f"{runtime.safe_file_stem(asset['filename'])}_{label}.wav",
            asset["project_id"],
            stem_role=kind,
            origin=kind,
        )
        runtime.execute(
            "UPDATE clips SET asset_id = ?, src_in = 0, src_out = ? WHERE id = ?",
            (new_asset["id"], new_asset["duration"], clip_id),
        )
        new_clip = runtime.query_one(
            "SELECT * FROM clips WHERE id = ?", (clip_id,)
        )
        runtime._set_task(
            task_id,
            status="done",
            progress=1.0,
            message=f"{label}完成",
            process=None,
            result={
                "clip": runtime.serialize_clip(new_clip),
                "asset": new_asset,
            },
        )
    except (runtime.TaskCancelled, InterruptedError) as exc:
        runtime._finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        runtime._finish_feature_error(task_id, exc)
    finally:
        if reference_source:
            Path(reference_source).unlink(missing_ok=True)
        shutil.rmtree(temp_dir, ignore_errors=True)
        runtime._set_task(task_id, process=None)
        runtime.FEATURE_LOCK.release()


def _transcribe_worker(
    task_id: str, clip_id: str, model: str, language: str
) -> None:
    """faster-whisper：把片段人声识别成带全局时间轴的歌词行。"""
    temp_dir = runtime.tools_runtime.TEMP_DIR / task_id
    try:
        runtime._set_task(
            task_id, status="running", message="正在准备音频…", progress=0.03
        )
        clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段不存在")
        asset = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
        )
        if asset is None:
            raise RuntimeError("片段引用的素材不存在")

        temp_dir.mkdir(parents=True, exist_ok=True)
        source = temp_dir / "speech.wav"
        runtime.tools_runtime.extract_audio(
            asset["path"],
            source,
            start=float(clip["src_in"]),
            duration=float(clip["src_out"]) - float(clip["src_in"]),
            sample_rate=16000,
            channels=1,
        )
        runtime._set_task(task_id, message="正在识别语音…", progress=0.12)
        data = runtime.transcribe.transcribe(
            source,
            model=model,
            language=language,
            **runtime._feature_callbacks(task_id),
        )
        offset = float(clip["start"])
        lines = []
        for item in data.get("lines") or []:
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            start = offset + float(item.get("start") or 0)
            end = offset + float(item.get("end") or 0)
            lines.append({
                "time": round(max(0.0, start), 2),
                "duration": round(max(0.3, end - start), 2),
                "text": text,
            })
        if not lines:
            raise RuntimeError("没有识别到歌词内容")
        runtime._set_task(
            task_id,
            status="done",
            progress=1.0,
            message=f"识别完成：{len(lines)} 句",
            process=None,
            result={
                "clip_id": clip_id,
                "lines": lines,
                "language": str(data.get("language") or ""),
            },
        )
    except (runtime.TaskCancelled, InterruptedError) as exc:
        runtime._finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        runtime._finish_feature_error(task_id, exc)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        runtime._set_task(task_id, process=None)
        runtime.FEATURE_LOCK.release()


def _music_analysis_worker(task_id: str, clip_id: str) -> None:
    """Librosa：调性、BPM、节拍与和弦进行。"""
    temp_dir = runtime.tools_runtime.TEMP_DIR / task_id
    try:
        runtime._set_task(
            task_id, status="running", message="正在准备音频…", progress=0.03
        )
        clip = runtime.query_one("SELECT * FROM clips WHERE id = ?", (clip_id,))
        if clip is None:
            raise RuntimeError("片段不存在")
        asset = runtime.query_one(
            "SELECT * FROM assets WHERE id = ?", (clip["asset_id"],)
        )
        if asset is None:
            raise RuntimeError("片段引用的素材不存在")

        temp_dir.mkdir(parents=True, exist_ok=True)
        source = temp_dir / "analysis.wav"
        runtime.tools_runtime.extract_audio(
            asset["path"],
            source,
            start=float(clip["src_in"]),
            duration=float(clip["src_out"]) - float(clip["src_in"]),
        )
        runtime._set_task(
            task_id,
            message="正在分析调性、节拍与和弦…",
            progress=0.12,
        )
        data = runtime.analysis.analyze(
            source, **runtime._feature_callbacks(task_id)
        )
        runtime._set_task(
            task_id,
            status="done",
            progress=1.0,
            message="分析完成",
            process=None,
            result={**data, "clip_id": clip_id},
        )
    except (runtime.TaskCancelled, InterruptedError) as exc:
        runtime._finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        runtime._finish_feature_error(task_id, exc)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        runtime._set_task(task_id, process=None)
        runtime.FEATURE_LOCK.release()


def _url_import_worker(task_id: str, url: str, project_id: int) -> None:
    """yt-dlp：从链接（含 B 站视频）下载音频并登记到发起任务时的项目。"""
    temp_dir = runtime.tools_runtime.TEMP_DIR / task_id
    try:
        runtime._set_task(
            task_id, status="running", message="正在解析链接…", progress=0.03
        )
        temp_dir.mkdir(parents=True, exist_ok=True)
        info = runtime.bilibili.normalize_input(url)
        if info.get("bilibili") and not runtime.bilibili.cookie_string():
            runtime._append_task_log(
                task_id,
                "未登录 B 站：使用游客可用音质；受限 / 大会员内容请在链接导入窗口扫码登录。",
            )

        def on_progress(pct: float) -> None:
            runtime._set_task(
                task_id,
                progress=round(0.05 + max(0.0, min(1.0, pct)) * 0.90, 3),
                message="正在下载音频",
            )

        path = runtime.downloader.download(
            info["url"],
            temp_dir,
            on_progress=on_progress,
            **runtime._feature_callbacks(task_id),
        )
        if runtime._task_cancelled(task_id):
            raise runtime.TaskCancelled()
        runtime._set_task(task_id, message="正在导入素材…", progress=0.97)
        suffix = path.suffix or ".wav"
        target = runtime.ASSET_DIR / f"{uuid.uuid4().hex}{suffix}"
        shutil.move(str(path), target)
        if runtime.query_one(
            "SELECT id FROM projects WHERE id = ?", (project_id,)
        ) is None:
            target.unlink(missing_ok=True)
            raise RuntimeError("导入完成前项目已被删除")
        asset = runtime.add_asset(
            target,
            path.name,
            project_id,
            origin="url",
        )
        runtime._set_task(
            task_id,
            status="done",
            progress=1.0,
            message="导入完成",
            process=None,
            result={"asset": asset, "project_id": project_id},
        )
    except (runtime.TaskCancelled, InterruptedError) as exc:
        runtime._finish_feature_error(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        runtime._finish_feature_error(task_id, exc)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        runtime._set_task(task_id, process=None)
        runtime.FEATURE_LOCK.release()
