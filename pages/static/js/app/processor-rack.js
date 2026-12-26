// Musicx 工作区 · 片段处理与效果机架
import { api } from "../api.js";
import { RackSession, rackSignature } from "../rack-session.js";
import { runAiDenoise, startMastering } from "./analysis.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { askConfirm, askText } from "./dialogs.js";
import { updateInspectorValues } from "./inspector.js";
import { clamp, player, state, timeline, updateViewDuration, waitForTask } from "./runtime.js";
import { findClip, selectClip, selectedClips, setSelection } from "./selection.js";
import { refreshAfterEdit, resumePlayback } from "./transport.js";

export let operations = null;

export let processPreviewTimer = null;

export async function ensureOperations() {
  if (!operations) {
    operations = await api.getOperations();
  }
  return operations;
}

export const effectRack = [];

export let fxSeq = 0;

export let favorites = null;

export function defaultValues(operation) {
  return Object.fromEntries(operation.params.map((param) => [param.key, param.default]));
}

export async function loadFavorites() {
  try {
    favorites = await api.getFavorites();
  } catch (error) {
    favorites = [];
  }
  if (!$("processor").classList.contains("hidden")) renderProcessor();
}

export function loadFavorite(favoriteId) {
  const favorite = (favorites || []).find((item) => item.id === favoriteId);
  if (!favorite || !operations) return;
  effectRack.length = 0;
  for (const step of favorite.steps || []) {
    const operation = operations.find((item) => item.id === step.operation);
    if (!operation) continue;
    effectRack.push({
      id: `fx${++fxSeq}`,
      operation: operation.id,
      params: { ...defaultValues(operation), ...(step.params || {}) },
      bypass: Boolean(step.bypass),
    });
  }
  ensureRack();
  renderProcessor();
  markRackDirty();
  setStatus(`已载入预设：${favorite.name}`);
}

export async function saveFavorite() {
  if (!operations) return;
  const steps = rackSteps();
  if (!steps.length) return;
  const input = await askText("收藏效果链", "我的效果链", { label: "收藏名称" });
  if (input === null) return;
  try {
    const favorite = await api.createFavorite(input.trim() || "未命名收藏", steps);
    favorites = [favorite, ...(favorites || [])];
    renderProcessor();
    setStatus(`已收藏：${favorite.name}`, "ok");
  } catch (error) {
    setStatus(`收藏失败：${error.message}`, "error");
  }
}

export async function removeFavorite(favoriteId) {
  const favorite = (favorites || []).find((item) => item.id === favoriteId);
  if (!favorite) return;
  const ok = await askConfirm("删除收藏", `删除收藏「${favorite.name}」？`, {
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteFavorite(favoriteId);
    favorites = (favorites || []).filter((item) => item.id !== favoriteId);
    renderProcessor();
    setStatus("已删除收藏");
  } catch (error) {
    setStatus(`删除收藏失败：${error.message}`, "error");
  }
}
// ---------------------------------------------------------------------------
// 效果机架：像 AU / Cubase 那样的一条紧凑链
//
// 设计取舍：
// 1. 一条链、一目了然：每个效果是一张窄卡片，只有名字、开关、参数，没有解释文案；
// 2. 自动应用：参数一动就防抖渲染，永远从原始素材出发重算，不会越叠越糊；
// 3. 加效果走卡片选择器，不再用下拉框「先加一个默认效果再改成别的」。
// ---------------------------------------------------------------------------

export const FX_CATEGORY_ORDER = ["动态", "均衡与滤波", "修复", "音量", "空间", "时间与音高"];

export const FX_CATEGORY_COLORS = {
  音量: "#a78bfa",
  动态: "#fbbf24",
  均衡与滤波: "var(--accent)",
  修复: "#34d399",
  空间: "#60a5fa",
  "时间与音高": "#fb7185",
  其他: "#8b98a5",
};

// 参数单位后缀：认出来的显示成小字，认不出来就不显示
export const FX_UNITS = {
  db: "dB", threshold_db: "dB", ceiling: "dB", tp: "dBTP", nf: "dB",
  makeup: "×", ratio: ":1", frequency: "Hz", i: "LUFS", framelen: "ms",
  delay: "ms", intensity: "%", mix: "%",
};

export const rackSession = new RackSession({
  apply: (clipId, steps, revision, sessionId) => (
    api.applyRack(clipId, steps, revision, sessionId)
  ),
});

export let rackPickerOpen = false;

export let rackDragId = null;

export function rackSteps() {
  return effectRack.map((step) => ({
    operation: step.operation,
    params: { ...step.params },
    bypass: Boolean(step.bypass),
  }));
}

export function rackOperation(step) {
  return operations.find((item) => item.id === step.operation) || null;
}

export function ensureRack() {
  if (!operations || !operations.length) return;
  for (const step of effectRack) {
    if (!operations.some((item) => item.id === step.operation)) {
      step.operation = operations[0].id;
      step.params = defaultValues(operations[0]);
    }
  }
}

// 机架跟着片段走：切片段就换一套，参数存在 clips.rack 里，刷新页面也在
export function bindRack(clip) {
  if (!clip) {
    rackSession.reset();
    effectRack.length = 0;
    return;
  }
  if (rackSession.clipId === clip.id) return;
  effectRack.length = 0;
  for (const step of clip.rack || []) {
    const operation = operations.find((item) => item.id === step.operation);
    if (!operation) continue;
    effectRack.push({
      id: `fx${++fxSeq}`,
      operation: operation.id,
      params: { ...defaultValues(operation), ...(step.params || {}) },
      bypass: Boolean(step.bypass),
    });
  }
  rackSession.bind(clip.id, rackSignature(rackSteps()), effectRack.length > 0);
}

export function rackStatusText() {
  if (rackSession.state === "rendering") return "渲染中…";
  if (rackSession.state === "pending") return "待应用…";
  if (rackSession.state === "error") return `渲染失败：${rackSession.error}`;
  if (!effectRack.length) return "空机架 · 点右上角 ＋ 加效果";
  if (rackSession.state === "done" && rackSession.elapsed > 0) {
    return `已自动应用 · ${rackSession.elapsed.toFixed(1)}s`;
  }
  return "已自动应用";
}

export function updateRackStatus() {
  const status = $("rackStatus");
  if (!status) return;
  status.textContent = rackStatusText();
  status.dataset.state = rackSession.state;
}

export function markRackDirty() {
  if (!rackSession.clipId) return;
  // RackSession snapshots both the clip and the effect chain before debouncing.
  rackSession.schedule(rackSession.clipId, rackSteps(), runRackApply);
  updateRackStatus();
}

export async function runRackApply(clipId = rackSession.clipId, steps = rackSteps()) {
  const clip = findClip(clipId);
  if (!clip) return;
  const pending = rackSession.run(clipId, steps);
  if (rackSession.clipId === clipId) updateRackStatus();
  const outcome = await pending;
  if (outcome.status === "ignored") return;
  if (outcome.status === "unchanged") {
    if (outcome.sameClip) updateRackStatus();
    return;
  }
  if (outcome.status === "stale") {
    if (outcome.sameClip) {
      setStatus("机架已有更新的设置，已忽略过期渲染", "warn");
      updateRackStatus();
    }
    return;
  }
  if (outcome.status === "error") {
    if (outcome.sameClip) updateRackStatus();
    setStatus(`效果渲染失败：${outcome.error.message}`, "error");
    return;
  }
  applyRackResult(outcome.result);
  // 效果机架在后端离线渲染；完成后切换到新素材，并从当前播放位置续播。
  if (player.playing) {
    await resumePlayback(player.currentTime());
  }
  if (outcome.sameClip) {
    if (!steps.length) setStatus("已回退到原声", "ok");
    updateRackStatus();
    const revert = $("btnRackRevert");
    if (revert) {
      const clipNow = findClip(clipId);
      revert.classList.toggle("hidden", !(clipNow && clipNow.rack_source_id));
    }
  }
}

// 渲染结果是新素材：把片段和素材表就地更新，避免整包重载把机架状态冲掉
export function applyRackResult(result) {
  if (result.clip) {
    const clip = findClip(result.clip.id);
    if (clip) Object.assign(clip, result.clip);
  }
  if (result.asset) {
    state.assetMap.set(result.asset.id, result.asset);
    const index = state.assets.findIndex((item) => item.id === result.asset.id);
    if (index >= 0) state.assets[index] = result.asset;
    else state.assets.unshift(result.asset);
  }
  updateViewDuration();
  updateInspectorValues();
  timeline.layout();
}
// ---------------------------------------------------------------------------
// 机架渲染
// ---------------------------------------------------------------------------

export function rackCardHtml(step, index) {
  const operation = rackOperation(step);
  if (!operation) return "";
  const params = operation.params.map((param) => {
    const value = step.params[param.key] ?? param.default;
    const unit = FX_UNITS[param.key] || "";
    const label = String(param.label).replace(/\s*[（(].*?[)）]\s*/g, "");
    return `
      <label class="rack-param" title="${escapeHtml(param.label)} · ${param.min} – ${param.max}">
        <span class="rack-param-label">${escapeHtml(label)}</span>
        <span class="rack-param-input">
          <input type="number" data-fx-param="${step.id}:${param.key}"
                 min="${param.min}" max="${param.max}" step="${param.step}" value="${value}">
          ${unit ? `<em>${escapeHtml(unit)}</em>` : ""}
        </span>
      </label>
    `;
  }).join("");
  const category = operation.category || "其他";
  return `
    <div class="rack-card ${step.bypass ? "off" : ""}" data-fx-id="${step.id}"
         data-cat="${escapeHtml(category)}" draggable="true">
      <div class="rack-card-head">
        <span class="rack-grip" title="拖动排序">⋮⋮</span>
        <span class="rack-slot">${String(index + 1).padStart(2, "0")}</span>
        <span class="rack-name">${escapeHtml(operation.label)}</span>
        <button class="rack-power" data-fx-bypass="${step.id}"
                title="${step.bypass ? "启用" : "旁通"}" aria-pressed="${step.bypass ? "true" : "false"}">
          <span class="rack-power-dot"></span>
        </button>
        <button class="rack-del" data-fx-remove="${step.id}" title="移除">×</button>
      </div>
      <div class="rack-params">${params}</div>
    </div>
  `;
}

export const RACK_QUICK_OPS = ["compressor", "eq", "denoise", "reverb", "limiter"];

export function rackEmptyHtml() {
  const quick = RACK_QUICK_OPS
    .map((id) => operations.find((item) => item.id === id))
    .filter(Boolean)
    .map((item) => `<button class="rack-quick" data-op="${item.id}">${escapeHtml(item.label)}</button>`)
    .join("");
  return `
    <div class="rack-blank">
      <div class="rack-blank-title">这条片段还没有效果</div>
      <div class="rack-blank-quick">${quick}</div>
    </div>
  `;
}

export function rackPresetsHtml() {
  if (!(favorites || []).length) return "";
  return `
    <div class="rack-presets">
      ${favorites.map((fav) => `
        <span class="rack-preset">
          <button class="rack-preset-load" data-fav-load="${fav.id}" title="载入预设">${escapeHtml(fav.name)}</button>
          <button class="rack-preset-del" data-fav-remove="${fav.id}" title="删除预设">×</button>
        </span>
      `).join("")}
    </div>
  `;
}

export function rackPickerHtml() {
  const groups = new Map();
  for (const item of operations) {
    const category = item.category || "其他";
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(item);
  }
  const order = [...groups.keys()].sort((a, b) => {
    const ai = FX_CATEGORY_ORDER.indexOf(a);
    const bi = FX_CATEGORY_ORDER.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  const body = order.map((category) => `
    <section class="fx-group">
      <h5>${escapeHtml(category)}</h5>
      <div class="fx-cards">
        ${groups.get(category).map((item) => `
          <button class="fx-pick" data-op="${item.id}"
                  data-search="${escapeHtml(`${item.label} ${item.desc} ${category}`.toLowerCase())}">
            <span class="fx-pick-icon" style="--fx-tint: ${FX_CATEGORY_COLORS[category] || "#8b98a5"}"></span>
            <span class="fx-pick-text">
              <span class="fx-pick-name">${escapeHtml(item.label)}</span>
              <span class="fx-pick-desc">${escapeHtml(item.desc)}</span>
            </span>
          </button>
        `).join("")}
      </div>
    </section>
  `).join("");
  return `
    <div class="fx-picker${rackPickerOpen ? "" : " hidden"}" id="fxPicker">
      <div class="fx-picker-head">
        <input id="fxSearch" class="fx-search" type="search" placeholder="搜索效果，或直接点卡片" autocomplete="off">
        <button class="rack-icon" id="btnFxPickerClose" title="关闭">×</button>
      </div>
      <div class="fx-picker-body" id="fxPickerBody">${body}</div>
    </div>
  `;
}

export function renderProcessor() {
  const box = $("processor");
  const clip = findClip(state.selection);
  if (!clip) {
    rackSession.detach();
    box.innerHTML = '<div class="rack-blank standalone">在时间线上选中一个片段，这里会出现它的效果链。</div>';
    return;
  }
  if (!operations) {
    box.innerHTML = '<div class="rack-blank standalone">正在加载效果列表…</div>';
    ensureOperations()
      .then(renderProcessor)
      .catch((error) => {
        box.innerHTML = `<div class="rack-blank standalone">加载失败：${escapeHtml(error.message)}</div>`;
      });
    return;
  }

  bindRack(clip);
  ensureRack();

  const multi = state.selectedIds.size > 1 ? state.selectedIds.size : 0;
  box.innerHTML = `
    <div class="rack">
      <div class="rack-top">
        <div class="rack-top-text">
          <div class="rack-clip" title="${escapeHtml(clip.name)}">${escapeHtml(clip.name)}</div>
          <div class="rack-status" id="rackStatus" data-state="${rackSession.state}">${escapeHtml(rackStatusText())}</div>
        </div>
        <div class="rack-top-actions">
          <button class="rack-icon" id="btnRackFav" title="把这条链存为预设">☆</button>
          <button class="rack-icon accent" id="btnRackAdd" title="添加效果">＋</button>
        </div>
      </div>
      ${rackPresetsHtml()}
      <div class="rack-chain" id="rackChain">
        ${effectRack.length
          ? effectRack.map((step, index) => rackCardHtml(step, index)).join("")
          : rackEmptyHtml()}
      </div>
      <button class="rack-revert${clip.rack_source_id ? "" : " hidden"}" id="btnRackRevert">回退到原声</button>
      ${multi ? `<button class="rack-batch" id="btnRackBatch">把这条链应用到选中的 ${multi} 个片段</button>` : ""}
      <div class="rack-ai">
        <span class="rack-ai-title">整段 AI</span>
        <button class="rack-ai-btn" id="btnAiDenoise">AI 降噪</button>
        <button class="rack-ai-btn" id="btnMasterRef">参考母带</button>
      </div>
      ${rackPickerHtml()}
    </div>
  `;

  const picker = $("fxPicker");
  const openPicker = (open) => {
    rackPickerOpen = open;
    picker.classList.toggle("hidden", !open);
    if (open) {
      const search = $("fxSearch");
      if (search) {
        search.value = "";
        filterPicker("");
        search.focus();
      }
    }
  };

  function filterPicker(keyword) {
    const needle = keyword.trim().toLowerCase();
    $("fxPickerBody").querySelectorAll(".fx-group").forEach((group) => {
      let visible = 0;
      group.querySelectorAll(".fx-pick").forEach((button) => {
        const hit = !needle || (button.dataset.search || "").includes(needle);
        button.classList.toggle("hidden", !hit);
        if (hit) visible += 1;
      });
      group.classList.toggle("hidden", visible === 0);
    });
  }

  function addOperation(operationId) {
    const operation = operations.find((item) => item.id === operationId);
    if (!operation) return;
    effectRack.push({
      id: `fx${++fxSeq}`,
      operation: operation.id,
      params: defaultValues(operation),
      bypass: false,
    });
    openPicker(false);
    renderProcessor();
    markRackDirty();
  }

  $("btnRackAdd").addEventListener("click", () => openPicker(picker.classList.contains("hidden")));
  $("btnFxPickerClose").addEventListener("click", () => openPicker(false));
  $("fxSearch").addEventListener("input", (event) => filterPicker(event.target.value));
  picker.querySelectorAll(".fx-pick").forEach((button) => {
    button.addEventListener("click", () => addOperation(button.dataset.op));
  });
  box.querySelectorAll(".rack-quick").forEach((button) => {
    button.addEventListener("click", () => addOperation(button.dataset.op));
  });

  $("btnRackFav").addEventListener("click", saveFavorite);
  box.querySelectorAll("[data-fav-load]").forEach((button) => {
    button.addEventListener("click", () => loadFavorite(button.dataset.favLoad));
  });
  box.querySelectorAll("[data-fav-remove]").forEach((button) => {
    button.addEventListener("click", () => removeFavorite(button.dataset.favRemove));
  });

  box.querySelectorAll("[data-fx-bypass]").forEach((button) => {
    button.addEventListener("click", () => {
      const step = effectRack.find((item) => item.id === button.dataset.fxBypass);
      if (!step) return;
      step.bypass = !step.bypass;
      renderProcessor();
      markRackDirty();
    });
  });

  box.querySelectorAll("[data-fx-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      const index = effectRack.findIndex((item) => item.id === button.dataset.fxRemove);
      if (index >= 0) effectRack.splice(index, 1);
      renderProcessor();
      markRackDirty();
    });
  });

  box.querySelectorAll("[data-fx-param]").forEach((input) => {
    input.addEventListener("input", () => {
      const [stepId, key] = input.dataset.fxParam.split(":");
      const step = effectRack.find((item) => item.id === stepId);
      if (!step) return;
      const operation = rackOperation(step);
      const spec = operation ? operation.params.find((param) => param.key === key) : null;
      let value = Number(input.value);
      if (!Number.isFinite(value)) return;
      if (spec) value = clamp(value, spec.min, spec.max);
      step.params[key] = value;
      markRackDirty();
    });
    // 输入非法值（空、字母）时按上一个有效值回填，不让机架停在半截状态
    input.addEventListener("change", () => {
      const [stepId, key] = input.dataset.fxParam.split(":");
      const step = effectRack.find((item) => item.id === stepId);
      const spec = step ? rackOperation(step)?.params.find((param) => param.key === key) : null;
      if (!spec) return;
      const value = Number(input.value);
      if (!Number.isFinite(value)) {
        input.value = step.params[key] ?? spec.default;
        return;
      }
      input.value = clamp(value, spec.min, spec.max);
    });
  });

  // 拖动排序：卡片可拖，放下时把该卡片挪到目标位置
  box.querySelectorAll(".rack-card").forEach((card) => {
    card.querySelectorAll("input").forEach((input) => {
      input.addEventListener("pointerdown", () => card.setAttribute("draggable", "false"));
      input.addEventListener("blur", () => card.setAttribute("draggable", "true"));
    });
    card.addEventListener("dragstart", (event) => {
      rackDragId = card.dataset.fxId;
      card.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData("text/plain", rackDragId);
      } catch (error) {
        // 某些浏览器要求 setData，失败也不影响排序
      }
    });
    card.addEventListener("dragend", () => {
      rackDragId = null;
      box.querySelectorAll(".rack-card").forEach((item) => item.classList.remove("dragging", "drop-target"));
    });
    card.addEventListener("dragover", (event) => {
      if (!rackDragId || rackDragId === card.dataset.fxId) return;
      event.preventDefault();
      card.classList.add("drop-target");
    });
    card.addEventListener("dragleave", () => card.classList.remove("drop-target"));
    card.addEventListener("drop", (event) => {
      event.preventDefault();
      card.classList.remove("drop-target");
      const targetId = card.dataset.fxId;
      if (!rackDragId || rackDragId === targetId) return;
      const from = effectRack.findIndex((item) => item.id === rackDragId);
      const to = effectRack.findIndex((item) => item.id === targetId);
      if (from < 0 || to < 0) return;
      const [moved] = effectRack.splice(from, 1);
      effectRack.splice(to, 0, moved);
      renderProcessor();
      markRackDirty();
    });
  });

  const revert = $("btnRackRevert");
  if (revert) {
    revert.addEventListener("click", () => {
      effectRack.length = 0;
      renderProcessor();
      markRackDirty();
    });
  }

  const batch = $("btnRackBatch");
  if (batch) batch.addEventListener("click", applyProcessToSelection);

  $("btnAiDenoise").addEventListener("click", () => runAiDenoise(clip.id));
  $("btnMasterRef").addEventListener("click", () => startMastering(clip.id));

  requestAnimationFrame(() => syncRackStatusTone());
}

export function syncRackStatusTone() {
  const status = $("rackStatus");
  if (status) status.dataset.state = rackSession.state;
}

// 多选时把当前链一次性套到所有选中的片段（显式批量，不走防抖）
export async function applyProcessToSelection() {
  const clips = selectedClips();
  if (!clips.length) return;
  const steps = rackSteps();
  if (!steps.length) return;
  const total = clips.length;
  setStatus(total > 1 ? `正在批量处理 ${total} 个片段…` : "正在处理片段…");
  try {
    if (total === 1) {
      const result = await api.processClip(clips[0].id, steps);
      selectClip(clips[0].id);
      await refreshAfterEdit();
      setStatus(`处理完成：${result.asset.name}（${result.elapsed}s）`, "ok");
    } else {
      const ids = clips.map((clip) => clip.id);
      const { task_id: taskId } = await api.processBatch(ids, steps);
      const result = await waitForTask(taskId, (task) => {
        const pct = Math.round((task.progress || 0) * 100);
        setStatus(`${task.message || "批量处理中…"} · ${pct}%`);
      });
      setSelection(ids, ids[0]);
      await refreshAfterEdit();
      const failCount = result.failures.length;
      setStatus(
        failCount
          ? `批量完成：成功 ${result.results.length} 个，失败 ${failCount} 个（${result.failures[0].error}）`
          : `批量完成：${result.results.length} 个片段`,
        failCount ? "warn" : "ok",
      );
    }
  } catch (error) {
    setStatus(`处理失败：${error.message}`, "error");
  }
  renderProcessor();
}
