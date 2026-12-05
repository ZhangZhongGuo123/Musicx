// 时间线画布：负责坐标换算、绘制与命中测试
export const RULER_H = 28;
export const LYRICS_H = 34;
export const TRACK_H = 72;

const TRACK_COLORS = ["#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24", "#34d399", "#fb7185"];

// 频谱视图：按素材缓存整段频谱图，绘制片段时按 src_in/src_out 裁切
const spectrumCache = new Map();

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

  layout() {
    const width = Math.max(1, this.scrollEl.clientWidth);
    const trackCount = Math.max(1, this.state.tracks.length);
    // 画布至少铺满工作区，轨道下方的空白区域也能接收框选
    const height = Math.max(
      RULER_H + LYRICS_H + trackCount * TRACK_H,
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

    const contentSeconds = Math.max(
      this.state.viewDuration || 30,
      width / this.state.pxPerSec
    );
    this.innerEl.style.width = `${Math.ceil(contentSeconds * this.state.pxPerSec)}px`;
    this.innerEl.style.height = `${height}px`;
  }

  resize() {
    this.layout();
    this.draw();
  }

  timeToX(seconds) {
    return seconds * this.state.pxPerSec - this.scrollEl.scrollLeft;
  }

  xToTime(x) {
    return (x + this.scrollEl.scrollLeft) / this.state.pxPerSec;
  }

  trackIndexAt(y) {
    if (y < RULER_H + LYRICS_H) return null;
    const index = Math.floor((y - RULER_H - LYRICS_H) / TRACK_H);
    return index >= 0 && index < this.state.tracks.length ? index : null;
  }

  // 音量包络的纵向坐标：0 在片段底部，2（200%）在顶部
  envelopeY(trackIndex, gain) {
    const top = RULER_H + LYRICS_H + trackIndex * TRACK_H + 8;
    const height = TRACK_H - 16;
    const value = Math.max(0, Math.min(2, Number(gain) || 0));
    return top + height - 5 - (value / 2) * (height - 10);
  }

  envelopeGain(trackIndex, y) {
    const top = RULER_H + LYRICS_H + trackIndex * TRACK_H + 8;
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
      const y = RULER_H + LYRICS_H + index * TRACK_H;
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
      const top = RULER_H + LYRICS_H + index * TRACK_H;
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
        RULER_H + LYRICS_H + (Math.max(1, state.tracks.length) * TRACK_H) / 2
      );
      ctx.textAlign = "left";
    }

    // 拖放预览：高亮目标轨道并画出落点幽灵片段
    if (state.dropPreview) {
      const { trackIndex, start, duration } = state.dropPreview;
      if (trackIndex >= 0 && trackIndex < state.tracks.length) {
        const top = RULER_H + LYRICS_H + trackIndex * TRACK_H;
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

  lyricsTime(line) {
    const offset = Number((this.state.lyrics && this.state.lyrics.offset_ms) || 0) / 1000;
    return Math.max(0, Number(line.time) + offset);
  }

  drawLyricsLane(ctx) {
    const width = this.width;
    const top = RULER_H;
    const height = LYRICS_H;
    ctx.fillStyle = "#121619";
    ctx.fillRect(0, top, width, height);
    ctx.strokeStyle = "#262d32";
    ctx.beginPath();
    ctx.moveTo(0, top + height - 0.5);
    ctx.lineTo(width, top + height - 0.5);
    ctx.stroke();

    const lyrics = this.state.lyrics || {};
    const lines = Array.isArray(lyrics.lines) ? lyrics.lines : [];
    ctx.font = "10.5px 'Inter', 'Microsoft YaHei', sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    if (!lines.length) {
      ctx.fillStyle = "#4d5a63";
      ctx.fillText("双击此处导入或添加歌词（支持 LRC / SRT / KRC / QRC / TXT）", 10, top + height / 2);
      return;
    }

    lines.forEach((line, index) => {
      if (line.time === null || line.time === undefined) return;
      const time = this.lyricsTime(line);
      const x = this.timeToX(time);
      if (x < -300 || x > width + 300) return;
      let nextTime = time + 4;
      for (let next = index + 1; next < lines.length; next += 1) {
        const value = lines[next].time;
        if (value !== null && value !== undefined) {
          nextTime = this.lyricsTime(lines[next]);
          break;
        }
      }
      const span = Math.max(24, this.timeToX(nextTime) - x - 4);
      const chipWidth = Math.min(Math.max(36, ctx.measureText(line.text).width + 12), span, 420);
      const selected = this.state.selectedLyricIndex === index;
      roundRect(ctx, x + 1, top + 5, chipWidth, height - 10, 3);
      ctx.fillStyle = selected ? "rgba(251, 191, 36, 0.26)" : "rgba(251, 191, 36, 0.10)";
      ctx.fill();
      ctx.strokeStyle = selected ? "rgba(251, 191, 36, 0.9)" : "rgba(251, 191, 36, 0.32)";
      ctx.stroke();
      ctx.save();
      roundRect(ctx, x + 1, top + 5, chipWidth, height - 10, 3);
      ctx.clip();
      ctx.fillStyle = selected ? "#fde68a" : "#cdbd85";
      ctx.fillText(line.text, x + 6, top + height / 2);
      ctx.restore();
    });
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
    } else if (fine || coarse) {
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
      const detailed = Boolean(fine) && pxPerSec >= 8000;
      const sampleRate = asset && asset.sample_rate ? asset.sample_rate : 44100;
      const pxPerSample = pxPerSec / sampleRate;

      if (detailed) {
        // 高倍缩放：画连续波形轮廓，足够放大时再标出采样点
        const span = detail.end - detail.start;
        const rate = detail.peaks.length / span;
        const from = Math.max(0, Math.floor((this.xToTime(startX) - detail.start) * rate));
        const to = Math.min(detail.peaks.length, Math.ceil((this.xToTime(endX) - detail.start) * rate));
        const points = [];
        for (let i = from; i < to; i += 1) {
          const seconds = detail.start + i / rate;
          if (seconds < clip.src_in || seconds > clip.src_in + length) continue;
          points.push([seconds, Math.max(0, detail.peaks[i]) * half]);
        }
        if (points.length > 1) {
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

          if (pxPerSample >= 1.8) {
            for (let i = 0; i < points.length; i += 1) {
              const x = this.timeToX(points[i][0]);
              if (x < -2 || x > this.width + 2) continue;
              ctx.fillRect(x - 0.75, centerY - points[i][1], 1.5, 1.5);
              ctx.fillRect(x - 0.75, centerY + points[i][1] - 1.5, 1.5, 1.5);
            }
          }
        }
      } else {
        ctx.fillStyle = color;
        for (let x = startX; x < endX; x += 1) {
          const seconds = clip.src_in + (x - x0) / pxPerSec;
          let amplitude = -1;
          if (fine) {
            const span = detail.end - detail.start;
            if (span > 0 && seconds >= detail.start && seconds <= detail.end) {
              const index = Math.min(
                detail.peaks.length - 1,
                Math.max(0, Math.floor((seconds - detail.start) / span * detail.peaks.length))
              );
              amplitude = detail.peaks[index] * half;
            }
          }
          if (amplitude < 0) {
            const index = Math.floor(seconds * peaksPerSec);
            if (index < 0 || index >= peaks.length) continue;
            amplitude = peaks[index] * half;
          }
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
    if (y < RULER_H + LYRICS_H) {
      const lyrics = this.state.lyrics || {};
      const lines = Array.isArray(lyrics.lines) ? lyrics.lines : [];
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (line.time === null || line.time === undefined) continue;
        const x0 = this.timeToX(this.lyricsTime(line));
        let nextTime = this.lyricsTime(line) + 4;
        for (let next = index + 1; next < lines.length; next += 1) {
          const value = lines[next].time;
          if (value !== null && value !== undefined) {
            nextTime = this.lyricsTime(lines[next]);
            break;
          }
        }
        const x1 = Math.max(x0 + 36, this.timeToX(nextTime) - 4);
        if (x >= x0 - 2 && x <= x1) {
          return { type: "lyric", index, line, time: this.xToTime(x) };
        }
      }
      return { type: "lyricLane", time: this.xToTime(x) };
    }
    const trackIndex = this.trackIndexAt(y);
    if (trackIndex === null) return null;
    const track = this.state.tracks[trackIndex];
    const top = RULER_H + LYRICS_H + trackIndex * TRACK_H + 8;

    for (let index = track.clips.length - 1; index >= 0; index -= 1) {
      const clip = track.clips[index];
      const length = clip.src_out - clip.src_in;
      const x0 = this.timeToX(clip.start);
      const x1 = this.timeToX(clip.start + length);
      if (x >= x0 - 4 && x <= x1 + 4) {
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
