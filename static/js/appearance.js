// 外观设置面板：主题色、桌面歌词预览样式、外观方案与界面偏好的交互控制。
// 纯逻辑与持久化都在 theme.js；这里只负责 DOM 绑定、实时预览与事件回调。

import {
  APPEARANCE_SCHEMES,
  DEFAULT_ACCENT,
  DEFAULT_LYRICS_PREVIEW_STYLE,
  LIGHT_BACKGROUND_MIN_OPACITY,
  LYRICS_PREVIEW_PRESETS,
  MAX_SAVED_SCHEMES,
  PANEL_BACKGROUND,
  THEME_PRESETS,
  appearanceSchemeFromBuiltin,
  applyLyricsPreviewStyle,
  applyTheme,
  applyUiPrefs,
  buildAppearanceExport,
  contrastRatio,
  isValidHex,
  loadAppearanceSchemes,
  loadLyricsPreviewStyle,
  loadThemePreference,
  loadTrackTheme,
  loadUiPrefs,
  lyricsPreviewPresetStyle,
  normalizeAppearanceScheme,
  normalizeHex,
  normalizeLyricsPreviewStyle,
  normalizeUiPrefs,
  parseAppearanceExport,
  resolveLyricsPreviewStyle,
  saveAppearanceSchemes,
  saveLyricsPreviewStyle,
} from "./theme.js";

const tr = (text, vars) => (typeof window !== "undefined" && window.MusicxI18n ? window.MusicxI18n.t(text, vars) : text);
const MIN_TEXT_CONTRAST = 4.5;
const MIN_PREVIEW_CONTRAST = 4.5;
const SAMPLE_LYRICS = {
  current: "夜空中最亮的星",
  next: "能否听清 那仰望的人",
};

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

export function createAppearanceController(options = {}) {
  const doc = options.document || document;
  const el = (id) => doc.getElementById(id);

  let accent = loadThemePreference().accent;
  let lyricsStyle = loadLyricsPreviewStyle();
  let uiPrefs = loadUiPrefs();
  let trackFollow = loadTrackTheme().enabled;
  let savedSchemes = loadAppearanceSchemes();
  let open = false;
  let built = false;

  // -------------------------------------------------------------------------
  // 渲染 / 同步
  // -------------------------------------------------------------------------

  function setSchemeHint(text, isError = false) {
    const hint = el("appearanceSchemeHint");
    if (!hint) return;
    hint.textContent = text || "";
    hint.classList.toggle("is-error", Boolean(isError));
  }

  function renderThemeSwatches() {
    const host = el("themeSwatches");
    if (!host) return;
    host.innerHTML = THEME_PRESETS.map((preset) => {
      const active = preset.accent === accent;
      return (
        `<button type="button" class="theme-swatch${active ? " is-active" : ""}" `
        + `data-accent="${preset.accent}" role="radio" aria-checked="${active}" `
        + `title="${tr(preset.name)} · ${preset.accent}" `
        + `style="--swatch:${preset.accent}">`
        + '<span class="theme-swatch-dot" aria-hidden="true"></span>'
        + `<span class="theme-swatch-name">${tr(preset.name)}</span>`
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
        + `title="${tr(preset.description)}">`
        + `<span class="lp-preset-chip" aria-hidden="true" style="--chip-bg:${resolved.background};`
        + `--chip-fg:${resolved.current};--chip-border:${border}">Aa</span>`
        + `<span class="lp-preset-name">${tr(preset.name)}</span>`
        + "</button>"
      );
    });
    if (lyricsStyle.preset === "custom") {
      chips.push('<span class="lp-preset lp-preset-custom is-active" aria-label="自定义样式">自定义</span>');
    }
    host.innerHTML = chips.join("");
  }

  function renderSchemes() {
    const builtinHost = el("schemeList");
    if (builtinHost) {
      builtinHost.innerHTML = APPEARANCE_SCHEMES.map((scheme) => (
        `<button type="button" class="scheme-chip" data-scheme-id="${scheme.id}" title="${escapeHtml(scheme.description)}">`
        + `<span class="scheme-dot" aria-hidden="true" style="--scheme-accent:${scheme.accent}"></span>`
        + `<span class="scheme-text"><b>${escapeHtml(scheme.name)}</b><small>${escapeHtml(scheme.description)}</small></span>`
        + "</button>"
      )).join("");
    }
    const savedHost = el("savedSchemes");
    if (savedHost) {
      if (!savedSchemes.length) {
        savedHost.innerHTML = '<span class="appearance-hint">还没有保存的方案；点右侧“保存当前为方案”即可收藏当前组合。</span>';
      } else {
        savedHost.innerHTML = savedSchemes.map((scheme) => {
          const presetName = LYRICS_PREVIEW_PRESETS.find((item) => item.id === scheme.lyricsPreviewStyle.preset)?.name
            || "自定义歌词";
          return (
            `<span class="scheme-saved">`
            + `<button type="button" class="scheme-chip scheme-chip-saved" data-saved-scheme="${escapeHtml(scheme.id)}" title="应用方案：${escapeHtml(scheme.name)}">`
            + `<span class="scheme-dot" aria-hidden="true" style="--scheme-accent:${scheme.accent}"></span>`
            + `<span class="scheme-text"><b data-i18n-skip>${escapeHtml(scheme.name)}</b><small>${escapeHtml(scheme.accent)} · ${escapeHtml(tr(presetName))}</small></span>`
            + "</button>"
            + `<button type="button" class="scheme-delete" data-scheme-delete="${escapeHtml(scheme.id)}" title="删除方案" aria-label="删除方案 ${escapeHtml(scheme.name)}">×</button>`
            + "</span>"
          );
        }).join("");
      }
    }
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
      // 自定义深色作文字强调时由 --accent-text 自动提亮；这里说明原因，避免用户以为颜色被改错
      const autoText = contrastRatio(accent, PANEL_BACKGROUND) < MIN_TEXT_CONTRAST
        ? tr("；文字强调已自动提亮以保持可读")
        : "";
      hint.textContent = preset
        ? tr("当前：{name}（{hex}）{auto}", { name: tr(preset.name), hex: preset.accent, auto: autoText })
        : tr("自定义主题色（{hex}）{auto}", { hex: accent, auto: autoText });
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
    const width = el("lpWidth");
    const widthVal = el("lpWidthVal");
    if (width) width.value = String(lyricsStyle.width);
    if (widthVal) widthVal.textContent = `${lyricsStyle.width}px`;
    const opacity = el("lpOpacity");
    const opacityVal = el("lpOpacityVal");
    if (opacity) {
      // 浅色纸面叠在深色界面时，过低不透明度会看不清文字，下限随背景动态抬到 94%
      const minPercent = resolved.isLight ? Math.round(LIGHT_BACKGROUND_MIN_OPACITY * 100) : 20;
      opacity.min = String(minPercent);
      opacity.title = resolved.isLight
        ? tr("浅色背景为保证文字可读，不透明度最低 {min}%", { min: minPercent })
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
    const showTitle = el("lpShowTitle");
    if (showTitle) showTitle.checked = Boolean(lyricsStyle.showTitle);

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

    const readability = el("lpReadabilityHint");
    if (readability) {
      const low = [];
      if (resolved.currentContrast < MIN_PREVIEW_CONTRAST) low.push("当前句");
      if (lyricsStyle.showNext && resolved.nextContrast < MIN_PREVIEW_CONTRAST) low.push("下一句");
      readability.textContent = low.length
        ? `${low.join(" / ")}颜色与背景对比度偏低，可能不易阅读`
        : "";
      readability.classList.toggle("hidden", !low.length);
      readability.classList.toggle("is-error", Boolean(low.length));
    }

    // 实时预览：设置面板里的示例与桌面浮窗共用同一套 CSS 变量
    applyLyricsPreviewStyle(lyricsStyle, { accent, persist: false, document: doc });
  }

  function syncUiUI() {
    const densityHost = el("uiDensityGroup");
    if (densityHost) {
      densityHost.querySelectorAll("[data-density]").forEach((button) => {
        const active = button.dataset.density === uiPrefs.density;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", String(active));
      });
    }
    const reduce = el("uiReduceMotion");
    if (reduce) reduce.checked = Boolean(uiPrefs.reduceMotion);
    const follow = el("trackFollow");
    if (follow) follow.checked = Boolean(trackFollow);
  }

  // 浮窗位置/锁定/歌词轨属于 app.js 的运行时状态，以 lyricsPreview 的 data-* 为准
  function syncPreviewLayoutUI() {
    const box = el("lyricsPreview");
    const lock = el("lpLock");
    if (lock) lock.checked = box?.dataset.locked === "true";
    const lane = el("lpLaneKind");
    if (lane) {
      const current = box?.dataset.laneKind || "active";
      lane.value = [...lane.options].some((option) => option.value === current) ? current : "active";
    }
  }

  // -------------------------------------------------------------------------
  // 状态变更
  // -------------------------------------------------------------------------

  // 统一提交入口：按需更新主题色/歌词样式/界面偏好/轨道配色，再统一刷新 UI 与回调
  function commitAppearance({
    accent: nextAccent,
    lyricsStyle: nextLyrics,
    uiPrefs: nextUi,
    trackFollow: nextTrack,
    keepHexInput,
  } = {}) {
    let themeChanged = false;
    if (nextAccent !== undefined) {
      const theme = applyTheme(nextAccent, { persist: true, document: doc });
      themeChanged = theme.accent !== accent;
      accent = theme.accent;
    }
    if (nextLyrics !== undefined) {
      lyricsStyle = normalizeLyricsPreviewStyle(nextLyrics);
      saveLyricsPreviewStyle(lyricsStyle);
    }
    if (nextUi !== undefined) {
      uiPrefs = applyUiPrefs(nextUi, { document: doc });
      if (typeof options.onUiPrefsChange === "function") options.onUiPrefsChange(uiPrefs);
    }
    if (nextTrack !== undefined && nextTrack !== null) {
      trackFollow = nextTrack === true;
      // 始终回调：即便原本未开启，也要把 enabled:false 写回存储（“全部恢复默认”/导入需要确定性状态）；
      // app.js 侧只在确实由开→关时提示“已停止跟随”，避免误报。
      if (typeof options.onTrackThemeToggle === "function") options.onTrackThemeToggle(trackFollow);
    }
    renderThemeSwatches();
    renderLyricPresets();
    applyLyricsPreviewStyle(lyricsStyle, { accent, persist: false, document: doc });
    const hexInput = el("themeHexInput");
    syncThemeUI(keepHexInput && hexInput ? hexInput.value : undefined);
    syncLyricsUI();
    syncUiUI();
    if (typeof options.onPreviewLayout === "function") options.onPreviewLayout();
    if (themeChanged && typeof options.onThemeChange === "function") options.onThemeChange(accent);
  }

  function setAccent(next, opts = {}) {
    commitAppearance({ accent: next, keepHexInput: opts.keepHexInput });
  }

  function updateLyrics(patch) {
    commitAppearance({ lyricsStyle: { ...lyricsStyle, ...patch, preset: "custom" } });
  }

  function setLyricsPreset(presetId) {
    commitAppearance({ lyricsStyle: lyricsPreviewPresetStyle(presetId) });
  }

  function resetLyricsStyle() {
    commitAppearance({ lyricsStyle: normalizeLyricsPreviewStyle(DEFAULT_LYRICS_PREVIEW_STYLE) });
  }

  function applyBuiltinScheme(id) {
    const scheme = appearanceSchemeFromBuiltin(id);
    if (!scheme) return;
    commitAppearance({
      accent: scheme.accent,
      lyricsStyle: scheme.lyricsPreviewStyle,
    });
    setSchemeHint(`已应用内置方案“${scheme.name}”`);
    syncPreviewLayoutUI();
  }

  function applySavedScheme(id) {
    const scheme = savedSchemes.find((item) => item.id === id);
    if (!scheme) return;
    commitAppearance({
      accent: scheme.accent,
      lyricsStyle: scheme.lyricsPreviewStyle,
      uiPrefs: scheme.uiPrefs,
      trackFollow: scheme.trackFollow,
    });
    setSchemeHint(`已应用方案“${scheme.name}”`);
    syncPreviewLayoutUI();
  }

  function saveCurrentScheme() {
    if (savedSchemes.length >= MAX_SAVED_SCHEMES) {
      setSchemeHint(`最多保存 ${MAX_SAVED_SCHEMES} 个方案，请先删除旧方案`, true);
      return;
    }
    const input = el("schemeNameInput");
    const name = (input?.value || "").trim() || `我的方案 ${savedSchemes.length + 1}`;
    const scheme = normalizeAppearanceScheme({
      id: `my-${Date.now().toString(36)}`,
      name,
      accent,
      lyricsPreviewStyle: lyricsStyle,
      uiPrefs,
      trackFollow,
    });
    if (!scheme) {
      setSchemeHint("方案名称无效", true);
      return;
    }
    savedSchemes = saveAppearanceSchemes([...savedSchemes, scheme]);
    if (input) input.value = "";
    renderSchemes();
    setSchemeHint(`已保存方案“${scheme.name}”`);
  }

  function deleteSavedScheme(id) {
    const target = savedSchemes.find((item) => item.id === id);
    if (!target) return;
    const index = savedSchemes.indexOf(target);
    savedSchemes = saveAppearanceSchemes(savedSchemes.filter((item) => item.id !== id));
    renderSchemes();
    setSchemeHint(`已删除方案“${target.name}”`);
    // 删除会重建列表：把焦点交给相邻方案的删除按钮（没有则回名称输入框），避免丢到 body
    requestAnimationFrame(() => {
      const host = el("savedSchemes");
      const buttons = host ? [...host.querySelectorAll("[data-scheme-delete]")] : [];
      const next = buttons[Math.min(index, buttons.length - 1)] || el("schemeNameInput") || el("btnSchemeSave");
      if (next && typeof next.focus === "function") {
        try {
          next.focus({ preventScroll: true });
        } catch (error) {
          next.focus();
        }
      }
    });
  }

  function exportAppearance() {
    try {
      const payload = buildAppearanceExport({
        accent,
        lyricsPreviewStyle: lyricsStyle,
        uiPrefs,
        trackFollow,
      });
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = doc.createElement("a");
      link.href = url;
      link.download = "musicx-appearance.json";
      link.style.display = "none";
      doc.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      setSchemeHint("已导出 musicx-appearance.json");
    } catch (error) {
      setSchemeHint(`导出失败：${error.message}`, true);
    }
  }

  async function importAppearanceFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const data = parseAppearanceExport(text);
      commitAppearance({
        accent: data.accent,
        lyricsStyle: data.lyricsPreviewStyle,
        uiPrefs: data.uiPrefs,
        trackFollow: data.trackFollow,
      });
      syncPreviewLayoutUI();
      setSchemeHint("已导入外观设置");
    } catch (error) {
      setSchemeHint(`导入失败：${error.message}`, true);
    }
  }

  function resetAll() {
    commitAppearance({
      accent: DEFAULT_ACCENT,
      lyricsStyle: normalizeLyricsPreviewStyle(DEFAULT_LYRICS_PREVIEW_STYLE),
      uiPrefs: normalizeUiPrefs({ density: "comfortable", reduceMotion: false }),
      trackFollow: false,
    });
    setSchemeHint("已恢复默认外观（“我的方案”保留）");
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
        const nextAccent = button.dataset.accent;
        setAccent(nextAccent);
        // 色块每次都会重绘；点击/Enter 选完后把焦点放回新选中的块，方向键才能继续用
        requestAnimationFrame(() => {
          const current = swatches.querySelector(`[data-accent="${nextAccent}"]`);
          if (current && typeof current.focus === "function") {
            try {
              current.focus({ preventScroll: true });
            } catch (error) {
              current.focus();
            }
          }
        });
      });
      // 主题色是单选组：方向键切换并即时应用
      swatches.addEventListener("keydown", (event) => {
        const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
        if (!keys.includes(event.key)) return;
        const buttons = [...swatches.querySelectorAll("[data-accent]")];
        const index = buttons.indexOf(doc.activeElement);
        if (index < 0 || !buttons.length) return;
        event.preventDefault();
        const delta = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
        const next = buttons[(index + delta + buttons.length) % buttons.length];
        const nextAccent = next.dataset.accent;
        setAccent(nextAccent);
        // setAccent 会重绘色块，重绘后把焦点放回新选中的块，方向键可连续切换
        requestAnimationFrame(() => {
          const current = swatches.querySelector(`[data-accent="${nextAccent}"]`);
          if (current) current.focus();
        });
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
      const refocusPreset = (presetId) => {
        requestAnimationFrame(() => {
          const current = presetHost.querySelector(`[data-lp-preset="${presetId}"]`);
          if (current && typeof current.focus === "function") {
            try {
              current.focus({ preventScroll: true });
            } catch (error) {
              current.focus();
            }
          }
        });
      };
      presetHost.addEventListener("click", (event) => {
        const button = event.target.closest("[data-lp-preset]");
        if (!button) return;
        const presetId = button.dataset.lpPreset;
        setLyricsPreset(presetId);
        refocusPreset(presetId);
      });
      // 歌词预设同样是单选组：方向键切换并即时应用
      presetHost.addEventListener("keydown", (event) => {
        const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
        if (!keys.includes(event.key)) return;
        const buttons = [...presetHost.querySelectorAll("[data-lp-preset]")];
        const index = buttons.indexOf(doc.activeElement);
        if (index < 0 || !buttons.length) return;
        event.preventDefault();
        const delta = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
        const next = buttons[(index + delta + buttons.length) % buttons.length];
        const presetId = next.dataset.lpPreset;
        setLyricsPreset(presetId);
        refocusPreset(presetId);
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
    const width = el("lpWidth");
    if (width) {
      width.addEventListener("input", () => {
        updateLyrics({ width: Number(width.value) });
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
    const showTitle = el("lpShowTitle");
    if (showTitle) {
      showTitle.addEventListener("change", () => updateLyrics({ showTitle: showTitle.checked }));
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

    // 浮窗位置 / 锁定 / 预览歌词轨：具体状态与持久化由 app.js 负责
    const positionGroup = el("lpPositionGroup");
    if (positionGroup) {
      positionGroup.addEventListener("click", (event) => {
        const button = event.target.closest("[data-lp-position]");
        if (!button) return;
        if (typeof options.onPreviewPosition === "function") {
          options.onPreviewPosition(button.dataset.lpPosition);
        }
      });
    }
    const lock = el("lpLock");
    if (lock) {
      lock.addEventListener("change", () => {
        if (typeof options.onPreviewLock === "function") options.onPreviewLock(lock.checked);
        syncPreviewLayoutUI();
      });
    }
    const lane = el("lpLaneKind");
    if (lane) {
      lane.addEventListener("change", () => {
        if (typeof options.onPreviewLane === "function") options.onPreviewLane(lane.value);
        syncPreviewLayoutUI();
      });
    }

    const schemeList = el("schemeList");
    if (schemeList) {
      schemeList.addEventListener("click", (event) => {
        const button = event.target.closest("[data-scheme-id]");
        if (!button) return;
        applyBuiltinScheme(button.dataset.schemeId);
      });
    }
    const savedHost = el("savedSchemes");
    if (savedHost) {
      savedHost.addEventListener("click", (event) => {
        const remove = event.target.closest("[data-scheme-delete]");
        if (remove) {
          deleteSavedScheme(remove.dataset.schemeDelete);
          return;
        }
        const apply = event.target.closest("[data-saved-scheme]");
        if (apply) applySavedScheme(apply.dataset.savedScheme);
      });
    }
    const saveScheme = el("btnSchemeSave");
    if (saveScheme) saveScheme.addEventListener("click", saveCurrentScheme);
    const schemeName = el("schemeNameInput");
    if (schemeName) {
      schemeName.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          saveCurrentScheme();
        }
      });
    }
    const exportBtn = el("btnAppearanceExport");
    if (exportBtn) exportBtn.addEventListener("click", exportAppearance);
    const importBtn = el("btnAppearanceImport");
    const importFile = el("appearanceImportFile");
    if (importFile) {
      importFile.addEventListener("change", async () => {
        const file = importFile.files && importFile.files[0];
        importFile.value = "";
        await importAppearanceFile(file);
      });
    }
    if (importBtn && importFile) {
      importBtn.addEventListener("click", () => importFile.click());
    }

    const densityGroup = el("uiDensityGroup");
    if (densityGroup) {
      densityGroup.addEventListener("click", (event) => {
        const button = event.target.closest("[data-density]");
        if (!button) return;
        commitAppearance({ uiPrefs: { ...uiPrefs, density: button.dataset.density } });
      });
    }
    const reduceMotion = el("uiReduceMotion");
    if (reduceMotion) {
      reduceMotion.addEventListener("change", () => {
        commitAppearance({ uiPrefs: { ...uiPrefs, reduceMotion: reduceMotion.checked } });
      });
    }
    const follow = el("trackFollow");
    if (follow) {
      follow.addEventListener("change", () => {
        commitAppearance({ trackFollow: follow.checked });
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

    // Esc 关闭 + Tab 焦点陷阱：aria-modal 弹窗不应让焦点跑到背景控件
    doc.addEventListener("keydown", (event) => {
      if (!open) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closePanel();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = el("appearanceDialog");
      if (!panel) return;
      const focusables = [...panel.querySelectorAll(
        'button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )].filter((node) => node.offsetParent !== null || node === doc.activeElement);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const inside = panel.contains(doc.activeElement);
      if (event.shiftKey && (doc.activeElement === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (doc.activeElement === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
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
    // 每次打开重读“我的方案”，其它标签页/手改存储后也能看到最新列表
    savedSchemes = loadAppearanceSchemes();
    renderThemeSwatches();
    renderLyricPresets();
    renderSchemes();
    syncThemeUI();
    syncLyricsUI();
    syncUiUI();
    syncPreviewLayoutUI();
    setSchemeHint("");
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
      uiPrefs: { ...uiPrefs },
      trackFollow,
      savedSchemes: savedSchemes.map((item) => ({ ...item })),
    }),
  };
}
