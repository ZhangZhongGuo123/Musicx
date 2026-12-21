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
    this.nodes = [];
    this.clipGains = new Map();
    this.trackGains = new Map();
    this.trackEq = new Map();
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
  }

  // 变速不变调：按素材 + 倍率缓存 WSOLA 拉伸结果，避免每次点播放重新计算
  async _stretchedBuffer(id, buffer, rate) {
    const key = `${id}@${rate}`;
    if (this.stretched.has(key)) return this.stretched.get(key);
    const result = timeStretchBuffer(this.ensureContext(), buffer, rate);
    this.stretched.set(key, result);
    return result;
  }

  // 启动阶段把时间线用到的素材预先取回并解码，避免第一次点播放时整段卡住
  async preload(state, onProgress) {
    const ids = [];
    const seen = new Set();
    for (const track of state.tracks) {
      for (const clip of track.clips) {
        if (!seen.has(clip.asset_id)) {
          seen.add(clip.asset_id);
          ids.push(clip.asset_id);
        }
      }
    }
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

      if (!this.trackGains.has(track.id)) {
        const trackGain = ctx.createGain();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        const audible = !track.muted && (!soloMode || track.solo);
        trackGain.gain.value = audible ? Math.max(0, track.volume) : 0;

        // 前级频谱分析器（EQ 之前、四段 Biquad 之前）：
        // 4096 点 FFT 在 48 kHz 下频率分辨率约 11.7 Hz，20 Hz 起都有数据；
        // 之前和电平表共用 256 点 FFT，最低只能看到 187.5 Hz，20–187 Hz 整段空白。
        const spectrumAnalyser = ctx.createAnalyser();
        spectrumAnalyser.fftSize = SPECTRUM_FFT_SIZE;
        spectrumAnalyser.smoothingTimeConstant = SPECTRUM_SMOOTHING;
        spectrumAnalyser.minDecibels = SPECTRUM_MIN_DB;
        spectrumAnalyser.maxDecibels = SPECTRUM_MAX_DB;
        // 零增益汇点把分析器接入音频图但不改变输出（AnalyserNode 需被拉取才会计算）
        const spectrumSink = ctx.createGain();
        spectrumSink.gain.value = 0;
        trackGain.connect(spectrumAnalyser);
        spectrumAnalyser.connect(spectrumSink);
        spectrumSink.connect(masterGain);

        // 每个频段预留四个二阶滤波器，供 12–48 dB/oct 高 / 低通斜率即时切换。
        const bands = trackEqBands(track, { padToMax: true });
        const filters = bands.map(() => (
          Array.from({ length: 4 }, () => ctx.createBiquadFilter())
        ));
        let node = trackGain;
        filters.forEach((stages) => {
          stages.forEach((filter) => {
            node.connect(filter);
            node = filter;
          });
        });
        node.connect(analyser);
        analyser.connect(masterGain);
        this.trackGains.set(track.id, trackGain);
        this.trackEq.set(track.id, filters);
        this.meters.set(track.id, analyser);
        this.spectrumMeters.set(track.id, spectrumAnalyser);
        this.spectrumSinks.set(track.id, spectrumSink);
        this.updateTrackEq(track.id, bands, 0);
      }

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
    this.meters.clear();
    this.spectrumMeters.clear();
    this.spectrumSinks.clear();
    this.playing = false;
    this._trimBufferCache();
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
