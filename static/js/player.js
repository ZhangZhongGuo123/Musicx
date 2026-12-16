// Web Audio 多轨播放引擎
import { AUDIO_SPEC, clampValue, trackEqBands } from "./audio-spec.js";

export class Player {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();
    this.pendingDecodes = new Map();
    this.nodes = [];
    this.trackGains = new Map();
    this.trackEq = new Map();
    this.meters = new Map();
    this.levelBuffer = null;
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
    if (this.buffers.has(asset.id)) return this.buffers.get(asset.id);
    // 启动预热和首次播放可能同时请求同一素材，复用同一个解码任务
    if (this.pendingDecodes.has(asset.id)) return this.pendingDecodes.get(asset.id);
    const task = (async () => {
      const response = await fetch(asset.url);
      if (!response.ok) throw new Error(`读取 ${asset.name} 失败`);
      const data = await response.arrayBuffer();
      const buffer = await this.ensureContext().decodeAudioData(data);
      this.buffers.set(asset.id, buffer);
      return buffer;
    })().finally(() => {
      this.pendingDecodes.delete(asset.id);
    });
    this.pendingDecodes.set(asset.id, task);
    return task;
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

  async play(from, state) {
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
    const decodeResults = await Promise.all(assetIds.map(async (id) => {
      try {
        await this.decode(state.assetMap.get(id));
        return [id, null];
      } catch (error) {
        return [id, error];
      }
    }));
    if (generation !== this.playGeneration) return;
    const decodeErrors = new Map(decodeResults);
    const skippedClips = audibleJobs
      .filter(({ clip }) => decodeErrors.get(clip.asset_id))
      .map(({ clip }) => ({
        name: clip.name || state.assetMap.get(clip.asset_id)?.name || "未命名片段",
        reason: decodeErrors.get(clip.asset_id).message || "无法读取素材",
      }));

    const now = ctx.currentTime + 0.06;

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

        // 轨道均衡：Gain -> 4 段 Biquad -> Analyser -> 输出
        const bands = trackEqBands(track);
        const [freqMin, freqMax] = AUDIO_SPEC.track_eq.freq_range;
        const [qMin, qMax] = AUDIO_SPEC.track_eq.q_range;
        const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
        const filters = bands.map((band) => {
          const filter = ctx.createBiquadFilter();
          filter.type = band.type === "lowshelf" ? "lowshelf"
            : band.type === "highshelf" ? "highshelf" : "peaking";
          filter.frequency.value = clampValue(band.freq, freqMin, freqMax);
          filter.Q.value = clampValue(band.q, qMin, qMax) || 0.7;
          filter.gain.value = clampValue(band.gain, gainMin, gainMax);
          return filter;
        });
        let node = trackGain;
        filters.forEach((filter) => {
          node.connect(filter);
          node = filter;
        });
        node.connect(analyser);
        analyser.connect(ctx.destination);
        this.trackGains.set(track.id, trackGain);
        this.trackEq.set(track.id, filters);
        this.meters.set(track.id, analyser);
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      // preservesPitch 默认 true：变速不变调，和"伸缩（保持音高）"的处理链一致
      source.playbackRate.value = rate;

      const gainNode = ctx.createGain();
      const base = clip.gain ?? 1;
      // 素材时间 → AudioContext 时间要除以 rate；playbackRate 只负责音高，
      // 单独设它不会让 offset / duration 的意思保持一致
      const when = clip.start > from ? now + (clip.start - from) / rate : now;
      const offset = clip.src_in + Math.max(0, from - clip.start);
      const playLength = end - Math.max(from, clip.start);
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
      const valueAt = (time) => base * envelopeAt(time) * fadeFactor(time);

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
      gainNode.connect(this.trackGains.get(track.id));
      // 第三个参数是"素材里要播多长"，按素材秒给；实际耗时由 playbackRate 决定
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
    const soloMode = state.tracks.some((track) => track.solo);
    const now = this.ctx.currentTime;
    for (const track of state.tracks) {
      const gainNode = this.trackGains.get(track.id);
      if (!gainNode) continue;
      const audible = !track.muted && (!soloMode || track.solo);
      const target = audible ? Math.max(0, track.volume) : 0;
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setTargetAtTime(target, now, 0.02);

      const filters = this.trackEq.get(track.id);
      if (filters) {
        const bands = trackEqBands(track);
        const [freqMin, freqMax] = AUDIO_SPEC.track_eq.freq_range;
        const [qMin, qMax] = AUDIO_SPEC.track_eq.q_range;
        const [gainMin, gainMax] = AUDIO_SPEC.track_eq.gain_range;
        filters.forEach((filter, index) => {
          const band = bands[index];
          filter.type = band.type === "lowshelf" ? "lowshelf"
            : band.type === "highshelf" ? "highshelf" : "peaking";
          filter.frequency.setTargetAtTime(
            clampValue(band.freq, freqMin, freqMax), now, 0.02,
          );
          filter.Q.setTargetAtTime(
            clampValue(band.q, qMin, qMax) || 0.7, now, 0.02,
          );
          filter.gain.setTargetAtTime(
            clampValue(band.gain, gainMin, gainMax), now, 0.02,
          );
        });
      }
    }
  }

  getLevels() {
    const levels = {};
    if (!this.ctx || !this.playing) return levels;
    for (const [id, analyser] of this.meters) {
      if (!this.levelBuffer || this.levelBuffer.length !== analyser.fftSize) {
        this.levelBuffer = new Uint8Array(analyser.fftSize);
      }
      analyser.getByteTimeDomainData(this.levelBuffer);
      let sum = 0;
      for (let index = 0; index < this.levelBuffer.length; index += 1) {
        const value = (this.levelBuffer[index] - 128) / 128;
        sum += value * value;
      }
      levels[id] = Math.min(1, Math.sqrt(sum / this.levelBuffer.length) * 2.5);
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
    // 轨道链（Gain -> 4 段 Biquad -> Analyser -> destination）也必须断开。
    // 只清 Map 的话这些节点还挂在 destination 上，每次 play 都会新建一条，
    // 长时间反复播放会把 AudioContext 里堆满不再发声的分析器。
    for (const gain of this.trackGains.values()) {
      try {
        gain.disconnect();
      } catch (error) {
        // 忽略
      }
    }
    for (const filters of this.trackEq.values()) {
      for (const filter of filters) {
        try {
          filter.disconnect();
        } catch (error) {
          // 忽略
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
    this.trackGains.clear();
    this.trackEq.clear();
    this.meters.clear();
    this.playing = false;
  }

  currentTime() {
    if (!this.playing || !this.ctx) return this.startPos;
    // 播放头读的是"素材秒"：墙上过了多久 × 速度
    return this.startPos + Math.max(0, this.ctx.currentTime - this.startTime) * this.rate;
  }

  setRate(rate) {
    this.rate = clampRate(rate);
  }
}

// 监听速度：0.25–4 是 Web Audio 的常规可用区间，超出会明显失真
export function clampRate(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 1;
  return Math.min(4, Math.max(0.25, number));
}
