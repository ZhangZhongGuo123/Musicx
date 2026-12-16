// 监听速度的时间换算回归：不依赖浏览器，用假 AudioContext 跑 Player。
// 运行：node --experimental-vm-modules tests/player_rate_test.mjs

let now = 0;

class FakeParam {
  constructor() { this.value = 1; }
  setValueAtTime() {}
  linearRampToValueAtTime() {}
  setTargetAtTime() {}
  cancelScheduledValues() {}
}

class FakeNode {
  constructor() {
    this.gain = new FakeParam();
    this.frequency = new FakeParam();
    this.Q = new FakeParam();
    this.type = "";
  }
  connect() {}
  disconnect() {}
}

class FakeSource extends FakeNode {
  constructor() {
    super();
    this.playbackRate = new FakeParam();
    this.started = null;
  }
  start(when, offset, duration) {
    this.started = { when, offset, duration };
  }
  stop() {}
}

class FakeContext {
  constructor() {
    this.currentTime = 0;
    this.state = "running";
    this.destination = new FakeNode();
    this.sources = [];
  }
  resume() { return Promise.resolve(); }
  createGain() { return new FakeNode(); }
  createAnalyser() {
    const node = new FakeNode();
    node.fftSize = 256;
    return node;
  }
  createBiquadFilter() { return new FakeNode(); }
  createOscillator() {
    const node = new FakeSource();
    node.frequency = new FakeParam();
    return node;
  }
  createBufferSource() {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  async decodeAudioData() { return { duration: 60 }; }
}

globalThis.window = { AudioContext: FakeContext };
globalThis.fetch = async () => {
  throw new Error("测试不应发起网络请求");
};

const { Player, clampRate } = await import("../static/js/player.js");

function makeState(rate) {
  const clip = {
    id: "c1", asset_id: "a1", start: 2, src_in: 0, src_out: 10,
    gain: 1, fade_in: 0, fade_out: 0, envelope: [],
  };
  const track = { id: "t1", volume: 1, muted: false, solo: false, clips: [clip] };
  return {
    playRate: rate,
    tracks: [track],
    assetMap: new Map([["a1", { id: "a1", url: "/x", name: "x" }]]),
    metronome: false,
  };
}

function assert(condition, message) {
  if (!condition) {
    console.error(`FAIL ${message}`);
    process.exitCode = 1;
  } else {
    console.log(`ok   ${message}`);
  }
}

// 1) clampRate 的边界
assert(clampRate(0.5) === 0.5, "clampRate 保留 0.5");
assert(clampRate(0) === 1, "clampRate(0) 回落到 1");
assert(clampRate(-2) === 1, "clampRate 负数回落到 1");
assert(clampRate(99) === 4, "clampRate 上限 4");
assert(clampRate("1.5") === 1.5, "clampRate 接受字符串");

// 2) 2x 时片段调度时间要减半
for (const rate of [1, 2, 0.5]) {
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  const state = makeState(rate);
  ctx.currentTime = 0;
  await player.play(0, state);
  const source = ctx.sources[0];
  const now = 0.06; // play() 内部的 now = currentTime + 0.06
  const expected = now + 2 / rate;
  assert(
    Math.abs(source.started.when - expected) < 1e-6,
    `rate=${rate}：片段起点调度在 ${expected.toFixed(3)}s`,
  );
  assert(
    Math.abs(source.started.offset - 0) < 1e-6,
    `rate=${rate}：整个片段从头播`,
  );
  assert(source.playbackRate.value === rate, `rate=${rate}：playbackRate 已设置`);
}

// 3) 播放头读数按倍率走：墙上 1 秒，2x 应前进 2 秒素材
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  ctx.currentTime = 0;
  await player.play(4, makeState(2));
  player.startTime = ctx.currentTime;
  ctx.currentTime += 1;
  assert(
    Math.abs(player.currentTime() - 6) < 1e-6,
    "2x 播放 1 秒后播放头前进 2 秒",
  );
  assert(
    Math.abs(player.rate - 2) < 1e-9,
    "player.rate 记录当前速度",
  );
}

// 4) 0.5x：墙上 1 秒只前进 0.5 秒
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  ctx.currentTime = 0;
  await player.play(4, makeState(0.5));
  player.startTime = ctx.currentTime;
  ctx.currentTime += 1;
  assert(
    Math.abs(player.currentTime() - 4.5) < 1e-6,
    "0.5x 播放 1 秒后播放头前进 0.5 秒",
  );
}

console.log(process.exitCode ? "\n有失败用例" : "\n全部通过");
