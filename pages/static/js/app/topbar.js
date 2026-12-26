// Musicx 工作区 · 顶栏：时间码、定位跳转、播放控制按钮、速度/拍号、总音量、外观入口
import { api } from "../api.js";
import { createAppearanceController } from "../appearance.js";
import { FOLLOW_MODES, FOLLOW_MODE_LABELS } from "../app-state.js";
import { clampRate } from "../player.js";
import { loadTrackTheme } from "../theme.js";
import { createTrackEqController } from "../track-eq.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { showContextMenu } from "./dialogs.js";
import { addMarker } from "./edit-actions.js";
import { openExportDialog } from "./import-export.js";
import { startInlineRename } from "./inline-edit.js";
import { clampLyricsPreviewPosition, moveLyricsPreviewTo, setLyricsPreviewLaneKind, setLyricsPreviewLocked, setLyricsPreviewVisible, updateLyricsPreview } from "./lyrics-preview.js";
import { syncProject } from "./project.js";
import { beatsPerBar, canvas, clamp, formatBars, formatDuration, formatGotoValue, formatTimecode, parseGoto, player, positionParts, projectEnd, replacePositionSegment, state, timeline, waitForTask } from "./runtime.js";
import { deleteWithShortcut, findClip, selectedClips } from "./selection.js";
import { draw, setTool, toolCursor } from "./timeline-view.js";
import { setTrackThemeEnabled, syncTrackTheme } from "./track-theme.js";
import { currentLoopRange, reportSkippedPlaybackClips, seek, setLoopRange, startTick, stopPlayback, togglePlay, updateLocatorReadout, updateLoopRangeUi } from "./transport.js";

export function updateGotoPreview() {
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

export function openGotoDialog() {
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

export function applyGoto() {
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
export function updateTimecode() {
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

export function applyTimecodeSegment(key, num) {
  seek(replacePositionSegment(state.playhead, key, num));
}

export function startTimecodeEdit(seg) {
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

export function updatePlayButton() {
  const button = $("btnPlay");
  button.innerHTML = player.playing
    ? '<i class="ui-icon icon-pause"></i>'
    : '<i class="ui-icon icon-play"></i>';
  button.classList.toggle("playing", Boolean(player.playing));
}

export const toolsButton = $("btnTools");

export const trackEqController = createTrackEqController({
  state,
  api,
  player,
  setStatus,
});

export const appearanceController = createAppearanceController({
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

// 窄屏“更多”菜单（901–1100px）：把外观、工具与模型、导出收进同一个菜单
export const moreButton = $("btnMore");

export function openTrackEq(trackId) {
  return trackEqController.open(trackId);
}

// 测速对话框：先确认拍号（写入工程），再分析速度；优先 AI（Librosa），不可用时回退内置检测
export let tempoDialogState = null;

export function tempoSourceClip() {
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

export function openTempoDialog() {
  const { clip, source } = tempoSourceClip();
  if (!clip) {
    setStatus("时间线里没有可分析的音频", "warn");
    return;
  }
  tempoDialogState = { clipId: clip.id, source, analyzing: false, error: "", result: null };
  renderTempoDialog();
  $("tempoDialog")?.classList.remove("hidden");
}

export function closeTempoDialog() {
  $("tempoDialog")?.classList.add("hidden");
  tempoDialogState = null;
}

export function renderTempoDialog() {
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

export async function runTempoAnalysis() {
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

export async function applySuggestedTimeSig() {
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

export async function applyDetectedTempo() {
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

export function detectProjectBpm() {
  openTempoDialog();
}

// 播放头跟随模式：翻页 / 连续 / 不跟随
export const followModeSelect = $("followMode");

export async function saveProjectTempo(patch, message) {
  try {
    await api.updateProject(state.activeProjectId, patch);
    await syncProject({ preserveView: true });
    setStatus(message);
  } catch (error) {
    setStatus(`节拍设置失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
}

// 监听速度：改的是播放倍数，不是工程数据。歌词/波形/节拍器都跟同一条
// 播放头时钟走，所以不需要给它们单独做一套"加速"，也不会错位。
export async function applyPlayRate(value) {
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

export function initToolsButtons() {
  if (toolsButton) {
    toolsButton.addEventListener("click", () => window.open("./tools.html", "_blank", "noopener"));
  }
  document.querySelectorAll(".tool-btn").forEach((button) => {
    button.addEventListener("click", () => setTool(button.dataset.tool));
  });
}

export function initAppearanceButtons() {
  $("btnAppearance").addEventListener("click", () => appearanceController.open());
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
}

export function initTopbarControls() {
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
  $("btnDetectBpm").addEventListener("click", detectProjectBpm);
  $("btnTempoClose")?.addEventListener("click", closeTempoDialog);
  $("btnTempoCancel")?.addEventListener("click", closeTempoDialog);
  $("btnMetronome").addEventListener("click", () => {
    state.metronome = !state.metronome;
    $("btnMetronome").classList.toggle("active", state.metronome);
    player.setMetronome(state.metronome, state);
    setStatus(state.metronome ? "节拍器已开启（播放时按 BPM 发声）" : "节拍器已关闭");
  });
}

export function initTopbarActions() {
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
}
