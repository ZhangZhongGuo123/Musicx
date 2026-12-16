// 时间线渲染器
//
// 与旧实现的区别：
// 1. 画布固定在视口上，滚动/缩放只改视图状态（viewOrigin / pxPerSec / scrollY），
//    不再依赖原生滚动容器 + sticky canvas，因此不会出现“旧画面被平移一帧”的撕扯。
// 2. 三层画布：wave（轨道/波形/片段）、ruler（时间尺）、overlay（播放头/选框/拖拽提示）。
//    播放时只重绘 overlay，波形层不动。
// 3. 所有重绘走 requestAnimationFrame 合帧，一帧最多画一次。
// 4. 波形按“每像素样本数”选金字塔级别，渲染只读缓存，永不等待网络。

import { AUDIO_SPEC } from "./audio-spec.js";
import { WaveStore } from "./waveform.js";

export const RULER_H = 28;
export const TRACK_H = 72;
// 歌词轨与音频轨使用相同高度，视觉上属于同一层级
export const LYRIC_LANE_H = TRACK_H;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 2000000;
// 保留导出：新实现不再依赖 DOM 宽度上限
export const MAX_TIMELINE_WIDTH = 32000000;

// 自绘滚动条与视口边缘的内缩，和 .tl-hbar{right:12px} / .tl-vbar{top:ruler-h;bottom:12px} 对应
const SCROLLBAR_INSET = 12;
const SCROLLBAR_MIN_THUMB = 28;

const TRACK_COLORS = ["#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24", "#34d399", "#fb7185"];
const FONT_UI = "'Inter', 'Microsoft YaHei', sans-serif";
const FONT_MONO = "10px ui-monospace, Consolas, monospace";

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function roundRect(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, Math.abs(width) / 2, Math.abs(height) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

// 频谱视图采用对数频率轴：顶部为奈奎斯特频率，底部为 20Hz
function frequencyToY(freq, top, height, nyquist) {
  const ratio = Math.log(Math.max(20, freq) / 20) / Math.log(Math.max(21, nyquist) / 20);
  return top + height * (1 - clamp(ratio, 0, 1));
}

function hline(ctx, x0, x1, y, color) {
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(x0, Math.round(y) + 0.5);
  ctx.lineTo(x1, Math.round(y) + 0.5);
  ctx.stroke();
}

export class Timeline {
  constructor(layers, state) {
    this.state = state;
    this.layers = layers;
    this.canvas = layers.overlay;
    this.viewportEl = layers.viewport;
    this.ctxWave = layers.wave.getContext("2d", { alpha: false });
    this.ctxRuler = layers.ruler.getContext("2d", { alpha: false });
    this.ctxOverlay = layers.overlay.getContext("2d");
    // 兼容旧引用：外部只用它做 measureText
    this.ctx = this.ctxWave;

    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.scrollY = 0;
    this.hoverX = null;

    this.waves = new WaveStore(() => this.requestDraw("wave"));
    this._dirty = { wave: true, ruler: true, overlay: true };
    this._frame = 0;
    this._spectra = new Map();
    this._hbar = layers.hbar || null;
    this._hthumb = layers.hthumb || null;
    this._vbar = layers.vbar || null;
    this._vthumb = layers.vthumb || null;
    this._scrollSig = "";

    this._bindScrollbars();

    this._observer = new ResizeObserver(() => this.resize());
    this._observer.observe(this.viewportEl);
    this.resize();
  }

  // ------------------------------------------------------------------ 视图状态

  get pxPerSec() {
    return Math.max(MIN_ZOOM, Number(this.state.pxPerSec) || 60);
  }

  get viewOrigin() {
    return Math.max(0, Number(this.state.viewOrigin) || 0);
  }

  get viewSpan() {
    return this.width / this.pxPerSec;
  }

  get scrollLeft() {
    return this.viewOrigin * this.pxPerSec;
  }

  set scrollLeft(pixels) {
    this.setOrigin((Number(pixels) || 0) / this.pxPerSec);
  }

  timeToX(seconds) {
    return (seconds - this.viewOrigin) * this.pxPerSec;
  }

  xToTime(x) {
    return this.viewOrigin + x / this.pxPerSec;
  }

  visibleRange() {
    return [this.viewOrigin, this.viewOrigin + this.viewSpan];
  }

  // 内容总长度（秒）：片段、标记、歌词里最靠后的那个
  contentEnd() {
    let end = 0;
    for (const track of this.state.tracks || []) {
      for (const clip of track.clips || []) {
        end = Math.max(end, clip.start + (clip.src_out - clip.src_in));
      }
    }
    for (const marker of this.state.markers || []) {
      end = Math.max(end, Number(marker.time) || 0);
    }
    const lanes = this.lyricLanes();
    const globalOffset = (Number((this.state.lyrics && this.state.lyrics.offset_ms) || 0) / 1000);
    for (const lane of lanes) {
      const offset = globalOffset + (Number(lane.offset_ms) || 0) / 1000;
      for (const line of lane.lines || []) {
        if (line.time === null || line.time === undefined) continue;
        end = Math.max(end, Number(line.time) + offset);
      }
    }
    return end;
  }

  maxOrigin() {
    const span = this.viewSpan;
    const end = Math.max(this.contentEnd(), this.state.viewDuration || 0);
    // 允许右侧留白半屏，方便把片段拖到末尾之外
    return Math.max(0, end - span) + span * 0.5;
  }

  setOrigin(seconds) {
    const next = clamp(Number(seconds) || 0, 0, this.maxOrigin());
    if (Math.abs(next - this.viewOrigin) < 1e-9) return false;
    this.state.viewOrigin = next;
    this.requestDraw();
    return true;
  }

  // ------------------------------------------------------------------ 尺寸

  contentHeight() {
    const tracks = Math.max(1, (this.state.tracks || []).length);
    return RULER_H + this.lyricsHeight() + tracks * TRACK_H;
  }

  maxScrollTop() {
    return Math.max(0, this.contentHeight() - this.height);
  }

  get scrollTop() {
    return this.scrollY;
  }

  set scrollTop(pixels) {
    this.setScrollTop(pixels);
  }

  setScrollTop(pixels) {
    const next = clamp(Number(pixels) || 0, 0, this.maxScrollTop());
    if (Math.abs(next - this.scrollY) < 0.01) return false;
    this.scrollY = next;
    this.syncHeaders();
    this.requestDraw();
    return true;
  }

  syncHeaders() {
    const inner = document.getElementById("trackHeadersInner");
    if (inner) {
      inner.style.transform = `translateY(${-this.scrollY}px)`;
      return;
    }
    // 兜底：容器结构被意外替换时退回原生滚动，别让轨道名停在原地
    const wrap = document.getElementById("trackHeaders");
    if (wrap) wrap.scrollTop = this.scrollY;
  }

  sizeLayer(canvas, ctx, width, height, dpr, opaque) {
    // 让 CSS 尺寸与设备像素严格对应，避免 DPR 取整后四周出现 1px 缝隙/残影
    const deviceWidth = Math.max(1, Math.round(width * dpr));
    const deviceHeight = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${deviceWidth / dpr}px`;
    canvas.style.height = `${deviceHeight / dpr}px`;
    canvas.width = deviceWidth;
    canvas.height = deviceHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 用设备像素清空整块画布，避免 DPR 取整后在边缘留下 1px 残影
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  // 清空整块画布（按设备像素），避免滚动/框选残影
  clearLayer(ctx) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
  }

  resize() {
    const width = Math.max(1, this.viewportEl.clientWidth);
    const height = Math.max(1, this.viewportEl.clientHeight);
    const dpr = window.devicePixelRatio || 1;
    this.width = width;
    this.height = height;
    this.dpr = dpr;

    const rulerHeight = Math.min(RULER_H, height);
    this.sizeLayer(this.layers.wave, this.ctxWave, width, height, dpr, true);
    this.sizeLayer(this.layers.ruler, this.ctxRuler, width, rulerHeight, dpr, true);
    this.sizeLayer(this.layers.overlay, this.ctxOverlay, width, height, dpr, false);

    this.scrollY = clamp(this.scrollY, 0, this.maxScrollTop());
    this.syncHeaders();
    this.updateScrollbars();
    this.requestDraw("all");
  }

  // layout() 是旧接口名，保持兼容
  layout() {
    this.scrollY = clamp(this.scrollY, 0, this.maxScrollTop());
    this.state.viewOrigin = clamp(this.viewOrigin, 0, this.maxOrigin());
    this.syncHeaders();
    this.updateScrollbars();
    this.requestDraw("all");
  }

  // ------------------------------------------------------------------ 调度

  requestDraw(parts = "all") {
    if (parts === "all") {
      this._dirty.wave = true;
      this._dirty.ruler = true;
      this._dirty.overlay = true;
    } else {
      this._dirty[parts] = true;
      if (parts === "wave" || parts === "ruler") this._dirty.overlay = true;
    }
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = 0;
      this.render();
    });
  }

  // 兼容旧调用：draw() 等价于“全量重绘”
  draw() {
    this.requestDraw("all");
  }

  render() {
    if (this._dirty.wave) {
      this.drawWaveLayer();
      this._dirty.wave = false;
    }
    if (this._dirty.ruler) {
      this.drawRulerLayer();
      this._dirty.ruler = false;
    }
    if (this._dirty.overlay) {
      this.drawOverlayLayer();
      this._dirty.overlay = false;
    }
    // 轨道增减 / 滚动 / 缩放都会改变滑块比例，统一在帧末同步一次
    this.updateScrollbars();
  }

  // ------------------------------------------------------------------ 缩放/滚动

  zoomTo(nextPxPerSec, anchorTime, anchorX) {
    const px = clamp(Number(nextPxPerSec) || 60, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(px - this.state.pxPerSec) < 1e-9) return;
    const anchor = anchorTime !== undefined && anchorTime !== null
      ? Number(anchorTime)
      : this.xToTime(anchorX === undefined ? this.width / 2 : anchorX);
    const screenX = anchorX !== undefined && anchorX !== null
      ? anchorX
      : this.timeToX(anchor);
    this.state.pxPerSec = px;
    // 只有一个真值：左边缘时间。锚点在屏幕上的位置保持不变。
    const nextOrigin = anchor - screenX / px;
    const span = this.width / px;
    const end = Math.max(this.contentEnd(), this.state.viewDuration || 0);
    const maxOrigin = Math.max(0, end - span) + span * 0.5;
    this.state.viewOrigin = clamp(nextOrigin, 0, maxOrigin);
    this.requestDraw("all");
  }

  zoomBy(factor, anchorX) {
    this.zoomTo(this.pxPerSec * factor, null, anchorX);
  }

  scrollByPixels(dx, dy) {
    if (dy) this.setScrollTop(this.scrollY + dy);
    if (dx) this.setOrigin(this.viewOrigin + dx / this.pxPerSec);
  }

  handleWheel(event, x) {
    if (event.ctrlKey || event.metaKey) {
      this.zoomBy(event.deltaY < 0 ? 1.18 : 1 / 1.18, x);
      return;
    }
    const horizontalGesture = event.shiftKey
      || Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const unit = event.deltaMode === 1 ? 16 : 1;
    if (horizontalGesture) {
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      this.scrollByPixels(delta * unit, 0);
      return;
    }
    if (this.maxScrollTop() > 0) this.scrollByPixels(0, event.deltaY * unit);
    else this.scrollByPixels(event.deltaY * unit, 0);
  }

  // ------------------------------------------------------------------ 滚动条

  _bindScrollbars() {
    const bind = (thumb, bar, axis) => {
      if (!thumb || !bar) return;
      thumb.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        thumb.setPointerCapture(event.pointerId);
        const startPos = axis === "x" ? event.clientX : event.clientY;
        const startValue = axis === "x" ? this.scrollLeft : this.scrollY;
        const move = (moveEvent) => {
          const delta = (axis === "x" ? moveEvent.clientX : moveEvent.clientY) - startPos;
          const track = axis === "x" ? bar.clientWidth : bar.clientHeight;
          const thumbSize = axis === "x" ? thumb.offsetWidth : thumb.offsetHeight;
          const total = axis === "x" ? this.contentScrollWidth() : this.contentHeight();
          const ratio = total / Math.max(1, track - thumbSize);
          const value = startValue + delta * ratio;
          if (axis === "x") this.scrollLeft = value;
          else this.setScrollTop(value);
        };
        const up = () => {
          thumb.removeEventListener("pointermove", move);
          thumb.removeEventListener("pointerup", up);
          thumb.removeEventListener("pointercancel", up);
        };
        thumb.addEventListener("pointermove", move);
        thumb.addEventListener("pointerup", up);
        thumb.addEventListener("pointercancel", up);
      });
    };
    bind(this._hthumb, this._hbar, "x");
    bind(this._vthumb, this._vbar, "y");
  }

  // 时间线可滚动的总宽度（像素）＝当前视口能到达的最大左边缘 + 一屏
  contentScrollWidth() {
    return Math.max(this.maxOrigin() * this.pxPerSec + this.width, this.width + 1);
  }

  updateScrollbars() {
    // 滚动条只跟这几个数有关；播放时每帧都会走 render()，没变就直接跳过，
    // 免得 60fps 反复写同一个 transform。
    const sig = [
      this.width,
      this.height,
      Math.round(this.contentScrollWidth()),
      Math.round(this.contentHeight()),
      Math.round(this.scrollLeft),
      Math.round(this.scrollY),
      this._hbar ? this._hbar.classList.contains("hidden") : "-",
      this._vbar ? this._vbar.classList.contains("hidden") : "-",
    ].join("|");
    if (sig === this._scrollSig) return;
    this._scrollSig = sig;

    const hbar = this._hbar;
    const hthumb = this._hthumb;
    if (hbar && hthumb) {
      // 尺子只能用视口尺寸量：滚动条在 display:none 时 clientWidth 为 0，
      // 一旦按元素自身量，就会判成"该隐藏"，以后永远弹不出来。
      const track = Math.round(this.width - SCROLLBAR_INSET);
      const total = this.contentScrollWidth();
      const overflow = track > 0 && total > track + 1;
      hbar.classList.toggle("hidden", !overflow);
      if (overflow) {
        const thumbWidth = Math.max(SCROLLBAR_MIN_THUMB, Math.round(track * (track / total)));
        const maxScroll = Math.max(1, total - track);
        const left = (this.scrollLeft / maxScroll) * (track - thumbWidth);
        hthumb.style.width = `${thumbWidth}px`;
        hthumb.style.transform = `translateX(${clamp(left, 0, track - thumbWidth)}px)`;
      }
    }
    const vbar = this._vbar;
    const vthumb = this._vthumb;
    if (vbar && vthumb) {
      const track = Math.round(this.height - RULER_H - SCROLLBAR_INSET);
      const total = this.contentHeight();
      const overflow = track > 0 && total > this.height + 1;
      vbar.classList.toggle("hidden", !overflow);
      if (overflow) {
        const thumbHeight = Math.max(SCROLLBAR_MIN_THUMB, Math.round(track * (this.height / total)));
        const maxScroll = Math.max(1, total - this.height);
        const top = (this.scrollY / maxScroll) * (track - thumbHeight);
        vthumb.style.height = `${thumbHeight}px`;
        vthumb.style.transform = `translateY(${clamp(top, 0, track - thumbHeight)}px)`;
      }
    }
  }

  // ------------------------------------------------------------------ 行/轨几何

  lyricLanes() {
    const lyrics = this.state.lyrics || {};
    return Array.isArray(lyrics.lanes) ? lyrics.lanes : [];
  }

  lyricsHeight() {
    const lanes = this.lyricLanes();
    return Math.max(1, lanes.length) * LYRIC_LANE_H;
  }

  lyricLaneTopY(index) {
    return RULER_H - this.scrollY + index * LYRIC_LANE_H;
  }

  trackTopY(index) {
    return RULER_H + this.lyricsHeight() - this.scrollY + index * TRACK_H;
  }

  trackIndexAt(y) {
    const contentY = y + this.scrollY - RULER_H - this.lyricsHeight();
    if (contentY < 0) return null;
    const index = Math.floor(contentY / TRACK_H);
    return index >= 0 && index < (this.state.tracks || []).length ? index : null;
  }

  lyricLaneAt(y) {
    const lanes = this.lyricLanes();
    if (!lanes.length) return null;
    const contentY = y + this.scrollY - RULER_H;
    if (contentY < 0 || contentY >= this.lyricsHeight()) return null;
    return Math.min(lanes.length - 1, Math.floor(contentY / LYRIC_LANE_H));
  }

  // 音量包络的纵向坐标：0 在片段底部，上限（默认 2）在顶部
  envelopeY(trackIndex, gain) {
    const top = this.trackTopY(trackIndex) + 8;
    const height = TRACK_H - 16;
    const [, gainMax] = AUDIO_SPEC.envelope.gain_range;
    const value = clamp(Number(gain) || 0, 0, gainMax);
    return top + height - 5 - (value / gainMax) * (height - 10);
  }

  envelopeGain(trackIndex, y) {
    const top = this.trackTopY(trackIndex) + 8;
    const height = TRACK_H - 16;
    const [, gainMax] = AUDIO_SPEC.envelope.gain_range;
    return clamp(((top + height - 5 - y) / (height - 10)) * gainMax, 0, gainMax);
  }

  // ------------------------------------------------------------------ 波形层

  drawWaveLayer() {
    const ctx = this.ctxWave;
    const state = this.state;
    const width = this.width;
    const height = this.height;

    this.clearLayer(ctx);
    ctx.fillStyle = "#0e1113";
    ctx.fillRect(0, 0, width, height);

    const trackCount = Math.max(1, (state.tracks || []).length);
    const lyricsHeight = this.lyricsHeight();
    const contentTop = RULER_H + lyricsHeight - this.scrollY;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER_H, width, Math.max(0, height - RULER_H));
    ctx.clip();

    (state.tracks || []).forEach((track, index) => {
      const y = contentTop + index * TRACK_H;
      if (y > height || y + TRACK_H < RULER_H) return;
      ctx.fillStyle = index % 2 === 0 ? "#101417" : "#12161a";
      ctx.fillRect(0, y, width, TRACK_H);
      hline(ctx, 0, width, y + TRACK_H, "#1c2328");
    });

    // 节拍网格（按 BPM 与拍号计算小节，Cubase 风格）
    this.drawGrid(ctx, width, height);

    // 歌词轨
    this.drawLyricsLane(ctx);

    // 标记点：贯穿轨道的虚线（旗标画在时间尺层）
    if (Array.isArray(state.markers)) {
      state.markers.forEach((marker) => {
        const x = Math.round(this.timeToX(marker.time)) + 0.5;
        if (x < 0 || x > width) return;
        ctx.save();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.28)";
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, height);
        ctx.stroke();
        ctx.restore();
      });
    }

    // 片段
    const soloMode = (state.tracks || []).some((track) => track.solo);
    (state.tracks || []).forEach((track, index) => {
      const dim = track.muted || (soloMode && !track.solo);
      track.clips.forEach((clip) => {
        this.drawClip(ctx, clip, index, dim);
      });
    });

    // 空状态提示
    const hasClips = (state.tracks || []).some((track) => track.clips.length > 0);
    if (!hasClips) {
      ctx.fillStyle = "#4d5a63";
      ctx.font = `12px ${FONT_UI}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        "从左侧素材库拖入音频，或点击「上传」添加文件",
        width / 2,
        clamp(
          RULER_H + lyricsHeight + (trackCount * TRACK_H) / 2 - this.scrollY,
          RULER_H + 40,
          height - 20,
        ),
      );
      ctx.textAlign = "left";
    }
    ctx.restore();
  }

  drawGrid(ctx, width, height) {
    const state = this.state;
    if (!state.snapGrid) return;
    const bpm = clamp(Number(state.bpm) || 120, 20, 300);
    const beatsPerBar = Math.max(1, parseInt(String(state.timeSig || "4/4"), 10) || 4);
    const secondsPerBeat = 60 / bpm;
    const secondsPerBar = secondsPerBeat * beatsPerBar;
    const beatPx = secondsPerBeat * this.pxPerSec;
    const barPx = secondsPerBar * this.pxPerSec;
    const showBeats = beatPx >= 12;
    const gridBarStep = barPx >= 14 ? 1 : Math.ceil(14 / Math.max(barPx, 1e-6));

    const [startTime, endTime] = this.visibleRange();
    const firstBar = Math.max(0, Math.floor(startTime / secondsPerBar));
    const lastBar = Math.ceil(endTime / secondsPerBar);

    ctx.strokeStyle = "#232b30";
    ctx.beginPath();
    for (let bar = firstBar; bar <= lastBar; bar += gridBarStep) {
      const x = Math.round(this.timeToX(bar * secondsPerBar)) + 0.5;
      if (x < 0 || x > width) continue;
      ctx.moveTo(x, RULER_H);
      ctx.lineTo(x, height);
    }
    ctx.stroke();

    if (!showBeats) return;
    ctx.strokeStyle = "#191f23";
    ctx.beginPath();
    for (let bar = firstBar; bar <= lastBar; bar += gridBarStep) {
      const barStart = bar * secondsPerBar;
      for (let beat = 1; beat < beatsPerBar; beat += 1) {
        const x = Math.round(this.timeToX(barStart + beat * secondsPerBeat)) + 0.5;
        if (x < 0 || x > width) continue;
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, height);
      }
    }
    ctx.stroke();
  }

  // ------------------------------------------------------------------ 时间尺层

  drawRulerLayer() {
    const ctx = this.ctxRuler;
    const state = this.state;
    const width = this.width;
    const height = Math.min(RULER_H, this.height);
    if (height <= 0) return;

    this.clearLayer(ctx);
    ctx.fillStyle = "#111518";
    ctx.fillRect(0, 0, width, height);

    ctx.font = FONT_MONO;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    const [startTime, endTime] = this.visibleRange();
    const rulerUnit = state.rulerUnit || "bars";

    if (rulerUnit === "bars") {
      const bpm = clamp(Number(state.bpm) || 120, 20, 300);
      const beatsPerBar = Math.max(1, parseInt(String(state.timeSig || "4/4"), 10) || 4);
      const secondsPerBeat = 60 / bpm;
      const secondsPerBar = secondsPerBeat * beatsPerBar;
      const beatPx = secondsPerBeat * this.pxPerSec;
      const barPx = secondsPerBar * this.pxPerSec;
      const showBeats = beatPx >= 12;
      const showBeatLabels = showBeats && beatPx >= 46;
      const gridBarStep = barPx >= 14 ? 1 : Math.ceil(14 / Math.max(barPx, 1e-6));
      let labelBarStep = barPx >= 56 ? 1 : Math.ceil(56 / Math.max(barPx, 1e-6));
      labelBarStep = Math.ceil(labelBarStep / gridBarStep) * gridBarStep;

      const firstBar = Math.max(0, Math.floor(startTime / secondsPerBar));
      const lastBar = Math.ceil(endTime / secondsPerBar);
      for (let bar = firstBar; bar <= lastBar; bar += 1) {
        const x = Math.round(this.timeToX(bar * secondsPerBar)) + 0.5;
        if (x < -40 || x > width + 40) continue;
        const labeled = bar % labelBarStep === 0;
        ctx.strokeStyle = labeled ? "#4a565e" : "#2c353b";
        ctx.beginPath();
        ctx.moveTo(x, labeled ? 6 : 14);
        ctx.lineTo(x, height - 1);
        ctx.stroke();
        if (labeled) {
          ctx.fillStyle = "#7d8a94";
          ctx.fillText(String(bar + 1), x + 4, 8);
        }
        if (!showBeats) continue;
        for (let beat = 1; beat < beatsPerBar; beat += 1) {
          const beatX = Math.round(this.timeToX(bar * secondsPerBar + beat * secondsPerBeat)) + 0.5;
          if (beatX < -20 || beatX > width + 20) continue;
          ctx.strokeStyle = "#2c353b";
          ctx.beginPath();
          ctx.moveTo(beatX, 20);
          ctx.lineTo(beatX, height - 1);
          ctx.stroke();
          if (showBeatLabels) {
            ctx.fillStyle = "#55616a";
            ctx.font = "9px ui-monospace, Consolas, monospace";
            ctx.fillText(`${bar + 1}.${beat + 1}`, beatX + 3, 24);
            ctx.font = FONT_MONO;
          }
        }
      }
    } else {
      const sampleRate = Number(state.project && state.project.sample_rate) || 48000;
      const minPx = 78;
      let step;
      if (rulerUnit === "samples") {
        const steps = [
          1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000,
          20000, 50000, 100000, 200000, 500000, 1000000, 2000000, 5000000,
        ];
        const samples = steps.find((value) => (value / sampleRate) * this.pxPerSec >= minPx)
          || steps[steps.length - 1];
        step = samples / sampleRate;
      } else {
        const steps = [
          0.00001, 0.00002, 0.00005, 0.0001, 0.0002, 0.0005,
          0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5,
          1, 2, 5, 10, 15, 30, 60, 120, 300, 600,
        ];
        step = steps.find((value) => value * this.pxPerSec >= minPx) || 600;
      }
      const first = Math.floor(startTime / step) * step;
      for (let value = first; value <= endTime + step; value += step) {
        const x = Math.round(this.timeToX(value)) + 0.5;
        if (x < -80 || x > width + 80) continue;
        ctx.strokeStyle = "#4a565e";
        ctx.beginPath();
        ctx.moveTo(x, 6);
        ctx.lineTo(x, height - 1);
        ctx.stroke();
        ctx.fillStyle = "#7d8a94";
        const label = rulerUnit === "samples"
          ? String(Math.round(value * sampleRate))
          : this.formatRulerTime(value, step);
        ctx.fillText(label, x + 4, 8);
        for (let minor = 1; minor < 5; minor += 1) {
          const minorX = Math.round(this.timeToX(value + (step * minor) / 5)) + 0.5;
          if (minorX < 0 || minorX > width) continue;
          ctx.strokeStyle = "#2c353b";
          ctx.beginPath();
          ctx.moveTo(minorX, 18);
          ctx.lineTo(minorX, height - 1);
          ctx.stroke();
        }
      }
    }

    // 标记旗标
    if (Array.isArray(state.markers)) {
      ctx.font = "9px 'Inter', 'Microsoft YaHei', sans-serif";
      state.markers.forEach((marker) => {
        const x = Math.round(this.timeToX(marker.time)) + 0.5;
        if (x < -80 || x > width + 80) return;
        ctx.fillStyle = "#fbbf24";
        ctx.beginPath();
        ctx.moveTo(x, 1);
        ctx.lineTo(x + 10, 6);
        ctx.lineTo(x, 11);
        ctx.closePath();
        ctx.fill();
        const label = marker.name || "标记";
        const labelWidth = ctx.measureText(label).width;
        if (x + 14 + labelWidth < width) {
          ctx.fillStyle = "rgba(14, 17, 19, 0.88)";
          ctx.fillRect(x + 12, 1, labelWidth + 8, 11);
          ctx.fillStyle = "#fbbf24";
          ctx.fillText(label, x + 16, 7);
        }
      });
    }

    hline(ctx, 0, width, height - 0.5, "#262d32");
  }

  formatRulerTime(seconds, step) {
    const total = Math.max(0, seconds);
    const minutes = Math.floor(total / 60);
    const secs = total % 60;
    if (step < 0.001) return `${minutes}:${secs.toFixed(4).padStart(7, "0")}`;
    if (step < 0.1) return `${minutes}:${secs.toFixed(3).padStart(6, "0")}`;
    if (step < 1) return `${minutes}:${secs.toFixed(2).padStart(5, "0")}`;
    return `${minutes}:${String(Math.floor(secs)).padStart(2, "0")}`;
  }

  // ------------------------------------------------------------------ 覆盖层

  drawOverlayLayer() {
    const ctx = this.ctxOverlay;
    const state = this.state;
    const width = this.width;
    const height = this.height;
    this.clearLayer(ctx);
    ctx.save();
    ctx.beginPath();
    // 预留右下角滚动条槽位，避免播放头/框选透过半透明滚动条留下蓝色痕迹
    ctx.rect(0, 0, Math.max(0, width - 12), Math.max(0, height - 12));
    ctx.clip();

    // 鼠标纵向参考线
    if (this.hoverX !== null && !state.marquee) {
      ctx.strokeStyle = "rgba(125, 138, 148, 0.18)";
      ctx.beginPath();
      ctx.moveTo(Math.round(this.hoverX) + 0.5, RULER_H);
      ctx.lineTo(Math.round(this.hoverX) + 0.5, height);
      ctx.stroke();
    }

    // 拖放预览：高亮目标轨道并画出落点幽灵片段
    if (state.dropPreview) {
      const { trackIndex, start, duration } = state.dropPreview;
      if (trackIndex >= 0 && trackIndex < (state.tracks || []).length) {
        const top = this.trackTopY(trackIndex);
        if (top < height && top + TRACK_H > RULER_H) {
          ctx.fillStyle = "rgba(34, 211, 238, 0.07)";
          ctx.fillRect(0, top, width, TRACK_H);
          const x = this.timeToX(start);
          const w = Math.max(4, duration * this.pxPerSec);
          ctx.fillStyle = "rgba(34, 211, 238, 0.1)";
          ctx.fillRect(x, top + 8, w, TRACK_H - 16);
          ctx.strokeStyle = "rgba(34, 211, 238, 0.8)";
          ctx.setLineDash([5, 4]);
          ctx.strokeRect(x + 0.5, top + 8.5, w, TRACK_H - 16);
          ctx.setLineDash([]);
          ctx.fillStyle = "#22d3ee";
          ctx.font = `600 14px ${FONT_UI}`;
          ctx.textBaseline = "middle";
          ctx.fillText("+", x + 6, top + TRACK_H / 2);
        }
      }
    }

    // 框选
    if (state.marquee) {
      const { x0, y0, x1, y1 } = state.marquee;
      const left = Math.min(x0, x1);
      const top = Math.min(y0, y1);
      const boxWidth = Math.abs(x1 - x0);
      const boxHeight = Math.abs(y1 - y0);
      ctx.fillStyle = "rgba(34, 211, 238, 0.08)";
      ctx.fillRect(left, top, boxWidth, boxHeight);
      ctx.strokeStyle = "rgba(34, 211, 238, 0.75)";
      ctx.strokeRect(left + 0.5, top + 0.5, boxWidth, boxHeight);
    }

    // 采样点拖拽指示
    if (state.sampleDragHint) {
      const hint = state.sampleDragHint;
      ctx.strokeStyle = "rgba(34, 211, 238, 0.85)";
      ctx.beginPath();
      ctx.arc(hint.x, hint.y, 4.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 播放头
    const playheadX = this.timeToX(state.playhead);
    if (playheadX >= -1 && playheadX <= width + 1) {
      ctx.strokeStyle = "rgba(34, 211, 238, 0.9)";
      ctx.beginPath();
      ctx.moveTo(playheadX + 0.5, 0);
      ctx.lineTo(playheadX + 0.5, height);
      ctx.stroke();
      ctx.fillStyle = "#22d3ee";
      ctx.beginPath();
      ctx.moveTo(playheadX - 5, 0);
      ctx.lineTo(playheadX + 5, 0);
      ctx.lineTo(playheadX, 8);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ 歌词轨

  lyricsTime(lane, line) {
    const global = Number((this.state.lyrics && this.state.lyrics.offset_ms) || 0) / 1000;
    const local = Number((lane && lane.offset_ms) || 0) / 1000;
    return Math.max(0, Number(line.time) + global + local);
  }

  // 歌词块几何：长度取"显式时长 → 格式自带结束时间 → 下一句开始 → 兜底 4 秒"。
  // 与 app.js 的 lyricLineEnd/lyricLineDuration 保持同一套优先级，两边不能各算一套。
  lyricChip(lane, lines, index, ctx) {
    const line = lines[index];
    const time = this.lyricsTime(lane, line);
    const x = this.timeToX(time);
    const duration = this.lyricDuration(lane, lines, index);
    const nextTime = time + duration;
    const span = Math.max(24, this.timeToX(nextTime) - x);
    // 不再按文字宽度截短，块的长度就是这句歌词的实际时长
    return { x: x + 1, width: Math.max(40, span - 2), time, nextTime, duration };
  }

  lyricDuration(lane, lines, index) {
    const line = lines[index];
    if (!line) return 4;
    const start = Number(line.time);
    if (!Number.isFinite(start)) return 4;
    const explicit = Number(line.duration);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const endValue = Number(line.end);
    if (Number.isFinite(endValue) && endValue > start) return endValue - start;
    for (let next = index + 1; next < lines.length; next += 1) {
      const value = Number(lines[next].time);
      if (Number.isFinite(value) && value > start) return value - start;
    }
    return 4;
  }

  drawLyricsLane(ctx) {
    const width = this.width;
    const height = this.height;
    const lanes = this.lyricLanes();
    const laneCount = Math.max(1, lanes.length);

    for (let index = 0; index < laneCount; index += 1) {
      const top = this.lyricLaneTopY(index);
      if (top > height || top + LYRIC_LANE_H < RULER_H) continue;
      ctx.fillStyle = index % 2 === 0 ? "#101417" : "#12161a";
      ctx.fillRect(0, top, width, LYRIC_LANE_H);
      if (index === (this.state.activeLyricLane || 0)) {
        ctx.fillStyle = "rgba(251, 191, 36, 0.06)";
        ctx.fillRect(0, top, width, LYRIC_LANE_H);
        ctx.fillStyle = "rgba(251, 191, 36, 0.85)";
        ctx.fillRect(0, top, 3, LYRIC_LANE_H);
      }
      hline(ctx, 0, width, top + LYRIC_LANE_H, "#1c2328");
    }

    if (!lanes.length) {
      const top = this.lyricLaneTopY(0);
      if (top + LYRIC_LANE_H > RULER_H) {
        ctx.font = "10.5px 'Inter', 'Microsoft YaHei', sans-serif";
        ctx.textBaseline = "middle";
        ctx.textAlign = "left";
        ctx.fillStyle = "#4d5a63";
        ctx.fillText(
          "双击此处导入或添加歌词（支持 LRC / SRT / KRC / QRC / TXT）",
          10,
          top + LYRIC_LANE_H / 2,
        );
      }
      return;
    }

    const palette = {
      original: { fill: "rgba(251, 191, 36, 0.10)", active: "rgba(251, 191, 36, 0.28)", stroke: "rgba(251, 191, 36, 0.32)", activeStroke: "rgba(251, 191, 36, 0.9)", text: "#cdbd85", activeText: "#fde68a" },
      translation: { fill: "rgba(34, 211, 238, 0.09)", active: "rgba(34, 211, 238, 0.26)", stroke: "rgba(34, 211, 238, 0.3)", activeStroke: "rgba(34, 211, 238, 0.9)", text: "#8fd8e4", activeText: "#d9f7fc" },
      transliteration: { fill: "rgba(167, 139, 250, 0.10)", active: "rgba(167, 139, 250, 0.28)", stroke: "rgba(167, 139, 250, 0.32)", activeStroke: "rgba(167, 139, 250, 0.9)", text: "#b8a6f5", activeText: "#e6ddff" },
      custom: { fill: "rgba(96, 165, 250, 0.10)", active: "rgba(96, 165, 250, 0.26)", stroke: "rgba(96, 165, 250, 0.3)", activeStroke: "rgba(96, 165, 250, 0.9)", text: "#9dc0f5", activeText: "#dbeafe" },
    };

    ctx.font = `12px ${FONT_UI}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    lanes.forEach((lane, laneIndex) => {
      const top = this.lyricLaneTopY(laneIndex);
      if (top > height || top + LYRIC_LANE_H < RULER_H) return;
      const lines = Array.isArray(lane.lines) ? lane.lines : [];
      const colors = palette[lane.kind] || palette.custom;
      lines.forEach((line, index) => {
        if (line.time === null || line.time === undefined) return;
        const chip = this.lyricChip(lane, lines, index, ctx);
        if (chip.x < -640 || chip.x > width + 320) return;
        const selected = this.state.selectedLyrics
          && this.state.selectedLyrics.has(`${laneIndex}:${index}`);
        const boxTop = top + 6;
        const boxHeight = LYRIC_LANE_H - 12;
        roundRect(ctx, chip.x, boxTop, chip.width, boxHeight, 5);
        ctx.fillStyle = selected ? colors.active : colors.fill;
        ctx.fill();
        ctx.strokeStyle = selected ? colors.activeStroke : colors.stroke;
        ctx.lineWidth = selected ? 1.6 : 1;
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.fillStyle = selected ? colors.activeStroke : colors.stroke;
        ctx.fillRect(chip.x + 1, boxTop + 1, 3, boxHeight - 2);
        ctx.save();
        roundRect(ctx, chip.x + 5, boxTop, Math.max(0, chip.width - 7), boxHeight, 5);
        ctx.clip();
        ctx.fillStyle = selected ? colors.activeText : colors.text;
        ctx.fillText(line.text, chip.x + 9, top + LYRIC_LANE_H / 2);
        ctx.restore();
        // 右边缘的时长抓手：只在块够宽时画，太窄会糊成一片
        if (chip.width >= 44) {
          ctx.fillStyle = selected ? colors.activeStroke : colors.stroke;
          ctx.globalAlpha = selected ? 0.9 : 0.55;
          ctx.fillRect(chip.x + chip.width - 4, boxTop + 5, 1.5, boxHeight - 10);
          ctx.fillRect(chip.x + chip.width - 2, boxTop + 5, 1.5, boxHeight - 10);
          ctx.globalAlpha = 1;
        }
      });
    });
  }

  // ------------------------------------------------------------------ 片段

  // 按宽度裁剪文字并加省略号，避免 fillText 的 maxWidth 把字压扁
  fitText(ctx, text, maxWidth) {
    const value = String(text || "");
    if (!value || maxWidth <= 0) return "";
    if (ctx.measureText(value).width <= maxWidth) return value;
    const ellipsis = "…";
    let result = value;
    while (result.length > 1 && ctx.measureText(result + ellipsis).width > maxWidth) {
      result = result.slice(0, -1);
    }
    return result + ellipsis;
  }

  drawClip(ctx, clip, trackIndex, dim) {
    const state = this.state;
    const length = clip.src_out - clip.src_in;
    const x0 = this.timeToX(clip.start);
    const x1 = this.timeToX(clip.start + length);
    if (x1 < -8 || x0 > this.width + 8) return;
    const trackTop = this.trackTopY(trackIndex);
    if (trackTop > this.height || trackTop + TRACK_H < RULER_H) return;

    ctx.save();
    if (dim) ctx.globalAlpha = 0.32;

    const top = trackTop + 8;
    const height = TRACK_H - 16;
    const selected = state.selectedIds.has(clip.id);
    const color = TRACK_COLORS[trackIndex % TRACK_COLORS.length];

    roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
    ctx.fillStyle = selected ? "#172b31" : "#1a2226";
    ctx.fill();
    ctx.strokeStyle = selected ? "#22d3ee" : "#2b353b";
    ctx.lineWidth = 1;
    ctx.stroke();

    const asset = state.assetMap.get(clip.asset_id);
    if (state.spectralView) {
      this.drawClipSpectrum(ctx, clip, asset, x0, x1, top, height, selected);
    } else {
      this.drawClipWave(ctx, clip, asset, x0, x1, top, height, selected);
    }

    // 淡入淡出
    const fadeIn = Math.min(clip.fade_in || 0, length);
    const fadeOut = Math.min(clip.fade_out || 0, length);
    if (fadeIn > 0.01 || fadeOut > 0.01) {
      ctx.save();
      roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
      ctx.clip();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
      if (fadeIn > 0.01) {
        ctx.beginPath();
        ctx.moveTo(x0, top + height);
        ctx.lineTo(x0 + fadeIn * this.pxPerSec, top);
        ctx.stroke();
      }
      if (fadeOut > 0.01) {
        ctx.beginPath();
        ctx.moveTo(x1 - fadeOut * this.pxPerSec, top);
        ctx.lineTo(x1, top + height);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 频谱修复选区
    const spectralSelection = state.spectralSelection;
    if (state.spectralView && spectralSelection && spectralSelection.clipId === clip.id) {
      const nyquist = (asset && asset.sample_rate ? asset.sample_rate : 48000) / 2;
      const selStart = Math.min(spectralSelection.start, spectralSelection.end);
      const selEnd = Math.max(spectralSelection.start, spectralSelection.end);
      const sx0 = this.timeToX(clip.start + selStart);
      const sx1 = this.timeToX(clip.start + selEnd);
      const yTop = frequencyToY(Math.max(spectralSelection.low, spectralSelection.high), top, height, nyquist);
      const yBottom = frequencyToY(Math.min(spectralSelection.low, spectralSelection.high), top, height, nyquist);
      ctx.fillStyle = "rgba(251, 191, 36, 0.16)";
      ctx.fillRect(sx0, yTop, sx1 - sx0, yBottom - yTop);
      ctx.strokeStyle = "rgba(251, 191, 36, 0.85)";
      ctx.strokeRect(sx0 + 0.5, yTop + 0.5, sx1 - sx0, yBottom - yTop);
    }

    // 片段标题
    if (x1 - x0 > 46) {
      ctx.save();
      roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
      ctx.clip();
      ctx.fillStyle = selected ? "#d9f7fc" : "#b7c4cc";
      ctx.font = "10.5px 'Inter', 'Microsoft YaHei', sans-serif";
      ctx.textBaseline = "top";
      const labelWidth = Math.max(0, x1 - x0 - 14);
      if (labelWidth >= 8) {
        const label = this.fitText(ctx, clip.name, labelWidth);
        if (label) ctx.fillText(label, Math.max(6, x0 + 7), top + 5);
      }
      ctx.restore();
    }

    // 选中态：包络、裁剪把手、淡入淡出把手
    if (selected) {
      if (Array.isArray(clip.envelope) && clip.envelope.length) {
        const points = clip.envelope
          .filter((point) => point.t <= length + 1e-6)
          .sort((a, b) => a.t - b.t);
        if (points.length) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x0, top, Math.max(1, x1 - x0), height);
          ctx.clip();
          ctx.strokeStyle = "rgba(244, 114, 182, 0.9)";
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          points.forEach((point, index) => {
            const px = x0 + point.t * this.pxPerSec;
            const py = this.envelopeY(trackIndex, point.gain);
            if (index === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.stroke();
          ctx.fillStyle = "#f472b6";
          points.forEach((point) => {
            const px = x0 + point.t * this.pxPerSec;
            const py = this.envelopeY(trackIndex, point.gain);
            ctx.beginPath();
            ctx.arc(px, py, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = "#0e1113";
            ctx.lineWidth = 1;
            ctx.stroke();
          });
          ctx.restore();
          ctx.lineWidth = 1;
        }
      }

      ctx.fillStyle = "#22d3ee";
      ctx.fillRect(x0, top + 4, 3, height - 8);
      ctx.fillRect(x1 - 3, top + 4, 3, height - 8);

      const handleY = top + 6;
      const handles = [
        clamp(x0 + fadeIn * this.pxPerSec, x0 + 4, x1 - 4),
        clamp(x1 - fadeOut * this.pxPerSec, x0 + 4, x1 - 4),
      ];
      handles.forEach((hx) => {
        ctx.beginPath();
        ctx.arc(hx, handleY, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = "#fbbf24";
        ctx.fill();
        ctx.strokeStyle = "#0e1113";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      });
      ctx.lineWidth = 1;
    }

    // 片段左上角的轨道色块
    const baseAlpha = ctx.globalAlpha;
    ctx.fillStyle = color;
    ctx.globalAlpha = baseAlpha * 0.75;
    ctx.fillRect(x0, top, Math.min(18, Math.max(2, x1 - x0)), 2);
    ctx.globalAlpha = baseAlpha;
    ctx.restore();
  }

  // ------------------------------------------------------------------ 波形

  drawClipWave(ctx, clip, asset, x0, x1, top, height, selected) {
    if (!asset) return;
    const store = this.waves;
    const meta = store.meta(asset.id);
    const centerY = top + height / 2;
    const half = height / 2 - 3;

    ctx.save();
    roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
    ctx.clip();

    if (!meta) {
      this.drawWavePlaceholder(ctx, x0, x1, centerY);
      ctx.restore();
      return;
    }

    const leftX = Math.max(0, Math.floor(x0));
    const rightX = Math.min(this.width, Math.ceil(x1));
    if (rightX <= leftX) {
      ctx.restore();
      return;
    }

    const rate = meta.rate;
    const gain = meta.gain > 0 ? meta.gain : 1;
    const length = clip.src_out - clip.src_in;
    const srcAt = (x) => clamp(
      clip.src_in + (this.xToTime(x) - clip.start),
      clip.src_in,
      clip.src_in + length,
    );
    const samplesPerPixel = rate / this.pxPerSec;
    const levelIndex = store.pickLevel(meta, samplesPerPixel);
    const color = selected ? "rgba(34, 211, 238, 0.82)" : "rgba(126, 160, 172, 0.6)";
    const peakColor = selected ? "rgba(34, 211, 238, 0.95)" : "rgba(160, 196, 208, 0.75)";

    // 零线
    ctx.strokeStyle = selected ? "rgba(34, 211, 238, 0.18)" : "rgba(126, 160, 172, 0.16)";
    ctx.beginPath();
    ctx.moveTo(leftX, Math.round(centerY) + 0.5);
    ctx.lineTo(rightX, Math.round(centerY) + 0.5);
    ctx.stroke();

    if (levelIndex < 0) {
      // 采样级：原始 PCM 窗口
      const tA = srcAt(leftX);
      const tB = srcAt(rightX);
      const firstSample = Math.floor(tA * rate);
      const lastSample = Math.max(firstSample + 1, Math.ceil(tB * rate));
      const pad = Math.round(rate * 0.12);
      store.ensureSamples(asset.id, firstSample - pad, lastSample + pad);
      const slice = store.sampleSlice(asset.id, firstSample, lastSample);
      if (!slice) {
        this.drawWavePlaceholder(ctx, x0, x1, centerY);
        ctx.restore();
        return;
      }
      this.drawSampleDetail(ctx, {
        clip, slice, rate, gain, leftX, rightX, centerY, half,
        color, peakColor, srcAt,
      });
      ctx.restore();
      return;
    }

    // 金字塔级：按像素聚合 min/max
    let activeLevel = levelIndex;
    const tA = srcAt(leftX);
    const tB = srcAt(rightX);
    let level = meta.levels[activeLevel];
    let fromBucket = Math.floor((tA * rate) / level.bucket);
    let toBucket = Math.max(fromBucket + 1, Math.ceil((tB * rate) / level.bucket));
    const pad = Math.max(64, Math.round((toBucket - fromBucket) * 0.5));
    store.ensureLevel(asset.id, activeLevel, fromBucket - pad, toBucket + pad);
    let slice = store.levelSlice(asset.id, activeLevel, fromBucket, toBucket);

    // 目标级别还没到位时，先用更粗的已缓存级别顶上（仍是同一段素材的真实数据）
    if (!slice) {
      for (let index = activeLevel + 1; index < meta.levels.length; index += 1) {
        const coarse = meta.levels[index];
        const coarseFrom = Math.floor((tA * rate) / coarse.bucket);
        const coarseTo = Math.max(coarseFrom + 1, Math.ceil((tB * rate) / coarse.bucket));
        if (coarseTo - coarseFrom > 400000) break;
        store.ensureLevel(asset.id, index, coarseFrom - 32, coarseTo + 32);
        const coarseSlice = store.levelSlice(asset.id, index, coarseFrom, coarseTo);
        if (coarseSlice) {
          activeLevel = index;
          level = coarse;
          fromBucket = coarseFrom;
          toBucket = coarseTo;
          slice = coarseSlice;
          break;
        }
      }
    }

    if (!slice) {
      this.drawWavePlaceholder(ctx, x0, x1, centerY);
      ctx.restore();
      return;
    }

    const bucket = slice.bucket;
    const scale = half / (32768 * gain);
    const count = rightX - leftX;
    const xs = new Float32Array(count);
    const tops = new Float32Array(count);
    const bots = new Float32Array(count);
    let used = 0;
    for (let x = leftX; x < rightX; x += 1) {
      const a = (srcAt(x) * rate) / bucket - slice.from;
      const b = (srcAt(x + 1) * rate) / bucket - slice.from;
      let index0 = Math.floor(a);
      let index1 = Math.ceil(b);
      if (index1 <= index0) index1 = index0 + 1;
      index0 = clamp(index0, 0, slice.count - 1);
      index1 = clamp(index1, index0 + 1, slice.count);
      let lo = 32767;
      let hi = -32768;
      for (let index = index0; index < index1; index += 1) {
        const min = slice.mins[index];
        const max = slice.maxs[index];
        if (min < lo) lo = min;
        if (max > hi) hi = max;
      }
      if (hi < lo) continue;
      xs[used] = x;
      tops[used] = centerY - hi * scale;
      bots[used] = centerY - lo * scale;
      used += 1;
    }
    if (used) this.fillColumns(ctx, xs, tops, bots, used, color);
    ctx.restore();
  }

  // 采样级：折线 + 采样点（放大到采样明显分开时）
  drawSampleDetail(ctx, options) {
    const { clip, slice, rate, gain, leftX, rightX, centerY, half, color, peakColor, srcAt } = options;
    const store = this.waves;
    const assetId = clip.asset_id;
    const overrides = this.state.sampleOverrides;
    const pxPerSample = this.pxPerSec / rate;
    const valueOf = (index) => {
      const override = overrides && overrides.get(`${assetId}:${index}`);
      if (override !== undefined) return clamp(override, -1, 1);
      return clamp(store.sampleValue(slice, index) / 32768 / gain, -1, 1);
    };

    // 每像素样本数还大于 1 时，按像素列取 min/max，轮廓最准确
    if (pxPerSample < 2) {
      const count = rightX - leftX;
      const xs = new Float32Array(count);
      const tops = new Float32Array(count);
      const bots = new Float32Array(count);
      let used = 0;
      for (let x = leftX; x < rightX; x += 1) {
        const a = srcAt(x) * rate;
        const b = srcAt(x + 1) * rate;
        let index0 = Math.floor(a);
        let index1 = Math.ceil(b);
        if (index1 <= index0) index1 = index0 + 1;
        let lo = 1;
        let hi = -1;
        for (let index = index0; index < index1; index += 1) {
          const value = valueOf(index);
          if (value < lo) lo = value;
          if (value > hi) hi = value;
        }
        if (hi < lo) continue;
        xs[used] = x;
        tops[used] = centerY - hi * half;
        bots[used] = centerY - lo * half;
        used += 1;
      }
      if (used) this.fillColumns(ctx, xs, tops, bots, used, color);
      return;
    }

    // 采样点足够分开：折线 + 竖线 + 圆点
    const first = Math.max(slice.from, Math.floor(srcAt(leftX) * rate) - 1);
    const last = Math.min(slice.from + slice.count, Math.ceil(srcAt(rightX) * rate) + 1);
    if (last <= first) return;

    ctx.strokeStyle = peakColor;
    ctx.lineWidth = Math.max(1, Math.min(2, pxPerSample * 0.18));
    ctx.beginPath();
    let started = false;
    for (let index = first; index <= last; index += 1) {
      const x = this.timeToX(clip.start + index / rate - clip.src_in);
      const y = centerY - valueOf(index) * half;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    if (pxPerSample >= 5) {
      ctx.strokeStyle = "rgba(126, 160, 172, 0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let index = first; index <= last; index += 1) {
        const x = this.timeToX(clip.start + index / rate - clip.src_in);
        const y = centerY - valueOf(index) * half;
        ctx.moveTo(x, centerY);
        ctx.lineTo(x, y);
      }
      ctx.stroke();

      ctx.fillStyle = peakColor;
      const radius = clamp(pxPerSample * 0.18, 1.6, 3.4);
      for (let index = first; index <= last; index += 1) {
        const x = this.timeToX(clip.start + index / rate - clip.src_in);
        const y = centerY - valueOf(index) * half;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.lineWidth = 1;
  }

  // 一次 fill 画出所有像素列，避免上千次 fillRect
  fillColumns(ctx, xs, tops, bots, count, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(xs[0], tops[0]);
    for (let index = 1; index < count; index += 1) ctx.lineTo(xs[index], tops[index]);
    for (let index = count - 1; index >= 0; index -= 1) ctx.lineTo(xs[index], bots[index]);
    ctx.closePath();
    ctx.fill();
  }

  drawWavePlaceholder(ctx, x0, x1, centerY) {
    const left = Math.max(0, x0);
    const right = Math.min(this.width, x1);
    if (right <= left) return;
    ctx.strokeStyle = "rgba(126, 160, 172, 0.22)";
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(left, Math.round(centerY) + 0.5);
    ctx.lineTo(right, Math.round(centerY) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ------------------------------------------------------------------ 频谱

  drawClipSpectrum(ctx, clip, asset, x0, x1, top, height, selected) {
    const entry = this.spectrumEntry(asset);
    const duration = Number(asset && asset.duration) || 0;
    if (!entry || !entry.loaded || duration <= 0) {
      this.drawClipWave(ctx, clip, asset, x0, x1, top, height, selected);
      return;
    }
    const img = entry.img;
    const sx = clamp((clip.src_in / duration) * img.width, 0, Math.max(0, img.width - 1));
    const sw = Math.max(1, ((clip.src_out - clip.src_in) / duration) * img.width);
    ctx.save();
    roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(
      img,
      sx, 0, Math.min(sw, img.width - sx), img.height,
      x0, top, x1 - x0, height,
    );
    ctx.restore();
  }

  spectrumEntry(asset) {
    if (!asset) return null;
    const duration = Number(asset.duration) || 0;
    const desired = Math.max(1024, Math.min(8192, Math.ceil(duration * 60)));
    const width = Math.max(256, Math.round(desired / 256) * 256);
    const key = `${asset.id}:${width}`;
    let entry = this._spectra.get(key);
    if (!entry) {
      const img = new Image();
      entry = { img, loaded: false, failed: false };
      img.onload = () => {
        entry.loaded = true;
        this.requestDraw("wave");
      };
      img.onerror = () => {
        entry.failed = true;
      };
      img.src = `/api/assets/${asset.id}/spectrum?width=${width}&height=240`;
      this._spectra.set(key, entry);
    }
    return entry;
  }

  // ------------------------------------------------------------------ 命中测试

  // 采样级命中：返回离鼠标最近的采样点；只有在放大到采样可分辨时才启用
  sampleHit(clip, trackIndex, x, y) {
    const asset = this.state.assetMap.get(clip.asset_id);
    if (!asset) return null;
    const meta = this.waves.meta(asset.id);
    if (!meta) return null;
    const pxPerSample = this.pxPerSec / meta.rate;
    if (pxPerSample < 1.5) return null;
    const srcTime = clip.src_in + (this.xToTime(x) - clip.start);
    if (srcTime < clip.src_in - 1e-9 || srcTime > clip.src_out + 1e-9) return null;
    const index = Math.round(srcTime * meta.rate);
    const slice = this.waves.sampleSlice(asset.id, index - 2, index + 3);
    if (!slice) return null;
    const gain = meta.gain > 0 ? meta.gain : 1;
    const overrides = this.state.sampleOverrides;
    const override = overrides && overrides.get(`${asset.id}:${index}`);
    const value = override !== undefined
      ? clamp(override, -1, 1)
      : clamp(this.waves.sampleValue(slice, index) / 32768 / gain, -1, 1);
    const top = this.trackTopY(trackIndex) + 8;
    const height = TRACK_H - 16;
    const px = this.timeToX(clip.start + index / meta.rate - clip.src_in);
    const py = top + height / 2 - value * (height / 2 - 3);
    const radius = Math.max(6, pxPerSample * 0.45);
    if (Math.abs(x - px) <= radius && Math.abs(y - py) <= Math.max(7, radius * 0.8)) {
      return {
        type: "sample",
        clip,
        trackIndex,
        asset,
        index,
        srcTime: index / meta.rate,
        value,
        px,
        py,
      };
    }
    return null;
  }

  hitTest(x, y) {
    const state = this.state;
    if (y < RULER_H) {
      const time = this.xToTime(x);
      let nearest = null;
      let best = 6;
      for (const marker of state.markers || []) {
        const distance = Math.abs(this.timeToX(marker.time) - x);
        if (distance <= best) {
          nearest = marker;
          best = distance;
        }
      }
      if (nearest) return { type: "marker", marker: nearest, time };
      return { type: "ruler", time };
    }

    const laneY = y + this.scrollY - RULER_H;
    if (laneY >= 0 && laneY < this.lyricsHeight()) {
      const lanes = this.lyricLanes();
      const laneIndex = this.lyricLaneAt(y);
      const time = this.xToTime(x);
      if (laneIndex === null || !lanes[laneIndex]) {
        return { type: "lyricLane", lane: Math.max(0, laneIndex || 0), time };
      }
      const lane = lanes[laneIndex];
      const lines = Array.isArray(lane.lines) ? lane.lines : [];
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line.time === null || line.time === undefined) continue;
        const chip = this.lyricChip(lane, lines, index, this.ctx);
        if (x >= chip.x - 1 && x <= chip.x + chip.width + 1) {
          // 右边缘 6px 拖动改时长；块本身拖动整体平移
          const nearEnd = x >= chip.x + chip.width - 6;
          return {
            type: "lyric",
            lane: laneIndex,
            index,
            line,
            time,
            chip,
            edge: nearEnd ? "end" : "",
          };
        }
      }
      return { type: "lyricLane", lane: laneIndex, time };
    }

    const trackIndex = this.trackIndexAt(y);
    if (trackIndex === null) return null;
    const track = state.tracks[trackIndex];
    const top = this.trackTopY(trackIndex) + 8;

    for (let index = track.clips.length - 1; index >= 0; index -= 1) {
      const clip = track.clips[index];
      const length = clip.src_out - clip.src_in;
      const x0 = this.timeToX(clip.start);
      const x1 = this.timeToX(clip.start + length);
      if (x >= x0 - 4 && x <= x1 + 4) {
        // 采样级视图：优先命中波形曲线上的单个采样点，便于上下拖动改值
        const sample = this.sampleHit(clip, trackIndex, x, y);
        if (sample) return sample;
        if (state.selectedIds.has(clip.id)) {
          const fadeIn = Math.min(clip.fade_in || 0, length);
          const fadeOut = Math.min(clip.fade_out || 0, length);
          const hIn = clamp(x0 + fadeIn * this.pxPerSec, x0 + 4, x1 - 4);
          const hOut = clamp(x1 - fadeOut * this.pxPerSec, x0 + 4, x1 - 4);
          const nearHandle = Math.abs(y - (top + 6)) <= 8;
          if (nearHandle && Math.abs(x - hIn) <= 6) {
            return { type: "clip", clip, track, trackIndex, fade: "in", time: this.xToTime(x) };
          }
          if (nearHandle && Math.abs(x - hOut) <= 6) {
            return { type: "clip", clip, track, trackIndex, fade: "out", time: this.xToTime(x) };
          }
          if (Array.isArray(clip.envelope) && clip.envelope.length) {
            for (let envIndex = clip.envelope.length - 1; envIndex >= 0; envIndex -= 1) {
              const point = clip.envelope[envIndex];
              if (point.t > length + 1e-6) continue;
              const px = x0 + point.t * this.pxPerSec;
              const py = this.envelopeY(trackIndex, point.gain);
              if (Math.abs(x - px) <= 6 && Math.abs(y - py) <= 6) {
                return {
                  type: "clip", clip, track, trackIndex,
                  envelope: envIndex, time: this.xToTime(x),
                };
              }
            }
          }
        }
        let edge = null;
        if (Math.abs(x - x0) <= 6) edge = "left";
        else if (Math.abs(x - x1) <= 6) edge = "right";
        return { type: "clip", clip, track, trackIndex, edge, time: this.xToTime(x) };
      }
    }
    return { type: "track", track, trackIndex, time: this.xToTime(x) };
  }
}