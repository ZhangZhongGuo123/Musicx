// Musicx 工作区 · 通用工具：DOM 查询、文案翻译、转义、状态栏提示、任务等待

export const $ = (id) => document.getElementById(id);

// 语言模块：动态拼接的文案（带数字 / 文件名等）无法靠 DOM 自动翻译，统一走这里
export const tr = (text, vars) => (window.MusicxI18n ? window.MusicxI18n.t(text, vars) : text);
// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function setStatus(message, kind = "") {
  const bar = document.querySelector(".statusbar");
  bar.classList.remove("error", "warn", "ok");
  if (kind) bar.classList.add(kind);
  $("statusText").textContent = message;
}
