// Musicx 工作区 · 诊断、响度、频率分析、频谱修复、降噪与母带
import { api } from "../api.js";
import { accentRgba } from "../theme.js";
import { refreshAiPanel } from "./ai-panel.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { renderInspector } from "./inspector.js";
import { renderProcessor } from "./processor-rack.js";
import { canvas, clamp, formatTimecode, state, timeline, waitForTask } from "./runtime.js";
import { findClip, selectClip, selectedClips } from "./selection.js";
import { draw } from "./timeline-view.js";
import { refreshAfterEdit } from "./transport.js";

export let diagnosis = null;

export let loudnessReport = null;

export let loudnessTargetValue = -16;

export let frequencyReport = null;

export let musicAnalysis = null;

export let pendingMasterClipId = null;

export function pollUtilityTask(taskId, label, onDone) {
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

export async function runAiDenoise(clipId) {
  const projectId = state.activeProjectId;
  setStatus("正在启动 AI 降噪…");
  try {
    const { task_id: taskId } = await api.aiDenoise(clipId);
    await pollUtilityTask(taskId, "AI 降噪", async () => {
      if (state.activeProjectId !== projectId || !findClip(clipId)) {
        setStatus("项目已切换，降噪结果已保存到原项目", "warn");
        return;
      }
      selectClip(clipId);
      await refreshAfterEdit();
      renderProcessor();
      renderInspector();
      refreshAiPanel();
    });
  } catch (error) {
    setStatus(`AI 降噪失败：${error.message}`, "error");
  }
}

export function startMastering(clipId) {
  pendingMasterClipId = clipId;
  const input = $("masterRefInput");
  if (!input) return;
  input.value = "";
  input.click();
}

export async function runMusicAnalysis(clipId) {
  const projectId = state.activeProjectId;
  setStatus("正在启动音乐分析…");
  try {
    const { task_id: taskId } = await api.analyzeMusic(clipId);
    await pollUtilityTask(taskId, "音乐分析", (result) => {
      if (state.activeProjectId !== projectId || !findClip(clipId)) {
        setStatus("项目已切换，分析结果未显示", "warn");
        return;
      }
      musicAnalysis = { clipId, data: result };
      renderAnalyzer();
    });
  } catch (error) {
    setStatus(`音乐分析失败：${error.message}`, "error");
  }
}

export function renderDiagnoser() {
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

export async function runLoudnessMatch() {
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

export async function runDiagnosis(clipId) {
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

export function formatFreq(freq) {
  return freq >= 1000 ? `${(freq / 1000).toFixed(2)} kHz` : `${Math.round(freq)} Hz`;
}

export function renderAnalyzer() {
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

export function drawFrequencyChart(canvas, data) {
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
  gradient.addColorStop(0, accentRgba(0.42));
  gradient.addColorStop(1, accentRgba(0.02));
  ctx.lineTo(width - pad.r, height - pad.b);
  ctx.lineTo(pad.l, height - pad.b);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();
  ctx.strokeStyle = accentRgba(0.9);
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

export async function runFrequencyAnalysis(clipId) {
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

export function spectralSelectionFrom(dragInfo, point) {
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

export function hideSpectralPanel() {
  const panel = $("spectralPanel");
  if (panel) panel.classList.add("hidden");
}

export function showSpectralPanel(selection) {
  const panel = $("spectralPanel");
  const clip = findClip(selection.clipId);
  if (!panel || !clip) return;
  const trackIndex = state.tracks.findIndex(
    (track) => track.clips.some((item) => item.id === clip.id),
  );
  const rect = canvas.getBoundingClientRect();
  const left = rect.left + timeline.timeToX(clip.start + selection.start);
  const top = rect.top + timeline.trackTopY(Math.max(0, trackIndex));
  panel.style.left = `${clamp(left, rect.left + 8, window.innerWidth - 300)}px`;
  panel.style.top = `${Math.max(48, top - 34)}px`;
  $("spectralInfo").textContent = (
    `${(selection.end - selection.start).toFixed(2)}s · `
    + `${Math.round(selection.low)}–${Math.round(selection.high)} Hz`
  );
  panel.classList.remove("hidden");
}

export async function applySpectralRepair() {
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

export function initAnalysis() {
  // 频谱修复面板也可以整体拖动，避免挡住选区
  (function initSpectralPanelDrag() {
    const panel = $("spectralPanel");
    if (!panel) return;
    let dragState = null;
    panel.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest("button, select, label")) return;
      event.preventDefault();
      const rect = panel.getBoundingClientRect();
      dragState = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      panel.setPointerCapture(event.pointerId);
      panel.classList.add("dragging");
    });
    panel.addEventListener("pointermove", (event) => {
      if (!dragState) return;
      const rect = panel.getBoundingClientRect();
      panel.style.left = `${clamp(event.clientX - dragState.dx, 4, window.innerWidth - rect.width - 4)}px`;
      panel.style.top = `${clamp(event.clientY - dragState.dy, 4, window.innerHeight - rect.height - 4)}px`;
    });
    const endDrag = (event) => {
      if (!dragState) return;
      dragState = null;
      panel.classList.remove("dragging");
      try {
        panel.releasePointerCapture(event.pointerId);
      } catch (error) {
        // 指针可能已经释放
      }
    };
    panel.addEventListener("pointerup", endDrag);
    panel.addEventListener("pointercancel", endDrag);
  })();
  $("btnSpectralRepair").addEventListener("click", applySpectralRepair);
  $("btnSpectralCancel").addEventListener("click", () => {
    state.spectralSelection = null;
    hideSpectralPanel();
    draw();
  });
}

export function initMasterRefBinding() {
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
        refreshAiPanel();
      });
    } catch (error) {
      setStatus(`参考母带失败：${error.message}`, "error");
    }
  });
}
