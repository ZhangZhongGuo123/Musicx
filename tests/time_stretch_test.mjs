// WSOLA 变速不变调回归：验证时长换算与音高保持，不依赖浏览器。
// 运行：node --test tests/time_stretch_test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { timeStretchBuffer } from "../static/js/time-stretch.js";

const SAMPLE_RATE = 48000;
const TONE = 440;

function fakeContext() {
  return {
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData(index) { return data[index]; },
      };
    },
  };
}

function sineBuffer(ctx, seconds = 1, channels = 1) {
  const length = Math.round(SAMPLE_RATE * seconds);
  const buffer = ctx.createBuffer(channels, length, SAMPLE_RATE);
  for (let ch = 0; ch < channels; ch += 1) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.sin((2 * Math.PI * TONE * i) / SAMPLE_RATE);
    }
  }
  return buffer;
}

function estimateFrequency(data, sampleRate) {
  const from = Math.floor(data.length * 0.4);
  const to = Math.floor(data.length * 0.6);
  let crossings = 0;
  for (let i = from + 1; i < to; i += 1) {
    if ((data[i - 1] < 0) !== (data[i] < 0)) crossings += 1;
  }
  return crossings / 2 / ((to - from) / sampleRate);
}

function rms(data) {
  const from = Math.floor(data.length * 0.4);
  const to = Math.floor(data.length * 0.6);
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += data[i] * data[i];
  return Math.sqrt(sum / (to - from));
}

test("WSOLA 在 0.25×–4× 下时长精确、音高不变、幅度不衰减", () => {
  const ctx = fakeContext();
  const original = sineBuffer(ctx, 1);
  for (const rate of [0.25, 0.5, 0.75, 1.25, 1.5, 2, 4]) {
    const out = timeStretchBuffer(ctx, original, rate);
    assert.equal(out.sampleRate, SAMPLE_RATE, `rate=${rate} 采样率不变`);
    assert.equal(out.numberOfChannels, 1, `rate=${rate} 声道数不变`);
    assert.ok(
      Math.abs(out.length / SAMPLE_RATE - 1 / rate) < 1e-6,
      `rate=${rate} 时长为 1/rate`,
    );
    const freq = estimateFrequency(out.getChannelData(0), SAMPLE_RATE);
    assert.ok(
      Math.abs(freq - TONE) < 8,
      `rate=${rate} 主频保持 ${TONE}Hz（实测 ${freq.toFixed(1)}Hz）`,
    );
    assert.ok(
      rms(out.getChannelData(0)) > 0.65,
      `rate=${rate} 波形幅度未因相位抵消而衰减`,
    );
  }
});

test("1× 与非法倍率直接返回原缓冲，多声道保持同步", () => {
  const ctx = fakeContext();
  const stereo = sineBuffer(ctx, 1, 2);
  assert.equal(timeStretchBuffer(ctx, stereo, 1), stereo, "1× 直接返回原缓冲");
  assert.equal(timeStretchBuffer(ctx, stereo, 0), stereo, "非法倍率直接返回原缓冲");
  const out = timeStretchBuffer(ctx, stereo, 1.5);
  assert.equal(out.numberOfChannels, 2, "立体声保持双声道");
  assert.equal(out.length, Math.round(stereo.length / 1.5), "立体声时长按倍率换算");
  assert.ok(
    Math.abs(estimateFrequency(out.getChannelData(1), SAMPLE_RATE) - TONE) < 8,
    "第二声道音高同样保持",
  );
});
