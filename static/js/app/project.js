// Musicx 工作区 · 项目状态与工程操作（切换 / 新建 / 删除 / 应用工程数据）
import { api, setApiProjectId } from "../api.js";
import { applyAudioSpec } from "../audio-spec.js";
import { normalizeLyrics } from "../lyrics-model.js";
import { loadMasterVolume } from "../mixer-panel.js";
import { ProjectContext } from "../project-context.js";
import { loadTrackTheme } from "../theme.js";
import { renderAssets } from "./assets.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { askConfirm, askText, showContextMenu } from "./dialogs.js";
import { addClip } from "./edit-actions.js";
import { renderInspector } from "./inspector.js";
import { clearLyricSelection } from "./lyrics.js";
import { effectRack, rackSession } from "./processor-rack.js";
import { clamp, formatBytes, formatTimecode, maxZoom, player, projectEnd, scrollEl, state, timeline, updateViewDuration } from "./runtime.js";
import { clearSelection, findClip } from "./selection.js";
import { separationBusy } from "./separation.js";
import { draw } from "./timeline-view.js";
import { updatePlayButton, updateTimecode } from "./topbar.js";
import { syncTrackTheme } from "./track-theme.js";
import { loadCollapsedTracks, persistCollapsedTracks, pruneCollapsedTracks, renderTrackHeaders } from "./tracks.js";
import { loadLoopRange } from "./transport.js";

export const projectContext = new ProjectContext({
  apiClient: api,
  state,
  setProjectId: setApiProjectId,
  applyProject,
});

export async function switchProject(projectId) {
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

export async function newProject() {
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

export async function renameCurrentProject() {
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

export async function deleteCurrentProject() {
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

export async function cleanupTracks() {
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

export async function openStorageCleanup() {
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

export function openProjectDialog() {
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

export function closeProjectDialog() {
  $("projectDialog").classList.add("hidden");
}

export async function saveProjectDialog() {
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

export async function deleteAsset(assetId) {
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

export function addAssetToCurrentTrack(assetId) {
  const track = state.tracks[state.activeTrackIndex] || state.tracks[0];
  if (!track) return;
  addClip(assetId, track.id, state.playhead);
}
// ---------------------------------------------------------------------------
// 项目状态
// ---------------------------------------------------------------------------

export async function syncProject(options = {}) {
  return projectContext.sync(options);
}

export function applyProject(data, options = {}) {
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

export function initProjectBindings() {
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
  $("btnCancelProject").addEventListener("click", closeProjectDialog);
  $("btnSaveProject").addEventListener("click", saveProjectDialog);
  $("projectDialog").addEventListener("click", (event) => {
    if (event.target === $("projectDialog")) closeProjectDialog();
  });
}
