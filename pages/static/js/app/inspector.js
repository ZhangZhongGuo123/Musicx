// Musicx 工作区 · 右侧检查器渲染
import { api } from "../api.js";
import { AUDIO_SPEC } from "../audio-spec.js";
import { enginesStatus } from "./ai-catalog.js";
import { renderAnalyzer, renderDiagnoser } from "./analysis.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { askConfirm } from "./dialogs.js";
import { setVolumeText, startInlineNumber } from "./inline-edit.js";
import { renderProcessor } from "./processor-rack.js";
import { syncProject } from "./project.js";
import { clamp, formatDuration, player, state } from "./runtime.js";
import { findClip } from "./selection.js";
import { cancelVocalSplitTask, getVocalSplitModelId, isVocalStemClip, renderSeparatePanel, setVocalSplitModelId, startVocalSplit, vocalSplitControlsHtml } from "./separation.js";
import { refreshAfterEdit, renderMixer } from "./transport.js";

export function renderInspector() {
  const box = $("inspector");
  const clip = findClip(state.selection);
  if (!clip) {
    box.innerHTML = '<div class="empty">在时间线中选择一个片段，这里会显示入点、出点、增益与淡入淡出。</div>';
    renderSidePanelIfVisible();
    return;
  }
  const asset = state.assetMap.get(clip.asset_id);
  const length = clip.src_out - clip.src_in;
  const hasEnvelope = Array.isArray(clip.envelope) && clip.envelope.length > 0;

  let remixHtml = "";
  if (clip.remix) {
    const rows = clip.remix.stems.map((stem) => {
      const gain = clip.remix.gains[stem.stem] ?? 1;
      return `
        <div class="remix-row">
          <label>${escapeHtml(stem.label)}</label>
          <input type="range" min="0" max="200" step="1" value="${Math.round(gain * 100)}" data-stem="${stem.stem}">
          <span class="remix-val"><span class="vol-num">${Math.round(gain * 100)}</span><span class="vol-pct">%</span></span>
        </div>
      `;
    }).join("");
    const hasVocalSplit = clip.remix.stems.some(
      (stem) => stem.stem === "lead" || stem.stem === "backing",
    );
    const splitBox = hasVocalSplit ? "" : vocalSplitControlsHtml();
    remixHtml = `
      <div class="remix-section">
        <div class="remix-title">
          <span>再平衡 · 分轨音量</span>
          <div class="remix-title-actions">
            <button class="mini" id="btnResetRemix">重置</button>
          </div>
        </div>
        ${rows}
        ${splitBox}
        <div class="remix-hint">释放推子后重新混合这一段，导出会使用同样的音量。</div>
      </div>
    `;
  }

  let vocalStemHtml = "";
  if (!clip.remix && isVocalStemClip(clip)) {
    vocalStemHtml = `
      <div class="remix-section">
        <div class="remix-title">
          <span>人声再平衡 · 主唱 / 和声</span>
        </div>
        ${vocalSplitControlsHtml()}
        <div class="remix-hint">这是分离出来的人声轨，拆分后会变成主唱 / 和声两个推子。</div>
      </div>
    `;
  }

  box.innerHTML = `
    ${state.selectedIds.size > 1 ? `<div class="hint">已选中 ${state.selectedIds.size} 个片段，下面是主选片段的属性；Delete 会删除全部。</div>` : ""}
    <div class="field">
      <label>片段名称</label>
      <input type="text" data-field="name" value="${escapeHtml(clip.name)}">
    </div>
    <div class="field">
      <label>源文件</label>
      <div class="static" title="${escapeHtml(asset ? asset.name : "")}">${escapeHtml(asset ? asset.name : "素材缺失")}</div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>起点（秒）</label>
        <input type="number" step="0.01" min="0" data-field="start" value="${clip.start.toFixed(2)}">
      </div>
      <div class="field">
        <label>增益</label>
        <input type="number" step="0.05" min="${AUDIO_SPEC.clip_gain_range[0]}" max="${AUDIO_SPEC.clip_gain_range[1]}" data-field="gain" value="${clip.gain.toFixed(2)}">
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>入点（秒）</label>
        <input type="number" step="0.01" min="0" data-field="src_in" value="${clip.src_in.toFixed(2)}">
      </div>
      <div class="field">
        <label>出点（秒）</label>
        <input type="number" step="0.01" min="0" data-field="src_out" value="${clip.src_out.toFixed(2)}">
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>淡入（秒）</label>
        <input type="number" step="0.01" min="0" data-field="fade_in" value="${clip.fade_in.toFixed(2)}">
      </div>
      <div class="field">
        <label>淡出（秒）</label>
        <input type="number" step="0.01" min="0" data-field="fade_out" value="${clip.fade_out.toFixed(2)}">
      </div>
    </div>
    <div class="field-row">
      <div class="field">
        <label>音量包络</label>
        <div class="static">${hasEnvelope ? `${clip.envelope.length} 个控制点` : "未启用"}</div>
      </div>
      <div class="field">
        <label>&nbsp;</label>
        <button class="mini" id="btnEnvelope">${hasEnvelope ? "清除包络" : "启用包络"}</button>
      </div>
    </div>
    <div class="hint">片段时长 ${formatDuration(length)} · 素材 ${asset ? formatDuration(asset.duration) : "-"}</div>
    ${asset && (asset.stem_role || asset.origin)
      ? `<div class="hint">分轨属性：${escapeHtml(asset.stem_role || "—")} · 来源 ${escapeHtml(asset.origin || "—")}</div>`
      : ""}
    ${vocalStemHtml}
    ${remixHtml}
  `;

  box.querySelectorAll("input[data-field]").forEach((input) => {
    if (input.dataset.field === "gain") {
      input.addEventListener("input", () => {
        clip.gain = Number(input.value);
        player.updateClipGain(clip.id, clip.gain);
      });
    }
    input.addEventListener("change", async () => {
      const field = input.dataset.field;
      const patch = {};
      if (field === "name") {
        patch.name = input.value;
      } else {
        patch[field] = Number(input.value);
      }
      try {
        await api.patchClip(clip.id, patch);
        await syncProject({ preserveView: true });
        if (field === "gain") {
          const updatedClip = findClip(clip.id);
          if (updatedClip) player.updateClipGain(clip.id, updatedClip.gain);
        }
        setStatus("片段已更新");
      } catch (error) {
        setStatus(`更新失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
        if (field === "gain") {
          const updatedClip = findClip(clip.id);
          if (updatedClip) player.updateClipGain(clip.id, updatedClip.gain);
        }
      }
    });
  });

  const envelopeButton = box.querySelector("#btnEnvelope");
  if (envelopeButton) {
    envelopeButton.addEventListener("click", async () => {
      const previous = hasEnvelope;
      const envelope = previous
        ? []
        : [{ t: 0, gain: 1 }, { t: Math.round(length * 1000) / 1000, gain: 1 }];
      try {
        await api.patchClip(clip.id, { envelope });
        await syncProject({ preserveView: true });
        setStatus(previous ? "已清除音量包络" : "已启用音量包络，双击片段添加控制点");
      } catch (error) {
        setStatus(`更新失败：${error.message}`, "error");
      }
    });
  }

  if (clip.remix) {
    let busy = false;
    const applyRemix = async () => {
      if (busy) return;
      const gains = {};
      box.querySelectorAll("input[data-stem]").forEach((input) => {
        gains[input.dataset.stem] = Number(input.value) / 100;
      });
      const current = clip.remix.gains || {};
      const changed = Object.keys(gains).some(
        (key) => Math.abs((gains[key] ?? 1) - (current[key] ?? 1)) > 0.001,
      );
      // 推子没变化就不重复渲染混音
      if (!changed) return;
      busy = true;
      setStatus("正在重新混合这一段…");
      try {
        const result = await api.updateRemix(clip.remix.id, gains);
        await refreshAfterEdit();
        setStatus(`再平衡完成，用时 ${result.elapsed}s`, "ok");
      } catch (error) {
        setStatus(`再平衡失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
      } finally {
        busy = false;
      }
    };

    box.querySelectorAll("input[data-stem]").forEach((input) => {
      input.addEventListener("input", () => {
        const value = input.closest(".remix-row").querySelector(".remix-val");
        setVolumeText(value, input.value);
      });
      input.addEventListener("change", applyRemix);
    });

    // 单击右侧百分比可直接输入推子的精确值（0-200%）
    box.querySelectorAll(".remix-val").forEach((element) => {
      element.classList.add("editable");
      element.addEventListener("click", () => {
        const row = element.closest(".remix-row");
        const slider = row ? row.querySelector("input[data-stem]") : null;
        if (!slider) return;
        const numEl = element.querySelector(".vol-num") || element;
        startInlineNumber(numEl, slider.value, (num) => {
          const value = clamp(Math.round(num), 0, 200);
          slider.value = value;
          numEl.textContent = String(value);
          applyRemix();
        });
      });
    });

    const reset = $("btnResetRemix");
    if (reset) {
      reset.addEventListener("click", () => {
        box.querySelectorAll("input[data-stem]").forEach((input) => {
          input.value = 100;
          const value = input.closest(".remix-row").querySelector(".remix-val");
          setVolumeText(value, 100);
        });
        applyRemix();
      });
    }

  }

  const splitModelSelect = $("vocalSplitModel");
  if (splitModelSelect) {
    splitModelSelect.addEventListener("change", (event) => {
      setVocalSplitModelId(event.target.value);
      const hint = $("vocalSplitHint");
      if (hint) {
        const uvr = enginesStatus && enginesStatus.uvr;
        const models = (uvr && uvr.vocal_split_models) || [];
        const model = models.find((item) => item.id === getVocalSplitModelId());
        if (model && model.desc) hint.textContent = model.desc;
      }
    });
  }
  const splitVocals = $("btnSplitVocals");
  if (splitVocals) {
    splitVocals.addEventListener("click", async () => {
      const uvr = enginesStatus && enginesStatus.uvr;
      if (uvr && uvr.available === false) {
        setStatus("UVR 未就绪，无法拆分主唱 / 和声", "warn");
        return;
      }
      const model = ((uvr && uvr.vocal_split_models) || [])
        .find((item) => item.id === getVocalSplitModelId());
      if (model && model.engine === "roformer" && uvr && uvr.cuda === false) {
        const ok = await askConfirm(
          "CPU 环境提示",
          "当前 UVR 运行环境是 CPU 版 torch，Roformer 拆分可能非常慢。\n仍要继续吗？",
          { confirmText: "继续拆分" },
        );
        if (!ok) return;
      }
      startVocalSplit(clip.id, getVocalSplitModelId());
    });
  }
  const cancelVocalSplit = $("btnCancelVocalSplit");
  if (cancelVocalSplit) {
    cancelVocalSplit.addEventListener("click", () => cancelVocalSplitTask());
  }

  renderSidePanelIfVisible();
}

export function updateInspectorValues() {
  const clip = findClip(state.selection);
  if (!clip) return;
  document.querySelectorAll("#inspector input[data-field]").forEach((input) => {
    const field = input.dataset.field;
    if (field === "name" || document.activeElement === input) return;
    input.value = Number(clip[field]).toFixed(2);
  });
}
// ---------------------------------------------------------------------------
// 片段处理
// ---------------------------------------------------------------------------

export function renderSidePanelIfVisible() {
  if (!$("processor").classList.contains("hidden")) renderProcessor();
  if (!$("diagnoser").classList.contains("hidden")) renderDiagnoser();
  if (!$("analyzer").classList.contains("hidden")) renderAnalyzer();
  if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
  if (!$("mixer").classList.contains("hidden")) renderMixer();
}
