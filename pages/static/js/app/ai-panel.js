// Musicx 工作区 · AI 处理面板（分类首页与各分类界面）
import { api } from "../api.js";
import { downloadedSeparationModels, modelCategory, modelsForSeparationCategory, normalizeEngine, separationModelSpec, separationModelTitle, vocalModelsFromEngines } from "../separation-model.js";
import { enginesStatus, ensureEngines, ensureFullCatalog, fullCatalogState, separationOptions, updateEngineList, updateTaskUI } from "./ai-catalog.js";
import { pollUtilityTask, runAiDenoise, startMastering } from "./analysis.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { activeLyricLane, persistLyrics, renderLyricsLines } from "./lyrics.js";
import { clamp, formatBytes, state } from "./runtime.js";
import { findClip } from "./selection.js";
import { aiClipContextHtml, bindAiClipContext, cancelSeparation, cancelVocalSplitTask, isVocalStemClip, renderSeparateEmpty, renderSeparatePanel, separationTask, setVocalSplitModelId, startSeparation, startVocalSplit, vocalSplitModels, vocalSplitTask } from "./separation.js";
import { draw } from "./timeline-view.js";
import { refreshAfterEdit } from "./transport.js";

// ---------------------------------------------------------------------------
// AI 处理 · 分类面板
// 分类首页 -> 每个分类的专用界面（选引擎 / 方式 / 模型）。
// 处理列表只显示已下载模型；没有可用模型时，给出明确的模型管理入口。
// ---------------------------------------------------------------------------

export const AI_CATEGORIES = [
  {
    id: "separate",
    title: "人声 / 伴奏分离",
    desc: "把歌曲分成独立的人声与伴奏轨道",
    hint: "固定分轨输出 · 自动创建子轨",
  },
  {
    id: "vocals",
    title: "人声拆分",
    desc: "主唱 / 和声 / 伴唱",
    hint: "把已唱的人声再拆成两条推子",
  },
  {
    id: "instrumental",
    title: "伴奏拆分",
    desc: "继续拆分鼓、贝斯、吉他等伴奏乐器",
    hint: "多轨 / 分乐器模型",
  },
  {
    id: "denoise",
    title: "AI 降噪",
    desc: "环境噪声、底噪、电流声",
    hint: "DeepFilterNet 或降噪模型",
  },
  {
    id: "dereverb",
    title: "去混响",
    desc: "空间残响、房间反射",
    hint: "UVR / PyMSS 去混响模型",
  },
  {
    id: "master",
    title: "母带",
    desc: "参考母带匹配 / 响度对齐",
    hint: "Matchering 参考母带",
  },
  {
    id: "lyrics",
    title: "歌词识别",
    desc: "人声转文字并自动对齐时间轴",
    hint: "faster-whisper 本地识别",
  },
];

// null 表示停留在分类首页
export let aiCategory = null;

export const aiCategoryState = {
  vocals: { model: "", engine: "", engineChosen: false },
  denoise: { engine: "", engineChosen: false },
  dereverb: { engine: "", engineChosen: false },
};

export let aiMasterMode = "reference";

export let aiLoudnessTarget = -14;

export function aiCategoryInfo(id) {
  return AI_CATEGORIES.find((item) => item.id === id) || AI_CATEGORIES[0];
}

export function isSeparationCategory(id) {
  return id === "separate" || id === "instrumental";
}

// 引擎是否就绪 + 用 GPU 还是 CPU
export function aiEngineState(id) {
  if (!enginesStatus) return { available: false, text: "检测中", gpu: false };
  if (id === "deepfilter") {
    const status = enginesStatus.denoise || {};
    return {
      available: Boolean(status.available),
      text: status.available ? "就绪" : "未安装",
      gpu: false,
      error: status.error || "",
    };
  }
  if (id === "matchering") {
    const status = enginesStatus.mastering || {};
    return {
      available: Boolean(status.available),
      text: status.available ? "就绪" : "未安装",
      gpu: false,
      error: status.error || "",
    };
  }
  const status = enginesStatus[id] || {};
  const gpu = id === "uvr" ? Boolean(status.cuda || status.onnx_cuda) : Boolean(status.cuda);
  return {
    available: Boolean(status.available),
    text: status.available ? (gpu ? "GPU" : "CPU") : "不可用",
    gpu,
    error: status.error || "",
  };
}

export function aiEngineLabel(id) {
  if (id === "deepfilter") return "DeepFilterNet";
  if (id === "matchering") return "Matchering";
  if (id === "uvr") return "UVR / MDX";
  if (id === "pymss") return "PyMSS";
  return "Demucs";
}

export function aiModelCatalogSummary(id) {
  const engine = enginesStatus && enginesStatus[id];
  if (!engine) return "模型状态未知";
  const models = (engine.models || []).filter((model) => model && model.id && model.supported !== false);
  const cached = downloadedSeparationModels(models).length;
  const catalog = fullCatalogState[id];
  if (id === "demucs" || (catalog && catalog.loaded)) {
    return `${cached} / ${models.length} 个已下载`;
  }
  if (catalog && catalog.loading) return "正在统计本机模型…";
  if (catalog && catalog.error) return `目录读取失败 · ${cached} 个已知模型`;
  return `${cached} 个已知模型已下载`;
}

// 模型归到哪个分类：分组 + 模型名一起判断（去混响 / 降噪 / 人声拆分 / 分离）
export function aiModelMatches(category, model) {
  return modelCategory(model) === category;
}

// 分类下可用的模型（已下载的排前面）
export function aiCategoryModels(category, engineId) {
  const out = [];
  const modelGroup = isSeparationCategory(category) ? "separate" : category;
  const engines = engineId
    ? [engineId]
    : modelGroup === "separate" ? ["demucs", "uvr", "pymss"] : ["uvr", "pymss"];
  engines.forEach((id) => {
    const engine = enginesStatus && enginesStatus[id];
    if (!engine || !engine.available) return;
    (engine.models || []).forEach((model) => {
      if (!model || !model.id || model.supported === false) return;
      const classification = modelCategory(model);
      if (
        !aiModelMatches(modelGroup, model)
        && !(isSeparationCategory(category) && classification === "other")
      ) return;
      if (out.some((item) => item.id === model.id && item.engine === id)) return;
      out.push({ ...model, engine: id });
    });
  });
  const filtered = isSeparationCategory(category)
    ? modelsForSeparationCategory(out, category)
    : out;
  filtered.sort((a, b) => Number(Boolean(b.cached || b.reused_from))
    - Number(Boolean(a.cached || a.reused_from)));
  return filtered;
}

export function aiCatalogPending(engineIds) {
  return engineIds.some((id) => {
    if (!enginesStatus || !enginesStatus[id] || !enginesStatus[id].available || id === "demucs") return false;
    const entry = fullCatalogState[id];
    return Boolean(entry && !entry.loaded && !entry.error);
  });
}

export function aiCatalogFailed(engineIds) {
  return engineIds.some((id) => Boolean(fullCatalogState[id] && fullCatalogState[id].error));
}

export function aiCategoryStatus(categoryId) {
  if (!enginesStatus) return { text: "正在检测…", ok: false };
  if (isSeparationCategory(categoryId)) {
    if (aiCatalogPending(["uvr", "pymss"])) return { text: "正在统计本机模型", ok: true };
    const models = aiCategoryModels(categoryId);
    const ready = new Set(models
      .filter((model) => enginesStatus[model.engine] && enginesStatus[model.engine].available)
      .map((model) => model.engine));
    const cached = downloadedSeparationModels(models).length;
    if (aiCatalogFailed(["uvr", "pymss"])) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    if (!ready.size) {
      return { text: models.length ? "需要安装引擎" : "暂无兼容模型", ok: false };
    }
    return cached
      ? { text: `${ready.size} 个引擎 · ${cached} 个已下载模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "vocals") {
    const ready = ["uvr", "pymss"].filter((id) => enginesStatus[id] && enginesStatus[id].available);
    if (!ready.length) return { text: "需要安装 UVR 或 PyMSS", ok: false };
    if (aiCatalogPending(["uvr", "pymss"])) return { text: "正在统计本机模型", ok: true };
    const models = vocalModelsFromEngines(enginesStatus, vocalSplitModels());
    const cached = downloadedSeparationModels(models).length;
    if (aiCatalogFailed(["uvr", "pymss"])) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    return cached
      ? { text: `已下载 ${cached} 个模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "denoise") {
    if (aiCatalogPending(["uvr", "pymss"])) {
      return { text: aiEngineState("deepfilter").available ? "DeepFilterNet 就绪 · 正在统计模型" : "正在统计本机模型", ok: true };
    }
    const cached = downloadedSeparationModels(aiCategoryModels("denoise")).length;
    if (aiCatalogFailed(["uvr", "pymss"]) && !aiEngineState("deepfilter").available) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    if (aiEngineState("deepfilter").available) {
      return { text: `DeepFilterNet 就绪 · ${cached} 个模型已下载`, ok: true };
    }
    return cached
      ? { text: `已下载 ${cached} 个降噪模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "dereverb") {
    if (aiCatalogPending(["uvr", "pymss"])) return { text: "正在统计本机模型", ok: true };
    const cached = downloadedSeparationModels(aiCategoryModels("dereverb")).length;
    if (aiCatalogFailed(["uvr", "pymss"])) {
      return { text: cached ? `${cached} 个已知模型 · 目录读取失败` : "模型目录读取失败", ok: cached > 0 };
    }
    return cached
      ? { text: `已下载 ${cached} 个去混响模型`, ok: true }
      : { text: "暂无已下载模型", ok: false };
  }
  if (categoryId === "master") {
    return aiEngineState("matchering").available
      ? { text: "Matchering 就绪", ok: true }
      : { text: "需要安装母带工具", ok: false };
  }
  if (categoryId === "lyrics") {
    const status = (enginesStatus && enginesStatus.transcribe) || {};
    return status.available
      ? { text: "faster-whisper 就绪", ok: true }
      : { text: "需要安装识别工具", ok: false };
  }
  return { text: "", ok: false };
}

export function aiBackHtml(title) {
  return `
    <div class="ai-back">
      <button type="button" class="mini" data-ai-back>← 分类</button>
      <span class="ai-back-title">${escapeHtml(title)}</span>
      <a class="sep-link" href="./tools.html" target="_blank" rel="noopener">工具与模型</a>
    </div>`;
}

export function bindAiBack(box) {
  const back = box.querySelector("[data-ai-back]");
  if (back) {
    back.addEventListener("click", () => {
      aiCategory = null;
      renderSeparatePanel();
    });
  }
}

// 任务进展时刷新 AI 处理界面（停在分类首页时不打扰）
export function refreshAiPanel() {
  const box = $("separator");
  if (!box || box.classList.contains("hidden") || !aiCategory) return;
  renderSeparatePanel();
}

// 引擎选择卡（带就绪状态）
export function aiEngineCard(id, active) {
  const status = aiEngineState(id);
  const baseDesc = {
    deepfilter: "内置 AI 降噪 · 无需模型",
    matchering: "参考音频母带匹配",
    uvr: "MDX · RoFormer · 模型最全",
    pymss: "PyMSS 官方模型目录 · SOTA 合集",
    demucs: "四轨 · 鼓/贝斯/人声/其他",
  }[id] || "";
  const desc = ["uvr", "pymss", "demucs"].includes(id)
    ? `${baseDesc} · ${aiModelCatalogSummary(id)}`
    : baseDesc;
  return `
    <button type="button" class="sep-engine ${active ? "active" : ""} ${status.available ? "" : "is-off"}"
      data-ai-engine="${id}" title="${escapeHtml(status.available ? desc : (status.error || desc))}">
      <span class="sep-engine-top">
        <span class="sep-engine-name">${escapeHtml(aiEngineLabel(id))}</span>
        <span class="sep-pill ${status.available ? "ok" : "off"}">${escapeHtml(status.text)}</span>
      </span>
      <span class="sep-engine-desc">${escapeHtml(desc)}</span>
    </button>`;
}

// 模型行：只显示已下载 / 未下载；未下载给跳转工具页的下载入口
export function aiModelRowHtml(model, selected, running) {
  const cached = Boolean(model.cached || model.reused_from);
  const spec = separationModelSpec(model) || model.id;
  const size = model.size ? formatBytes(model.size) : "";
  return `
    <div class="ai-model-row ${selected ? "active" : ""} ${cached ? "is-cached" : ""}">
      <button type="button" class="ai-model-pick" data-ai-model="${escapeHtml(model.id)}"
        data-ai-model-engine="${escapeHtml(model.engine)}" ${running ? "disabled" : ""}
        title="${escapeHtml(model.desc || model.label || model.id)}">
        <span class="ai-model-main">
          <span class="ai-model-name">${escapeHtml(separationModelTitle(model))}</span>
          <span class="ai-model-meta">${escapeHtml([aiEngineLabel(model.engine), spec, size].filter(Boolean).join(" · "))}</span>
        </span>
        <span class="model-badge ok">${model.reused_from ? "本机复用" : "已下载"}</span>
      </button>
    </div>`;
}

// 分类首页
export function renderAiHome(box) {
  if (enginesStatus) {
    ensureFullCatalog("uvr");
    ensureFullCatalog("pymss");
  }
  const cards = AI_CATEGORIES.map((category) => {
    const status = aiCategoryStatus(category.id);
    return `
      <button type="button" class="ai-cat" data-ai-cat="${category.id}">
        <span class="ai-cat-top">
          <span class="ai-cat-title">${escapeHtml(category.title)}</span>
          <span class="sep-pill ${status.ok ? "ok" : "off"}">${escapeHtml(status.text)}</span>
        </span>
        <span class="ai-cat-desc">${escapeHtml(category.desc)}</span>
        <span class="ai-cat-hint">${escapeHtml(category.hint)}</span>
      </button>`;
  }).join("");
  const clip = findClip(state.selection);
  box.innerHTML = `
    <div class="ai-home">
      <div class="ai-home-head">
        <div class="ai-home-title">AI 处理</div>
        <p class="ai-home-desc">先选处理类型，再选择已下载模型；需要更多模型时可前往工具页下载。</p>
      </div>
      <div class="ai-cat-grid">${cards}</div>
      <div class="ai-home-foot">${clip
        ? `当前片段：<b>${escapeHtml(clip.name || "未命名片段")}</b>，进入分类后可直接开始。`
        : "先在时间线上选中一个音频片段，处理只读取原始素材并生成新文件。"}</div>
    </div>`;
  box.querySelectorAll("[data-ai-cat]").forEach((element) => {
    element.addEventListener("click", () => {
      aiCategory = element.dataset.aiCat;
      renderSeparatePanel();
      if (!enginesStatus) {
        ensureEngines()
          .then(() => {
            updateEngineList();
            if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
          })
          .catch(() => {});
      }
    });
  });
  if (!enginesStatus) {
    ensureEngines()
      .then(() => {
        updateEngineList();
        if (!$("separator").classList.contains("hidden") && !aiCategory) renderSeparatePanel();
      })
      .catch(() => {});
  }
}

// 分类子界面调度
export function renderAiTool(box, categoryId) {
  const category = aiCategoryInfo(categoryId);
  const clip = findClip(state.selection);
  if (!enginesStatus) {
    box.innerHTML = `${aiBackHtml(category.title)}
      <div class="sep-loading"><span class="sep-spinner"></span>正在检测处理引擎…</div>`;
    bindAiBack(box);
    ensureEngines()
      .then(() => {
        updateEngineList();
        if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
      })
      .catch((error) => {
        box.innerHTML = `${aiBackHtml(category.title)}
          <div class="empty">检测失败：${escapeHtml(error.message)}</div>`;
        bindAiBack(box);
      });
    return;
  }
  if (!clip) {
    renderSeparateEmpty(box, categoryId);
    return;
  }
  if (categoryId === "master") renderAiMaster(box, clip, category);
  else if (categoryId === "vocals") renderAiVocals(box, clip, category);
  else if (categoryId === "lyrics") renderAiLyrics(box, clip, category);
  else renderAiModelTool(box, clip, category);
}

// 歌词识别（faster-whisper）：选中片段 → 逐句转写到当前歌词轨
export const lyricsToolState = {
  model: "small",
  language: "auto",
  running: false,
  lastCount: 0,
  lastClipId: "",
};

export function renderAiLyrics(box, clip, category) {
  const status = (enginesStatus && enginesStatus.transcribe) || {};
  const available = Boolean(status.available);
  const running = lyricsToolState.running;
  const lane = activeLyricLane();
  const models = [
    ["base", "base · 最快"],
    ["small", "small · 均衡"],
    ["medium", "medium · 更准"],
    ["large-v3", "large-v3 · 最准"],
  ];
  const languages = [
    ["auto", "自动检测"],
    ["zh", "中文"],
    ["en", "English"],
    ["ja", "日本語"],
  ];
  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}
    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        <div class="sep-engine ${available ? "active" : "is-off"}" title="${escapeHtml(status.error || "本地 faster-whisper 识别，不上传音频")}">
          <span class="sep-engine-top">
            <span class="sep-engine-name">faster-whisper</span>
            <span class="sep-pill ${available ? "ok" : "off"}">${available ? "就绪" : "未安装"}</span>
          </span>
          <span class="sep-engine-desc">OpenAI Whisper · CTranslate2 本地推理</span>
        </div>
      </div>
    </div>
    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">模型</span>
        <select id="aiLyricsModel" class="tempo-sig" ${running ? "disabled" : ""} title="模型越大越准，首次使用会在本地下载">
          ${models.map(([id, label]) => `<option value="${id}" ${lyricsToolState.model === id ? "selected" : ""}>${label}</option>`).join("")}
        </select>
        <span class="sep-inline-label">语言</span>
        <select id="aiLyricsLanguage" class="tempo-sig" ${running ? "disabled" : ""}>
          ${languages.map(([id, label]) => `<option value="${id}" ${lyricsToolState.language === id ? "selected" : ""}>${label}</option>`).join("")}
        </select>
      </div>
      <div class="ai-note">识别选中片段的人声，按句写出时间码并追加到当前歌词轨「${escapeHtml(lane.name || "歌词")}」；完成后可以回时间线拖动歌词块微调。</div>
      ${lyricsToolState.lastCount && lyricsToolState.lastClipId === clip.id
        ? `<div class="ai-note ok">上次识别：已写入 ${lyricsToolState.lastCount} 句歌词。</div>`
        : ""}
    </div>
    <div class="sep-actions">
      <button id="btnAiLyricsRun" class="primary sep-run" ${available && !running ? "" : "disabled"}>
        ${running ? "识别中…" : available ? "开始识别歌词" : "faster-whisper 未安装"}
      </button>
      ${running ? '<span class="ai-note">后台识别中，可以继续编辑其他片段。</span>' : ""}
      ${available ? "" : '<a class="sep-link" href="./tools.html" target="_blank" rel="noopener">去工具页安装</a>'}
    </div>
    ${available ? "" : `<div class="sep-engine-error">${escapeHtml(status.error || "faster-whisper 未就绪：先在工具页下载安装歌词识别工具")}</div>`}
  `;
  bindAiBack(box);
  bindAiClipContext(box);
  const modelSelect = $("aiLyricsModel");
  if (modelSelect) {
    modelSelect.addEventListener("change", () => {
      lyricsToolState.model = modelSelect.value;
    });
  }
  const langSelect = $("aiLyricsLanguage");
  if (langSelect) {
    langSelect.addEventListener("change", () => {
      lyricsToolState.language = langSelect.value;
    });
  }
  const runButton = $("btnAiLyricsRun");
  if (runButton) runButton.addEventListener("click", () => runAiLyricsTranscription(clip.id));
}

export async function runAiLyricsTranscription(clipId) {
  if (lyricsToolState.running) return;
  const clip = findClip(clipId);
  if (!clip) {
    setStatus("先选中一个音频片段，再识别歌词", "warn");
    return;
  }
  const projectId = state.activeProjectId;
  lyricsToolState.running = true;
  refreshAiPanel();
  setStatus("正在启动歌词识别…");
  try {
    const { task_id: taskId } = await api.transcribeClip(clipId, {
      model: lyricsToolState.model || "small",
      language: lyricsToolState.language === "auto" ? "" : lyricsToolState.language,
    });
    await pollUtilityTask(taskId, "歌词识别", async (result) => {
      if (state.activeProjectId !== projectId || !findClip(clipId)) {
        setStatus("项目已切换，歌词识别结果未写入", "warn");
        return;
      }
      const lines = (result && result.lines) || [];
      lyricsToolState.lastClipId = clipId;
      lyricsToolState.lastCount = lines.length;
      if (!lines.length) {
        setStatus("歌词识别完成，但没有识别到人声歌词", "warn");
        return;
      }
      const lane = activeLyricLane();
      lane.lines = (lane.lines || []).concat(lines);
      lane.lines.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      draw();
      await persistLyrics(true);
      setStatus(`已写入 ${lines.length} 句歌词到「${lane.name || "歌词"}」`, "ok");
    });
  } catch (error) {
    setStatus(`歌词识别失败：${error.message}`, "error");
  } finally {
    lyricsToolState.running = false;
    refreshAiPanel();
  }
}

// 引擎 + 处理方式 + 模型（降噪 / 去混响）
export function renderAiModelTool(box, clip, category) {
  if (!aiCategoryState[category.id]) aiCategoryState[category.id] = { engine: "", engineChosen: false };
  const local = aiCategoryState[category.id];
  const isDenoise = category.id === "denoise";
  const engineOptions = isDenoise ? ["deepfilter", "uvr", "pymss"] : ["uvr", "pymss"];
  const cachedModelsFor = (id) => id === "deepfilter"
    ? []
    : downloadedSeparationModels(aiCategoryModels(category.id, id));
  const savedEngineAvailable = engineOptions.includes(local.engine);
  const savedEngineHasModels = savedEngineAvailable && cachedModelsFor(local.engine).length > 0;
  const engineId = savedEngineAvailable && (local.engineChosen || savedEngineHasModels)
    ? local.engine
    : isDenoise && aiEngineState("deepfilter").available
      ? "deepfilter"
      : engineOptions.find((id) => aiEngineState(id).available && cachedModelsFor(id).length > 0)
        || engineOptions.find((id) => aiEngineState(id).available)
        || engineOptions[0];
  local.engine = engineId;
  const running = Boolean(separationTask
    && ["queued", "running", "cancelling"].includes(separationTask.status));
  const engineStatus = aiEngineState(engineId);
  const mode = separationOptions.mode === "tracks" ? "tracks" : "remix";

  // DeepFilterNet 走内置工具，不挑模型
  if (engineId === "deepfilter") {
    box.innerHTML = `
      ${aiBackHtml(category.title)}
      ${aiClipContextHtml(clip)}
      <div class="sep-section">
        <div class="sep-section-head"><span>处理引擎</span></div>
        <div class="sep-engine-grid">
          ${engineOptions.map((id) => aiEngineCard(id, id === engineId)).join("")}
        </div>
      </div>
      <div class="sep-section sep-section-compact">
        <div class="ai-note">DeepFilterNet 是内置神经网络降噪，处理整段片段，不需要选模型。</div>
      </div>
      <div class="sep-actions">
        <button id="btnAiDeepfilter" class="primary sep-run" ${engineStatus.available ? "" : "disabled"}>
          ${engineStatus.available ? "开始降噪" : "DeepFilterNet 未安装"}
        </button>
        <a class="sep-link" href="./tools.html" target="_blank" rel="noopener">下载 / 安装工具</a>
      </div>
      <p class="sep-footnote">结果会替换片段的原始声音，原素材保留，可随时回退。</p>`;
    bindAiBack(box);
    bindAiClipContext(box);
    box.querySelectorAll("[data-ai-engine]").forEach((element) => {
      element.addEventListener("click", () => {
        local.engine = element.dataset.aiEngine;
        local.engineChosen = true;
        renderSeparatePanel();
      });
    });
    const runButton = $("btnAiDeepfilter");
    if (runButton) runButton.addEventListener("click", () => runAiDenoise(clip.id));
    return;
  }

  ensureFullCatalog(engineId);
  const allModels = aiCategoryModels(category.id, engineId);
  const models = downloadedSeparationModels(allModels);
  const selectedId = models.some((model) => model.id === local.model)
    ? local.model
    : (models[0] && models[0].id) || "";
  local.model = selectedId;
  const modelInfo = models.find((model) => model.id === selectedId) || null;
  const modelCached = Boolean(modelInfo && (modelInfo.cached || modelInfo.reused_from));
  const canRun = engineStatus.available && modelCached && !running;
  const engineCuda = engineId === "uvr"
    ? Boolean((enginesStatus.uvr || {}).cuda || (enginesStatus.uvr || {}).onnx_cuda)
    : Boolean((enginesStatus.pymss || {}).cuda);
  const device = engineCuda && separationOptions.device !== "cpu" ? "cuda" : "cpu";

  // 让任务栏 / 轮询使用与当前界面一致的引擎与模型
  separationOptions.engine = normalizeEngine(engineId);
  if (modelInfo) {
    separationOptions.modelByEngine[engineId] = modelInfo.id;
    separationOptions.model = modelInfo.id;
  }

  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}

    <div class="sep-section sep-section-compact">
      <div class="sep-inline">
        <span class="sep-inline-label">运算设备</span>
        <div class="seg seg-sm">
          <button type="button" class="seg-btn ${device === "cuda" ? "active" : ""}" data-ai-device="cuda" ${!engineCuda || running ? "disabled" : ""}>GPU</button>
          <button type="button" class="seg-btn ${device === "cpu" ? "active" : ""}" data-ai-device="cpu" ${running ? "disabled" : ""}>CPU</button>
        </div>
        <span class="sep-inline-note">${engineCuda ? "CUDA 可用" : "未检测到 GPU 加速"}</span>
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        ${engineOptions.map((id) => aiEngineCard(id, id === engineId)).join("")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>处理方式</span></div>
      <div class="sep-mode-grid">
        <button type="button" class="sep-mode ${mode === "remix" ? "active" : ""}" data-ai-mode="remix" ${running ? "disabled" : ""}>
          <span class="sep-mode-title">原地再平衡</span>
          <span class="sep-mode-desc">保持单片段，处理结果直接换到片段上</span>
        </button>
        <button type="button" class="sep-mode ${mode === "tracks" ? "active" : ""}" data-ai-mode="tracks" ${running ? "disabled" : ""}>
          <span class="sep-mode-title">输出到新轨道</span>
          <span class="sep-mode-desc">生成独立轨道，原片段保持不动</span>
        </button>
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>模型</span>
        <a class="sep-link" href="./tools.html?manage=1" target="_blank" rel="noopener">下载 / 管理模型</a>
      </div>
      <div class="ai-model-list">
        ${models.length
          ? models.map((model) => aiModelRowHtml(model, model.id === selectedId, running)).join("")
          : `<div class="empty">${fullCatalogState[engineId] && fullCatalogState[engineId].loading
            ? "正在读取模型目录并统计本机模型…"
            : "这个分类暂无已下载模型，请到工具与模型页下载后再回来处理。"}</div>`}
      </div>
      ${!models.length && !(fullCatalogState[engineId] && fullCatalogState[engineId].loading)
        ? '<div class="sep-actions"><a class="primary sep-run" href="./tools.html" target="_blank" rel="noopener">去下载模型</a></div>'
        : ""}
    </div>

    ${engineStatus.available ? "" : `<div class="sep-engine-error">${escapeHtml(engineStatus.error || "当前引擎未就绪，先到工具页安装")}</div>`}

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
      <button id="btnSeparate" class="primary sep-run" ${canRun ? "" : "disabled"}>
        ${running ? "处理中…" : modelInfo ? "开始处理" : "暂无已下载模型"}
      </button>
      ${running ? '<button id="btnCancelSeparate" class="danger-outline sep-cancel">取消任务</button>' : ""}
    </div>
    <p class="sep-footnote">${running
      ? "任务在后台运行，可以继续编辑其他片段。"
      : "只读取原始素材，结果生成新文件。"}</p>
  `;

  bindAiBack(box);
  bindAiClipContext(box);
  box.querySelectorAll("[data-ai-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.engine = element.dataset.aiEngine;
      local.engineChosen = true;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-mode]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.mode = element.dataset.aiMode === "tracks" ? "tracks" : "remix";
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-model]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.model = element.dataset.aiModel;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-device]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      separationOptions.device = element.dataset.aiDevice === "cpu" ? "cpu" : "cuda";
      renderSeparatePanel();
    });
  });
  const runButton = $("btnSeparate");
  if (runButton) {
    runButton.addEventListener("click", () => {
      if (!canRun) {
        setStatus(
          engineStatus.available
            ? "模型还没下载，先到工具与模型页下载"
            : "处理引擎未就绪，先到工具页安装",
          "warn",
        );
        return;
      }
      startSeparation();
    });
  }
  const cancelButton = $("btnCancelSeparate");
  if (cancelButton) cancelButton.addEventListener("click", cancelSeparation);
  if (separationTask) updateTaskUI();
}

// 人声拆分：主唱 / 和声
export function renderAiVocals(box, clip, category) {
  if (!aiCategoryState.vocals) aiCategoryState.vocals = { model: "", engine: "", engineChosen: false };
  const local = aiCategoryState.vocals;
  // 主唱 / 和声 模型分布在 UVR 与 PyMSS 的「卡拉 OK / 主唱和声」目录里，按引擎分开选
  const engineOptions = ["uvr", "pymss"].filter((id) => enginesStatus && enginesStatus[id]);
  const downloadedVocalModels = downloadedSeparationModels(
    vocalModelsFromEngines(enginesStatus, vocalSplitModels()),
  );
  const savedEngineAvailable = engineOptions.includes(local.engine);
  const savedEngineHasModels = savedEngineAvailable
    && downloadedVocalModels.some((model) => model.engine === local.engine);
  const engineId = savedEngineAvailable && (local.engineChosen || savedEngineHasModels)
    ? local.engine
    : engineOptions.find((id) => aiEngineState(id).available
      && downloadedVocalModels.some((model) => model.engine === id))
      || engineOptions.find((id) => aiEngineState(id).available)
      || engineOptions[0]
      || "uvr";
  local.engine = engineId;
  ensureFullCatalog("uvr");
  ensureFullCatalog("pymss");

  const allModels = vocalModelsFromEngines(enginesStatus, vocalSplitModels())
    .filter((model) => model.engine === engineId);
  const models = downloadedSeparationModels(allModels);
  if (!models.some((model) => model.id === local.model)) {
    const first = models[0];
    local.model = (first && first.id) || "";
  }
  const modelInfo = models.find((model) => model.id === local.model) || null;
  const modelCached = Boolean(modelInfo);
  const engineStatus = aiEngineState(engineId);
  const running = Boolean(vocalSplitTask
    && ["queued", "running", "cancelling"].includes(vocalSplitTask.status));
  const progress = Math.round(((vocalSplitTask && vocalSplitTask.progress) || 0) * 100);
  const remixStems = (clip.remix && Array.isArray(clip.remix.stems)) ? clip.remix.stems : [];
  const hasSplit = remixStems.some((stem) => stem.stem === "lead" || stem.stem === "backing");
  const canSplit = isVocalStemClip(clip)
    || remixStems.some((stem) => stem.stem === "vocals" || /人声/.test(String(stem.label || "")));
  const canRun = engineStatus.available && modelCached && canSplit && !running && !hasSplit;

  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}

    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        ${engineOptions.map((id) => aiEngineCard(id, id === engineId)).join("")}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head">
        <span>模型</span>
        <a class="sep-link" href="./tools.html?manage=1" target="_blank" rel="noopener">下载 / 管理模型</a>
      </div>
      <div class="ai-model-list">
        ${models.length
          ? models.map((model) => `
          <div class="ai-model-row ${model.id === local.model ? "active" : ""} ${model.cached || model.reused_from ? "is-cached" : ""}">
            <button type="button" class="ai-model-pick" data-ai-vocal-model="${escapeHtml(model.id)}" ${running ? "disabled" : ""}>
              <span class="ai-model-main">
                <span class="ai-model-name">${escapeHtml(separationModelTitle(model))}</span>
                <span class="ai-model-meta">${escapeHtml(separationModelSpec(model) || model.group || "主唱 / 和声")}</span>
              </span>
              <span class="model-badge ok">${model.reused_from ? "本机复用" : "已下载"}</span>
            </button>
          </div>`).join("")
          : `<div class="empty">${fullCatalogState[engineId] && fullCatalogState[engineId].loading
            ? "正在读取模型目录并统计本机模型…"
            : "暂无已下载的人声拆分模型，请到工具与模型页下载。"}</div>`}
      </div>
      ${!models.length && !(fullCatalogState[engineId] && fullCatalogState[engineId].loading)
        ? '<div class="sep-actions"><a class="primary sep-run" href="./tools.html" target="_blank" rel="noopener">去下载模型</a></div>'
        : ""}
    </div>

    ${hasSplit
      ? '<div class="ai-note">这个片段已经是主唱 / 和声两条推子，去检查器里调节音量即可。</div>'
      : (canSplit ? "" : '<div class="ai-note warn">这个片段不是人声轨：先用「分离」得到人声，再做人声拆分。</div>')}
    ${engineStatus.available ? "" : `<div class="sep-engine-error">${escapeHtml(engineStatus.error || `${aiEngineLabel(engineId)} 未就绪，先到工具页安装`)}</div>`}

    ${running ? `
      <div class="sep-task">
        <div class="sep-task-head">
          <span class="sep-task-state">拆分中</span>
          <span class="sep-task-pct">${progress}%</span>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${progress}%"></div></div>
        <div class="task-message">${escapeHtml((vocalSplitTask && vocalSplitTask.message) || "处理中…")}</div>
      </div>` : ""}

    <div class="sep-actions">
      ${running
        ? '<button id="btnAiVocalCancel" class="danger-outline sep-cancel">取消任务</button>'
        : `<button id="btnAiVocalRun" class="primary sep-run" ${canRun ? "" : "disabled"}>拆分人声</button>`}
    </div>
    <p class="sep-footnote">拆分结果会并入这个片段的再平衡推子，变成「主唱 / 和声」两条。</p>
  `;

  bindAiBack(box);
  bindAiClipContext(box);
  box.querySelectorAll("[data-ai-engine]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.engine = element.dataset.aiEngine;
      local.engineChosen = true;
      renderSeparatePanel();
    });
  });
  box.querySelectorAll("[data-ai-vocal-model]").forEach((element) => {
    element.addEventListener("click", () => {
      if (running) return;
      local.model = element.dataset.aiVocalModel;
      renderSeparatePanel();
    });
  });
  const runButton = $("btnAiVocalRun");
  if (runButton) {
    runButton.addEventListener("click", () => {
      if (!modelInfo) return;
      setVocalSplitModelId(modelInfo.id);
      startVocalSplit(clip.id, modelInfo.id, engineId);
      renderSeparatePanel();
    });
  }
  const cancelButton = $("btnAiVocalCancel");
  if (cancelButton) cancelButton.addEventListener("click", cancelVocalSplitTask);
}

// 母带：参考音频匹配 / 目标响度对齐
export function renderAiMaster(box, clip, category) {
  const matchering = aiEngineState("matchering");
  const mode = aiMasterMode === "loudness" ? "loudness" : "reference";
  box.innerHTML = `
    ${aiBackHtml(category.title)}
    ${aiClipContextHtml(clip)}

    <div class="sep-section">
      <div class="sep-section-head"><span>处理引擎</span></div>
      <div class="sep-engine-grid">
        ${aiEngineCard("matchering", true)}
      </div>
    </div>

    <div class="sep-section">
      <div class="sep-section-head"><span>处理方式</span></div>
      <div class="sep-mode-grid">
        <button type="button" class="sep-mode ${mode === "reference" ? "active" : ""}" data-ai-master-mode="reference">
          <span class="sep-mode-title">参考母带</span>
          <span class="sep-mode-desc">选一首参考曲，对齐它的音色与动态</span>
        </button>
        <button type="button" class="sep-mode ${mode === "loudness" ? "active" : ""}" data-ai-master-mode="loudness">
          <span class="sep-mode-title">响度对齐</span>
          <span class="sep-mode-desc">只按目标 LUFS 调整整体电平</span>
        </button>
      </div>
    </div>

    ${mode === "reference" ? `
      <div class="sep-section sep-section-compact">
        <div class="ai-note">选择参考音频后，Matchering 会把当前片段匹配到参考曲的音色与响度。</div>
        <div class="sep-actions">
          <button id="btnAiMasterRef" class="primary sep-run" ${matchering.available ? "" : "disabled"}>
            ${matchering.available ? "选择参考音频并开始" : "Matchering 未安装"}
          </button>
          <a class="sep-link" href="./tools.html" target="_blank" rel="noopener">下载 / 安装工具</a>
        </div>
      </div>` : `
      <div class="sep-section sep-section-compact">
        <div class="sep-inline">
          <span class="sep-inline-label">目标响度</span>
          <input id="aiMasterLufs" class="ai-number" type="number" min="-30" max="-5" step="0.5" value="${aiLoudnessTarget}">
          <span class="sep-inline-note">LUFS（流媒体常用 -14 ~ -9）</span>
        </div>
        <div class="sep-actions">
          <button id="btnAiLoudness" class="primary sep-run" ${matchering.available ? "" : "disabled"}>对齐响度</button>
        </div>
      </div>`}

    ${matchering.available ? "" : `<div class="sep-engine-error">${escapeHtml(matchering.error || "Matchering 未就绪，先到工具页安装")}</div>`}
  `;

  bindAiBack(box);
  bindAiClipContext(box);
  box.querySelectorAll("[data-ai-master-mode]").forEach((element) => {
    element.addEventListener("click", () => {
      aiMasterMode = element.dataset.aiMasterMode;
      renderSeparatePanel();
    });
  });
  const refButton = $("btnAiMasterRef");
  if (refButton) refButton.addEventListener("click", () => startMastering(clip.id));
  const lufsInput = $("aiMasterLufs");
  if (lufsInput) {
    lufsInput.addEventListener("change", () => {
      const value = Number(lufsInput.value);
      if (!Number.isFinite(value)) return;
      aiLoudnessTarget = clamp(value, -30, -5);
      lufsInput.value = String(aiLoudnessTarget);
    });
  }
  const loudnessButton = $("btnAiLoudness");
  if (loudnessButton) {
    loudnessButton.addEventListener("click", async () => {
      const input = $("aiMasterLufs");
      const target = Number(input ? input.value : aiLoudnessTarget);
      if (!Number.isFinite(target) || target < -30 || target > -5) {
        setStatus("目标响度需在 -30 到 -5 LUFS 之间", "warn");
        return;
      }
      aiLoudnessTarget = target;
      loudnessButton.disabled = true;
      loudnessButton.textContent = "对齐中…";
      try {
        const result = await api.matchLoudness([clip.id], target);
        await refreshAfterEdit();
        const failed = result.failures.length;
        setStatus(
          failed
            ? `响度对齐失败：${result.failures[0].error}`
            : `已对齐到 ${target} LUFS`,
          failed ? "error" : "ok",
        );
      } catch (error) {
        setStatus(`响度对齐失败：${error.message}`, "error");
      } finally {
        if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
      }
    });
  }
}
