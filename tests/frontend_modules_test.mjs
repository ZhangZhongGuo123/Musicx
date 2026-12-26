import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { createAppState } from "../static/js/app-state.js";
import { renderAssetPanel } from "../static/js/asset-panel.js";
import { eqBandStages, trackEqBands } from "../static/js/audio-spec.js";
import {
  buildWordsFromText,
  deleteLyricWord,
  fillLyricDurations,
  lyricLineDuration,
  lyricLineEnd,
  lyricWordState,
  mergeLyricWords,
  moveLyricWord,
  moveLyricWordBoundary,
  normalizeLyrics,
  normalizeLyricWords,
  setLyricLineDuration,
  setLyricLineEnd,
  shiftLyricWords,
  sortLaneLines,
  splitLyricWord,
  stampLyricWordAt,
  syncLineWords,
  tokenizeLyricText,
  updateLyricWord,
} from "../static/js/lyrics-model.js";
import { mixerStripHtml, mixerTracksFor } from "../static/js/mixer-panel.js";
import { ProjectContext } from "../static/js/project-context.js";
import { RackSession, rackSignature } from "../static/js/rack-session.js";
import {
  mergeCatalogIntoEngine,
  modelCategory,
  normalizeEngine,
  pymssNeedsDownload,
  downloadedSeparationModels,
  modelsForSeparationCategory,
  separationClipChoices,
  separationModelGroups,
  separationOutputCount,
  separationModelSpec,
  separationModelTitle,
  vocalModelsFromEngines,
} from "../static/js/separation-model.js";
import { TaskRunner } from "../static/js/task-runner.js";
import { SPECTRUM_HEIGHT, Timeline, locatorTimesOf, spectrumPreviewSize } from "../static/js/timeline.js";
import {
  beatsPerBarFor,
  formatBarsFor,
  formatBytes,
  formatDuration,
  parseBarsFor,
  parseGotoFor,
  parseSeconds,
  positionPartsFor,
  projectEndFor,
  replacePositionSegmentFor,
  secondsPerBeatFor,
  snapStepFor,
  snapTimeFor,
} from "../static/js/timeline-math.js";
import {
  eqBandCoefficients,
  eqBandResponse,
  eqBandsResponse,
  frequencyToX,
  gainToY,
  moveEqBand,
  nearestEqBand,
  spectrumColumnDb,
  xToFrequency,
} from "../static/js/track-eq.js";
import {
  isTrackHidden,
  loadCollapsedTrackIds,
  persistCollapsedTrackIds,
  subtreeTrackIds,
  toggleTrackCollapse,
} from "../static/js/track-model.js";
import { renderTrackHeadersContent } from "../static/js/track-panel.js";
import {
  APPEARANCE_EXPORT_VERSION,
  APPEARANCE_SCHEMES,
  APPEARANCE_SCHEMES_STORAGE_KEY,
  DEFAULT_ACCENT,
  DEFAULT_LYRICS_PREVIEW_STYLE,
  DEFAULT_TRACK_THEME,
  DEFAULT_UI_PREFS,
  LIGHT_BACKGROUND_MIN_OPACITY,
  LIGHT_PREVIEW_HEAD_COLOR,
  LYRICS_PREVIEW_ALIGNS,
  LYRICS_PREVIEW_LIMITS,
  LYRICS_PREVIEW_PRESETS,
  LYRICS_PREVIEW_STYLE_KEY,
  MAX_SAVED_SCHEMES,
  PANEL_BACKGROUND,
  THEME_PRESETS,
  THEME_STORAGE_KEY,
  TRACK_THEME_STORAGE_KEY,
  UI_DENSITIES,
  UI_PREFS_STORAGE_KEY,
  accentColor,
  accentRgbCss,
  accentRgba,
  appearanceSchemeFromBuiltin,
  applyLyricsPreviewStyle,
  applyTheme,
  applyUiPrefs,
  buildAppearanceExport,
  contrastInk,
  contrastRatio,
  currentThemeValue,
  hexToRgb,
  initTheme,
  isLightBackground,
  isLightColor,
  isValidHex,
  loadAppearanceSchemes,
  loadLyricsPreviewStyle,
  loadThemePreference,
  loadTrackTheme,
  loadUiPrefs,
  lyricsPreviewCssVars,
  lyricsPreviewPresetStyle,
  mixHex,
  normalizeAppearanceScheme,
  normalizeHex,
  normalizeLyricsPreviewStyle,
  normalizeTrackTheme,
  normalizeUiPrefs,
  parseAppearanceExport,
  presetForAccent,
  readableAccentText,
  relativeLuminance,
  resolveLyricsPreviewStyle,
  rgbToHex,
  saveAppearanceSchemes,
  saveLyricsPreviewStyle,
  saveThemePreference,
  saveTrackTheme,
  saveUiPrefs,
  themeFromAccent,
  themeTrackPalette,
} from "../static/js/theme.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("createAppState provides isolated default collections", () => {
  const first = createAppState();
  const second = createAppState();
  first.selectedIds.add("clip");
  first.assetMap.set("asset", {});
  assert.equal(second.selectedIds.size, 0);
  assert.equal(second.assetMap.size, 0);
  assert.equal(first.rulerUnit, "bars");
});

test("ProjectContext ignores an older sync response", async () => {
  const first = deferred();
  const second = deferred();
  const requests = [first.promise, second.promise];
  const applied = [];
  const context = new ProjectContext({
    apiClient: { getProject: () => requests.shift() },
    state: {},
    setProjectId: () => {},
    applyProject: (data, options) => applied.push({ data, options }),
  });

  const older = context.sync({ source: "older" });
  const newer = context.sync({ source: "newer" });
  second.resolve({ active_project_id: 2 });
  assert.deepEqual(await newer, { active_project_id: 2 });
  first.resolve({ active_project_id: 1 });
  assert.equal(await older, null);
  assert.deepEqual(applied.map((item) => item.data.active_project_id), [2]);
});

test("ProjectContext serializes project activation in selection order", async () => {
  const activations = new Map([[1, deferred()], [2, deferred()]]);
  let activeId = 1;
  const requestSequence = [];
  const applied = [];
  const context = new ProjectContext({
    apiClient: {
      activateProject: (id) => {
        requestSequence.push(id);
        return activations.get(id).promise.then(() => {
          activeId = id;
          return { ok: true, active_project_id: id };
        });
      },
      getProject: async () => ({ active_project_id: activeId, project: { id: activeId } }),
    },
    state: {},
    setProjectId: () => {},
    applyProject: (data) => applied.push(data.active_project_id),
  });

  const first = context.activate(1);
  const second = context.activate(2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requestSequence, [1], "第二次切换应等待第一次请求完成");

  activations.get(1).resolve({ ok: true });
  assert.equal(await first, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requestSequence, [1, 2]);

  activations.get(2).resolve({ ok: true });
  assert.equal((await second).active_project_id, 2);
  assert.equal(activeId, 2);
  assert.deepEqual(applied, [2]);
});

test("TaskRunner reports progress and returns the completed result", async () => {
  const tasks = [
    { status: "queued", message: "waiting", progress: 0 },
    { status: "running", message: "working", progress: 0.5 },
    { status: "done", message: "finished", result: { file: "mix.wav" } },
  ];
  const seen = [];
  const runner = new TaskRunner(
    { getTask: async () => tasks.shift() },
    { interval: 0, sleep: async () => {} },
  );
  const result = await runner.wait("task", (task) => seen.push(task.status));
  assert.deepEqual(result, { file: "mix.wav" });
  assert.deepEqual(seen, ["queued", "running", "done"]);
});

test("TaskRunner surfaces terminal task errors", async () => {
  const runner = new TaskRunner(
    { getTask: async () => ({ status: "error", message: "render failed" }) },
    { sleep: async () => {} },
  );
  await assert.rejects(runner.wait("task"), /render failed/);
});

test("Timeline math converts bar, time, and sample positions", () => {
  const timing = { bpm: 120, timeSig: "4/4", project: { sample_rate: 48000 } };
  assert.equal(beatsPerBarFor(timing.timeSig), 4);
  assert.equal(secondsPerBeatFor(timing.bpm), 0.5);
  assert.deepEqual(positionPartsFor(2, timing), {
    bar: 2,
    beat: 1,
    beatFraction: 0,
    samples: 96000,
    seconds: 2,
  });
  assert.equal(formatBarsFor(2.5, timing), "2.2");
  assert.equal(parseBarsFor("2.2", timing), 2.5);
  // 第三段是十六分音符（0 起始，与时间码显示一致）：2 小节 2 拍 + 2/4 拍
  assert.equal(parseBarsFor("2.2.2", timing), 2.75);
  assert.equal(parseBarsFor("1.1.0", timing), 0);
  assert.equal(parseBarsFor("2.1.3", timing), (4 + 0.75) * 0.5);
  assert.equal(parseSeconds("01:02.5"), 62.5);
  assert.equal(parseGotoFor("samples", "96,000", timing), 2);
  assert.equal(replacePositionSegmentFor(2.75, "bar", 3, timing), 4.75);
  assert.equal(replacePositionSegmentFor(2.75, "sixteenth", 3, timing), 2.875);
  assert.equal(replacePositionSegmentFor(62.345, "sec", 5, timing), 65.345);
  assert.equal(replacePositionSegmentFor(62.345, "ms", 999, timing), 62.999);
  assert.equal(replacePositionSegmentFor(1, "samples", 96000, timing), 2);
  assert.equal(formatDuration(62.9), "01:02");
  assert.equal(formatBytes(1024), "1 KB");
});

test("Timeline snapping honors free mode, beat grid, and project end", () => {
  assert.equal(snapStepFor(60), 0.25);
  assert.equal(snapTimeFor(1.23456, { free: true }), 1.235);
  assert.equal(snapTimeFor(0.7, {
    bpm: 120,
    timeSig: "4/4",
    pxPerSec: 40,
    playhead: 3,
    snapGrid: true,
  }), 0.5);
  const tracks = [
    { clips: [{ start: 2, src_in: 1, src_out: 4.5 }] },
    { clips: [{ start: 10, src_in: 0, src_out: 2.5 }] },
  ];
  assert.equal(projectEndFor(tracks), 12.5);
});

test("Track EQ model maps pointer positions and responses", () => {
  const spec = {
    freq_range: [20, 20000],
    gain_range: [-18, 18],
    q_range: [0.1, 10],
  };
  const centerFreq = Math.sqrt(20 * 20000);
  const centerX = frequencyToX(centerFreq, 400, spec);
  const band = { type: "peaking", freq: 1000, gain: 6, q: 1 };
  assert.equal(eqBandResponse(band, 1000), 6);
  assert.equal(eqBandResponse({ ...band, type: "lowshelf" }, 1000), 3);
  assert.equal(gainToY(0, 200, spec), 100);

  const centered = moveEqBand(band, centerX, 100, 400, 200, spec);
  assert.ok(Math.abs(centered.freq - centerFreq) < 1e-9);
  assert.equal(centered.gain, 0);
  assert.equal(moveEqBand(band, -1000, 12, 400, 200, spec).freq, 20);
  assert.equal(moveEqBand(band, 5000, 12, 400, 200, spec).freq, 20000);
  assert.equal(moveEqBand(band, centerX, 12, 400, 200, spec).gain, 18);
  assert.equal(moveEqBand(band, centerX, 188, 400, 200, spec).gain, -18);

  const bands = [
    { ...band, freq: 100, gain: 0 },
    { ...band, freq: 1000, gain: 0 },
    { ...band, freq: 10000, gain: 0 },
  ];
  assert.equal(
    nearestEqBand(
      bands,
      frequencyToX(900, 400, spec),
      gainToY(0, 200, spec),
      400,
      200,
      spec,
    ),
    1,
  );
});

test("Track EQ uses true biquad response and dense log-frequency spectrum", () => {
  const lowShelf = { type: "lowshelf", freq: 80, gain: 12, q: 0.7 };
  // 低架：80 Hz 以下接近 +12 dB，1 kHz 处基本回到 0 dB
  assert.ok(eqBandResponse(lowShelf, 20) > 11.8);
  assert.ok(eqBandResponse(lowShelf, 80) > 5.8 && eqBandResponse(lowShelf, 80) < 6.2);
  assert.ok(eqBandResponse(lowShelf, 1000) < 0.1);
  // 高架：12 kHz 以上接近 +6 dB，低频保持 0 dB
  const highShelf = { type: "highshelf", freq: 12000, gain: 6, q: 0.7 };
  assert.ok(eqBandResponse(highShelf, 15000) > 4.5);
  assert.ok(eqBandResponse(highShelf, 200) < 0.05);
  // 峰值：中心频率准确为增益值，Q 越大越窄
  const wide = { type: "peaking", freq: 1000, gain: 9, q: 0.7 };
  const narrow = { ...wide, q: 6 };
  assert.ok(Math.abs(eqBandResponse(narrow, 1000) - 9) < 1e-6);
  assert.ok(eqBandResponse(narrow, 2000) < eqBandResponse(wide, 2000));
  // 搁架 Q 与 Web Audio 一致地不参与计算：改 Q 不改变搁架响应
  assert.equal(
    eqBandResponse({ ...lowShelf, q: 2 }, 160),
    eqBandResponse({ ...lowShelf, q: 0.5 }, 160),
  );
  // 多段串联 = dB 相加
  assert.ok(Math.abs(
    eqBandsResponse([wide, highShelf], 12000)
    - (eqBandResponse(wide, 12000) + eqBandResponse(highShelf, 12000)),
  ) < 1e-5);
  const flatPeak = { ...wide, gain: 0 };
  assert.ok(Math.abs(eqBandResponse(flatPeak, 1000)) < 1e-6);
  assert.ok(Math.abs(eqBandResponse(flatPeak, 80)) < 1e-6);
  const peakCoeffs = eqBandCoefficients(wide, 48000);
  assert.ok(Math.hypot(peakCoeffs.b0, peakCoeffs.b1, peakCoeffs.b2) > 0);

  const highpass12 = { type: "highpass", freq: 100, slope: 12, gain: 0, q: 1 };
  const highpass24 = { ...highpass12, slope: 24 };
  assert.ok(Math.abs(eqBandResponse(highpass12, 100) + 3.0103) < 0.02);
  assert.ok(Math.abs(eqBandResponse(highpass24, 100) + 3.0103) < 0.02);
  assert.ok(eqBandResponse(highpass24, 20) < eqBandResponse(highpass12, 20));
  assert.equal(eqBandStages({ ...highpass24, slope: 48 }).length, 4);
  assert.ok(Math.abs(eqBandResponse(
    { type: "bandpass", freq: 1000, q: 2 },
    1000,
  )) < 1e-6);
  assert.ok(eqBandResponse({ type: "notch", freq: 1000, q: 2 }, 1000) < -100);
  assert.equal(eqBandResponse({ ...wide, enabled: false }, 1000), 0);
  assert.equal(moveEqBand(highpass24, 200, 20, 400, 200).gain, 0);

  const normalizedBands = trackEqBands({
    eq: [
      { type: "highpass", freq: 45, slope: 48, enabled: false },
      { type: "notch", freq: 800, q: 4 },
    ],
  });
  assert.equal(normalizedBands.length, 4);
  assert.equal(normalizedBands[0].slope, 48);
  assert.equal(normalizedBands[0].enabled, false);
  assert.equal(normalizedBands[1].type, "notch");
  assert.equal(normalizedBands[1].enabled, true);
  assert.equal(trackEqBands({ eq: normalizedBands }, { padToMax: true }).length, 8);
  assert.ok(trackEqBands({
    eq: Array.from({ length: 10 }, () => ({ type: "peaking" })),
  }).length === 8);

  // 频谱映射：48 kHz / 4096 FFT，12 个 20 Hz 以上的 bin 在 20 Hz–200 Hz 之间，低端不再空白
  const spec = { freq_range: [20, 20000], gain_range: [-18, 18], q_range: [0.1, 10] };
  const data = new Float32Array(2048).fill(-70);
  for (let bin = 1; bin < 12; bin += 1) data[bin] = -30;
  const columns = spectrumColumnDb(
    { data, sampleRate: 48000, fftSize: 4096 },
    12,
    500,
    512,
    spec,
  );
  assert.equal(columns.length, 489);
  const lowBand = columns.filter(([x]) => {
    const freq = xToFrequency(x, 512, spec);
    return freq > 40 && freq < 100;
  });
  assert.ok(lowBand.some(([, db]) => db > -40), "100 Hz 以下有频谱能量显示");
  assert.ok(columns.every(([, db]) => Number.isFinite(db)));
  assert.ok(Math.abs(xToFrequency(frequencyToX(1000, 512, spec), 512, spec) - 1000) < 1e-6);
  // 静音（-Infinity）按显示下限处理，不产生 NaN
  const silent = new Float32Array(2048).fill(-Infinity);
  const silenceCols = spectrumColumnDb(
    { data: silent, sampleRate: 48000, fftSize: 4096 },
    12,
    500,
    512,
    spec,
  );
  assert.ok(silenceCols.every(([, db]) => db === -96));
});

test("RackSession ignores an older response after a newer request starts", async () => {
  const first = deferred();
  const second = deferred();
  const calls = [first.promise, second.promise];
  const invocations = [];
  const session = new RackSession({
    apply: (...args) => {
      invocations.push(args);
      return calls.shift();
    },
    revisionSeed: 10,
    sessionId: "tab-a",
  });
  session.bind("clip", "[]", false);
  const olderSteps = [{ operation: "gain", params: { value: 1 } }];
  const newerSteps = [{ operation: "gain", params: { value: 2 } }];

  const older = session.run("clip", olderSteps);
  const newer = session.run("clip", newerSteps);
  second.resolve({ clip: { rack: newerSteps }, elapsed: 0.4 });
  assert.equal((await newer).status, "applied");
  first.resolve({ clip: { rack: olderSteps }, elapsed: 0.9 });
  assert.equal((await older).status, "ignored");
  assert.equal(session.appliedSignature, rackSignature(newerSteps));
  assert.equal(session.elapsed, 0.4);
  assert.deepEqual(invocations.map((args) => args.slice(2)), [[11, "tab-a"], [12, "tab-a"]]);
});

test("RackSession snapshots debounced steps before a clip switch", () => {
  let scheduled = null;
  const session = new RackSession({
    apply: async () => ({}),
    delay: 650,
    setTimer: (callback) => {
      scheduled = callback;
      return 1;
    },
    clearTimer: () => {},
  });
  session.bind("clip-a", "[]", false);
  const steps = [{ operation: "gain", params: { value: 1 }, bypass: false }];
  let received = null;
  session.schedule("clip-a", steps, (clipId, snapshot) => {
    received = { clipId, snapshot };
  });
  steps[0].params.value = 9;
  scheduled();
  assert.equal(received.clipId, "clip-a");
  assert.equal(received.snapshot[0].params.value, 1);
});

test("Asset panel renders the empty state and selected count", () => {
  const list = { scrollTop: 0, innerHTML: "" };
  const summaryEl = { textContent: "" };
  const countEl = { textContent: "" };
  const clearButton = { classList: { toggle() {} } };
  const state = createAppState();
  renderAssetPanel({
    state,
    list,
    summaryEl,
    countEl,
    clearButton,
    escapeHtml: (value) => String(value),
    formatDuration: (value) => String(value),
  });
  assert.match(list.innerHTML, /还没有素材/);
  assert.equal(summaryEl.textContent, "全部素材");
  assert.equal(countEl.textContent, "0 个");
});

test("Asset panel keeps remix stems and mixes as independent materials", () => {
  const list = { scrollTop: 0, innerHTML: "" };
  const summaryEl = { textContent: "" };
  const countEl = { textContent: "" };
  const clearButton = { classList: { toggle() {} } };
  const state = createAppState();
  state.assets = [
    {
      id: "source",
      name: "歌曲.wav",
      duration: 180,
      sample_rate: 48000,
      channels: 2,
      stem_role: "",
    },
    {
      id: "vocals",
      name: "歌曲_人声.wav",
      duration: 180,
      sample_rate: 48000,
      channels: 2,
      stem_role: "vocals",
    },
    {
      id: "instrumental",
      name: "歌曲_伴奏.wav",
      duration: 180,
      sample_rate: 48000,
      channels: 2,
      stem_role: "instrumental",
    },
    {
      id: "mix",
      name: "歌曲_再平衡.wav",
      duration: 180,
      sample_rate: 48000,
      channels: 2,
      stem_role: "mix",
    },
  ];
  state.assetMap = new Map(state.assets.map((asset) => [asset.id, asset]));
  state.tracks = [{
    id: "track",
    clips: [{
      id: "clip",
      asset_id: "mix",
      remix: {
        id: "remix",
        source_asset_id: "source",
        mix_asset_id: "mix",
        gains: { vocals: 0.7, instrumental: 1 },
        stems: [
          { stem: "vocals", label: "人声", asset_id: "vocals", name: "歌曲_人声.wav" },
          {
            stem: "instrumental",
            label: "伴奏",
            asset_id: "instrumental",
            name: "歌曲_伴奏.wav",
          },
        ],
      },
    }],
  }];

  renderAssetPanel({
    state,
    list,
    summaryEl,
    countEl,
    clearButton,
    escapeHtml: (value) => String(value),
    formatDuration: (value) => String(value),
  });

  for (const id of ["source", "vocals", "instrumental", "mix"]) {
    assert.match(list.innerHTML, new RegExp(`data-id="${id}"`));
  }
  // 再平衡分轨与混音素材都折叠在来源素材下面，带展开箭头与数量标记
  assert.match(list.innerHTML, /asset-group-block/);
  assert.match(list.innerHTML, /asset-stems/);
  assert.match(list.innerHTML, /data-expand="source"/);
  assert.match(list.innerHTML, /3 子素材/);
  assert.match(list.innerHTML, /人声/);
  assert.match(list.innerHTML, /再平衡 70%/);
  assert.match(list.innerHTML, /双击插入/);
  assert.equal(countEl.textContent, "4 个");

  // 收起后只保留来源素材行，子素材全部隐藏；计数仍按全部素材
  state.collapsedAssets.add("source");
  renderAssetPanel({
    state,
    list,
    summaryEl,
    countEl,
    clearButton,
    escapeHtml: (value) => String(value),
    formatDuration: (value) => String(value),
  });
  assert.match(list.innerHTML, /data-id="source"/);
  assert.doesNotMatch(list.innerHTML, /data-id="vocals"|data-id="mix"/);
  assert.match(list.innerHTML, /data-expand="source"/);
  assert.equal(countEl.textContent, "4 个");
});

test("Asset panel nests separated stems by parent_asset_id and expands search hits", () => {
  const list = { scrollTop: 0, innerHTML: "" };
  const countEl = { textContent: "" };
  const state = createAppState();
  state.assets = [
    { id: "song", name: "song.wav", duration: 120, sample_rate: 48000, channels: 2, stem_role: "", parent_asset_id: "" },
    { id: "vocals", name: "song_vocals.wav", duration: 120, sample_rate: 48000, channels: 2, stem_role: "vocals", parent_asset_id: "song" },
    { id: "lead", name: "song_lead.wav", duration: 120, sample_rate: 48000, channels: 2, stem_role: "lead", parent_asset_id: "vocals" },
    { id: "backing", name: "song_backing.wav", duration: 120, sample_rate: 48000, channels: 2, stem_role: "backing", parent_asset_id: "vocals" },
  ];
  state.assetMap = new Map(state.assets.map((asset) => [asset.id, asset]));
  state.tracks = [];
  const render = () => renderAssetPanel({
    state,
    list,
    summaryEl: { textContent: "" },
    countEl,
    clearButton: { classList: { toggle() {} } },
    escapeHtml: (value) => String(value),
    formatDuration: (value) => String(value),
  });

  render();
  assert.match(list.innerHTML, /data-expand="song"/);
  assert.match(list.innerHTML, /data-expand="vocals"/);
  assert.match(list.innerHTML, /data-id="lead"/);
  assert.match(list.innerHTML, /data-id="backing"/);
  assert.equal(countEl.textContent, "4 个");

  // 折叠来源素材：整个子树都不渲染
  state.collapsedAssets.add("song");
  render();
  assert.doesNotMatch(list.innerHTML, /data-id="vocals"|data-id="lead"|data-id="backing"/);

  // 只折叠人声分组：主唱/和声隐藏，但来源下的“人声”仍显示
  state.collapsedAssets = new Set(["vocals"]);
  render();
  assert.match(list.innerHTML, /data-id="vocals"/);
  assert.doesNotMatch(list.innerHTML, /data-id="lead"|data-id="backing"/);

  // 搜索子素材时自动展开祖先分支，且只保留命中分支
  state.assetFilter = "主唱";
  render();
  assert.match(list.innerHTML, /data-id="song"/);
  assert.match(list.innerHTML, /data-id="vocals"/);
  assert.match(list.innerHTML, /data-id="lead"/);
  assert.doesNotMatch(list.innerHTML, /data-id="backing"/);
});

test("Asset panel shows stems from multiple remixes of the same source", () => {
  const list = { scrollTop: 0, innerHTML: "" };
  const state = createAppState();
  state.assets = [
    {
      id: "source",
      name: "song.wav",
      duration: 30,
      sample_rate: 48000,
      channels: 2,
      stem_role: "",
    },
    {
      id: "vocals-a",
      name: "song_vocals_a.wav",
      duration: 30,
      sample_rate: 48000,
      channels: 2,
      stem_role: "vocals",
    },
    {
      id: "drums-b",
      name: "song_drums_b.wav",
      duration: 30,
      sample_rate: 48000,
      channels: 2,
      stem_role: "drums",
    },
    {
      id: "mix-a",
      name: "song_remix_a.wav",
      duration: 30,
      sample_rate: 48000,
      channels: 2,
      stem_role: "mix",
    },
    {
      id: "mix-b",
      name: "song_remix_b.wav",
      duration: 30,
      sample_rate: 48000,
      channels: 2,
      stem_role: "mix",
    },
  ];
  state.assetMap = new Map(state.assets.map((asset) => [asset.id, asset]));
  state.tracks = [{
    id: "track",
    clips: [
      {
        id: "clip-a",
        asset_id: "mix-a",
        remix: {
          id: "remix-a",
          source_asset_id: "source",
          mix_asset_id: "mix-a",
          gains: { vocals: 0.6 },
          stems: [{ stem: "vocals", label: "人声", asset_id: "vocals-a" }],
        },
      },
      {
        id: "clip-b",
        asset_id: "mix-b",
        remix: {
          id: "remix-b",
          source_asset_id: "source",
          mix_asset_id: "mix-b",
          gains: { drums: 0.8 },
          stems: [{ stem: "drums", label: "鼓", asset_id: "drums-b" }],
        },
      },
    ],
  }];

  renderAssetPanel({
    state,
    list,
    summaryEl: { textContent: "" },
    countEl: { textContent: "" },
    clearButton: { classList: { toggle() {} } },
    escapeHtml: (value) => String(value),
    formatDuration: (value) => String(value),
  });

  assert.match(list.innerHTML, /data-id="source"/);
  assert.match(list.innerHTML, /data-id="vocals-a"/);
  assert.match(list.innerHTML, /data-id="drums-b"/);
  assert.match(list.innerHTML, /data-id="mix-a"/);
  assert.match(list.innerHTML, /data-id="mix-b"/);
  assert.match(list.innerHTML, /再平衡 60%/);
  assert.match(list.innerHTML, /再平衡 80%/);
});

test("Asset panel searches separated stem roles by their visible labels", () => {
  const list = { scrollTop: 0, innerHTML: "" };
  const state = createAppState();
  state.assets = [{
    id: "stem",
    name: "track_2.wav",
    duration: 30,
    sample_rate: 48000,
    channels: 2,
    stem_role: "drums",
  }];
  state.assetMap = new Map([[state.assets[0].id, state.assets[0]]]);
  state.assetFilter = "鼓";

  renderAssetPanel({
    state,
    list,
    summaryEl: { textContent: "" },
    countEl: { textContent: "" },
    clearButton: { classList: { toggle() {} } },
    escapeHtml: (value) => String(value),
    formatDuration: (value) => String(value),
  });

  assert.match(list.innerHTML, /data-id="stem"/);
  assert.match(list.innerHTML, /asset-tag">鼓/);
});

test("Track model resolves nested subtrees and hidden descendants", () => {
  const tracks = [
    { id: "parent", parent_id: "" },
    { id: "child", parent_id: "parent" },
    { id: "grandchild", parent_id: "child" },
    { id: "other", parent_id: "" },
  ];
  assert.deepEqual([...subtreeTrackIds(tracks, "parent")], [
    "parent",
    "child",
    "grandchild",
  ]);
  assert.equal(isTrackHidden(tracks, new Set(["parent"]), tracks[1]), true);
  assert.equal(isTrackHidden(tracks, new Set(["parent"]), tracks[2]), true);
  assert.equal(isTrackHidden(tracks, new Set(["parent"]), tracks[3]), false);
  assert.equal(isTrackHidden(tracks, new Set(["child"]), tracks[1]), false);
});

test("Track collapse state persists only valid parent tracks", () => {
  const tracks = [
    { id: "parent", parent_id: "" },
    { id: "child", parent_id: "parent" },
    { id: "leaf", parent_id: "parent" },
    { id: "other", parent_id: "" },
  ];
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
  persistCollapsedTrackIds(7, new Set(["parent", "leaf", "missing"]), storage);
  assert.deepEqual([...loadCollapsedTrackIds(7, tracks, storage)], ["parent"]);

  const toggled = toggleTrackCollapse(tracks, new Set(["parent"]), "parent");
  assert.equal(toggled.collapsed, false);
  assert.equal(toggled.descendantCount, 2);
  assert.deepEqual([...toggled.hiddenTrackIds], ["child", "leaf"]);
});

test("Track headers hide collapsed descendants and escape track text", () => {
  const state = createAppState();
  state.lyrics.lanes = [{
    name: "<原文>",
    kind: "original",
    lines: [{ text: "one" }, { text: "two" }],
  }];
  state.tracks = [
    {
      id: "parent",
      parent_id: "",
      name: "<主轨>",
      clips: [],
      volume: 1,
      muted: false,
      solo: false,
    },
    {
      id: "child",
      parent_id: "parent",
      name: "子轨",
      clips: [{ id: "clip" }],
      volume: 1,
      muted: false,
      solo: false,
    },
  ];
  state.collapsedTracks = new Set(["parent"]);
  const escapeHtml = (value) => String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const html = renderTrackHeadersContent({
    state,
    escapeHtml,
    lyricKindNames: { original: "原文" },
  });
  assert.match(html, /&lt;主轨&gt;/);
  assert.match(html, /&lt;原文&gt;/);
  assert.match(html, /展开 1 条子轨/);
  assert.doesNotMatch(html, /data-track="child"/);
});

test("Mixer only includes tracks that contain clips", () => {
  const state = createAppState();
  const active = { id: "active", clips: [{ id: "clip" }] };
  const empty = { id: "empty", clips: [] };
  state.tracks = [active, empty];
  assert.deepEqual(mixerTracksFor(state).map((track) => track.id), ["active"]);
  assert.deepEqual(mixerTracksFor({}), []);
});

test("Mixer strip renders escaped metadata and mute/solo state", () => {
  const escapeHtml = (value) => String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  const html = mixerStripHtml({
    id: "track-1",
    name: "Lead <A&B>",
    clips: [{ id: "one" }, { id: "two" }],
    volume: 1.25,
    muted: true,
    solo: true,
  }, "#22d3ee", escapeHtml);
  assert.match(html, /class="mixer-strip muted soloed"/);
  assert.match(html, /data-track="track-1"/);
  assert.match(html, /title="Lead &lt;A&amp;B&gt;"/);
  assert.match(html, />Lead &lt;A&amp;B&gt;<\/span>/);
  assert.match(html, />2 片段<\/span>/);
  assert.match(html, /max="150" step="1" value="125"/);
  assert.match(html, /class="th-btn on" data-mix="solo"/);
  assert.match(html, /class="th-btn on" data-mix="mute"/);
});

test("Lyrics model normalizes legacy lines and preserves explicit timings", () => {
  const legacy = normalizeLyrics({
    title: "legacy",
    lines: [{ time: 1, text: "one", end: 2.5 }],
  });
  assert.equal(legacy.lanes.length, 1);
  assert.equal(legacy.lanes[0].name, "歌词");
  assert.equal(legacy.lines[0].duration, undefined);
  assert.equal(legacy.lines[0].end, 2.5);

  const multiLane = normalizeLyrics({
    lanes: [{
      kind: "translation",
      lines: [{ time: 2, text: "two", duration: 1.25, end: 3.25 }],
    }],
  });
  assert.equal(multiLane.lanes[0].name, "翻译");
  assert.equal(multiLane.lanes[0].lines[0].duration, 1.25);
  assert.equal(multiLane.lanes[0].lines[0].end, 3.25);
});

test("Lyrics duration prefers explicit values and falls back to next line", () => {
  const lane = { offset_ms: 0 };
  const lines = [
    { time: 1, text: "manual", duration: 1.5 },
    { time: 3, text: "end", end: 4.25 },
    { time: 6, text: "auto" },
    { time: 8, text: "manual again", duration: 0.5 },
    { time: 12, text: "last" },
  ];
  assert.equal(lyricLineEnd(lane, lines, 0), 2.5);
  assert.equal(lyricLineEnd(lane, lines, 1), 4.25);
  assert.equal(lyricLineEnd(lane, lines, 2), 8);
  assert.equal(lyricLineDuration(lane, lines, 3), 0.5);
  assert.equal(lyricLineEnd(lane, lines, 4), 16);
});

test("Lyrics helpers fill, clamp, and sort lines", () => {
  const lane = {
    lines: [
      { time: 5, text: "late" },
      { time: 1, text: "kept", duration: 1.5, end: 2.5 },
      { time: 3, text: "middle" },
    ],
  };
  assert.equal(fillLyricDurations(lane), 2);
  assert.equal(lane.lines[2].duration, 4);
  setLyricLineDuration(lane, lane.lines, 0, 0.01);
  assert.equal(lane.lines[0].duration, 0.1);
  setLyricLineEnd(lane, lane.lines, 0, 0);
  assert.equal(lane.lines[0].end, 5.1);
  sortLaneLines(lane);
  assert.deepEqual(lane.lines.map((line) => line.time), [1, 3, 5]);
});

test("Separation catalog merge deduplicates extensions and enriches built-ins", () => {
  const engine = {
    models: [
      { id: "UVR-DeNoise-Lite", label: "去噪 · 修复", size: 0 },
      { id: "shared.ckpt", label: "Shared", cached: false },
    ],
  };
  const count = mergeCatalogIntoEngine(engine, {
    models: [
      { id: "uvr-denoise-lite.pth", size: 321, cached: true, reused_from: "local-cache" },
      {
        id: "SHARED.onnx",
        label: "duplicate",
        group: "通用源分离",
        arch: "bs_roformer",
        method: "mdx",
        stems: ["vocals"],
      },
      {
        id: "extra.bin",
        label: "Extra",
        group: "更多模型",
        cached: false,
        size: 654,
        stems: ["vocals", "drums"],
      },
      { id: "blocked.pth", supported: false },
    ],
  });
  assert.equal(count, 3);
  assert.deepEqual(engine.models.map((model) => model.id), [
    "UVR-DeNoise-Lite",
    "shared.ckpt",
    "extra.bin",
  ]);
  assert.equal(engine.models[0].size, 321);
  assert.equal(engine.models[0].cached, true);
  assert.equal(engine.models[0].reused_from, "local-cache");
  assert.equal(engine.models[1].cached, false);
  assert.equal(engine.models[1].group, "通用源分离");
  assert.equal(engine.models[1].arch, "bs_roformer");
  assert.equal(engine.models[1].method, "mdx");
  assert.deepEqual(engine.models[1].stems, ["vocals"]);
  assert.deepEqual(engine.models[1].target_stems, ["vocals"]);
  assert.equal(engine.models[2].size, 654);
  assert.deepEqual(engine.models[2].stems, ["vocals", "drums"]);
});

test("Separation model groups move downloaded models ahead and retain subgroups", () => {
  const models = [
    { id: "htdemucs", label: "Demucs · 快速", cached: true },
    { id: "htdemucs_ft", label: "Demucs FT · 精细", cached: false },
    { id: "htdemucs_6s", label: "Demucs 6S · 六轨", reused_from: "cache" },
  ];
  const groups = separationModelGroups("demucs", models);
  assert.deepEqual(groups.map((group) => group.title), ["已下载", "推荐"]);
  assert.deepEqual(groups[0].models.map((model) => model.id), [
    "htdemucs",
    "htdemucs_6s",
  ]);
  assert.equal(groups[0].downloaded, true);
  assert.equal(groups[0].subgroups.get(models[0]), "推荐");
  assert.equal(groups[0].subgroups.get(models[2]), "多轨");
  assert.deepEqual(groups[1].models.map((model) => model.id), ["htdemucs_ft"]);
});

test("Downloaded model selection includes cached and reused local models only", () => {
  const models = [
    { id: "cached", cached: true },
    { id: "reused", reused_from: "local-cache" },
    { id: "pending", cached: false },
  ];
  assert.deepEqual(
    downloadedSeparationModels(models).map((model) => model.id),
    ["cached", "reused"],
  );
  assert.deepEqual(downloadedSeparationModels(null), []);
});

test("Vocal/accompaniment and instrumental categories only include compatible models", () => {
  const models = [
    { id: "pair", label: "BS-RoFormer · 人声/伴奏", group: "人声 / 伴奏", stems: 2 },
    { id: "pair-2track", label: "BS-RoFormer · 2轨 人声/伴奏", group: "人声 / 伴奏", stems: 2 },
    { id: "htdemucs", label: "htdemucs · 4 轨", desc: "vocal / drums / bass / other" },
    { id: "htdemucs_6s", label: "htdemucs_6s · 6 轨" },
    { id: "drum", label: "Kuielab Drums · 鼓/非鼓", group: "多轨 / 分乐器", stems: 2 },
    { id: "vocal-other", label: "MelBand Vocals · 人声/其他", group: "高精度 RoFormer", stems: 2 },
    { id: "karaoke", label: "Karaoke 6", group: "卡拉 OK", stems: 2 },
    { id: "pymss-vocal", label: "PyMSS vocal target", group: "人声提取", engine: "pymss" },
    { id: "pymss-instrumental", label: "PyMSS instrumental target", group: "伴奏/无人声提取", engine: "pymss" },
    { id: "pymss-mvsep", label: "MVSep 53 轨", group: "MVSep 53 轨分离", engine: "pymss" },
    { id: "unknown", label: "Unknown source model", group: "其他", engine: "pymss" },
    { id: "generic-vocal", label: "generic vocals", group: "通用源分离", target_stems: ["vocals"], engine: "pymss" },
    { id: "generic-drums", label: "generic drums", group: "通用源分离", target_stems: ["drums"], engine: "pymss" },
    { id: "audio-sr", label: "AudioSR Basic", group: "其他", arch: "AudioSR", engine: "uvr" },
    { id: "noise-instrumental", label: "instrumental noise", group: "降噪 / 去混响", target_stems: ["instrumental"] },
  ];
  assert.deepEqual(
    modelsForSeparationCategory(models, "separate").map((model) => model.id),
    ["pair", "pair-2track", "vocal-other", "pymss-vocal", "pymss-instrumental", "unknown", "generic-vocal"],
  );
  assert.deepEqual(
    modelsForSeparationCategory(models, "instrumental").map((model) => model.id),
    ["htdemucs", "htdemucs_6s", "drum", "pymss-mvsep", "unknown", "generic-drums"],
  );
  assert.equal(
    modelsForSeparationCategory(models, "instrumental").find((model) => model.id === "unknown").group,
    "其他",
  );
  assert.equal(modelsForSeparationCategory(models, "separate").some((model) => model.id === "audio-sr"), false);
  assert.deepEqual(modelsForSeparationCategory(models, "vocals"), []);
});

test("PyMSS download check only flags uncached selected catalog models", () => {
  const statuses = {
    pymss: {
      models: [
        { id: "cached", cached: true },
        { id: "reused", reused_from: "other" },
        { id: "download", cached: false },
      ],
    },
  };
  assert.equal(pymssNeedsDownload("pymss", "cached", statuses), false);
  assert.equal(pymssNeedsDownload("pymss", "reused", statuses), false);
  assert.equal(pymssNeedsDownload("pymss", "download", statuses), true);
  assert.equal(pymssNeedsDownload("pymss", "missing", statuses), false);
  assert.equal(pymssNeedsDownload("uvr", "download", statuses), false);
});

test("Separation helpers normalize engines and flatten clip choices", () => {
  assert.equal(normalizeEngine("uvr"), "uvr");
  assert.equal(normalizeEngine("unknown"), "demucs");
  assert.equal(
    separationModelTitle({ label: "RoFormer · 高精度 · 人声" }),
    "RoFormer",
  );
  assert.equal(
    separationModelSpec({ label: "RoFormer · 高精度 · 人声" }),
    "高精度 · 人声",
  );
  const tracks = [
    { id: "track-a", clips: [{ id: "clip-a" }] },
    { id: "track-b", clips: [] },
    { id: "track-c", clips: [{ id: "clip-c" }] },
  ];
  assert.deepEqual(
    separationClipChoices(tracks).map(({ clip, track }) => [clip.id, track.id]),
    [["clip-a", "track-a"], ["clip-c", "track-c"]],
  );
});

test("Separation output count uses target stems rather than catalog row count", () => {
  assert.equal(separationOutputCount({ id: "vocal-model", stems: ["vocals"] }, "pymss"), 2);
  assert.equal(separationOutputCount({
    id: "harmony-model",
    stems: ["alto/bass/soprano/tenor"],
    target_stems: ["alto/bass/soprano/tenor"],
  }, "pymss"), 4);
  assert.equal(separationOutputCount({ id: "mvsep", label: "MVSep 53 stems" }, "pymss"), 53);
  assert.equal(separationOutputCount({ id: "htdemucs_6s" }, "demucs"), 6);
});

test("Model categories route engine catalog groups into AI categories", () => {
  // UVR 混合分组「降噪 / 去混响」按模型自身名字区分
  assert.equal(modelCategory({ group: "降噪 / 去混响", id: "UVR-DeNoise.pth", label: "UVR-DeNoise" }), "denoise");
  assert.equal(modelCategory({ group: "降噪 / 去混响", id: "UVR-DeEcho-DeReverb.pth", label: "UVR-DeEcho-DeReverb" }), "dereverb");
  assert.equal(modelCategory({ group: "降噪 / 去混响", id: "HTDemucs Similarity Extractor", label: "幻象中置" }), "separate");
  // 卡拉 OK / 和声进人声拆分
  assert.equal(modelCategory({ group: "卡拉 OK / 主唱和声", id: "VR Arch Single Model v5: 5_HP-Karaoke-UVR", label: "5_HP-Karaoke-UVR" }), "vocals");
  assert.equal(modelCategory({ group: "卡拉OK/和声", id: "bs_karaoke_gabox_IS.ckpt", label: "bs_karaoke" }), "vocals");
  // PyMSS 的去混响 / 降噪 / 修复 / 和多轨分离互不混
  assert.equal(modelCategory({ group: "去混响", id: "dereverb_bsroformer.ckpt", label: "dereverb" }), "dereverb");
  assert.equal(modelCategory({ group: "降噪/串音抑制", id: "kimmel_unwa_ft2_bleedless.ckpt", label: "bleedless" }), "denoise");
  assert.equal(modelCategory({ group: "音频/人声修复", id: "apollo_model.ckpt", label: "apollo_model" }), "denoise");
  assert.equal(modelCategory({ group: "伴奏/无人声提取", id: "mel_band_roformer_instrumental_fullness_noise_v4_gabox.ckpt", label: "inst" }), "separate");
  assert.equal(modelCategory({ group: "四部和声分离", id: "model_scnet_ep_36.ckpt", label: "scnet" }), "other");
  assert.equal(modelCategory({ group: "男女声/合唱分离", id: "model_chorus_bs_roformer_ep_146.ckpt", label: "chorus" }), "separate");
  assert.equal(modelCategory({ group: "人声 / 伴奏", id: "Kim Inst", label: "Kim Inst" }), "separate");
  assert.equal(modelCategory({ group: "通用源分离", id: "unknown.ckpt", target_stems: ["speech/music/sfx"] }), "other");
  assert.equal(modelCategory({ group: "其他", id: "UVR-DeNoise.pth" }), "denoise");
  assert.equal(modelCategory({ group: "其他", id: "Uncategorized source model" }), "other");
});

test("Vocal split models collect from both engine catalogs and dedupe", () => {
  const engines = {
    uvr: {
      available: true,
      models: [
        { id: "VR Arch Single Model v5: 5_HP-Karaoke-UVR", label: "5_HP", group: "卡拉 OK / 主唱和声", cached: true },
        { id: "VR Arch Single Model v5: 6_HP-Karaoke-UVR", label: "6_HP", group: "卡拉 OK / 主唱和声", cached: false },
        { id: "UVR-DeNoise.pth", label: "DeNoise", group: "降噪 / 去混响" },
      ],
    },
    pymss: {
      available: true,
      models: [
        { id: "5_HP-Karaoke-UVR.pth", label: "5_HP", group: "卡拉 OK", cached: true },
        { id: "bs_karaoke_gabox_IS.ckpt", label: "bs_karaoke", group: "卡拉OK/和声", cached: false },
        { id: "dereverb_x.ckpt", label: "dereverb", group: "去混响" },
      ],
    },
  };
  const models = vocalModelsFromEngines(engines, [{ id: "UVR_MDXNET_KARA_2.onnx", label: "MDX", cached: true }]);
  assert.deepEqual(
    models.map((model) => `${model.engine}:${model.id}`),
    [
      "uvr:VR Arch Single Model v5: 5_HP-Karaoke-UVR",
      "uvr:VR Arch Single Model v5: 6_HP-Karaoke-UVR",
      "pymss:bs_karaoke_gabox_IS.ckpt",
    ],
  );
  // 目录都为空时退回后端已知的人声拆分模型
  assert.deepEqual(
    vocalModelsFromEngines(
      { uvr: { available: true, models: [] }, pymss: { available: false, models: [] } },
      [{ id: "UVR_MDXNET_KARA_2.onnx", label: "MDX", cached: true }],
    ).map((model) => `${model.engine}:${model.id}`),
    ["uvr:UVR_MDXNET_KARA_2.onnx"],
  );
});

test("Locators always exist and default to stacked 0", () => {
  assert.deepEqual(locatorTimesOf({ loopStart: 0, loopEnd: 0 }), { left: 0, right: 0 });
  assert.deepEqual(locatorTimesOf({}), { left: 0, right: 0 });
  assert.deepEqual(locatorTimesOf({ loopStart: null, loopEnd: null }), { left: 0, right: 0 });
  assert.deepEqual(locatorTimesOf({ loopStart: 12.5, loopEnd: 30 }), { left: 12.5, right: 30 });
  assert.deepEqual(locatorTimesOf({ loopStart: -5, loopEnd: Number.NaN }), { left: 0, right: 0 });
});

// ---------------------------------------------------------------------------
// 外观主题（static/js/theme.js）与首屏引导（static/js/theme-boot.js）
// ---------------------------------------------------------------------------

// 内存版 localStorage：不依赖浏览器，也不污染真实存储
function createFakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

function createFakeStyleTarget() {
  const vars = {};
  return {
    vars,
    style: {
      setProperty(name, value) {
        vars[name] = value;
      },
    },
  };
}

// 带 classList 的假元素：验证 applyLyricsPreviewStyle 的 lp-headless 切换
function createFakeClassListTarget() {
  const target = createFakeStyleTarget();
  target.classListCalls = [];
  target.classList = {
    toggle(name, force) {
      target.classListCalls.push([name, force]);
    },
  };
  return target;
}

// 带 setAttribute 的假根节点：验证 applyUiPrefs 写入 data-density / data-motion
function createFakeAttributeTarget() {
  const attrs = {};
  return {
    attrs,
    setAttribute(name, value) {
      attrs[name] = value;
    },
  };
}

// 临时替换全局 window（loadUiPrefs 用 matchMedia 跟随系统“减少动效”），保证用例结束恢复
function withFakeWindow(windowValue, run) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = globalThis.window;
  if (windowValue === undefined) delete globalThis.window;
  else globalThis.window = windowValue;
  try {
    return run();
  } finally {
    if (hadWindow) globalThis.window = previous;
    else delete globalThis.window;
  }
}

const BOOT_SCRIPT_PATH = new URL("../static/js/theme-boot.js", import.meta.url);
const BOOT_SCRIPT_SOURCE = readFileSync(BOOT_SCRIPT_PATH, "utf8");

// 在 node:vm 沙箱里执行 classic 版 theme-boot.js：
// 它只依赖全局 localStorage、window.matchMedia 与 document.documentElement；
// 同时收集 root.style 上写入的 CSS 变量与 root.setAttribute 写入的 data-* 属性。
function runThemeBootWithAttrs(themeRaw, options = {}) {
  const vars = {};
  const attrs = {};
  const root = {
    style: {
      setProperty(name, value) {
        vars[name] = value;
      },
    },
  };
  if (!options.noSetAttribute) {
    root.setAttribute = (name, value) => {
      attrs[name] = value;
    };
  }
  const sandbox = {
    window: options.matchMedia === undefined
      ? {}
      : {
        matchMedia(query) {
          if (options.matchMedia === "throw") throw new Error("matchMedia unavailable");
          return { matches: Boolean(options.matchMedia), media: query };
        },
      },
    document: { documentElement: root },
  };
  if (!options.omitStorage) {
    const themeValue = themeRaw === undefined ? null : themeRaw;
    const uiValue = options.uiPrefs === undefined ? null : options.uiPrefs;
    sandbox.localStorage = {
      getItem(key) {
        if (options.throwOnGet) throw new Error("storage denied");
        if (key === "musicx.theme") return themeValue;
        if (key === "musicx.uiPrefs") return uiValue;
        return null;
      },
    };
  }
  vm.runInNewContext(BOOT_SCRIPT_SOURCE, sandbox);
  return { vars, attrs };
}

function runThemeBoot(themeRaw, options = {}) {
  return runThemeBootWithAttrs(themeRaw, options).vars;
}

test("normalizeHex 把 3/6 位十六进制规范化为小写 #rrggbb", () => {
  assert.equal(normalizeHex("#ABC"), "#aabbcc");
  assert.equal(normalizeHex("abc"), "#aabbcc");
  assert.equal(normalizeHex("#AABBCC"), "#aabbcc");
  assert.equal(normalizeHex("aabbcc"), "#aabbcc");
  assert.equal(normalizeHex("  #AbC  "), "#aabbcc");
  assert.equal(normalizeHex(" #22D3EE "), "#22d3ee");
  assert.equal(normalizeHex("#000000"), "#000000");
  assert.equal(normalizeHex("#FFFFFF"), "#ffffff");
  assert.equal(normalizeHex("#abc", "#ff0000"), "#aabbcc");
});

test("normalizeHex 对非法输入返回 fallback（默认 null，自定义 fallback 生效）", () => {
  for (const bad of ["red", "#12", "#12345", "#1234567", "#gggggg", "#", "", "   ", "0x123456", null, undefined, 123, 0, {}, [], true]) {
    assert.equal(normalizeHex(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
  }
  assert.equal(normalizeHex("red", "#ff0000"), "#ff0000");
  assert.equal(normalizeHex(null, "#ff0000"), "#ff0000");
  assert.equal(normalizeHex(123, "#ff0000"), "#ff0000");
  assert.equal(normalizeHex("#12345", "#ff0000"), "#ff0000");
});

test("isValidHex 只接受合法 3/6 位十六进制颜色", () => {
  for (const good of ["#abc", "abc", "#AABBCC", "aabbcc", " #22d3ee "]) {
    assert.equal(isValidHex(good), true, good);
  }
  for (const bad of ["red", "#12", "#1234", "#12345", "#1234567", "#ggg", "", null, undefined, 123]) {
    assert.equal(isValidHex(bad), false, String(bad));
  }
});

test("hexToRgb 解析通道值，非法颜色返回 null", () => {
  assert.deepEqual(hexToRgb("#22d3ee"), { r: 34, g: 211, b: 238 });
  assert.deepEqual(hexToRgb("#a78bfa"), { r: 167, g: 139, b: 250 });
  assert.deepEqual(hexToRgb("#fff"), { r: 255, g: 255, b: 255 });
  assert.deepEqual(hexToRgb("#000"), { r: 0, g: 0, b: 0 });
  assert.deepEqual(hexToRgb(" #1D4ED8 "), { r: 29, g: 78, b: 216 });
  assert.equal(hexToRgb("red"), null);
  assert.equal(hexToRgb("xyz"), null);
  assert.equal(hexToRgb("#12"), null);
  assert.equal(hexToRgb(""), null);
  assert.equal(hexToRgb(null), null);
  assert.equal(hexToRgb(123), null);
});

test("rgbToHex 四舍五入并裁剪到 0–255", () => {
  assert.equal(rgbToHex(34, 211, 238), "#22d3ee");
  assert.equal(rgbToHex(167, 139, 250), "#a78bfa");
  assert.equal(rgbToHex(0, 0, 0), "#000000");
  assert.equal(rgbToHex(255, 255, 255), "#ffffff");
  assert.equal(rgbToHex(255.6, -12, 300), "#ff00ff");
  assert.equal(rgbToHex("128", "128", "128"), "#808080");
  assert.equal(rgbToHex(Number.NaN, "oops", undefined), "#000000");
});

test("mixHex 按权重混色：0/1/0.5、越界裁剪、非法输入不崩溃", () => {
  assert.equal(mixHex("#000000", "#ffffff", 0), "#000000");
  assert.equal(mixHex("#000000", "#ffffff", 1), "#ffffff");
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mixHex("#ffffff", "#000000", 0.5), "#808080");
  assert.equal(mixHex("#000000", "#ffffff", -1), "#000000");
  assert.equal(mixHex("#000000", "#ffffff", 2), "#ffffff");
  assert.equal(mixHex("#000000", "#ffffff"), "#808080");
  assert.equal(mixHex("#000000", "#ffffff", Number.NaN), "#000000");
  // themeFromAccent 使用的两个派生权重
  assert.equal(mixHex("#a78bfa", "#ffffff", 0.35), "#c6b4fc");
  assert.equal(mixHex("#a78bfa", "#ffffff", 0.18), "#b7a0fb");
  assert.equal(mixHex("#22d3ee", "#ffffff", 0.35), "#6fe2f4");
  assert.equal(mixHex("#22d3ee", "#ffffff", 0.18), "#4adbf1");
  // 非法输入：第一个颜色非法时回落默认强调色，第二个颜色非法时返回规范化后的第一个
  assert.equal(mixHex("oops", "#ffffff", 0), DEFAULT_ACCENT);
  assert.equal(mixHex("oops", "#ffffff", 0.5), DEFAULT_ACCENT);
  assert.equal(mixHex(null, "#ffffff", 1), DEFAULT_ACCENT);
  assert.equal(mixHex("#a78bfa", "oops"), "#a78bfa");
  assert.equal(mixHex("#A78BFA", "#ffffff", "oops"), "#a78bfa");
});

test("relativeLuminance / contrastRatio / isLightColor / isLightBackground 符合 WCAG 定义", () => {
  assert.equal(relativeLuminance("#000000"), 0);
  assert.equal(relativeLuminance("#ffffff"), 1);
  assert.ok(Math.abs(relativeLuminance("#22d3ee") - 0.531) < 0.001);
  assert.ok(Math.abs(relativeLuminance("#a78bfa") - 0.3358) < 0.001);
  assert.equal(relativeLuminance("oops"), 0);
  assert.equal(relativeLuminance(null), 0);

  assert.ok(Math.abs(contrastRatio("#000000", "#ffffff") - 21) < 1e-6);
  assert.equal(contrastRatio("#000000", "#ffffff"), contrastRatio("#ffffff", "#000000"));
  assert.ok(Math.abs(contrastRatio("#22d3ee", "#07171a") - 10.14) < 0.02);
  assert.ok(Math.abs(contrastRatio("#cbd5e1", "#07171a") - 12.34) < 0.02);
  assert.equal(contrastRatio("oops", "oops"), 1);
  assert.equal(contrastRatio("#123456", "oops"), contrastRatio("#123456", "#000000"));

  assert.equal(isLightColor("#ffffff"), true);
  assert.equal(isLightColor("#f5efe6"), true);
  assert.equal(isLightColor("#22d3ee"), true);
  assert.equal(isLightColor("#a78bfa"), false);
  assert.equal(isLightColor("#0d1114"), false);
  assert.equal(isLightColor("oops"), false);

  assert.equal(isLightBackground("#f5efe6"), true);
  assert.equal(isLightBackground("#fbbf24"), true);
  assert.equal(isLightBackground("#ffffff"), true);
  assert.equal(isLightBackground("#a78bfa"), false);
  assert.equal(isLightBackground("#0d1114"), false);
  assert.equal(isLightBackground("#070b0e"), false);
  assert.equal(isLightBackground("oops"), false);
});

test("contrastInk：青蓝/琥珀/浅色用深墨，深蓝等深色用白色，且总是选对比度更高者", () => {
  for (const accent of ["#22d3ee", "#fbbf24", "#cbd5e1", "#a78bfa", "#f472b6", "#fb7185", "#fb923c", "#34d399", "#60a5fa", "#ffffff"]) {
    assert.equal(contrastInk(accent), "#07171a", `亮色 ${accent} 应使用深墨`);
  }
  for (const accent of ["#1d4ed8", "#1e40af", "#0f172a", "#7c3aed", "#000000", "#123456"]) {
    assert.equal(contrastInk(accent), "#ffffff", `深色 ${accent} 应使用白色`);
  }
  for (const accent of ["#22d3ee", "#fbbf24", "#cbd5e1", "#a78bfa", "#1d4ed8", "#1e40af", "#7c3aed", "#123456", "#000000", "#ffffff"]) {
    const ink = contrastInk(accent);
    const other = ink === "#07171a" ? "#ffffff" : "#07171a";
    assert.ok(contrastRatio(accent, ink) >= contrastRatio(accent, other), `${accent} 应选择对比度更高的文字色`);
    assert.ok(contrastRatio(accent, ink) >= 4.5, `${accent} 与 ${ink} 的对比度应至少 4.5`);
  }
  // 非法输入回落默认强调色（青蓝），因此是深墨
  assert.equal(contrastInk("not-a-color"), "#07171a");
  assert.equal(contrastInk(null), "#07171a");
});

test("themeFromAccent：预设色派生 8 个 CSS 变量与元数据", () => {
  const theme = themeFromAccent("#A78BFA");
  assert.equal(theme.accent, "#a78bfa");
  assert.equal(theme.presetId, "violet");
  assert.equal(theme.presetName, "星紫");
  assert.deepEqual(theme.rgb, { r: 167, g: 139, b: 250 });
  assert.equal(theme.rgbCss, "167, 139, 250");
  assert.equal(theme.bright, "#c6b4fc");
  assert.equal(theme.hover, "#b7a0fb");
  assert.equal(theme.ink, "#07171a");
  // 预设色本身已足够亮，文字强调色等于主题色
  assert.equal(theme.text, "#a78bfa");
  assert.equal(theme.soft, "rgba(167, 139, 250, 0.12)");
  assert.equal(theme.line, "rgba(167, 139, 250, 0.45)");
  assert.deepEqual(Object.keys(theme.vars), [
    "--accent",
    "--accent-rgb",
    "--accent-bright",
    "--accent-hover",
    "--accent-ink",
    "--accent-text",
    "--accent-soft",
    "--accent-line",
  ]);
  assert.equal(Object.keys(theme.vars).length, 8);
  assert.deepEqual(theme.vars, {
    "--accent": "#a78bfa",
    "--accent-rgb": "167, 139, 250",
    "--accent-bright": "#c6b4fc",
    "--accent-hover": "#b7a0fb",
    "--accent-ink": "#07171a",
    "--accent-text": "#a78bfa",
    "--accent-soft": "rgba(167, 139, 250, 0.12)",
    "--accent-line": "rgba(167, 139, 250, 0.45)",
  });

  const cyan = themeFromAccent("#22d3ee");
  assert.equal(cyan.presetId, "cyan");
  assert.equal(cyan.rgbCss, "34, 211, 238");
  assert.equal(cyan.soft, "rgba(34, 211, 238, 0.12)");
  assert.equal(cyan.line, "rgba(34, 211, 238, 0.45)");
  assert.equal(cyan.ink, "#07171a");
  assert.equal(cyan.text, "#22d3ee");
});

test("themeFromAccent：自定义色返回 custom，深色自动提亮文字色，非法值回落默认青蓝", () => {
  const custom = themeFromAccent("#123456");
  assert.equal(custom.accent, "#123456");
  assert.equal(custom.presetId, "custom");
  assert.equal(custom.presetName, "自定义");
  assert.equal(custom.rgbCss, "18, 52, 86");
  assert.equal(custom.ink, "#ffffff");
  assert.equal(custom.vars["--accent-ink"], "#ffffff");
  // 自定义深色直接作文字看不清：--accent-text / text 自动提亮到与 --panel 对比度 ≥ 4.5
  assert.equal(custom.text, "#71859a");
  assert.equal(custom.vars["--accent-text"], "#71859a");
  assert.ok(contrastRatio(custom.text, PANEL_BACKGROUND) >= 4.5);
  assert.equal(custom.soft, "rgba(18, 52, 86, 0.12)");
  assert.equal(custom.line, "rgba(18, 52, 86, 0.45)");

  const deepBlue = themeFromAccent("#1D4ED8");
  assert.equal(deepBlue.accent, "#1d4ed8");
  assert.equal(deepBlue.ink, "#ffffff");
  assert.equal(deepBlue.text, "#6587e4"); // 与 --panel #14181b 的对比度约 5.22
  assert.equal(deepBlue.vars["--accent-text"], "#6587e4");
  assert.ok(contrastRatio(deepBlue.text, PANEL_BACKGROUND) >= 4.5);

  const shorthand = themeFromAccent("#ABC");
  assert.equal(shorthand.accent, "#aabbcc");
  assert.equal(shorthand.presetId, "custom");
  assert.equal(shorthand.rgbCss, "170, 187, 204");
  assert.equal(shorthand.ink, "#07171a");
  assert.equal(shorthand.text, "#aabbcc"); // 本身对比度已达标，不改写

  for (const bad of ["red", "#12", null, undefined, 123, ""]) {
    const fallback = themeFromAccent(bad);
    assert.equal(fallback.accent, DEFAULT_ACCENT, String(bad));
    assert.equal(fallback.presetId, "cyan");
    assert.equal(fallback.presetName, "青蓝");
    assert.equal(fallback.rgbCss, "34, 211, 238");
    assert.equal(fallback.ink, "#07171a");
    assert.equal(fallback.text, DEFAULT_ACCENT);
    assert.equal(fallback.vars["--accent-text"], DEFAULT_ACCENT);
  }
});

test("presetForAccent 与 THEME_PRESETS 一致：9 个预设、id/accent 唯一且全部合法", () => {
  assert.equal(THEME_PRESETS.length, 9);
  assert.equal(new Set(THEME_PRESETS.map((preset) => preset.id)).size, 9);
  assert.equal(new Set(THEME_PRESETS.map((preset) => preset.accent)).size, 9);
  for (const preset of THEME_PRESETS) {
    assert.equal(isValidHex(preset.accent), true, `${preset.id} 的 accent 应合法`);
    assert.equal(normalizeHex(preset.accent), preset.accent, `${preset.id} 的 accent 应已规范化`);
    assert.equal(typeof preset.name, "string");
    assert.ok(preset.name.length > 0);
    assert.equal(presetForAccent(preset.accent), preset);
    assert.equal(presetForAccent(preset.accent.toUpperCase()), preset);
    const theme = themeFromAccent(preset.accent);
    assert.equal(theme.presetId, preset.id);
    assert.equal(theme.presetName, preset.name);
    assert.equal(theme.ink, contrastInk(preset.accent));
    assert.ok(contrastRatio(preset.accent, theme.ink) >= 4.5, `${preset.id} 的强调色与墨色对比度应至少 4.5`);
  }
  assert.equal(presetForAccent("#a78bfa").id, "violet");
  assert.equal(presetForAccent("#ABC"), null); // 规范化为 #aabbcc 后不是预设
  assert.equal(presetForAccent("nope").id, "cyan"); // 非法值回落默认强调色
  assert.equal(presetForAccent(null).id, "cyan");
  assert.equal(presetForAccent("").id, "cyan");
});

test("lyricsPreviewPresetStyle 返回五个预设的完整归一化样式（含宽度/标题栏）", () => {
  assert.equal(LYRICS_PREVIEW_PRESETS.length, 5);
  assert.deepEqual(LYRICS_PREVIEW_PRESETS.map((preset) => preset.id), ["classic", "minimal", "neon", "contrast", "paper"]);
  const expected = {
    classic: { currentSize: 20, nextSize: 13, align: "left", bold: true, showNext: true, currentColor: "auto", nextColor: "auto", background: "#0d1114", opacity: 0.94, width: 360, showTitle: true },
    minimal: { currentSize: 18, nextSize: 12, align: "left", bold: false, showNext: false, currentColor: "auto", nextColor: "auto", background: "#0d1114", opacity: 0.72, width: 320, showTitle: false },
    neon: { currentSize: 22, nextSize: 14, align: "center", bold: true, showNext: true, currentColor: "accent", nextColor: "auto", background: "#070b0e", opacity: 0.92, width: 420, showTitle: true },
    contrast: { currentSize: 26, nextSize: 15, align: "center", bold: true, showNext: true, currentColor: "#ffffff", nextColor: "#d7dee6", background: "#000000", opacity: 0.96, width: 420, showTitle: true },
    paper: { currentSize: 20, nextSize: 13, align: "left", bold: true, showNext: true, currentColor: "#1f1c18", nextColor: "#6b6259", background: "#f5efe6", opacity: 0.97, width: 380, showTitle: true },
  };
  for (const [id, values] of Object.entries(expected)) {
    assert.deepEqual(lyricsPreviewPresetStyle(id), { preset: id, ...values }, `预设 ${id}`);
  }
  // 未知 / 缺省预设回落默认经典样式
  assert.deepEqual(lyricsPreviewPresetStyle("unknown"), { preset: "classic", ...expected.classic });
  assert.deepEqual(lyricsPreviewPresetStyle(null), { preset: "classic", ...expected.classic });
  assert.deepEqual(lyricsPreviewPresetStyle(), { preset: "classic", ...expected.classic });
  // “极简”预设隐藏标题栏；其余预设显示
  assert.equal(lyricsPreviewPresetStyle("minimal").showTitle, false);
  assert.equal(lyricsPreviewPresetStyle("classic").showTitle, true);
  assert.equal(DEFAULT_LYRICS_PREVIEW_STYLE.preset, "classic");
  assert.equal(DEFAULT_LYRICS_PREVIEW_STYLE.width, 360);
  assert.equal(DEFAULT_LYRICS_PREVIEW_STYLE.showTitle, true);
  assert.equal(LYRICS_PREVIEW_ALIGNS.length, 3);
  assert.deepEqual(LYRICS_PREVIEW_ALIGNS, ["left", "center", "right"]);
  assert.deepEqual(LYRICS_PREVIEW_LIMITS.currentSize, { min: 14, max: 40, step: 1, fallback: 20 });
  assert.deepEqual(LYRICS_PREVIEW_LIMITS.nextSize, { min: 10, max: 28, step: 1, fallback: 13 });
  assert.deepEqual(LYRICS_PREVIEW_LIMITS.opacity, { min: 0.2, max: 1, step: 0.01, fallback: 0.94 });
  assert.deepEqual(LYRICS_PREVIEW_LIMITS.width, { min: 220, max: 560, step: 10, fallback: 360 });
});

test("normalizeLyricsPreviewStyle 裁剪字号/透明度/宽度并处理非法颜色与对齐", () => {
  const tooSmall = normalizeLyricsPreviewStyle({
    currentSize: 3,
    nextSize: 99,
    opacity: 0.05,
    align: "justify",
    currentColor: "red",
    nextColor: "#12",
    background: "oops",
    bold: false,
    showNext: false,
    preset: "neon",
  });
  assert.deepEqual(tooSmall, {
    preset: "neon",
    currentSize: 14,
    nextSize: 28,
    align: "left",
    bold: false,
    showNext: false,
    currentColor: "auto",
    nextColor: "auto",
    background: "#0d1114",
    opacity: 0.2,
    width: 360,
    showTitle: true,
  });

  const tooBig = normalizeLyricsPreviewStyle({
    currentSize: 99.4,
    nextSize: 1,
    opacity: 9,
    align: "center",
    currentColor: "#ABC",
    nextColor: "#AABBCC",
    background: "#F5EFE6",
    preset: "paper",
    width: 999,
    showTitle: false,
  });
  assert.deepEqual(tooBig, {
    preset: "paper",
    currentSize: 40,
    nextSize: 10,
    align: "center",
    bold: true,
    showNext: true,
    currentColor: "#aabbcc",
    nextColor: "#aabbcc",
    background: "#f5efe6",
    opacity: 1,
    width: 560,
    showTitle: false,
  });

  // 数字字符串与四舍五入（宽度 355 → 360）
  assert.deepEqual(normalizeLyricsPreviewStyle({
    currentSize: "25.6",
    nextSize: "13.4",
    opacity: "0.567",
    align: "right",
    currentColor: "accent",
    nextColor: "auto",
    background: "#123456",
    bold: false,
    showNext: false,
    preset: "custom",
    width: "355",
    showTitle: "no",
  }), {
    preset: "custom",
    currentSize: 26,
    nextSize: 13,
    align: "right",
    bold: false,
    showNext: false,
    currentColor: "accent",
    nextColor: "auto",
    background: "#123456",
    opacity: 0.57,
    width: 360,
    showTitle: true,
  });

  // 缺省值：字号 20/13、透明度 0.94、背景 #0d1114、宽度 360、显示标题栏
  const empty = normalizeLyricsPreviewStyle(null);
  assert.deepEqual(empty, {
    preset: "custom",
    currentSize: 20,
    nextSize: 13,
    align: "left",
    bold: true,
    showNext: true,
    currentColor: "auto",
    nextColor: "auto",
    background: "#0d1114",
    opacity: 0.94,
    width: 360,
    showTitle: true,
  });
  assert.deepEqual(normalizeLyricsPreviewStyle(undefined), empty);
  assert.deepEqual(normalizeLyricsPreviewStyle("classic"), empty);
  assert.deepEqual(normalizeLyricsPreviewStyle([]), empty);
  // 非法 align 一律回落 left
  for (const bad of ["justify", "LEFT", "Center", "", null, 1, undefined]) {
    assert.equal(normalizeLyricsPreviewStyle({ align: bad }).align, "left", String(bad));
  }
});

test("normalizeLyricsPreviewStyle 保留合法 preset，非法 preset 回落 custom，bold/showNext 缺省 true", () => {
  for (const good of ["classic", "minimal", "neon", "contrast", "paper", "custom"]) {
    assert.equal(normalizeLyricsPreviewStyle({ preset: good }).preset, good);
  }
  for (const bad of ["unknown", "", "Classic", "CUSTOM", "neon ", 123, null, undefined, true]) {
    assert.equal(normalizeLyricsPreviewStyle({ preset: bad }).preset, "custom", String(bad));
  }
  assert.equal(normalizeLyricsPreviewStyle({}).preset, "custom");
  // bold/showNext 缺省 true，显式 false 保留，非布尔值回落 true
  assert.equal(normalizeLyricsPreviewStyle({}).bold, true);
  assert.equal(normalizeLyricsPreviewStyle({}).showNext, true);
  assert.equal(normalizeLyricsPreviewStyle({ bold: false, showNext: false }).bold, false);
  assert.equal(normalizeLyricsPreviewStyle({ bold: false, showNext: false }).showNext, false);
  assert.equal(normalizeLyricsPreviewStyle({ bold: "no", showNext: 0 }).bold, true);
  assert.equal(normalizeLyricsPreviewStyle({ bold: "no", showNext: 0 }).showNext, true);
  // currentColor 仅识别 auto / accent / 合法 hex；nextColor 不识别 accent
  assert.equal(normalizeLyricsPreviewStyle({ currentColor: "ACCENT" }).currentColor, "accent");
  assert.equal(normalizeLyricsPreviewStyle({ currentColor: "AUTO" }).currentColor, "auto");
  assert.equal(normalizeLyricsPreviewStyle({ currentColor: "#ABC" }).currentColor, "#aabbcc");
  assert.equal(normalizeLyricsPreviewStyle({ currentColor: "notacolor" }).currentColor, "auto");
  assert.equal(normalizeLyricsPreviewStyle({ nextColor: "accent" }).nextColor, "auto");
  assert.equal(normalizeLyricsPreviewStyle({ nextColor: "#AABBCC" }).nextColor, "#aabbcc");
  assert.equal(normalizeLyricsPreviewStyle({ background: "notacolor" }).background, "#0d1114");
});

test("resolveLyricsPreviewStyle：auto/accent/自定义颜色、纸面浅色分支与霓虹光晕分支", () => {
  const accent = "#a78bfa";

  const classic = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("classic"), accent);
  assert.equal(classic.accent, accent);
  assert.equal(classic.current, "#e6edf3"); // auto → 界面文字色
  assert.equal(classic.next, "#8b98a5"); // nextColor auto → 弱化文字色
  assert.equal(classic.background, "#0d1114");
  assert.deepEqual(classic.backgroundRgb, { r: 13, g: 17, b: 20 });
  assert.equal(classic.isLight, false);
  assert.equal(classic.weight, 600);
  assert.equal(classic.borderColor, "rgba(var(--accent-rgb), 0.45)");
  assert.equal(classic.shadow, "0 16px 40px rgba(0, 0, 0, 0.5)");
  assert.equal(classic.headColor, "#8b98a5");
  assert.equal(classic.preset, "classic");

  const neon = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("neon"), accent);
  assert.equal(neon.current, accent); // currentColor = accent
  assert.equal(neon.next, "#8b98a5");
  assert.equal(neon.isLight, false);
  assert.equal(neon.borderColor, "rgba(var(--accent-rgb), 0.45)");
  assert.equal(neon.shadow, "0 16px 40px rgba(0, 0, 0, 0.55), 0 0 32px rgba(var(--accent-rgb), 0.22)");

  const paper = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("paper"), accent);
  assert.equal(paper.current, "#1f1c18");
  assert.equal(paper.next, "#6b6259");
  assert.equal(paper.isLight, true);
  assert.deepEqual(paper.backgroundRgb, { r: 245, g: 239, b: 230 });
  assert.equal(paper.borderColor, "rgba(0, 0, 0, 0.16)");
  assert.equal(paper.shadow, "0 12px 32px rgba(0, 0, 0, 0.22)");
  assert.equal(paper.headColor, LIGHT_PREVIEW_HEAD_COLOR);
  assert.equal(paper.weight, 600);

  // 霓虹 preset 但背景是浅色时，不应叠加主题色光晕
  const neonOnLight = resolveLyricsPreviewStyle({ preset: "neon", background: "#f5efe6", currentColor: "accent" }, accent);
  assert.equal(neonOnLight.isLight, true);
  assert.equal(neonOnLight.current, accent);
  assert.equal(neonOnLight.borderColor, "rgba(0, 0, 0, 0.16)");
  assert.equal(neonOnLight.shadow, "0 12px 32px rgba(0, 0, 0, 0.22)");
  assert.equal(neonOnLight.headColor, LIGHT_PREVIEW_HEAD_COLOR);

  // 自定义颜色 + 非加粗
  const custom = resolveLyricsPreviewStyle({
    currentColor: "#ff0000",
    nextColor: "#00ff00",
    background: "#000000",
    currentSize: 28,
    nextSize: 16,
    align: "right",
    bold: false,
    showNext: false,
  }, accent);
  assert.equal(custom.current, "#ff0000");
  assert.equal(custom.next, "#00ff00");
  assert.equal(custom.weight, 500);
  assert.equal(custom.isLight, false);
  assert.equal(custom.borderColor, "rgba(var(--accent-rgb), 0.45)");
  assert.equal(custom.currentSize, 28);
  assert.equal(custom.nextSize, 16);
  assert.equal(custom.align, "right");
  assert.equal(custom.showNext, false);

  // currentColor = auto 的显式分支 & 未传 accent 时使用当前主题
  assert.equal(resolveLyricsPreviewStyle({ currentColor: "auto", nextColor: "auto" }, "#22d3ee").current, "#e6edf3");
  assert.equal(resolveLyricsPreviewStyle({ currentColor: "accent" }, "#22d3ee").current, "#22d3ee");
});

test("浅色背景不透明度下限与自定义主题色光晕（深色底 + 当前句用主题色）", () => {
  // 墨纸（浅色）手动拖到 20% 时抬到下限，避免标题/下一句叠在深色界面上失去对比度
  const dimmed = normalizeLyricsPreviewStyle({
    preset: "custom",
    background: "#f5efe6",
    opacity: 0.2,
  });
  assert.equal(dimmed.opacity, LIGHT_BACKGROUND_MIN_OPACITY);
  assert.equal(
    lyricsPreviewCssVars(dimmed, "#22d3ee")["--lp-bg-alpha"],
    String(LIGHT_BACKGROUND_MIN_OPACITY),
  );
  // 深色背景仍允许 20% 的极简效果；墨纸预设本身的 0.97 不受影响
  assert.equal(normalizeLyricsPreviewStyle({ background: "#0d1114", opacity: 0.2 }).opacity, 0.2);
  assert.equal(lyricsPreviewPresetStyle("paper").opacity, 0.97);

  // 光晕跟随“深色底 + currentColor=accent”，用户改字号/透明度后 preset 变 custom 也不会消失
  const customGlow = resolveLyricsPreviewStyle({
    preset: "custom",
    background: "#0b0f12",
    currentColor: "accent",
  }, "#a78bfa");
  assert.equal(customGlow.current, "#a78bfa");
  assert.equal(
    customGlow.shadow,
    "0 16px 40px rgba(0, 0, 0, 0.55), 0 0 32px rgba(var(--accent-rgb), 0.22)",
  );
  // 浅色底即使当前句用主题色，也不叠加光晕
  const lightGlow = resolveLyricsPreviewStyle({
    preset: "custom",
    background: "#f5efe6",
    currentColor: "accent",
  }, "#a78bfa");
  assert.equal(lightGlow.shadow, "0 12px 32px rgba(0, 0, 0, 0.22)");
});

test("数值边界：null/空串回落缺省值，空对象存储回落经典样式", () => {
  const nulls = normalizeLyricsPreviewStyle({
    currentSize: null,
    nextSize: undefined,
    opacity: "",
    background: null,
  });
  assert.equal(nulls.currentSize, 20);
  assert.equal(nulls.nextSize, 13);
  assert.equal(nulls.opacity, 0.94);
  assert.equal(nulls.background, "#0d1114");
  // 显式 0 / "0" 仍按数值裁剪，不会被当成缺省
  assert.equal(normalizeLyricsPreviewStyle({ currentSize: 0 }).currentSize, 14);
  assert.equal(normalizeLyricsPreviewStyle({ opacity: 0 }).opacity, 0.2);
  assert.equal(normalizeLyricsPreviewStyle({ opacity: "0" }).opacity, 0.2);

  // 存储里是空对象/空数组/null 时等同未保存，回落经典；有字段但缺 preset 仍按 custom
  for (const raw of ["{}", "[]", "null"]) {
    const loaded = loadLyricsPreviewStyle(createFakeStorage({ [LYRICS_PREVIEW_STYLE_KEY]: raw }));
    assert.deepEqual(loaded, { ...DEFAULT_LYRICS_PREVIEW_STYLE });
  }
  const legacy = loadLyricsPreviewStyle(createFakeStorage({
    [LYRICS_PREVIEW_STYLE_KEY]: JSON.stringify({ currentSize: 24 }),
  }));
  assert.equal(legacy.preset, "custom");
  assert.equal(legacy.currentSize, 24);
});

test("lyricsPreviewCssVars 生成浮窗所需的全部 CSS 变量（px / rgba / display / text-align / width）", () => {
  const accent = "#a78bfa";

  const paperVars = lyricsPreviewCssVars(lyricsPreviewPresetStyle("paper"), accent);
  assert.deepEqual(paperVars, {
    "--lp-current-size": "20px",
    "--lp-next-size": "13px",
    "--lp-current-color": "#1f1c18",
    "--lp-next-color": "#6b6259",
    "--lp-bg-rgb": "245, 239, 230",
    "--lp-bg-alpha": "0.97",
    "--lp-border-color": "rgba(0, 0, 0, 0.16)",
    "--lp-shadow": "0 12px 32px rgba(0, 0, 0, 0.22)",
    "--lp-head-color": LIGHT_PREVIEW_HEAD_COLOR,
    "--lp-align": "left",
    "--lp-weight": "600",
    "--lp-next-display": "block",
    "--lp-width": "380px",
  });
  assert.equal(Object.keys(paperVars).length, 13);

  const classicVars = lyricsPreviewCssVars(lyricsPreviewPresetStyle("classic"), accent);
  assert.equal(classicVars["--lp-current-size"], "20px");
  assert.equal(classicVars["--lp-next-size"], "13px");
  assert.equal(classicVars["--lp-current-color"], "#e6edf3");
  assert.equal(classicVars["--lp-next-color"], "#8b98a5");
  assert.equal(classicVars["--lp-bg-rgb"], "13, 17, 20");
  assert.equal(classicVars["--lp-bg-alpha"], "0.94");
  assert.equal(classicVars["--lp-border-color"], "rgba(var(--accent-rgb), 0.45)");
  assert.equal(classicVars["--lp-shadow"], "0 16px 40px rgba(0, 0, 0, 0.5)");
  assert.equal(classicVars["--lp-head-color"], "#8b98a5");
  assert.equal(classicVars["--lp-align"], "left");
  assert.equal(classicVars["--lp-weight"], "600");
  assert.equal(classicVars["--lp-next-display"], "block");
  assert.equal(classicVars["--lp-width"], "360px");

  const minimalVars = lyricsPreviewCssVars(lyricsPreviewPresetStyle("minimal"), accent);
  assert.equal(minimalVars["--lp-current-size"], "18px");
  assert.equal(minimalVars["--lp-next-size"], "12px");
  assert.equal(minimalVars["--lp-weight"], "500");
  assert.equal(minimalVars["--lp-next-display"], "none");
  assert.equal(minimalVars["--lp-bg-alpha"], "0.72");
  assert.equal(minimalVars["--lp-width"], "320px");

  const neonVars = lyricsPreviewCssVars(lyricsPreviewPresetStyle("neon"), accent);
  assert.equal(neonVars["--lp-current-color"], accent);
  assert.equal(neonVars["--lp-align"], "center");
  assert.equal(neonVars["--lp-shadow"], "0 16px 40px rgba(0, 0, 0, 0.55), 0 0 32px rgba(var(--accent-rgb), 0.22)");
  assert.equal(neonVars["--lp-width"], "420px");

  const customVars = lyricsPreviewCssVars({
    currentColor: "#ff0000",
    nextColor: "#00ff00",
    background: "#102030",
    currentSize: 30,
    nextSize: 18,
    bold: false,
    align: "right",
    showNext: false,
    width: 500,
  }, accent);
  assert.equal(customVars["--lp-current-size"], "30px");
  assert.equal(customVars["--lp-next-size"], "18px");
  assert.equal(customVars["--lp-current-color"], "#ff0000");
  assert.equal(customVars["--lp-next-color"], "#00ff00");
  assert.equal(customVars["--lp-bg-rgb"], "16, 32, 48");
  assert.equal(customVars["--lp-align"], "right");
  assert.equal(customVars["--lp-weight"], "500");
  assert.equal(customVars["--lp-next-display"], "none");
  assert.equal(customVars["--lp-width"], "500px");
});

test("applyLyricsPreviewStyle 写入变量与 lp-headless，支持 elements 选项且无 document 不崩溃", () => {
  const accent = "#a78bfa";
  const elementA = createFakeClassListTarget();
  const elementB = createFakeClassListTarget();
  const sentinel = createFakeClassListTarget();
  const fakeDoc = {
    documentElement: createFakeStyleTarget(),
    getElementById() {
      return sentinel;
    },
  };
  const style = lyricsPreviewPresetStyle("minimal");
  const returned = applyLyricsPreviewStyle(style, {
    accent,
    elements: [elementA, elementB],
    document: fakeDoc,
    persist: false,
  });
  assert.equal(returned.preset, "minimal");
  const expectedVars = lyricsPreviewCssVars(style, accent);
  assert.deepEqual(elementA.vars, expectedVars);
  assert.deepEqual(elementB.vars, expectedVars);
  assert.equal(expectedVars["--lp-width"], "320px");
  // “极简”预设 showTitle=false → 两个元素都切到 lp-headless
  assert.deepEqual(elementA.classListCalls, [["lp-headless", true]]);
  assert.deepEqual(elementB.classListCalls, [["lp-headless", true]]);
  // 传了 elements 时不应再去写 document.getElementById 的节点
  assert.deepEqual(sentinel.vars, {});
  assert.deepEqual(sentinel.classListCalls, []);
  assert.deepEqual(fakeDoc.documentElement.vars, {});

  // showTitle=true → 移除 lp-headless
  const elementTitled = createFakeClassListTarget();
  applyLyricsPreviewStyle(lyricsPreviewPresetStyle("classic"), {
    accent,
    elements: [elementTitled],
    persist: false,
  });
  assert.deepEqual(elementTitled.classListCalls, [["lp-headless", false]]);
  assert.equal(elementTitled.vars["--lp-width"], "360px");

  // 非法/空元素直接跳过；只有 style 没有 classList 的假元素也不崩溃（跳过 class 切换）
  const elementC = createFakeStyleTarget();
  assert.doesNotThrow(() => applyLyricsPreviewStyle(style, {
    accent,
    persist: false,
    elements: [null, undefined, {}, { style: {} }, elementC],
  }));
  assert.deepEqual(elementC.vars, expectedVars);
  assert.equal("classList" in elementC, false);

  // 不传 document、不传 elements：Node 无 DOM 环境下也不崩溃
  assert.doesNotThrow(() => applyLyricsPreviewStyle(lyricsPreviewPresetStyle("classic"), { accent, persist: false }));
  assert.doesNotThrow(() => applyLyricsPreviewStyle(lyricsPreviewPresetStyle("classic"), { accent }));

  // 默认持久化：写回归一化后的完整样式（12 键，含 width/showTitle）
  const store = createFakeStorage();
  const persisted = applyLyricsPreviewStyle({
    preset: "neon",
    currentSize: 999,
    nextSize: 1,
    opacity: 0,
    align: "bogus",
    currentColor: "red",
    nextColor: "red",
    background: "oops",
    width: 999,
    showTitle: false,
  }, { accent, elements: [], storage: store });
  assert.equal(store.data.has(LYRICS_PREVIEW_STYLE_KEY), true);
  assert.deepEqual(JSON.parse(store.data.get(LYRICS_PREVIEW_STYLE_KEY)), {
    preset: "neon",
    currentSize: 40,
    nextSize: 10,
    align: "left",
    bold: true,
    showNext: true,
    currentColor: "auto",
    nextColor: "auto",
    background: "#0d1114",
    opacity: 0.2,
    width: 560,
    showTitle: false,
  });
  assert.equal(persisted.currentSize, 40);
  assert.equal(persisted.align, "left");
  assert.equal(persisted.opacity, 0.2);
  assert.equal(persisted.width, 560);
  assert.equal(persisted.showTitle, false);
  assert.equal(Object.keys(persisted).length, 12);

  // persist: false 不写存储
  const quietStore = createFakeStorage();
  applyLyricsPreviewStyle(lyricsPreviewPresetStyle("paper"), { accent, elements: [], storage: quietStore, persist: false });
  assert.equal(quietStore.data.size, 0);
});

test("loadThemePreference / saveThemePreference：读写 musicx.theme，损坏数据与非法值回落默认", () => {
  assert.equal(THEME_STORAGE_KEY, "musicx.theme");
  assert.equal(loadThemePreference(createFakeStorage()).accent, DEFAULT_ACCENT);
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: JSON.stringify({ accent: "#A78BFA" }),
  })), { accent: "#a78bfa" });
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: JSON.stringify({ accent: "#ABC" }),
  })), { accent: "#aabbcc" });
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: JSON.stringify({ accent: "red" }),
  })), { accent: DEFAULT_ACCENT });
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: JSON.stringify({ accent: 123 }),
  })), { accent: DEFAULT_ACCENT });
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: JSON.stringify({}),
  })), { accent: DEFAULT_ACCENT });
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: "{broken",
  })), { accent: DEFAULT_ACCENT });
  assert.deepEqual(loadThemePreference(createFakeStorage({
    [THEME_STORAGE_KEY]: "null",
  })), { accent: DEFAULT_ACCENT });
  // getItem 抛错（隐私模式）时回落默认
  assert.deepEqual(loadThemePreference({ getItem() { throw new Error("storage denied"); } }), { accent: DEFAULT_ACCENT });

  const store = createFakeStorage();
  assert.equal(saveThemePreference("#A78BFA", store), "#a78bfa");
  assert.equal(store.data.get(THEME_STORAGE_KEY), JSON.stringify({ accent: "#a78bfa" }));
  assert.equal(saveThemePreference("red", store), DEFAULT_ACCENT);
  assert.equal(store.data.get(THEME_STORAGE_KEY), JSON.stringify({ accent: DEFAULT_ACCENT }));
  assert.equal(saveThemePreference("#ABC", store), "#aabbcc");
  assert.equal(store.data.get(THEME_STORAGE_KEY), JSON.stringify({ accent: "#aabbcc" }));
  // setItem 抛错（配额/隐私模式）时返回归一化值且不抛错
  const failing = { getItem() { return null; }, setItem() { throw new Error("quota exceeded"); } };
  assert.equal(saveThemePreference("#123456", failing), "#123456");
});

test("loadLyricsPreviewStyle / saveLyricsPreviewStyle：读写完整样式并归一化非法值", () => {
  assert.equal(LYRICS_PREVIEW_STYLE_KEY, "musicx.lyricsPreviewStyle");
  // 空存储 → 默认经典样式（12 键）
  assert.deepEqual(loadLyricsPreviewStyle(createFakeStorage()), { ...DEFAULT_LYRICS_PREVIEW_STYLE });
  assert.equal(loadLyricsPreviewStyle(createFakeStorage()).preset, "classic");
  // 损坏 JSON / 存储异常 → 默认
  assert.deepEqual(loadLyricsPreviewStyle(createFakeStorage({
    [LYRICS_PREVIEW_STYLE_KEY]: "{broken",
  })), { ...DEFAULT_LYRICS_PREVIEW_STYLE });
  assert.deepEqual(loadLyricsPreviewStyle({
    getItem() { throw new Error("storage denied"); },
  }), { ...DEFAULT_LYRICS_PREVIEW_STYLE });

  const loaded = loadLyricsPreviewStyle(createFakeStorage({
    [LYRICS_PREVIEW_STYLE_KEY]: JSON.stringify({
      preset: "paper",
      currentSize: 30,
      nextSize: 16,
      align: "center",
      bold: false,
      showNext: false,
      currentColor: "accent",
      nextColor: "#00FF00",
      background: "#101010",
      opacity: 0.5,
      width: 500,
      showTitle: false,
    }),
  }));
  assert.deepEqual(loaded, {
    preset: "paper",
    currentSize: 30,
    nextSize: 16,
    align: "center",
    bold: false,
    showNext: false,
    currentColor: "accent",
    nextColor: "#00ff00",
    background: "#101010",
    opacity: 0.5,
    width: 500,
    showTitle: false,
  });

  // 合法 JSON 但字段全非法：逐项回落（preset 非法 → custom，范围裁剪，宽度取上限并归一化）
  const invalid = loadLyricsPreviewStyle(createFakeStorage({
    [LYRICS_PREVIEW_STYLE_KEY]: JSON.stringify({
      preset: "weird",
      currentSize: 999,
      nextSize: -5,
      align: "bogus",
      bold: "yes",
      showNext: 1,
      currentColor: "red",
      nextColor: "#12",
      background: "oops",
      opacity: 99,
      width: 999,
      showTitle: "yes",
    }),
  }));
  assert.deepEqual(invalid, {
    preset: "custom",
    currentSize: 40,
    nextSize: 10,
    align: "left",
    bold: true,
    showNext: true,
    currentColor: "auto",
    nextColor: "auto",
    background: "#0d1114",
    opacity: 1,
    width: 560,
    showTitle: true,
  });

  const store = createFakeStorage();
  const saved = saveLyricsPreviewStyle({
    preset: "neon",
    currentSize: 999,
    nextSize: 1,
    opacity: 0,
    align: "bogus",
    currentColor: "red",
    nextColor: "red",
    background: "oops",
    width: 999,
    showTitle: false,
  }, store);
  assert.equal(saved.preset, "neon");
  assert.equal(saved.currentSize, 40);
  assert.equal(saved.nextSize, 10);
  assert.equal(saved.opacity, 0.2);
  assert.equal(saved.align, "left");
  assert.equal(saved.currentColor, "auto");
  assert.equal(saved.nextColor, "auto");
  assert.equal(saved.background, "#0d1114");
  assert.equal(saved.width, 560);
  assert.equal(saved.showTitle, false);
  const rawSaved = JSON.parse(store.data.get(LYRICS_PREVIEW_STYLE_KEY));
  assert.deepEqual(rawSaved, saved);
  assert.equal(Object.keys(rawSaved).length, 12);
  assert.doesNotThrow(() => saveLyricsPreviewStyle(lyricsPreviewPresetStyle("paper"), { setItem() { throw new Error("quota exceeded"); } }));
});

test("applyTheme：写入全部 8 个 CSS 变量、按 persist 决定是否持久化，并返回主题", () => {
  const root = createFakeStyleTarget();
  const store = createFakeStorage();
  const theme = applyTheme("#A78BFA", { root, storage: store });
  assert.deepEqual(theme, themeFromAccent("#a78bfa"));
  assert.equal(theme.accent, "#a78bfa");
  assert.equal(theme.presetId, "violet");
  assert.equal(theme.text, "#a78bfa");
  assert.deepEqual(root.vars, theme.vars);
  assert.equal(Object.keys(root.vars).length, 8);
  assert.equal(root.vars["--accent"], "#a78bfa");
  assert.equal(root.vars["--accent-rgb"], "167, 139, 250");
  assert.equal(root.vars["--accent-bright"], "#c6b4fc");
  assert.equal(root.vars["--accent-hover"], "#b7a0fb");
  assert.equal(root.vars["--accent-ink"], "#07171a");
  assert.equal(root.vars["--accent-text"], "#a78bfa");
  assert.equal(root.vars["--accent-soft"], "rgba(167, 139, 250, 0.12)");
  assert.equal(root.vars["--accent-line"], "rgba(167, 139, 250, 0.45)");
  assert.equal(store.data.get(THEME_STORAGE_KEY), JSON.stringify({ accent: "#a78bfa" }));

  // 模块内当前主题缓存同步更新，供画布绘制函数同步读取
  assert.deepEqual(currentThemeValue(), theme);
  assert.equal(accentColor(), "#a78bfa");
  assert.equal(accentRgbCss(), "167, 139, 250");
  assert.equal(accentRgba(0.5), "rgba(167, 139, 250, 0.5)");
  assert.equal(accentRgba(), "rgba(167, 139, 250, 1)");

  // persist: false 只改根变量与缓存，不写存储；自定义深色会一并写入提亮后的 --accent-text
  const quietRoot = createFakeStyleTarget();
  const quietStore = createFakeStorage();
  const deep = applyTheme("#123456", { root: quietRoot, storage: quietStore, persist: false });
  assert.equal(deep.accent, "#123456");
  assert.equal(deep.ink, "#ffffff");
  assert.equal(deep.text, "#71859a");
  assert.equal(quietRoot.vars["--accent"], "#123456");
  assert.equal(quietRoot.vars["--accent-ink"], "#ffffff");
  assert.equal(quietRoot.vars["--accent-text"], "#71859a");
  assert.equal(quietStore.data.size, 0);
  assert.equal(accentColor(), "#123456");

  // 非法颜色回落默认青蓝；root 缺失 / 存储异常都不应崩
  const fallback = applyTheme("bogus", { root: null, storage: createFakeStorage(), persist: false });
  assert.equal(fallback.accent, DEFAULT_ACCENT);
  assert.equal(fallback.presetId, "cyan");
  assert.equal(fallback.ink, "#07171a");
  assert.equal(fallback.text, DEFAULT_ACCENT);
  assert.equal(accentColor(), DEFAULT_ACCENT);
  assert.doesNotThrow(() => applyTheme("#a78bfa", { root: { style: null }, storage: createFakeStorage(), persist: false }));
  assert.doesNotThrow(() => applyTheme("#a78bfa", {
    root: undefined,
    storage: { getItem() { return null; }, setItem() { throw new Error("quota exceeded"); } },
  }));

  // 收尾：把模块内缓存恢复为默认青蓝，避免影响后续测试
  const restored = applyTheme(DEFAULT_ACCENT, { root: createFakeStyleTarget(), persist: false });
  assert.equal(restored.accent, DEFAULT_ACCENT);
  assert.equal(accentColor(), DEFAULT_ACCENT);
  assert.equal(accentRgbCss(), "34, 211, 238");
  assert.equal(accentRgba(0.25), "rgba(34, 211, 238, 0.25)");
});

test("applyTheme 支持自定义 document 选项，写入其 documentElement 而非全局 document", () => {
  const root = createFakeStyleTarget();
  const theme = applyTheme("#34d399", {
    document: { documentElement: root },
    persist: false,
  });
  assert.equal(theme.accent, "#34d399");
  assert.equal(theme.presetId, "mint");
  assert.equal(theme.text, "#34d399");
  assert.equal(Object.keys(root.vars).length, 8);
  assert.equal(root.vars["--accent"], "#34d399");
  assert.equal(root.vars["--accent-rgb"], "52, 211, 153");
  assert.equal(root.vars["--accent-text"], "#34d399");
  assert.equal(accentColor(), "#34d399");

  // 收尾恢复默认缓存，避免影响后续测试
  applyTheme(DEFAULT_ACCENT, { root: createFakeStyleTarget(), persist: false });
  assert.equal(accentColor(), DEFAULT_ACCENT);
});

test("initTheme 在 Node 无 document 环境下安全返回 null", () => {
  assert.equal(typeof document, "undefined");
  assert.equal(initTheme(), null);
  // 重复调用同样安全（模块 import 时已自动初始化过一次）
  assert.equal(initTheme(), null);
});

test("theme-boot.js：首屏读取 musicx.theme 并在绘制前写入 accent/rgb/ink/text", () => {
  const vars = runThemeBoot(JSON.stringify({ accent: "#A78BFA" }));
  assert.deepEqual(vars, {
    "--accent": "#a78bfa",
    "--accent-rgb": "167, 139, 250",
    "--accent-ink": "#07171a",
    "--accent-text": "#a78bfa",
  });
  assert.deepEqual(Object.keys(vars).sort(), ["--accent", "--accent-ink", "--accent-rgb", "--accent-text"]);

  // 3 位简写同样规范化
  assert.deepEqual(runThemeBoot(JSON.stringify({ accent: "#ABC" })), {
    "--accent": "#aabbcc",
    "--accent-rgb": "170, 187, 204",
    "--accent-ink": "#07171a",
    "--accent-text": "#aabbcc",
  });

  // 深色自定义色：首屏就把文字强调色提亮，避免先闪一下深色文字
  assert.deepEqual(runThemeBoot(JSON.stringify({ accent: "#123456" })), {
    "--accent": "#123456",
    "--accent-rgb": "18, 52, 86",
    "--accent-ink": "#ffffff",
    "--accent-text": "#71859a",
  });

  // 脚本执行本身不抛错
  assert.doesNotThrow(() => runThemeBoot(JSON.stringify({ accent: "#22d3ee" })));
  assert.doesNotThrow(() => runThemeBoot(null, { throwOnGet: true }));
  assert.doesNotThrow(() => runThemeBoot(null, { omitStorage: true }));
});

test("theme-boot.js：无存储/坏 JSON/非法色值/存储异常时回落默认青蓝", () => {
  const defaults = {
    "--accent": "#22d3ee",
    "--accent-rgb": "34, 211, 238",
    "--accent-ink": "#07171a",
    "--accent-text": "#22d3ee",
  };
  for (const stored of [
    null,
    "",
    "null",
    "{broken",
    JSON.stringify({}),
    JSON.stringify({ accent: "red" }),
    JSON.stringify({ accent: "#12" }),
    JSON.stringify({ accent: 123 }),
    JSON.stringify({ accent: null }),
    JSON.stringify("plain-string"),
    JSON.stringify(["#a78bfa"]),
  ]) {
    assert.deepEqual(runThemeBoot(stored), defaults, `存储内容 ${JSON.stringify(stored)} 应回落默认青蓝`);
  }
  // getItem 抛错（隐私模式）与完全缺失 localStorage 都不应抛错，并回落默认
  assert.deepEqual(runThemeBoot(null, { throwOnGet: true }), defaults);
  assert.deepEqual(runThemeBoot(null, { omitStorage: true }), defaults);
});

test("theme-boot.js：深色用白墨、亮色用深墨，文字强调色与 theme.js 一致", () => {
  // 青蓝 / 琥珀 / 月白 → 深墨；深蓝 → 白色
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#22d3ee" }))["--accent-ink"], "#07171a");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#fbbf24" }))["--accent-ink"], "#07171a");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#cbd5e1" }))["--accent-ink"], "#07171a");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#1d4ed8" }))["--accent-ink"], "#ffffff");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#1e40af" }))["--accent-ink"], "#ffffff");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#000000" }))["--accent-ink"], "#ffffff");
  // 文字强调色：预设色原样；深色自定义提亮到与 --panel 对比度 ≥ 4.5
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#22d3ee" }))["--accent-text"], "#22d3ee");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#a78bfa" }))["--accent-text"], "#a78bfa");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#1d4ed8" }))["--accent-text"], "#6587e4");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#123456" }))["--accent-text"], "#71859a");
  assert.equal(runThemeBoot(JSON.stringify({ accent: "#000000" }))["--accent-text"], "#8f8f8f");
  for (const accent of ["#22d3ee", "#a78bfa", "#fbbf24", "#cbd5e1", "#1d4ed8", "#7c3aed", "#000000", "#ffffff", "#123456"]) {
    const vars = runThemeBoot(JSON.stringify({ accent }));
    assert.equal(
      vars["--accent-ink"],
      contrastInk(accent),
      `${accent} 的墨色判定应与 theme.js 一致`,
    );
    assert.equal(
      vars["--accent-text"],
      readableAccentText(accent),
      `${accent} 的文字强调色应与 theme.js 的 readableAccentText 一致`,
    );
  }
});

test("theme-boot.js：在多种颜色上与 themeFromAccent 派生的 accent/rgb/ink/text 完全一致", () => {
  const accents = [
    ...THEME_PRESETS.map((preset) => preset.accent),
    "#1d4ed8",
    "#1e40af",
    "#0f172a",
    "#7c3aed",
    "#000000",
    "#ffffff",
    "#123456",
    "#0f1418",
  ];
  for (const accent of accents) {
    const vars = runThemeBoot(JSON.stringify({ accent }));
    const theme = themeFromAccent(accent);
    assert.equal(vars["--accent"], theme.accent, `${accent} 的 --accent`);
    assert.equal(vars["--accent-rgb"], theme.rgbCss, `${accent} 的 --accent-rgb`);
    assert.equal(vars["--accent-ink"], theme.ink, `${accent} 的 --accent-ink`);
    assert.equal(vars["--accent-text"], theme.text, `${accent} 的 --accent-text`);
  }
});

test("theme-boot.js：--accent-text 与 theme.js 的 readableAccentText 一致（预设色 + 深色自定义）", () => {
  // 全部预设：文字强调色保持主题色本身
  for (const preset of THEME_PRESETS) {
    const bootVars = runThemeBoot(JSON.stringify({ accent: preset.accent }));
    assert.equal(bootVars["--accent-text"], preset.accent, `${preset.id} 预设色应原样`);
    assert.equal(bootVars["--accent-text"], themeFromAccent(preset.accent).text, `${preset.id} 应与 theme.js 一致`);
    assert.equal(bootVars["--accent-text"], readableAccentText(preset.accent), `${preset.id} 应与 readableAccentText 一致`);
  }
  // 深色自定义：两边都提亮到与 --panel 对比度 ≥ 4.5，且结果逐字符相同
  const darkAccents = ["#1d4ed8", "#1e40af", "#0f172a", "#7c3aed", "#000000", "#123456", "#0f1418"];
  for (const accent of darkAccents) {
    const bootVars = runThemeBoot(JSON.stringify({ accent }));
    const theme = themeFromAccent(accent);
    assert.equal(bootVars["--accent-text"], readableAccentText(accent), `${accent} 应与 readableAccentText 一致`);
    assert.equal(bootVars["--accent-text"], theme.text, `${accent} 应与 themeFromAccent().text 一致`);
    assert.ok(contrastRatio(bootVars["--accent-text"], PANEL_BACKGROUND) >= 4.5, `${accent} 首屏文字色应达标`);
    assert.ok(contrastRatio(accent, PANEL_BACKGROUND) < 4.5, `${accent} 原始色应低于 4.5 才需要提亮`);
  }
  // 对比度已达标的自定义色不被改写
  for (const accent of ["#aabbcc", "#cbd5e1", "#fbbf24", "#22d3ee", "#ffffff"]) {
    assert.equal(runThemeBoot(JSON.stringify({ accent }))["--accent-text"], accent, `${accent} 不应被改写`);
  }
});

test("readableAccentText：预设色原样返回，自定义深色自动提亮到与面板对比度 ≥ 4.5", () => {
  assert.equal(PANEL_BACKGROUND, "#14181b");
  // 预设色本身已足够亮，原样返回，且与 themeFromAccent 的 text 一致
  for (const preset of THEME_PRESETS) {
    assert.equal(readableAccentText(preset.accent), preset.accent, `${preset.id} 不应被改写`);
    assert.equal(themeFromAccent(preset.accent).text, preset.accent, `${preset.id} 的 text`);
    assert.ok(contrastRatio(preset.accent, PANEL_BACKGROUND) >= 4.5, `${preset.id} 与 --panel 对比度应 ≥ 4.5`);
  }
  // 深色自定义色：按 8% 步长向白色混合，直到对比度达标
  assert.equal(readableAccentText("#1d4ed8"), "#6587e4");
  assert.equal(readableAccentText("#123456"), "#71859a");
  assert.equal(readableAccentText("#0f172a"), "#828690");
  assert.equal(readableAccentText("#000000"), "#8f8f8f");
  assert.equal(readableAccentText("#7c3aed"), "#9b69f1");
  for (const accent of ["#1d4ed8", "#123456", "#0f172a", "#000000", "#7c3aed", "#0f1418", "#1e40af"]) {
    const text = readableAccentText(accent);
    assert.ok(contrastRatio(text, PANEL_BACKGROUND) >= 4.5, `${accent} → ${text} 应达到 4.5`);
  }
  // 已达标的自定义色不改写；大小写不敏感
  assert.equal(readableAccentText("#cbd5e1"), "#cbd5e1");
  assert.equal(readableAccentText("#A78BFA"), "#a78bfa");
  // 自定义背景与更高 minContrast
  assert.equal(readableAccentText("#a78bfa", "#000000"), "#a78bfa");
  assert.equal(readableAccentText("#123456", "#000000"), "#71859a");
  assert.equal(readableAccentText("#1d4ed8", "#14181b", 7), "#89a3eb");
  assert.equal(readableAccentText("#1d4ed8", "#14181b", 10), "#c0cdf4");
  // 非法输入回落：主题色 → 默认青蓝；背景 → 面板色
  assert.equal(readableAccentText("red"), "#22d3ee");
  assert.equal(readableAccentText("oops"), "#22d3ee");
  assert.equal(readableAccentText("oops", "#000000"), "#22d3ee");
  assert.equal(readableAccentText("#1d4ed8", "oops"), "#6587e4");
});

test("themeTrackPalette：预设色按预设顺序循环取 6 色，深色自定义首色用可读版", () => {
  assert.deepEqual(themeTrackPalette("#a78bfa"), ["#a78bfa", "#f472b6", "#fb7185", "#fb923c", "#fbbf24", "#34d399"]);
  assert.deepEqual(themeTrackPalette("#fb923c"), ["#fb923c", "#fbbf24", "#34d399", "#cbd5e1", "#22d3ee", "#60a5fa"]);
  assert.deepEqual(themeTrackPalette("#22d3ee"), ["#22d3ee", "#60a5fa", "#a78bfa", "#f472b6", "#fb7185", "#fb923c"]);
  assert.deepEqual(themeTrackPalette("#cbd5e1"), ["#cbd5e1", "#22d3ee", "#60a5fa", "#a78bfa", "#f472b6", "#fb7185"]);
  // 深色自定义色作轨道色会看不清：首色用 readableAccentText 提亮版；亮色自定义原样
  assert.deepEqual(themeTrackPalette("#123456"), ["#71859a", "#22d3ee", "#60a5fa", "#a78bfa", "#f472b6", "#fb7185"]);
  // 3 位简写先规范化；非法值回落默认青蓝
  assert.deepEqual(themeTrackPalette("#ABC"), ["#aabbcc", "#22d3ee", "#60a5fa", "#a78bfa", "#f472b6", "#fb7185"]);
  assert.deepEqual(themeTrackPalette("red"), ["#22d3ee", "#60a5fa", "#a78bfa", "#f472b6", "#fb7185", "#fb923c"]);
  assert.deepEqual(themeTrackPalette(null), themeTrackPalette(DEFAULT_ACCENT));
  // 每个预设都返回 6 个合法且互不相同的颜色，首个即主题色
  for (const preset of THEME_PRESETS) {
    const palette = themeTrackPalette(preset.accent);
    assert.equal(palette.length, 6, preset.id);
    assert.equal(palette[0], preset.accent, preset.id);
    assert.equal(new Set(palette).size, 6, `${preset.id} 调色板颜色应互不相同`);
    for (const color of palette) assert.equal(isValidHex(color), true, `${preset.id} → ${color}`);
    assert.deepEqual(palette, themeTrackPalette(preset.accent.toUpperCase()));
  }
  // 自定义色与预设不重复时同样保持 6 个互不相同的合法色；深色首色 = 可读版
  const customPalette = themeTrackPalette("#654321");
  assert.equal(customPalette.length, 6);
  assert.equal(customPalette[0], readableAccentText("#654321"));
  assert.equal(customPalette[0], "#967f68");
  assert.equal(customPalette[0] !== "#654321", true);
  assert.equal(new Set(customPalette).size, 6);
  // 亮色自定义色（对比度已达标）首色保持原样
  assert.equal(themeTrackPalette("#aabbcc")[0], "#aabbcc");
});

test("normalizeUiPrefs：密度只接受 comfortable/compact，reduceMotion 仅布尔 true", () => {
  assert.deepEqual(UI_DENSITIES, ["comfortable", "compact"]);
  assert.deepEqual({ ...DEFAULT_UI_PREFS }, { density: "comfortable", reduceMotion: false });
  assert.equal(Object.isFrozen(DEFAULT_UI_PREFS), true);
  assert.deepEqual(normalizeUiPrefs(null), { density: "comfortable", reduceMotion: false });
  assert.deepEqual(normalizeUiPrefs(undefined), { density: "comfortable", reduceMotion: false });
  assert.deepEqual(normalizeUiPrefs({}), { density: "comfortable", reduceMotion: false });
  assert.deepEqual(normalizeUiPrefs([]), { density: "comfortable", reduceMotion: false });
  assert.deepEqual(normalizeUiPrefs("compact"), { density: "comfortable", reduceMotion: false });
  assert.deepEqual(normalizeUiPrefs({ density: "compact" }), { density: "compact", reduceMotion: false });
  assert.deepEqual(normalizeUiPrefs({ density: "compact", reduceMotion: true }), { density: "compact", reduceMotion: true });
  assert.deepEqual(normalizeUiPrefs({ density: "comfortable", reduceMotion: false }), { density: "comfortable", reduceMotion: false });
  for (const density of ["weird", "COMFORTABLE", "", 1, null, undefined]) {
    assert.equal(normalizeUiPrefs({ density }).density, "comfortable", String(density));
  }
  for (const reduceMotion of ["true", 1, 0, null, undefined, {}]) {
    assert.equal(normalizeUiPrefs({ reduceMotion }).reduceMotion, false, JSON.stringify(reduceMotion));
  }
});

test("loadUiPrefs：空存储跟随系统“减少动效”，坏 JSON/数组回默认；saveUiPrefs 持久化归一化结果", () => {
  const defaults = { density: "comfortable", reduceMotion: false };
  // Node 无 window/matchMedia → reduceMotion 默认 false
  assert.equal(UI_PREFS_STORAGE_KEY, "musicx.uiPrefs");
  assert.deepEqual(loadUiPrefs(createFakeStorage()), defaults);
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "{broken" })), defaults);
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "[]" })), defaults);
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "{}" })), defaults);
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "null" })), defaults);
  assert.deepEqual(loadUiPrefs({ getItem() { throw new Error("storage denied"); } }), defaults);
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "compact", reduceMotion: true }) })), { density: "compact", reduceMotion: true });
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "compact" }) })), { density: "compact", reduceMotion: false });
  assert.deepEqual(loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "weird", reduceMotion: "yes" }) })), defaults);

  // 系统开启“减少动效”：未保存/坏数据/空对象/数组时跟随系统；显式布尔值优先
  const systemReduce = withFakeWindow(
    { matchMedia: (query) => ({ matches: query === "(prefers-reduced-motion: reduce)", media: query }) },
    () => ({
      empty: loadUiPrefs(createFakeStorage()),
      broken: loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "{broken" })),
      emptyObject: loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "{}" })),
      array: loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: "[]" })),
      savedFalse: loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "compact", reduceMotion: false }) })),
      savedTrue: loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "compact", reduceMotion: true }) })),
      // 只写了 density 的旧数据：缺 reduceMotion 时与 theme-boot 一样跟随系统
      partial: loadUiPrefs(createFakeStorage({ [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "compact" }) })),
    }),
  );
  assert.deepEqual(systemReduce.empty, { density: "comfortable", reduceMotion: true });
  assert.deepEqual(systemReduce.broken, { density: "comfortable", reduceMotion: true });
  assert.deepEqual(systemReduce.emptyObject, { density: "comfortable", reduceMotion: true });
  assert.deepEqual(systemReduce.array, { density: "comfortable", reduceMotion: true });
  assert.deepEqual(systemReduce.savedFalse, { density: "compact", reduceMotion: false });
  assert.deepEqual(systemReduce.savedTrue, { density: "compact", reduceMotion: true });
  assert.deepEqual(systemReduce.partial, { density: "compact", reduceMotion: true });

  // matchMedia 抛错 / 无 matchMedia 都按未开启处理
  assert.deepEqual(
    withFakeWindow({ matchMedia() { throw new Error("unsupported"); } }, () => loadUiPrefs(createFakeStorage())),
    defaults,
  );
  assert.deepEqual(withFakeWindow({}, () => loadUiPrefs(createFakeStorage())), defaults);

  // saveUiPrefs：归一化后写 musicx.uiPrefs
  const store = createFakeStorage();
  assert.deepEqual(saveUiPrefs({ density: "compact", reduceMotion: true }, store), { density: "compact", reduceMotion: true });
  assert.equal(store.data.get(UI_PREFS_STORAGE_KEY), JSON.stringify({ density: "compact", reduceMotion: true }));
  assert.deepEqual(saveUiPrefs({ density: "weird", reduceMotion: "yes" }, store), defaults);
  assert.equal(store.data.get(UI_PREFS_STORAGE_KEY), JSON.stringify(defaults));
  assert.deepEqual(saveUiPrefs(null, store), defaults);
  assert.doesNotThrow(() => saveUiPrefs({ density: "compact" }, { setItem() { throw new Error("quota exceeded"); } }));
});

test("applyUiPrefs：写 data-density/data-motion，persist 控制持久化，缺 setAttribute 不崩溃", () => {
  const defaults = { density: "comfortable", reduceMotion: false };
  // 正常写入两个属性 + 持久化
  const root = createFakeAttributeTarget();
  const store = createFakeStorage();
  const applied = applyUiPrefs({ density: "compact", reduceMotion: true }, { root, storage: store });
  assert.deepEqual(applied, { density: "compact", reduceMotion: true });
  assert.deepEqual(root.attrs, { "data-density": "compact", "data-motion": "reduce" });
  assert.equal(store.data.get(UI_PREFS_STORAGE_KEY), JSON.stringify({ density: "compact", reduceMotion: true }));

  // 非法值归一化；persist:false 只写属性不写存储
  const quietRoot = createFakeAttributeTarget();
  const quietStore = createFakeStorage();
  const quiet = applyUiPrefs({ density: "bogus", reduceMotion: "yes" }, { root: quietRoot, storage: quietStore, persist: false });
  assert.deepEqual(quiet, defaults);
  assert.deepEqual(quietRoot.attrs, { "data-density": "comfortable", "data-motion": "auto" });
  assert.equal(quietStore.data.size, 0);

  // persist:false 且默认 root（Node 无 document）不崩
  assert.deepEqual(applyUiPrefs({ density: "compact" }, { persist: false }), { density: "compact", reduceMotion: false });

  // document 选项：写到其 documentElement
  const docRoot = createFakeAttributeTarget();
  const docResult = applyUiPrefs({ density: "compact", reduceMotion: false }, { document: { documentElement: docRoot }, persist: false });
  assert.deepEqual(docResult, { density: "compact", reduceMotion: false });
  assert.deepEqual(docRoot.attrs, { "data-density": "compact", "data-motion": "auto" });

  // 假 root 只有 style / 没有 setAttribute / 完全没有 root：安全跳过属性写入
  assert.doesNotThrow(() => applyUiPrefs({ density: "compact" }, { root: { style: {} }, persist: false }));
  assert.doesNotThrow(() => applyUiPrefs({ density: "compact" }, { root: {}, persist: false }));
  assert.deepEqual(applyUiPrefs({ density: "compact" }, { root: null, persist: false }), { density: "compact", reduceMotion: false });

  // 存储异常不影响属性写入、不抛错
  const failRoot = createFakeAttributeTarget();
  assert.doesNotThrow(() => applyUiPrefs({ density: "compact", reduceMotion: true }, {
    root: failRoot,
    storage: { setItem() { throw new Error("quota exceeded"); } },
  }));
  assert.deepEqual(failRoot.attrs, { "data-density": "compact", "data-motion": "reduce" });
});

test("normalizeTrackTheme / loadTrackTheme / saveTrackTheme：开关与最多 8 个调色板颜色", () => {
  assert.deepEqual({ ...DEFAULT_TRACK_THEME }, { enabled: false, palette: [] });
  assert.equal(Object.isFrozen(DEFAULT_TRACK_THEME), true);
  assert.equal(TRACK_THEME_STORAGE_KEY, "musicx.trackTheme");
  assert.deepEqual(normalizeTrackTheme(null), { enabled: false, palette: [] });
  assert.deepEqual(normalizeTrackTheme(undefined), { enabled: false, palette: [] });
  assert.deepEqual(normalizeTrackTheme({}), { enabled: false, palette: [] });
  assert.deepEqual(normalizeTrackTheme([]), { enabled: false, palette: [] });
  assert.deepEqual(normalizeTrackTheme("true"), { enabled: false, palette: [] });
  // enabled 只认布尔 true
  assert.equal(normalizeTrackTheme({ enabled: true }).enabled, true);
  for (const enabled of ["true", 1, {}, [], null, undefined]) {
    assert.equal(normalizeTrackTheme({ enabled }).enabled, false, JSON.stringify(enabled));
  }
  // palette 归一化为 hex、过滤非法值、最多 8 个
  assert.deepEqual(normalizeTrackTheme({ enabled: true, palette: ["#ABC", "#123456", "red", "#12", null, 123] }), {
    enabled: true,
    palette: ["#aabbcc", "#123456"],
  });
  assert.deepEqual(normalizeTrackTheme({ palette: "not-an-array" }).palette, []);
  const nine = ["#22d3ee", "#60a5fa", "#a78bfa", "#f472b6", "#fb7185", "#fb923c", "#fbbf24", "#34d399", "#cbd5e1"];
  assert.deepEqual(normalizeTrackTheme({ enabled: true, palette: nine }).palette, nine.slice(0, 8));

  // load：空/坏 JSON/数组/异常 → 默认
  assert.deepEqual(loadTrackTheme(createFakeStorage()), { enabled: false, palette: [] });
  assert.deepEqual(loadTrackTheme(createFakeStorage({ [TRACK_THEME_STORAGE_KEY]: "{broken" })), { enabled: false, palette: [] });
  assert.deepEqual(loadTrackTheme(createFakeStorage({ [TRACK_THEME_STORAGE_KEY]: "[]" })), { enabled: false, palette: [] });
  assert.deepEqual(loadTrackTheme(createFakeStorage({ [TRACK_THEME_STORAGE_KEY]: "null" })), { enabled: false, palette: [] });
  assert.deepEqual(loadTrackTheme({ getItem() { throw new Error("denied"); } }), { enabled: false, palette: [] });
  assert.deepEqual(loadTrackTheme(createFakeStorage({
    [TRACK_THEME_STORAGE_KEY]: JSON.stringify({ enabled: true, palette: ["#AABBCC", "bad"] }),
  })), { enabled: true, palette: ["#aabbcc", "#bbaadd"] });

  // save：归一化后写回
  const store = createFakeStorage();
  const saved = saveTrackTheme({ enabled: true, palette: ["#ABC", "red", "#123456"] }, store);
  assert.deepEqual(saved, { enabled: true, palette: ["#aabbcc", "#123456"] });
  assert.equal(store.data.get(TRACK_THEME_STORAGE_KEY), JSON.stringify({ enabled: true, palette: ["#aabbcc", "#123456"] }));
  assert.deepEqual(saveTrackTheme("nope", store), { enabled: false, palette: [] });
  assert.equal(store.data.get(TRACK_THEME_STORAGE_KEY), JSON.stringify({ enabled: false, palette: [] }));
  assert.doesNotThrow(() => saveTrackTheme({ enabled: true }, { setItem() { throw new Error("quota exceeded"); } }));
});

test("APPEARANCE_SCHEMES：6 个内置方案，appearanceSchemeFromBuiltin 展开主题色与歌词预设", () => {
  assert.equal(APPEARANCE_SCHEMES.length, 6);
  assert.deepEqual(APPEARANCE_SCHEMES.map((scheme) => scheme.id), ["midnight", "warm-paper", "studio", "mono", "high-contrast", "mint"]);
  assert.equal(new Set(APPEARANCE_SCHEMES.map((scheme) => scheme.id)).size, 6);
  const presetIds = LYRICS_PREVIEW_PRESETS.map((preset) => preset.id);
  for (const scheme of APPEARANCE_SCHEMES) {
    assert.equal(typeof scheme.name, "string");
    assert.ok(scheme.name.trim().length > 0, scheme.id);
    assert.equal(typeof scheme.description, "string");
    assert.ok(scheme.description.trim().length > 0, scheme.id);
    assert.equal(isValidHex(scheme.accent), true, scheme.id);
    assert.ok(presetIds.includes(scheme.lyricsPreset), `${scheme.id} 的 lyricsPreset 应存在`);
    const builtin = appearanceSchemeFromBuiltin(scheme.id);
    assert.deepEqual(Object.keys(builtin), ["id", "name", "builtin", "accent", "lyricsPreviewStyle", "uiPrefs", "trackFollow"]);
    assert.equal(builtin.id, scheme.id);
    assert.equal(builtin.name, scheme.name);
    assert.equal(builtin.builtin, true);
    assert.equal(builtin.accent, scheme.accent);
    assert.deepEqual(builtin.lyricsPreviewStyle, lyricsPreviewPresetStyle(scheme.lyricsPreset));
    assert.equal(builtin.uiPrefs, null); // 内置方案不改界面密度/动效
    assert.equal(builtin.trackFollow, null); // 内置方案不改轨道配色
  }
  for (const bad of ["nope", "", "MIDNIGHT", null, undefined, 1, {}]) {
    assert.equal(appearanceSchemeFromBuiltin(bad), null, String(bad));
  }
  // 每次返回独立对象，修改返回值不影响下一次结果
  const first = appearanceSchemeFromBuiltin("midnight");
  first.lyricsPreviewStyle.currentSize = 99;
  assert.equal(appearanceSchemeFromBuiltin("midnight").lyricsPreviewStyle.currentSize, 22);
});

test("normalizeAppearanceScheme：名称必填并截断 24 字，缺 id 自动生成，字段归一化", () => {
  const normalized = normalizeAppearanceScheme({
    id: "  my-scheme  ",
    name: "  我的方案  ",
    accent: "#ABC",
    lyricsPreviewStyle: { preset: "neon", currentSize: 99, width: 500, showTitle: false },
    uiPrefs: { density: "compact", reduceMotion: true },
    trackFollow: true,
  });
  assert.equal(normalized.id, "my-scheme");
  assert.equal(normalized.name, "我的方案");
  assert.equal(normalized.accent, "#aabbcc");
  assert.deepEqual(normalized.lyricsPreviewStyle, {
    preset: "neon",
    currentSize: 40,
    nextSize: 13,
    align: "left",
    bold: true,
    showNext: true,
    currentColor: "auto",
    nextColor: "auto",
    background: "#0d1114",
    opacity: 0.94,
    width: 500,
    showTitle: false,
  });
  assert.deepEqual(normalized.uiPrefs, { density: "compact", reduceMotion: true });
  assert.equal(normalized.trackFollow, true);

  // 缺 id → 自动生成 scheme- 前缀；显式 id 去除首尾空白并最多 40 字
  const auto = normalizeAppearanceScheme({ name: "x" });
  assert.match(auto.id, /^scheme-[a-z0-9]+$/);
  assert.equal(normalizeAppearanceScheme({ name: "x", id: "   " }).id.startsWith("scheme-"), true);
  assert.equal(normalizeAppearanceScheme({ name: "x", id: `  ${"a".repeat(50)}  ` }).id.length, 40);

  // 名称 trim 后最多 24 字
  const longName = normalizeAppearanceScheme({ name: `  ${"字".repeat(30)}  ` });
  assert.equal(longName.name.length, 24);
  assert.equal(longName.name, "字".repeat(24));

  // 缺省字段：主题/歌词/界面偏好/轨道跟随都用默认值
  const minimal = normalizeAppearanceScheme({ name: "默认方案", accent: "red" });
  assert.equal(minimal.accent, DEFAULT_ACCENT);
  assert.deepEqual(minimal.lyricsPreviewStyle, { ...DEFAULT_LYRICS_PREVIEW_STYLE });
  assert.deepEqual(minimal.uiPrefs, { density: "comfortable", reduceMotion: false });
  assert.equal(minimal.trackFollow, false);

  // trackFollow 只认布尔 true；浅色背景的歌词透明度下限同样生效
  assert.equal(normalizeAppearanceScheme({ name: "x", trackFollow: "yes" }).trackFollow, false);
  assert.equal(normalizeAppearanceScheme({ name: "x", trackFollow: 1 }).trackFollow, false);
  const paper = normalizeAppearanceScheme({
    name: "纸面",
    lyricsPreviewStyle: { background: "#f5efe6", opacity: 0.2, preset: "paper" },
  });
  assert.equal(paper.lyricsPreviewStyle.opacity, LIGHT_BACKGROUND_MIN_OPACITY);
  assert.equal(paper.lyricsPreviewStyle.width, 360);
  assert.equal(paper.lyricsPreviewStyle.showTitle, true);

  // 非法原始数据一律返回 null
  for (const bad of [null, undefined, [], "name", 42, true, {}, { name: 123 }, { name: "   " }, { name: "" }]) {
    assert.equal(normalizeAppearanceScheme(bad), null, JSON.stringify(bad));
  }
});

test("loadAppearanceSchemes / saveAppearanceSchemes：过滤非法项、最多 12 个、损坏存储回落空列表", () => {
  assert.equal(APPEARANCE_SCHEMES_STORAGE_KEY, "musicx.appearanceSchemes");
  assert.equal(MAX_SAVED_SCHEMES, 12);
  assert.deepEqual(loadAppearanceSchemes(createFakeStorage()), []);
  assert.deepEqual(loadAppearanceSchemes(createFakeStorage({ [APPEARANCE_SCHEMES_STORAGE_KEY]: "{broken" })), []);
  assert.deepEqual(loadAppearanceSchemes(createFakeStorage({ [APPEARANCE_SCHEMES_STORAGE_KEY]: "null" })), []);
  assert.deepEqual(loadAppearanceSchemes(createFakeStorage({ [APPEARANCE_SCHEMES_STORAGE_KEY]: JSON.stringify({ name: "x" }) })), []);
  assert.deepEqual(loadAppearanceSchemes({ getItem() { throw new Error("denied"); } }), []);

  // 过滤非法项、保留合法项、归一化字段
  const loaded = loadAppearanceSchemes(createFakeStorage({
    [APPEARANCE_SCHEMES_STORAGE_KEY]: JSON.stringify([
      { id: "a", name: "方案 A", accent: "#ABC" },
      null,
      { name: "   " },
      "junk",
      { id: "b", name: "方案 B", accent: "#123456", trackFollow: true, lyricsPreviewStyle: { preset: "paper", background: "#f5efe6", opacity: 0.2 } },
    ]),
  }));
  assert.deepEqual(loaded.map((item) => item.id), ["a", "b"]);
  assert.equal(loaded[0].accent, "#aabbcc");
  assert.equal(loaded[1].accent, "#123456");
  assert.equal(loaded[1].trackFollow, true);
  assert.equal(loaded[1].lyricsPreviewStyle.opacity, LIGHT_BACKGROUND_MIN_OPACITY);

  // 超过 12 个只取前 12 个
  const many = Array.from({ length: 15 }, (_, index) => ({ id: `s${index}`, name: `方案 ${index}`, accent: "#22d3ee" }));
  const storedMany = loadAppearanceSchemes(createFakeStorage({
    [APPEARANCE_SCHEMES_STORAGE_KEY]: JSON.stringify(many),
  }));
  assert.equal(storedMany.length, 12);
  assert.equal(storedMany[0].id, "s0");
  assert.equal(storedMany[11].id, "s11");

  // save：归一化 + 过滤 + 截断到 12 个，并写回存储
  const store = createFakeStorage();
  const saved = saveAppearanceSchemes([
    { id: "s1", name: "方案一", accent: "#ABC" },
    { name: "   " },
    null,
    "junk",
    { id: "s2", name: "方案二", accent: "#123456", uiPrefs: { density: "compact" }, trackFollow: true },
  ], store);
  assert.deepEqual(saved.map((item) => item.id), ["s1", "s2"]);
  assert.equal(saved[0].accent, "#aabbcc");
  assert.deepEqual(saved[1].uiPrefs, { density: "compact", reduceMotion: false });
  assert.equal(saved[1].trackFollow, true);
  assert.deepEqual(JSON.parse(store.data.get(APPEARANCE_SCHEMES_STORAGE_KEY)), saved);

  const savedMany = saveAppearanceSchemes(many, store);
  assert.equal(savedMany.length, 12);
  assert.equal(savedMany[0].id, "s0");
  assert.equal(savedMany[11].id, "s11");
  assert.equal(JSON.parse(store.data.get(APPEARANCE_SCHEMES_STORAGE_KEY)).length, 12);
  // 非数组 → 保存空列表；存储异常不抛错
  assert.deepEqual(saveAppearanceSchemes("not-array", store), []);
  assert.equal(store.data.get(APPEARANCE_SCHEMES_STORAGE_KEY), "[]");
  assert.doesNotThrow(() => saveAppearanceSchemes([{ name: "x" }], { setItem() { throw new Error("quota exceeded"); } }));
  assert.doesNotThrow(() => saveAppearanceSchemes([], { setItem() { throw new Error("quota exceeded"); } }));
});

test("buildAppearanceExport：导出 schema 固定字段并归一化主题/歌词/界面偏好/轨道跟随", () => {
  assert.equal(APPEARANCE_EXPORT_VERSION, 1);
  const full = buildAppearanceExport({
    accent: "#ABC",
    lyricsPreviewStyle: { preset: "paper", background: "#f5efe6", opacity: 0.2, width: 500, showTitle: false },
    uiPrefs: { density: "compact", reduceMotion: true },
    trackFollow: true,
  });
  assert.deepEqual(full, {
    app: "Musicx",
    version: 1,
    accent: "#aabbcc",
    lyricsPreviewStyle: {
      preset: "paper",
      currentSize: 20,
      nextSize: 13,
      align: "left",
      bold: true,
      showNext: true,
      currentColor: "auto",
      nextColor: "auto",
      background: "#f5efe6",
      opacity: 0.94, // 浅色底抬到不透明度下限
      width: 500,
      showTitle: false,
    },
    uiPrefs: { density: "compact", reduceMotion: true },
    trackFollow: true,
  });
  assert.deepEqual(Object.keys(full), ["app", "version", "accent", "lyricsPreviewStyle", "uiPrefs", "trackFollow"]);

  // 缺省参数：默认青蓝 + 经典歌词 + 舒适/自动 + 不跟随
  assert.deepEqual(buildAppearanceExport(), {
    app: "Musicx",
    version: 1,
    accent: DEFAULT_ACCENT,
    lyricsPreviewStyle: { ...DEFAULT_LYRICS_PREVIEW_STYLE },
    uiPrefs: { density: "comfortable", reduceMotion: false },
    trackFollow: false,
  });
  assert.deepEqual(buildAppearanceExport({}), buildAppearanceExport());

  // 非法/非布尔值归一化
  const icky = buildAppearanceExport({
    accent: "red",
    lyricsPreviewStyle: { preset: "neon", currentSize: 999, width: 999, showTitle: "no" },
    uiPrefs: { density: "bogus", reduceMotion: "yes" },
    trackFollow: "yes",
  });
  assert.equal(icky.accent, DEFAULT_ACCENT);
  assert.equal(icky.lyricsPreviewStyle.currentSize, 40);
  assert.equal(icky.lyricsPreviewStyle.width, 560);
  assert.equal(icky.lyricsPreviewStyle.showTitle, true);
  assert.equal(icky.lyricsPreviewStyle.preset, "neon");
  assert.deepEqual(icky.uiPrefs, { density: "comfortable", reduceMotion: false });
  assert.equal(icky.trackFollow, false);
});

test("parseAppearanceExport：解析并校验外观文件，非法输入抛中文错误", () => {
  const built = buildAppearanceExport({
    accent: "#a78bfa",
    lyricsPreviewStyle: { preset: "neon", width: 500, showTitle: false },
    uiPrefs: { density: "compact", reduceMotion: true },
    trackFollow: true,
  });
  // 字符串 / 对象两种输入都支持，输出与 buildAppearanceExport 同构
  assert.deepEqual(parseAppearanceExport(JSON.stringify(built)), built);
  assert.deepEqual(parseAppearanceExport(built), built);
  assert.equal(parseAppearanceExport(JSON.stringify(built)).app, "Musicx");
  assert.equal(parseAppearanceExport(JSON.stringify(built)).version, 1);

  // 缺失可选字段时用默认值；accent 规范化，浅色底透明度下限、宽度上限同样生效
  const partial = parseAppearanceExport({
    app: "Musicx",
    accent: "#ABC",
    lyricsPreviewStyle: { background: "#f5efe6", opacity: 0.2, width: 999, preset: "paper" },
  });
  assert.equal(partial.accent, "#aabbcc");
  assert.equal(partial.lyricsPreviewStyle.opacity, LIGHT_BACKGROUND_MIN_OPACITY);
  assert.equal(partial.lyricsPreviewStyle.width, 560);
  assert.deepEqual(partial.uiPrefs, { density: "comfortable", reduceMotion: false });
  assert.equal(partial.trackFollow, false);
  assert.equal(partial.version, 1);

  // 逐类错误：坏 JSON / 非对象 / 非 Musicx / 缺 accent / accent 非法
  const throwsWith = (input, pattern, label) => {
    assert.throws(() => parseAppearanceExport(input), pattern, label);
  };
  throwsWith("", /不是有效的 JSON 文件/, "空字符串");
  throwsWith("not json", /不是有效的 JSON 文件/, "坏 JSON");
  throwsWith("{broken", /不是有效的 JSON 文件/, "截断 JSON");
  throwsWith("null", /外观文件内容无效/, "null");
  throwsWith("[]", /外观文件内容无效/, "数组");
  throwsWith('"text"', /外观文件内容无效/, "字符串");
  throwsWith("123", /外观文件内容无效/, "数字");
  throwsWith(JSON.stringify({ app: "Other", accent: "#a78bfa" }), /这不是 Musicx 的外观文件/, "其它 app");
  throwsWith({ app: "musicx", accent: "#a78bfa" }, /这不是 Musicx 的外观文件/, "app 大小写敏感");
  throwsWith(JSON.stringify({ app: "Musicx" }), /外观文件缺少有效的主题色/, "缺 accent");
  throwsWith(JSON.stringify({ app: "Musicx", accent: "red" }), /外观文件缺少有效的主题色/, "accent 非法");
  throwsWith(JSON.stringify({ app: "Musicx", accent: "#12" }), /外观文件缺少有效的主题色/, "accent 位数不足");
  throwsWith(JSON.stringify({ app: "Musicx", accent: 123 }), /外观文件缺少有效的主题色/, "accent 非字符串");
  throwsWith(null, /外观文件内容无效/, "null 对象");
  throwsWith(undefined, /外观文件内容无效/, "undefined 对象");
});

test("resolveLyricsPreviewStyle：输出 currentContrast/nextContrast 估算与 width/showTitle", () => {
  const accent = "#a78bfa";
  const close = (actual, expected, label) => {
    assert.ok(Math.abs(actual - expected) < 0.02, `${label}: ${actual} ≈ ${expected}`);
  };

  const classic = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("classic"), accent);
  close(classic.currentContrast, 16.05, "classic current");
  close(classic.nextContrast, 6.44, "classic next");
  assert.equal(classic.width, 360);
  assert.equal(classic.showTitle, true);

  const minimal = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("minimal"), accent);
  assert.equal(minimal.width, 320);
  assert.equal(minimal.showTitle, false);
  assert.equal(minimal.weight, 500);

  const neon = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("neon"), accent);
  close(neon.currentContrast, 7.26, "neon current");
  close(neon.nextContrast, 6.71, "neon next");
  // 霓虹光晕只跟“深色底 + 当前句用主题色”，与 preset id 无关
  assert.equal(neon.shadow, "0 16px 40px rgba(0, 0, 0, 0.55), 0 0 32px rgba(var(--accent-rgb), 0.22)");

  // 高对比预设当前句是白色而非主题色 → 不叠加主题色光晕
  const contrastPreset = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("contrast"), accent);
  assert.equal(contrastPreset.current, "#ffffff");
  assert.equal(contrastPreset.shadow, "0 16px 40px rgba(0, 0, 0, 0.5)");
  close(contrastPreset.currentContrast, 21, "contrast current");
  close(contrastPreset.nextContrast, 15.48, "contrast next");

  const paper = resolveLyricsPreviewStyle(lyricsPreviewPresetStyle("paper"), accent);
  close(paper.currentContrast, 14.85, "paper current");
  close(paper.nextContrast, 5.22, "paper next");
  assert.equal(paper.width, 380);

  // 低对比度自定义色：提示阈值 4.5 会命中
  const low = resolveLyricsPreviewStyle({ currentColor: "#333333", nextColor: "#444444", background: "#000000" }, accent);
  close(low.currentContrast, 1.66, "low current");
  close(low.nextContrast, 2.16, "low next");
  assert.ok(low.currentContrast < 4.5);
  assert.ok(low.nextContrast < 4.5);
});

test("normalizeLyricsPreviewStyle：浮窗宽度裁剪并四舍五入到 10 的倍数，showTitle 仅布尔生效", () => {
  const widthOf = (raw) => normalizeLyricsPreviewStyle(raw).width;
  assert.equal(widthOf({}), 360);
  assert.equal(widthOf({ width: undefined }), 360);
  assert.equal(widthOf({ width: null }), 360);
  assert.equal(widthOf({ width: "not-a-number" }), 360);
  assert.equal(widthOf({ width: 220 }), 220);
  assert.equal(widthOf({ width: 560 }), 560);
  assert.equal(widthOf({ width: 100 }), 220);
  assert.equal(widthOf({ width: 999 }), 560);
  assert.equal(widthOf({ width: 219 }), 220);
  assert.equal(widthOf({ width: 225 }), 230);
  assert.equal(widthOf({ width: 234 }), 230);
  assert.equal(widthOf({ width: 235 }), 240);
  assert.equal(widthOf({ width: 355 }), 360);
  assert.equal(widthOf({ width: "500" }), 500);
  assert.equal(widthOf({ width: 0 }), 220);
  assert.equal(widthOf({ width: -50 }), 220);

  assert.equal(normalizeLyricsPreviewStyle({}).showTitle, true);
  assert.equal(normalizeLyricsPreviewStyle({ showTitle: undefined }).showTitle, true);
  assert.equal(normalizeLyricsPreviewStyle({ showTitle: false }).showTitle, false);
  assert.equal(normalizeLyricsPreviewStyle({ showTitle: true }).showTitle, true);
  for (const bad of ["false", 0, null, "no", {}]) {
    assert.equal(normalizeLyricsPreviewStyle({ showTitle: bad }).showTitle, true, JSON.stringify(bad));
  }
});

test("theme-boot.js：首屏写入 data-density/data-motion，跟随保存的界面偏好与系统“减少动效”", () => {
  const theme = JSON.stringify({ accent: "#a78bfa" });
  // 保存的偏好优先：compact + reduce
  const saved = runThemeBootWithAttrs(theme, { uiPrefs: JSON.stringify({ density: "compact", reduceMotion: true }) });
  assert.equal(saved.vars["--accent"], "#a78bfa");
  assert.deepEqual(saved.attrs, { "data-density": "compact", "data-motion": "reduce" });

  // 显式 reduceMotion:false 覆盖系统偏好
  assert.deepEqual(
    runThemeBootWithAttrs(theme, {
      uiPrefs: JSON.stringify({ density: "compact", reduceMotion: false }),
      matchMedia: true,
    }).attrs,
    { "data-density": "compact", "data-motion": "auto" },
  );

  // 无存储 / 坏 JSON / 空对象 / 数组：密度回落 comfortable，动效跟随系统 matchMedia
  for (const uiPrefs of [undefined, null, "{broken", "null", "{}", "[]"]) {
    const result = runThemeBootWithAttrs(theme, { uiPrefs, matchMedia: true });
    assert.deepEqual(result.attrs, { "data-density": "comfortable", "data-motion": "reduce" }, String(uiPrefs));
  }
  // 系统未开启减少动效 → auto
  assert.deepEqual(runThemeBootWithAttrs(theme, { matchMedia: false }).attrs, {
    "data-density": "comfortable",
    "data-motion": "auto",
  });
  // 无 matchMedia / 无存储 → comfortable + auto，且脚本不抛错
  const noMedia = runThemeBootWithAttrs(theme);
  assert.deepEqual(noMedia.attrs, { "data-density": "comfortable", "data-motion": "auto" });
  const noStorage = runThemeBootWithAttrs(theme, { omitStorage: true, matchMedia: true });
  assert.deepEqual(noStorage.attrs, { "data-density": "comfortable", "data-motion": "reduce" });
  assert.equal(noStorage.vars["--accent"], "#22d3ee");
  // 非法 density / 非布尔 reduceMotion 回落
  assert.deepEqual(
    runThemeBootWithAttrs(theme, { uiPrefs: JSON.stringify({ density: "weird", reduceMotion: "yes" }), matchMedia: true }).attrs,
    { "data-density": "comfortable", "data-motion": "reduce" },
  );
  // 只写 density 的旧数据：boot 侧 reduce 跟随系统（module 侧会回落 false，详见审查）
  assert.deepEqual(
    runThemeBootWithAttrs(theme, { uiPrefs: JSON.stringify({ density: "compact" }), matchMedia: true }).attrs,
    { "data-density": "compact", "data-motion": "reduce" },
  );
  // matchMedia 抛错时整个 uiPrefs 块被 catch，不抛错也不写 data-*（主题变量仍写入）
  const mediaThrows = runThemeBootWithAttrs(theme, { matchMedia: "throw" });
  assert.deepEqual(mediaThrows.attrs, {});
  assert.equal(mediaThrows.vars["--accent"], "#a78bfa");
  assert.equal(mediaThrows.vars["--accent-text"], "#a78bfa");
  // 假 root 没有 setAttribute：安全跳过属性写入，主题变量照常
  const noSetter = runThemeBootWithAttrs(theme, {
    uiPrefs: JSON.stringify({ density: "compact", reduceMotion: true }),
    noSetAttribute: true,
  });
  assert.deepEqual(noSetter.attrs, {});
  assert.equal(noSetter.vars["--accent"], "#a78bfa");
  assert.equal(noSetter.vars["--accent-text"], "#a78bfa");
  // 存储 getItem 抛错（隐私模式）：主题与偏好都回落默认，仍写 attrs
  const denied = runThemeBootWithAttrs(theme, { throwOnGet: true, matchMedia: true });
  assert.equal(denied.vars["--accent"], "#22d3ee");
  assert.equal(denied.vars["--accent-text"], "#22d3ee");
  assert.deepEqual(denied.attrs, { "data-density": "comfortable", "data-motion": "reduce" });
});

test("initTheme 在浏览器式环境下应用已保存的主题、界面偏好与歌词样式（且不持久化）", () => {
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const previousDocument = globalThis.document;
  const hadLocalStorage = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const previousLocalStorage = globalThis.localStorage;
  const vars = {};
  const attrs = {};
  const box = createFakeClassListTarget();
  const root = {
    style: {
      setProperty(name, value) {
        vars[name] = value;
      },
    },
    setAttribute(name, value) {
      attrs[name] = value;
    },
  };
  const store = createFakeStorage({
    [THEME_STORAGE_KEY]: JSON.stringify({ accent: "#fb923c" }),
    [UI_PREFS_STORAGE_KEY]: JSON.stringify({ density: "compact", reduceMotion: true }),
    [LYRICS_PREVIEW_STYLE_KEY]: JSON.stringify({ ...lyricsPreviewPresetStyle("neon"), width: 500, showTitle: false }),
  });
  try {
    globalThis.document = {
      documentElement: root,
      getElementById(id) {
        return id === "lyricsPreview" ? box : null;
      },
    };
    globalThis.localStorage = store;

    const theme = initTheme();
    assert.equal(theme.accent, "#fb923c");
    assert.equal(theme.presetId, "orange");
    assert.equal(theme.text, "#fb923c");
    // 8 个主题变量
    assert.equal(Object.keys(vars).length, 8);
    assert.equal(vars["--accent"], "#fb923c");
    assert.equal(vars["--accent-rgb"], "251, 146, 60");
    assert.equal(vars["--accent-ink"], "#07171a");
    assert.equal(vars["--accent-text"], "#fb923c");
    // 界面偏好写到 html 的 data-*
    assert.deepEqual(attrs, { "data-density": "compact", "data-motion": "reduce" });
    // 歌词浮窗样式应用到已存在的 #lyricsPreview（neon + width 500 + 隐藏标题栏）
    assert.equal(box.vars["--lp-current-size"], "22px");
    assert.equal(box.vars["--lp-bg-rgb"], "7, 11, 14");
    assert.equal(box.vars["--lp-bg-alpha"], "0.92");
    assert.equal(box.vars["--lp-current-color"], "#fb923c");
    assert.equal(box.vars["--lp-width"], "500px");
    assert.deepEqual(box.classListCalls, [["lp-headless", true]]);
    // initTheme 只应用、不写存储
    assert.equal(store.data.get(THEME_STORAGE_KEY), JSON.stringify({ accent: "#fb923c" }));
    assert.equal(store.data.get(UI_PREFS_STORAGE_KEY), JSON.stringify({ density: "compact", reduceMotion: true }));
    assert.equal(JSON.parse(store.data.get(LYRICS_PREVIEW_STYLE_KEY)).width, 500);
    assert.equal(store.data.size, 3);
  } finally {
    if (hadDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
    if (hadLocalStorage) globalThis.localStorage = previousLocalStorage;
    else delete globalThis.localStorage;
    // 恢复模块内主题缓存，避免影响其他用例
    applyTheme(DEFAULT_ACCENT, { root: null, persist: false });
  }
  assert.equal(accentColor(), DEFAULT_ACCENT);
});

test("外观方案 id 去重与导入校验：自动 id 不撞、缺 app/坏版本/坏歌词样式被拒绝", () => {
  // 同一毫秒内生成多个自动 id 也不重复
  const autos = [
    normalizeAppearanceScheme({ name: "A" }),
    normalizeAppearanceScheme({ name: "B" }),
    normalizeAppearanceScheme({ name: "C" }),
  ];
  assert.equal(new Set(autos.map((item) => item.id)).size, 3);
  for (const item of autos) assert.match(item.id, /^scheme-[a-z0-9]+$/);

  // 重复的手工 id：保存与读取时补后缀，避免按 id 应用/删除误伤
  const store = createFakeStorage();
  const saved = saveAppearanceSchemes([
    { id: "dup", name: "A" },
    { id: "dup", name: "B" },
    { id: "dup", name: "C" },
  ], store);
  assert.deepEqual(saved.map((item) => item.id), ["dup", "dup-1", "dup-2"]);
  assert.deepEqual(loadAppearanceSchemes(store).map((item) => item.id), ["dup", "dup-1", "dup-2"]);

  // 无 id 的存储项加载后也互不重复
  const store2 = createFakeStorage({
    [APPEARANCE_SCHEMES_STORAGE_KEY]: JSON.stringify([{ name: "A" }, { name: "B" }]),
  });
  const loaded = loadAppearanceSchemes(store2);
  assert.equal(loaded.length, 2);
  assert.notEqual(loaded[0].id, loaded[1].id);

  // build 空/非对象输入不抛
  assert.deepEqual(buildAppearanceExport(null), buildAppearanceExport());
  assert.deepEqual(buildAppearanceExport("x"), buildAppearanceExport());

  // 严格校验：必须带 app="Musicx"；版本缺失默认 1，非法/过高拒绝；歌词样式必须是对象
  assert.throws(() => parseAppearanceExport({ accent: "#a78bfa" }), /这不是 Musicx 的外观文件/);
  assert.throws(() => parseAppearanceExport({ app: "", accent: "#a78bfa" }), /这不是 Musicx 的外观文件/);
  assert.throws(() => parseAppearanceExport({ app: "Musicx", accent: "#a78bfa", version: 99 }), /不支持的外观文件版本：99/);
  assert.throws(() => parseAppearanceExport({ app: "Musicx", accent: "#a78bfa", version: "1" }), /不支持的外观文件版本/);
  assert.throws(() => parseAppearanceExport({ app: "Musicx", accent: "#a78bfa", lyricsPreviewStyle: "x" }), /歌词样式格式无效/);
  assert.equal(parseAppearanceExport({ app: "Musicx", accent: "#a78bfa", version: 1 }).lyricsPreviewStyle.preset, "classic");
});

test("spectrumPreviewSize：与后端 musicx/features/spectra.py 使用同一套频谱缓存尺寸", () => {
  assert.equal(SPECTRUM_HEIGHT, 512);
  // 与 tests/test_spectra.py 的用例表保持一致：60px/秒，夹在 1024–8192，对齐 256
  const cases = {
    0: [1024, 512],
    0.5: [1024, 512],
    12: [1024, 512],
    20: [1280, 512],
    30: [1792, 512],
    60: [3584, 512],
    120: [7168, 512],
    300: [8192, 512],
    9999: [8192, 512],
  };
  for (const [duration, [width, height]] of Object.entries(cases)) {
    assert.deepEqual(spectrumPreviewSize(Number(duration)), { width, height }, `duration=${duration}`);
  }
  // 非法/负数时长回落到最小尺寸，不会返回 null 或 NaN
  for (const value of [null, undefined, "", "abc", -5]) {
    assert.deepEqual(spectrumPreviewSize(value), { width: 1024, height: 512 }, `value=${value}`);
  }
});

test("逐字歌词：normalizeLyricWords 与 lyricWordState 驱动卡拉 OK 高亮", () => {
  const words = normalizeLyricWords([
    { text: "君", time: 0.23, duration: 0.74 },
    { text: "と", time: 0.97, duration: 0.17 },
    { text: " ", time: 1.14, duration: 0.01 },
    { text: "夏", time: 1.15, duration: 0.8 },
    { text: "bad", time: "oops", duration: 0.1 },
  ]);
  assert.equal(words.length, 3);
  assert.deepEqual(words.map((w) => w.text), ["君", "と", "夏"]);
  const line = { time: 0.23, text: "君と夏", words };
  assert.deepEqual(normalizeLyrics({ lanes: [{ kind: "original", lines: [line] }] }).lanes[0].lines[0].words, words);
  assert.equal(lyricWordState(line, 0.1).active, -1);
  assert.equal(lyricWordState(line, 0.23).active, 0);
  assert.equal(lyricWordState(line, 1.0).active, 1);
  assert.equal(lyricWordState(line, 2.0).active, 2);
  assert.equal(lyricWordState({ time: 0.23, text: "普通句" }, 1.0), null);
});

test("逐字编辑：按单字/按词重建、改字、拆分、合并、删除、平移、播放头打点", () => {
  assert.deepEqual(tokenizeLyricText("君と 夏"), ["君", "と ", "夏"]);
  assert.deepEqual(tokenizeLyricText("ki mi to na tsu", "word"), ["ki ", "mi ", "to ", "na ", "tsu"]);
  const built = buildWordsFromText("君と夏", 0.23, 3.94, "char");
  assert.equal(built.length, 3);
  assert.equal(built[0].time, 0.23);
  assert.equal(built[0].duration, 1.313);
  assert.ok(Math.abs(built.reduce((sum, w) => sum + w.duration, 0) - 3.94) < 0.002);

  const line = { time: 0.23, text: "君と夏", duration: 3.94 };
  syncLineWords(line, built);
  assert.equal(line.words.length, 3);
  assert.equal(line.text, "君と夏");

  const edited = updateLyricWord(built, 1, { text: "と！", time: 1.2, duration: 0.6 });
  assert.equal(edited[1].text, "と！");
  assert.equal(edited[1].time, 1.2);
  assert.equal(edited[0].duration, 0.97);
  assert.equal(built[1].text, "と", "原数组不被改动");

  const split = splitLyricWord(edited, 1, 0.5);
  assert.equal(split.length, 4);
  assert.equal(split[1].text, "と");
  assert.equal(split[2].text, "！");
  assert.equal(split[2].time, split[1].time + split[1].duration);
  const merged = mergeLyricWords(split, 1);
  assert.equal(merged.length, 3);
  assert.equal(merged[1].text, "と！");
  assert.equal(merged[1].duration, edited[1].duration);

  const removed = deleteLyricWord(edited, 1);
  assert.equal(removed.length, 2);
  assert.ok(Math.abs(removed[0].duration - (edited[0].duration + edited[1].duration)) < 0.002);
  const shifted = shiftLyricWords(edited, 0.05);
  assert.equal(shifted[0].time, 0.28);
  const stamped = stampLyricWordAt(edited, 1, 1.5);
  assert.equal(stamped[1].time, 1.5);
  assert.equal(stamped[0].duration, 1.27);
  assert.equal(edited[1].time, 1.2, "原数组不被改动");
});

test("时间线逐字直拖：分界与整字平移都保持整句总时长不变", () => {
  const words = [
    { text: "君", time: 0.2, duration: 0.8 },
    { text: "と", time: 1.0, duration: 0.4 },
    { text: "夏", time: 1.4, duration: 1.0 },
  ];
  const boundary = moveLyricWordBoundary(words, 1, 0.3);
  assert.equal(boundary[0].duration, 1.1);
  assert.equal(boundary[1].time, 1.3);
  assert.equal(boundary[1].duration, 0.1);
  assert.equal(boundary[2].time, 1.4);
  assert.ok(Math.abs(boundary[2].time + boundary[2].duration - 2.4) < 1e-6);
  assert.equal(words[0].duration, 0.8, "原数组不被改动");

  const clamped = moveLyricWordBoundary(words, 1, 99);
  assert.ok(clamped[0].duration > 0 && clamped[1].duration >= 0.01);
  assert.ok(Math.abs(clamped[2].time + clamped[2].duration - 2.4) < 1e-6);

  const moved = moveLyricWord(words, 1, 0.2, 0.2, 2.2);
  assert.equal(moved[0].duration, 1.0);
  assert.equal(moved[1].time, 1.2);
  assert.equal(moved[2].time, 1.6);
  assert.equal(moved[2].duration, 0.8);
  assert.ok(Math.abs(moved[2].time + moved[2].duration - 2.4) < 1e-6);

  const left = moveLyricWord(words, 1, -0.5, 0.2, 2.2);
  assert.equal(left[0].duration, 0.3);
  assert.equal(left[1].time, 0.5);
  assert.equal(left[2].time, 0.9);
  assert.equal(left[2].duration, 1.5);
  assert.ok(Math.abs(left[2].time + left[2].duration - 2.4) < 1e-6);
});

test("Timeline.hitTest：歌词块底部逐字带命中分界手柄与字身，上部仍为整句拖动", () => {
  const ctx = {
    setTransform() {}, clearRect() {}, save() {}, restore() {},
    fillRect() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    arcTo() {}, arc() {}, stroke() {}, fill() {}, fillText() {},
    setLineDash() {}, strokeRect() {}, drawImage() {}, clip() {}, rect() {},
    measureText(text) { return { width: String(text).length * 6 }; },
  };
  const canvas = {
    style: {}, width: 800, height: 400, clientWidth: 800, clientHeight: 400,
    getContext() { return ctx; }, addEventListener() {},
  };
  const layers = {
    wave: canvas, ruler: canvas, overlay: canvas, viewport: canvas,
    hbar: null, hthumb: null, vbar: null, vthumb: null,
  };
  const line = {
    time: 1,
    duration: 3,
    text: "君と夏",
    words: [
      { text: "君", time: 1, duration: 1 },
      { text: "と", time: 2, duration: 1 },
      { text: "夏", time: 3, duration: 1 },
    ],
  };
  const state = {
    pxPerSec: 100, viewOrigin: 0, tracks: [], markers: [],
    lyrics: { lanes: [{ id: "l1", name: "原文", kind: "original", offset_ms: 0, lines: [line] }] },
    viewDuration: 100, collapsedTracks: new Set(), selectedIds: new Set(), selectedLyrics: new Set(),
    playhead: 0, activeLyricLane: 0,
  };
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  let timeline;
  try {
    globalThis.window = { devicePixelRatio: 1 };
    globalThis.document = { getElementById() { return null; } };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.requestAnimationFrame = () => 1;
    timeline = new Timeline(layers, state);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
  // pxPerSec=100：line 起于 x=100，字分界在 x=200 / x=300；歌词轨 y=28..100，底部逐字带 y≈79..95
  const boundary = timeline.hitTest(200, 85);
  assert.equal(boundary.type, "lyric");
  assert.deepEqual(boundary.word, { index: 1, mode: "boundary" });
  const body = timeline.hitTest(250, 85);
  assert.deepEqual(body.word, { index: 1, mode: "move" });
  const upper = timeline.hitTest(200, 50);
  assert.equal(upper.word, null, "上半部分保持整句拖动");
  const rightEdge = timeline.hitTest(400, 85);
  assert.equal(rightEdge.edge, "end", "右边缘仍为整句时长手柄");
});
