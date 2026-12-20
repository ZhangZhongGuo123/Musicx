// 外观主题：主题色与桌面歌词预览样式
//
// 这个模块只放“可测试的纯逻辑 + 少量 DOM 应用函数”，不依赖任何框架。
// 浏览器里由 app.js / setup.html / tools.html 以 ES Module 方式加载；
// Node 测试直接 import，模块顶层的自动初始化在无 document 环境下会跳过。

export const THEME_STORAGE_KEY = "musicx.theme";
export const LYRICS_PREVIEW_STYLE_KEY = "musicx.lyricsPreviewStyle";
export const UI_PREFS_STORAGE_KEY = "musicx.uiPrefs";
export const TRACK_THEME_STORAGE_KEY = "musicx.trackTheme";
export const APPEARANCE_SCHEMES_STORAGE_KEY = "musicx.appearanceSchemes";
export const APPEARANCE_EXPORT_VERSION = 1;
export const DEFAULT_ACCENT = "#22d3ee";
export const DEFAULT_LYRICS_PRESET = "classic";

// 与界面文字配色保持一致，供“自动”颜色的歌词预览使用
const UI_TEXT = "#e6edf3";
const UI_MUTED = "#8b98a5";
const UI_DARK_BG = "#0d1114";
// 深色界面的主面板底色（app.css --panel），用于判断强调色作为文字时的可读性
export const PANEL_BACKGROUND = "#14181b";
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
      width: 360,
      showTitle: true,
    },
  },
  {
    id: "minimal",
    name: "极简",
    description: "半透明、小字号、只显示当前句；隐藏标题栏后整个浮窗可拖动",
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
      width: 320,
      showTitle: false,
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
      width: 420,
      showTitle: true,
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
      width: 420,
      showTitle: true,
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
      width: 380,
      showTitle: true,
    },
  },
];

export const LYRICS_PREVIEW_ALIGNS = ["left", "center", "right"];

export const LYRICS_PREVIEW_LIMITS = {
  currentSize: { min: 14, max: 40, step: 1, fallback: 20 },
  nextSize: { min: 10, max: 28, step: 1, fallback: 13 },
  opacity: { min: 0.2, max: 1, step: 0.01, fallback: 0.94 },
  width: { min: 220, max: 560, step: 10, fallback: 360 },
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
  width: 360,
  showTitle: true,
});

// 界面偏好：密度（只压缩顶栏/侧栏等 chrome，不动画布几何）与减少动效
export const UI_DENSITIES = ["comfortable", "compact"];
export const DEFAULT_UI_PREFS = Object.freeze({
  density: "comfortable",
  reduceMotion: false,
});

// 轨道色跟随主题：记录开关与上一次自动应用的调色板，只更新仍属于
// “默认色 / 上次自动色”的轨道，用户自定义颜色不会被覆盖。
export const DEFAULT_TRACK_THEME = Object.freeze({
  enabled: false,
  palette: [],
});
export const MAX_SAVED_SCHEMES = 12;

// 一键外观方案：主题色 + 歌词预览预设（内置方案不动界面密度与轨道配色）
export const APPEARANCE_SCHEMES = [
  {
    id: "midnight",
    name: "星夜霓虹",
    description: "星紫主题 + 霓虹歌词浮窗",
    accent: "#a78bfa",
    lyricsPreset: "neon",
  },
  {
    id: "warm-paper",
    name: "暖纸",
    description: "落日橙主题 + 墨纸歌词浮窗",
    accent: "#fb923c",
    lyricsPreset: "paper",
  },
  {
    id: "studio",
    name: "经典工作室",
    description: "青蓝主题 + 经典歌词浮窗",
    accent: "#22d3ee",
    lyricsPreset: "classic",
  },
  {
    id: "mono",
    name: "极简黑白",
    description: "月白主题 + 极简歌词浮窗",
    accent: "#cbd5e1",
    lyricsPreset: "minimal",
  },
  {
    id: "high-contrast",
    name: "高对比",
    description: "琥珀主题 + 高对比歌词浮窗",
    accent: "#fbbf24",
    lyricsPreset: "contrast",
  },
  {
    id: "mint",
    name: "薄荷清晨",
    description: "薄荷主题 + 经典歌词浮窗",
    accent: "#34d399",
    lyricsPreset: "classic",
  },
];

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

// 强调色作为“文字颜色”时的可读版本：预设本身已足够亮；自定义的深色会在
// 深色面板上自动向白色混合，直到与 --panel 的对比度达到 minContrast。
export function readableAccentText(hex, background = PANEL_BACKGROUND, minContrast = 4.5) {
  const normalized = normalizeHex(hex, DEFAULT_ACCENT);
  const surface = normalizeHex(background, PANEL_BACKGROUND);
  if (contrastRatio(normalized, surface) >= minContrast) return normalized;
  for (let step = 1; step <= 10; step += 1) {
    const candidate = mixHex(normalized, "#ffffff", step * 0.08);
    if (contrastRatio(candidate, surface) >= minContrast) return candidate;
  }
  return "#ffffff";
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
  const text = readableAccentText(hex);
  const preset = presetForAccent(hex);
  const soft = `rgba(${rgbCss}, 0.12)`;
  const line = `rgba(${rgbCss}, 0.45)`;
  const vars = {
    "--accent": hex,
    "--accent-rgb": rgbCss,
    "--accent-bright": bright,
    "--accent-hover": hover,
    "--accent-ink": ink,
    "--accent-text": text,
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
    text,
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

// ---------------------------------------------------------------------------
// 界面偏好（密度 / 减少动效）
// ---------------------------------------------------------------------------

export function normalizeUiPrefs(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    density: UI_DENSITIES.includes(source.density) ? source.density : "comfortable",
    reduceMotion: typeof source.reduceMotion === "boolean" ? source.reduceMotion : false,
  };
}

function systemPrefersReducedMotion() {
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }
  } catch (error) {
    // 无媒体查询环境时按未开启处理
  }
  return false;
}

export function loadUiPrefs(storage) {
  const saved = readJson(UI_PREFS_STORAGE_KEY, storage);
  if (!saved || typeof saved !== "object" || Array.isArray(saved) || Object.keys(saved).length === 0) {
    // 未保存过时跟随系统“减少动态效果”偏好
    return normalizeUiPrefs({ reduceMotion: systemPrefersReducedMotion() });
  }
  const normalized = normalizeUiPrefs(saved);
  // 旧数据只写了 density 时，reduceMotion 也跟随系统，与 theme-boot.js 的首屏判断保持一致
  if (typeof saved.reduceMotion !== "boolean") {
    normalized.reduceMotion = systemPrefersReducedMotion();
  }
  return normalized;
}

export function saveUiPrefs(prefs, storage) {
  const normalized = normalizeUiPrefs(prefs);
  writeJson(UI_PREFS_STORAGE_KEY, normalized, storage);
  return normalized;
}

export function applyUiPrefs(prefs, options = {}) {
  const normalized = normalizeUiPrefs(prefs);
  const documentRef = "document" in options
    ? options.document
    : (typeof document !== "undefined" ? document : null);
  const root = "root" in options
    ? options.root
    : (documentRef ? documentRef.documentElement : null);
  if (root && typeof root.setAttribute === "function") {
    root.setAttribute("data-density", normalized.density);
    root.setAttribute("data-motion", normalized.reduceMotion ? "reduce" : "auto");
  }
  if (options.persist !== false) saveUiPrefs(normalized, options.storage);
  return normalized;
}

// ---------------------------------------------------------------------------
// 轨道色跟随主题
// ---------------------------------------------------------------------------

// 从主题强调色派生 6 色轨道调色板：预设色时第 1 色就是主题色，其余按内置主题预设的
// 顺序取后面的颜色（循环取满 6 个）。这样既和主题同一套色彩语言，又不会生成刺眼的荧光色；
// 自定义色不在预设中时，第 1 色用“可读版主题色”（深色自定义色在深色画布上作波形/色条
// 会几乎看不见，参考 --accent-text 的提亮算法），后面接预设色。
export function themeTrackPalette(accent) {
  const base = normalizeHex(accent, DEFAULT_ACCENT);
  const presetIndex = THEME_PRESETS.findIndex((preset) => preset.accent === base);
  const ordered = [];
  if (presetIndex >= 0) {
    for (let step = 0; step < THEME_PRESETS.length; step += 1) {
      ordered.push(THEME_PRESETS[(presetIndex + step) % THEME_PRESETS.length].accent);
    }
  } else {
    const first = readableAccentText(base);
    ordered.push(first);
    THEME_PRESETS.forEach((preset) => {
      if (preset.accent !== base && preset.accent !== first) ordered.push(preset.accent);
    });
  }
  return ordered.slice(0, 6);
}

export function normalizeTrackTheme(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const palette = Array.isArray(source.palette)
    ? source.palette.map((color) => normalizeHex(color)).filter(Boolean).slice(0, 8)
    : [];
  return { enabled: source.enabled === true, palette };
}

export function loadTrackTheme(storage) {
  return normalizeTrackTheme(readJson(TRACK_THEME_STORAGE_KEY, storage));
}

export function saveTrackTheme(prefs, storage) {
  const normalized = normalizeTrackTheme(prefs);
  writeJson(TRACK_THEME_STORAGE_KEY, normalized, storage);
  return normalized;
}

// ---------------------------------------------------------------------------
// 外观方案与导入导出
// ---------------------------------------------------------------------------

export function appearanceSchemeFromBuiltin(id) {
  const scheme = APPEARANCE_SCHEMES.find((item) => item.id === id);
  if (!scheme) return null;
  return {
    id: scheme.id,
    name: scheme.name,
    builtin: true,
    accent: scheme.accent,
    lyricsPreviewStyle: lyricsPreviewPresetStyle(scheme.lyricsPreset),
    // 内置方案只负责“主题色 + 歌词预设”，不改变用户当前的界面密度与轨道配色
    uiPrefs: null,
    trackFollow: null,
  };
}

let autoSchemeCounter = 0;

// 自动/重复方案 id 去重：按 id 应用/删除时不能误伤同名项
function dedupeSchemeIds(schemes) {
  const seen = new Set();
  return schemes.map((scheme) => {
    let id = scheme.id;
    let suffix = 1;
    while (seen.has(id)) {
      id = `${scheme.id}-${suffix}`;
      suffix += 1;
    }
    seen.add(id);
    return id === scheme.id ? scheme : { ...scheme, id };
  });
}

export function normalizeAppearanceScheme(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 24) : "";
  if (!name) return null;
  autoSchemeCounter += 1;
  return {
    id: typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim().slice(0, 40)
      : `scheme-${Date.now().toString(36)}${autoSchemeCounter.toString(36)}`,
    name,
    accent: normalizeHex(raw.accent, DEFAULT_ACCENT),
    lyricsPreviewStyle: normalizeLyricsPreviewStyle(raw.lyricsPreviewStyle || DEFAULT_LYRICS_PREVIEW_STYLE),
    uiPrefs: normalizeUiPrefs(raw.uiPrefs),
    trackFollow: raw.trackFollow === true,
  };
}

export function loadAppearanceSchemes(storage) {
  const saved = readJson(APPEARANCE_SCHEMES_STORAGE_KEY, storage);
  if (!Array.isArray(saved)) return [];
  return dedupeSchemeIds(
    saved
      .map(normalizeAppearanceScheme)
      .filter(Boolean)
      .slice(0, MAX_SAVED_SCHEMES),
  );
}

export function saveAppearanceSchemes(schemes, storage) {
  const normalized = dedupeSchemeIds(
    (Array.isArray(schemes) ? schemes : [])
      .map(normalizeAppearanceScheme)
      .filter(Boolean)
      .slice(0, MAX_SAVED_SCHEMES),
  );
  writeJson(APPEARANCE_SCHEMES_STORAGE_KEY, normalized, storage);
  return normalized;
}

export function buildAppearanceExport(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const {
    accent,
    lyricsPreviewStyle,
    uiPrefs,
    trackFollow,
  } = source;
  return {
    app: "Musicx",
    version: APPEARANCE_EXPORT_VERSION,
    accent: normalizeHex(accent, DEFAULT_ACCENT),
    lyricsPreviewStyle: normalizeLyricsPreviewStyle(lyricsPreviewStyle || DEFAULT_LYRICS_PREVIEW_STYLE),
    uiPrefs: normalizeUiPrefs(uiPrefs),
    trackFollow: trackFollow === true,
  };
}

export function parseAppearanceExport(text) {
  let data;
  try {
    data = typeof text === "string" ? JSON.parse(text) : text;
  } catch (error) {
    throw new Error("不是有效的 JSON 文件");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("外观文件内容无效");
  }
  if (data.app !== "Musicx") {
    throw new Error("这不是 Musicx 的外观文件");
  }
  if (data.version !== undefined && data.version !== null) {
    if (!Number.isInteger(data.version) || data.version < 1 || data.version > APPEARANCE_EXPORT_VERSION) {
      throw new Error(`不支持的外观文件版本：${data.version}`);
    }
  }
  if (
    data.lyricsPreviewStyle !== undefined
    && data.lyricsPreviewStyle !== null
    && (typeof data.lyricsPreviewStyle !== "object" || Array.isArray(data.lyricsPreviewStyle))
  ) {
    throw new Error("外观文件中的歌词样式格式无效");
  }
  const accent = normalizeHex(data.accent);
  if (!accent) throw new Error("外观文件缺少有效的主题色");
  return buildAppearanceExport({
    accent,
    lyricsPreviewStyle: data.lyricsPreviewStyle || DEFAULT_LYRICS_PREVIEW_STYLE,
    uiPrefs: data.uiPrefs,
    trackFollow: data.trackFollow,
  });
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
  const rawWidth = clampNumber(source.width, bounds.width.min, bounds.width.max, bounds.width.fallback);
  const width = Math.min(bounds.width.max, Math.max(bounds.width.min, Math.round(rawWidth / bounds.width.step) * bounds.width.step));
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
    width,
    showTitle: typeof source.showTitle === "boolean" ? source.showTitle : true,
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
    // 供设置面板提示“文字与当前背景对比度偏低”；按纯背景色近似（未计背景透明度）
    currentContrast: contrastRatio(current, background),
    nextContrast: contrastRatio(next, background),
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
    "--lp-width": `${resolved.width}px`,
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
    if (!element) return;
    if (element.style && typeof element.style.setProperty === "function") {
      Object.entries(vars).forEach(([name, value]) => {
        element.style.setProperty(name, value);
      });
    }
    if (element.classList && typeof element.classList.toggle === "function") {
      // 隐藏标题栏时用 lp-headless：浮窗整体可拖动，关闭按钮与标题隐藏
      element.classList.toggle("lp-headless", !normalized.showTitle);
    }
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
  applyUiPrefs(loadUiPrefs(), { persist: false });
  applyLyricsPreviewStyle(loadLyricsPreviewStyle(), { accent: theme.accent, persist: false });
  return theme;
}

if (typeof document !== "undefined") {
  initTheme();
}
