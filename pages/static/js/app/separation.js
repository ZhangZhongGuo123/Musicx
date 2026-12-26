// Musicx 工作区 · 分轨与人声拆分任务
import { api } from "../api.js";
import { TRACK_COLORS } from "../app-state.js";
import { downloadedSeparationModels, modelsForSeparationCategory, normalizeEngine, pymssNeedsDownload, separationClipChoices, separationModelGroups, separationModelSpec, separationModelTitle, separationOutputCount } from "../separation-model.js";
import { enginesStatus, ensureEngines, ensureFullCatalog, filterSepModels, fullCatalogState, reloadFullCatalog, separationClipOptionHtml, separationOptions, setEnginesStatus, updateEngineList, updateTaskUI } from "./ai-catalog.js";
import { aiBackHtml, aiCategory, aiCategoryInfo, aiModelCatalogSummary, bindAiBack, isSeparationCategory, refreshAiPanel, renderAiHome, renderAiTool } from "./ai-panel.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { renderInspector } from "./inspector.js";
import { formatDuration, state, waitForTask } from "./runtime.js";
import { findClip, findTrackOfClip, selectClip } from "./selection.js";
import { draw } from "./timeline-view.js";
import { refreshAfterEdit } from "./transport.js";

export let separationTask = null;

// 分离任务栏里也可能在跑"模型下载"阶段，按钮/状态文案要区分开
export let separationTaskKind = "separate";

export let separationTaskClipId = null;

export let separationTimer = null;

export let vocalSplitTask = null;

export let vocalSplitTimer = null;

export let vocalSplitModelId = "UVR_MDXNET_KARA_2.onnx";

export function getVocalSplitModelId() {
  return vocalSplitModelId;
}

export function setVocalSplitModelId(value) {
  vocalSplitModelId = value;
}

export let separationShowPicker = false;

export let separationModelScroll = 0;

export let separationModelSearch = "";

export function separationBusy() {
  return separationTask
    && (separationTask.status === "queued" || separationTask.status === "running");
}

export function isVocalStemClip(clip) {
  if (!clip) return false;
  const asset = state.assetMap.get(clip.asset_id);
  if (asset && ["vocals", "lead", "backing"].includes(asset.stem_role)) return true;
  const text = `${(asset && asset.name) || ""} ${clip.name || ""}`.toLowerCase();
  return text.includes("人声") || text.includes("vocal");
}

// 人声二级拆分可选的模型（UVR 提供的 Karaoke / RoFormer）
export function vocalSplitModels() {
  const uvrStatus = enginesStatus && enginesStatus.uvr;
  return (uvrStatus && uvrStatus.vocal_split_models) || [
    { id: "UVR_MDXNET_KARA_2.onnx", label: "MDX Karaoke 2 · 快（CPU）", cached: true },
    { id: "mel_band_roformer_karaoke_gabox.ckpt", label: "Gabox Roformer · 质量最好", cached: false },
    { id: "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt", label: "Viperx Roformer · 质量高", cached: false },
  ];
}

export function vocalSplitControlsHtml() {
  const running = vocalSplitTask
    && ["queued", "running", "cancelling"].includes(vocalSplitTask.status);
  const models = downloadedSeparationModels(vocalSplitModels());
  if (!models.some((model) => model.id === vocalSplitModelId)) {
    vocalSplitModelId = (models[0] && models[0].id) || "";
  }
  const options = models.map((model) => `
    <option value="${escapeHtml(model.id)}" ${model.id === vocalSplitModelId ? "selected" : ""}>
      ${escapeHtml(model.label)}${model.reused_from ? " · 本机复用" : " · 已下载"}
    </option>
  `).join("");
  const selectedModel = models.find((model) => model.id === vocalSplitModelId) || models[0];
  const modelHint = (selectedModel && selectedModel.desc)
    || "把「人声」拆成「主唱 / 和声」两个推子。";
  const progress = Math.round(((vocalSplitTask && vocalSplitTask.progress) || 0) * 100);
  const stateText = vocalSplitTask ? (vocalSplitTask.message || "处理中…") : "";
  return `
    <div class="vocal-split-box">
      <div class="vocal-split-row">
        ${models.length
          ? `<select id="vocalSplitModel" ${running ? "disabled" : ""}>${options}</select>`
          : '<span class="remix-hint">暂无已下载的人声拆分模型</span>'}
        ${running
          ? '<button class="mini" id="btnCancelVocalSplit">取消</button>'
          : `<button class="mini" id="btnSplitVocals" ${models.length ? "" : "disabled"}>拆分人声</button>`}
      </div>
      ${running ? `
        <div class="progress-bar"><div class="progress-fill" style="width:${progress}%"></div></div>
        <div class="vocal-split-state">${escapeHtml(stateText)}</div>
      ` : models.length
        ? `<div class="remix-hint" id="vocalSplitHint">${escapeHtml(modelHint)}</div>`
        : '<div class="remix-hint"><a href="./tools.html" target="_blank" rel="noopener">去工具与模型页下载模型</a></div>'}
    </div>
  `;
}

// 当前处理对象（片段）的上下文条
export function aiClipContextHtml(clip) {
  const asset = state.assetMap.get(clip.asset_id);
  const track = findTrackOfClip(clip.id);
  const trackIndex = track ? state.tracks.indexOf(track) : 0;
  const color = TRACK_COLORS[((trackIndex % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
  const length = Math.max(0, (clip.src_out || 0) - (clip.src_in || 0));
  return `
    <div class="sep-context">
      <span class="sep-context-dot" style="--track-color:${color}"></span>
      <span class="sep-context-main">
        <span class="sep-context-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-context-meta">${escapeHtml(track ? track.name : "未知轨道")} · ${formatDuration(length)} · 原始素材不会被覆盖</span>
      </span>
      <button type="button" id="btnAiChangeClip" class="mini">更换</button>
    </div>
    ${separationShowPicker
      ? `<div class="sep-clip-list sep-clip-list-inline">
          ${separationClipChoices(state.tracks).map(({ clip: item, track: itemTrack }) => separationClipOptionHtml(item, itemTrack)).join("")}
        </div>`
      : ""}`;
}

export function bindAiClipContext(box) {
  const change = $("btnAiChangeClip");
  if (change) {
    change.addEventListener("click", () => {
      separationShowPicker = !separationShowPicker;
      renderSeparatePanel();
    });
  }
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
      renderSeparatePanel();
    });
  });
}

export function renderSeparateEmpty(box, categoryId = "separate") {
  const category = aiCategoryInfo(categoryId);
  const choices = separationClipChoices(state.tracks);
  const withBack = true;
  box.innerHTML = `
    ${withBack ? aiBackHtml(category.title) : ""}
    <div class="sep-empty">
      <div class="sep-empty-mark"><i class="ui-icon icon-waves"></i></div>
      <div class="sep-empty-title">先选择要处理的片段</div>
      <p class="sep-empty-desc">${escapeHtml(category.title)}作用于片段的原始素材。可以在时间线里点选，也可以从下面直接选一个。</p>
      ${choices.length
        ? `<div class="sep-clip-list">${choices.map(({ clip, track }) => separationClipOptionHtml(clip, track)).join("")}</div>`
        : '<div class="empty">时间线里还没有音频，先从素材库拖一段进来。</div>'}
    </div>`;
  bindAiBack(box);
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
      renderSeparatePanel();
    });
  });
}

export function renderSeparatePanel() {
  const box = $("separator");
  if (!box) return;
  if (!aiCategory) {
    renderAiHome(box);
    return;
  }
  if (isSeparationCategory(aiCategory)) renderSeparationPanel(box);
  else renderAiTool(box, aiCategory);
}

// 「分离」分类的专用界面（沿用原有分离流程）
export function renderSeparationPanel(box) {
  const category = aiCategoryInfo(aiCategory || "separate");
  const clip = findClip(state.selection);

  // 上一个片段的分离结果不应继续挂在当前片段下面
  if (
    separationTask
    && separationTaskClipId
    && (!clip || separationTaskClipId !== clip.id)
    && !["queued", "running", "cancelling"].includes(separationTask.status)
  ) {
    separationTask = null;
    separationTaskClipId = null;
  }

  if (!clip) {
    renderSeparateEmpty(box, aiCategory || "separate");
    return;
  }
  if (!enginesStatus) {
    box.innerHTML = `${aiBackHtml(category.title)}
      <div class="sep-loading"><span class="sep-spinner"></span>正在检测分离引擎…</div>`;
    bindAiBack(box);
    ensureEngines()
      .then(() => {
        updateEngineList();
        renderSeparatePanel();
      })
      .catch((error) => {
        box.innerHTML = `${aiBackHtml(category.title)}<div class="empty">检测失败：${escapeHtml(error.message)}</div>`;
        bindAiBack(box);
      });
    return;
  }

  const demucs = enginesStatus.demucs || {};
  const uvr = enginesStatus.uvr || {};
  const pymss = enginesStatus.pymss || {};
  const running = separationTask
    && ["queued", "running", "cancelling"].includes(separationTask.status);
  const engineIds = ["demucs", "uvr", "pymss"];
  const compatibleEngineIds = engineIds.filter((id) => {
    const availableEngine = enginesStatus[id];
    return availableEngine
      && modelsForSeparationCategory(availableEngine.models || [], aiCategory).length > 0;
  });
  const categoryEngineChosen = Boolean(separationOptions.categoryEngineChosen[aiCategory]);
  let engineId = normalizeEngine(
    separationOptions.categoryEngines[aiCategory] || separationOptions.engine,
  );
  const hasDownloadedCategoryModels = (id) => downloadedSeparationModels(
    modelsForSeparationCategory(enginesStatus[id].models || [], aiCategory),
  ).length > 0;
  const downloadedEngineId = compatibleEngineIds.find(hasDownloadedCategoryModels);
  if (
    compatibleEngineIds.length
    && (!compatibleEngineIds.includes(engineId)
      || (!categoryEngineChosen && !hasDownloadedCategoryModels(engineId) && downloadedEngineId))
  ) {
    engineId = downloadedEngineId || compatibleEngineIds[0];
  }
  separationOptions.categoryEngines[aiCategory] = engineId;
  separationOptions.engine = engineId;
  const engine = engineId === "uvr" ? uvr : engineId === "pymss" ? pymss : demucs;
  // 运行列表只暴露本机可用模型；未下载模型通过模型管理入口获取。
  const compatibleModels = modelsForSeparationCategory(engine.models || [], aiCategory);
  const models = downloadedSeparationModels(compatibleModels);
  const catalogEntry = fullCatalogState[engineId];
  ensureFullCatalog(engineId);

  let modelId = separationOptions.modelByEngine[engineId];
  if (!modelId || !models.some((item) => item.id === modelId)) {
    modelId = models.length ? models[0].id : "";
  }
  separationOptions.modelByEngine[engineId] = modelId;
  separationOptions.model = modelId;

  const engineCuda = engineId === "uvr"
    ? Boolean(uvr.cuda || uvr.onnx_cuda)
    : engineId === "pymss"
      ? Boolean(pymss.cuda)
      : Boolean(demucs.cuda);
  if (!engineCuda) separationOptions.device = "cpu";
  const device = engineCuda && separationOptions.device !== "cpu" ? "cuda" : "cpu";

  const modelInfo = models.find((item) => item.id === modelId) || null;
  const cacheHint = modelInfo && modelInfo.reused_from
    ? `复用本机已有模型：${modelInfo.reused_from}`
    : "模型已下载，不会重复下载。";
  const extraHint = modelId === "htdemucs_ft"
    ? "进度条显示 4 个模型合并后的总进度。"
    : "";

  const asset = state.assetMap.get(clip.asset_id);
  const track = findTrackOfClip(clip.id);
  const trackIndex = track ? state.tracks.indexOf(track) : 0;
  const trackColor = TRACK_COLORS[((trackIndex % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
  const clipLength = Math.max(0, (clip.src_out || 0) - (clip.src_in || 0));
  const groups = separationModelGroups(engineId, models);
  const modelSpec = models.find((item) => item.id === modelId);
  const stemCount = modelSpec
    ? separationOutputCount(modelSpec, engineId)
    : 0;

  const engineCard = (id, info) => {
    const available = Boolean(info.available);
    const gpu = id === "uvr" ? Boolean(info.cuda || info.onnx_cuda) : Boolean(info.cuda);
    const stateText = !available ? "不可用" : gpu ? "GPU" : "CPU";
    const baseDesc = id === "uvr"
      ? "MDX · RoFormer · 人声/伴奏"
      : id === "pymss"
        ? "PyMSS 官方模型目录 · SOTA 合集"
        : "四轨 · 鼓/贝斯/人声/其他";
    const desc = `${baseDesc} · ${aiModelCatalogSummary(id)}`;
    const label = id === "uvr" ? "UVR / MDX" : id === "pymss" ? "PyMSS" : "Demucs";
    return `
      <button type="button" class="sep-engine ${engineId === id ? "active" : ""} ${available ? "" : "is-off"}"
        data-engine="${id}" ${running ? "disabled" : ""} title="${escapeHtml(available ? desc : (info.error || desc))}">
        <span class="sep-engine-top">
          <span class="sep-engine-name">${label}</span>
          <span class="sep-pill ${available ? "ok" : "off"}">${stateText}</span>
        </span>
        <span class="sep-engine-desc">${escapeHtml(desc)}</span>
      </button>`;
  };

  const modelCard = (model, group) => {
    const active = model.id === modelId;
    const badge = `<span class="model-badge ${model.reused_from ? "reuse" : "ok"}">${model.reused_from ? "本机复用" : "已下载"}</span>`;
    const subgroup = group && group.subgroups ? group.subgroups.get(model) : "";
    const metaText = separationModelSpec(model) || model.id;
    return `
      <button type="button" class="model-card ${active ? "active" : ""}" data-model="${escapeHtml(model.id)}"
        data-search="${escapeHtml(`${model.id} ${model.label || ""} ${model.desc || ""} ${model.group || ""} ${separationModelSpec(model)}`.toLowerCase())}"
        ${running ? "disabled" : ""} title="${escapeHtml(model.desc || model.label || model.id)}">
        <span class="model-card-top">
          <span class="model-name">${escapeHtml(separationModelTitle(model))}</span>
          ${badge}
        </span>
        <span class="model-meta">${subgroup ? `<span class="model-cat-tag">${escapeHtml(subgroup)}</span>` : ""}${escapeHtml(metaText)}</span>
      </button>`;
  };

  const pickerHtml = separationShowPicker
    ? `<div class="sep-clip-list sep-clip-list-inline">
        ${separationClipChoices(state.tracks).map(({ clip: item, track: itemTrack }) => separationClipOptionHtml(item, itemTrack)).join("")}
      </div>`
    : "";

  box.innerHTML = `
    ${aiBackHtml(category.title)}
    <div class="sep-context">
      <span class="sep-context-dot" style="--track-color:${trackColor}"></span>
      <span class="sep-context-main">
        <span class="sep-context-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-context-meta">${escapeHtml(track ? track.name : "未知轨道")} · ${formatDuration(clipLength)} · 原始素材不会被覆盖</span>
      </span>
      <button type="button" id="btnSepChangeClip" class="mini">更换</button>
    </div>
    ${pickerHtml}

    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">运算设备</span>
        <div class="seg seg-sm">
          <button type="button" class="seg-btn ${device === "cuda" ? "active" : ""}" data-device="cuda" ${!engineCuda || running ? "disabled" : ""}>GPU</button>
          <button type="button" class="seg-btn ${device === "cpu" ? "active" : ""}" data-device="cpu" ${running ? "disabled" : ""}>CPU</button>
        </div>
        <span class="sep-inline-note">${engineCuda ? "CUDA 可用" : "未检测到 GPU 加速"}</span>
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>分离引擎</span></div>
      <div class="sep-engine-grid">
        ${(compatibleEngineIds.length ? compatibleEngineIds : ["demucs", "uvr", "pymss"])
          .map((id) => engineCard(id, id === "uvr" ? uvr : id === "pymss" ? pymss : demucs))
          .join("")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>已下载模型</span>
        <button type="button" id="btnRefreshCatalog" class="sep-link" ${engineId === "demucs" ? "disabled" : ""} title="强制刷新官方模型目录（重新读取模型列表）">刷新目录</button>
        <button type="button" id="btnScanModels" class="sep-link" ${running ? "disabled" : ""} title="重新扫描本机模型目录">重新扫描</button>
        <a class="sep-link" href="./tools.html?manage=1" target="_blank" rel="noopener" title="管理模型搜索目录：启用/停用、添加目录">管理目录</a>
        <a class="sep-link" href="./tools.html" target="_blank" rel="noopener" title="打开工具与模型下载页">下载模型</a>
      </div>
      <div class="sep-model-search-row">
        <input id="sepModelSearch" class="sep-model-search" type="search" autocomplete="off"
          placeholder="搜索 ${models.length} 个已下载模型：名称 / 文件名 / 分类"
          value="${escapeHtml(separationModelSearch)}">
        <span class="sep-model-loading ${catalogEntry && catalogEntry.loading ? "" : "hidden"}" id="sepModelLoading">加载完整目录…</span>
        ${catalogEntry && catalogEntry.error
          ? `<span class="sep-model-load-error" title="${escapeHtml(catalogEntry.error)}">目录加载失败</span>`
          : ""}
      </div>
      <div class="sep-model-list">
        ${groups.map((group) => `
          <div class="sep-model-group">
            <div class="sep-model-group-title${group.downloaded ? " is-downloaded" : ""}">${escapeHtml(group.title)} · ${group.models.length}</div>
            ${group.models.map((model) => modelCard(model, group)).join("")}
          </div>
        `).join("") || `<div class="empty">${catalogEntry && catalogEntry.loading
          ? "正在读取完整模型目录并统计已下载模型…"
          : `当前引擎没有已下载的${escapeHtml(category.title)}模型。`}</div>`}
      </div>
      <div class="sep-model-empty hidden" id="sepModelEmpty">没有匹配的模型（清空搜索可看全部）</div>
      <div class="sep-model-desc">
        <p>${escapeHtml((modelInfo && modelInfo.desc) || "选择模型后这里会显示用途与速度说明。")}</p>
        <p class="${modelInfo ? "is-ok" : "is-warn"}">${escapeHtml(modelInfo ? cacheHint : "尚无已下载模型")}</p>
        ${extraHint ? `<p>${escapeHtml(extraHint)}</p>` : ""}
      </div>
    </div>

    ${engine.available ? "" : `<div class="sep-engine-error">${escapeHtml(engine.error || "当前引擎未就绪")}</div>`}

    <div class="sep-task ${separationTask ? "" : "hidden"}" id="taskBox">
      <div class="sep-task-head">
        <span id="taskStatus" class="sep-task-state">等待中</span>
        <span id="taskPct" class="sep-task-pct">0%</span>
      </div>
      <div class="progress-bar"><div class="progress-fill" id="taskFill"></div></div>
      <div class="task-message" id="taskMessage"></div>
      <details class="sep-log">
        <summary>运行日志</summary>
        <pre class="command mini-command task-log" id="taskLog"></pre>
      </details>
    </div>

    <div class="sep-actions">
      ${modelId
        ? `<button id="btnSeparate" class="primary sep-run" ${!engine.available || running ? "disabled" : ""}>${running ? "分离中…" : "分离并创建子轨"}</button>`
        : `<a class="primary sep-run" href="./tools.html" target="_blank" rel="noopener">去下载模型</a>`}
      ${running ? '<button id="btnCancelSeparate" class="danger-outline sep-cancel">取消任务</button>' : ""}
    </div>
    <p class="sep-footnote">${running
      ? "任务在后台运行并创建子轨，可以继续编辑其他片段。"
      : category.id === "separate"
        ? "将输出人声与伴奏两条子轨，并放到所选片段所在主轨下；原始素材不会被覆盖。"
          : modelId
            ? `将输出 ${stemCount} 条乐器 / 声部分轨，并创建到所选主轨下的子轨。`
            : "选择多轨 / 分乐器模型后，结果会自动放到所选主轨下的新建子轨。"}</p>
  `;

  const changeClip = $("btnSepChangeClip");
  if (changeClip) {
    changeClip.addEventListener("click", () => {
      separationShowPicker = !separationShowPicker;
      renderSeparatePanel();
    });
  }
  box.querySelectorAll("[data-sep-clip]").forEach((element) => {
    element.addEventListener("click", () => {
      selectClip(element.dataset.sepClip);
      separationShowPicker = false;
      renderInspector();
      draw();
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      const next = normalizeEngine(element.dataset.engine);
      if (next !== engineId) separationModelSearch = "";
      separationOptions.categoryEngines[aiCategory] = next;
      separationOptions.categoryEngineChosen[aiCategory] = true;
      separationOptions.engine = next;
      separationModelScroll = 0;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-model]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.modelByEngine[engineId] = element.dataset.model;
      separationOptions.model = element.dataset.model;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-device]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.device = element.dataset.device === "cpu" ? "cpu" : "cuda";
      renderSeparatePanel();
    });
  });

  const modelList = box.querySelector(".sep-model-list");
  if (modelList) {
    modelList.scrollTop = separationModelScroll;
    modelList.addEventListener("scroll", () => {
      separationModelScroll = modelList.scrollTop;
    });
  }

  const sepSearchInput = $("sepModelSearch");
  if (sepSearchInput) {
    sepSearchInput.addEventListener("input", () => {
      separationModelSearch = sepSearchInput.value;
      filterSepModels(separationModelSearch);
    });
  }
  const refreshCatalogButton = $("btnRefreshCatalog");
  if (refreshCatalogButton) {
    refreshCatalogButton.addEventListener("click", () => {
      if (engineId === "demucs") return;
      refreshCatalogButton.disabled = true;
      refreshCatalogButton.textContent = "刷新中…";
      reloadFullCatalog(engineId);
    });
  }

  const scanModelsButton = $("btnScanModels");
  if (scanModelsButton) {
    scanModelsButton.addEventListener("click", async () => {
      scanModelsButton.disabled = true;
      scanModelsButton.textContent = "扫描中…";
      try {
        await api.scanModels();
        setEnginesStatus(await api.getEngines(true));
        updateEngineList();
        renderSeparatePanel();
        setStatus("已更新本地模型索引", "ok");
      } catch (error) {
        scanModelsButton.disabled = false;
        scanModelsButton.textContent = "重新扫描";
        setStatus(
          error.status === 404
            ? "后端服务还是旧版本，请重启 start.bat 后再扫描"
            : `扫描失败：${error.message}`,
          "error",
        );
      }
    });
  }
  const button = $("btnSeparate");
  if (button) button.addEventListener("click", startSeparation);
  const cancelButton = $("btnCancelSeparate");
  if (cancelButton) cancelButton.addEventListener("click", cancelSeparation);
  bindAiBack(box);

  if (separationModelSearch.trim()) filterSepModels(separationModelSearch);
  updateTaskUI();
}

export async function downloadSepModel(engineId, modelId) {
  setStatus(`模型「${modelId}」尚未下载，正在下载…`);
  try {
    const result = await api.downloadModel(engineId, modelId);
    separationTaskKind = "download";
    separationTask = {
      id: result.task_id,
      status: "queued",
      progress: 0,
      message: "正在下载模型…",
      log: "",
      result: null,
    };
    separationShowPicker = false;
    renderSeparatePanel();
    await waitForTask(result.task_id, (task) => {
      separationTask = task;
      updateTaskUI();
    }, 400);
  } catch (error) {
    separationTaskKind = "separate";
    if (separationTask) {
      separationTask = { ...separationTask, status: "error", message: error.message };
      updateTaskUI();
    }
    setStatus(`模型下载失败：${error.message}`, "error");
    return false;
  }
  separationTaskKind = "separate";
  separationTask = null;
  const engine = enginesStatus && enginesStatus[engineId];
  const info = engine && (engine.models || []).find((item) => item.id === modelId);
  if (info) info.cached = true;
  renderSeparatePanel();
  ensureEngines(true)
    .then(() => {
      updateEngineList();
      if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
    })
    .catch(() => {});
  setStatus(`模型下载完成：${modelId}`, "ok");
  return true;
}

export async function startSeparation() {
  const clip = findClip(state.selection);
  if (!clip) return;
  const sourceSeparation = isSeparationCategory(aiCategory);
  const idleButtonLabel = sourceSeparation ? "分离并创建子轨" : "开始处理";
  const runningButtonLabel = sourceSeparation ? "分离中…" : "处理中…";
  const engineId = normalizeEngine(separationOptions.engine);
  const engine = enginesStatus ? enginesStatus[engineId] : null;
  if (!engine || !engine.available) {
    const label = engineId === "uvr" ? "UVR" : engineId === "pymss" ? "PyMSS" : "Demucs";
    setStatus(`${label} 未就绪，请在工具页安装后再试`, "warn");
    return;
  }
  if (!separationOptions.model) {
    setStatus("请先选择一个分离模型", "warn");
    return;
  }

  const button = $("btnSeparate");
  // PyMSS 缺模型时先显式下载（带进度），下完再分离，不让 infer 在后台偷偷下
  if (pymssNeedsDownload(engineId, separationOptions.model, enginesStatus)) {
    if (button) {
      button.disabled = true;
      button.textContent = "下载模型中…";
    }
    const ready = await downloadSepModel(engineId, separationOptions.model);
    if (!ready) {
      if (button) {
        button.disabled = false;
        button.textContent = idleButtonLabel;
      }
      return;
    }
  }

  if (button) {
    button.disabled = true;
    button.textContent = runningButtonLabel;
  }
  const engineLabel = engineId === "uvr" ? "UVR" : engineId === "pymss" ? "PyMSS" : "Demucs";
  setStatus(sourceSeparation
    ? `正在启动 ${engineLabel} 分离并创建子轨…`
    : `正在启动 ${engineLabel} AI 处理任务…`);

  try {
    const result = await api.separate(clip.id, {
      engine: engineId,
      model: separationOptions.model,
      device: separationOptions.device,
      place: sourceSeparation ? true : separationOptions.place,
      mode: sourceSeparation ? "tracks" : separationOptions.mode,
    });
    separationTaskClipId = clip.id;
    separationShowPicker = false;
    separationTask = {
      id: result.task_id,
      status: result.cached ? "done" : "queued",
      progress: result.cached ? 1 : 0,
      message: result.cached ? "已复用上次分离结果" : "排队中…",
      log: "",
      result: null,
    };
    renderSeparatePanel();
    pollSeparation();
  } catch (error) {
    setStatus(`启动失败：${error.message}`, "error");
    if (button) {
      button.disabled = false;
      button.textContent = idleButtonLabel;
    }
  }
}

export async function cancelSeparation() {
  if (!separationTask) return;
  try {
    await api.cancelTask(separationTask.id);
    setStatus("正在取消分离任务…", "warn");
  } catch (error) {
    setStatus(`取消失败：${error.message}`, "error");
  }
}

export function pollSeparation() {
  clearTimeout(separationTimer);
  const tick = async () => {
    if (!separationTask) return;
    try {
      const task = await api.getTask(separationTask.id);
      separationTask = task;
      updateTaskUI();

      if (task.status === "done") {
        const count = task.result && task.result.assets ? task.result.assets.length : 0;
        const placed = task.result ? task.result.placed : 0;
        const mode = task.result ? task.result.mode : "tracks";
        const cached = Boolean(task.result && task.result.cached);
        await refreshAfterEdit();
        // 后台刷新模型缓存状态，不阻塞完成提示
        ensureEngines(true)
          .then(() => {
            updateEngineList();
            if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
          })
          .catch(() => {});
        renderSeparatePanel();
        // 降噪 / 去混响的分类界面上不强制跳到检查器，留在原界面看结果
        const fromSeparation = !aiCategory || isSeparationCategory(aiCategory);
        const taskLabel = aiCategory === "denoise"
          ? "降噪"
          : aiCategory === "dereverb"
            ? "去混响"
            : "分离";
        if (mode === "remix") {
          if (fromSeparation) {
            const inspectTab = document.querySelector('.tab[data-tab="inspect"]');
            if (inspectTab) inspectTab.click();
          }
          setStatus(
            cached
              ? `已复用上次${taskLabel}结果，没有重复处理`
              : (fromSeparation
                ? "分离完成：已生成原地再平衡片段，在检查器里调节各轨音量"
                : `${taskLabel}完成：结果已写回片段`),
            "ok",
          );
        } else {
          setStatus(
            cached
              ? `已复用上次分离结果，放入 ${placed} 条子轨`
              : `分离完成：新增 ${count} 条音轨${placed ? `，已放入 ${placed} 条子轨` : ""}`,
            "ok",
          );
        }
        return;
      }
      if (task.status === "cancelled") {
        setStatus("处理任务已取消", "warn");
        renderSeparatePanel();
        return;
      }
      if (task.status === "error") {
        setStatus(`处理失败：${task.message}`, "error");
        renderSeparatePanel();
        return;
      }
      separationTimer = setTimeout(tick, 900);
    } catch (error) {
      setStatus(`任务状态获取失败：${error.message}`, "error");
      separationTimer = setTimeout(tick, 1800);
    }
  };
  tick();
}

// 人声二级拆分：主唱 / 和声，结果直接并入原再平衡推子
export async function startVocalSplit(clipId, model, engine = "uvr") {
  try {
    setStatus("正在启动人声拆分…");
    const result = await api.splitVocals(clipId, model, engine);
    vocalSplitTask = {
      id: result.task_id,
      status: "queued",
      message: "排队中…",
    };
    renderInspector();
    pollVocalSplit();
  } catch (error) {
    setStatus(`人声拆分失败：${error.message}`, "error");
  }
}

export async function cancelVocalSplitTask() {
  if (!vocalSplitTask) return;
  try {
    await api.cancelTask(vocalSplitTask.id);
    setStatus("正在取消人声拆分…", "warn");
  } catch (error) {
    setStatus(`取消失败：${error.message}`, "error");
  }
}

export function pollVocalSplit() {
  clearTimeout(vocalSplitTimer);
  const tick = async () => {
    if (!vocalSplitTask) return;
    try {
      const task = await api.getTask(vocalSplitTask.id);
      vocalSplitTask = task;
      if (task.status === "done") {
        vocalSplitTask = null;
        await refreshAfterEdit();
        ensureEngines(true).then(() => updateEngineList()).catch(() => {});
        const inspectTab = document.querySelector('.tab[data-tab="inspect"]');
        if (inspectTab) inspectTab.click();
        setStatus("主唱 / 和声拆分完成，现在可以在再平衡里分别调节", "ok");
        refreshAiPanel();
        return;
      }
      if (task.status === "cancelled") {
        vocalSplitTask = null;
        setStatus("人声拆分已取消", "warn");
        renderInspector();
        refreshAiPanel();
        return;
      }
      if (task.status === "error") {
        vocalSplitTask = null;
        setStatus(`人声拆分失败：${task.message}`, "error");
        renderInspector();
        refreshAiPanel();
        return;
      }
      setStatus(`人声拆分：${task.message || "处理中…"}`);
      renderInspector();
      refreshAiPanel();
      vocalSplitTimer = setTimeout(tick, 900);
    } catch (error) {
      setStatus(`人声拆分状态获取失败：${error.message}`, "error");
      vocalSplitTimer = setTimeout(tick, 1800);
    }
  };
  tick();
}
