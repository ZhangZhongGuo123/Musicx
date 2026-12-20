// 首屏主题引导：在任何样式绘制前把本机保存的主题色写到 :root，
// 避免先闪一下默认青蓝再换成用户选的颜色。逻辑保持极简，
// 其余主题能力（派生变量、歌词预览样式）由 theme.js 在模块加载后接管。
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
})();
