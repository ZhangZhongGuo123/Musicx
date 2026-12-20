// 外观主题：主题色与桌面歌词预览样式
//
// 这个模块只放“可测试的纯逻辑 + 少量 DOM 应用函数”，不依赖任何框架。
// 浏览器里由 app.js / setup.html / tools.html 以 ES Module 方式加载；
// Node 测试直接 import，模块顶层的自动初始化在无 document 环境下会跳过。

export const THEME_STORAGE_KEY = "musicx.theme";
export const LYRICS_PREVIEW_STYLE_KEY = "musicx.lyricsPreviewStyle";
export const DEFAULT_ACCENT = "#22d3ee";
export const DEFAULT_LYRICS_PRESET = "classic";

// 与界面文字配色保持一致，供“自动”颜色的歌词预览使用
const UI_TEXT = "#e6edf3";
const UI_MUTED = "#8b98a5";
const UI_DARK_BG = "#0d1114";
// 强调色上的文字颜色候选：深墨或白色，取对比度更高者
const INK_DARK = "#07171a";
const INK_LIGHT = "#ffffff";

// 9 个主题色预设：覆盖冷暖与中性色，全部在深色底上保持可读的强调色
export const THEME_PRESETS = [
  { id: "cyan", name: "青蓝", accent: "#22d3ee" },
  { id: "blue", name: "蔚蓝", accent: "#60a5fa" },
  { id: "violet", name: "星紫", accent: "#a78bfa" },
  { id: "pink", name: "樱粉", accent: "#f472b6" },
  { id: "rose", name: "玫红", accent: "#fb7185" },
  { id: "orange", name: "落日橙", accent: "#fb923c" },
  { id: "amber", name: "琥珀", accent: "#fbbf24" },
  { id: "mint", name: "薄荷", accent: "#34d399" },
  { id: "silver", name: "月白", accent: "#cbd5e1" },
];

// 桌面歌词预览的五个预设；样式值全部会经 normalizeLyricsPreviewStyle 归一化
export const LYRICS_PREVIEW_PRESETS = [
  {
    id: "classic",
    name: "经典",
    description: "深色浮窗，跟随界面文字颜色",
    style: {
      currentSize: 20,
      nextSize: 13,
      align: "left",
      bold: true,
      showNext: true,
      currentColor: "auto",
      nextColor: "auto",
      background: UI_DARK_BG,
      opacity: 0.94,
    },
  },
  {
    id: "minimal",
    name: "极简",
    description: "半透明、小字号、只显示当前句",
    style: {
      currentSize: 18,
      nextSize: 12,
      align: "left",
      bold: false,
      showNext: false,
      currentColor: "auto",
      nextColor: "auto",
      background: UI_DARK_BG,
      opacity: 0.72,
    },
  },
  {
    id: "neon",
    name: "霓虹",
    description: "当前句使用主题色并带主题色光晕",
    style: {
      currentSize: 22,
      nextSize: 14,
      align: "center",
      bold: true,
      showNext: true,
      currentColor: "accent",
      nextColor: "auto",
      background: "#070b0e",
      opacity: 0.92,
    },
  },
  {
    id: "contrast",
    name: "高对比",
    description: "黑底白字、大字号居中，远处也能看清",
    style: {
      currentSize: 26,
      nextSize: 15,
      align: "center",
      bold: true,
      showNext: true,
      currentColor: "#ffffff",
      nextColor: "#d7dee6",
      background: "#000000",
      opacity: 0.96,
    },
  },
  {
    id: "paper",
    name: "墨纸",
    description: "浅色纸面，适合明亮环境",
    style: {
      currentSize: 20,
      nextSize: 13,
      align: "left",
      bold: true,
      showNext: true,
      currentColor: "#1f1c18",
      nextColor: "#6b6259",
      background: "#f5efe6",
      opacity: 0.97,
    },
  },
];

export const LYRICS_PREVIEW_ALIGNS = ["left", "center", "right"];

export const LYRICS_PREVIEW_LIMITS = {
  currentSize: { min: 14, max: 40, step: 1, fallback: 20 },
  nextSize: { min: 10, max: 28, step: 1, fallback: 13 },
  opacity: { min: 0.2, max: 1, step: 0.01, fallback: 0.94 },
};

// 浅色背景（如“墨纸”）叠在深色应用上时，过低不透明度会让标题/下一句失去对比度；
// 因此浅色底的不透明度下限单独抬到 94%（深色底仍可用 20% 的极简效果）。
export const LIGHT_BACKGROUND_MIN_OPACITY = 0.94;
export const LIGHT_PREVIEW_HEAD_COLOR = "rgba(0, 0, 0, 0.68)";

export const DEFAULT_LYRICS_PREVIEW_STYLE = Object.freeze({
  preset: "classic",
  currentSize: 20,
  nextSize: 13,
  align: "left",
  bold: true,
  showNext: true,
  currentColor: "auto",
  nextColor: "auto",
  background: UI_DARK_BG,
  opacity: 0.94,
});

// ---------------------------------------------------------------------------
// 颜色工具
// ---------------------------------------------------------------------------

export function normalizeHex(value, fallback = null) {
  if (typeof value !== "string") return fallback;
  let hex = value.trim().toLowerCase();
  if (hex.startsWith("#")) hex = hex.slice(1);
  if (/^[0-9a-f]{3}$/.test(hex)) {
    hex = hex.split("").map((char) => char + char).join("");
  }
  if (!/^[0-9a-f]{6}$/.test(hex)) return fallback;
  return `#${hex}`;
}

export function isValidHex(value) {
  return normalizeHex(value) !== null;
}

export function hexToRgb(hex) {
  const normalized = normalizeHex(hex);
  if (!normalized) return null;
  const value = parseInt(normalized.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

export function rgbToHex(r, g, b) {
  const channel = (value) => {
    const num = Math.round(Number(value));
    const safe = Number.isFinite(num) ? Math.min(255, Math.max(0, num)) : 0;
    return safe.toString(16).padStart(2, "0");
  };
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function clampNumber(value, min, max, fallback) {
  // null / undefined / 空串不应当被 Number() 变成 0 而落到最小值
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clamp01(value) {
  return clampNumber(value, 0, 1, 0);
}

// 线性 sRGB 混色；weight 是第二个颜色的占比（0 = 全 a，1 = 全 b）
export function mixHex(a, b, weight = 0.5) {
  const from = hexToRgb(a);
  const to = hexToRgb(b);
  if (!from || !to) return normalizeHex(a, DEFAULT_ACCENT);
  const ratio = clamp01(weight);
  const mix = (start, end) => Math.round(start + (end - start) * ratio);
  return rgbToHex(mix(from.r, to.r), mix(from.g, to.g), mix(from.b, to.b));
}

// WCAG 相对亮度
export function relativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const channel = (value) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

export function contrastRatio(a, b) {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  const light = Math.max(lumA, lumB);
  const dark = Math.min(lumA, lumB);
  return (light + 0.05) / (dark + 0.05);
}

// 强调色上的文字颜色：在深墨色与白色里选对比度更高的一个
export function contrastInk(hex) {
  const normalized = normalizeHex(hex, DEFAULT_ACCENT);
  const dark = contrastRatio(normalized, INK_DARK);
  const light = contrastRatio(normalized, INK_LIGHT);
  return light > dark ? INK_LIGHT : INK_DARK;
}

export function isLightColor(hex) {
  return relativeLuminance(hex) > 0.5;
}

// 背景很亮时，浮窗的描边、标题与投影改用深色系，避免在纸面上“发白”
export function isLightBackground(hex) {
  return relativeLuminance(hex) > 0.45;
}

// ---------------------------------------------------------------------------
// 主题色
// ---------------------------------------------------------------------------

export function presetForAccent(accent) {
  const normalized = normalizeHex(accent, DEFAULT_ACCENT);
  return THEME_PRESETS.find((preset) => preset.accent === normalized) || null;
}

export function themeFromAccent(accent) {
  const hex = normalizeHex(accent, DEFAULT_ACCENT);
  const rgb = hexToRgb(hex);
  const rgbCss = `${rgb.r}, ${rgb.g}, ${rgb.b}`;
  const bright = mixHex(hex, "#ffffff", 0.35);
  const hover = mixHex(hex, "#ffffff", 0.18);
  const ink = contrastInk(hex);
  const preset = presetForAccent(hex);
  const soft = `rgba(${rgbCss}, 0.12)`;
  const line = `rgba(${rgbCss}, 0.45)`;
  const vars = {
    "--accent": hex,
    "--accent-rgb": rgbCss,
    "--accent-bright": bright,
    "--accent-hover": hover,
    "--accent-ink": ink,
    "--accent-soft": soft,
    "--accent-line": line,
  };
  return {
    accent: hex,
    presetId: preset ? preset.id : "custom",
    presetName: preset ? preset.name : "自定义",
    rgb,
    rgbCss,
    bright,
    hover,
    ink,
    soft,
    line,
    vars,
  };
}

function resolveStorage(storage) {
  if (storage) return storage;
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch (error) {
    // 隐私模式或禁用存储时忽略
  }
  return null;
}

function readJson(key, storage) {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

function writeJson(key, value, storage) {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    return false;
  }
}

export function loadThemePreference(storage) {
  const saved = readJson(THEME_STORAGE_KEY, storage);
  return { accent: normalizeHex(saved && saved.accent, DEFAULT_ACCENT) };
}

export function saveThemePreference(accent, storage) {
  const normalized = normalizeHex(accent, DEFAULT_ACCENT);
  writeJson(THEME_STORAGE_KEY, { accent: normalized }, storage);
  return normalized;
}

// 模块内缓存当前主题，供 canvas 绘制函数同步读取（避免每帧 getComputedStyle）
let currentTheme = themeFromAccent(DEFAULT_ACCENT);

export function currentThemeValue() {
  return currentTheme;
}

export function accentColor() {
  if (currentTheme && currentTheme.accent) return currentTheme.accent;
  try {
    if (typeof document !== "undefined") {
      const value = normalizeHex(
        getComputedStyle(document.documentElement).getPropertyValue("--accent"),
        null,
      );
      if (value) return value;
    }
  } catch (error) {
    // 无样式环境时退回默认
  }
  return DEFAULT_ACCENT;
}

export function accentRgbCss() {
  const rgb = hexToRgb(accentColor());
  return `${rgb.r}, ${rgb.g}, ${rgb.b}`;
}

export function accentRgba(alpha = 1) {
  return `rgba(${accentRgbCss()}, ${alpha})`;
}

export function applyTheme(accent, options = {}) {
  const theme = themeFromAccent(accent);
  currentTheme = theme;
  const documentRef = "document" in options
    ? options.document
    : (typeof document !== "undefined" ? document : null);
  const root = "root" in options
    ? options.root
    : (documentRef ? documentRef.documentElement : null);
  if (root && root.style && typeof root.style.setProperty === "function") {
    Object.entries(theme.vars).forEach(([name, value]) => {
      root.style.setProperty(name, value);
    });
  }
  if (options.persist !== false) saveThemePreference(theme.accent, options.storage);
  if (options.notify) {
    try {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new CustomEvent("musicx:themechange", { detail: theme }));
      }
    } catch (error) {
      // 事件派发失败不影响主题应用
    }
  }
  return theme;
}

// ---------------------------------------------------------------------------
// 桌面歌词预览样式
// ---------------------------------------------------------------------------

export function normalizeLyricsPreviewStyle(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const currentRaw = typeof source.currentColor === "string"
    ? source.currentColor.trim().toLowerCase()
    : "";
  let currentColor = "auto";
  if (currentRaw === "accent") currentColor = "accent";
  else if (currentRaw && currentRaw !== "auto") currentColor = normalizeHex(currentRaw, "auto");

  const nextRaw = typeof source.nextColor === "string"
    ? source.nextColor.trim().toLowerCase()
    : "";
  const nextColor = nextRaw && nextRaw !== "auto"
    ? normalizeHex(nextRaw, "auto")
    : "auto";

  const align = LYRICS_PREVIEW_ALIGNS.includes(source.align) ? source.align : "left";
  const preset = typeof source.preset === "string"
    && (presetIds().includes(source.preset) || source.preset === "custom")
    ? source.preset
    : "custom";
  const bounds = LYRICS_PREVIEW_LIMITS;
  const background = normalizeHex(source.background, UI_DARK_BG);
  let opacity = clampNumber(source.opacity, bounds.opacity.min, bounds.opacity.max, bounds.opacity.fallback);
  if (isLightBackground(background)) {
    opacity = Math.max(opacity, LIGHT_BACKGROUND_MIN_OPACITY);
  }
  return {
    preset,
    currentSize: Math.round(clampNumber(source.currentSize, bounds.currentSize.min, bounds.currentSize.max, bounds.currentSize.fallback)),
    nextSize: Math.round(clampNumber(source.nextSize, bounds.nextSize.min, bounds.nextSize.max, bounds.nextSize.fallback)),
    align,
    bold: typeof source.bold === "boolean" ? source.bold : true,
    showNext: typeof source.showNext === "boolean" ? source.showNext : true,
    currentColor,
    nextColor,
    background,
    opacity: Math.round(opacity * 100) / 100,
  };
}

function presetIds() {
  return LYRICS_PREVIEW_PRESETS.map((preset) => preset.id);
}

export function lyricsPreviewPresetStyle(presetId) {
  const preset = LYRICS_PREVIEW_PRESETS.find((item) => item.id === presetId);
  if (!preset) return normalizeLyricsPreviewStyle(DEFAULT_LYRICS_PREVIEW_STYLE);
  return normalizeLyricsPreviewStyle({ ...preset.style, preset: preset.id });
}

export function loadLyricsPreviewStyle(storage) {
  const saved = readJson(LYRICS_PREVIEW_STYLE_KEY, storage);
  // 空对象 / 数组视为未保存过，回落默认经典样式；有字段但 preset 缺失仍按 custom 处理
  if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.keys(saved).length === 0) {
    return normalizeLyricsPreviewStyle(DEFAULT_LYRICS_PREVIEW_STYLE);
  }
  return normalizeLyricsPreviewStyle(saved);
}

export function saveLyricsPreviewStyle(style, storage) {
  const normalized = normalizeLyricsPreviewStyle(style);
  writeJson(LYRICS_PREVIEW_STYLE_KEY, normalized, storage);
  return normalized;
}

// 把 "auto" / "accent" 解析成实际颜色，并算出浅色/深色背景对应的描边、投影与标题色
export function resolveLyricsPreviewStyle(style, accent) {
  const normalized = normalizeLyricsPreviewStyle(style);
  const theme = themeFromAccent(accent || accentColor());
  const current = normalized.currentColor === "accent"
    ? theme.accent
    : normalized.currentColor === "auto"
      ? UI_TEXT
      : normalized.currentColor;
  const next = normalized.nextColor === "auto" ? UI_MUTED : normalized.nextColor;
  const background = normalized.background;
  const light = isLightBackground(background);
  const backgroundRgb = hexToRgb(background);
  const borderColor = light ? "rgba(0, 0, 0, 0.16)" : "rgba(var(--accent-rgb), 0.45)";
  let shadow = light
    ? "0 12px 32px rgba(0, 0, 0, 0.22)"
    : "0 16px 40px rgba(0, 0, 0, 0.5)";
  // 光晕跟随“深色底 + 当前句使用主题色”，而不是只认 neon 预设：
  // 这样用户调整字号/透明度（preset 变为 custom）后光晕不会莫名消失。
  if (!light && normalized.currentColor === "accent") {
    shadow = "0 16px 40px rgba(0, 0, 0, 0.55), 0 0 32px rgba(var(--accent-rgb), 0.22)";
  }
  return {
    ...normalized,
    accent: theme.accent,
    current,
    next,
    background,
    backgroundRgb,
    isLight: light,
    weight: normalized.bold ? 600 : 500,
    borderColor,
    shadow,
    headColor: light ? LIGHT_PREVIEW_HEAD_COLOR : UI_MUTED,
  };
}

export function lyricsPreviewCssVars(style, accent) {
  const resolved = resolveLyricsPreviewStyle(style, accent);
  const rgb = resolved.backgroundRgb;
  return {
    "--lp-current-size": `${resolved.currentSize}px`,
    "--lp-next-size": `${resolved.nextSize}px`,
    "--lp-current-color": resolved.current,
    "--lp-next-color": resolved.next,
    "--lp-bg-rgb": `${rgb.r}, ${rgb.g}, ${rgb.b}`,
    "--lp-bg-alpha": String(resolved.opacity),
    "--lp-border-color": resolved.borderColor,
    "--lp-shadow": resolved.shadow,
    "--lp-head-color": resolved.headColor,
    "--lp-align": resolved.align,
    "--lp-weight": String(resolved.weight),
    "--lp-next-display": resolved.showNext ? "block" : "none",
  };
}

// 把样式变量写到浮窗与设置面板的实时预览上；默认同时持久化
export function applyLyricsPreviewStyle(style, options = {}) {
  const normalized = normalizeLyricsPreviewStyle(style);
  const accent = options.accent || accentColor();
  const vars = lyricsPreviewCssVars(normalized, accent);
  const documentRef = "document" in options
    ? options.document
    : (typeof document !== "undefined" ? document : null);
  const elements = options.elements || (
    documentRef
      ? [documentRef.getElementById("lyricsPreview"), documentRef.getElementById("lyricsStyleDemo")]
      : []
  );
  elements.forEach((element) => {
    if (!element || !element.style || typeof element.style.setProperty !== "function") return;
    Object.entries(vars).forEach(([name, value]) => {
      element.style.setProperty(name, value);
    });
  });
  if (options.persist !== false) saveLyricsPreviewStyle(normalized, options.storage);
  return normalized;
}

// ---------------------------------------------------------------------------
// 启动时自动应用本机保存的外观（浏览器环境）
// ---------------------------------------------------------------------------

export function initTheme() {
  if (typeof document === "undefined") return null;
  const accent = loadThemePreference().accent;
  const theme = applyTheme(accent, { persist: false });
  applyLyricsPreviewStyle(loadLyricsPreviewStyle(), { accent: theme.accent, persist: false });
  return theme;
}

if (typeof document !== "undefined") {
  initTheme();
}
