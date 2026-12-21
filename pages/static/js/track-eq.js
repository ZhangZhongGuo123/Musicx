import { AUDIO_SPEC, clampValue, eqBandStages, trackEqBands } from "./audio-spec.js";
import { TRACK_EQ_COLORS } from "./app-state.js";
import { accentColor, accentRgba } from "./theme.js";


const tr = (text) => (window.MusicxI18n ? window.MusicxI18n.t(text) : text);
const PAD_X = 12;
const PAD_Y = 12;
// 响应曲线与控制点之间的最小 Q：Q 越小曲线越宽，避免除零与极端形状
const MIN_Q = 0.05;
// 频谱显示动态范围（dBFS）。与 4096 点 FFT 搭配，20 Hz–20 kHz 全覆盖。
const SPECTRUM_DB_FLOOR = -96;
const SPECTRUM_DB_TOP = 0;


export function formatBandsGain(value) {
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}`;
}


function clampFreqForRate(freq, sampleRate) {
  // 双线性变换在奈奎斯特附近会失真，限制在 0.49 × 采样率以内
  return clampValue(Number(freq) || 1000, 10, Math.max(10, sampleRate * 0.49));
}


// RBJ 双二阶系数（与 Web Audio BiquadFilterNode 相同）。
// 低架 / 高架按 Web Audio 规范使用固定斜率 S=1（Q 不参与搁架滤波），
// 峰值滤波的 alpha = sin(w0) / (2Q)。
export function eqBandCoefficients(band, sampleRate = 48000) {
  const sr = Math.max(8000, Number(sampleRate) || 48000);
  const freq = clampFreqForRate(band && band.freq, sr);
  const gain = Number(band && band.gain) || 0;
  const q = Math.max(MIN_Q, Number(band && band.q) || 1);
  const type = band && band.type;
  const A = Math.pow(10, gain / 40);
  const w0 = (2 * Math.PI * freq) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * q);
  let b0;
  let b1;
  let b2;
  let a0;
  let a1;
  let a2;

  if (type === "lowshelf") {
    const alpha = (sin / 2) * Math.SQRT2;
    const sqrtA = Math.sqrt(A);
    b0 = A * ((A + 1) - (A - 1) * cos + 2 * sqrtA * alpha);
    b1 = 2 * A * ((A - 1) - (A + 1) * cos);
    b2 = A * ((A + 1) - (A - 1) * cos - 2 * sqrtA * alpha);
    a0 = (A + 1) + (A - 1) * cos + 2 * sqrtA * alpha;
    a1 = -2 * ((A - 1) + (A + 1) * cos);
    a2 = (A + 1) + (A - 1) * cos - 2 * sqrtA * alpha;
  } else if (type === "highshelf") {
    const alpha = (sin / 2) * Math.SQRT2;
    const sqrtA = Math.sqrt(A);
    b0 = A * ((A + 1) + (A - 1) * cos + 2 * sqrtA * alpha);
    b1 = -2 * A * ((A - 1) + (A + 1) * cos);
    b2 = A * ((A + 1) + (A - 1) * cos - 2 * sqrtA * alpha);
    a0 = (A + 1) - (A - 1) * cos + 2 * sqrtA * alpha;
    a1 = 2 * ((A - 1) - (A + 1) * cos);
    a2 = (A + 1) - (A - 1) * cos - 2 * sqrtA * alpha;
  } else if (type === "lowpass") {
    b0 = (1 - cos) / 2;
    b1 = 1 - cos;
    b2 = (1 - cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else if (type === "highpass") {
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = (1 + cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else if (type === "bandpass") {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else if (type === "notch") {
    b0 = 1;
    b1 = -2 * cos;
    b2 = 1;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else {
    b0 = 1 + alpha * A;
    b1 = -2 * cos;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cos;
    a2 = 1 - alpha / A;
  }

  const inv = 1 / a0;
  return {
    b0: b0 * inv,
    b1: b1 * inv,
    b2: b2 * inv,
    a1: a1 * inv,
    a2: a2 * inv,
  };
}


function magnitudeDb(coeffs, freq, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  const numRe = coeffs.b0 + coeffs.b1 * cos1 + coeffs.b2 * cos2;
  const numIm = -(coeffs.b1 * sin1 + coeffs.b2 * sin2);
  const denRe = 1 + coeffs.a1 * cos1 + coeffs.a2 * cos2;
  const denIm = -(coeffs.a1 * sin1 + coeffs.a2 * sin2);
  const num = Math.hypot(numRe, numIm);
  const den = Math.hypot(denRe, denIm);
  if (den < 1e-12) return 0;
  return 20 * Math.log10(Math.max(num / den, 1e-9));
}


// 单个频段在指定频率上的真实幅频响应（dB）。默认按 48 kHz 计算。
export function eqBandResponse(band, freq, sampleRate = 48000) {
  const sr = Math.max(8000, Number(sampleRate) || 48000);
  const sampleFreq = clampValue(Number(freq) || 0, 0, sr / 2);
  const response = eqBandStages(band).reduce(
    (total, stage) => total + magnitudeDb(eqBandCoefficients(stage, sr), sampleFreq, sr),
    0,
  );
  return Math.round(response * 1e6) / 1e6;
}


// 多个频段级联 = 各频段 dB 相加（各段是串联的线性滤波器）
export function eqBandsResponse(bands, freq, sampleRate = 48000) {
  const sr = Math.max(8000, Number(sampleRate) || 48000);
  const f = clampValue(Number(freq) || 0, 0, sr / 2);
  let total = 0;
  for (const band of bands || []) {
    total += eqBandResponse(band, f, sr);
  }
  return total;
}


export function frequencyToX(freq, width, spec = AUDIO_SPEC.track_eq, padX = PAD_X) {
  const [freqMin, freqMax] = spec.freq_range;
  return padX + (Math.log(freq / freqMin) / Math.log(freqMax / freqMin)) * (width - padX * 2);
}


export function xToFrequency(x, width, spec = AUDIO_SPEC.track_eq, padX = PAD_X) {
  const [freqMin, freqMax] = spec.freq_range;
  const ratio = clampValue((x - padX) / Math.max(1, width - padX * 2), 0, 1);
  return freqMin * Math.pow(freqMax / freqMin, ratio);
}


export function gainToY(gain, height, spec = AUDIO_SPEC.track_eq, padY = PAD_Y) {
  const [, gainMax] = spec.gain_range;
  return height / 2 - (clampValue(gain, ...spec.gain_range) / gainMax) * (height / 2 - padY);
}


export function moveEqBand(band, x, y, width, height, spec = AUDIO_SPEC.track_eq) {
  const [freqMin, freqMax] = spec.freq_range;
  const [gainMin, gainMax] = spec.gain_range;
  const gain = ["lowshelf", "peaking", "highshelf"].includes(band.type)
    ? clampValue(
      ((height / 2 - y) / Math.max(1, height / 2 - PAD_Y)) * gainMax,
      gainMin,
      gainMax,
    )
    : 0;
  const ratio = clampValue((x - PAD_X) / Math.max(1, width - PAD_X * 2), 0, 1);
  return {
    ...band,
    freq: clampValue(freqMin * Math.pow(freqMax / freqMin, ratio), freqMin, freqMax),
    gain,
  };
}


export function nearestEqBand(
  bands,
  x,
  y,
  width,
  height,
  spec = AUDIO_SPEC.track_eq,
  includeGain = true,
) {
  let nearest = 0;
  let best = Infinity;
  (bands || []).forEach((band, index) => {
    const distance = Math.abs(frequencyToX(band.freq, width, spec) - x)
      + (includeGain ? Math.abs(gainToY(band.gain, height, spec) - y) * 0.12 : 0);
    if (distance < best) {
      best = distance;
      nearest = index;
    }
  });
  return nearest;
}


// 把 dBFS 浮点谱按对数频率轴重采样成每个像素一列：
// 低端（一个像素内不足一个 FFT bin）做线性插值，高端（一个像素跨多个 bin）取最大值，
// 这样 20 Hz–20 kHz 全频段都有连续曲线，不会出现 256 点 FFT 那种成片空白或尖峰漏采。
export function spectrumColumnDb(spectrum, xStart, xEnd, width, spec = AUDIO_SPEC.track_eq) {
  const data = spectrum && spectrum.data;
  if (!data || data.length < 2) return [];
  const fftSize = Math.max(2, Number(spectrum.fftSize) || data.length * 2);
  const sampleRate = Math.max(8000, Number(spectrum.sampleRate) || 48000);
  const binHz = sampleRate / fftSize;
  const [freqMin, freqMax] = spec.freq_range;
  const lastBin = data.length - 1;
  const valueAt = (bin) => {
    const raw = data[Math.max(0, Math.min(lastBin, bin))];
    return Number.isFinite(raw) ? raw : SPECTRUM_DB_FLOOR;
  };
  const columns = [];
  for (let x = xStart; x <= xEnd; x += 1) {
    const f0 = Math.max(freqMin, xToFrequency(x - 0.5, width, spec));
    const f1 = Math.min(freqMax, xToFrequency(x + 0.5, width, spec));
    if (f1 < binHz) {
      columns.push([x, SPECTRUM_DB_FLOOR]);
      continue;
    }
    const lo = Math.max(1, Math.ceil(Math.max(f0, binHz) / binHz));
    const hi = Math.min(lastBin, Math.floor(f1 / binHz));
    let db;
    if (hi >= lo) {
      db = -Infinity;
      for (let bin = lo; bin <= hi; bin += 1) {
        const value = data[bin];
        if (Number.isFinite(value) && value > db) db = value;
      }
      if (!Number.isFinite(db)) db = SPECTRUM_DB_FLOOR;
    } else {
      const bin = Math.max(1, Math.min(lastBin, ((f0 + f1) / 2) / binHz));
      const low = Math.floor(bin);
      const high = Math.min(lastBin, low + 1);
      const t = bin - low;
      db = valueAt(low) * (1 - t) + valueAt(high) * t;
    }
    columns.push([x, db]);
  }
  return columns;
}


export function createTrackEqController({
  state,
  api,
  player,
  setStatus,
  getElement = (id) => document.getElementById(id),
  view = typeof window === "undefined" ? null : window,
  ResizeObserverClass = typeof ResizeObserver === "undefined" ? null : ResizeObserver,
}) {
  let trackId = null;
  let bands = [];
  let saveTimer = null;
  let dirty = false;
  let dragBand = null;
  let hoverBand = null;
  let windowDrag = null;
  let spectrumFrame = null;
  let drawFrame = null;
  let pointerFrame = null;
  let queuedPointer = null;

  const dialog = getElement("trackEqDialog");
  const bandList = getElement("trackEqBands");
  const canvas = getElement("trackEqCanvas");

  const hexToRgba = (hex, alpha) => {
    const value = String(hex || "").replace("#", "");
    const full = value.length === 3
      ? value.split("").map((char) => char + char).join("")
      : value.padEnd(6, "0").slice(0, 6);
    const num = parseInt(full, 16);
    if (!Number.isFinite(num)) return accentRgba(alpha);
    return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
  };

  const formatFreq = (freq) => {
    if (freq >= 1000) {
      const k = freq / 1000;
      return `${k >= 10 ? k.toFixed(0) : (Math.abs(k - Math.round(k)) < 0.05 ? k.toFixed(0) : k.toFixed(1))}k`;
    }
    return String(Math.round(freq));
  };

  const normalizeBands = (raw) => trackEqBands({ eq: raw });
  const gainTypes = new Set(["lowshelf", "peaking", "highshelf"]);
  const qTypes = new Set(["peaking", "notch", "bandpass"]);
  const slopeTypes = new Set(["lowpass", "highpass"]);

  function ensurePosition() {
    if (!dialog || !view || dialog.classList.contains("hidden")) return;
    if (dialog.dataset.positioned !== "1") {
      const rect = dialog.getBoundingClientRect();
      const left = Math.max(
        8,
        Math.min(view.innerWidth - rect.width - 280, view.innerWidth - rect.width - 8),
      );
      dialog.style.left = `${left}px`;
      dialog.style.top = "72px";
      dialog.dataset.positioned = "1";
    }
    const rect = dialog.getBoundingClientRect();
    const maxLeft = Math.max(8, view.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, view.innerHeight - Math.min(rect.height, view.innerHeight) - 8);
    dialog.style.left = `${clampValue(rect.left, 8, maxLeft)}px`;
    dialog.style.top = `${clampValue(rect.top, 8, maxTop)}px`;
  }

  function updateBandCount() {
    const count = getElement("trackEqBandCount");
    const addButton = getElement("btnTrackEqAddBand");
    if (count) count.textContent = `${bands.length}/${AUDIO_SPEC.track_eq.max_bands}`;
    if (addButton) addButton.disabled = bands.length >= AUDIO_SPEC.track_eq.max_bands;
  }

  function updateControls(index) {
    if (!bandList || !bands[index]) return;
    const band = bands[index];
    const freqInput = bandList.querySelector(`[data-teq-freq="${index}"]`);
    if (freqInput) freqInput.value = Math.round(band.freq);
    const gainInput = bandList.querySelector(`[data-teq-gain="${index}"]`);
    if (gainInput) gainInput.value = band.gain;
    const gainValue = bandList.querySelector(`[data-teq-gainval="${index}"]`);
    if (gainValue) gainValue.textContent = formatBandsGain(band.gain);
    const qInput = bandList.querySelector(`[data-teq-q="${index}"]`);
    if (qInput) qInput.value = band.q;
    const slopeInput = bandList.querySelector(`[data-teq-slope="${index}"]`);
    if (slopeInput) slopeInput.value = String(band.slope);
  }

  function syncBandControlState(index) {
    if (!bandList || !bands[index]) return;
    const band = bands[index];
    const row = bandList.querySelector(`[data-teq-band="${index}"]`);
    if (row) row.dataset.kind = band.type;
    const gainInput = bandList.querySelector(`[data-teq-gain="${index}"]`);
    const qInput = bandList.querySelector(`[data-teq-q="${index}"]`);
    const slopeInput = bandList.querySelector(`[data-teq-slope="${index}"]`);
    const enabledButton = bandList.querySelector(`[data-teq-enabled="${index}"]`);
    const supportsGain = gainTypes.has(band.type);
    const supportsQ = qTypes.has(band.type);
    const gainField = gainInput?.closest(".teq-gain");
    const qField = qInput?.closest(".teq-q");
    const slopeField = slopeInput?.closest(".teq-slope");
    if (gainField) gainField.hidden = !supportsGain;
    if (qField) qField.hidden = !supportsQ;
    if (slopeField) slopeField.hidden = !slopeTypes.has(band.type);
    if (enabledButton) {
      enabledButton.classList.toggle("bypassed", !band.enabled);
      enabledButton.setAttribute("aria-pressed", String(band.enabled));
      enabledButton.title = band.enabled ? "旁通此频段" : "启用此频段";
      enabledButton.textContent = band.enabled ? "●" : "○";
    }
  }

  function updateBandControls() {
    bands.forEach((_, index) => {
      updateControls(index);
      syncBandControlState(index);
    });
    updateBandCount();
  }

  function changeBand(index, update) {
    if (!bands[index]) return;
    update(bands[index]);
    syncBandControlState(index);
    commitLocal();
    requestDraw();
    scheduleSave();
  }

  function addBand() {
    if (bands.length >= AUDIO_SPEC.track_eq.max_bands) return;
    bands.push({
      type: "peaking",
      freq: 1000,
      gain: 0,
      q: 1,
      enabled: true,
      slope: 24,
    });
    renderDialog();
    commitLocal();
    scheduleSave();
  }

  function removeBand(index) {
    if (bands.length <= AUDIO_SPEC.track_eq.bands.length || index < AUDIO_SPEC.track_eq.bands.length) {
      return;
    }
    bands.splice(index, 1);
    renderDialog();
    commitLocal();
    scheduleSave();
  }

  function draw() {
    if (!canvas || !view) return;
    const dpr = view.devicePixelRatio || 1;
    const width = canvas.clientWidth || 380;
    const height = canvas.clientHeight || 240;
    // 只有在尺寸变化时才重设画布，避免实时频谱每帧重建导致闪烁
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const spec = AUDIO_SPEC.track_eq;
    const [fMin, fMax] = spec.freq_range;
    const [, gainMax] = spec.gain_range;
    const gainMin = spec.gain_range[0];
    const px = (freq) => frequencyToX(freq, width, spec);
    const py = (db) => gainToY(db, height, spec);
    const zeroY = py(0);
    const sampleRate = (player.ctx && player.ctx.sampleRate) || 48000;

    // 背景渐变：上亮下暗，接近 Cubase Channel EQ 的深色面板
    const bg = ctx.createLinearGradient(0, 0, 0, height);
    bg.addColorStop(0, "#0b1115");
    bg.addColorStop(1, "#0d1418");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // 实时前级频谱（Cubase Channel EQ 的 Spectrum 视图）：播放时随声音变化
    const spectrum = typeof player.getSpectrum === "function"
      ? player.getSpectrum(trackId)
      : null;
    const bottom = height - PAD_Y;
    const top = PAD_Y;
    const usable = height - PAD_Y * 2;
    const spectrumKey = spectrum && spectrum.data ? spectrum : null;
    if (spectrumKey) {
      const xStart = Math.max(PAD_X, Math.floor(px(Math.max(fMin, 1))));
      const xEnd = Math.min(width - PAD_X, Math.ceil(px(Math.min(fMax, sampleRate / 2))));
      const columns = spectrumColumnDb(spectrumKey, xStart, xEnd, width, spec);
      if (columns.length > 1) {
        const dbToY = (db) => {
          const ratio = clampValue((db - SPECTRUM_DB_FLOOR) / (SPECTRUM_DB_TOP - SPECTRUM_DB_FLOOR), 0, 1);
          return bottom - ratio * usable * 0.92;
        };
        ctx.beginPath();
        ctx.moveTo(columns[0][0], bottom);
        for (const [x, db] of columns) {
          ctx.lineTo(x, dbToY(db));
        }
        ctx.lineTo(columns[columns.length - 1][0], bottom);
        ctx.closePath();
        const fill = ctx.createLinearGradient(0, top, 0, bottom);
        fill.addColorStop(0, accentRgba(0.30));
        fill.addColorStop(0.55, accentRgba(0.12));
        fill.addColorStop(1, accentRgba(0.02));
        ctx.fillStyle = fill;
        ctx.fill();

        ctx.beginPath();
        columns.forEach(([x, db], index) => {
          if (index === 0) ctx.moveTo(x, dbToY(db));
          else ctx.lineTo(x, dbToY(db));
        });
        ctx.strokeStyle = accentRgba(0.66);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    // 频谱图例 / 播放提示
    ctx.font = "9px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = spectrumKey ? accentRgba(0.72) : "rgba(125, 138, 148, 0.58)";
    ctx.fillText(
      tr(spectrumKey ? "前级频谱 · FFT 8192 · 20 Hz–20 kHz" : "播放后显示前级实时频谱"),
      PAD_X + 2,
      PAD_Y + 2,
    );

    // 水平 dB 网格与右侧刻度
    ctx.font = "9px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    [gainMax, gainMax / 2, -6, 0, 6, gainMin / 2, gainMin].forEach((db) => {
      if (db < gainMin || db > gainMax) return;
      const y = Math.round(py(db)) + 0.5;
      ctx.strokeStyle = db === 0 ? "rgba(255, 255, 255, 0.22)" : "rgba(255, 255, 255, 0.06)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD_X, y);
      ctx.lineTo(width - PAD_X, y);
      ctx.stroke();
      if (db === gainMax || db === gainMin || db === 0 || Math.abs(db) === 9) {
        ctx.fillStyle = db === 0 ? "rgba(210, 225, 235, 0.62)" : "rgba(125, 138, 148, 0.62)";
        ctx.fillText(`${db > 0 ? "+" : ""}${db}`, width - PAD_X - 3, y);
      }
    });

    // 对数频率网格与底部刻度
    const freqMarks = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    const majorMarks = new Set([20, 100, 1000, 10000, 20000]);
    freqMarks.forEach((freq) => {
      if (freq < fMin || freq > fMax) return;
      const x = Math.round(px(freq)) + 0.5;
      const major = majorMarks.has(freq);
      ctx.strokeStyle = major ? "rgba(255, 255, 255, 0.085)" : "rgba(255, 255, 255, 0.04)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, PAD_Y);
      ctx.lineTo(x, height - PAD_Y);
      ctx.stroke();
      if (major) {
        ctx.fillStyle = "rgba(160, 175, 185, 0.78)";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillText(formatFreq(freq), x, height - 2);
      } else {
        ctx.fillStyle = "rgba(125, 138, 148, 0.55)";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillText(formatFreq(freq), x, height - 2);
      }
    });

    // 计算各频段与总响应曲线：用与播放 / 导出一致的双二阶幅频响应，
    // 不再用高斯 / Sigmoid 近似（旧曲线在搁架段和 Q 较大时与真实听感不符）。
    // 曲线采样点跟画布宽度走（每像素约 1.5 点，最多 720 点），放大窗口也不出折角
    const steps = Math.round(clampValue(width * 1.5, 360, 720));
    const coeffs = bands.map((band) => (
      eqBandStages(band).map((stage) => eqBandCoefficients(stage, sampleRate))
    ));
    const totalCurve = [];
    const bandCurves = bands.map(() => []);
    const nyquist = sampleRate / 2;
    for (let index = 0; index <= steps; index += 1) {
      const freq = fMin * Math.pow(fMax / fMin, index / steps);
      const sampleFreq = Math.min(freq, nyquist * 0.999);
      const x = px(freq);
      let total = 0;
      coeffs.forEach((bandCoeffs, bandIndex) => {
        const response = bandCoeffs.reduce(
          (sum, bandCoeffsStage) => sum + magnitudeDb(bandCoeffsStage, sampleFreq, sampleRate),
          0,
        );
        total += response;
        bandCurves[bandIndex].push([x, py(response)]);
      });
      totalCurve.push([x, py(total)]);
    }

    // 总响应曲线下方填充
    ctx.beginPath();
    ctx.moveTo(totalCurve[0][0], zeroY);
    totalCurve.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(totalCurve[totalCurve.length - 1][0], zeroY);
    ctx.closePath();
    const fill = ctx.createLinearGradient(0, py(gainMax), 0, py(gainMin));
    fill.addColorStop(0, accentRgba(0.22));
    fill.addColorStop(0.5, accentRgba(0.08));
    fill.addColorStop(1, accentRgba(0.22));
    ctx.fillStyle = fill;
    ctx.fill();

    // 各频段单独的淡色响应曲线
    bandCurves.forEach((curve, index) => {
      if (!curve.length) return;
      ctx.beginPath();
      curve.forEach(([x, y], pointIndex) => (
        pointIndex === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)
      ));
      ctx.strokeStyle = hexToRgba(TRACK_EQ_COLORS[index], 0.34);
      ctx.lineWidth = 1;
      ctx.stroke();
    });

    // 总响应曲线
    ctx.beginPath();
    totalCurve.forEach(([x, y], index) => (
      index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)
    ));
    ctx.strokeStyle = accentColor();
    ctx.lineWidth = 2;
    ctx.stroke();

    // 频段手柄 + 参考线 + 悬停/拖拽读数
    bands.forEach((band, index) => {
      const x = px(band.freq);
      const y = py(band.gain);
      const color = TRACK_EQ_COLORS[index] || accentColor();
      const active = dragBand === index || hoverBand === index;

      ctx.strokeStyle = hexToRgba(color, band.enabled ? (active ? 0.6 : 0.24) : 0.1);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, y);
      ctx.lineTo(Math.round(x) + 0.5, height - PAD_Y);
      ctx.stroke();
      ctx.setLineDash([]);

      if (active) {
        const shape = slopeTypes.has(band.type)
          ? `${band.slope} dB/oct`
          : qTypes.has(band.type) ? `Q ${band.q.toFixed(2)}` : "S 1.0";
        const value = gainTypes.has(band.type)
          ? `${formatBandsGain(band.gain)} dB`
          : band.type;
        const text = `${formatFreq(band.freq)} Hz   ${value}   ${shape}`;
        ctx.font = "10px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
        const boxWidth = ctx.measureText(text).width + 12;
        const boxX = Math.max(PAD_X, Math.min(width - PAD_X - boxWidth, x - boxWidth / 2));
        const boxY = Math.max(4, Math.min(height - 26, y - 34));
        ctx.fillStyle = "rgba(10, 14, 17, 0.9)";
        ctx.fillRect(boxX, boxY, boxWidth, 18);
        ctx.strokeStyle = hexToRgba(color, 0.55);
        ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxWidth - 1, 17);
        ctx.fillStyle = "#dbe6ee";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(text, boxX + 6, boxY + 9.5);
      }

      // 悬停 / 拖动时的外圈光晕：一眼能看出当前抓的是哪个频段
      ctx.beginPath();
      ctx.arc(x, y, active ? 13 : 10.5, 0, Math.PI * 2);
      ctx.fillStyle = hexToRgba(color, active ? 0.24 : 0.12);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, active ? 9 : 7, 0, Math.PI * 2);
      ctx.fillStyle = band.enabled ? color : "#53616a";
      ctx.fill();
      ctx.strokeStyle = active ? "#ffffff" : "rgba(8, 11, 13, 0.92)";
      ctx.lineWidth = active ? 2 : 1.5;
      ctx.stroke();
      ctx.fillStyle = "#0b0e10";
      ctx.font = "bold 10px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(index + 1), x, y + 0.5);

      // 频段频率常显在小圆点下方，和 Cubase 一样不用悬停也能读
      ctx.font = "8px 'JetBrains Mono', 'Cascadia Code', Consolas, monospace";
      ctx.textBaseline = "top";
      ctx.fillStyle = hexToRgba(color, band.enabled ? 0.9 : 0.55);
      ctx.fillText(formatFreq(band.freq), x, Math.min(height - PAD_Y - 10, y + (active ? 12 : 11)));
    });

    ctx.textAlign = "start";
    ctx.textBaseline = "alphabetic";
    ctx.setLineDash([]);
  }

  // 合帧：指针事件再密也只在下一帧画一次（游戏鼠标 125~1000Hz 也不掉帧）
  function requestDraw() {
    if (drawFrame !== null) return;
    const raf = view && typeof view.requestAnimationFrame === "function"
      ? view.requestAnimationFrame.bind(view)
      : (fn) => setTimeout(fn, 16);
    drawFrame = raf(() => {
      drawFrame = null;
      draw();
    });
  }

  // 本地改动立即生效：写回 state.tracks 并直接改播放中的滤波器参数，
  // 不等 220ms 的保存节流，拖动时听感和曲线同步。
  function commitLocal() {
    if (!trackId) return;
    const track = state.tracks.find((item) => item.id === trackId);
    const payload = bands.map((band) => ({ ...band }));
    if (track) track.eq = payload;
    if (player && typeof player.updateTrackEq === "function") {
      player.updateTrackEq(trackId, payload);
    }
  }

  function renderDialog() {
    if (!bandList) return;
    const spec = AUDIO_SPEC.track_eq;
    const [freqMin, freqMax] = spec.freq_range;
    const [gainMin, gainMax] = spec.gain_range;
    const [qMin, qMax] = spec.q_range;
    bandList.innerHTML = bands.map((band, index) => {
      const canRemove = index >= spec.bands.length;
      return `
      <div class="teq-band" data-teq-band="${index}" data-kind="${band.type}">
        <div class="teq-band-head">
          <span class="teq-index" style="--band-color:${TRACK_EQ_COLORS[index] || accentColor()}">${index + 1}</span>
          <button type="button" class="teq-enable" data-teq-enabled="${index}" aria-pressed="${band.enabled}" title="${band.enabled ? "旁通此频段" : "启用此频段"}">${band.enabled ? "●" : "○"}</button>
          <select data-teq-type="${index}" title="滤波类型">
            <option value="highpass" ${band.type === "highpass" ? "selected" : ""}>高通</option>
            <option value="lowpass" ${band.type === "lowpass" ? "selected" : ""}>低通</option>
            <option value="lowshelf" ${band.type === "lowshelf" ? "selected" : ""}>低架</option>
            <option value="peaking" ${band.type === "peaking" ? "selected" : ""}>峰值</option>
            <option value="highshelf" ${band.type === "highshelf" ? "selected" : ""}>高架</option>
            <option value="notch" ${band.type === "notch" ? "selected" : ""}>陷波</option>
            <option value="bandpass" ${band.type === "bandpass" ? "selected" : ""}>带通</option>
          </select>
          <label class="teq-field teq-freq">频率
            <input type="number" min="${freqMin}" max="${freqMax}" step="1" value="${Math.round(band.freq)}" data-teq-freq="${index}">
          </label>
          <button type="button" class="teq-remove" data-teq-remove="${index}" aria-label="删除第 ${index + 1} 个频段" ${canRemove ? "" : "hidden"}>×</button>
        </div>
        <div class="teq-band-detail">
          <label class="teq-field teq-gain">增益
            <input type="range" min="${gainMin}" max="${gainMax}" step="0.5" value="${band.gain}" data-teq-gain="${index}">
            <b data-teq-gainval="${index}">${formatBandsGain(band.gain)}</b>
          </label>
          <label class="teq-field teq-q">Q
            <input type="number" min="${qMin}" max="${qMax}" step="0.1" value="${band.q}" data-teq-q="${index}">
          </label>
          <label class="teq-field teq-slope">斜率
            <select data-teq-slope="${index}">
              ${[12, 24, 36, 48].map((slope) => `<option value="${slope}" ${band.slope === slope ? "selected" : ""}>${slope} dB/oct</option>`).join("")}
            </select>
          </label>
        </div>
      </div>
    `;
    }).join("");

    updateBandControls();
    bandList.querySelectorAll("[data-teq-type]").forEach((select) => {
      select.addEventListener("change", () => {
        const index = Number(select.dataset.teqType);
        changeBand(index, (band) => {
          band.type = select.value;
          if (!gainTypes.has(band.type)) band.gain = 0;
        });
      });
    });
    bandList.querySelectorAll("[data-teq-freq]").forEach((input) => {
      input.addEventListener("input", () => {
        const index = Number(input.dataset.teqFreq);
        changeBand(index, (band) => {
          band.freq = clampValue(input.value || freqMin, freqMin, freqMax);
        });
      });
    });
    bandList.querySelectorAll("[data-teq-gain]").forEach((input) => {
      input.addEventListener("input", () => {
        const index = Number(input.dataset.teqGain);
        changeBand(index, (band) => {
          band.gain = clampValue(input.value || 0, gainMin, gainMax);
        });
        updateControls(index);
      });
    });
    bandList.querySelectorAll("[data-teq-q]").forEach((input) => {
      input.addEventListener("input", () => {
        const index = Number(input.dataset.teqQ);
        changeBand(index, (band) => {
          band.q = clampValue(input.value || qMin, qMin, qMax);
        });
      });
    });
    bandList.querySelectorAll("[data-teq-slope]").forEach((input) => {
      input.addEventListener("change", () => {
        const index = Number(input.dataset.teqSlope);
        changeBand(index, (band) => {
          band.slope = Number(input.value);
        });
      });
    });
    bandList.querySelectorAll("[data-teq-enabled]").forEach((button) => {
      button.addEventListener("click", () => {
        const index = Number(button.dataset.teqEnabled);
        changeBand(index, (band) => {
          band.enabled = !band.enabled;
        });
      });
    });
    bandList.querySelectorAll("[data-teq-remove]").forEach((button) => {
      button.addEventListener("click", () => removeBand(Number(button.dataset.teqRemove)));
    });
    draw();
  }

  async function flush() {
    if (!trackId) return;
    clearTimeout(saveTimer);
    // 打开即关闭、没动过任何参数时不写库，避免把默认频段落盘
    if (!dirty) return;
    const currentId = trackId;
    const track = state.tracks.find((item) => item.id === currentId);
    if (!track) return;
    const payload = bands.map((band) => ({ ...band }));
    track.eq = payload;
    dirty = false;
    try {
      await api.patchTrack(currentId, { eq: payload });
      player.applyMix(state);
    } catch (error) {
      dirty = true;
      setStatus(`轨道 EQ 保存失败：${error.message}`, "error");
    }
  }

  function scheduleSave() {
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 220);
  }

  function open(nextTrackId) {
    const track = state.tracks.find((item) => item.id === nextTrackId);
    if (!track) return;
    if (trackId && trackId !== nextTrackId) flush();
    trackId = nextTrackId;
    bands = normalizeBands(track.eq);
    dirty = false;
    const title = getElement("trackEqTitle");
    if (title) title.textContent = `轨道均衡 · ${track.name}`;
    dialog?.classList.remove("hidden");
    ensurePosition();
    renderDialog();
    startSpectrumLoop();
  }

  function close() {
    flush();
    stopSpectrumLoop();
    trackId = null;
    dragBand = null;
    dialog?.classList.add("hidden");
  }

  // 播放时按帧刷新频谱背景；面板关闭或暂停时自动停
  function startSpectrumLoop() {
    if (spectrumFrame !== null || !view) return;
    const tick = () => {
      if (!dialog || dialog.classList.contains("hidden")) {
        spectrumFrame = null;
        return;
      }
      if (player.playing) draw();
      spectrumFrame = view.requestAnimationFrame(tick);
    };
    spectrumFrame = view.requestAnimationFrame(tick);
  }

  function stopSpectrumLoop() {
    if (spectrumFrame !== null && view) view.cancelAnimationFrame(spectrumFrame);
    spectrumFrame = null;
  }

  function position(event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
    };
  }

  function applyPointer(x, y, width, height) {
    if (dragBand === null || !bands[dragBand]) return;
    bands[dragBand] = moveEqBand(
      bands[dragBand],
      x,
      y,
      width,
      height,
      AUDIO_SPEC.track_eq,
    );
    updateControls(dragBand);
    commitLocal();
    requestDraw();
    scheduleSave();
  }

  getElement("btnTrackEqClose")?.addEventListener("click", close);
  getElement("btnTrackEqAddBand")?.addEventListener("click", addBand);
  getElement("btnTrackEqReset")?.addEventListener("click", () => {
    bands = normalizeBands([]);
    renderDialog();
    commitLocal();
    scheduleSave();
  });

  function nearestBandNear(x, y, width, height, threshold = 18) {
    if (!bands.length) return null;
    const index = nearestEqBand(bands, x, y, width, height, AUDIO_SPEC.track_eq, true);
    const band = bands[index];
    if (!band) return null;
    const bandX = frequencyToX(band.freq, width, AUDIO_SPEC.track_eq);
    const bandY = gainToY(band.gain, height, AUDIO_SPEC.track_eq);
    if (Math.hypot(x - bandX, y - bandY) > threshold) return null;
    return index;
  }

  canvas?.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const pos = position(event);
    // 只有点在频段手柄附近才开始拖动，点空白处不会把最近的频段“吸”过去
    const index = nearestBandNear(pos.x, pos.y, pos.width, pos.height, 20);
    if (index === null) return;
    dragBand = index;
    hoverBand = index;
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = "grabbing";
    applyPointer(pos.x, pos.y, pos.width, pos.height);
    event.preventDefault();
  });

  canvas?.addEventListener("wheel", (event) => {
    const pos = position(event);
    // 鼠标在某个频段手柄附近时滚轮调 Q（Cubase 的交互习惯），远离频段不拦截滚轮
    const nearest = nearestBandNear(pos.x, pos.y, pos.width, pos.height, 26);
    if (nearest === null) return;
    const band = bands[nearest];
    if (!band || !qTypes.has(band.type)) return;
    const [qMin, qMax] = AUDIO_SPEC.track_eq.q_range;
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    band.q = clampValue(band.q * factor, qMin, qMax);
    updateControls(nearest);
    commitLocal();
    requestDraw();
    scheduleSave();
    event.preventDefault();
  }, { passive: false });

  canvas?.addEventListener("dblclick", (event) => {
    const pos = position(event);
    const nearest = nearestBandNear(pos.x, pos.y, pos.width, pos.height, 20);
    if (nearest === null) return;
    bands[nearest].gain = 0;
    updateControls(nearest);
    commitLocal();
    requestDraw();
    scheduleSave();
  });

  // 指针移动按帧合并：只处理每帧最新的坐标，拖动和悬停不再被高频指针事件拖慢
  canvas?.addEventListener("pointermove", (event) => {
    queuedPointer = position(event);
    if (pointerFrame !== null) return;
    const raf = view && typeof view.requestAnimationFrame === "function"
      ? view.requestAnimationFrame.bind(view)
      : (fn) => setTimeout(fn, 16);
    pointerFrame = raf(() => {
      pointerFrame = null;
      const pos = queuedPointer;
      queuedPointer = null;
      if (!pos) return;
      if (dragBand !== null) {
        applyPointer(pos.x, pos.y, pos.width, pos.height);
        return;
      }
      const nextHover = nearestBandNear(pos.x, pos.y, pos.width, pos.height, 20);
      if (nextHover !== hoverBand) {
        hoverBand = nextHover;
        requestDraw();
      }
      canvas.style.cursor = nextHover === null ? "crosshair" : "grab";
    });
  });

  canvas?.addEventListener("pointerleave", () => {
    if (dragBand !== null || hoverBand === null) return;
    hoverBand = null;
    requestDraw();
  });

  const endBandDrag = (event) => {
    if (dragBand === null) return;
    // 松手前把最后一次指针位置结算掉，避免丢掉最后半帧的移动
    if (event && typeof event.clientX === "number") {
      const pos = position(event);
      applyPointer(pos.x, pos.y, pos.width, pos.height);
    }
    dragBand = null;
    hoverBand = null;
    pointerFrame = null;
    queuedPointer = null;
    canvas.style.cursor = "crosshair";
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // The pointer may already have been released.
    }
    draw();
    flush();
  };
  canvas?.addEventListener("pointerup", endBandDrag);
  canvas?.addEventListener("pointercancel", endBandDrag);

  const head = dialog ? dialog.querySelector(".eq-dialog-head") : null;
  if (head && dialog && view) {
    head.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) return;
      const rect = dialog.getBoundingClientRect();
      windowDrag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      head.setPointerCapture(event.pointerId);
      dialog.classList.add("dragging");
      event.preventDefault();
    });
    head.addEventListener("pointermove", (event) => {
      if (!windowDrag) return;
      const rect = dialog.getBoundingClientRect();
      const left = clampValue(
        event.clientX - windowDrag.dx,
        4,
        view.innerWidth - rect.width - 4,
      );
      const top = clampValue(
        event.clientY - windowDrag.dy,
        4,
        view.innerHeight - 44,
      );
      dialog.style.left = `${left}px`;
      dialog.style.top = `${top}px`;
    });
    const endWindowDrag = (event) => {
      if (!windowDrag) return;
      windowDrag = null;
      dialog.classList.remove("dragging");
      try {
        head.releasePointerCapture(event.pointerId);
      } catch (error) {
        // The pointer may already have been released.
      }
    };
    head.addEventListener("pointerup", endWindowDrag);
    head.addEventListener("pointercancel", endWindowDrag);
  }

  const Observer = ResizeObserverClass || view?.ResizeObserver;
  if (dialog && Observer) {
    const resizeObserver = new Observer(() => {
      if (!dialog.classList.contains("hidden")) {
        ensurePosition();
        draw();
      }
    });
    resizeObserver.observe(dialog);
  }
  view?.addEventListener("resize", ensurePosition);

  return { open, close, flush, draw };
}
