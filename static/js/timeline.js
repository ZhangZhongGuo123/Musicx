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
import { accentColor, accentRgba } from "./theme.js";
import { WaveStore } from "./waveform.js";

export const RULER_H = 28;
export const TRACK_H = 72;
// 歌词轨与音频轨使用相同高度，视觉上属于同一层级
export const LYRIC_LANE_H = TRACK_H;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 2000000;
// 保留导出：新实现不再依赖 DOM 宽度上限
export const MAX_TIMELINE_WIDTH = 32000000;

// 频谱缓存的尺寸约定，必须与后端 musicx/features/spectra.py 的 spectrum_size 一致：
//   宽度按素材时长取 60 像素/秒，夹在 1024–8192，再对齐到 256 的倍数；高度固定 512。
// 后端上传后会按同一尺寸预热，切到频谱视图时通常直接命中缓存。
export const SPECTRUM_HEIGHT = 512;
export function spectrumPreviewSize(duration) {
  const seconds = Math.max(0, Number(duration) || 0);
  const desired = Math.min(8192, Math.max(1024, Math.ceil(seconds * 60)));
  const width = Math.max(256, Math.min(8192, Math.round(desired / 256) * 256));
  return { width, height: SPECTRUM_HEIGHT };
}

// 自绘滚动条与视口边缘的内缩，和 .tl-hbar{right:12px} / .tl-vbar{top:ruler-h;bottom:12px} 对应
const SCROLLBAR_INSET = 12;
const EMPTY_SET = new Set();
const SCROLLBAR_MIN_THUMB = 28;

const TRACK_COLORS = ["#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24", "#34d399", "#fb7185"];
const FONT_UI = "'Inter', 'Microsoft YaHei', sans-serif";
const FONT_MONO = "10px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
const tr = (text) => (window.MusicxI18n ? window.MusicxI18n.t(text) : text);

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// 左右定位器（Cubase 的 Locator）：始终存在，缺省都叠在 00:00
export function locatorTimesOf(state) {
  const left = Number(state && state.loopStart);
  const right = Number(state && state.loopEnd);
  return {
    left: Number.isFinite(left) && left > 0 ? left : 0,
    right: Number.isFinite(right) && right > 0 ? right : 0,
  };
}

// 循环区间：左右定位器之间至少 0.05 秒才算有区间（两者重合或太近时等同于未设置）
function loopRangeOf(state) {
  const { left, right } = locatorTimesOf(state);
  if (right - left < 0.05) return null;
  return { start: left, end: right };
}

// #rrggbb + 透明度 -> rgba()，用于轨道配色的浅色填充
function withAlpha(hex, alpha) {
  const value = String(hex || "").replace("#", "");
  const full = value.length === 3
    ? value.split("").map((char) => char + char).join("")
    : value.padEnd(6, "0").slice(0, 6);
  const num = parseInt(full, 16);
  if (!Number.isFinite(num)) return accentRgba(alpha);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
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
    // 视图原点保存的是连续的时间值。播放头跟随每帧都会推进它，量化到设备像素网格
    // 会把连续位移变成台阶（低缩放时 1/(pxPerSec*dpr) 秒的台阶尤其明显），
    // 画面因此来回吸附、看起来在抖。像素对齐只在绘制阶段做（网格/时间尺/播放头
    // 的绘制都各自 round 到整像素，波形按整数像素列采样），这里不再改原始值。
    const raw = Number(seconds) || 0;
    const next = clamp(raw, 0, this.maxOrigin());
    if (Math.abs(next - this.viewOrigin) < 1e-9) return false;
    this.state.viewOrigin = next;
    this.requestDraw();
    return true;
  }

  // ------------------------------------------------------------------ 尺寸

  contentHeight() {
    const tracks = Math.max(1, this.trackLayout().visible.length);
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
      // 取整后再位移：滚动位置是浮点时，亚像素平移会让轨道名发虚
      inner.style.transform = `translateY(${-Math.round(this.scrollY)}px)`;
      return;
    }
    // 兜底：容器结构被意外替换时退回原生滚动，别让轨道名停在原地
    const wrap = document.getElementById("trackHeaders");
    if (wrap) wrap.scrollTop = Math.round(this.scrollY);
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

  // 折叠的主轨会把子孙轨道从时间线上藏起来；这里按（全部轨道, 折叠集合）缓存
  // 可见行号映射，供 trackTopY / trackIndexAt / 绘制循环共用。
  trackLayout() {
    const tracks = this.state.tracks || [];
    const collapsed = this.state.collapsedTracks instanceof Set
      ? this.state.collapsedTracks
      : EMPTY_SET;
    if (
      this._trackLayout
      && this._trackLayout.tracks === tracks
      && this._trackLayout.collapsed === collapsed
    ) {
      return this._trackLayout;
    }
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const visible = [];
    const rowById = new Map();
    const hidden = new Set();
    for (const track of tracks) {
      let cursor = track;
      let isHidden = false;
      let guard = 0;
      while (cursor && guard < 64) {
        const parentId = cursor.parent_id || "";
        if (!parentId) break;
        if (collapsed.has(parentId)) {
          isHidden = true;
          break;
        }
        cursor = byId.get(parentId);
        guard += 1;
      }
      if (isHidden) {
        hidden.add(track.id);
        continue;
      }
      rowById.set(track.id, visible.length);
      visible.push(track);
    }
    this._trackLayout = { tracks, collapsed, byId, visible, rowById, hidden };
    return this._trackLayout;
  }

  // index 是 state.tracks 里的全量下标；隐藏轨道返回各自行号会失真，调用方应先判断可见性
  trackTopY(index) {
    const track = (this.state.tracks || [])[index];
    const layout = this.trackLayout();
    const row = track && layout.rowById.has(track.id)
      ? layout.rowById.get(track.id)
      : index;
    return RULER_H + this.lyricsHeight() - this.scrollY + row * TRACK_H;
  }

  trackIndexAt(y) {
    const contentY = y + this.scrollY - RULER_H - this.lyricsHeight();
    if (contentY < 0) return null;
    const row = Math.floor(contentY / TRACK_H);
    const layout = this.trackLayout();
    const track = layout.visible[row];
    if (!track) return null;
    return (this.state.tracks || []).indexOf(track);
  }

  lyricLaneAt(y) {
    const lanes = this.lyricLanes();
    if (!lanes.length) return null;
    const contentY = y + this.scrollY - RULER_H;
    if (contentY < 0 || contentY >= this.lyricsHeight()) return null;
    return Math.min(lanes.length - 1, Math.floor(contentY / LYRIC_LANE_H));
  }

  // 时间线点击是否允许移动播放头。歌词轨只负责选句/拖动/框选，点它不能 seek。
  // 传入的 y 是画布视口坐标（pointOf 的结果），lyricLaneAt 内部会补 scrollY。
  canSeekAtY(y) {
    return this.lyricLaneAt(y) === null;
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

    const trackLayout = this.trackLayout();
    const trackCount = Math.max(1, trackLayout.visible.length);
    const lyricsHeight = this.lyricsHeight();
    const contentTop = RULER_H + lyricsHeight - this.scrollY;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, RULER_H, width, Math.max(0, height - RULER_H));
    ctx.clip();

    trackLayout.visible.forEach((track, row) => {
      const y = contentTop + row * TRACK_H;
      if (y > height || y + TRACK_H < RULER_H) return;
      ctx.fillStyle = row % 2 === 0 ? "#101417" : "#12161a";
      ctx.fillRect(0, y, width, TRACK_H);
      // 轨道颜色作为整条轨道的主色：轨道行也铺一层很淡的同色底
      const colorIndex = (state.tracks || []).indexOf(track);
      const rowColor = track.color
        || TRACK_COLORS[((colorIndex % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
      ctx.fillStyle = withAlpha(rowColor, track.color ? 0.07 : 0.035);
      ctx.fillRect(0, y, width, TRACK_H);
      // 选中的轨道：整行加一层同色高亮，和轨道头的高亮状态对应
      if (state.selectedTrackIds instanceof Set && state.selectedTrackIds.has(track.id)) {
        ctx.fillStyle = withAlpha(rowColor, 0.16);
        ctx.fillRect(0, y, width, TRACK_H);
      }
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

    // 片段（折叠隐藏的子轨跳过；trackTopY 会按可见行号换算出 y）
    const soloMode = (state.tracks || []).some((track) => track.solo);
    (state.tracks || []).forEach((track, index) => {
      if (trackLayout.hidden.has(track.id)) return;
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
        tr("从左侧素材库拖入音频，或点击「上传」添加文件"),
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

    // 拍内细分（Cubase 式的 1/2、1/4 拍网格）：放大后才出现，避免糊成一片
    if (beatPx < 52) return;
    ctx.strokeStyle = "#151a1e";
    ctx.beginPath();
    for (let bar = firstBar; bar <= lastBar; bar += gridBarStep) {
      const barStart = bar * secondsPerBar;
      for (let beat = 0; beat < beatsPerBar; beat += 1) {
        for (let sub = 1; sub < 4; sub += 1) {
          const x = Math.round(
            this.timeToX(barStart + (beat + sub / 4) * secondsPerBeat),
          ) + 0.5;
          if (x < 0 || x > width) continue;
          ctx.moveTo(x, RULER_H);
          ctx.lineTo(x, height);
        }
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
            ctx.font = "9px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
            ctx.fillText(`${bar + 1}.${beat + 1}`, beatX + 3, 24);
            ctx.font = FONT_MONO;
          }
          // 拍内 1/4 细分刻度：只在放大到一拍足够宽时画，和 Cubase 的刻度密度一致
          if (beatPx >= 52) {
            for (let sub = 1; sub < 4; sub += 1) {
              const subX = Math.round(
                this.timeToX(
                  bar * secondsPerBar + (beat + sub / 4) * secondsPerBeat,
                ),
              ) + 0.5;
              if (subX < -10 || subX > width + 10) continue;
              ctx.strokeStyle = "#232a2f";
              ctx.beginPath();
              ctx.moveTo(subX, height - 6);
              ctx.lineTo(subX, height - 1);
              ctx.stroke();
            }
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

    // 循环区间色带（左右定位器之间）
    const loop = loopRangeOf(state);
    if (loop) {
      const loopX0 = this.timeToX(loop.start);
      const loopX1 = this.timeToX(loop.end);
      if (loopX1 >= -40 && loopX0 <= width + 40) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, width, height);
        ctx.clip();
        ctx.fillStyle = state.loop ? accentRgba(0.18) : accentRgba(0.1);
        ctx.fillRect(loopX0, 0, Math.max(1, loopX1 - loopX0), height);
        ctx.strokeStyle = accentRgba(0.85);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(loopX0) + 0.5, 0);
        ctx.lineTo(Math.round(loopX0) + 0.5, height);
        ctx.moveTo(Math.round(loopX1) + 0.5, 0);
        ctx.lineTo(Math.round(loopX1) + 0.5, height);
        ctx.stroke();
        // 顶部横条
        ctx.fillStyle = accentRgba(0.75);
        ctx.fillRect(loopX0, 0, Math.max(1, loopX1 - loopX0), 3);
        ctx.restore();
      }
    }

    // 左右定位器三角旗标（Cubase 风格）：高边（竖边）压在定位线上，
    // 旗尖朝区间内侧。两个定位器都始终显示；叠在 0 或贴近画布边时把旗面翻到可见一侧。
    {
      const locators = locatorTimesOf(state);
      const leftX = this.timeToX(locators.left);
      const rightX = this.timeToX(locators.right);
      const FLAG_W = 11;
      const flagTop = Math.max(2, height - 14);
      const flagBottom = height - 1;
      const drawFlag = (x, color, tag, extendRight) => {
        const dir = extendRight ? 1 : -1;
        const tipX = x + dir * FLAG_W;
        const tipY = flagTop + 3.5;
        ctx.beginPath();
        ctx.moveTo(x, flagTop);
        ctx.lineTo(x, flagBottom);
        ctx.lineTo(tipX, tipY);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = "rgba(8, 11, 13, 0.9)";
        ctx.lineWidth = 1;
        ctx.stroke();
        // 字母贴在竖边一侧，叠在一起时也能从字母看出当前抓到的是哪一个
        ctx.font = "bold 7px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#0a0d10";
        if (extendRight) {
          ctx.textAlign = "left";
          ctx.fillText(tag, x + 2, flagBottom - 6.5);
        } else {
          ctx.textAlign = "right";
          ctx.fillText(tag, x - 2, flagBottom - 6.5);
        }
        ctx.font = FONT_MONO;
        ctx.textAlign = "left";
      };
      // 左定位器：正常朝右（区间内侧）；贴近右边缘时翻转
      if (leftX >= -FLAG_W && leftX <= width + FLAG_W) {
        drawFlag(leftX, "#aebcc8", "L", leftX + FLAG_W <= width);
      }
      // 右定位器：正常朝左；贴在 0（或左边缘）时翻转朝右，保证 00:00 处也能抓住
      if (rightX >= -FLAG_W && rightX <= width + FLAG_W) {
        drawFlag(rightX, "#f8fafc", "R", rightX - FLAG_W < 0);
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
          ctx.fillStyle = accentRgba(0.07);
          ctx.fillRect(0, top, width, TRACK_H);
          const x = this.timeToX(start);
          const w = Math.max(4, duration * this.pxPerSec);
          ctx.fillStyle = accentRgba(0.1);
          ctx.fillRect(x, top + 8, w, TRACK_H - 16);
          ctx.strokeStyle = accentRgba(0.8);
          ctx.setLineDash([5, 4]);
          ctx.strokeRect(x + 0.5, top + 8.5, w, TRACK_H - 16);
          ctx.setLineDash([]);
          ctx.fillStyle = accentColor();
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
      ctx.fillStyle = accentRgba(0.08);
      ctx.fillRect(left, top, boxWidth, boxHeight);
      ctx.strokeStyle = accentRgba(0.75);
      ctx.strokeRect(left + 0.5, top + 0.5, boxWidth, boxHeight);
    }

    // 采样点拖拽指示
    if (state.sampleDragHint) {
      const hint = state.sampleDragHint;
      ctx.strokeStyle = accentRgba(0.85);
      ctx.beginPath();
      ctx.arc(hint.x, hint.y, 4.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 循环区间：在轨道区域也画出淡淡的区间色与两条边界线，方便看出范围
    const loopOverlay = loopRangeOf(state);
    if (loopOverlay) {
      const loopX0 = this.timeToX(loopOverlay.start);
      const loopX1 = this.timeToX(loopOverlay.end);
      if (loopX1 >= 0 && loopX0 <= width) {
        const left = Math.max(0, loopX0);
        const right = Math.min(width, loopX1);
        if (right > left) {
          ctx.fillStyle = state.loop ? accentRgba(0.055) : accentRgba(0.025);
          ctx.fillRect(left, RULER_H, right - left, Math.max(0, height - RULER_H));
        }
        ctx.strokeStyle = accentRgba(0.4);
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        if (loopX0 >= 0 && loopX0 <= width) {
          ctx.moveTo(Math.round(loopX0) + 0.5, RULER_H);
          ctx.lineTo(Math.round(loopX0) + 0.5, height);
        }
        if (loopX1 >= 0 && loopX1 <= width) {
          ctx.moveTo(Math.round(loopX1) + 0.5, RULER_H);
          ctx.lineTo(Math.round(loopX1) + 0.5, height);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // 播放头
    const playheadX = this.timeToX(state.playhead);
    if (playheadX >= -1 && playheadX <= width + 1) {
      // 竖线落在半像素上保证清晰；三角尖必须对齐同一条线，否则会差半个像素
      const lineX = Math.round(playheadX) + 0.5;
      ctx.strokeStyle = accentRgba(0.9);
      ctx.beginPath();
      ctx.moveTo(lineX, 0);
      ctx.lineTo(lineX, height);
      ctx.stroke();
      ctx.fillStyle = accentColor();
      ctx.beginPath();
      ctx.moveTo(lineX - 5, 0);
      ctx.lineTo(lineX + 5, 0);
      ctx.lineTo(lineX, 8);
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
    // 与音频片段一致：块宽 = 这句歌词的实际时长，只保留 6px 的最小可点宽度。
    // 之前强制最小 40px，适配缩放下一句只隔 8px，几十句全叠在一起，根本无法单独拖动/框选。
    const span = this.timeToX(nextTime) - x;
    return {
      x: x + 1,
      width: Math.max(6, span - 2),
      time,
      nextTime,
      duration,
    };
  }

  // 逐字分段几何：与 drawLyricsLane / hitTest 共用同一套时间映射
  lyricWordSpans(lane, line, chip) {
    const words = Array.isArray(line.words) ? line.words : [];
    if (words.length < 2) return [];
    const offset = chip.time - Number(line.time);
    return words.map((word, index) => {
      const start = Number(word.time) + offset;
      const duration = Math.max(0, Number(word.duration) || 0);
      return {
        index,
        word,
        x0: this.timeToX(start),
        x1: index + 1 < words.length
          ? this.timeToX(Number(words[index + 1].time) + offset)
          : this.timeToX(start + duration),
      };
    });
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
    const state = this.state;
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
          tr("双击此处导入或添加歌词（支持 LRC / SRT / KRC / QRC / TXT）"),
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
        const chipRight = chip.x + chip.width;
        // 剔除必须看整块的区间：极大缩放下单句歌词可能横跨整个视口，
        // 而它的左边缘已在视口左侧几百万像素之外，只看 chip.x 会误删。
        if (chipRight < -640 || chip.x > width + 320) return;
        const selected = this.state.selectedLyrics
          && this.state.selectedLyrics.has(`${laneIndex}:${index}`);
        const boxTop = top + 6;
        const boxHeight = LYRIC_LANE_H - 12;
        // 只绘制视口附近的一段，避免给画布提交超宽矩形；命中判断仍用完整 chip。
        const boxLeft = Math.max(chip.x, -640);
        const boxRight = Math.min(chipRight, width + 320);
        const boxWidth = boxRight - boxLeft;
        if (boxWidth <= 0) return;
        roundRect(ctx, boxLeft, boxTop, boxWidth, boxHeight, 5);
        ctx.fillStyle = selected ? colors.active : colors.fill;
        ctx.fill();
        ctx.strokeStyle = selected ? colors.activeStroke : colors.stroke;
        ctx.lineWidth = selected ? 1.6 : 1;
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.fillStyle = selected ? colors.activeStroke : colors.stroke;
        ctx.fillRect(chip.x + 1, boxTop + 1, 3, boxHeight - 2);
        ctx.save();
        roundRect(ctx, boxLeft + 5, boxTop, Math.max(0, boxWidth - 7), boxHeight, 5);
        ctx.clip();
        ctx.fillStyle = selected ? colors.activeText : colors.text;
        // 句子起点滚出左侧后，把文字贴到视口左边，缩放再大也认得出是哪一句
        ctx.fillText(line.text, Math.max(chip.x + 9, 9), top + LYRIC_LANE_H / 2);
        ctx.restore();
        // 逐字歌词：块内绘制可辨识的字级分段与边界手柄，支持直接在轨道上拖动
        if (Array.isArray(line.words) && line.words.length > 1 && chip.width >= 24) {
          const spans = this.lyricWordSpans(lane, line, chip);
          const hover = state.hoverLyricWord;
          const barTop = boxTop + boxHeight - 12;
          const barH = 10;
          ctx.save();
          ctx.beginPath();
          ctx.rect(boxLeft + 2, boxTop + 2, Math.max(0, boxWidth - 4), boxHeight - 4);
          ctx.clip();
          ctx.fillStyle = "rgba(0, 0, 0, 0.24)";
          ctx.fillRect(boxLeft + 2, barTop, Math.max(0, boxRight - boxLeft - 4), barH);
          ctx.font = `10px ${FONT_UI}`;
          ctx.textBaseline = "middle";
          ctx.textAlign = "center";
          const wordOffset = chip.time - Number(line.time);
          spans.forEach((span, wordIndex) => {
            const left = Math.max(boxLeft, span.x0);
            const right = Math.min(boxRight, span.x1);
            const spanWidth = right - left;
            if (spanWidth <= 0) return;
            const isHover = hover && hover.lane === laneIndex
              && hover.index === index && hover.word === span.index;
            ctx.fillStyle = isHover
              ? "rgba(255, 255, 255, 0.24)"
              : wordIndex % 2 === 0 ? "rgba(255, 255, 255, 0.06)" : "rgba(255, 255, 255, 0.12)";
            ctx.fillRect(left, barTop, spanWidth, barH);
            const wordStart = Number(span.word.time) + wordOffset;
            const wordDur = Math.max(0.01, Number(span.word.duration) || 0);
            const progress = Math.max(0, Math.min(1, (state.playhead - wordStart) / wordDur));
            if (progress > 0) {
              ctx.globalAlpha = 0.3;
              ctx.fillStyle = colors.activeStroke;
              ctx.fillRect(left, barTop, spanWidth * progress, barH);
              ctx.globalAlpha = 1;
            }
            const label = String(span.word.text || "").trim();
            if (spanWidth >= 16 && label) {
              ctx.fillStyle = isHover ? "#ffffff" : colors.activeText;
              ctx.fillText(this.fitText(ctx, label, spanWidth - 4), left + spanWidth / 2, barTop + barH / 2);
            }
            if (wordIndex > 0 && span.x0 >= boxLeft && span.x0 <= boxRight) {
              ctx.fillStyle = isHover ? "#ffffff" : colors.activeStroke;
              ctx.globalAlpha = isHover ? 0.95 : 0.65;
              ctx.fillRect(span.x0 - 0.75, barTop - 2, 1.5, barH + 4);
              ctx.globalAlpha = 1;
            }
          });
          ctx.restore();
        }
        // 右边缘的时长抓手：块够宽且右边缘在可见范围内才画
        if (chip.width >= 26 && chipRight >= 0 && chipRight <= width + 320) {
          ctx.fillStyle = selected ? colors.activeStroke : colors.stroke;
          ctx.globalAlpha = selected ? 0.95 : 0.6;
          ctx.fillRect(chipRight - 4, boxTop + 8, 1.5, boxHeight - 16);
          ctx.fillRect(chipRight - 2, boxTop + 8, 1.5, boxHeight - 16);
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
    const track = (state.tracks || [])[trackIndex];
    // 轨道颜色跟着片段一起走：改轨道颜色 = 改这条轨道上所有事件的颜色
    const color = (track && track.color) || TRACK_COLORS[trackIndex % TRACK_COLORS.length];

    roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
    ctx.fillStyle = selected ? withAlpha(color, 0.3) : withAlpha(color, 0.16);
    ctx.fill();
    ctx.strokeStyle = selected ? color : withAlpha(color, 0.5);
    ctx.lineWidth = 1;
    ctx.stroke();

    const asset = state.assetMap.get(clip.asset_id);
    if (state.spectralView) {
      this.drawClipSpectrum(ctx, clip, asset, x0, x1, top, height, selected, color);
    } else {
      this.drawClipWave(ctx, clip, asset, x0, x1, top, height, selected, color);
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
      ctx.fillStyle = selected ? "#eafcff" : "#c9dbe2";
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

      ctx.fillStyle = accentColor();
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

  drawClipWave(ctx, clip, asset, x0, x1, top, height, selected, trackColor) {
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
    const tint = trackColor || accentColor();
    const color = withAlpha(tint, selected ? 0.95 : 0.58);
    const peakColor = withAlpha(tint, selected ? 0.98 : 0.75);

    // 零线
    ctx.strokeStyle = withAlpha(tint, selected ? 0.24 : 0.14);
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
        // 采样窗口异步到达前，先用已缓存的金字塔级顶上。
        // 逐步放大时旧波形不会被清空成一条虚线，避免“空白一下再加载出来”。
        if (this.drawLevelWave(ctx, {
          asset, clip, meta, rate, gain, leftX, rightX, centerY, half, color, srcAt,
          levelIndex: 0,
        })) {
          ctx.restore();
          return;
        }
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

    if (!this.drawLevelWave(ctx, {
      asset, clip, meta, rate, gain, leftX, rightX, centerY, half, color, srcAt, levelIndex,
    })) {
      this.drawWavePlaceholder(ctx, x0, x1, centerY);
    }
    ctx.restore();
  }

  // 金字塔级：按内容桶聚合 min/max。目标级别未到位时从粗到细找已缓存数据顶上，
  // 返回是否真的画出了波形（false 表示只能画占位虚线）。
  drawLevelWave(ctx, options) {
    const { asset, clip, meta, rate, gain, leftX, rightX, centerY, half, color, srcAt, levelIndex } = options;
    const store = this.waves;
    const contentStart = clip ? clip.start - clip.src_in : 0;
    const tA = srcAt(leftX);
    const tB = srcAt(rightX);
    const samplesPerPixel = rate / this.pxPerSec;
    // 每列合并多少个金字塔桶，使一列约 1px 宽。只在缩放改变时变，与视图原点无关。
    const groupFor = (levelInfo) => Math.max(1, Math.round(samplesPerPixel / levelInfo.bucket));

    // 读取一个金字塔级别：按“整列（桶组）”对齐请求范围并留出一列余量，
    // 保证桶组不会被 slice 边界截断（截断会让同一列在不同原点下拿到不同 min/max）。
    const readLevel = (index) => {
      const levelInfo = meta.levels[index];
      if (!levelInfo) return null;
      const group = groupFor(levelInfo);
      const firstBucket = Math.floor((tA * rate) / levelInfo.bucket);
      const lastBucket = Math.max(firstBucket + 1, Math.ceil((tB * rate) / levelInfo.bucket));
      const from = Math.max(0, Math.floor(firstBucket / group) * group - group);
      const to = Math.min(levelInfo.count, Math.ceil(lastBucket / group) * group + group);
      if (to - from > 600000) return null;
      const pad = Math.max(64, group);
      store.ensureLevel(asset.id, index, from - pad, to + pad);
      const slice = store.levelSlice(asset.id, index, from, to);
      return slice ? { index, level: levelInfo, group, slice, bucket: levelInfo.bucket } : null;
    };

    let found = readLevel(levelIndex);
    // 目标级别还没到位时，先用更粗的已缓存级别顶上（仍是同一段素材的真实数据）
    for (let index = levelIndex + 1; !found && index < meta.levels.length; index += 1) {
      found = readLevel(index);
    }
    if (!found) return false;

    // 列锚定在“素材内容桶组”上，而不是屏幕整数像素列。
    // 旧写法对每个整数屏幕列取 srcAt(x)..srcAt(x+1) 再 floor/ceil 成桶号：
    // 播放头跟随每帧把 viewOrigin 推进一个很小的量（低缩放时 <0.01px），
    // 小数跨过桶边界时整列会把一个大振幅桶算进来/踢出去，波峰就整块跳一下。
    // 现在列的分组只由素材内容决定（group 个桶一列），滚动/缩放只改变列的浮点 x。
    const { group, slice, bucket } = found;
    const level = found.level;
    const scale = half / (32768 * gain);
    const totalGroups = Math.ceil(level.count / group);
    // 该桶组落在片段可见内容内的范围由 tA/tB（已按片段裁剪）决定；再多取首尾各一组
    // 覆盖列半宽，保证边缘列也完整。
    const firstGroup = Math.max(0, Math.floor(Math.floor((tA * rate) / bucket) / group) - 1);
    const lastGroup = Math.min(totalGroups - 1, Math.floor(Math.floor((tB * rate) / bucket) / group) + 1);
    const groupCount = lastGroup - firstGroup + 1;
    if (groupCount <= 0) return false;
    const xs = new Float32Array(groupCount);
    const tops = new Float32Array(groupCount);
    const bots = new Float32Array(groupCount);
    let used = 0;
    for (let g = firstGroup; g <= lastGroup; g += 1) {
      const bucketFrom = g * group;
      const bucketTo = Math.min(level.count, bucketFrom + group);
      const r0 = clamp(bucketFrom - slice.from, 0, slice.count);
      const r1 = clamp(bucketTo - slice.from, 0, slice.count);
      if (r1 <= r0) continue;
      let lo = 32767;
      let hi = -32768;
      for (let index = r0; index < r1; index += 1) {
        const min = slice.mins[index];
        const max = slice.maxs[index];
        if (min < lo) lo = min;
        if (max > hi) hi = max;
      }
      if (hi < lo) continue;
      // 桶组中心对应的素材时间 -> 屏幕 x（浮点，不取整）
      const bucketCenterSeconds = ((bucketFrom + bucketTo) / 2) * bucket / rate;
      xs[used] = this.timeToX(contentStart + bucketCenterSeconds);
      tops[used] = centerY - hi * scale;
      bots[used] = centerY - lo * scale;
      used += 1;
    }
    if (!used) return false;
    const columnWidth = Math.max(1, (group * bucket / rate) * this.pxPerSec);
    this.fillColumns(ctx, xs, tops, bots, used, color, columnWidth);
    return true;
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

  // 一次 fill 画出所有列，避免上千次 fillRect。
  // 列锚定在素材内容上；columnWidth 是每列的像素宽（金字塔级约 1px，
  // 采样级回退时一个采样就是一列、更宽）。统一用矩形：相邻列同向重叠
  // 0.5px，避免浮点坐标在设备像素上留发丝缝；同一路径一次 fill，重叠不会叠色。
  fillColumns(ctx, xs, tops, bots, count, color, columnWidth = 1) {
    if (!count) return;
    const width = Math.max(1, columnWidth);
    const half = width / 2;
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let index = 0; index < count; index += 1) {
      const top = tops[index];
      const bottom = bots[index];
      if (bottom < top) continue;
      ctx.rect(xs[index] - half, top, width + 0.5, Math.max(1, bottom - top));
    }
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

  drawClipSpectrum(ctx, clip, asset, x0, x1, top, height, selected, trackColor) {
    const entry = this.spectrumEntry(asset);
    const duration = Number(asset && asset.duration) || 0;
    if (!entry || !entry.loaded || duration <= 0) {
      this.drawClipWave(ctx, clip, asset, x0, x1, top, height, selected, trackColor);
      // 频谱图由 FFmpeg 首次生成（约 1–2 秒）：在占位波形上盖一层「频谱生成中」，
      // 让切换频谱视图后有明确反馈，而不是看起来什么都没发生
      const width = x1 - x0;
      if (width >= 40) {
        ctx.save();
        roundRect(ctx, x0, top, Math.max(2, width), height, 4);
        ctx.clip();
        ctx.fillStyle = "rgba(8, 12, 15, 0.58)";
        ctx.fillRect(x0, top, Math.max(2, width), height);
        if (width >= 72) {
          ctx.font = "9px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle = entry && entry.failed
            ? "rgba(248, 113, 113, 0.82)"
            : accentRgba(0.78);
          ctx.fillText(
            entry && entry.failed ? tr("频谱不可用") : tr("频谱生成中…"),
            x0 + width / 2,
            top + height / 2,
          );
        }
        ctx.restore();
      }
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
    // FL 式频谱视图：在片段左侧标出频率刻度（横轴时间、纵轴频率）
    if (x1 - x0 >= 96 && height >= 40) {
      ctx.font = "8px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "rgba(8, 11, 13, 0.55)";
      ctx.fillRect(x0 + 2, top + 2, 26, height - 4);
      ctx.fillStyle = "rgba(220, 236, 244, 0.72)";
      ["20k", "2k", "200", "20"].forEach((label, index) => {
        const y = top + 7 + (index * (height - 12)) / 3;
        ctx.fillText(label, x0 + 4, y);
      });
    }
    ctx.restore();
  }

  spectrumEntry(asset) {
    if (!asset) return null;
    const { width, height: spectrumHeight } = spectrumPreviewSize(asset.duration);
    const key = `${asset.id}:${width}:${spectrumHeight}`;
    let entry = this._spectra.get(key);
    if (!entry) {
      const img = new Image();
      const url = `/api/assets/${asset.id}/spectrum?width=${width}&height=${spectrumHeight}`;
      entry = { img, loaded: false, failed: false, retried: false, url };
      img.onload = () => {
        entry.loaded = true;
        entry.failed = false;
        this.requestDraw("wave");
      };
      img.onerror = () => {
        entry.failed = true;
        // 后端上传后会在后台预热频谱图；首次请求若刚好撞上 FFmpeg 生成失败/超时，
        // 这里延迟重试一次，避免一次偶发失败就把频谱视图永久标成“不可用”。
        if (!entry.retried && !entry.loaded) {
          entry.retried = true;
          this._spectrumRetryTimers = this._spectrumRetryTimers || new Set();
          const timer = setTimeout(() => {
            this._spectrumRetryTimers.delete(timer);
            if (entry.loaded) return;
            entry.failed = false;
            img.src = `${entry.url}&retry=${Date.now()}`;
            this.requestDraw("wave");
          }, 2500);
          this._spectrumRetryTimers.add(timer);
        }
      };
      img.src = url;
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
      // 左右定位器：底部三角旗标区域优先命中（±8px）。
      // 两个定位器叠在同一位置时右定位器画在上层，也优先命中右定位器。
      if (y >= RULER_H - 16) {
        const locators = locatorTimesOf(state);
        const startX = this.timeToX(locators.left);
        const endX = this.timeToX(locators.right);
        // 命中区跟着旗面走（竖边贴在定位线上，旗面朝区间内侧；贴边时翻向可见一侧），
        // 这样点在三角旗面上就能抓，而不是只能点准竖线那一像素。
        const FLAG = 12;
        const leftDir = startX + FLAG <= this.width ? 1 : -1;
        const rightDir = endX - FLAG < 0 ? 1 : -1;
        const inFlag = (px, baseX, dir) => (dir > 0
          ? px >= baseX - 3 && px <= baseX + FLAG + 2
          : px <= baseX + 3 && px >= baseX - FLAG - 2);
        const hitR = inFlag(x, endX, rightDir);
        const hitL = inFlag(x, startX, leftDir);
        if (hitR) return { type: "loopHandle", edge: "end", time };
        if (hitL) return { type: "loopHandle", edge: "start", time };
      }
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
      // 与绘制顺序相反：后画的歌词块在上层，命中时优先返回看得见的那一块
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (line.time === null || line.time === undefined) continue;
        const chip = this.lyricChip(lane, lines, index, this.ctx);
        if (x >= chip.x - 1 && x <= chip.x + chip.width + 1) {
          // 右边缘 6px 拖动改时长；块太窄时不划边缘区，整块都能拖动
          const nearEnd = chip.width >= 18 && x >= chip.x + chip.width - 6;
          // 块内底部 16px 为逐字编辑带：边界手柄改相邻两字分界，字身拖动整字时间
          const top = this.lyricLaneTopY(laneIndex);
          const inWordBar = !nearEnd && y >= top + LYRIC_LANE_H - 21 && y <= top + LYRIC_LANE_H - 5;
          const hasWords = inWordBar && Array.isArray(line.words) && line.words.length > 1;
          let word = null;
          if (hasWords) {
            const spans = this.lyricWordSpans(lane, line, chip);
            let boundary = null;
            let bestDist = 5;
            for (let wordIndex = 1; wordIndex < spans.length; wordIndex += 1) {
              const dist = Math.abs(x - spans[wordIndex].x0);
              if (dist <= bestDist) {
                bestDist = dist;
                boundary = wordIndex;
              }
            }
            if (boundary !== null) {
              word = { index: boundary, mode: "boundary" };
            } else {
              for (const span of spans) {
                if (x >= span.x0 - 1 && x <= span.x1 + 1 && span.x1 - span.x0 >= 6) {
                  word = { index: span.index, mode: "move" };
                  break;
                }
              }
            }
          }
          return {
            type: "lyric",
            lane: laneIndex,
            index,
            line,
            time,
            chip,
            edge: nearEnd ? "end" : "",
            word,
            wordTooSmall: hasWords && !word,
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