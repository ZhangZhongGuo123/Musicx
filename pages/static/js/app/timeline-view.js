// Musicx 工作区 · 时间线视图：绘制、缩放、标尺单位、鼠标工具与环形菜单
import { RULER_UNITS, RULER_UNIT_LABELS } from "../app-state.js";
import { MAX_TIMELINE_WIDTH } from "../timeline.js";
import { accentColor, readableAccentText } from "../theme.js";
import { $, setStatus } from "./core.js";
import { hideContextMenu, suppressContextMenuBriefly } from "./dialogs.js";
import { updateLyricsPreview } from "./lyrics-preview.js";
import { canvas, clamp, maxZoom, pointOf, projectSpan, scrollEl, state, timeline, viewCenterTime } from "./runtime.js";
import { findClip } from "./selection.js";
import { updateTimecode } from "./topbar.js";
import { auditionDrag, auditionEnd } from "./transport.js";

export function draw() {
  timeline.draw();
  updateLyricsPreview();
}
// ---------------------------------------------------------------------------
// 时间轴单位
// ---------------------------------------------------------------------------

export function setRulerUnit(unit) {
  if (!RULER_UNITS.includes(unit)) return;
  state.rulerUnit = unit;
  try {
    localStorage.setItem("musicx.rulerUnit", unit);
  } catch (error) {
    // 隐私模式等场景下忽略持久化失败
  }
  draw();
  updateTimecode();
  setStatus(`时间轴单位：${RULER_UNIT_LABELS[unit]}`);
}

export function rulerUnitMenu() {
  const items = RULER_UNITS.map((unit) => ({
    label: `${state.rulerUnit === unit ? "✓ " : "　"}${RULER_UNIT_LABELS[unit]}`,
    action: () => setRulerUnit(unit),
  }));
  items.push({ separator: true });
  items.push({
    label: "放大到采样级",
    action: () => {
      const clip = findClip(state.selection);
      const asset = clip ? state.assetMap.get(clip.asset_id) : null;
      const rate = Number(asset && asset.sample_rate)
        || Number(state.project && state.project.sample_rate)
        || 48000;
      setZoom(rate * 8, state.playhead);
      setStatus("已放大到采样级：每个采样点约 8px", "ok");
    },
  });
  items.push({
    label: "缩放到整首",
    action: fitView,
  });
  items.push({ separator: true });
  items.push({
    label: "回到起点",
    action: () => {
      state.viewOrigin = 0;
      timeline.layout();
      scrollEl.scrollLeft = 0;
      draw();
    },
  });
  return items;
}
// ---------------------------------------------------------------------------
// 缩放
// ---------------------------------------------------------------------------

export function setZoom(nextPxPerSec, anchorTime = state.playhead) {
  const anchorX = timeline.timeToX(anchorTime);
  const px = clamp(nextPxPerSec, 2, maxZoom());
  state.pxPerSec = px;
  // 选择虚拟窗口起点，使锚点仍停在鼠标原来的屏幕位置
  const span = Math.min(projectSpan(), MAX_TIMELINE_WIDTH / Math.max(1, px));
  const origin = anchorTime - (scrollEl.scrollLeft + anchorX) / px;
  state.viewOrigin = clamp(origin, 0, Math.max(0, projectSpan() - span));
  timeline.layout();
  scrollEl.scrollLeft = clamp(
    (anchorTime - state.viewOrigin) * px - anchorX,
    0,
    Math.max(0, span * px - scrollEl.clientWidth),
  );
  draw();
}

export function fitView() {
  state.viewOrigin = 0;
  state.pxPerSec = clamp(scrollEl.clientWidth / Math.max(state.viewDuration, 5), 2, maxZoom());
  timeline.layout();
  scrollEl.scrollLeft = 0;
  draw();
}
// ---------------------------------------------------------------------------
// 鼠标工具
// ---------------------------------------------------------------------------

export function svgCursor(svg, x, y, fallback = "default") {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${x} ${y}, ${fallback}`;
}

export const CURSOR_HAND_ACTIVE = 'url("./static/assets/cursors/DragActive.svg") 15 14, grabbing';

export const CURSOR_TIME = 'url("./static/assets/cursors/Scroll.svg") 8 8, ew-resize';

export const CURSOR_SELECT = 'url("./static/assets/cursors/Select.svg") 14 14, default';

export const CURSOR_COPY = 'url("./static/assets/cursors/SelectCopy.svg") 14 14, copy';

export const TOOL_CURSORS = {
  // 选择工具使用我们自己的箭头光标
  select: CURSOR_SELECT,
  razor: 'url("./static/assets/cursors/Cutter.svg") 1 17, crosshair',
  // 粘合：极简胶水瓶光标，热点对准瓶口
  glue: 'url("./static/assets/cursors/GlueCursor.svg") 8 7, pointer',
  eraser: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#0e1113" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><g transform="rotate(45 12 12)"><rect x="5.5" y="3.75" width="13" height="16.5" rx="3.2" fill="#ffffff"/><path d="M5.6 16.1h12.8"/></g></svg>`, 6, 16, "crosshair"),
  audition: svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M1.5 6.5h3.5L11 2v16l-6-4.5H1.5z" fill="#ffffff" stroke="#0e1113" stroke-width="1" stroke-linejoin="round"/><path d="M13.4 6.3a5.2 5.2 0 010 7.4" stroke="#ffffff" stroke-width="1.6" fill="none" stroke-linecap="round"/><path d="M15.7 3.9a8.6 8.6 0 010 12.2" stroke="#ffffff" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg>`, 3, 10, "pointer"),
};

// 缩放光标里的“+”跟随主题色（深色自定义色自动用可读版本），换主题后需要重新生成 SVG
export function zoomCursor() {
  const stroke = readableAccentText(accentColor());
  return svgCursor(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="#e6edf3" stroke-width="1.8"/><path d="M13 13l5 5" stroke="#e6edf3" stroke-width="2"/><path d="M6 8.5h5M8.5 6v5" stroke="${stroke}" stroke-width="1.6"/></svg>`, 8, 8, "zoom-in");
}

export function toolCursor() {
  if (state.tool === "zoom") return zoomCursor();
  return TOOL_CURSORS[state.tool] || "default";
}

export function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll(".tool-btn").forEach((button) => {
    button.classList.toggle("active", button.dataset.tool === tool);
  });
  canvas.style.cursor = toolCursor();
  const names = {
    select: "选择", razor: "剃刀", glue: "粘合",
    eraser: "橡皮擦", audition: "监听", zoom: "缩放",
  };
  setStatus(`${names[tool] || ""}工具`);
}

// ---------------------------------------------------------------------------
// 右键拖动选工具（Cubase 式）：按住右键移动超过阈值就弹出环形工具选择，
// 松手应用到对应工具；右键不移动则继续走原来的右键菜单。
// ---------------------------------------------------------------------------
export const TOOL_RADIAL_ORDER = ["select", "razor", "glue", "eraser", "audition", "zoom"];

export const TOOL_RADIAL_META = {
  select: { name: "选择", icon: "icon-select" },
  razor: { name: "剃刀", icon: "icon-cutter" },
  glue: { name: "粘合", icon: "icon-glue" },
  eraser: { name: "橡皮擦", icon: "icon-eraser" },
  audition: { name: "监听", icon: "icon-speaker" },
  zoom: { name: "缩放", icon: "icon-zoom-tool" },
};

export const TOOL_RADIAL_RADIUS = 66;

export const TOOL_RADIAL_DEADZONE = 8;

export let toolRadialDrag = null;

export function ensureToolRadial() {
  let el = $("toolRadial");
  if (el) return el;
  el = document.createElement("div");
  el.id = "toolRadial";
  el.className = "tool-radial hidden";
  el.innerHTML = TOOL_RADIAL_ORDER.map((tool, index) => {
    const meta = TOOL_RADIAL_META[tool];
    return `<div class="tool-radial-item" data-index="${index}" data-tool="${tool}">
      <i class="ui-icon ${meta.icon}"></i><span>${meta.name}</span>
    </div>`;
  }).join("");
  document.body.appendChild(el);
  return el;
}

export function showToolRadial(clientX, clientY) {
  const el = ensureToolRadial();
  const margin = TOOL_RADIAL_RADIUS + 42;
  const x = clamp(clientX, margin, Math.max(margin, window.innerWidth - margin));
  const y = clamp(clientY, margin, Math.max(margin, window.innerHeight - margin));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  el.dataset.originX = String(Math.round(x));
  el.dataset.originY = String(Math.round(y));
  el.classList.remove("hidden");
  el.querySelectorAll(".tool-radial-item").forEach((item, index) => {
    const angle = (index / TOOL_RADIAL_ORDER.length) * Math.PI * 2;
    item.style.left = `${Math.round(Math.sin(angle) * TOOL_RADIAL_RADIUS)}px`;
    item.style.top = `${Math.round(-Math.cos(angle) * TOOL_RADIAL_RADIUS)}px`;
    item.classList.remove("active");
  });
}

export function hideToolRadial() {
  const el = $("toolRadial");
  if (el) el.classList.add("hidden");
}

export function pickToolByOffset(dx, dy) {
  const distance = Math.hypot(dx, dy);
  if (distance < TOOL_RADIAL_DEADZONE) return null;
  // 0 度在正上方，顺时针递增；每个工具占 60 度的扇区
  const turn = Math.atan2(dx, -dy);
  const step = (Math.PI * 2) / TOOL_RADIAL_ORDER.length;
  const index = ((Math.round(turn / step) % TOOL_RADIAL_ORDER.length)
    + TOOL_RADIAL_ORDER.length) % TOOL_RADIAL_ORDER.length;
  return index;
}

export function updateToolRadialActive(index) {
  const el = $("toolRadial");
  if (!el) return;
  el.querySelectorAll(".tool-radial-item").forEach((item, itemIndex) => {
    item.classList.toggle("active", itemIndex === index);
  });
}

// 滚轮：纵向优先（轨道多了要能翻到下面），Shift / 横向手势走水平，Ctrl 缩放
export function wheelUnit(event) {
  if (event.deltaMode === 1) return 16;          // 行
  if (event.deltaMode === 2) return timeline.height; // 页
  return 1;
}

// 缩放：按 deltaY 的连续量计算倍率（鼠标一格约 1.2×，触控板捏合的小 delta 则是细步进）
export function zoomTimelineByWheel(event, x) {
  const delta = clamp((Number(event.deltaY) || 0) * wheelUnit(event), -320, 320);
  if (!delta) return;
  const anchorX = x === undefined
    ? (() => {
      const playheadX = timeline.timeToX(state.playhead);
      return playheadX >= 0 && playheadX <= timeline.width ? playheadX : timeline.width / 2;
    })()
    : x;
  state.followResumeAt = performance.now() + 2500;
  setZoom(state.pxPerSec * Math.pow(1.0019, -delta), timeline.xToTime(anchorX));
}

export function applyWheel(event, x) {
  const unit = wheelUnit(event);
  // 滚轮/缩放时暂时让出控制权，避免自动跟随立刻把视口拉回去
  state.followResumeAt = performance.now() + 2500;
  if (event.ctrlKey || event.metaKey) {
    zoomTimelineByWheel(event, x);
    return;
  }
  const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
  if (horizontal) {
    const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * unit;
    timeline.setOrigin(timeline.viewOrigin + delta / timeline.pxPerSec);
    return;
  }
  if (timeline.maxScrollTop() > 0) {
    timeline.setScrollTop(timeline.scrollTop + event.deltaY * unit);
    updateLyricsPreview();
  } else {
    timeline.setOrigin(timeline.viewOrigin + (event.deltaY * unit) / timeline.pxPerSec);
  }
}

// 轨道头是独立容器，滚轮落在它上面时也要能纵向滚动整条时间线
export const trackHeadersEl = $("trackHeaders");

// 键盘缩放同样留在画布内：Ctrl/⌘ + = / - / 0（不让浏览器缩放整页）
export function zoomTimelineAtPlayhead(factor) {
  const playheadX = timeline.timeToX(state.playhead);
  const inside = playheadX >= 0 && playheadX <= timeline.width;
  const anchorTime = inside ? state.playhead : timeline.xToTime(timeline.width / 2);
  state.followResumeAt = performance.now() + 2500;
  setZoom(state.pxPerSec * factor, anchorTime);
}

export function initLocaleRedraw() {
  // 切换界面语言后重绘画布上的文字（时间线空状态、频谱提示等）
  document.addEventListener("musicx:localechange", () => {
    try {
      draw();
    } catch (error) {
      // 画布尚未就绪时忽略
    }
  });
}

export function initToolRadial() {
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 2) return;
    toolRadialDrag = {
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      index: null,
    };
  });
  window.addEventListener("pointermove", (event) => {
    if (!toolRadialDrag) return;
    const dx = event.clientX - toolRadialDrag.startX;
    const dy = event.clientY - toolRadialDrag.startY;
    if (!toolRadialDrag.moved) {
      if (Math.hypot(dx, dy) < TOOL_RADIAL_DEADZONE) return;
      toolRadialDrag.moved = true;
      // 菜单有可能已经弹出来，拖动时先收起来
      hideContextMenu();
      showToolRadial(toolRadialDrag.startX, toolRadialDrag.startY);
    }
    toolRadialDrag.index = pickToolByOffset(dx, dy);
    updateToolRadialActive(toolRadialDrag.index);
  });
  window.addEventListener("pointerup", (event) => {
    if (event.button !== 2 || !toolRadialDrag) return;
    const current = toolRadialDrag;
    toolRadialDrag = null;
    hideToolRadial();
    if (!current.moved) return; // 没有移动：正常弹出右键菜单
    // 右键菜单在本事件之后才触发，用一个短标记把它吞掉
    suppressContextMenuBriefly();
    if (current.index !== null) setTool(TOOL_RADIAL_ORDER[current.index]);
  });
  window.addEventListener("blur", () => {
    toolRadialDrag = null;
    hideToolRadial();
    // 试听时窗口失焦收不到 pointerup，这里兜底停止并还原播放头
    if (auditionDrag) auditionEnd({ pointerId: undefined });
  });
}

export function initCanvasWheel() {
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    const point = pointOf(event);
    applyWheel(event, point.x);
  }, { passive: false });
}

export function initTrackHeaderWheel() {
  if (trackHeadersEl) {
    trackHeadersEl.addEventListener("wheel", (event) => {
      if (timeline.maxScrollTop() <= 0) return;
      event.preventDefault();
      applyWheel(event, undefined);
    }, { passive: false });
  }
}

export function initZoomShortcuts() {
  // 全界面捕获 Ctrl/⌘ + 滚轮（以及触控板捏合，浏览器同样以 ctrlKey wheel 送达）：
  // 页面本身不再被浏览器缩放，统一转换成时间线画布的缩放。
  // 指针在画布上时以指针下的时间为锚点；在侧栏/顶栏等画布外时锚定播放头（不可见则视口中心）。
  window.addEventListener("wheel", (event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    // 画布 / EQ 频段等更具体的控件已经处理过（并 preventDefault），不再重复缩放
    if (event.defaultPrevented) return;
    event.preventDefault();
    const target = event.target;
    if (target instanceof Element && target.closest(".modal, #trackEqDialog, #toolRadial, .context-menu, .eq-dialog")) {
      return;
    }
    if (!timeline) return;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const inside = x >= 0 && x <= rect.width && y >= 0 && y <= rect.height;
    const playheadX = timeline.timeToX(state.playhead);
    const px = inside
      ? x
      : (playheadX >= 0 && playheadX <= timeline.width ? playheadX : timeline.width / 2);
    zoomTimelineByWheel(event, px);
  }, { passive: false });
  window.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key;
    const code = event.code;
    if (key === "=" || key === "+" || code === "NumpadAdd") {
      event.preventDefault();
      zoomTimelineAtPlayhead(1.25);
    } else if (key === "-" || key === "_" || code === "NumpadSubtract") {
      event.preventDefault();
      zoomTimelineAtPlayhead(0.8);
    } else if (key === "0" || code === "Numpad0" || code === "Digit0") {
      event.preventDefault();
      state.followResumeAt = performance.now() + 2500;
      fitView();
    }
  }, { capture: true });
}

export function initZoomButtons() {
  $("btnFit").addEventListener("click", fitView);
  $("btnZoomIn").addEventListener("click", () => setZoom(state.pxPerSec * 2, viewCenterTime()));
  $("btnZoomOut").addEventListener("click", () => setZoom(state.pxPerSec / 2, viewCenterTime()));
}
