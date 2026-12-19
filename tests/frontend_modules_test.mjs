import assert from "node:assert/strict";
import test from "node:test";

import { createAppState } from "../static/js/app-state.js";
import { renderAssetPanel } from "../static/js/asset-panel.js";
import { eqBandStages, trackEqBands } from "../static/js/audio-spec.js";
import {
  fillLyricDurations,
  lyricLineDuration,
  lyricLineEnd,
  normalizeLyrics,
  setLyricLineDuration,
  setLyricLineEnd,
  sortLaneLines,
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
import { locatorTimesOf } from "../static/js/timeline.js";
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
