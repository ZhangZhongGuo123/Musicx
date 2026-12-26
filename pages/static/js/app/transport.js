// Musicx 工作区 · 播放控制、循环区间、定位器与监听
import { api } from "../api.js";
import { RULER_UNIT_LABELS } from "../app-state.js";
import { createMixerController } from "../mixer-panel.js";
import { locatorTimesOf } from "../timeline.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { setVolumeText, startInlineNumber, startInlineRename } from "./inline-edit.js";
import { syncProject } from "./project.js";
import { beatsPerBar, canvas, clamp, ensureTimeVisible, formatDuration, formatTimecode, player, positionParts, projectEnd, replacePositionSegment, sampleRate, state, timeline } from "./runtime.js";
import { draw } from "./timeline-view.js";
import { updatePlayButton, updateTimecode } from "./topbar.js";
import { renderTrackHeaders } from "./tracks.js";

export let auditionDrag = null;

export let auditionSeq = 0;

export let tickGeneration = 0;

// 时间线点击 seek 的统一入口：歌词轨只用于选句/拖动/框选，不移动播放头；
// 波形/时间尺/标记等位置照常 seek。canSeekAtY 内部用 timeline.lyricLaneAt(y) 判断。
export function seekFromTimeline(time, y) {
  if (!timeline.canSeekAtY(y)) return false;
  seek(Math.max(0, time));
  return true;
}
// ---------------------------------------------------------------------------
// 混音 / 再平衡
// ---------------------------------------------------------------------------

export const mixerController = createMixerController({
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

export function updateMixerFader(track) {
  mixerController.updateFader(track);
}

export function stopMixerMeters() {
  mixerController.stopMeters();
}

export function renderMixer() {
  mixerController.render();
}

export function resetMixer() {
  return mixerController.reset();
}
// ---------------------------------------------------------------------------
// 播放控制
// ---------------------------------------------------------------------------

export function reportSkippedPlaybackClips(result) {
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

export async function togglePlay() {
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

export function stopPlayback() {
  player.stop();
  state.playhead = 0;
  updatePlayButton();
  updateTimecode();
  draw();
}

export function startTick() {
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

export function autoScroll() {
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

export async function seek(seconds) {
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
export function pauseForChange() {
  if (!player.playing) return null;
  const position = player.currentTime();
  player.stop();
  state.playhead = Math.min(position, Math.max(0, projectEnd()));
  updatePlayButton();
  updateTimecode();
  draw();
  return state.playhead;
}

export async function resumePlayback(position) {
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

export async function refreshAfterEdit(options = { preserveView: true }) {
  const position = pauseForChange();
  await syncProject(options);
  await resumePlayback(position);
}
// ---------------------------------------------------------------------------
// 循环区间（头尾标记，对标 Cubase 的 Cycle 标记）
// 在时间尺上拖动两端把手调整范围；开启循环后播放/导出都可以只针对这个区间。
// ---------------------------------------------------------------------------

// 左右定位器（Cubase Locator）：始终存在，没设置过时都在 00:00
export function currentLocators() {
  return locatorTimesOf(state);
}

// 循环区间 = 左定位器到右定位器；两者重合（或间隔不足 0.05s）时视为没有区间
export function currentLoopRange() {
  const { left, right } = currentLocators();
  if (!(right - left >= 0.05)) return null;
  return { start: left, end: right };
}

// 定位器读数：单位和分段方式与播放头时间码一致
export function locatorSegments(seconds) {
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

export function renderLocatorSegments(element, side, seconds) {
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

export function updateLocatorReadout() {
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

export function commitLocatorValue(side, value) {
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

export function startLocatorEdit(side, segment) {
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

export function bindLocatorEditor(side) {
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

export function loopRangeStorageKey(projectId) {
  return `musicx.loopRange.${projectId ?? "default"}`;
}

export function loadLoopRange(projectId) {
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

export function saveLoopRange() {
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

export function updateLoopRangeUi() {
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

export function setLoopRange(start, end, message = "") {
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

export function clearLoopRange() {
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

export function auditionStart(time) {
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

export function auditionEnd(event) {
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

export function initLocatorBindings() {
  $("locatorL")?.addEventListener("click", () => seek(currentLocators().left));
  $("locatorR")?.addEventListener("click", () => seek(currentLocators().right));
  bindLocatorEditor("left");
  bindLocatorEditor("right");
}
