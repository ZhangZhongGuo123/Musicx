// Musicx 工作区入口：组装各功能模块、按原顺序注册绑定，然后启动。
import { api } from "./api.js";
import { initAnalysis, initMasterRefBinding } from "./app/analysis.js";
import { initAssetBindings } from "./app/assets.js";
import { initCanvasPointerDown, initCanvasPointerMove, initCanvasAuxBindings, initCanvasContextBindings, initSpectrumToggle } from "./app/canvas-interaction.js";
import { initPromptDialog, initContextMenuBindings, initModalDrag } from "./app/dialogs.js";
import { initUndoRedoBindings } from "./app/edit-actions.js";
import { initImportDropBindings, initFileInputBinding, initExportBindings } from "./app/import-export.js";
import { initLinkImportBindings } from "./app/link-import.js";
import { initLyricsBindings } from "./app/lyrics.js";
import { initLyricsPreviewButtons, initLyricsPreview } from "./app/lyrics-preview.js";
import { initWordEditorBindings } from "./app/lyrics-word-editor.js";
import { initPanelTabs, initPanelsLayout, initPanelLayout } from "./app/panels-layout.js";
import { initProjectBindings } from "./app/project.js";
import { initAudioUnlock, initHeaderScrollSync } from "./app/runtime.js";
import { initShortcuts } from "./app/shortcuts.js";
import { initLocaleRedraw, initToolRadial, initCanvasWheel, initTrackHeaderWheel, initZoomShortcuts, initZoomButtons } from "./app/timeline-view.js";
import { initToolsButtons, initAppearanceButtons, initTopbarControls, initTopbarActions } from "./app/topbar.js";
import { initTrackHeaderBindings, initTracksDialogBindings } from "./app/tracks.js";
import { initLocatorBindings } from "./app/transport.js";
import { ensureEngines, updateEngineList } from "./app/ai-catalog.js";
import { setStatus } from "./app/core.js";
import { loadFavorites } from "./app/processor-rack.js";
import { syncProject } from "./app/project.js";
import { player, state } from "./app/runtime.js";

// 按原文件的顺序注册事件绑定
initPromptDialog();
initAudioUnlock();
initLocaleRedraw();
initAnalysis();
initPanelTabs();
initToolRadial();
initHeaderScrollSync();
initCanvasPointerDown();
initCanvasPointerMove();
initCanvasAuxBindings();
initCanvasWheel();
initTrackHeaderWheel();
initZoomShortcuts();
initCanvasContextBindings();
initImportDropBindings();
initLinkImportBindings();
initMasterRefBinding();
initToolsButtons();
initPanelsLayout();
initPanelLayout();
initProjectBindings();
initLyricsBindings();
initLyricsPreviewButtons();
initWordEditorBindings();
initAssetBindings();
initContextMenuBindings();
initFileInputBinding();
initLyricsPreview();
initModalDrag();
initAppearanceButtons();
initTrackHeaderBindings();
initTopbarControls();
initSpectrumToggle();
initTracksDialogBindings();
initTopbarActions();
initExportBindings();
initZoomButtons();
initLocatorBindings();
initUndoRedoBindings();
initShortcuts();

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function reportBootProgress(value, text) {
  const boot = window.MusicxBoot;
  if (boot && typeof boot.setProgress === "function") boot.setProgress(value, text);
}
async function boot() {
  reportBootProgress(0.04, "正在读取工程与素材");
  // 从工程选择页跳转过来时带 ?project=<id>；显式激活对应工程，
  // 编辑器和已有工程打开逻辑仍统一走 syncProject()。
  const requestedProject = Number(new URLSearchParams(window.location.search).get("project"));
  if (Number.isInteger(requestedProject) && requestedProject > 0) {
    try {
      await api.activateProject(requestedProject);
    } catch (error) {
      setStatus(`打开指定工程失败：${error.message}`, "error");
    }
  }
  try {
    await syncProject();
    setStatus("就绪");
  } catch (error) {
    setStatus(`初始化失败：${error.message}`, "error");
  }

  // 首次播放卡顿来自首次 fetch + decodeAudioData，这里在启动页里提前完成
  const hasClips = state.tracks.some((track) => track.clips.length > 0);
  if (hasClips) {
    reportBootProgress(0.2, "正在准备音频引擎");
    try {
      const result = await player.preload(state, (fraction, asset, done, total) => {
        const name = asset && asset.name ? asset.name : "音频素材";
        reportBootProgress(
          0.2 + fraction * 0.66,
          `正在预解码 ${name}（${done}/${total}）`,
        );
      });
      if (result.streaming) {
        reportBootProgress(0.86, "大工程已启用流式播放 · 播放时按需加载");
      } else if (result.failed) {
        reportBootProgress(0.86, `已准备 ${result.total - result.failed} 段音频，${result.failed} 段读取失败`);
      } else {
        reportBootProgress(0.86, `音频已就绪 · 共 ${result.total} 段`);
      }
    } catch (error) {
      // 预热失败不影响进入工作区，首次播放时仍会按需加载
      reportBootProgress(0.86, "音频预热失败，将在首次播放时按需加载");
    }
  } else {
    reportBootProgress(0.86, "工程里还没有音频");
  }

  reportBootProgress(0.92, "正在准备界面");
  loadFavorites();

  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  reportBootProgress(0.99, "即将进入工作区");
  if (window.MusicxBoot && typeof window.MusicxBoot.finish === "function") {
    window.MusicxBoot.finish();
  }

  const demucsItem = document.querySelector('.engine-item[data-engine="demucs"]');
  const pymssItem = document.querySelector('.engine-item[data-engine="pymss"]');
  if (demucsItem) demucsItem.querySelector(".engine-state").textContent = "检测中…";
  if (pymssItem) pymssItem.querySelector(".engine-state").textContent = "检测中…";
  ensureEngines().then((engines) => {
    updateEngineList();
    if (engines.ffmpeg && !engines.ffmpeg.available) {
      setStatus("未检测到 FFmpeg：导入、波形和导出不可用", "error");
    }
  }).catch(() => {
    if (demucsItem) {
      demucsItem.querySelector(".engine-state").textContent = "不可用";
      demucsItem.querySelector(".engine-state").classList.add("error");
    }
  });
}

boot();
