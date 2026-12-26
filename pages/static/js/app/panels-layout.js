// Musicx 工作区 · 侧栏 / 检查器显示切换与面板宽度拖拽
import { ensureEngines } from "./ai-catalog.js";
import { renderAnalyzer, renderDiagnoser } from "./analysis.js";
import { $ } from "./core.js";
import { renderProcessor } from "./processor-rack.js";
import { clamp, timeline } from "./runtime.js";
import { renderSeparatePanel } from "./separation.js";
import { draw } from "./timeline-view.js";
import { renderMixer, stopMixerMeters } from "./transport.js";

export let renderRefreshTimer = null;

export function setLibraryVisible(visible) {
  $("app").classList.toggle("hide-left", !visible);
  const toggle = $("btnToggleLibrary");
  if (toggle) {
    toggle.classList.toggle("active", visible);
    toggle.title = visible ? "收起素材库" : "展开素材库";
  }
  const head = $("libraryPanelHead");
  if (head) head.setAttribute("aria-expanded", visible ? "true" : "false");
  requestAnimationFrame(() => {
    timeline.layout();
    draw();
  });
}

// 整条「素材库」标题都可以点：直接收起 / 展开，不用去瞄准一个小按钮
export const libraryPanelHead = $("libraryPanelHead");

export const libraryRail = $("libraryRail");

// 右侧面板（检查器 / 混音等）折叠：和素材库一样收成一条竖边栏
export const RIGHT_PANEL_HIDDEN_KEY = "musicx.rightPanelHidden";

export function setInspectorVisible(visible, { persist = true } = {}) {
  const appEl = $("app");
  if (!appEl) return;
  appEl.classList.toggle("hide-right", !visible);
  const toggle = $("btnToggleInspector");
  if (toggle) {
    toggle.classList.toggle("active", visible);
    toggle.title = visible ? "收起右侧面板" : "展开右侧面板";
  }
  if (persist) {
    try {
      localStorage.setItem(RIGHT_PANEL_HIDDEN_KEY, visible ? "0" : "1");
    } catch (error) {
      // 隐私模式下忽略存储失败
    }
  }
  if (!visible) {
    stopMixerMeters();
  } else {
    const activeTab = document.querySelector(".panel-head.tabs .tab.active");
    if (activeTab && activeTab.dataset.tab === "mixer") renderMixer();
  }
  requestAnimationFrame(() => {
    timeline.resize();
    timeline.layout();
    draw();
  });
}

export function initPanelTabs() {
  document.querySelectorAll(".panel-head.tabs .tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".panel-head.tabs .tab").forEach((item) => {
        item.classList.toggle("active", item === tab);
      });
      const target = tab.dataset.tab;
      $("inspector").classList.toggle("hidden", target !== "inspect");
      $("processor").classList.toggle("hidden", target !== "process");
      $("diagnoser").classList.toggle("hidden", target !== "diagnose");
      $("analyzer").classList.toggle("hidden", target !== "analyze");
      $("separator").classList.toggle("hidden", target !== "separate");
      $("mixer").classList.toggle("hidden", target !== "mixer");
      if (target === "process") renderProcessor();
      if (target === "diagnose") renderDiagnoser();
      if (target === "analyze") renderAnalyzer();
      if (target === "separate") {
        renderSeparatePanel();
        // 首次打开时才检测；后续复用后端缓存，避免每次切页都跑一遍环境探测
        ensureEngines().then(() => {
          if (!$("separator").classList.contains("hidden")) renderSeparatePanel();
        }).catch(() => {});
      }
      if (target === "mixer") renderMixer();
      else stopMixerMeters();
    });
  });
}

export function initPanelsLayout() {
  $("btnToggleLibrary").addEventListener("click", () => {
    setLibraryVisible($("app").classList.contains("hide-left"));
  });
  if (libraryPanelHead) {
    const toggleFromHead = () => setLibraryVisible($("app").classList.contains("hide-left"));
    libraryPanelHead.addEventListener("click", (event) => {
      if (event.target.closest(".panel-head-actions")) return;
      toggleFromHead();
    });
    libraryPanelHead.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleFromHead();
    });
  }
  if (libraryRail) {
    libraryRail.addEventListener("click", () => setLibraryVisible(true));
  }
}

export function initPanelLayout() {
  (function initRightPanelCollapse() {
    let hidden = false;
    let userTouched = false;
    try {
      const saved = localStorage.getItem(RIGHT_PANEL_HIDDEN_KEY);
      // 只认明确保存过的 "0"/"1"；非法旧值不应被当成用户已手动设置
      hidden = saved === "1";
      userTouched = saved === "0" || saved === "1";
    } catch (error) {
      hidden = false;
      userTouched = false;
    }
    // 901–1100px 窄桌面：未显式设置过面板偏好时默认收起检查器，把空间让给时间线；
    // 用户一旦手动展开/收起，就以用户选择为准，不再自动切换。
    const isNarrowDesktop = () => window.matchMedia("(max-width: 1100px) and (min-width: 901px)").matches;
    if (!userTouched && isNarrowDesktop()) hidden = true;
    const toggle = $("btnToggleInspector");
    if (toggle) {
      toggle.addEventListener("click", () => {
        userTouched = true;
        setInspectorVisible($("app").classList.contains("hide-right"));
      });
    }
    const rail = $("inspectorRail");
    if (rail) {
      rail.addEventListener("click", () => {
        userTouched = true;
        setInspectorVisible(true);
      });
    }
    const collapse = $("btnInspectorCollapse");
    if (collapse) {
      collapse.addEventListener("click", () => {
        userTouched = true;
        setInspectorVisible(false);
      });
    }
    setInspectorVisible(!hidden, { persist: false });
    window.addEventListener("resize", () => {
      if (userTouched) return;
      const narrow = isNarrowDesktop();
      const appEl = $("app");
      if (appEl && appEl.classList.contains("hide-right") !== narrow) {
        setInspectorVisible(!narrow, { persist: false });
      }
    });
  })();
  // 素材面板宽度：默认展开，可拖动右边缘调整，可收起
  (function initSidebarResize() {
    const appEl = $("app");
    const resizer = $("sidebarResizer");
    const sidebar = document.querySelector(".sidebar.left");
    if (!appEl || !resizer || !sidebar) return;
    try {
      const saved = Number(localStorage.getItem("musicx.leftWidth"));
      if (saved >= 180 && saved <= 560) {
        appEl.style.setProperty("--left-w", `${saved}px`);
      }
    } catch (error) {
      // 忽略隐私模式下的存储失败
    }
    let dragState = null;
    resizer.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragState = {
        startX: event.clientX,
        startWidth: sidebar.getBoundingClientRect().width,
      };
      resizer.classList.add("dragging");
      resizer.setPointerCapture(event.pointerId);
    });
    resizer.addEventListener("pointermove", (event) => {
      if (!dragState) return;
      const maxWidth = Math.max(220, Math.min(560, window.innerWidth - 420));
      const width = clamp(dragState.startWidth + (event.clientX - dragState.startX), 180, maxWidth);
      appEl.style.setProperty("--left-w", `${Math.round(width)}px`);
      timeline.layout();
      draw();
    });
    const endDrag = (event) => {
      if (!dragState) return;
      dragState = null;
      resizer.classList.remove("dragging");
      try {
        resizer.releasePointerCapture(event.pointerId);
      } catch (error) {
        // 指针可能已经释放
      }
      const width = Math.round(sidebar.getBoundingClientRect().width);
      try {
        localStorage.setItem("musicx.leftWidth", String(width));
      } catch (error) {
        // 忽略
      }
      timeline.layout();
      draw();
    };
    resizer.addEventListener("pointerup", endDrag);
    resizer.addEventListener("pointercancel", endDrag);
    setLibraryVisible(!appEl.classList.contains("hide-left"));
  })();
  // 轨道头宽度与右侧面板宽度：都可自由拖动
  (function initWorkspaceResize() {
    const appEl = $("app");
    const trackHeaders = $("trackHeaders");
    const rightSidebar = document.querySelector(".sidebar.right");
    const trackResizer = $("trackHeaderResizer");
    const rightResizer = $("rightResizer");
    if (!appEl || !trackHeaders || !rightSidebar || !trackResizer || !rightResizer) return;

    let dragState = null;
    let frame = 0;
    const relayout = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        timeline.resize();
        draw();
      });
    };

    try {
      const savedTrack = Number(localStorage.getItem("musicx.trackHeadWidth"));
      if (savedTrack >= 120 && savedTrack <= 420) {
        appEl.style.setProperty("--track-head-w", `${savedTrack}px`);
      }
      const savedRight = Number(localStorage.getItem("musicx.rightWidth"));
      if (savedRight >= 180 && savedRight <= 560 && window.innerWidth > 900) {
        appEl.style.setProperty("--right-w", `${savedRight}px`);
      }
    } catch (error) {
      // 忽略
    }

    const begin = (kind, event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const target = kind === "track" ? trackHeaders : rightSidebar;
      dragState = {
        kind,
        startX: event.clientX,
        startWidth: target.getBoundingClientRect().width,
      };
      const handle = kind === "track" ? trackResizer : rightResizer;
      handle.classList.add("dragging");
      handle.setPointerCapture(event.pointerId);
    };

    const move = (event) => {
      if (!dragState) return;
      const delta = event.clientX - dragState.startX;
      if (dragState.kind === "track") {
        const width = clamp(dragState.startWidth + delta, 120, 420);
        appEl.style.setProperty("--track-head-w", `${Math.round(width)}px`);
      } else {
        const width = clamp(dragState.startWidth - delta, 180, 560);
        appEl.style.setProperty("--right-w", `${Math.round(width)}px`);
      }
      relayout();
    };

    const end = (event) => {
      if (!dragState) return;
      const handle = dragState.kind === "track" ? trackResizer : rightResizer;
      handle.classList.remove("dragging");
      try {
        handle.releasePointerCapture(event.pointerId);
      } catch (error) {
        // 指针可能已经释放
      }
      try {
        if (dragState.kind === "track") {
          localStorage.setItem(
            "musicx.trackHeadWidth",
            String(Math.round(trackHeaders.getBoundingClientRect().width)),
          );
        } else {
          localStorage.setItem(
            "musicx.rightWidth",
            String(Math.round(rightSidebar.getBoundingClientRect().width)),
          );
        }
      } catch (error) {
        // 忽略
      }
      dragState = null;
      relayout();
    };

    trackResizer.addEventListener("pointerdown", (event) => begin("track", event));
    rightResizer.addEventListener("pointerdown", (event) => begin("right", event));
    [trackResizer, rightResizer].forEach((handle) => {
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    });
  })();
}
