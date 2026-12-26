// Musicx 工作区 · 应用内弹窗、右键菜单与弹窗面板拖动
import { clearLyricMarquee } from "./canvas-interaction.js";
import { $, escapeHtml } from "./core.js";
import { clearLyricSelection } from "./lyrics.js";
import { closeProjectDialog } from "./project.js";
import { clamp, state } from "./runtime.js";
import { draw } from "./timeline-view.js";

// ---------------------------------------------------------------------------
// 应用内输入 / 确认弹窗（替代浏览器原生 prompt / confirm）
// ---------------------------------------------------------------------------

export let promptDialogState = null;

export function openPromptDialog(options = {}) {
  const hasInput = options.input !== false;
  return new Promise((resolve) => {
    promptDialogState = { resolve, hasInput };
    $("promptTitle").textContent = options.title || "输入";
    $("promptLabel").textContent = options.label || "名称";
    $("promptInputField").classList.toggle("hidden", !hasInput);
    $("promptInput").value = options.value == null ? "" : String(options.value);
    const message = String(options.message || "");
    $("promptMessage").textContent = message;
    $("promptMessage").classList.toggle("hidden", !message);
    const ok = $("btnPromptOk");
    ok.textContent = options.confirmText || "确定";
    ok.classList.toggle("danger", Boolean(options.danger));
    $("promptDialog").classList.remove("hidden");
    requestAnimationFrame(() => {
      if (hasInput) {
        const input = $("promptInput");
        input.focus();
        input.select();
      } else {
        ok.focus();
      }
    });
  });
}

export function resolvePromptDialog(value) {
  if (!promptDialogState) return;
  const { resolve } = promptDialogState;
  promptDialogState = null;
  $("promptDialog").classList.add("hidden");
  resolve(value);
}

export function askText(title, value = "", options = {}) {
  return openPromptDialog({ ...options, title, value, input: true })
    .then((result) => (result === null ? null : String(result).trim()));
}

export function askConfirm(title, message, options = {}) {
  return openPromptDialog({ ...options, title, message, input: false })
    .then((result) => result !== null);
}

export let contextTarget = null;
// ---------------------------------------------------------------------------
// 右键菜单 / 项目 / 素材
// ---------------------------------------------------------------------------

let contextMenuSuppressed = false;

// 右键拖动选完工具后吞掉紧随其后的那次右键菜单
export function suppressContextMenuBriefly(duration = 500) {
  contextMenuSuppressed = true;
  window.setTimeout(() => { contextMenuSuppressed = false; }, duration);
}

export function consumeContextMenuSuppression() {
  if (!contextMenuSuppressed) return false;
  contextMenuSuppressed = false;
  return true;
}

export function hideContextMenu() {
  const menu = $("contextMenu");
  if (menu) menu.classList.add("hidden");
}

export function showContextMenu(x, y, items) {
  const menu = $("contextMenu");
  if (!menu) return;
  menu.innerHTML = items.map((item, index) => (
    item.separator
      ? '<div class="sep"></div>'
      : `<button data-index="${index}" class="${item.danger ? "danger" : ""}">${
        item.dot ? `<span class="ctx-dot" style="background:${item.dot}"></span>` : ""
      }${escapeHtml(item.label)}</button>`
  )).join("");
  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
  menu.querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      const item = items[Number(button.dataset.index)];
      hideContextMenu();
      if (item && item.action) item.action();
    });
  });
}

export function initPromptDialog() {
  $("btnPromptOk").addEventListener("click", () => {
    resolvePromptDialog(
      promptDialogState && promptDialogState.hasInput ? $("promptInput").value : true,
    );
  });
  $("btnPromptCancel").addEventListener("click", () => resolvePromptDialog(null));
  $("btnPromptClose").addEventListener("click", () => resolvePromptDialog(null));
  $("promptDialog").addEventListener("click", (event) => {
    if (event.target.id === "promptDialog") resolvePromptDialog(null);
  });
  $("promptInput").addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      $("btnPromptOk").click();
    } else if (event.key === "Escape") {
      event.preventDefault();
      resolvePromptDialog(null);
    }
  });
  $("promptDialog").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      resolvePromptDialog(null);
    }
  });
}

export function initContextMenuBindings() {
  document.addEventListener("click", (event) => {
    if (!event.target.closest("#contextMenu")) hideContextMenu();
  });
  document.addEventListener("contextmenu", (event) => {
    // 局部处理器（轨道头、画布、素材等）已经 preventDefault 并弹出菜单，这里不要再把它关掉
    if (event.defaultPrevented) return;
    if (!event.target.closest("#contextMenu, canvas, .asset-item, #projectSelect, #btnProjectMenu")) {
      hideContextMenu();
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      hideContextMenu();
      closeProjectDialog();
      $("tracksDialog").classList.add("hidden");
      clearLyricMarquee();
      if (state.marquee) state.marquee = null;
      clearLyricSelection();
      draw();
    }
  });
  window.addEventListener("blur", hideContextMenu);
  window.addEventListener("resize", hideContextMenu);
}

export function initModalDrag() {
  // ---------------------------------------------------------------------------
  // 弹窗面板拖动：所有 .modal-panel 都按住标题栏拖动
  // ---------------------------------------------------------------------------
  (function initModalDrag() {
    document.querySelectorAll(".modal-panel").forEach((panel) => {
      const head = panel.querySelector(".modal-head");
      if (!head) return;
      let drag = null;
      head.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        if (event.target.closest("button, input, select, textarea, a")) return;
        const rect = panel.getBoundingClientRect();
        // 用固定定位接管居中，拖动时不会和 flex 居中互相打架
        panel.style.position = "fixed";
        panel.style.margin = "0";
        panel.style.left = `${rect.left}px`;
        panel.style.top = `${rect.top}px`;
        panel.style.maxHeight = `${Math.max(160, window.innerHeight - rect.top - 8)}px`;
        drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
        head.setPointerCapture(event.pointerId);
        panel.classList.add("dragging");
        event.preventDefault();
      });
      head.addEventListener("pointermove", (event) => {
        if (!drag) return;
        const rect = panel.getBoundingClientRect();
        const left = clamp(event.clientX - drag.dx, 4, Math.max(4, window.innerWidth - rect.width - 4));
        const top = clamp(event.clientY - drag.dy, 4, Math.max(4, window.innerHeight - 44));
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
      });
      const endDrag = (event) => {
        if (!drag) return;
        drag = null;
        panel.classList.remove("dragging");
        try {
          head.releasePointerCapture(event.pointerId);
        } catch (error) {
          // 指针可能已经释放
        }
      };
      head.addEventListener("pointerup", endDrag);
      head.addEventListener("pointercancel", endDrag);
    });
  })();
}
