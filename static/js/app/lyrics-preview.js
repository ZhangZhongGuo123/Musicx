// Musicx 工作区 · 桌面歌词浮窗
import { lyricWordState } from "../lyrics-model.js";
import { $ } from "./core.js";
import { clamp, state } from "./runtime.js";

// ---------------------------------------------------------------------------
// 桌面歌词预览：可拖动浮窗，跟随播放头显示当前句 / 下一句
// ---------------------------------------------------------------------------

export const LYRICS_PREVIEW_KEY = "musicx.lyricsPreview";

export const LYRICS_PREVIEW_LANE_KINDS = [
  "active", "combo", "original", "translation", "transliteration", "custom",
];

export const LYRICS_COMBO_KINDS = ["original", "transliteration", "translation"];

export let lyricsPreviewDrag = null;

export let lyricsPreviewRendered = { title: null, currentKey: null, next: null };

export let lyricsPreviewWordNodes = [];

export let lyricsPreviewLaneKind = "active";

export function lyricLineTime(lane, line) {
  const globalOffset = Number((state.lyrics && state.lyrics.offset_ms) || 0) / 1000;
  const laneOffset = Number((lane && lane.offset_ms) || 0) / 1000;
  return Math.max(0, Number(line.time) + globalOffset + laneOffset);
}

export function lyricsPreviewLane() {
  const lanes = (state.lyrics && state.lyrics.lanes) || [];
  if (!lanes.length) return null;
  // “预览歌词轨”：active 跟随当前激活轨；否则找第一条对应类型，没有就回退当前轨
  if (lyricsPreviewLaneKind && lyricsPreviewLaneKind !== "active" && lyricsPreviewLaneKind !== "combo") {
    const matched = lanes.find((lane) => lane && lane.kind === lyricsPreviewLaneKind);
    if (matched) return matched;
  }
  return lanes[clamp(state.activeLyricLane, 0, lanes.length - 1)] || lanes[0];
}

export function lyricLineAtTime(lane, now) {
  const lines = lane && Array.isArray(lane.lines)
    ? lane.lines.filter((line) => Number.isFinite(Number(line.time)))
    : [];
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lyricLineTime(lane, lines[i]) <= now + 0.03) index = i;
    else break;
  }
  return { lines, index, current: index >= 0 ? lines[index] : null, next: lines[index + 1] || null };
}

export function setLyricsPreviewText(element, text) {
  if (!element || element.textContent === text) return;
  element.textContent = text;
  element.classList.remove("lp-swap");
  // 强制重排以重启动画；“减少动效”由 ui-prefs.css 统一关闭
  void element.offsetWidth;
  element.classList.add("lp-swap");
}

export function buildPreviewLineElement(line, kind, now) {
  const row = document.createElement("div");
  row.className = "lp-combo-line";
  row.dataset.kind = kind || "custom";
  const state = lyricWordState(line, now);
  if (state && state.words.length) {
    const joined = state.words.map((word) => word.text).join("").replace(/\s+/g, "");
    const plain = String(line.text || "").replace(/\s+/g, "");
    if (joined === plain) {
      const spans = state.words.map((word) => {
        const span = document.createElement("span");
        span.className = "lp-word";
        span.textContent = word.text;
        row.appendChild(span);
        return span;
      });
      return { row, spans, state };
    }
  }
  row.textContent = String(line.text || "").trim() || "♪";
  return { row, spans: null, state: null };
}

export function applyPreviewWordHighlight(spans, state, now) {
  if (!spans || !state) return;
  let active = -1;
  for (let i = 0; i < state.words.length; i += 1) {
    const word = state.words[i];
    if (Number(word.time) <= now + 0.02) active = i;
    else break;
  }
  for (let i = 0; i < spans.length; i += 1) {
    const className = i === active ? "lp-word active" : i < active ? "lp-word sung" : "lp-word";
    if (spans[i].className !== className) spans[i].className = className;
  }
}

export function updateLyricsPreview() {
  const box = $("lyricsPreview");
  if (!box || box.classList.contains("hidden")) return;
  const titleEl = $("lyricsPreviewTitle");
  const currentEl = $("lyricsPreviewCurrent");
  const nextEl = $("lyricsPreviewNext");
  if (!currentEl || !nextEl) return;
  const lanes = (state.lyrics && state.lyrics.lanes) || [];
  const projectName = state.project && state.project.name ? String(state.project.name).trim() : "";
  const now = Math.max(0, state.playhead);
  const combo = lyricsPreviewLaneKind === "combo";
  const activeLane = lanes[clamp(state.activeLyricLane || 0, 0, Math.max(0, lanes.length - 1))] || lanes[0];
  const titleLane = combo ? null : lyricsPreviewLane();
  const title = combo
    ? `歌词预览${projectName ? ` · ${projectName}` : ""} · 多轨组合`
    : `歌词预览${projectName ? ` · ${projectName}` : ""}${titleLane && titleLane.name ? ` · ${titleLane.name}` : ""}`;
  if (title !== lyricsPreviewRendered.title) {
    if (titleEl) titleEl.textContent = title;
    lyricsPreviewRendered.title = title;
  }

  let rows = [];
  let nextText = "";
  if (combo) {
    const preferred = LYRICS_COMBO_KINDS
      .map((kind) => lanes.find((lane) => lane && lane.kind === kind && (lane.lines || []).length))
      .filter(Boolean);
    const chosen = preferred.length ? preferred : (activeLane ? [activeLane] : []);
    rows = chosen.map((lane) => ({ lane, found: lyricLineAtTime(lane, now) }))
      .filter((item) => item.found.current);
    const nextParts = rows
      .map((item) => item.found.next && String(item.found.next.text || "").trim())
      .filter(Boolean);
    nextText = nextParts[0] || "";
  } else {
    const lane = lyricsPreviewLane();
    const found = lyricLineAtTime(lane, now);
    if (found.current) rows = [{ lane, found }];
    nextText = found.next ? String(found.next.text || "").trim() : "";
  }

  const key = rows.length
    ? rows.map((item) => `${item.lane.id || item.lane.kind}:${item.found.index}:${item.found.current.text}`).join("|")
    : "empty";
  if (key !== lyricsPreviewRendered.currentKey) {
    const frag = document.createDocumentFragment();
    lyricsPreviewWordNodes = [];
    if (!rows.length) {
      const placeholder = document.createElement("div");
      placeholder.textContent = "♪";
      frag.appendChild(placeholder);
    } else {
      rows.forEach(({ lane, found }) => {
        const built = buildPreviewLineElement(found.current, lane.kind, now);
        frag.appendChild(built.row);
        if (built.spans) lyricsPreviewWordNodes.push({ spans: built.spans, state: built.state });
      });
    }
    currentEl.replaceChildren(frag);
    currentEl.classList.remove("lp-swap");
    void currentEl.offsetWidth;
    currentEl.classList.add("lp-swap");
    lyricsPreviewRendered.currentKey = key;
  }
  // 同句逐字推进只改 class，不重建 DOM、不重播换句动画
  lyricsPreviewWordNodes.forEach(({ spans, state }) => applyPreviewWordHighlight(spans, state, now));
  if (nextText !== lyricsPreviewRendered.next) {
    setLyricsPreviewText(nextEl, nextText);
    lyricsPreviewRendered.next = nextText;
  }
}

export function saveLyricsPreviewState() {
  const box = $("lyricsPreview");
  if (!box) return;
  try {
    localStorage.setItem(LYRICS_PREVIEW_KEY, JSON.stringify({
      x: parseFloat(box.style.left),
      y: parseFloat(box.style.top),
      visible: !box.classList.contains("hidden"),
      locked: box.dataset.locked === "true",
      laneKind: lyricsPreviewLaneKind,
    }));
  } catch (error) {
    // 隐私模式下忽略存储失败
  }
}

// 字号/宽度/标题栏/窗口尺寸变化后把浮窗收回视口，避免跑出屏幕
export function clampLyricsPreviewPosition() {
  const box = $("lyricsPreview");
  if (!box || box.classList.contains("hidden")) return;
  if (!box.style.left || !box.style.top) return;
  const x0 = parseFloat(box.style.left);
  const y0 = parseFloat(box.style.top);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return;
  const width = box.offsetWidth || box.getBoundingClientRect().width || 0;
  const height = box.offsetHeight || box.getBoundingClientRect().height || 0;
  const x = clamp(x0, 8, Math.max(8, window.innerWidth - width - 8));
  const y = clamp(y0, 8, Math.max(8, window.innerHeight - height - 8));
  if (Math.round(x) !== Math.round(x0) || Math.round(y) !== Math.round(y0)) {
    box.style.left = `${Math.round(x)}px`;
    box.style.top = `${Math.round(y)}px`;
    saveLyricsPreviewState();
  }
}

export function setLyricsPreviewVisible(visible) {
  const box = $("lyricsPreview");
  if (!box) return;
  box.classList.toggle("hidden", !visible);
  if (visible) {
    if (!box.style.left || !box.style.top) {
      const rect = box.getBoundingClientRect();
      const x = Math.max(8, Math.round((window.innerWidth - rect.width) / 2));
      const y = Math.max(8, Math.round(window.innerHeight - rect.height - 72));
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
    }
    lyricsPreviewRendered = { title: null, current: null, next: null };
    updateLyricsPreview();
    clampLyricsPreviewPosition();
  }
  saveLyricsPreviewState();
}

export function setLyricsPreviewLocked(locked) {
  const box = $("lyricsPreview");
  if (!box) return;
  box.dataset.locked = locked ? "true" : "false";
  if (locked && lyricsPreviewDrag) {
    lyricsPreviewDrag = null;
    box.classList.remove("dragging");
  }
  saveLyricsPreviewState();
}

export function setLyricsPreviewLaneKind(kind) {
  const box = $("lyricsPreview");
  lyricsPreviewLaneKind = LYRICS_PREVIEW_LANE_KINDS.includes(kind) ? kind : "active";
  if (box) box.dataset.laneKind = lyricsPreviewLaneKind;
  lyricsPreviewRendered = { title: null, current: null, next: null };
  updateLyricsPreview();
  saveLyricsPreviewState();
}

// 位置快捷定位：底部居中 / 左下 / 右下 / 顶部居中 / 居中；同时把浮窗显示出来
export function moveLyricsPreviewTo(position) {
  const box = $("lyricsPreview");
  if (!box) return;
  if (box.classList.contains("hidden")) {
    box.classList.remove("hidden");
    lyricsPreviewRendered = { title: null, current: null, next: null };
    updateLyricsPreview();
  }
  const rect = box.getBoundingClientRect();
  const width = rect.width || box.offsetWidth || 360;
  const height = rect.height || box.offsetHeight || 80;
  const gap = 12;
  const bottomY = window.innerHeight - height - 72;
  const topY = 96;
  let x = (window.innerWidth - width) / 2;
  let y = bottomY;
  switch (position) {
    case "bottom-left":
      x = gap;
      y = bottomY;
      break;
    case "bottom-right":
      x = window.innerWidth - width - gap;
      y = bottomY;
      break;
    case "top-center":
      x = (window.innerWidth - width) / 2;
      y = topY;
      break;
    case "center":
      x = (window.innerWidth - width) / 2;
      y = (window.innerHeight - height) / 2;
      break;
    case "bottom-center":
    default:
      x = (window.innerWidth - width) / 2;
      y = bottomY;
      break;
  }
  box.style.left = `${Math.round(clamp(x, 8, Math.max(8, window.innerWidth - width - 8)))}px`;
  box.style.top = `${Math.round(clamp(y, 8, Math.max(8, window.innerHeight - height - 8)))}px`;
  saveLyricsPreviewState();
}

export function initLyricsPreviewButtons() {
  $("btnLyricsPreview").addEventListener("click", () => {
    const box = $("lyricsPreview");
    setLyricsPreviewVisible(box.classList.contains("hidden"));
  });
  $("btnLyricsWindow").addEventListener("click", () => {
    const box = $("lyricsPreview");
    setLyricsPreviewVisible(box.classList.contains("hidden"));
  });
}

export function initLyricsPreview() {
  (function initLyricsPreview() {
    const box = $("lyricsPreview");
    const close = $("btnLyricsPreviewClose");
    if (!box) return;
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(LYRICS_PREVIEW_KEY) || "null");
    } catch (error) {
      saved = null;
    }
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      box.style.left = `${saved.x}px`;
      box.style.top = `${saved.y}px`;
    }
    box.dataset.locked = saved && saved.locked ? "true" : "false";
    lyricsPreviewLaneKind = saved && LYRICS_PREVIEW_LANE_KINDS.includes(saved.laneKind)
      ? saved.laneKind
      : "active";
    box.dataset.laneKind = lyricsPreviewLaneKind;
    const clampPosition = (x, y) => ({
      x: clamp(x, 8, Math.max(8, window.innerWidth - box.offsetWidth - 8)),
      y: clamp(y, 8, Math.max(8, window.innerHeight - box.offsetHeight - 8)),
    });
    // 拖动：普通样式按住标题栏；隐藏标题栏（.lp-headless）后整个浮窗都能拖。
    // 监听挂在浮窗根节点上，两种模式共用一套逻辑；按钮与锁定时不触发。
    box.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest("button")) return;
      if (box.dataset.locked === "true") return;
      event.preventDefault();
      const rect = box.getBoundingClientRect();
      lyricsPreviewDrag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      box.setPointerCapture(event.pointerId);
      box.classList.add("dragging");
    });
    box.addEventListener("pointermove", (event) => {
      if (!lyricsPreviewDrag) return;
      const point = clampPosition(
        event.clientX - lyricsPreviewDrag.dx,
        event.clientY - lyricsPreviewDrag.dy,
      );
      box.style.left = `${Math.round(point.x)}px`;
      box.style.top = `${Math.round(point.y)}px`;
    });
    const endDrag = (event) => {
      if (!lyricsPreviewDrag) return;
      lyricsPreviewDrag = null;
      box.classList.remove("dragging");
      try {
        box.releasePointerCapture(event.pointerId);
      } catch (error) {
        // 指针可能已经释放
      }
      saveLyricsPreviewState();
    };
    box.addEventListener("pointerup", endDrag);
    box.addEventListener("pointercancel", endDrag);
    // 兜底：指针在窗口外释放时也要结束拖动，避免指针状态卡住影响下拉框
    window.addEventListener("pointerup", () => {
      if (!lyricsPreviewDrag) return;
      lyricsPreviewDrag = null;
      box.classList.remove("dragging");
      saveLyricsPreviewState();
    });
    window.addEventListener("resize", () => clampLyricsPreviewPosition());
    if (close) close.addEventListener("click", () => setLyricsPreviewVisible(false));
    if (saved && saved.visible) setLyricsPreviewVisible(true);
  })();
}
