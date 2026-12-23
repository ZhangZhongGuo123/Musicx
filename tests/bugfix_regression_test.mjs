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

  const appSource = source("static/js/app.js");
  assert.match(
    appSource,
    /function seekFromTimeline\(time, y\) \{[\s\S]*?timeline\.canSeekAtY\(y\)/,
    "时间线 seek 统一走歌词轨守卫",
  );
  assert.match(
    appSource,
    /seekFromTimeline\(hit\.time, point\.y\)/,
    "时间尺点击仍进入 seek 入口",
  );
  assert.doesNotMatch(
    appSource,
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

test("bugfix 4：监听变速如实标注会变调，不声称已实现 preservesPitch", () => {
  const player = source("static/js/player.js");
  const index = source("static/index.html");
  const app = source("static/js/app.js");
  const readme = source("README.md");

  assert.match(
    player,
    /AudioBufferSourceNode 没有 preservesPitch/,
    "播放器注释指出 AudioBufferSourceNode 没有该属性",
  );
  assert.doesNotMatch(
    player,
    /preservesPitch 默认 true/,
    "错误的“默认不变调”注释已移除",
  );
  assert.match(
    index,
    /id="playRate"[^>]*title="[^"]*监听会改变音调[^"]*"/,
    "速度下拉框提示监听会改变音调",
  );
  assert.doesNotMatch(
    index,
    /id="playRate"[^>]*title="[^"]*变速不变调/,
    "速度下拉框不再标称变速不变调",
  );
  assert.match(
    app,
    /监听速度 \$\{rate\}×（不改变工程与导出；监听会改变音调）/,
    "状态栏提示变速会变调",
  );
  assert.doesNotMatch(
    readme,
    /\*\*变速不变调\*\*/,
    "README 不再把监听速度描述成变速不变调",
  );
  assert.match(
    readme,
    /rubberband \/ `atempo`[\s\S]*?不受监听速度影响/,
    "README 说明导出链路不受监听速度影响",
  );
  assert.match(
    readme,
    /尚未实现，属于后续项/,
    "时间拉伸保持音高明确列为后续项",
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
    assert.equal(fillColumnsCalls[0][4], 800, "整段可见宽度都被填充，没有空白");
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
