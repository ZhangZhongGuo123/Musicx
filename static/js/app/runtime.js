// Musicx 工作区 · 工作区运行时单例：state / player / timeline / 视口与时间换算
import { api } from "../api.js";
import { createAppState } from "../app-state.js";
import { Player } from "../player.js";
import { TaskRunner } from "../task-runner.js";
import { Timeline } from "../timeline.js";
import { createTimelineMath } from "../timeline-math.js";
import { $ } from "./core.js";

export const state = createAppState();

export const taskRunner = new TaskRunner(api);

export const player = new Player();

export const viewportEl = $("timelineScroll");

export const canvas = $("timelineCanvas");

export const timeline = new Timeline({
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
export const scrollEl = {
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

export const {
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

export function waitForTask(taskId, onUpdate = null, interval = 700) {
  return taskRunner.wait(taskId, onUpdate, interval);
}

export function pointOf(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

export function initAudioUnlock() {
  // 第一次点击界面时顺便解锁音频上下文：预加载已创建但处于 suspended，
  // 用户真正点播放时就不用再等音频设备启动。
  window.addEventListener("pointerdown", () => {
    if (player.ctx && player.ctx.state === "suspended") {
      player.ctx.resume().catch(() => {});
    }
  }, { passive: true });
}

export function initHeaderScrollSync() {
  // 纵向滚动时左侧轨道头跟随，保证歌词轨/音频轨始终对齐
  scrollEl.addEventListener("scroll", () => {
    const headers = $("trackHeaders");
    if (headers && Math.abs(headers.scrollTop - scrollEl.scrollTop) > 0.5) {
      headers.scrollTop = scrollEl.scrollTop;
    }
  });
}
