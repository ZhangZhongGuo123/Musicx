// 波形数据层：多级 min/max 金字塔 + PCM 采样窗口
//
// 设计原则：
// 1. 渲染器只读缓存，绝不 await 网络。没数据就画占位，数据到位后回调 onUpdate。
// 2. 所有请求都以「素材内的绝对索引」为键（桶号 / 采样号），不存在
//    “上一帧窗口的数据被当成当前窗口用”的错位问题。
// 3. 数据块按 1024 桶量化，平移时命中率高；LRU 控制内存。

const LEVEL_BLOCK = 1024;        // 一级数据按 1024 桶一块请求
const MAX_LEVEL_BLOCKS = 384;    // 每个素材保留的块数上限
const MAX_SAMPLE_WINDOWS = 24;   // 每个素材保留的采样窗口数
const SAMPLE_WINDOW_SECONDS = 0.5;
const MAX_CONCURRENT_FETCH = 4;
const META_BUILD_RETRY_MS = 600; // 后端返回 202（后台构建中）后的重试间隔

export class WaveStore {
  constructor(onUpdate) {
    this.onUpdate = onUpdate || (() => {});
    this.assets = new Map();
    this.pending = 0;
  }

  // ---------------------------------------------------------------- 基础结构

  entry(assetId) {
    let entry = this.assets.get(assetId);
    if (!entry) {
      entry = {
        meta: null,
        metaState: "idle", // idle | loading | ready | failed
        metaRetryAt: 0,
        retryTimer: null,
        blocks: new Map(),
        samples: new Map(),
        inflight: new Set(),
      };
      this.assets.set(assetId, entry);
    }
    return entry;
  }

  reset(assetId) {
    const clear = (entry) => {
      if (entry && entry.retryTimer) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
      }
    };
    if (assetId) {
      clear(this.assets.get(assetId));
      this.assets.delete(assetId);
    } else {
      this.assets.forEach(clear);
      this.assets.clear();
    }
  }

  // 元数据：级别目录、采样率、整体增益
  meta(assetId) {
    const entry = this.entry(assetId);
    if (entry.metaState === "idle" && !entry.retryTimer) this.fetchMeta(assetId, entry);
    else if (entry.metaState === "failed" && Date.now() >= entry.metaRetryAt) {
      entry.metaState = "idle";
      if (!entry.retryTimer) this.fetchMeta(assetId, entry);
    }
    return entry.meta;
  }

  scheduleMetaRetry(assetId, entry, delay) {
    if (entry.retryTimer) return;
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (entry.metaState === "idle") this.fetchMeta(assetId, entry);
    }, delay);
  }

  fetchMeta(assetId, entry) {
    entry.metaState = "loading";
    fetch(`/api/assets/${assetId}/wave`)
      .then((response) => {
        // 后端首次访问长素材时把波形金字塔放在后台构建，这里返回 202，
        // 稍后再问一次即可（构建完成前渲染层继续画占位线）。
        if (response.status === 202) return null;
        if (!response.ok) throw new Error(`wave ${response.status}`);
        return response.json();
      })
      .then((meta) => {
        if (!meta) {
          entry.metaState = "idle";
          this.scheduleMetaRetry(assetId, entry, META_BUILD_RETRY_MS);
          return;
        }
        entry.meta = meta;
        entry.metaState = "ready";
        this.onUpdate();
      })
      .catch(() => {
        entry.metaState = "failed";
        entry.metaRetryAt = Date.now() + 4000;
      });
  }

  // ---------------------------------------------------------------- 金字塔

  trim(map, limit) {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  // 按像素密度挑最合适的级别：桶不超过一个像素的最细一级
  pickLevel(meta, samplesPerPixel) {
    const levels = meta.levels || [];
    if (!levels.length) return -1;
    for (let index = levels.length - 1; index >= 0; index -= 1) {
      if (levels[index].bucket <= samplesPerPixel) return index;
    }
    return -1; // 比基础层还密：需要原始采样
  }

  // 预取某一级在 [fromBucket, toBucket) 范围内的数据块
  ensureLevel(assetId, levelIndex, fromBucket, toBucket) {
    const entry = this.entry(assetId);
    const meta = entry.meta;
    if (!meta) return;
    const level = meta.levels[levelIndex];
    if (!level) return;
    const from = Math.max(0, Math.floor(fromBucket));
    const to = Math.min(level.count, Math.ceil(toBucket));
    if (to <= from) return;
    const firstBlock = Math.floor(from / LEVEL_BLOCK);
    const lastBlock = Math.floor((to - 1) / LEVEL_BLOCK);
    for (let block = firstBlock; block <= lastBlock; block += 1) {
      const key = `${levelIndex}:${block}`;
      if (entry.blocks.has(key) || entry.inflight.has(key)) continue;
      this.fetchBlock(assetId, entry, levelIndex, level, block, key);
    }
  }

  fetchBlock(assetId, entry, levelIndex, level, block, key) {
    if (this.pending >= MAX_CONCURRENT_FETCH * 3) return;
    const from = block * LEVEL_BLOCK;
    const count = Math.min(LEVEL_BLOCK, level.count - from);
    if (count <= 0) return;
    entry.inflight.add(key);
    this.pending += 1;
    fetch(`/api/assets/${assetId}/wave/level/${levelIndex}?from=${from}&count=${count}`)
      .then((response) => {
        if (!response.ok) throw new Error(`level ${response.status}`);
        return response.arrayBuffer();
      })
      .then((buffer) => {
        const pairs = new Int16Array(buffer);
        entry.blocks.set(key, pairs);
        this.trim(entry.blocks, MAX_LEVEL_BLOCKS);
        this.onUpdate();
      })
      .catch(() => {
        // 失败放一个空块占位，避免同一块反复请求拖慢画面
        entry.blocks.set(key, new Int16Array(0));
      })
      .finally(() => {
        entry.inflight.delete(key);
        this.pending -= 1;
      });
  }

  // 同步读取：全部命中才返回，否则返回 null 并顺便发起预取
  levelSlice(assetId, levelIndex, fromBucket, toBucket) {
    const entry = this.entry(assetId);
    const meta = entry.meta;
    if (!meta) return null;
    const level = meta.levels[levelIndex];
    if (!level) return null;
    const from = Math.max(0, Math.floor(fromBucket));
    const to = Math.min(level.count, Math.ceil(toBucket));
    if (to <= from) return null;
    const firstBlock = Math.floor(from / LEVEL_BLOCK);
    const lastBlock = Math.floor((to - 1) / LEVEL_BLOCK);
    for (let block = firstBlock; block <= lastBlock; block += 1) {
      const pairs = entry.blocks.get(`${levelIndex}:${block}`);
      if (!pairs || !pairs.length) return null;
    }
    const count = to - from;
    const mins = new Int16Array(count);
    const maxs = new Int16Array(count);
    for (let block = firstBlock; block <= lastBlock; block += 1) {
      const pairs = entry.blocks.get(`${levelIndex}:${block}`);
      const blockStart = block * LEVEL_BLOCK;
      const localFrom = Math.max(from, blockStart);
      const localTo = Math.min(to, blockStart + pairs.length / 2);
      for (let bucket = localFrom; bucket < localTo; bucket += 1) {
        const source = (bucket - blockStart) * 2;
        const target = bucket - from;
        mins[target] = pairs[source];
        maxs[target] = pairs[source + 1];
      }
    }
    return { bucket: level.bucket, from, count, mins, maxs };
  }

  // ---------------------------------------------------------------- 原始采样

  sampleWindow(rate) {
    return Math.max(256, Math.round(rate * SAMPLE_WINDOW_SECONDS));
  }

  ensureSamples(assetId, startSample, endSample) {
    const entry = this.entry(assetId);
    const meta = entry.meta;
    if (!meta) return;
    const rate = meta.rate;
    const window = this.sampleWindow(rate);
    const total = meta.total;
    const from = Math.max(0, Math.floor(startSample));
    const to = Math.min(total, Math.ceil(endSample));
    if (to <= from) return;
    const firstWindow = Math.floor(from / window);
    const lastWindow = Math.floor((to - 1) / window);
    for (let index = firstWindow; index <= lastWindow; index += 1) {
      const key = String(index);
      const inflightKey = `s${key}`;
      if (entry.samples.has(key) || entry.inflight.has(inflightKey)) continue;
      const first = index * window;
      const last = Math.min(total, first + window);
      if (last <= first) continue;
      entry.inflight.add(inflightKey);
      fetch(
        `/api/assets/${assetId}/samples?start=${(first / rate).toFixed(9)}`
        + `&end=${(last / rate).toFixed(9)}&format=i16`,
      )
        .then((response) => {
          if (!response.ok) throw new Error(`samples ${response.status}`);
          return response.arrayBuffer();
        })
        .then((buffer) => {
          entry.samples.set(key, new Int16Array(buffer));
          this.trim(entry.samples, MAX_SAMPLE_WINDOWS);
          this.onUpdate();
        })
        .catch(() => {
          entry.samples.set(key, new Int16Array(0));
        })
        .finally(() => entry.inflight.delete(inflightKey));
    }
  }

  // 同步读取采样窗口：覆盖请求区间才返回
  sampleSlice(assetId, startSample, endSample) {
    const entry = this.entry(assetId);
    const meta = entry.meta;
    if (!meta) return null;
    const rate = meta.rate;
    const window = this.sampleWindow(rate);
    const from = Math.max(0, Math.floor(startSample));
    const to = Math.min(meta.total, Math.ceil(endSample));
    if (to <= from) return null;
    const firstWindow = Math.floor(from / window);
    const lastWindow = Math.floor((to - 1) / window);
    const arrays = [];
    for (let index = firstWindow; index <= lastWindow; index += 1) {
      const values = entry.samples.get(String(index));
      if (!values || !values.length) return null;
      arrays.push({ index, values });
    }
    if (!arrays.length) return null;
    if (arrays.length === 1) {
      return {
        rate,
        from,
        count: to - from,
        windowStart: arrays[0].index * window,
        values: arrays[0].values,
      };
    }
    const merged = new Int16Array(to - from);
    for (const { index, values } of arrays) {
      const blockStart = index * window;
      const localFrom = Math.max(from, blockStart);
      const localTo = Math.min(to, blockStart + values.length);
      for (let sample = localFrom; sample < localTo; sample += 1) {
        merged[sample - from] = values[sample - blockStart];
      }
    }
    return {
      rate,
      from,
      count: to - from,
      windowStart: from,
      values: merged,
    };
  }

  sampleValue(slice, index) {
    return slice.values[index - slice.windowStart] || 0;
  }
}