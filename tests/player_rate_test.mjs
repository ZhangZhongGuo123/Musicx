// 监听速度的时间换算回归：不依赖浏览器，用假 AudioContext 跑 Player。
// 运行：node --experimental-vm-modules tests/player_rate_test.mjs

let now = 0;

class FakeParam {
  constructor() { this.value = 1; this.targets = []; }
  setValueAtTime() {}
  linearRampToValueAtTime() {}
  setTargetAtTime(value) { this.targets.push(value); this.value = value; }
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
    this.sampleRate = 48000;
  }
  resume() { return Promise.resolve(); }
  createGain() { return new FakeNode(); }
  createAnalyser() {
    const node = new FakeNode();
    node.fftSize = 256;
    node.smoothingTimeConstant = 0.5;
    node.minDecibels = -100;
    node.maxDecibels = -30;
    Object.defineProperty(node, "frequencyBinCount", {
      get() { return this.fftSize / 2; },
    });
    node.getFloatFrequencyData = (array) => {
      for (let index = 0; index < array.length; index += 1) {
        array[index] = -40 - index * 0.01;
      }
    };
    return node;
  }
  createBiquadFilter() { return new FakeNode(); }
  createBuffer(channels, length, sampleRate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      get duration() { return length / sampleRate; },
      getChannelData(index) { return data[index]; },
    };
  }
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
  async decodeAudioData() { return this.createBuffer(1, 80000, 8000); }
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

// 2) 2x / 0.5x 时片段调度时间减半，并用 WSOLA 拉伸缓冲保持音高
for (const rate of [1, 2, 0.5]) {
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  const original = ctx.createBuffer(1, 80000, 8000); // 10 秒
  player.buffers.set("a1", original);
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
  assert(source.playbackRate.value === 1, `rate=${rate}：源节点以 1× 播放（不变调）`);
  assert(
    Math.abs(source.buffer.duration - 10 / rate) < 1e-4,
    `rate=${rate}：缓冲时长拉伸为 ${(10 / rate).toFixed(2)}s`,
  );
  assert(
    Math.abs(source.started.duration - 10 / rate) < 1e-4,
    `rate=${rate}：缓冲裁切长度按 1/rate 换算`,
  );
  if (rate === 1) {
    assert(source.buffer === original, "1× 直接复用原缓冲，不做拉伸");
  } else {
    assert(source.buffer !== original, `rate=${rate}：使用拉伸后的缓冲`);
    assert(player.stretched.has(`a1@${rate}`), `rate=${rate}：拉伸结果已缓存`);
  }
}

// 片段音量与轨道音量在播放期间直接改现有增益节点
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  const state = makeState(1);
  await player.play(0, state);
  const clipGain = player.clipGains.get("c1");
  const trackGain = player.trackGains.get("t1");
  player.updateClipGain("c1", 0.4);
  assert(clipGain.gain.value === 0.4, "播放中调低片段增益立即应用");
  state.tracks[0].volume = 0.6;
  player.applyMix(state);
  assert(trackGain.gain.value === 0.6, "播放中调节轨道音量立即应用");
  player.stop();
  assert(player.clipGains.size === 0, "停止时清理片段增益节点引用");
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

// 5) setRate 在播放中重新锚定，不跳播放头
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  ctx.currentTime = 0;
  await player.play(4, makeState(1));
  ctx.currentTime += 2;
  const before = player.currentTime();
  player.setRate(2);
  assert(Math.abs(player.currentTime() - before) < 1e-6, "setRate 后播放头位置不跳变");
  ctx.currentTime += 1;
  assert(Math.abs(player.currentTime() - (before + 2)) < 1e-6, "setRate 后按新速率继续前进");
}

// 6) 切换项目清空缓存，LRU 上限在停止后裁剪
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("old", { duration: 10 });
  player.clearBuffers();
  assert(player.buffers.size === 0, "clearBuffers 清空已解码缓存");

  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) });
  try {
    player.maxBufferEntries = 2;
    for (const id of ["a", "b", "c"]) {
      await player.decode({ id, url: `/x/${id}`, name: id });
    }
    assert(player.buffers.size === 3, "播放前解码的素材都保留");
    player.stop();
    assert(player.buffers.size === 2, "stop 后按上限裁剪最久未使用的缓冲");
    assert(!player.buffers.has("a") && player.buffers.has("b") && player.buffers.has("c"),
      "保留最近使用的两个缓冲");
  } finally {
    globalThis.fetch = oldFetch;
  }
}

// 7) EQ 实时频谱：前级 8192 点 FFT，20 Hz 起有频率分辨率；无轨道数据时返回 null
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  await player.play(0, makeState(1));
  const analyser = player.spectrumMeters.get("t1");
  assert(analyser && analyser.fftSize === 8192, "轨道频谱分析器使用 8192 点 FFT");
  assert(analyser.smoothingTimeConstant === 0.72, "频谱平滑系数 0.72，起落更跟手");
  assert(analyser.minDecibels === -96 && analyser.maxDecibels === 0, "频谱动态范围固定 -96..0 dBFS");
  assert(player.meters.get("t1").fftSize === 256, "电平表仍使用 256 点 FFT");
  const spectrum = player.getSpectrum("t1");
  assert(spectrum && spectrum.fftSize === 8192 && spectrum.sampleRate === 48000,
    "getSpectrum 返回采样率与 FFT 尺寸");
  assert(spectrum.data.length === 4096, "频谱有 4096 个频点（48 kHz 下 5.9 Hz/bin）");
  assert(Math.abs(spectrum.data[1] - -40.01) < 1e-3, "频谱为 dBFS 浮点数据");
  assert(player.getSpectrum("missing") === null, "没有分析器的轨道不回退到总输出频谱");
  player.stop();
  assert(player.getSpectrum("t1") === null, "停止后不再返回频谱");
  assert(player.spectrumMeters.size === 0 && player.spectrumSinks.size === 0,
    "停止后释放频谱分析器与零增益汇点");
}

// 8) updateTrackEq：拖动频段时直接改现有滤波器参数（不重建音频图），听感立即跟手
{
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.buffers.set("a1", { duration: 60 });
  await player.play(0, makeState(1));
  const filters = player.trackEq.get("t1");
  assert(filters && filters.length === 8 && filters[0].length === 4,
    "每条轨道预留 8 个频段，每段 4 个二阶滤波器");
  const bands = [
    { type: "lowshelf", freq: 90, gain: 5.5, q: 0.7 },
    { type: "peaking", freq: 620, gain: -3, q: 1.4 },
    { type: "highshelf", freq: 9500, gain: 2, q: 0.7 },
    { type: "peaking", freq: 4000, gain: 1.5, q: 2 },
  ];
  player.updateTrackEq("t1", bands);
  assert(filters[0][0].type === "lowshelf" && filters[2][0].type === "highshelf",
    "滤波器类型即时切换");
  assert(Math.abs(filters[0][0].frequency.value - 90) < 1e-6, "频率即时更新");
  assert(Math.abs(filters[1][0].gain.value - -3) < 1e-6, "增益即时更新");
  assert(Math.abs(filters[1][0].Q.value - 1.4) < 1e-6, "Q 即时更新");
  assert(filters[3][0].type === "peaking", "峰值频段类型同步");
  const highpass = { type: "highpass", freq: 120, gain: 0, q: 1, slope: 48 };
  player.updateTrackEq("t1", [...bands, highpass]);
  assert(filters[4].every((filter) => filter.type === "highpass"),
    "48 dB/oct 高通使用四级二阶滤波器");
  player.updateTrackEq("t1", [...bands, { ...highpass, enabled: false }]);
  assert(filters[4].every((filter) => filter.type === "peaking" && filter.gain.value === 0),
    "旁通频段保持单位增益");
  assert(player.trackGains.has("t1") && player.playing, "未重建正在播放的音频图");
  player.stop();
}

console.log(process.exitCode ? "\n有失败用例" : "\n全部通过");
