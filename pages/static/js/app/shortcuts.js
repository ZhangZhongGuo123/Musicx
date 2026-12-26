// Musicx 工作区 · 全局键盘快捷键与窗口事件
import { sortLaneLines } from "../lyrics-model.js";
import { $ } from "./core.js";
import { addMarker, copySelection, cutSelection, duplicateSelection, pasteClipboard, redoEdit, splitSelected, undoEdit } from "./edit-actions.js";
import { refreshLyricSelection, renderLyricsLines, scheduleLyricSave, selectedLyricItems } from "./lyrics.js";
import { setLyricsPreviewVisible } from "./lyrics-preview.js";
import { closeWordEditor } from "./lyrics-word-editor.js";
import { clamp, state, timeline } from "./runtime.js";
import { deleteWithShortcut, selectAllItems } from "./selection.js";
import { draw, setTool } from "./timeline-view.js";
import { appearanceController, openGotoDialog } from "./topbar.js";
import { renderTrackHeaders } from "./tracks.js";
import { seek, togglePlay } from "./transport.js";

export function initShortcuts() {
  // ---------------------------------------------------------------------------
  // 键盘快捷键
  // ---------------------------------------------------------------------------

  // Esc 统一关闭普通弹窗：外观与输入弹窗各自处理（它们会 preventDefault），
  // 这里负责导出/项目/歌词/轨道/链接/登录等既有弹窗；带输入框的弹窗若自身已处理则跳过。
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const modals = [...document.querySelectorAll(".modal:not(.hidden)")].filter(
      (modal) => modal.id !== "appearanceDialog" && modal.id !== "promptDialog",
    );
    const top = modals[modals.length - 1];
    if (!top) return;
    event.preventDefault();
    if (top.id === "wordEditorDialog") closeWordEditor();
    else top.classList.add("hidden");
  });
  window.addEventListener("keydown", (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    // 弹窗或启动页打开时不要让空格、Delete 等快捷键穿透到时间线
    if (document.getElementById("bootScreen")) return;
    if (document.querySelector(".modal:not(.hidden)")) return;
    if (state.selectedLyric && !event.ctrlKey && !event.metaKey) {
      const items = selectedLyricItems();
      if (items.length) {
        const step = event.shiftKey ? 0.5 : 0.05;
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          const delta = event.key === "ArrowRight" ? step : -step;
          for (const item of items) {
            item.line.time = Math.max(
              0,
              Math.round(((Number(item.line.time) || 0) + delta) * 1000) / 1000,
            );
          }
          const lanes = new Set(items.map((item) => item.lane));
          for (const laneIndex of lanes) sortLaneLines(state.lyrics.lanes[laneIndex]);
          refreshLyricSelection(items, items[0].line);
          if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
          draw();
          scheduleLyricSave();
          return;
        }
        if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
          event.preventDefault();
          const direction = event.key === "ArrowDown" ? 1 : -1;
          const lanes = state.lyrics.lanes;
          const valid = items.every((item) => {
            const target = item.lane + direction;
            return target >= 0 && target < lanes.length;
          });
          if (!valid) return;
          const moving = items.map((item) => ({ line: item.line, from: item.lane, to: item.lane + direction }));
          for (const entry of moving) {
            const source = lanes[entry.from];
            const index = source.lines.indexOf(entry.line);
            if (index >= 0) source.lines.splice(index, 1);
          }
          for (const entry of moving) lanes[entry.to].lines.push(entry.line);
          for (const laneIndex of new Set(moving.map((entry) => entry.to))) {
            sortLaneLines(lanes[laneIndex]);
          }
          refreshLyricSelection(items, items[0].line);
          state.activeLyricLane = clamp(
            state.selectedLyric ? state.selectedLyric.lane : 0,
            0,
            lanes.length - 1,
          );
          if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
          renderTrackHeaders();
          draw();
          scheduleLyricSave();
          return;
        }
        if (event.key === "Delete" || event.key === "Backspace") {
          event.preventDefault();
          deleteWithShortcut(event.shiftKey);
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const laneIndex = state.selectedLyric ? state.selectedLyric.lane : items[0].lane;
          seek(Math.max(0, timeline.lyricsTime(state.lyrics.lanes[laneIndex], items[0].line)));
          return;
        }
      }
    }
    if (event.ctrlKey || event.metaKey) {
      const combo = event.key.toLowerCase();
      // Ctrl+, 打开外观设置；Ctrl+Shift+L 切换桌面歌词浮窗
      if (combo === ",") {
        event.preventDefault();
        appearanceController.open();
        return;
      }
      if (event.shiftKey && combo === "l") {
        event.preventDefault();
        const previewBox = $("lyricsPreview");
        if (previewBox) setLyricsPreviewVisible(previewBox.classList.contains("hidden"));
        return;
      }
      if (combo === "z") {
        event.preventDefault();
        if (event.shiftKey) redoEdit();
        else undoEdit();
        return;
      }
      if (combo === "y") {
        event.preventDefault();
        redoEdit();
        return;
      }
      if (combo === "c") {
        event.preventDefault();
        copySelection();
        return;
      }
      if (combo === "x") {
        event.preventDefault();
        cutSelection();
        return;
      }
      if (combo === "v") {
        event.preventDefault();
        pasteClipboard();
        return;
      }
      if (combo === "d") {
        event.preventDefault();
        duplicateSelection();
        return;
      }
      if (combo === "g") {
        event.preventDefault();
        openGotoDialog();
        return;
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selectAllItems();
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "v") {
        setTool("select");
        return;
      }
      if (key === "r") {
        setTool("razor");
        return;
      }
      if (key === "g") {
        setTool("glue");
        return;
      }
      if (key === "e") {
        setTool("eraser");
        return;
      }
      if (key === "y") {
        setTool("audition");
        return;
      }
      if (key === "z") {
        setTool("zoom");
        return;
      }
      if (key === "m") {
        event.preventDefault();
        addMarker();
        return;
      }
    }
    if (event.code === "Space") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      deleteWithShortcut(event.shiftKey);
    } else if (event.key.toLowerCase() === "s") {
      splitSelected();
    } else if (event.key.toLowerCase() === "l") {
      $("btnLoop").click();
    } else if (event.key === "Home") {
      seek(0);
    }
  });
  window.addEventListener("resize", () => {
    timeline.layout();
    draw();
  });
}
