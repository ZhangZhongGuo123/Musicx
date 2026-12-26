// Musicx 工作区 · 片段与轨道选择模型
import { api } from "../api.js";
import { $, setStatus } from "./core.js";
import { askConfirm } from "./dialogs.js";
import { deleteAllSelected } from "./edit-actions.js";
import { renderInspector } from "./inspector.js";
import { clearLyricSelection, lyricKey, renderLyricsLines } from "./lyrics.js";
import { clamp, state, timeline } from "./runtime.js";
import { draw } from "./timeline-view.js";
import { isTrackHidden, renderTrackHeaders } from "./tracks.js";
import { refreshAfterEdit } from "./transport.js";

export function findClip(clipId) {
  if (!clipId) return null;
  for (const track of state.tracks) {
    const clip = track.clips.find((item) => item.id === clipId);
    if (clip) return clip;
  }
  return null;
}

export function findTrackOfClip(clipId) {
  return state.tracks.find((track) => track.clips.some((clip) => clip.id === clipId)) || null;
}

export function isSelected(clipId) {
  return state.selectedIds.has(clipId);
}

export function setSelection(ids, primary = null) {
  const valid = ids.filter((id) => findClip(id));
  state.selectedIds = new Set(valid);
  state.selection = primary && state.selectedIds.has(primary)
    ? primary
    : (valid[0] || null);
  if (valid.length) clearTrackSelection();
}

export function clearSelection() {
  state.selectedIds = new Set();
  state.selection = null;
}
// ---------------------------------------------------------------------------
// 轨道选择（对标 Cubase）：单击选中 / Ctrl 加减选 / Shift 连续选择
// 与片段选择互斥：选中轨道就清掉片段与歌词选择，Delete 才不会误删别的对象。
// ---------------------------------------------------------------------------

export function selectedTrackList() {
  const ids = state.selectedTrackIds instanceof Set ? state.selectedTrackIds : new Set();
  return state.tracks.filter((track) => ids.has(track.id));
}

export function hasTrackSelection() {
  return state.selectedTrackIds instanceof Set && state.selectedTrackIds.size > 0;
}

export function clearTrackSelection() {
  if (!hasTrackSelection()) return false;
  state.selectedTrackIds = new Set();
  state.trackSelectAnchor = null;
  renderTrackHeaders();
  timeline.requestDraw("wave");
  return true;
}

// 轨道选区的统一入口：event 里带 ctrlKey/metaKey/shiftKey
export function updateTrackSelection(track, index, event = {}) {
  const additive = Boolean(event.ctrlKey || event.metaKey);
  const range = Boolean(event.shiftKey);
  const previous = state.selectedTrackIds instanceof Set ? state.selectedTrackIds : new Set();
  const next = new Set();
  if (range) {
    const anchor = Number.isInteger(state.trackSelectAnchor)
      ? clamp(state.trackSelectAnchor, 0, state.tracks.length - 1)
      : index;
    const from = Math.min(anchor, index);
    const to = Math.max(anchor, index);
    if (additive) previous.forEach((id) => next.add(id));
    for (let cursor = from; cursor <= to; cursor += 1) next.add(state.tracks[cursor].id);
    if (!Number.isInteger(state.trackSelectAnchor)) state.trackSelectAnchor = index;
  } else if (additive) {
    previous.forEach((id) => next.add(id));
    if (next.has(track.id)) next.delete(track.id);
    else next.add(track.id);
    state.trackSelectAnchor = index;
  } else {
    next.add(track.id);
    state.trackSelectAnchor = index;
  }
  const changed = next.size !== previous.size
    || [...next].some((id) => !previous.has(id));
  state.selectedTrackIds = next;
  return changed;
}

// 轨道选区变化后统一刷新：轨道头高亮 + 时间线行高亮，并让片段/歌词让位
export function applyTrackSelectionChange() {
  clearSelection();
  clearLyricSelection();
  renderInspector();
  renderTrackHeaders();
  timeline.requestDraw("wave");
}

export async function deleteSelectedTracks() {
  const tracks = selectedTrackList();
  if (!tracks.length) {
    setStatus("先选中轨道", "warn");
    return;
  }
  const clipCount = tracks.reduce((sum, track) => sum + track.clips.length, 0);
  const message = tracks.length === 1
    ? `删除轨道「${tracks[0].name}」${clipCount ? `及其中 ${clipCount} 个片段` : ""}？`
    : `删除选中的 ${tracks.length} 条轨道${clipCount ? `及其中 ${clipCount} 个片段` : ""}？`;
  const ok = await askConfirm("删除轨道", message, { confirmText: "删除", danger: true });
  if (!ok) return;
  try {
    for (const track of tracks) {
      await api.deleteTrack(track.id);
    }
    state.selectedTrackIds = new Set();
    state.trackSelectAnchor = null;
    clearSelection();
    clearLyricSelection();
    await refreshAfterEdit();
    setStatus(`已删除 ${tracks.length} 条轨道`, "ok");
  } catch (error) {
    setStatus(`删除轨道失败：${error.message}`, "error");
  }
}

// Delete 键路由：优先删片段/歌词，没有内容选择时删轨道
export function deleteWithShortcut(forceTracks = false) {
  if (forceTracks && hasTrackSelection()) {
    deleteSelectedTracks();
    return;
  }
  if (state.selectedIds.size || state.selectedLyrics.size) {
    deleteAllSelected();
    return;
  }
  if (hasTrackSelection()) {
    deleteSelectedTracks();
    return;
  }
  deleteAllSelected();
}

export function selectClip(clipId, additive = false) {
  if (!clipId) {
    clearSelection();
    return;
  }
  clearTrackSelection();
  if (additive) {
    if (state.selectedIds.has(clipId)) {
      state.selectedIds.delete(clipId);
      state.selection = state.selectedIds.size ? [...state.selectedIds][0] : null;
    } else {
      state.selectedIds.add(clipId);
      state.selection = clipId;
    }
  } else {
    state.selectedIds = new Set([clipId]);
    state.selection = clipId;
  }
}

export function selectAllClips() {
  const ids = [];
  state.tracks.forEach((track) => {
    if (isTrackHidden(track)) return;
    track.clips.forEach((clip) => ids.push(clip.id));
  });
  setSelection(ids, ids[0] || null);
  renderInspector();
  draw();
}

// 统一全选：音频片段与歌词块一起进入同一套选择状态
export function selectAllItems() {
  const ids = [];
  state.tracks.forEach((track) => {
    if (isTrackHidden(track)) return;
    track.clips.forEach((clip) => ids.push(clip.id));
  });
  setSelection(ids, ids[0] || null);

  const lyricKeys = [];
  state.lyrics.lanes.forEach((lane, laneIndex) => {
    (lane.lines || []).forEach((line, index) => {
      if (line.time !== null && line.time !== undefined) {
        lyricKeys.push(lyricKey(laneIndex, index));
      }
    });
  });
  state.selectedLyrics = new Set(lyricKeys);
  if (lyricKeys.length) {
    const [lane, index] = lyricKeys[lyricKeys.length - 1].split(":").map(Number);
    state.selectedLyric = { lane, index };
    state.activeLyricLane = lane;
  } else {
    state.selectedLyric = null;
  }
  renderTrackHeaders();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  renderInspector();
  draw();
  setStatus(`已选中 ${ids.length} 个片段、${lyricKeys.length} 句歌词`);
}

export function selectedClips() {
  const clips = [];
  state.tracks.forEach((track) => {
    if (isTrackHidden(track)) return;
    track.clips.forEach((clip) => {
      if (state.selectedIds.has(clip.id)) clips.push(clip);
    });
  });
  return clips;
}
