// 四个 bug 的回归测试：与仓库现有前端测试一样用 node:test，零第三方依赖。
// 运行：node --test tests/bugfix_regression_test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Timeline } from "../static/js/timeline.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = (relativePath) => readFileSync(resolve(ROOT, relativePath), "utf8");

function withGlobals(values, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(globalThis, key));
    if (saved.get(key)) saved.set(`prev:${key}`, globalThis[key]);
    globalThis[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, existed] of saved) {
      if (key.startsWith("prev:")) continue;
      if (existed) globalThis[key] = saved.get(`prev:${key}`);
      else delete globalThis[key];
    }
  }
}

function fakeCanvas(recorder = null) {
  const ctx = {
    setTransform() {}, clearRect() {}, save() {}, restore() {},
    fillRect(...args) { if (recorder) recorder.fillRect.push(args); },
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    arcTo() {}, arc() {}, stroke() {}, fill() {},
    fillText(...args) { if (recorder) recorder.fillText.push(args); },
    setLineDash() {}, strokeRect() {}, drawImage() {}, clip() {}, rect() {},
    measureText(text) { return { width: String(text).length * 6 }; },
  };
  return {
    style: {}, width: 0, height: 0,
    clientWidth: 800, clientHeight: 400,
    getContext() { return ctx; },
    addEventListener() {},
  };
}

function makeTimeline(stateOverrides = {}, recorder = null) {
  const state = {
    pxPerSec: 2,
    viewOrigin: 0,
    tracks: [],
    markers: [],
    lyrics: { lanes: [] },
    viewDuration: 100000,
    collapsedTracks: new Set(),
    selectedIds: new Set(),
    selectedLyrics: new Set(),
    ...stateOverrides,
  };
  const canvas = fakeCanvas(recorder);
  const layers = {
    wave: canvas, ruler: canvas, overlay: canvas, viewport: canvas,
    hbar: null, hthumb: null, vbar: null, vthumb: null,
  };
  let timeline;
  withGlobals({
    window: { devicePixelRatio: 2 },
    document: { getElementById() { return null; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
  }, () => {
    timeline = new Timeline(layers, state);
  });
  return { timeline, state };
}

test("bugfix 1：低缩放跟随不再把 viewOrigin 量化成粗粒度阶梯", () => {
  const { timeline, state } = makeTimeline();
  assert.equal(timeline.dpr, 2, "测试以 2x DPR 覆盖设备像素网格吸附");

  const origins = [];
  for (let index = 0; index < 40; index += 1) {
    timeline.setOrigin(1.001 + index * 0.003);
    origins.push(state.viewOrigin);
  }

  assert.ok(
    Math.abs(origins[0] - 1.001) < 1e-12,
    "原点保留浮点值，不被吸附到 0.25 秒网格",
  );
  assert.equal(
    new Set(origins.map((value) => value.toFixed(9))).size,
    origins.length,
    "每帧推进都产生不同原点，没有重复台阶",
  );
  for (let index = 1; index < origins.length; index += 1) {
    const step = origins[index] - origins[index - 1];
    assert.ok(
      Math.abs(step - 0.003) < 1e-12,
      `第 ${index} 帧步长保持 0.003 秒（实际 ${step}）`,
    );
  }
  assert.ok(
    Math.abs(timeline.timeToX(1.001) - (1.001 - state.viewOrigin) * 2) < 1e-12,
    "时间到像素的映射继续使用浮点原点，像素对齐留给绘制阶段",
  );
});

test("bugfix 2：歌词轨点击不 seek，波形/时间尺仍可 seek", () => {
  // 用最小的 timeline 桩验证 canSeekAtY 的判定：28..100 是歌词轨，其余是波形/时间尺。
  const fakeTimeline = {
    lyricLaneAt(y) {
      return y >= 28 && y < 100 ? 0 : null;
    },
  };
  const canSeek = (y) => Timeline.prototype.canSeekAtY.call(fakeTimeline, y);

  assert.equal(canSeek(40), false, "歌词轨内的 y 不允许移动播放头");
  assert.equal(canSeek(10), true, "时间尺区域仍允许 seek");
  assert.equal(canSeek(120), true, "音频轨区域仍允许 seek");

  const transportSource = source("static/js/app/transport.js");
  const canvasSource = source("static/js/app/canvas-interaction.js");
  assert.match(
    transportSource,
    /function seekFromTimeline\(time, y\) \{[\s\S]*?timeline\.canSeekAtY\(y\)/,
    "时间线 seek 统一走歌词轨守卫",
  );
  assert.match(
    canvasSource,
    /seekFromTimeline\(hit\.time, point\.y\)/,
    "时间尺点击仍进入 seek 入口",
  );
  assert.doesNotMatch(
    transportSource + canvasSource,
    /seek\(Math\.max\(0, currentMarquee\.time \|\| 0\)\)/,
    "歌词轨 marquee 结束时的无条件 seek 已移除",
  );
});

test("bugfix 3：首次配置页覆盖 body 的 overflow:hidden", () => {
  const setupCss = source("static/css/setup.css");
  const setupHtml = source("static/setup.html");

  assert.match(
    setupCss,
    /body\s*\{[^}]*overflow:\s*hidden/s,
    "setup.css 原本把 body 锁成不可滚动",
  );
  const inlineStyle = setupHtml.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(inlineStyle, "setup.html 带内联覆盖样式");
  assert.match(inlineStyle[1], /html,\s*body\s*\{[^}]*overflow-y:\s*auto/s, "允许纵向滚动");
  assert.match(inlineStyle[1], /height:\s*auto/, "高度随内容增长");
  assert.match(inlineStyle[1], /min-height:\s*100%/, "内容不足一屏时仍铺满视口");
  assert.ok(
    setupHtml.indexOf("<style>") > setupHtml.indexOf("/static/css/setup.css"),
    "内联覆盖位于 setup.css 之后，级联顺序正确",
  );
  assert.doesNotMatch(
    setupHtml,
    /<body[^>]*class=["'][^"']*tools-page/,
    "setup 页没有 tools-page 类，不能依赖 tools.css 的覆盖",
  );
});

test("bugfix 4：监听变速用 WSOLA 真正实现不变调，文案与实现一致", () => {
  const player = source("static/js/player.js");
  const stretch = source("static/js/time-stretch.js");
  const index = source("static/index.html");
  const topbar = source("static/js/app/topbar.js");
  const readme = source("README.md");

  assert.match(
    player,
    /import \{ timeStretchBuffer \} from "\.\/time-stretch\.js"/,
    "播放器引入 WSOLA 时间拉伸模块",
  );
  assert.match(
    player,
    /source\.playbackRate\.value = stretched \? 1 : rate/,
    "拉伸缓冲以 1× 播放，避免 playbackRate 变调",
  );
  assert.match(
    stretch,
    /export function timeStretchBuffer/,
    "时间拉伸模块导出 timeStretchBuffer",
  );
  assert.doesNotMatch(
    player,
    /preservesPitch 默认 true/,
    "错误的“默认 preservesPitch”注释已移除",
  );
  assert.match(
    index,
    /id="playRate"[^>]*title="[^"]*变速不变调[^"]*"/,
    "速度下拉框提示变速不变调",
  );
  assert.doesNotMatch(
    index,
    /id="playRate"[^>]*title="[^"]*监听会改变音调/,
    "速度下拉框不再提示会变调",
  );
  assert.match(
    topbar,
    /监听速度 \$\{rate\}×（不改变工程与导出；变速不变调）/,
    "状态栏提示变速不变调",
  );
  assert.match(
    readme,
    /\*\*变速不变调\*\*/,
    "README 说明监听变速不变调",
  );
  assert.match(
    readme,
    /WSOLA 时间拉伸/,
    "README 说明使用 WSOLA 时间拉伸",
  );
  assert.match(
    readme,
    /rubberband \/ `atempo`[\s\S]*?不受监听速度影响/,
    "README 说明导出链路不受监听速度影响",
  );
  assert.doesNotMatch(
    readme,
    /尚未实现，属于后续项/,
    "README 不再把变速不变调列为后续项",
  );
});

test("bug 1（新一轮）：极大缩放下跨视口的歌词片段仍绘制且可命中", () => {
  const recorder = { fillText: [], fillRect: [] };
  const { timeline } = makeTimeline({
    pxPerSec: 2_000_000,
    viewOrigin: 11.5,
    viewDuration: 30,
    lyrics: {
      lanes: [{
        kind: "original",
        lines: [
          { time: 10, duration: 4, text: "跨视口的一句" },
          { time: 20, duration: 4, text: "远处的下一句" },
        ],
      }],
    },
  }, recorder);

  const chip = timeline.lyricChip(timeline.state.lyrics.lanes[0], timeline.state.lyrics.lanes[0].lines, 0, timeline.ctxWave);
  assert.ok(chip.x < -1_000_000 && chip.x + chip.width > 1_000_000,
    "第一句歌词的左边缘远在视口外，但整块覆盖当前视口");

  timeline.drawLyricsLane(timeline.ctxWave);
  assert.ok(
    recorder.fillText.some(([text, x]) => text === "跨视口的一句" && x === 9),
    "起点滚出左侧后，歌词文字仍贴在视口左边绘制",
  );
  const drawn = recorder.fillRect.filter(([x, , width]) => width > 700 && width < 1500);
  assert.ok(drawn.length > 0, "歌词块按视口范围裁剪绘制，而不是被整块剔除");

  const hit = timeline.hitTest(100, 48);
  assert.equal(hit.type, "lyric", "点击视口内歌词块仍能命中歌词片段");
  assert.equal(hit.index, 0, "命中的是第一句歌词");
});

test("bug 2（新一轮）：采样级缩放时采样窗口未到仍用已缓存金字塔波形", () => {
  const { timeline } = makeTimeline({
    pxPerSec: 2_000_000,
    viewOrigin: 0,
    viewDuration: 30,
    tracks: [],
    assetMap: new Map([["a1", { id: "a1", name: "a1" }]]),
  });
  const meta = {
    rate: 48000, total: 480000, duration: 10, gain: 1,
    levels: [{ bucket: 1, count: 480000 }, { bucket: 256, count: 1875 }],
  };
  const pairs = new Int16Array(1024 * 2);
  for (let i = 0; i < 1024; i += 1) {
    pairs[i * 2] = -12000;
    pairs[i * 2 + 1] = 12000;
  }
  const entry = {
    meta, metaState: "ready", retryTimer: null,
    blocks: new Map([["0:0", pairs]]), samples: new Map(), inflight: new Set(),
  };
  timeline.waves.assets.set("a1", entry);
  const ensureSamplesCalls = [];
  timeline.waves.ensureSamples = (...args) => ensureSamplesCalls.push(args);
  const fillColumnsCalls = [];
  const originalFillColumns = timeline.fillColumns.bind(timeline);
  const detailCalls = [];
  const originalSampleDetail = timeline.drawSampleDetail.bind(timeline);
  const placeholderCalls = [];
  const originalPlaceholder = timeline.drawWavePlaceholder.bind(timeline);
  timeline.fillColumns = (...args) => { fillColumnsCalls.push(args); return originalFillColumns(...args); };
  timeline.drawSampleDetail = (...args) => { detailCalls.push(args); return originalSampleDetail(...args); };
  timeline.drawWavePlaceholder = (...args) => placeholderCalls.push(args);

  try {
    const clip = { id: "c1", asset_id: "a1", start: 0, src_in: 0, src_out: 10 };
    const asset = { id: "a1", name: "a1" };
    timeline.drawClipWave(timeline.ctxWave, clip, asset, 0, 800, 8, 56, false, "#22d3ee");

    assert.equal(ensureSamplesCalls.length, 1, "采样级渲染发起了 PCM 窗口预取");
    assert.equal(detailCalls.length, 0, "采样窗口未到时还没有采样级细节");
    assert.equal(fillColumnsCalls.length, 1, "采样窗口未到时用已缓存金字塔数据画出波形");
    // 波形列现在锚定在素材内容桶上：每列宽 columnWidth（此处一个 1 采样桶跨 41.7px），
    // 列数 × 列宽 必须盖满 800px 视口，不能留空白。
    const columnCount = fillColumnsCalls[0][4];
    const columnWidth = fillColumnsCalls[0][6];
    assert.ok(
      columnCount * columnWidth >= 800,
      `列数 × 列宽 覆盖整段可见宽度（${columnCount} × ${columnWidth} = ${columnCount * columnWidth}）`,
    );
    assert.equal(placeholderCalls.length, 0, "没有退回占位虚线");

    // 采样窗口到位后切回采样级细节（此缩放下是折线 + 采样点，不再画粗金字塔）
    entry.samples.set("0", new Int16Array(24000).fill(8000));
    fillColumnsCalls.length = 0;
    timeline.drawClipWave(timeline.ctxWave, clip, asset, 0, 800, 8, 56, false, "#22d3ee");
    assert.equal(detailCalls.length, 1, "采样窗口到位后绘制采样级波形");
    assert.equal(fillColumnsCalls.length, 0, "到位后不再回退到金字塔占位");
    assert.equal(placeholderCalls.length, 0, "到位后仍无占位虚线");
  } finally {
    timeline.fillColumns = originalFillColumns;
    timeline.drawSampleDetail = originalSampleDetail;
    timeline.drawWavePlaceholder = originalPlaceholder;
  }
});

test("bug 3（新一轮）：低缩放跟随每帧推进时，同一内容列的波形高度不变（不抖动）", () => {
  // 构造一个稳定的金字塔素材：4 级桶大小 16/128/1024/8192，覆盖 300 秒。
  // 每列锚定在素材内容桶组上（group = round(samplesPerPixel / bucket)），
  // 因此同一内容桶组在不同视图原点下必须得到完全相同的 top/bottom。
  const rate = 48000;
  const duration = 300;
  const buckets = [16, 128, 1024, 8192];
  const levels = buckets.map((bucket) => ({ bucket, count: Math.ceil((rate * duration) / bucket) }));

  function buildEntry() {
    const blocks = new Map();
    for (let levelIndex = 0; levelIndex < levels.length; levelIndex += 1) {
      const { bucket, count } = levels[levelIndex];
      const mins = new Int16Array(count);
      const maxs = new Int16Array(count);
      for (let index = 0; index < count; index += 1) {
        const t = (index * bucket) / rate;
        const beat = Math.max(0, Math.sin(t * 2 * Math.PI)) ** 12;
        const amp = Math.round(25000 * beat + 7000 * (0.6 + 0.4 * Math.sin(t * 0.91)));
        mins[index] = -amp;
        maxs[index] = amp;
      }
      const BLOCK = 1024;
      for (let start = 0; start < count; start += BLOCK) {
        const n = Math.min(BLOCK, count - start);
        const pairs = new Int16Array(n * 2);
        for (let k = 0; k < n; k += 1) {
          pairs[k * 2] = mins[start + k];
          pairs[k * 2 + 1] = maxs[start + k];
        }
        blocks.set(`${levelIndex}:${Math.floor(start / BLOCK)}`, pairs);
      }
    }
    return {
      meta: { rate, total: rate * duration, duration, gain: 1, levels },
      metaState: "ready", retryTimer: null, blocks, samples: new Map(), inflight: new Set(),
    };
  }

  for (const pxPerSec of [2, 10, 60, 240]) {
    const { timeline, state } = makeTimeline({ pxPerSec, viewOrigin: 0, viewDuration: duration + 100 });
    timeline.width = 800;
    timeline.height = 400;
    timeline.waves.assets.set("a1", buildEntry());
    timeline.waves.ensureLevel = () => {};
    timeline.waves.ensureSamples = () => {};

    const clip = { id: "c1", asset_id: "a1", start: 0, src_in: 0, src_out: duration };
    const asset = { id: "a1", name: "a1" };
    let capture = null;
    timeline.fillColumns = (ctx, xs, tops, bots, count, color, columnWidth) => {
      capture = {
        xs: Array.from(xs.slice(0, count)),
        tops: Array.from(tops.slice(0, count)),
        bots: Array.from(bots.slice(0, count)),
        columnWidth,
      };
    };
    const render = (origin) => {
      state.viewOrigin = origin;
      capture = null;
      timeline.drawClipWave(timeline.ctxWave, clip, asset, 0, 800, 8, 84, false, "#22d3ee");
      return capture;
    };

    // 列的中心对应“素材内容时间”（片段从 0 开始、无偏移），用它当列的身份：
    // 同一内容时间在不同帧里必须是同一个桶组，所以 top/bottom 必须逐位相等。
    const baseOrigin = 0.5;
    const base = render(baseOrigin);
    assert.ok(base && base.xs.length > 0, `pxPerSec=${pxPerSec} 应至少画出一列`);
    const baseByTime = new Map();
    base.xs.forEach((x, index) => {
      baseByTime.set((baseOrigin + x / pxPerSec).toFixed(9), base.tops[index]);
    });

    for (let frame = 1; frame <= 60; frame += 1) {
      const origin = baseOrigin + frame * 0.003;
      const current = render(origin);
      assert.ok(current && current.xs.length > 0, `pxPerSec=${pxPerSec} 第 ${frame} 帧应画出波形`);
      current.xs.forEach((x, index) => {
        const key = (origin + x / pxPerSec).toFixed(9);
        if (!baseByTime.has(key)) return;
        assert.equal(
          current.tops[index],
          baseByTime.get(key),
          `pxPerSec=${pxPerSec} 第 ${frame} 帧内容列 ${key} 的波峰不应随原点变化`,
        );
      });
    }
  }
});

test("逐字歌词：全档缩放重绘不抛异常、不产生 NaN 坐标", () => {
  const strict = (method) => (...args) => {
    for (const value of args) {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new Error(`${method} got non-finite argument: ${args.join(",")}`);
      }
    }
  };
  const ctx = {
    setTransform() {}, clearRect() {}, save() {}, restore() {},
    fillRect: strict("fillRect"), beginPath() {}, closePath() {},
    moveTo() {}, lineTo() {}, arcTo() {}, arc() {}, stroke() {}, fill() {},
    fillText: strict("fillText"), setLineDash() {}, strokeRect() {},
    drawImage() {}, clip() {}, rect() {},
    measureText(text) { return { width: String(text).length * 6 }; },
  };
  const canvas = {
    style: {}, width: 1600, height: 600, clientWidth: 1600, clientHeight: 600,
    getContext() { return ctx; }, addEventListener() {},
  };
  const lanes = [{
    id: "l1", name: "原文", kind: "original", offset_ms: 0,
    lines: [{
      time: 0.23,
      duration: 3.94,
      text: "君と夏の終わり",
      words: [
        { text: "君", time: 0.23, duration: 0.74 },
        { text: "と", time: 0.97, duration: 0.17 },
        { text: "夏", time: 1.15, duration: 0.8 },
      ],
    }],
  }];
  const state = {
    pxPerSec: 60, viewOrigin: 0, tracks: [], markers: [],
    lyrics: { lanes, offset_ms: 0 }, viewDuration: 300,
    collapsedTracks: new Set(), selectedIds: new Set(), selectedLyrics: new Set(),
    playhead: 1.5, activeLyricLane: 0,
  };
  const layers = {
    wave: canvas, ruler: canvas, overlay: canvas, viewport: canvas,
    hbar: null, hthumb: null, vbar: null, vthumb: null,
  };
  let timeline;
  withGlobals({
    window: { devicePixelRatio: 2 },
    document: { getElementById() { return null; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
  }, () => {
    timeline = new Timeline(layers, state);
  });

  for (const zoom of [1, 2, 10, 60, 240, 1000, 10000, 100000, 1000000, 2000000]) {
    timeline.zoomTo(zoom, 1.5, 800);
    timeline.drawLyricsLane(ctx);
  }
});
