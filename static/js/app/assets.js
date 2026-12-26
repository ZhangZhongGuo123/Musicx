// Musicx 工作区 · 素材库渲染、搜索与列表交互
import { renderAssetPanel } from "../asset-panel.js";
import { $, escapeHtml } from "./core.js";
import { showContextMenu } from "./dialogs.js";
import { addAssetToCurrentTrack, deleteAsset } from "./project.js";
import { formatDuration, state } from "./runtime.js";

// ---------------------------------------------------------------------------
// 侧栏渲染
// ---------------------------------------------------------------------------

export function renderAssets() {
  renderAssetPanel({
    state,
    list: $("assetList"),
    summaryEl: $("assetSummary"),
    countEl: $("assetCount"),
    clearButton: $("btnAssetSearchClear"),
    escapeHtml,
    formatDuration,
  });
}

export function clearAssetSearch() {
  state.assetFilter = "";
  const input = $("assetSearch");
  if (input) {
    input.value = "";
    input.focus();
  }
  renderAssets();
  $("assetList").scrollTop = 0;
}

export function initAssetBindings() {
  $("assetList").addEventListener("contextmenu", (event) => {
    const item = event.target.closest("[data-id]");
    if (!item) return;
    event.preventDefault();
    const assetId = item.dataset.id;
    const remixLocked = item.dataset.remixLocked === "true";
    const entries = [
      { label: "添加到当前轨道", action: () => addAssetToCurrentTrack(assetId) },
    ];
    if (!remixLocked) {
      entries.push(
        { separator: true },
        { label: "删除素材", danger: true, action: () => deleteAsset(assetId) },
      );
    }
    showContextMenu(event.clientX, event.clientY, entries);
  });
  $("assetList").addEventListener("dblclick", (event) => {
    if (event.target.closest("button")) return;
    const row = event.target.closest("[data-id]");
    if (!row) return;
    addAssetToCurrentTrack(row.dataset.id);
  });
  $("assetList").addEventListener("click", (event) => {
    const expand = event.target.closest("[data-expand]");
    if (expand) {
      event.stopPropagation();
      const assetId = expand.dataset.expand;
      if (!(state.collapsedAssets instanceof Set)) state.collapsedAssets = new Set();
      if (state.collapsedAssets.has(assetId)) state.collapsedAssets.delete(assetId);
      else state.collapsedAssets.add(assetId);
      renderAssets();
      return;
    }
    const insert = event.target.closest("[data-insert]");
    if (insert) {
      event.stopPropagation();
      addAssetToCurrentTrack(insert.dataset.insert);
      return;
    }
    const button = event.target.closest("[data-delete]");
    if (button) {
      event.stopPropagation();
      deleteAsset(button.dataset.delete);
      return;
    }
    if (event.target.closest("[data-clear-search]")) {
      event.stopPropagation();
      clearAssetSearch();
      return;
    }
    const row = event.target.closest("[data-id]");
    if (!row) return;
    state.selectedAssetId = row.dataset.id;
    $("assetList").querySelectorAll(".selected").forEach((item) => item.classList.remove("selected"));
    row.classList.add("selected");
  });
  $("assetSearch").addEventListener("input", (event) => {
    state.assetFilter = event.target.value;
    renderAssets();
    $("assetList").scrollTop = 0;
  });
  $("assetSearch").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      clearAssetSearch();
    }
  });
  $("btnAssetSearchClear").addEventListener("click", clearAssetSearch);
}
