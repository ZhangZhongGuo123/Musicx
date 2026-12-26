// Musicx 工作区 · 逐字歌词编辑器
import { buildWordsFromText, deleteLyricWord, lyricLineDuration, mergeLyricWords, normalizeLyricWords, shiftLyricWords, splitLyricWord, stampLyricWordAt, syncLineWords, updateLyricWord } from "../lyrics-model.js";
import { $, escapeHtml, setStatus } from "./core.js";
import { lyricLineOffset, persistLyrics, renderLyricsLines } from "./lyrics.js";
import { state } from "./runtime.js";
import { draw } from "./timeline-view.js";

// ---------------------------------------------------------------------------
// 逐字编辑器：句子内每个字/词的文本、开始时间与时长都可单独修改
// ---------------------------------------------------------------------------

export let wordEditor = null;

export function wordEditorLane() {
  return wordEditor ? (state.lyrics.lanes || [])[wordEditor.laneIndex] : null;
}

export function wordEditorLine() {
  const lane = wordEditorLane();
  return lane && lane.lines[wordEditor.lineIndex];
}

export function openWordEditor(laneIndex, lineIndex) {
  const lane = (state.lyrics.lanes || [])[laneIndex];
  const line = lane && lane.lines[lineIndex];
  if (!line) return;
  const lineStart = Number(line.time) || 0;
  const lineDuration = lyricLineDuration(lane, lane.lines, lineIndex);
  const words = Array.isArray(line.words) && line.words.length
    ? normalizeLyricWords(line.words)
    : buildWordsFromText(line.text, lineStart, lineDuration, "char");
  wordEditor = {
    laneIndex,
    lineIndex,
    words,
    lineStart,
    lineDuration,
    sourceText: String(line.text || ""),
  };
  $("wordEditorTitle").textContent = `逐字编辑 · ${lane.name || "歌词轨"} · 第 ${lineIndex + 1} 句`;
  $("wordEditorDialog").classList.remove("hidden");
  renderWordEditor();
}

export function closeWordEditor() {
  $("wordEditorDialog").classList.add("hidden");
  wordEditor = null;
}

export function mutateWordEditor(nextWords) {
  if (!wordEditor) return;
  wordEditor.words = nextWords;
  renderWordEditor();
}

export function rebuildWordEditorWords(mode) {
  if (!wordEditor) return;
  const line = wordEditorLine();
  const text = line ? String(line.text || "") : wordEditor.sourceText;
  if (!text.trim()) {
    setStatus("这句歌词还没有文本，请先填写歌词", "warn");
    return;
  }
  wordEditor.sourceText = text;
  mutateWordEditor(buildWordsFromText(text, wordEditor.lineStart, wordEditor.lineDuration, mode));
}

export function renderWordEditor() {
  if (!wordEditor) return;
  const { words } = wordEditor;
  const lane = wordEditorLane();
  const playheadRaw = state.playhead - lyricLineOffset(lane);
  $("wordEditorSummary").textContent = `${words.length} 个字 · 播放头 ${playheadRaw.toFixed(2)}s`;
  const list = $("wordEditorList");
  if (!words.length) {
    list.innerHTML = '<div class="empty">这句还没有逐字数据，先填写歌词文本再点「按单字重建」。</div>';
    return;
  }
  list.innerHTML = words.map((word, index) => `
    <div class="word-editor-row" data-word-index="${index}">
      <span>${index + 1}</span>
      <input type="text" maxlength="40" value="${escapeHtml(String(word.text || ""))}" data-word-text="${index}" title="字/词文本">
      <input type="number" min="0" step="0.01" value="${(Number(word.time) || 0).toFixed(2)}" data-word-time="${index}" title="开始时间（秒）">
      <input type="number" min="0.01" step="0.01" value="${Math.max(0.01, Number(word.duration) || 0).toFixed(2)}" data-word-duration="${index}" title="持续时长（秒）">
      <span class="word-editor-ops">
        <button class="mini" data-word-stamp="${index}" title="把开始时间设为播放头">⏱</button>
        <button class="mini" data-word-split="${index}" title="按播放头位置拆成两段">拆</button>
        <button class="mini" data-word-merge="${index}" title="与下一字合并" ${index + 1 >= words.length ? "disabled" : ""}>合</button>
        <button class="mini" data-word-delete="${index}" title="删除这个字">×</button>
      </span>
    </div>
  `).join("");

  list.querySelectorAll("[data-word-text]").forEach((input) => {
    input.addEventListener("input", () => {
      if (!wordEditor) return;
      const index = Number(input.dataset.wordText);
      if (!wordEditor.words[index]) return;
      wordEditor.words[index].text = input.value;
    });
  });
  list.querySelectorAll("[data-word-time]").forEach((input) => {
    input.addEventListener("change", () => {
      if (!wordEditor) return;
      mutateWordEditor(updateLyricWord(wordEditor.words, Number(input.dataset.wordTime), { time: Number(input.value) }));
    });
  });
  list.querySelectorAll("[data-word-duration]").forEach((input) => {
    input.addEventListener("change", () => {
      if (!wordEditor) return;
      mutateWordEditor(updateLyricWord(wordEditor.words, Number(input.dataset.wordDuration), { duration: Number(input.value) }));
    });
  });
  list.querySelectorAll("[data-word-stamp]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!wordEditor) return;
      mutateWordEditor(stampLyricWordAt(wordEditor.words, Number(button.dataset.wordStamp), state.playhead - lyricLineOffset(wordEditorLane())));
    });
  });
  list.querySelectorAll("[data-word-split]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!wordEditor) return;
      const index = Number(button.dataset.wordSplit);
      const word = wordEditor.words[index];
      if (!word) return;
      const ratio = ((state.playhead - lyricLineOffset(wordEditorLane())) - Number(word.time))
        / Math.max(0.01, Number(word.duration) || 0);
      mutateWordEditor(splitLyricWord(wordEditor.words, index, ratio));
    });
  });
  list.querySelectorAll("[data-word-merge]").forEach((button) => {
    button.addEventListener("click", () => {
      if (wordEditor) mutateWordEditor(mergeLyricWords(wordEditor.words, Number(button.dataset.wordMerge)));
    });
  });
  list.querySelectorAll("[data-word-delete]").forEach((button) => {
    button.addEventListener("click", () => {
      if (wordEditor) mutateWordEditor(deleteLyricWord(wordEditor.words, Number(button.dataset.wordDelete)));
    });
  });
}

export async function applyWordEditor() {
  if (!wordEditor) return;
  const line = wordEditorLine();
  const index = wordEditor.lineIndex;
  if (line) syncLineWords(line, wordEditor.words);
  const textInput = document.querySelector(`[data-lyric-text="${index}"]`);
  if (textInput && line) textInput.value = line.text;
  closeWordEditor();
  await persistLyrics();
  renderLyricsLines();
  draw();
  setStatus(`已保存逐字数据：${line && Array.isArray(line.words) ? line.words.length : 0} 个字`, "ok");
}

export function initWordEditorBindings() {
  $("btnWordEditorClose").addEventListener("click", closeWordEditor);
  $("btnWordEditorCancel").addEventListener("click", closeWordEditor);
  $("btnWordEditorApply").addEventListener("click", applyWordEditor);
  $("btnWordsByChar").addEventListener("click", () => rebuildWordEditorWords("char"));
  $("btnWordsByWord").addEventListener("click", () => rebuildWordEditorWords("word"));
  $("btnWordsShiftBack").addEventListener("click", () => wordEditor && mutateWordEditor(shiftLyricWords(wordEditor.words, -0.05)));
  $("btnWordsShiftForward").addEventListener("click", () => wordEditor && mutateWordEditor(shiftLyricWords(wordEditor.words, 0.05)));
}
