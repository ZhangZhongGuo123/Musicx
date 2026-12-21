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

function fakeCanvas() {
  const ctx = {
    setTransform() {}, clearRect() {}, save() {}, restore() {},
    fillRect() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    arcTo() {}, arc() {}, stroke() {}, fill() {}, fillText() {},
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

function makeTimeline(stateOverrides = {}) {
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
  const canvas = fakeCanvas();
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
