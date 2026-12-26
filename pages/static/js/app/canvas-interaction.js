// Musicx 工作区 · 画布交互：指针拖拽、框选、平移、滚轮、右键菜单事件
import { api } from "../api.js";
import { LYRIC_MIN_DURATION, lyricLineDuration, moveLyricWord, moveLyricWordBoundary, normalizeLyricWords, setLyricLineDuration, sortLaneLines } from "../lyrics-model.js";
import { RULER_H, TRACK_H } from "../timeline.js";
import { MIN_CLIP } from "../timeline-math.js";
import { hideSpectralPanel, showSpectralPanel, spectralSelectionFrom } from "./analysis.js";
import { $, setStatus, tr } from "./core.js";
import { consumeContextMenuSuppression, showContextMenu } from "./dialogs.js";
import { addEnvelopePoint, copySelection, cutSelection, deleteEnvelopePoint, deleteMarker, deleteSelected, duplicateSelection, eraseClip, glueClip, pasteClipboard, renameMarker, splitClipAt, splitSelected, stretchSelection } from "./edit-actions.js";
import { renderInspector, updateInspectorValues } from "./inspector.js";
import { addLyricAt, addLyricLane, clearLyricSelection, deleteSelectedLyrics, editLyricLine, lyricKey, lyricLineOffset, lyricLinesInBox, lyricSelected, moveSelectedLyricsToLane, openLyricsDialog, persistLyrics, pickLyricsFile, refreshLyricSelection, renderLyricsLines, selectClipsAndLyricsInBox, selectedLyricItems, setLyricSelection, setSelectedLyricsToPlayhead } from "./lyrics.js";
import { openWordEditor } from "./lyrics-word-editor.js";
import { syncProject } from "./project.js";
import { canvas, clamp, formatDuration, player, pointOf, projectEnd, scrollEl, snapTime, state, timeline } from "./runtime.js";
import { clearSelection, clearTrackSelection, isSelected, selectAllItems, selectClip, selectedClips } from "./selection.js";
import { CURSOR_HAND_ACTIVE, CURSOR_SELECT, CURSOR_TIME, draw, rulerUnitMenu, setZoom, toolCursor } from "./timeline-view.js";
import { updatePlayButton, updateTimecode } from "./topbar.js";
import { addTrack, openTracksDialog, renderTrackHeaders, trackContextItems } from "./tracks.js";
import { auditionDrag, auditionEnd, auditionStart, clearLoopRange, currentLocators, currentLoopRange, refreshAfterEdit, saveLoopRange, seek, seekFromTimeline, setLoopRange, togglePlay, updateLocatorReadout } from "./transport.js";

export let drag = null;

// 拖拽贴到视口边缘时的自动滚动方向，{x:0,y:0} 表示不滚
export let activeDragEdge = { x: 0, y: 0 };

export let edgeScrollFrame = 0;

export let sampleDrag = null;

export let lyricDrag = null;

export let lyricDurationDrag = null;

export let lyricWordDrag = null;

export let lyricMarquee = null;

export function clearLyricMarquee() {
  lyricMarquee = null;
}

export let pan = null;

export let marqueeDrag = null;

export let spectralDrag = null;

export let scrub = null;

export let loopDrag = null;

// 拖拽贴边自动滚动：轨道铺满视口后，把片段/歌词顶到边缘就能继续翻页
export function dragEdgeDirs(point) {
  const margin = 26;
  const dirs = { x: 0, y: 0 };
  if (point.y > timeline.height - 14 - margin) dirs.y = 1;
  else if (point.y < RULER_H + margin) dirs.y = -1;
  if (point.x > timeline.width - margin) dirs.x = 1;
  else if (point.x < margin) dirs.x = -1;
  return dirs;
}

export function tickDragEdgeScroll() {
  edgeScrollFrame = 0;
  const dirs = activeDragEdge;
  if (!dirs || (!dirs.x && !dirs.y)) return;
  let moved = false;
  if (dirs.y) moved = timeline.setScrollTop(timeline.scrollTop + dirs.y * 12) || moved;
  if (dirs.x) {
    moved = timeline.setOrigin(timeline.viewOrigin + (dirs.x * 18) / timeline.pxPerSec) || moved;
  }
  if (!moved) return; // 已经顶到头，等下一次指针移动再判断
  draw();
  edgeScrollFrame = requestAnimationFrame(tickDragEdgeScroll);
}

export function updateDragEdgeScroll(point) {
  activeDragEdge = dragEdgeDirs(point);
  if ((activeDragEdge.x || activeDragEdge.y) && !edgeScrollFrame) {
    edgeScrollFrame = requestAnimationFrame(tickDragEdgeScroll);
  }
}

export async function finishDrag(event) {
  // 任何拖拽结束都要停掉贴边自动滚动
  activeDragEdge = { x: 0, y: 0 };
  if (loopDrag) {
    loopDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const range = currentLoopRange();
    const locators = currentLocators();
    saveLoopRange();
    draw();
    if (range) {
      setStatus(
        `循环区间 ${formatDuration(range.start)} – ${formatDuration(range.end)}`
        + (state.loop ? "（循环播放已开启）" : "（点循环按钮开启循环播放）"),
      );
    } else if (Math.abs(locators.right - locators.left) < 0.05) {
      setStatus("左右定位器重合：没有循环区间，继续拖动右定位器即可拉开");
    }
    return;
  }
  if (auditionDrag) {
    auditionEnd(event);
    return;
  }
  if (spectralDrag) {
    spectralDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const selection = state.spectralSelection;
    if (!selection || selection.end - selection.start < 0.01) {
      state.spectralSelection = null;
      hideSpectralPanel();
      draw();
      return;
    }
    showSpectralPanel(selection);
    setStatus(
      `频谱选区 ${(selection.end - selection.start).toFixed(2)}s · `
      + `${Math.round(selection.low)}–${Math.round(selection.high)} Hz，点击「修复」应用`,
    );
    draw();
    return;
  }
  if (scrub) {
    const wasPlaying = scrub.wasPlaying;
    scrub = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    if (wasPlaying) togglePlay();
    return;
  }
  if (marqueeDrag) {
    const stateMarquee = state.marquee;
    const currentMarquee = marqueeDrag;
    const additive = currentMarquee.additive;
    marqueeDrag = null;
    state.marquee = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const boxWidth = stateMarquee ? Math.abs(stateMarquee.x1 - stateMarquee.x0) : 0;
    const boxHeight = stateMarquee ? Math.abs(stateMarquee.y1 - stateMarquee.y0) : 0;
    if (boxWidth < 4 && boxHeight < 4) {
      if (!additive) {
        clearSelection();
        clearLyricSelection();
      }
      if (currentMarquee.lyric && !additive) {
        // 之前这里无条件 seek，点歌词轨任意空白都会把播放头挪过去。
        // 统一走时间线守卫：命中歌词轨时 canSeekAtY 返回 false，播放头不动。
        seekFromTimeline(currentMarquee.time || 0, pointOf(event).y);
      }
      renderInspector();
      renderTrackHeaders();
      draw();
      return;
    }

    const box = {
      left: Math.min(stateMarquee.x0, stateMarquee.x1),
      right: Math.max(stateMarquee.x0, stateMarquee.x1),
      top: Math.min(stateMarquee.y0, stateMarquee.y1),
      bottom: Math.max(stateMarquee.y0, stateMarquee.y1),
    };
    // 框选同时覆盖音频片段与歌词块，两套选择状态一起更新
    selectClipsAndLyricsInBox(box, additive);
    renderInspector();
    renderTrackHeaders();
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    setStatus(
      `已选中 ${state.selectedIds.size} 个片段、${state.selectedLyrics.size} 句歌词`,
    );
    return;
  }
  if (lyricMarquee) {
    const current = lyricMarquee;
    lyricMarquee = null;
    const box = state.marquee;
    state.marquee = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    const boxWidth = box ? Math.abs(box.x1 - box.x0) : 0;
    const boxHeight = box ? Math.abs(box.y1 - box.y0) : 0;
    if (boxWidth < 4 && boxHeight < 4) {
      if (!current.additive) clearLyricSelection();
      setStatus("已选中歌词轨；双击歌词块可编辑");
    } else {
      if (!state.selectedLyrics.size && !current.additive) clearLyricSelection();
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      setStatus(`已选中 ${state.selectedLyrics.size} 句歌词`);
    }
    renderTrackHeaders();
    draw();
    return;
  }
  if (lyricWordDrag) {
    const current = lyricWordDrag;
    lyricWordDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const lane = state.lyrics.lanes[current.lane];
    if (!current.moved || !lane || !lane.lines[current.index]) {
      draw();
      return;
    }
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    persistLyrics();
    setStatus("已保存逐字时间");
    return;
  }
  if (lyricDurationDrag) {
    const current = lyricDurationDrag;
    lyricDurationDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const lane = state.lyrics.lanes[current.lane];
    if (!current.moved || !lane || !lane.lines[current.index]) {
      draw();
      return;
    }
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    draw();
    persistLyrics();
    setStatus(`歌词时长：${lyricLineDuration(lane, lane.lines, current.index).toFixed(2)}s`);
    return;
  }
  if (lyricDrag) {
    const current = lyricDrag;
    lyricDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    const primaryItem = current.items.find((item) => (
      item.lane === current.primary.lane && item.index === current.primary.index
    )) || current.items[0];
    const lane = primaryItem ? state.lyrics.lanes[primaryItem.lane] : null;
    if (!lane || !primaryItem) return;
    if (!current.moved) {
      // 单击只选中歌词块，不移动播放头
      draw();
      return;
    }
    // 拖动后所有受影响轨道重新排序并重建选中索引
    const lanes = new Set(current.items.map((item) => item.lane));
    for (const laneIndex of lanes) sortLaneLines(state.lyrics.lanes[laneIndex]);
    refreshLyricSelection(current.items, primaryItem.line);
    state.activeLyricLane = primaryItem.lane;
    if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
    renderTrackHeaders();
    draw();
    const clipGroup = current.clips || [];
    if (clipGroup.length) {
      try {
        await persistLyrics();
        await Promise.all(clipGroup.map((entry) => api.patchClip(entry.clip.id, {
          start: Math.round(entry.clip.start * 1000) / 1000,
        })));
        await refreshAfterEdit();
      } catch (error) {
        setStatus(`同步移动失败：${error.message}`, "error");
        await syncProject({ preserveView: true });
      }
    } else {
      persistLyrics();
    }
    setStatus(
      current.items.length > 1
        ? `已移动 ${current.items.length} 句歌词`
        : `歌词时间：${(Number(primaryItem.line.time) || 0).toFixed(3)}s`,
    );
    return;
  }
  if (sampleDrag) {
    const current = sampleDrag;
    sampleDrag = null;
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch (error) {
      // 指针可能已经释放
    }
    canvas.style.cursor = toolCursor();
    if (!current.moved) {
      state.sampleOverrides.delete(`${current.asset.id}:${current.index}`);
      draw();
      return;
    }
    const key = `${current.asset.id}:${current.index}`;
    try {
      await api.editSample(current.clip.id, current.srcTime, current.value);
      state.sampleOverrides.delete(key);
      await refreshAfterEdit({ preserveView: true });
      setStatus(`已修改采样点 ${current.srcTime.toFixed(6)}s → ${current.value.toFixed(4)}`);
    } catch (error) {
      state.sampleOverrides.delete(key);
      draw();
      setStatus(`采样编辑失败：${error.message}`, "error");
    }
    return;
  }
  if (!drag) return;
  const current = drag;
  drag = null;
  try {
    canvas.releasePointerCapture(event.pointerId);
  } catch (error) {
    // 指针可能已经释放
  }

  const origin = current.origin;
  const clip = current.clip;
  const normalizeEnvelope = (points) => JSON.stringify(
    (points || []).map((point) => [
      Math.round(point.t * 1000) / 1000,
      Math.round(point.gain * 1000) / 1000,
    ]),
  );
  const envelopeChanged = Array.isArray(current.originEnvelope)
    && normalizeEnvelope(clip.envelope) !== normalizeEnvelope(current.originEnvelope);
  const changed =
    Math.abs(clip.start - origin.start) > 1e-4 ||
    Math.abs(clip.src_in - origin.src_in) > 1e-4 ||
    Math.abs(clip.src_out - origin.src_out) > 1e-4 ||
    Math.abs((clip.fade_in || 0) - (origin.fade_in || 0)) > 1e-4 ||
    Math.abs((clip.fade_out || 0) - (origin.fade_out || 0)) > 1e-4 ||
    clip.track_id !== origin.track_id ||
    envelopeChanged;

  if (!changed) {
    canvas.style.cursor = toolCursor();
    return;
  }

  try {
    const patch = {
      start: Math.round(clip.start * 1000) / 1000,
      src_in: Math.round(clip.src_in * 1000) / 1000,
      src_out: Math.round(clip.src_out * 1000) / 1000,
      fade_in: Math.round((clip.fade_in || 0) * 1000) / 1000,
      fade_out: Math.round((clip.fade_out || 0) * 1000) / 1000,
      track_id: clip.track_id,
    };
    if (current.mode === "envelope") {
      patch.envelope = (clip.envelope || []).map((point) => ({
        t: Math.round(point.t * 1000) / 1000,
        gain: Math.round(point.gain * 1000) / 1000,
      }));
    }
    const lyricGroup = current.mode === "move" ? (current.lyrics || []) : [];
    const clipGroup = current.mode === "move" ? (current.group || []) : [];
    // 先保存歌词，再同步项目，避免被旧数据覆盖
    if (lyricGroup.length) await persistLyrics();
    const requests = [api.patchClip(clip.id, patch)];
    for (const entry of clipGroup) {
      if (entry.clip.id === clip.id) continue;
      requests.push(api.patchClip(entry.clip.id, {
        start: Math.round(entry.clip.start * 1000) / 1000,
        track_id: entry.clip.track_id,
      }));
    }
    await Promise.all(requests);
    await refreshAfterEdit();
    setStatus("时间线已更新");
  } catch (error) {
    setStatus(`更新失败：${error.message}`, "error");
    await syncProject({ preserveView: true });
  }
  canvas.style.cursor = toolCursor();
}

export function initCanvasPointerDown() {
  // ---------------------------------------------------------------------------
  // 画布交互
  // ---------------------------------------------------------------------------

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const point = pointOf(event);
    // 监听工具优先：任意位置（片段/空白/歌词区域）按住都能试听
    if (state.tool === "audition") {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      auditionStart(timeline.xToTime(point.x));
      return;
    }
    const hit = timeline.hitTest(point.x, point.y);

    if (!hit) {
      if (state.tool !== "select") return;
      const additive = event.ctrlKey || event.metaKey;
      if (!additive) {
        clearSelection();
        clearLyricSelection();
        clearTrackSelection();
      }
      // 轨道下方空白区域也能拖出选框
      marqueeDrag = {
        startX: point.x,
        startY: point.y,
        additive,
      };
      state.marquee = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
      canvas.setPointerCapture(event.pointerId);
      draw();
      return;
    }

    // 左右定位器：任何工具下都能拖（它们只存在于时间尺上，不与其他工具冲突）
    if (hit.type === "loopHandle") {
      loopDrag = { edge: hit.edge };
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = "ew-resize";
      event.preventDefault();
      return;
    }

    if (hit.type === "sample") {
      if (state.tool !== "select") return;
      clearLyricSelection();
      selectClip(hit.clip.id);
      state.activeTrackIndex = hit.trackIndex;
      sampleDrag = {
        clip: hit.clip,
        asset: hit.asset,
        index: hit.index,
        srcTime: hit.srcTime,
        trackIndex: hit.trackIndex,
        value: hit.value,
        startY: point.y,
        moved: false,
      };
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
      renderInspector();
      draw();
      return;
    }

    if (hit.type === "lyric") {
      if (state.tool !== "select") return;
      if (hit.wordTooSmall) {
        setStatus("放大时间线后可在歌词块底部逐字拖动", "warn");
      }
      if (hit.word) {
        const lane = state.lyrics.lanes[hit.lane];
        const words = lane && Array.isArray(hit.line.words)
          ? normalizeLyricWords(hit.line.words)
          : [];
        if (words.length > 1) {
          clearSelection();
          setLyricSelection(hit.lane, hit.index, false);
          state.activeLyricLane = hit.lane;
          renderTrackHeaders();
          lyricWordDrag = {
            lane: hit.lane,
            index: hit.index,
            wordIndex: hit.word.index,
            mode: hit.word.mode,
            startX: point.x,
            originWords: words,
            start: Number(hit.line.time) || 0,
            duration: lyricLineDuration(lane, lane.lines, hit.index),
            moved: false,
          };
          canvas.setPointerCapture(event.pointerId);
          canvas.style.cursor = hit.word.mode === "boundary" ? "ew-resize" : "grabbing";
          event.preventDefault();
          draw();
          return;
        }
      }
      if (hit.edge === "end") {
        // 拖右边缘改这句的时长：直接写入显式 duration，块长从此不再受下一句约束
        const lane = state.lyrics.lanes[hit.lane];
        if (!lane) return;
        clearSelection();
        setLyricSelection(hit.lane, hit.index, false);
        state.activeLyricLane = hit.lane;
        renderTrackHeaders();
        lyricDurationDrag = {
          lane: hit.lane,
          index: hit.index,
          start: Number(hit.line.time) || 0,
          originDuration: lyricLineDuration(lane, lane.lines, hit.index),
          startX: point.x,
          moved: false,
        };
        canvas.setPointerCapture(event.pointerId);
        canvas.style.cursor = "ew-resize";
        event.preventDefault();
        if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
        draw();
        return;
      }
      const additive = event.ctrlKey || event.metaKey;
      const already = lyricSelected(hit.lane, hit.index);
      if (additive) {
        setLyricSelection(hit.lane, hit.index, true);
        state.activeLyricLane = hit.lane;
        renderTrackHeaders();
        // Ctrl 点击已选中的块 = 取消选中，不进入拖动
        if (already) {
          if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
          draw();
          return;
        }
      } else if (!already) {
        // 点在未选中的块上才重建选择；点已选中的块保留整组选择用于批量拖动
        clearSelection();
        setLyricSelection(hit.lane, hit.index, false);
      }
      state.activeLyricLane = hit.lane;
      renderTrackHeaders();
      lyricDrag = {
        primary: { lane: hit.lane, index: hit.index },
        items: selectedLyricItems().map((item) => ({
          ...item,
          originTime: Number(item.line.time) || 0,
        })),
        // 同一选择里的音频片段也跟着走，实现歌词/音频混选拖动
        clips: selectedClips().map((clip) => ({ clip, start: clip.start })),
        startX: point.x,
        startY: point.y,
        moved: false,
      };
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
      if (!$("lyricsDialog").classList.contains("hidden")) renderLyricsLines();
      draw();
      return;
    }
    if (hit.type === "lyricLane") {
      const additive = event.ctrlKey || event.metaKey;
      state.activeLyricLane = clamp(hit.lane || 0, 0, state.lyrics.lanes.length - 1);
      if (!additive) {
        clearSelection();
        clearLyricSelection();
        clearTrackSelection();
      }
      // 歌词轨空白处也走统一框选，可同时框住下方音频片段
      marqueeDrag = {
        startX: point.x,
        startY: point.y,
        additive,
        lyric: true,
        time: hit.time,
      };
      state.marquee = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
      canvas.setPointerCapture(event.pointerId);
      renderTrackHeaders();
      draw();
      return;
    }

    if (state.tool === "razor") {
      if (hit.type === "clip") splitClipAt(hit.clip, hit.time);
      return;
    }
    if (state.tool === "glue") {
      if (hit.type === "clip") glueClip(hit.clip);
      return;
    }
    if (state.tool === "eraser") {
      if (hit.type === "clip") eraseClip(hit.clip);
      return;
    }
    if (state.tool === "zoom") {
      setZoom(state.pxPerSec * (event.altKey ? 0.5 : 2), hit.time);
      return;
    }

    if (hit.type === "marker") {
      seekFromTimeline(hit.marker.time, point.y);
      return;
    }

    if (hit.type === "ruler") {
      clearLyricSelection();
      scrub = { wasPlaying: player.playing, lastY: event.clientY, zoomDy: 0 };
      if (player.playing) {
        player.stop();
        updatePlayButton();
      }
      canvas.setPointerCapture(event.pointerId);
      seekFromTimeline(hit.time, point.y);
      canvas.style.cursor = CURSOR_TIME;
      return;
    }

    if (hit.type === "track") {
      const additive = event.ctrlKey || event.metaKey;
      if (!additive) {
        clearSelection();
        clearLyricSelection();
        clearTrackSelection();
      }
      state.activeTrackIndex = hit.trackIndex;
      marqueeDrag = {
        startX: point.x,
        startY: point.y,
        additive,
      };
      state.marquee = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
      canvas.setPointerCapture(event.pointerId);
      draw();
      return;
    }

    if (hit.type === "clip" && state.spectralView && state.tool === "select") {
      clearLyricSelection();
      selectClip(hit.clip.id);
      state.activeTrackIndex = hit.trackIndex;
      state.spectralSelection = null;
      hideSpectralPanel();
      spectralDrag = {
        clip: hit.clip,
        trackIndex: hit.trackIndex,
        top: timeline.trackTopY(hit.trackIndex) + 8,
        height: TRACK_H - 16,
        startX: point.x,
        startY: point.y,
      };
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
      renderInspector();
      draw();
      return;
    }

    if (hit.type === "clip") {
      const additive = event.ctrlKey || event.metaKey;
      const already = isSelected(hit.clip.id);
      if (additive) {
        selectClip(hit.clip.id, true);
      } else if (!already) {
        // 点在已选中的片段上保留整组选择，便于多选后直接拖动
        clearLyricSelection();
        selectClip(hit.clip.id, false);
      }
      state.activeTrackIndex = hit.trackIndex;
      renderInspector();
      draw();
      if (!isSelected(hit.clip.id)) return;

      if (hit.envelope !== undefined) {
        drag = {
          mode: "envelope",
          clip: hit.clip,
          trackIndex: hit.trackIndex,
          index: hit.envelope,
          origin: { ...hit.clip },
          originEnvelope: (hit.clip.envelope || []).map((point) => ({ ...point })),
        };
      } else if (hit.fade) {
        drag = {
          mode: hit.fade === "in" ? "fade-in" : "fade-out",
          clip: hit.clip,
          trackIndex: hit.trackIndex,
          origin: { ...hit.clip },
        };
      } else if (hit.edge) {
        drag = {
          mode: hit.edge === "left" ? "trim-left" : "trim-right",
          clip: hit.clip,
          trackIndex: hit.trackIndex,
          origin: { ...hit.clip },
          asset: state.assetMap.get(hit.clip.asset_id),
        };
      } else {
        // 移动时带上同一选择里的其他音频片段与歌词块
        drag = {
          mode: "move",
          clip: hit.clip,
          trackIndex: hit.trackIndex,
          origin: { ...hit.clip },
          grabOffset: hit.time - hit.clip.start,
          group: selectedClips()
            .filter((item) => item.id !== hit.clip.id)
            .map((item) => ({ clip: item, start: item.start })),
          lyrics: selectedLyricItems().map((item) => ({
            ...item,
            originTime: Number(item.line.time) || 0,
          })),
        };
      }
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
    }
  });
}

export function initCanvasPointerMove() {
  canvas.addEventListener("pointermove", (event) => {
    // 中键平移时不要重算光标，否则手形会被悬停逻辑改回箭头
    if (pan) return;
    // 试听按住期间保持监听光标，松开后再恢复悬停逻辑
    if (auditionDrag) return;
    if (loopDrag) {
      const point = pointOf(event);
      const rawTime = clamp(
        timeline.xToTime(point.x),
        0,
        Math.max(projectEnd(), state.viewDuration, 1),
      );
      const locators = currentLocators();
      if (loopDrag.edge === "start") {
        // 左定位器不超过右定位器（重合时循环区间为空，重新拖开即可）
        state.loopStart = clamp(rawTime, 0, locators.right);
      } else {
        // 右定位器不越过左定位器（两枚叠在 00:00 时优先抓到右定位器）
        state.loopEnd = clamp(rawTime, locators.left, Math.max(projectEnd(), state.viewDuration, rawTime, 1));
      }
      draw();
      updateLocatorReadout();
      return;
    }
    if (scrub) {
      const point = pointOf(event);
      state.playhead = clamp(
        timeline.xToTime(point.x),
        0,
        Math.max(projectEnd(), state.viewDuration),
      );
      updateTimecode();
      // 按住播放头上下拖 = 缩放（Cubase 技巧）：往下放大，往上缩小
      const dy = event.clientY - scrub.lastY;
      scrub.lastY = event.clientY;
      scrub.zoomDy += dy;
      if (Math.abs(scrub.zoomDy) > 4 && dy !== 0) {
        // 上下拖动缩放：光标改成上下箭头给出反馈
        canvas.style.cursor = "ns-resize";
        setZoom(state.pxPerSec * Math.pow(1.009, dy), state.playhead);
        setStatus(`缩放 ${(state.pxPerSec / 60).toFixed(1)}×（上下拖动可缩放，左右拖动定位）`);
      } else {
        draw();
      }
      if (point.x > timeline.width - 24) {
        scrollEl.scrollLeft += 12;
      } else if (point.x < 24) {
        scrollEl.scrollLeft = Math.max(0, scrollEl.scrollLeft - 12);
      }
      return;
    }
    if (sampleDrag) {
      const point = pointOf(event);
      const top = timeline.trackTopY(sampleDrag.trackIndex) + 8;
      const height = TRACK_H - 16;
      const value = clamp((top + height / 2 - point.y) / (height / 2 - 3), -1, 1);
      state.sampleOverrides.set(`${sampleDrag.asset.id}:${sampleDrag.index}`, value);
      sampleDrag.value = value;
      if (Math.abs(point.y - sampleDrag.startY) >= 2) sampleDrag.moved = true;
      draw();
      return;
    }
    if (lyricWordDrag) {
      const point = pointOf(event);
      const lane = state.lyrics.lanes[lyricWordDrag.lane];
      const line = lane && lane.lines[lyricWordDrag.index];
      if (!line) {
        lyricWordDrag = null;
        return;
      }
      const delta = (point.x - lyricWordDrag.startX) / state.pxPerSec;
      if (Math.abs(point.x - lyricWordDrag.startX) >= 3) lyricWordDrag.moved = true;
      if (lyricWordDrag.moved) {
        line.words = lyricWordDrag.mode === "boundary"
          ? moveLyricWordBoundary(lyricWordDrag.originWords, lyricWordDrag.wordIndex, delta)
          : moveLyricWord(
            lyricWordDrag.originWords,
            lyricWordDrag.wordIndex,
            delta,
            lyricWordDrag.start,
            lyricWordDrag.duration,
          );
        const word = line.words[lyricWordDrag.wordIndex] || line.words[lyricWordDrag.wordIndex - 1];
        if (word) {
          setStatus(
            `逐字${lyricWordDrag.mode === "boundary" ? "分界" : "位置"}：${String(word.text || "").trim() || "·"} ${word.time.toFixed(2)}s → ${(word.time + word.duration).toFixed(2)}s`,
          );
        }
        draw();
      }
      return;
    }
    if (lyricDurationDrag) {
      const point = pointOf(event);
      const lane = state.lyrics.lanes[lyricDurationDrag.lane];
      if (!lane) {
        lyricDurationDrag = null;
        return;
      }
      const delta = (point.x - lyricDurationDrag.startX) / state.pxPerSec;
      if (Math.abs(point.x - lyricDurationDrag.startX) >= 3) lyricDurationDrag.moved = true;
      const duration = Math.max(
        LYRIC_MIN_DURATION,
        Math.round((lyricDurationDrag.originDuration + delta) * 1000) / 1000,
      );
      setLyricLineDuration(lane, lane.lines, lyricDurationDrag.index, duration);
      if (!$("lyricsDialog").classList.contains("hidden")) {
        const durInput = document.querySelector(
          `[data-lyric-dur="${lyricDurationDrag.index}"]`,
        );
        if (durInput) {
          durInput.value = duration.toFixed(2);
          durInput.classList.remove("auto");
          durInput.classList.add("manual");
        }
        const endInput = document.querySelector(
          `[data-lyric-end="${lyricDurationDrag.index}"]`,
        );
        if (endInput) {
          endInput.value = (Number(lane.lines[lyricDurationDrag.index].end) || 0).toFixed(2);
        }
      }
      draw();
      return;
    }
    if (lyricDrag) {
      const point = pointOf(event);
      if (
        Math.abs(point.x - lyricDrag.startX) >= 3
        || Math.abs(point.y - lyricDrag.startY) >= 8
      ) {
        lyricDrag.moved = true;
      }
      if (lyricDrag.moved && lyricDrag.items.length) {
        const primary = lyricDrag.items.find((item) => (
          item.lane === lyricDrag.primary.lane && item.index === lyricDrag.primary.index
        )) || lyricDrag.items[0];
        const primaryLane = state.lyrics.lanes[primary.lane];
        if (!primaryLane) {
          lyricDrag = null;
          return;
        }
        const offset = lyricLineOffset(primaryLane);
        const targetTime = Math.max(
          0,
          snapTime(
            primary.originTime + offset + (point.x - lyricDrag.startX) / state.pxPerSec,
            event.shiftKey,
          ) - offset,
        );
        const delta = targetTime - primary.originTime;
        for (const item of lyricDrag.items) {
          item.line.time = Math.max(0, Math.round((item.originTime + delta) * 1000) / 1000);
        }
        for (const entry of lyricDrag.clips || []) {
          entry.clip.start = Math.max(
            0,
            Math.round((entry.start + delta) * 1000) / 1000,
          );
        }

        // 垂直方向按整组选中项一起换轨，保证批量拖动同步
        const targetLane = timeline.lyricLaneAt(point.y);
        if (targetLane !== null && targetLane !== primary.lane) {
          const laneDelta = targetLane - primary.lane;
          const laneTotal = state.lyrics.lanes.length;
          const canMove = lyricDrag.items.every((item) => {
            const dest = item.lane + laneDelta;
            return dest >= 0 && dest < laneTotal;
          });
          if (canMove) {
            const moving = lyricDrag.items.map((item) => ({
              line: item.line,
              from: item.lane,
              to: item.lane + laneDelta,
            }));
            for (const entry of moving) {
              const source = state.lyrics.lanes[entry.from];
              if (!source) continue;
              const sourceIndex = source.lines.indexOf(entry.line);
              if (sourceIndex >= 0) source.lines.splice(sourceIndex, 1);
            }
            for (const entry of moving) {
              const target = state.lyrics.lanes[entry.to];
              if (target) target.lines.push(entry.line);
            }
            for (const laneIndex of new Set(moving.map((entry) => entry.to))) {
              sortLaneLines(state.lyrics.lanes[laneIndex]);
            }
            lyricDrag.items = lyricDrag.items.map((item) => {
              const destLane = item.lane + laneDelta;
              const laneObj = state.lyrics.lanes[destLane];
              return {
                ...item,
                lane: destLane,
                index: laneObj ? laneObj.lines.indexOf(item.line) : item.index,
              };
            });
            const primaryItem = lyricDrag.items.find((item) => item.line === primary.line)
              || lyricDrag.items[0];
            lyricDrag.primary = { lane: primaryItem.lane, index: primaryItem.index };
            state.activeLyricLane = primaryItem.lane;
            refreshLyricSelection(lyricDrag.items, primary.line);
            renderTrackHeaders();
          }
        }
        draw();
      }
      return;
    }
    if (lyricMarquee) {
      const point = pointOf(event);
      const box = {
        left: Math.min(lyricMarquee.startX, point.x),
        right: Math.max(lyricMarquee.startX, point.x),
        top: Math.min(lyricMarquee.startY, point.y),
        bottom: Math.max(lyricMarquee.startY, point.y),
      };
      state.marquee = { x0: box.left, y0: box.top, x1: box.right, y1: box.bottom };
      if (box.right - box.left > 3 || box.bottom - box.top > 3) {
        const selected = lyricMarquee.additive ? new Set(state.selectedLyrics) : new Set();
        const hits = lyricLinesInBox(box);
        hits.forEach((hit) => selected.add(lyricKey(hit.lane, hit.index)));
        state.selectedLyrics = selected;
        state.selectedLyric = hits.length
          ? { lane: hits[hits.length - 1].lane, index: hits[hits.length - 1].index }
          : null;
      }
      draw();
      return;
    }
    if (marqueeDrag) {
      const point = pointOf(event);
      state.marquee = {
        x0: marqueeDrag.startX,
        y0: marqueeDrag.startY,
        x1: point.x,
        y1: point.y,
      };
      draw();
      return;
    }
    if (spectralDrag) {
      const point = pointOf(event);
      state.spectralSelection = spectralSelectionFrom(spectralDrag, point);
      draw();
      return;
    }
    if (!drag) {
      const point = pointOf(event);
      const hit = timeline.hitTest(point.x, point.y);
      let cursor = toolCursor();
      if (hit && hit.type === "loopHandle") cursor = "ew-resize";
      if (state.tool === "select") {
        if (hit && hit.type === "ruler") cursor = CURSOR_TIME;
        if (hit && hit.type === "marker") cursor = "pointer";
        if (hit && hit.type === "sample") cursor = "ns-resize";
        if (hit && hit.type === "lyric") {
          if (hit.word) cursor = hit.word.mode === "boundary" ? "ew-resize" : "grab";
          else cursor = hit.edge === "end" ? "ew-resize" : CURSOR_SELECT;
        }
        if (hit && hit.type === "lyricLane") cursor = CURSOR_SELECT;
        if (hit && hit.type === "clip") {
          if (hit.envelope !== undefined) cursor = "ns-resize";
          else cursor = hit.edge || hit.fade ? "ew-resize" : CURSOR_SELECT;
        }
        const hoverWord = hit && hit.type === "lyric" && hit.word
          ? { lane: hit.lane, index: hit.index, word: hit.word.index }
          : null;
        const prevHover = state.hoverLyricWord;
        const hoverChanged = Boolean(hoverWord) !== Boolean(prevHover)
          || (hoverWord && prevHover && (hoverWord.lane !== prevHover.lane
            || hoverWord.index !== prevHover.index || hoverWord.word !== prevHover.word));
        state.hoverLyricWord = hoverWord;
        if (hoverChanged) draw();
      }
      canvas.style.cursor = cursor;
      return;
    }

    const point = pointOf(event);
    updateDragEdgeScroll(point);
    const time = timeline.xToTime(point.x);
    const clip = drag.clip;
    const origin = drag.origin;

    if (drag.mode === "move") {
      clip.start = snapTime(Math.max(0, time - drag.grabOffset), event.shiftKey);
      const moveDelta = clip.start - origin.start;
      for (const entry of drag.group || []) {
        entry.clip.start = Math.max(
          0,
          Math.round((entry.start + moveDelta) * 1000) / 1000,
        );
      }
      for (const entry of drag.lyrics || []) {
        entry.line.time = Math.max(
          0,
          Math.round((entry.originTime + moveDelta) * 1000) / 1000,
        );
      }
      const index = timeline.trackIndexAt(point.y);
      if (index !== null && index !== drag.trackIndex) {
        const fromTrack = state.tracks[drag.trackIndex];
        fromTrack.clips = fromTrack.clips.filter((item) => item.id !== clip.id);
        state.tracks[index].clips.push(clip);
        clip.track_id = state.tracks[index].id;
        drag.trackIndex = index;
        state.activeTrackIndex = index;
        renderTrackHeaders();
      }
    } else if (drag.mode === "envelope") {
      const envelope = clip.envelope || [];
      const envPoint = envelope[drag.index];
      if (envPoint) {
        const length = clip.src_out - clip.src_in;
        const low = drag.index > 0 ? envelope[drag.index - 1].t + 0.001 : 0;
        const high = drag.index < envelope.length - 1
          ? envelope[drag.index + 1].t - 0.001
          : length;
        envPoint.t = clamp(time - clip.start, Math.min(low, high), Math.max(low, high));
        envPoint.gain = timeline.envelopeGain(drag.trackIndex, point.y);
      }
    } else if (drag.mode === "fade-in") {
      const length = origin.src_out - origin.src_in;
      clip.fade_in = clamp(time - origin.start, 0, length);
    } else if (drag.mode === "fade-out") {
      const length = origin.src_out - origin.src_in;
      const end = origin.start + length;
      clip.fade_out = clamp(end - time, 0, length);
    } else if (drag.mode === "trim-left") {
      const maxIn = origin.src_out - MIN_CLIP;
      let nextIn = clamp(
        snapTime(origin.src_in + (time - origin.start), event.shiftKey),
        0,
        maxIn,
      );
      let nextStart = Math.max(0, origin.start + (nextIn - origin.src_in));
      nextIn = origin.src_in + (nextStart - origin.start);
      clip.src_in = Math.max(0, nextIn);
      clip.start = nextStart;
    } else {
      const originEnd = origin.start + (origin.src_out - origin.src_in);
      const maxOut = drag.asset ? drag.asset.duration : origin.src_out;
      clip.src_out = clamp(
        snapTime(origin.src_out + (time - originEnd), event.shiftKey),
        origin.src_in + MIN_CLIP,
        maxOut
      );
    }

    updateInspectorValues();
    draw();
  });
}

export function initCanvasAuxBindings() {
  canvas.addEventListener("pointerup", finishDrag);
  canvas.addEventListener("pointercancel", finishDrag);
  // 中键拖动平移时间线（横向 + 纵向，鼠标事件在 Windows 上更可靠）
  canvas.addEventListener("mousedown", (event) => {
    if (event.button !== 1) return;
    pan = {
      startX: event.clientX,
      startY: event.clientY,
      startLeft: scrollEl.scrollLeft,
      startTop: timeline.scrollTop,
    };
    state.panning = true;
    canvas.style.cursor = CURSOR_HAND_ACTIVE;
    event.preventDefault();
  });
  window.addEventListener("mousemove", (event) => {
    if (!pan) return;
    event.preventDefault();
    // 手动平移期间暂停播放头跟随，松手后 2.5 秒再恢复
    state.followResumeAt = performance.now() + 2500;
    scrollEl.scrollLeft = Math.max(0, pan.startLeft - (event.clientX - pan.startX));
    // 轨道铺满屏幕后，纵向也必须能跟着手走
    timeline.setScrollTop(pan.startTop - (event.clientY - pan.startY));
    draw();
  });
  window.addEventListener("mouseup", (event) => {
    if (!pan) return;
    if (event.button === 1) {
      pan = null;
      state.panning = false;
      canvas.style.cursor = toolCursor();
    }
  });
}

export function initCanvasContextBindings() {
  canvas.addEventListener("pointerleave", () => {
    if (state.hoverLyricWord) {
      state.hoverLyricWord = null;
      draw();
    }
  });
  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    // 刚用右键拖动选过工具，这次右键菜单直接吞掉
    if (consumeContextMenuSuppression()) return;
    const point = pointOf(event);
    const hit = timeline.hitTest(point.x, point.y);
    if (hit && hit.type === "marker") {
      showContextMenu(event.clientX, event.clientY, [
        { label: "跳转到标记", action: () => seek(hit.marker.time) },
        { label: "重命名标记", action: () => renameMarker(hit.marker) },
        { label: "删除标记", danger: true, action: () => deleteMarker(hit.marker) },
      ]);
      return;
    }
    if (hit && (hit.type === "ruler" || hit.type === "loopHandle")) {
      const range = currentLoopRange();
      const at = hit.time;
      const loopItems = [
        {
          label: "将循环起点设在此处",
          action: () => {
            const end = range && range.end > at + 0.05 ? range.end : Math.min(
              Math.max(at + 4, 0.05),
              Math.max(projectEnd(), at + 4),
            );
            setLoopRange(at, end, `循环起点已设为 ${formatDuration(at)}`);
          },
        },
        {
          label: "将循环终点设在此处",
          action: () => {
            const start = range && range.start < at - 0.05 ? range.start : Math.max(0, at - 4);
            setLoopRange(start, at, `循环终点已设为 ${formatDuration(at)}`);
          },
        },
        ...(range
          ? [{ label: "清除循环区间", danger: true, action: clearLoopRange }]
          : []),
        { separator: true },
      ];
      showContextMenu(event.clientX, event.clientY, [...loopItems, ...rulerUnitMenu()]);
      return;
    }
    if (hit && hit.type === "lyric") {
      if (!lyricSelected(hit.lane, hit.index)) setLyricSelection(hit.lane, hit.index, false);
      else state.selectedLyric = { lane: hit.lane, index: hit.index };
      state.activeLyricLane = hit.lane;
      draw();
      const lane = state.lyrics.lanes[hit.lane];
      const count = state.selectedLyrics.size;
      const moveItems = state.lyrics.lanes
        .map((item, index) => (
          index === hit.lane ? null : {
            label: tr("移动到「{name}」", { name: item.name }),
            action: () => moveSelectedLyricsToLane(index),
          }
        ))
        .filter(Boolean);
      showContextMenu(event.clientX, event.clientY, [
        { label: "跳转到该句", action: () => seek(Math.max(0, timeline.lyricsTime(lane, hit.line))) },
        { label: "把时间设为播放头", action: setSelectedLyricsToPlayhead },
        { label: "编辑这句歌词", action: () => editLyricLine(hit.lane, hit.index) },
        { separator: true },
        ...moveItems,
        ...(moveItems.length ? [{ separator: true }] : []),
        {
          label: count > 1 ? tr("删除选中的 {n} 句歌词", { n: count }) : tr("删除这句歌词"),
          danger: true,
          action: deleteSelectedLyrics,
        },
      ]);
      return;
    }
    if (hit && hit.type === "lyricLane") {
      state.activeLyricLane = clamp(hit.lane || 0, 0, state.lyrics.lanes.length - 1);
      renderTrackHeaders();
      showContextMenu(event.clientX, event.clientY, [
        { label: "导入歌词文件…", action: () => pickLyricsFile("replace") },
        { label: "导入为新歌词轨…", action: () => pickLyricsFile("lane") },
        { label: "编辑歌词…", action: openLyricsDialog },
        { separator: true },
        { label: "在此添加歌词", action: () => addLyricAt(hit.time) },
        { label: "新增歌词轨", action: addLyricLane },
        { label: "管理轨道…", action: openTracksDialog },
      ]);
      return;
    }
    if (hit && hit.type === "track") {
      state.activeTrackIndex = hit.trackIndex;
      renderTrackHeaders();
      draw();
      showContextMenu(event.clientX, event.clientY, trackContextItems(hit.track, hit.trackIndex));
      return;
    }
    if (hit && hit.type === "clip" && hit.envelope !== undefined) {
      showContextMenu(event.clientX, event.clientY, [
        {
          label: "删除包络点",
          danger: true,
          action: () => deleteEnvelopePoint(hit.clip, hit.envelope),
        },
      ]);
      return;
    }
    if (hit && hit.type === "clip") {
      if (!isSelected(hit.clip.id)) {
        clearLyricSelection();
        selectClip(hit.clip.id);
      }
      renderInspector();
      draw();
      showContextMenu(event.clientX, event.clientY, [
        { label: "查看属性", action: () => document.querySelector('.tab[data-tab="inspect"]').click() },
        { label: "在播放头切割", action: splitSelected },
        { separator: true },
        { label: "剪切", action: cutSelection },
        { label: "复制", action: copySelection },
        { label: "粘贴到播放头", action: pasteClipboard },
        { label: "重复", action: duplicateSelection },
        { separator: true },
        { label: "伸缩（保持音高）…", action: stretchSelection },
        { separator: true },
        {
          label: state.selectedIds.size > 1 ? tr("删除选中的 {n} 个片段", { n: state.selectedIds.size }) : tr("删除片段"),
          danger: true,
          action: deleteSelected,
        },
      ]);
    } else {
      showContextMenu(event.clientX, event.clientY, [
        { label: "导入音频", action: () => $("fileInput").click() },
        { label: "粘贴到播放头", action: pasteClipboard },
        { label: "全选（片段 + 歌词）", action: selectAllItems },
        { separator: true },
        { label: "添加音频轨", action: addTrack },
        { label: "添加歌词轨", action: addLyricLane },
        { label: "管理轨道…", action: openTracksDialog },
      ]);
    }
  });
  canvas.addEventListener("dblclick", (event) => {
    const point = pointOf(event);
    const hit = timeline.hitTest(point.x, point.y);
    if (hit && hit.type === "marker") {
      renameMarker(hit.marker);
      return;
    }
    if (hit && hit.type === "lyric") {
      if (hit.word && Array.isArray(hit.line.words) && hit.line.words.length > 1) {
        openWordEditor(hit.lane, hit.index);
        return;
      }
      editLyricLine(hit.lane, hit.index);
      return;
    }
    if (hit && hit.type === "lyricLane") {
      state.activeLyricLane = clamp(hit.lane || 0, 0, state.lyrics.lanes.length - 1);
      addLyricAt(hit.time);
      return;
    }
    if (hit && hit.type === "clip" && Array.isArray(hit.clip.envelope) && hit.clip.envelope.length) {
      addEnvelopePoint(hit.clip, hit.trackIndex, point.x, point.y);
    }
  });
  canvas.addEventListener("auxclick", (event) => event.preventDefault());
}

export function initSpectrumToggle() {
  $("btnSpectrum").addEventListener("click", () => {
    state.spectralView = !state.spectralView;
    $("btnSpectrum").classList.toggle("active", state.spectralView);
    if (!state.spectralView) {
      state.spectralSelection = null;
      spectralDrag = null;
      hideSpectralPanel();
    }
    draw();
    setStatus(state.spectralView ? "已切换到频谱视图，可在片段上框选时间与频率" : "已切换到波形视图");
  });
}
