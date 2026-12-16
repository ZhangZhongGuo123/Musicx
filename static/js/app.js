import { api } from "./api.js";
import { AUDIO_SPEC, applyAudioSpec, trackEqBands } from "./audio-spec.js";
import { Player, clampRate } from "./player.js";
import { Timeline, RULER_H, TRACK_H, LYRIC_LANE_H, MAX_TIMELINE_WIDTH } from "./timeline.js";

const $ = (id) => document.getElementById(id);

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
const MIN_CLIP = 0.05;
const MAX_ZOOM = 2000000;
const TRACK_COLORS = ["#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24", "#34d399", "#fb7185"];

const TRACK_EQ_COLORS = ["#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24"];
const LYRIC_TRACK_COLORS = {
  original: "#fbbf24",
  translation: "#22d3ee",
  transliteration: "#a78bfa",
  custom: "#60a5fa",
};

const RULER_UNITS = ["bars", "seconds", "samples"];
const RULER_UNIT_LABELS = { bars: "小节 / 拍", seconds: "秒", samples: "采样点" };

function loadRulerUnit() {
  try {
    const saved = localStorage.getItem("musicx.rulerUnit");
    return RULER_UNITS.includes(saved) ? saved : "bars";
  } catch (error) {
    return "bars";
  }
}

const state = {
  project: null,
  projects: [],
  activeProjectId: null,
  assets: [],
  assetMap: new Map(),
  markers: [],
  tracks: [],
  selection: null,
  selectedIds: new Set(),
  activeTrackIndex: 0,
  playhead: 0,
  pxPerSec: 60,
  viewDuration: 30,
  loop: false,
  marquee: null,
  bpm: 120,
  timeSig: "4/4",
  metronome: false,
  playRate: 1,
  snapGrid: false,
  spectralView: false,
  spectralSelection: null,
  selectedAssetId: null,
  assetFilter: "",
  collapsedAssets: new Set(),
  tool: "select",
  dropPreview: null,
  draggingAssetId: null,
  lyrics: { title: "", artist: "", album: "", offset_ms: 0, export_format: "lrc", lines: [], lanes: [] },
  selectedLyric: null,
  selectedLyrics: new Set(),
  activeLyricLane: 0,
  viewOrigin: 0,
  rulerUnit: loadRulerUnit(),
  sampleOverrides: new Map(),
};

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

let drag = null;
// 拖拽贴到视口边缘时的自动滚动方向，{x:0,y:0} 表示不滚
let activeDragEdge = { x: 0, y: 0 };
let edgeScrollFrame = 0;
let sampleDrag = null;
let lyricDrag = null;
let lyricDurationDrag = null;
let lyricMarquee = null;
let lyricSaveTimer = null;
let lyricsImportMode = "replace";
let pan = null;
let marqueeDrag = null;
let spectralDrag = null;
let scrub = null;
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
const fullCatalogState = {
  uvr: { loaded: false, loading: false },
  pymss: { loaded: false, loading: false },
};
function normalizeEngine(value) {
  return value === "uvr" || value === "pymss" ? value : "demucs";
}

function savedSetupEngine() {
  try {
    return normalizeEngine(localStorage.getItem("musicx.setup.engine"));
  } catch (err) {
    return "demucs";
  }
}
const separationOptions = {
  engine: savedSetupEngine(),
  model: null,
  modelByEngine: { demucs: null, uvr: null, pymss: null },
  device: "cuda",
  place: true,
  mode: "remix",
};
let mixerMeterTimer = null;
let mixerSaveTimer = null;
let renderRefreshTimer = null;

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function maxZoom() {
  // 采用虚拟时间窗口后，不再受整首时长限制，可直接放大到单采样级
  return MAX_ZOOM;
}

function viewCenterTime() {
  return timeline.xToTime(scrollEl.clientWidth / 2);
}

function projectSpan() {
  return Math.max(
    30,
    state.viewDuration || 30,
    scrollEl.clientWidth / Math.max(1, state.pxPerSec),
  );
}

// 让某个时间点回到可见窗口内；只移动视图，不改画布尺寸
function ensureTimeVisible(time, margin = 24) {
  const width = scrollEl.clientWidth;
  const x = timeline.timeToX(time);
  if (x >= margin && x <= width - margin) return false;
  const span = width / Math.max(1, state.pxPerSec);
  // 播放跟随时把播放头放到视口左侧 20%，避免每次都跳到正中间
  return timeline.setOrigin(time - span * 0.2);
}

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

function formatDuration(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "";
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(0)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

function formatTimecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const millis = Math.floor((safe - Math.floor(safe)) * 1000);
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

function projectEnd() {
  let end = 0;
  for (const track of state.tracks) {
    for (const clip of track.clips) {
      end = Math.max(end, clip.start + clip.src_out - clip.src_in);
    }
  }
  return end;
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
}

function clearSelection() {
  state.selectedIds = new Set();
  state.selection = null;
}

function selectClip(clipId, additive = false) {
  if (!clipId) {
    clearSelection();
    return;
  }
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
  state.tracks.forEach((track) => track.clips.forEach((clip) => ids.push(clip.id)));
  setSelection(ids, ids[0] || null);
  renderInspector();
  draw();
}

// 统一全选：音频片段与歌词块一起进入同一套选择状态
function selectAllItems() {
  const ids = [];
  state.tracks.forEach((track) => track.clips.forEach((clip) => ids.push(clip.id)));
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
      : `<button data-index="${index}" class="${item.danger ? "danger" : ""}">${escapeHtml(item.label)}</button>`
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
    await api.activateProject(projectId);
    await syncProject();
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
    await api.createProject(input.trim() || "新项目");
    await syncProject();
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
    await api.deleteProject(state.activeProjectId);
    await syncProject();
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
  setStatus("正在扫描未引用的文件…");
  try {
    const report = await api.getStorage(6);
    const total = report.total || { count: 0, bytes: 0 };
    if (!total.count) {
      setStatus("没有可清理的残留文件", "ok");
      return;
    }
    const names = { assets: "素材", peaks: "波形缓存", spectra: "频谱缓存", derived: "分轨产物" };
    const detail = Object.entries(report.categories || {})
      .filter(([, value]) => value.count)
      .map(([key, value]) => `${names[key] || key} ${value.count} 个`)
      .join("，");
    const mega = (total.bytes / 1048576).toFixed(1);
    const ok = await askConfirm(
      "清理未引用文件",
      `发现 ${total.count} 个未被引用的文件（约 ${mega} MB）：${detail}\n\n`
      + "不会删除导出成品、正在使用的素材和最近 6 小时内的文件。继续清理？",
      { confirmText: "开始清理" },
    );
    if (!ok) {
      setStatus("已取消清理");
      return;
    }
    const result = await api.cleanupStorage(["assets", "peaks", "spectra", "derived"], 6);
    setStatus(
      `已清理 ${result.removed} 个文件，释放 ${(result.bytes / 1048576).toFixed(1)} MB`,
      "ok",
    );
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

async function waitForTask(taskId, onUpdate = null, interval = 700) {
  for (;;) {
    const task = await api.getTask(taskId);
    if (onUpdate) onUpdate(task);
    if (task.status === "done") return task.result;
    if (task.status === "error") throw new Error(task.message || "任务失败");
    if (task.status === "cancelled") throw new Error(task.message || "任务已取消");
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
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

function snapStep() {
  const steps = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];
  return steps.find((step) => step * state.pxPerSec >= 7) || 5;
}

function snapTime(value, free = false) {
  // 按住 Shift：临时关闭所有吸附与步进，完全自由拖动
  if (free) {
    return Math.max(0, Math.round(value * 1000) / 1000);
  }
  let result = value;
  if (state.snapGrid) {
    const beat = 60 / (state.bpm || 120);
    const beatsPerBar = parseInt(String(state.timeSig || "4/4"), 10) || 4;
    const grid = beat * state.pxPerSec >= 18 ? beat : beat * beatsPerBar;
    result = Math.round(value / grid) * grid;
  } else {
    const step = snapStep();
    result = Math.round(value / step) * step;
  }
  if (Math.abs((value - state.playhead) * state.pxPerSec) < 6) {
    result = state.playhead;
  }
  return Math.max(0, Math.round(result * 1000) / 1000);
}

function updateViewDuration() {
  state.viewDuration = Math.max(30, projectEnd() + 5);
}

// ---------------------------------------------------------------------------
// 时间定位（小节 / 拍、秒、采样点）
// ---------------------------------------------------------------------------

function sampleRate() {
  return Number(state.project && state.project.sample_rate) || 48000;
}

function beatsPerBar() {
  return Math.max(1, parseInt(String(state.timeSig || "4/4"), 10) || 4);
}

function secondsPerBeat() {
  const bpm = Math.max(20, Math.min(300, Number(state.bpm) || 120));
  return 60 / bpm;
}

// 把一个时间点换算成小节、拍、采样点
function positionParts(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const perBar = beatsPerBar();
  const totalBeats = safe / secondsPerBeat();
  const barIndex = Math.floor(totalBeats / perBar);
  const beat = totalBeats - barIndex * perBar;
  return {
    bar: barIndex + 1,
    beat: beat + 1,
    beatFraction: beat,
    samples: Math.round(safe * sampleRate()),
    seconds: safe,
  };
}

// 小节显示：17.3 表示第 17 小节第 3 拍，拍可带小数
function formatBars(seconds, digits = 2) {
  const parts = positionParts(seconds);
  let beatText = parts.beat.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  if (!beatText) beatText = "1";
  return `${parts.bar}.${beatText}`;
}

function parseBars(text) {
  const cleaned = String(text || "")
    .trim()
    .replace(/[，,]/g, " ")
    .replace(/[．。]/g, ".")
    .replace(/\s+/g, " ");
  if (!cleaned) return null;
  let bar;
  let beat = 1;
  let match = cleaned.match(/^(\d+)\s+(\d+(?:\.\d+)?)$/);
  if (match) {
    bar = Number(match[1]);
    beat = Number(match[2]);
  } else {
    match = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
    if (!match) return null;
    bar = Number(match[1]);
    if (match[3] !== undefined) {
      // bar.beat.sixteenth
      beat = Number(match[2]) + (Math.max(0, Number(match[3]) - 1)) / 4;
    } else if (match[2] !== undefined) {
      beat = Number(match[2]);
    }
  }
  if (!Number.isFinite(bar) || bar < 1) return null;
  if (!Number.isFinite(beat) || beat < 1) return null;
  return ((bar - 1) * beatsPerBar() + (beat - 1)) * secondsPerBeat();
}

function parseSeconds(text) {
  const cleaned = String(text || "").trim();
  const match = cleaned.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (match) return Number(match[1]) * 60 + Number(match[2]);
  const value = Number(cleaned);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parseGoto(unit, text) {
  if (unit === "samples") {
    const value = Number(String(text || "").replace(/[,，\s]/g, ""));
    return Number.isFinite(value) && value >= 0 ? value / sampleRate() : null;
  }
  if (unit === "seconds") return parseSeconds(text);
  return parseBars(text);
}

function formatGotoValue(unit, seconds) {
  if (unit === "samples") return String(positionParts(seconds).samples);
  if (unit === "seconds") return formatTimecode(seconds);
  return formatBars(seconds, 3);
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
  updateLyricsPreview();
}

function applyTimecodeSegment(key, num) {
  const parts = positionParts(state.playhead);
  const perBar = beatsPerBar();
  const spb = secondsPerBeat();
  let time = state.playhead;
  if (key === "samples") {
    time = Math.max(0, Math.round(num)) / sampleRate();
  } else if (key === "bar") {
    const bar = Math.max(1, Math.floor(num));
    time = ((bar - 1) * perBar + parts.beatFraction) * spb;
  } else if (key === "beat") {
    const beat = Math.max(1, Math.min(perBar, num));
    const fraction = parts.beatFraction - Math.floor(parts.beatFraction);
    time = ((parts.bar - 1) * perBar + (beat - 1) + fraction) * spb;
  } else if (key === "sixteenth") {
    const n = Math.max(0, Math.min(3, Math.floor(num)));
    const base = Math.floor(parts.beatFraction);
    time = ((parts.bar - 1) * perBar + base + n / 4) * spb;
  } else {
    const totalMs = Math.round(Math.max(0, state.playhead) * 1000);
    let minutes = Math.floor(totalMs / 60000);
    let seconds = Math.floor((totalMs % 60000) / 1000);
    let millis = totalMs % 1000;
    if (key === "min") minutes = Math.max(0, Math.floor(num));
    else if (key === "sec") seconds = Math.max(0, Math.min(59, Math.floor(num)));
    else millis = Math.max(0, Math.min(999, Math.floor(num)));
    time = minutes * 60 + seconds + millis / 1000;
  }
  seek(time);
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

// ---------------------------------------------------------------------------
// 项目状态
// ---------------------------------------------------------------------------

async function syncProject(options = {}) {
  const data = await api.getProject();
  applyProject(data, options);
}

function applyProject(data, options = {}) {
  const firstLoad = !state.project;
  const previousProjectId = state.project ? state.project.id : null;
  const scrollLeft = scrollEl.scrollLeft;
  const zoom = state.pxPerSec;
  const origin = state.viewOrigin;

  state.project = data.project;
  state.projects = data.projects || [];
  // 后端下发的音频参数（EQ 频段、包络与增益范围）优先于本地默认值
  applyAudioSpec(data.spec);
  state.activeProjectId = data.active_project_id || data.project.id;
  state.assets = data.assets;
  state.assetMap = new Map(data.assets.map((asset) => [asset.id, asset]));
  state.markers = data.markers || [];
  state.tracks = data.tracks;
  state.lyrics = normalizeLyrics(data.lyrics);
  if (previousProjectId !== null && previousProjectId !== state.project.id) {
    clearLyricSelection();
    state.activeLyricLane = 0;
    // 切换项目时清掉上一个工程的素材搜索和折叠状态
    state.assetFilter = "";
    state.collapsedAssets.clear();
    const searchInput = $("assetSearch");
    if (searchInput) searchInput.value = "";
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
}

// ---------------------------------------------------------------------------
// 侧栏渲染
// ---------------------------------------------------------------------------

function buildRemixIndex() {
  const groups = new Map();
  const hidden = new Set();
  state.tracks.forEach((track) => {
    track.clips.forEach((clip) => {
      const remix = clip.remix;
      if (!remix) return;
      const parent = remix.source_asset_id && state.assetMap.has(remix.source_asset_id)
        ? remix.source_asset_id
        : clip.asset_id;
      hidden.add(remix.mix_asset_id);
      remix.stems.forEach((stem) => hidden.add(stem.asset_id));
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push({ remix, clip });
    });
  });
  return { groups, hidden };
}

const STEM_DOT_COLORS = {
  vocals: "#22d3ee",
  lead: "#f472b6",
  backing: "#fbbf24",
  drums: "#60a5fa",
  bass: "#a78bfa",
  other: "#fbbf24",
  guitar: "#34d399",
  piano: "#fb7185",
  instrumental: "#8b98a5",
};

function assetExtLabel(name) {
  return (String(name || "").match(/\.([a-z0-9]{2,4})$/i) || [null, "AUD"])[1].toUpperCase();
}

function highlightMatch(text, keyword) {
  const source = String(text || "");
  if (!keyword) return escapeHtml(source);
  const index = source.toLowerCase().indexOf(keyword);
  if (index < 0) return escapeHtml(source);
  return `${escapeHtml(source.slice(0, index))}<mark>${escapeHtml(source.slice(index, index + keyword.length))}</mark>${escapeHtml(source.slice(index + keyword.length))}`;
}

function renderAssetEmpty(list, keyword) {
  if (!state.assets.length) {
    list.innerHTML = `
      <div class="asset-empty">
        <i class="ui-icon icon-waves"></i>
        <p>还没有素材</p>
        <span>点击「上传」或把音频拖进窗口</span>
      </div>`;
    return;
  }
  list.innerHTML = `
    <div class="asset-empty">
      <i class="ui-icon icon-search"></i>
      <p>没有匹配的素材</p>
      <span>${keyword ? "换个关键词，或清除当前搜索" : "素材列表为空"}</span>
      ${keyword ? '<button type="button" data-clear-search>清除搜索</button>' : ""}
    </div>`;
}

function renderAssets() {
  const list = $("assetList");
  if (!list) return;
  const keyword = state.assetFilter.trim().toLowerCase();
  const summaryEl = $("assetSummary");
  const countEl = $("assetCount");
  const clearButton = $("btnAssetSearchClear");
  if (clearButton) clearButton.classList.toggle("hidden", !keyword);

  if (!state.assets.length) {
    if (summaryEl) summaryEl.textContent = "全部素材";
    if (countEl) countEl.textContent = "0 个";
    renderAssetEmpty(list, keyword);
    return;
  }

  const { groups, hidden } = buildRemixIndex();
  const visibleAssets = state.assets.filter(
    (asset) => !hidden.has(asset.id) || groups.has(asset.id),
  );
  const assets = visibleAssets.filter((asset) => {
    if (!keyword) return true;
    if (asset.name.toLowerCase().includes(keyword)) return true;
    return (groups.get(asset.id) || []).some(({ remix }) => (
      remix.stems.some((stem) => (stem.label || stem.name).toLowerCase().includes(keyword))
    ));
  });

  if (summaryEl) summaryEl.textContent = keyword ? "搜索结果" : "全部素材";
  if (countEl) {
    countEl.textContent = keyword
      ? `${assets.length} / ${visibleAssets.length}`
      : `${assets.length} 个`;
  }
  if (!assets.length) {
    renderAssetEmpty(list, keyword);
    return;
  }

  const html = assets.map((asset) => {
    const ext = assetExtLabel(asset.name);
    const extClass = `ext-${ext.toLowerCase()}`;
    const meta = `${(asset.sample_rate / 1000).toFixed(1)} kHz · ${asset.channels === 2 ? "立体声" : "单声道"}`;
    const selected = state.selectedAssetId === asset.id ? " selected" : "";
    const nameHtml = highlightMatch(asset.name, keyword);
    const group = groups.get(asset.id);

    if (!group) {
      return `
        <div class="asset-item${selected}" draggable="true" data-id="${asset.id}" title="${escapeHtml(asset.name)} · ${formatDuration(asset.duration)} · 双击插入，或拖到轨道">
          <span class="asset-ext ${extClass}">${escapeHtml(ext)}</span>
          <div class="asset-main">
            <div class="asset-name-row">
              <span class="asset-name">${nameHtml}</span>
            </div>
            <div class="asset-meta">${meta}</div>
          </div>
          <div class="asset-tail">
            <span class="asset-dur">${formatDuration(asset.duration)}</span>
            <div class="asset-actions">
              <button class="asset-act" data-insert="${asset.id}" title="插入到当前轨道"><i class="ui-icon icon-track-add"></i></button>
              <button class="asset-act danger" data-delete="${asset.id}" title="删除素材"><i class="ui-icon icon-trash"></i></button>
            </div>
          </div>
        </div>
      `;
    }

    const remix = group[0].remix;
    const expanded = keyword ? true : !state.collapsedAssets.has(asset.id);
    const stems = expanded ? `
      <div class="asset-stems">
        ${remix.stems.map((stem) => {
          const label = stem.label || stem.name;
          const stemSelected = state.selectedAssetId === stem.asset_id ? " selected" : "";
          const matched = keyword && String(label).toLowerCase().includes(keyword) ? " matched" : "";
          const color = STEM_DOT_COLORS[stem.stem] || "var(--muted-2)";
          return `
            <div class="asset-stem${stemSelected}${matched}" draggable="true" data-id="${stem.asset_id}" title="${escapeHtml(stem.name)} · 双击插入，或拖到轨道">
              <span class="stem-dot" style="--stem-color:${color}"></span>
              <span class="stem-name">${highlightMatch(label, keyword)}</span>
              <span class="stem-gain">${Math.round((remix.gains[stem.stem] ?? 1) * 100)}%</span>
            </div>
          `;
        }).join("")}
      </div>
    ` : "";
    return `
      <div class="asset-group-block">
        <div class="asset-item grouped${selected}" draggable="true" data-id="${asset.id}" title="${escapeHtml(asset.name)} · ${formatDuration(asset.duration)} · 双击插入，或拖到轨道">
          <span class="asset-ext ${extClass}">${escapeHtml(ext)}</span>
          <div class="asset-main">
            <div class="asset-name-row">
              <span class="asset-name">${nameHtml}</span>
              <span class="asset-tag">再平衡</span>
            </div>
            <div class="asset-meta">${meta} · ${remix.stems.length} 个分轨</div>
          </div>
          <div class="asset-tail">
            <span class="asset-dur">${formatDuration(asset.duration)}</span>
            <button class="asset-expand${expanded ? " open" : ""}" data-expand="${asset.id}" title="${expanded ? "收起分轨" : "展开分轨"}">${expanded ? "▾" : "▸"}</button>
          </div>
        </div>
        ${stems}
      </div>
    `;
  }).join("");

  const scrollTop = list.scrollTop;
  list.innerHTML = html;
  list.scrollTop = scrollTop;
}

function renderTrackHeaders() {
  const wrap = $("trackHeaders");
  const soloMode = state.tracks.some((track) => track.solo);
  const trackIds = new Set(state.tracks.map((track) => track.id));
  const lanes = (state.lyrics && Array.isArray(state.lyrics.lanes)) ? state.lyrics.lanes : [];
  const displayLanes = lanes.length ? lanes : [newLyricLane("歌词", "original")];
  const laneCount = displayLanes.length;

  // 歌词轨和音频轨共用一套轨道头样式、编号与操作
  const lyricRows = displayLanes.map((lane, laneIndex) => {
    const active = laneIndex === state.activeLyricLane;
    const color = LYRIC_TRACK_COLORS[lane.kind] || LYRIC_TRACK_COLORS.custom;
    const kindLabel = LYRIC_LANE_KIND_NAMES[lane.kind] || "歌词";
    return `
    <div class="track-header lyric-track ${active ? "active" : ""}"
         data-lyric-lane="${laneIndex}"
         style="--track-color: ${color}">
      <div class="th-head">
        <span class="th-index">${String(laneIndex + 1).padStart(2, "0")}</span>
        <span class="th-name" title="单击重命名">${escapeHtml(lane.name || "歌词")}</span>
        <button class="th-eq" data-lyric-head-act="open" title="编辑歌词">词</button>
      </div>
      <div class="th-controls">
        <button class="th-btn" data-lyric-head-act="up" title="上移歌词轨" ${laneIndex === 0 ? "disabled" : ""}>↑</button>
        <button class="th-btn" data-lyric-head-act="down" title="下移歌词轨" ${laneIndex === laneCount - 1 ? "disabled" : ""}>↓</button>
        <span class="th-kind">${escapeHtml(kindLabel)}</span>
      </div>
      <div class="th-meta">${(lane.lines || []).length} 句 · 歌词轨（不发声）</div>
    </div>
    `;
  }).join("");

  const rows = state.tracks.map((track, index) => {
    const isChild = Boolean(track.parent_id && trackIds.has(track.parent_id));
    const classes = [
      "track-header",
      isChild ? "child" : "",
      index === state.activeTrackIndex ? "active" : "",
      track.muted ? "muted" : "",
      track.solo ? "soloed" : "",
      soloMode && !track.solo ? "inactive" : "",
    ].filter(Boolean).join(" ");
    return `
    <div class="${classes}" data-track="${track.id}" style="--track-color: ${TRACK_COLORS[index % TRACK_COLORS.length]}">
      <div class="th-head">
        <span class="th-index">${isChild ? "↳" : String(laneCount + index + 1).padStart(2, "0")}</span>
        <span class="th-name" title="单击重命名">${escapeHtml(track.name)}</span>
        <button class="th-eq" data-act="eq" title="轨道均衡">e</button>
      </div>
      <div class="th-controls">
        <button class="th-btn ${track.muted ? "on" : ""}" data-act="mute" title="${track.muted ? "取消静音" : "静音"}">M</button>
        <button class="th-btn ${track.solo ? "on" : ""}" data-act="solo" title="${track.solo ? "取消独奏" : "独奏"}">S</button>
        <input class="th-vol" type="range" min="0" max="${AUDIO_SPEC.track_volume_range[1]}" step="0.01" value="${track.volume}" data-act="volume" title="音量">
        <span class="th-vol-val" title="单击输入音量（0-${Math.round(AUDIO_SPEC.track_volume_range[1] * 100)}%）"><span class="vol-num">${Math.round((track.volume ?? 1) * 100)}</span><span class="vol-pct">%</span></span>
      </div>
      <div class="th-meta">${track.clips.length} 个片段</div>
    </div>
    `;
  }).join("");

  // 轨道头必须写进持久的内层容器：纵向滚动是靠给 #trackHeadersInner 做 translateY 同步的，
  // 如果每次重建都把它一起替换掉，滚动后轨道名就会和波形错位、也再拖不动。
  let inner = $("trackHeadersInner");
  if (!inner || inner.parentElement !== wrap) {
    inner = document.createElement("div");
    inner.className = "headers-inner";
    inner.id = "trackHeadersInner";
    wrap.replaceChildren(inner);
  }
  inner.innerHTML = `
    <div class="headers-spacer"></div>
    ${lyricRows}
    ${rows}
  `;
  timeline.syncHeaders();
  updateLyricsPreview();
}

function isVocalStemClip(clip) {
  if (!clip) return false;
  const asset = state.assetMap.get(clip.asset_id);
  if (asset && asset.stem_role === "vocals") return true;
  const text = `${(asset && asset.name) || ""} ${clip.name || ""}`.toLowerCase();
  return text.includes("人声") || text.includes("vocal");
}

function vocalSplitControlsHtml() {
  const running = vocalSplitTask
    && ["queued", "running", "cancelling"].includes(vocalSplitTask.status);
  const uvrStatus = enginesStatus && enginesStatus.uvr;
  const models = (uvrStatus && uvrStatus.vocal_split_models) || [
    { id: "UVR_MDXNET_KARA_2.onnx", label: "MDX Karaoke 2 · 快（CPU）", cached: true },
    { id: "mel_band_roformer_karaoke_gabox.ckpt", label: "Gabox Roformer · 质量最好", cached: false },
    { id: "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt", label: "Viperx Roformer · 质量高", cached: false },
  ];
  if (!models.some((model) => model.id === vocalSplitModelId)) {
    vocalSplitModelId = models.length ? models[0].id : "";
  }
  const options = models.map((model) => `
    <option value="${escapeHtml(model.id)}" ${model.id === vocalSplitModelId ? "selected" : ""}>
      ${escapeHtml(model.label)}${model.cached ? " · 已下载" : " · 首次下载"}
    </option>
  `).join("");
  const selectedModel = models.find((model) => model.id === vocalSplitModelId) || models[0];
  const modelHint = (selectedModel && selectedModel.desc)
    || "选好模型后，把「人声」拆成「主唱 / 和声」两个推子；未下载的模型首次会自动下载。";
  const progress = Math.round(((vocalSplitTask && vocalSplitTask.progress) || 0) * 100);
  const stateText = vocalSplitTask ? (vocalSplitTask.message || "处理中…") : "";
  return `
    <div class="vocal-split-box">
      <div class="vocal-split-row">
        <select id="vocalSplitModel" ${running ? "disabled" : ""}>${options}</select>
        ${running
          ? '<button class="mini" id="btnCancelVocalSplit">取消</button>'
          : '<button class="mini" id="btnSplitVocals">拆分人声</button>'}
      </div>
      ${running ? `
        <div class="progress-bar"><div class="progress-fill" style="width:${progress}%"></div></div>
        <div class="vocal-split-state">${escapeHtml(stateText)}</div>
      ` : `<div class="remix-hint" id="vocalSplitHint">${escapeHtml(modelHint)}</div>`}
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
        setStatus("片段已更新");
      } catch (error) {
        setStatus(`更新失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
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
  均衡与滤波: "#22d3ee",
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
const RACK_AUTO_DELAY = 650;

let rackClipId = null;
let rackAutoTimer = null;
let rackAutoState = "idle";   // idle | pending | rendering | done | error
let rackAppliedSig = "[]";
let rackElapsed = 0;
let rackError = "";
let rackPickerOpen = false;
let rackDragId = null;

function rackSignature(steps) {
  return JSON.stringify((steps || []).map((step) => ({
    o: step.operation,
    p: step.params,
    b: Boolean(step.bypass),
  })));
}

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
    rackClipId = null;
    effectRack.length = 0;
    rackAppliedSig = "[]";
    return;
  }
  if (rackClipId === clip.id) return;
  rackClipId = clip.id;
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
  rackAppliedSig = rackSignature(rackSteps());
  rackAutoState = effectRack.length ? "done" : "idle";
  rackElapsed = 0;
  rackError = "";
}

function rackStatusText() {
  if (rackAutoState === "rendering") return "渲染中…";
  if (rackAutoState === "pending") return "待应用…";
  if (rackAutoState === "error") return `渲染失败：${rackError}`;
  if (!effectRack.length) return "空机架 · 点右上角 ＋ 加效果";
  if (rackAutoState === "done" && rackElapsed > 0) return `已自动应用 · ${rackElapsed.toFixed(1)}s`;
  return "已自动应用";
}

function updateRackStatus() {
  const status = $("rackStatus");
  if (!status) return;
  status.textContent = rackStatusText();
  status.dataset.state = rackAutoState;
}

function markRackDirty() {
  rackAutoState = "pending";
  updateRackStatus();
  clearTimeout(rackAutoTimer);
  // 把片段和参数当场快照下来：防抖期间用户可能切到别的片段，
  // 那时不能拿新片段的机架去渲染旧片段。
  const clipId = rackClipId;
  const steps = rackSteps();
  rackAutoTimer = setTimeout(() => runRackApply(clipId, steps), RACK_AUTO_DELAY);
}

async function runRackApply(clipId = rackClipId, steps = rackSteps()) {
  const clip = findClip(clipId);
  if (!clip) return;
  const sameClip = rackClipId === clipId;
  if (rackSignature(steps) === rackAppliedSig && sameClip) {
    rackAutoState = "done";
    updateRackStatus();
    return;
  }
  if (sameClip) {
    rackAutoState = "rendering";
    updateRackStatus();
  }
  try {
    const result = await api.applyRack(clip.id, steps);
    applyRackResult(result);
    if (sameClip) {
      rackAppliedSig = rackSignature(result.clip.rack || []);
      rackElapsed = Number(result.elapsed) || 0;
      rackError = "";
      rackAutoState = "done";
      if (!steps.length) setStatus("已回退到原声", "ok");
    }
  } catch (error) {
    if (sameClip) {
      rackAutoState = "error";
      rackError = error.message;
    }
    setStatus(`效果渲染失败：${error.message}`, "error");
  }
  if (sameClip) {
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
    rackClipId = null;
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
          <div class="rack-status" id="rackStatus" data-state="${rackAutoState}">${escapeHtml(rackStatusText())}</div>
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
  if (status) status.dataset.state = rackAutoState;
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
  setStatus("正在启动 AI 降噪…");
  try {
    const { task_id: taskId } = await api.aiDenoise(clipId);
    await pollUtilityTask(taskId, "AI 降噪", async () => {
      selectClip(clipId);
      await refreshAfterEdit();
      renderProcessor();
      renderInspector();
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
  setStatus("正在启动音乐分析…");
  try {
    const { task_id: taskId } = await api.analyzeMusic(clipId);
    await pollUtilityTask(taskId, "音乐分析", (result) => {
      musicAnalysis = { clipId, data: result };
      renderAnalyzer();
    });
  } catch (error) {
    setStatus(`音乐分析失败：${error.message}`, "error");
  }
}

async function transcribeSelectedLyrics() {
  const clip = findClip(state.selection);
  if (!clip) {
    setStatus("先选中一个音频片段，再识别歌词", "warn");
    return;
  }
  setStatus("正在启动歌词识别…");
  try {
    const { task_id: taskId } = await api.transcribeClip(clip.id, { model: "small" });
    await pollUtilityTask(taskId, "歌词识别", async (result) => {
      const lines = (result && result.lines) || [];
      if (!lines.length) return;
      const lane = activeLyricLane();
      lane.lines = (lane.lines || []).concat(lines);
      lane.lines.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
      renderLyricsLines();
      draw();
      await persistLyrics(true);
      setStatus(`已写入 ${lines.length} 句歌词`, "ok");
    });
  } catch (error) {
    setStatus(`歌词识别失败：${error.message}`, "error");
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
  gradient.addColorStop(0, "rgba(34, 211, 238, 0.42)");
  gradient.addColorStop(1, "rgba(34, 211, 238, 0.02)");
  ctx.lineTo(width - pad.r, height - pad.b);
  ctx.lineTo(pad.l, height - pad.b);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();
  ctx.strokeStyle = "rgba(34, 211, 238, 0.9)";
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
  const top = rect.top + RULER_H + timeline.lyricsHeight() + Math.max(0, trackIndex) * TRACK_H;
  panel.style.left = `${clamp(left, rect.left + 8, window.innerWidth - 300)}px`;
  panel.style.top = `${Math.max(48, top - 34)}px`;
  $("spectralInfo").textContent = (
    `${(selection.end - selection.start).toFixed(2)}s · `
    + `${Math.round(selection.low)}–${Math.round(selection.high)} Hz`
  );
  panel.classList.remove("hidden");
}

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

// 官方目录有上百个模型；打开分离面板时按需合并，避免每次检测环境都拉全量列表。
function ensureFullCatalog(engineId) {
  if (engineId === "demucs") return;
  const entry = fullCatalogState[engineId];
  if (!entry || entry.loaded || entry.loading) return;
  if (!enginesStatus || !enginesStatus[engineId] || !enginesStatus[engineId].available) return;
  entry.loading = true;
  api.getModelCatalog(engineId)
    .then((data) => {
      const engine = enginesStatus && enginesStatus[engineId];
      if (!engine) return;
      const current = engine.models || [];
      const keyOf = (item) => String((item && item.id) || "")
        .toLowerCase()
        .replace(/\.(pth|ckpt|onnx|safetensors|bin)$/i, "");
      const seen = new Set();
      const merged = [];
      // 内置推荐模型排在最前，官方目录里的其余模型追加在后面。
      current.forEach((item) => {
        if (!item || !item.id) return;
        const key = keyOf(item);
        if (seen.has(key)) return;
        seen.add(key);
        merged.push(item);
      });
      (data.models || []).forEach((item) => {
        if (!item.id || item.supported === false) return;
        const key = keyOf(item);
        if (seen.has(key)) {
          // 同一个模型的两种写法（内置 UVR-DeNoise-Lite / 官方 UVR-DeNoise-Lite.pth）：
          // 只留内置那条，把官方目录的大小和缓存状态补过来
          const hit = merged.find((entry) => keyOf(entry) === key);
          if (hit) {
            if (!hit.size) hit.size = Number(item.size || 0);
            if (item.cached) hit.cached = true;
          }
          return;
        }
        seen.add(key);
        merged.push({
          id: item.id,
          label: item.label || item.id,
          desc: item.desc || "",
          group: item.group || "更多模型",
          cached: Boolean(item.cached),
          reused_from: "",
          stems: Array.isArray(item.stems) ? item.stems.length : 0,
          size: Number(item.size || 0),
        });
      });
      engine.models = merged;
      entry.loaded = true;
      if (normalizeEngine(separationOptions.engine) === engineId) {
        renderSeparatePanel();
      }
    })
    .catch(() => {})
    .finally(() => {
      entry.loading = false;
    });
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
      ? `326 模型${pymss.version ? ` · ${pymss.version}` : ""}${pymss.cuda ? " · GPU" : " · CPU"}`
      : (pymss.error || "326 个模型 · SOTA 合集");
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
    button.disabled = running || !ready || !separationOptions.model;
    button.textContent = running
      ? (downloading ? `下载模型 ${progress}%…` : "分离中…")
      : "开始分离";
  }
}

function separationModelTitle(model) {
  const label = String((model && model.label) || (model && model.id) || "");
  const head = label.split("·")[0].trim();
  return head || label;
}

function separationModelSpec(model) {
  const label = String((model && model.label) || "");
  return label
    .split("·")
    .slice(1)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" · ");
}

function separationModelGroups(engineId, models) {
  if (engineId === "demucs") {
    const buckets = [
      ["推荐", models.filter((model) => model.id === "htdemucs" || model.id === "htdemucs_ft")],
      ["多轨", models.filter((model) => model.id === "htdemucs_6s")],
      ["更多模型", models.filter((model) => !["htdemucs", "htdemucs_ft", "htdemucs_6s"].includes(model.id))],
    ];
    return buckets
      .filter(([, items]) => items.length)
      .map(([title, items]) => ({ title, models: items }));
  }
  const preferred = [
    "人声 / 伴奏",
    "高精度 RoFormer",
    "四轨 / 多轨",
    "多轨 / 分乐器",
    "修复 / 降噪",
    "降噪 / 去混响",
    "卡拉 OK / 主唱和声",
    "卡拉 OK",
    "人群 / 特殊",
    "更多模型",
  ];
  const groups = new Map();
  models.forEach((model) => {
    const title = model.group || "人声 / 伴奏";
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push(model);
  });
  return Array.from(groups.entries())
    .sort(([a], [b]) => {
      const indexA = preferred.includes(a) ? preferred.indexOf(a) : 99;
      const indexB = preferred.includes(b) ? preferred.indexOf(b) : 99;
      return indexA - indexB;
    })
    .map(([title, items]) => ({ title, models: items }));
}

function separationClipChoices() {
  const items = [];
  state.tracks.forEach((track) => {
    track.clips.forEach((clip) => {
      items.push({ clip, track });
    });
  });
  return items;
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

function renderSeparateEmpty(box) {
  const choices = separationClipChoices();
  box.innerHTML = `
    <div class="sep-empty">
      <div class="sep-empty-mark"><i class="ui-icon icon-waves"></i></div>
      <div class="sep-empty-title">先选择要分离的片段</div>
      <p class="sep-empty-desc">分离作用于片段的原始素材。可以在时间线里点选，也可以从下面直接选一个。</p>
      ${choices.length
        ? `<div class="sep-clip-list">${choices.map(({ clip, track }) => separationClipOptionHtml(clip, track)).join("")}</div>`
        : '<div class="empty">时间线里还没有音频，先从素材库拖一段进来。</div>'}
    </div>`;
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
    });
  });
}

function renderSeparatePanel() {
  const box = $("separator");
  if (!box) return;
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
    renderSeparateEmpty(box);
    return;
  }
  if (!enginesStatus) {
    box.innerHTML = '<div class="sep-loading"><span class="sep-spinner"></span>正在检测分离引擎…</div>';
    ensureEngines()
      .then(() => {
        updateEngineList();
        renderSeparatePanel();
      })
      .catch((error) => {
        box.innerHTML = `<div class="empty">检测失败：${escapeHtml(error.message)}</div>`;
      });
    return;
  }

  const demucs = enginesStatus.demucs || {};
  const uvr = enginesStatus.uvr || {};
  const pymss = enginesStatus.pymss || {};
  const running = separationTask
    && ["queued", "running", "cancelling"].includes(separationTask.status);
  const engineId = normalizeEngine(separationOptions.engine);
  const engine = engineId === "uvr" ? uvr : engineId === "pymss" ? pymss : demucs;
  const models = engine.models || [];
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
  const reusedFrom = (modelInfo && modelInfo.reused_from) || "";
  const cacheHint = reusedFrom
    ? `复用本地已有模型：${reusedFrom}`
    : modelInfo && modelInfo.cached
      ? "模型已缓存，不会重复下载。"
      : "首次使用会下载模型，之后复用本地缓存。";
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
  const stemCount = Number((modelSpec && modelSpec.stems) || 0)
    || (engineId === "demucs" ? (modelId === "htdemucs_6s" ? 6 : 4) : 2);

  const engineCard = (id, info) => {
    const available = Boolean(info.available);
    const gpu = id === "uvr" ? Boolean(info.cuda || info.onnx_cuda) : Boolean(info.cuda);
    const stateText = !available ? "不可用" : gpu ? "GPU" : "CPU";
    const desc = id === "uvr"
      ? "MDX · RoFormer · 人声/伴奏"
      : id === "pymss"
        ? "326 个模型 · SOTA 合集"
        : "四轨 · 鼓/贝斯/人声/其他";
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

  const modeCard = (mode, title, desc) => `
    <button type="button" class="sep-mode ${separationOptions.mode === mode ? "active" : ""}"
      data-mode="${mode}" ${running ? "disabled" : ""}>
      <span class="sep-mode-title">${title}</span>
      <span class="sep-mode-desc">${desc}</span>
    </button>`;

  const modelCard = (model) => {
    const active = model.id === modelId;
    const badge = model.cached
      ? `<span class="model-badge ${model.reused_from ? "reuse" : "ok"}">${model.reused_from ? "复用本地" : "已缓存"}</span>`
      : '<span class="model-badge warn">首次下载</span>';
    return `
      <button type="button" class="model-card ${active ? "active" : ""}" data-model="${escapeHtml(model.id)}"
        ${running ? "disabled" : ""} title="${escapeHtml(model.desc || model.label || model.id)}">
        <span class="model-card-top">
          <span class="model-name">${escapeHtml(separationModelTitle(model))}</span>
          ${badge}
        </span>
        <span class="model-meta">${escapeHtml(separationModelSpec(model) || model.id)}</span>
      </button>`;
  };

  const pickerHtml = separationShowPicker
    ? `<div class="sep-clip-list sep-clip-list-inline">
        ${separationClipChoices().map(({ clip: item, track: itemTrack }) => separationClipOptionHtml(item, itemTrack)).join("")}
      </div>`
    : "";

  box.innerHTML = `
    <div class="sep-context">
      <span class="sep-context-dot" style="--track-color:${trackColor}"></span>
      <span class="sep-context-main">
        <span class="sep-context-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-context-meta">${escapeHtml(track ? track.name : "未知轨道")} · ${formatDuration(clipLength)} · 原始素材不会被覆盖</span>
      </span>
      <button type="button" id="btnSepChangeClip" class="mini">更换</button>
    </div>
    ${pickerHtml}

    <div class="sep-section">
      <div class="sep-section-head"><span>分离引擎</span></div>
      <div class="sep-engine-grid">
        ${engineCard("demucs", demucs)}
        ${engineCard("uvr", uvr)}
        ${engineCard("pymss", pymss)}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>分离方式</span></div>
      <div class="sep-mode-grid">
        ${modeCard("remix", "原地再平衡", "保持单片段，分离后调各轨音量")}
        ${modeCard("tracks", "分轨到轨道", "生成独立轨道，进入混音页调节")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>模型</span>
        <button type="button" id="btnScanModels" class="sep-link" ${running ? "disabled" : ""} title="重新扫描本机模型目录">重新扫描</button>
        <a class="sep-link" href="/tools" target="_blank" rel="noopener" title="打开工具与模型下载页">下载模型</a>
      </div>
      <div class="sep-model-list">
        ${groups.map((group) => `
          <div class="sep-model-group">
            <div class="sep-model-group-title">${group.title}</div>
            ${group.models.map(modelCard).join("")}
          </div>
        `).join("") || '<div class="empty">没有可用模型</div>'}
      </div>
      <div class="sep-model-desc">
        <p>${escapeHtml((modelInfo && modelInfo.desc) || "选择模型后这里会显示用途与速度说明。")}</p>
        <p class="${modelInfo && (modelInfo.cached || modelInfo.reused_from) ? "is-ok" : "is-warn"}">${escapeHtml(cacheHint)}</p>
        ${engineId === "pymss" && modelInfo && !modelInfo.cached && !modelInfo.reused_from && !running && engine.available
          ? `<button type="button" class="sep-link sep-prefetch" id="btnPrefetchModel">先下载这个模型${modelInfo.size ? `（${formatBytes(modelInfo.size)}）` : ""}</button>`
          : ""}
        ${extraHint ? `<p>${escapeHtml(extraHint)}</p>` : ""}
      </div>
    </div>

    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">运算设备</span>
        <div class="seg seg-sm">
          <button type="button" class="seg-btn ${device === "cuda" ? "active" : ""}" data-device="cuda" ${!engineCuda || running ? "disabled" : ""}>GPU</button>
          <button type="button" class="seg-btn ${device === "cpu" ? "active" : ""}" data-device="cpu" ${running ? "disabled" : ""}>CPU</button>
        </div>
        <span class="sep-inline-note">${engineCuda ? "CUDA 可用" : "未检测到 GPU 加速"}</span>
      </div>
      ${separationOptions.mode === "tracks" ? `
        <label class="checkbox-row">
          <input type="checkbox" id="sepPlace" ${separationOptions.place ? "checked" : ""} ${running ? "disabled" : ""}>
          分离后自动放到空轨道
        </label>` : ""}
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
      <button id="btnSeparate" class="primary sep-run" ${!engine.available || running || !modelId ? "disabled" : ""}>${running ? "分离中…" : "开始分离"}</button>
      ${running ? '<button id="btnCancelSeparate" class="danger-outline sep-cancel">取消任务</button>' : ""}
    </div>
    <p class="sep-footnote">${running
      ? "任务在后台运行，可以继续编辑其他片段。"
      : `将输出 ${stemCount} 条分轨；分离只读取原始素材，结果生成新文件。`}</p>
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
    });
  });
  box.querySelectorAll("[data-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.engine = normalizeEngine(element.dataset.engine);
      separationModelScroll = 0;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-mode]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.mode = element.dataset.mode === "tracks" ? "tracks" : "remix";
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
  const placeBox = $("sepPlace");
  if (placeBox) {
    placeBox.addEventListener("change", (event) => {
      separationOptions.place = event.target.checked;
    });
  }
  const prefetch = $("btnPrefetchModel");
  if (prefetch) {
    prefetch.addEventListener("click", async () => {
      prefetch.disabled = true;
      prefetch.textContent = "下载中…";
      await downloadSepModel(engineId, modelId);
    });
  }
  const button = $("btnSeparate");
  if (button) button.addEventListener("click", startSeparation);
  const cancelButton = $("btnCancelSeparate");
  if (cancelButton) cancelButton.addEventListener("click", cancelSeparation);

  updateTaskUI();
}

function pymssNeedsDownload(engineId, modelId) {
  if (engineId !== "pymss" || !modelId) return false;
  const engine = enginesStatus && enginesStatus[engineId];
  if (!engine) return false;
  const info = (engine.models || []).find((item) => item.id === modelId);
  // 找不到条目时不额外下载：后端分离任务里也会先下载，不会跳过
  return Boolean(info && !info.cached && !info.reused_from);
}

// 把模型下载单独跑一遍，进度显示在分离任务栏里；成功才放行开始分离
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
  if (pymssNeedsDownload(engineId, separationOptions.model)) {
    if (button) {
      button.disabled = true;
      button.textContent = "下载模型中…";
    }
    const ready = await downloadSepModel(engineId, separationOptions.model);
    if (!ready) {
      if (button) {
        button.disabled = false;
        button.textContent = "开始分离";
      }
      return;
    }
  }

  if (button) {
    button.disabled = true;
    button.textContent = "分离中…";
  }
  const engineLabel = engineId === "uvr" ? "UVR" : engineId === "pymss" ? "PyMSS" : "Demucs";
  setStatus(`正在启动 ${engineLabel} 分离任务…`);

  try {
    const result = await api.separate(clip.id, {
      engine: engineId,
      model: separationOptions.model,
      device: separationOptions.device,
      place: separationOptions.place,
      mode: separationOptions.mode,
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
      button.textContent = "开始分离";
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
        if (mode === "remix") {
          const inspectTab = document.querySelector('.tab[data-tab="inspect"]');
          if (inspectTab) inspectTab.click();
          setStatus(
            cached
              ? "已复用上次分离结果，没有重复处理"
              : "分离完成：已生成原地再平衡片段，在检查器里调节各轨音量",
            "ok",
          );
        } else {
          setStatus(
            cached
              ? `已复用上次分离结果，放入 ${placed} 条轨道`
              : `分离完成：新增 ${count} 条音轨${placed ? `，已放入 ${placed} 条轨道` : ""}`,
            "ok",
          );
        }
        return;
      }
      if (task.status === "cancelled") {
        setStatus("分离任务已取消", "warn");
        renderSeparatePanel();
        return;
      }
      if (task.status === "error") {
        setStatus(`分离失败：${task.message}`, "error");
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
async function startVocalSplit(clipId, model) {
  try {
    setStatus("正在启动人声拆分…");
    const result = await api.splitVocals(clipId, model);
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
        return;
      }
      if (task.status === "cancelled") {
        vocalSplitTask = null;
        setStatus("人声拆分已取消", "warn");
        renderInspector();
        return;
      }
      if (task.status === "error") {
        vocalSplitTask = null;
        setStatus(`人声拆分失败：${task.message}`, "error");
        renderInspector();
        return;
      }
      setStatus(`人声拆分：${task.message || "处理中…"}`);
      renderInspector();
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

function updateHeaderVolume(track) {
  const header = document.querySelector(`.track-header[data-track="${track.id}"]`);
  if (!header) return;
  const slider = header.querySelector('input[data-act="volume"]');
  if (slider) slider.value = track.volume;
  const label = header.querySelector(".th-vol-val");
  setVolumeText(label, Math.round((track.volume ?? 1) * 100));
}

function updateHeaderState(track) {
  const header = document.querySelector(`.track-header[data-track="${track.id}"]`);
  if (!header) return;
  const mute = header.querySelector('button[data-act="mute"]');
  const solo = header.querySelector('button[data-act="solo"]');
  if (mute) mute.classList.toggle("on", track.muted);
  if (solo) solo.classList.toggle("on", track.solo);
}

function updateMixerFader(track) {
  const strip = document.querySelector(`.mixer-strip[data-track="${track.id}"]`);
  if (!strip) return;
  const fader = strip.querySelector(".mixer-fader");
  const value = strip.querySelector(".mixer-value");
  if (fader) fader.value = Math.round(track.volume * 100);
  setVolumeText(value, Math.round(track.volume * 100));
}

function updateMixerDimming() {
  const anySolo = state.tracks.some((track) => track.solo);
  document.querySelectorAll(".mixer-strip").forEach((strip) => {
    const track = state.tracks.find((item) => item.id === strip.dataset.track);
    if (!track) return;
    strip.classList.toggle("muted", track.muted || (anySolo && !track.solo));
    strip.classList.toggle("soloed", track.solo);
    const mute = strip.querySelector('button[data-mix="mute"]');
    const solo = strip.querySelector('button[data-mix="solo"]');
    if (mute) mute.classList.toggle("on", track.muted);
    if (solo) solo.classList.toggle("on", track.solo);
  });
}

function startMixerMeters() {
  if (mixerMeterTimer) return;
  mixerMeterTimer = setInterval(() => {
    if ($("mixer").classList.contains("hidden")) {
      stopMixerMeters();
      return;
    }
    const levels = player.getLevels();
    document.querySelectorAll(".mixer-meter-fill").forEach((el) => {
      const level = levels[el.dataset.meter] || 0;
      el.style.width = `${Math.round(level * 100)}%`;
    });
  }, 80);
}

function stopMixerMeters() {
  if (mixerMeterTimer) {
    clearInterval(mixerMeterTimer);
    mixerMeterTimer = null;
  }
  document.querySelectorAll(".mixer-meter-fill").forEach((el) => {
    el.style.width = "0%";
  });
}

function renderMixer() {
  const box = $("mixer");
  const tracks = state.tracks.filter((track) => track.clips.length > 0);
  if (!tracks.length) {
    box.innerHTML = '<div class="empty">时间线上还没有音频。拖入素材或分离出音轨后，这里会出现每条轨道的音量推子。</div>';
    stopMixerMeters();
    return;
  }

  box.innerHTML = `
    <div class="mixer-head-row">
      <span class="mixer-title">轨道混音 · 再平衡</span>
      <button id="btnResetMix" class="mini mixer-reset">重置全部</button>
    </div>
    ${tracks.map((track) => {
      const index = state.tracks.indexOf(track);
      const color = TRACK_COLORS[index % TRACK_COLORS.length];
      const volume = Math.round((track.volume ?? 1) * 100);
      return `
        <div class="mixer-strip ${track.muted ? "muted" : ""} ${track.solo ? "soloed" : ""}" data-track="${track.id}">
          <div class="mixer-top">
            <span class="mixer-dot" style="background: ${color}"></span>
            <span class="mixer-name" title="${escapeHtml(track.name)}">${escapeHtml(track.name)}</span>
            <span class="mixer-count">${track.clips.length} 片段</span>
            <button class="th-btn ${track.solo ? "on" : ""}" data-mix="solo" title="独奏">S</button>
            <button class="th-btn ${track.muted ? "on" : ""}" data-mix="mute" title="静音">M</button>
          </div>
          <div class="mixer-slider-row">
            <input class="mixer-fader" type="range" min="0" max="${Math.round(AUDIO_SPEC.track_volume_range[1] * 100)}" step="1" value="${volume}" data-mix="volume">
            <span class="mixer-value"><span class="vol-num">${volume}</span><span class="vol-pct">%</span></span>
          </div>
          <div class="mixer-meter"><div class="mixer-meter-fill" data-meter="${track.id}"></div></div>
        </div>
      `;
    }).join("")}
  `;

  box.querySelectorAll('input[data-mix="volume"]').forEach((input) => {
    input.addEventListener("input", () => {
      const strip = input.closest(".mixer-strip");
      const track = state.tracks.find((item) => item.id === strip.dataset.track);
      if (!track) return;
      track.volume = Number(input.value) / 100;
      const value = strip.querySelector(".mixer-value");
      setVolumeText(value, input.value);
      updateHeaderVolume(track);
      player.applyMix(state);
      clearTimeout(mixerSaveTimer);
      mixerSaveTimer = setTimeout(async () => {
        try {
          await api.patchTrack(track.id, { volume: track.volume });
        } catch (error) {
          setStatus(`音量保存失败：${error.message}`, "error");
        }
      }, 180);
    });
  });

  // 单击右侧百分比可直接输入精确音量
  box.querySelectorAll(".mixer-value").forEach((element) => {
    element.classList.add("editable");
    element.addEventListener("click", () => {
      const strip = element.closest(".mixer-strip");
      const track = state.tracks.find((item) => item.id === strip.dataset.track);
      if (!track) return;
      const numEl = element.querySelector(".vol-num") || element;
      startInlineNumber(numEl, String(Math.round((track.volume ?? 1) * 100)), async (num) => {
        const maxPercent = Math.round(AUDIO_SPEC.track_volume_range[1] * 100);
        const volume = clamp(num, 0, maxPercent) / 100;
        track.volume = volume;
        numEl.textContent = String(Math.round(volume * 100));
        const fader = strip.querySelector(".mixer-fader");
        if (fader) fader.value = Math.round(volume * 100);
        updateHeaderVolume(track);
        player.applyMix(state);
        try {
          await api.patchTrack(track.id, { volume });
        } catch (error) {
          setStatus(`音量保存失败：${error.message}`, "error");
        }
      });
    });
  });

  box.querySelectorAll("button[data-mix]").forEach((button) => {
    button.addEventListener("click", async () => {
      const strip = button.closest(".mixer-strip");
      const track = state.tracks.find((item) => item.id === strip.dataset.track);
      if (!track) return;
      if (button.dataset.mix === "mute") track.muted = !track.muted;
      else track.solo = !track.solo;
      player.applyMix(state);
      updateHeaderState(track);
      updateMixerDimming();
      renderTrackHeaders();
      draw();
      try {
        await api.patchTrack(track.id, { muted: track.muted, solo: track.solo });
      } catch (error) {
        setStatus(`轨道更新失败：${error.message}`, "error");
      }
    });
  });

  const reset = $("btnResetMix");
  if (reset) reset.addEventListener("click", resetMixer);

  startMixerMeters();
}

async function resetMixer() {
  const tracks = state.tracks.filter((track) => track.clips.length > 0);
  if (!tracks.length) return;
  tracks.forEach((track) => {
    track.volume = 1;
    track.muted = false;
    track.solo = false;
  });
  player.applyMix(state);
  renderTrackHeaders();
  renderMixer();
  setStatus("混音已重置为 100%");
  try {
    await Promise.all(tracks.map((track) => api.patchTrack(track.id, {
      volume: 1,
      muted: false,
      solo: false,
    })));
  } catch (error) {
    setStatus(`重置失败：${error.message}`, "error");
  }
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
  // 统一交给 ensureTimeVisible：它使用视口坐标，避免与 scrollLeft 混用导致抖动/黑屏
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

  for (const file of mediaFiles) {
    setStatus(`上传中：${file.name}`);
    try {
      const asset = await api.uploadAsset(file);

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
      setStatus(`上传失败（${file.name}）：${error.message}`, "error");
      return;
    }
  }

  await refreshAfterEdit();
  const suffix = videoCount ? `（其中 ${videoCount} 个视频已提取音轨）` : "";
  setStatus(`已导入 ${mediaFiles.length} 个文件并放入轨道${suffix}`);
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
  $("exportSummary").textContent = `时长 ${formatDuration(projectEnd())} · ${spec.label} · ${rateText} · ${$("exportChannels").value === "1" ? "单声道" : "立体声"}`;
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
    filename: $("exportFilename").value.trim(),
    embed_lyrics: $("exportEmbedLyrics").checked,
    export_lyrics: $("exportLyricsFile").checked,
    lyrics_format: $("exportLyricsFormat").value,
  };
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

const CURSOR_HAND_ACTIVE = 'url("/static/assets/cursors/Drag.svg") 4 4, grabbing';
const CURSOR_TIME = 'url("/static/assets/cursors/Scroll.svg") 8 8, ew-resize';
const CURSOR_SELECT = 'url("/static/assets/cursors/Select.svg") 14 14, default';
const CURSOR_COPY = 'url("/static/assets/cursors/SelectCopy.svg") 14 14, copy';

const TOOL_CURSORS = {
  // 选择工具使用我们自己的箭头光标
  select: CURSOR_SELECT,
  razor: 'url("/static/assets/cursors/Cutter.svg") 1 17, crosshair',
  glue: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0e1113" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><g transform="rotate(-45 12 12)"><path d="M5.5 7a4 4 0 0 1 4-4h5a4 4 0 0 1 4 4v4.5a4 4 0 0 1-4 4H14v2.1h-4v-2.1H9.5a4 4 0 0 1-4-4z" fill="#ffffff"/><rect x="7.2" y="4.9" width="3" height="8" rx="1" fill="#0e1113" stroke="none"/><rect x="12" y="4.9" width="4.6" height="8" rx="1" fill="#0e1113" stroke="none"/><path d="M10.5 16.1h3" stroke-width="1.1"/><path d="M10.5 17h3" stroke-width="1.1"/><path d="M10 17.6h4L12 20z" fill="#ffffff" stroke="#0e1113" stroke-width="1.3"/><circle cx="12" cy="21.8" r="1.2" fill="#ffffff" stroke="#0e1113" stroke-width="0.8"/></g></svg>`, 16, 16, "pointer"),
  eraser: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0e1113" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><g transform="rotate(45 12 12)"><rect x="5.5" y="3.75" width="13" height="16.5" rx="3.2" fill="#ffffff"/><path d="M5.6 16.1h12.8"/></g></svg>`, 6, 16, "crosshair"),
  audition: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M1.5 6.5h3.5L11 2v16l-6-4.5H1.5z" fill="#ffffff" stroke="#0e1113" stroke-width="1" stroke-linejoin="round"/><path d="M13.4 6.3a5.2 5.2 0 010 7.4" stroke="#ffffff" stroke-width="1.6" fill="none" stroke-linecap="round"/><path d="M15.7 3.9a8.6 8.6 0 010 12.2" stroke="#ffffff" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg>`, 3, 10, "pointer"),
  zoom: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="#e6edf3" stroke-width="1.8"/><path d="M13 13l5 5" stroke="#e6edf3" stroke-width="2"/><path d="M6 8.5h5M8.5 6v5" stroke="#22d3ee" stroke-width="1.6"/></svg>`, 8, 8, "zoom-in"),
};

function toolCursor() {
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
  const hit = timeline.hitTest(point.x, point.y);

  if (!hit) {
    if (state.tool !== "select") return;
    const additive = event.ctrlKey || event.metaKey;
    if (!additive) {
      clearSelection();
      clearLyricSelection();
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
  if (state.tool === "audition") {
    seek(hit.time);
    if (!player.playing) togglePlay();
    return;
  }
  if (state.tool === "zoom") {
    setZoom(state.pxPerSec * (event.altKey ? 0.5 : 2), hit.time);
    return;
  }

  if (hit.type === "marker") {
    seek(hit.marker.time);
    return;
  }

  if (hit.type === "ruler") {
    clearLyricSelection();
    scrub = { wasPlaying: player.playing };
    if (player.playing) {
      player.stop();
      updatePlayButton();
    }
    canvas.setPointerCapture(event.pointerId);
    seek(hit.time);
    canvas.style.cursor = CURSOR_TIME;
    return;
  }

  if (hit.type === "track") {
    const additive = event.ctrlKey || event.metaKey;
    if (!additive) {
      clearSelection();
      clearLyricSelection();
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
      top: RULER_H + timeline.lyricsHeight() + hit.trackIndex * TRACK_H + 8,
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
  if (scrub) {
    const point = pointOf(event);
    state.playhead = clamp(
      timeline.xToTime(point.x),
      0,
      Math.max(projectEnd(), state.viewDuration),
    );
    updateTimecode();
    draw();
    if (point.x > timeline.width - 24) {
      scrollEl.scrollLeft += 12;
    } else if (point.x < 24) {
      scrollEl.scrollLeft = Math.max(0, scrollEl.scrollLeft - 12);
    }
    return;
  }
  if (sampleDrag) {
    const point = pointOf(event);
    const top = RULER_H + timeline.lyricsHeight() + sampleDrag.trackIndex * TRACK_H + 8;
    const height = TRACK_H - 16;
    const value = clamp((top + height / 2 - point.y) / (height / 2 - 3), -1, 1);
    state.sampleOverrides.set(`${sampleDrag.asset.id}:${sampleDrag.index}`, value);
    sampleDrag.value = value;
    if (Math.abs(point.y - sampleDrag.startY) >= 2) sampleDrag.moved = true;
    draw();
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
    if (state.tool === "select") {
      if (hit && hit.type === "ruler") cursor = CURSOR_TIME;
      if (hit && hit.type === "marker") cursor = "pointer";
      if (hit && hit.type === "sample") cursor = "ns-resize";
      if (hit && hit.type === "lyric") {
        cursor = hit.edge === "end" ? "ew-resize" : CURSOR_SELECT;
      }
      if (hit && hit.type === "lyricLane") cursor = CURSOR_SELECT;
      if (hit && hit.type === "clip") {
        if (hit.envelope !== undefined) cursor = "ns-resize";
        else cursor = hit.edge || hit.fade ? "ew-resize" : CURSOR_SELECT;
      }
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
        seek(Math.max(0, currentMarquee.time || 0));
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

function applyWheel(event, x) {
  const unit = wheelUnit(event);
  if (event.ctrlKey || event.metaKey) {
    const anchor = timeline.xToTime(x === undefined ? timeline.width / 2 : x);
    setZoom(state.pxPerSec * (event.deltaY < 0 ? 1.35 : 0.74), anchor);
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

// 轨道管理菜单：时间线空白处与轨道头右键共用
function trackContextItems(track, index) {
  return [
    { label: "重命名轨道…", action: () => renameTrack(track) },
    { label: "复制轨道（含片段）", action: () => duplicateTrackById(track.id) },
    { label: "选中此轨所有片段", action: () => selectTrackClips(track.id) },
    { label: `删除轨道「${track.name}」`, danger: true, action: () => removeTrackById(track.id) },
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

canvas.addEventListener("contextmenu", (event) => {
  event.preventDefault();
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
  if (hit && hit.type === "ruler") {
    showContextMenu(event.clientX, event.clientY, rulerUnitMenu());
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
          label: `移动到「${item.name}」`,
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
        label: `删除${count > 1 ? `选中的 ${count} 句` : "这句"}歌词`,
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
        label: `删除${state.selectedIds.size > 1 ? `选中的 ${state.selectedIds.size} 个` : ""}片段`,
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

$("assetList").addEventListener("dblclick", (event) => {
  if (event.target.closest("button")) return;
  const item = event.target.closest("[data-id]");
  if (!item) return;
  addAssetToCurrentTrack(item.dataset.id);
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

const LYRIC_EXTENSIONS = new Set(["lrc", "srt", "txt", "krc", "qrc", "yrc"]);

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
$("btnAssetUrl").addEventListener("click", async () => {
  const url = await askText("从链接导入", "https://", { label: "音频链接" });
  if (!url) return;
  try {
    const { task_id: taskId } = await api.importFromUrl(url.trim());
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
    });
  } catch (error) {
    setStatus(`参考母带失败：${error.message}`, "error");
  }
});
const toolsButton = $("btnTools");
if (toolsButton) {
  toolsButton.addEventListener("click", () => window.open("/tools", "_blank", "noopener"));
}

document.querySelectorAll(".tool-btn").forEach((button) => {
  button.addEventListener("click", () => setTool(button.dataset.tool));
});

function setLibraryVisible(visible) {
  $("app").classList.toggle("hide-left", !visible);
  $("btnToggleLibrary").classList.toggle("active", visible);
  requestAnimationFrame(() => {
    timeline.layout();
    draw();
  });
}

$("btnToggleLibrary").addEventListener("click", () => {
  setLibraryVisible($("app").classList.contains("hide-left"));
});

$("btnHideLibrary").addEventListener("click", () => setLibraryVisible(false));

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
$("btnLyricsTranscribe").addEventListener("click", transcribeSelectedLyrics);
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
  const isStem = item.classList.contains("asset-stem");
  const entries = [
    { label: "添加到当前轨道", action: () => addAssetToCurrentTrack(assetId) },
  ];
  if (!isStem) {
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

$("assetList").addEventListener("click", (event) => {
  const expand = event.target.closest("[data-expand]");
  if (expand) {
    event.stopPropagation();
    const assetId = expand.dataset.expand;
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
  const index = state.tracks.indexOf(track);
  if (index <= 0) {
    setStatus("第一条轨道不能缩进为子轨", "warn");
    return;
  }
  const parent = state.tracks[index - 1];
  if (parent.id === track.parent_id) return;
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

function lyricSelected(lane, index) {
  return state.selectedLyrics.has(lyricKey(lane, index));
}

function setLyricSelection(lane, index, additive = false) {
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
  const ids = [];
  state.tracks.forEach((track, index) => {
    const trackTop = RULER_H + timeline.lyricsHeight() + index * TRACK_H + 8;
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

const LYRIC_LANE_KIND_NAMES = {
  original: "原文",
  translation: "翻译",
  transliteration: "音译",
  custom: "歌词",
};

function newLyricLane(name = "歌词", kind = "custom") {
  return {
    id: Math.random().toString(16).slice(2, 10),
    name,
    kind,
    offset_ms: 0,
    lines: [],
  };
}

function normalizeLyricLine(line) {
  const normalized = {
    time: line.time === null || line.time === undefined ? null : Number(line.time),
    text: String(line.text || ""),
  };
  const duration = Number(line.duration);
  if (Number.isFinite(duration) && duration > 0) normalized.duration = duration;
  const end = Number(line.end);
  if (Number.isFinite(end) && end > 0) normalized.end = end;
  return normalized;
}

function normalizeLyrics(raw) {
  const lyrics = raw && typeof raw === "object" ? raw : {};
  let lanes = Array.isArray(lyrics.lanes) ? lyrics.lanes : [];
  lanes = lanes.map((lane, index) => {
    const kind = ["original", "translation", "transliteration", "custom"].includes(lane.kind)
      ? lane.kind
      : "custom";
    return {
      id: String(lane.id || `lane${index}`),
      name: String(lane.name || LYRIC_LANE_KIND_NAMES[kind] || `歌词轨 ${index + 1}`),
      kind,
      offset_ms: Number(lane.offset_ms) || 0,
      lines: Array.isArray(lane.lines)
        ? lane.lines.map(normalizeLyricLine)
        : [],
    };
  });
  if (!lanes.length && Array.isArray(lyrics.lines) && lyrics.lines.length) {
    lanes = [{
      id: "lane0",
      name: "歌词",
      kind: "original",
      offset_ms: 0,
      lines: lyrics.lines.map(normalizeLyricLine),
    }];
  }
  if (!lanes.length) lanes = [newLyricLane("原文", "original")];
  return {
    title: lyrics.title || "",
    artist: lyrics.artist || "",
    album: lyrics.album || "",
    offset_ms: Number(lyrics.offset_ms) || 0,
    export_format: lyrics.export_format || "lrc",
    lanes,
    lines: lanes[0].lines,
  };
}

function activeLyricLane() {
  if (!state.lyrics || !Array.isArray(state.lyrics.lanes) || !state.lyrics.lanes.length) {
    state.lyrics = normalizeLyrics(state.lyrics);
  }
  const lanes = state.lyrics.lanes;
  state.activeLyricLane = clamp(Number(state.activeLyricLane) || 0, 0, lanes.length - 1);
  return lanes[state.activeLyricLane];
}

function lyricLineOffset(lane) {
  return (
    Number(state.lyrics.offset_ms || 0) + Number((lane && lane.offset_ms) || 0)
  ) / 1000;
}

// ---------------------------------------------------------------------------
// 歌词时长：LRC 只给了开始时间，所以"实际有多长"必须单独算。
// 优先级：手动量好的 duration → 格式自带的 end → 下一句的开始时间 → 兜底 4 秒。
// 时间线画块、桌面歌词、SRT 导出、拖动右边缘全都走这一套，避免四处各算一遍。
// ---------------------------------------------------------------------------

const LYRIC_MIN_DURATION = 0.1;
const LYRIC_FALLBACK_DURATION = 4;

function lyricNextStart(lane, lines, index) {
  for (let next = index + 1; next < lines.length; next += 1) {
    const value = lines[next].time;
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

/** 一句歌词的结束时间（原始时间轴，未加轨偏移）。 */
function lyricLineEnd(lane, lines, index) {
  const line = lines[index];
  if (!line) return null;
  const start = Number(line.time);
  if (!Number.isFinite(start)) return null;
  const duration = Number(line.duration);
  if (Number.isFinite(duration) && duration > 0) return start + duration;
  const end = Number(line.end);
  if (Number.isFinite(end) && end > start) return end;
  const next = lyricNextStart(lane, lines, index);
  if (next !== null && next > start) return next;
  return start + LYRIC_FALLBACK_DURATION;
}

/** 一句歌词的时长；返回的永远是正数，供输入框和拖拽使用。 */
function lyricLineDuration(lane, lines, index) {
  const line = lines[index];
  if (!line) return LYRIC_FALLBACK_DURATION;
  const start = Number(line.time);
  const end = lyricLineEnd(lane, lines, index);
  if (!Number.isFinite(start) || end === null) return LYRIC_FALLBACK_DURATION;
  return Math.max(LYRIC_MIN_DURATION, end - start);
}

/** 显式写出结束时间，把"隐式的下一句"固化成可编辑的数值。 */
function setLyricLineEnd(lane, lines, index, endValue) {
  const line = lines[index];
  if (!line) return;
  const start = Number(line.time) || 0;
  const end = Math.max(start + LYRIC_MIN_DURATION, Number(endValue) || 0);
  line.duration = Math.round((end - start) * 1000) / 1000;
  line.end = Math.round(end * 1000) / 1000;
}

function setLyricLineDuration(lane, lines, index, seconds) {
  const line = lines[index];
  if (!line) return;
  const duration = Math.max(LYRIC_MIN_DURATION, Number(seconds) || 0);
  line.duration = Math.round(duration * 1000) / 1000;
  line.end = Math.round(((Number(line.time) || 0) + duration) * 1000) / 1000;
}

/** 把整条轨的时长按"到下一句为止"补齐，只补没写过的，不动手工量过的。 */
function fillLyricDurations(lane, overwrite = false) {
  if (!lane || !Array.isArray(lane.lines)) return 0;
  const lines = lane.lines;
  let filled = 0;
  lines.forEach((line, index) => {
    if (!overwrite && Number(line.duration) > 0) return;
    if (!Number.isFinite(Number(line.time))) return;
    setLyricLineDuration(lane, lines, index, lyricLineDuration(lane, lines, index));
    filled += 1;
  });
  return filled;
}

function sortLaneLines(lane) {
  if (!lane) return;
  lane.lines.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
}

function renderLyricsLines() {
  const lane = activeLyricLane();
  const tabs = $("lyricsLanes");
  if (tabs) {
    tabs.innerHTML = state.lyrics.lanes.map((item, index) => `
      <button class="lyric-lane-tab ${index === state.activeLyricLane ? "active" : ""}" data-lyric-lane-tab="${index}">
        ${escapeHtml(item.name)} · ${item.lines.length}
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
    return `
    <div class="lyric-row ${selected ? "active" : ""}">
      <button class="lyric-seek" data-lyric-seek="${index}" title="跳到这句">▶</button>
      <button class="lyric-set" data-lyric-set="${index}" title="把开始时间设为播放头">⏱</button>
      <input class="lyric-time" type="number" min="0" step="0.01" value="${start.toFixed(2)}" data-lyric-time="${index}" title="开始时间（秒）">
      <input class="lyric-dur ${manual ? "manual" : "auto"}" type="number" min="0.1" step="0.01" value="${duration.toFixed(2)}" data-lyric-dur="${index}" title="${manual ? "已量好的持续时长" : "自动推算：持续到下一句，最后一句兜底 4 秒"}">
      <input class="lyric-end" type="number" min="0" step="0.01" value="${end === null ? "" : end.toFixed(2)}" data-lyric-end="${index}" title="结束时间（秒）">
      <input class="lyric-text" type="text" maxlength="500" value="${escapeHtml(line.text)}" data-lyric-text="${index}">
      <button class="lyric-del" data-lyric-del="${index}" title="删除这句">×</button>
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
let lyricsPreviewDrag = null;
let lyricsPreviewRendered = { title: null, current: null, next: null };

function lyricLineTime(lane, line) {
  const globalOffset = Number((state.lyrics && state.lyrics.offset_ms) || 0) / 1000;
  const laneOffset = Number((lane && lane.offset_ms) || 0) / 1000;
  return Math.max(0, Number(line.time) + globalOffset + laneOffset);
}

function lyricsPreviewLane() {
  const lanes = (state.lyrics && state.lyrics.lanes) || [];
  if (!lanes.length) return null;
  return lanes[clamp(state.activeLyricLane, 0, lanes.length - 1)] || lanes[0];
}

function updateLyricsPreview() {
  const box = $("lyricsPreview");
  if (!box || box.classList.contains("hidden")) return;
  const titleEl = $("lyricsPreviewTitle");
  const currentEl = $("lyricsPreviewCurrent");
  const nextEl = $("lyricsPreviewNext");
  if (!currentEl || !nextEl) return;
  const lane = lyricsPreviewLane();
  const title = `歌词预览${lane && lane.name ? ` · ${lane.name}` : ""}`;
  if (title !== lyricsPreviewRendered.title) {
    if (titleEl) titleEl.textContent = title;
    lyricsPreviewRendered.title = title;
  }
  const lines = lane && Array.isArray(lane.lines)
    ? lane.lines.filter((line) => Number.isFinite(Number(line.time)))
    : [];
  let current = null;
  let next = null;
  if (lines.length) {
    const now = Math.max(0, state.playhead);
    let index = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lyricLineTime(lane, lines[i]) <= now + 0.03) index = i;
      else break;
    }
    current = index >= 0 ? lines[index] : null;
    next = lines[index + 1] || null;
  }
  const currentText = current ? (String(current.text || "").trim() || "♪") : "♪";
  const nextText = next ? String(next.text || "").trim() : "";
  if (currentText !== lyricsPreviewRendered.current) {
    currentEl.textContent = currentText;
    lyricsPreviewRendered.current = currentText;
  }
  if (nextText !== lyricsPreviewRendered.next) {
    nextEl.textContent = nextText;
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
    }));
  } catch (error) {
    // 隐私模式下忽略存储失败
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
  }
  saveLyricsPreviewState();
}

(function initLyricsPreview() {
  const box = $("lyricsPreview");
  const handle = $("lyricsPreviewHandle");
  const close = $("btnLyricsPreviewClose");
  if (!box || !handle) return;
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
  const clampPosition = (x, y) => ({
    x: clamp(x, 8, Math.max(8, window.innerWidth - box.offsetWidth - 8)),
    y: clamp(y, 8, Math.max(8, window.innerHeight - box.offsetHeight - 8)),
  });
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest("button")) return;
    event.preventDefault();
    const rect = box.getBoundingClientRect();
    lyricsPreviewDrag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
    handle.setPointerCapture(event.pointerId);
    box.classList.add("dragging");
  });
  handle.addEventListener("pointermove", (event) => {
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
      handle.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    saveLyricsPreviewState();
  };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
  // 兜底：指针在窗口外释放时也要结束拖动，避免指针状态卡住影响下拉框
  window.addEventListener("pointerup", () => {
    if (!lyricsPreviewDrag) return;
    lyricsPreviewDrag = null;
    box.classList.remove("dragging");
    saveLyricsPreviewState();
  });
  if (close) close.addEventListener("click", () => setLyricsPreviewVisible(false));
  if (saved && saved.visible) setLyricsPreviewVisible(true);
})();

let eqTrackId = null;
let eqBands = [];
let eqSaveTimer = null;
let eqDragBand = null;

function normalizeEqBands(raw) {
  // 频段默认值与取值范围由后端 spec 决定（audio-spec.js 负责缓存）
  return trackEqBands({ eq: raw });
}

function formatBandsGain(value) {
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}`;
}

function openTrackEq(trackId) {
  const track = state.tracks.find((item) => item.id === trackId);
  if (!track) return;
  if (eqTrackId && eqTrackId !== trackId) flushTrackEq();
  eqTrackId = trackId;
  eqBands = normalizeEqBands(track.eq);
  $("trackEqTitle").textContent = `轨道均衡 · ${track.name}`;
  $("trackEqDialog").classList.remove("hidden");
  ensureTrackEqPosition();
  renderTrackEqDialog();
}

// EQ 浮动窗口第一次打开时放到工作区右上角，之后可自由拖动
function ensureTrackEqPosition() {
  const dialog = $("trackEqDialog");
  if (!dialog || dialog.dataset.positioned === "1") return;
  const rect = dialog.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - rect.width - 280, window.innerWidth - rect.width - 8));
  dialog.style.left = `${left}px`;
  dialog.style.top = "72px";
  dialog.dataset.positioned = "1";
}

function closeTrackEq() {
  flushTrackEq();
  eqTrackId = null;
  eqDragBand = null;
  $("trackEqDialog").classList.add("hidden");
}

function renderTrackEqDialog() {
  const list = $("trackEqBands");
  if (!list) return;
  const [freqMin, freqMax] = AUDIO_SPEC.track_eq.freq_range;
  const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
  const [qMin, qMax] = AUDIO_SPEC.track_eq.q_range;
  list.innerHTML = eqBands.map((band, index) => `
    <div class="teq-band">
      <span class="teq-index" style="--band-color:${TRACK_EQ_COLORS[index]}">${index + 1}</span>
      <select data-teq-type="${index}">
        <option value="lowshelf" ${band.type === "lowshelf" ? "selected" : ""}>低架</option>
        <option value="peaking" ${band.type === "peaking" ? "selected" : ""}>峰值</option>
        <option value="highshelf" ${band.type === "highshelf" ? "selected" : ""}>高架</option>
      </select>
      <label class="teq-field">频率
        <input type="number" min="${freqMin}" max="${freqMax}" step="10" value="${Math.round(band.freq)}" data-teq-freq="${index}">
      </label>
      <label class="teq-field teq-gain">增益
        <input type="range" min="${gainMin}" max="${gainMax}" step="0.5" value="${band.gain}" data-teq-gain="${index}">
        <b data-teq-gainval="${index}">${formatBandsGain(band.gain)}</b>
      </label>
      <label class="teq-field">Q
        <input type="number" min="${qMin}" max="${qMax}" step="0.1" value="${band.q}" data-teq-q="${index}">
      </label>
    </div>
  `).join("");

  list.querySelectorAll("[data-teq-type]").forEach((select) => {
    select.addEventListener("change", () => {
      eqBands[Number(select.dataset.teqType)].type = select.value;
      drawTrackEqCurve();
      scheduleTrackEqSave();
    });
  });
  list.querySelectorAll("[data-teq-freq]").forEach((input) => {
    input.addEventListener("input", () => {
      const index = Number(input.dataset.teqFreq);
      eqBands[index].freq = clamp(Number(input.value) || freqMin, freqMin, freqMax);
      drawTrackEqCurve();
      scheduleTrackEqSave();
    });
  });
  list.querySelectorAll("[data-teq-gain]").forEach((input) => {
    input.addEventListener("input", () => {
      const index = Number(input.dataset.teqGain);
      eqBands[index].gain = clamp(Number(input.value) || 0, gainMin, gainMax);
      updateTrackEqControls(index);
      drawTrackEqCurve();
      scheduleTrackEqSave();
    });
  });
  list.querySelectorAll("[data-teq-q]").forEach((input) => {
    input.addEventListener("input", () => {
      const index = Number(input.dataset.teqQ);
      eqBands[index].q = clamp(Number(input.value) || qMin, qMin, qMax);
      drawTrackEqCurve();
      scheduleTrackEqSave();
    });
  });
  drawTrackEqCurve();
}

function updateTrackEqControls(index) {
  const list = $("trackEqBands");
  if (!list) return;
  const freqInput = list.querySelector(`[data-teq-freq="${index}"]`);
  if (freqInput) freqInput.value = Math.round(eqBands[index].freq);
  const gainInput = list.querySelector(`[data-teq-gain="${index}"]`);
  if (gainInput) gainInput.value = eqBands[index].gain;
  const valueEl = list.querySelector(`[data-teq-gainval="${index}"]`);
  if (valueEl) valueEl.textContent = formatBandsGain(eqBands[index].gain);
}

function eqBandResponse(band, freq) {
  if (band.type === "peaking") {
    const octaves = Math.log2(freq / band.freq);
    const width = 1 / Math.max(0.3, band.q);
    return band.gain * Math.exp(-(octaves * octaves) / (2 * width * width));
  }
  const signed = Math.log2(freq / band.freq) * (band.type === "lowshelf" ? 1 : -1);
  return band.gain / (1 + Math.exp(signed * 2.2));
}

function drawTrackEqCurve() {
  const canvas = $("trackEqCanvas");
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 380;
  const height = canvas.clientHeight || 200;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const padX = 12;
  const padY = 12;
  const [fMin, fMax] = AUDIO_SPEC.track_eq.freq_range;
  const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
  const px = (freq) => padX + (Math.log(freq / fMin) / Math.log(fMax / fMin)) * (width - padX * 2);
  const py = (db) => height / 2 - (clamp(db, gainMin, gainMax) / gainMax) * (height / 2 - padY);

  ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
  ctx.fillStyle = "rgba(139, 152, 165, 0.75)";
  ctx.font = "9px sans-serif";
  [gainMin, gainMin / 2, gainMax / 2, gainMax].forEach((db) => {
    const y = py(db);
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(width - padX, y);
    ctx.stroke();
  });
  ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
  ctx.beginPath();
  ctx.moveTo(padX, height / 2);
  ctx.lineTo(width - padX, height / 2);
  ctx.stroke();
  [100, 1000, 10000].forEach((freq) => {
    const x = px(freq);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
    ctx.beginPath();
    ctx.moveTo(x, padY);
    ctx.lineTo(x, height - padY);
    ctx.stroke();
    ctx.fillText(freq >= 1000 ? `${freq / 1000}k` : `${freq}`, x - 6, height - 3);
  });

  ctx.beginPath();
  const steps = 240;
  for (let index = 0; index <= steps; index += 1) {
    const freq = fMin * Math.pow(fMax / fMin, index / steps);
    let gain = 0;
    eqBands.forEach((band) => {
      gain += eqBandResponse(band, freq);
    });
    const x = px(freq);
    const y = py(gain);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = "rgba(34, 211, 238, 0.9)";
  ctx.lineWidth = 1.6;
  ctx.stroke();

  eqBands.forEach((band, index) => {
    const x = px(band.freq);
    const y = py(band.gain);
    ctx.beginPath();
    ctx.arc(x, y, eqDragBand === index ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = TRACK_EQ_COLORS[index];
    ctx.fill();
    ctx.strokeStyle = eqDragBand === index ? "#ffffff" : "#0d1012";
    ctx.lineWidth = eqDragBand === index ? 1.8 : 1.4;
    ctx.stroke();
    ctx.fillStyle = "rgba(8, 11, 13, 0.85)";
    ctx.font = "bold 9px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(index + 1), x, y + 0.5);
  });
  ctx.textAlign = "start";
  ctx.textBaseline = "alphabetic";
}

function scheduleTrackEqSave() {
  clearTimeout(eqSaveTimer);
  eqSaveTimer = setTimeout(flushTrackEq, 220);
}

async function flushTrackEq() {
  if (!eqTrackId) return;
  clearTimeout(eqSaveTimer);
  const trackId = eqTrackId;
  const track = state.tracks.find((item) => item.id === trackId);
  if (!track) return;
  const payload = eqBands.map((band) => ({ ...band }));
  track.eq = payload;
  try {
    await api.patchTrack(trackId, { eq: payload });
    player.applyMix(state);
  } catch (error) {
    setStatus(`轨道 EQ 保存失败：${error.message}`, "error");
  }
}

function trackEqPosition(event) {
  const canvas = $("trackEqCanvas");
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top, width: rect.width, height: rect.height };
}

function applyTrackEqPointer(x, y, width, height) {
  if (eqDragBand === null) return;
  const padX = 12;
  const [freqMin, freqMax] = AUDIO_SPEC.track_eq.freq_range;
  const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
  const ratio = clamp((x - padX) / Math.max(1, width - padX * 2), 0, 1);
  eqBands[eqDragBand].freq = clamp(
    freqMin * Math.pow(freqMax / freqMin, ratio), freqMin, freqMax,
  );
  eqBands[eqDragBand].gain = clamp(
    (height / 2 - y) / (height / 2 - 12) * gainMax, gainMin, gainMax,
  );
  updateTrackEqControls(eqDragBand);
  drawTrackEqCurve();
  scheduleTrackEqSave();
}

$("btnTrackEqClose").addEventListener("click", closeTrackEq);
$("btnTrackEqReset").addEventListener("click", () => {
  eqBands = normalizeEqBands([]);
  renderTrackEqDialog();
  scheduleTrackEqSave();
});

$("trackEqCanvas").addEventListener("pointerdown", (event) => {
  const pos = trackEqPosition(event);
  const padX = 12;
  const [freqMin, freqMax] = AUDIO_SPEC.track_eq.freq_range;
  const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
  const px = (freq) => padX + (Math.log(freq / freqMin) / Math.log(freqMax / freqMin)) * (pos.width - padX * 2);
  const py = (db) => pos.height / 2 - (clamp(db, gainMin, gainMax) / gainMax) * (pos.height / 2 - 12);
  // 在曲线任意位置按下都会抓取最近的频段，而不是只能点中小圆点
  let nearest = 0;
  let best = Infinity;
  eqBands.forEach((band, index) => {
    const distance = Math.abs(px(band.freq) - pos.x)
      + Math.abs(py(band.gain) - pos.y) * 0.12;
    if (distance < best) {
      best = distance;
      nearest = index;
    }
  });
  eqDragBand = nearest;
  $("trackEqCanvas").setPointerCapture(event.pointerId);
  applyTrackEqPointer(pos.x, pos.y, pos.width, pos.height);
  event.preventDefault();
});

$("trackEqCanvas").addEventListener("wheel", (event) => {
  const pos = trackEqPosition(event);
  const padX = 12;
  const px = (freq) => padX + (Math.log(freq / 20) / Math.log(20000 / 20)) * (pos.width - padX * 2);
  let nearest = 0;
  let best = Infinity;
  eqBands.forEach((band, index) => {
    const distance = Math.abs(px(band.freq) - pos.x);
    if (distance < best) {
      best = distance;
      nearest = index;
    }
  });
  const band = eqBands[nearest];
  if (!band) return;
  const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
  band.q = clamp(band.q * factor, 0.1, 10);
  updateTrackEqControls(nearest);
  drawTrackEqCurve();
  scheduleTrackEqSave();
  event.preventDefault();
}, { passive: false });

$("trackEqCanvas").addEventListener("dblclick", (event) => {
  const pos = trackEqPosition(event);
  const padX = 12;
  const px = (freq) => padX + (Math.log(freq / 20) / Math.log(20000 / 20)) * (pos.width - padX * 2);
  let nearest = 0;
  let best = Infinity;
  eqBands.forEach((band, index) => {
    const distance = Math.abs(px(band.freq) - pos.x);
    if (distance < best) {
      best = distance;
      nearest = index;
    }
  });
  const band = eqBands[nearest];
  if (!band) return;
  band.gain = 0;
  updateTrackEqControls(nearest);
  drawTrackEqCurve();
  scheduleTrackEqSave();
});

$("trackEqCanvas").addEventListener("pointermove", (event) => {
  if (eqDragBand === null) return;
  const pos = trackEqPosition(event);
  applyTrackEqPointer(pos.x, pos.y, pos.width, pos.height);
});

$("trackEqCanvas").addEventListener("pointerup", (event) => {
  if (eqDragBand === null) return;
  eqDragBand = null;
  try {
    $("trackEqCanvas").releasePointerCapture(event.pointerId);
  } catch (error) {
    // 指针可能已释放
  }
  flushTrackEq();
});

// 拖动 EQ 标题栏移动浮动窗口；右下角还可拖拽调整大小
let eqWindowDrag = null;
const eqDialogEl = $("trackEqDialog");
const eqHeadEl = eqDialogEl ? eqDialogEl.querySelector(".eq-dialog-head") : null;
if (eqHeadEl) {
  eqHeadEl.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button")) return;
    const rect = eqDialogEl.getBoundingClientRect();
    eqWindowDrag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
    eqHeadEl.setPointerCapture(event.pointerId);
    eqDialogEl.classList.add("dragging");
    event.preventDefault();
  });
  eqHeadEl.addEventListener("pointermove", (event) => {
    if (!eqWindowDrag) return;
    const rect = eqDialogEl.getBoundingClientRect();
    const left = clamp(event.clientX - eqWindowDrag.dx, 4, window.innerWidth - rect.width - 4);
    const top = clamp(event.clientY - eqWindowDrag.dy, 4, window.innerHeight - 44);
    eqDialogEl.style.left = `${left}px`;
    eqDialogEl.style.top = `${top}px`;
  });
  const endEqWindowDrag = (event) => {
    if (!eqWindowDrag) return;
    eqWindowDrag = null;
    eqDialogEl.classList.remove("dragging");
    try {
      eqHeadEl.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已释放
    }
  };
  eqHeadEl.addEventListener("pointerup", endEqWindowDrag);
  eqHeadEl.addEventListener("pointercancel", endEqWindowDrag);
}
if (eqDialogEl && typeof ResizeObserver !== "undefined") {
  const eqResizeObserver = new ResizeObserver(() => {
    if (!eqDialogEl.classList.contains("hidden")) drawTrackEqCurve();
  });
  eqResizeObserver.observe(eqDialogEl);
}

async function detectProjectBpm() {
  const selected = selectedClips();
  let clip = null;
  let source = "";
  if (selected.length) {
    // 选中时以选中片段的实际范围为准（多个选中取最长的一段）
    clip = selected.reduce((best, item) => (
      !best || (item.src_out - item.src_in) > (best.src_out - best.src_in) ? item : best
    ), null);
    source = "选中片段";
  } else {
    // 未选中时，从第一条有音频的轨道开始，取该轨最长片段
    for (const track of state.tracks) {
      if (!track.clips.length) continue;
      clip = track.clips.reduce((best, item) => (
        !best || (item.src_out - item.src_in) > (best.src_out - best.src_in) ? item : best
      ), null);
      source = `轨道「${track.name}」`;
      break;
    }
  }
  if (!clip) {
    setStatus("时间线里没有可分析的音频", "warn");
    return;
  }
  const button = $("btnDetectBpm");
  if (button) {
    button.disabled = true;
    button.classList.add("busy");
    button.title = "正在检测 BPM…";
  }
  setStatus(`正在检测 BPM（${source}）…`);
  try {
    const result = await api.detectBpm(clip.asset_id, clip.src_in, clip.src_out);
    const bpm = Math.round(result.bpm * 100) / 100;
    await api.updateProject(state.activeProjectId, { bpm });
    await syncProject({ preserveView: true });
    player.setMetronome(state.metronome, state);
    setStatus(
      `检测完成：BPM ${result.bpm}（${source} · 分析 ${result.analyzed_seconds}s，已应用到项目）`,
      "ok",
    );
  } catch (error) {
    setStatus(`BPM 检测失败：${error.message}`, "error");
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("busy");
      button.title = "测速：选中片段时测选中范围，否则从第一条有音频的轨道自动检测";
    }
  }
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
  state.activeTrackIndex = state.tracks.indexOf(track);

  if (event.target.closest(".th-name")) {
    renderTrackHeaders();
    renameTrack(track);
    return;
  }
  const volumeLabel = event.target.closest(".th-vol-val");
  if (volumeLabel) {
    editTrackVolume(track, volumeLabel.querySelector(".vol-num") || volumeLabel);
    return;
  }

  const button = event.target.closest("button[data-act]");
  if (!button) return;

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
  renderTrackHeaders();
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
  $("btnLoop").classList.toggle("active", state.loop);
  setStatus(state.loop ? "循环播放已开启" : "循环播放已关闭");
});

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
  state.playRate = rate;
  player.setRate(rate);
  const select = $("playRate");
  if (select) select.classList.toggle("engaged", Math.abs(rate - 1) > 0.001);
  if (player.playing) {
    // 播放中改速度：从当前播放头重新调度，素材时间点不变
    const position = player.currentTime();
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
    setStatus(`监听速度 ${rate}×（不影响工程与导出）`);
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
$("btnDelete").addEventListener("click", deleteAllSelected);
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
$("btnFit").addEventListener("click", fitView);
$("btnZoomIn").addEventListener("click", () => setZoom(state.pxPerSec * 2, viewCenterTime()));
$("btnZoomOut").addEventListener("click", () => setZoom(state.pxPerSec / 2, viewCenterTime()));
$("btnUndo").addEventListener("click", undoEdit);
$("btnRedo").addEventListener("click", redoEdit);


// ---------------------------------------------------------------------------
// 键盘快捷键
// ---------------------------------------------------------------------------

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
        deleteAllSelected();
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
    deleteAllSelected();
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
      if (result.failed) {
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
