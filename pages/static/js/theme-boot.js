// 首屏主题引导：在任何样式绘制前把本机保存的主题色派生变量（含可读文字强调色
// --accent-text）写到 :root，避免先闪一下默认青蓝/深色文字再换成用户选的颜色。
// 逻辑保持极简；其余主题能力（歌词预览样式、界面偏好、方案等）由 theme.js 在模块加载后接管。
(function () {
  'use strict';

  var STORAGE_KEY = 'musicx.theme';
  var DEFAULT_ACCENT = '#22d3ee';

  function normalizeHex(value) {
    if (typeof value !== 'string') return null;
    var hex = value.trim().toLowerCase();
    if (hex.charAt(0) === '#') hex = hex.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      hex = hex.split('').map(function (char) { return char + char; }).join('');
    }
    return /^[0-9a-f]{6}$/.test(hex) ? '#' + hex : null;
  }

  function hexToRgb(hex) {
    var value = parseInt(hex.slice(1), 16);
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
  }

  function luminance(hex) {
    var rgb = hexToRgb(hex);
    function channel(value) {
      var s = value / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
  }

  // 与 theme.js 的 contrastInk 保持同一判定：深墨或白色，取对比度更高者
  function contrastInk(hex) {
    var lum = luminance(hex);
    var dark = (lum + 0.05) / (luminance('#07171a') + 0.05);
    var light = (luminance('#ffffff') + 0.05) / (lum + 0.05);
    return light > dark ? '#ffffff' : '#07171a';
  }

  function contrastRatio(a, b) {
    var la = luminance(a);
    var lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  // 与 theme.js 的 mixHex / readableAccentText 保持同一算法：深色自定义主题色
  // 作为文字强调时逐步向白色混合，直到与 --panel 的对比度 >= 4.5。
  // 这样首屏也不会先闪一下“深色文字”（预设色直接返回自身）。
  function readableAccentText(hex) {
    var PANEL_BACKGROUND = '#14181b';
    if (contrastRatio(hex, PANEL_BACKGROUND) >= 4.5) return hex;
    for (var step = 1; step <= 10; step += 1) {
      var weight = step * 0.08;
      var rgb = hexToRgb(hex);
      var mix = function (start, end) { return Math.round(start + (end - start) * weight); };
      var candidate = '#' + [mix(rgb.r, 255), mix(rgb.g, 255), mix(rgb.b, 255)]
        .map(function (value) { return ('0' + value.toString(16)).slice(-2); })
        .join('');
      if (contrastRatio(candidate, PANEL_BACKGROUND) >= 4.5) return candidate;
    }
    return '#ffffff';
  }

  var accent = DEFAULT_ACCENT;
  try {
    var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    accent = normalizeHex(saved && saved.accent) || DEFAULT_ACCENT;
  } catch (error) {
    accent = DEFAULT_ACCENT;
  }
  var rgb = hexToRgb(accent);
  var root = document.documentElement;
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-rgb', rgb.r + ', ' + rgb.g + ', ' + rgb.b);
  root.style.setProperty('--accent-ink', contrastInk(accent));
  root.style.setProperty('--accent-text', readableAccentText(accent));

  // 首屏同时应用界面偏好，避免刷新时先闪一下“舒适/有动效”再切到紧凑/减少动效
  try {
    var prefs = null;
    if (typeof localStorage !== 'undefined') {
      try { prefs = JSON.parse(localStorage.getItem('musicx.uiPrefs') || 'null'); } catch (error) { prefs = null; }
    }
    var density = prefs && prefs.density === 'compact' ? 'compact' : 'comfortable';
    var reduce = prefs && typeof prefs.reduceMotion === 'boolean'
      ? prefs.reduceMotion
      : (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (root && typeof root.setAttribute === 'function') {
      root.setAttribute('data-density', density);
      root.setAttribute('data-motion', reduce ? 'reduce' : 'auto');
    }
  } catch (error) {
    // 隐私模式或受限环境忽略
  }
})();
