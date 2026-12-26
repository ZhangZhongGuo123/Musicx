// Musicx 工作区 · AI 引擎与模型目录
import { api } from "../api.js";
import { TRACK_COLORS } from "../app-state.js";
import { mergeCatalogIntoEngine, normalizeEngine } from "../separation-model.js";
import { aiCategory, isSeparationCategory } from "./ai-panel.js";
import { $, escapeHtml } from "./core.js";
import { formatDuration, state } from "./runtime.js";
import { renderSeparatePanel, separationTask, separationTaskKind } from "./separation.js";

export let enginesStatus = null;

export function setEnginesStatus(value) {
  enginesStatus = value;
}

export let enginesPromise = null;

export const fullCatalogState = {
  uvr: { loaded: false, loading: false, error: "" },
  pymss: { loaded: false, loading: false, error: "" },
};

export function savedSetupEngine() {
  try {
    return normalizeEngine(localStorage.getItem("musicx.setup.engine"));
  } catch (err) {
    return "demucs";
  }
}

export const separationOptions = {
  engine: savedSetupEngine(),
  categoryEngines: {},
  categoryEngineChosen: {},
  model: null,
  modelByEngine: { demucs: null, uvr: null, pymss: null },
  device: "cuda",
  place: true,
  mode: "remix",
};
// ---------------------------------------------------------------------------
// Demucs 分轨
// ---------------------------------------------------------------------------

export async function ensureEngines(force = false) {
  if (enginesStatus && !force) return enginesStatus;
  if (!enginesPromise) {
    enginesPromise = api.getEngines(force)
      .then((result) => {
        enginesStatus = result;
        // 强制刷新会重建 engine.models（只剩内置常用列表），
        // 已经并过一次的官方目录要允许重新合并，否则选中项和缓存状态会丢
        Object.keys(fullCatalogState).forEach((key) => {
          fullCatalogState[key].loaded = false;
        });
        return result;
      })
      .finally(() => {
        enginesPromise = null;
      });
  }
  return enginesPromise;
}

// 官方目录有上百个模型；AI 首页也需要完整目录才能准确显示本机模型统计。
// 后端目录结果已持久化缓存（stale-while-revalidate），这里只做一次性合并；
// 手动“刷新目录”走 force 强制重读。
export function ensureFullCatalog(engineId, force = false) {
  if (engineId === "demucs") return;
  const entry = fullCatalogState[engineId];
  if (!entry || entry.loading) return;
  if (!force && (entry.loaded || entry.error)) return;
  if (!enginesStatus || !enginesStatus[engineId] || !enginesStatus[engineId].available) return;
  entry.loading = true;
  entry.error = "";
  api.getModelCatalog(engineId, force)
    .then((data) => {
      const engine = enginesStatus && enginesStatus[engineId];
      if (!engine) return;
      mergeCatalogIntoEngine(engine, data);
      entry.loaded = true;
    })
    .catch((error) => {
      entry.error = error.message || "模型目录加载失败";
    })
    .finally(() => {
      entry.loading = false;
      if ($("separator").classList.contains("hidden")) return;
      // 目录合并完刷新当前分类，首页和各处理页共用这份本机缓存状态。
      if (!aiCategory) {
        renderSeparatePanel();
      } else if (isSeparationCategory(aiCategory)) {
        if (normalizeEngine(separationOptions.engine) === engineId) renderSeparatePanel();
      } else if (aiCategory === "vocals" || aiCategory === "denoise" || aiCategory === "dereverb") {
        renderSeparatePanel();
      }
    });
}

export function reloadFullCatalog(engineId) {
  const entry = fullCatalogState[engineId];
  if (entry) {
    entry.loaded = false;
    entry.loading = false;
  }
  ensureFullCatalog(engineId, true);
}

// 分离面板模型列表的本地筛选：按名称 / 文件名 / 分类过滤，分类标题跟着显示匹配数
export function filterSepModels(keyword) {
  const root = $("separator");
  if (!root) return;
  const needle = String(keyword || "").trim().toLowerCase();
  let total = 0;
  root.querySelectorAll(".sep-model-group").forEach((groupEl) => {
    let visible = 0;
    groupEl.querySelectorAll(".model-card").forEach((card) => {
      const hit = !needle || (card.dataset.search || "").includes(needle);
      card.classList.toggle("hidden", !hit);
      if (hit) visible += 1;
    });
    groupEl.classList.toggle("hidden", visible === 0);
    const title = groupEl.querySelector(".sep-model-group-title");
    if (title) {
      if (!title.dataset.base) title.dataset.base = title.textContent;
      const base = title.dataset.base.replace(/\s*·\s*\d+$/, "");
      title.textContent = needle ? `${base} · ${visible}` : title.dataset.base;
    }
    total += visible;
  });
  const empty = $("sepModelEmpty");
  if (empty) empty.classList.toggle("hidden", !(needle && total === 0));
}

export function updateEngineList() {
  if (!enginesStatus) return;

  const ffmpeg = enginesStatus.ffmpeg || {};
  const ffItem = document.querySelector('.engine-item[data-engine="ffmpeg"]');
  if (ffItem) {
    ffItem.querySelector(".dot").classList.toggle("ok", Boolean(ffmpeg.available));
    const stateEl = ffItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(ffmpeg.available));
    stateEl.classList.toggle("error", !ffmpeg.available);
    stateEl.textContent = ffmpeg.available ? "就绪" : "缺失";
    ffItem.querySelector(".engine-desc").textContent = ffmpeg.available
      ? (ffmpeg.version || "FFmpeg")
      : (ffmpeg.error || "请安装 FFmpeg 并加入 PATH");

    const info = ffItem.querySelector(".engine-info");
    let hint = info.querySelector(".engine-hint");
    if (ffmpeg.available) {
      if (hint) hint.remove();
    } else {
      if (!hint) {
        hint = document.createElement("div");
        hint.className = "engine-hint";
        info.appendChild(hint);
      }
      hint.textContent = `安装：${ffmpeg.install || "ffmpeg"}`;
    }
  }

  const rubberband = enginesStatus.rubberband || {};
  const rubberbandItem = document.querySelector('.engine-item[data-engine="rubberband"]');
  if (rubberbandItem) {
    rubberbandItem.querySelector(".dot").classList.toggle("ok", Boolean(rubberband.available));
    const stateEl = rubberbandItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(rubberband.available));
    stateEl.textContent = rubberband.available ? "就绪" : "可选";
    rubberbandItem.querySelector(".engine-desc").textContent = rubberband.available
      ? "高质量变速 · 变调"
      : "未编译，变调将使用采样率法";
  }

  const status = enginesStatus.demucs || {};
  const item = document.querySelector('.engine-item[data-engine="demucs"]');
  if (item) {
    item.querySelector(".dot").classList.toggle("ok", Boolean(status.available));
    const stateEl = item.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(status.available));
    stateEl.classList.toggle("error", !status.available);
    stateEl.textContent = status.available
      ? (status.cuda ? "GPU 就绪" : "CPU 就绪")
      : "不可用";
    item.querySelector(".engine-desc").textContent = status.available
      ? (status.device || "Demucs 已就绪")
      : (status.error || "未检测到运行环境");
  }

  const uvr = enginesStatus.uvr || {};
  const uvrItem = document.querySelector('.engine-item[data-engine="uvr"]');
  if (uvrItem) {
    uvrItem.querySelector(".dot").classList.toggle("ok", Boolean(uvr.available));
    const stateEl = uvrItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(uvr.available));
    const uvrGpu = Boolean(uvr.cuda || uvr.onnx_cuda);
    stateEl.textContent = uvr.available ? (uvrGpu ? "GPU 就绪" : "就绪") : "可选";
    uvrItem.querySelector(".engine-desc").textContent = uvr.available
      ? `MDX · RoFormer${uvr.version ? ` · ${uvr.version}` : ""}${uvrGpu ? " · GPU" : " · CPU"}`
      : (uvr.error || "MDX · VR · RoFormer");
  }

  const pymss = enginesStatus.pymss || {};
  const pymssItem = document.querySelector('.engine-item[data-engine="pymss"]');
  if (pymssItem) {
    pymssItem.querySelector(".dot").classList.toggle("ok", Boolean(pymss.available));
    const stateEl = pymssItem.querySelector(".engine-state");
    stateEl.classList.toggle("ok", Boolean(pymss.available));
    stateEl.textContent = pymss.available ? (pymss.cuda ? "GPU 就绪" : "就绪") : "可选";
    pymssItem.querySelector(".engine-desc").textContent = pymss.available
      ? `官方模型目录${pymss.version ? ` · ${pymss.version}` : ""}${pymss.cuda ? " · GPU" : " · CPU"}`
      : (pymss.error || "官方模型目录 · SOTA 合集");
  }
}

export function updateTaskUI() {
  const box = $("taskBox");
  if (!box) return;
  if (!separationTask) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");

  const fill = $("taskFill");
  const message = $("taskMessage");
  const log = $("taskLog");
  const statusEl = $("taskStatus");
  const pctEl = $("taskPct");
  const progress = Math.round((separationTask.progress || 0) * 100);
  if (fill) fill.style.width = `${progress}%`;
  if (pctEl) pctEl.textContent = `${progress}%`;
  const downloading = separationTaskKind === "download";
  const labels = {
    queued: "排队中",
    running: downloading ? "下载模型" : "分离中",
    cancelling: "取消中",
    cancelled: "已取消",
    done: "完成",
    error: "失败",
  };
  if (statusEl) {
    statusEl.textContent = labels[separationTask.status] || separationTask.status;
    statusEl.className = `sep-task-state is-${separationTask.status}`;
  }
  if (message) {
    message.textContent = separationTask.message || labels[separationTask.status] || separationTask.status;
  }
  if (log) log.textContent = separationTask.log || "等待分离输出…";

  const running = ["queued", "running", "cancelling"].includes(separationTask.status);
  const button = $("btnSeparate");
  if (button) {
    const engineId = normalizeEngine(separationOptions.engine);
    const ready = enginesStatus && enginesStatus[engineId] && enginesStatus[engineId].available;
    // AI 处理分类里的降噪 / 去混响沿用同一个任务按钮，文案跟着分类走
    const idleLabel = aiCategory && !isSeparationCategory(aiCategory)
      ? "开始处理"
      : "分离并创建子轨";
    button.disabled = running || !ready || !separationOptions.model;
    button.textContent = running
      ? (downloading ? `下载模型 ${progress}%…` : `${idleLabel === "开始处理" ? "处理" : "分离"}中…`)
      : idleLabel;
  }
}

export function separationClipOptionHtml(clip, track) {
  const asset = state.assetMap.get(clip.asset_id);
  const index = state.tracks.indexOf(track);
  const color = TRACK_COLORS[((index % TRACK_COLORS.length) + TRACK_COLORS.length) % TRACK_COLORS.length];
  const duration = Math.max(0, (clip.src_out || 0) - (clip.src_in || 0));
  return `
    <button type="button" class="sep-clip-option" data-sep-clip="${clip.id}">
      <span class="sep-clip-dot" style="--track-color:${color}"></span>
      <span class="sep-clip-main">
        <span class="sep-clip-name">${escapeHtml(clip.name || (asset && asset.name) || "未命名片段")}</span>
        <span class="sep-clip-meta">${escapeHtml(track.name)} · ${formatDuration(duration)}</span>
      </span>
      <span class="sep-clip-go">选择</span>
    </button>`;
}
