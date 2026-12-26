// Musicx 工作区 · 歌词轨：选择、编辑、导入导出与保存
import { api } from "../api.js";
import { fillLyricDurations, lyricLineDuration, lyricLineEnd, newLyricLane, normalizeLyrics, setLyricLineDuration, setLyricLineEnd, sortLaneLines } from "../lyrics-model.js";
import { LYRIC_LANE_H, RULER_H, TRACK_H } from "../timeline.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { askConfirm, askText } from "./dialogs.js";
import { startInlineRename } from "./inline-edit.js";
import { updateLyricsPreview } from "./lyrics-preview.js";
import { openWordEditor } from "./lyrics-word-editor.js";
import { clamp, state, timeline } from "./runtime.js";
import { clearTrackSelection, setSelection } from "./selection.js";
import { draw } from "./timeline-view.js";
import { isTrackHidden, renderTrackHeaders, renderTracksManage } from "./tracks.js";
import { seek } from "./transport.js";

export let lyricSaveTimer = null;

export let lyricsImportMode = "replace";

// 按指定模式弹出歌词文件选择框（替换当前歌词 / 追加为新歌词轨）
export function pickLyricsFile(mode = "replace") {
  lyricsImportMode = mode;
  $("lyricsFileInput").click();
}
// ---------------------------------------------------------------------------
// 歌词轨
// ---------------------------------------------------------------------------

export function lyricKey(lane, index) {
  return `${lane}:${index}`;
}

// 歌词显示时间 = 行时间 + 全局偏移 + 轨偏移（秒）；拖动/定位/输入都走这一套换算
export function lyricLineOffset(lane) {
  return (
    Number(state.lyrics.offset_ms || 0) + Number((lane && lane.offset_ms) || 0)
  ) / 1000;
}

export function lyricSelected(lane, index) {
  return state.selectedLyrics.has(lyricKey(lane, index));
}

export function setLyricSelection(lane, index, additive = false) {
  clearTrackSelection();
  const key = lyricKey(lane, index);
  if (additive) {
    if (state.selectedLyrics.has(key)) state.selectedLyrics.delete(key);
    else state.selectedLyrics.add(key);
  } else {
    state.selectedLyrics = new Set([key]);
  }
  state.selectedLyric = state.selectedLyrics.size ? { lane, index } : null;
}

export function clearLyricSelection() {
  state.selectedLyrics = new Set();
  state.selectedLyric = null;
}

// 框选歌词块（按时间范围 + 歌词轨行范围）
export function lyricLinesInBox(box) {
  const hits = [];
  const lanes = state.lyrics.lanes;
  for (let laneIndex = 0; laneIndex < lanes.length; laneIndex += 1) {
    const top = RULER_H + laneIndex * LYRIC_LANE_H;
    const bottom = top + LYRIC_LANE_H;
    if (bottom < box.top || top > box.bottom) continue;
    const lane = lanes[laneIndex];
    lane.lines.forEach((line, index) => {
      if (line.time === null || line.time === undefined) return;
      const chip = timeline.lyricChip(lane, lane.lines, index, timeline.ctx);
      const x0 = chip.x;
      const x1 = chip.x + chip.width;
      if (x1 >= box.left && x0 <= box.right) hits.push({ lane: laneIndex, index });
    });
  }
  return hits;
}

// 一个选框同时命中音频片段和歌词块
export function selectClipsAndLyricsInBox(box, additive = false) {
  clearTrackSelection();
  const ids = [];
  state.tracks.forEach((track, index) => {
    if (isTrackHidden(track)) return;
    const trackTop = timeline.trackTopY(index) + 8;
    const trackBottom = trackTop + TRACK_H - 16;
    if (trackBottom < box.top || trackTop > box.bottom) return;
    track.clips.forEach((clip) => {
      const x0 = timeline.timeToX(clip.start);
      const x1 = timeline.timeToX(clip.start + clip.src_out - clip.src_in);
      if (x1 < box.left || x0 > box.right) return;
      ids.push(clip.id);
    });
  });

  const lyricHits = lyricLinesInBox(box);
  if (additive) {
    ids.forEach((id) => state.selectedIds.add(id));
    if (!state.selection && ids.length) state.selection = ids[0];
    lyricHits.forEach((hit) => state.selectedLyrics.add(lyricKey(hit.lane, hit.index)));
    if (!state.selectedLyric && lyricHits.length) {
      const last = lyricHits[lyricHits.length - 1];
      state.selectedLyric = { lane: last.lane, index: last.index };
    }
  } else {
    setSelection(ids, ids[0] || null);
    state.selectedLyrics = new Set(lyricHits.map((hit) => lyricKey(hit.lane, hit.index)));
    state.selectedLyric = lyricHits.length
      ? { lane: lyricHits[lyricHits.length - 1].lane, index: lyricHits[lyricHits.length - 1].index }
      : null;
  }
  if (lyricHits.length) {
    state.activeLyricLane = lyricHits[lyricHits.length - 1].lane;
  }
  return { clips: ids.length, lyrics: lyricHits.length };
}

export function selectedLyricItems() {  const items = [];
  for (const key of state.selectedLyrics) {
    const [lane, index] = key.split(":").map(Number);
    const laneObj = state.lyrics.lanes[lane];
    const line = laneObj && laneObj.lines[index];
    if (line) items.push({ lane, index, line });
  }
  return items;
}

// 拖拽/编辑后按对象重新定位选中索引
export function refreshLyricSelection(items, primaryLine = null) {
  const selected = new Set();
  let primary = null;
  for (const item of items) {
    for (let lane = 0; lane < state.lyrics.lanes.length; lane += 1) {
      const index = state.lyrics.lanes[lane].lines.indexOf(item.line);
      if (index >= 0) {
        selected.add(lyricKey(lane, index));
        if (primaryLine && item.line === primaryLine) primary = { lane, index };
        break;
      }
    }
  }
  state.selectedLyrics = selected;
  state.selectedLyric = primary;
  if (!state.selectedLyric && selected.size) {
    const [lane, index] = [...selected][0].split(":").map(Number);
    state.selectedLyric = { lane, index };
  }
}

// 当前编辑的歌词轨：索引越界时自动收敛；一条轨都没有时补一条，避免调用处拿到 undefined
export function activeLyricLane() {
  if (!state.lyrics || typeof state.lyrics !== "object") {
    state.lyrics = normalizeLyrics(null);
  }
  if (!Array.isArray(state.lyrics.lanes) || !state.lyrics.lanes.length) {
    state.lyrics.lanes = [newLyricLane()];
  }
  const lanes = state.lyrics.lanes;
  const index = clamp(Number(state.activeLyricLane) || 0, 0, lanes.length - 1);
  state.activeLyricLane = index;
  return lanes[index];
}

export function openLyricsDialog() {
  const lyrics = state.lyrics || {};
  $("lyricsTitle").value = lyrics.title || "";
  $("lyricsArtist").value = lyrics.artist || "";
  $("lyricsAlbum").value = lyrics.album || "";
  $("lyricsOffset").value = Number(lyrics.offset_ms || 0);
  $("lyricsFormat").value = lyrics.export_format || "lrc";
  $("lyricsDialog").classList.remove("hidden");
  renderLyricsLines();
}

export function renderLyricsLines() {
  const lane = activeLyricLane();
  const tabs = $("lyricsLanes");
  if (tabs) {
    tabs.innerHTML = state.lyrics.lanes.map((item, index) => `
      <button class="lyric-lane-tab ${index === state.activeLyricLane ? "active" : ""}" data-lyric-lane-tab="${index}">
        <span class="lyric-lane-name">${escapeHtml(item.name)}</span> · ${item.lines.length}
      </button>
    `).join("");
    tabs.querySelectorAll("[data-lyric-lane-tab]").forEach((button) => {
      button.addEventListener("click", () => {
        state.activeLyricLane = Number(button.dataset.lyricLaneTab) || 0;
        renderLyricsLines();
        renderTrackHeaders();
        draw();
      });
    });
  }

  const box = $("lyricsLines");
  const lines = lane.lines || [];
  if (!lines.length) {
    box.innerHTML = '<div class="empty">这条歌词轨还没有内容。导入歌词文件，或在播放头添加一句。</div>';
    return;
  }
  box.innerHTML = lines.map((line, index) => {
    const selected = lyricSelected(state.activeLyricLane, index);
    const start = Number(line.time) || 0;
    const end = lyricLineEnd(lane, lines, index);
    const duration = lyricLineDuration(lane, lines, index);
    const manual = Number(line.duration) > 0 || Number(line.end) > 0;
    const wordDetail = selected && Array.isArray(line.words) && line.words.length
      ? `<div class="lyric-words">${line.words.map((word) => {
        const wordStart = Number(word.time) || 0;
        const wordEnd = wordStart + (Number(word.duration) || 0);
        return `<span class="lyric-word-chip" title="${wordStart.toFixed(2)}s → ${wordEnd.toFixed(2)}s（点击逐字编辑）">${escapeHtml(String(word.text || "").trim() || "·")}</span>`;
      }).join("")}</div>`
      : "";
    return `
    <div class="lyric-row ${selected ? "active" : ""}">
      <button class="lyric-seek" data-lyric-seek="${index}" title="跳到这句">▶</button>
      <button class="lyric-set" data-lyric-set="${index}" title="把开始时间设为播放头">⏱</button>
      <input class="lyric-time" type="number" min="0" step="0.01" value="${start.toFixed(2)}" data-lyric-time="${index}" title="开始时间（秒）">
      <input class="lyric-dur ${manual ? "manual" : "auto"}" type="number" min="0.1" step="0.01" value="${duration.toFixed(2)}" data-lyric-dur="${index}" title="${manual ? "已量好的持续时长" : "自动推算：持续到下一句，最后一句兜底 4 秒"}">
      <input class="lyric-end" type="number" min="0" step="0.01" value="${end === null ? "" : end.toFixed(2)}" data-lyric-end="${index}" title="结束时间（秒）">
      <input class="lyric-text" type="text" maxlength="500" value="${escapeHtml(line.text)}" data-lyric-text="${index}">
      <button class="lyric-del" data-lyric-del="${index}" title="删除这句">×</button>
      <button class="lyric-words-btn" data-lyric-words="${index}" title="逐字编辑：修改每个字的文本与开始时间">逐字</button>
      ${wordDetail}
    </div>
  `;
  }).join("");

  box.querySelectorAll("[data-lyric-text]").forEach((input) => {
    input.addEventListener("input", () => {
      const target = activeLyricLane().lines[Number(input.dataset.lyricText)];
      if (target) target.text = input.value;
      draw();
      scheduleLyricSave();
    });
  });
  box.querySelectorAll("[data-lyric-words]").forEach((button) => {
    button.addEventListener("click", () => openWordEditor(state.activeLyricLane, Number(button.dataset.lyricWords)));
  });
  box.querySelectorAll(".lyric-words").forEach((row) => {
    row.addEventListener("click", () => {
      const selectedRow = row.closest(".lyric-row");
      const button = selectedRow && selectedRow.querySelector("[data-lyric-words]");
      if (button) openWordEditor(state.activeLyricLane, Number(button.dataset.lyricWords));
    });
  });
  box.querySelectorAll("[data-lyric-time]").forEach((input) => {
    input.addEventListener("input", () => {
      const laneNow = activeLyricLane();
      const target = laneNow.lines[Number(input.dataset.lyricTime)];
      if (!target) return;
      const value = Number(input.value);
      target.time = Number.isFinite(value) ? Math.max(0, value) : 0;
      // 时长是显式的：改开始时间时结束时间跟着走，避免句子被拉长/缩短
      if (Number(target.duration) > 0) {
        target.end = Math.round((target.time + Number(target.duration)) * 1000) / 1000;
      }
      draw();
      scheduleLyricSave();
    });
  });
  box.querySelectorAll("[data-lyric-dur]").forEach((input) => {
    input.addEventListener("input", () => {
      const laneNow = activeLyricLane();
      const index = Number(input.dataset.lyricDur);
      const line = laneNow.lines[index];
      if (!line) return;
      // 清空输入框 = 回到"持续到下一句"的自动模式，不能把空值当成 0 写成 0.1 秒
      if (input.value.trim() === "") {
        delete line.duration;
        delete line.end;
        input.classList.remove("manual");
        input.classList.add("auto");
        const endInput = box.querySelector(`[data-lyric-end="${index}"]`);
        const autoEnd = lyricLineEnd(laneNow, laneNow.lines, index);
        if (endInput) endInput.value = autoEnd === null ? "" : autoEnd.toFixed(2);
        draw();
        scheduleLyricSave();
        return;
      }
      const value = Number(input.value);
      if (!Number.isFinite(value) || value <= 0) return;
      setLyricLineDuration(laneNow, laneNow.lines, index, value);
      input.classList.remove("auto");
      input.classList.add("manual");
      const endInput = box.querySelector(`[data-lyric-end="${index}"]`);
      if (endInput) endInput.value = (Number(laneNow.lines[index].end) || 0).toFixed(2);
      draw();
      scheduleLyricSave();
    });
  });
  box.querySelectorAll("[data-lyric-end]").forEach((input) => {
    input.addEventListener("input", () => {
      const laneNow = activeLyricLane();
      const index = Number(input.dataset.lyricEnd);
      const line = laneNow.lines[index];
      if (!line) return;
      const durInput = box.querySelector(`[data-lyric-dur="${index}"]`);
      // 结束时间也可以清空，表示交给下一句决定
      if (input.value.trim() === "") {
        delete line.duration;
        delete line.end;
        input.classList.add("auto");
        if (durInput) {
          durInput.classList.remove("manual");
          durInput.classList.add("auto");
          durInput.value = lyricLineDuration(laneNow, laneNow.lines, index).toFixed(2);
        }
        draw();
        scheduleLyricSave();
        return;
      }
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      setLyricLineEnd(laneNow, laneNow.lines, index, value);
      input.classList.remove("auto");
      input.classList.add("manual");
      if (durInput) {
        durInput.classList.remove("auto");
        durInput.classList.add("manual");
        durInput.value = (Number(laneNow.lines[index].duration) || 0).toFixed(2);
      }
      draw();
      scheduleLyricSave();
    });
  });
  box.querySelectorAll("[data-lyric-seek]").forEach((button) => {
    button.addEventListener("click", () => {
      const target = activeLyricLane().lines[Number(button.dataset.lyricSeek)];
      if (!target) return;
      seek(Math.max(0, Number(target.time || 0) + lyricLineOffset(activeLyricLane())));
    });
  });
  box.querySelectorAll("[data-lyric-set]").forEach((button) => {
    button.addEventListener("click", () => {
      setLyricTimeToPlayhead(Number(button.dataset.lyricSet));
    });
  });
  box.querySelectorAll("[data-lyric-del]").forEach((button) => {
    button.addEventListener("click", () => {
      activeLyricLane().lines.splice(Number(button.dataset.lyricDel), 1);
      renderLyricsLines();
      draw();
      persistLyrics();
    });
  });
}

export function lyricsPayload() {
  return {
    title: state.lyrics.title || "",
    artist: state.lyrics.artist || "",
    album: state.lyrics.album || "",
    offset_ms: Number(state.lyrics.offset_ms || 0),
    export_format: state.lyrics.export_format || "lrc",
    lanes: state.lyrics.lanes || [],
  };
}

export async function persistLyrics(showStatus = false) {
  try {
    const active = state.activeLyricLane;
    state.lyrics = normalizeLyrics(await api.saveLyrics(lyricsPayload()));
    state.activeLyricLane = clamp(active, 0, state.lyrics.lanes.length - 1);
    updateLyricsPreview();
    draw();
    if (showStatus) setStatus("歌词已保存", "ok");
  } catch (error) {
    setStatus(`歌词保存失败：${error.message}`, "error");
  }
}

export function scheduleLyricSave() {
  clearTimeout(lyricSaveTimer);
  lyricSaveTimer = setTimeout(() => persistLyrics(), 500);
}

export async function saveLyricsDialog() {
  state.lyrics.title = $("lyricsTitle").value.trim();
  state.lyrics.artist = $("lyricsArtist").value.trim();
  state.lyrics.album = $("lyricsAlbum").value.trim();
  state.lyrics.offset_ms = Number($("lyricsOffset").value) || 0;
  state.lyrics.export_format = $("lyricsFormat").value;
  await persistLyrics(false);
  renderLyricsLines();
  renderTrackHeaders();
  setStatus("歌词已保存", "ok");
}

export async function importLyricsFile(file, mode = "replace") {
  if (!file) return;
  try {
    const data = await api.importLyrics(file);
    const imported = normalizeLyrics(data);
    if (mode === "lane") {
      const lane = activeLyricLane();
      if (!lane.lines.length) {
        // 当前轨为空时直接填充，避免多出空轨
        state.lyrics.lanes[state.activeLyricLane] = {
          ...imported.lanes[0],
          id: lane.id,
          name: lane.name,
          kind: lane.kind,
        };
      } else {
        const startIndex = state.lyrics.lanes.length;
        imported.lanes.forEach((item) => {
          state.lyrics.lanes.push({ ...item, id: Math.random().toString(16).slice(2, 10) });
        });
        state.activeLyricLane = startIndex;
      }
    } else {
      state.lyrics = imported;
      state.activeLyricLane = 0;
    }
    clearLyricSelection();
    await persistLyrics();
    timeline.layout();
    renderTrackHeaders();
    if (!$("lyricsDialog").classList.contains("hidden")) {
      openLyricsDialog();
    }
    draw();
    const laneCount = imported.lanes.length;
    setStatus(
      `已导入歌词：${data.imported_lines || 0} 句，${laneCount} 条歌词轨（转换为 ${String(data.export_format || "lrc").toUpperCase()} 优先）`,
      "ok",
    );
  } catch (error) {
    setStatus(`导入歌词失败：${error.message}`, "error");
  }
}

export async function downloadLyricsFile() {
  state.lyrics.export_format = $("lyricsFormat").value;
  try {
    const result = await api.exportLyrics(state.lyrics.export_format);
    const blob = new Blob([result.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = result.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    await persistLyrics();
    setStatus(`已导出歌词：${result.filename}`, "ok");
  } catch (error) {
    setStatus(`导出歌词失败：${error.message}`, "error");
  }
}

// 歌词文本直接进入歌词面板里的输入框编辑，不再弹出浏览器 prompt
export function focusLyricLineInput(index) {
  const input = document.querySelector(`[data-lyric-text="${index}"]`);
  if (!input) return;
  input.focus();
  input.select();
  input.scrollIntoView({ block: "nearest" });
}

export function addLyricAt(time) {
  const lane = activeLyricLane();
  const item = {
    time: Math.max(0, Math.round((time - lyricLineOffset(lane)) * 1000) / 1000),
    text: "新歌词",
  };
  lane.lines.push(item);
  sortLaneLines(lane);
  const index = lane.lines.indexOf(item);
  state.activeLyricLane = state.lyrics.lanes.indexOf(lane);
  setLyricSelection(state.activeLyricLane, index, false);
  renderTrackHeaders();
  openLyricsDialog();
  focusLyricLineInput(index);
  draw();
  persistLyrics();
}

export function editLyricLine(laneIndex, index) {
  const lane = state.lyrics.lanes[laneIndex];
  const line = lane && lane.lines[index];
  if (!line) return;
  state.activeLyricLane = laneIndex;
  setLyricSelection(laneIndex, index, false);
  renderTrackHeaders();
  openLyricsDialog();
  focusLyricLineInput(index);
  draw();
}

// 用播放头位置精确校准当前歌词轨这一句的起始时间
export function setLyricTimeToPlayhead(index) {
  const lane = activeLyricLane();
  const line = lane.lines[index];
  if (!line) return;
  line.time = Math.max(
    0,
    Math.round((state.playhead - lyricLineOffset(lane)) * 1000) / 1000,
  );
  sortLaneLines(lane);
  state.selectedLyric = { lane: state.activeLyricLane, index: lane.lines.indexOf(line) };
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  draw();
  persistLyrics();
  setStatus(`已将「${lane.name}」这句设为 ${line.time.toFixed(3)}s`, "ok");
}

export function deleteLyricLine(laneIndex, index) {
  const lane = state.lyrics.lanes[laneIndex];
  if (!lane) return;
  lane.lines.splice(index, 1);
  clearLyricSelection();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  draw();
  persistLyrics();
}

export function moveSelectedLyricsToLane(targetLane) {
  const target = state.lyrics.lanes[targetLane];
  const items = selectedLyricItems();
  if (!target || !items.length) return;
  for (const item of items) {
    const source = state.lyrics.lanes[item.lane];
    if (!source) continue;
    const index = source.lines.indexOf(item.line);
    if (index >= 0) source.lines.splice(index, 1);
    target.lines.push(item.line);
  }
  sortLaneLines(target);
  refreshLyricSelection(items, items[0].line);
  state.activeLyricLane = targetLane;
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  renderTrackHeaders();
  draw();
  persistLyrics();
  setStatus(`已把 ${items.length} 句歌词移到「${target.name}」`, "ok");
}

export function deleteSelectedLyrics() {
  const items = selectedLyricItems();
  if (!items.length) return;
  const grouped = new Map();
  for (const item of items) {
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
  draw();
  persistLyrics();
  setStatus(`已删除 ${items.length} 句歌词`, "ok");
}

export function setSelectedLyricsToPlayhead() {
  const items = selectedLyricItems();
  if (!items.length) return;
  for (const item of items) {
    const lane = state.lyrics.lanes[item.lane];
    if (!lane) continue;
    item.line.time = Math.max(
      0,
      Math.round((state.playhead - lyricLineOffset(lane)) * 1000) / 1000,
    );
    sortLaneLines(lane);
  }
  refreshLyricSelection(items, items[0].line);
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  draw();
  persistLyrics();
  setStatus(`已把 ${items.length} 句歌词设为 ${state.playhead.toFixed(3)}s`, "ok");
}

export function addLyricLane(name = null) {
  const lanes = state.lyrics.lanes;
  let laneName = String(name || "").trim();
  if (!laneName) {
    // 与音频轨一样直接新建，之后再双击重命名
    laneName = `歌词轨 ${lanes.length + 1}`;
  }
  const kind = laneName.includes("翻译") ? "translation"
    : laneName.includes("音译") || laneName.includes("罗马") ? "transliteration"
      : "custom";
  lanes.push(newLyricLane(laneName, kind));
  state.activeLyricLane = lanes.length - 1;
  clearLyricSelection();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  renderTrackHeaders();
  timeline.layout();
  draw();
  persistLyrics();
  setStatus(`已添加歌词轨「${laneName}」`, "ok");
}

export async function deleteLyricLane(index) {
  if (state.lyrics.lanes.length <= 1) {
    setStatus("至少保留一条歌词轨", "warn");
    return;
  }
  const lane = state.lyrics.lanes[index];
  if (!lane) return;
  const ok = await askConfirm(
    "删除歌词轨",
    `删除歌词轨「${lane.name}」及其 ${lane.lines.length} 句歌词？`,
    { confirmText: "删除", danger: true },
  );
  if (!ok) return;
  state.lyrics.lanes.splice(index, 1);
  state.activeLyricLane = clamp(state.activeLyricLane, 0, state.lyrics.lanes.length - 1);
  clearLyricSelection();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  renderTrackHeaders();
  timeline.layout();
  draw();
  persistLyrics();
  setStatus(`已删除歌词轨「${lane.name}」`, "ok");
}

export async function moveLyricLane(index, direction) {
  const lanes = state.lyrics.lanes;
  const target = index + direction;
  if (index < 0 || target < 0 || target >= lanes.length) return;
  [lanes[index], lanes[target]] = [lanes[target], lanes[index]];
  state.activeLyricLane = target;
  clearLyricSelection();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  renderTrackHeaders();
  draw();
  await persistLyrics();
  if (!$("tracksDialog").classList.contains("hidden")) renderTracksManage();
}

export async function renameLyricLane(index) {
  const lane = state.lyrics.lanes[index];
  if (!lane) return;
  const commit = (value) => {
    lane.name = String(value || "").trim() || lane.name;
    renderTrackHeaders();
    renderLyricsLines();
    persistLyrics();
  };
  const element = document.querySelector(
    `.lyric-track[data-lyric-lane="${index}"] .th-name`,
  );
  if (element) {
    startInlineRename(element, lane.name, commit);
    return;
  }
  const name = await askText("重命名歌词轨", lane.name, { label: "歌词轨名称" });
  if (name === null) return;
  commit(name);
}

export function initLyricsBindings() {
  $("btnLyrics").addEventListener("click", openLyricsDialog);
  $("btnLyricsClose").addEventListener("click", () => $("lyricsDialog").classList.add("hidden"));
  $("btnLyricsSave").addEventListener("click", saveLyricsDialog);
  $("btnLyricsImport").addEventListener("click", () => {
    lyricsImportMode = "replace";
    $("lyricsFileInput").click();
  });
  $("btnLyricsImportLane").addEventListener("click", () => {
    lyricsImportMode = "lane";
    $("lyricsFileInput").click();
  });
  $("lyricsFileInput").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    const mode = lyricsImportMode;
    lyricsImportMode = "replace";
    await importLyricsFile(file, mode);
  });
  $("btnLyricsAdd").addEventListener("click", () => addLyricAt(state.playhead));
  $("btnLyricsAddLane").addEventListener("click", () => addLyricLane());
  $("btnLyricsFillDurations").addEventListener("click", () => {
    const lane = activeLyricLane();
    if (!lane.lines.length) {
      setStatus("这条歌词轨还没有内容", "warn");
      return;
    }
    const filled = fillLyricDurations(lane, false);
    renderLyricsLines();
    draw();
    persistLyrics();
    setStatus(filled ? `已补齐 ${filled} 句歌词的时长` : "所有句子都已经有显式时长了", filled ? "ok" : "");
  });
  $("btnLyricsDownload").addEventListener("click", downloadLyricsFile);
  $("lyricsFormat").addEventListener("change", () => {
    state.lyrics.export_format = $("lyricsFormat").value;
    persistLyrics();
  });
  $("lyricsOffset").addEventListener("input", () => {
    state.lyrics.offset_ms = Number($("lyricsOffset").value) || 0;
    draw();
  });
}
