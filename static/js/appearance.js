// 外观设置面板：主题色与桌面歌词预览样式的交互控制。
// 纯逻辑与持久化都在 theme.js；这里只负责 DOM 绑定、实时预览与事件回调。

import {
  DEFAULT_ACCENT,
  DEFAULT_LYRICS_PREVIEW_STYLE,
  LIGHT_BACKGROUND_MIN_OPACITY,
  LYRICS_PREVIEW_PRESETS,
  THEME_PRESETS,
  applyLyricsPreviewStyle,
  applyTheme,
  contrastRatio,
  isValidHex,
  loadLyricsPreviewStyle,
  loadThemePreference,
  lyricsPreviewPresetStyle,
  normalizeHex,
  normalizeLyricsPreviewStyle,
  resolveLyricsPreviewStyle,
  saveLyricsPreviewStyle,
} from "./theme.js";

// 与 app.css 的 --panel 一致，用于判断自定义主题色作为文字时是否足够醒目
const PANEL_BACKGROUND = "#14181b";
const MIN_TEXT_CONTRAST = 4.5;

const SAMPLE_LYRICS = {
  current: "夜空中最亮的星",
  next: "能否听清 那仰望的人",
};

export function createAppearanceController(options = {}) {
  const doc = options.document || document;
  const el = (id) => doc.getElementById(id);

  let accent = loadThemePreference().accent;
  let lyricsStyle = loadLyricsPreviewStyle();
  let open = false;
  let built = false;

  // -------------------------------------------------------------------------
  // 渲染 / 同步
  // -------------------------------------------------------------------------

  function renderThemeSwatches() {
    const host = el("themeSwatches");
    if (!host) return;
    host.innerHTML = THEME_PRESETS.map((preset) => {
      const active = preset.accent === accent;
      return (
        `<button type="button" class="theme-swatch${active ? " is-active" : ""}" `
        + `data-accent="${preset.accent}" role="radio" aria-checked="${active}" `
        + `title="${preset.name} · ${preset.accent}" `
        + `style="--swatch:${preset.accent}">`
        + '<span class="theme-swatch-dot" aria-hidden="true"></span>'
        + `<span class="theme-swatch-name">${preset.name}</span>`
        + "</button>"
      );
    }).join("");
  }

  function renderLyricPresets() {
    const host = el("lpPresets");
    if (!host) return;
    const chips = LYRICS_PREVIEW_PRESETS.map((preset) => {
      const style = lyricsPreviewPresetStyle(preset.id);
      const resolved = resolveLyricsPreviewStyle(style, accent);
      const active = lyricsStyle.preset === preset.id;
      const border = resolved.isLight ? "rgba(0, 0, 0, 0.18)" : "rgba(255, 255, 255, 0.18)";
      return (
        `<button type="button" class="lp-preset${active ? " is-active" : ""}" `
        + `data-lp-preset="${preset.id}" aria-pressed="${active}" `
        + `title="${preset.description}">`
        + `<span class="lp-preset-chip" aria-hidden="true" style="--chip-bg:${resolved.background};`
        + `--chip-fg:${resolved.current};--chip-border:${border}">Aa</span>`
        + `<span class="lp-preset-name">${preset.name}</span>`
        + "</button>"
      );
    });
    if (lyricsStyle.preset === "custom") {
      chips.push('<span class="lp-preset lp-preset-custom is-active" aria-label="自定义样式">自定义</span>');
    }
    host.innerHTML = chips.join("");
  }

  function syncThemeUI(hexValue) {
    const swatches = el("themeSwatches");
    if (swatches) {
      swatches.querySelectorAll("[data-accent]").forEach((button) => {
        const active = button.dataset.accent === accent;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-checked", String(active));
      });
    }
    const colorInput = el("themeColorInput");
    if (colorInput) colorInput.value = accent;
    const hexInput = el("themeHexInput");
    if (hexInput) hexInput.value = typeof hexValue === "string" ? hexValue : accent;
    const hint = el("themeColorHint");
    if (hint) {
      const preset = THEME_PRESETS.find((item) => item.accent === accent);
      // 预设都保证了对比度；自定义深色作文字强调会偏暗，这里明确提示而不是偷偷改色
      const dim = contrastRatio(accent, PANEL_BACKGROUND) < MIN_TEXT_CONTRAST
        ? "；颜色较深，界面文字对比度偏低"
        : "";
      hint.textContent = preset
        ? `当前：${preset.name}（${preset.accent}）${dim}`
        : `自定义主题色（${accent}）${dim}`;
    }
  }

  function syncLyricsUI() {
    const resolved = resolveLyricsPreviewStyle(lyricsStyle, accent);
    const presets = el("lpPresets");
    if (presets) {
      presets.querySelectorAll("[data-lp-preset]").forEach((button) => {
        const active = button.dataset.lpPreset === lyricsStyle.preset;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", String(active));
      });
    }
    const currentSize = el("lpCurrentSize");
    const currentSizeVal = el("lpCurrentSizeVal");
    if (currentSize) currentSize.value = String(lyricsStyle.currentSize);
    if (currentSizeVal) currentSizeVal.textContent = `${lyricsStyle.currentSize}px`;
    const nextSize = el("lpNextSize");
    const nextSizeVal = el("lpNextSizeVal");
    if (nextSize) nextSize.value = String(lyricsStyle.nextSize);
    if (nextSizeVal) nextSizeVal.textContent = `${lyricsStyle.nextSize}px`;
    const opacity = el("lpOpacity");
    const opacityVal = el("lpOpacityVal");
    if (opacity) {
      // 浅色纸面叠在深色界面时，过低不透明度会看不清文字，下限随背景动态抬到 94%
      const minPercent = resolved.isLight ? Math.round(LIGHT_BACKGROUND_MIN_OPACITY * 100) : 20;
      opacity.min = String(minPercent);
      opacity.title = resolved.isLight
        ? `浅色背景为保证文字可读，不透明度最低 ${minPercent}%`
        : "";
      opacity.value = String(Math.round(lyricsStyle.opacity * 100));
    }
    if (opacityVal) opacityVal.textContent = `${Math.round(lyricsStyle.opacity * 100)}%`;

    const alignGroup = el("lpAlignGroup");
    if (alignGroup) {
      alignGroup.querySelectorAll("[data-lp-align]").forEach((button) => {
        button.classList.toggle("is-active", button.dataset.lpAlign === lyricsStyle.align);
        button.setAttribute("aria-pressed", String(button.dataset.lpAlign === lyricsStyle.align));
      });
    }
    const bold = el("lpBold");
    if (bold) bold.checked = Boolean(lyricsStyle.bold);
    const showNext = el("lpShowNext");
    if (showNext) showNext.checked = Boolean(lyricsStyle.showNext);

    const currentAccent = el("lpCurrentAccent");
    if (currentAccent) currentAccent.checked = lyricsStyle.currentColor === "accent";
    const currentColor = el("lpCurrentColor");
    if (currentColor) {
      currentColor.value = resolved.current;
      currentColor.disabled = lyricsStyle.currentColor === "accent";
    }
    const nextColor = el("lpNextColor");
    if (nextColor) nextColor.value = resolved.next;
    const bgColor = el("lpBgColor");
    if (bgColor) bgColor.value = resolved.background;

    // 实时预览：设置面板里的示例与桌面浮窗共用同一套 CSS 变量
    applyLyricsPreviewStyle(lyricsStyle, { accent, persist: false, document: doc });
  }

  // -------------------------------------------------------------------------
  // 状态变更
  // -------------------------------------------------------------------------

  function commitLyricsStyle(next, { rerenderPresets = true } = {}) {
    lyricsStyle = normalizeLyricsPreviewStyle(next);
    saveLyricsPreviewStyle(lyricsStyle);
    if (rerenderPresets) renderLyricPresets();
    syncLyricsUI();
  }

  function setAccent(next, opts = {}) {
    const theme = applyTheme(next, { persist: true, document: doc });
    accent = theme.accent;
    renderThemeSwatches();
    renderLyricPresets();
    // 歌词预览的“跟随主题色”当前句、描边与光晕都依赖强调色，需要同步刷新
    applyLyricsPreviewStyle(lyricsStyle, { accent, persist: false, document: doc });
    const hexInput = el("themeHexInput");
    const keepHex = opts.keepHexInput && hexInput ? hexInput.value : undefined;
    syncThemeUI(keepHex);
    syncLyricsUI();
    // 通知应用层重绘依赖主题色的画布（时间线、轨道 EQ、缩放光标）
    if (typeof options.onThemeChange === "function") options.onThemeChange(accent);
  }

  function updateLyrics(patch) {
    commitLyricsStyle({ ...lyricsStyle, ...patch, preset: "custom" });
  }

  function setLyricsPreset(presetId) {
    const next = lyricsPreviewPresetStyle(presetId);
    commitLyricsStyle(next);
  }

  function resetLyricsStyle() {
    commitLyricsStyle(normalizeLyricsPreviewStyle(DEFAULT_LYRICS_PREVIEW_STYLE));
  }

  function resetAll() {
    accent = applyTheme(DEFAULT_ACCENT, { persist: true, document: doc }).accent;
    lyricsStyle = normalizeLyricsPreviewStyle(DEFAULT_LYRICS_PREVIEW_STYLE);
    saveLyricsPreviewStyle(lyricsStyle);
    renderThemeSwatches();
    renderLyricPresets();
    syncThemeUI();
    syncLyricsUI();
    if (typeof options.onThemeChange === "function") options.onThemeChange(accent);
  }

  // -------------------------------------------------------------------------
  // 事件绑定（只做一次）
  // -------------------------------------------------------------------------

  function build() {
    if (built) return;
    built = true;

    const swatches = el("themeSwatches");
    if (swatches) {
      swatches.addEventListener("click", (event) => {
        const button = event.target.closest("[data-accent]");
        if (!button) return;
        setAccent(button.dataset.accent);
      });
    }
    const colorInput = el("themeColorInput");
    if (colorInput) {
      colorInput.addEventListener("input", () => {
        const hex = normalizeHex(colorInput.value);
        if (hex) setAccent(hex);
      });
    }
    const hexInput = el("themeHexInput");
    if (hexInput) {
      hexInput.addEventListener("input", () => {
        const raw = hexInput.value.trim();
        const compact = raw.startsWith("#") ? raw.slice(1) : raw;
        // 只应用完整 6 位色号；3 位简写等失焦/回车时再应用，避免输入中途短暂变成别的颜色
        if (compact.length !== 6 || !isValidHex(raw)) {
          const hint = el("themeColorHint");
          if (hint) hint.textContent = "输入完整色号（#RRGGBB）后生效";
          return;
        }
        setAccent(normalizeHex(raw), { keepHexInput: true });
      });
      hexInput.addEventListener("blur", () => {
        const raw = hexInput.value.trim();
        const normalized = normalizeHex(raw);
        if (normalized && normalized !== accent) {
          // 3 位简写、去掉 # 的写法在这里统一规范化并生效
          setAccent(normalized);
        } else {
          hexInput.value = accent;
          syncThemeUI();
        }
      });
      hexInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          hexInput.blur();
        }
      });
    }

    const presetHost = el("lpPresets");
    if (presetHost) {
      presetHost.addEventListener("click", (event) => {
        const button = event.target.closest("[data-lp-preset]");
        if (!button) return;
        setLyricsPreset(button.dataset.lpPreset);
      });
    }
    const currentSize = el("lpCurrentSize");
    if (currentSize) {
      currentSize.addEventListener("input", () => {
        updateLyrics({ currentSize: Number(currentSize.value) });
      });
    }
    const nextSize = el("lpNextSize");
    if (nextSize) {
      nextSize.addEventListener("input", () => {
        updateLyrics({ nextSize: Number(nextSize.value) });
      });
    }
    const opacity = el("lpOpacity");
    if (opacity) {
      opacity.addEventListener("input", () => {
        updateLyrics({ opacity: Number(opacity.value) / 100 });
      });
    }
    const alignGroup = el("lpAlignGroup");
    if (alignGroup) {
      alignGroup.addEventListener("click", (event) => {
        const button = event.target.closest("[data-lp-align]");
        if (!button) return;
        updateLyrics({ align: button.dataset.lpAlign });
      });
    }
    const bold = el("lpBold");
    if (bold) {
      bold.addEventListener("change", () => updateLyrics({ bold: bold.checked }));
    }
    const showNext = el("lpShowNext");
    if (showNext) {
      showNext.addEventListener("change", () => updateLyrics({ showNext: showNext.checked }));
    }
    const currentAccent = el("lpCurrentAccent");
    if (currentAccent) {
      currentAccent.addEventListener("change", () => {
        updateLyrics({ currentColor: currentAccent.checked ? "accent" : "auto" });
      });
    }
    const currentColor = el("lpCurrentColor");
    if (currentColor) {
      currentColor.addEventListener("input", () => {
        const hex = normalizeHex(currentColor.value);
        if (hex) updateLyrics({ currentColor: hex });
      });
    }
    const nextColor = el("lpNextColor");
    if (nextColor) {
      nextColor.addEventListener("input", () => {
        const hex = normalizeHex(nextColor.value);
        if (hex) updateLyrics({ nextColor: hex });
      });
    }
    const bgColor = el("lpBgColor");
    if (bgColor) {
      bgColor.addEventListener("input", () => {
        const hex = normalizeHex(bgColor.value);
        if (hex) updateLyrics({ background: hex });
      });
    }

    const resetLyrics = el("btnLyricsStyleReset");
    if (resetLyrics) resetLyrics.addEventListener("click", resetLyricsStyle);
    const showPreview = el("btnLyricsStyleShow");
    if (showPreview) {
      showPreview.addEventListener("click", () => {
        closePanel();
        if (typeof options.onShowLyricsPreview === "function") options.onShowLyricsPreview();
      });
    }
    const resetAllButton = el("btnAppearanceReset");
    if (resetAllButton) resetAllButton.addEventListener("click", resetAll);

    const dialog = el("appearanceDialog");
    if (dialog) {
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) closePanel();
      });
    }
    ["btnAppearanceClose", "btnAppearanceDone"].forEach((id) => {
      const button = el(id);
      if (button) button.addEventListener("click", closePanel);
    });
    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !open) return;
      event.preventDefault();
      closePanel();
    });

    // 示例歌词文案只写一次，避免每次调样式都重建节点
    const demoCurrent = el("lpDemoCurrent");
    if (demoCurrent) demoCurrent.textContent = SAMPLE_LYRICS.current;
    const demoNext = el("lpDemoNext");
    if (demoNext) demoNext.textContent = SAMPLE_LYRICS.next;
  }

  // -------------------------------------------------------------------------
  // 打开 / 关闭
  // -------------------------------------------------------------------------

  function openPanel() {
    const dialog = el("appearanceDialog");
    if (!dialog) return;
    build();
    renderThemeSwatches();
    renderLyricPresets();
    syncThemeUI();
    syncLyricsUI();
    dialog.classList.remove("hidden");
    open = true;
    const entry = el("btnAppearance");
    if (entry) {
      entry.classList.add("active");
      entry.setAttribute("aria-expanded", "true");
    }
    // 焦点落到关闭按钮：键盘用户 Tab 即可进入主题色块，Esc 也能立刻退出
    const focusTarget = el("btnAppearanceClose") || el("themeColorInput");
    if (focusTarget && typeof focusTarget.focus === "function") {
      requestAnimationFrame(() => {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch (error) {
          // 某些浏览器不支持 preventScroll
        }
      });
    }
  }

  function closePanel() {
    const dialog = el("appearanceDialog");
    const wasOpen = open;
    if (dialog) dialog.classList.add("hidden");
    open = false;
    const entry = el("btnAppearance");
    if (entry) {
      entry.classList.remove("active");
      entry.setAttribute("aria-expanded", "false");
      // 关闭后把焦点还给入口，避免键盘焦点丢在已隐藏的弹窗里
      if (wasOpen && typeof entry.focus === "function") {
        try {
          entry.focus({ preventScroll: true });
        } catch (error) {
          // 忽略不支持 preventScroll 的浏览器
        }
      }
    }
    if (typeof options.onClose === "function") options.onClose();
  }

  return {
    open: openPanel,
    close: closePanel,
    toggle: () => (open ? closePanel() : openPanel()),
    isOpen: () => open,
    getState: () => ({
      accent,
      lyricsStyle: { ...lyricsStyle },
    }),
  };
}
