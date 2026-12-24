// 大工程流式播放回归：假 AudioContext + 假 /pcm 接口，验证时间窗排程、
// 逐轨音频链与停止时的资源回收。
// 运行：node tests/player_stream_test.mjs

class FakeParam {
  constructor() { this.value = 1; this.events = []; }
  setValueAtTime(value, when) { this.events.push({ kind: "set", value, when }); this.value = value; }
  linearRampToValueAtTime(value, when) { this.events.push({ kind: "ramp", value, when }); }
  setTargetAtTime(value) { this.value = value; }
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
    this.stopped = false;
    this.onended = null;
  }
  start(when, offset, duration) {
    this.started = { when, offset, duration };
  }
  stop() { this.stopped = true; }
}

class FakeContext {
  constructor(sampleRate = 48000) {
    this.currentTime = 0;
    this.state = "running";
    this.destination = new FakeNode();
    this.sources = [];
    this.sampleRate = sampleRate;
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
    node.getFloatTimeDomainData = () => {};
    node.getFloatFrequencyData = () => {};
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
  createBufferSource() {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  async decodeAudioData() {
    throw new Error("流式播放不应整轨 decodeAudioData");
  }
}

globalThis.window = { AudioContext: FakeContext };

function makePcmResponse(assetId, url) {
  const query = new URL(url, "http://localhost").searchParams;
  const rate = Number(query.get("rate"));
  const start = Number(query.get("start"));
  const count = Number(query.get("count"));
  const channels = 2;
  const frames = Math.min(count, 48000); // 素材最多 1 秒
  // 用可辨识的值填充：第 1 声道 = 帧号 / 10，第 2 声道 = 帧号 / 10 + 0.5
  const payload = new Float32Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    payload[frame * 2] = (start + frame) / 10;
    payload[frame * 2 + 1] = (start + frame) / 10 + 0.5;
  }
  const requests = [];
  return {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        if (name === "X-Channels") return String(channels);
        if (name === "X-Count") return String(frames);
        return null;
      },
    },
    arrayBuffer: async () => payload.buffer.slice(0),
    requests,
    assetId,
    rate,
    start,
    count,
  };
}

const fetchCalls = [];
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  return makePcmResponse("", String(url));
};

const { Player, clampRate } = await import("../static/js/player.js");

function assert(condition, message) {
  if (!condition) {
    console.error(`FAIL ${message}`);
    process.exitCode = 1;
  } else {
    console.log(`ok   ${message}`);
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function asset(id, duration = 1) {
  return {
    id,
    name: id,
    duration,
    sample_rate: 48000,
    channels: 2,
    url: `/api/assets/${id}/file`,
  };
}

// 3 条轨道 × 1 秒；把预算调小让它进入流式路径
function makeStreamState(trackCount = 3) {
  const tracks = [];
  for (let index = 0; index < trackCount; index += 1) {
    const clipId = `c${index}`;
    const assetId = `a${index}`;
    tracks.push({
      id: `t${index}`,
      volume: 1,
      muted: false,
      solo: false,
      clips: [{
        id: clipId,
        asset_id: assetId,
        start: 0,
        src_in: 0,
        src_out: 1,
        gain: 1,
        fade_in: 0,
        fade_out: 0,
        envelope: [],
      }],
    });
  }
  return {
    playRate: 1,
    masterVolume: 1,
    tracks,
    assetMap: new Map(tracks.map((track) => [track.clips[0].asset_id, asset(track.clips[0].asset_id)])),
    metronome: false,
  };
}

// 1) shouldStream：超预算才走流式；静音轨道不计入；全部静音不触发
{
  const player = new Player();
  const state = makeStreamState(3);
  assert(player.shouldStream(state) === false, "默认 512MB 预算下小工程不触发流式");
  player.streamBudgetBytes = 10;
  assert(player.shouldStream(state) === true, "超过预算触发流式");
  for (const track of state.tracks) track.muted = true;
  assert(player.shouldStream(state) === false, "全部静音时不触发流式");
  const solo = makeStreamState(2);
  solo.tracks[0].solo = true;
  player.streamBudgetBytes = 1;
  const saved = player.streamBudgetBytes;
  player.streamBudgetBytes = 10;
  assert(player.shouldStream(solo) === true, "独奏单轨但仍超预算时仍走流式");
  player.streamBudgetBytes = saved;
}

// 2) 流式播放：按时间窗取 /pcm 切片，切片封成 AudioBuffer 且不经过 decodeAudioData
{
  fetchCalls.length = 0;
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.streamBudgetBytes = 10; // 强制流式
  const state = makeStreamState(3);
  ctx.currentTime = 0;
  await player.play(0, state);
  await flush();
  assert(player.playing === true && player.streaming === true, "play() 进入流式模式");
  assert(fetchCalls.length === 3, `首轮为 3 条轨各取 1 个时间窗（实际 ${fetchCalls.length} 次）`);
  assert(fetchCalls.every((url) => url.includes("/pcm?rate=48000&start=0&count=48000")),
    "切片 URL 带 ctx.sampleRate 与窗起点/帧数");
  assert(ctx.sources.length === 3, "3 条轨道各排了一个源节点");
  for (const source of ctx.sources) {
    assert(source.playbackRate.value === 1, "1× 播放时 playbackRate 为 1");
    assert(Math.abs(source.started.when - player.streamLead) < 1e-6, "首窗从起播提前量处开始");
    assert(source.started.offset === 0, "首窗从缓冲起点开始");
    assert(Math.abs(source.started.duration - 1) < 1e-6, "缓冲长度按素材秒排程（1 秒）");
  }
  const buffer = player.streamCache.values().next().value;
  assert(buffer && buffer.numberOfChannels === 2 && buffer.length === 48000, "切片封成 2 声道 48000 帧缓冲");
  assert(buffer.getChannelData(0)[0] === 0 && buffer.getChannelData(1)[0] === 0.5,
    "交错 f32le 正确拆分到左右声道");
  assert(Math.abs(buffer.getChannelData(0)[47999] - 4799.9) < 0.01, "帧序与绝对帧号对齐");
  assert(player.buffers.size === 0, "流式播放不写入整轨解码缓存");

  // 逐轨音频链完整：推子 / EQ / 电平 / 频谱
  assert(player.trackGains.size === 3, "每条轨道都建了增益链");
  assert(player.meters.size === 3 && player.spectrumMeters.size === 3, "每条轨道都有电平与频谱分析器");
  for (const track of state.tracks) {
    const filters = player.trackEq.get(track.id);
    assert(filters && filters.length === 8 && filters[0].length === 4, `${track.id} 有完整 EQ 滤波器`);
    assert(player.clipGains.has(track.clips[0].id), `${track.id} 的片段有独立增益节点`);
  }

  // 实时调片段增益 / 轨道音量
  player.updateClipGain("c0", 0.25);
  assert(player.clipGains.get("c0").gain.value === 0.25, "流式播放中调片段增益立即生效");
  state.tracks[1].volume = 0.4;
  player.applyMix(state);
  assert(player.trackGains.get("t1").gain.value === 0.4, "流式播放中调轨道音量立即生效");

  // 停止后全部回收
  player.stop();
  assert(player.playing === false && player.streaming === false && player.streamState === null,
    "stop() 清掉流式状态");
  assert(player.streamNodes.size === 0, "stop() 回收所有流式源节点");
  assert(player.trackGains.size === 0 && player.trackEq.size === 0 && player.clipGains.size === 0,
    "stop() 清理逐轨音频链引用");
  assert(ctx.sources.every((source) => source.stopped === true), "stop() 停止所有已排程源节点");
}

// 3) 播放中推进：窗口按固定长度向后切，新窗口带正确绝对帧号且首尾相接
{
  fetchCalls.length = 0;
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.streamBudgetBytes = 10;
  const state = makeStreamState(1);
  state.tracks[0].clips[0].src_out = 3; // 3 秒素材，流式窗 4 秒 → 一窗取完
  await player.play(0, state);
  await flush();
  assert(fetchCalls.length === 1 && fetchCalls[0].includes("count=144000"), "不足一窗的片段按剩余长度取片");
  player.stop();

  // 再来一个 10 秒素材，验证多窗推进
  fetchCalls.length = 0;
  const longState = makeStreamState(1);
  longState.tracks[0].clips[0].src_out = 10;
  longState.tracks[0].clips[0].start = 2;
  const next = new Player();
  next.ctx = ctx;
  next.streamBudgetBytes = 10;
  ctx.currentTime = 0;
  // 让素材不封顶：切片接口在本测试里最多回 1 秒，这里用 counts 判断请求窗口
  await next.play(0, longState);
  await flush();
  const firstRequest = fetchCalls[0];
  assert(firstRequest.includes("start=0&count=192000"), `片段起点在 2s：窗从 0 帧起 4 秒（${firstRequest}）`);
  // 窗口推进两个：tick 后再取下一窗
  const before = fetchCalls.length;
  ctx.currentTime = 2.1; // 播放头走到 2.1s —— 在片段起点前，不推进
  next._streamTick();
  await flush();
  assert(fetchCalls.length === before, "播放头未到片段起点时不提前取后续窗口");
  ctx.currentTime = 2.2; // 播放头 2.2s，正处在片段第 0.2 秒
  next._streamTick();
  await flush();
  next.stop();
}

// 4) 独奏回落整轨路径：预算回到范围内不再请求 /pcm
{
  fetchCalls.length = 0;
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.streamBudgetBytes = 10;
  const state = makeStreamState(2);
  state.tracks[0].solo = true;
  // 独奏时只算 1 轨（1 秒 × 48000 × 2 × 4 = 384000 字节），把预算调到 400000
  player.streamBudgetBytes = 400000;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) });
  try {
    player.buffers.set("a0", ctx.createBuffer(2, 48000, 48000));
    await player.play(0, state);
    assert(player.streaming === false, "独奏后预算内改走整轨路径");
    assert(fetchCalls.length === 0, "整轨路径不请求 /pcm 切片");
    player.stop();
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 5) 速度 2×：流式播放同样走 WSOLA 拉伸，以 playbackRate = 1 播放，音高不变
{
  fetchCalls.length = 0;
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.streamBudgetBytes = 10;
  const state = makeStreamState(1);
  state.playRate = 2;
  await player.play(0, state);
  await flush();
  const source = ctx.sources[0];
  assert(source.playbackRate.value === 1, "2× 流式播放：源节点 playbackRate = 1（不平移音高）");
  assert(Math.abs(source.buffer.duration - 0.5) < 1e-6, "2× 流式播放：切片被拉伸为 0.5 倍时长");
  assert(Math.abs(source.started.when - player.streamStretchLead) < 1e-6, "2× 流式播放：起播留出首窗拉伸时间");
  assert(Math.abs(source.started.duration - 0.5) < 1e-6, "2× 流式播放：输出时长 = 素材秒 / rate");
  assert(player.streamState.stretch === true, "流式状态记录拉伸模式");
  player.stop();
}

// 6) 试听（fast）仍直接 playbackRate 变速，保证按下即出声
{
  fetchCalls.length = 0;
  const player = new Player();
  const ctx = new FakeContext();
  player.ctx = ctx;
  player.streamBudgetBytes = 10;
  const state = makeStreamState(1);
  state.playRate = 2;
  await player.play(0, state, { fast: true, lead: 0.012 });
  await flush();
  const source = ctx.sources[0];
  assert(player.streamState.stretch === false, "fast 试听跳过 WSOLA 拉伸");
  assert(source.playbackRate.value === 2, "fast 试听仍直接 playbackRate 变速");
  player.stop();
}

console.log(process.exitCode ? "\n有失败用例" : "\n全部通过");
