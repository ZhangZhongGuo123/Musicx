// Musicx 工作区 · 轨道层级、轨道头渲染与交互、轨道管理面板
import { api } from "../api.js";
import { LYRIC_LANE_KIND_NAMES } from "../lyrics-model.js";
import { renderTrackHeadersContent } from "../track-panel.js";
import * as trackModel from "../track-model.js";
import { $, escapeHtml, setStatus, tr } from "./core.js";
import { askConfirm, askText, showContextMenu } from "./dialogs.js";
import { splitSelected } from "./edit-actions.js";
import { setVolumeText, startInlineNumber, startInlineRename } from "./inline-edit.js";
import { renderInspector } from "./inspector.js";
import { addLyricLane, deleteLyricLane, moveLyricLane, openLyricsDialog, renameLyricLane } from "./lyrics.js";
import { setLyricsPreviewVisible, updateLyricsPreview } from "./lyrics-preview.js";
import { syncProject } from "./project.js";
import { clamp, player, state, timeline } from "./runtime.js";
import { applyTrackSelectionChange, clearTrackSelection, deleteSelectedTracks, findClip, findTrackOfClip, hasTrackSelection, selectedTrackList, setSelection, updateTrackSelection } from "./selection.js";
import { draw } from "./timeline-view.js";
import { openTrackEq } from "./topbar.js";
import { TRACK_COLOR_NAMES, setTrackColor, trackColorMenuItems } from "./track-theme.js";
import { updateMixerFader } from "./transport.js";

// ---------------------------------------------------------------------------
// 轨道层级：主轨 / 子轨与折叠
// ---------------------------------------------------------------------------

export function trackById(trackId) {
  return trackModel.trackById(state.tracks, trackId);
}

export function trackParentId(track) {
  return trackModel.trackParentId(state.tracks, track);
}

export function trackChildren(parentId) {
  return trackModel.trackChildren(state.tracks, parentId);
}

export function subtreeTrackIds(rootId) {
  return trackModel.subtreeTrackIds(state.tracks, rootId);
}

export function trackDescendantCount(trackId) {
  return trackModel.trackDescendantCount(state.tracks, trackId);
}

export function isTrackHidden(track) {
  return trackModel.isTrackHidden(state.tracks, state.collapsedTracks, track);
}

export function loadCollapsedTracks(projectId) {
  state.collapsedTracks = trackModel.loadCollapsedTrackIds(projectId, state.tracks);
}

export function pruneCollapsedTracks() {
  state.collapsedTracks = trackModel.pruneCollapsedTrackIds(
    state.tracks,
    state.collapsedTracks,
  );
}

export function persistCollapsedTracks() {
  if (!state.project) return;
  trackModel.persistCollapsedTrackIds(state.project.id, state.collapsedTracks);
}

export function toggleTrackCollapsed(trackId) {
  const result = trackModel.toggleTrackCollapse(
    state.tracks,
    state.collapsedTracks,
    trackId,
  );
  if (!result) return;
  state.collapsedTracks = result.collapsedTracks;
  persistCollapsedTracks();

  if (result.collapsed) {
    // 折叠后：落在隐藏子轨上的选中片段与激活轨道收回到主轨
    state.selectedIds = new Set(
      [...state.selectedIds].filter((clipId) => {
        const clipTrack = findTrackOfClip(clipId);
        return !clipTrack || !result.hiddenTrackIds.has(clipTrack.id);
      }),
    );
    if (state.selection && !findClip(state.selection)) {
      state.selection = state.selectedIds.size ? [...state.selectedIds][0] : null;
    }
    const active = state.tracks[state.activeTrackIndex];
    if (active && result.hiddenTrackIds.has(active.id)) {
      state.activeTrackIndex = state.tracks.indexOf(result.track);
    }
    renderInspector();
  }
  renderTrackHeaders();
  timeline.layout();
  draw();
  setStatus(
    result.collapsed
      ? `已折叠「${result.track.name}」的 ${result.descendantCount} 条子轨`
      : `已展开「${result.track.name}」的子轨`,
  );
}

export function renderTrackHeaders() {
  const wrap = $("trackHeaders");
  // 轨道头必须写进持久的内层容器：纵向滚动是靠给 #trackHeadersInner 做 translateY 同步的，
  // 如果每次重建都把它一起替换掉，滚动后轨道名就会和波形错位、也再拖不动。
  let inner = $("trackHeadersInner");
  if (!inner || inner.parentElement !== wrap) {
    inner = document.createElement("div");
    inner.className = "headers-inner";
    inner.id = "trackHeadersInner";
    wrap.replaceChildren(inner);
  }
  inner.innerHTML = renderTrackHeadersContent({
    state,
    escapeHtml,
    lyricKindNames: LYRIC_LANE_KIND_NAMES,
  });
  timeline.syncHeaders();
  updateLyricsPreview();
}

// 轨道管理菜单：时间线空白处与轨道头右键共用
export function trackContextItems(track, index) {
  const descendantCount = trackDescendantCount(track.id);
  const collapsedHere = state.collapsedTracks instanceof Set && state.collapsedTracks.has(track.id);
  return [
    { label: "重命名轨道…", action: () => renameTrack(track) },
    { label: "轨道颜色", separator: true },
    ...TRACK_COLOR_NAMES.map((entry) => ({
      label: entry.name,
      dot: entry.color,
      action: () => setTrackColor(track, entry.color),
    })),
    { label: "恢复默认颜色", action: () => setTrackColor(track, "") },
    { separator: true },
    descendantCount
      ? {
          label: collapsedHere ? tr("展开 {n} 条子轨", { n: descendantCount }) : tr("折叠 {n} 条子轨", { n: descendantCount }),
          action: () => toggleTrackCollapsed(track.id),
        }
      : null,
    descendantCount ? { separator: true } : null,
    { label: "复制轨道（含片段）", action: () => duplicateTrackById(track.id) },
    { label: "选中此轨所有片段", action: () => selectTrackClips(track.id) },
    selectedTrackList().length > 1
      ? {
          label: tr("删除所选轨道（{n}）", { n: selectedTrackList().length }),
          danger: true,
          action: deleteSelectedTracks,
        }
      : null,
    { label: tr("删除轨道「{name}」", { name: track.name }), danger: true, action: () => removeTrackById(track.id) },
    { separator: true },
    { label: "轨道均衡…", action: () => openTrackEq(track.id) },
    track.parent_id
      ? { label: "提升为顶层轨道", action: () => outdentTrack(track) }
      : (index > 0 ? { label: "缩进为子轨（挂到上一条）", action: () => indentTrack(track) } : null),
    { separator: true },
    { label: "添加音频轨", action: addTrack },
    { label: "添加歌词轨", action: addLyricLane },
    { label: "管理轨道…", action: openTracksDialog },
    { separator: true },
    index > 0 ? { label: "上移轨道", action: () => moveTrackById(track.id, "up") } : null,
    index < state.tracks.length - 1
      ? { label: "下移轨道", action: () => moveTrackById(track.id, "down") }
      : null,
  ].filter(Boolean);
}
// ---------------------------------------------------------------------------
// 轨道头交互
// ---------------------------------------------------------------------------

export async function addTrack() {
  try {
    await api.createTrack();
    await syncProject({ preserveView: true });
    setStatus("已添加轨道", "ok");
  } catch (error) {
    setStatus(`添加轨道失败：${error.message}`, "error");
  }
}

export async function removeTrackById(trackId) {
  const track = state.tracks.find((item) => item.id === trackId);
  if (!track) return;
  const count = track.clips.length;
  const message = count
    ? `删除轨道「${track.name}」及其中 ${count} 个片段？`
    : `删除轨道「${track.name}」？`;
  const ok = await askConfirm("删除轨道", message, {
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteTrack(trackId);
    await syncProject({ preserveView: true });
    setStatus(`已删除轨道「${track.name}」`, "ok");
  } catch (error) {
    setStatus(`删除轨道失败：${error.message}`, "error");
  }
}

export async function duplicateTrackById(trackId) {
  const track = state.tracks.find((item) => item.id === trackId);
  if (!track) return;
  try {
    await api.duplicateTrack(trackId);
    await syncProject({ preserveView: true });
    setStatus(`已复制轨道「${track.name}」（含片段）`, "ok");
  } catch (error) {
    setStatus(`复制轨道失败：${error.message}`, "error");
  }
}

export function selectTrackClips(trackId) {
  const ids = [];
  state.tracks.forEach((item) => {
    if (item.id === trackId) item.clips.forEach((clip) => ids.push(clip.id));
  });
  setSelection(ids, ids[0] || null);
  state.activeTrackIndex = state.tracks.findIndex((item) => item.id === trackId);
  renderTrackHeaders();
  renderInspector();
  draw();
  setStatus(ids.length ? `已选中该轨道的 ${ids.length} 个片段` : "该轨道没有片段");
}

export async function renameTrack(track) {
  const commit = async (name) => {
    try {
      await api.patchTrack(track.id, { name });
      await syncProject({ preserveView: true });
      setStatus("轨道已重命名", "ok");
    } catch (error) {
      setStatus(`重命名轨道失败：${error.message}`, "error");
    }
  };
  const element = document.querySelector(
    `.track-header[data-track="${track.id}"] .th-name`,
  );
  if (element) {
    startInlineRename(element, track.name, commit);
    return;
  }
  const input = await askText("重命名轨道", track.name, { label: "轨道名称" });
  if (input === null) return;
  const name = input.trim();
  if (!name || name === track.name) return;
  await commit(name);
}

// 一级子轨：缩进到上一条轨道下面，或提升回顶层
export async function setTrackParent(track, parentId) {
  try {
    await api.patchTrack(track.id, { parent_id: parentId || "" });
    await syncProject({ preserveView: true });
    if (!$("tracksDialog").classList.contains("hidden")) renderTracksManage();
    setStatus(parentId ? `「${track.name}」已成为子轨` : `「${track.name}」已提升为顶层轨道`, "ok");
  } catch (error) {
    setStatus(`调整轨道层级失败：${error.message}`, "error");
  }
}

export function indentTrack(track) {
  const visible = state.tracks.filter((item) => !isTrackHidden(item) || item.id === track.id);
  const index = visible.indexOf(track);
  if (index <= 0) {
    setStatus("第一条轨道不能缩进为子轨", "warn");
    return;
  }
  let parent = visible[index - 1];
  // 上一条本身是子轨时，挂到它的主轨上，保持只有"主轨 → 子轨"两层
  if (parent.parent_id) {
    parent = trackById(parent.parent_id) || parent;
  }
  if (parent.id === track.parent_id) return;
  if (state.collapsedTracks instanceof Set && state.collapsedTracks.has(parent.id)) {
    state.collapsedTracks.delete(parent.id);
    persistCollapsedTracks();
  }
  setTrackParent(track, parent.id);
}

export function outdentTrack(track) {
  if (!track.parent_id) return;
  setTrackParent(track, "");
}

export async function moveTrackById(trackId, direction) {
  try {
    await api.moveTrack(trackId, direction);
    await syncProject({ preserveView: true });
    setStatus("轨道顺序已调整", "ok");
  } catch (error) {
    setStatus(`移动轨道失败：${error.message}`, "error");
  }
}
// ---------------------------------------------------------------------------
// 轨道管理：音频轨与歌词轨统一在一个面板里增删、改名、排序
// ---------------------------------------------------------------------------

export function openTracksDialog() {
  $("tracksDialog").classList.remove("hidden");
  renderTracksManage();
}

export function renderTracksManage() {
  const box = $("tracksManageList");
  if (!box) return;
  const trackIds = new Set(state.tracks.map((track) => track.id));
  const audioRows = state.tracks.map((track, index) => {
    const isChild = Boolean(track.parent_id && trackIds.has(track.parent_id));
    return `
    <div class="track-manage-row ${isChild ? "child" : ""}" data-manage-track="${track.id}">
      <span class="tm-type">${isChild ? "子轨" : "音频"}</span>
      <span class="tm-name">${escapeHtml(track.name)}</span>
      <span class="tm-meta">${track.clips.length} 片段</span>
      <button data-manage-act="up" title="上移" ${index === 0 ? "disabled" : ""}>↑</button>
      <button data-manage-act="down" title="下移" ${index === state.tracks.length - 1 ? "disabled" : ""}>↓</button>
      <button data-manage-act="indent" title="缩进为子轨" ${isChild || index === 0 ? "disabled" : ""}>→</button>
      <button data-manage-act="outdent" title="提升为顶层轨道" ${isChild ? "" : "disabled"}>←</button>
      <button data-manage-act="rename" title="重命名">✎</button>
      <button data-manage-act="delete" class="danger" title="删除">×</button>
    </div>
  `;
  }).join("");
  const lyricRows = state.lyrics.lanes.map((lane, index) => `
    <div class="track-manage-row" data-manage-lyric="${index}">
      <span class="tm-type">歌词</span>
      <span class="tm-name">${escapeHtml(lane.name)}</span>
      <span class="tm-meta">${lane.lines.length} 句</span>
      <button data-lyric-manage-act="up" title="上移" ${index === 0 ? "disabled" : ""}>↑</button>
      <button data-lyric-manage-act="down" title="下移" ${index === state.lyrics.lanes.length - 1 ? "disabled" : ""}>↓</button>
      <button data-lyric-manage-act="rename" title="重命名">✎</button>
      <button data-lyric-manage-act="delete" class="danger" title="删除">×</button>
    </div>
  `).join("");
  // 同一个列表按时间线顺序展示：歌词轨在上，音频轨在下
  box.innerHTML = (lyricRows + audioRows)
    || '<div class="track-manage-row"><span class="tm-meta">还没有轨道</span></div>';
}

export async function tracksManageAction(action, trackId = null, lyricIndex = null) {
  if (action === "add-audio") {
    await addTrack();
  } else if (action === "add-lyrics") {
    addLyricLane();
  } else if (trackId) {
    const track = state.tracks.find((item) => item.id === trackId);
    if (!track) return;
    if (action === "up") await moveTrackById(track.id, "up");
    else if (action === "down") await moveTrackById(track.id, "down");
    else if (action === "rename") await renameTrack(track);
    else if (action === "indent") indentTrack(track);
    else if (action === "outdent") outdentTrack(track);
    else if (action === "delete") await removeTrackById(track.id);
  } else if (lyricIndex !== null) {
    const lane = state.lyrics.lanes[lyricIndex];
    if (!lane) return;
    if (action === "up") {
      await moveLyricLane(lyricIndex, -1);
    } else if (action === "down") {
      await moveLyricLane(lyricIndex, 1);
    } else if (action === "rename") {
      renameLyricLane(lyricIndex);
    } else if (action === "delete") {
      deleteLyricLane(lyricIndex);
    }
  }
  renderTracksManage();
}

// 单击轨道头右侧的百分比，直接输入精确音量
export function editTrackVolume(track, element) {
  startInlineNumber(element, String(Math.round((track.volume ?? 1) * 100)), async (num) => {
    const volume = clamp(num, 0, 150) / 100;
    track.volume = volume;
    element.textContent = String(Math.round(volume * 100));
    const header = element.closest(".track-header");
    const slider = header ? header.querySelector('input[data-act="volume"]') : null;
    if (slider) slider.value = volume;
    player.applyMix(state);
    updateMixerFader(track);
    try {
      await api.patchTrack(track.id, { volume });
    } catch (error) {
      setStatus(`音量更新失败：${error.message}`, "error");
    }
  });
}

export let volumeTimer = null;

export function initTrackHeaderBindings() {
  $("trackHeaders").addEventListener("click", async (event) => {
    // 正在行内输入时不要重建轨道头，否则输入框会被销毁
    if (event.target.closest('[contenteditable="true"]')) return;
    const lyricHead = event.target.closest(".lyric-track");
    if (lyricHead) {
      const laneIndex = clamp(
        Number(lyricHead.dataset.lyricLane) || 0,
        0,
        Math.max(0, state.lyrics.lanes.length - 1),
      );
      if (event.target.closest(".th-name")) {
        state.activeLyricLane = laneIndex;
        renderTrackHeaders();
        renameLyricLane(laneIndex);
        return;
      }
      // 和音频轨一样：单击只选中轨道，具体操作交给按钮
      state.activeLyricLane = laneIndex;
      clearTrackSelection();
      renderTrackHeaders();
      draw();
      const button = event.target.closest("button[data-lyric-head-act]");
      if (button) {
        const act = button.dataset.lyricHeadAct;
        if (act === "open") openLyricsDialog();
        else if (act === "up") await moveLyricLane(laneIndex, -1);
        else if (act === "down") await moveLyricLane(laneIndex, 1);
      }
      return;
    }
    const header = event.target.closest(".track-header");
    if (!header) return;
    const track = state.tracks.find((item) => item.id === header.dataset.track);
    if (!track) return;
    const trackIndex = state.tracks.indexOf(track);
    const nameEl = event.target.closest(".th-name");
    const volumeLabel = event.target.closest(".th-vol-val");
    const colorButton = event.target.closest(".th-color");
    const button = event.target.closest("button[data-act]");
    // 只有点在轨道头的空白区域 / 名称上才改变轨道选区；
    // 点 M / S / e（均衡）/ 折叠 / 颜色 / 音量等控件时保留当前片段与歌词选择，
    // 否则选中片段后再点轨道均衡，右侧检查器会被清空，看起来像“选择丢了”。
    const headerControl = Boolean(
      button
      || event.target.closest(".th-collapse")
      || event.target.closest("input")
      || volumeLabel
      || colorButton
    );
    if (!headerControl) {
      state.activeTrackIndex = trackIndex;
      // 单击选中 / Ctrl 加减选 / Shift 连续选择；选区变化后统一刷新高亮
      if (updateTrackSelection(track, trackIndex, event)) applyTrackSelectionChange();
    }

    if (nameEl) {
      renderTrackHeaders();
      renameTrack(track);
      return;
    }
    if (volumeLabel) {
      editTrackVolume(track, volumeLabel.querySelector(".vol-num") || volumeLabel);
      return;
    }
    if (colorButton) {
      // 这个菜单由左键单击打开；阻止冒泡，否则 document click 会立刻把它关掉
      event.stopPropagation();
      const rect = colorButton.getBoundingClientRect();
      showContextMenu(rect.left - 6, rect.bottom + 4, trackColorMenuItems(track));
      return;
    }

    if (!button) return;

    if (button.dataset.act === "collapse") {
      toggleTrackCollapsed(track.id);
      return;
    }
    if (button.dataset.act === "eq") {
      openTrackEq(track.id);
      return;
    }
    if (button.dataset.act === "mute") {
      track.muted = !track.muted;
    } else if (button.dataset.act === "solo") {
      track.solo = !track.solo;
    }
    player.applyMix(state);
    try {
      await api.patchTrack(track.id, { muted: track.muted, solo: track.solo });
      await syncProject({ preserveView: true });
    } catch (error) {
      setStatus(`轨道更新失败：${error.message}`, "error");
    }
  });
  $("trackHeaders").addEventListener("dblclick", (event) => {
    const nameEl = event.target.closest(".th-name");
    if (!nameEl) return;
    const lyricHead = nameEl.closest(".lyric-track");
    if (lyricHead) {
      renameLyricLane(Number(lyricHead.dataset.lyricLane) || 0);
      return;
    }
    const header = nameEl.closest(".track-header");
    if (!header) return;
    const track = state.tracks.find((item) => item.id === header.dataset.track);
    if (track) renameTrack(track);
  });
  $("trackHeaders").addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const lyricHead = event.target.closest(".lyric-track");
    if (lyricHead) {
      event.preventDefault();
      const laneIndex = Number(lyricHead.dataset.lyricLane) || 0;
      state.activeLyricLane = clamp(laneIndex, 0, Math.max(0, state.lyrics.lanes.length - 1));
      renderTrackHeaders();
      const laneCount = state.lyrics.lanes.length;
      showContextMenu(event.clientX, event.clientY, [
        { label: "编辑歌词…", action: openLyricsDialog },
        { label: "重命名歌词轨…", action: () => renameLyricLane(laneIndex) },
        { label: "歌词预览", action: () => setLyricsPreviewVisible(true) },
        laneIndex > 0
          ? { label: "上移歌词轨", action: () => moveLyricLane(laneIndex, -1) }
          : null,
        laneIndex < laneCount - 1
          ? { label: "下移歌词轨", action: () => moveLyricLane(laneIndex, 1) }
          : null,
        { separator: true },
        { label: "添加音频轨", action: addTrack },
        { label: "添加歌词轨", action: addLyricLane },
        { label: "管理轨道…", action: openTracksDialog },
        { separator: true },
        { label: "删除这条歌词轨", danger: true, action: () => deleteLyricLane(laneIndex) },
      ].filter(Boolean));
      return;
    }
    const header = event.target.closest(".track-header");
    if (!header) {
      event.preventDefault();
      showContextMenu(event.clientX, event.clientY, [
        { label: "添加音频轨", action: addTrack },
        { label: "添加歌词轨", action: addLyricLane },
        { separator: true },
        { label: "管理轨道…", action: openTracksDialog },
      ]);
      return;
    }
    event.preventDefault();
    const track = state.tracks.find((item) => item.id === header.dataset.track);
    if (!track) return;
    const index = state.tracks.indexOf(track);
    state.activeTrackIndex = index;
    // 右键未选中的轨道时改为只选中它；已在选区内则保留整组选区
    if (!hasTrackSelection() || !state.selectedTrackIds.has(track.id)) {
      updateTrackSelection(track, index, {});
      applyTrackSelectionChange();
    } else {
      renderTrackHeaders();
    }
    showContextMenu(event.clientX, event.clientY, trackContextItems(track, index));
  });
  $("trackHeaders").addEventListener("input", (event) => {
    if (event.target.dataset.act !== "volume") return;
    const header = event.target.closest(".track-header");
    const track = state.tracks.find((item) => item.id === header.dataset.track);
    if (!track) return;
    track.volume = Number(event.target.value);
    const volumeLabel = header.querySelector(".th-vol-val");
    setVolumeText(volumeLabel, Math.round(track.volume * 100));
    player.applyMix(state);
    updateMixerFader(track);
    clearTimeout(volumeTimer);
    volumeTimer = setTimeout(async () => {
      try {
        await api.patchTrack(track.id, { volume: track.volume });
      } catch (error) {
        setStatus(`音量更新失败：${error.message}`, "error");
      }
    }, 200);
  });
}

export function initTracksDialogBindings() {
  $("btnSplit").addEventListener("click", splitSelected);
  $("btnAddTrack").addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 4, [
      { label: "添加音频轨", action: addTrack },
      { label: "添加歌词轨", action: addLyricLane },
      { separator: true },
      { label: "管理轨道…", action: openTracksDialog },
    ]);
  });
  $("btnTracksClose").addEventListener("click", () => $("tracksDialog").classList.add("hidden"));
  $("btnTracksAddAudio").addEventListener("click", () => tracksManageAction("add-audio"));
  $("btnTracksAddLyrics").addEventListener("click", () => tracksManageAction("add-lyrics"));
  $("tracksManageList").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const lyricRow = event.target.closest("[data-manage-lyric]");
    if (lyricRow) {
      tracksManageAction(
        button.dataset.lyricManageAct,
        null,
        Number(lyricRow.dataset.manageLyric),
      );
      return;
    }
    const trackRow = event.target.closest("[data-manage-track]");
    if (trackRow) {
      tracksManageAction(button.dataset.manageAct, trackRow.dataset.manageTrack);
    }
  });
}
