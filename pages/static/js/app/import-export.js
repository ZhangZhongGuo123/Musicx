// Musicx 工作区 · 文件导入（上传 / 拖放）与音频导出
import { api } from "../api.js";
import { $, escapeHtml, setStatus, tr } from "./core.js";
import { addClip } from "./edit-actions.js";
import { importLyricsFile, renderLyricsLines } from "./lyrics.js";
import { canvas, formatDuration, pointOf, projectEnd, snapTime, state, timeline, waitForTask } from "./runtime.js";
import { selectClip } from "./selection.js";
import { CURSOR_COPY, draw, toolCursor } from "./timeline-view.js";
import { currentLoopRange, refreshAfterEdit } from "./transport.js";

// 可直接导入的媒体：音频文件，以及由后端抽取音轨的视频容器
export const AUDIO_EXTENSIONS = /^(mp3|wav|flac|m4a|aac|ogg|oga|opus|aiff?|aifc|wma|ape|dsf|dff|mka|tak|wv|amr|ac3|dts|caf|weba|webm|mp4)$/i;

export const VIDEO_EXTENSIONS = /^(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ts|m2ts|mts|mpg|mpeg|vob|ogv|3gp|rmvb|rm)$/i;

export function mediaExtension(file) {
  return String(file.name || "").split(".").pop().toLowerCase();
}

export function isImportableMedia(file) {
  const extension = mediaExtension(file);
  if (AUDIO_EXTENSIONS.test(extension) || VIDEO_EXTENSIONS.test(extension)) return true;
  return file.type.startsWith("audio/") || file.type.startsWith("video/");
}

export function isVideoFile(file) {
  return VIDEO_EXTENSIONS.test(mediaExtension(file)) || file.type.startsWith("video/");
}

export async function uploadFiles(files) {
  const mediaFiles = [...files].filter(isImportableMedia);
  if (!mediaFiles.length) {
    setStatus("没有可用的音频或视频文件", "warn");
    return;
  }
  const videoCount = mediaFiles.filter(isVideoFile).length;

  const usedTracks = new Set();
  let overflow = Math.max(projectEnd(), state.playhead);
  let createdAny = false;
  let embeddedLyrics = null;

  for (const file of mediaFiles) {
    setStatus(tr("上传中：{name}", { name: file.name }));
    try {
      const asset = await api.uploadAsset(file, (done, total) => {
        setStatus(`上传中：${file.name}（${done}/${total} 块）`);
      });
      if (asset && asset.embedded_lyrics) embeddedLyrics = asset.embedded_lyrics;

      let track = state.tracks.find((item, index) =>
        index >= state.activeTrackIndex && item.clips.length === 0 && !usedTracks.has(item.id)
      );
      let start = state.playhead;
      if (!track) {
        track = state.tracks[state.activeTrackIndex] || state.tracks[0] || null;
        start = overflow;
        overflow = start + asset.duration;
      }
      if (track) {
        usedTracks.add(track.id);
        const clip = await api.createClip(track.id, asset.id, start);
        if (!createdAny) {
          selectClip(clip.id);
          createdAny = true;
        }
      }
    } catch (error) {
      const hint = error.status === 413
        ? tr("（上传上限与代理配置见 docs/RUNTIME.md）")
        : "";
      setStatus(tr("上传失败（{name}）：{msg}{hint}", { name: file.name, msg: error.message, hint }), "error");
      return;
    }
  }

  await refreshAfterEdit();
  if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
  const suffix = videoCount ? tr("（其中 {n} 个视频已提取音轨）", { n: videoCount }) : "";
  let lyricNote = "";
  if (embeddedLyrics && embeddedLyrics.saved) {
    lyricNote = tr("；已自动载入内嵌歌词 {lines} 句（{lanes} 条歌词轨）", {
      lines: embeddedLyrics.lines,
      lanes: embeddedLyrics.lanes ? embeddedLyrics.lanes.length : 0,
    });
  } else if (embeddedLyrics && !embeddedLyrics.saved) {
    lyricNote = tr("（检测到内嵌歌词，已有歌词未覆盖）");
  }
  setStatus(tr("已导入 {n} 个文件并放入轨道{extra}", { n: mediaFiles.length, extra: suffix + lyricNote }));
}

export const EXPORT_FORMATS = {
  wav: { label: "WAV", ext: "wav", lyrics: false, lossless: true },
  flac: { label: "FLAC", ext: "flac", lyrics: true, lossless: true },
  mp3: { label: "MP3", ext: "mp3", lyrics: true, lossless: false },
  m4a: { label: "M4A (AAC)", ext: "m4a", lyrics: true, lossless: false },
  ogg: { label: "OGG (Vorbis)", ext: "ogg", lyrics: true, lossless: false },
};

export function openExportDialog() {
  if (!projectEnd()) {
    setStatus("时间线为空，无法导出", "warn");
    return;
  }
  const project = state.project || {};
  $("exportFormat").value = "wav";
  const rateSelect = $("exportSampleRate");
  const projectRate = String(project.sample_rate || 48000);
  rateSelect.value = [...rateSelect.options].some((item) => item.value === projectRate)
    ? projectRate
    : "48000";
  $("exportChannels").value = String(project.channels === 1 ? 1 : 2);
  $("exportBitDepth").value = String(project.bit_depth === 24 ? 24 : (project.bit_depth === 32 ? 32 : 16));
  $("exportBitrate").value = "320";
  $("exportFilename").value = "";
  $("exportEmbedLyrics").checked = true;
  $("exportLyricsFile").checked = false;
  $("exportLyricsFormat").value = state.lyrics.export_format || "lrc";
  $("exportResult").innerHTML = "";
  // 循环区间导出选项：和 Cubase 的左右定位点一致，始终显示，没有区间时置灰
  const loopRange = currentLoopRange();
  const rangeRow = $("exportRangeRow");
  const rangeCheck = $("exportLoopRange");
  if (rangeRow) rangeRow.style.display = "";
  if (rangeCheck) {
    rangeCheck.disabled = !loopRange;
    rangeCheck.checked = Boolean(loopRange);
  }
  if ($("exportLoopRangeText")) {
    $("exportLoopRangeText").textContent = loopRange
      ? `${formatDuration(loopRange.start)} – ${formatDuration(loopRange.end)}`
      : "未设置，在时间尺上右键设置左右标记";
  }
  updateExportForm();
  $("exportDialog").classList.remove("hidden");
}

export function exportHasLyrics() {
  const lyrics = state.lyrics || {};
  if (Array.isArray(lyrics.lines) && lyrics.lines.length) return true;
  return (lyrics.lanes || []).some((lane) => (lane.lines || []).length);
}

export function updateExportForm() {
  const fmt = $("exportFormat").value;
  const spec = EXPORT_FORMATS[fmt] || EXPORT_FORMATS.wav;
  $("exportDepthField").style.display = spec.lossless ? "" : "none";
  $("exportBitrateField").style.display = spec.lossless ? "none" : "";

  const depth32 = $("exportBitDepth").querySelector('option[value="32"]');
  if (depth32) depth32.disabled = fmt === "flac";
  if (fmt === "flac" && $("exportBitDepth").value === "32") {
    $("exportBitDepth").value = "24";
  }

  const hasLyrics = exportHasLyrics();
  const embed = $("exportEmbedLyrics");
  const lyricsFile = $("exportLyricsFile");
  embed.disabled = !spec.lyrics || !hasLyrics;
  lyricsFile.disabled = !hasLyrics;
  if (!spec.lyrics || !hasLyrics) embed.checked = false;
  if (!hasLyrics) lyricsFile.checked = false;

  if (!hasLyrics) {
    $("exportLyricsNote").textContent = "当前工程还没有歌词；可以先在「歌词」面板导入或编辑。";
  } else if (spec.lyrics) {
    $("exportLyricsNote").textContent = "MP3 / M4A / FLAC / OGG 会把当前歌词写入音频标签；WAV 不支持内嵌歌词。";
  } else {
    $("exportLyricsNote").textContent = "WAV 不支持内嵌歌词。可以勾选「同时导出歌词文件」，或改用 FLAC / MP3 / M4A / OGG。";
  }

  $("exportLyricsFormatField").style.display = lyricsFile.checked ? "" : "none";

  const rateText = $("exportSampleRate").selectedOptions[0]
    ? $("exportSampleRate").selectedOptions[0].textContent
    : "";
  const loopRange = currentLoopRange();
  const useRange = Boolean(loopRange && $("exportLoopRange") && $("exportLoopRange").checked);
  const totalDuration = useRange ? loopRange.end - loopRange.start : projectEnd();
  $("exportSummary").textContent = tr("时长 {dur}{loop} · {fmt} · {rate} · {ch}", {
    dur: formatDuration(totalDuration),
    loop: useRange ? tr("（循环区间）") : "",
    fmt: spec.label,
    rate: rateText,
    ch: tr($("exportChannels").value === "1" ? "单声道" : "立体声"),
  });
}

export async function exportProject() {
  if (!projectEnd()) {
    setStatus("时间线为空，无法导出", "warn");
    return;
  }
  const options = {
    format: $("exportFormat").value,
    sample_rate: Number($("exportSampleRate").value),
    channels: Number($("exportChannels").value),
    bit_depth: Number($("exportBitDepth").value),
    bitrate: Number($("exportBitrate").value),
    master_volume: state.masterVolume ?? 1,
    filename: $("exportFilename").value.trim(),
    embed_lyrics: $("exportEmbedLyrics").checked,
    export_lyrics: $("exportLyricsFile").checked,
    lyrics_format: $("exportLyricsFormat").value,
  };
  const loopRange = currentLoopRange();
  if (loopRange && $("exportLoopRange") && $("exportLoopRange").checked) {
    options.range_start = loopRange.start;
    options.range_end = loopRange.end;
  }
  const button = $("btnExportStart");
  const resultBox = $("exportResult");
  button.disabled = true;
  resultBox.innerHTML = '<div class="op-desc">正在准备导出…</div>';
  setStatus("正在渲染导出…");
  try {
    const { task_id: taskId } = await api.exportProject(options);
    const result = await waitForTask(taskId, (task) => {
      const pct = Math.round((task.progress || 0) * 100);
      resultBox.innerHTML = `<div class="op-desc">${escapeHtml(task.message || "正在渲染…")} · ${pct}%</div>`;
      setStatus(task.message || "正在渲染导出…");
    });
    setStatus(`导出完成，用时 ${result.elapsed}s`, "ok");
    const links = [
      `<a href="${result.url}" download>下载 ${escapeHtml(result.file)}</a>`,
    ];
    if (result.lyrics_file && result.lyrics_url) {
      links.push(
        `<a href="${result.lyrics_url}" download>下载歌词 ${escapeHtml(result.lyrics_file)}</a>`
      );
    }
    const lyricState = result.lyrics_embedded
      ? "已嵌入歌词"
      : (result.lyrics_supported ? "未嵌入歌词" : "该格式不支持内嵌歌词");
    resultBox.innerHTML = `
      <div class="export-done">${links.join("")}</div>
      <div class="op-desc">${lyricState}${result.lyrics_file ? " · 已导出歌词文件" : ""}</div>
    `;
    $("outputSlot").innerHTML = `<a href="${result.url}" download>下载 ${escapeHtml(result.file)}</a>`;
  } catch (error) {
    setStatus(`导出失败：${error.message}`, "error");
    resultBox.innerHTML = `<div class="task-message error">${escapeHtml(error.message)}</div>`;
  } finally {
    button.disabled = false;
  }
}

export const LYRIC_EXTENSIONS = new Set(["lrc", "srt", "txt", "krc", "qrc", "yrc", "ass", "ssa", "vtt"]);

export function isLyricFile(file) {
  const extension = String(file.name || "").split(".").pop().toLowerCase();
  return LYRIC_EXTENSIONS.has(extension);
}

export function handleDroppedFiles(files) {
  const lyricFiles = files.filter(isLyricFile);
  const mediaFiles = files.filter((file) => !isLyricFile(file));
  if (lyricFiles.length) {
    importLyricsFile(lyricFiles[0]);
    if (lyricFiles.length > 1) {
      setStatus("一次导入一个歌词文件，已导入第一个", "warn");
    }
  }
  if (mediaFiles.length) uploadFiles(mediaFiles);
}

export function initImportDropBindings() {
  // ---------------------------------------------------------------------------
  // 拖放与上传
  // ---------------------------------------------------------------------------

  $("assetList").addEventListener("dragstart", (event) => {
    const item = event.target.closest("[data-id]");
    if (!item) return;
    event.dataTransfer.setData("text/plain", item.dataset.id);
    event.dataTransfer.effectAllowed = "copy";
    state.draggingAssetId = item.dataset.id;
    item.classList.add("dragging");
  });
  $("assetList").addEventListener("dragend", (event) => {
    const item = event.target.closest ? event.target.closest("[data-id]") : null;
    if (item) item.classList.remove("dragging");
    state.draggingAssetId = null;
    state.dropPreview = null;
    draw();
  });
  canvas.addEventListener("dragover", (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const point = pointOf(event);
    const index = timeline.trackIndexAt(point.y);
    if (index === null) {
      if (state.dropPreview) {
        state.dropPreview = null;
        draw();
      }
      return;
    }
    const asset = state.draggingAssetId ? state.assetMap.get(state.draggingAssetId) : null;
    state.dropPreview = {
      trackIndex: index,
      start: snapTime(Math.max(0, timeline.xToTime(point.x)), event.shiftKey),
      duration: asset ? asset.duration : 0,
    };
    canvas.style.cursor = CURSOR_COPY;
    draw();
  });
  canvas.addEventListener("dragleave", (event) => {
    if (event.target !== canvas) return;
    if (state.dropPreview) {
      state.dropPreview = null;
      canvas.style.cursor = toolCursor();
      draw();
    }
  });
  canvas.addEventListener("drop", (event) => {
    event.preventDefault();
    event.stopPropagation();
    state.dropPreview = null;
    canvas.style.cursor = toolCursor();
    $("dropOverlay").classList.add("hidden");

    const files = [...(event.dataTransfer.files || [])];
    if (files.length) {
      draw();
      handleDroppedFiles(files);
      return;
    }

    const assetId = event.dataTransfer.getData("text/plain") || state.draggingAssetId;
    state.draggingAssetId = null;
    const point = pointOf(event);
    const index = timeline.trackIndexAt(point.y) ?? 0;
    const track = state.tracks[index];
    if (!assetId || !track) {
      draw();
      return;
    }
    addClip(assetId, track.id, snapTime(Math.max(0, timeline.xToTime(point.x)), event.shiftKey));
    draw();
  });
  window.addEventListener("dragover", (event) => {
    if (event.dataTransfer && [...event.dataTransfer.types].includes("Files")) {
      event.preventDefault();
      $("dropOverlay").classList.remove("hidden");
    }
  });
  window.addEventListener("dragleave", (event) => {
    if (event.relatedTarget === null) $("dropOverlay").classList.add("hidden");
  });
  window.addEventListener("drop", (event) => {
    $("dropOverlay").classList.add("hidden");
    state.dropPreview = null;
    draw();
    if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
      event.preventDefault();
      handleDroppedFiles([...event.dataTransfer.files]);
    }
  });
  $("btnUpload").addEventListener("click", () => $("fileInput").click());
  $("btnImport").addEventListener("click", () => $("fileInput").click());
}

export function initFileInputBinding() {
  $("fileInput").addEventListener("change", async (event) => {
    if (event.target.files && event.target.files.length) {
      await uploadFiles(event.target.files);
    }
    event.target.value = "";
  });
}

export function initExportBindings() {
  $("btnExport").addEventListener("click", openExportDialog);
  $("btnExportClose").addEventListener("click", () => $("exportDialog").classList.add("hidden"));
  $("btnExportCancel").addEventListener("click", () => $("exportDialog").classList.add("hidden"));
  $("btnExportStart").addEventListener("click", exportProject);
  $("exportDialog").addEventListener("click", (event) => {
    if (event.target.id === "exportDialog") $("exportDialog").classList.add("hidden");
  });
  $("exportFormat").addEventListener("change", updateExportForm);
  $("exportSampleRate").addEventListener("change", updateExportForm);
  $("exportChannels").addEventListener("change", updateExportForm);
  $("exportBitDepth").addEventListener("change", updateExportForm);
  $("exportBitrate").addEventListener("change", updateExportForm);
  $("exportLyricsFile").addEventListener("change", updateExportForm);
  $("exportLoopRange")?.addEventListener("change", updateExportForm);
}
