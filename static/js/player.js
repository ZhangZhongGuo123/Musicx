// Web Audio 多轨播放引擎
export class Player {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();
    this.nodes = [];
    this.trackGains = new Map();
    this.meters = new Map();
    this.levelBuffer = null;
    this.playing = false;
    this.startPos = 0;
    this.startTime = 0;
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
    const response = await fetch(asset.url);
    if (!response.ok) throw new Error(`读取 ${asset.name} 失败`);
    const data = await response.arrayBuffer();
    const buffer = await this.ensureContext().decodeAudioData(data);
    this.buffers.set(asset.id, buffer);
    return buffer;
  }

  async play(from, state) {
    this.stop();
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume();

    const soloMode = state.tracks.some((track) => track.solo);
    const jobs = [];
    for (const track of state.tracks) {
      for (const clip of track.clips) {
        jobs.push({ clip, track });
      }
    }
    if (!jobs.length) return;

    // 预解码所有用到的素材
    const assetIds = [...new Set(jobs.map((job) => job.clip.asset_id))];
    await Promise.all(assetIds.map((id) => this.decode(state.assetMap.get(id))));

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
        trackGain.connect(analyser);
        analyser.connect(ctx.destination);
        this.trackGains.set(track.id, trackGain);
        this.meters.set(track.id, analyser);
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;

      const gainNode = ctx.createGain();
      const base = clip.gain ?? 1;
      const when = clip.start > from ? now + (clip.start - from) : now;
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
          when + Math.max(0.0001, time - elapsed),
        );
      });

      source.connect(gainNode);
      gainNode.connect(this.trackGains.get(track.id));
      source.start(when, offset, playLength);
      this.nodes.push(source);
    }

    this.playing = true;
    this.startPos = from;
    this.startTime = now;
    this.applyMix(state);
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
    for (const node of this.nodes) {
      try {
        node.stop();
      } catch (error) {
        // 已经停止的节点会抛错，忽略
      }
    }
    this.nodes = [];
    this.trackGains.clear();
    this.meters.clear();
    this.playing = false;
  }

  currentTime() {
    if (!this.playing || !this.ctx) return this.startPos;
    return this.startPos + Math.max(0, this.ctx.currentTime - this.startTime);
  }
}
