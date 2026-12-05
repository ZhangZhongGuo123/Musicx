// 时间线画布：负责坐标换算、绘制与命中测试
export const RULER_H = 28;
export const LYRIC_LANE_H = 34;
export const TRACK_H = 72;
// 浏览器可安全布局的最大宽度；超过后改用虚拟时间窗口
export const MAX_TIMELINE_WIDTH = 32000000;

const TRACK_COLORS = ["#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24", "#34d399", "#fb7185"];

// 频谱视图：按素材缓存整段频谱图，绘制片段时按 src_in/src_out 裁切
const spectrumCache = new Map();
// 采样级视图：按素材缓存当前窗口的原始采样值
const sampleCache = new Map();

function spectrumWidth(asset) {
  const duration = Number(asset && asset.duration) || 0;
  const desired = Math.max(1024, Math.min(8192, Math.ceil(duration * 60)));
  return Math.max(256, Math.round(desired / 256) * 256);
}

// 频谱图采用对数频率轴：顶部为奈奎斯特频率，底部为 20Hz
function frequencyToY(freq, top, height, nyquist) {
  const ratio = Math.log(Math.max(20, freq) / 20) / Math.log(Math.max(21, nyquist) / 20);
  return top + height * (1 - clampX(ratio, 0, 1));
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

function clampX(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export class Timeline {
  constructor(canvas, scrollEl, innerEl, state) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.scrollEl = scrollEl;
    this.innerEl = innerEl;
    this.state = state;
    this.width = 0;
    this.height = 0;

    this._observer = new ResizeObserver(() => this.resize());
    this._observer.observe(scrollEl);
    this.scrollEl.addEventListener("scroll", () => this.draw());
    this.layout();
  }

  // 歌词轨高度随歌词轨数量变化
  lyricsHeight() {
    const lanes = this.state.lyrics && Array.isArray(this.state.lyrics.lanes)
      ? this.state.lyrics.lanes
      : [];
    return Math.max(1, lanes.length) * LYRIC_LANE_H;
  }

  layout() {
    const width = Math.max(1, this.scrollEl.clientWidth);
    const trackCount = Math.max(1, this.state.tracks.length);
    // 画布至少铺满工作区，轨道下方的空白区域也能接收框选
    const height = Math.max(
      RULER_H + this.lyricsHeight() + trackCount * TRACK_H,
      this.scrollEl.clientHeight || 0,
    );
    const dpr = window.devicePixelRatio || 1;

    this.width = width;
    this.height = height;
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 极端放大时用虚拟时间窗口：内容宽度不超过浏览器布局上限
    const projectSpan = Math.max(
      this.state.viewDuration || 30,
      width / this.state.pxPerSec
    );
    const windowSpan = Math.min(
      projectSpan,
      MAX_TIMELINE_WIDTH / Math.max(1, this.state.pxPerSec)
    );
    const maxOrigin = Math.max(0, projectSpan - windowSpan);
    this.state.viewOrigin = Math.max(0, Math.min(maxOrigin, Number(this.state.viewOrigin) || 0));
    this.windowSpan = windowSpan;
    this.innerEl.style.width = `${Math.ceil(windowSpan * this.state.pxPerSec)}px`;
    this.innerEl.style.height = `${height}px`;
  }

  resize() {
    this.layout();
    this.draw();
  }

  timeToX(seconds) {
    return (seconds - (this.state.viewOrigin || 0)) * this.state.pxPerSec
      - this.scrollEl.scrollLeft;
  }

  xToTime(x) {
    return (this.state.viewOrigin || 0)
      + (x + this.scrollEl.scrollLeft) / this.state.pxPerSec;
  }

  trackIndexAt(y) {
    if (y < RULER_H + this.lyricsHeight()) return null;
    const index = Math.floor((y - RULER_H - this.lyricsHeight()) / TRACK_H);
    return index >= 0 && index < this.state.tracks.length ? index : null;
  }

  // 音量包络的纵向坐标：0 在片段底部，2（200%）在顶部
  envelopeY(trackIndex, gain) {
    const top = RULER_H + this.lyricsHeight() + trackIndex * TRACK_H + 8;
    const height = TRACK_H - 16;
    const value = Math.max(0, Math.min(2, Number(gain) || 0));
    return top + height - 5 - (value / 2) * (height - 10);
  }

  envelopeGain(trackIndex, y) {
    const top = RULER_H + this.lyricsHeight() + trackIndex * TRACK_H + 8;
    const height = TRACK_H - 16;
    return Math.max(0, Math.min(2, ((top + height - 5 - y) / (height - 10)) * 2));
  }

  draw() {
    const ctx = this.ctx;
    const state = this.state;
    const width = this.width;
    const height = this.height;
    const pxPerSec = state.pxPerSec;

    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = "#0e1113";
    ctx.fillRect(0, 0, width, height);

    // 轨道背景
    state.tracks.forEach((track, index) => {
      const y = RULER_H + this.lyricsHeight() + index * TRACK_H;
      ctx.fillStyle = index % 2 === 0 ? "#101417" : "#12161a";
      ctx.fillRect(0, y, width, TRACK_H);
      ctx.strokeStyle = "#1c2328";
      ctx.beginPath();
      ctx.moveTo(0, y + TRACK_H - 0.5);
      ctx.lineTo(width, y + TRACK_H - 0.5);
      ctx.stroke();
    });

    // 节拍网格（按 BPM 与拍号计算小节，Cubase 风格）
    const bpm = Math.max(20, Math.min(300, Number(state.bpm) || 120));
    const beatsPerBar = Math.max(1, parseInt(String(state.timeSig || "4/4"), 10) || 4);
    const secondsPerBeat = 60 / bpm;
    const secondsPerBar = secondsPerBeat * beatsPerBar;
    const beatPx = secondsPerBeat * pxPerSec;
    const barPx = secondsPerBar * pxPerSec;
    const showBeats = Boolean(state.snapGrid) && beatPx >= 12;
    const showBeatLabels = showBeats && beatPx >= 46;
    const gridBarStep = barPx >= 14 ? 1 : Math.ceil(14 / Math.max(barPx, 1e-6));
    let labelBarStep = barPx >= 56 ? 1 : Math.ceil(56 / Math.max(barPx, 1e-6));
    labelBarStep = Math.ceil(labelBarStep / gridBarStep) * gridBarStep;

    const startTime = this.xToTime(0);
    const endTime = this.xToTime(width);
    const firstBar = Math.max(0, Math.floor(startTime / secondsPerBar));
    const lastBar = Math.ceil(endTime / secondsPerBar);

    if (state.snapGrid) {
      for (let bar = firstBar; bar <= lastBar; bar += gridBarStep) {
        const barStart = bar * secondsPerBar;
        const barX = Math.round(this.timeToX(barStart)) + 0.5;
        if (barX >= 0 && barX <= width) {
          ctx.strokeStyle = "#232b30";
          ctx.beginPath();
          ctx.moveTo(barX, RULER_H);
          ctx.lineTo(barX, height);
          ctx.stroke();
        }
        if (!showBeats) continue;
        for (let beat = 1; beat < beatsPerBar; beat += 1) {
          const x = Math.round(this.timeToX(barStart + beat * secondsPerBeat)) + 0.5;
          if (x < 0 || x > width) continue;
          ctx.strokeStyle = "#191f23";
          ctx.beginPath();
          ctx.moveTo(x, RULER_H);
          ctx.lineTo(x, height);
          ctx.stroke();
        }
      }
    }

    // 时间尺
    ctx.fillStyle = "#111518";
    ctx.fillRect(0, 0, width, RULER_H);
    ctx.strokeStyle = "#262d32";
    ctx.beginPath();
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(width, RULER_H - 0.5);
    ctx.stroke();

    ctx.font = "10px ui-monospace, Consolas, monospace";
    ctx.textBaseline = "middle";
    const rulerUnit = state.rulerUnit || "bars";
    if (rulerUnit === "bars") {
      for (let bar = firstBar; bar <= lastBar; bar += 1) {
        const barStart = bar * secondsPerBar;
        const x = Math.round(this.timeToX(barStart)) + 0.5;
        if (x < -40 || x > width + 40) continue;
        const labeled = bar % labelBarStep === 0;
        ctx.strokeStyle = labeled ? "#4a565e" : "#2c353b";
        ctx.beginPath();
        ctx.moveTo(x, labeled ? 6 : 14);
        ctx.lineTo(x, RULER_H - 1);
        ctx.stroke();
        if (labeled) {
          ctx.fillStyle = "#7d8a94";
          ctx.fillText(String(bar + 1), x + 4, 8);
        }
        if (!showBeats) continue;
        for (let beat = 1; beat < beatsPerBar; beat += 1) {
          const beatX = Math.round(this.timeToX(barStart + beat * secondsPerBeat)) + 0.5;
          if (beatX < -20 || beatX > width + 20) continue;
          ctx.strokeStyle = "#2c353b";
          ctx.beginPath();
          ctx.moveTo(beatX, 20);
          ctx.lineTo(beatX, RULER_H - 1);
          ctx.stroke();
          if (showBeatLabels) {
            ctx.fillStyle = "#55616a";
            ctx.font = "9px ui-monospace, Consolas, monospace";
            ctx.fillText(`${bar + 1}.${beat + 1}`, beatX + 3, 24);
            ctx.font = "10px ui-monospace, Consolas, monospace";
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
        const samples = steps.find((value) => (value / sampleRate) * pxPerSec >= minPx)
          || steps[steps.length - 1];
        step = samples / sampleRate;
      } else {
        const steps = [
          0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5,
          1, 2, 5, 10, 15, 30, 60, 120, 300, 600,
        ];
        step = steps.find((value) => value * pxPerSec >= minPx) || 600;
      }
      const first = Math.floor(startTime / step) * step;
      for (let value = first; value <= endTime + step; value += step) {
        const x = Math.round(this.timeToX(value)) + 0.5;
        if (x < -80 || x > width + 80) continue;
        ctx.strokeStyle = "#4a565e";
        ctx.beginPath();
        ctx.moveTo(x, 6);
        ctx.lineTo(x, RULER_H - 1);
        ctx.stroke();
        ctx.fillStyle = "#7d8a94";
        ctx.font = "10px ui-monospace, Consolas, monospace";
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
          ctx.lineTo(minorX, RULER_H - 1);
          ctx.stroke();
        }
      }
    }

    // 歌词轨
    this.drawLyricsLane(ctx);

    // 标记点：旗标 + 贯穿轨道的虚线
    if (Array.isArray(state.markers)) {
      ctx.font = "9px 'Inter', 'Microsoft YaHei', sans-serif";
      state.markers.forEach((marker) => {
        const x = Math.round(this.timeToX(marker.time)) + 0.5;
        if (x < -80 || x > width + 80) return;
        ctx.save();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.35)";
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
        ctx.setLineDash([]);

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
          ctx.textBaseline = "middle";
          ctx.fillText(label, x + 16, 7);
        }
        ctx.restore();
      });
    }

    // 片段
    const soloMode = state.tracks.some((track) => track.solo);
    state.tracks.forEach((track, index) => {
      const top = RULER_H + this.lyricsHeight() + index * TRACK_H;
      const dim = track.muted || (soloMode && !track.solo);
      track.clips.forEach((clip) => {
        this.drawClip(ctx, clip, top, index, dim);
      });
    });

    // 空状态提示
    const hasClips = state.tracks.some((track) => track.clips.length > 0);
    if (!hasClips) {
      ctx.fillStyle = "#4d5a63";
      ctx.font = "12px 'Inter', 'Microsoft YaHei', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        "从左侧素材库拖入音频，或点击「上传」添加文件",
        width / 2,
        RULER_H + this.lyricsHeight() + (Math.max(1, state.tracks.length) * TRACK_H) / 2
      );
      ctx.textAlign = "left";
    }

    // 拖放预览：高亮目标轨道并画出落点幽灵片段
    if (state.dropPreview) {
      const { trackIndex, start, duration } = state.dropPreview;
      if (trackIndex >= 0 && trackIndex < state.tracks.length) {
        const top = RULER_H + this.lyricsHeight() + trackIndex * TRACK_H;
        ctx.fillStyle = "rgba(34, 211, 238, 0.07)";
        ctx.fillRect(0, top, width, TRACK_H);
        const x = this.timeToX(start);
        const w = Math.max(4, duration * pxPerSec);
        ctx.fillStyle = "rgba(34, 211, 238, 0.1)";
        ctx.fillRect(x, top + 8, w, TRACK_H - 16);
        ctx.strokeStyle = "rgba(34, 211, 238, 0.8)";
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(x + 0.5, top + 8.5, w, TRACK_H - 16);
        ctx.setLineDash([]);
        ctx.fillStyle = "#22d3ee";
        ctx.font = "600 14px 'Inter', 'Microsoft YaHei', sans-serif";
        ctx.textBaseline = "middle";
        ctx.fillText("+", x + 6, top + TRACK_H / 2);
      }
    }

    // 播放头
    const playheadX = this.timeToX(state.playhead);
    if (playheadX >= -1 && playheadX <= width + 1) {
      ctx.strokeStyle = "rgba(34, 211, 238, 0.9)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(playheadX + 0.5, 0);
      ctx.lineTo(playheadX + 0.5, height);
      ctx.stroke();
      ctx.fillStyle = "#22d3ee";
      ctx.beginPath();
      ctx.moveTo(playheadX - 5, 0);
      ctx.lineTo(playheadX + 5, 0);
      ctx.lineTo(playheadX, 7);
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 1;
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
  }

  lyricLanes() {
    const lyrics = this.state.lyrics || {};
    return Array.isArray(lyrics.lanes) ? lyrics.lanes : [];
  }

  lyricLaneAt(y) {
    const lanes = this.lyricLanes();
    if (!lanes.length) return null;
    if (y < RULER_H || y >= RULER_H + this.lyricsHeight()) return null;
    return Math.min(lanes.length - 1, Math.floor((y - RULER_H) / LYRIC_LANE_H));
  }

  lyricsTime(lane, line) {
    const global = Number((this.state.lyrics && this.state.lyrics.offset_ms) || 0) / 1000;
    const local = Number((lane && lane.offset_ms) || 0) / 1000;
    return Math.max(0, Number(line.time) + global + local);
  }

  drawLyricsLane(ctx) {
    const width = this.width;
    const lanes = this.lyricLanes();
    const totalHeight = this.lyricsHeight();

    // 每条歌词轨单独一层背景
    const laneCount = Math.max(1, lanes.length);
    for (let index = 0; index < laneCount; index += 1) {
      const top = RULER_H + index * LYRIC_LANE_H;
      ctx.fillStyle = index % 2 === 0 ? "#121619" : "#111518";
      ctx.fillRect(0, top, width, LYRIC_LANE_H);
      ctx.strokeStyle = "#262d32";
      ctx.beginPath();
      ctx.moveTo(0, top + LYRIC_LANE_H - 0.5);
      ctx.lineTo(width, top + LYRIC_LANE_H - 0.5);
      ctx.stroke();
    }

    if (!lanes.length) {
      ctx.font = "10.5px 'Inter', 'Microsoft YaHei', sans-serif";
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.fillStyle = "#4d5a63";
      ctx.fillText(
        "双击此处导入或添加歌词（支持 LRC / SRT / KRC / QRC / TXT）",
        10,
        RULER_H + totalHeight / 2,
      );
      return;
    }

    const palette = {
      original: { fill: "rgba(251, 191, 36, 0.10)", active: "rgba(251, 191, 36, 0.28)", stroke: "rgba(251, 191, 36, 0.32)", activeStroke: "rgba(251, 191, 36, 0.9)", text: "#cdbd85", activeText: "#fde68a" },
      translation: { fill: "rgba(34, 211, 238, 0.09)", active: "rgba(34, 211, 238, 0.26)", stroke: "rgba(34, 211, 238, 0.3)", activeStroke: "rgba(34, 211, 238, 0.9)", text: "#8fd8e4", activeText: "#d9f7fc" },
      transliteration: { fill: "rgba(167, 139, 250, 0.10)", active: "rgba(167, 139, 250, 0.28)", stroke: "rgba(167, 139, 250, 0.32)", activeStroke: "rgba(167, 139, 250, 0.9)", text: "#b8a6f5", activeText: "#e6ddff" },
      custom: { fill: "rgba(96, 165, 250, 0.10)", active: "rgba(96, 165, 250, 0.26)", stroke: "rgba(96, 165, 250, 0.3)", activeStroke: "rgba(96, 165, 250, 0.9)", text: "#9dc0f5", activeText: "#dbeafe" },
    };

    ctx.font = "10.5px 'Inter', 'Microsoft YaHei', sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    lanes.forEach((lane, laneIndex) => {
      const top = RULER_H + laneIndex * LYRIC_LANE_H;
      const height = LYRIC_LANE_H;
      const lines = Array.isArray(lane.lines) ? lane.lines : [];
      const colors = palette[lane.kind] || palette.custom;
      lines.forEach((line, index) => {
        if (line.time === null || line.time === undefined) return;
        const time = this.lyricsTime(lane, line);
        const x = this.timeToX(time);
        if (x < -300 || x > width + 300) return;
        let nextTime = time + 4;
        for (let next = index + 1; next < lines.length; next += 1) {
          const value = lines[next].time;
          if (value !== null && value !== undefined) {
            nextTime = this.lyricsTime(lane, lines[next]);
            break;
          }
        }
        const span = Math.max(24, this.timeToX(nextTime) - x - 4);
        const chipWidth = Math.min(Math.max(36, ctx.measureText(line.text).width + 12), span, 420);
        const selected = this.state.selectedLyric
          && this.state.selectedLyric.lane === laneIndex
          && this.state.selectedLyric.index === index;
        roundRect(ctx, x + 1, top + 5, chipWidth, height - 10, 3);
        ctx.fillStyle = selected ? colors.active : colors.fill;
        ctx.fill();
        ctx.strokeStyle = selected ? colors.activeStroke : colors.stroke;
        ctx.stroke();
        ctx.save();
        roundRect(ctx, x + 1, top + 5, chipWidth, height - 10, 3);
        ctx.clip();
        ctx.fillStyle = selected ? colors.activeText : colors.text;
        ctx.fillText(line.text, x + 6, top + height / 2);
        ctx.restore();
      });
    });
  }

  formatRulerTime(seconds, step) {
    const total = Math.max(0, seconds);
    const minutes = Math.floor(total / 60);
    const secs = total % 60;
    if (step < 0.1) return `${minutes}:${secs.toFixed(3).padStart(6, "0")}`;
    if (step < 1) return `${minutes}:${secs.toFixed(2).padStart(5, "0")}`;
    return `${minutes}:${String(Math.floor(secs)).padStart(2, "0")}`;
  }

  // 当前视口内片段对应的素材时间范围
  visibleSrcRange(clip) {
    const inTime = clip.src_in + (this.xToTime(0) - clip.start);
    const outTime = clip.src_in + (this.xToTime(this.width) - clip.start);
    return {
      start: Math.max(clip.src_in, Math.min(inTime, outTime)),
      end: Math.min(clip.src_out, Math.max(inTime, outTime)),
    };
  }

  sampleEntry(asset, srcStart, srcEnd) {
    if (!asset || srcEnd <= srcStart) return null;
    const rate = Number(asset.sample_rate) || 48000;
    if (this.state.pxPerSec < rate * 0.9) return null;
    let entry = sampleCache.get(asset.id);
    if (!entry) {
      entry = { loaded: false, failed: false, pending: false, start: 0, rate, values: [] };
      sampleCache.set(asset.id, entry);
    }
    if (entry.failed) return null;
    const covered = entry.loaded
      && srcStart >= entry.start - 1e-6
      && srcEnd <= entry.start + entry.values.length / entry.rate + 1e-6;
    if (!covered && !entry.pending) {
      entry.pending = true;
      const pad = 0.15;
      const start = Math.max(0, srcStart - pad);
      const duration = Number(asset.duration) || srcEnd + pad;
      // 接口单次最多返回 1 秒，窗口过大时截断
      const end = Math.min(duration, srcEnd + pad, start + 1.0);
      fetch(`/api/assets/${asset.id}/samples?start=${start.toFixed(6)}&end=${end.toFixed(6)}`)
        .then((response) => response.json())
        .then((data) => {
          entry.start = Number(data.start) || 0;
          entry.rate = Number(data.rate) || rate;
          entry.values = Array.isArray(data.values) ? data.values : [];
          entry.loaded = true;
          entry.pending = false;
          this.draw();
        })
        .catch(() => {
          entry.failed = true;
          entry.pending = false;
        });
    }
    return entry;
  }

  drawSampleCurve(ctx, clip, asset, entry, x0, x1, top, height) {
    if (!entry.loaded || !entry.values.length) return;
    const rate = entry.rate;
    // 只绘制可见范围内的采样，避免深度放大时遍历整段素材
    const visibleIn = Math.max(clip.src_in, clip.src_in + (this.xToTime(0) - clip.start));
    const visibleOut = Math.min(clip.src_out, clip.src_in + (this.xToTime(this.width) - clip.start));
    if (visibleOut <= visibleIn) return;
    const first = Math.max(0, Math.floor((visibleIn - entry.start) * rate) - 1);
    const last = Math.min(
      entry.values.length,
      Math.ceil((visibleOut - entry.start) * rate) + 1,
    );
    if (last <= first) return;
    const spacing = this.state.pxPerSec / rate;
    const overrides = this.state.sampleOverrides;
    ctx.save();
    roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
    ctx.clip();
    ctx.strokeStyle = "rgba(34, 211, 238, 0.92)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let started = false;
    for (let index = first; index < last; index += 1) {
      const srcTime = entry.start + index / rate;
      const key = `${asset.id}:${index}`;
      const value = overrides && overrides.has(key) ? overrides.get(key) : entry.values[index];
      const x = this.timeToX(clip.start + srcTime - clip.src_in);
      const y = top + height / 2 - clampX(value, -1, 1) * (height / 2 - 3);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    if (spacing >= 4) {
      for (let index = first; index < last; index += 1) {
        const srcTime = entry.start + index / rate;
        const key = `${asset.id}:${index}`;
        const value = overrides && overrides.has(key) ? overrides.get(key) : entry.values[index];
        const x = this.timeToX(clip.start + srcTime - clip.src_in);
        const y = top + height / 2 - clampX(value, -1, 1) * (height / 2 - 3);
        ctx.beginPath();
        ctx.arc(x, y, 2.0, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(34, 211, 238, 0.95)";
        ctx.fill();
      }
    }
    ctx.restore();
  }

  spectrumEntry(asset) {
    if (!asset) return null;
    const width = spectrumWidth(asset);
    const key = `${asset.id}:${width}`;
    let entry = spectrumCache.get(key);
    if (!entry) {
      const img = new Image();
      entry = { img, loaded: false, failed: false };
      img.onload = () => {
        entry.loaded = true;
        this.draw();
      };
      img.onerror = () => {
        entry.failed = true;
      };
      img.src = `/api/assets/${asset.id}/spectrum?width=${width}&height=240`;
      spectrumCache.set(key, entry);
    }
    return entry;
  }

  drawClip(ctx, clip, trackTop, trackIndex, dim) {
    const state = this.state;
    const pxPerSec = state.pxPerSec;
    const length = clip.src_out - clip.src_in;
    const x0 = this.timeToX(clip.start);
    const x1 = this.timeToX(clip.start + length);
    if (x1 < -20 || x0 > this.width + 20) return;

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
    ctx.stroke();

    // 波形 / 频谱
    const asset = state.assetMap.get(clip.asset_id);
    const detail = state.detailPeaks ? state.detailPeaks.get(clip.asset_id) : null;
    const coarse = asset && asset.peaks && asset.peaks.length;
    const fine = detail && detail.peaks && detail.peaks.length;
    const spectrum = state.spectralView ? this.spectrumEntry(asset) : null;
    const spectrumReady = Boolean(spectrum && spectrum.loaded && Number(asset.duration) > 0);
    const sampleRange = this.visibleSrcRange(clip);
    const sampleEntry = this.sampleEntry(asset, sampleRange.start, sampleRange.end);
    const sampleSpacing = asset
      ? this.state.pxPerSec / (Number(asset.sample_rate) || 48000)
      : 0;
    // 采样点已经能明显分开时，只画采样曲线，避免和轮廓叠在一起显得很粗
    const sampleView = Boolean(sampleEntry && sampleEntry.loaded && sampleSpacing >= 4);
    if (spectrumReady) {
      const duration = Number(asset.duration) || 0;
      if (duration > 0) {
        ctx.save();
        roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
        ctx.clip();

        const img = spectrum.img;
        const sx = clampX(
          (clip.src_in / duration) * img.width,
          0,
          Math.max(0, img.width - 1),
        );
        const sw = Math.max(1, ((clip.src_out - clip.src_in) / duration) * img.width);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(
          img,
          sx, 0, Math.min(sw, img.width - sx), img.height,
          x0, top, x1 - x0, height,
        );

        // 淡入淡出示意
        const fadeIn = Math.min(clip.fade_in || 0, length);
        const fadeOut = Math.min(clip.fade_out || 0, length);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
        if (fadeIn > 0.01) {
          ctx.beginPath();
          ctx.moveTo(x0, top + height);
          ctx.lineTo(x0 + fadeIn * pxPerSec, top);
          ctx.stroke();
        }
        if (fadeOut > 0.01) {
          ctx.beginPath();
          ctx.moveTo(x1 - fadeOut * pxPerSec, top);
          ctx.lineTo(x1, top + height);
          ctx.stroke();
        }
        ctx.restore();
      }
    } else if (!sampleView && (fine || coarse)) {
      ctx.save();
      roundRect(ctx, x0, top, Math.max(2, x1 - x0), height, 4);
      ctx.clip();

      const peaks = coarse ? asset.peaks : [];
      const peaksPerSec = asset.peaks_per_sec || 300;
      const centerY = top + height / 2;
      const half = height / 2 - 5;
      const startX = Math.max(0, Math.floor(x0));
      const endX = Math.min(this.width, Math.ceil(x1));

      const color = selected ? "rgba(34, 211, 238, 0.78)" : "rgba(126, 160, 172, 0.55)";
      // 只要拿到细节峰值就用连续轮廓绘制，避免放大时突然切换成另一种视图
      const points = [];
      if (fine) {
        const span = detail.end - detail.start;
        const rate = detail.peaks.length / span;
        const from = Math.max(0, Math.floor((this.xToTime(startX) - detail.start) * rate));
        const to = Math.min(detail.peaks.length, Math.ceil((this.xToTime(endX) - detail.start) * rate));
        for (let i = from; i < to; i += 1) {
          const seconds = detail.start + i / rate;
          if (seconds < clip.src_in || seconds > clip.src_in + length) continue;
          points.push([seconds, Math.max(0, detail.peaks[i]) * half]);
        }
      }

      if (points.length > 1) {
        // 高倍缩放：画连续波形轮廓
        ctx.fillStyle = color;
        ctx.beginPath();
        for (let i = 0; i < points.length; i += 1) {
          const x = this.timeToX(points[i][0]);
          const y = centerY - points[i][1];
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let i = points.length - 1; i >= 0; i -= 1) {
          ctx.lineTo(this.timeToX(points[i][0]), centerY + points[i][1]);
        }
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillStyle = color;
        for (let x = startX; x < endX; x += 1) {
          const seconds = clip.src_in + (x - x0) / pxPerSec;
          const index = Math.floor(seconds * peaksPerSec);
          if (index < 0 || index >= peaks.length) continue;
          const amplitude = peaks[index] * half;
          if (amplitude <= 0.1) continue;
          ctx.fillRect(x, centerY - amplitude, 1, amplitude * 2);
        }
      }

      // 淡入淡出示意
      const fadeIn = Math.min(clip.fade_in || 0, length);
      const fadeOut = Math.min(clip.fade_out || 0, length);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
      if (fadeIn > 0.01) {
        ctx.beginPath();
        ctx.moveTo(x0, top + height);
        ctx.lineTo(x0 + fadeIn * pxPerSec, top);
        ctx.stroke();
      }
      if (fadeOut > 0.01) {
        ctx.beginPath();
        ctx.moveTo(x1 - fadeOut * pxPerSec, top);
        ctx.lineTo(x1, top + height);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 采样级视图：深度放大后绘制逐采样曲线并可拖动采样点
    if (sampleEntry && sampleEntry.loaded) {
      this.drawSampleCurve(ctx, clip, asset, sampleEntry, x0, x1, top, height);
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
      ctx.fillText(clip.name, Math.max(6, x0 + 7), top + 5, Math.max(20, x1 - x0 - 14));
      ctx.restore();
    }

    // 选中时显示裁剪把手
    if (selected) {
      // 音量包络折线与控制点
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
            const px = x0 + point.t * pxPerSec;
            const py = this.envelopeY(trackIndex, point.gain);
            if (index === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.stroke();

          ctx.fillStyle = "#f472b6";
          points.forEach((point) => {
            const px = x0 + point.t * pxPerSec;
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

      // 淡入淡出把手（顶部圆点，拖动调整长度）
      const fadeIn = Math.min(clip.fade_in || 0, length);
      const fadeOut = Math.min(clip.fade_out || 0, length);
      const handleY = top + 6;
      const handles = [
        clampX(x0 + fadeIn * pxPerSec, x0 + 4, x1 - 4),
        clampX(x1 - fadeOut * pxPerSec, x0 + 4, x1 - 4),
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

  // 采样级命中：返回离鼠标最近的采样点；只有在放大到采样可分辨时才启用
  sampleHit(clip, track, trackIndex, asset, x, y) {
    if (!asset) return null;
    const range = this.visibleSrcRange(clip);
    const entry = this.sampleEntry(asset, range.start, range.end);
    if (!entry || !entry.loaded || !entry.values.length) return null;
    const rate = entry.rate;
    const spacing = this.state.pxPerSec / rate;
    if (spacing < 1.0) return null;
    const srcTime = clip.src_in + (this.xToTime(x) - clip.start);
    if (srcTime < clip.src_in - 1e-6 || srcTime > clip.src_out + 1e-6) return null;
    const index = Math.round((srcTime - entry.start) * rate);
    if (index < 0 || index >= entry.values.length) return null;
    const sampleTime = entry.start + index / rate;
    const top = RULER_H + this.lyricsHeight() + trackIndex * TRACK_H + 8;
    const height = TRACK_H - 16;
    const overrides = this.state.sampleOverrides;
    const key = `${asset.id}:${index}`;
    const value = overrides && overrides.has(key) ? overrides.get(key) : entry.values[index];
    const px = this.timeToX(clip.start + sampleTime - clip.src_in);
    const py = top + height / 2 - clampX(value, -1, 1) * (height / 2 - 3);
    const radius = Math.max(4, spacing / 2);
    if (Math.abs(x - px) <= radius && Math.abs(y - py) <= 9) {
      return {
        type: "sample",
        clip,
        track,
        trackIndex,
        asset,
        entry,
        index,
        srcTime: sampleTime,
        value,
      };
    }
    return null;
  }

  hitTest(x, y) {
    if (y < RULER_H) {
      const time = this.xToTime(x);
      let nearest = null;
      let best = 6;
      for (const marker of this.state.markers || []) {
        const distance = Math.abs(this.timeToX(marker.time) - x);
        if (distance <= best) {
          nearest = marker;
          best = distance;
        }
      }
      if (nearest) return { type: "marker", marker: nearest, time };
      return { type: "ruler", time };
    }
    if (y < RULER_H + this.lyricsHeight()) {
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
        const x0 = this.timeToX(this.lyricsTime(lane, line));
        let nextTime = this.lyricsTime(lane, line) + 4;
        for (let next = index + 1; next < lines.length; next += 1) {
          const value = lines[next].time;
          if (value !== null && value !== undefined) {
            nextTime = this.lyricsTime(lane, lines[next]);
            break;
          }
        }
        const x1 = Math.max(x0 + 36, this.timeToX(nextTime) - 4);
        if (x >= x0 - 2 && x <= x1) {
          return {
            type: "lyric",
            lane: laneIndex,
            index,
            line,
            time,
          };
        }
      }
      return { type: "lyricLane", lane: laneIndex, time };
    }
    const trackIndex = this.trackIndexAt(y);
    if (trackIndex === null) return null;
    const track = this.state.tracks[trackIndex];
    const top = RULER_H + this.lyricsHeight() + trackIndex * TRACK_H + 8;

    for (let index = track.clips.length - 1; index >= 0; index -= 1) {
      const clip = track.clips[index];
      const length = clip.src_out - clip.src_in;
      const x0 = this.timeToX(clip.start);
      const x1 = this.timeToX(clip.start + length);
      if (x >= x0 - 4 && x <= x1 + 4) {
        // 采样级视图：优先命中波形曲线上的单个采样点，便于上下拖动改值
        const asset = this.state.assetMap ? this.state.assetMap.get(clip.asset_id) : null;
        const sample = this.sampleHit(clip, track, trackIndex, asset, x, y);
        if (sample) return sample;
        if (this.state.selectedIds.has(clip.id)) {
          const fadeIn = Math.min(clip.fade_in || 0, length);
          const fadeOut = Math.min(clip.fade_out || 0, length);
          const hIn = clampX(x0 + fadeIn * this.state.pxPerSec, x0 + 4, x1 - 4);
          const hOut = clampX(x1 - fadeOut * this.state.pxPerSec, x0 + 4, x1 - 4);
          const nearHandle = Math.abs(y - (top + 6)) <= 8;
          if (nearHandle && Math.abs(x - hIn) <= 6) {
            return { type: "clip", clip, track, trackIndex, fade: "in", time: this.xToTime(x) };
          }
          if (nearHandle && Math.abs(x - hOut) <= 6) {
            return { type: "clip", clip, track, trackIndex, fade: "out", time: this.xToTime(x) };
          }
          // 包络控制点优先于片段主体，方便拖动调整
          if (Array.isArray(clip.envelope) && clip.envelope.length) {
            for (let envIndex = clip.envelope.length - 1; envIndex >= 0; envIndex -= 1) {
              const point = clip.envelope[envIndex];
              if (point.t > length + 1e-6) continue;
              const px = x0 + point.t * this.state.pxPerSec;
              const py = this.envelopeY(trackIndex, point.gain);
              if (Math.abs(x - px) <= 6 && Math.abs(y - py) <= 6) {
                return {
                  type: "clip",
                  clip,
                  track,
                  trackIndex,
                  envelope: envIndex,
                  time: this.xToTime(x),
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
