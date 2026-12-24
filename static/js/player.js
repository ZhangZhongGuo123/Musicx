// Web Audio 多轨播放引擎
import { AUDIO_SPEC, clampValue, eqBandStages, trackEqBands } from "./audio-spec.js";
import { timeStretchBuffer } from "./time-stretch.js";

// 轨道 EQ 实时频谱：8192 点 FFT（48 kHz 下 5.9 Hz/bin，4096 个频点）
// 与常用显示动态范围；平滑系数比原来更低，频谱起落更跟手。
const SPECTRUM_FFT_SIZE = 8192;
const SPECTRUM_SMOOTHING = 0.72;
const SPECTRUM_MIN_DB = -96;
const SPECTRUM_MAX_DB = 0;

export class Player {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();
    // 变速不变调拉伸缓冲：key = `${assetId}@${rate}`，按源缓冲缓存复用
    this.stretched = new Map();
    this.pendingDecodes = new Map();
    this.bufferSizes = new Map();
    this.bufferOrder = [];
    this.bufferBytes = 0;
    this.bufferGeneration = 0;
    this.maxBufferEntries = 256;
    this.maxBufferBytes = 768 * 1024 * 1024;
    // 大工程流式播放：解码后总字节超过预算时，不再把整轨 PCM 塞进浏览器
    // （53 轨 × 3 分钟 ≈ 3.7GB），而是按时间窗向后端取 PCM 切片逐段排程，
    // 推子 / EQ / 静音 / 独奏 / 电平表仍走逐轨音频图，实时有效。
    this.streamBudgetBytes = 512 * 1024 * 1024;
    this.streamWindow = 4;        // 每个时间窗的时长（素材秒）
    this.streamLookahead = 6.5;   // 提前排程的素材秒数（约 1.6 个窗口）
    this.streamLead = 0.08;       // 流式播放起播提前量
    this.streamStretchLead = 0.6; // 变速不变调时多留一点起播时间给首窗 WSOLA 拉伸
    this.stretchPool = null;
    this.streamCacheBytes = 192 * 1024 * 1024;
    this.streaming = false;
    this.streamState = null;
    this.streamJobs = null;
    this.streamTimer = null;
    this.streamAbort = null;
    this.streamNodes = new Set();
    this.streamCache = new Map();
    this.streamCacheSizes = new Map();
    this.streamCacheOrder = [];
    this.streamCacheTotal = 0;
    this.streamPending = new Map();
    this.nodes = [];
    this.clipGains = new Map();
    this.trackGains = new Map();
    this.trackEq = new Map();
    this.trackEqInputs = new Map();
    this.trackEqActive = new Map();
    this.meters = new Map();
    // 前级（均衡前）频谱分析器：与电平表分开，避免 EQ 增益把频谱一起抬高
    this.spectrumMeters = new Map();
    this.spectrumSinks = new Map();
    this.masterGain = null;
    this.masterAnalyser = null;
    this.levelBuffer = null;
    this.freqBuffers = new Map();
    this.playing = false;
    this.startPos = 0;
    this.startTime = 0;
    this.rate = 1;
    this.metronomeTimer = null;
    this.metroNextIndex = null;
    this.metronomeState = null;
    this.playGeneration = 0;
  }

  ensureContext() {
    if (!this.ctx) {
      const Context = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Context();
    }
    return this.ctx;
  }

  async decode(asset) {
    if (!asset) throw new Error("素材不存在");
    if (this.buffers.has(asset.id)) {
      this._touchBuffer(asset.id);
      return this.buffers.get(asset.id);
    }
    // 启动预热和首次播放可能同时请求同一素材，复用同一个解码任务
    if (this.pendingDecodes.has(asset.id)) return this.pendingDecodes.get(asset.id);
    const generation = this.bufferGeneration;
    const task = (async () => {
      const response = await fetch(asset.url);
      if (!response.ok) throw new Error(`读取 ${asset.name} 失败`);
      const data = await response.arrayBuffer();
      const buffer = await this.ensureContext().decodeAudioData(data);
      // 解码期间若切换了项目，旧项目缓冲不要再写回新项目缓存
      if (generation === this.bufferGeneration) this._storeBuffer(asset.id, buffer);
      return buffer;
    })().finally(() => {
      if (this.pendingDecodes.get(asset.id) === task) this.pendingDecodes.delete(asset.id);
    });
    this.pendingDecodes.set(asset.id, task);
    return task;
  }

  _bufferSize(buffer) {
    const length = Number(buffer && buffer.length);
    const channels = Number(buffer && buffer.numberOfChannels) || 1;
    const sampleRate = Number(buffer && buffer.sampleRate);
    if (Number.isFinite(length) && Number.isFinite(sampleRate)) {
      return length * channels * 4;
    }
    return 0;
  }

  _storeBuffer(id, buffer) {
    if (this.buffers.has(id)) {
      this.bufferBytes -= this.bufferSizes.get(id) || 0;
    }
    this.buffers.set(id, buffer);
    this.bufferSizes.set(id, this._bufferSize(buffer));
    this.bufferBytes += this.bufferSizes.get(id) || 0;
    this._touchBuffer(id);
  }

  // 估算一条素材解码成 AudioBuffer 后的内存占用（float32 × 声道 × 时长）
  static decodedBytes(asset) {
    if (!asset) return 0;
    return Math.max(0, Number(asset.duration) || 0)
      * Math.max(8000, Number(asset.sample_rate) || 48000)
      * Math.max(1, Number(asset.channels) || 2) * 4;
  }

  // 是否需要流式播放：只统计实际会发声的轨道/片段，整轨解码超过预算才切换。
  // 用户独奏单轨时字节数回落到预算内，仍走原来的整轨解码路径。
  shouldStream(state) {
    const solo = (state.tracks || []).some((track) => track.solo);
    let bytes = 0;
    const seen = new Set();
    for (const track of state.tracks || []) {
      if (track.muted || (solo && !track.solo)) continue;
      for (const clip of track.clips || []) {
        if (seen.has(clip.asset_id)) continue;
        seen.add(clip.asset_id);
        bytes += Player.decodedBytes(state.assetMap.get(clip.asset_id));
        if (bytes > this.streamBudgetBytes) return true;
      }
    }
    return false;
  }

  // 目标采样率：跟随 AudioContext。素材可能是 44.1k / 48k / 192k，
  // 切片统一按 ctx.sampleRate 取回，Web Audio 不必再做重采样。
  _streamRate() {
    const rate = Number(this.ctx && this.ctx.sampleRate);
    return Number.isFinite(rate) && rate >= 8000 ? Math.round(rate) : 48000;
  }

  // 流式播放每条素材的切片采样率：优先取素材原生采样率（≤48k 时），
  // 这样后端 WAV 可以只按帧号 seek 直读，不必为每个 4 秒窗起一次 FFmpeg。
  // 48k 以上仍按 ctx 采样率取，避免 96k/192k 素材带宽翻倍。
  _streamRateFor(assetId, state) {
    const ctxRate = this._streamRate();
    const asset = state.assetMap && state.assetMap.get(assetId);
    const native = Number(asset && asset.sample_rate);
    const allowed = [8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000, 192000];
    if (Number.isFinite(native) && allowed.includes(native)
      && (native <= 48000 || native === ctxRate)) {
      return native;
    }
    return ctxRate;
  }

  _pcmUrl(assetId, rate, startFrame, count) {
    return `/api/assets/${encodeURIComponent(assetId)}/pcm?rate=${rate}&start=${startFrame}&count=${count}`;
  }

  // 正在播的时间窗永远不进 LRU 淘汰范围
  _touchStream(key) {
    if (!this.streamCache.has(key)) return;
    const index = this.streamCacheOrder.indexOf(key);
    if (index >= 0) this.streamCacheOrder.splice(index, 1);
    this.streamCacheOrder.push(key);
  }

  _trimStreamCache(protectedKeys = null) {
    while (this.streamCacheOrder.length > 96 || this.streamCacheTotal > this.streamCacheBytes) {
      let index = 0;
      while (index < this.streamCacheOrder.length && protectedKeys
        && protectedKeys.has(this.streamCacheOrder[index])) {
        index += 1;
      }
      if (index >= this.streamCacheOrder.length) break;
      const [key] = this.streamCacheOrder.splice(index, 1);
      this.streamCache.delete(key);
      this.streamCacheTotal -= this.streamCacheSizes.get(key) || 0;
      this.streamCacheSizes.delete(key);
    }
  }

  _storeStream(key, buffer) {
    if (!this.streamCache.has(key)) {
      this.streamCache.set(key, buffer);
      this.streamCacheSizes.set(key, this._bufferSize(buffer));
      this.streamCacheTotal += this.streamCacheSizes.get(key) || 0;
    }
    this._touchStream(key);
    this._trimStreamCache();
  }

  clearStreamCache() {
    this.streamCache.clear();
    this.streamCacheSizes.clear();
    this.streamCacheOrder = [];
    this.streamCacheTotal = 0;
    this.streamPending.clear();
  }

  // 取一块 PCM 切片并封成 AudioBuffer；同一切片并发请求复用同一个任务。
  // 响应体是小端 float32 交错采样：直接按声道拆分写入 AudioBuffer（不经过 decodeAudioData，
  // 避免大工程为几十条素材反复整轨解码）。
  async _streamBuffer(key, assetId, startFrame, count, rate, generation) {
    if (this.streamCache.has(key)) {
      this._touchStream(key);
      return this.streamCache.get(key);
    }
    if (this.streamPending.has(key)) return this.streamPending.get(key);
    const task = (async () => {
      const response = await fetch(this._pcmUrl(assetId, rate, startFrame, count), {
        signal: this.streamAbort ? this.streamAbort.signal : undefined,
      });
      if (!response.ok) throw new Error(`读取音频片段失败 (${response.status})`);
      const channels = Number(response.headers.get("X-Channels")) || 2;
      const frames = Number(response.headers.get("X-Count"));
      const raw = await response.arrayBuffer();
      const ctx = this.ensureContext();
      const available = Math.floor(raw.byteLength / 4 / channels);
      const total = Number.isFinite(frames) && frames > 0 ? Math.min(frames, available) : available;
      if (total <= 0) return null;
      const data = new Float32Array(raw, 0, total * channels);
      const buffer = ctx.createBuffer(channels, total, rate);
      if (channels === 2) {
        const left = buffer.getChannelData(0);
        const right = buffer.getChannelData(1);
        for (let frame = 0, index = 0; frame < total; frame += 1, index += 2) {
          left[frame] = data[index];
          right[frame] = data[index + 1];
        }
      } else {
        const target = buffer.getChannelData(0);
        for (let frame = 0; frame < total; frame += 1) target[frame] = data[frame * channels];
      }
      if (generation === this.bufferGeneration) this._storeStream(key, buffer);
      return buffer;
    })().finally(() => {
      if (this.streamPending.get(key) === task) this.streamPending.delete(key);
    });
    this.streamPending.set(key, task);
    return task;
  }

  // 片段的音量包络：把素材时间映射成增益（与整轨路径同一公式）
  _clipEnvelope(clip) {
    const length = clip.src_out - clip.src_in;
    const fadeIn = Math.min(clip.fade_in || 0, length);
    const fadeOut = Math.min(clip.fade_out || 0, length);
    const envelope = Array.isArray(clip.envelope) ? clip.envelope : [];
    const envelopeAt = (time) => {
      if (!envelope.length) return 1;
      if (time <= envelope[0].t) return envelope[0].gain;
      const last = envelope[envelope.length - 1];
      if (time >= last.t) return last.gain;
      for (let index = 0; index < envelope.length - 1; index += 1) {
        const left = envelope[index];
        const right = envelope[index + 1];
        if (time >= left.t && time <= right.t) {
          const span = Math.max(right.t - left.t, 1e-6);
          return left.gain + (right.gain - left.gain) * (time - left.t) / span;
        }
      }
      return 1;
    };
    const fadeFactor = (time) => {
      let factor = 1;
      if (fadeIn > 0 && time < fadeIn) factor *= Math.max(0, time / fadeIn);
      if (fadeOut > 0 && time > length - fadeOut) {
        factor *= Math.max(0, (length - time) / fadeOut);
      }
      return factor;
    };
    return { length, fadeIn, fadeOut, valueAt: (time) => envelopeAt(time) * fadeFactor(time) };
  }

  // 给一条轨道建音频链（首次出现时）：trackGain → 前级频谱 → 四段 Biquad → 电平表 → master。
  // 与整轨路径完全一致，所以推子 / EQ / 静音 / 独奏 / 电平 / 频谱在流式播放中照常工作。
  _ensureTrackChain(track, soloMode, masterGain) {
    this.ensureTrackChain(track, soloMode, masterGain);
  }

  ensureTrackChain(track, soloMode, masterGain) {
    if (this.trackGains.has(track.id)) return;
    const ctx = this.ctx;
    const trackGain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const audible = !track.muted && (!soloMode || track.solo);
    trackGain.gain.value = audible ? Math.max(0, track.volume) : 0;

    const spectrumAnalyser = ctx.createAnalyser();
    spectrumAnalyser.fftSize = SPECTRUM_FFT_SIZE;
    spectrumAnalyser.smoothingTimeConstant = SPECTRUM_SMOOTHING;
    spectrumAnalyser.minDecibels = SPECTRUM_MIN_DB;
    spectrumAnalyser.maxDecibels = SPECTRUM_MAX_DB;
    const spectrumSink = ctx.createGain();
    spectrumSink.gain.value = 0;
    trackGain.connect(spectrumAnalyser);
    spectrumAnalyser.connect(spectrumSink);
    spectrumSink.connect(masterGain);

    const bands = trackEqBands(track, { padToMax: true });
    // 滤波器节点保留 8 频段 × 4 级的完整结构（EQ 面板可随时调），但只把
    // 真正启用的级联进音频图：53 轨全接 32 个 Biquad 会把音频线程拖慢到
    // 不足实时，默认空 EQ 的轨道此时一个 Biquad 都不参与运算。
    const filters = bands.map(() => (
      Array.from({ length: 4 }, () => ctx.createBiquadFilter())
    ));
    const eqInput = ctx.createGain();
    trackGain.connect(eqInput);
    analyser.connect(masterGain);
    this.trackGains.set(track.id, trackGain);
    this.trackEq.set(track.id, filters);
    this.trackEqInputs.set(track.id, eqInput);
    this.meters.set(track.id, analyser);
    this.spectrumMeters.set(track.id, spectrumAnalyser);
    this.spectrumSinks.set(track.id, spectrumSink);
    this.updateTrackEq(track.id, bands, 0);
  }

  // 按当前启用的频段/级数接好 eqInput → [启用的 Biquad...] → analyser。
  // 拓扑没变（只是拖频率/增益）就不重连，避免播放中产生接缝。
  _wireTrackEq(trackId, filters, bands) {
    const eqInput = this.trackEqInputs.get(trackId);
    const analyser = this.meters.get(trackId);
    if (!eqInput || !analyser) return;
    const active = [];
    bands.forEach((band, index) => {
      const stages = eqBandStages(band);
      stages.forEach((_stage, stageIndex) => {
        const filter = filters[index] && filters[index][stageIndex];
        if (filter) active.push(filter);
      });
    });
    const signature = active.map((filter) => {
      for (let bi = 0; bi < filters.length; bi += 1) {
        const si = filters[bi].indexOf(filter);
        if (si >= 0) return `${bi}.${si}`;
      }
      return "?";
    }).join(",");
    if (this.trackEqActive.get(trackId) === signature) return;
    this.trackEqActive.set(trackId, signature);
    try { eqInput.disconnect(); } catch (error) { /* 尚未连接 */ }
    for (const stages of filters) {
      for (const filter of stages) {
        try { filter.disconnect(); } catch (error) { /* 尚未连接 */ }
      }
    }
    let node = eqInput;
    for (const filter of active) {
      node.connect(filter);
      node = filter;
    }
    node.connect(analyser);
  }

  // 把时间线时间 [tlStart, tlStart+dur) 的切片排到 AudioContext 的 when。
  // 切片已按 ctx.sampleRate 取回（1 秒素材 = 1 秒缓冲），变速用 playbackRate 直接缩放；
  // skip 是缓冲内要跳过的素材秒数（窗口已过去一截、从中间接上时用）。
  // 包络 / 淡入淡出都按「片段内素材秒」计，所以要减 clip.start 换算。
  _clipGainFor(job) {
    let node = this.clipGains.get(job.clip.id);
    if (!node) {
      node = this.ctx.createGain();
      node.gain.value = Math.max(0, job.clip.gain ?? 1);
      this.clipGains.set(job.clip.id, node);
      node.connect(this.trackGains.get(job.track.id));
    }
    return node;
  }

  _scheduleStreamSlice(job, slice, when, tlStart, dur, rate, skip = 0, stretched = false) {
    if (dur <= 1e-4) return;
    const ctx = this.ctx;
    const source = ctx.createBufferSource();
    source.buffer = slice;
    // 拉伸过的缓冲已经按素材秒 / rate 排好波：用 playbackRate = 1 播（音高不变）；
    // 未拉伸的原始切片直接以 playbackRate = rate 变速（试听/快速路径）。
    source.playbackRate.value = stretched ? 1 : rate;
    const bufferScale = stretched ? 1 / rate : 1;
    const skipBuf = Math.max(0, skip * bufferScale);
    const durBuf = Math.min(dur * bufferScale, Math.max(0, slice.duration - skipBuf));
    if (durBuf <= 1e-4) return;
    const playDur = durBuf / bufferScale;
    const gainNode = ctx.createGain();
    const { valueAt } = job;
    const localStart = tlStart - job.clip.start;
    const localEnd = localStart + playDur;
    const marks = new Set([localStart, localEnd]);
    if (job.fadeIn > 1e-4 && job.fadeIn > localStart && job.fadeIn < localEnd) marks.add(job.fadeIn);
    if (job.fadeOut > 1e-4) {
      const startOut = job.length - job.fadeOut;
      if (startOut > localStart && startOut < localEnd) marks.add(startOut);
    }
    for (const point of job.envelope) {
      if (point.t > localStart && point.t < localEnd) marks.add(point.t);
    }
    const points = [...marks].sort((a, b) => a - b);
    const gain = gainNode.gain;
    gain.setValueAtTime(Math.max(1e-6, valueAt(points[0])), when);
    for (const point of points.slice(1)) {
      gain.linearRampToValueAtTime(
        Math.max(1e-6, valueAt(point)),
        when + Math.max(0.0001, (point - localStart) / rate),
      );
    }
    source.connect(gainNode);
    gainNode.connect(this._clipGainFor(job));
    // start() 第三参数是缓冲秒数（不受 playbackRate 缩放）
    source.start(when, skipBuf, Math.max(0.0001, durBuf));
    source.onended = () => {
      this.streamNodes.delete(source);
      try { source.disconnect(); } catch (error) { /* 已断开 */ }
      try { gainNode.disconnect(); } catch (error) { /* 已断开 */ }
    };
    this.streamNodes.add(source);
  }

  // 流式变速的 WSOLA 拉伸池：把切片重排丢给 Worker，避免 53 轨同时拉伸卡主线程。
  // 队列按排程截止时间排序（先保证所有轨当前窗，再处理后续窗）；Worker 不可用时回退主线程。
  _activeStreamToken() {
    return this.streamState ? this.streamState.token : null;
  }

  _ensureStretchPool() {
    if (this.stretchPool !== null) return this.stretchPool;
    const pool = {
      ok: typeof Worker !== "undefined",
      workers: [],
      idle: [],
      queue: [],
      tasks: new Map(),
      seq: 1,
    };
    if (pool.ok) {
      const count = Math.max(1, Math.min(4, Math.round(
        (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 2,
      )));
      try {
        const workerUrl = new URL("./time-stretch-worker.js", import.meta.url);
        for (let index = 0; index < count; index += 1) {
          const worker = new Worker(workerUrl, { type: "module" });
          worker.onmessage = (event) => this._onStretchMessage(pool, worker, event);
          worker.onerror = () => this._failStretchPool(pool);
          pool.workers.push(worker);
          pool.idle.push(worker);
        }
      } catch (error) {
        pool.ok = false;
      }
    }
    this.stretchPool = pool;
    return pool;
  }

  _pumpStretchPool(pool) {
    while (pool.ok && pool.idle.length && pool.queue.length) {
      const task = pool.queue.shift();
      if (task.token !== this._activeStreamToken()) {
        task.resolve(null);
        continue;
      }
      const worker = pool.idle.pop();
      pool.tasks.set(task.id, task);
      try {
        worker.postMessage(
          { id: task.id, rate: task.rate, channels: task.channels },
          task.channels.map((channel) => channel.buffer),
        );
      } catch (error) {
        pool.tasks.delete(task.id);
        pool.idle.push(worker);
        task.resolve(null);
      }
    }
  }

  _onStretchMessage(pool, worker, event) {
    const data = event.data || {};
    const task = pool.tasks.get(data.id);
    pool.tasks.delete(data.id);
    if (pool.ok && pool.idle.indexOf(worker) < 0) pool.idle.push(worker);
    if (task) {
      if (!data.channels || data.error || task.token !== this._activeStreamToken()) {
        task.resolve(null);
      } else {
        task.resolve(data.channels);
      }
    }
    this._pumpStretchPool(pool);
  }

  _failStretchPool(pool) {
    if (!pool.ok) return;
    pool.ok = false;
    for (const task of pool.tasks.values()) task.resolve(null);
    pool.tasks.clear();
    for (const task of pool.queue) task.resolve(null);
    pool.queue = [];
    for (const worker of pool.workers) {
      try { worker.terminate(); } catch (error) { /* 已终止 */ }
    }
    pool.workers = [];
    pool.idle = [];
  }

  _cancelStretchTasks() {
    const pool = this.stretchPool;
    if (!pool) return;
    for (const task of pool.queue) task.resolve(null);
    pool.queue = [];
  }

  // 拉伸窗口缓冲的首尾各做 2 ms 淡入淡出：每个 4 秒窗独立做 WSOLA，
  // 窗与窗接缝处的相位不保证连续，2 ms 斜坡淡掉即可避免接缝 tick。
  _applyStretchEdgeFade(buffer) {
    const sampleRate = Number(buffer.sampleRate) || 48000;
    const length = Number(buffer.length) || 0;
    const fade = Math.min(Math.floor(sampleRate * 0.002), Math.floor(length / 4));
    if (fade <= 1) return buffer;
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      const data = buffer.getChannelData(channel);
      for (let index = 0; index < fade; index += 1) {
        const gain = index / fade;
        data[index] *= gain;
        data[length - 1 - index] *= gain;
      }
    }
    return buffer;
  }

  _stretchSliceMain(slice, rate) {
    const stretched = timeStretchBuffer(this.ensureContext(), slice, rate);
    if (!stretched || stretched === slice) return stretched;
    return this._applyStretchEdgeFade(stretched);
  }

  _buildStretchedBuffer(slice, channels) {
    const length = channels[0] ? channels[0].length : 0;
    if (!length) return null;
    const buffer = this.ensureContext().createBuffer(channels.length, length, slice.sampleRate);
    for (let channel = 0; channel < channels.length; channel += 1) {
      buffer.getChannelData(channel).set(channels[channel]);
    }
    return this._applyStretchEdgeFade(buffer);
  }

  _stretchStreamSlice(slice, rate, token, deadline = 0) {
    const pool = this._ensureStretchPool();
    if (!pool.ok) return Promise.resolve(this._stretchSliceMain(slice, rate));
    const channels = [];
    for (let channel = 0; channel < slice.numberOfChannels; channel += 1) {
      channels.push(new Float32Array(slice.getChannelData(channel)));
    }
    return new Promise((resolve) => {
      const task = { id: pool.seq, token, rate, channels, deadline, resolve };
      pool.seq += 1;
      // 按截止时间插入，保证所有轨的当前窗先于后续窗拉伸
      let index = pool.queue.length;
      while (index > 0 && pool.queue[index - 1].deadline > task.deadline) index -= 1;
      pool.queue.splice(index, 0, task);
      this._pumpStretchPool(pool);
    }).then((data) => {
      if (data) return this._buildStretchedBuffer(slice, data);
      if (token === this._activeStreamToken() && this.playing) {
        return this._stretchSliceMain(slice, rate);
      }
      return null;
    });
  }

  // 预取播放头前方的时间窗切片并排程。
  // 每个片段按固定长度时间窗向前推进（job.cursor），窗口一经排程就一次性排完整窗，
  // 所以相邻窗口首尾相接、不会重叠；并发只用来同时取几十条轨的同一窗。
  _pumpStream() {
    const stream = this.streamState;
    if (!stream || !this.playing) return;
    const ctx = this.ctx;
    const rate = this.rate;
    const now = ctx.currentTime;
    const current = this.currentTime();
    const horizon = current + this.streamLookahead;
    const generation = this.bufferGeneration;
    const stretch = Boolean(stream.stretch);

    const schedule = (job, key, windowStart, windowEnd, firstFrame, frames) => {
      const when = job.startsAt + (windowStart - job.clipStart) / rate;
      const finishSlice = (slice, stretched) => {
        if (!slice || !this.streamState || this.streamState.token !== stream.token) return;
        if (!this.playing) return;
        // 拉伸后的缓冲时长是素材秒 / rate，换算回素材秒再裁窗尾
        const rawDuration = stretched ? slice.duration * rate : slice.duration;
        const dur = Math.min(windowEnd - windowStart, rawDuration);
        if (dur <= 1e-4) return;
        const at = this.ctx.currentTime + 0.005;
        // 网络/拉伸慢导致窗口已经过去一截：从窗内已过去的位置接上；整窗都过期就跳过
        const skip = Math.max(0, (at - when) * rate);
        if (skip >= dur - 0.005) return;
        this._scheduleStreamSlice(
          job, slice, Math.max(at, when), windowStart + skip, dur - skip, rate, skip, stretched,
        );
      };
      const startSlice = (slice) => {
        if (!slice || !this.streamState || this.streamState.token !== stream.token) return;
        if (!this.playing) return;
        if (!stretch) {
          finishSlice(slice, false);
          return;
        }
        this._stretchStreamSlice(slice, rate, stream.token, when)
          .then((stretched) => {
            if (stretched) finishSlice(stretched, true);
          })
          .catch(() => { /* 单窗拉伸失败跳过，后续窗口继续 */ });
      };
      const cached = this.streamCache.get(key);
      if (cached) {
        this._touchStream(key);
        startSlice(cached);
        return;
      }
      this._streamBuffer(key, job.assetId, firstFrame, frames, job.sampleRate, generation)
        .then(startSlice)
        .catch(() => { /* 切片失败不打断整段；后续窗口继续尝试 */ });
    };

    for (const job of stream.jobs) {
      const sampleRate = job.sampleRate;
      // 一个片段一次最多排两窗，其余留给后续 tick，避免一次建太多源节点
      let scheduled = 0;
      while (job.cursor < job.endsAt - 1e-6 && job.cursor < horizon && scheduled < 2) {
        const windowStart = job.cursor;
        const windowEnd = Math.min(windowStart + this.streamWindow, job.endsAt);
        if (windowEnd <= windowStart + 1e-4) { job.cursor = job.endsAt; break; }
        const frames = Math.max(1, Math.round((windowEnd - windowStart) * sampleRate));
        // 时间线时间 windowStart → 素材时间 src = src_in + (windowStart - clip.start)
        const firstFrame = Math.round((job.clip.src_in + (windowStart - job.clip.start)) * sampleRate);
        const key = `${job.assetId}:${sampleRate}:${firstFrame}:${frames}`;
        job.cursor = windowEnd;
        schedule(job, key, windowStart, windowEnd, firstFrame, frames);
        scheduled += 1;
      }
    }
  }

  _streamTick() {
    if (!this.streamState || !this.playing) return;
    const stream = this.streamState;
    const now = this.ctx.currentTime;
    // 只保留当前窗和下一窗的切片，其余按 LRU 淘汰（每窗几十 MB，留多了会撑爆内存）
    const keep = new Set();
    for (const job of stream.jobs) {
      const rate = job.sampleRate;
      const played = job.clipStart + (now - job.startsAt) * this.rate;
      const firstWindow = Math.max(0, Math.floor((played - job.clipStart) / this.streamWindow));
      for (let n = firstWindow; n <= firstWindow + 1; n += 1) {
        const start = job.clipStart + n * this.streamWindow;
        if (start >= job.endsAt) break;
        const end = Math.min(start + this.streamWindow, job.endsAt);
        const frames = Math.max(1, Math.round((end - start) * rate));
        const srcIn = job.clip.src_in + (start - job.clip.start);
        keep.add(`${job.assetId}:${rate}:${Math.round(srcIn * rate)}:${frames}`);
      }
    }
    this._trimStreamCache(keep);
    this._pumpStream();
  }

  async _playStream(from, state, options = {}) {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume();
    const rate = clampRate(state.playRate);
    this.rate = rate;
    const soloMode = state.tracks.some((track) => track.solo);
    // 非 1× 监听走 WSOLA 拉伸（变速不变调）：切片重排成 素材秒 / rate 的缓冲，
    // 以 playbackRate = 1 播放；试听（fast）仍直接 playbackRate 变速保证按下即出声。
    const stretch = Math.abs(rate - 1) > 1e-6 && !options.fast;
    const baseLead = Number.isFinite(options.lead) ? options.lead : this.streamLead;
    const lead = stretch ? Math.max(baseLead, this.streamStretchLead) : baseLead;
    const now = ctx.currentTime + Math.max(0.005, lead);

    const masterGain = ctx.createGain();
    const masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 256;
    masterGain.gain.value = clampMasterVolume(state.masterVolume);
    masterGain.connect(masterAnalyser);
    masterAnalyser.connect(ctx.destination);
    this.masterGain = masterGain;
    this.masterAnalyser = masterAnalyser;

    const jobs = [];
    let end = 0;
    for (const track of state.tracks) {
      const audible = !track.muted && (!soloMode || track.solo);
      for (const clip of track.clips || []) {
        const length = clip.src_out - clip.src_in;
        const clipEnd = clip.start + length;
        if (clipEnd <= from + 0.002) continue;
        end = Math.max(end, clipEnd);
        if (!audible) continue;
        const clipStart = Math.max(clip.start, from);
        const env = this._clipEnvelope(clip);
        jobs.push({
          clip,
          track,
          assetId: clip.asset_id,
          clipStart,
          endsAt: clipEnd,
          cursor: clipStart,
          startsAt: now + (clipStart - from) / rate,
          length: env.length,
          envelope: Array.isArray(clip.envelope) ? clip.envelope : [],
          fadeIn: env.fadeIn,
          fadeOut: env.fadeOut,
          valueAt: env.valueAt,
        });
      }
    }
    if (!jobs.length) return { skippedClips: [] };

    for (const job of jobs) job.sampleRate = this._streamRateFor(job.assetId, state);
    for (const track of state.tracks) this._ensureTrackChain(track, soloMode, masterGain);
    for (const track of state.tracks) {
      if (this.trackGains.has(track.id)) this.updateTrackEq(track.id, trackEqBands(track), 0);
    }

    this.streamState = {
      token: (this.streamState && this.streamState.token ? this.streamState.token : 0) + 1,
      jobs,
      end,
      stretch,
      rate,
    };
    this.playing = true;
    this.streaming = true;
    this.startPos = from;
    this.startTime = now;
    this.streamAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    this.applyMix(state);
    if (state.metronome) this.startMetronome(state);
    this._streamTick();
    if (this.streamTimer) clearInterval(this.streamTimer);
    this.streamTimer = setInterval(() => this._streamTick(), 200);
    return { skippedClips: [] };
  }

  _touchBuffer(id) {
    if (!this.buffers.has(id)) return;
    const index = this.bufferOrder.indexOf(id);
    if (index >= 0) this.bufferOrder.splice(index, 1);
    this.bufferOrder.push(id);
  }

  _trimBufferCache(protectedIds = null) {
    while (
      this.bufferOrder.length > this.maxBufferEntries
      || this.bufferBytes > this.maxBufferBytes
    ) {
      let index = 0;
      while (index < this.bufferOrder.length && protectedIds
        && protectedIds.has(this.bufferOrder[index])) {
        index += 1;
      }
      if (index >= this.bufferOrder.length) break;
      const [id] = this.bufferOrder.splice(index, 1);
      this.buffers.delete(id);
      this.bufferBytes -= this.bufferSizes.get(id) || 0;
      this.bufferSizes.delete(id);
    }
    // 源缓冲被淘汰后，对应拉伸结果也失效
    for (const key of this.stretched.keys()) {
      if (!this.buffers.has(key.slice(0, key.lastIndexOf("@")))) this.stretched.delete(key);
    }
  }

  clearBuffers() {
    this.bufferGeneration += 1;
    this.buffers.clear();
    this.stretched.clear();
    this.bufferSizes.clear();
    this.bufferOrder = [];
    this.bufferBytes = 0;
    this.pendingDecodes.clear();
    this.clearStreamCache();
  }

  // 变速不变调：按素材 + 倍率缓存 WSOLA 拉伸结果，避免每次点播放重新计算
  async _stretchedBuffer(id, buffer, rate) {
    const key = `${id}@${rate}`;
    if (this.stretched.has(key)) return this.stretched.get(key);
    const result = timeStretchBuffer(this.ensureContext(), buffer, rate);
    this.stretched.set(key, result);
    return result;
  }

  // 启动阶段把时间线用到的素材预先取回并解码，避免第一次点播放时整段卡住。
  // 大工程整轨解码会超出内存预算：加载启动页（boot）只预读当前视口附近没意义，
  // 所以超过预算时干脆不预热，播放时走流式时间窗。
  async preload(state, onProgress) {
    const ids = [];
    const seen = new Set();
    let plannedBytes = 0;
    let overBudget = false;
    for (const track of state.tracks) {
      for (const clip of track.clips) {
        if (seen.has(clip.asset_id)) continue;
        const bytes = Player.decodedBytes(state.assetMap.get(clip.asset_id));
        if (plannedBytes + bytes > this.streamBudgetBytes) { overBudget = true; break; }
        seen.add(clip.asset_id);
        ids.push(clip.asset_id);
        plannedBytes += bytes;
      }
      if (overBudget) break;
    }
    if (overBudget) return { total: 0, failed: 0, streaming: true };
    const total = ids.length;
    if (!total) return { total: 0, failed: 0 };

    this.ensureContext();
    let cursor = 0;
    let done = 0;
    let failed = 0;
    const worker = async () => {
      while (cursor < total) {
        const id = ids[cursor];
        cursor += 1;
        const asset = state.assetMap.get(id);
        try {
          await this.decode(asset);
        } catch (error) {
          failed += 1;
        }
        done += 1;
        if (onProgress) onProgress(done / total, asset, done, total);
      }
    };
    const workers = [];
    const concurrency = Math.min(3, total);
    for (let index = 0; index < concurrency; index += 1) workers.push(worker());
    await Promise.all(workers);
    return { total, failed };
  }

  async play(from, state, options = {}) {
    this.stop();
    const generation = this.playGeneration;
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume();
    if (generation !== this.playGeneration) return;

    // 监听速度：1 表示原速。时间轴一律按"素材秒"走，实际耗时是 素材秒 / rate，
    // 所以下面所有 AudioContext 时间都要除以 rate，播放头读数反而不用改。
    const rate = clampRate(state.playRate);
    this.rate = rate;

    const soloMode = state.tracks.some((track) => track.solo);
    const jobs = [];
    for (const track of state.tracks) {
      for (const clip of track.clips) {
        const end = clip.start + clip.src_out - clip.src_in;
        if (end > from + 0.002) jobs.push({ clip, track });
      }
    }
    if (!jobs.length) return;

    // 大工程：整轨解码会占几百 MB 到几 GB，改为按时间窗向后端取 PCM 切片流式排程。
    // 逐轨音频图（推子 / EQ / 静音 / 独奏 / 电平 / 频谱）保持不变，实时有效。
    // 试听（fast）也走流式：大工程没有整轨缓冲可排，流式反而能按需出声。
    if (this.shouldStream(state)) {
      return await this._playStream(from, state, options);
    }
    this.streaming = false;

    const isAudible = (track) => !track.muted && (!soloMode || track.solo);
    const audibleJobs = jobs.filter(({ track }) => isAudible(track));
    const assetIds = [...new Set(audibleJobs.map((job) => job.clip.asset_id))];
    const decodeErrors = new Map();
    // 试听（监听工具）要求"按下就出声"：素材已在缓存里时跳过解码等待，
    // 直接在当前帧排程，避免按下后先静一下才开始响。
    if (options.fast) {
      // 试听必须立刻出声：只用已缓存的素材排程，没缓存的在后台补齐，
      // 不能因为轨道多、素材多就让用户按下去先等几秒。
      assetIds
        .filter((id) => !this.buffers.has(id))
        .forEach((id) => {
          this.decode(state.assetMap.get(id)).catch(() => {});
        });
    } else {
      const decodeResults = await Promise.all(assetIds.map(async (id) => {
        try {
          await this.decode(state.assetMap.get(id));
          return [id, null];
        } catch (error) {
          return [id, error];
        }
      }));
      if (generation !== this.playGeneration) return;
      decodeResults.forEach(([id, error]) => {
        if (error) decodeErrors.set(id, error);
      });
    }
    const skippedClips = audibleJobs
      .filter(({ clip }) => decodeErrors.get(clip.asset_id))
      .map(({ clip }) => ({
        name: clip.name || state.assetMap.get(clip.asset_id)?.name || "未命名片段",
        reason: decodeErrors.get(clip.asset_id).message || "无法读取素材",
      }));

    // 非 1× 普通播放：先做 WSOLA 时间拉伸，保证变速不变调。
    // 试听（fast）要求按下即出声，不等待拉伸，但如果缓存里已有结果仍会复用。
    const pitchPreserved = Math.abs(rate - 1) > 1e-6 && !options.fast;
    if (pitchPreserved) {
      await Promise.all(assetIds
        .filter((id) => !decodeErrors.has(id) && this.buffers.has(id))
        .map((id) => this._stretchedBuffer(id, this.buffers.get(id), rate)));
      if (generation !== this.playGeneration) return;
    }

    // 排程提前量：普通播放留一点余量防卡顿；试听压到最短，做到按下即出声
    const lead = Number.isFinite(options.lead) ? options.lead : 0.06;
    const now = ctx.currentTime + Math.max(0.005, lead);

    // 总电平（Master）：所有轨道的分析器 -> masterGain -> masterAnalyser -> 输出
    const masterGain = ctx.createGain();
    const masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 256;
    masterGain.gain.value = clampMasterVolume(state.masterVolume);
    masterGain.connect(masterAnalyser);
    masterAnalyser.connect(ctx.destination);
    this.masterGain = masterGain;
    this.masterAnalyser = masterAnalyser;

    for (const { clip, track } of jobs) {
      const buffer = this.buffers.get(clip.asset_id);
      if (!buffer) continue;

      const length = clip.src_out - clip.src_in;
      const end = clip.start + length;
      if (end <= from + 0.002) continue;

      this.ensureTrackChain(track, soloMode, masterGain);

      this._touchBuffer(clip.asset_id);
      const stretched = this.stretched.get(`${clip.asset_id}@${rate}`);
      const source = ctx.createBufferSource();
      // AudioBufferSourceNode 没有 preservesPitch，所以非 1× 时先用 WSOLA
      // 把缓冲拉伸到 素材秒 / rate 并保持音高，再以 playbackRate = 1 播放；
      // 未拉伸的试听路径仍用 playbackRate 直接变速（按下即出声）。
      // 导出链路的 rubberband / atempo 是独立的 FFmpeg 处理，不受这里影响。
      source.buffer = stretched || buffer;
      source.playbackRate.value = stretched ? 1 : rate;
      const bufferScale = stretched ? 1 / rate : 1;

      const gainNode = ctx.createGain();
      const clipGain = ctx.createGain();
      clipGain.gain.value = Math.max(0, clip.gain ?? 1);
      this.clipGains.set(clip.id, clipGain);
      // 素材时间 → AudioContext 时间要除以 rate；若使用拉伸缓冲，
      // 素材时间映射进拉伸缓冲时要再除以 rate（拉伸后 1 秒缓冲 = rate 秒素材）
      const when = clip.start > from ? now + (clip.start - from) / rate : now;
      const offset = (clip.src_in + Math.max(0, from - clip.start)) * bufferScale;
      const playLength = (end - Math.max(from, clip.start)) * bufferScale;
      // 从片段内部开始播放时，已经消耗掉的时间
      const elapsed = Math.max(0, from - clip.start);

      const fadeIn = Math.min(clip.fade_in || 0, length);
      const fadeOut = Math.min(clip.fade_out || 0, length);
      const envelope = Array.isArray(clip.envelope) ? clip.envelope : [];
      const envelopeAt = (time) => {
        if (!envelope.length) return 1;
        if (time <= envelope[0].t) return envelope[0].gain;
        const last = envelope[envelope.length - 1];
        if (time >= last.t) return last.gain;
        for (let index = 0; index < envelope.length - 1; index += 1) {
          const left = envelope[index];
          const right = envelope[index + 1];
          if (time >= left.t && time <= right.t) {
            const span = Math.max(right.t - left.t, 1e-6);
            return left.gain + (right.gain - left.gain) * (time - left.t) / span;
          }
        }
        return 1;
      };
      const fadeFactor = (time) => {
        let factor = 1;
        if (fadeIn > 0 && time < fadeIn) factor *= Math.max(0, time / fadeIn);
        if (fadeOut > 0 && time > length - fadeOut) {
          factor *= Math.max(0, (length - time) / fadeOut);
        }
        return factor;
      };
      const valueAt = (time) => envelopeAt(time) * fadeFactor(time);

      const marks = new Set([0, length, elapsed]);
      envelope.forEach((point) => marks.add(Math.min(length, Math.max(0, point.t))));
      if (fadeIn > 0) marks.add(Math.min(length, fadeIn));
      if (fadeOut > 0) marks.add(Math.max(0, length - fadeOut));
      const marks2 = [...marks].filter((time) => time >= elapsed - 1e-6).sort((a, b) => a - b);
      if (!marks2.length) marks2.push(elapsed);
      gainNode.gain.setValueAtTime(valueAt(marks2[0]), when);
      marks2.slice(1).forEach((time) => {
        gainNode.gain.linearRampToValueAtTime(
          valueAt(time),
          when + Math.max(0.0001, (time - elapsed) / rate),
        );
      });

      source.connect(gainNode);
      gainNode.connect(clipGain);
      clipGain.connect(this.trackGains.get(track.id));
      // 第三个参数是缓冲里要播多长；拉伸缓冲按 1/rate 换算成缓冲秒，实际耗时仍是 素材秒 / rate
      source.start(when, offset, playLength);
      this.nodes.push(source);
    }

    this.playing = true;
    this.startPos = from;
    this.startTime = now;
    this.applyMix(state);
    if (state.metronome) this.startMetronome(state);
    return { skippedClips };
  }

  // -------------------------------------------------------------------------
  // 节拍器：按项目 BPM 与拍号在播放时发出强弱拍提示音
  // -------------------------------------------------------------------------

  setMetronome(enabled, state) {
    this.metronomeState = state;
    this.stopMetronome();
    if (enabled && this.playing) this.startMetronome(state);
  }

  startMetronome(state) {
    if (!this.ctx || !this.playing) return;
    this.metronomeState = state;
    this.metroNextIndex = null;
    if (this.metronomeTimer) return;
    this.metronomeTimer = setInterval(() => this.pumpMetronome(), 200);
    this.pumpMetronome();
  }

  pumpMetronome() {
    const ctx = this.ctx;
    const state = this.metronomeState;
    if (!ctx || !this.playing || !state) {
      this.stopMetronome();
      return;
    }
    const bpm = Math.max(20, Math.min(300, Number(state.bpm) || 120));
    const beat = 60 / bpm;
    const beatsPerBar = Math.max(1, parseInt(String(state.timeSig || "4/4"), 10) || 4);
    if (this.metroNextIndex === null) {
      this.metroNextIndex = Math.ceil((this.startPos - 1e-6) / beat);
    }
    const horizon = ctx.currentTime + 0.6;
    for (;;) {
      const beatIndex = this.metroNextIndex;
      const timelineTime = beatIndex * beat;
      // 节拍按"素材时间"排，落到 AudioContext 时间要除以 rate，否则 2x 时拍点会错
      const when = this.startTime + (timelineTime - this.startPos) / this.rate;
      if (when > horizon) break;
      if (when >= ctx.currentTime - 0.02) {
        this.clickMetronome(when, beatIndex % beatsPerBar === 0);
      }
      this.metroNextIndex += 1;
    }
  }

  clickMetronome(when, accent) {
    const ctx = this.ctx;
    if (!ctx) return;
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = "square";
    oscillator.frequency.value = accent ? 1760 : 1175;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.32 : 0.18, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(when);
    oscillator.stop(when + 0.06);
  }

  stopMetronome() {
    clearInterval(this.metronomeTimer);
    this.metronomeTimer = null;
    this.metroNextIndex = null;
  }

  applyMix(state) {
    if (!this.ctx || !this.playing) return;
    // 总电平也一起刷新：任何混音刷新都不会把 master 落在旧值上
    this.setMasterVolume(state.masterVolume);
    const soloMode = state.tracks.some((track) => track.solo);
    const now = this.ctx.currentTime;
    for (const track of state.tracks) {
      const gainNode = this.trackGains.get(track.id);
      if (!gainNode) continue;
      const audible = !track.muted && (!soloMode || track.solo);
      const target = audible ? Math.max(0, track.volume) : 0;
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setTargetAtTime(target, now, 0.02);

      if (this.trackEq.get(track.id)) {
        this.updateTrackEq(track.id, trackEqBands(track), 0.02);
      }
    }
  }

  updateClipGain(clipId, value, timeConstant = 0.012) {
    const node = this.clipGains.get(clipId);
    if (!node || !this.ctx) return;
    const target = Math.max(0, Number(value) || 0);
    const now = this.ctx.currentTime;
    node.gain.cancelScheduledValues(now);
    if (timeConstant <= 0) node.gain.setValueAtTime(target, now);
    else node.gain.setTargetAtTime(target, now, timeConstant);
  }

  // 轨道 EQ 即时生效：拖动频段 / 输入数值时直接改现有 BiquadFilterNode 的参数，
  // 不等后端保存返回、也不重建音频图，听感与画面同步（约 12 ms 防爆音平滑）。
  updateTrackEq(trackId, bands, timeConstant = 0.012) {
    if (!this.ctx) return;
    const filters = this.trackEq.get(trackId);
    if (!filters || !Array.isArray(bands)) return;
    const [freqMin, freqMax] = AUDIO_SPEC.track_eq.freq_range;
    const [qMin, qMax] = AUDIO_SPEC.track_eq.q_range;
    const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
    const now = this.ctx.currentTime;
    const setParam = (param, value) => {
      if (timeConstant <= 0) param.value = value;
      else param.setTargetAtTime(value, now, timeConstant);
    };
    filters.forEach((stages, index) => {
      const band = bands[index];
      const activeStages = eqBandStages(band);
      stages.forEach((filter, stageIndex) => {
        const stage = activeStages[stageIndex];
        const type = stage ? stage.type : "peaking";
        const freq = clampValue(stage?.freq ?? band?.freq ?? 1000, freqMin, freqMax);
        const q = clampValue(stage?.q ?? 1, qMin, qMax) || 0.7;
        const gain = stage
          ? clampValue(stage.gain, gainMin, gainMax)
          : 0;
        if (filter.type !== type) filter.type = type;
        setParam(filter.frequency, freq);
        setParam(filter.Q, q);
        setParam(filter.gain, gain);
      });
    });
    this._wireTrackEq(trackId, filters, bands);
  }

  // 总电平推子：只改播放输出与导出，不改任何轨道或片段
  setMasterVolume(value) {
    const next = clampMasterVolume(value);
    this.masterVolume = next;
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(next, now, 0.02);
  }

  readLevel(analyser) {
    if (!this.levelBuffer || this.levelBuffer.length !== analyser.fftSize) {
      this.levelBuffer = new Uint8Array(analyser.fftSize);
    }
    analyser.getByteTimeDomainData(this.levelBuffer);
    let sum = 0;
    for (let index = 0; index < this.levelBuffer.length; index += 1) {
      const value = (this.levelBuffer[index] - 128) / 128;
      sum += value * value;
    }
    return Math.min(1, Math.sqrt(sum / this.levelBuffer.length) * 2.5);
  }

  // EQ 面板的实时频谱：取该轨道均衡前的分析器，返回 dBFS 浮点谱。
  // 没在播放、轨道还没有片段或静音时返回 null，不回退到总输出。
  getSpectrum(trackId) {
    const analyser = this.spectrumMeters.get(trackId);
    if (!analyser || !this.playing) return null;
    const size = analyser.frequencyBinCount;
    let buffer = this.freqBuffers.get(analyser);
    if (!buffer || buffer.length !== size) {
      buffer = new Float32Array(size);
      this.freqBuffers.set(analyser, buffer);
    }
    analyser.getFloatFrequencyData(buffer);
    return {
      data: buffer,
      sampleRate: (this.ctx && this.ctx.sampleRate) || 48000,
      fftSize: analyser.fftSize,
      minDb: analyser.minDecibels,
      maxDb: analyser.maxDecibels,
    };
  }

  getLevels() {
    const levels = {};
    if (!this.ctx || !this.playing) return levels;
    for (const [id, analyser] of this.meters) {
      levels[id] = this.readLevel(analyser);
    }
    if (this.masterAnalyser) {
      levels.__master__ = this.readLevel(this.masterAnalyser);
    }
    return levels;
  }

  stop() {
    this.playGeneration += 1;
    this.stopMetronome();
    if (this.streamTimer) {
      clearInterval(this.streamTimer);
      this.streamTimer = null;
    }
    this._cancelStretchTasks();
    this.streamState = null;
    if (this.streamAbort) {
      try { this.streamAbort.abort(); } catch (error) { /* 已取消 */ }
      this.streamAbort = null;
    }
    for (const node of this.streamNodes) {
      try { node.stop(); } catch (error) { /* 已停止 */ }
      try { node.disconnect(); } catch (error) { /* 已断开 */ }
    }
    this.streamNodes.clear();
    for (const node of this.nodes) {
      try {
        node.stop();
      } catch (error) {
        // 已经停止的节点会抛错，忽略
      }
      try {
        node.disconnect();
      } catch (error) {
        // 已断开过的节点再 disconnect 会抛错，忽略
      }
    }
    this.nodes = [];
    this.streaming = false;
    // 轨道链（Gain -> EQ Biquad stages -> Analyser -> destination）也必须断开。
    // 只清 Map 的话这些节点还挂在 destination 上，每次 play 都会新建一条，
    // 长时间反复播放会把 AudioContext 里堆满不再发声的分析器。
    for (const gain of this.trackGains.values()) {
      try {
        gain.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const gain of this.clipGains.values()) {
      try {
        gain.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const gain of this.trackEqInputs.values()) {
      try {
        gain.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const bands of this.trackEq.values()) {
      for (const stages of bands) {
        for (const filter of stages) {
          try {
            filter.disconnect();
          } catch (error) {
            // 忽略
          }
        }
      }
    }
    for (const analyser of this.meters.values()) {
      try {
        analyser.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const analyser of this.spectrumMeters.values()) {
      try {
        analyser.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const sink of this.spectrumSinks.values()) {
      try {
        sink.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const node of [this.masterGain, this.masterAnalyser]) {
      if (!node) continue;
      try {
        node.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    this.masterGain = null;
    this.masterAnalyser = null;
    this.trackGains.clear();
    this.clipGains.clear();
    this.trackEq.clear();
    this.trackEqInputs.clear();
    this.trackEqActive.clear();
    this.meters.clear();
    this.spectrumMeters.clear();
    this.spectrumSinks.clear();
    this.playing = false;
    this.streamState = null;
    this._trimBufferCache();
    this._trimStreamCache();
  }

  currentTime() {
    if (!this.playing || !this.ctx) return this.startPos;
    // 播放头读的是"素材秒"：墙上过了多久 × 速度
    return this.startPos + Math.max(0, this.ctx.currentTime - this.startTime) * this.rate;
  }

  setRate(rate) {
    const next = clampRate(rate);
    if (this.playing && this.ctx) {
      // 先在旧速率下换算当前位置，再用新速率重新锚定，避免播放头跳变
      const position = this.currentTime();
      const now = this.ctx.currentTime;
      this.startPos = position;
      this.startTime = now;
    }
    this.rate = next;
  }
}

// 监听速度：0.25–4 是 Web Audio 的常规可用区间，超出会明显失真
export function clampRate(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 1;
  return Math.min(4, Math.max(0.25, number));
}

// 总电平：0–150%，和单轨推子范围保持一致
export function clampMasterVolume(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(1.5, Math.max(0, number));
}
