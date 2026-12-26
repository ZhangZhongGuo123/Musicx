// Musicx 工作区 · 片段编辑操作（剪切 / 复制 / 粘贴 / 分割 / 粘合 / 撤销等）
import { api } from "../api.js";
import { sortLaneLines } from "../lyrics-model.js";
import { $, setStatus } from "./core.js";
import { askConfirm, askText } from "./dialogs.js";
import { renderInspector } from "./inspector.js";
import { clearLyricSelection, persistLyrics, renderLyricsLines, selectedLyricItems } from "./lyrics.js";
import { syncProject } from "./project.js";
import { clamp, state, timeline } from "./runtime.js";
import { clearSelection, findClip, findTrackOfClip, selectClip, selectedClips, setSelection } from "./selection.js";
import { separationBusy } from "./separation.js";
import { draw } from "./timeline-view.js";
import { renderTrackHeaders } from "./tracks.js";
import { refreshAfterEdit } from "./transport.js";

// ---------------------------------------------------------------------------
// 编辑操作
// ---------------------------------------------------------------------------

export async function addClip(assetId, trackId, start) {
  try {
    const clip = await api.createClip(trackId, assetId, start);
    selectClip(clip.id);
    await refreshAfterEdit();
    setStatus("已添加片段");
  } catch (error) {
    setStatus(`添加失败：${error.message}`, "error");
  }
}

export async function deleteSelected() {
  const clips = selectedClips();
  if (!clips.length) {
    setStatus("先选中片段", "warn");
    return;
  }
  try {
    await Promise.all(clips.map((clip) => api.deleteClip(clip.id)));
    clearSelection();
    await refreshAfterEdit();
    setStatus(`已删除 ${clips.length} 个片段`);
  } catch (error) {
    setStatus(`删除失败：${error.message}`, "error");
  }
}

// 一次性删除当前选中的音频片段和歌词块
export async function deleteAllSelected() {
  const clips = selectedClips();
  const lyricItems = selectedLyricItems();
  if (!clips.length && !lyricItems.length) {
    setStatus("先选中片段或歌词", "warn");
    return;
  }
  try {
    if (lyricItems.length) {
      const grouped = new Map();
      for (const item of lyricItems) {
        if (!grouped.has(item.lane)) grouped.set(item.lane, []);
        grouped.get(item.lane).push(item.index);
      }
      for (const [laneIndex, indexes] of grouped) {
        const lane = state.lyrics.lanes[laneIndex];
        if (!lane) continue;
        indexes.sort((a, b) => b - a).forEach((index) => lane.lines.splice(index, 1));
      }
      clearLyricSelection();
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      renderTrackHeaders();
      // 先保存歌词，避免随后的项目同步把已删除歌词又拉回来
      await persistLyrics();
    }
    if (clips.length) {
      await Promise.all(clips.map((clip) => api.deleteClip(clip.id)));
      clearSelection();
      await refreshAfterEdit();
    } else {
      draw();
    }
    setStatus(`已删除 ${clips.length} 个片段、${lyricItems.length} 句歌词`);
  } catch (error) {
    setStatus(`删除失败：${error.message}`, "error");
  }
}

export const clipboard = { clips: [] };

export function copySelection() {
  const clips = selectedClips();
  if (!clips.length) {
    setStatus("先选中片段", "warn");
    return false;
  }
  const base = Math.min(...clips.map((clip) => clip.start));
  clipboard.clips = clips.map((clip) => ({
    asset_id: clip.asset_id,
    name: clip.name,
    trackIndex: Math.max(0, state.tracks.findIndex(
      (track) => track.clips.some((item) => item.id === clip.id),
    )),
    offset: clip.start - base,
    src_in: clip.src_in,
    src_out: clip.src_out,
    gain: clip.gain,
    fade_in: clip.fade_in,
    fade_out: clip.fade_out,
    envelope: (clip.envelope || []).map((point) => ({ ...point })),
  }));
  setStatus(`已复制 ${clips.length} 个片段`);
  return true;
}

export async function cutSelection() {
  if (!copySelection()) return;
  await deleteSelected();
  setStatus(`已剪切 ${clipboard.clips.length} 个片段`);
}

export async function pasteClipboard() {
  if (!clipboard.clips.length) {
    setStatus("剪贴板为空", "warn");
    return;
  }
  const ids = [];
  try {
    for (const item of clipboard.clips) {
      const track = state.tracks[clamp(item.trackIndex, 0, state.tracks.length - 1)];
      if (!track) continue;
      const created = await api.createClip(
        track.id,
        item.asset_id,
        state.playhead + item.offset,
        {
          name: item.name,
          src_in: item.src_in,
          src_out: item.src_out,
          gain: item.gain,
          fade_in: item.fade_in,
          fade_out: item.fade_out,
          envelope: item.envelope || [],
        },
      );
      ids.push(created.id);
    }
    if (!ids.length) return;
    await refreshAfterEdit();
    setSelection(ids, ids[0]);
    renderInspector();
    draw();
    setStatus(`已粘贴 ${ids.length} 个片段`);
  } catch (error) {
    setStatus(`粘贴失败：${error.message}`, "error");
  }
}

export async function duplicateSelection() {
  const clips = selectedClips();
  if (!clips.length) {
    setStatus("先选中片段", "warn");
    return;
  }
  const ids = [];
  try {
    for (const clip of clips) {
      const track = findTrackOfClip(clip.id);
      if (!track) continue;
      const created = await api.createClip(
        track.id,
        clip.asset_id,
        clip.start + (clip.src_out - clip.src_in),
        {
          name: clip.name,
          src_in: clip.src_in,
          src_out: clip.src_out,
          gain: clip.gain,
          fade_in: clip.fade_in,
          fade_out: clip.fade_out,
          envelope: clip.envelope || [],
        },
      );
      ids.push(created.id);
    }
    if (!ids.length) return;
    await refreshAfterEdit();
    setSelection(ids, ids[0]);
    renderInspector();
    draw();
    setStatus(`已重复 ${ids.length} 个片段`);
  } catch (error) {
    setStatus(`重复失败：${error.message}`, "error");
  }
}

/**
 * 把 [from, to] 区间里的歌词按 factor 缩放（起点不动）。
 * 用于片段伸缩后同步歌词：整段被拉长 2 倍，落在里面的句子也该往后摊 2 倍，
 * 否则时间轴上的词和唱出来的声音会越走越远。
 */
export function scaleLyricsInRange(from, to, factor) {
  if (!(factor > 0) || Math.abs(factor - 1) < 1e-6) return 0;
  let changed = 0;
  for (const lane of state.lyrics.lanes || []) {
    for (const line of lane.lines || []) {
      const time = Number(line.time);
      if (!Number.isFinite(time) || time < from - 1e-6 || time > to + 1e-6) continue;
      line.time = Math.round((from + (time - from) * factor) * 1000) / 1000;
      const duration = Number(line.duration);
      if (Number.isFinite(duration) && duration > 0) {
        line.duration = Math.round(duration * factor * 1000) / 1000;
        line.end = Math.round((line.time + line.duration) * 1000) / 1000;
      } else if (Number(line.end) > 0) {
        line.end = Math.round((line.time + (Number(line.end) - time) * factor) * 1000) / 1000;
      }
      changed += 1;
    }
    sortLaneLines(lane);
  }
  return changed;
}

export async function stretchSelection() {
  const clips = selectedClips();
  if (!clips.length) {
    setStatus("先选中片段", "warn");
    return;
  }
  const input = await askText(
    "伸缩片段",
    "100",
    { label: "伸缩比例（%，25–400）" },
  );
  if (input === null) return;
  const percent = Number(input);
  if (!Number.isFinite(percent) || percent < 25 || percent > 400) {
    setStatus("请输入 25–400 之间的伸缩比例", "warn");
    return;
  }
  const factor = percent / 100;
  if (Math.abs(factor - 1) < 0.001) {
    setStatus("伸缩比例没有变化", "warn");
    return;
  }

  // 伸缩前的选区时间范围：歌词同步以这个范围为界，只动被伸缩段落里的句子
  const rangeFrom = Math.min(...clips.map((clip) => clip.start));
  const rangeTo = Math.max(...clips.map((clip) => clip.start + (clip.src_out - clip.src_in)));
  const coveredLyrics = (state.lyrics.lanes || []).reduce((total, lane) => (
    total + (lane.lines || []).filter((line) => {
      const time = Number(line.time);
      return Number.isFinite(time) && time >= rangeFrom - 1e-6 && time <= rangeTo + 1e-6;
    }).length
  ), 0);

  let syncLyrics = false;
  if (coveredLyrics > 0) {
    syncLyrics = await askConfirm(
      "同步歌词",
      `选中段落里有 ${coveredLyrics} 句歌词。是否把它们的时间按 ${percent}% 一起缩放，保持词曲对齐？`,
    );
  }

  setStatus(`正在伸缩 ${clips.length} 个片段…`);
  try {
    const result = await api.stretchClips(clips.map((clip) => clip.id), factor);
    let lyricCount = 0;
    if (syncLyrics) {
      lyricCount = scaleLyricsInRange(rangeFrom, rangeTo, factor);
      if (lyricCount) {
        await persistLyrics();
        if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      }
    }
    await refreshAfterEdit();
    const okCount = result.results.length;
    const failCount = result.failures.length;
    const lyricNote = lyricCount ? `，同步了 ${lyricCount} 句歌词` : "";
    if (failCount) {
      setStatus(
        `伸缩完成：成功 ${okCount} 个，失败 ${failCount} 个（${result.failures[0].error}）${lyricNote}`,
        "warn",
      );
    } else {
      setStatus(`伸缩完成：${okCount} 个片段（${percent}%）${lyricNote}`, "ok");
    }
  } catch (error) {
    setStatus(`伸缩失败：${error.message}`, "error");
  }
}

export async function addEnvelopePoint(clip, trackIndex, x, y) {
  const length = clip.src_out - clip.src_in;
  const time = clamp(timeline.xToTime(x) - clip.start, 0, length);
  if (clip.envelope.some((point) => Math.abs(point.t - time) < 0.01)) return;
  const gain = timeline.envelopeGain(trackIndex, y);
  const envelope = [
    ...clip.envelope.map((point) => ({ ...point })),
    {
      t: Math.round(time * 1000) / 1000,
      gain: Math.round(gain * 1000) / 1000,
    },
  ].sort((a, b) => a.t - b.t);
  try {
    await api.patchClip(clip.id, { envelope });
    await refreshAfterEdit();
    setStatus("已添加包络控制点");
  } catch (error) {
    setStatus(`添加包络点失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
}

export async function deleteEnvelopePoint(clip, index) {
  const envelope = (clip.envelope || [])
    .filter((_, pointIndex) => pointIndex !== index)
    .map((point) => ({ ...point }));
  try {
    await api.patchClip(clip.id, { envelope });
    await refreshAfterEdit();
    setStatus("已删除包络控制点");
  } catch (error) {
    setStatus(`删除包络点失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
}

export async function addMarker() {
  try {
    const marker = await api.createMarker(state.playhead);
    await syncProject({ preserveView: true });
    setStatus(`已添加标记：${marker.name}`);
  } catch (error) {
    setStatus(`添加标记失败：${error.message}`, "error");
  }
}

export async function renameMarker(marker) {
  const input = await askText("重命名标记", marker.name, { label: "标记名称" });
  if (input === null) return;
  const name = input.trim();
  if (!name || name === marker.name) return;
  try {
    await api.updateMarker(marker.id, { name });
    await syncProject({ preserveView: true });
    setStatus("标记已重命名");
  } catch (error) {
    setStatus(`重命名失败：${error.message}`, "error");
  }
}

export async function deleteMarker(marker) {
  const ok = await askConfirm("删除标记", `删除标记「${marker.name}」？`, {
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteMarker(marker.id);
    await syncProject({ preserveView: true });
    setStatus("标记已删除");
  } catch (error) {
    setStatus(`删除标记失败：${error.message}`, "error");
  }
}

export async function glueClip(clip) {
  try {
    const result = await api.glueClip(clip.id);
    selectClip(result.clip.id);
    await refreshAfterEdit();
    setStatus("已粘合片段");
  } catch (error) {
    setStatus(`粘合失败：${error.message}`, "warn");
  }
}

export async function eraseClip(clip) {
  try {
    await api.deleteClip(clip.id);
    if (state.selectedIds.has(clip.id)) {
      state.selectedIds.delete(clip.id);
      state.selection = state.selectedIds.size ? [...state.selectedIds][0] : null;
    }
    await refreshAfterEdit();
    setStatus("已删除片段");
  } catch (error) {
    setStatus(`删除失败：${error.message}`, "error");
  }
}

export async function undoEdit() {
  if (separationBusy()) {
    setStatus("分离任务进行中，完成后再撤销", "warn");
    return;
  }
  try {
    await api.undo();
    await refreshAfterEdit();
    setStatus("已撤销");
  } catch (error) {
    setStatus(error.message, "warn");
  }
}

export async function redoEdit() {
  if (separationBusy()) {
    setStatus("分离任务进行中，完成后再重做", "warn");
    return;
  }
  try {
    await api.redo();
    await refreshAfterEdit();
    setStatus("已重做");
  } catch (error) {
    setStatus(error.message, "warn");
  }
}

export async function splitClipAt(clip, at) {
  const length = clip.src_out - clip.src_in;
  if (at <= clip.start + 0.005 || at >= clip.start + length - 0.005) {
    setStatus("请点在片段内部切割", "warn");
    return;
  }
  try {
    const result = await api.splitClip(clip.id, at);
    selectClip(result.right.id);
    await refreshAfterEdit();
    setStatus("已切割片段");
  } catch (error) {
    setStatus(`切割失败：${error.message}`, "error");
  }
}

export async function splitSelected() {
  if (state.selectedIds.size !== 1) {
    setStatus("切割只支持单个片段", "warn");
    return;
  }
  const clip = findClip(state.selection);
  if (!clip) {
    setStatus("先选中一个片段", "warn");
    return;
  }
  const at = state.playhead;
  const length = clip.src_out - clip.src_in;
  if (at <= clip.start + 0.02 || at >= clip.start + length - 0.02) {
    setStatus("播放头需要位于片段内部", "warn");
    return;
  }
  try {
    const result = await api.splitClip(clip.id, at);
    selectClip(result.right.id);
    await refreshAfterEdit();
    setStatus("已在播放头处切割");
  } catch (error) {
    setStatus(`切割失败：${error.message}`, "error");
  }
}

export function initUndoRedoBindings() {
  $("btnUndo").addEventListener("click", undoEdit);
  $("btnRedo").addEventListener("click", redoEdit);
}
