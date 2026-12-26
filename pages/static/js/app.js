import { api, setApiProjectId } from "./api.js";
import { createAppearanceController } from "./appearance.js";
import {
  createAppState,
  FOLLOW_MODE_LABELS,
  FOLLOW_MODES,
  RULER_UNIT_LABELS,
  RULER_UNITS,
  TRACK_COLORS,
} from "./app-state.js";
import { renderAssetPanel } from "./asset-panel.js";
import { AUDIO_SPEC, applyAudioSpec } from "./audio-spec.js";
import {
  buildWordsFromText,
  deleteLyricWord,
  fillLyricDurations,
  LYRIC_LANE_KIND_NAMES,
  LYRIC_MIN_DURATION,
  lyricLineDuration,
  lyricLineEnd,
  lyricWordState,
  mergeLyricWords,
  moveLyricWord,
  moveLyricWordBoundary,
  newLyricLane,
  normalizeLyrics,
  normalizeLyricWords,
  setLyricLineDuration,
  setLyricLineEnd,
  shiftLyricWords,
  sortLaneLines,
  splitLyricWord,
  stampLyricWordAt,
  syncLineWords,
  updateLyricWord,
} from "./lyrics-model.js";
import { createMixerController, loadMasterVolume } from "./mixer-panel.js";
import { Player, clampRate } from "./player.js";
import { ProjectContext } from "./project-context.js";
import { RackSession, rackSignature } from "./rack-session.js";
import {
  mergeCatalogIntoEngine,
  downloadedSeparationModels,
  modelCategory,
  modelsForSeparationCategory,
  normalizeEngine,
  pymssNeedsDownload,
  separationClipChoices,
  separationModelGroups,
  separationOutputCount,
  separationModelSpec,
  separationModelTitle,
  vocalModelsFromEngines,
} from "./separation-model.js";
import { TaskRunner } from "./task-runner.js";
import { Timeline, RULER_H, TRACK_H, LYRIC_LANE_H, MAX_TIMELINE_WIDTH, locatorTimesOf } from "./timeline.js";
import { createTimelineMath, MIN_CLIP } from "./timeline-math.js";
import {
  accentColor,
  accentRgba,
  loadTrackTheme,
  readableAccentText,
  saveTrackTheme,
  themeTrackPalette,
} from "./theme.js";
import { createTrackEqController } from "./track-eq.js";
import * as trackModel from "./track-model.js";
import { renderTrackHeadersContent } from "./track-panel.js";

const $ = (id) => document.getElementById(id);

// 语言模块：动态拼接的文案（带数字 / 文件名等）无法靠 DOM 自动翻译，统一走这里
const tr = (text, vars) => (window.MusicxI18n ? window.MusicxI18n.t(text, vars) : text);

// ---------------------------------------------------------------------------
// 应用内输入 / 确认弹窗（替代浏览器原生 prompt / confirm）
// ---------------------------------------------------------------------------

let promptDialogState = null;

function openPromptDialog(options = {}) {
  const hasInput = options.input !== false;
  return new Promise((resolve) => {
    promptDialogState = { resolve, hasInput };
    $("promptTitle").textContent = options.title || "输入";
    $("promptLabel").textContent = options.label || "名称";
    $("promptInputField").classList.toggle("hidden", !hasInput);
    $("promptInput").value = options.value == null ? "" : String(options.value);
    const message = String(options.message || "");
    $("promptMessage").textContent = message;
    $("promptMessage").classList.toggle("hidden", !message);
    const ok = $("btnPromptOk");
    ok.textContent = options.confirmText || "确定";
    ok.classList.toggle("danger", Boolean(options.danger));
    $("promptDialog").classList.remove("hidden");
    requestAnimationFrame(() => {
      if (hasInput) {
        const input = $("promptInput");
        input.focus();
        input.select();
      } else {
        ok.focus();
      }
    });
  });
}

function resolvePromptDialog(value) {
  if (!promptDialogState) return;
  const { resolve } = promptDialogState;
  promptDialogState = null;
  $("promptDialog").classList.add("hidden");
  resolve(value);
}

function askText(title, value = "", options = {}) {
  return openPromptDialog({ ...options, title, value, input: true })
    .then((result) => (result === null ? null : String(result).trim()));
}

function askConfirm(title, message, options = {}) {
  return openPromptDialog({ ...options, title, message, input: false })
    .then((result) => result !== null);
}

$("btnPromptOk").addEventListener("click", () => {
  resolvePromptDialog(
    promptDialogState && promptDialogState.hasInput ? $("promptInput").value : true,
  );
});
$("btnPromptCancel").addEventListener("click", () => resolvePromptDialog(null));
$("btnPromptClose").addEventListener("click", () => resolvePromptDialog(null));
$("promptDialog").addEventListener("click", (event) => {
  if (event.target.id === "promptDialog") resolvePromptDialog(null);
});
$("promptInput").addEventListener("keydown", (event) => {
  event.stopPropagation();
  if (event.key === "Enter") {
    event.preventDefault();
    $("btnPromptOk").click();
  } else if (event.key === "Escape") {
    event.preventDefault();
    resolvePromptDialog(null);
  }
});
$("promptDialog").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    resolvePromptDialog(null);
  }
});
const state = createAppState();
const projectContext = new ProjectContext({
  apiClient: api,
  state,
  setProjectId: setApiProjectId,
  applyProject,
});
const taskRunner = new TaskRunner(api);

const player = new Player();

// 第一次点击界面时顺便解锁音频上下文：预加载已创建但处于 suspended，
// 用户真正点播放时就不用再等音频设备启动。
window.addEventListener("pointerdown", () => {
  if (player.ctx && player.ctx.state === "suspended") {
    player.ctx.resume().catch(() => {});
  }
}, { passive: true });

const viewportEl = $("timelineScroll");
const canvas = $("timelineCanvas");

const timeline = new Timeline({
  viewport: viewportEl,
  wave: $("waveCanvas"),
  ruler: $("rulerCanvas"),
  overlay: canvas,
  hbar: $("tlHBar"),
  hthumb: $("tlHThumb"),
  vbar: $("tlVBar"),
  vthumb: $("tlVThumb"),
}, state);

// 旧代码里的 scrollEl 语义保留：scrollLeft 表示“视口左边缘距时间 0 的像素数”，
// 写它等价于改 viewOrigin；不再有原生滚动容器参与。
const scrollEl = {
  get clientWidth() {
    return viewportEl.clientWidth;
  },
  get clientHeight() {
    return viewportEl.clientHeight;
  },
  get scrollLeft() {
    return timeline.scrollLeft;
  },
  set scrollLeft(value) {
    timeline.scrollLeft = value;
  },
  get scrollTop() {
    return timeline.scrollTop;
  },
  set scrollTop(value) {
    timeline.scrollTop = value;
  },
  addEventListener() {},
  removeEventListener() {},
};

const {
  clamp,
  maxZoom,
  viewCenterTime,
  projectSpan,
  ensureTimeVisible,
  formatDuration,
  formatBytes,
  formatTimecode,
  projectEnd,
  snapTime,
  updateViewDuration,
  sampleRate,
  beatsPerBar,
  secondsPerBeat,
  positionParts,
  formatBars,
  parseBars,
  parseGoto,
  formatGotoValue,
  replacePositionSegment,
} = createTimelineMath({ state, timeline, viewport: scrollEl });

let drag = null;
// 拖拽贴到视口边缘时的自动滚动方向，{x:0,y:0} 表示不滚
let activeDragEdge = { x: 0, y: 0 };
let edgeScrollFrame = 0;
let sampleDrag = null;
let lyricDrag = null;
let lyricDurationDrag = null;
let lyricWordDrag = null;
let lyricMarquee = null;
let lyricSaveTimer = null;
let lyricsImportMode = "replace";
let pan = null;
let marqueeDrag = null;
let spectralDrag = null;
let scrub = null;
let loopDrag = null;
let auditionDrag = null;
let auditionSeq = 0;
let tickGeneration = 0;
let contextTarget = null;
let operations = null;
let processPreviewTimer = null;
let enginesStatus = null;
let enginesPromise = null;
let separationTask = null;
// 分离任务栏里也可能在跑"模型下载"阶段，按钮/状态文案要区分开
let separationTaskKind = "separate";
let separationTaskClipId = null;
let separationTimer = null;
let vocalSplitTask = null;
let vocalSplitTimer = null;
let vocalSplitModelId = "UVR_MDXNET_KARA_2.onnx";
let separationShowPicker = false;
let separationModelScroll = 0;
let separationModelSearch = "";
const fullCatalogState = {
  uvr: { loaded: false, loading: false, error: "" },
  pymss: { loaded: false, loading: false, error: "" },
};

function savedSetupEngine() {
  try {
    return normalizeEngine(localStorage.getItem("musicx.setup.engine"));
  } catch (err) {
    return "demucs";
  }
}
const separationOptions = {
  engine: savedSetupEngine(),
  categoryEngines: {},
  categoryEngineChosen: {},
  model: null,
  modelByEngine: { demucs: null, uvr: null, pymss: null },
  device: "cuda",
  place: true,
  mode: "remix",
};
let renderRefreshTimer = null;

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// 在元素原位编辑：直接让元素 contenteditable，文字位置和布局完全不变
function startInlineRename(element, initial, onCommit) {
  if (!element || element.getAttribute("contenteditable") === "true") return;
  element.setAttribute("contenteditable", "true");
  element.setAttribute("spellcheck", "false");
  element.classList.add("inline-editing");
  element.focus({ preventScroll: true });
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  if (selection) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
  let finished = false;
  const cleanup = () => {
    element.removeAttribute("contenteditable");
    element.removeAttribute("spellcheck");
    element.classList.remove("inline-editing");
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("blur", onBlur);
    element.removeEventListener("paste", onPaste);
  };
  const finish = (save) => {
    if (finished) return;
    finished = true;
    const value = element.textContent.trim();
    cleanup();
    element.textContent = save && value ? value : initial;
    if (save && value && value !== initial) onCommit(value);
  };
  const onKeyDown = (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  };
  const onBlur = () => finish(true);
  const onPaste = (event) => {
    event.preventDefault();
    const raw = (event.clipboardData || window.clipboardData).getData("text") || "";
    const text = raw.replace(/\s+/g, " ");
    try {
      document.execCommand("insertText", false, text);
    } catch (error) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const node = sel.getRangeAt(0);
        node.deleteContents();
        node.insertNode(document.createTextNode(text));
      }
    }
  };
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("blur", onBlur);
  element.addEventListener("paste", onPaste);
}


// 只更新数值部分，百分号保持在输入框外
function setVolumeText(element, percent) {
  if (!element) return;
  const num = element.querySelector(".vol-num");
  if (num) {
    if (!num.querySelector("input")) num.textContent = String(percent);
    return;
  }
  element.textContent = `${percent}%`;
}

// 单击数值进入输入：回车/失焦提交，Esc 取消
function startInlineNumber(element, initial, onCommit) {
  startInlineRename(element, initial, (raw) => {
    const num = Number(String(raw).replace(/[^\d.-]/g, ""));
    if (!Number.isFinite(num)) {
      element.textContent = initial;
      return;
    }
    onCommit(num);
  });
}

function findClip(clipId) {
  if (!clipId) return null;
  for (const track of state.tracks) {
    const clip = track.clips.find((item) => item.id === clipId);
    if (clip) return clip;
  }
  return null;
}

function findTrackOfClip(clipId) {
  return state.tracks.find((track) => track.clips.some((clip) => clip.id === clipId)) || null;
}

function isSelected(clipId) {
  return state.selectedIds.has(clipId);
}

function setSelection(ids, primary = null) {
  const valid = ids.filter((id) => findClip(id));
  state.selectedIds = new Set(valid);
  state.selection = primary && state.selectedIds.has(primary)
    ? primary
    : (valid[0] || null);
  if (valid.length) clearTrackSelection();
}

function clearSelection() {
  state.selectedIds = new Set();
  state.selection = null;
}

// ---------------------------------------------------------------------------
// 轨道选择（对标 Cubase）：单击选中 / Ctrl 加减选 / Shift 连续选择
// 与片段选择互斥：选中轨道就清掉片段与歌词选择，Delete 才不会误删别的对象。
// ---------------------------------------------------------------------------

function selectedTrackList() {
  const ids = state.selectedTrackIds instanceof Set ? state.selectedTrackIds : new Set();
  return state.tracks.filter((track) => ids.has(track.id));
}

function hasTrackSelection() {
  return state.selectedTrackIds instanceof Set && state.selectedTrackIds.size > 0;
}

function clearTrackSelection() {
  if (!hasTrackSelection()) return false;
  state.selectedTrackIds = new Set();
  state.trackSelectAnchor = null;
  renderTrackHeaders();
  timeline.requestDraw("wave");
  return true;
}

// 轨道选区的统一入口：event 里带 ctrlKey/metaKey/shiftKey
function updateTrackSelection(track, index, event = {}) {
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
function applyTrackSelectionChange() {
  clearSelection();
  clearLyricSelection();
  renderInspector();
  renderTrackHeaders();
  timeline.requestDraw("wave");
}

async function deleteSelectedTracks() {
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
function deleteWithShortcut(forceTracks = false) {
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

function selectClip(clipId, additive = false) {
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

function selectAllClips() {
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
function selectAllItems() {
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

function selectedClips() {
  const clips = [];
  state.tracks.forEach((track) => {
    if (isTrackHidden(track)) return;
    track.clips.forEach((clip) => {
      if (state.selectedIds.has(clip.id)) clips.push(clip);
    });
  });
  return clips;
}

// ---------------------------------------------------------------------------
// 右键菜单 / 项目 / 素材
// ---------------------------------------------------------------------------

function hideContextMenu() {
  const menu = $("contextMenu");
  if (menu) menu.classList.add("hidden");
}

function showContextMenu(x, y, items) {
  const menu = $("contextMenu");
  if (!menu) return;
  menu.innerHTML = items.map((item, index) => (
    item.separator
      ? '<div class="sep"></div>'
      : `<button data-index="${index}" class="${item.danger ? "danger" : ""}">${
        item.dot ? `<span class="ctx-dot" style="background:${item.dot}"></span>` : ""
      }${escapeHtml(item.label)}</button>`
  )).join("");
  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
  menu.querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      const item = items[Number(button.dataset.index)];
      hideContextMenu();
      if (item && item.action) item.action();
    });
  });
}

function separationBusy() {
  return separationTask
    && (separationTask.status === "queued" || separationTask.status === "running");
}

async function switchProject(projectId) {
  if (separationBusy()) {
    setStatus("分离任务进行中，完成后才能切换项目", "warn");
    await syncProject({ preserveView: true });
    return;
  }
  try {
    player.stop();
    state.playhead = 0;
    clearSelection();
    const data = await projectContext.activate(projectId);
    if (!data) return;
    setStatus("已切换项目");
  } catch (error) {
    setStatus(`切换项目失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
}

async function newProject() {
  if (separationBusy()) {
    setStatus("分离任务进行中，完成后才能新建项目", "warn");
    return;
  }
  const input = await askText("新建项目", "新项目", { label: "项目名称" });
  if (input === null) return;
  try {
    player.stop();
    state.playhead = 0;
    clearSelection();
    const data = await projectContext.create(input.trim() || "新项目");
    if (!data) return;
    setStatus("已新建项目");
  } catch (error) {
    setStatus(`新建项目失败：${error.message}`, "error");
  }
}

async function renameCurrentProject() {
  const current = state.projects.find((item) => item.id === state.activeProjectId);
  const input = await askText("重命名项目", current ? current.name : "", { label: "项目名称" });
  if (input === null || !input.trim()) return;
  try {
    await api.renameProject(state.activeProjectId, input.trim());
    await syncProject({ preserveView: true });
    setStatus("项目已重命名");
  } catch (error) {
    setStatus(`重命名失败：${error.message}`, "error");
  }
}

async function deleteCurrentProject() {
  if (separationBusy()) {
    setStatus("分离任务进行中，完成后才能删除项目", "warn");
    return;
  }
  const current = state.projects.find((item) => item.id === state.activeProjectId);
  const ok = await askConfirm(
    "删除项目",
    `删除项目「${current ? current.name : ""}」？其中的音频和素材会一起删除。`,
    { confirmText: "删除项目", danger: true },
  );
  if (!ok) return;
  try {
    player.stop();
    state.playhead = 0;
    clearSelection();
    const data = await projectContext.delete(state.activeProjectId);
    if (!data) return;
    setStatus("项目已删除");
  } catch (error) {
    setStatus(`删除项目失败：${error.message}`, "error");
  }
}

async function cleanupTracks() {
  if (separationBusy()) {
    setStatus("分离任务进行中，完成后再清理轨道", "warn");
    return;
  }
  try {
    const result = await api.cleanupTracks(state.activeProjectId);
    await syncProject({ preserveView: true });
    setStatus(result.deleted ? `已清理 ${result.deleted} 条空轨道` : "没有需要清理的空轨道");
  } catch (error) {
    setStatus(`清理失败：${error.message}`, "error");
  }
}

async function openStorageCleanup() {
  setStatus("正在统计存储占用和可清理文件…");
  try {
    const report = await api.getStorage(6);
    const total = report.total || { count: 0, bytes: 0 };
    const usage = report.usage || {};
    const diskText = [
      `素材 ${formatBytes(usage.assets?.bytes || 0)}`,
      `波形 ${formatBytes(usage.peaks?.bytes || 0)}（PCM ${formatBytes(usage.pcm?.bytes || 0)}）`,
      `频谱 ${formatBytes(usage.spectra?.bytes || 0)}`,
      `分轨产物 ${formatBytes(usage.derived?.bytes || 0)}`,
    ].join("；");
    if (!total.count) {
      setStatus(`没有满足清理条件的文件。当前占用：${diskText}`, "ok");
      return;
    }
    const names = {
      assets: "孤儿素材",
      peaks: "孤儿波形缓存",
      pcm: "过期 PCM 采样缓存",
      spectra: "孤儿频谱缓存",
      derived: "未登记分轨产物",
    };
    const detail = Object.entries(report.categories || {})
      .filter(([, value]) => value.count)
      .map(([key, value]) => `${names[key] || key} ${value.count} 个 / ${formatBytes(value.bytes)}`)
      .join("，");
    const ok = await askConfirm(
      "存储占用与清理",
      `当前占用：${diskText}\n\n`
      + `可清理 ${total.count} 个文件（${formatBytes(total.bytes)}）：${detail}\n\n`
      + "只清理未登记的残留文件和超过 6 小时的 PCM 采样缓存。PCM 是可丢弃缓存；清理后采样级查看会从原素材按需解码，可能稍慢。"
      + "不会删除素材库已登记的分轨、项目引用素材或导出成品。继续？",
      { confirmText: "开始清理" },
    );
    if (!ok) {
      setStatus("已取消清理");
      return;
    }
    const result = await api.cleanupStorage(["assets", "peaks", "pcm", "spectra", "derived"], 6);
    const message = `已清理 ${result.removed} 个文件，释放 ${formatBytes(result.bytes)}`
      + (result.failed?.length ? `；${result.failed.length} 个文件未能清理：${result.failed[0]}` : "");
    setStatus(message, result.failed?.length ? "warn" : "ok");
    await syncProject({ preserveView: true });
  } catch (error) {
    setStatus(`存储清理失败：${error.message}`, "error");
  }
}

function openProjectDialog() {
  const project = state.project || {};
  $("propName").value = project.name || "";
  $("propBpm").value = String(project.bpm || 120);
  $("propTimeSig").value = project.time_sig || "4/4";
  $("propSampleRate").value = String(project.sample_rate || 48000);
  $("propBitDepth").value = String(project.bit_depth || 16);
  $("propChannels").value = String(project.channels || 2);
  $("propDuration").textContent = formatTimecode(projectEnd());
  $("propMeta").textContent = `${state.tracks.length} 条轨道 · ${state.assets.length} 个文件 · ${state.projects.length} 个项目`;
  $("projectDialog").classList.remove("hidden");
}

function closeProjectDialog() {
  $("projectDialog").classList.add("hidden");
}

async function saveProjectDialog() {
  const name = $("propName").value.trim();
  if (!name) {
    setStatus("项目名不能为空", "warn");
    return;
  }
  const bpmValue = clamp(Number($("propBpm").value) || 120, 20, 300);
  const patch = {
    name,
    bpm: Math.round(bpmValue * 100) / 100,
    time_sig: $("propTimeSig").value,
    sample_rate: Number($("propSampleRate").value),
    bit_depth: Number($("propBitDepth").value),
    channels: Number($("propChannels").value),
  };
  try {
    await api.updateProject(state.activeProjectId, patch);
    closeProjectDialog();
    await syncProject({ preserveView: true });
    setStatus("项目属性已保存");
  } catch (error) {
    setStatus(`保存失败：${error.message}`, "error");
  }
}

async function deleteAsset(assetId) {
  try {
    await api.deleteAsset(assetId);
    await syncProject({ preserveView: true });
    // 文件不立刻物理删除，撤销才能把它连素材带文件一起还原；
    // 没有引用的文件由「存储清理」按孤儿回收，真正释放磁盘。
    setStatus("素材已移除（可撤销，文件在存储清理中回收）");
  } catch (error) {
    setStatus(`删除素材失败：${error.message}`, "error");
  }
}

function addAssetToCurrentTrack(assetId) {
  const track = state.tracks[state.activeTrackIndex] || state.tracks[0];
  if (!track) return;
  addClip(assetId, track.id, state.playhead);
}

function waitForTask(taskId, onUpdate = null, interval = 700) {
  return taskRunner.wait(taskId, onUpdate, interval);
}

function setStatus(message, kind = "") {
  const bar = document.querySelector(".statusbar");
  bar.classList.remove("error", "warn", "ok");
  if (kind) bar.classList.add(kind);
  $("statusText").textContent = message;
}

function pointOf(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

// 时间线点击 seek 的统一入口：歌词轨只用于选句/拖动/框选，不移动播放头；
// 波形/时间尺/标记等位置照常 seek。canSeekAtY 内部用 timeline.lyricLaneAt(y) 判断。
function seekFromTimeline(time, y) {
  if (!timeline.canSeekAtY(y)) return false;
  seek(Math.max(0, time));
  return true;
}

function updateGotoPreview() {
  const preview = $("gotoPreview");
  if (!preview) return;
  const unit = $("gotoUnit").value;
  const raw = $("gotoValue").value;
  if (!String(raw || "").trim()) {
    preview.textContent = "提示：小节.拍 17.3 / 时间 01:23.456 / 采样 3674880";
    return;
  }
  const time = parseGoto(unit, raw);
  if (time === null) {
    preview.textContent = "无法识别，请输入例如 17.3 / 01:23.456 / 3674880";
    return;
  }
  const parts = positionParts(time);
  preview.textContent = `第 ${parts.bar} 小节第 ${parts.beat.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")} 拍 · ${formatTimecode(time)} · 采样 ${parts.samples}`;
}

function openGotoDialog() {
  const dialog = $("gotoDialog");
  if (!dialog) return;
  const unit = $("gotoUnit");
  unit.value = state.rulerUnit;
  $("gotoValue").value = formatGotoValue(state.rulerUnit, state.playhead);
  updateGotoPreview();
  dialog.classList.remove("hidden");
  const input = $("gotoValue");
  input.focus();
  input.select();
}

function applyGoto() {
  const unit = $("gotoUnit").value;
  const time = parseGoto(unit, $("gotoValue").value);
  if (time === null) {
    updateGotoPreview();
    $("gotoPreview").textContent = "无法识别该位置";
    return;
  }
  $("gotoDialog").classList.add("hidden");
  seek(Math.max(0, time));
}

// 顶部时间位置：跟随时间轴当前单位，每段单击即可输入
function updateTimecode() {
  const el = $("timecode");
  if (!el) return;
  const current = Math.max(0, state.playhead);
  const end = projectEnd();
  const parts = positionParts(current);
  const beatIndex = Math.floor(parts.beatFraction);
  const sixteenth = Math.round((parts.beatFraction - beatIndex) * 4) % 4;
  const totalMs = Math.round(current * 1000);
  const minutes = Math.floor(totalMs / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  const values = {
    bar: String(parts.bar),
    beat: String(Math.min(beatsPerBar(), beatIndex + 1)),
    sixteenth: String(sixteenth),
    min: String(minutes).padStart(2, "0"),
    sec: String(seconds).padStart(2, "0"),
    ms: String(millis).padStart(3, "0"),
    samples: String(parts.samples),
  };
  for (const [key, text] of Object.entries(values)) {
    const seg = el.querySelector(`[data-tc="${key}"]`);
    if (seg && !seg.querySelector("input")) seg.textContent = text;
  }
  el.dataset.unit = state.rulerUnit;
  el.title = `当前位置 ${formatBars(current, 2)} · ${formatTimecode(current)} · ${parts.samples} 采样\n总长 ${formatBars(end, 2)} · ${formatTimecode(end)}\n单击每一段直接输入；点空白处打开定位（Ctrl+G）`;
  updateLocatorReadout();
  updateLyricsPreview();
}

function applyTimecodeSegment(key, num) {
  seek(replacePositionSegment(state.playhead, key, num));
}

function startTimecodeEdit(seg) {
  if (!seg || seg.getAttribute("contenteditable") === "true") return;
  const key = seg.dataset.tc;
  startInlineRename(seg, seg.textContent.trim(), (raw) => {
    const num = Number(String(raw).replace(/[^\d.-]/g, ""));
    if (!Number.isFinite(num)) {
      updateTimecode();
      return;
    }
    applyTimecodeSegment(key, num);
  });
}

function updatePlayButton() {
  const button = $("btnPlay");
  button.innerHTML = player.playing
    ? '<i class="ui-icon icon-pause"></i>'
    : '<i class="ui-icon icon-play"></i>';
  button.classList.toggle("playing", Boolean(player.playing));
}

function draw() {
  timeline.draw();
  updateLyricsPreview();
}

// 切换界面语言后重绘画布上的文字（时间线空状态、频谱提示等）
document.addEventListener("musicx:localechange", () => {
  try {
    draw();
  } catch (error) {
    // 画布尚未就绪时忽略
  }
});

// ---------------------------------------------------------------------------
// 项目状态
// ---------------------------------------------------------------------------

async function syncProject(options = {}) {
  return projectContext.sync(options);
}

function applyProject(data, options = {}) {
  const firstLoad = !state.project;
  const previousProjectId = state.project ? state.project.id : null;
  const prevTrackIds = new Set((state.tracks || []).map((track) => track.id));
  const scrollLeft = scrollEl.scrollLeft;
  const zoom = state.pxPerSec;
  const origin = state.viewOrigin;

  state.project = data.project;
  state.projects = data.projects || [];
  // 后端下发的音频参数（EQ 频段、包络与增益范围）优先于本地默认值
  applyAudioSpec(data.spec);
  state.activeProjectId = data.active_project_id || data.project.id;
  setApiProjectId(state.activeProjectId);
  // 总电平按项目分别记忆；切换项目时同步到播放引擎
  state.masterVolume = loadMasterVolume(state.activeProjectId);
  player.setMasterVolume(state.masterVolume);
  // 循环区间也按项目分别记忆
  loadLoopRange(state.activeProjectId);
  state.assets = data.assets;
  state.assetMap = new Map(data.assets.map((asset) => [asset.id, asset]));
  state.markers = data.markers || [];
  state.tracks = data.tracks;
  const projectSwitched = previousProjectId !== null && previousProjectId !== state.project.id;
  if (firstLoad || projectSwitched) {
    loadCollapsedTracks(state.project.id);
  } else {
    pruneCollapsedTracks();
    // 新出现的子轨（分离 / 拆分刚生成的）自动展开对应主轨，避免结果被折叠藏住
    let changed = false;
    data.tracks.forEach((track) => {
      if (track.parent_id && !prevTrackIds.has(track.id) && state.collapsedTracks.has(track.parent_id)) {
        state.collapsedTracks.delete(track.parent_id);
        changed = true;
      }
    });
    if (changed) persistCollapsedTracks();
  }
  state.lyrics = normalizeLyrics(data.lyrics);
  if (projectSwitched) {
    clearLyricSelection();
    state.activeLyricLane = 0;
    state.selectedTrackIds = new Set();
    state.trackSelectAnchor = null;
    // 切换项目时清掉上一个工程的素材搜索和折叠状态
    if (state.collapsedAssets instanceof Set) state.collapsedAssets.clear();
    else state.collapsedAssets = new Set();
    state.assetFilter = "";
    const searchInput = $("assetSearch");
    if (searchInput) searchInput.value = "";
    // 新项目使用新素材，释放旧项目已解码的 AudioBuffer，避免内存持续增长
    player.clearBuffers();
    rackSession.reset();
    effectRack.length = 0;
  }
  if (state.selectedAssetId && !state.assetMap.has(state.selectedAssetId)) {
    state.selectedAssetId = null;
  }

  const project = data.project || {};
  state.bpm = Number(project.bpm) || 120;
  state.timeSig = project.time_sig || "4/4";
  const bpmInput = $("bpmInput");
  if (bpmInput && document.activeElement !== bpmInput) {
    bpmInput.value = String(state.bpm);
  }
  const timeSigSelect = $("timeSigSelect");
  if (timeSigSelect && document.activeElement !== timeSigSelect) {
    timeSigSelect.value = state.timeSig;
  }
  const rateBadge = $("sampleRateBadge");
  if (rateBadge) {
    const rate = Number(project.sample_rate) || 48000;
    rateBadge.textContent = `${(rate / 1000).toFixed(1).replace(/\.0$/, "")} kHz`;
  }
  $("btnSnap").classList.toggle("active", state.snapGrid);

  state.selectedIds = new Set(
    [...state.selectedIds].filter((id) => findClip(id))
  );
  if (state.selection && !findClip(state.selection)) {
    state.selection = state.selectedIds.size ? [...state.selectedIds][0] : null;
  }
  if (state.selection && !state.selectedIds.has(state.selection)) {
    state.selectedIds.add(state.selection);
  }
  if (state.activeTrackIndex >= state.tracks.length) {
    state.activeTrackIndex = 0;
  }
  // 轨道被删除/重建后，选区里的旧 id 要及时丢掉
  if (state.selectedTrackIds instanceof Set && state.selectedTrackIds.size) {
    const liveIds = new Set(state.tracks.map((track) => track.id));
    const survivors = new Set([...state.selectedTrackIds].filter((id) => liveIds.has(id)));
    if (survivors.size !== state.selectedTrackIds.size) state.selectedTrackIds = survivors;
    if (!survivors.size) state.trackSelectAnchor = null;
  }

  updateViewDuration();
  const projectSelect = $("projectSelect");
  if (projectSelect) {
    projectSelect.innerHTML = state.projects.map((item) => (
      `<option value="${item.id}" ${item.id === state.activeProjectId ? "selected" : ""}>${escapeHtml(item.name)}</option>`
    )).join("");
  }

  renderAssets();
  renderTrackHeaders();
  renderInspector();

  if (options.preserveView) {
    state.pxPerSec = clamp(zoom, 2, maxZoom());
    state.viewOrigin = Number(origin) || 0;
  } else {
    state.viewOrigin = 0;
    state.pxPerSec = clamp((scrollEl.clientWidth || 900) / Math.max(state.viewDuration, 10), 2, maxZoom());
  }

  timeline.layout();
  scrollEl.scrollLeft = options.preserveView ? scrollLeft : 0;
  updateTimecode();
  updatePlayButton();
  draw();

  // 工程/项目切换后，如果开启了“轨道配色跟随主题”，把自动色轨道同步到当前主题
  if (loadTrackTheme().enabled && state.tracks.length) {
    setTimeout(() => {
      syncTrackTheme().catch(() => {});
    }, 0);
  }
}

// ---------------------------------------------------------------------------
// 侧栏渲染
// ---------------------------------------------------------------------------

function renderAssets() {
  renderAssetPanel({
    state,
    list: $("assetList"),
    summaryEl: $("assetSummary"),
    countEl: $("assetCount"),
    clearButton: $("btnAssetSearchClear"),
    escapeHtml,
    formatDuration,
  });
}

// ---------------------------------------------------------------------------
// 轨道层级：主轨 / 子轨与折叠
// ---------------------------------------------------------------------------

function trackById(trackId) {
  return trackModel.trackById(state.tracks, trackId);
}

function trackParentId(track) {
  return trackModel.trackParentId(state.tracks, track);
}

function trackChildren(parentId) {
  return trackModel.trackChildren(state.tracks, parentId);
}

function subtreeTrackIds(rootId) {
  return trackModel.subtreeTrackIds(state.tracks, rootId);
}

function trackDescendantCount(trackId) {
  return trackModel.trackDescendantCount(state.tracks, trackId);
}

function isTrackHidden(track) {
  return trackModel.isTrackHidden(state.tracks, state.collapsedTracks, track);
}

function loadCollapsedTracks(projectId) {
  state.collapsedTracks = trackModel.loadCollapsedTrackIds(projectId, state.tracks);
}

function pruneCollapsedTracks() {
  state.collapsedTracks = trackModel.pruneCollapsedTrackIds(
    state.tracks,
    state.collapsedTracks,
  );
}

function persistCollapsedTracks() {
  if (!state.project) return;
  trackModel.persistCollapsedTrackIds(state.project.id, state.collapsedTracks);
}

function toggleTrackCollapsed(trackId) {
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

function renderTrackHeaders() {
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
function isVocalStemClip(clip) {
  if (!clip) return false;
  const asset = state.assetMap.get(clip.asset_id);
  if (asset && ["vocals", "lead", "backing"].includes(asset.stem_role)) return true;
  const text = `${(asset && asset.name) || ""} ${clip.name || ""}`.toLowerCase();
  return text.includes("人声") || text.includes("vocal");
}

// 人声二级拆分可选的模型（UVR 提供的 Karaoke / RoFormer）
function vocalSplitModels() {
  const uvrStatus = enginesStatus && enginesStatus.uvr;
  return (uvrStatus && uvrStatus.vocal_split_models) || [
    { id: "UVR_MDXNET_KARA_2.onnx", label: "MDX Karaoke 2 · 快（CPU）", cached: true },
    { id: "mel_band_roformer_karaoke_gabox.ckpt", label: "Gabox Roformer · 质量最好", cached: false },
    { id: "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt", label: "Viperx Roformer · 质量高", cached: false },
  ];
}

function vocalSplitControlsHtml() {
  const running = vocalSplitTask
    && ["queued", "running", "cancelling"].includes(vocalSplitTask.status);
  const models = downloadedSeparationModels(vocalSplitModels());
  if (!models.some((model) => model.id === vocalSplitModelId)) {
    vocalSplitModelId = (models[0] && models[0].id) || "";
  }
  const options = models.map((model) => `
    <option value="${escapeHtml(model.id)}" ${model.id === vocalSplitModelId ? "selected" : ""}>
      ${escapeHtml(model.label)}${model.reused_from ? " · 本机复用" : " · 已下载"}
    </option>
  `).join("");
  const selectedModel = models.find((model) => model.id === vocalSplitModelId) || models[0];
  const modelHint = (selectedModel && selectedModel.desc)
    || "把「人声」拆成「主唱 / 和声」两个推子。";
  const progress = Math.round(((vocalSplitTask && vocalSplitTask.progress) || 0) * 100);
  const stateText = vocalSplitTask ? (vocalSplitTask.message || "处理中…") : "";
  return `
    <div class="vocal-split-box">
      <div class="vocal-split-row">
        ${models.length
          ? `<select id="vocalSplitModel" ${running ? "disabled" : ""}>${options}</select>`
          : '<span class="remix-hint">暂无已下载的人声拆分模型</span>'}
        ${running
          ? '<button class="mini" id="btnCancelVocalSplit">取消</button>'
          : `<button class="mini" id="btnSplitVocals" ${models.length ? "" : "disabled"}>拆分人声</button>`}
      </div>
      ${running ? `
        <div class="progress-bar"><div class="progress-fill" style="width:${progress}%"></div></div>
        <div class="vocal-split-state">${escapeHtml(stateText)}</div>
      ` : models.length
        ? `<div class="remix-hint" id="vocalSplitHint">${escapeHtml(modelHint)}</div>`
        : '<div class="remix-hint"><a href="./tools.html" target="_blank" rel="noopener">去工具与模型页下载模型</a></div>'}
    </div>
  `;
}

function renderInspector() {
  const box = $("inspector");
  const clip = findClip(state.selection);
  if (!clip) {
    box.innerHTML = '<div class="empty">在时间线中选择一个片段，这里会显示入点、出点、增益与淡入淡出。</div>';
    renderSidePanelIfVisible();
    return;
  }
  const asset = state.assetMap.get(clip.asset_id);
  const length = clip.src_out - clip.src_in;
  const hasEnvelope = Array.isArray(clip.envelope) && clip.envelope.length > 0;

  let remixHtml = "";
  if (clip.remix) {
    const rows = clip.remix.stems.map((stem) => {
      const gain = clip.remix.gains[stem.stem] ?? 1;
      return `
        <div class="remix-row">
          <label>${escapeHtml(stem.label)}</label>
          <input type="range" min="0" max="200" step="1" value="${Math.round(gain * 100)}" data-stem="${stem.stem}">
          <span class="remix-val"><span class="vol-num">${Math.round(gain * 100)}</span><span class="vol-pct">%</span></span>
        </div>
      `;
    }).join("");
    const hasVocalSplit = clip.remix.stems.some(
      (stem) => stem.stem === "lead" || stem.stem === "backing",
    );
    const splitBox = hasVocalSplit ? "" : vocalSplitControlsHtml();
    remixHtml = `
      <div class="remix-section">
        <div class="remix-title">
          <span>再平衡 · 分轨音量</span>
          <div class="remix-title-actions">
            <button class="mini" id="btnResetRemix">重置</button>
          </div>
        </div>
        ${rows}
        ${splitBox}
        <div class="remix-hint">释放推子后重新混合这一段，导出会使用同样的音量。</div>
      </div>
    `;
  }

  let vocalStemHtml = "";
  if (!clip.remix && isVocalStemClip(clip)) {
    vocalStemHtml = `
      <div class="remix-section">
        <div class="remix-title">
          <span>人声再平衡 · 主唱 / 和声</span>
        </div>
        ${vocalSplitControlsHtml()}
        <div class="remix-hint">这是分离出来的人声轨，拆分后会变成主唱 / 和声两个推子。</div>
      </div>
    `;
  }

  box.innerHTML = `
    ${state.selectedIds.size > 1 ? `<div class="hint">已选中 ${state.selectedIds.size} 个片段，下面是主选片段的属性；Delete 会删除全部。</div>` : ""}
    <div class="field">
      <label>片段名称</label>
      <input type="text" data-field="name" value="${escapeHtml(clip.name)}">
    </div>
    <div class="field">
      <label>源文件</label>
      <div class="static" title="${escapeHtml(asset ? asset.name : "")}">${escapeHtml(asset ? asset.name : "素材缺失")}</div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>起点（秒）</label>
        <input type="number" step="0.01" min="0" data-field="start" value="${clip.start.toFixed(2)}">
      </div>
      <div class="field">
        <label>增益</label>
        <input type="number" step="0.05" min="${AUDIO_SPEC.clip_gain_range[0]}" max="${AUDIO_SPEC.clip_gain_range[1]}" data-field="gain" value="${clip.gain.toFixed(2)}">
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>入点（秒）</label>
        <input type="number" step="0.01" min="0" data-field="src_in" value="${clip.src_in.toFixed(2)}">
      </div>
      <div class="field">
        <label>出点（秒）</label>
        <input type="number" step="0.01" min="0" data-field="src_out" value="${clip.src_out.toFixed(2)}">
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>淡入（秒）</label>
        <input type="number" step="0.01" min="0" data-field="fade_in" value="${clip.fade_in.toFixed(2)}">
      </div>
      <div class="field">
        <label>淡出（秒）</label>
        <input type="number" step="0.01" min="0" data-field="fade_out" value="${clip.fade_out.toFixed(2)}">
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>音量包络</label>
        <div class="static">${hasEnvelope ? `${clip.envelope.length} 个控制点` : "未启用"}</div>
      </div>
      <div class="field">
        <label>&nbsp;</label>
        <button class="mini" id="btnEnvelope">${hasEnvelope ? "清除包络" : "启用包络"}</button>
      </div>
    </div>
    <div class="hint">片段时长 ${formatDuration(length)} · 素材 ${asset ? formatDuration(asset.duration) : "-"}</div>
    ${asset && (asset.stem_role || asset.origin)
      ? `<div class="hint">分轨属性：${escapeHtml(asset.stem_role || "—")} · 来源 ${escapeHtml(asset.origin || "—")}</div>`
      : ""}
    ${vocalStemHtml}
    ${remixHtml}
  `;

  box.querySelectorAll("input[data-field]").forEach((input) => {
    if (input.dataset.field === "gain") {
      input.addEventListener("input", () => {
        clip.gain = Number(input.value);
        player.updateClipGain(clip.id, clip.gain);
      });
    }
    input.addEventListener("change", async () => {
      const field = input.dataset.field;
      const patch = {};
      if (field === "name") {
        patch.name = input.value;
      } else {
        patch[field] = Number(input.value);
      }
      try {
        await api.patchClip(clip.id, patch);
        await syncProject({ preserveView: true });
        if (field === "gain") {
          const updatedClip = findClip(clip.id);
          if (updatedClip) player.updateClipGain(clip.id, updatedClip.gain);
        }
        setStatus("片段已更新");
      } catch (error) {
        setStatus(`更新失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
        if (field === "gain") {
          const updatedClip = findClip(clip.id);
          if (updatedClip) player.updateClipGain(clip.id, updatedClip.gain);
        }
      }
    });
  });

  const envelopeButton = box.querySelector("#btnEnvelope");
  if (envelopeButton) {
    envelopeButton.addEventListener("click", async () => {
      const previous = hasEnvelope;
      const envelope = previous
        ? []
        : [{ t: 0, gain: 1 }, { t: Math.round(length * 1000) / 1000, gain: 1 }];
      try {
        await api.patchClip(clip.id, { envelope });
        await syncProject({ preserveView: true });
        setStatus(previous ? "已清除音量包络" : "已启用音量包络，双击片段添加控制点");
      } catch (error) {
        setStatus(`更新失败：${error.message}`, "error");
      }
    });
  }

  if (clip.remix) {
    let busy = false;
    const applyRemix = async () => {
      if (busy) return;
      const gains = {};
      box.querySelectorAll("input[data-stem]").forEach((input) => {
        gains[input.dataset.stem] = Number(input.value) / 100;
      });
      const current = clip.remix.gains || {};
      const changed = Object.keys(gains).some(
        (key) => Math.abs((gains[key] ?? 1) - (current[key] ?? 1)) > 0.001,
      );
      // 推子没变化就不重复渲染混音
      if (!changed) return;
      busy = true;
      setStatus("正在重新混合这一段…");
      try {
        const result = await api.updateRemix(clip.remix.id, gains);
        await refreshAfterEdit();
        setStatus(`再平衡完成，用时 ${result.elapsed}s`, "ok");
      } catch (error) {
        setStatus(`再平衡失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
      } finally {
        busy = false;
      }
    };

    box.querySelectorAll("input[data-stem]").forEach((input) => {
      input.addEventListener("input", () => {
        const value = input.closest(".remix-row").querySelector(".remix-val");
        setVolumeText(value, input.value);
      });
      input.addEventListener("change", applyRemix);
    });

    // 单击右侧百分比可直接输入推子的精确值（0-200%）
    box.querySelectorAll(".remix-val").forEach((element) => {
      element.classList.add("editable");
      element.addEventListener("click", () => {
        const row = element.closest(".remix-row");
        const slider = row ? row.querySelector("input[data-stem]") : null;
        if (!slider) return;
        const numEl = element.querySelector(".vol-num") || element;
        startInlineNumber(numEl, slider.value, (num) => {
          const value = clamp(Math.round(num), 0, 200);
          slider.value = value;
          numEl.textContent = String(value);
          applyRemix();
        });
      });
    });

    const reset = $("btnResetRemix");
    if (reset) {
      reset.addEventListener("click", () => {
        box.querySelectorAll("input[data-stem]").forEach((input) => {
          input.value = 100;
          const value = input.closest(".remix-row").querySelector(".remix-val");
          setVolumeText(value, 100);
        });
        applyRemix();
      });
    }

  }

  const splitModelSelect = $("vocalSplitModel");
  if (splitModelSelect) {
    splitModelSelect.addEventListener("change", (event) => {
      vocalSplitModelId = event.target.value;
      const hint = $("vocalSplitHint");
      if (hint) {
        const uvr = enginesStatus && enginesStatus.uvr;
        const models = (uvr && uvr.vocal_split_models) || [];
        const model = models.find((item) => item.id === vocalSplitModelId);
        if (model && model.desc) hint.textContent = model.desc;
      }
    });
  }
  const splitVocals = $("btnSplitVocals");
  if (splitVocals) {
    splitVocals.addEventListener("click", async () => {
      const uvr = enginesStatus && enginesStatus.uvr;
      if (uvr && uvr.available === false) {
        setStatus("UVR 未就绪，无法拆分主唱 / 和声", "warn");
        return;
      }
      const model = ((uvr && uvr.vocal_split_models) || [])
        .find((item) => item.id === vocalSplitModelId);
      if (model && model.engine === "roformer" && uvr && uvr.cuda === false) {
        const ok = await askConfirm(
          "CPU 环境提示",
          "当前 UVR 运行环境是 CPU 版 torch，Roformer 拆分可能非常慢。\n仍要继续吗？",
          { confirmText: "继续拆分" },
        );
        if (!ok) return;
      }
      startVocalSplit(clip.id, vocalSplitModelId);
    });
  }
  const cancelVocalSplit = $("btnCancelVocalSplit");
  if (cancelVocalSplit) {
    cancelVocalSplit.addEventListener("click", () => cancelVocalSplitTask());
  }

  renderSidePanelIfVisible();
}

function updateInspectorValues() {
  const clip = findClip(state.selection);
  if (!clip) return;
  document.querySelectorAll("#inspector input[data-field]").forEach((input) => {
    const field = input.dataset.field;
    if (field === "name" || document.activeElement === input) return;
    input.value = Number(clip[field]).toFixed(2);
  });
}

// ---------------------------------------------------------------------------
// 片段处理
// ---------------------------------------------------------------------------

function renderSidePanelIfVisible() {
  if (!$("processor").classList.contains("hidden")) renderProcessor();
  if (!$("diagnoser").classList.contains("hidden")) renderDiagnoser();
  if (!$("analyzer").classList.contains("hidden")) renderAnalyzer();
  if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
  if (!$("mixer").classList.contains("hidden")) renderMixer();
}

async function ensureOperations() {
  if (!operations) {
    operations = await api.getOperations();
  }
  return operations;
}

const effectRack = [];
let fxSeq = 0;
let favorites = null;

function defaultValues(operation) {
  return Object.fromEntries(operation.params.map((param) => [param.key, param.default]));
}

async function loadFavorites() {
  try {
    favorites = await api.getFavorites();
  } catch (error) {
    favorites = [];
  }
  if (!$("processor").classList.contains("hidden")) renderProcessor();
}

function loadFavorite(favoriteId) {
  const favorite = (favorites || []).find((item) => item.id === favoriteId);
  if (!favorite || !operations) return;
  effectRack.length = 0;
  for (const step of favorite.steps || []) {
    const operation = operations.find((item) => item.id === step.operation);
    if (!operation) continue;
    effectRack.push({
      id: `fx${++fxSeq}`,
      operation: operation.id,
      params: { ...defaultValues(operation), ...(step.params || {}) },
      bypass: Boolean(step.bypass),
    });
  }
  ensureRack();
  renderProcessor();
  markRackDirty();
  setStatus(`已载入预设：${favorite.name}`);
}

async function saveFavorite() {
  if (!operations) return;
  const steps = rackSteps();
  if (!steps.length) return;
  const input = await askText("收藏效果链", "我的效果链", { label: "收藏名称" });
  if (input === null) return;
  try {
    const favorite = await api.createFavorite(input.trim() || "未命名收藏", steps);
    favorites = [favorite, ...(favorites || [])];
    renderProcessor();
    setStatus(`已收藏：${favorite.name}`, "ok");
  } catch (error) {
    setStatus(`收藏失败：${error.message}`, "error");
  }
}

async function removeFavorite(favoriteId) {
  const favorite = (favorites || []).find((item) => item.id === favoriteId);
  if (!favorite) return;
  const ok = await askConfirm("删除收藏", `删除收藏「${favorite.name}」？`, {
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteFavorite(favoriteId);
    favorites = (favorites || []).filter((item) => item.id !== favoriteId);
    renderProcessor();
    setStatus("已删除收藏");
  } catch (error) {
    setStatus(`删除收藏失败：${error.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// 效果机架：像 AU / Cubase 那样的一条紧凑链
//
// 设计取舍：
// 1. 一条链、一目了然：每个效果是一张窄卡片，只有名字、开关、参数，没有解释文案；
// 2. 自动应用：参数一动就防抖渲染，永远从原始素材出发重算，不会越叠越糊；
// 3. 加效果走卡片选择器，不再用下拉框「先加一个默认效果再改成别的」。
// ---------------------------------------------------------------------------

const FX_CATEGORY_ORDER = ["动态", "均衡与滤波", "修复", "音量", "空间", "时间与音高"];
const FX_CATEGORY_COLORS = {
  音量: "#a78bfa",
  动态: "#fbbf24",
  均衡与滤波: "var(--accent)",
  修复: "#34d399",
  空间: "#60a5fa",
  "时间与音高": "#fb7185",
  其他: "#8b98a5",
};
// 参数单位后缀：认出来的显示成小字，认不出来就不显示
const FX_UNITS = {
  db: "dB", threshold_db: "dB", ceiling: "dB", tp: "dBTP", nf: "dB",
  makeup: "×", ratio: ":1", frequency: "Hz", i: "LUFS", framelen: "ms",
  delay: "ms", intensity: "%", mix: "%",
};
const rackSession = new RackSession({
  apply: (clipId, steps, revision, sessionId) => (
    api.applyRack(clipId, steps, revision, sessionId)
  ),
});
let rackPickerOpen = false;
let rackDragId = null;

function rackSteps() {
  return effectRack.map((step) => ({
    operation: step.operation,
    params: { ...step.params },
    bypass: Boolean(step.bypass),
  }));
}

function rackOperation(step) {
  return operations.find((item) => item.id === step.operation) || null;
}

function ensureRack() {
  if (!operations || !operations.length) return;
  for (const step of effectRack) {
    if (!operations.some((item) => item.id === step.operation)) {
      step.operation = operations[0].id;
      step.params = defaultValues(operations[0]);
    }
  }
}

// 机架跟着片段走：切片段就换一套，参数存在 clips.rack 里，刷新页面也在
function bindRack(clip) {
  if (!clip) {
    rackSession.reset();
    effectRack.length = 0;
    return;
  }
  if (rackSession.clipId === clip.id) return;
  effectRack.length = 0;
  for (const step of clip.rack || []) {
    const operation = operations.find((item) => item.id === step.operation);
    if (!operation) continue;
    effectRack.push({
      id: `fx${++fxSeq}`,
      operation: operation.id,
      params: { ...defaultValues(operation), ...(step.params || {}) },
      bypass: Boolean(step.bypass),
    });
  }
  rackSession.bind(clip.id, rackSignature(rackSteps()), effectRack.length > 0);
}

function rackStatusText() {
  if (rackSession.state === "rendering") return "渲染中…";
  if (rackSession.state === "pending") return "待应用…";
  if (rackSession.state === "error") return `渲染失败：${rackSession.error}`;
  if (!effectRack.length) return "空机架 · 点右上角 ＋ 加效果";
  if (rackSession.state === "done" && rackSession.elapsed > 0) {
    return `已自动应用 · ${rackSession.elapsed.toFixed(1)}s`;
  }
  return "已自动应用";
}

function updateRackStatus() {
  const status = $("rackStatus");
  if (!status) return;
  status.textContent = rackStatusText();
  status.dataset.state = rackSession.state;
}

function markRackDirty() {
  if (!rackSession.clipId) return;
  // RackSession snapshots both the clip and the effect chain before debouncing.
  rackSession.schedule(rackSession.clipId, rackSteps(), runRackApply);
  updateRackStatus();
}

async function runRackApply(clipId = rackSession.clipId, steps = rackSteps()) {
  const clip = findClip(clipId);
  if (!clip) return;
  const pending = rackSession.run(clipId, steps);
  if (rackSession.clipId === clipId) updateRackStatus();
  const outcome = await pending;
  if (outcome.status === "ignored") return;
  if (outcome.status === "unchanged") {
    if (outcome.sameClip) updateRackStatus();
    return;
  }
  if (outcome.status === "stale") {
    if (outcome.sameClip) {
      setStatus("机架已有更新的设置，已忽略过期渲染", "warn");
      updateRackStatus();
    }
    return;
  }
  if (outcome.status === "error") {
    if (outcome.sameClip) updateRackStatus();
    setStatus(`效果渲染失败：${outcome.error.message}`, "error");
    return;
  }
  applyRackResult(outcome.result);
  // 效果机架在后端离线渲染；完成后切换到新素材，并从当前播放位置续播。
  if (player.playing) {
    await resumePlayback(player.currentTime());
  }
  if (outcome.sameClip) {
    if (!steps.length) setStatus("已回退到原声", "ok");
    updateRackStatus();
    const revert = $("btnRackRevert");
    if (revert) {
      const clipNow = findClip(clipId);
      revert.classList.toggle("hidden", !(clipNow && clipNow.rack_source_id));
    }
  }
}

// 渲染结果是新素材：把片段和素材表就地更新，避免整包重载把机架状态冲掉
function applyRackResult(result) {
  if (result.clip) {
    const clip = findClip(result.clip.id);
    if (clip) Object.assign(clip, result.clip);
  }
  if (result.asset) {
    state.assetMap.set(result.asset.id, result.asset);
    const index = state.assets.findIndex((item) => item.id === result.asset.id);
    if (index >= 0) state.assets[index] = result.asset;
    else state.assets.unshift(result.asset);
  }
  updateViewDuration();
  updateInspectorValues();
  timeline.layout();
}

// ---------------------------------------------------------------------------
// 机架渲染
// ---------------------------------------------------------------------------

function rackCardHtml(step, index) {
  const operation = rackOperation(step);
  if (!operation) return "";
  const params = operation.params.map((param) => {
    const value = step.params[param.key] ?? param.default;
    const unit = FX_UNITS[param.key] || "";
    const label = String(param.label).replace(/\s*[（(].*?[)）]\s*/g, "");
    return `
      <label class="rack-param" title="${escapeHtml(param.label)} · ${param.min} – ${param.max}">
        <span class="rack-param-label">${escapeHtml(label)}</span>
        <span class="rack-param-input">
          <input type="number" data-fx-param="${step.id}:${param.key}"
                 min="${param.min}" max="${param.max}" step="${param.step}" value="${value}">
          ${unit ? `<em>${escapeHtml(unit)}</em>` : ""}
        </span>
      </label>
    `;
  }).join("");
  const category = operation.category || "其他";
  return `
    <div class="rack-card ${step.bypass ? "off" : ""}" data-fx-id="${step.id}"
         data-cat="${escapeHtml(category)}" draggable="true">
      <div class="rack-card-head">
        <span class="rack-grip" title="拖动排序">⋮⋮</span>
        <span class="rack-slot">${String(index + 1).padStart(2, "0")}</span>
        <span class="rack-name">${escapeHtml(operation.label)}</span>
        <button class="rack-power" data-fx-bypass="${step.id}"
                title="${step.bypass ? "启用" : "旁通"}" aria-pressed="${step.bypass ? "true" : "false"}">
          <span class="rack-power-dot"></span>
        </button>
        <button class="rack-del" data-fx-remove="${step.id}" title="移除">×</button>
      </div>
      <div class="rack-params">${params}</div>
    </div>
  `;
}

const RACK_QUICK_OPS = ["compressor", "eq", "denoise", "reverb", "limiter"];

function rackEmptyHtml() {
  const quick = RACK_QUICK_OPS
    .map((id) => operations.find((item) => item.id === id))
    .filter(Boolean)
    .map((item) => `<button class="rack-quick" data-op="${item.id}">${escapeHtml(item.label)}</button>`)
    .join("");
  return `
    <div class="rack-blank">
      <div class="rack-blank-title">这条片段还没有效果</div>
      <div class="rack-blank-quick">${quick}</div>
    </div>
  `;
}

function rackPresetsHtml() {
  if (!(favorites || []).length) return "";
  return `
    <div class="rack-presets">
      ${favorites.map((fav) => `
        <span class="rack-preset">
          <button class="rack-preset-load" data-fav-load="${fav.id}" title="载入预设">${escapeHtml(fav.name)}</button>
          <button class="rack-preset-del" data-fav-remove="${fav.id}" title="删除预设">×</button>
        </span>
      `).join("")}
    </div>
  `;
}

function rackPickerHtml() {
  const groups = new Map();
  for (const item of operations) {
    const category = item.category || "其他";
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(item);
  }
  const order = [...groups.keys()].sort((a, b) => {
    const ai = FX_CATEGORY_ORDER.indexOf(a);
    const bi = FX_CATEGORY_ORDER.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  const body = order.map((category) => `
    <section class="fx-group">
      <h5>${escapeHtml(category)}</h5>
      <div class="fx-cards">
        ${groups.get(category).map((item) => `
          <button class="fx-pick" data-op="${item.id}"
                  data-search="${escapeHtml(`${item.label} ${item.desc} ${category}`.toLowerCase())}">
            <span class="fx-pick-icon" style="--fx-tint: ${FX_CATEGORY_COLORS[category] || "#8b98a5"}"></span>
            <span class="fx-pick-text">
              <span class="fx-pick-name">${escapeHtml(item.label)}</span>
              <span class="fx-pick-desc">${escapeHtml(item.desc)}</span>
            </span>
          </button>
        `).join("")}
      </div>
    </section>
  `).join("");
  return `
    <div class="fx-picker${rackPickerOpen ? "" : " hidden"}" id="fxPicker">
      <div class="fx-picker-head">
        <input id="fxSearch" class="fx-search" type="search" placeholder="搜索效果，或直接点卡片" autocomplete="off">
        <button class="rack-icon" id="btnFxPickerClose" title="关闭">×</button>
      </div>
      <div class="fx-picker-body" id="fxPickerBody">${body}</div>
    </div>
  `;
}

function renderProcessor() {
  const box = $("processor");
  const clip = findClip(state.selection);
  if (!clip) {
    rackSession.detach();
    box.innerHTML = '<div class="rack-blank standalone">在时间线上选中一个片段，这里会出现它的效果链。</div>';
    return;
  }
  if (!operations) {
    box.innerHTML = '<div class="rack-blank standalone">正在加载效果列表…</div>';
    ensureOperations()
      .then(renderProcessor)
      .catch((error) => {
        box.innerHTML = `<div class="rack-blank standalone">加载失败：${escapeHtml(error.message)}</div>`;
      });
    return;
  }

  bindRack(clip);
  ensureRack();

  const multi = state.selectedIds.size > 1 ? state.selectedIds.size : 0;
  box.innerHTML = `
    <div class="rack">
      <div class="rack-top">
        <div class="rack-top-text">
          <div class="rack-clip" title="${escapeHtml(clip.name)}">${escapeHtml(clip.name)}</div>
          <div class="rack-status" id="rackStatus" data-state="${rackSession.state}">${escapeHtml(rackStatusText())}</div>
        </div>
        <div class="rack-top-actions">
          <button class="rack-icon" id="btnRackFav" title="把这条链存为预设">☆</button>
          <button class="rack-icon accent" id="btnRackAdd" title="添加效果">＋</button>
        </div>
      </div>
      ${rackPresetsHtml()}
      <div class="rack-chain" id="rackChain">
        ${effectRack.length
          ? effectRack.map((step, index) => rackCardHtml(step, index)).join("")
          : rackEmptyHtml()}
      </div>
      <button class="rack-revert${clip.rack_source_id ? "" : " hidden"}" id="btnRackRevert">回退到原声</button>
      ${multi ? `<button class="rack-batch" id="btnRackBatch">把这条链应用到选中的 ${multi} 个片段</button>` : ""}
      <div class="rack-ai">
        <span class="rack-ai-title">整段 AI</span>
        <button class="rack-ai-btn" id="btnAiDenoise">AI 降噪</button>
        <button class="rack-ai-btn" id="btnMasterRef">参考母带</button>
      </div>
      ${rackPickerHtml()}
    </div>
  `;

  const picker = $("fxPicker");
  const openPicker = (open) => {
    rackPickerOpen = open;
    picker.classList.toggle("hidden", !open);
    if (open) {
      const search = $("fxSearch");
      if (search) {
        search.value = "";
        filterPicker("");
        search.focus();
      }
    }
  };

  function filterPicker(keyword) {
    const needle = keyword.trim().toLowerCase();
    $("fxPickerBody").querySelectorAll(".fx-group").forEach((group) => {
      let visible = 0;
      group.querySelectorAll(".fx-pick").forEach((button) => {
        const hit = !needle || (button.dataset.search || "").includes(needle);
        button.classList.toggle("hidden", !hit);
        if (hit) visible += 1;
      });
      group.classList.toggle("hidden", visible === 0);
    });
  }

  function addOperation(operationId) {
    const operation = operations.find((item) => item.id === operationId);
    if (!operation) return;
    effectRack.push({
      id: `fx${++fxSeq}`,
      operation: operation.id,
      params: defaultValues(operation),
      bypass: false,
    });
    openPicker(false);
    renderProcessor();
    markRackDirty();
  }

  $("btnRackAdd").addEventListener("click", () => openPicker(picker.classList.contains("hidden")));
  $("btnFxPickerClose").addEventListener("click", () => openPicker(false));
  $("fxSearch").addEventListener("input", (event) => filterPicker(event.target.value));
  picker.querySelectorAll(".fx-pick").forEach((button) => {
    button.addEventListener("click", () => addOperation(button.dataset.op));
  });
  box.querySelectorAll(".rack-quick").forEach((button) => {
    button.addEventListener("click", () => addOperation(button.dataset.op));
  });

  $("btnRackFav").addEventListener("click", saveFavorite);
  box.querySelectorAll("[data-fav-load]").forEach((button) => {
    button.addEventListener("click", () => loadFavorite(button.dataset.favLoad));
  });
  box.querySelectorAll("[data-fav-remove]").forEach((button) => {
    button.addEventListener("click", () => removeFavorite(button.dataset.favRemove));
  });

  box.querySelectorAll("[data-fx-bypass]").forEach((button) => {
    button.addEventListener("click", () => {
      const step = effectRack.find((item) => item.id === button.dataset.fxBypass);
      if (!step) return;
      step.bypass = !step.bypass;
      renderProcessor();
      markRackDirty();
    });
  });

  box.querySelectorAll("[data-fx-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      const index = effectRack.findIndex((item) => item.id === button.dataset.fxRemove);
      if (index >= 0) effectRack.splice(index, 1);
      renderProcessor();
      markRackDirty();
    });
  });

  box.querySelectorAll("[data-fx-param]").forEach((input) => {
    input.addEventListener("input", () => {
      const [stepId, key] = input.dataset.fxParam.split(":");
      const step = effectRack.find((item) => item.id === stepId);
      if (!step) return;
      const operation = rackOperation(step);
      const spec = operation ? operation.params.find((param) => param.key === key) : null;
      let value = Number(input.value);
      if (!Number.isFinite(value)) return;
      if (spec) value = clamp(value, spec.min, spec.max);
      step.params[key] = value;
      markRackDirty();
    });
    // 输入非法值（空、字母）时按上一个有效值回填，不让机架停在半截状态
    input.addEventListener("change", () => {
      const [stepId, key] = input.dataset.fxParam.split(":");
      const step = effectRack.find((item) => item.id === stepId);
      const spec = step ? rackOperation(step)?.params.find((param) => param.key === key) : null;
      if (!spec) return;
      const value = Number(input.value);
      if (!Number.isFinite(value)) {
        input.value = step.params[key] ?? spec.default;
        return;
      }
      input.value = clamp(value, spec.min, spec.max);
    });
  });

  // 拖动排序：卡片可拖，放下时把该卡片挪到目标位置
  box.querySelectorAll(".rack-card").forEach((card) => {
    card.querySelectorAll("input").forEach((input) => {
      input.addEventListener("pointerdown", () => card.setAttribute("draggable", "false"));
      input.addEventListener("blur", () => card.setAttribute("draggable", "true"));
    });
    card.addEventListener("dragstart", (event) => {
      rackDragId = card.dataset.fxId;
      card.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData("text/plain", rackDragId);
      } catch (error) {
        // 某些浏览器要求 setData，失败也不影响排序
      }
    });
    card.addEventListener("dragend", () => {
      rackDragId = null;
      box.querySelectorAll(".rack-card").forEach((item) => item.classList.remove("dragging", "drop-target"));
    });
    card.addEventListener("dragover", (event) => {
      if (!rackDragId || rackDragId === card.dataset.fxId) return;
      event.preventDefault();
      card.classList.add("drop-target");
    });
    card.addEventListener("dragleave", () => card.classList.remove("drop-target"));
    card.addEventListener("drop", (event) => {
      event.preventDefault();
      card.classList.remove("drop-target");
      const targetId = card.dataset.fxId;
      if (!rackDragId || rackDragId === targetId) return;
      const from = effectRack.findIndex((item) => item.id === rackDragId);
      const to = effectRack.findIndex((item) => item.id === targetId);
      if (from < 0 || to < 0) return;
      const [moved] = effectRack.splice(from, 1);
      effectRack.splice(to, 0, moved);
      renderProcessor();
      markRackDirty();
    });
  });

  const revert = $("btnRackRevert");
  if (revert) {
    revert.addEventListener("click", () => {
      effectRack.length = 0;
      renderProcessor();
      markRackDirty();
    });
  }

  const batch = $("btnRackBatch");
  if (batch) batch.addEventListener("click", applyProcessToSelection);

  $("btnAiDenoise").addEventListener("click", () => runAiDenoise(clip.id));
  $("btnMasterRef").addEventListener("click", () => startMastering(clip.id));

  requestAnimationFrame(() => syncRackStatusTone());
}

function syncRackStatusTone() {
  const status = $("rackStatus");
  if (status) status.dataset.state = rackSession.state;
}

// 多选时把当前链一次性套到所有选中的片段（显式批量，不走防抖）
async function applyProcessToSelection() {
  const clips = selectedClips();
  if (!clips.length) return;
  const steps = rackSteps();
  if (!steps.length) return;
  const total = clips.length;
  setStatus(total > 1 ? `正在批量处理 ${total} 个片段…` : "正在处理片段…");
  try {
    if (total === 1) {
      const result = await api.processClip(clips[0].id, steps);
      selectClip(clips[0].id);
      await refreshAfterEdit();
      setStatus(`处理完成：${result.asset.name}（${result.elapsed}s）`, "ok");
    } else {
      const ids = clips.map((clip) => clip.id);
      const { task_id: taskId } = await api.processBatch(ids, steps);
      const result = await waitForTask(taskId, (task) => {
        const pct = Math.round((task.progress || 0) * 100);
        setStatus(`${task.message || "批量处理中…"} · ${pct}%`);
      });
      setSelection(ids, ids[0]);
      await refreshAfterEdit();
      const failCount = result.failures.length;
      setStatus(
        failCount
          ? `批量完成：成功 ${result.results.length} 个，失败 ${failCount} 个（${result.failures[0].error}）`
          : `批量完成：${result.results.length} 个片段`,
        failCount ? "warn" : "ok",
      );
    }
  } catch (error) {
    setStatus(`处理失败：${error.message}`, "error");
  }
  renderProcessor();
}

let diagnosis = null;
let loudnessReport = null;
let loudnessTargetValue = -16;
let frequencyReport = null;
let musicAnalysis = null;
let pendingMasterClipId = null;

function pollUtilityTask(taskId, label, onDone) {
  return waitForTask(taskId, (task) => {
    const progress = Math.round((task.progress || 0) * 100);
    setStatus(`${label}：${task.message || "处理中"} ${progress}%`);
  }).then(async (result) => {
    setStatus(`${label}完成`, "ok");
    if (onDone) await onDone(result);
  }).catch((error) => {
    setStatus(`${label}失败：${error.message}`, "error");
  });
}

async function runAiDenoise(clipId) {
  const projectId = state.activeProjectId;
  setStatus("正在启动 AI 降噪…");
  try {
    const { task_id: taskId } = await api.aiDenoise(clipId);
    await pollUtilityTask(taskId, "AI 降噪", async () => {
      if (state.activeProjectId !== projectId || !findClip(clipId)) {
        setStatus("项目已切换，降噪结果已保存到原项目", "warn");
        return;
      }
      selectClip(clipId);
      await refreshAfterEdit();
      renderProcessor();
      renderInspector();
      refreshAiPanel();
    });
  } catch (error) {
    setStatus(`AI 降噪失败：${error.message}`, "error");
  }
}

function startMastering(clipId) {
  pendingMasterClipId = clipId;
  const input = $("masterRefInput");
  if (!input) return;
  input.value = "";
  input.click();
}

async function runMusicAnalysis(clipId) {
  const projectId = state.activeProjectId;
  setStatus("正在启动音乐分析…");
  try {
    const { task_id: taskId } = await api.analyzeMusic(clipId);
    await pollUtilityTask(taskId, "音乐分析", (result) => {
      if (state.activeProjectId !== projectId || !findClip(clipId)) {
        setStatus("项目已切换，分析结果未显示", "warn");
        return;
      }
      musicAnalysis = { clipId, data: result };
      renderAnalyzer();
    });
  } catch (error) {
    setStatus(`音乐分析失败：${error.message}`, "error");
  }
}

function renderDiagnoser() {
  const box = $("diagnoser");
  const clip = findClip(state.selection);
  if (!clip) {
    box.innerHTML = '<div class="empty">先在时间线中选择一个片段，再进行诊断。</div>';
    return;
  }
  const result = diagnosis && diagnosis.clipId === clip.id ? diagnosis.data : null;
  const details = result ? `
    <div class="diag-card">
      <div class="diag-row"><span>时长</span><b>${formatTimecode(result.duration)}</b></div>
      <div class="diag-row"><span>峰值</span><b>${result.peak_db === null ? "—" : `${result.peak_db} dB`}</b></div>
      <div class="diag-row"><span>RMS</span><b>${result.rms_db === null ? "—" : `${result.rms_db} dB`}</b></div>
      <div class="diag-row"><span>直流偏移</span><b>${result.dc_offset === null ? "—" : result.dc_offset}</b></div>
      <div class="diag-row"><span>削波采样</span><b>${result.clipping}</b></div>
      <div class="diag-row"><span>静音总长</span><b>${result.silence_total.toFixed(2)}s</b></div>
    </div>
    ${result.silences.length ? `
      <div class="diag-sub">静音段：${result.silences
        .map((item) => `${formatTimecode(item.start)}–${formatTimecode(item.end)}`)
        .join("、")}</div>
    ` : ""}
    <div class="diag-warnings ${result.warnings[0] === "未发现明显问题" ? "ok" : ""}">
      ${result.warnings.map((text) => `<div>${escapeHtml(text)}</div>`).join("")}
    </div>
  ` : '<div class="empty">扫描削波、静音、直流偏移等常见问题。</div>';

  const selectionKey = selectedClips().map((item) => item.id).sort().join(",");
  const loudnessText = loudnessReport && loudnessReport.key === selectionKey
    ? loudnessReport.text
    : "";

  box.innerHTML = `
    <div class="fx-rack-head">
      <span>片段诊断</span>
      <span class="diag-name">${escapeHtml(clip.name)}</span>
    </div>
    ${details}
    <button id="btnDiagnose" class="primary block">${result ? "重新诊断" : "开始诊断"}</button>
    <div class="diag-divider"></div>
    <div class="fx-rack-head">
      <span>响度匹配</span>
      <span class="diag-name">${selectedClips().length} 个选中</span>
    </div>
    <label class="diag-target">目标响度 (LUFS)
      <input id="loudnessTarget" type="number" min="-30" max="-5" step="0.5" value="${loudnessTargetValue}">
    </label>
    <button id="btnLoudnessMatch" class="primary block">匹配选中片段响度</button>
    ${loudnessText ? `<pre class="command mini-command">${escapeHtml(loudnessText)}</pre>` : ""}
  `;
  $("btnDiagnose").addEventListener("click", () => runDiagnosis(clip.id));
  $("btnLoudnessMatch").addEventListener("click", runLoudnessMatch);
}

async function runLoudnessMatch() {
  const clips = selectedClips();
  if (!clips.length) {
    setStatus("先选中片段", "warn");
    return;
  }
  const target = Number($("loudnessTarget").value);
  if (!Number.isFinite(target) || target < -30 || target > -5) {
    setStatus("目标响度需在 -30 到 -5 LUFS 之间", "warn");
    return;
  }

  const button = $("btnLoudnessMatch");
  if (button) {
    button.disabled = true;
    button.textContent = "匹配中…";
  }
  setStatus(`正在匹配 ${clips.length} 个片段的响度…`);
  loudnessTargetValue = target;
  const key = clips.map((clip) => clip.id).sort().join(",");

  try {
    const result = await api.matchLoudness(clips.map((clip) => clip.id), target);
    const lines = result.results.map((item) => {
      const sign = item.gain_db >= 0 ? "+" : "";
      return `${item.clip.name}：${item.measured_lufs.toFixed(1)} LUFS → ${sign}${item.gain_db.toFixed(1)} dB`;
    });
    result.failures.forEach((item) => lines.push(`失败：${item.error}`));
    loudnessReport = { key, text: lines.join("\n") };
    await refreshAfterEdit();
    const failed = result.failures.length;
    setStatus(
      failed
        ? `响度匹配完成：成功 ${result.results.length} 个，失败 ${failed} 个`
        : `响度匹配完成：${result.results.length} 个片段 → ${target} LUFS`,
      failed ? "warn" : "ok",
    );
  } catch (error) {
    setStatus(`响度匹配失败：${error.message}`, "error");
    renderDiagnoser();
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "匹配选中片段响度";
    }
  }
}

async function runDiagnosis(clipId) {
  const button = $("btnDiagnose");
  if (button) {
    button.disabled = true;
    button.textContent = "诊断中…";
  }
  setStatus("正在诊断片段…");
  try {
    const data = await api.diagnoseClip(clipId);
    diagnosis = { clipId, data };
    renderDiagnoser();
    const clean = data.warnings[0] === "未发现明显问题";
    setStatus(clean ? "诊断完成：未发现明显问题" : `诊断完成：${data.warnings[0]}`, clean ? "ok" : "warn");
  } catch (error) {
    setStatus(`诊断失败：${error.message}`, "error");
    renderDiagnoser();
  }
}

function formatFreq(freq) {
  return freq >= 1000 ? `${(freq / 1000).toFixed(2)} kHz` : `${Math.round(freq)} Hz`;
}

function renderAnalyzer() {
  const box = $("analyzer");
  const clip = findClip(state.selection);
  if (!clip) {
    box.innerHTML = '<div class="empty">先选择片段，再分析频谱。</div>';
    return;
  }
  const report = frequencyReport && frequencyReport.clipId === clip.id
    ? frequencyReport.data
    : null;
  const music = musicAnalysis && musicAnalysis.clipId === clip.id
    ? musicAnalysis.data
    : null;

  box.innerHTML = `
    <div class="fx-rack-head">
      <span>频率分析</span>
      <span class="diag-name">${escapeHtml(clip.name)}</span>
    </div>
    ${report ? `
      <canvas id="freqCanvas" class="freq-canvas"></canvas>
      <div class="freq-peaks">
        ${report.peaks.length ? report.peaks.map((peak, index) => `
          <div class="diag-row">
            <span>#${index + 1} ${formatFreq(peak.freq)}</span>
            <b>${peak.db.toFixed(1)} dB</b>
          </div>
        `).join("") : '<div class="diag-sub">未检测到明显峰值</div>'}
      </div>
      <div class="diag-sub">分析前 ${report.analyzed_seconds.toFixed(1)} 秒 · 对数频率轴 20 Hz–20 kHz</div>
    ` : '<div class="empty">计算片段平均频谱，并列出主要峰值频率。</div>'}
    <button id="btnAnalyze" class="primary block">${report ? "重新分析" : "开始分析"}</button>

    <div class="fx-rack-head music-analysis-head">
      <span>调性 / 和弦 / 节拍</span>
    </div>
    ${music ? `
      <div class="diag-row"><span>调性</span><b>${escapeHtml(music.key)} ${escapeHtml(music.scale)}</b></div>
      <div class="diag-row"><span>BPM</span><b>${Number(music.bpm || 0).toFixed(1)}</b></div>
      <div class="diag-sub">节拍 ${music.beats ? music.beats.length : 0} 个 · 和弦 ${music.chords ? music.chords.length : 0} 段</div>
      <div class="chord-strip">
        ${(music.chords || []).slice(0, 16).map((chord) => `<span class="chord-chip">${escapeHtml(chord.label)}</span>`).join("") || '<span class="diag-sub">未检测到和弦</span>'}
      </div>
    ` : '<div class="diag-sub">检测调性、大小调、BPM、节拍位置与和弦进行。</div>'}
    <button id="btnMusicAnalysis" class="mini block">${music ? "重新分析音乐" : "开始音乐分析"}</button>
  `;
  if (report) drawFrequencyChart($("freqCanvas"), report);
  $("btnAnalyze").addEventListener("click", () => runFrequencyAnalysis(clip.id));
  $("btnMusicAnalysis").addEventListener("click", () => runMusicAnalysis(clip.id));
}

function drawFrequencyChart(canvas, data) {
  if (!canvas || !data.points.length) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 260;
  const height = 110;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const maxDb = Math.max(...data.points.map((point) => point.db));
  const yMax = maxDb + 3;
  const yMin = maxDb - 72;
  const fMin = 20;
  const fMax = data.points[data.points.length - 1].f;
  const pad = { l: 6, r: 6, t: 10, b: 14 };
  const px = (freq) => pad.l + (Math.log(freq / fMin) / Math.log(fMax / fMin)) * (width - pad.l - pad.r);
  const py = (db) => pad.t + ((yMax - db) / (yMax - yMin)) * (height - pad.t - pad.b);

  ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
  ctx.fillStyle = "rgba(139, 152, 165, 0.7)";
  ctx.font = "9px sans-serif";
  for (let db = Math.ceil(yMin / 12) * 12; db <= yMax; db += 12) {
    const y = py(db);
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(width - pad.r, y);
    ctx.stroke();
  }
  [100, 1000, 10000].forEach((freq) => {
    if (freq < fMin || freq > fMax) return;
    const x = px(freq);
    ctx.fillText(freq >= 1000 ? `${freq / 1000}k` : `${freq}`, x - 5, height - 3);
  });

  ctx.beginPath();
  data.points.forEach((point, index) => {
    const x = px(point.f);
    const y = py(point.db);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  const gradient = ctx.createLinearGradient(0, pad.t, 0, height - pad.b);
  gradient.addColorStop(0, accentRgba(0.42));
  gradient.addColorStop(1, accentRgba(0.02));
  ctx.lineTo(width - pad.r, height - pad.b);
  ctx.lineTo(pad.l, height - pad.b);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();
  ctx.strokeStyle = accentRgba(0.9);
  ctx.lineWidth = 1;
  ctx.stroke();

  data.peaks.forEach((peak) => {
    const x = px(peak.freq);
    const y = py(peak.db);
    ctx.beginPath();
    ctx.arc(x, y, 2, 0, Math.PI * 2);
    ctx.fillStyle = "#fbbf24";
    ctx.fill();
    ctx.fillStyle = "rgba(251, 191, 36, 0.9)";
    const label = peak.freq >= 1000 ? `${(peak.freq / 1000).toFixed(1)}k` : `${Math.round(peak.freq)}`;
    ctx.fillText(label, Math.min(x + 3, width - 30), Math.max(9, y - 3));
  });
}

async function runFrequencyAnalysis(clipId) {
  const button = $("btnAnalyze");
  if (button) {
    button.disabled = true;
    button.textContent = "分析中…";
  }
  setStatus("正在分析频谱…");
  try {
    const data = await api.analyzeClipFrequency(clipId);
    frequencyReport = { clipId, data };
    renderAnalyzer();
    const top = data.peaks[0];
    setStatus(
      top
        ? `频率分析完成：主峰 ${formatFreq(top.freq)}（${top.db.toFixed(1)} dB）`
        : "频率分析完成：未检测到明显峰值",
      "ok",
    );
  } catch (error) {
    setStatus(`频率分析失败：${error.message}`, "error");
    renderAnalyzer();
  }
}

function spectralSelectionFrom(dragInfo, point) {
  const clip = dragInfo.clip;
  const length = clip.src_out - clip.src_in;
  const asset = state.assetMap.get(clip.asset_id);
  const nyquist = (asset && asset.sample_rate ? asset.sample_rate : 48000) / 2;

  const t1 = clamp(timeline.xToTime(dragInfo.startX) - clip.start, 0, length);
  const t2 = clamp(timeline.xToTime(point.x) - clip.start, 0, length);
  const ratio1 = 1 - clamp((dragInfo.startY - dragInfo.top) / dragInfo.height, 0, 1);
  const ratio2 = 1 - clamp((point.y - dragInfo.top) / dragInfo.height, 0, 1);
  const f1 = 20 * Math.pow(nyquist / 20, ratio1);
  const f2 = 20 * Math.pow(nyquist / 20, ratio2);

  return {
    clipId: clip.id,
    start: Math.min(t1, t2),
    end: Math.max(t1, t2),
    low: Math.min(f1, f2),
    high: Math.max(f1, f2),
  };
}

function hideSpectralPanel() {
  const panel = $("spectralPanel");
  if (panel) panel.classList.add("hidden");
}

function showSpectralPanel(selection) {
  const panel = $("spectralPanel");
  const clip = findClip(selection.clipId);
  if (!panel || !clip) return;
  const trackIndex = state.tracks.findIndex(
    (track) => track.clips.some((item) => item.id === clip.id),
  );
  const rect = canvas.getBoundingClientRect();
  const left = rect.left + timeline.timeToX(clip.start + selection.start);
  const top = rect.top + timeline.trackTopY(Math.max(0, trackIndex));
  panel.style.left = `${clamp(left, rect.left + 8, window.innerWidth - 300)}px`;
  panel.style.top = `${Math.max(48, top - 34)}px`;
  $("spectralInfo").textContent = (
    `${(selection.end - selection.start).toFixed(2)}s · `
    + `${Math.round(selection.low)}–${Math.round(selection.high)} Hz`
  );
  panel.classList.remove("hidden");
}

// 频谱修复面板也可以整体拖动，避免挡住选区
(function initSpectralPanelDrag() {
  const panel = $("spectralPanel");
  if (!panel) return;
  let dragState = null;
  panel.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest("button, select, label")) return;
    event.preventDefault();
    const rect = panel.getBoundingClientRect();
    dragState = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
    panel.setPointerCapture(event.pointerId);
    panel.classList.add("dragging");
  });
  panel.addEventListener("pointermove", (event) => {
    if (!dragState) return;
    const rect = panel.getBoundingClientRect();
    panel.style.left = `${clamp(event.clientX - dragState.dx, 4, window.innerWidth - rect.width - 4)}px`;
    panel.style.top = `${clamp(event.clientY - dragState.dy, 4, window.innerHeight - rect.height - 4)}px`;
  });
  const endDrag = (event) => {
    if (!dragState) return;
    dragState = null;
    panel.classList.remove("dragging");
    try {
      panel.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
  };
  panel.addEventListener("pointerup", endDrag);
  panel.addEventListener("pointercancel", endDrag);
})();

async function applySpectralRepair() {
  const selection = state.spectralSelection;
  if (!selection) return;
  const clip = findClip(selection.clipId);
  if (!clip) return;

  const button = $("btnSpectralRepair");
  const gain = Number($("spectralGain").value) || -36;
  if (button) {
    button.disabled = true;
    button.textContent = "修复中…";
  }
  setStatus("正在执行频谱修复…");

  try {
    const result = await api.spectralRepair(clip.id, {
      start: selection.start,
      end: selection.end,
      low_hz: selection.low,
      high_hz: selection.high,
      gain_db: gain,
    });
    state.spectralSelection = null;
    hideSpectralPanel();
    selectClip(clip.id);
    await refreshAfterEdit();
    setStatus(`频谱修复完成：${result.asset.name}（${result.elapsed}s）`, "ok");
  } catch (error) {
    setStatus(`频谱修复失败：${error.message}`, "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "修复";
    }
  }
}

$("btnSpectralRepair").addEventListener("click", applySpectralRepair);
$("btnSpectralCancel").addEventListener("click", () => {
  state.spectralSelection = null;
  hideSpectralPanel();
  draw();
});

document.querySelectorAll(".panel-head.tabs .tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".panel-head.tabs .tab").forEach((item) => {
      item.classList.toggle("active", item === tab);
    });
    const target = tab.dataset.tab;
    $("inspector").classList.toggle("hidden", target !== "inspect");
    $("processor").classList.toggle("hidden", target !== "process");
    $("diagnoser").classList.toggle("hidden", target !== "diagnose");
    $("analyzer").classList.toggle("hidden", target !== "analyze");
    $("separator").classList.toggle("hidden", target !== "separate");
    $("mixer").classList.toggle("hidden", target !== "mixer");
    if (target === "process") renderProcessor();
    if (target === "diagnose") renderDiagnoser();
    if (target === "analyze") renderAnalyzer();
    if (target === "separate") {
      renderSeparatePanel();
      // 首次打开时才检测；后续复用后端缓存，避免每次切页都跑一遍环境探测
      ensureEngines().then(() => {
        if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
      }).catch(() => {});
    }
    if (target === "mixer") renderMixer();
    else stopMixerMeters();
  });
});

// ---------------------------------------------------------------------------
// Demucs 分轨
// ---------------------------------------------------------------------------

async function ensureEngines(force = false) {
  if (enginesStatus && !force) return enginesStatus;
  if (!enginesPromise) {
    enginesPromise = api.getEngines(force)
      .then((result) => {
        enginesStatus = result;
        // 强制刷新会重建 engine.models（只剩内置常用列表），
        // 已经并过一次的官方目录要允许重新合并，否则选中项和缓存状态会丢
        Object.keys(fullCatalogState).forEach((key) => {
          fullCatalogState[key].loaded = false;
        });
        return result;
      })
      .finally(() => {
        enginesPromise = null;
      });
  }
  return enginesPromise;
}

// 官方目录有上百个模型；AI 首页也需要完整目录才能准确显示本机模型统计。
// 后端目录结果已持久化缓存（stale-while-revalidate），这里只做一次性合并；
// 手动“刷新目录”走 force 强制重读。
function ensureFullCatalog(engineId, force = false) {
  if (engineId === "demucs") return;
  const entry = fullCatalogState[engineId];
  if (!entry || entry.loading) return;
  if (!force && (entry.loaded || entry.error)) return;
  if (!enginesStatus || !enginesStatus[engineId] || !enginesStatus[engineId].available) return;
  entry.loading = true;
  entry.error = "";
  api.getModelCatalog(engineId, force)
    .then((data) => {
      const engine = enginesStatus && enginesStatus[engineId];
      if (!engine) return;
      mergeCatalogIntoEngine(engine, data);
      entry.loaded = true;
    })
    .catch((error) => {
      entry.error = error.message || "模型目录加载失败";
    })
    .finally(() => {
      entry.loading = false;
      if ($("separator").classList.contains("hidden")) return;
      // 目录合并完刷新当前分类，首页和各处理页共用这份本机缓存状态。
      if (!aiCategory) {
        renderSeparatePanel();
      } else if (isSeparationCategory(aiCategory)) {
        if (normalizeEngine(separationOptions.engine) === engineId) renderSeparatePanel();
      } else if (aiCategory === "vocals" || aiCategory === "denoise" || aiCategory === "dereverb") {
        renderSeparatePanel();
      }
    });
}

function reloadFullCatalog(engineId) {
  const entry = fullCatalogState[engineId];
  if (entry) {
    entry.loaded = false;
    entry.loading = false;
  }
  ensureFullCatalog(engineId, true);
}

// 分离面板模型列表的本地筛选：按名称 / 文件名 / 分类过滤，分类标题跟着显示匹配数
function filterSepModels(keyword) {
  const root = $("separator");
  if (!root) return;
  const needle = String(keyword || "").trim().toLowerCase();
  let total = 0;
  root.querySelectorAll(".sep-model-group").forEach((groupEl) => {
    let visible = 0;
    groupEl.querySelectorAll(".model-card").forEach((card) => {
      const hit = !needle || (card.dataset.search || "").includes(needle);
      card.classList.toggle("hidden", !hit);
      if (hit) visible += 1;
    });
    groupEl.classList.toggle("hidden", visible === 0);
    const title = groupEl.querySelector(".sep-model-group-title");
    if (title) {
      if (!title.dataset.base) title.dataset.base = title.textContent;
      const base = title.dataset.base.replace(/\s*·\s*\d+$/, "");
      title.textContent = needle ? `${base} · ${visible}` : title.dataset.base;
    }
    total += visible;
  });
  const empty = $("sepModelEmpty");
  if (empty) empty.classList.toggle("hidden", !(needle && total === 0));
}

function updateEngineList() {
  if (!enginesStatus) return;

  const ffmpeg = enginesStatus.ffmpeg || {};
  const ffItem = document.querySelector('.engine-item[data-engine="ffmpeg"]');
  if (ffItem) {
    ffItem.querySelector(".dot").classList.toggle("ok", Boolean(ffmpeg.available));
    const stateEl = ffItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(ffmpeg.available));
    stateEl.classList.toggle("error", !ffmpeg.available);
    stateEl.textContent = ffmpeg.available ? "就绪" : "缺失";
    ffItem.querySelector(".engine-desc").textContent = ffmpeg.available
      ? (ffmpeg.version || "FFmpeg")
      : (ffmpeg.error || "请安装 FFmpeg 并加入 PATH");

    const info = ffItem.querySelector(".engine-info");
    let hint = info.querySelector(".engine-hint");
    if (ffmpeg.available) {
      if (hint) hint.remove();
    } else {
      if (!hint) {
        hint = document.createElement("div");
        hint.className = "engine-hint";
        info.appendChild(hint);
      }
      hint.textContent = `安装：${ffmpeg.install || "ffmpeg"}`;
    }
  }

  const rubberband = enginesStatus.rubberband || {};
  const rubberbandItem = document.querySelector('.engine-item[data-engine="rubberband"]');
  if (rubberbandItem) {
    rubberbandItem.querySelector(".dot").classList.toggle("ok", Boolean(rubberband.available));
    const stateEl = rubberbandItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(rubberband.available));
    stateEl.textContent = rubberband.available ? "就绪" : "可选";
    rubberbandItem.querySelector(".engine-desc").textContent = rubberband.available
      ? "高质量变速 · 变调"
      : "未编译，变调将使用采样率法";
  }

  const status = enginesStatus.demucs || {};
  const item = document.querySelector('.engine-item[data-engine="demucs"]');
  if (item) {
    item.querySelector(".dot").classList.toggle("ok", Boolean(status.available));
    const stateEl = item.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(status.available));
    stateEl.classList.toggle("error", !status.available);
    stateEl.textContent = status.available
      ? (status.cuda ? "GPU 就绪" : "CPU 就绪")
      : "不可用";
    item.querySelector(".engine-desc").textContent = status.available
      ? (status.device || "Demucs 已就绪")
      : (status.error || "未检测到运行环境");
  }

  const uvr = enginesStatus.uvr || {};
  const uvrItem = document.querySelector('.engine-item[data-engine="uvr"]');
  if (uvrItem) {
    uvrItem.querySelector(".dot").classList.toggle("ok", Boolean(uvr.available));
    const stateEl = uvrItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(uvr.available));
    const uvrGpu = Boolean(uvr.cuda || uvr.onnx_cuda);
    stateEl.textContent = uvr.available ? (uvrGpu ? "GPU 就绪" : "就绪") : "可选";
    uvrItem.querySelector(".engine-desc").textContent = uvr.available
      ? `MDX · RoFormer${uvr.version ? ` · ${uvr.version}` : ""}${uvrGpu ? " · GPU" : " · CPU"}`
      : (uvr.error || "MDX · VR · RoFormer");
  }

  const pymss = enginesStatus.pymss || {};
  const pymssItem = document.querySelector('.engine-item[data-engine="pymss"]');
  if (pymssItem) {
    pymssItem.querySelector(".dot").classList.toggle("ok", Boolean(pymss.available));
    const stateEl = pymssItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(pymss.available));
    stateEl.textContent = pymss.available ? (pymss.cuda ? "GPU 就绪" : "就绪") : "可选";
    pymssItem.querySelector(".engine-desc").textContent = pymss.available
      ? `官方模型目录${pymss.version ? ` · ${pymss.version}` : ""}${pymss.cuda ? " · GPU" : " · CPU"}`
      : (pymss.error || "官方模型目录 · SOTA 合集");
  }
}

function updateTaskUI() {
  const box = $("taskBox");
  if (!box) return;
  if (!separationTask) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");

  const fill = $("taskFill");
  const message = $("taskMessage");
  const log = $("taskLog");
  const statusEl = $("taskStatus");
  const pctEl = $("taskPct");
  const progress = Math.round((separationTask.progress || 0) * 100);
  if (fill) fill.style.width = `${progress}%`;
  if (pctEl) pctEl.textContent = `${progress}%`;
  const downloading = separationTaskKind === "download";
  const labels = {
    queued: "排队中",
    running: downloading ? "下载模型" : "分离中",
    cancelling: "取消中",
    cancelled: "已取消",
    done: "完成",
    error: "失败",
  };
  if (statusEl) {
    statusEl.textContent = labels[separationTask.status] || separationTask.status;
    statusEl.className = `sep-task-state is-${separationTask.status}`;
  }
  if (message) {
    message.textContent = separationTask.message || labels[separationTask.status] || separationTask.status;
  }
  if (log) log.textContent = separationTask.log || "等待分离输出…";

  const running = ["queued", "running", "cancelling"].includes(separationTask.status);
  const button = $("btnSeparate");
  if (button) {
    const engineId = normalizeEngine(separationOptions.engine);
    const ready = enginesStatus && enginesStatus[engineId] && enginesStatus[engineId].available;
    // AI 处理分类里的降噪 / 去混响沿用同一个任务按钮，文案跟着分类走
    const idleLabel = aiCategory && !isSeparationCategory(aiCategory)
      ? "开始处理"
      : "分离并创建子轨";
    button.disabled = running || !ready || !separationOptions.model;
    button.textContent = running
      ? (downloading ? `下载模型 ${progress}%…` : `${idleLabel === "开始处理" ? "处理" : "分离"}中…`)
      : idleLabel;
  }
}

function separationClipOptionHtml(clip, track) {
  const asset = state.assetMap.get(clip.asset_id);
  const index = state.tracks.indexOf(track);
  const color = TRACK_COLORS[((index % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
  const duration = Math.max(0, (clip.src_out || 0) - (clip.src_in || 0));
  return `
    <button type="button" class="sep-clip-option" data-sep-clip="${clip.id}">
      <span class="sep-clip-dot" style="--track-color:${color}"></span>
      <span class="sep-clip-main">
        <span class="sep-clip-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-clip-meta">${escapeHtml(track.name)} · ${formatDuration(duration)}</span>
      </span>
      <span class="sep-clip-go">选择</span>
    </button>`;
}

// ---------------------------------------------------------------------------
// AI 处理 · 分类面板
// 分类首页 -> 每个分类的专用界面（选引擎 / 方式 / 模型）。
// 处理列表只显示已下载模型；没有可用模型时，给出明确的模型管理入口。
// ---------------------------------------------------------------------------

const AI_CATEGORIES = [
  {
    id: "separate",
    title: "人声 / 伴奏分离",
    desc: "把歌曲分成独立的人声与伴奏轨道",
    hint: "固定分轨输出 · 自动创建子轨",
  },
  {
    id: "vocals",
    title: "人声拆分",
    desc: "主唱 / 和声 / 伴唱",
    hint: "把已唱的人声再拆成两条推子",
  },
  {
    id: "instrumental",
    title: "伴奏拆分",
    desc: "继续拆分鼓、贝斯、吉他等伴奏乐器",
    hint: "多轨 / 分乐器模型",
  },
  {
    id: "denoise",
    title: "AI 降噪",
    desc: "环境噪声、底噪、电流声",
    hint: "DeepFilterNet 或降噪模型",
  },
  {
    id: "dereverb",
    title: "去混响",
    desc: "空间残响、房间反射",
    hint: "UVR / PyMSS 去混响模型",
  },
  {
    id: "master",
    title: "母带",
    desc: "参考母带匹配 / 响度对齐",
    hint: "Matchering 参考母带",
  },
  {
    id: "lyrics",
    title: "歌词识别",
    desc: "人声转文字并自动对齐时间轴",
    hint: "faster-whisper 本地识别",
  },
];

// null 表示停留在分类首页
let aiCategory = null;
const aiCategoryState = {
  vocals: { model: "", engine: "", engineChosen: false },
  denoise: { engine: "", engineChosen: false },
  dereverb: { engine: "", engineChosen: false },
};
let aiMasterMode = "reference";
let aiLoudnessTarget = -14;

function aiCategoryInfo(id) {
  return AI_CATEGORIES.find((item) => item.id === id) || AI_CATEGORIES[0];
}

function isSeparationCategory(id) {
  return id === "separate" || id === "instrumental";
}

// 引擎是否就绪 + 用 GPU 还是 CPU
function aiEngineState(id) {
  if (!enginesStatus) return { available: false, text: "检测中", gpu: false };
  if (id === "deepfilter") {
    const status = enginesStatus.denoise || {};
    return {
      available: Boolean(status.available),
      text: status.available ? "就绪" : "未安装",
      gpu: false,
      error: status.error || "",
    };
  }
  if (id === "matchering") {
    const status = enginesStatus.mastering || {};
    return {
      available: Boolean(status.available),
      text: status.available ? "就绪" : "未安装",
      gpu: false,
      error: status.error || "",
    };
  }
  const status = enginesStatus[id] || {};
  const gpu = id === "uvr" ? Boolean(status.cuda || status.onnx_cuda) : Boolean(status.cuda);
  return {
    available: Boolean(status.available),
    text: status.available ? (gpu ? "GPU" : "CPU") : "不可用",
    gpu,
    error: status.error || "",
  };
}

function aiEngineLabel(id) {
  if (id === "deepfilter") return "DeepFilterNet";
  if (id === "matchering") return "Matchering";
  if (id === "uvr") return "UVR / MDX";
  if (id === "pymss") return "PyMSS";
  return "Demucs";
}

function aiModelCatalogSummary(id) {
  const engine = enginesStatus && enginesStatus[id];
  if (!engine) return "模型状态未知";
  const models = (engine.models || []).filter((model) => model && model.id && model.supported !== false);
  const cached = downloadedSeparationModels(models).length;
  const catalog = fullCatalogState[id];
  if (id === "demucs" || (catalog && catalog.loaded)) {
    return `${cached} / ${models.length} 个已下载`;
  }
  if (catalog && catalog.loading) return "正在统计本机模型…";
  if (catalog && catalog.error) return `目录读取失败 · ${cached} 个已知模型`;
  return `${cached} 个已知模型已下载`;
}

// 模型归到哪个分类：分组 + 模型名一起判断（去混响 / 降噪 / 人声拆分 / 分离）
function aiModelMatches(category, model) {
  return modelCategory(model) === category;
}

// 分类下可用的模型（已下载的排前面）
function aiCategoryModels(category, engineId) {
  const out = [];
  const modelGroup = isSeparationCategory(category) ? "separate" : category;
  const engines = engineId
    ? [engineId]
    : modelGroup === "separate" ? ["demucs", "uvr", "pymss"] : ["uvr", "pymss"];
  engines.forEach((id) => {
    const engine = enginesStatus && enginesStatus[id];
    if (!engine || !engine.available) return;
    (engine.models || []).forEach((model) => {
      if (!model || !model.id || model.supported === false) return;
      const classification = modelCategory(model);
      if (
        !aiModelMatches(modelGroup, model)
        && !(isSeparationCategory(category) && classification === "other")
      ) return;
      if (out.some((item) => item.id === model.id && item.engine === id)) return;
      out.push({ ...model, engine: id });
    });
  });
  const filtered = isSeparationCategory(category)
    ? modelsForSeparationCategory(out, category)
    : out;
  filtered.sort((a, b) => Number(Boolean(b.cached || b.reused_from))
    - Number(Boolean(a.cached || a.reused_from)));
  return filtered;
}

function aiCatalogPending(engineIds) {
  return engineIds.some((id) => {
    if (!enginesStatus || !enginesStatus[id] || !enginesStatus[id].available || id === "demucs") return false;
    const entry = fullCatalogState[id];
    return Boolean(entry && !entry.loaded && !entry.error);
  });
}

function aiCatalogFailed(engineIds) {
  return engineIds.some((id) => Boolean(fullCatalogState[id] && fullCatalogState[id].error));
}

function aiCategoryStatus(categoryId) {
  if (!enginesStatus) return { text: "正在检测…", ok: false };
  if (isSeparationCategory(categoryId)) {
    if (aiCatalogPending(["uvr", "pymss"])) return { text: "正在统计本机模型", ok: true };
    const models = aiCategoryModels(categoryId);
    const ready = new Set(models
      .filter((model) => enginesStatus[model.engine] && enginesStatus[model.engine].available)
      .map((model) => model.engine));
    const cached = downloadedSeparationModels(models).length;
    if (aiCatalogFailed(["uvr", "pymss"])) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    if (!ready.size) {
      return { text: models.length ? "需要安装引擎" : "暂无兼容模型", ok: false };
    }
    return cached
      ? { text: `${ready.size} 个引擎 · ${cached} 个已下载模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "vocals") {
    const ready = ["uvr", "pymss"].filter((id) => enginesStatus[id] && enginesStatus[id].available);
    if (!ready.length) return { text: "需要安装 UVR 或 PyMSS", ok: false };
    if (aiCatalogPending(["uvr", "pymss"])) return { text: "正在统计本机模型", ok: true };
    const models = vocalModelsFromEngines(enginesStatus, vocalSplitModels());
    const cached = downloadedSeparationModels(models).length;
    if (aiCatalogFailed(["uvr", "pymss"])) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    return cached
      ? { text: `已下载 ${cached} 个模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "denoise") {
    if (aiCatalogPending(["uvr", "pymss"])) {
      return { text: aiEngineState("deepfilter").available ? "DeepFilterNet 就绪 · 正在统计模型" : "正在统计本机模型", ok: true };
    }
    const cached = downloadedSeparationModels(aiCategoryModels("denoise")).length;
    if (aiCatalogFailed(["uvr", "pymss"]) && !aiEngineState("deepfilter").available) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    if (aiEngineState("deepfilter").available) {
      return { text: `DeepFilterNet 就绪 · ${cached} 个模型已下载`, ok: true };
    }
    return cached
      ? { text: `已下载 ${cached} 个降噪模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "dereverb") {
    if (aiCatalogPending(["uvr", "pymss"])) return { text: "正在统计本机模型", ok: true };
    const cached = downloadedSeparationModels(aiCategoryModels("dereverb")).length;
    if (aiCatalogFailed(["uvr", "pymss"])) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    return cached
      ? { text: `已下载 ${cached} 个去混响模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "master") {
    return aiEngineState("matchering").available
      ? { text: "Matchering 就绪", ok: true }
      : { text: "需要安装母带工具", ok: false };
  }
  if (categoryId === "lyrics") {
    const status = (enginesStatus && enginesStatus.transcribe) || {};
    return status.available
      ? { text: "faster-whisper 就绪", ok: true }
      : { text: "需要安装识别工具", ok: false };
  }
  return { text: "", ok: false };
}

function aiBackHtml(title) {
  return `
    <div class="ai-back">
      <button type="button" class="mini" data-ai-back>← 分类</button>
      <span class="ai-back-title">${escapeHtml(title)}</span>
      <a class="sep-link" href="./tools.html" target="_blank" rel="noopener">工具与模型</a>
    </div>`;
}

function bindAiBack(box) {
  const back = box.querySelector("[data-ai-back]");
  if (back) {
    back.addEventListener("click", () => {
      aiCategory = null;
      renderSeparatePanel();
    });
  }
}

// 任务进展时刷新 AI 处理界面（停在分类首页时不打扰）
function refreshAiPanel() {
  const box = $("separator");
  if (!box || box.classList.contains("hidden") || !aiCategory) return;
  renderSeparatePanel();
}

// 当前处理对象（片段）的上下文条
function aiClipContextHtml(clip) {
  const asset = state.assetMap.get(clip.asset_id);
  const track = findTrackOfClip(clip.id);
  const trackIndex = track ? state.tracks.indexOf(track) : 0;
  const color = TRACK_COLORS[((trackIndex % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
  const length = Math.max(0, (clip.src_out || 0) - (clip.src_in || 0));
  return `
    <div class="sep-context">
      <span class="sep-context-dot" style="--track-color:${color}"></span>
      <span class="sep-context-main">
        <span class="sep-context-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-context-meta">${escapeHtml(track ? track.name : "未知轨道")} · ${formatDuration(length)} · 原始素材不会被覆盖</span>
      </span>
      <button type="button" id="btnAiChangeClip" class="mini">更换</button>
    </div>
    ${separationShowPicker
      ? `<div class="sep-clip-list sep-clip-list-inline">
          ${separationClipChoices(state.tracks).map(({ clip: item, track: itemTrack }) => separationClipOptionHtml(item, itemTrack)).join("")}
        </div>`
      : ""}`;
}

function bindAiClipContext(box) {
  const change = $("btnAiChangeClip");
  if (change) {
    change.addEventListener("click", () => {
      separationShowPicker = !separationShowPicker;
      renderSeparatePanel();
    });
  }
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
      renderSeparatePanel();
    });
  });
}

// 引擎选择卡（带就绪状态）
function aiEngineCard(id, active) {
  const status = aiEngineState(id);
  const baseDesc = {
    deepfilter: "内置 AI 降噪 · 无需模型",
    matchering: "参考音频母带匹配",
    uvr: "MDX · RoFormer · 模型最全",
    pymss: "PyMSS 官方模型目录 · SOTA 合集",
    demucs: "四轨 · 鼓/贝斯/人声/其他",
  }[id] || "";
  const desc = ["uvr", "pymss", "demucs"].includes(id)
    ? `${baseDesc} · ${aiModelCatalogSummary(id)}`
    : baseDesc;
  return `
    <button type="button" class="sep-engine ${active ? "active" : ""} ${status.available ? "" : "is-off"}"
      data-ai-engine="${id}" title="${escapeHtml(status.available ? desc : (status.error || desc))}">
      <span class="sep-engine-top">
        <span class="sep-engine-name">${escapeHtml(aiEngineLabel(id))}</span>
        <span class="sep-pill ${status.available ? "ok" : "off"}">${escapeHtml(status.text)}</span>
      </span>
      <span class="sep-engine-desc">${escapeHtml(desc)}</span>
    </button>`;
}

// 模型行：只显示已下载 / 未下载；未下载给跳转工具页的下载入口
function aiModelRowHtml(model, selected, running) {
  const cached = Boolean(model.cached || model.reused_from);
  const spec = separationModelSpec(model) || model.id;
  const size = model.size ? formatBytes(model.size) : "";
  return `
    <div class="ai-model-row ${selected ? "active" : ""} ${cached ? "is-cached" : ""}">
      <button type="button" class="ai-model-pick" data-ai-model="${escapeHtml(model.id)}"
        data-ai-model-engine="${escapeHtml(model.engine)}" ${running ? "disabled" : ""}
        title="${escapeHtml(model.desc || model.label || model.id)}">
        <span class="ai-model-main">
          <span class="ai-model-name">${escapeHtml(separationModelTitle(model))}</span>
          <span class="ai-model-meta">${escapeHtml([aiEngineLabel(model.engine), spec, size].filter(Boolean).join(" · "))}</span>
        </span>
        <span class="model-badge ok">${model.reused_from ? "本机复用" : "已下载"}</span>
      </button>
    </div>`;
}

// 分类首页
function renderAiHome(box) {
  if (enginesStatus) {
    ensureFullCatalog("uvr");
    ensureFullCatalog("pymss");
  }
  const cards = AI_CATEGORIES.map((category) => {
    const status = aiCategoryStatus(category.id);
    return `
      <button type="button" class="ai-cat" data-ai-cat="${category.id}">
        <span class="ai-cat-top">
          <span class="ai-cat-title">${escapeHtml(category.title)}</span>
          <span class="sep-pill ${status.ok ? "ok" : "off"}">${escapeHtml(status.text)}</span>
        </span>
        <span class="ai-cat-desc">${escapeHtml(category.desc)}</span>
        <span class="ai-cat-hint">${escapeHtml(category.hint)}</span>
      </button>`;
  }).join("");
  const clip = findClip(state.selection);
  box.innerHTML = `
    <div class="ai-home">
      <div class="ai-home-head">
        <div class="ai-home-title">AI 处理</div>
        <p class="ai-home-desc">先选处理类型，再选择已下载模型；需要更多模型时可前往工具页下载。</p>
      </div>
      <div class="ai-cat-grid">${cards}</div>
      <div class="ai-home-foot">${clip
        ? `当前片段：<b>${escapeHtml(clip.name || "未命名片段")}</b>，进入分类后可直接开始。`
        : "先在时间线上选中一个音频片段，处理只读取原始素材并生成新文件。"}</div>
    </div>`;
  box.querySelectorAll("[data-ai-cat]").forEach((element) => {
    element.addEventListener("click", () => {
      aiCategory = element.dataset.aiCat;
      renderSeparatePanel();
      if (!enginesStatus) {
        ensureEngines()
          .then(() => {
            updateEngineList();
            if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
          })
          .catch(() => {});
      }
    });
  });
  if (!enginesStatus) {
    ensureEngines()
      .then(() => {
        updateEngineList();
        if (!$("separator").classList.contains("hidden") && !aiCategory) renderSeparatePanel();
      })
      .catch(() => {});
  }
}

// 分类子界面调度
function renderAiTool(box, categoryId) {
  const category = aiCategoryInfo(categoryId);
  const clip = findClip(state.selection);
  if (!enginesStatus) {
    box.innerHTML = `${aiBackHtml(category.title)}
      <div class="sep-loading"><span class="sep-spinner"></span>正在检测处理引擎…</div>`;
    bindAiBack(box);
    ensureEngines()
      .then(() => {
        updateEngineList();
        if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
      })
      .catch((error) => {
        box.innerHTML = `${aiBackHtml(category.title)}
          <div class="empty">检测失败：${escapeHtml(error.message)}</div>`;
        bindAiBack(box);
      });
    return;
  }
  if (!clip) {
    renderSeparateEmpty(box, categoryId);
    return;
  }
  if (categoryId === "master") renderAiMaster(box, clip, category);
  else if (categoryId === "vocals") renderAiVocals(box, clip, category);
  else if (categoryId === "lyrics") renderAiLyrics(box, clip, category);
  else renderAiModelTool(box, clip, category);
}

// 歌词识别（faster-whisper）：选中片段 → 逐句转写到当前歌词轨
const lyricsToolState = {
  model: "small",
  language: "auto",
  running: false,
  lastCount: 0,
  lastClipId: "",
};

function renderAiLyrics(box, clip, category) {
  const status = (enginesStatus && enginesStatus.transcribe) || {};
  const available = Boolean(status.available);
  const running = lyricsToolState.running;
  const lane = activeLyricLane();
  const models = [
    ["base", "base · 最快"],
    ["small", "small · 均衡"],
    ["medium", "medium · 更准"],
    ["large-v3", "large-v3 · 最准"],
  ];
  const languages = [
    ["auto", "自动检测"],
    ["zh", "中文"],
    ["en", "English"],
    ["ja", "日本語"],
  ];
  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}
    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        <div class="sep-engine ${available ? "active" : "is-off"}" title="${escapeHtml(status.error || "本地 faster-whisper 识别，不上传音频")}">
          <span class="sep-engine-top">
            <span class="sep-engine-name">faster-whisper</span>
            <span class="sep-pill ${available ? "ok" : "off"}">${available ? "就绪" : "未安装"}</span>
          </span>
          <span class="sep-engine-desc">OpenAI Whisper · CTranslate2 本地推理</span>
        </div>
      </div>
    </div>
    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">模型</span>
        <select id="aiLyricsModel" class="tempo-sig" ${running ? "disabled" : ""} title="模型越大越准，首次使用会在本地下载">
          ${models.map(([id, label]) => `<option value="${id}" ${lyricsToolState.model === id ? "selected" : ""}>${label}</option>`).join("")}
        </select>
        <span class="sep-inline-label">语言</span>
        <select id="aiLyricsLanguage" class="tempo-sig" ${running ? "disabled" : ""}>
          ${languages.map(([id, label]) => `<option value="${id}" ${lyricsToolState.language === id ? "selected" : ""}>${label}</option>`).join("")}
        </select>
      </div>
      <div class="ai-note">识别选中片段的人声，按句写出时间码并追加到当前歌词轨「${escapeHtml(lane.name || "歌词")}」；完成后可以回时间线拖动歌词块微调。</div>
      ${lyricsToolState.lastCount && lyricsToolState.lastClipId === clip.id
        ? `<div class="ai-note ok">上次识别：已写入 ${lyricsToolState.lastCount} 句歌词。</div>`
        : ""}
    </div>
    <div class="sep-actions">
      <button id="btnAiLyricsRun" class="primary sep-run" ${available && !running ? "" : "disabled"}>
        ${running ? "识别中…" : available ? "开始识别歌词" : "faster-whisper 未安装"}
      </button>
      ${running ? '<span class="ai-note">后台识别中，可以继续编辑其他片段。</span>' : ""}
      ${available ? "" : '<a class="sep-link" href="./tools.html" target="_blank" rel="noopener">去工具页安装</a>'}
    </div>
    ${available ? "" : `<div class="sep-engine-error">${escapeHtml(status.error || "faster-whisper 未就绪：先在工具页下载安装歌词识别工具")}</div>`}
  `;
  bindAiBack(box);
  bindAiClipContext(box);
  const modelSelect = $("aiLyricsModel");
  if (modelSelect) {
    modelSelect.addEventListener("change", () => {
      lyricsToolState.model = modelSelect.value;
    });
  }
  const langSelect = $("aiLyricsLanguage");
  if (langSelect) {
    langSelect.addEventListener("change", () => {
      lyricsToolState.language = langSelect.value;
    });
  }
  const runButton = $("btnAiLyricsRun");
  if (runButton) runButton.addEventListener("click", () => runAiLyricsTranscription(clip.id));
}

async function runAiLyricsTranscription(clipId) {
  if (lyricsToolState.running) return;
  const clip = findClip(clipId);
  if (!clip) {
    setStatus("先选中一个音频片段，再识别歌词", "warn");
    return;
  }
  const projectId = state.activeProjectId;
  lyricsToolState.running = true;
  refreshAiPanel();
  setStatus("正在启动歌词识别…");
  try {
    const { task_id: taskId } = await api.transcribeClip(clipId, {
      model: lyricsToolState.model || "small",
      language: lyricsToolState.language === "auto" ? "" : lyricsToolState.language,
    });
    await pollUtilityTask(taskId, "歌词识别", async (result) => {
      if (state.activeProjectId !== projectId || !findClip(clipId)) {
        setStatus("项目已切换，歌词识别结果未写入", "warn");
        return;
      }
      const lines = (result && result.lines) || [];
      lyricsToolState.lastClipId = clipId;
      lyricsToolState.lastCount = lines.length;
      if (!lines.length) {
        setStatus("歌词识别完成，但没有识别到人声歌词", "warn");
        return;
      }
      const lane = activeLyricLane();
      lane.lines = (lane.lines || []).concat(lines);
      lane.lines.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      draw();
      await persistLyrics(true);
      setStatus(`已写入 ${lines.length} 句歌词到「${lane.name || "歌词"}」`, "ok");
    });
  } catch (error) {
    setStatus(`歌词识别失败：${error.message}`, "error");
  } finally {
    lyricsToolState.running = false;
    refreshAiPanel();
  }
}

// 引擎 + 处理方式 + 模型（降噪 / 去混响）
function renderAiModelTool(box, clip, category) {
  if (!aiCategoryState[category.id]) aiCategoryState[category.id] = { engine: "", engineChosen: false };
  const local = aiCategoryState[category.id];
  const isDenoise = category.id === "denoise";
  const engineOptions = isDenoise ? ["deepfilter", "uvr", "pymss"] : ["uvr", "pymss"];
  const cachedModelsFor = (id) => id === "deepfilter"
    ? []
    : downloadedSeparationModels(aiCategoryModels(category.id, id));
  const savedEngineAvailable = engineOptions.includes(local.engine);
  const savedEngineHasModels = savedEngineAvailable && cachedModelsFor(local.engine).length > 0;
  const engineId = savedEngineAvailable && (local.engineChosen || savedEngineHasModels)
    ? local.engine
    : isDenoise && aiEngineState("deepfilter").available
      ? "deepfilter"
      : engineOptions.find((id) => aiEngineState(id).available && cachedModelsFor(id).length > 0)
        || engineOptions.find((id) => aiEngineState(id).available)
        || engineOptions[0];
  local.engine = engineId;
  const running = Boolean(separationTask
    && ["queued", "running", "cancelling"].includes(separationTask.status));
  const engineStatus = aiEngineState(engineId);
  const mode = separationOptions.mode === "tracks" ? "tracks" : "remix";

  // DeepFilterNet 走内置工具，不挑模型
  if (engineId === "deepfilter") {
    box.innerHTML = `
      ${aiBackHtml(category.title)}
      ${aiClipContextHtml(clip)}
      <div class="sep-section">
        <div class="sep-section-head"><span>处理引擎</span></div>
        <div class="sep-engine-grid">
          ${engineOptions.map((id) => aiEngineCard(id, id === engineId)).join("")}
        </div>
      </div>
      <div class="sep-section sep-section-compact">
        <div class="ai-note">DeepFilterNet 是内置神经网络降噪，处理整段片段，不需要选模型。</div>
      </div>
      <div class="sep-actions">
        <button id="btnAiDeepfilter" class="primary sep-run" ${engineStatus.available ? "" : "disabled"}>
          ${engineStatus.available ? "开始降噪" : "DeepFilterNet 未安装"}
        </button>
        <a class="sep-link" href="./tools.html" target="_blank" rel="noopener">下载 / 安装工具</a>
      </div>
      <p class="sep-footnote">结果会替换片段的原始声音，原素材保留，可随时回退。</p>`;
    bindAiBack(box);
    bindAiClipContext(box);
    box.querySelectorAll("[data-ai-engine]").forEach((element) => {
      element.addEventListener("click", () => {
        local.engine = element.dataset.aiEngine;
        local.engineChosen = true;
        renderSeparatePanel();
      });
    });
    const runButton = $("btnAiDeepfilter");
    if (runButton) runButton.addEventListener("click", () => runAiDenoise(clip.id));
    return;
  }

  ensureFullCatalog(engineId);
  const allModels = aiCategoryModels(category.id, engineId);
  const models = downloadedSeparationModels(allModels);
  const selectedId = models.some((model) => model.id === local.model)
    ? local.model
    : (models[0] && models[0].id) || "";
  local.model = selectedId;
  const modelInfo = models.find((model) => model.id === selectedId) || null;
  const modelCached = Boolean(modelInfo && (modelInfo.cached || modelInfo.reused_from));
  const canRun = engineStatus.available && modelCached && !running;
  const engineCuda = engineId === "uvr"
    ? Boolean((enginesStatus.uvr || {}).cuda || (enginesStatus.uvr || {}).onnx_cuda)
    : Boolean((enginesStatus.pymss || {}).cuda);
  const device = engineCuda && separationOptions.device !== "cpu" ? "cuda" : "cpu";

  // 让任务栏 / 轮询使用与当前界面一致的引擎与模型
  separationOptions.engine = normalizeEngine(engineId);
  if (modelInfo) {
    separationOptions.modelByEngine[engineId] = modelInfo.id;
    separationOptions.model = modelInfo.id;
  }

  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}

    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">运算设备</span>
        <div class="seg seg-sm">
          <button type="button" class="seg-btn ${device === "cuda" ? "active" : ""}" data-ai-device="cuda" ${!engineCuda || running ? "disabled" : ""}>GPU</button>
          <button type="button" class="seg-btn ${device === "cpu" ? "active" : ""}" data-ai-device="cpu" ${running ? "disabled" : ""}>CPU</button>
        </div>
        <span class="sep-inline-note">${engineCuda ? "CUDA 可用" : "未检测到 GPU 加速"}</span>
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        ${engineOptions.map((id) => aiEngineCard(id, id === engineId)).join("")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>处理方式</span></div>
      <div class="sep-mode-grid">
        <button type="button" class="sep-mode ${mode === "remix" ? "active" : ""}" data-ai-mode="remix" ${running ? "disabled" : ""}>
          <span class="sep-mode-title">原地再平衡</span>
          <span class="sep-mode-desc">保持单片段，处理结果直接换到片段上</span>
        </button>
        <button type="button" class="sep-mode ${mode === "tracks" ? "active" : ""}" data-ai-mode="tracks" ${running ? "disabled" : ""}>
          <span class="sep-mode-title">输出到新轨道</span>
          <span class="sep-mode-desc">生成独立轨道，原片段保持不动</span>
        </button>
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>模型</span>
        <a class="sep-link" href="./tools.html?manage=1" target="_blank" rel="noopener">下载 / 管理模型</a>
      </div>
      <div class="ai-model-list">
        ${models.length
          ? models.map((model) => aiModelRowHtml(model, model.id === selectedId, running)).join("")
          : `<div class="empty">${fullCatalogState[engineId] && fullCatalogState[engineId].loading
            ? "正在读取模型目录并统计本机模型…"
            : "这个分类暂无已下载模型，请到工具与模型页下载后再回来处理。"}</div>`}
      </div>
      ${!models.length && !(fullCatalogState[engineId] && fullCatalogState[engineId].loading)
        ? '<div class="sep-actions"><a class="primary sep-run" href="./tools.html" target="_blank" rel="noopener">去下载模型</a></div>'
        : ""}
    </div>

    ${engineStatus.available ? "" : `<div class="sep-engine-error">${escapeHtml(engineStatus.error || "当前引擎未就绪，先到工具页安装")}</div>`}

    <div class="sep-task ${separationTask ? "" : "hidden"}" id="taskBox">
      <div class="sep-task-head">
        <span id="taskStatus" class="sep-task-state">等待中</span>
        <span id="taskPct" class="sep-task-pct">0%</span>
      </div>
      <div class="progress-bar"><div class="progress-fill" id="taskFill"></div></div>
      <div class="task-message" id="taskMessage"></div>
      <details class="sep-log">
        <summary>运行日志</summary>
        <pre class="command mini-command task-log" id="taskLog"></pre>
      </details>
    </div>

    <div class="sep-actions">
      <button id="btnSeparate" class="primary sep-run" ${canRun ? "" : "disabled"}>
        ${running ? "处理中…" : modelInfo ? "开始处理" : "暂无已下载模型"}
      </button>
      ${running ? '<button id="btnCancelSeparate" class="danger-outline sep-cancel">取消任务</button>' : ""}
    </div>
    <p class="sep-footnote">${running
      ? "任务在后台运行，可以继续编辑其他片段。"
      : "只读取原始素材，结果生成新文件。"}</p>
  `;

  bindAiBack(box);
  bindAiClipContext(box);
  box.querySelectorAll("[data-ai-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.engine = element.dataset.aiEngine;
      local.engineChosen = true;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-mode]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.mode = element.dataset.aiMode === "tracks" ? "tracks" : "remix";
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-model]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.model = element.dataset.aiModel;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-device]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.device = element.dataset.aiDevice === "cpu" ? "cpu" : "cuda";
      renderSeparatePanel();
    });
  });
  const runButton = $("btnSeparate");
  if (runButton) {
    runButton.addEventListener("click", () => {
      if (!canRun) {
        setStatus(
          engineStatus.available
            ? "模型还没下载，先到工具与模型页下载"
            : "处理引擎未就绪，先到工具页安装",
          "warn",
        );
        return;
      }
      startSeparation();
    });
  }
  const cancelButton = $("btnCancelSeparate");
  if (cancelButton) cancelButton.addEventListener("click", cancelSeparation);
  if (separationTask) updateTaskUI();
}

// 人声拆分：主唱 / 和声
function renderAiVocals(box, clip, category) {
  if (!aiCategoryState.vocals) aiCategoryState.vocals = { model: "", engine: "", engineChosen: false };
  const local = aiCategoryState.vocals;
  // 主唱 / 和声 模型分布在 UVR 与 PyMSS 的「卡拉 OK / 主唱和声」目录里，按引擎分开选
  const engineOptions = ["uvr", "pymss"].filter((id) => enginesStatus && enginesStatus[id]);
  const downloadedVocalModels = downloadedSeparationModels(
    vocalModelsFromEngines(enginesStatus, vocalSplitModels()),
  );
  const savedEngineAvailable = engineOptions.includes(local.engine);
  const savedEngineHasModels = savedEngineAvailable
    && downloadedVocalModels.some((model) => model.engine === local.engine);
  const engineId = savedEngineAvailable && (local.engineChosen || savedEngineHasModels)
    ? local.engine
    : engineOptions.find((id) => aiEngineState(id).available
      && downloadedVocalModels.some((model) => model.engine === id))
      || engineOptions.find((id) => aiEngineState(id).available)
      || engineOptions[0]
      || "uvr";
  local.engine = engineId;
  ensureFullCatalog("uvr");
  ensureFullCatalog("pymss");

  const allModels = vocalModelsFromEngines(enginesStatus, vocalSplitModels())
    .filter((model) => model.engine === engineId);
  const models = downloadedSeparationModels(allModels);
  if (!models.some((model) => model.id === local.model)) {
    const first = models[0];
    local.model = (first && first.id) || "";
  }
  const modelInfo = models.find((model) => model.id === local.model) || null;
  const modelCached = Boolean(modelInfo);
  const engineStatus = aiEngineState(engineId);
  const running = Boolean(vocalSplitTask
    && ["queued", "running", "cancelling"].includes(vocalSplitTask.status));
  const progress = Math.round(((vocalSplitTask && vocalSplitTask.progress) || 0) * 100);
  const remixStems = (clip.remix && Array.isArray(clip.remix.stems)) ? clip.remix.stems : [];
  const hasSplit = remixStems.some((stem) => stem.stem === "lead" || stem.stem === "backing");
  const canSplit = isVocalStemClip(clip)
    || remixStems.some((stem) => stem.stem === "vocals" || /人声/.test(String(stem.label || "")));
  const canRun = engineStatus.available && modelCached && canSplit && !running && !hasSplit;

  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}

    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        ${engineOptions.map((id) => aiEngineCard(id, id === engineId)).join("")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>模型</span>
        <a class="sep-link" href="./tools.html?manage=1" target="_blank" rel="noopener">下载 / 管理模型</a>
      </div>
      <div class="ai-model-list">
        ${models.length
          ? models.map((model) => `
          <div class="ai-model-row ${model.id === local.model ? "active" : ""} ${model.cached || model.reused_from ? "is-cached" : ""}">
            <button type="button" class="ai-model-pick" data-ai-vocal-model="${escapeHtml(model.id)}" ${running ? "disabled" : ""}>
              <span class="ai-model-main">
                <span class="ai-model-name">${escapeHtml(separationModelTitle(model))}</span>
                <span class="ai-model-meta">${escapeHtml(separationModelSpec(model) || model.group || "主唱 / 和声")}</span>
              </span>
              <span class="model-badge ok">${model.reused_from ? "本机复用" : "已下载"}</span>
            </button>
          </div>`).join("")
          : `<div class="empty">${fullCatalogState[engineId] && fullCatalogState[engineId].loading
            ? "正在读取模型目录并统计本机模型…"
            : "暂无已下载的人声拆分模型，请到工具与模型页下载。"}</div>`}
      </div>
      ${!models.length && !(fullCatalogState[engineId] && fullCatalogState[engineId].loading)
        ? '<div class="sep-actions"><a class="primary sep-run" href="./tools.html" target="_blank" rel="noopener">去下载模型</a></div>'
        : ""}
    </div>

    ${hasSplit
      ? '<div class="ai-note">这个片段已经是主唱 / 和声两条推子，去检查器里调节音量即可。</div>'
      : (canSplit ? "" : '<div class="ai-note warn">这个片段不是人声轨：先用「分离」得到人声，再做人声拆分。</div>')}
    ${engineStatus.available ? "" : `<div class="sep-engine-error">${escapeHtml(engineStatus.error || `${aiEngineLabel(engineId)} 未就绪，先到工具页安装`)}</div>`}

    ${running ? `
      <div class="sep-task">
        <div class="sep-task-head">
          <span class="sep-task-state">拆分中</span>
          <span class="sep-task-pct">${progress}%</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${progress}%"></div></div>
        <div class="task-message">${escapeHtml((vocalSplitTask && vocalSplitTask.message) || "处理中…")}</div>
      </div>` : ""}

    <div class="sep-actions">
      ${running
        ? '<button id="btnAiVocalCancel" class="danger-outline sep-cancel">取消任务</button>'
        : `<button id="btnAiVocalRun" class="primary sep-run" ${canRun ? "" : "disabled"}>拆分人声</button>`}
    </div>
    <p class="sep-footnote">拆分结果会并入这个片段的再平衡推子，变成「主唱 / 和声」两条。</p>
  `;

  bindAiBack(box);
  bindAiClipContext(box);
  box.querySelectorAll("[data-ai-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.engine = element.dataset.aiEngine;
      local.engineChosen = true;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-vocal-model]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.model = element.dataset.aiVocalModel;
      renderSeparatePanel();
    });
  });
  const runButton = $("btnAiVocalRun");
  if (runButton) {
    runButton.addEventListener("click", () => {
      if (!modelInfo) return;
      vocalSplitModelId = modelInfo.id;
      startVocalSplit(clip.id, modelInfo.id, engineId);
      renderSeparatePanel();
    });
  }
  const cancelButton = $("btnAiVocalCancel");
  if (cancelButton) cancelButton.addEventListener("click", cancelVocalSplitTask);
}

// 母带：参考音频匹配 / 目标响度对齐
function renderAiMaster(box, clip, category) {
  const matchering = aiEngineState("matchering");
  const mode = aiMasterMode === "loudness" ? "loudness" : "reference";
  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}

    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        ${aiEngineCard("matchering", true)}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>处理方式</span></div>
      <div class="sep-mode-grid">
        <button type="button" class="sep-mode ${mode === "reference" ? "active" : ""}" data-ai-master-mode="reference">
          <span class="sep-mode-title">参考母带</span>
          <span class="sep-mode-desc">选一首参考曲，对齐它的音色与动态</span>
        </button>
        <button type="button" class="sep-mode ${mode === "loudness" ? "active" : ""}" data-ai-master-mode="loudness">
          <span class="sep-mode-title">响度对齐</span>
          <span class="sep-mode-desc">只按目标 LUFS 调整整体电平</span>
        </button>
      </div>
    </div>

    ${mode === "reference" ? `
      <div class="sep-section sep-section-compact">
        <div class="ai-note">选择参考音频后，Matchering 会把当前片段匹配到参考曲的音色与响度。</div>
        <div class="sep-actions">
          <button id="btnAiMasterRef" class="primary sep-run" ${matchering.available ? "" : "disabled"}>
            ${matchering.available ? "选择参考音频并开始" : "Matchering 未安装"}
          </button>
          <a class="sep-link" href="./tools.html" target="_blank" rel="noopener">下载 / 安装工具</a>
        </div>
      </div>` : `
      <div class="sep-section sep-section-compact">
        <div class="sep-inline">
          <span class="sep-inline-label">目标响度</span>
          <input id="aiMasterLufs" class="ai-number" type="number" min="-30" max="-5" step="0.5" value="${aiLoudnessTarget}">
          <span class="sep-inline-note">LUFS（流媒体常用 -14 ~ -9）</span>
        </div>
        <div class="sep-actions">
          <button id="btnAiLoudness" class="primary sep-run" ${matchering.available ? "" : "disabled"}>对齐响度</button>
        </div>
      </div>`}

    ${matchering.available ? "" : `<div class="sep-engine-error">${escapeHtml(matchering.error || "Matchering 未就绪，先到工具页安装")}</div>`}
  `;

  bindAiBack(box);
  bindAiClipContext(box);
  box.querySelectorAll("[data-ai-master-mode]").forEach((element) => {
    element.addEventListener("click", () => {
      aiMasterMode = element.dataset.aiMasterMode;
      renderSeparatePanel();
    });
  });
  const refButton = $("btnAiMasterRef");
  if (refButton) refButton.addEventListener("click", () => startMastering(clip.id));
  const lufsInput = $("aiMasterLufs");
  if (lufsInput) {
    lufsInput.addEventListener("change", () => {
      const value = Number(lufsInput.value);
      if (!Number.isFinite(value)) return;
      aiLoudnessTarget = clamp(value, -30, -5);
      lufsInput.value = String(aiLoudnessTarget);
    });
  }
  const loudnessButton = $("btnAiLoudness");
  if (loudnessButton) {
    loudnessButton.addEventListener("click", async () => {
      const input = $("aiMasterLufs");
      const target = Number(input ? input.value : aiLoudnessTarget);
      if (!Number.isFinite(target) || target < -30 || target > -5) {
        setStatus("目标响度需在 -30 到 -5 LUFS 之间", "warn");
        return;
      }
      aiLoudnessTarget = target;
      loudnessButton.disabled = true;
      loudnessButton.textContent = "对齐中…";
      try {
        const result = await api.matchLoudness([clip.id], target);
        await refreshAfterEdit();
        const failed = result.failures.length;
        setStatus(
          failed
            ? `响度对齐失败：${result.failures[0].error}`
            : `已对齐到 ${target} LUFS`,
          failed ? "error" : "ok",
        );
      } catch (error) {
        setStatus(`响度对齐失败：${error.message}`, "error");
      } finally {
        if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
      }
    });
  }
}

function renderSeparateEmpty(box, categoryId = "separate") {
  const category = aiCategoryInfo(categoryId);
  const choices = separationClipChoices(state.tracks);
  const withBack = true;
  box.innerHTML = `
    ${withBack ? aiBackHtml(category.title) : ""}
    <div class="sep-empty">
      <div class="sep-empty-mark"><i class="ui-icon icon-waves"></i></div>
      <div class="sep-empty-title">先选择要处理的片段</div>
      <p class="sep-empty-desc">${escapeHtml(category.title)}作用于片段的原始素材。可以在时间线里点选，也可以从下面直接选一个。</p>
      ${choices.length
        ? `<div class="sep-clip-list">${choices.map(({ clip, track }) => separationClipOptionHtml(clip, track)).join("")}</div>`
        : '<div class="empty">时间线里还没有音频，先从素材库拖一段进来。</div>'}
    </div>`;
  bindAiBack(box);
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
      renderSeparatePanel();
    });
  });
}

function renderSeparatePanel() {
  const box = $("separator");
  if (!box) return;
  if (!aiCategory) {
    renderAiHome(box);
    return;
  }
  if (isSeparationCategory(aiCategory)) renderSeparationPanel(box);
  else renderAiTool(box, aiCategory);
}

// 「分离」分类的专用界面（沿用原有分离流程）
function renderSeparationPanel(box) {
  const category = aiCategoryInfo(aiCategory || "separate");
  const clip = findClip(state.selection);

  // 上一个片段的分离结果不应继续挂在当前片段下面
  if (
    separationTask
    && separationTaskClipId
    && (!clip || separationTaskClipId !== clip.id)
    && !["queued", "running", "cancelling"].includes(separationTask.status)
  ) {
    separationTask = null;
    separationTaskClipId = null;
  }

  if (!clip) {
    renderSeparateEmpty(box, aiCategory || "separate");
    return;
  }
  if (!enginesStatus) {
    box.innerHTML = `${aiBackHtml(category.title)}
      <div class="sep-loading"><span class="sep-spinner"></span>正在检测分离引擎…</div>`;
    bindAiBack(box);
    ensureEngines()
      .then(() => {
        updateEngineList();
        renderSeparatePanel();
      })
      .catch((error) => {
        box.innerHTML = `${aiBackHtml(category.title)}<div class="empty">检测失败：${escapeHtml(error.message)}</div>`;
        bindAiBack(box);
      });
    return;
  }

  const demucs = enginesStatus.demucs || {};
  const uvr = enginesStatus.uvr || {};
  const pymss = enginesStatus.pymss || {};
  const running = separationTask
    && ["queued", "running", "cancelling"].includes(separationTask.status);
  const engineIds = ["demucs", "uvr", "pymss"];
  const compatibleEngineIds = engineIds.filter((id) => {
    const availableEngine = enginesStatus[id];
    return availableEngine
      && modelsForSeparationCategory(availableEngine.models || [], aiCategory).length > 0;
  });
  const categoryEngineChosen = Boolean(separationOptions.categoryEngineChosen[aiCategory]);
  let engineId = normalizeEngine(
    separationOptions.categoryEngines[aiCategory] || separationOptions.engine,
  );
  const hasDownloadedCategoryModels = (id) => downloadedSeparationModels(
    modelsForSeparationCategory(enginesStatus[id].models || [], aiCategory),
  ).length > 0;
  const downloadedEngineId = compatibleEngineIds.find(hasDownloadedCategoryModels);
  if (
    compatibleEngineIds.length
    && (!compatibleEngineIds.includes(engineId)
      || (!categoryEngineChosen && !hasDownloadedCategoryModels(engineId) && downloadedEngineId))
  ) {
    engineId = downloadedEngineId || compatibleEngineIds[0];
  }
  separationOptions.categoryEngines[aiCategory] = engineId;
  separationOptions.engine = engineId;
  const engine = engineId === "uvr" ? uvr : engineId === "pymss" ? pymss : demucs;
  // 运行列表只暴露本机可用模型；未下载模型通过模型管理入口获取。
  const compatibleModels = modelsForSeparationCategory(engine.models || [], aiCategory);
  const models = downloadedSeparationModels(compatibleModels);
  const catalogEntry = fullCatalogState[engineId];
  ensureFullCatalog(engineId);

  let modelId = separationOptions.modelByEngine[engineId];
  if (!modelId || !models.some((item) => item.id === modelId)) {
    modelId = models.length ? models[0].id : "";
  }
  separationOptions.modelByEngine[engineId] = modelId;
  separationOptions.model = modelId;

  const engineCuda = engineId === "uvr"
    ? Boolean(uvr.cuda || uvr.onnx_cuda)
    : engineId === "pymss"
      ? Boolean(pymss.cuda)
      : Boolean(demucs.cuda);
  if (!engineCuda) separationOptions.device = "cpu";
  const device = engineCuda && separationOptions.device !== "cpu" ? "cuda" : "cpu";

  const modelInfo = models.find((item) => item.id === modelId) || null;
  const cacheHint = modelInfo && modelInfo.reused_from
    ? `复用本机已有模型：${modelInfo.reused_from}`
    : "模型已下载，不会重复下载。";
  const extraHint = modelId === "htdemucs_ft"
    ? "进度条显示 4 个模型合并后的总进度。"
    : "";

  const asset = state.assetMap.get(clip.asset_id);
  const track = findTrackOfClip(clip.id);
  const trackIndex = track ? state.tracks.indexOf(track) : 0;
  const trackColor = TRACK_COLORS[((trackIndex % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
  const clipLength = Math.max(0, (clip.src_out || 0) - (clip.src_in || 0));
  const groups = separationModelGroups(engineId, models);
  const modelSpec = models.find((item) => item.id === modelId);
  const stemCount = modelSpec
    ? separationOutputCount(modelSpec, engineId)
    : 0;

  const engineCard = (id, info) => {
    const available = Boolean(info.available);
    const gpu = id === "uvr" ? Boolean(info.cuda || info.onnx_cuda) : Boolean(info.cuda);
    const stateText = !available ? "不可用" : gpu ? "GPU" : "CPU";
    const baseDesc = id === "uvr"
      ? "MDX · RoFormer · 人声/伴奏"
      : id === "pymss"
        ? "PyMSS 官方模型目录 · SOTA 合集"
        : "四轨 · 鼓/贝斯/人声/其他";
    const desc = `${baseDesc} · ${aiModelCatalogSummary(id)}`;
    const label = id === "uvr" ? "UVR / MDX" : id === "pymss" ? "PyMSS" : "Demucs";
    return `
      <button type="button" class="sep-engine ${engineId === id ? "active" : ""} ${available ? "" : "is-off"}"
        data-engine="${id}" ${running ? "disabled" : ""} title="${escapeHtml(available ? desc : (info.error || desc))}">
        <span class="sep-engine-top">
          <span class="sep-engine-name">${label}</span>
          <span class="sep-pill ${available ? "ok" : "off"}">${stateText}</span>
        </span>
        <span class="sep-engine-desc">${escapeHtml(desc)}</span>
      </button>`;
  };

  const modelCard = (model, group) => {
    const active = model.id === modelId;
    const badge = `<span class="model-badge ${model.reused_from ? "reuse" : "ok"}">${model.reused_from ? "本机复用" : "已下载"}</span>`;
    const subgroup = group && group.subgroups ? group.subgroups.get(model) : "";
    const metaText = separationModelSpec(model) || model.id;
    return `
      <button type="button" class="model-card ${active ? "active" : ""}" data-model="${escapeHtml(model.id)}"
        data-search="${escapeHtml(`${model.id} ${model.label || ""} ${model.desc || ""} ${model.group || ""} ${separationModelSpec(model)}`.toLowerCase())}"
        ${running ? "disabled" : ""} title="${escapeHtml(model.desc || model.label || model.id)}">
        <span class="model-card-top">
          <span class="model-name">${escapeHtml(separationModelTitle(model))}</span>
          ${badge}
        </span>
        <span class="model-meta">${subgroup ? `<span class="model-cat-tag">${escapeHtml(subgroup)}</span>` : ""}${escapeHtml(metaText)}</span>
      </button>`;
  };

  const pickerHtml = separationShowPicker
    ? `<div class="sep-clip-list sep-clip-list-inline">
        ${separationClipChoices(state.tracks).map(({ clip: item, track: itemTrack }) => separationClipOptionHtml(item, itemTrack)).join("")}
      </div>`
    : "";

  box.innerHTML = `
    ${aiBackHtml(category.title)}
    <div class="sep-context">
      <span class="sep-context-dot" style="--track-color:${trackColor}"></span>
      <span class="sep-context-main">
        <span class="sep-context-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-context-meta">${escapeHtml(track ? track.name : "未知轨道")} · ${formatDuration(clipLength)} · 原始素材不会被覆盖</span>
      </span>
      <button type="button" id="btnSepChangeClip" class="mini">更换</button>
    </div>
    ${pickerHtml}

    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">运算设备</span>
        <div class="seg seg-sm">
          <button type="button" class="seg-btn ${device === "cuda" ? "active" : ""}" data-device="cuda" ${!engineCuda || running ? "disabled" : ""}>GPU</button>
          <button type="button" class="seg-btn ${device === "cpu" ? "active" : ""}" data-device="cpu" ${running ? "disabled" : ""}>CPU</button>
        </div>
        <span class="sep-inline-note">${engineCuda ? "CUDA 可用" : "未检测到 GPU 加速"}</span>
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>分离引擎</span></div>
      <div class="sep-engine-grid">
        ${(compatibleEngineIds.length ? compatibleEngineIds : ["demucs", "uvr", "pymss"])
          .map((id) => engineCard(id, id === "uvr" ? uvr : id === "pymss" ? pymss : demucs))
          .join("")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>已下载模型</span>
        <button type="button" id="btnRefreshCatalog" class="sep-link" ${engineId === "demucs" ? "disabled" : ""} title="强制刷新官方模型目录（重新读取模型列表）">刷新目录</button>
        <button type="button" id="btnScanModels" class="sep-link" ${running ? "disabled" : ""} title="重新扫描本机模型目录">重新扫描</button>
        <a class="sep-link" href="./tools.html?manage=1" target="_blank" rel="noopener" title="管理模型搜索目录：启用/停用、添加目录">管理目录</a>
        <a class="sep-link" href="./tools.html" target="_blank" rel="noopener" title="打开工具与模型下载页">下载模型</a>
      </div>
      <div class="sep-model-search-row">
        <input id="sepModelSearch" class="sep-model-search" type="search" autocomplete="off"
          placeholder="搜索 ${models.length} 个已下载模型：名称 / 文件名 / 分类"
          value="${escapeHtml(separationModelSearch)}">
        <span class="sep-model-loading ${catalogEntry && catalogEntry.loading ? "" : "hidden"}" id="sepModelLoading">加载完整目录…</span>
        ${catalogEntry && catalogEntry.error
          ? `<span class="sep-model-load-error" title="${escapeHtml(catalogEntry.error)}">目录加载失败</span>`
          : ""}
      </div>
      <div class="sep-model-list">
        ${groups.map((group) => `
          <div class="sep-model-group">
            <div class="sep-model-group-title${group.downloaded ? " is-downloaded" : ""}">${escapeHtml(group.title)} · ${group.models.length}</div>
            ${group.models.map((model) => modelCard(model, group)).join("")}
          </div>
        `).join("") || `<div class="empty">${catalogEntry && catalogEntry.loading
          ? "正在读取完整模型目录并统计已下载模型…"
          : `当前引擎没有已下载的${escapeHtml(category.title)}模型。`}</div>`}
      </div>
      <div class="sep-model-empty hidden" id="sepModelEmpty">没有匹配的模型（清空搜索可看全部）</div>
      <div class="sep-model-desc">
        <p>${escapeHtml((modelInfo && modelInfo.desc) || "选择模型后这里会显示用途与速度说明。")}</p>
        <p class="${modelInfo ? "is-ok" : "is-warn"}">${escapeHtml(modelInfo ? cacheHint : "尚无已下载模型")}</p>
        ${extraHint ? `<p>${escapeHtml(extraHint)}</p>` : ""}
      </div>
    </div>

    ${engine.available ? "" : `<div class="sep-engine-error">${escapeHtml(engine.error || "当前引擎未就绪")}</div>`}

    <div class="sep-task ${separationTask ? "" : "hidden"}" id="taskBox">
      <div class="sep-task-head">
        <span id="taskStatus" class="sep-task-state">等待中</span>
        <span id="taskPct" class="sep-task-pct">0%</span>
      </div>
      <div class="progress-bar"><div class="progress-fill" id="taskFill"></div></div>
      <div class="task-message" id="taskMessage"></div>
      <details class="sep-log">
        <summary>运行日志</summary>
        <pre class="command mini-command task-log" id="taskLog"></pre>
      </details>
    </div>

    <div class="sep-actions">
      ${modelId
        ? `<button id="btnSeparate" class="primary sep-run" ${!engine.available || running ? "disabled" : ""}>${running ? "分离中…" : "分离并创建子轨"}</button>`
        : `<a class="primary sep-run" href="./tools.html" target="_blank" rel="noopener">去下载模型</a>`}
      ${running ? '<button id="btnCancelSeparate" class="danger-outline sep-cancel">取消任务</button>' : ""}
    </div>
    <p class="sep-footnote">${running
      ? "任务在后台运行并创建子轨，可以继续编辑其他片段。"
      : category.id === "separate"
        ? "将输出人声与伴奏两条子轨，并放到所选片段所在主轨下；原始素材不会被覆盖。"
          : modelId
            ? `将输出 ${stemCount} 条乐器 / 声部分轨，并创建到所选主轨下的子轨。`
            : "选择多轨 / 分乐器模型后，结果会自动放到所选主轨下的新建子轨。"}</p>
  `;

  const changeClip = $("btnSepChangeClip");
  if (changeClip) {
    changeClip.addEventListener("click", () => {
      separationShowPicker = !separationShowPicker;
      renderSeparatePanel();
    });
  }
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      const next = normalizeEngine(element.dataset.engine);
      if (next !== engineId) separationModelSearch = "";
      separationOptions.categoryEngines[aiCategory] = next;
      separationOptions.categoryEngineChosen[aiCategory] = true;
      separationOptions.engine = next;
      separationModelScroll = 0;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-model]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.modelByEngine[engineId] = element.dataset.model;
      separationOptions.model = element.dataset.model;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-device]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.device = element.dataset.device === "cpu" ? "cpu" : "cuda";
      renderSeparatePanel();
    });
  });

  const modelList = box.querySelector(".sep-model-list");
  if (modelList) {
    modelList.scrollTop = separationModelScroll;
    modelList.addEventListener("scroll", () => {
      separationModelScroll = modelList.scrollTop;
    });
  }

  const sepSearchInput = $("sepModelSearch");
  if (sepSearchInput) {
    sepSearchInput.addEventListener("input", () => {
      separationModelSearch = sepSearchInput.value;
      filterSepModels(separationModelSearch);
    });
  }
  const refreshCatalogButton = $("btnRefreshCatalog");
  if (refreshCatalogButton) {
    refreshCatalogButton.addEventListener("click", () => {
      if (engineId === "demucs") return;
      refreshCatalogButton.disabled = true;
      refreshCatalogButton.textContent = "刷新中…";
      reloadFullCatalog(engineId);
    });
  }

  const scanModelsButton = $("btnScanModels");
  if (scanModelsButton) {
    scanModelsButton.addEventListener("click", async () => {
      scanModelsButton.disabled = true;
      scanModelsButton.textContent = "扫描中…";
      try {
        await api.scanModels();
        enginesStatus = await api.getEngines(true);
        updateEngineList();
        renderSeparatePanel();
        setStatus("已更新本地模型索引", "ok");
      } catch (error) {
        scanModelsButton.disabled = false;
        scanModelsButton.textContent = "重新扫描";
        setStatus(
          error.status === 404
            ? "后端服务还是旧版本，请重启 start.bat 后再扫描"
            : `扫描失败：${error.message}`,
          "error",
        );
      }
    });
  }
  const button = $("btnSeparate");
  if (button) button.addEventListener("click", startSeparation);
  const cancelButton = $("btnCancelSeparate");
  if (cancelButton) cancelButton.addEventListener("click", cancelSeparation);
  bindAiBack(box);

  if (separationModelSearch.trim()) filterSepModels(separationModelSearch);
  updateTaskUI();
}

async function downloadSepModel(engineId, modelId) {
  setStatus(`模型「${modelId}」尚未下载，正在下载…`);
  try {
    const result = await api.downloadModel(engineId, modelId);
    separationTaskKind = "download";
    separationTask = {
      id: result.task_id,
      status: "queued",
      progress: 0,
      message: "正在下载模型…",
      log: "",
      result: null,
    };
    separationShowPicker = false;
    renderSeparatePanel();
    await waitForTask(result.task_id, (task) => {
      separationTask = task;
      updateTaskUI();
    }, 400);
  } catch (error) {
    separationTaskKind = "separate";
    if (separationTask) {
      separationTask = { ...separationTask, status: "error", message: error.message };
      updateTaskUI();
    }
    setStatus(`模型下载失败：${error.message}`, "error");
    return false;
  }
  separationTaskKind = "separate";
  separationTask = null;
  const engine = enginesStatus && enginesStatus[engineId];
  const info = engine && (engine.models || []).find((item) => item.id === modelId);
  if (info) info.cached = true;
  renderSeparatePanel();
  ensureEngines(true)
    .then(() => {
      updateEngineList();
      if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
    })
    .catch(() => {});
  setStatus(`模型下载完成：${modelId}`, "ok");
  return true;
}

async function startSeparation() {
  const clip = findClip(state.selection);
  if (!clip) return;
  const sourceSeparation = isSeparationCategory(aiCategory);
  const idleButtonLabel = sourceSeparation ? "分离并创建子轨" : "开始处理";
  const runningButtonLabel = sourceSeparation ? "分离中…" : "处理中…";
  const engineId = normalizeEngine(separationOptions.engine);
  const engine = enginesStatus ? enginesStatus[engineId] : null;
  if (!engine || !engine.available) {
    const label = engineId === "uvr" ? "UVR" : engineId === "pymss" ? "PyMSS" : "Demucs";
    setStatus(`${label} 未就绪，请在工具页安装后再试`, "warn");
    return;
  }
  if (!separationOptions.model) {
    setStatus("请先选择一个分离模型", "warn");
    return;
  }

  const button = $("btnSeparate");
  // PyMSS 缺模型时先显式下载（带进度），下完再分离，不让 infer 在后台偷偷下
  if (pymssNeedsDownload(engineId, separationOptions.model, enginesStatus)) {
    if (button) {
      button.disabled = true;
      button.textContent = "下载模型中…";
    }
    const ready = await downloadSepModel(engineId, separationOptions.model);
    if (!ready) {
      if (button) {
        button.disabled = false;
        button.textContent = idleButtonLabel;
      }
      return;
    }
  }

  if (button) {
    button.disabled = true;
    button.textContent = runningButtonLabel;
  }
  const engineLabel = engineId === "uvr" ? "UVR" : engineId === "pymss" ? "PyMSS" : "Demucs";
  setStatus(sourceSeparation
    ? `正在启动 ${engineLabel} 分离并创建子轨…`
    : `正在启动 ${engineLabel} AI 处理任务…`);

  try {
    const result = await api.separate(clip.id, {
      engine: engineId,
      model: separationOptions.model,
      device: separationOptions.device,
      place: sourceSeparation ? true : separationOptions.place,
      mode: sourceSeparation ? "tracks" : separationOptions.mode,
    });
    separationTaskClipId = clip.id;
    separationShowPicker = false;
    separationTask = {
      id: result.task_id,
      status: result.cached ? "done" : "queued",
      progress: result.cached ? 1 : 0,
      message: result.cached ? "已复用上次分离结果" : "排队中…",
      log: "",
      result: null,
    };
    renderSeparatePanel();
    pollSeparation();
  } catch (error) {
    setStatus(`启动失败：${error.message}`, "error");
    if (button) {
      button.disabled = false;
      button.textContent = idleButtonLabel;
    }
  }
}

async function cancelSeparation() {
  if (!separationTask) return;
  try {
    await api.cancelTask(separationTask.id);
    setStatus("正在取消分离任务…", "warn");
  } catch (error) {
    setStatus(`取消失败：${error.message}`, "error");
  }
}

function pollSeparation() {
  clearTimeout(separationTimer);
  const tick = async () => {
    if (!separationTask) return;
    try {
      const task = await api.getTask(separationTask.id);
      separationTask = task;
      updateTaskUI();

      if (task.status === "done") {
        const count = task.result && task.result.assets ? task.result.assets.length : 0;
        const placed = task.result ? task.result.placed : 0;
        const mode = task.result ? task.result.mode : "tracks";
        const cached = Boolean(task.result && task.result.cached);
        await refreshAfterEdit();
        // 后台刷新模型缓存状态，不阻塞完成提示
        ensureEngines(true)
          .then(() => {
            updateEngineList();
            if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
          })
          .catch(() => {});
        renderSeparatePanel();
        // 降噪 / 去混响的分类界面上不强制跳到检查器，留在原界面看结果
        const fromSeparation = !aiCategory || isSeparationCategory(aiCategory);
        const taskLabel = aiCategory === "denoise"
          ? "降噪"
          : aiCategory === "dereverb"
            ? "去混响"
            : "分离";
        if (mode === "remix") {
          if (fromSeparation) {
            const inspectTab = document.querySelector('.tab[data-tab="inspect"]');
            if (inspectTab) inspectTab.click();
          }
          setStatus(
            cached
              ? `已复用上次${taskLabel}结果，没有重复处理`
              : (fromSeparation
                ? "分离完成：已生成原地再平衡片段，在检查器里调节各轨音量"
                : `${taskLabel}完成：结果已写回片段`),
            "ok",
          );
        } else {
          setStatus(
            cached
              ? `已复用上次分离结果，放入 ${placed} 条子轨`
              : `分离完成：新增 ${count} 条音轨${placed ? `，已放入 ${placed} 条子轨` : ""}`,
            "ok",
          );
        }
        return;
      }
      if (task.status === "cancelled") {
        setStatus("处理任务已取消", "warn");
        renderSeparatePanel();
        return;
      }
      if (task.status === "error") {
        setStatus(`处理失败：${task.message}`, "error");
        renderSeparatePanel();
        return;
      }
      separationTimer = setTimeout(tick, 900);
    } catch (error) {
      setStatus(`任务状态获取失败：${error.message}`, "error");
      separationTimer = setTimeout(tick, 1800);
    }
  };
  tick();
}

// 人声二级拆分：主唱 / 和声，结果直接并入原再平衡推子
async function startVocalSplit(clipId, model, engine = "uvr") {
  try {
    setStatus("正在启动人声拆分…");
    const result = await api.splitVocals(clipId, model, engine);
    vocalSplitTask = {
      id: result.task_id,
      status: "queued",
      message: "排队中…",
    };
    renderInspector();
    pollVocalSplit();
  } catch (error) {
    setStatus(`人声拆分失败：${error.message}`, "error");
  }
}

async function cancelVocalSplitTask() {
  if (!vocalSplitTask) return;
  try {
    await api.cancelTask(vocalSplitTask.id);
    setStatus("正在取消人声拆分…", "warn");
  } catch (error) {
    setStatus(`取消失败：${error.message}`, "error");
  }
}

function pollVocalSplit() {
  clearTimeout(vocalSplitTimer);
  const tick = async () => {
    if (!vocalSplitTask) return;
    try {
      const task = await api.getTask(vocalSplitTask.id);
      vocalSplitTask = task;
      if (task.status === "done") {
        vocalSplitTask = null;
        await refreshAfterEdit();
        ensureEngines(true).then(() => updateEngineList()).catch(() => {});
        const inspectTab = document.querySelector('.tab[data-tab="inspect"]');
        if (inspectTab) inspectTab.click();
        setStatus("主唱 / 和声拆分完成，现在可以在再平衡里分别调节", "ok");
        refreshAiPanel();
        return;
      }
      if (task.status === "cancelled") {
        vocalSplitTask = null;
        setStatus("人声拆分已取消", "warn");
        renderInspector();
        refreshAiPanel();
        return;
      }
      if (task.status === "error") {
        vocalSplitTask = null;
        setStatus(`人声拆分失败：${task.message}`, "error");
        renderInspector();
        refreshAiPanel();
        return;
      }
      setStatus(`人声拆分：${task.message || "处理中…"}`);
      renderInspector();
      refreshAiPanel();
      vocalSplitTimer = setTimeout(tick, 900);
    } catch (error) {
      setStatus(`人声拆分状态获取失败：${error.message}`, "error");
      vocalSplitTimer = setTimeout(tick, 1800);
    }
  };
  tick();
}

// ---------------------------------------------------------------------------
// 混音 / 再平衡
// ---------------------------------------------------------------------------

const mixerController = createMixerController({
  state,
  api,
  player,
  setStatus,
  setVolumeText,
  startInlineNumber,
  renderTrackHeaders,
  draw,
  escapeHtml,
});

function updateMixerFader(track) {
  mixerController.updateFader(track);
}

function stopMixerMeters() {
  mixerController.stopMeters();
}

function renderMixer() {
  mixerController.render();
}

function resetMixer() {
  return mixerController.reset();
}

// ---------------------------------------------------------------------------
// 播放控制
// ---------------------------------------------------------------------------

function reportSkippedPlaybackClips(result) {
  const skipped = result?.skippedClips || [];
  if (!skipped.length) return;
  const names = [...new Set(skipped.map((clip) => clip.name))];
  const shown = names.slice(0, 3).join("、");
  const remaining = names.length > 3 ? `，另有 ${names.length - 3} 段` : "";
  setStatus(
    `有 ${skipped.length} 段素材无法读取，已静音跳过：${shown}${remaining}。其余片段继续播放。`,
    "warn",
  );
}

async function togglePlay() {
  const end = projectEnd();
  if (end <= 0) {
    setStatus("时间线为空，先拖入音频素材", "warn");
    return;
  }
  if (player.playing) {
    const position = Math.min(player.currentTime(), end);
    player.stop();
    state.playhead = position;
    updatePlayButton();
    updateTimecode();
    draw();
    return;
  }

  try {
    if (state.playhead >= end - 0.01) state.playhead = 0;
    const result = await player.play(state.playhead, state);
    updatePlayButton();
    reportSkippedPlaybackClips(result);
    startTick();
  } catch (error) {
    setStatus(`播放失败：${error.message}`, "error");
  }
}

function stopPlayback() {
  player.stop();
  state.playhead = 0;
  updatePlayButton();
  updateTimecode();
  draw();
}

function startTick() {
  const generation = ++tickGeneration;
  const run = () => {
    if (generation !== tickGeneration || !player.playing) return;
    state.playhead = player.currentTime();
    const end = projectEnd();

    // 循环播放：有循环区间时按区间循环，没有时按整个工程循环
    const loopRange = currentLoopRange();
    const loopEndLimit = loopRange
      ? (end > 0 ? Math.min(loopRange.end, end) : loopRange.end)
      : end;
    if (state.loop && loopEndLimit > 0 && state.playhead >= loopEndLimit - 0.001) {
      const restartAt = loopRange
        ? Math.min(loopRange.start, Math.max(0, loopEndLimit - 0.05))
        : 0;
      state.playhead = restartAt;
      player.play(restartAt, state)
        .then((result) => {
          reportSkippedPlaybackClips(result);
          startTick();
        })
        .catch((error) => setStatus(`循环播放失败：${error.message}`, "error"));
      return;
    }

    if (state.playhead >= end - 0.001) {
      if (state.loop && end > 0) {
        state.playhead = 0;
        player.play(0, state)
          .then((result) => {
            reportSkippedPlaybackClips(result);
            startTick();
          })
          .catch((error) => setStatus(`循环播放失败：${error.message}`, "error"));
        return;
      }
      player.stop();
      state.playhead = end;
      updatePlayButton();
      updateTimecode();
      draw();
      return;
    }

    updateTimecode();
    // 先滚动/必要时重设虚拟窗口，再绘制，避免画布被清空后短暂黑屏
    autoScroll();
    draw();
    requestAnimationFrame(run);
  };
  requestAnimationFrame(run);
}

function autoScroll() {
  const mode = state.followMode || "page";
  if (mode === "off") return;
  // 用户刚手动滚动/缩放/平移时，短暂暂停自动跟随，避免和手动操作抢视口
  if (performance.now() < (state.followResumeAt || 0)) return;
  if (mode === "continuous") {
    // 连续跟随：播放头固定在视口正中，视口跟着走
    const span = timeline.width / Math.max(1, state.pxPerSec);
    timeline.setOrigin(state.playhead - span * 0.5);
    return;
  }
  // 翻页跟随：播放头离开视口才翻到下一屏
  ensureTimeVisible(state.playhead);
}

async function seek(seconds) {
  state.playhead = clamp(seconds, 0, Math.max(projectEnd(), state.viewDuration));
  updateTimecode();
  draw();
  if (player.playing) {
    try {
      const result = await player.play(state.playhead, state);
      reportSkippedPlaybackClips(result);
      startTick();
    } catch (error) {
      setStatus(`定位失败：${error.message}`, "error");
    }
  }
}

// 编辑后刷新时间线：播放中会短暂停下，然后用新音频从原位置继续
function pauseForChange() {
  if (!player.playing) return null;
  const position = player.currentTime();
  player.stop();
  state.playhead = Math.min(position, Math.max(0, projectEnd()));
  updatePlayButton();
  updateTimecode();
  draw();
  return state.playhead;
}

async function resumePlayback(position) {
  if (position === null) return;
  const end = projectEnd();
  if (end <= 0.01) {
    state.playhead = 0;
    updateTimecode();
    draw();
    return;
  }
  state.playhead = Math.min(position, Math.max(0, end - 0.01));
  try {
    const result = await player.play(state.playhead, state);
    updatePlayButton();
    reportSkippedPlaybackClips(result);
    startTick();
    updateTimecode();
    draw();
  } catch (error) {
    setStatus(`继续播放失败：${error.message}`, "error");
  }
}

async function refreshAfterEdit(options = { preserveView: true }) {
  const position = pauseForChange();
  await syncProject(options);
  await resumePlayback(position);
}

// ---------------------------------------------------------------------------
// 循环区间（头尾标记，对标 Cubase 的 Cycle 标记）
// 在时间尺上拖动两端把手调整范围；开启循环后播放/导出都可以只针对这个区间。
// ---------------------------------------------------------------------------

// 左右定位器（Cubase Locator）：始终存在，没设置过时都在 00:00
function currentLocators() {
  return locatorTimesOf(state);
}

// 循环区间 = 左定位器到右定位器；两者重合（或间隔不足 0.05s）时视为没有区间
function currentLoopRange() {
  const { left, right } = currentLocators();
  if (!(right - left >= 0.05)) return null;
  return { start: left, end: right };
}

// 定位器读数：单位和分段方式与播放头时间码一致
function locatorSegments(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  if (state.rulerUnit === "samples") {
    return [{ key: "samples", value: String(Math.round(value * sampleRate())), label: "采样点" }];
  }
  if (state.rulerUnit === "seconds") {
    const totalMs = Math.round(value * 1000);
    return [
      { key: "min", value: String(Math.floor(totalMs / 60000)).padStart(2, "0"), label: "分" },
      { key: "sec", value: String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0"), label: "秒" },
      { key: "ms", value: String(totalMs % 1000).padStart(3, "0"), label: "毫秒" },
    ];
  }
  const parts = positionParts(value);
  const beatIndex = Math.floor(parts.beatFraction);
  return [
    { key: "bar", value: String(parts.bar), label: "小节" },
    { key: "beat", value: String(Math.min(beatsPerBar(), beatIndex + 1)), label: "拍" },
    { key: "sixteenth", value: String(Math.round((parts.beatFraction - beatIndex) * 4) % 4), label: "十六分音符" },
  ];
}

function renderLocatorSegments(element, side, seconds) {
  if (!element || element.querySelector('.locator-seg[contenteditable="true"]')) return;
  const segments = locatorSegments(seconds);
  const sideLabel = side === "left" ? "左" : "右";
  const separator = state.rulerUnit === "seconds" ? [":", "."] : [".", "."];
  const html = segments.map((segment, index) => {
    const sep = index ? `<span class="locator-sep">${separator[index - 1]}</span>` : "";
    return `${sep}<span class="locator-seg locator-${segment.key}" data-locator-seg="${segment.key}" role="button" tabindex="0" aria-label="编辑${sideLabel}定位器${segment.label}" title="${segment.label}">${escapeHtml(segment.value)}</span>`;
  }).join("");
  const suffix = state.rulerUnit === "samples" ? '<span class="locator-sep">smp</span>' : "";
  const content = html + suffix;
  if (element.innerHTML !== content) element.innerHTML = content;
  element.dataset.unit = state.rulerUnit;
  element.dataset.value = String(seconds);
}

function updateLocatorReadout() {
  const box = $("locatorReadout");
  if (!box) return;
  const { left, right } = currentLocators();
  const leftEl = $("locatorLTime");
  const rightEl = $("locatorRTime");
  renderLocatorSegments(leftEl, "left", left);
  renderLocatorSegments(rightEl, "right", right);
  if (leftEl) leftEl.title = `点击编辑左定位器（${RULER_UNIT_LABELS[state.rulerUnit]}）`;
  if (rightEl) rightEl.title = `点击编辑右定位器（${RULER_UNIT_LABELS[state.rulerUnit]}）`;
  box.classList.toggle("has-range", Boolean(currentLoopRange()));
  const leftBtn = $("locatorL");
  const rightBtn = $("locatorR");
  if (leftBtn) leftBtn.title = `左定位器 L = ${formatTimecode(left)} · 点击把播放头跳到这里`;
  if (rightBtn) rightBtn.title = `右定位器 R = ${formatTimecode(right)} · 点击把播放头跳到这里`;
}

function commitLocatorValue(side, value) {
  const locators = currentLocators();
  let adjustedOther = false;
  if (side === "left") {
    state.loopStart = value;
    state.loopEnd = Math.max(value, locators.right);
    adjustedOther = value > locators.right;
  } else {
    state.loopEnd = value;
    state.loopStart = Math.min(value, locators.left);
    adjustedOther = value < locators.left;
  }
  saveLoopRange();
  draw();
  const label = side === "left" ? "左" : "右";
  setStatus(
    adjustedOther
      ? `已更新${label}定位器，并同步调整另一端以保持顺序`
      : `已更新${label}定位器`,
    "ok",
  );
}

function startLocatorEdit(side, segment) {
  const key = segment?.dataset.locatorSeg;
  if (!key) return;
  const initial = segment.textContent.trim();
  startInlineRename(segment, initial, (raw) => {
    const value = Number(String(raw).replace(/[^\d.-]/g, ""));
    if (!Number.isFinite(value)) {
      setStatus("定位器格式无法识别，请按当前时间轴单位输入", "warn");
      updateLocatorReadout();
      return;
    }
    commitLocatorValue(side, replacePositionSegment(currentLocators()[side], key, value));
  });
}

function bindLocatorEditor(side) {
  const element = $(side === "left" ? "locatorLTime" : "locatorRTime");
  if (!element) return;
  element.addEventListener("click", (event) => {
    const segment = event.target.closest(".locator-seg");
    if (!segment || !element.contains(segment)) return;
    event.stopPropagation();
    startLocatorEdit(side, segment);
  });
  element.addEventListener("keydown", (event) => {
    const segment = event.target.closest(".locator-seg");
    if (!segment || !element.contains(segment) || segment.isContentEditable) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.stopPropagation();
    event.preventDefault();
    startLocatorEdit(side, segment);
  });
}

function loopRangeStorageKey(projectId) {
  return `musicx.loopRange.${projectId ?? "default"}`;
}

function loadLoopRange(projectId) {
  // 没存过时两个定位器都叠在 00:00（和 Cubase 初始状态一致）
  state.loopStart = 0;
  state.loopEnd = 0;
  try {
    const raw = JSON.parse(localStorage.getItem(loopRangeStorageKey(projectId)) || "null");
    if (Array.isArray(raw) && raw.length === 2) {
      const start = Number(raw[0]);
      const end = Number(raw[1]);
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end >= start) {
        state.loopStart = start;
        state.loopEnd = end;
      }
    }
  } catch (error) {
    // 隐私模式下忽略读取失败
  }
  updateLoopRangeUi();
}

function saveLoopRange() {
  const locators = currentLocators();
  try {
    if (locators.left > 0 || locators.right > 0) {
      localStorage.setItem(
        loopRangeStorageKey(state.activeProjectId),
        JSON.stringify([locators.left, locators.right]),
      );
    } else {
      localStorage.removeItem(loopRangeStorageKey(state.activeProjectId));
    }
  } catch (error) {
    // 忽略存储失败
  }
  updateLoopRangeUi();
}

function updateLoopRangeUi() {
  const button = $("btnLoop");
  if (button) {
    const range = currentLoopRange();
    button.classList.toggle("active", Boolean(state.loop));
    button.title = range
      ? `循环播放（L）· 区间 ${formatDuration(range.start)} – ${formatDuration(range.end)}`
      : "循环播放（L）";
  }
  updateLocatorReadout();
}

function setLoopRange(start, end, message = "") {
  const a = clamp(Number(start) || 0, 0, Number.MAX_SAFE_INTEGER);
  const b = clamp(Number(end) || 0, 0, Number.MAX_SAFE_INTEGER);
  if (!(b - a >= 0.05)) {
    setStatus("循环区间太短：两个标记至少间隔 0.05 秒", "warn");
    return false;
  }
  state.loopStart = Math.min(a, b);
  state.loopEnd = Math.max(a, b);
  saveLoopRange();
  draw();
  if (message) setStatus(message);
  return true;
}

function clearLoopRange() {
  state.loopStart = 0;
  state.loopEnd = 0;
  saveLoopRange();
  draw();
  setStatus("已清除循环区间：左右定位器回到 00:00");
}

// ---------------------------------------------------------------------------
// 监听（试听）工具：对标 Cubase 的 Play 工具
// 没在播放时：按住鼠标从左键落点开始试听，松开即停并回到原来的播放头位置。
// 正在播放时：单击直接跳到落点继续播放（和定位一致）。
// ---------------------------------------------------------------------------

function auditionStart(time) {
  const origin = state.playhead;
  const token = ++auditionSeq;
  const wasPlaying = player.playing;
  const at = clamp(time, 0, Math.max(projectEnd(), state.viewDuration, 0));
  auditionDrag = { origin, viewOrigin: state.viewOrigin, token, transient: !wasPlaying };
  if (wasPlaying) {
    seek(at);
    return;
  }
  state.playhead = at;
  updateTimecode();
  draw();
  setStatus("试听中：松开鼠标停止");
  player.play(state.playhead, state, { lead: 0.012, fast: true }).then((result) => {
    // 松开后才完成加载/已被新的操作接管：什么都不做，由结束逻辑负责收尾
    if (!auditionDrag || auditionDrag.token !== token) return;
    if (!player.playing) return;
    reportSkippedPlaybackClips(result);
    updatePlayButton();
    startTick();
  }).catch((error) => {
    if (!auditionDrag || auditionDrag.token !== token) return;
    auditionDrag = null;
    player.stop();
    state.playhead = origin;
    updatePlayButton();
    updateTimecode();
    draw();
    setStatus(`试听失败：${error.message}`, "error");
  });
}

function auditionEnd(event) {
  if (!auditionDrag) return;
  const current = auditionDrag;
  auditionDrag = null;
  try {
    canvas.releasePointerCapture(event.pointerId);
  } catch (error) {
    // 指针可能已经释放
  }
  if (!current.transient) return; // 原本就在播放：保持继续播放
  auditionSeq += 1;
  player.stop();
  state.playhead = current.origin;
  timeline.setOrigin(current.viewOrigin);
  updatePlayButton();
  updateTimecode();
  draw();
  setStatus("试听结束");
}

// ---------------------------------------------------------------------------
// 编辑操作
// ---------------------------------------------------------------------------

async function addClip(assetId, trackId, start) {
  try {
    const clip = await api.createClip(trackId, assetId, start);
    selectClip(clip.id);
    await refreshAfterEdit();
    setStatus("已添加片段");
  } catch (error) {
    setStatus(`添加失败：${error.message}`, "error");
  }
}

async function deleteSelected() {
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
async function deleteAllSelected() {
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

const clipboard = { clips: [] };

function copySelection() {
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

async function cutSelection() {
  if (!copySelection()) return;
  await deleteSelected();
  setStatus(`已剪切 ${clipboard.clips.length} 个片段`);
}

async function pasteClipboard() {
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

async function duplicateSelection() {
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
function scaleLyricsInRange(from, to, factor) {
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

async function stretchSelection() {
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

async function addEnvelopePoint(clip, trackIndex, x, y) {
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

async function deleteEnvelopePoint(clip, index) {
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

async function addMarker() {
  try {
    const marker = await api.createMarker(state.playhead);
    await syncProject({ preserveView: true });
    setStatus(`已添加标记：${marker.name}`);
  } catch (error) {
    setStatus(`添加标记失败：${error.message}`, "error");
  }
}

async function renameMarker(marker) {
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

async function deleteMarker(marker) {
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

async function glueClip(clip) {
  try {
    const result = await api.glueClip(clip.id);
    selectClip(result.clip.id);
    await refreshAfterEdit();
    setStatus("已粘合片段");
  } catch (error) {
    setStatus(`粘合失败：${error.message}`, "warn");
  }
}

async function eraseClip(clip) {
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

async function undoEdit() {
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

async function redoEdit() {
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

async function splitClipAt(clip, at) {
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

async function splitSelected() {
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

// 可直接导入的媒体：音频文件，以及由后端抽取音轨的视频容器
const AUDIO_EXTENSIONS = /^(mp3|wav|flac|m4a|aac|ogg|oga|opus|aiff?|aifc|wma|ape|dsf|dff|mka|tak|wv|amr|ac3|dts|caf|weba|webm|mp4)$/i;
const VIDEO_EXTENSIONS = /^(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ts|m2ts|mts|mpg|mpeg|vob|ogv|3gp|rmvb|rm)$/i;

function mediaExtension(file) {
  return String(file.name || "").split(".").pop().toLowerCase();
}

function isImportableMedia(file) {
  const extension = mediaExtension(file);
  if (AUDIO_EXTENSIONS.test(extension) || VIDEO_EXTENSIONS.test(extension)) return true;
  return file.type.startsWith("audio/") || file.type.startsWith("video/");
}

function isVideoFile(file) {
  return VIDEO_EXTENSIONS.test(mediaExtension(file)) || file.type.startsWith("video/");
}

async function uploadFiles(files) {
  const mediaFiles = [...files].filter(isImportableMedia);
  if (!mediaFiles.length) {
    setStatus("没有可用的音频或视频文件", "warn");
    return;
  }
  const videoCount = mediaFiles.filter(isVideoFile).length;

  const usedTracks = new Set();
  let overflow = Math.max(projectEnd(), state.playhead);
  let createdAny = false;
  let embeddedLyrics = null;

  for (const file of mediaFiles) {
    setStatus(tr("上传中：{name}", { name: file.name }));
    try {
      const asset = await api.uploadAsset(file, (done, total) => {
        setStatus(`上传中：${file.name}（${done}/${total} 块）`);
      });
      if (asset && asset.embedded_lyrics) embeddedLyrics = asset.embedded_lyrics;

      let track = state.tracks.find((item, index) =>
        index >= state.activeTrackIndex && item.clips.length === 0 && !usedTracks.has(item.id)
      );
      let start = state.playhead;
      if (!track) {
        track = state.tracks[state.activeTrackIndex] || state.tracks[0] || null;
        start = overflow;
        overflow = start + asset.duration;
      }
      if (track) {
        usedTracks.add(track.id);
        const clip = await api.createClip(track.id, asset.id, start);
        if (!createdAny) {
          selectClip(clip.id);
          createdAny = true;
        }
      }
    } catch (error) {
      const hint = error.status === 413
        ? tr("（上传上限与代理配置见 docs/RUNTIME.md）")
        : "";
      setStatus(tr("上传失败（{name}）：{msg}{hint}", { name: file.name, msg: error.message, hint }), "error");
      return;
    }
  }

  await refreshAfterEdit();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  const suffix = videoCount ? tr("（其中 {n} 个视频已提取音轨）", { n: videoCount }) : "";
  let lyricNote = "";
  if (embeddedLyrics && embeddedLyrics.saved) {
    lyricNote = tr("；已自动载入内嵌字幕 {lines} 句（{lanes} 条歌词轨）", {
      lines: embeddedLyrics.lines,
      lanes: embeddedLyrics.lanes ? embeddedLyrics.lanes.length : 0,
    });
  } else if (embeddedLyrics && !embeddedLyrics.saved) {
    lyricNote = tr("（检测到内嵌字幕，已有歌词未覆盖）");
  }
  setStatus(tr("已导入 {n} 个文件并放入轨道{extra}", { n: mediaFiles.length, extra: suffix + lyricNote }));
}

const EXPORT_FORMATS = {
  wav: { label: "WAV", ext: "wav", lyrics: false, lossless: true },
  flac: { label: "FLAC", ext: "flac", lyrics: true, lossless: true },
  mp3: { label: "MP3", ext: "mp3", lyrics: true, lossless: false },
  m4a: { label: "M4A (AAC)", ext: "m4a", lyrics: true, lossless: false },
  ogg: { label: "OGG (Vorbis)", ext: "ogg", lyrics: true, lossless: false },
};

function openExportDialog() {
  if (!projectEnd()) {
    setStatus("时间线为空，无法导出", "warn");
    return;
  }
  const project = state.project || {};
  $("exportFormat").value = "wav";
  const rateSelect = $("exportSampleRate");
  const projectRate = String(project.sample_rate || 48000);
  rateSelect.value = [...rateSelect.options].some((item) => item.value === projectRate)
    ? projectRate
    : "48000";
  $("exportChannels").value = String(project.channels === 1 ? 1 : 2);
  $("exportBitDepth").value = String(project.bit_depth === 24 ? 24 : (project.bit_depth === 32 ? 32 : 16));
  $("exportBitrate").value = "320";
  $("exportFilename").value = "";
  $("exportEmbedLyrics").checked = true;
  $("exportLyricsFile").checked = false;
  $("exportLyricsFormat").value = state.lyrics.export_format || "lrc";
  $("exportResult").innerHTML = "";
  // 循环区间导出选项：和 Cubase 的左右定位点一致，始终显示，没有区间时置灰
  const loopRange = currentLoopRange();
  const rangeRow = $("exportRangeRow");
  const rangeCheck = $("exportLoopRange");
  if (rangeRow) rangeRow.style.display = "";
  if (rangeCheck) {
    rangeCheck.disabled = !loopRange;
    rangeCheck.checked = Boolean(loopRange);
  }
  if ($("exportLoopRangeText")) {
    $("exportLoopRangeText").textContent = loopRange
      ? `${formatDuration(loopRange.start)} – ${formatDuration(loopRange.end)}`
      : "未设置，在时间尺上右键设置左右标记";
  }
  updateExportForm();
  $("exportDialog").classList.remove("hidden");
}

function exportHasLyrics() {
  const lyrics = state.lyrics || {};
  if (Array.isArray(lyrics.lines) && lyrics.lines.length) return true;
  return (lyrics.lanes || []).some((lane) => (lane.lines || []).length);
}

function updateExportForm() {
  const fmt = $("exportFormat").value;
  const spec = EXPORT_FORMATS[fmt] || EXPORT_FORMATS.wav;
  $("exportDepthField").style.display = spec.lossless ? "" : "none";
  $("exportBitrateField").style.display = spec.lossless ? "none" : "";

  const depth32 = $("exportBitDepth").querySelector('option[value="32"]');
  if (depth32) depth32.disabled = fmt === "flac";
  if (fmt === "flac" && $("exportBitDepth").value === "32") {
    $("exportBitDepth").value = "24";
  }

  const hasLyrics = exportHasLyrics();
  const embed = $("exportEmbedLyrics");
  const lyricsFile = $("exportLyricsFile");
  embed.disabled = !spec.lyrics || !hasLyrics;
  lyricsFile.disabled = !hasLyrics;
  if (!spec.lyrics || !hasLyrics) embed.checked = false;
  if (!hasLyrics) lyricsFile.checked = false;

  if (!hasLyrics) {
    $("exportLyricsNote").textContent = "当前工程还没有歌词；可以先在「歌词」面板导入或编辑。";
  } else if (spec.lyrics) {
    $("exportLyricsNote").textContent = "MP3 / M4A / FLAC / OGG 会把当前歌词写入音频标签；WAV 不支持内嵌歌词。";
  } else {
    $("exportLyricsNote").textContent = "WAV 不支持内嵌歌词。可以勾选「同时导出歌词文件」，或改用 FLAC / MP3 / M4A / OGG。";
  }

  $("exportLyricsFormatField").style.display = lyricsFile.checked ? "" : "none";

  const rateText = $("exportSampleRate").selectedOptions[0]
    ? $("exportSampleRate").selectedOptions[0].textContent
    : "";
  const loopRange = currentLoopRange();
  const useRange = Boolean(loopRange && $("exportLoopRange") && $("exportLoopRange").checked);
  const totalDuration = useRange ? loopRange.end - loopRange.start : projectEnd();
  $("exportSummary").textContent = tr("时长 {dur}{loop} · {fmt} · {rate} · {ch}", {
    dur: formatDuration(totalDuration),
    loop: useRange ? tr("（循环区间）") : "",
    fmt: spec.label,
    rate: rateText,
    ch: tr($("exportChannels").value === "1" ? "单声道" : "立体声"),
  });
}

async function exportProject() {
  if (!projectEnd()) {
    setStatus("时间线为空，无法导出", "warn");
    return;
  }
  const options = {
    format: $("exportFormat").value,
    sample_rate: Number($("exportSampleRate").value),
    channels: Number($("exportChannels").value),
    bit_depth: Number($("exportBitDepth").value),
    bitrate: Number($("exportBitrate").value),
    master_volume: state.masterVolume ?? 1,
    filename: $("exportFilename").value.trim(),
    embed_lyrics: $("exportEmbedLyrics").checked,
    export_lyrics: $("exportLyricsFile").checked,
    lyrics_format: $("exportLyricsFormat").value,
  };
  const loopRange = currentLoopRange();
  if (loopRange && $("exportLoopRange") && $("exportLoopRange").checked) {
    options.range_start = loopRange.start;
    options.range_end = loopRange.end;
  }
  const button = $("btnExportStart");
  const resultBox = $("exportResult");
  button.disabled = true;
  resultBox.innerHTML = '<div class="op-desc">正在准备导出…</div>';
  setStatus("正在渲染导出…");
  try {
    const { task_id: taskId } = await api.exportProject(options);
    const result = await waitForTask(taskId, (task) => {
      const pct = Math.round((task.progress || 0) * 100);
      resultBox.innerHTML = `<div class="op-desc">${escapeHtml(task.message || "正在渲染…")} · ${pct}%</div>`;
      setStatus(task.message || "正在渲染导出…");
    });
    setStatus(`导出完成，用时 ${result.elapsed}s`, "ok");
    const links = [
      `<a href="${result.url}" download>下载 ${escapeHtml(result.file)}</a>`,
    ];
    if (result.lyrics_file && result.lyrics_url) {
      links.push(
        `<a href="${result.lyrics_url}" download>下载歌词 ${escapeHtml(result.lyrics_file)}</a>`
      );
    }
    const lyricState = result.lyrics_embedded
      ? "已嵌入歌词"
      : (result.lyrics_supported ? "未嵌入歌词" : "该格式不支持内嵌歌词");
    resultBox.innerHTML = `
      <div class="export-done">${links.join("")}</div>
      <div class="op-desc">${lyricState}${result.lyrics_file ? " · 已导出歌词文件" : ""}</div>
    `;
    $("outputSlot").innerHTML = `<a href="${result.url}" download>下载 ${escapeHtml(result.file)}</a>`;
  } catch (error) {
    setStatus(`导出失败：${error.message}`, "error");
    resultBox.innerHTML = `<div class="task-message error">${escapeHtml(error.message)}</div>`;
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 时间轴单位
// ---------------------------------------------------------------------------

function setRulerUnit(unit) {
  if (!RULER_UNITS.includes(unit)) return;
  state.rulerUnit = unit;
  try {
    localStorage.setItem("musicx.rulerUnit", unit);
  } catch (error) {
    // 隐私模式等场景下忽略持久化失败
  }
  draw();
  updateTimecode();
  setStatus(`时间轴单位：${RULER_UNIT_LABELS[unit]}`);
}

function rulerUnitMenu() {
  const items = RULER_UNITS.map((unit) => ({
    label: `${state.rulerUnit === unit ? "✓ " : "　"}${RULER_UNIT_LABELS[unit]}`,
    action: () => setRulerUnit(unit),
  }));
  items.push({ separator: true });
  items.push({
    label: "放大到采样级",
    action: () => {
      const clip = findClip(state.selection);
      const asset = clip ? state.assetMap.get(clip.asset_id) : null;
      const rate = Number(asset && asset.sample_rate)
        || Number(state.project && state.project.sample_rate)
        || 48000;
      setZoom(rate * 8, state.playhead);
      setStatus("已放大到采样级：每个采样点约 8px", "ok");
    },
  });
  items.push({
    label: "缩放到整首",
    action: fitView,
  });
  items.push({ separator: true });
  items.push({
    label: "回到起点",
    action: () => {
      state.viewOrigin = 0;
      timeline.layout();
      scrollEl.scrollLeft = 0;
      draw();
    },
  });
  return items;
}

// ---------------------------------------------------------------------------
// 缩放
// ---------------------------------------------------------------------------

function setZoom(nextPxPerSec, anchorTime = state.playhead) {
  const anchorX = timeline.timeToX(anchorTime);
  const px = clamp(nextPxPerSec, 2, maxZoom());
  state.pxPerSec = px;
  // 选择虚拟窗口起点，使锚点仍停在鼠标原来的屏幕位置
  const span = Math.min(projectSpan(), MAX_TIMELINE_WIDTH / Math.max(1, px));
  const origin = anchorTime - (scrollEl.scrollLeft + anchorX) / px;
  state.viewOrigin = clamp(origin, 0, Math.max(0, projectSpan() - span));
  timeline.layout();
  scrollEl.scrollLeft = clamp(
    (anchorTime - state.viewOrigin) * px - anchorX,
    0,
    Math.max(0, span * px - scrollEl.clientWidth),
  );
  draw();
}

function fitView() {
  state.viewOrigin = 0;
  state.pxPerSec = clamp(scrollEl.clientWidth / Math.max(state.viewDuration, 5), 2, maxZoom());
  timeline.layout();
  scrollEl.scrollLeft = 0;
  draw();
}

// ---------------------------------------------------------------------------
// 鼠标工具
// ---------------------------------------------------------------------------

function svgCursor(svg, x, y, fallback = "default") {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${x} ${y}, ${fallback}`;
}

const CURSOR_HAND_ACTIVE = 'url("./static/assets/cursors/DragActive.svg") 15 14, grabbing';
const CURSOR_TIME = 'url("./static/assets/cursors/Scroll.svg") 8 8, ew-resize';
const CURSOR_SELECT = 'url("./static/assets/cursors/Select.svg") 14 14, default';
const CURSOR_COPY = 'url("./static/assets/cursors/SelectCopy.svg") 14 14, copy';

const TOOL_CURSORS = {
  // 选择工具使用我们自己的箭头光标
  select: CURSOR_SELECT,
  razor: 'url("./static/assets/cursors/Cutter.svg") 1 17, crosshair',
  // 粘合：极简胶水瓶光标，热点对准瓶口
  glue: 'url("./static/assets/cursors/GlueCursor.svg") 8 7, pointer',
  eraser: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0e1113" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><g transform="rotate(45 12 12)"><rect x="5.5" y="3.75" width="13" height="16.5" rx="3.2" fill="#ffffff"/><path d="M5.6 16.1h12.8"/></g></svg>`, 6, 16, "crosshair"),
  audition: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M1.5 6.5h3.5L11 2v16l-6-4.5H1.5z" fill="#ffffff" stroke="#0e1113" stroke-width="1" stroke-linejoin="round"/><path d="M13.4 6.3a5.2 5.2 0 010 7.4" stroke="#ffffff" stroke-width="1.6" fill="none" stroke-linecap="round"/><path d="M15.7 3.9a8.6 8.6 0 010 12.2" stroke="#ffffff" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg>`, 3, 10, "pointer"),
};

// 缩放光标里的“+”跟随主题色（深色自定义色自动用可读版本），换主题后需要重新生成 SVG
function zoomCursor() {
  const stroke = readableAccentText(accentColor());
  return svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="#e6edf3" stroke-width="1.8"/><path d="M13 13l5 5" stroke="#e6edf3" stroke-width="2"/><path d="M6 8.5h5M8.5 6v5" stroke="${stroke}" stroke-width="1.6"/></svg>`, 8, 8, "zoom-in");
}

function toolCursor() {
  if (state.tool === "zoom") return zoomCursor();
  return TOOL_CURSORS[state.tool] || "default";
}

function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll(".tool-btn").forEach((button) => {
    button.classList.toggle("active", button.dataset.tool === tool);
  });
  canvas.style.cursor = toolCursor();
  const names = {
    select: "选择", razor: "剃刀", glue: "粘合",
    eraser: "橡皮擦", audition: "监听", zoom: "缩放",
  };
  setStatus(`${names[tool] || ""}工具`);
}

// ---------------------------------------------------------------------------
// 右键拖动选工具（Cubase 式）：按住右键移动超过阈值就弹出环形工具选择，
// 松手应用到对应工具；右键不移动则继续走原来的右键菜单。
// ---------------------------------------------------------------------------
const TOOL_RADIAL_ORDER = ["select", "razor", "glue", "eraser", "audition", "zoom"];
const TOOL_RADIAL_META = {
  select: { name: "选择", icon: "icon-select" },
  razor: { name: "剃刀", icon: "icon-cutter" },
  glue: { name: "粘合", icon: "icon-glue" },
  eraser: { name: "橡皮擦", icon: "icon-eraser" },
  audition: { name: "监听", icon: "icon-speaker" },
  zoom: { name: "缩放", icon: "icon-zoom-tool" },
};
const TOOL_RADIAL_RADIUS = 66;
const TOOL_RADIAL_DEADZONE = 8;
let toolRadialDrag = null;
let suppressContextMenu = false;

function ensureToolRadial() {
  let el = $("toolRadial");
  if (el) return el;
  el = document.createElement("div");
  el.id = "toolRadial";
  el.className = "tool-radial hidden";
  el.innerHTML = TOOL_RADIAL_ORDER.map((tool, index) => {
    const meta = TOOL_RADIAL_META[tool];
    return `<div class="tool-radial-item" data-index="${index}" data-tool="${tool}">
      <i class="ui-icon ${meta.icon}"></i><span>${meta.name}</span>
    </div>`;
  }).join("");
  document.body.appendChild(el);
  return el;
}

function showToolRadial(clientX, clientY) {
  const el = ensureToolRadial();
  const margin = TOOL_RADIAL_RADIUS + 42;
  const x = clamp(clientX, margin, Math.max(margin, window.innerWidth - margin));
  const y = clamp(clientY, margin, Math.max(margin, window.innerHeight - margin));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  el.dataset.originX = String(Math.round(x));
  el.dataset.originY = String(Math.round(y));
  el.classList.remove("hidden");
  el.querySelectorAll(".tool-radial-item").forEach((item, index) => {
    const angle = (index / TOOL_RADIAL_ORDER.length) * Math.PI * 2;
    item.style.left = `${Math.round(Math.sin(angle) * TOOL_RADIAL_RADIUS)}px`;
    item.style.top = `${Math.round(-Math.cos(angle) * TOOL_RADIAL_RADIUS)}px`;
    item.classList.remove("active");
  });
}

function hideToolRadial() {
  const el = $("toolRadial");
  if (el) el.classList.add("hidden");
}

function pickToolByOffset(dx, dy) {
  const distance = Math.hypot(dx, dy);
  if (distance < TOOL_RADIAL_DEADZONE) return null;
  // 0 度在正上方，顺时针递增；每个工具占 60 度的扇区
  const turn = Math.atan2(dx, -dy);
  const step = (Math.PI * 2) / TOOL_RADIAL_ORDER.length;
  const index = ((Math.round(turn / step) % TOOL_RADIAL_ORDER.length)
    + TOOL_RADIAL_ORDER.length) % TOOL_RADIAL_ORDER.length;
  return index;
}

function updateToolRadialActive(index) {
  const el = $("toolRadial");
  if (!el) return;
  el.querySelectorAll(".tool-radial-item").forEach((item, itemIndex) => {
    item.classList.toggle("active", itemIndex === index);
  });
}

canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 2) return;
  toolRadialDrag = {
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
    index: null,
  };
});

window.addEventListener("pointermove", (event) => {
  if (!toolRadialDrag) return;
  const dx = event.clientX - toolRadialDrag.startX;
  const dy = event.clientY - toolRadialDrag.startY;
  if (!toolRadialDrag.moved) {
    if (Math.hypot(dx, dy) < TOOL_RADIAL_DEADZONE) return;
    toolRadialDrag.moved = true;
    // 菜单有可能已经弹出来，拖动时先收起来
    hideContextMenu();
    showToolRadial(toolRadialDrag.startX, toolRadialDrag.startY);
  }
  toolRadialDrag.index = pickToolByOffset(dx, dy);
  updateToolRadialActive(toolRadialDrag.index);
});

window.addEventListener("pointerup", (event) => {
  if (event.button !== 2 || !toolRadialDrag) return;
  const current = toolRadialDrag;
  toolRadialDrag = null;
  hideToolRadial();
  if (!current.moved) return; // 没有移动：正常弹出右键菜单
  // 右键菜单在本事件之后才触发，用一个短标记把它吞掉
  suppressContextMenu = true;
  window.setTimeout(() => { suppressContextMenu = false; }, 500);
  if (current.index !== null) setTool(TOOL_RADIAL_ORDER[current.index]);
});

window.addEventListener("blur", () => {
  toolRadialDrag = null;
  hideToolRadial();
  // 试听时窗口失焦收不到 pointerup，这里兜底停止并还原播放头
  if (auditionDrag) auditionEnd({ pointerId: undefined });
});


// 纵向滚动时左侧轨道头跟随，保证歌词轨/音频轨始终对齐
scrollEl.addEventListener("scroll", () => {
  const headers = $("trackHeaders");
  if (headers && Math.abs(headers.scrollTop - scrollEl.scrollTop) > 0.5) {
    headers.scrollTop = scrollEl.scrollTop;
  }
});

// ---------------------------------------------------------------------------
// 画布交互
// ---------------------------------------------------------------------------

canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const point = pointOf(event);
  // 监听工具优先：任意位置（片段/空白/歌词区域）按住都能试听
  if (state.tool === "audition") {
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    auditionStart(timeline.xToTime(point.x));
    return;
  }
  const hit = timeline.hitTest(point.x, point.y);

  if (!hit) {
    if (state.tool !== "select") return;
    const additive = event.ctrlKey || event.metaKey;
    if (!additive) {
      clearSelection();
      clearLyricSelection();
      clearTrackSelection();
    }
    // 轨道下方空白区域也能拖出选框
    marqueeDrag = {
      startX: point.x,
      startY: point.y,
      additive,
    };
    state.marquee = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
    canvas.setPointerCapture(event.pointerId);
    draw();
    return;
  }

  // 左右定位器：任何工具下都能拖（它们只存在于时间尺上，不与其他工具冲突）
  if (hit.type === "loopHandle") {
    loopDrag = { edge: hit.edge };
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = "ew-resize";
    event.preventDefault();
    return;
  }

  if (hit.type === "sample") {
    if (state.tool !== "select") return;
    clearLyricSelection();
    selectClip(hit.clip.id);
    state.activeTrackIndex = hit.trackIndex;
    sampleDrag = {
      clip: hit.clip,
      asset: hit.asset,
      index: hit.index,
      srcTime: hit.srcTime,
      trackIndex: hit.trackIndex,
      value: hit.value,
      startY: point.y,
      moved: false,
    };
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
    renderInspector();
    draw();
    return;
  }

  if (hit.type === "lyric") {
    if (state.tool !== "select") return;
    if (hit.wordTooSmall) {
      setStatus("放大时间线后可在歌词块底部逐字拖动", "warn");
    }
    if (hit.word) {
      const lane = state.lyrics.lanes[hit.lane];
      const words = lane && Array.isArray(hit.line.words)
        ? normalizeLyricWords(hit.line.words)
        : [];
      if (words.length > 1) {
        clearSelection();
        setLyricSelection(hit.lane, hit.index, false);
        state.activeLyricLane = hit.lane;
        renderTrackHeaders();
        lyricWordDrag = {
          lane: hit.lane,
          index: hit.index,
          wordIndex: hit.word.index,
          mode: hit.word.mode,
          startX: point.x,
          originWords: words,
          start: Number(hit.line.time) || 0,
          duration: lyricLineDuration(lane, lane.lines, hit.index),
          moved: false,
        };
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = hit.word.mode === "boundary" ? "ew-resize" : "grabbing";
        event.preventDefault();
        draw();
        return;
      }
    }
    if (hit.edge === "end") {
      // 拖右边缘改这句的时长：直接写入显式 duration，块长从此不再受下一句约束
      const lane = state.lyrics.lanes[hit.lane];
      if (!lane) return;
      clearSelection();
      setLyricSelection(hit.lane, hit.index, false);
      state.activeLyricLane = hit.lane;
      renderTrackHeaders();
      lyricDurationDrag = {
        lane: hit.lane,
        index: hit.index,
        start: Number(hit.line.time) || 0,
        originDuration: lyricLineDuration(lane, lane.lines, hit.index),
        startX: point.x,
        moved: false,
      };
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = "ew-resize";
      event.preventDefault();
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      draw();
      return;
    }
    const additive = event.ctrlKey || event.metaKey;
    const already = lyricSelected(hit.lane, hit.index);
    if (additive) {
      setLyricSelection(hit.lane, hit.index, true);
      state.activeLyricLane = hit.lane;
      renderTrackHeaders();
      // Ctrl 点击已选中的块 = 取消选中，不进入拖动
      if (already) {
        if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
        draw();
        return;
      }
    } else if (!already) {
      // 点在未选中的块上才重建选择；点已选中的块保留整组选择用于批量拖动
      clearSelection();
      setLyricSelection(hit.lane, hit.index, false);
    }
    state.activeLyricLane = hit.lane;
    renderTrackHeaders();
    lyricDrag = {
      primary: { lane: hit.lane, index: hit.index },
      items: selectedLyricItems().map((item) => ({
        ...item,
        originTime: Number(item.line.time) || 0,
      })),
      // 同一选择里的音频片段也跟着走，实现歌词/音频混选拖动
      clips: selectedClips().map((clip) => ({ clip, start: clip.start })),
      startX: point.x,
      startY: point.y,
      moved: false,
    };
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    return;
  }
  if (hit.type === "lyricLane") {
    const additive = event.ctrlKey || event.metaKey;
    state.activeLyricLane = clamp(hit.lane || 0, 0, state.lyrics.lanes.length - 1);
    if (!additive) {
      clearSelection();
      clearLyricSelection();
      clearTrackSelection();
    }
    // 歌词轨空白处也走统一框选，可同时框住下方音频片段
    marqueeDrag = {
      startX: point.x,
      startY: point.y,
      additive,
      lyric: true,
      time: hit.time,
    };
    state.marquee = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
    canvas.setPointerCapture(event.pointerId);
    renderTrackHeaders();
    draw();
    return;
  }

  if (state.tool === "razor") {
    if (hit.type === "clip") splitClipAt(hit.clip, hit.time);
    return;
  }
  if (state.tool === "glue") {
    if (hit.type === "clip") glueClip(hit.clip);
    return;
  }
  if (state.tool === "eraser") {
    if (hit.type === "clip") eraseClip(hit.clip);
    return;
  }
  if (state.tool === "zoom") {
    setZoom(state.pxPerSec * (event.altKey ? 0.5 : 2), hit.time);
    return;
  }

  if (hit.type === "marker") {
    seekFromTimeline(hit.marker.time, point.y);
    return;
  }

  if (hit.type === "ruler") {
    clearLyricSelection();
    scrub = { wasPlaying: player.playing, lastY: event.clientY, zoomDy: 0 };
    if (player.playing) {
      player.stop();
      updatePlayButton();
    }
    canvas.setPointerCapture(event.pointerId);
    seekFromTimeline(hit.time, point.y);
    canvas.style.cursor = CURSOR_TIME;
    return;
  }

  if (hit.type === "track") {
    const additive = event.ctrlKey || event.metaKey;
    if (!additive) {
      clearSelection();
      clearLyricSelection();
      clearTrackSelection();
    }
    state.activeTrackIndex = hit.trackIndex;
    marqueeDrag = {
      startX: point.x,
      startY: point.y,
      additive,
    };
    state.marquee = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
    canvas.setPointerCapture(event.pointerId);
    draw();
    return;
  }

  if (hit.type === "clip" && state.spectralView && state.tool === "select") {
    clearLyricSelection();
    selectClip(hit.clip.id);
    state.activeTrackIndex = hit.trackIndex;
    state.spectralSelection = null;
    hideSpectralPanel();
    spectralDrag = {
      clip: hit.clip,
      trackIndex: hit.trackIndex,
      top: timeline.trackTopY(hit.trackIndex) + 8,
      height: TRACK_H - 16,
      startX: point.x,
      startY: point.y,
    };
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
    renderInspector();
    draw();
    return;
  }

  if (hit.type === "clip") {
    const additive = event.ctrlKey || event.metaKey;
    const already = isSelected(hit.clip.id);
    if (additive) {
      selectClip(hit.clip.id, true);
    } else if (!already) {
      // 点在已选中的片段上保留整组选择，便于多选后直接拖动
      clearLyricSelection();
      selectClip(hit.clip.id, false);
    }
    state.activeTrackIndex = hit.trackIndex;
    renderInspector();
    draw();
    if (!isSelected(hit.clip.id)) return;

    if (hit.envelope !== undefined) {
      drag = {
        mode: "envelope",
        clip: hit.clip,
        trackIndex: hit.trackIndex,
        index: hit.envelope,
        origin: { ...hit.clip },
        originEnvelope: (hit.clip.envelope || []).map((point) => ({ ...point })),
      };
    } else if (hit.fade) {
      drag = {
        mode: hit.fade === "in" ? "fade-in" : "fade-out",
        clip: hit.clip,
        trackIndex: hit.trackIndex,
        origin: { ...hit.clip },
      };
    } else if (hit.edge) {
      drag = {
        mode: hit.edge === "left" ? "trim-left" : "trim-right",
        clip: hit.clip,
        trackIndex: hit.trackIndex,
        origin: { ...hit.clip },
        asset: state.assetMap.get(hit.clip.asset_id),
      };
    } else {
      // 移动时带上同一选择里的其他音频片段与歌词块
      drag = {
        mode: "move",
        clip: hit.clip,
        trackIndex: hit.trackIndex,
        origin: { ...hit.clip },
        grabOffset: hit.time - hit.clip.start,
        group: selectedClips()
          .filter((item) => item.id !== hit.clip.id)
          .map((item) => ({ clip: item, start: item.start })),
        lyrics: selectedLyricItems().map((item) => ({
          ...item,
          originTime: Number(item.line.time) || 0,
        })),
      };
    }
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
  }
});

// 拖拽贴边自动滚动：轨道铺满视口后，把片段/歌词顶到边缘就能继续翻页
function dragEdgeDirs(point) {
  const margin = 26;
  const dirs = { x: 0, y: 0 };
  if (point.y > timeline.height - 14 - margin) dirs.y = 1;
  else if (point.y < RULER_H + margin) dirs.y = -1;
  if (point.x > timeline.width - margin) dirs.x = 1;
  else if (point.x < margin) dirs.x = -1;
  return dirs;
}

function tickDragEdgeScroll() {
  edgeScrollFrame = 0;
  const dirs = activeDragEdge;
  if (!dirs || (!dirs.x && !dirs.y)) return;
  let moved = false;
  if (dirs.y) moved = timeline.setScrollTop(timeline.scrollTop + dirs.y * 12) || moved;
  if (dirs.x) {
    moved = timeline.setOrigin(timeline.viewOrigin + (dirs.x * 18) / timeline.pxPerSec) || moved;
  }
  if (!moved) return; // 已经顶到头，等下一次指针移动再判断
  draw();
  edgeScrollFrame = requestAnimationFrame(tickDragEdgeScroll);
}

function updateDragEdgeScroll(point) {
  activeDragEdge = dragEdgeDirs(point);
  if ((activeDragEdge.x || activeDragEdge.y) && !edgeScrollFrame) {
    edgeScrollFrame = requestAnimationFrame(tickDragEdgeScroll);
  }
}

canvas.addEventListener("pointermove", (event) => {
  // 中键平移时不要重算光标，否则手形会被悬停逻辑改回箭头
  if (pan) return;
  // 试听按住期间保持监听光标，松开后再恢复悬停逻辑
  if (auditionDrag) return;
  if (loopDrag) {
    const point = pointOf(event);
    const rawTime = clamp(
      timeline.xToTime(point.x),
      0,
      Math.max(projectEnd(), state.viewDuration, 1),
    );
    const locators = currentLocators();
    if (loopDrag.edge === "start") {
      // 左定位器不超过右定位器（重合时循环区间为空，重新拖开即可）
      state.loopStart = clamp(rawTime, 0, locators.right);
    } else {
      // 右定位器不越过左定位器（两枚叠在 00:00 时优先抓到右定位器）
      state.loopEnd = clamp(rawTime, locators.left, Math.max(projectEnd(), state.viewDuration, rawTime, 1));
    }
    draw();
    updateLocatorReadout();
    return;
  }
  if (scrub) {
    const point = pointOf(event);
    state.playhead = clamp(
      timeline.xToTime(point.x),
      0,
      Math.max(projectEnd(), state.viewDuration),
    );
    updateTimecode();
    // 按住播放头上下拖 = 缩放（Cubase 技巧）：往下放大，往上缩小
    const dy = event.clientY - scrub.lastY;
    scrub.lastY = event.clientY;
    scrub.zoomDy += dy;
    if (Math.abs(scrub.zoomDy) > 4 && dy !== 0) {
      // 上下拖动缩放：光标改成上下箭头给出反馈
      canvas.style.cursor = "ns-resize";
      setZoom(state.pxPerSec * Math.pow(1.009, dy), state.playhead);
      setStatus(`缩放 ${(state.pxPerSec / 60).toFixed(1)}×（上下拖动可缩放，左右拖动定位）`);
    } else {
      draw();
    }
    if (point.x > timeline.width - 24) {
      scrollEl.scrollLeft += 12;
    } else if (point.x < 24) {
      scrollEl.scrollLeft = Math.max(0, scrollEl.scrollLeft - 12);
    }
    return;
  }
  if (sampleDrag) {
    const point = pointOf(event);
    const top = timeline.trackTopY(sampleDrag.trackIndex) + 8;
    const height = TRACK_H - 16;
    const value = clamp((top + height / 2 - point.y) / (height / 2 - 3), -1, 1);
    state.sampleOverrides.set(`${sampleDrag.asset.id}:${sampleDrag.index}`, value);
    sampleDrag.value = value;
    if (Math.abs(point.y - sampleDrag.startY) >= 2) sampleDrag.moved = true;
    draw();
    return;
  }
  if (lyricWordDrag) {
    const point = pointOf(event);
    const lane = state.lyrics.lanes[lyricWordDrag.lane];
    const line = lane && lane.lines[lyricWordDrag.index];
    if (!line) {
      lyricWordDrag = null;
      return;
    }
    const delta = (point.x - lyricWordDrag.startX) / state.pxPerSec;
    if (Math.abs(point.x - lyricWordDrag.startX) >= 3) lyricWordDrag.moved = true;
    if (lyricWordDrag.moved) {
      line.words = lyricWordDrag.mode === "boundary"
        ? moveLyricWordBoundary(lyricWordDrag.originWords, lyricWordDrag.wordIndex, delta)
        : moveLyricWord(
          lyricWordDrag.originWords,
          lyricWordDrag.wordIndex,
          delta,
          lyricWordDrag.start,
          lyricWordDrag.duration,
        );
      const word = line.words[lyricWordDrag.wordIndex] || line.words[lyricWordDrag.wordIndex - 1];
      if (word) {
        setStatus(
          `逐字${lyricWordDrag.mode === "boundary" ? "分界" : "位置"}：${String(word.text || "").trim() || "·"} ${word.time.toFixed(2)}s → ${(word.time + word.duration).toFixed(2)}s`,
        );
      }
      draw();
    }
    return;
  }
  if (lyricDurationDrag) {
    const point = pointOf(event);
    const lane = state.lyrics.lanes[lyricDurationDrag.lane];
    if (!lane) {
      lyricDurationDrag = null;
      return;
    }
    const delta = (point.x - lyricDurationDrag.startX) / state.pxPerSec;
    if (Math.abs(point.x - lyricDurationDrag.startX) >= 3) lyricDurationDrag.moved = true;
    const duration = Math.max(
      LYRIC_MIN_DURATION,
      Math.round((lyricDurationDrag.originDuration + delta) * 1000) / 1000,
    );
    setLyricLineDuration(lane, lane.lines, lyricDurationDrag.index, duration);
    if (!$("lyricsDialog").classList.contains("hidden")) {
      const durInput = document.querySelector(
        `[data-lyric-dur="${lyricDurationDrag.index}"]`,
      );
      if (durInput) {
        durInput.value = duration.toFixed(2);
        durInput.classList.remove("auto");
        durInput.classList.add("manual");
      }
      const endInput = document.querySelector(
        `[data-lyric-end="${lyricDurationDrag.index}"]`,
      );
      if (endInput) {
        endInput.value = (Number(lane.lines[lyricDurationDrag.index].end) || 0).toFixed(2);
      }
    }
    draw();
    return;
  }
  if (lyricDrag) {
    const point = pointOf(event);
    if (
      Math.abs(point.x - lyricDrag.startX) >= 3
      || Math.abs(point.y - lyricDrag.startY) >= 8
    ) {
      lyricDrag.moved = true;
    }
    if (lyricDrag.moved && lyricDrag.items.length) {
      const primary = lyricDrag.items.find((item) => (
        item.lane === lyricDrag.primary.lane && item.index === lyricDrag.primary.index
      )) || lyricDrag.items[0];
      const primaryLane = state.lyrics.lanes[primary.lane];
      if (!primaryLane) {
        lyricDrag = null;
        return;
      }
      const offset = lyricLineOffset(primaryLane);
      const targetTime = Math.max(
        0,
        snapTime(
          primary.originTime + offset + (point.x - lyricDrag.startX) / state.pxPerSec,
          event.shiftKey,
        ) - offset,
      );
      const delta = targetTime - primary.originTime;
      for (const item of lyricDrag.items) {
        item.line.time = Math.max(0, Math.round((item.originTime + delta) * 1000) / 1000);
      }
      for (const entry of lyricDrag.clips || []) {
        entry.clip.start = Math.max(
          0,
          Math.round((entry.start + delta) * 1000) / 1000,
        );
      }

      // 垂直方向按整组选中项一起换轨，保证批量拖动同步
      const targetLane = timeline.lyricLaneAt(point.y);
      if (targetLane !== null && targetLane !== primary.lane) {
        const laneDelta = targetLane - primary.lane;
        const laneTotal = state.lyrics.lanes.length;
        const canMove = lyricDrag.items.every((item) => {
          const dest = item.lane + laneDelta;
          return dest >= 0 && dest < laneTotal;
        });
        if (canMove) {
          const moving = lyricDrag.items.map((item) => ({
            line: item.line,
            from: item.lane,
            to: item.lane + laneDelta,
          }));
          for (const entry of moving) {
            const source = state.lyrics.lanes[entry.from];
            if (!source) continue;
            const sourceIndex = source.lines.indexOf(entry.line);
            if (sourceIndex >= 0) source.lines.splice(sourceIndex, 1);
          }
          for (const entry of moving) {
            const target = state.lyrics.lanes[entry.to];
            if (target) target.lines.push(entry.line);
          }
          for (const laneIndex of new Set(moving.map((entry) => entry.to))) {
            sortLaneLines(state.lyrics.lanes[laneIndex]);
          }
          lyricDrag.items = lyricDrag.items.map((item) => {
            const destLane = item.lane + laneDelta;
            const laneObj = state.lyrics.lanes[destLane];
            return {
              ...item,
              lane: destLane,
              index: laneObj ? laneObj.lines.indexOf(item.line) : item.index,
            };
          });
          const primaryItem = lyricDrag.items.find((item) => item.line === primary.line)
            || lyricDrag.items[0];
          lyricDrag.primary = { lane: primaryItem.lane, index: primaryItem.index };
          state.activeLyricLane = primaryItem.lane;
          refreshLyricSelection(lyricDrag.items, primary.line);
          renderTrackHeaders();
        }
      }
      draw();
    }
    return;
  }
  if (lyricMarquee) {
    const point = pointOf(event);
    const box = {
      left: Math.min(lyricMarquee.startX, point.x),
      right: Math.max(lyricMarquee.startX, point.x),
      top: Math.min(lyricMarquee.startY, point.y),
      bottom: Math.max(lyricMarquee.startY, point.y),
    };
    state.marquee = { x0: box.left, y0: box.top, x1: box.right, y1: box.bottom };
    if (box.right - box.left > 3 || box.bottom - box.top > 3) {
      const selected = lyricMarquee.additive ? new Set(state.selectedLyrics) : new Set();
      const hits = lyricLinesInBox(box);
      hits.forEach((hit) => selected.add(lyricKey(hit.lane, hit.index)));
      state.selectedLyrics = selected;
      state.selectedLyric = hits.length
        ? { lane: hits[hits.length - 1].lane, index: hits[hits.length - 1].index }
        : null;
    }
    draw();
    return;
  }
  if (marqueeDrag) {
    const point = pointOf(event);
    state.marquee = {
      x0: marqueeDrag.startX,
      y0: marqueeDrag.startY,
      x1: point.x,
      y1: point.y,
    };
    draw();
    return;
  }
  if (spectralDrag) {
    const point = pointOf(event);
    state.spectralSelection = spectralSelectionFrom(spectralDrag, point);
    draw();
    return;
  }
  if (!drag) {
    const point = pointOf(event);
    const hit = timeline.hitTest(point.x, point.y);
    let cursor = toolCursor();
    if (hit && hit.type === "loopHandle") cursor = "ew-resize";
    if (state.tool === "select") {
      if (hit && hit.type === "ruler") cursor = CURSOR_TIME;
      if (hit && hit.type === "marker") cursor = "pointer";
      if (hit && hit.type === "sample") cursor = "ns-resize";
      if (hit && hit.type === "lyric") {
        if (hit.word) cursor = hit.word.mode === "boundary" ? "ew-resize" : "grab";
        else cursor = hit.edge === "end" ? "ew-resize" : CURSOR_SELECT;
      }
      if (hit && hit.type === "lyricLane") cursor = CURSOR_SELECT;
      if (hit && hit.type === "clip") {
        if (hit.envelope !== undefined) cursor = "ns-resize";
        else cursor = hit.edge || hit.fade ? "ew-resize" : CURSOR_SELECT;
      }
      const hoverWord = hit && hit.type === "lyric" && hit.word
        ? { lane: hit.lane, index: hit.index, word: hit.word.index }
        : null;
      const prevHover = state.hoverLyricWord;
      const hoverChanged = Boolean(hoverWord) !== Boolean(prevHover)
        || (hoverWord && prevHover && (hoverWord.lane !== prevHover.lane
          || hoverWord.index !== prevHover.index || hoverWord.word !== prevHover.word));
      state.hoverLyricWord = hoverWord;
      if (hoverChanged) draw();
    }
    canvas.style.cursor = cursor;
    return;
  }

  const point = pointOf(event);
  updateDragEdgeScroll(point);
  const time = timeline.xToTime(point.x);
  const clip = drag.clip;
  const origin = drag.origin;

  if (drag.mode === "move") {
    clip.start = snapTime(Math.max(0, time - drag.grabOffset), event.shiftKey);
    const moveDelta = clip.start - origin.start;
    for (const entry of drag.group || []) {
      entry.clip.start = Math.max(
        0,
        Math.round((entry.start + moveDelta) * 1000) / 1000,
      );
    }
    for (const entry of drag.lyrics || []) {
      entry.line.time = Math.max(
        0,
        Math.round((entry.originTime + moveDelta) * 1000) / 1000,
      );
    }
    const index = timeline.trackIndexAt(point.y);
    if (index !== null && index !== drag.trackIndex) {
      const fromTrack = state.tracks[drag.trackIndex];
      fromTrack.clips = fromTrack.clips.filter((item) => item.id !== clip.id);
      state.tracks[index].clips.push(clip);
      clip.track_id = state.tracks[index].id;
      drag.trackIndex = index;
      state.activeTrackIndex = index;
      renderTrackHeaders();
    }
  } else if (drag.mode === "envelope") {
    const envelope = clip.envelope || [];
    const envPoint = envelope[drag.index];
    if (envPoint) {
      const length = clip.src_out - clip.src_in;
      const low = drag.index > 0 ? envelope[drag.index - 1].t + 0.001 : 0;
      const high = drag.index < envelope.length - 1
        ? envelope[drag.index + 1].t - 0.001
        : length;
      envPoint.t = clamp(time - clip.start, Math.min(low, high), Math.max(low, high));
      envPoint.gain = timeline.envelopeGain(drag.trackIndex, point.y);
    }
  } else if (drag.mode === "fade-in") {
    const length = origin.src_out - origin.src_in;
    clip.fade_in = clamp(time - origin.start, 0, length);
  } else if (drag.mode === "fade-out") {
    const length = origin.src_out - origin.src_in;
    const end = origin.start + length;
    clip.fade_out = clamp(end - time, 0, length);
  } else if (drag.mode === "trim-left") {
    const maxIn = origin.src_out - MIN_CLIP;
    let nextIn = clamp(
      snapTime(origin.src_in + (time - origin.start), event.shiftKey),
      0,
      maxIn,
    );
    let nextStart = Math.max(0, origin.start + (nextIn - origin.src_in));
    nextIn = origin.src_in + (nextStart - origin.start);
    clip.src_in = Math.max(0, nextIn);
    clip.start = nextStart;
  } else {
    const originEnd = origin.start + (origin.src_out - origin.src_in);
    const maxOut = drag.asset ? drag.asset.duration : origin.src_out;
    clip.src_out = clamp(
      snapTime(origin.src_out + (time - originEnd), event.shiftKey),
      origin.src_in + MIN_CLIP,
      maxOut
    );
  }

  updateInspectorValues();
  draw();
});

async function finishDrag(event) {
  // 任何拖拽结束都要停掉贴边自动滚动
  activeDragEdge = { x: 0, y: 0 };
  if (loopDrag) {
    loopDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const range = currentLoopRange();
    const locators = currentLocators();
    saveLoopRange();
    draw();
    if (range) {
      setStatus(
        `循环区间 ${formatDuration(range.start)} – ${formatDuration(range.end)}`
        + (state.loop ? "（循环播放已开启）" : "（点循环按钮开启循环播放）"),
      );
    } else if (Math.abs(locators.right - locators.left) < 0.05) {
      setStatus("左右定位器重合：没有循环区间，继续拖动右定位器即可拉开");
    }
    return;
  }
  if (auditionDrag) {
    auditionEnd(event);
    return;
  }
  if (spectralDrag) {
    spectralDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const selection = state.spectralSelection;
    if (!selection || selection.end - selection.start < 0.01) {
      state.spectralSelection = null;
      hideSpectralPanel();
      draw();
      return;
    }
    showSpectralPanel(selection);
    setStatus(
      `频谱选区 ${(selection.end - selection.start).toFixed(2)}s · `
      + `${Math.round(selection.low)}–${Math.round(selection.high)} Hz，点击「修复」应用`,
    );
    draw();
    return;
  }
  if (scrub) {
    const wasPlaying = scrub.wasPlaying;
    scrub = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    if (wasPlaying) togglePlay();
    return;
  }
  if (marqueeDrag) {
    const stateMarquee = state.marquee;
    const currentMarquee = marqueeDrag;
    const additive = currentMarquee.additive;
    marqueeDrag = null;
    state.marquee = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const boxWidth = stateMarquee ? Math.abs(stateMarquee.x1 - stateMarquee.x0) : 0;
    const boxHeight = stateMarquee ? Math.abs(stateMarquee.y1 - stateMarquee.y0) : 0;
    if (boxWidth < 4 && boxHeight < 4) {
      if (!additive) {
        clearSelection();
        clearLyricSelection();
      }
      if (currentMarquee.lyric && !additive) {
        // 之前这里无条件 seek，点歌词轨任意空白都会把播放头挪过去。
        // 统一走时间线守卫：命中歌词轨时 canSeekAtY 返回 false，播放头不动。
        seekFromTimeline(currentMarquee.time || 0, pointOf(event).y);
      }
      renderInspector();
      renderTrackHeaders();
      draw();
      return;
    }

    const box = {
      left: Math.min(stateMarquee.x0, stateMarquee.x1),
      right: Math.max(stateMarquee.x0, stateMarquee.x1),
      top: Math.min(stateMarquee.y0, stateMarquee.y1),
      bottom: Math.max(stateMarquee.y0, stateMarquee.y1),
    };
    // 框选同时覆盖音频片段与歌词块，两套选择状态一起更新
    selectClipsAndLyricsInBox(box, additive);
    renderInspector();
    renderTrackHeaders();
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    setStatus(
      `已选中 ${state.selectedIds.size} 个片段、${state.selectedLyrics.size} 句歌词`,
    );
    return;
  }
  if (lyricMarquee) {
    const current = lyricMarquee;
    lyricMarquee = null;
    const box = state.marquee;
    state.marquee = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const boxWidth = box ? Math.abs(box.x1 - box.x0) : 0;
    const boxHeight = box ? Math.abs(box.y1 - box.y0) : 0;
    if (boxWidth < 4 && boxHeight < 4) {
      if (!current.additive) clearLyricSelection();
      setStatus("已选中歌词轨；双击歌词块可编辑");
    } else {
      if (!state.selectedLyrics.size && !current.additive) clearLyricSelection();
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      setStatus(`已选中 ${state.selectedLyrics.size} 句歌词`);
    }
    renderTrackHeaders();
    draw();
    return;
  }
  if (lyricWordDrag) {
    const current = lyricWordDrag;
    lyricWordDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const lane = state.lyrics.lanes[current.lane];
    if (!current.moved || !lane || !lane.lines[current.index]) {
      draw();
      return;
    }
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    persistLyrics();
    setStatus("已保存逐字时间");
    return;
  }
  if (lyricDurationDrag) {
    const current = lyricDurationDrag;
    lyricDurationDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const lane = state.lyrics.lanes[current.lane];
    if (!current.moved || !lane || !lane.lines[current.index]) {
      draw();
      return;
    }
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    persistLyrics();
    setStatus(`歌词时长：${lyricLineDuration(lane, lane.lines, current.index).toFixed(2)}s`);
    return;
  }
  if (lyricDrag) {
    const current = lyricDrag;
    lyricDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const primaryItem = current.items.find((item) => (
      item.lane === current.primary.lane && item.index === current.primary.index
    )) || current.items[0];
    const lane = primaryItem ? state.lyrics.lanes[primaryItem.lane] : null;
    if (!lane || !primaryItem) return;
    if (!current.moved) {
      // 单击只选中歌词块，不移动播放头
      draw();
      return;
    }
    // 拖动后所有受影响轨道重新排序并重建选中索引
    const lanes = new Set(current.items.map((item) => item.lane));
    for (const laneIndex of lanes) sortLaneLines(state.lyrics.lanes[laneIndex]);
    refreshLyricSelection(current.items, primaryItem.line);
    state.activeLyricLane = primaryItem.lane;
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    renderTrackHeaders();
    draw();
    const clipGroup = current.clips || [];
    if (clipGroup.length) {
      try {
        await persistLyrics();
        await Promise.all(clipGroup.map((entry) => api.patchClip(entry.clip.id, {
          start: Math.round(entry.clip.start * 1000) / 1000,
        })));
        await refreshAfterEdit();
      } catch (error) {
        setStatus(`同步移动失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
      }
    } else {
      persistLyrics();
    }
    setStatus(
      current.items.length > 1
        ? `已移动 ${current.items.length} 句歌词`
        : `歌词时间：${(Number(primaryItem.line.time) || 0).toFixed(3)}s`,
    );
    return;
  }
  if (sampleDrag) {
    const current = sampleDrag;
    sampleDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    if (!current.moved) {
      state.sampleOverrides.delete(`${current.asset.id}:${current.index}`);
      draw();
      return;
    }
    const key = `${current.asset.id}:${current.index}`;
    try {
      await api.editSample(current.clip.id, current.srcTime, current.value);
      state.sampleOverrides.delete(key);
      await refreshAfterEdit({ preserveView: true });
      setStatus(`已修改采样点 ${current.srcTime.toFixed(6)}s → ${current.value.toFixed(4)}`);
    } catch (error) {
      state.sampleOverrides.delete(key);
      draw();
      setStatus(`采样编辑失败：${error.message}`, "error");
    }
    return;
  }
  if (!drag) return;
  const current = drag;
  drag = null;
  try {
    canvas.releasePointerCapture(event.pointerId);
  } catch (error) {
    // 指针可能已经释放
  }

  const origin = current.origin;
  const clip = current.clip;
  const normalizeEnvelope = (points) => JSON.stringify(
    (points || []).map((point) => [
      Math.round(point.t * 1000) / 1000,
      Math.round(point.gain * 1000) / 1000,
    ]),
  );
  const envelopeChanged = Array.isArray(current.originEnvelope)
    && normalizeEnvelope(clip.envelope) !== normalizeEnvelope(current.originEnvelope);
  const changed =
    Math.abs(clip.start - origin.start) > 1e-4 ||
    Math.abs(clip.src_in - origin.src_in) > 1e-4 ||
    Math.abs(clip.src_out - origin.src_out) > 1e-4 ||
    Math.abs((clip.fade_in || 0) - (origin.fade_in || 0)) > 1e-4 ||
    Math.abs((clip.fade_out || 0) - (origin.fade_out || 0)) > 1e-4 ||
    clip.track_id !== origin.track_id ||
    envelopeChanged;

  if (!changed) {
    canvas.style.cursor = toolCursor();
    return;
  }

  try {
    const patch = {
      start: Math.round(clip.start * 1000) / 1000,
      src_in: Math.round(clip.src_in * 1000) / 1000,
      src_out: Math.round(clip.src_out * 1000) / 1000,
      fade_in: Math.round((clip.fade_in || 0) * 1000) / 1000,
      fade_out: Math.round((clip.fade_out || 0) * 1000) / 1000,
      track_id: clip.track_id,
    };
    if (current.mode === "envelope") {
      patch.envelope = (clip.envelope || []).map((point) => ({
        t: Math.round(point.t * 1000) / 1000,
        gain: Math.round(point.gain * 1000) / 1000,
      }));
    }
    const lyricGroup = current.mode === "move" ? (current.lyrics || []) : [];
    const clipGroup = current.mode === "move" ? (current.group || []) : [];
    // 先保存歌词，再同步项目，避免被旧数据覆盖
    if (lyricGroup.length) await persistLyrics();
    const requests = [api.patchClip(clip.id, patch)];
    for (const entry of clipGroup) {
      if (entry.clip.id === clip.id) continue;
      requests.push(api.patchClip(entry.clip.id, {
        start: Math.round(entry.clip.start * 1000) / 1000,
        track_id: entry.clip.track_id,
      }));
    }
    await Promise.all(requests);
    await refreshAfterEdit();
    setStatus("时间线已更新");
  } catch (error) {
    setStatus(`更新失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
  canvas.style.cursor = toolCursor();
}

canvas.addEventListener("pointerup", finishDrag);
canvas.addEventListener("pointercancel", finishDrag);

// 中键拖动平移时间线（横向 + 纵向，鼠标事件在 Windows 上更可靠）
canvas.addEventListener("mousedown", (event) => {
  if (event.button !== 1) return;
  pan = {
    startX: event.clientX,
    startY: event.clientY,
    startLeft: scrollEl.scrollLeft,
    startTop: timeline.scrollTop,
  };
  state.panning = true;
  canvas.style.cursor = CURSOR_HAND_ACTIVE;
  event.preventDefault();
});

window.addEventListener("mousemove", (event) => {
  if (!pan) return;
  event.preventDefault();
  // 手动平移期间暂停播放头跟随，松手后 2.5 秒再恢复
  state.followResumeAt = performance.now() + 2500;
  scrollEl.scrollLeft = Math.max(0, pan.startLeft - (event.clientX - pan.startX));
  // 轨道铺满屏幕后，纵向也必须能跟着手走
  timeline.setScrollTop(pan.startTop - (event.clientY - pan.startY));
  draw();
});

window.addEventListener("mouseup", (event) => {
  if (!pan) return;
  if (event.button === 1) {
    pan = null;
    state.panning = false;
    canvas.style.cursor = toolCursor();
  }
});

// 滚轮：纵向优先（轨道多了要能翻到下面），Shift / 横向手势走水平，Ctrl 缩放
function wheelUnit(event) {
  if (event.deltaMode === 1) return 16;          // 行
  if (event.deltaMode === 2) return timeline.height; // 页
  return 1;
}

// 缩放：按 deltaY 的连续量计算倍率（鼠标一格约 1.2×，触控板捏合的小 delta 则是细步进）
function zoomTimelineByWheel(event, x) {
  const delta = clamp((Number(event.deltaY) || 0) * wheelUnit(event), -320, 320);
  if (!delta) return;
  const anchorX = x === undefined
    ? (() => {
      const playheadX = timeline.timeToX(state.playhead);
      return playheadX >= 0 && playheadX <= timeline.width ? playheadX : timeline.width / 2;
    })()
    : x;
  state.followResumeAt = performance.now() + 2500;
  setZoom(state.pxPerSec * Math.pow(1.0019, -delta), timeline.xToTime(anchorX));
}

function applyWheel(event, x) {
  const unit = wheelUnit(event);
  // 滚轮/缩放时暂时让出控制权，避免自动跟随立刻把视口拉回去
  state.followResumeAt = performance.now() + 2500;
  if (event.ctrlKey || event.metaKey) {
    zoomTimelineByWheel(event, x);
    return;
  }
  const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
  if (horizontal) {
    const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * unit;
    timeline.setOrigin(timeline.viewOrigin + delta / timeline.pxPerSec);
    return;
  }
  if (timeline.maxScrollTop() > 0) {
    timeline.setScrollTop(timeline.scrollTop + event.deltaY * unit);
    updateLyricsPreview();
  } else {
    timeline.setOrigin(timeline.viewOrigin + (event.deltaY * unit) / timeline.pxPerSec);
  }
}

canvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  const point = pointOf(event);
  applyWheel(event, point.x);
}, { passive: false });

// 轨道头是独立容器，滚轮落在它上面时也要能纵向滚动整条时间线
const trackHeadersEl = $("trackHeaders");
if (trackHeadersEl) {
  trackHeadersEl.addEventListener("wheel", (event) => {
    if (timeline.maxScrollTop() <= 0) return;
    event.preventDefault();
    applyWheel(event, undefined);
  }, { passive: false });
}

// 全界面捕获 Ctrl/⌘ + 滚轮（以及触控板捏合，浏览器同样以 ctrlKey wheel 送达）：
// 页面本身不再被浏览器缩放，统一转换成时间线画布的缩放。
// 指针在画布上时以指针下的时间为锚点；在侧栏/顶栏等画布外时锚定播放头（不可见则视口中心）。
window.addEventListener("wheel", (event) => {
  if (!(event.ctrlKey || event.metaKey)) return;
  // 画布 / EQ 频段等更具体的控件已经处理过（并 preventDefault），不再重复缩放
  if (event.defaultPrevented) return;
  event.preventDefault();
  const target = event.target;
  if (target instanceof Element && target.closest(".modal, #trackEqDialog, #toolRadial, .context-menu, .eq-dialog")) {
    return;
  }
  if (!timeline) return;
  const rect = canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const inside = x >= 0 && x <= rect.width && y >= 0 && y <= rect.height;
  const playheadX = timeline.timeToX(state.playhead);
  const px = inside
    ? x
    : (playheadX >= 0 && playheadX <= timeline.width ? playheadX : timeline.width / 2);
  zoomTimelineByWheel(event, px);
}, { passive: false });

// 键盘缩放同样留在画布内：Ctrl/⌘ + = / - / 0（不让浏览器缩放整页）
function zoomTimelineAtPlayhead(factor) {
  const playheadX = timeline.timeToX(state.playhead);
  const inside = playheadX >= 0 && playheadX <= timeline.width;
  const anchorTime = inside ? state.playhead : timeline.xToTime(timeline.width / 2);
  state.followResumeAt = performance.now() + 2500;
  setZoom(state.pxPerSec * factor, anchorTime);
}

window.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  const key = event.key;
  const code = event.code;
  if (key === "=" || key === "+" || code === "NumpadAdd") {
    event.preventDefault();
    zoomTimelineAtPlayhead(1.25);
  } else if (key === "-" || key === "_" || code === "NumpadSubtract") {
    event.preventDefault();
    zoomTimelineAtPlayhead(0.8);
  } else if (key === "0" || code === "Numpad0" || code === "Digit0") {
    event.preventDefault();
    state.followResumeAt = performance.now() + 2500;
    fitView();
  }
}, { capture: true });

// 轨道配色：改颜色后这条轨道上的片段跟着变色（Cubase 的轨道色逻辑）
const TRACK_COLOR_NAMES = [
  { name: "青色", color: "#22d3ee" },
  { name: "蓝色", color: "#60a5fa" },
  { name: "紫色", color: "#a78bfa" },
  { name: "黄色", color: "#fbbf24" },
  { name: "绿色", color: "#34d399" },
  { name: "粉色", color: "#fb7185" },
];

function trackColorMenuItems(track) {
  return [
    ...TRACK_COLOR_NAMES.map((entry) => ({
      label: entry.name,
      dot: entry.color,
      action: () => setTrackColor(track, entry.color),
    })),
    { separator: true },
    { label: "恢复默认颜色", action: () => setTrackColor(track, "") },
  ];
}

async function setTrackColor(track, color) {
  track.color = color;
  renderTrackHeaders();
  draw();
  // 混音面板上的色点用同一份轨道颜色，打开时顺手刷新
  const mixerBox = $("mixer");
  if (mixerBox && !mixerBox.classList.contains("hidden")) renderMixer();
  try {
    await api.patchTrack(track.id, { color });
    setStatus(color ? "轨道颜色已更新" : "已恢复默认轨道颜色");
  } catch (error) {
    setStatus(`轨道颜色保存失败：${error.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// 轨道配色跟随主题：只更新“默认色 / 上次自动上色”的轨道，自定义颜色保持不变。
// 调色板由当前主题色派生（themeTrackPalette），记在 musicx.trackTheme 里，
// 下次换主题时据此识别哪些轨道仍是自动色。
// ---------------------------------------------------------------------------

const CLASSIC_TRACK_PALETTE = TRACK_COLORS.map((color) => String(color).toLowerCase());

function refreshTrackColorViews() {
  renderTrackHeaders();
  draw();
  const mixerBox = $("mixer");
  if (mixerBox && !mixerBox.classList.contains("hidden")) renderMixer();
}

let trackThemeSyncBusy = false;
let trackThemeSyncPending = false;
let trackThemePendingAnnounce = false;

async function syncTrackTheme({ announce = false } = {}) {
  // 防止主题快速切换/工程加载时并发叠加 PATCH，也避免失败回滚触发递归。
  // 正在同步时若又来了新的主题切换，结束后补跑一次，避免停在旧主题的色板。
  if (trackThemeSyncBusy) {
    trackThemeSyncPending = true;
    trackThemePendingAnnounce = trackThemePendingAnnounce || announce;
    return [];
  }
  const prefs = loadTrackTheme();
  if (!prefs.enabled) return [];
  trackThemeSyncBusy = true;
  const changes = [];
  try {
    const palette = themeTrackPalette(accentColor());
    const managed = new Set([
      ...CLASSIC_TRACK_PALETTE,
      ...prefs.palette.map((color) => String(color).toLowerCase()),
    ]);
    // 先取服务端当前轨道颜色：页面外/其他标签页 PATCH 过的自定义色不能被本地旧 state 覆盖。
    // 读不到服务端状态时宁可本次不更新，也不拿可能过期的本地 state 去覆盖自定义色。
    let serverTracks = null;
    try {
      const snapshot = await api.getProject();
      if (snapshot && Array.isArray(snapshot.tracks)) {
        // 轨道 id 是服务端生成的字符串/UUID，不能转 Number（否则 Map 查不到）
        serverTracks = new Map(snapshot.tracks.map((track) => [String(track.id), track]));
      }
    } catch (error) {
      serverTracks = null;
    }
    if (!serverTracks) {
      setStatus("轨道配色跟随主题失败：无法读取当前轨道，请稍后重试", "error");
      return [];
    }
    // 读取期间用户可能已取消跟随：此时不应用任何颜色，也不写回 enabled:true
    if (!loadTrackTheme().enabled) return [];
    let localUpdated = false;
    state.tracks.forEach((track, index) => {
      const serverTrack = serverTracks.get(String(track.id)) || null;
      const serverColor = serverTrack ? String(serverTrack.color || "").toLowerCase() : null;
      if (serverTrack && serverColor !== String(track.color || "").toLowerCase()) {
        // 以服务端颜色为准修正本地显示；下面也据此判断是否属于“自动色”
        track.color = serverTrack.color || "";
        localUpdated = true;
      }
      const current = serverTrack ? serverColor : String(track.color || "").toLowerCase();
      if (!current || managed.has(current)) {
        const next = palette[index % palette.length];
        if (current !== next) changes.push({ track, color: next, previous: current });
      }
    });
    if (!changes.length) {
      if (localUpdated) refreshTrackColorViews();
      if (loadTrackTheme().enabled) saveTrackTheme({ enabled: true, palette });
      return [];
    }
    // 先乐观更新本地状态，再逐个 PATCH；失败时恢复本地颜色，不重新触发工程加载
    changes.forEach(({ track, color }) => {
      track.color = color;
    });
    refreshTrackColorViews();
    await Promise.all(changes.map(({ track, color }) => api.patchTrack(track.id, { color })));
    // PATCH 期间用户取消了“跟随”：不要把 storage 写回 enabled:true，回滚本地颜色并保留取消状态
    if (!loadTrackTheme().enabled) {
      changes.forEach(({ track, previous }) => {
        track.color = previous;
      });
      refreshTrackColorViews();
      return [];
    }
    // 全部 PATCH 成功且仍处于开启状态后才记录新色板；失败时保留旧色板以便下次重试
    saveTrackTheme({ enabled: true, palette });
    if (announce) setStatus(`已按当前主题色更新 ${changes.length} 条轨道`);
    return changes;
  } catch (error) {
    changes.forEach(({ track, previous }) => {
      track.color = previous;
    });
    refreshTrackColorViews();
    setStatus(`轨道配色跟随主题失败：${error.message}`, "error");
    return [];
  } finally {
    trackThemeSyncBusy = false;
    if (trackThemeSyncPending) {
      const pendingAnnounce = trackThemePendingAnnounce;
      trackThemeSyncPending = false;
      trackThemePendingAnnounce = false;
      setTimeout(() => {
        syncTrackTheme({ announce: pendingAnnounce }).catch(() => {});
      }, 0);
    }
  }
}

async function setTrackThemeEnabled(enabled) {
  const prefs = loadTrackTheme();
  const next = Boolean(enabled);
  const wasEnabled = prefs.enabled;
  saveTrackTheme({ enabled: next, palette: prefs.palette });
  if (next) {
    // 已开启且已有色板时不重复同步（主题切换/导入由 onThemeChange 处理）；首次开启或缺色板则补同步
    if (!wasEnabled || !prefs.palette.length) {
      await syncTrackTheme({ announce: !wasEnabled });
    }
  } else {
    // 取消时丢弃排队中的补跑；飞行中的 sync 会在写回前重读 enabled 并放弃
    trackThemeSyncPending = false;
    trackThemePendingAnnounce = false;
    // 本来就没开启时（恢复默认/导入 false）只写回状态，不提示“已停止跟随”
    if (wasEnabled) setStatus("已停止轨道配色跟随主题（当前颜色保留）");
  }
}

// 轨道管理菜单：时间线空白处与轨道头右键共用
function trackContextItems(track, index) {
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

canvas.addEventListener("pointerleave", () => {
  if (state.hoverLyricWord) {
    state.hoverLyricWord = null;
    draw();
  }
});

canvas.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  // 刚用右键拖动选过工具，这次右键菜单直接吞掉
  if (suppressContextMenu) {
    suppressContextMenu = false;
    return;
  }
  const point = pointOf(event);
  const hit = timeline.hitTest(point.x, point.y);
  if (hit && hit.type === "marker") {
    showContextMenu(event.clientX, event.clientY, [
      { label: "跳转到标记", action: () => seek(hit.marker.time) },
      { label: "重命名标记", action: () => renameMarker(hit.marker) },
      { label: "删除标记", danger: true, action: () => deleteMarker(hit.marker) },
    ]);
    return;
  }
  if (hit && (hit.type === "ruler" || hit.type === "loopHandle")) {
    const range = currentLoopRange();
    const at = hit.time;
    const loopItems = [
      {
        label: "将循环起点设在此处",
        action: () => {
          const end = range && range.end > at + 0.05 ? range.end : Math.min(
            Math.max(at + 4, 0.05),
            Math.max(projectEnd(), at + 4),
          );
          setLoopRange(at, end, `循环起点已设为 ${formatDuration(at)}`);
        },
      },
      {
        label: "将循环终点设在此处",
        action: () => {
          const start = range && range.start < at - 0.05 ? range.start : Math.max(0, at - 4);
          setLoopRange(start, at, `循环终点已设为 ${formatDuration(at)}`);
        },
      },
      ...(range
        ? [{ label: "清除循环区间", danger: true, action: clearLoopRange }]
        : []),
      { separator: true },
    ];
    showContextMenu(event.clientX, event.clientY, [...loopItems, ...rulerUnitMenu()]);
    return;
  }
  if (hit && hit.type === "lyric") {
    if (!lyricSelected(hit.lane, hit.index)) setLyricSelection(hit.lane, hit.index, false);
    else state.selectedLyric = { lane: hit.lane, index: hit.index };
    state.activeLyricLane = hit.lane;
    draw();
    const lane = state.lyrics.lanes[hit.lane];
    const count = state.selectedLyrics.size;
    const moveItems = state.lyrics.lanes
      .map((item, index) => (
        index === hit.lane ? null : {
          label: tr("移动到「{name}」", { name: item.name }),
          action: () => moveSelectedLyricsToLane(index),
        }
      ))
      .filter(Boolean);
    showContextMenu(event.clientX, event.clientY, [
      { label: "跳转到该句", action: () => seek(Math.max(0, timeline.lyricsTime(lane, hit.line))) },
      { label: "把时间设为播放头", action: setSelectedLyricsToPlayhead },
      { label: "编辑这句歌词", action: () => editLyricLine(hit.lane, hit.index) },
      { separator: true },
      ...moveItems,
      ...(moveItems.length ? [{ separator: true }] : []),
      {
        label: count > 1 ? tr("删除选中的 {n} 句歌词", { n: count }) : tr("删除这句歌词"),
        danger: true,
        action: deleteSelectedLyrics,
      },
    ]);
    return;
  }
  if (hit && hit.type === "lyricLane") {
    state.activeLyricLane = clamp(hit.lane || 0, 0, state.lyrics.lanes.length - 1);
    renderTrackHeaders();
    showContextMenu(event.clientX, event.clientY, [
      { label: "导入歌词文件…", action: () => { lyricsImportMode = "replace"; $("lyricsFileInput").click(); } },
      { label: "导入为新歌词轨…", action: () => { lyricsImportMode = "lane"; $("lyricsFileInput").click(); } },
      { label: "编辑歌词…", action: openLyricsDialog },
      { separator: true },
      { label: "在此添加歌词", action: () => addLyricAt(hit.time) },
      { label: "新增歌词轨", action: addLyricLane },
      { label: "管理轨道…", action: openTracksDialog },
    ]);
    return;
  }
  if (hit && hit.type === "track") {
    state.activeTrackIndex = hit.trackIndex;
    renderTrackHeaders();
    draw();
    showContextMenu(event.clientX, event.clientY, trackContextItems(hit.track, hit.trackIndex));
    return;
  }
  if (hit && hit.type === "clip" && hit.envelope !== undefined) {
    showContextMenu(event.clientX, event.clientY, [
      {
        label: "删除包络点",
        danger: true,
        action: () => deleteEnvelopePoint(hit.clip, hit.envelope),
      },
    ]);
    return;
  }
  if (hit && hit.type === "clip") {
    if (!isSelected(hit.clip.id)) {
      clearLyricSelection();
      selectClip(hit.clip.id);
    }
    renderInspector();
    draw();
    showContextMenu(event.clientX, event.clientY, [
      { label: "查看属性", action: () => document.querySelector('.tab[data-tab="inspect"]').click() },
      { label: "在播放头切割", action: splitSelected },
      { separator: true },
      { label: "剪切", action: cutSelection },
      { label: "复制", action: copySelection },
      { label: "粘贴到播放头", action: pasteClipboard },
      { label: "重复", action: duplicateSelection },
      { separator: true },
      { label: "伸缩（保持音高）…", action: stretchSelection },
      { separator: true },
      {
        label: state.selectedIds.size > 1 ? tr("删除选中的 {n} 个片段", { n: state.selectedIds.size }) : tr("删除片段"),
        danger: true,
        action: deleteSelected,
      },
    ]);
  } else {
    showContextMenu(event.clientX, event.clientY, [
      { label: "导入音频", action: () => $("fileInput").click() },
      { label: "粘贴到播放头", action: pasteClipboard },
      { label: "全选（片段 + 歌词）", action: selectAllItems },
      { separator: true },
      { label: "添加音频轨", action: addTrack },
      { label: "添加歌词轨", action: addLyricLane },
      { label: "管理轨道…", action: openTracksDialog },
    ]);
  }
});
canvas.addEventListener("dblclick", (event) => {
  const point = pointOf(event);
  const hit = timeline.hitTest(point.x, point.y);
  if (hit && hit.type === "marker") {
    renameMarker(hit.marker);
    return;
  }
  if (hit && hit.type === "lyric") {
    if (hit.word && Array.isArray(hit.line.words) && hit.line.words.length > 1) {
      openWordEditor(hit.lane, hit.index);
      return;
    }
    editLyricLine(hit.lane, hit.index);
    return;
  }
  if (hit && hit.type === "lyricLane") {
    state.activeLyricLane = clamp(hit.lane || 0, 0, state.lyrics.lanes.length - 1);
    addLyricAt(hit.time);
    return;
  }
  if (hit && hit.type === "clip" && Array.isArray(hit.clip.envelope) && hit.clip.envelope.length) {
    addEnvelopePoint(hit.clip, hit.trackIndex, point.x, point.y);
  }
});

canvas.addEventListener("auxclick", (event) => event.preventDefault());

// ---------------------------------------------------------------------------
// 拖放与上传
// ---------------------------------------------------------------------------

$("assetList").addEventListener("dragstart", (event) => {
  const item = event.target.closest("[data-id]");
  if (!item) return;
  event.dataTransfer.setData("text/plain", item.dataset.id);
  event.dataTransfer.effectAllowed = "copy";
  state.draggingAssetId = item.dataset.id;
  item.classList.add("dragging");
});

$("assetList").addEventListener("dragend", (event) => {
  const item = event.target.closest ? event.target.closest("[data-id]") : null;
  if (item) item.classList.remove("dragging");
  state.draggingAssetId = null;
  state.dropPreview = null;
  draw();
});

canvas.addEventListener("dragover", (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  const point = pointOf(event);
  const index = timeline.trackIndexAt(point.y);
  if (index === null) {
    if (state.dropPreview) {
      state.dropPreview = null;
      draw();
    }
    return;
  }
  const asset = state.draggingAssetId ? state.assetMap.get(state.draggingAssetId) : null;
  state.dropPreview = {
    trackIndex: index,
    start: snapTime(Math.max(0, timeline.xToTime(point.x)), event.shiftKey),
    duration: asset ? asset.duration : 0,
  };
  canvas.style.cursor = CURSOR_COPY;
  draw();
});

canvas.addEventListener("dragleave", (event) => {
  if (event.target !== canvas) return;
  if (state.dropPreview) {
    state.dropPreview = null;
    canvas.style.cursor = toolCursor();
    draw();
  }
});

canvas.addEventListener("drop", (event) => {
  event.preventDefault();
  event.stopPropagation();
  state.dropPreview = null;
  canvas.style.cursor = toolCursor();
  $("dropOverlay").classList.add("hidden");

  const files = [...(event.dataTransfer.files || [])];
  if (files.length) {
    draw();
    handleDroppedFiles(files);
    return;
  }

  const assetId = event.dataTransfer.getData("text/plain") || state.draggingAssetId;
  state.draggingAssetId = null;
  const point = pointOf(event);
  const index = timeline.trackIndexAt(point.y) ?? 0;
  const track = state.tracks[index];
  if (!assetId || !track) {
    draw();
    return;
  }
  addClip(assetId, track.id, snapTime(Math.max(0, timeline.xToTime(point.x)), event.shiftKey));
  draw();
});

window.addEventListener("dragover", (event) => {
  if (event.dataTransfer && [...event.dataTransfer.types].includes("Files")) {
    event.preventDefault();
    $("dropOverlay").classList.remove("hidden");
  }
});

window.addEventListener("dragleave", (event) => {
  if (event.relatedTarget === null) $("dropOverlay").classList.add("hidden");
});

window.addEventListener("drop", (event) => {
  $("dropOverlay").classList.add("hidden");
  state.dropPreview = null;
  draw();
  if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
    event.preventDefault();
    handleDroppedFiles([...event.dataTransfer.files]);
  }
});

const LYRIC_EXTENSIONS = new Set(["lrc", "srt", "txt", "krc", "qrc", "yrc", "ass", "ssa", "vtt"]);

function isLyricFile(file) {
  const extension = String(file.name || "").split(".").pop().toLowerCase();
  return LYRIC_EXTENSIONS.has(extension);
}

function handleDroppedFiles(files) {
  const lyricFiles = files.filter(isLyricFile);
  const mediaFiles = files.filter((file) => !isLyricFile(file));
  if (lyricFiles.length) {
    importLyricsFile(lyricFiles[0]);
    if (lyricFiles.length > 1) {
      setStatus("一次导入一个歌词文件，已导入第一个", "warn");
    }
  }
  if (mediaFiles.length) uploadFiles(mediaFiles);
}

$("btnUpload").addEventListener("click", () => $("fileInput").click());
$("btnImport").addEventListener("click", () => $("fileInput").click());
// ---------------------------------------------------------------------------
// 从链接导入（含 B 站视频与扫码登录）
// ---------------------------------------------------------------------------

let linkImportState = null;
let biliQrTimer = null;
let biliQrKey = "";

const BILI_LINK_RE = /bilibili\.com|b23\.tv|bili2233\.cn|acg\.tv|\bBV[0-9A-Za-z]{10}\b|\bav\d+\b|\bep\d+\b|\bss\d+\b/i;
const LINK_HINT_DEFAULT = "支持 B 站视频（BV / av / 番剧 / 分P / b23.tv 短链，整段分享文案也行）以及 yt-dlp 支持的其他链接；自动抽取音频。";

function updateLinkHint() {
  const value = $("linkInput").value;
  const hint = $("linkHint");
  if (!value.trim()) {
    hint.textContent = LINK_HINT_DEFAULT;
    hint.className = "link-hint";
    return;
  }
  if (BILI_LINK_RE.test(value)) {
    hint.textContent = "已识别为 B 站链接：自动抽取音频；受限 / 大会员内容需先扫码登录。";
    hint.className = "link-hint is-bili";
  } else {
    hint.textContent = "将按音频链接下载（仅下载你有权使用的内容）。";
    hint.className = "link-hint";
  }
}

function paintLinkAuth(info) {
  const text = $("linkAuthText");
  const dot = $("linkAuthDot");
  const loginBtn = $("btnBiliLogin");
  const logoutBtn = $("btnBiliLogout");
  if (!info) {
    text.textContent = "B 站：登录状态未知";
    dot.className = "link-auth-dot";
    loginBtn.textContent = "扫码登录";
    loginBtn.classList.remove("hidden");
    logoutBtn.classList.add("hidden");
    return;
  }
  if (info.logged_in) {
    const name = info.uname || "已登录";
    const vip = info.vip ? " · 大会员" : "";
    const offline = info.verified === false ? "（离线）" : "";
    text.textContent = `B 站：已登录 · ${name}${vip}${offline}`;
    dot.className = "link-auth-dot ok";
    loginBtn.classList.add("hidden");
    logoutBtn.classList.remove("hidden");
  } else if (info.expired) {
    text.textContent = "B 站：登录已过期，请重新扫码";
    dot.className = "link-auth-dot warn";
    loginBtn.textContent = "重新登录";
    loginBtn.classList.remove("hidden");
    logoutBtn.classList.add("hidden");
  } else {
    text.textContent = "B 站：未登录";
    dot.className = "link-auth-dot";
    loginBtn.textContent = "扫码登录";
    loginBtn.classList.remove("hidden");
    logoutBtn.classList.add("hidden");
  }
}

async function refreshLinkAuth() {
  $("linkAuthText").textContent = "B 站：读取登录状态…";
  $("linkAuthDot").className = "link-auth-dot";
  $("btnBiliLogin").classList.add("hidden");
  $("btnBiliLogout").classList.add("hidden");
  try {
    paintLinkAuth(await api.getBilibiliAuth());
  } catch (error) {
    paintLinkAuth(null);
  }
}

function openLinkImportDialog() {
  return new Promise((resolve) => {
    linkImportState = { resolve };
    $("linkInput").value = "";
    updateLinkHint();
    $("linkImportDialog").classList.remove("hidden");
    refreshLinkAuth();
    requestAnimationFrame(() => $("linkInput").focus());
  });
}

function closeLinkImportDialog(value) {
  if (!linkImportState) return;
  const { resolve } = linkImportState;
  linkImportState = null;
  $("linkImportDialog").classList.add("hidden");
  resolve(value);
}

function closeBiliQrDialog() {
  clearInterval(biliQrTimer);
  biliQrTimer = null;
  biliQrKey = "";
  $("biliLoginDialog").classList.add("hidden");
}

async function startBiliQr() {
  clearInterval(biliQrTimer);
  biliQrTimer = null;
  biliQrKey = "";
  $("biliQrBox").innerHTML = '<div class="bili-qr-placeholder">正在获取二维码…</div>';
  $("biliQrStatus").textContent = "正在获取二维码…";
  $("biliQrStatus").className = "bili-qr-status";
  $("biliLoginDialog").classList.remove("hidden");
  try {
    const res = await api.getBilibiliQr();
    if (!res.ok) {
      $("biliQrBox").innerHTML = "";
      $("biliQrStatus").textContent = res.error || "二维码获取失败";
      $("biliQrStatus").className = "bili-qr-status error";
      return;
    }
    biliQrKey = res.key;
    $("biliQrBox").innerHTML = res.svg;
    $("biliQrStatus").textContent = "请使用 B 站手机客户端扫码";
  } catch (error) {
    $("biliQrBox").innerHTML = "";
    $("biliQrStatus").textContent = `二维码获取失败：${error.message}`;
    $("biliQrStatus").className = "bili-qr-status error";
    return;
  }
  biliQrTimer = setInterval(pollBiliQr, 2000);
}

async function pollBiliQr() {
  const key = biliQrKey;
  if (!key) return;
  try {
    const res = await api.pollBilibiliLogin(key);
    if (key !== biliQrKey) return;
    $("biliQrStatus").textContent = res.message || "等待中";
    $("biliQrStatus").className = "bili-qr-status";
    if (res.code === 0) {
      clearInterval(biliQrTimer);
      biliQrTimer = null;
      biliQrKey = "";
      $("biliQrStatus").textContent = res.uname ? `登录成功：${res.uname}` : "登录成功";
      paintLinkAuth({ logged_in: true, uname: res.uname, vip: res.vip, verified: true });
      refreshLinkAuth();
      setTimeout(closeBiliQrDialog, 700);
    } else if (res.code === 86038) {
      clearInterval(biliQrTimer);
      biliQrTimer = null;
      $("biliQrStatus").textContent = "二维码已过期，请点「刷新二维码」";
      $("biliQrStatus").className = "bili-qr-status error";
    }
  } catch (error) {
    // 轮询瞬时失败不打断，下一轮再试
  }
}

async function importFromLink(raw) {
  try {
    setStatus("正在解析链接…");
    const { task_id: taskId } = await api.importFromUrl(raw);
    await pollUtilityTask(taskId, "链接导入", async (result) => {
      const asset = result && result.asset;
      if (asset) {
        const track = state.tracks[state.activeTrackIndex] || state.tracks[0];
        if (track) await api.createClip(track.id, asset.id, state.playhead);
      }
      await refreshAfterEdit();
      setStatus(asset ? `已导入：${asset.name}` : "链接导入完成", "ok");
    });
  } catch (error) {
    setStatus(`链接导入失败：${error.message}`, "error");
  }
}

$("btnAssetUrl").addEventListener("click", async () => {
  const raw = await openLinkImportDialog();
  if (!raw) return;
  await importFromLink(raw);
});

$("linkInput").addEventListener("input", updateLinkHint);
$("linkInput").addEventListener("keydown", (event) => {
  event.stopPropagation();
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    $("btnLinkOk").click();
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeLinkImportDialog(null);
  }
});
$("btnLinkOk").addEventListener("click", () => {
  const raw = $("linkInput").value.trim();
  if (!raw) {
    $("linkHint").textContent = "请先粘贴链接或 B 站分享文案";
    $("linkHint").className = "link-hint error";
    $("linkInput").focus();
    return;
  }
  closeLinkImportDialog(raw);
});
$("btnLinkCancel").addEventListener("click", () => closeLinkImportDialog(null));
$("btnLinkClose").addEventListener("click", () => closeLinkImportDialog(null));
$("linkImportDialog").addEventListener("click", (event) => {
  if (event.target.id === "linkImportDialog") closeLinkImportDialog(null);
});
$("btnBiliLogin").addEventListener("click", () => startBiliQr());
$("btnBiliLogout").addEventListener("click", async () => {
  try {
    await api.logoutBilibili();
    setStatus("已退出 B 站登录", "ok");
    await refreshLinkAuth();
  } catch (error) {
    setStatus(`退出 B 站登录失败：${error.message}`, "error");
  }
});
$("btnBiliQrRefresh").addEventListener("click", () => startBiliQr());
$("btnBiliQrClose").addEventListener("click", closeBiliQrDialog);
$("btnBiliLoginClose").addEventListener("click", closeBiliQrDialog);
$("biliLoginDialog").addEventListener("click", (event) => {
  if (event.target.id === "biliLoginDialog") closeBiliQrDialog();
});
window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!$("biliLoginDialog").classList.contains("hidden")) {
    closeBiliQrDialog();
  } else if (linkImportState) {
    closeLinkImportDialog(null);
  }
});
$("masterRefInput").addEventListener("change", async (event) => {
  const file = event.target.files && event.target.files[0];
  const clipId = pendingMasterClipId;
  pendingMasterClipId = null;
  if (!file || !clipId) return;
  setStatus(`正在上传参考音频：${file.name}`);
  const form = new FormData();
  form.append("reference", file, file.name);
  try {
    const { task_id: taskId } = await api.masterClip(clipId, form);
    await pollUtilityTask(taskId, "参考母带", async () => {
      selectClip(clipId);
      await refreshAfterEdit();
      renderProcessor();
      renderInspector();
      refreshAiPanel();
    });
  } catch (error) {
    setStatus(`参考母带失败：${error.message}`, "error");
  }
});
const toolsButton = $("btnTools");
if (toolsButton) {
  toolsButton.addEventListener("click", () => window.open("./tools.html", "_blank", "noopener"));
}

document.querySelectorAll(".tool-btn").forEach((button) => {
  button.addEventListener("click", () => setTool(button.dataset.tool));
});

function setLibraryVisible(visible) {
  $("app").classList.toggle("hide-left", !visible);
  const toggle = $("btnToggleLibrary");
  if (toggle) {
    toggle.classList.toggle("active", visible);
    toggle.title = visible ? "收起素材库" : "展开素材库";
  }
  const head = $("libraryPanelHead");
  if (head) head.setAttribute("aria-expanded", visible ? "true" : "false");
  requestAnimationFrame(() => {
    timeline.layout();
    draw();
  });
}

$("btnToggleLibrary").addEventListener("click", () => {
  setLibraryVisible($("app").classList.contains("hide-left"));
});

// 整条「素材库」标题都可以点：直接收起 / 展开，不用去瞄准一个小按钮
const libraryPanelHead = $("libraryPanelHead");
if (libraryPanelHead) {
  const toggleFromHead = () => setLibraryVisible($("app").classList.contains("hide-left"));
  libraryPanelHead.addEventListener("click", (event) => {
    if (event.target.closest(".panel-head-actions")) return;
    toggleFromHead();
  });
  libraryPanelHead.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggleFromHead();
  });
}
const libraryRail = $("libraryRail");
if (libraryRail) {
  libraryRail.addEventListener("click", () => setLibraryVisible(true));
}

// 右侧面板（检查器 / 混音等）折叠：和素材库一样收成一条竖边栏
const RIGHT_PANEL_HIDDEN_KEY = "musicx.rightPanelHidden";

function setInspectorVisible(visible, { persist = true } = {}) {
  const appEl = $("app");
  if (!appEl) return;
  appEl.classList.toggle("hide-right", !visible);
  const toggle = $("btnToggleInspector");
  if (toggle) {
    toggle.classList.toggle("active", visible);
    toggle.title = visible ? "收起右侧面板" : "展开右侧面板";
  }
  if (persist) {
    try {
      localStorage.setItem(RIGHT_PANEL_HIDDEN_KEY, visible ? "0" : "1");
    } catch (error) {
      // 隐私模式下忽略存储失败
    }
  }
  if (!visible) {
    stopMixerMeters();
  } else {
    const activeTab = document.querySelector(".panel-head.tabs .tab.active");
    if (activeTab && activeTab.dataset.tab === "mixer") renderMixer();
  }
  requestAnimationFrame(() => {
    timeline.resize();
    timeline.layout();
    draw();
  });
}

(function initRightPanelCollapse() {
  let hidden = false;
  let userTouched = false;
  try {
    const saved = localStorage.getItem(RIGHT_PANEL_HIDDEN_KEY);
    // 只认明确保存过的 "0"/"1"；非法旧值不应被当成用户已手动设置
    hidden = saved === "1";
    userTouched = saved === "0" || saved === "1";
  } catch (error) {
    hidden = false;
    userTouched = false;
  }
  // 901–1100px 窄桌面：未显式设置过面板偏好时默认收起检查器，把空间让给时间线；
  // 用户一旦手动展开/收起，就以用户选择为准，不再自动切换。
  const isNarrowDesktop = () => window.matchMedia("(max-width: 1100px) and (min-width: 901px)").matches;
  if (!userTouched && isNarrowDesktop()) hidden = true;
  const toggle = $("btnToggleInspector");
  if (toggle) {
    toggle.addEventListener("click", () => {
      userTouched = true;
      setInspectorVisible($("app").classList.contains("hide-right"));
    });
  }
  const rail = $("inspectorRail");
  if (rail) {
    rail.addEventListener("click", () => {
      userTouched = true;
      setInspectorVisible(true);
    });
  }
  const collapse = $("btnInspectorCollapse");
  if (collapse) {
    collapse.addEventListener("click", () => {
      userTouched = true;
      setInspectorVisible(false);
    });
  }
  setInspectorVisible(!hidden, { persist: false });
  window.addEventListener("resize", () => {
    if (userTouched) return;
    const narrow = isNarrowDesktop();
    const appEl = $("app");
    if (appEl && appEl.classList.contains("hide-right") !== narrow) {
      setInspectorVisible(!narrow, { persist: false });
    }
  });
})();

// 素材面板宽度：默认展开，可拖动右边缘调整，可收起
(function initSidebarResize() {
  const appEl = $("app");
  const resizer = $("sidebarResizer");
  const sidebar = document.querySelector(".sidebar.left");
  if (!appEl || !resizer || !sidebar) return;
  try {
    const saved = Number(localStorage.getItem("musicx.leftWidth"));
    if (saved >= 180 && saved <= 560) {
      appEl.style.setProperty("--left-w", `${saved}px`);
    }
  } catch (error) {
    // 忽略隐私模式下的存储失败
  }
  let dragState = null;
  resizer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragState = {
      startX: event.clientX,
      startWidth: sidebar.getBoundingClientRect().width,
    };
    resizer.classList.add("dragging");
    resizer.setPointerCapture(event.pointerId);
  });
  resizer.addEventListener("pointermove", (event) => {
    if (!dragState) return;
    const maxWidth = Math.max(220, Math.min(560, window.innerWidth - 420));
    const width = clamp(dragState.startWidth + (event.clientX - dragState.startX), 180, maxWidth);
    appEl.style.setProperty("--left-w", `${Math.round(width)}px`);
    timeline.layout();
    draw();
  });
  const endDrag = (event) => {
    if (!dragState) return;
    dragState = null;
    resizer.classList.remove("dragging");
    try {
      resizer.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const width = Math.round(sidebar.getBoundingClientRect().width);
    try {
      localStorage.setItem("musicx.leftWidth", String(width));
    } catch (error) {
      // 忽略
    }
    timeline.layout();
    draw();
  };
  resizer.addEventListener("pointerup", endDrag);
  resizer.addEventListener("pointercancel", endDrag);
  setLibraryVisible(!appEl.classList.contains("hide-left"));
})();

// 轨道头宽度与右侧面板宽度：都可自由拖动
(function initWorkspaceResize() {
  const appEl = $("app");
  const trackHeaders = $("trackHeaders");
  const rightSidebar = document.querySelector(".sidebar.right");
  const trackResizer = $("trackHeaderResizer");
  const rightResizer = $("rightResizer");
  if (!appEl || !trackHeaders || !rightSidebar || !trackResizer || !rightResizer) return;

  let dragState = null;
  let frame = 0;
  const relayout = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      timeline.resize();
      draw();
    });
  };

  try {
    const savedTrack = Number(localStorage.getItem("musicx.trackHeadWidth"));
    if (savedTrack >= 120 && savedTrack <= 420) {
      appEl.style.setProperty("--track-head-w", `${savedTrack}px`);
    }
    const savedRight = Number(localStorage.getItem("musicx.rightWidth"));
    if (savedRight >= 180 && savedRight <= 560 && window.innerWidth > 900) {
      appEl.style.setProperty("--right-w", `${savedRight}px`);
    }
  } catch (error) {
    // 忽略
  }

  const begin = (kind, event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = kind === "track" ? trackHeaders : rightSidebar;
    dragState = {
      kind,
      startX: event.clientX,
      startWidth: target.getBoundingClientRect().width,
    };
    const handle = kind === "track" ? trackResizer : rightResizer;
    handle.classList.add("dragging");
    handle.setPointerCapture(event.pointerId);
  };

  const move = (event) => {
    if (!dragState) return;
    const delta = event.clientX - dragState.startX;
    if (dragState.kind === "track") {
      const width = clamp(dragState.startWidth + delta, 120, 420);
      appEl.style.setProperty("--track-head-w", `${Math.round(width)}px`);
    } else {
      const width = clamp(dragState.startWidth - delta, 180, 560);
      appEl.style.setProperty("--right-w", `${Math.round(width)}px`);
    }
    relayout();
  };

  const end = (event) => {
    if (!dragState) return;
    const handle = dragState.kind === "track" ? trackResizer : rightResizer;
    handle.classList.remove("dragging");
    try {
      handle.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    try {
      if (dragState.kind === "track") {
        localStorage.setItem(
          "musicx.trackHeadWidth",
          String(Math.round(trackHeaders.getBoundingClientRect().width)),
        );
      } else {
        localStorage.setItem(
          "musicx.rightWidth",
          String(Math.round(rightSidebar.getBoundingClientRect().width)),
        );
      }
    } catch (error) {
      // 忽略
    }
    dragState = null;
    relayout();
  };

  trackResizer.addEventListener("pointerdown", (event) => begin("track", event));
  rightResizer.addEventListener("pointerdown", (event) => begin("right", event));
  [trackResizer, rightResizer].forEach((handle) => {
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });
})();

$("projectSelect").addEventListener("change", (event) => {
  switchProject(Number(event.target.value));
});

$("btnNewProject").addEventListener("click", newProject);

$("btnProjectMenu").addEventListener("click", (event) => {
  event.stopPropagation();
  const rect = event.currentTarget.getBoundingClientRect();
  showContextMenu(rect.left, rect.bottom + 4, [
    { label: "新建项目", action: newProject },
    { label: "重命名当前项目", action: renameCurrentProject },
    { label: "项目属性", action: openProjectDialog },
    { label: "清理空轨道", action: cleanupTracks },
    { label: "清理派生文件…", action: openStorageCleanup },
    { separator: true },
    { label: "删除当前项目", danger: true, action: deleteCurrentProject },
  ]);
});

$("btnCloseProjectDialog").addEventListener("click", closeProjectDialog);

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
$("btnLyricsPreview").addEventListener("click", () => {
  const box = $("lyricsPreview");
  setLyricsPreviewVisible(box.classList.contains("hidden"));
});
$("btnLyricsWindow").addEventListener("click", () => {
  const box = $("lyricsPreview");
  setLyricsPreviewVisible(box.classList.contains("hidden"));
});
$("btnLyricsDownload").addEventListener("click", downloadLyricsFile);
$("btnWordEditorClose").addEventListener("click", closeWordEditor);
$("btnWordEditorCancel").addEventListener("click", closeWordEditor);
$("btnWordEditorApply").addEventListener("click", applyWordEditor);
$("btnWordsByChar").addEventListener("click", () => rebuildWordEditorWords("char"));
$("btnWordsByWord").addEventListener("click", () => rebuildWordEditorWords("word"));
$("btnWordsShiftBack").addEventListener("click", () => wordEditor && mutateWordEditor(shiftLyricWords(wordEditor.words, -0.05)));
$("btnWordsShiftForward").addEventListener("click", () => wordEditor && mutateWordEditor(shiftLyricWords(wordEditor.words, 0.05)));
$("lyricsFormat").addEventListener("change", () => {
  state.lyrics.export_format = $("lyricsFormat").value;
  persistLyrics();
});
$("lyricsOffset").addEventListener("input", () => {
  state.lyrics.offset_ms = Number($("lyricsOffset").value) || 0;
  draw();
});
$("btnCancelProject").addEventListener("click", closeProjectDialog);
$("btnSaveProject").addEventListener("click", saveProjectDialog);
$("projectDialog").addEventListener("click", (event) => {
  if (event.target === $("projectDialog")) closeProjectDialog();
});

$("assetList").addEventListener("contextmenu", (event) => {
  const item = event.target.closest("[data-id]");
  if (!item) return;
  event.preventDefault();
  const assetId = item.dataset.id;
  const remixLocked = item.dataset.remixLocked === "true";
  const entries = [
    { label: "添加到当前轨道", action: () => addAssetToCurrentTrack(assetId) },
  ];
  if (!remixLocked) {
    entries.push(
      { separator: true },
      { label: "删除素材", danger: true, action: () => deleteAsset(assetId) },
    );
  }
  showContextMenu(event.clientX, event.clientY, entries);
});

function clearAssetSearch() {
  state.assetFilter = "";
  const input = $("assetSearch");
  if (input) {
    input.value = "";
    input.focus();
  }
  renderAssets();
  $("assetList").scrollTop = 0;
}

$("assetList").addEventListener("dblclick", (event) => {
  if (event.target.closest("button")) return;
  const row = event.target.closest("[data-id]");
  if (!row) return;
  addAssetToCurrentTrack(row.dataset.id);
});

$("assetList").addEventListener("click", (event) => {
  const expand = event.target.closest("[data-expand]");
  if (expand) {
    event.stopPropagation();
    const assetId = expand.dataset.expand;
    if (!(state.collapsedAssets instanceof Set)) state.collapsedAssets = new Set();
    if (state.collapsedAssets.has(assetId)) state.collapsedAssets.delete(assetId);
    else state.collapsedAssets.add(assetId);
    renderAssets();
    return;
  }
  const insert = event.target.closest("[data-insert]");
  if (insert) {
    event.stopPropagation();
    addAssetToCurrentTrack(insert.dataset.insert);
    return;
  }
  const button = event.target.closest("[data-delete]");
  if (button) {
    event.stopPropagation();
    deleteAsset(button.dataset.delete);
    return;
  }
  if (event.target.closest("[data-clear-search]")) {
    event.stopPropagation();
    clearAssetSearch();
    return;
  }
  const row = event.target.closest("[data-id]");
  if (!row) return;
  state.selectedAssetId = row.dataset.id;
  $("assetList").querySelectorAll(".selected").forEach((item) => item.classList.remove("selected"));
  row.classList.add("selected");
});

$("assetSearch").addEventListener("input", (event) => {
  state.assetFilter = event.target.value;
  renderAssets();
  $("assetList").scrollTop = 0;
});

$("assetSearch").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    clearAssetSearch();
  }
});

$("btnAssetSearchClear").addEventListener("click", clearAssetSearch);

document.addEventListener("click", (event) => {
  if (!event.target.closest("#contextMenu")) hideContextMenu();
});

document.addEventListener("contextmenu", (event) => {
  // 局部处理器（轨道头、画布、素材等）已经 preventDefault 并弹出菜单，这里不要再把它关掉
  if (event.defaultPrevented) return;
  if (!event.target.closest("#contextMenu, canvas, .asset-item, #projectSelect, #btnProjectMenu")) {
    hideContextMenu();
  }
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    hideContextMenu();
    closeProjectDialog();
    $("tracksDialog").classList.add("hidden");
    lyricMarquee = null;
    if (state.marquee) state.marquee = null;
    clearLyricSelection();
    draw();
  }
});
window.addEventListener("blur", hideContextMenu);
window.addEventListener("resize", hideContextMenu);

$("fileInput").addEventListener("change", async (event) => {
  if (event.target.files && event.target.files.length) {
    await uploadFiles(event.target.files);
  }
  event.target.value = "";
});

// ---------------------------------------------------------------------------
// 轨道头交互
// ---------------------------------------------------------------------------

async function addTrack() {
  try {
    await api.createTrack();
    await syncProject({ preserveView: true });
    setStatus("已添加轨道", "ok");
  } catch (error) {
    setStatus(`添加轨道失败：${error.message}`, "error");
  }
}

async function removeTrackById(trackId) {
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

async function duplicateTrackById(trackId) {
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

function selectTrackClips(trackId) {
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

async function renameTrack(track) {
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
async function setTrackParent(track, parentId) {
  try {
    await api.patchTrack(track.id, { parent_id: parentId || "" });
    await syncProject({ preserveView: true });
    if (!$("tracksDialog").classList.contains("hidden")) renderTracksManage();
    setStatus(parentId ? `「${track.name}」已成为子轨` : `「${track.name}」已提升为顶层轨道`, "ok");
  } catch (error) {
    setStatus(`调整轨道层级失败：${error.message}`, "error");
  }
}

function indentTrack(track) {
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

function outdentTrack(track) {
  if (!track.parent_id) return;
  setTrackParent(track, "");
}

async function moveTrackById(trackId, direction) {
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

function openTracksDialog() {
  $("tracksDialog").classList.remove("hidden");
  renderTracksManage();
}

function renderTracksManage() {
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

async function tracksManageAction(action, trackId = null, lyricIndex = null) {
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

// ---------------------------------------------------------------------------
// 歌词轨
// ---------------------------------------------------------------------------

function lyricKey(lane, index) {
  return `${lane}:${index}`;
}

// 歌词显示时间 = 行时间 + 全局偏移 + 轨偏移（秒）；拖动/定位/输入都走这一套换算
function lyricLineOffset(lane) {
  return (
    Number(state.lyrics.offset_ms || 0) + Number((lane && lane.offset_ms) || 0)
  ) / 1000;
}

function lyricSelected(lane, index) {
  return state.selectedLyrics.has(lyricKey(lane, index));
}

function setLyricSelection(lane, index, additive = false) {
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

function clearLyricSelection() {
  state.selectedLyrics = new Set();
  state.selectedLyric = null;
}

// 框选歌词块（按时间范围 + 歌词轨行范围）
function lyricLinesInBox(box) {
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
function selectClipsAndLyricsInBox(box, additive = false) {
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

function selectedLyricItems() {  const items = [];
  for (const key of state.selectedLyrics) {
    const [lane, index] = key.split(":").map(Number);
    const laneObj = state.lyrics.lanes[lane];
    const line = laneObj && laneObj.lines[index];
    if (line) items.push({ lane, index, line });
  }
  return items;
}

// 拖拽/编辑后按对象重新定位选中索引
function refreshLyricSelection(items, primaryLine = null) {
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
function activeLyricLane() {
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

function openLyricsDialog() {
  const lyrics = state.lyrics || {};
  $("lyricsTitle").value = lyrics.title || "";
  $("lyricsArtist").value = lyrics.artist || "";
  $("lyricsAlbum").value = lyrics.album || "";
  $("lyricsOffset").value = Number(lyrics.offset_ms || 0);
  $("lyricsFormat").value = lyrics.export_format || "lrc";
  $("lyricsDialog").classList.remove("hidden");
  renderLyricsLines();
}

function renderLyricsLines() {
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

function lyricsPayload() {
  return {
    title: state.lyrics.title || "",
    artist: state.lyrics.artist || "",
    album: state.lyrics.album || "",
    offset_ms: Number(state.lyrics.offset_ms || 0),
    export_format: state.lyrics.export_format || "lrc",
    lanes: state.lyrics.lanes || [],
  };
}

async function persistLyrics(showStatus = false) {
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

function scheduleLyricSave() {
  clearTimeout(lyricSaveTimer);
  lyricSaveTimer = setTimeout(() => persistLyrics(), 500);
}

async function saveLyricsDialog() {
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

async function importLyricsFile(file, mode = "replace") {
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

async function downloadLyricsFile() {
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

// ---------------------------------------------------------------------------
// 逐字编辑器：句子内每个字/词的文本、开始时间与时长都可单独修改
// ---------------------------------------------------------------------------

let wordEditor = null;

function wordEditorLane() {
  return wordEditor ? (state.lyrics.lanes || [])[wordEditor.laneIndex] : null;
}

function wordEditorLine() {
  const lane = wordEditorLane();
  return lane && lane.lines[wordEditor.lineIndex];
}

function openWordEditor(laneIndex, lineIndex) {
  const lane = (state.lyrics.lanes || [])[laneIndex];
  const line = lane && lane.lines[lineIndex];
  if (!line) return;
  const lineStart = Number(line.time) || 0;
  const lineDuration = lyricLineDuration(lane, lane.lines, lineIndex);
  const words = Array.isArray(line.words) && line.words.length
    ? normalizeLyricWords(line.words)
    : buildWordsFromText(line.text, lineStart, lineDuration, "char");
  wordEditor = {
    laneIndex,
    lineIndex,
    words,
    lineStart,
    lineDuration,
    sourceText: String(line.text || ""),
  };
  $("wordEditorTitle").textContent = `逐字编辑 · ${lane.name || "歌词轨"} · 第 ${lineIndex + 1} 句`;
  $("wordEditorDialog").classList.remove("hidden");
  renderWordEditor();
}

function closeWordEditor() {
  $("wordEditorDialog").classList.add("hidden");
  wordEditor = null;
}

function mutateWordEditor(nextWords) {
  if (!wordEditor) return;
  wordEditor.words = nextWords;
  renderWordEditor();
}

function rebuildWordEditorWords(mode) {
  if (!wordEditor) return;
  const line = wordEditorLine();
  const text = line ? String(line.text || "") : wordEditor.sourceText;
  if (!text.trim()) {
    setStatus("这句歌词还没有文本，请先填写歌词", "warn");
    return;
  }
  wordEditor.sourceText = text;
  mutateWordEditor(buildWordsFromText(text, wordEditor.lineStart, wordEditor.lineDuration, mode));
}

function renderWordEditor() {
  if (!wordEditor) return;
  const { words } = wordEditor;
  const lane = wordEditorLane();
  const playheadRaw = state.playhead - lyricLineOffset(lane);
  $("wordEditorSummary").textContent = `${words.length} 个字 · 播放头 ${playheadRaw.toFixed(2)}s`;
  const list = $("wordEditorList");
  if (!words.length) {
    list.innerHTML = '<div class="empty">这句还没有逐字数据，先填写歌词文本再点「按单字重建」。</div>';
    return;
  }
  list.innerHTML = words.map((word, index) => `
    <div class="word-editor-row" data-word-index="${index}">
      <span>${index + 1}</span>
      <input type="text" maxlength="40" value="${escapeHtml(String(word.text || ""))}" data-word-text="${index}" title="字/词文本">
      <input type="number" min="0" step="0.01" value="${(Number(word.time) || 0).toFixed(2)}" data-word-time="${index}" title="开始时间（秒）">
      <input type="number" min="0.01" step="0.01" value="${Math.max(0.01, Number(word.duration) || 0).toFixed(2)}" data-word-duration="${index}" title="持续时长（秒）">
      <span class="word-editor-ops">
        <button class="mini" data-word-stamp="${index}" title="把开始时间设为播放头">⏱</button>
        <button class="mini" data-word-split="${index}" title="按播放头位置拆成两段">拆</button>
        <button class="mini" data-word-merge="${index}" title="与下一字合并" ${index + 1 >= words.length ? "disabled" : ""}>合</button>
        <button class="mini" data-word-delete="${index}" title="删除这个字">×</button>
      </span>
    </div>
  `).join("");

  list.querySelectorAll("[data-word-text]").forEach((input) => {
    input.addEventListener("input", () => {
      if (!wordEditor) return;
      const index = Number(input.dataset.wordText);
      if (!wordEditor.words[index]) return;
      wordEditor.words[index].text = input.value;
    });
  });
  list.querySelectorAll("[data-word-time]").forEach((input) => {
    input.addEventListener("change", () => {
      if (!wordEditor) return;
      mutateWordEditor(updateLyricWord(wordEditor.words, Number(input.dataset.wordTime), { time: Number(input.value) }));
    });
  });
  list.querySelectorAll("[data-word-duration]").forEach((input) => {
    input.addEventListener("change", () => {
      if (!wordEditor) return;
      mutateWordEditor(updateLyricWord(wordEditor.words, Number(input.dataset.wordDuration), { duration: Number(input.value) }));
    });
  });
  list.querySelectorAll("[data-word-stamp]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!wordEditor) return;
      mutateWordEditor(stampLyricWordAt(wordEditor.words, Number(button.dataset.wordStamp), state.playhead - lyricLineOffset(wordEditorLane())));
    });
  });
  list.querySelectorAll("[data-word-split]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!wordEditor) return;
      const index = Number(button.dataset.wordSplit);
      const word = wordEditor.words[index];
      if (!word) return;
      const ratio = ((state.playhead - lyricLineOffset(wordEditorLane())) - Number(word.time))
        / Math.max(0.01, Number(word.duration) || 0);
      mutateWordEditor(splitLyricWord(wordEditor.words, index, ratio));
    });
  });
  list.querySelectorAll("[data-word-merge]").forEach((button) => {
    button.addEventListener("click", () => {
      if (wordEditor) mutateWordEditor(mergeLyricWords(wordEditor.words, Number(button.dataset.wordMerge)));
    });
  });
  list.querySelectorAll("[data-word-delete]").forEach((button) => {
    button.addEventListener("click", () => {
      if (wordEditor) mutateWordEditor(deleteLyricWord(wordEditor.words, Number(button.dataset.wordDelete)));
    });
  });
}

async function applyWordEditor() {
  if (!wordEditor) return;
  const line = wordEditorLine();
  const index = wordEditor.lineIndex;
  if (line) syncLineWords(line, wordEditor.words);
  const textInput = document.querySelector(`[data-lyric-text="${index}"]`);
  if (textInput && line) textInput.value = line.text;
  closeWordEditor();
  await persistLyrics();
  renderLyricsLines();
  draw();
  setStatus(`已保存逐字数据：${line && Array.isArray(line.words) ? line.words.length : 0} 个字`, "ok");
}

// 歌词文本直接进入歌词面板里的输入框编辑，不再弹出浏览器 prompt
function focusLyricLineInput(index) {
  const input = document.querySelector(`[data-lyric-text="${index}"]`);
  if (!input) return;
  input.focus();
  input.select();
  input.scrollIntoView({ block: "nearest" });
}

function addLyricAt(time) {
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

function editLyricLine(laneIndex, index) {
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
function setLyricTimeToPlayhead(index) {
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

function deleteLyricLine(laneIndex, index) {
  const lane = state.lyrics.lanes[laneIndex];
  if (!lane) return;
  lane.lines.splice(index, 1);
  clearLyricSelection();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  draw();
  persistLyrics();
}

function moveSelectedLyricsToLane(targetLane) {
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

function deleteSelectedLyrics() {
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

function setSelectedLyricsToPlayhead() {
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

function addLyricLane(name = null) {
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

async function deleteLyricLane(index) {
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

async function moveLyricLane(index, direction) {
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

async function renameLyricLane(index) {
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

// ---------------------------------------------------------------------------
// 桌面歌词预览：可拖动浮窗，跟随播放头显示当前句 / 下一句
// ---------------------------------------------------------------------------

const LYRICS_PREVIEW_KEY = "musicx.lyricsPreview";
const LYRICS_PREVIEW_LANE_KINDS = [
  "active", "combo", "original", "translation", "transliteration", "custom",
];
const LYRICS_COMBO_KINDS = ["original", "transliteration", "translation"];
let lyricsPreviewDrag = null;
let lyricsPreviewRendered = { title: null, currentKey: null, next: null };
let lyricsPreviewWordNodes = [];
let lyricsPreviewLaneKind = "active";

function lyricLineTime(lane, line) {
  const globalOffset = Number((state.lyrics && state.lyrics.offset_ms) || 0) / 1000;
  const laneOffset = Number((lane && lane.offset_ms) || 0) / 1000;
  return Math.max(0, Number(line.time) + globalOffset + laneOffset);
}

function lyricsPreviewLane() {
  const lanes = (state.lyrics && state.lyrics.lanes) || [];
  if (!lanes.length) return null;
  // “预览歌词轨”：active 跟随当前激活轨；否则找第一条对应类型，没有就回退当前轨
  if (lyricsPreviewLaneKind && lyricsPreviewLaneKind !== "active" && lyricsPreviewLaneKind !== "combo") {
    const matched = lanes.find((lane) => lane && lane.kind === lyricsPreviewLaneKind);
    if (matched) return matched;
  }
  return lanes[clamp(state.activeLyricLane, 0, lanes.length - 1)] || lanes[0];
}

function lyricLineAtTime(lane, now) {
  const lines = lane && Array.isArray(lane.lines)
    ? lane.lines.filter((line) => Number.isFinite(Number(line.time)))
    : [];
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lyricLineTime(lane, lines[i]) <= now + 0.03) index = i;
    else break;
  }
  return { lines, index, current: index >= 0 ? lines[index] : null, next: lines[index + 1] || null };
}

function setLyricsPreviewText(element, text) {
  if (!element || element.textContent === text) return;
  element.textContent = text;
  element.classList.remove("lp-swap");
  // 强制重排以重启动画；“减少动效”由 ui-prefs.css 统一关闭
  void element.offsetWidth;
  element.classList.add("lp-swap");
}

function buildPreviewLineElement(line, kind, now) {
  const row = document.createElement("div");
  row.className = "lp-combo-line";
  row.dataset.kind = kind || "custom";
  const state = lyricWordState(line, now);
  if (state && state.words.length) {
    const joined = state.words.map((word) => word.text).join("").replace(/\s+/g, "");
    const plain = String(line.text || "").replace(/\s+/g, "");
    if (joined === plain) {
      const spans = state.words.map((word) => {
        const span = document.createElement("span");
        span.className = "lp-word";
        span.textContent = word.text;
        row.appendChild(span);
        return span;
      });
      return { row, spans, state };
    }
  }
  row.textContent = String(line.text || "").trim() || "♪";
  return { row, spans: null, state: null };
}

function applyPreviewWordHighlight(spans, state, now) {
  if (!spans || !state) return;
  let active = -1;
  for (let i = 0; i < state.words.length; i += 1) {
    const word = state.words[i];
    if (Number(word.time) <= now + 0.02) active = i;
    else break;
  }
  for (let i = 0; i < spans.length; i += 1) {
    const className = i === active ? "lp-word active" : i < active ? "lp-word sung" : "lp-word";
    if (spans[i].className !== className) spans[i].className = className;
  }
}

function updateLyricsPreview() {
  const box = $("lyricsPreview");
  if (!box || box.classList.contains("hidden")) return;
  const titleEl = $("lyricsPreviewTitle");
  const currentEl = $("lyricsPreviewCurrent");
  const nextEl = $("lyricsPreviewNext");
  if (!currentEl || !nextEl) return;
  const lanes = (state.lyrics && state.lyrics.lanes) || [];
  const projectName = state.project && state.project.name ? String(state.project.name).trim() : "";
  const now = Math.max(0, state.playhead);
  const combo = lyricsPreviewLaneKind === "combo";
  const activeLane = lanes[clamp(state.activeLyricLane || 0, 0, Math.max(0, lanes.length - 1))] || lanes[0];
  const titleLane = combo ? null : lyricsPreviewLane();
  const title = combo
    ? `歌词预览${projectName ? ` · ${projectName}` : ""} · 多轨组合`
    : `歌词预览${projectName ? ` · ${projectName}` : ""}${titleLane && titleLane.name ? ` · ${titleLane.name}` : ""}`;
  if (title !== lyricsPreviewRendered.title) {
    if (titleEl) titleEl.textContent = title;
    lyricsPreviewRendered.title = title;
  }

  let rows = [];
  let nextText = "";
  if (combo) {
    const preferred = LYRICS_COMBO_KINDS
      .map((kind) => lanes.find((lane) => lane && lane.kind === kind && (lane.lines || []).length))
      .filter(Boolean);
    const chosen = preferred.length ? preferred : (activeLane ? [activeLane] : []);
    rows = chosen.map((lane) => ({ lane, found: lyricLineAtTime(lane, now) }))
      .filter((item) => item.found.current);
    const nextParts = rows
      .map((item) => item.found.next && String(item.found.next.text || "").trim())
      .filter(Boolean);
    nextText = nextParts[0] || "";
  } else {
    const lane = lyricsPreviewLane();
    const found = lyricLineAtTime(lane, now);
    if (found.current) rows = [{ lane, found }];
    nextText = found.next ? String(found.next.text || "").trim() : "";
  }

  const key = rows.length
    ? rows.map((item) => `${item.lane.id || item.lane.kind}:${item.found.index}:${item.found.current.text}`).join("|")
    : "empty";
  if (key !== lyricsPreviewRendered.currentKey) {
    const frag = document.createDocumentFragment();
    lyricsPreviewWordNodes = [];
    if (!rows.length) {
      const placeholder = document.createElement("div");
      placeholder.textContent = "♪";
      frag.appendChild(placeholder);
    } else {
      rows.forEach(({ lane, found }) => {
        const built = buildPreviewLineElement(found.current, lane.kind, now);
        frag.appendChild(built.row);
        if (built.spans) lyricsPreviewWordNodes.push({ spans: built.spans, state: built.state });
      });
    }
    currentEl.replaceChildren(frag);
    currentEl.classList.remove("lp-swap");
    void currentEl.offsetWidth;
    currentEl.classList.add("lp-swap");
    lyricsPreviewRendered.currentKey = key;
  }
  // 同句逐字推进只改 class，不重建 DOM、不重播换句动画
  lyricsPreviewWordNodes.forEach(({ spans, state }) => applyPreviewWordHighlight(spans, state, now));
  if (nextText !== lyricsPreviewRendered.next) {
    setLyricsPreviewText(nextEl, nextText);
    lyricsPreviewRendered.next = nextText;
  }
}

function saveLyricsPreviewState() {
  const box = $("lyricsPreview");
  if (!box) return;
  try {
    localStorage.setItem(LYRICS_PREVIEW_KEY, JSON.stringify({
      x: parseFloat(box.style.left),
      y: parseFloat(box.style.top),
      visible: !box.classList.contains("hidden"),
      locked: box.dataset.locked === "true",
      laneKind: lyricsPreviewLaneKind,
    }));
  } catch (error) {
    // 隐私模式下忽略存储失败
  }
}

// 字号/宽度/标题栏/窗口尺寸变化后把浮窗收回视口，避免跑出屏幕
function clampLyricsPreviewPosition() {
  const box = $("lyricsPreview");
  if (!box || box.classList.contains("hidden")) return;
  if (!box.style.left || !box.style.top) return;
  const x0 = parseFloat(box.style.left);
  const y0 = parseFloat(box.style.top);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return;
  const width = box.offsetWidth || box.getBoundingClientRect().width || 0;
  const height = box.offsetHeight || box.getBoundingClientRect().height || 0;
  const x = clamp(x0, 8, Math.max(8, window.innerWidth - width - 8));
  const y = clamp(y0, 8, Math.max(8, window.innerHeight - height - 8));
  if (Math.round(x) !== Math.round(x0) || Math.round(y) !== Math.round(y0)) {
    box.style.left = `${Math.round(x)}px`;
    box.style.top = `${Math.round(y)}px`;
    saveLyricsPreviewState();
  }
}

function setLyricsPreviewVisible(visible) {
  const box = $("lyricsPreview");
  if (!box) return;
  box.classList.toggle("hidden", !visible);
  if (visible) {
    if (!box.style.left || !box.style.top) {
      const rect = box.getBoundingClientRect();
      const x = Math.max(8, Math.round((window.innerWidth - rect.width) / 2));
      const y = Math.max(8, Math.round(window.innerHeight - rect.height - 72));
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
    }
    lyricsPreviewRendered = { title: null, current: null, next: null };
    updateLyricsPreview();
    clampLyricsPreviewPosition();
  }
  saveLyricsPreviewState();
}

function setLyricsPreviewLocked(locked) {
  const box = $("lyricsPreview");
  if (!box) return;
  box.dataset.locked = locked ? "true" : "false";
  if (locked && lyricsPreviewDrag) {
    lyricsPreviewDrag = null;
    box.classList.remove("dragging");
  }
  saveLyricsPreviewState();
}

function setLyricsPreviewLaneKind(kind) {
  const box = $("lyricsPreview");
  lyricsPreviewLaneKind = LYRICS_PREVIEW_LANE_KINDS.includes(kind) ? kind : "active";
  if (box) box.dataset.laneKind = lyricsPreviewLaneKind;
  lyricsPreviewRendered = { title: null, current: null, next: null };
  updateLyricsPreview();
  saveLyricsPreviewState();
}

// 位置快捷定位：底部居中 / 左下 / 右下 / 顶部居中 / 居中；同时把浮窗显示出来
function moveLyricsPreviewTo(position) {
  const box = $("lyricsPreview");
  if (!box) return;
  if (box.classList.contains("hidden")) {
    box.classList.remove("hidden");
    lyricsPreviewRendered = { title: null, current: null, next: null };
    updateLyricsPreview();
  }
  const rect = box.getBoundingClientRect();
  const width = rect.width || box.offsetWidth || 360;
  const height = rect.height || box.offsetHeight || 80;
  const gap = 12;
  const bottomY = window.innerHeight - height - 72;
  const topY = 96;
  let x = (window.innerWidth - width) / 2;
  let y = bottomY;
  switch (position) {
    case "bottom-left":
      x = gap;
      y = bottomY;
      break;
    case "bottom-right":
      x = window.innerWidth - width - gap;
      y = bottomY;
      break;
    case "top-center":
      x = (window.innerWidth - width) / 2;
      y = topY;
      break;
    case "center":
      x = (window.innerWidth - width) / 2;
      y = (window.innerHeight - height) / 2;
      break;
    case "bottom-center":
    default:
      x = (window.innerWidth - width) / 2;
      y = bottomY;
      break;
  }
  box.style.left = `${Math.round(clamp(x, 8, Math.max(8, window.innerWidth - width - 8)))}px`;
  box.style.top = `${Math.round(clamp(y, 8, Math.max(8, window.innerHeight - height - 8)))}px`;
  saveLyricsPreviewState();
}

(function initLyricsPreview() {
  const box = $("lyricsPreview");
  const close = $("btnLyricsPreviewClose");
  if (!box) return;
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(LYRICS_PREVIEW_KEY) || "null");
  } catch (error) {
    saved = null;
  }
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    box.style.left = `${saved.x}px`;
    box.style.top = `${saved.y}px`;
  }
  box.dataset.locked = saved && saved.locked ? "true" : "false";
  lyricsPreviewLaneKind = saved && LYRICS_PREVIEW_LANE_KINDS.includes(saved.laneKind)
    ? saved.laneKind
    : "active";
  box.dataset.laneKind = lyricsPreviewLaneKind;
  const clampPosition = (x, y) => ({
    x: clamp(x, 8, Math.max(8, window.innerWidth - box.offsetWidth - 8)),
    y: clamp(y, 8, Math.max(8, window.innerHeight - box.offsetHeight - 8)),
  });
  // 拖动：普通样式按住标题栏；隐藏标题栏（.lp-headless）后整个浮窗都能拖。
  // 监听挂在浮窗根节点上，两种模式共用一套逻辑；按钮与锁定时不触发。
  box.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest("button")) return;
    if (box.dataset.locked === "true") return;
    event.preventDefault();
    const rect = box.getBoundingClientRect();
    lyricsPreviewDrag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
    box.setPointerCapture(event.pointerId);
    box.classList.add("dragging");
  });
  box.addEventListener("pointermove", (event) => {
    if (!lyricsPreviewDrag) return;
    const point = clampPosition(
      event.clientX - lyricsPreviewDrag.dx,
      event.clientY - lyricsPreviewDrag.dy,
    );
    box.style.left = `${Math.round(point.x)}px`;
    box.style.top = `${Math.round(point.y)}px`;
  });
  const endDrag = (event) => {
    if (!lyricsPreviewDrag) return;
    lyricsPreviewDrag = null;
    box.classList.remove("dragging");
    try {
      box.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    saveLyricsPreviewState();
  };
  box.addEventListener("pointerup", endDrag);
  box.addEventListener("pointercancel", endDrag);
  // 兜底：指针在窗口外释放时也要结束拖动，避免指针状态卡住影响下拉框
  window.addEventListener("pointerup", () => {
    if (!lyricsPreviewDrag) return;
    lyricsPreviewDrag = null;
    box.classList.remove("dragging");
    saveLyricsPreviewState();
  });
  window.addEventListener("resize", () => clampLyricsPreviewPosition());
  if (close) close.addEventListener("click", () => setLyricsPreviewVisible(false));
  if (saved && saved.visible) setLyricsPreviewVisible(true);
})();

// ---------------------------------------------------------------------------
// 弹窗面板拖动：所有 .modal-panel 都按住标题栏拖动
// ---------------------------------------------------------------------------
(function initModalDrag() {
  document.querySelectorAll(".modal-panel").forEach((panel) => {
    const head = panel.querySelector(".modal-head");
    if (!head) return;
    let drag = null;
    head.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest("button, input, select, textarea, a")) return;
      const rect = panel.getBoundingClientRect();
      // 用固定定位接管居中，拖动时不会和 flex 居中互相打架
      panel.style.position = "fixed";
      panel.style.margin = "0";
      panel.style.left = `${rect.left}px`;
      panel.style.top = `${rect.top}px`;
      panel.style.maxHeight = `${Math.max(160, window.innerHeight - rect.top - 8)}px`;
      drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      head.setPointerCapture(event.pointerId);
      panel.classList.add("dragging");
      event.preventDefault();
    });
    head.addEventListener("pointermove", (event) => {
      if (!drag) return;
      const rect = panel.getBoundingClientRect();
      const left = clamp(event.clientX - drag.dx, 4, Math.max(4, window.innerWidth - rect.width - 4));
      const top = clamp(event.clientY - drag.dy, 4, Math.max(4, window.innerHeight - 44));
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
    });
    const endDrag = (event) => {
      if (!drag) return;
      drag = null;
      panel.classList.remove("dragging");
      try {
        head.releasePointerCapture(event.pointerId);
      } catch (error) {
        // 指针可能已经释放
      }
    };
    head.addEventListener("pointerup", endDrag);
    head.addEventListener("pointercancel", endDrag);
  });
})();

const trackEqController = createTrackEqController({
  state,
  api,
  player,
  setStatus,
});

const appearanceController = createAppearanceController({
  onThemeChange: () => {
    // 主题色同时作用于时间线画布（播放头/选区/循环区）、轨道 EQ 曲线与缩放光标
    draw();
    if (trackEqController && typeof trackEqController.draw === "function") {
      trackEqController.draw();
    }
    if (state.tool === "zoom") canvas.style.cursor = toolCursor();
    // 已开启“轨道配色跟随主题”时，换主题同步更新自动上色的轨道
    if (loadTrackTheme().enabled) syncTrackTheme().catch(() => {});
  },
  onShowLyricsPreview: () => setLyricsPreviewVisible(true),
  onPreviewLayout: () => clampLyricsPreviewPosition(),
  onPreviewPosition: (position) => moveLyricsPreviewTo(position),
  onPreviewLock: (locked) => setLyricsPreviewLocked(locked),
  onPreviewLane: (kind) => setLyricsPreviewLaneKind(kind),
  onUiPrefsChange: () => {
    // 紧凑模式改变了顶栏/侧栏尺寸，重新测量时间线与画布；减少动效本身不触发重排
    requestAnimationFrame(() => {
      timeline.resize();
      timeline.layout();
      draw();
      if (trackEqController && typeof trackEqController.draw === "function") {
        trackEqController.draw();
      }
      clampLyricsPreviewPosition();
    });
  },
  onTrackThemeToggle: (enabled) => {
    setTrackThemeEnabled(enabled).catch(() => {});
  },
});
$("btnAppearance").addEventListener("click", () => appearanceController.open());

// 窄屏“更多”菜单（901–1100px）：把外观、工具与模型、导出收进同一个菜单
const moreButton = $("btnMore");
if (moreButton) {
  moreButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 4, [
      { label: "外观设置…", action: () => appearanceController.open() },
      { label: "工具与模型", action: () => window.open("./tools.html", "_blank", "noopener") },
      { label: "导出音频缩混…", action: openExportDialog },
    ]);
  });
}

function openTrackEq(trackId) {
  return trackEqController.open(trackId);
}

// 测速对话框：先确认拍号（写入工程），再分析速度；优先 AI（Librosa），不可用时回退内置检测
let tempoDialogState = null;

function tempoSourceClip() {
  const selected = selectedClips();
  let clip = null;
  let source = "";
  if (selected.length) {
    clip = selected.reduce((best, item) => (
      !best || (item.src_out - item.src_in) > (best.src_out - best.src_in) ? item : best
    ), null);
    source = "选中片段";
  } else {
    for (const track of state.tracks) {
      if (!track.clips.length) continue;
      clip = track.clips.reduce((best, item) => (
        !best || (item.src_out - item.src_in) > (best.src_out - best.src_in) ? item : best
      ), null);
      source = `轨道「${track.name}」`;
      break;
    }
  }
  return { clip, source };
}

function openTempoDialog() {
  const { clip, source } = tempoSourceClip();
  if (!clip) {
    setStatus("时间线里没有可分析的音频", "warn");
    return;
  }
  tempoDialogState = { clipId: clip.id, source, analyzing: false, error: "", result: null };
  renderTempoDialog();
  $("tempoDialog")?.classList.remove("hidden");
}

function closeTempoDialog() {
  $("tempoDialog")?.classList.add("hidden");
  tempoDialogState = null;
}

function renderTempoDialog() {
  const body = $("tempoBody");
  const st = tempoDialogState;
  if (!body || !st) return;
  if (st.analyzing) {
    body.innerHTML = `
      <div class="tempo-wait"><span class="sep-spinner"></span>正在按 ${escapeHtml(state.timeSig)} 拍号分析速度…</div>
      <div class="op-desc">AI 节拍识别通常需要几秒；关闭窗口不会中断分析，但结果不会自动应用。</div>`;
    return;
  }
  if (st.result) {
    const r = st.result;
    body.innerHTML = `
      <div class="tempo-result">
        <div class="tempo-bpm"><b>${r.bpm.toFixed(2)}</b><span>BPM</span></div>
        <div class="tempo-meta">
          <span>拍号：<b>${escapeHtml(r.timeSig)}</b></span>
          <span>分析来源：${escapeHtml(r.method)}</span>
          ${r.analyzed ? `<span>分析时长：${Number(r.analyzed).toFixed(1)} 秒</span>` : ""}
          ${r.beats ? `<span>检测到 ${r.beats} 个节拍点</span>` : ""}
          ${r.key ? `<span>调性：${escapeHtml(r.key)}</span>` : ""}
          ${r.suggestedTimeSig
            ? `<span>AI 建议拍号：<b>${escapeHtml(r.suggestedTimeSig)}</b>（置信度 ${r.suggestedConfidence.toFixed(2)}）</span>`
            : ""}
        </div>
      </div>
      ${r.fallbackNote ? `<div class="op-desc">${escapeHtml(r.fallbackNote)}</div>` : ""}
      <div class="tempo-actions">
        ${r.suggestedTimeSig && r.suggestedTimeSig !== r.timeSig
          ? `<button id="btnTempoUseSuggested" class="chip">改用 ${escapeHtml(r.suggestedTimeSig)} 拍号</button>`
          : ""}
        <button id="btnTempoApply" class="primary">应用到项目（${r.bpm.toFixed(2)} BPM）</button>
        <button id="btnTempoRetry" class="chip">重新分析</button>
      </div>`;
    $("btnTempoApply")?.addEventListener("click", applyDetectedTempo);
    $("btnTempoUseSuggested")?.addEventListener("click", applySuggestedTimeSig);
    $("btnTempoRetry")?.addEventListener("click", () => {
      st.result = null;
      st.error = "";
      renderTempoDialog();
    });
    return;
  }
  body.innerHTML = `
    <div class="tempo-step">
      <div class="tempo-step-label">第 1 步：先定拍号</div>
      <label class="field tempo-sig-field">
        <span>拍号</span>
        <select id="tempoTimeSig">
          <option value="4/4">4/4</option>
          <option value="3/4">3/4</option>
          <option value="6/8">6/8</option>
          <option value="5/4">5/4</option>
          <option value="2/4">2/4</option>
        </select>
      </label>
      <div class="op-desc">分析对象：${escapeHtml(st.source)}。确认拍号后会先写入工程，再分析速度（BPM）。</div>
      <div class="tempo-step-label">第 2 步：分析速度</div>
      <div class="op-desc">优先使用 AI（Librosa 节拍识别）分析 BPM、节拍点与调性；未安装 AI 分析工具时自动回退到内置节拍检测。</div>
    </div>
    ${st.error ? `<div class="mm-error">${escapeHtml(st.error)}</div>` : ""}
    <div class="tempo-actions">
      <button id="btnTempoAnalyze" class="primary">确认拍号并分析速度</button>
    </div>`;
  const select = $("tempoTimeSig");
  if (select) select.value = state.timeSig || "4/4";
  $("btnTempoAnalyze")?.addEventListener("click", runTempoAnalysis);
}

async function runTempoAnalysis() {
  const st = tempoDialogState;
  if (!st || st.analyzing) return;
  const timeSig = $("tempoTimeSig")?.value || state.timeSig || "4/4";
  const clip = findClip(st.clipId);
  if (!clip) {
    st.error = "片段已不存在，请重新打开测速窗口";
    renderTempoDialog();
    return;
  }
  const projectId = state.activeProjectId;
  const button = $("btnDetectBpm");
  st.analyzing = true;
  st.error = "";
  st.result = null;
  renderTempoDialog();
  if (button) {
    button.disabled = true;
    button.classList.add("busy");
  }
  setStatus(`正在分析速度（${st.source}）…`);
  try {
    // 先定拍号：写入工程后再测速
    if (timeSig !== state.timeSig) {
      state.timeSig = timeSig;
      draw();
      player.setMetronome(state.metronome, state);
      await saveProjectTempo({ time_sig: timeSig }, `拍号已设为 ${timeSig}`);
    }
    let detected = null;
    let fallbackNote = "";
    try {
      const { task_id: taskId } = await api.analyzeMusic(clip.id);
      const data = await waitForTask(taskId, (task) => {
        const pct = Math.round((task.progress || 0) * 100);
        setStatus(`AI 速度分析：${task.message || "处理中"} ${pct}%`);
      });
      const bpm = Number(data && data.bpm);
      if (Number.isFinite(bpm) && bpm > 0) {
        const suggested = Number(data.time_signature);
        detected = {
          bpm: Math.round(bpm * 100) / 100,
          method: "AI 节拍分析（Librosa）",
          analyzed: Number(data.duration) || 0,
          beats: (data.beats || []).length,
          key: data.key
            ? `${data.key}${data.scale === "minor" ? " 小调" : (data.scale ? " 大调" : "")}`
            : "",
          suggestedTimeSig: [2, 3, 4, 5, 6].includes(suggested) ? `${suggested}/4` : "",
          suggestedConfidence: Number(data.time_signature_confidence) || 0,
        };
      }
    } catch (aiError) {
      fallbackNote = `AI 分析不可用（${aiError.message}），已改用内置节拍检测。`;
    }
    if (!detected) {
      const result = await api.detectBpm(clip.asset_id, clip.src_in, clip.src_out);
      const bpm = Number(result && result.bpm);
      if (!Number.isFinite(bpm) || bpm <= 0) throw new Error("未能估计出速度");
      detected = {
        bpm: Math.round(bpm * 100) / 100,
        method: "内置节拍检测",
        analyzed: Number(result.analyzed_seconds) || 0,
        beats: 0,
        key: "",
      };
    }
    if (state.activeProjectId !== projectId || tempoDialogState !== st) {
      setStatus(`测速完成：${detected.bpm} BPM（${detected.method}）；窗口已关闭或项目已切换，未自动应用`, "warn");
      return;
    }
    st.result = { ...detected, timeSig, fallbackNote };
    setStatus(`测速完成：${detected.bpm} BPM（${detected.method}），点击「应用到项目」生效`, "ok");
  } catch (error) {
    if (tempoDialogState === st) st.error = `测速失败：${error.message}`;
    setStatus(`测速失败：${error.message}`, "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("busy");
    }
    if (tempoDialogState === st) {
      st.analyzing = false;
      renderTempoDialog();
    }
  }
}

async function applySuggestedTimeSig() {
  const st = tempoDialogState;
  if (!st || !st.result || !st.result.suggestedTimeSig) return;
  const sig = st.result.suggestedTimeSig;
  try {
    state.timeSig = sig;
    st.result.timeSig = sig;
    draw();
    player.setMetronome(state.metronome, state);
    await saveProjectTempo({ time_sig: sig }, `拍号已改为 AI 建议的 ${sig}`);
    renderTempoDialog();
  } catch (error) {
    setStatus(`拍号保存失败：${error.message}`, "error");
  }
}

async function applyDetectedTempo() {
  const st = tempoDialogState;
  if (!st || !st.result) return;
  const { bpm, timeSig } = st.result;
  try {
    await api.updateProject(state.activeProjectId, { bpm });
    await syncProject({ preserveView: true });
    player.setMetronome(state.metronome, state);
    setStatus(`BPM 已设为 ${bpm}（${timeSig} 拍号）`, "ok");
    closeTempoDialog();
  } catch (error) {
    setStatus(`应用 BPM 失败：${error.message}`, "error");
  }
}

function detectProjectBpm() {
  openTempoDialog();
}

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

// 单击轨道头右侧的百分比，直接输入精确音量
function editTrackVolume(track, element) {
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

let volumeTimer = null;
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

// ---------------------------------------------------------------------------
// 顶栏按钮
// ---------------------------------------------------------------------------

$("btnPlay").addEventListener("click", togglePlay);
$("btnStop").addEventListener("click", stopPlayback);

$("btnLoop").addEventListener("click", () => {
  state.loop = !state.loop;
  // 第一次开启循环且还没有左右标记时，默认标记整段工程，
  // 这样时间尺上立刻能看到循环区间，再拖两端调整。
  if (state.loop && !currentLoopRange()) {
    const end = projectEnd();
    if (end > 0.1) setLoopRange(0, end, "");
  }
  updateLoopRangeUi();
  draw();
  const range = currentLoopRange();
  if (state.loop) {
    setStatus(
      range
        ? `循环播放已开启：${formatDuration(range.start)} – ${formatDuration(range.end)}（拖时间尺两端可调整）`
        : "循环播放已开启：在时间尺上右键可设置循环起止点",
    );
  } else {
    setStatus("循环播放已关闭");
  }
});

// 播放头跟随模式：翻页 / 连续 / 不跟随
const followModeSelect = $("followMode");
if (followModeSelect) {
  followModeSelect.value = state.followMode;
  followModeSelect.addEventListener("change", () => {
    const mode = FOLLOW_MODES.includes(followModeSelect.value) ? followModeSelect.value : "page";
    state.followMode = mode;
    state.followResumeAt = 0;
    try {
      localStorage.setItem("musicx.followMode", mode);
    } catch (error) {
      // 隐私模式下忽略持久化失败
    }
    setStatus(`播放头跟随：${FOLLOW_MODE_LABELS[mode]}`);
  });
}

async function saveProjectTempo(patch, message) {
  try {
    await api.updateProject(state.activeProjectId, patch);
    await syncProject({ preserveView: true });
    setStatus(message);
  } catch (error) {
    setStatus(`节拍设置失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
}

$("bpmInput").addEventListener("change", (event) => {
  const raw = Number(event.target.value);
  const bpm = clamp(Number.isFinite(raw) ? Math.round(raw * 100) / 100 : 120, 20, 300);
  event.target.value = String(bpm);
  state.bpm = bpm;
  draw();
  player.setMetronome(state.metronome, state);
  saveProjectTempo({ bpm }, `BPM 已设为 ${bpm}`);
});

$("timeSigSelect").addEventListener("change", (event) => {
  state.timeSig = event.target.value;
  draw();
  player.setMetronome(state.metronome, state);
  saveProjectTempo({ time_sig: state.timeSig }, `拍号已设为 ${state.timeSig}`);
});

$("btnSnap").addEventListener("click", () => {
  state.snapGrid = !state.snapGrid;
  $("btnSnap").classList.toggle("active", state.snapGrid);
  draw();
  setStatus(state.snapGrid ? "已开启节拍网格与吸附" : "已关闭节拍网格");
});

$("btnSpectrum").addEventListener("click", () => {
  state.spectralView = !state.spectralView;
  $("btnSpectrum").classList.toggle("active", state.spectralView);
  if (!state.spectralView) {
    state.spectralSelection = null;
    spectralDrag = null;
    hideSpectralPanel();
  }
  draw();
  setStatus(state.spectralView ? "已切换到频谱视图，可在片段上框选时间与频率" : "已切换到波形视图");
});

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
$("btnDetectBpm").addEventListener("click", detectProjectBpm);
$("btnTempoClose")?.addEventListener("click", closeTempoDialog);
$("btnTempoCancel")?.addEventListener("click", closeTempoDialog);
$("btnMetronome").addEventListener("click", () => {
  state.metronome = !state.metronome;
  $("btnMetronome").classList.toggle("active", state.metronome);
  player.setMetronome(state.metronome, state);
  setStatus(state.metronome ? "节拍器已开启（播放时按 BPM 发声）" : "节拍器已关闭");
});

// 监听速度：改的是播放倍数，不是工程数据。歌词/波形/节拍器都跟同一条
// 播放头时钟走，所以不需要给它们单独做一套"加速"，也不会错位。
async function applyPlayRate(value) {
  const rate = clampRate(value);
  // 必须先按旧速率取当前素材时间，再改速率；否则旧时间会被新速率放大导致跳点
  const position = player.playing ? player.currentTime() : null;
  state.playRate = rate;
  player.setRate(rate);
  const select = $("playRate");
  if (select) select.classList.toggle("engaged", Math.abs(rate - 1) > 0.001);
  if (position !== null) {
    // 播放中改速度：从当前播放头重新调度，素材时间点不变
    state.playhead = position;
    try {
      const result = await player.play(position, state);
      reportSkippedPlaybackClips(result);
      startTick();
    } catch (error) {
      setStatus(`切换速度失败：${error.message}`, "error");
    }
  }
  if (Math.abs(rate - 1) > 0.001) {
    setStatus(`监听速度 ${rate}×（不改变工程与导出；变速不变调）`);
  } else {
    setStatus("监听速度已恢复正常");
  }
  updateLyricsPreview();
}

$("playRate").addEventListener("change", (event) => {
  applyPlayRate(Number(event.target.value));
});
$("timecode").addEventListener("click", (event) => {
  const seg = event.target.closest(".tc-seg");
  if (seg) {
    event.stopPropagation();
    startTimecodeEdit(seg);
    return;
  }
  openGotoDialog();
});
$("btnGotoClose").addEventListener("click", () => $("gotoDialog").classList.add("hidden"));
$("btnGotoApply").addEventListener("click", applyGoto);
$("gotoUnit").addEventListener("change", () => {
  $("gotoValue").value = formatGotoValue($("gotoUnit").value, state.playhead);
  updateGotoPreview();
});
$("gotoValue").addEventListener("input", updateGotoPreview);
$("gotoValue").addEventListener("keydown", (event) => {
  event.stopPropagation();
  if (event.key === "Enter") {
    event.preventDefault();
    applyGoto();
  } else if (event.key === "Escape") {
    event.preventDefault();
    $("gotoDialog").classList.add("hidden");
  }
});
$("gotoDialog").addEventListener("click", (event) => {
  if (event.target.id === "gotoDialog") $("gotoDialog").classList.add("hidden");
});
$("btnMarker").addEventListener("click", addMarker);
$("btnDelete").addEventListener("click", () => deleteWithShortcut(false));
$("btnExport").addEventListener("click", openExportDialog);
$("btnExportClose").addEventListener("click", () => $("exportDialog").classList.add("hidden"));
$("btnExportCancel").addEventListener("click", () => $("exportDialog").classList.add("hidden"));
$("btnExportStart").addEventListener("click", exportProject);
$("exportDialog").addEventListener("click", (event) => {
  if (event.target.id === "exportDialog") $("exportDialog").classList.add("hidden");
});
$("exportFormat").addEventListener("change", updateExportForm);
$("exportSampleRate").addEventListener("change", updateExportForm);
$("exportChannels").addEventListener("change", updateExportForm);
$("exportBitDepth").addEventListener("change", updateExportForm);
$("exportBitrate").addEventListener("change", updateExportForm);
$("exportLyricsFile").addEventListener("change", updateExportForm);
$("exportLoopRange")?.addEventListener("change", updateExportForm);
$("btnFit").addEventListener("click", fitView);
$("btnZoomIn").addEventListener("click", () => setZoom(state.pxPerSec * 2, viewCenterTime()));
$("btnZoomOut").addEventListener("click", () => setZoom(state.pxPerSec / 2, viewCenterTime()));
$("locatorL")?.addEventListener("click", () => seek(currentLocators().left));
$("locatorR")?.addEventListener("click", () => seek(currentLocators().right));
bindLocatorEditor("left");
bindLocatorEditor("right");
$("btnUndo").addEventListener("click", undoEdit);
$("btnRedo").addEventListener("click", redoEdit);


// ---------------------------------------------------------------------------
// 键盘快捷键
// ---------------------------------------------------------------------------

// Esc 统一关闭普通弹窗：外观与输入弹窗各自处理（它们会 preventDefault），
// 这里负责导出/项目/歌词/轨道/链接/登录等既有弹窗；带输入框的弹窗若自身已处理则跳过。
window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const modals = [...document.querySelectorAll(".modal:not(.hidden)")].filter(
    (modal) => modal.id !== "appearanceDialog" && modal.id !== "promptDialog",
  );
  const top = modals[modals.length - 1];
  if (!top) return;
  event.preventDefault();
  if (top.id === "wordEditorDialog") closeWordEditor();
  else top.classList.add("hidden");
});

window.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
    return;
  }
  // 弹窗或启动页打开时不要让空格、Delete 等快捷键穿透到时间线
  if (document.getElementById("bootScreen")) return;
  if (document.querySelector(".modal:not(.hidden)")) return;
  if (state.selectedLyric && !event.ctrlKey && !event.metaKey) {
    const items = selectedLyricItems();
    if (items.length) {
      const step = event.shiftKey ? 0.5 : 0.05;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const delta = event.key === "ArrowRight" ? step : -step;
        for (const item of items) {
          item.line.time = Math.max(
            0,
            Math.round(((Number(item.line.time) || 0) + delta) * 1000) / 1000,
          );
        }
        const lanes = new Set(items.map((item) => item.lane));
        for (const laneIndex of lanes) sortLaneLines(state.lyrics.lanes[laneIndex]);
        refreshLyricSelection(items, items[0].line);
        if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
        draw();
        scheduleLyricSave();
        return;
      }
      if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        const lanes = state.lyrics.lanes;
        const valid = items.every((item) => {
          const target = item.lane + direction;
          return target >= 0 && target < lanes.length;
        });
        if (!valid) return;
        const moving = items.map((item) => ({ line: item.line, from: item.lane, to: item.lane + direction }));
        for (const entry of moving) {
          const source = lanes[entry.from];
          const index = source.lines.indexOf(entry.line);
          if (index >= 0) source.lines.splice(index, 1);
        }
        for (const entry of moving) lanes[entry.to].lines.push(entry.line);
        for (const laneIndex of new Set(moving.map((entry) => entry.to))) {
          sortLaneLines(lanes[laneIndex]);
        }
        refreshLyricSelection(items, items[0].line);
        state.activeLyricLane = clamp(
          state.selectedLyric ? state.selectedLyric.lane : 0,
          0,
          lanes.length - 1,
        );
        if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
        renderTrackHeaders();
        draw();
        scheduleLyricSave();
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        deleteWithShortcut(event.shiftKey);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const laneIndex = state.selectedLyric ? state.selectedLyric.lane : items[0].lane;
        seek(Math.max(0, timeline.lyricsTime(state.lyrics.lanes[laneIndex], items[0].line)));
        return;
      }
    }
  }
  if (event.ctrlKey || event.metaKey) {
    const combo = event.key.toLowerCase();
    // Ctrl+, 打开外观设置；Ctrl+Shift+L 切换桌面歌词浮窗
    if (combo === ",") {
      event.preventDefault();
      appearanceController.open();
      return;
    }
    if (event.shiftKey && combo === "l") {
      event.preventDefault();
      const previewBox = $("lyricsPreview");
      if (previewBox) setLyricsPreviewVisible(previewBox.classList.contains("hidden"));
      return;
    }
    if (combo === "z") {
      event.preventDefault();
      if (event.shiftKey) redoEdit();
      else undoEdit();
      return;
    }
    if (combo === "y") {
      event.preventDefault();
      redoEdit();
      return;
    }
    if (combo === "c") {
      event.preventDefault();
      copySelection();
      return;
    }
    if (combo === "x") {
      event.preventDefault();
      cutSelection();
      return;
    }
    if (combo === "v") {
      event.preventDefault();
      pasteClipboard();
      return;
    }
    if (combo === "d") {
      event.preventDefault();
      duplicateSelection();
      return;
    }
    if (combo === "g") {
      event.preventDefault();
      openGotoDialog();
      return;
    }
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
    event.preventDefault();
    selectAllItems();
    return;
  }
  if (!event.ctrlKey && !event.metaKey && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === "v") {
      setTool("select");
      return;
    }
    if (key === "r") {
      setTool("razor");
      return;
    }
    if (key === "g") {
      setTool("glue");
      return;
    }
    if (key === "e") {
      setTool("eraser");
      return;
    }
    if (key === "y") {
      setTool("audition");
      return;
    }
    if (key === "z") {
      setTool("zoom");
      return;
    }
    if (key === "m") {
      event.preventDefault();
      addMarker();
      return;
    }
  }
  if (event.code === "Space") {
    event.preventDefault();
    togglePlay();
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    deleteWithShortcut(event.shiftKey);
  } else if (event.key.toLowerCase() === "s") {
    splitSelected();
  } else if (event.key.toLowerCase() === "l") {
    $("btnLoop").click();
  } else if (event.key === "Home") {
    seek(0);
  }
});

window.addEventListener("resize", () => {
  timeline.layout();
  draw();
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function reportBootProgress(value, text) {
  const boot = window.MusicxBoot;
  if (boot && typeof boot.setProgress === "function") boot.setProgress(value, text);
}

async function boot() {
  reportBootProgress(0.04, "正在读取工程与素材");
  // 从工程选择页跳转过来时带 ?project=<id>；显式激活对应工程，
  // 编辑器和已有工程打开逻辑仍统一走 syncProject()。
  const requestedProject = Number(new URLSearchParams(window.location.search).get("project"));
  if (Number.isInteger(requestedProject) && requestedProject > 0) {
    try {
      await api.activateProject(requestedProject);
    } catch (error) {
      setStatus(`打开指定工程失败：${error.message}`, "error");
    }
  }
  try {
    await syncProject();
    setStatus("就绪");
  } catch (error) {
    setStatus(`初始化失败：${error.message}`, "error");
  }

  // 首次播放卡顿来自首次 fetch + decodeAudioData，这里在启动页里提前完成
  const hasClips = state.tracks.some((track) => track.clips.length > 0);
  if (hasClips) {
    reportBootProgress(0.2, "正在准备音频引擎");
    try {
      const result = await player.preload(state, (fraction, asset, done, total) => {
        const name = asset && asset.name ? asset.name : "音频素材";
        reportBootProgress(
          0.2 + fraction * 0.66,
          `正在预解码 ${name}（${done}/${total}）`,
        );
      });
      if (result.streaming) {
        reportBootProgress(0.86, "大工程已启用流式播放 · 播放时按需加载");
      } else if (result.failed) {
        reportBootProgress(0.86, `已准备 ${result.total - result.failed} 段音频，${result.failed} 段读取失败`);
      } else {
        reportBootProgress(0.86, `音频已就绪 · 共 ${result.total} 段`);
      }
    } catch (error) {
      // 预热失败不影响进入工作区，首次播放时仍会按需加载
      reportBootProgress(0.86, "音频预热失败，将在首次播放时按需加载");
    }
  } else {
    reportBootProgress(0.86, "工程里还没有音频");
  }

  reportBootProgress(0.92, "正在准备界面");
  loadFavorites();

  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  reportBootProgress(0.99, "即将进入工作区");
  if (window.MusicxBoot && typeof window.MusicxBoot.finish === "function") {
    window.MusicxBoot.finish();
  }

  const demucsItem = document.querySelector('.engine-item[data-engine="demucs"]');
  const pymssItem = document.querySelector('.engine-item[data-engine="pymss"]');
  if (demucsItem) demucsItem.querySelector(".engine-state").textContent = "检测中…";
  if (pymssItem) pymssItem.querySelector(".engine-state").textContent = "检测中…";
  ensureEngines().then((engines) => {
    updateEngineList();
    if (engines.ffmpeg && !engines.ffmpeg.available) {
      setStatus("未检测到 FFmpeg：导入、波形和导出不可用", "error");
    }
  }).catch(() => {
    if (demucsItem) {
      demucsItem.querySelector(".engine-state").textContent = "不可用";
      demucsItem.querySelector(".engine-state").classList.add("error");
    }
  });
}

boot();
