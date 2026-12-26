// Musicx 工作区 · 原位内联编辑：轨道名、时间码、数值输入

// 在元素原位编辑：直接让元素 contenteditable，文字位置和布局完全不变
export function startInlineRename(element, initial, onCommit) {
  if (!element || element.getAttribute("contenteditable") === "true") return;
  element.setAttribute("contenteditable", "true");
  element.setAttribute("spellcheck", "false");
  element.classList.add("inline-editing");
  element.focus({ preventScroll: true });
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  if (selection) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
  let finished = false;
  const cleanup = () => {
    element.removeAttribute("contenteditable");
    element.removeAttribute("spellcheck");
    element.classList.remove("inline-editing");
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("blur", onBlur);
    element.removeEventListener("paste", onPaste);
  };
  const finish = (save) => {
    if (finished) return;
    finished = true;
    const value = element.textContent.trim();
    cleanup();
    element.textContent = save && value ? value : initial;
    if (save && value && value !== initial) onCommit(value);
  };
  const onKeyDown = (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  };
  const onBlur = () => finish(true);
  const onPaste = (event) => {
    event.preventDefault();
    const raw = (event.clipboardData || window.clipboardData).getData("text") || "";
    const text = raw.replace(/\s+/g, " ");
    try {
      document.execCommand("insertText", false, text);
    } catch (error) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const node = sel.getRangeAt(0);
        node.deleteContents();
        node.insertNode(document.createTextNode(text));
      }
    }
  };
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("blur", onBlur);
  element.addEventListener("paste", onPaste);
}

// 只更新数值部分，百分号保持在输入框外
export function setVolumeText(element, percent) {
  if (!element) return;
  const num = element.querySelector(".vol-num");
  if (num) {
    if (!num.querySelector("input")) num.textContent = String(percent);
    return;
  }
  element.textContent = `${percent}%`;
}

// 单击数值进入输入：回车/失焦提交，Esc 取消
export function startInlineNumber(element, initial, onCommit) {
  startInlineRename(element, initial, (raw) => {
    const num = Number(String(raw).replace(/[^\d.-]/g, ""));
    if (!Number.isFinite(num)) {
      element.textContent = initial;
      return;
    }
    onCommit(num);
  });
}
