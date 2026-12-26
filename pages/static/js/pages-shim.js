/* Musicx 浏览器试用版 API 垫片
 *
 * 在 pages/ 静态站点里替代 Flask 后端：所有 /api/* 请求在浏览器本地完成，
 * 音频不上传任何服务器。工程元数据存 localStorage，音频二进制与波形金字塔
 * 存 IndexedDB，波形格式与 musicx/audio/waveform_cache.py 完全一致。
 *
 * 本文件必须是普通脚本（非 ES module），并由各 HTML 在 boot.js 之前加载。
 */
(function () {
  'use strict';

  if (window.__MUSICX_PAGES_SHIM__) return;
  window.__MUSICX_PAGES_SHIM__ = true;

  const STATE_KEY = 'musicx.pages.state.v1';
  const DB_NAME = 'musicx-pages-media';
  const DB_STORE = 'kv';
  const MAX_PCM_BYTES = 64 * 1024 * 1024;
  const WAVE_MAX_BUCKETS = 420000;
  const PEAKS_PER_SEC = 600;
  const UPLOAD_CHUNK_SIZE = 16 * 1024 * 1024;

  const AUDIO_SPEC = {
    track_eq: {
      bands: [
        { type: 'lowshelf', freq: 80, gain: 0, q: 0.7, enabled: true },
        { type: 'peaking', freq: 500, gain: 0, q: 1.0, enabled: true },
        { type: 'peaking', freq: 3000, gain: 0, q: 1.0, enabled: true },
        { type: 'highshelf', freq: 12000, gain: 0, q: 0.7, enabled: true },
      ],
      max_bands: 8,
      freq_range: [20, 20000],
      q_range: [0.1, 10],
      gain_range: [-24, 24],
    },
    fade: { curve: 'tri', linear_amplitude: true },
    envelope: { gain_range: [0, 2] },
    clip_gain_range: [0, 4],
    track_volume_range: [0, 1.5],
  };

  const OPERATIONS = [{"id":"gain","label":"增益","category":"音量","desc":"整体提升或衰减音量，不做动态处理。","params":[{"key":"db","label":"增益 (dB)","min":-24,"max":24,"step":0.5,"default":0}]},{"id":"normalize","label":"响度归一化","category":"音量","desc":"按 EBU R128 标准统一响度，适合发布。","params":[{"key":"i","label":"目标响度 (LUFS)","min":-30,"max":-5,"step":0.5,"default":-16},{"key":"tp","label":"峰值上限 (dBTP)","min":-3,"max":0,"step":0.1,"default":-1.5}]},{"id":"compressor","label":"动态压缩","category":"动态","desc":"压小动态范围，让整体响度更稳定。","params":[{"key":"threshold_db","label":"阈值 (dB)","min":-50,"max":0,"step":1,"default":-18},{"key":"ratio","label":"压缩比","min":1,"max":20,"step":0.5,"default":3},{"key":"makeup","label":"补偿增益","min":1,"max":4,"step":0.1,"default":1}]},{"id":"limiter","label":"峰值限幅","category":"动态","desc":"限制瞬态峰值，防止削波。放在处理链最后更合适。","params":[{"key":"ceiling","label":"峰值上限 (dB)","min":-12,"max":0,"step":0.5,"default":-1}]},{"id":"gate","label":"噪声门","category":"动态","desc":"低于门限的声音直接压掉，适合清理呼吸声和底噪。","params":[{"key":"threshold_db","label":"门限 (dB)","min":-80,"max":-10,"step":1,"default":-40},{"key":"ratio","label":"压缩比","min":1,"max":10,"step":0.5,"default":2}]},{"id":"dynaudnorm","label":"动态响度","category":"动态","desc":"按窗口自动调整响度，适合忽大忽小的录音。","params":[{"key":"framelen","label":"窗口 (ms)","min":10,"max":2000,"step":10,"default":500},{"key":"gauss","label":"平滑度","min":3,"max":31,"step":1,"default":15}]},{"id":"highpass","label":"高通滤波","category":"均衡与滤波","desc":"切掉低频轰鸣、桌面震动等噪音。","params":[{"key":"frequency","label":"截止频率 (Hz)","min":20,"max":2000,"step":5,"default":80}]},{"id":"lowpass","label":"低通滤波","category":"均衡与滤波","desc":"切掉高频嘶声，让声音更柔和。","params":[{"key":"frequency","label":"截止频率 (Hz)","min":1000,"max":20000,"step":100,"default":12000}]},{"id":"eq","label":"三段均衡","category":"均衡与滤波","desc":"分别调整低频、中频、高频的增益。","params":[{"key":"low","label":"低频 (dB)","min":-12,"max":12,"step":0.5,"default":0},{"key":"mid","label":"中频 (dB)","min":-12,"max":12,"step":0.5,"default":0},{"key":"high","label":"高频 (dB)","min":-12,"max":12,"step":0.5,"default":0}]},{"id":"eq5","label":"五段均衡","category":"均衡与滤波","desc":"60 / 250 / 1k / 4k / 12k 五个频段，做更细的音色调整。","params":[{"key":"low","label":"60 Hz (dB)","min":-12,"max":12,"step":0.5,"default":0},{"key":"lowmid","label":"250 Hz (dB)","min":-12,"max":12,"step":0.5,"default":0},{"key":"mid","label":"1 kHz (dB)","min":-12,"max":12,"step":0.5,"default":0},{"key":"highmid","label":"4 kHz (dB)","min":-12,"max":12,"step":0.5,"default":0},{"key":"high","label":"12 kHz (dB)","min":-12,"max":12,"step":0.5,"default":0}]},{"id":"denoise","label":"FFT 降噪","category":"修复","desc":"频谱降噪，适合底噪明显的录音。","params":[{"key":"nr","label":"降噪强度","min":6,"max":30,"step":1,"default":12},{"key":"nf","label":"噪声门限 (dB)","min":-80,"max":-20,"step":1,"default":-25}]},{"id":"deesser","label":"去齿音","category":"修复","desc":"压制人声里的 s / sh 高频刺耳声。","params":[{"key":"intensity","label":"强度","min":0,"max":1,"step":0.05,"default":0.5}]},{"id":"declick","label":"去爆音 / 咔哒声","category":"修复","desc":"修复黑胶转录或录音中的咔哒、爆点。","params":[{"key":"window","label":"检测窗口","min":10,"max":100,"step":1,"default":55},{"key":"threshold","label":"灵敏度","min":1,"max":100,"step":1,"default":2}]},{"id":"reverb","label":"混响 / 延迟","category":"空间","desc":"加入空间反射感，适合人声和氛围。","params":[{"key":"decay","label":"衰减","min":0,"max":0.9,"step":0.05,"default":0.4},{"key":"delay","label":"延迟 (ms)","min":10,"max":200,"step":5,"default":60}]},{"id":"stereo","label":"立体声加宽","category":"空间","desc":"拉开左右声道，让声场更宽。","params":[{"key":"amount","label":"强度","min":0,"max":1,"step":0.05,"default":0.5}]},{"id":"chorus","label":"合唱","category":"空间","desc":"复制并轻微延迟声音，做出多人齐奏的厚度。","params":[{"key":"delay","label":"延迟 (ms)","min":20,"max":80,"step":1,"default":50},{"key":"rate","label":"速度 (Hz)","min":0.1,"max":2,"step":0.05,"default":0.5}]},{"id":"flanger","label":"镶边","category":"空间","desc":"短延迟叠加产生扫频金属感，适合吉他和合成器。","params":[{"key":"delay","label":"延迟 (ms)","min":0,"max":30,"step":0.5,"default":2.5},{"key":"depth","label":"深度","min":0,"max":10,"step":0.5,"default":2},{"key":"regen","label":"反馈","min":-95,"max":95,"step":1,"default":0}]},{"id":"phaser","label":"相位效果","category":"空间","desc":"轻微移动的相位扫频，比镶边更柔和。","params":[{"key":"delay","label":"延迟","min":0,"max":5,"step":0.1,"default":3},{"key":"decay","label":"衰减","min":0,"max":0.99,"step":0.05,"default":0.4},{"key":"speed","label":"速度 (Hz)","min":0.1,"max":2,"step":0.05,"default":0.5}]},{"id":"speed","label":"变速 / 变调","category":"时间与音高","desc":"同时改变速度和音高，会改变片段时长。","params":[{"key":"tempo","label":"速度倍率","min":0.5,"max":2,"step":0.01,"default":1},{"key":"pitch","label":"音高倍率","min":0.5,"max":2,"step":0.01,"default":1}]},{"id":"atempo","label":"变速（保持音高）","category":"时间与音高","desc":"只改变速度、不改变音高，适合调整节奏。","params":[{"key":"tempo","label":"速度倍率","min":0.5,"max":2,"step":0.01,"default":1}]},{"id":"pitch","label":"变调（保持速度）","category":"时间与音高","desc":"按半音升降音高，时长不变。Rubber Band 不可用时自动用采样率法替代。","params":[{"key":"semitones","label":"半音","min":-12,"max":12,"step":1,"default":0}]},{"id":"reverse","label":"倒放","category":"时间与音高","desc":"把整个片段反向播放。","params":[]}];

  // ---------------------------------------------------------------- 存储

  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!window.indexedDB) { resolve(null); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  async function dbGet(key) {
    const db = await openDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const req = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(key);
        req.onsuccess = () => resolve(req.result == null ? null : req.result);
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
  }

  async function dbPut(key, value) {
    const db = await openDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const req = db.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).put(value, key);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
      } catch (_) { resolve(); }
    });
  }

  async function dbDel(key) {
    const db = await openDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const req = db.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).delete(key);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
      } catch (_) { resolve(); }
    });
  }

  function nowIso() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }

  function defaultState() {
    return {
      v: 1,
      nextId: 100,
      activeProjectId: 1,
      projects: [{ id: 1, name: '我的试用工程', bpm: 120, time_sig: '4/4', sample_rate: 48000, bit_depth: 16, channels: 2, created_at: nowIso() }],
      recent: [1],
      assets: [],
      tracks: [
        { id: 1, name: '轨道 1', position: 0, volume: 1, muted: false, solo: false, eq: [], parent_id: '', color: '' },
        { id: 2, name: '轨道 2', position: 1, volume: 1, muted: false, solo: false, eq: [], parent_id: '', color: '' },
        { id: 3, name: '轨道 3', position: 2, volume: 1, muted: false, solo: false, eq: [], parent_id: '', color: '' },
        { id: 4, name: '轨道 4', position: 3, volume: 1, muted: false, solo: false, eq: [], parent_id: '', color: '' },
      ],
      clips: [],
      markers: [],
      lyrics: {},
      favorites: [],
      undoStack: [],
      redoStack: [],
      setup: { done: true, skipped: true, profile: '', engine: '', model_root: '', completed_at: nowIso() },
    };
  }

  let state;
  try {
    const saved = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
    state = saved && saved.v === 1 && Array.isArray(saved.projects) && saved.projects.length ? saved : defaultState();
  } catch (_) { state = defaultState(); }

  function saveState() {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (_) {}
  }
  function snapshot() {
    return JSON.stringify({
      assets: state.assets, tracks: state.tracks, clips: state.clips,
      markers: state.markers, lyrics: state.lyrics, projects: state.projects,
      activeProjectId: state.activeProjectId,
    });
  }
  function pushUndo() {
    state.undoStack.push(snapshot());
    if (state.undoStack.length > 60) state.undoStack.shift();
    state.redoStack = [];
  }
  function restoreSnapshot(json) {
    Object.assign(state, JSON.parse(json));
    saveState();
  }
  function nextId() { state.nextId = (state.nextId || 100) + 1; return state.nextId; }
  function activeProject() {
    return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0];
  }
  function projectTracks() { return state.tracks.slice().sort((a, b) => a.position - b.position); }
  function projectClips() { return state.clips.slice().sort((a, b) => a.start - b.start || Number(a.id) - Number(b.id)); }
  function projectAssets() { return state.assets.slice(); }
  function projectMarkers() { return state.markers.slice().sort((a, b) => a.time - b.time); }
  function projectLyrics() {
    const id = String(activeProject().id);
    const item = state.lyrics[id] || {};
    return {
      project_id: activeProject().id,
      title: item.title || activeProject().name,
      artist: item.artist || '',
      album: item.album || '',
      offset_ms: item.offset_ms || 0,
      export_format: item.export_format || 'lrc',
      lines: Array.isArray(item.lines) ? item.lines : [],
      lanes: Array.isArray(item.lanes) ? item.lanes : [],
    };
  }

  // 浏览器试用版歌词解析：兼容 LRC/LDDC 逐字、SRT/VTT 双行、ASS/SSA 样式与 \k 逐字
  function parseSubtitleText(text) {
    const clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const laneMap = new Map();
    const addLine = (kind, entry) => {
      const key = kind || 'custom';
      if (!laneMap.has(key)) laneMap.set(key, []);
      laneMap.get(key).push(entry);
    };
    const strip = (value) => String(value || '').replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    const stripKeepSpace = (value) => String(value || '').replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '');
    const lrcTime = (m) => Number(m[1]) * 60 + Number(m[2]) + Number(((m[3] || '0') + '000').slice(0, 3)) / 1000;
    const hmsTime = (m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(((m[4] || '0') + '000').slice(0, 3)) / 1000;
    const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
    const tsPattern = '(\\d{1,2}):(\\d{2}):(\\d{2})[.:](\\d{1,3})';
    const kindOf = (s) => {
      if (/[぀-ヿ]/.test(s)) return 'original';
      if (/[一-鿿]/.test(s)) return 'translation';
      if (/[A-Za-z]/.test(s)) return 'transliteration';
      return 'custom';
    };
    const styleKind = {
      orig: 'original', original: 'original', roma: 'transliteration', romaji: 'transliteration',
      translit: 'transliteration', ts: 'translation', trans: 'translation', cn: 'translation', zh: 'translation',
    };

    if (/^\s*\[Script Info\]/m.test(clean) || /^\s*Dialogue:/m.test(clean)) {
      const styles = {};
      let inStyles = false;
      clean.split('\n').forEach((raw) => {
        const line = raw.trim();
        const low = line.toLowerCase();
        if (low.startsWith('[v4+ styles]') || low.startsWith('[v4 styles]')) { inStyles = true; return; }
        if (line.startsWith('[') && line.endsWith(']')) { inStyles = false; return; }
        if (inStyles && low.startsWith('style:')) {
          const name = line.slice(6).split(',')[0].trim();
          if (name) styles[name.toLowerCase()] = name;
          return;
        }
        if (!low.startsWith('dialogue:')) return;
        const parts = raw.split(',');
        if (parts.length < 10) return;
        const text = parts.slice(9).join(',');
        const sm = new RegExp(tsPattern).exec(parts[1]);
        const em = new RegExp(tsPattern).exec(parts[2]);
        if (!sm || !em) return;
        const start = hmsTime(sm), end = hmsTime(em);
        const style = styles[parts[3].trim().toLowerCase()] || parts[3].trim();
        const kind = styleKind[style.toLowerCase()] || 'custom';
        const karaoke = [...text.matchAll(/\{\\([kK])f?(\d+)\}/g)];
        let words = [];
        let plain = strip(text);
        if (karaoke.length) {
          let cursor = 0;
          words = karaoke.map((m, idx) => {
            const stop = karaoke[idx + 1] ? karaoke[idx + 1].index : text.length;
            const seg = strip(text.slice(m.index + m[0].length, stop));
            const dur = Number(m[2]) / 100;
            const word = { text: seg, time: round3(start + cursor), duration: round3(dur) };
            cursor += dur;
            return word;
          }).filter((w) => w.text.trim());
          plain = words.map((w) => w.text).join('').trim();
        }
        if (!plain) return;
        const entry = { time: round3(start), text: plain, duration: round3(Math.max(0, end - start)) };
        if (words.length > 1) entry.words = words;
        addLine(kind, entry);
      });
    } else if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(clean)) {
      clean.split(/\n\s*\n/).forEach((block) => {
        const rows = block.split('\n').map((s) => s.trim()).filter(Boolean);
        const timing = rows.find((s) => s.includes('-->'));
        if (!timing) return;
        const sm = new RegExp(tsPattern.replace('[.:]', '[,.]') + '\\s*-->').exec(timing);
        const em = new RegExp('-->\\s*' + tsPattern.replace('[.:]', '[,.]')).exec(timing);
        if (!sm || !em) return;
        const start = hmsTime(sm), end = hmsTime(em);
        rows.filter((s) => s !== timing && !/^\d+$/.test(s)).map((s) => strip(s)).filter(Boolean).forEach((content) => {
          addLine(kindOf(content), { time: round3(start), text: content, duration: round3(Math.max(0, end - start)) });
        });
      });
    } else {
      const tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
      clean.split('\n').forEach((raw) => {
        const tags = [...raw.matchAll(tagRe)];
        if (!tags.length) return;
        const times = tags.map(lrcTime);
        const segments = tags.map((m, i) => stripKeepSpace(raw.slice(m.index + m[0].length, i + 1 < tags.length ? tags[i + 1].index : raw.length)));
        let entry;
        if (segments.slice(1).every((s) => !s.trim())) {
          entry = { time: round3(times[0]), text: segments[0].trim() };
          if (times.length > 1 && times[times.length - 1] > times[0]) entry.duration = round3(times[times.length - 1] - times[0]);
        } else {
          const units = [];
          segments.forEach((seg, i) => {
            if (!seg.trim()) { if (units.length) units[units.length - 1] += ' '; return; }
            units.push({ text: seg, time: times[i] });
          });
          if (!units.length) return;
          const end = times[times.length - 1];
          const words = units.map((u, i) => ({
            text: u.text,
            time: round3(u.time),
            duration: round3(Math.max(0, (i + 1 < units.length ? units[i + 1].time : end) - u.time)),
          }));
          entry = { time: round3(times[0]), text: words.map((w) => w.text).join('').trim(), duration: round3(Math.max(0, end - times[0])) };
          if (words.length > 1) entry.words = words;
        }
        if (entry.text) addLine(kindOf(entry.text), entry);
      });
    }

    const names = { original: '原文', transliteration: '音译', translation: '翻译', custom: '歌词' };
    const lanes = ['original', 'transliteration', 'translation', 'custom']
      .filter((kind) => laneMap.has(kind))
      .map((kind, index) => ({
        id: 'lane' + (index + 1), name: names[kind], kind, offset_ms: 0,
        lines: laneMap.get(kind).sort((a, b) => a.time - b.time),
      }));
    return { lines: lanes[0] ? lanes[0].lines : [], lanes };
  }

  // ---------------------------------------------------------------- 响应 helper

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  function err(message, status = 400) { return jsonResponse({ error: message }, status); }
  function bytesResponse(buffer, extraHeaders = {}, contentType = 'application/octet-stream', status = 200) {
    return new Response(buffer, {
      status,
      headers: Object.assign({ 'Content-Type': contentType, 'Cache-Control': 'no-store' }, extraHeaders),
    });
  }
  async function readJson(request) {
    try { return await request.json(); } catch (_) { return {}; }
  }
  function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
  function uid(str) {
    let h1 = 0xdeadbeef ^ str.length, h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(16, '0');
  }

  // ---------------------------------------------------------------- 音频运行时

  const live = new Map();

  function audioContext() {
    if (!live.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      live.ctx = new Ctx();
    }
    return live.ctx;
  }

  function interleavedLevel(mins, maxs) {
    const out = new Int16Array(mins.length * 2);
    for (let i = 0; i < mins.length; i += 1) {
      out[i * 2] = mins[i];
      out[i * 2 + 1] = maxs[i];
    }
    return out;
  }

  // 与 musicx/audio/waveform_cache.py 同算法：
  // 基础层按 base_bucket 个采样聚合；之后把上一级的 min/max 交错成一维数组，
  // 每 16 个值（= 8 个旧桶）聚合出新一级，bucket *= 8。
  function minMaxBuckets(data, group) {
    const count = Math.ceil(data.length / group);
    const mins = new Int16Array(count);
    const maxs = new Int16Array(count);
    for (let i = 0; i < count; i += 1) {
      const start = i * group;
      const end = Math.min(data.length, start + group);
      let lo = 32767, hi = -32768;
      for (let j = start; j < end; j += 1) {
        const v = data[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      mins[i] = lo;
      maxs[i] = hi;
    }
    return { mins, maxs };
  }

  function buildLevels(pcm, rate) {
    const total = pcm.length;
    let baseBucket = 16;
    while (total / baseBucket > WAVE_MAX_BUCKETS) baseBucket *= 2;
    const levels = [];
    let bucket = baseBucket;
    let { mins, maxs } = minMaxBuckets(pcm, bucket);
    let offset = 0;
    while (mins.length) {
      const payload = interleavedLevel(mins, maxs);
      levels.push({
        bucket,
        count: mins.length,
        offset,
        seconds: Number((bucket / rate).toFixed(9)),
        payload,
      });
      offset += payload.byteLength;
      if (mins.length <= 2 || bucket >= total) break;
      const next = minMaxBuckets(payload, 16);
      mins = next.mins;
      maxs = next.maxs;
      bucket *= 8;
    }
    return { baseBucket, levels };
  }

  function buildPeaks(pcm, duration) {
    const count = Math.max(1, Math.min(20000, Math.round(duration * PEAKS_PER_SEC)));
    const bucket = Math.max(1, Math.ceil(pcm.length / count));
    const peaks = [];
    for (let i = 0; i < pcm.length; i += bucket) {
      let peak = 0;
      const end = Math.min(pcm.length, i + bucket);
      for (let j = i; j < end; j += 1) {
        const a = Math.abs(pcm[j]);
        if (a > peak) peak = a;
      }
      peaks.push(Number((peak / 32768).toFixed(3)));
    }
    return peaks;
  }

  async function prepareAudio(assetId, raw) {
    const buffer = await audioContext().decodeAudioData(raw.slice(0));
    const rate = Math.max(8000, buffer.sampleRate);
    let decimation = 1;
    while ((buffer.length / decimation) * 2 > MAX_PCM_BYTES) decimation *= 2;
    const length = Math.ceil(buffer.length / decimation);
    const pcm = new Int16Array(length);
    const channels = buffer.numberOfChannels || 1;
    const chans = [];
    for (let c = 0; c < channels; c += 1) chans.push(buffer.getChannelData(c));
    let peak = 0;
    for (let i = 0; i < length; i += 1) {
      const src = i * decimation;
      let sum = 0;
      for (let c = 0; c < channels; c += 1) sum += chans[c][src] || 0;
      const v = clamp(Math.round((sum / channels) * 32767), -32768, 32767);
      pcm[i] = v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const gain = peak > 0 ? peak / 32768 : 1.0;
    const built = buildLevels(pcm, rate);
    const duration = buffer.duration;
    const meta = {
      asset_id: assetId,
      v: 2,
      rate,
      total: pcm.length,
      duration,
      gain: Number((gain < 0.001 ? 1 : gain).toFixed(6)),
      base_bucket: built.baseBucket,
      pcm: true,
      pcm_rate: rate,
      levels: built.levels.map(({ bucket, count, offset, seconds }) => ({ bucket, count, offset, seconds })),
    };
    const peaks = buildPeaks(pcm, duration);
    const entry = { raw, buffer, pcm, meta, levels: built.levels, peaks };
    live.set(assetId, entry);
    await Promise.all([
      dbPut('audio:' + assetId, raw),
      dbPut('pcm:' + assetId, pcm),
      dbPut('meta:' + assetId, meta),
      dbPut('peaks:' + assetId, peaks),
      ...built.levels.map((lv, i) => dbPut('level:' + assetId + ':' + i, lv.payload)),
    ]);
    return entry;
  }

  async function getEntry(assetId) {
    if (live.has(assetId)) return live.get(assetId);
    const raw = await dbGet('audio:' + assetId);
    if (!raw) return null;
    try {
      return await prepareAudio(assetId, raw);
    } catch (_) {
      const pcm = await dbGet('pcm:' + assetId);
      const meta = await dbGet('meta:' + assetId);
      if (!pcm || !meta) return null;
      const levels = [];
      for (let i = 0; i < meta.levels.length; i += 1) {
        const p = await dbGet('level:' + assetId + ':' + i);
        levels.push(p ? new Int16Array(p) : new Int16Array(0));
      }
      const entry = { raw, buffer: null, pcm: new Int16Array(pcm), meta, levels, peaks: (await dbGet('peaks:' + assetId)) || [] };
      live.set(assetId, entry);
      return entry;
    }
  }

  function serializeAsset(row) {
    return {
      id: row.id,
      name: row.name,
      duration: row.duration,
      sample_rate: row.sample_rate,
      channels: row.channels,
      bitrate: row.bitrate || 0,
      codec: row.codec || '',
      size: row.size || 0,
      stem_role: row.stem_role || '',
      origin: row.origin || '',
      url: '/api/assets/' + encodeURIComponent(row.id) + '/file',
      peaks_url: '/api/assets/' + encodeURIComponent(row.id) + '/peaks',
      peaks_per_sec: PEAKS_PER_SEC,
      parent_asset_id: row.parent_asset_id || '',
    };
  }

  function clipEnd(c) { return c.start + Math.max(0, c.src_out - c.src_in); }

  function renderInfo() {
    const clips = projectClips();
    const duration = clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
    return {
      command: clips.length ? '浏览器试用版 · Web Audio 本地混音' : '',
      duration: Number(duration.toFixed(3)),
      clip_count: clips.length,
    };
  }

  function serializeClip(c) {
    const length = Math.max(0, c.src_out - c.src_in);
    return {
      id: c.id, track_id: c.track_id, asset_id: c.asset_id, name: c.name,
      start: c.start, src_in: c.src_in, src_out: c.src_out,
      gain: c.gain, fade_in: c.fade_in, fade_out: c.fade_out,
      envelope: Array.isArray(c.envelope) ? c.envelope : [],
      rack: Array.isArray(c.rack) ? c.rack : [],
      rack_source_id: c.rack_source_id || '',
      length, end: c.start + length,
    };
  }

  function projectState() {
    const project = activeProject();
    const tracks = projectTracks().map((t) => ({
      id: t.id, name: t.name, position: t.position,
      volume: t.volume, muted: !!t.muted, solo: !!t.solo,
      eq: Array.isArray(t.eq) ? t.eq : [],
      parent_id: t.parent_id || '', color: t.color || '',
      clips: projectClips().filter((c) => String(c.track_id) === String(t.id)).map(serializeClip),
    }));
    return {
      project: {
        id: project.id, name: project.name, bpm: num(project.bpm, 120),
        time_sig: project.time_sig || '4/4', sample_rate: num(project.sample_rate, 48000),
        bit_depth: num(project.bit_depth, 16), channels: num(project.channels, 2),
      },
      projects: state.projects.map((p) => ({ id: p.id, name: p.name })),
      active_project_id: project.id,
      assets: projectAssets().map(serializeAsset),
      spec: AUDIO_SPEC,
      markers: projectMarkers().map((m) => ({ id: m.id, time: m.time, name: m.name })),
      tracks,
      lyrics: projectLyrics(),
      render: renderInfo(),
    };
  }

  // ---------------------------------------------------------------- 导出（Web Audio）

  const tasks = new Map();

  function startTask(run) {
    const id = uid('task' + Date.now() + Math.random());
    const task = { id, status: 'running', progress: 0, message: '正在准备…', result: null };
    tasks.set(id, task);
    setTimeout(async () => {
      try {
        const result = await run(task);
        task.status = 'done';
        task.progress = 1;
        task.result = result;
      } catch (error) {
        task.status = 'error';
        task.message = error && error.message ? error.message : String(error);
      }
    }, 0);
    return id;
  }

  function encodeWav(buffer) {
    const channels = buffer.numberOfChannels;
    const rate = buffer.sampleRate;
    const frames = buffer.length;
    const bytes = frames * channels * 2;
    const out = new ArrayBuffer(44 + bytes);
    const view = new DataView(out);
    const write = (off, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(off + i, text.charCodeAt(i)); };
    write(0, 'RIFF');
    view.setUint32(4, 36 + bytes, true);
    write(8, 'WAVE');
    write(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    write(36, 'data');
    view.setUint32(40, bytes, true);
    const chans = [];
    for (let c = 0; c < channels; c += 1) chans.push(buffer.getChannelData(c));
    let offset = 44;
    for (let i = 0; i < frames; i += 1) {
      for (let c = 0; c < channels; c += 1) {
        const v = clamp(Math.round((chans[c][i] || 0) * 32767), -32768, 32767);
        view.setInt16(offset, v, true);
        offset += 2;
      }
    }
    return out;
  }

  function runExport(options, task) {
    const rate = clamp(num(options.sample_rate, 48000), 8000, 192000);
    const channels = clamp(num(options.channels, 2), 1, 2);
    const clips = projectClips().filter((c) => clipEnd(c) > 0);
    const tracks = projectTracks();
    const solo = tracks.some((t) => t.solo);
    const totalSeconds = clamp(Math.max(renderInfo().duration, num(options.range_end, 0)), 0.01, 3600);
    const ctx = new OfflineAudioContext(channels, Math.ceil(totalSeconds * rate), rate);
    task.message = '正在解码素材…';
    task.progress = 0.05;
    return (async () => {
      let done = 0;
      for (const clip of clips) {
        const asset = state.assets.find((a) => String(a.id) === String(clip.asset_id));
        const track = tracks.find((t) => String(t.id) === String(clip.track_id));
        if (!asset || !track) { done += 1; continue; }
        if (track.muted || (solo && !track.solo)) { done += 1; continue; }
        const entry = await getEntry(clip.asset_id);
        if (!entry || !entry.buffer) { done += 1; continue; }
        const src = ctx.createBufferSource();
        src.buffer = entry.buffer;
        const gain = ctx.createGain();
        const g = clamp(clip.gain, 0, 4) * clamp(track.volume, 0, 1.5) * clamp(num(options.master_volume, 1), 0, 2);
        const length = Math.max(0.001, clip.src_out - clip.src_in);
        const when = Math.max(0, clip.start - num(options.range_start, 0));
        if (options.range_start && clip.start < options.range_start) {
          src.start(0, clip.src_in + (options.range_start - clip.start), Math.max(0.001, length - (options.range_start - clip.start)));
          gain.gain.setValueAtTime(g, 0);
        } else {
          src.start(when, clip.src_in, length);
          const fadeIn = Math.min(clip.fade_in || 0, length / 2);
          const fadeOut = Math.min(clip.fade_out || 0, length / 2);
          gain.gain.setValueAtTime(fadeIn > 0 ? 0.0001 : g, when);
          if (fadeIn > 0) gain.gain.linearRampToValueAtTime(g, when + fadeIn);
          if (fadeOut > 0) gain.gain.setValueAtTime(g, when + length - fadeOut);
          gain.gain.linearRampToValueAtTime(fadeOut > 0 ? 0.0001 : g, when + length);
        }
        src.connect(gain).connect(ctx.destination);
        done += 1;
        task.progress = 0.05 + (done / clips.length) * 0.55;
        task.message = `正在混合片段（${done}/${clips.length}）…`;
      }
      if (!clips.length) throw new Error('时间线为空，无法导出');
      task.progress = 0.7;
      task.message = '正在渲染 WAV…';
      const rendered = await ctx.startRendering();
      const wav = encodeWav(rendered);
      const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
      const base = String(options.filename || activeProject().name || 'Musicx').replace(/[\\/:*?"<>|]/g, '_');
      return { file: base + '.wav', url, elapsed: 1, lyrics_embedded: false, lyrics_supported: false };
    })();
  }

  // ---------------------------------------------------------------- 路由

  async function dispatch(path, method, request) {
    const parts = path.replace(/^\/api\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const url = new URL(request.url, location.href);
    const q = url.searchParams;
    const head = parts[0] || '';

    if (head === 'setup' && parts[1] === 'state' && method === 'GET') return jsonResponse(state.setup);
    if (head === 'setup' && parts[1] === 'complete' && method === 'POST') {
      const data = await readJson(request);
      state.setup = Object.assign({}, state.setup, data, { done: true, completed_at: nowIso() });
      saveState();
      return jsonResponse(state.setup);
    }
    if (head === 'setup' && parts[1] === 'reset' && method === 'POST') {
      state.setup = defaultState().setup; saveState(); return jsonResponse(state.setup);
    }

    if (head === 'projects') {
      if (parts.length === 1 && method === 'GET') {
        return jsonResponse({
          projects: state.projects.map((p) => ({ id: p.id, name: p.name, created_at: p.created_at })),
          recent_projects: state.recent.map((id) => state.projects.find((p) => p.id === id)).filter(Boolean).map((p) => ({ id: p.id, name: p.name, created_at: p.created_at })),
          active_project_id: state.activeProjectId,
        });
      }
      if (parts.length === 1 && method === 'POST') {
        const data = await readJson(request);
        const id = nextId();
        const project = { id, name: String(data.name || '新项目').slice(0, 80), bpm: 120, time_sig: '4/4', sample_rate: 48000, bit_depth: 16, channels: 2, created_at: nowIso() };
        state.projects.push(project);
        state.activeProjectId = id;
        state.recent = [id].concat(state.recent.filter((x) => x !== id)).slice(0, 8);
        state.tracks = [1, 2, 3, 4].map((i) => ({ id: nextId(), name: '轨道 ' + i, position: i - 1, volume: 1, muted: false, solo: false, eq: [], parent_id: '', color: '' }));
        state.clips = []; state.assets = []; state.markers = [];
        saveState();
        return jsonResponse({ project: { id, name: project.name } }, 201);
      }
      const id = Number(parts[1]);
      const project = state.projects.find((p) => p.id === id);
      if (!project) return err('项目不存在', 404);
      if (parts[2] === 'activate' && method === 'POST') {
        state.activeProjectId = id;
        state.recent = [id].concat(state.recent.filter((x) => x !== id)).slice(0, 8);
        saveState();
        return jsonResponse({ ok: true, active_project_id: id });
      }
      if (parts[2] === 'cleanup-tracks' && method === 'POST') {
        const empty = projectTracks().filter((t) => !state.clips.some((c) => String(c.track_id) === String(t.id)));
        state.tracks = state.tracks.filter((t) => !empty.slice(0, -1).some((e) => e.id === t.id));
        saveState(); return jsonResponse(projectState());
      }
      if (parts.length === 2 && method === 'PATCH') {
        const data = await readJson(request);
        Object.assign(project, data);
        saveState();
        return jsonResponse(projectState());
      }
      if (parts.length === 2 && method === 'DELETE') {
        state.projects = state.projects.filter((p) => p.id !== id);
        state.recent = state.recent.filter((x) => x !== id);
        state.clips = []; state.assets = []; state.markers = [];
        if (!state.projects.length) state.projects = defaultState().projects;
        if (!state.projects.some((p) => p.id === state.activeProjectId)) state.activeProjectId = state.projects[0].id;
        saveState(); return jsonResponse({ ok: true });
      }
    }

    if (head === 'project' && parts.length === 1 && method === 'GET') return jsonResponse(projectState());
    if (head === 'project' && parts[1] === 'render' && method === 'GET') return jsonResponse(renderInfo());
    if (head === 'undo' && method === 'POST') {
      if (!state.undoStack.length) return err('没有可撤销的操作', 400);
      state.redoStack.push(snapshot());
      restoreSnapshot(state.undoStack.pop());
      return jsonResponse(projectState());
    }
    if (head === 'redo' && method === 'POST') {
      if (!state.redoStack.length) return err('没有可重做的操作', 400);
      state.undoStack.push(snapshot());
      restoreSnapshot(state.redoStack.pop());
      return jsonResponse(projectState());
    }

    if (head === 'upload' && parts[1] === 'config' && method === 'GET') {
      return jsonResponse({ chunk_size: UPLOAD_CHUNK_SIZE, max_request_bytes: 500 * 1024 * 1024, max_total_bytes: 4096 * 1024 * 1024 });
    }
    if (head === 'assets') {
      if (parts.length === 1 && method === 'POST') {
        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file === 'string') return err('没有收到文件');
        const raw = await file.arrayBuffer();
        const id = uid('asset' + file.name + raw.byteLength + Math.random());
        let entry;
        try {
          entry = await prepareAudio(id, raw);
        } catch (error) {
          return err('浏览器无法解码该音频格式：' + (error && error.message ? error.message : '不支持的编码'), 415);
        }
        const name = file.name || '音频素材';
        const ext = name.split('.').pop().toLowerCase();
        const row = {
          id, name, duration: entry.meta.duration, sample_rate: entry.meta.rate,
          channels: entry.buffer ? entry.buffer.numberOfChannels : 2,
          bitrate: Math.round(raw.byteLength * 8 / Math.max(0.1, entry.meta.duration)),
          codec: ext, size: raw.byteLength, stem_role: '', origin: 'upload',
        };
        pushUndo();
        state.assets.push(row);
        saveState();
        return jsonResponse(serializeAsset(row), 201);
      }
      const assetId = parts[1];
      if (!assetId) return err('素材不存在', 404);
      if (parts.length === 2 && method === 'DELETE') {
        pushUndo();
        state.assets = state.assets.filter((a) => String(a.id) !== String(assetId));
        state.clips = state.clips.filter((c) => String(c.asset_id) !== String(assetId));
        saveState();
        await Promise.all(['audio:', 'pcm:', 'meta:', 'peaks:'].map((p) => dbDel(p + assetId)));
        return jsonResponse({ ok: true });
      }
      const entry = await getEntry(assetId);
      if (!entry) return err('素材不存在', 404);
      if (parts[2] === 'file' && method === 'GET') {
        const row = state.assets.find((a) => String(a.id) === String(assetId));
        const mime = { wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', webm: 'audio/webm' }[(row && row.codec) || ''] || 'application/octet-stream';
        return bytesResponse(entry.raw.slice(0), {}, mime);
      }
      if (parts[2] === 'peaks' && method === 'GET') {
        const start = q.has('start') ? num(q.get('start'), 0) : null;
        const end = q.has('end') ? num(q.get('end'), 0) : null;
        const buckets = q.has('buckets') ? clamp(num(q.get('buckets'), 400), 64, 4000) : 0;
        if (start !== null && end !== null && buckets) {
          const rate = entry.meta.rate;
          const from = Math.floor(start * rate), to = Math.min(entry.pcm.length, Math.ceil(end * rate));
          const step = Math.max(1, Math.floor((to - from) / buckets));
          const out = [];
          for (let i = from; i < to; i += step) {
            let peak = 0;
            for (let j = i; j < Math.min(to, i + step); j += 1) peak = Math.max(peak, Math.abs(entry.pcm[j]));
            out.push(Number(Math.min(1, peak / 32768).toFixed(3)));
          }
          return jsonResponse(out);
        }
        return jsonResponse(entry.peaks);
      }
      if (parts[2] === 'wave' && parts.length === 3 && method === 'GET') return jsonResponse({ asset_id: assetId, v: entry.meta.v, rate: entry.meta.rate, total: entry.meta.total, duration: entry.meta.duration, gain: entry.meta.gain, base_bucket: entry.meta.base_bucket, pcm: true, pcm_rate: entry.meta.pcm_rate, levels: entry.meta.levels });
      if (parts[2] === 'wave' && parts[3] === 'level' && method === 'GET') {
        const levelIndex = Number(parts[4]);
        const lv = entry.levels[levelIndex];
        if (!lv) return err('级别不存在', 404);
        const from = clamp(num(q.get('from'), 0), 0, lv.count);
        const count = clamp(num(q.get('count'), 2048), 0, Math.min(65536, lv.count - from));
        const payload = lv.payload.slice(from * 2, (from + count) * 2);
        return bytesResponse(payload.buffer, {
          'X-Bucket': String(lv.bucket), 'X-From': String(from), 'X-Count': String(count),
          ETag: 'W"pages-' + assetId + '-' + levelIndex + '-' + from + '-' + count + '"',
        });
      }
      if (parts[2] === 'samples' && method === 'GET') {
        const rate = entry.meta.rate;
        const from = clamp(Math.floor(num(q.get('start'), 0) * rate), 0, entry.pcm.length);
        const to = clamp(Math.ceil(num(q.get('end'), entry.meta.duration) * rate), from, entry.pcm.length);
        return bytesResponse(entry.pcm.slice(from, to).buffer);
      }
      if (parts[2] === 'bpm' && method === 'GET') return jsonResponse({ bpm: 120 });
    }

    if (head === 'tracks') {
      if (parts.length === 1 && method === 'POST') {
        const data = await readJson(request);
        pushUndo();
        const track = {
          id: nextId(), name: String(data.name || '轨道 ' + (state.tracks.length + 1)),
          position: projectTracks().length, volume: 1, muted: false, solo: false,
          eq: [], parent_id: '', color: '',
        };
        state.tracks.push(track); saveState(); return jsonResponse(track, 201);
      }
      const id = parts[1];
      const track = state.tracks.find((t) => String(t.id) === String(id));
      if (!track) return err('轨道不存在', 404);
      if (parts.length === 2 && method === 'PATCH') {
        const data = await readJson(request);
        pushUndo(); Object.assign(track, data); saveState(); return jsonResponse(track);
      }
      if (parts.length === 2 && method === 'DELETE') {
        pushUndo();
        state.tracks = state.tracks.filter((t) => String(t.id) !== String(id));
        state.clips = state.clips.filter((c) => String(c.track_id) !== String(id));
        saveState(); return jsonResponse({ ok: true });
      }
      if (parts[2] === 'duplicate' && method === 'POST') {
        pushUndo();
        const copy = Object.assign({}, track, { id: nextId(), name: track.name + ' 副本', position: track.position + 1 });
        state.tracks.forEach((t) => { if (t.position > track.position) t.position += 1; });
        state.tracks.push(copy);
        projectClips().filter((c) => String(c.track_id) === String(id)).forEach((c) => state.clips.push(Object.assign({}, c, { id: nextId(), track_id: copy.id })));
        saveState(); return jsonResponse(copy, 201);
      }
      if (parts[2] === 'move' && method === 'POST') {
        const data = await readJson(request);
        pushUndo();
        const ordered = projectTracks();
        const idx = ordered.findIndex((t) => String(t.id) === String(id));
        const delta = data.direction === 'up' ? -1 : 1;
        const target = idx + delta;
        if (target >= 0 && target < ordered.length) {
          const tmp = ordered[idx]; ordered[idx] = ordered[target]; ordered[target] = tmp;
          ordered.forEach((t, i) => { t.position = i; });
        }
        saveState(); return jsonResponse(projectState());
      }
    }

    if (head === 'clips') {
      if (parts.length === 1 && method === 'POST') {
        const data = await readJson(request);
        const asset = state.assets.find((a) => String(a.id) === String(data.asset_id));
        const track = state.tracks.find((t) => String(t.id) === String(data.track_id));
        if (!asset || !track) return err('轨道或素材不存在', 404);
        const dur = Math.max(0.01, asset.duration);
        const srcIn = clamp(num(data.src_in, 0), 0, dur);
        const srcOut = clamp(num(data.src_out, dur), srcIn + 0.01, dur);
        pushUndo();
        const clip = {
          id: nextId(), track_id: track.id, asset_id: asset.id,
          name: String(data.name || asset.name.replace(/\.[^.]+$/, '')).slice(0, 120),
          start: Math.max(0, num(data.start, 0)), src_in: srcIn, src_out: srcOut,
          gain: clamp(num(data.gain, 1), 0, 4), fade_in: Math.max(0, num(data.fade_in, 0)),
          fade_out: Math.max(0, num(data.fade_out, 0)),
          envelope: Array.isArray(data.envelope) ? data.envelope : [],
          rack: [], rack_source_id: '',
        };
        state.clips.push(clip); saveState(); return jsonResponse(serializeClip(clip), 201);
      }
      const id = parts[1];
      const clip = state.clips.find((c) => String(c.id) === String(id));
      if (!clip) return err('片段不存在', 404);
      if (parts.length === 2 && method === 'PATCH') {
        const data = await readJson(request);
        pushUndo(); Object.assign(clip, data); saveState(); return jsonResponse(serializeClip(clip));
      }
      if (parts.length === 2 && method === 'DELETE') {
        pushUndo(); state.clips = state.clips.filter((c) => String(c.id) !== String(id));
        saveState(); return jsonResponse({ ok: true });
      }
      if (parts[2] === 'split' && method === 'POST') {
        const data = await readJson(request);
        const at = num(data.at, clip.src_in + (clip.src_out - clip.src_in) / 2);
        if (at <= clip.src_in + 0.001 || at >= clip.src_out - 0.001) return err('切分点不在片段范围内');
        pushUndo();
        const right = Object.assign({}, clip, { id: nextId(), start: clip.start + (at - clip.src_in), src_in: at });
        clip.src_out = at;
        state.clips.push(right); saveState();
        return jsonResponse({ left: serializeClip(clip), right: serializeClip(right) });
      }
      if (parts[2] === 'glue' && method === 'POST') {
        const sameTrack = projectClips().filter((c) => String(c.track_id) === String(clip.track_id));
        const idx = sameTrack.findIndex((c) => String(c.id) === String(id));
        const next = sameTrack[idx + 1];
        if (!next || next.asset_id !== clip.asset_id || Math.abs(next.start - clipEnd(clip)) > 0.05) {
          return err('相邻片段不属于同一素材，无法粘合');
        }
        pushUndo();
        clip.src_out = clip.src_out + (next.src_out - next.src_in);
        state.clips = state.clips.filter((c) => String(c.id) !== String(next.id));
        saveState(); return jsonResponse(serializeClip(clip));
      }
    }

    if (head === 'markers') {
      if (parts.length === 1 && method === 'POST') {
        const data = await readJson(request);
        pushUndo();
        const marker = { id: nextId(), time: Math.max(0, num(data.time, 0)), name: String(data.name || '标记') };
        state.markers.push(marker); saveState(); return jsonResponse(marker, 201);
      }
      const id = parts[1];
      const marker = state.markers.find((m) => String(m.id) === String(id));
      if (!marker) return err('标记不存在', 404);
      if (parts.length === 2 && method === 'PATCH') {
        const data = await readJson(request);
        pushUndo(); Object.assign(marker, data); saveState(); return jsonResponse(marker);
      }
      if (parts.length === 2 && method === 'DELETE') {
        pushUndo(); state.markers = state.markers.filter((m) => String(m.id) !== String(id));
        saveState(); return jsonResponse({ ok: true });
      }
    }

    if (head === 'lyrics') {
      if (parts.length === 1 && method === 'GET') return jsonResponse(projectLyrics());
      if (parts.length === 1 && method === 'PUT') {
        const data = await readJson(request);
        pushUndo();
        state.lyrics[String(activeProject().id)] = data;
        saveState(); return jsonResponse(projectLyrics());
      }
      if (parts[1] === 'import' && method === 'POST') {
        const form = await request.formData();
        const file = form.get('file');
        if (!file || typeof file === 'string') return err('没有收到歌词文件');
        const text = await file.text();
        const parsed = parseSubtitleText(text);
        if (!parsed.lanes.length) return err('未识别到带时间轴的歌词行');
        pushUndo();
        state.lyrics[String(activeProject().id)] = Object.assign(projectLyrics(), {
          lines: parsed.lines, lanes: parsed.lanes,
          imported_lines: parsed.lines.length, imported_lanes: parsed.lanes.length,
          export_format: /-->/.test(text) ? 'srt' : 'lrc',
        });
        saveState(); return jsonResponse(projectLyrics());
      }
      if (parts[1] === 'export' && method === 'POST') {
        const data = await readJson(request);
        const lyrics = projectLyrics();
        const fmt = String(data.format || lyrics.export_format || 'lrc');
        let text = '';
        if (fmt === 'srt') {
          text = lyrics.lines.map((line, i) => {
            const fmtTime = (t) => {
              const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60), ms = Math.round((t % 1) * 1000);
              return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':') + ',' + String(ms).padStart(3, '0');
            };
            const next = lyrics.lines[i + 1] ? lyrics.lines[i + 1].time : line.time + 3;
            return (i + 1) + '\n' + fmtTime(line.time) + ' --> ' + fmtTime(next) + '\n' + line.text;
          }).join('\n\n');
        } else {
          text = lyrics.lines.map((line) => {
            const m = Math.floor(line.time / 60), s = line.time % 60;
            return '[' + String(m).padStart(2, '0') + ':' + s.toFixed(2).padStart(5, '0') + ']' + line.text;
          }).join('\n');
        }
        return jsonResponse({ filename: (lyrics.title || 'lyrics') + '.' + fmt, content: text });
      }
    }

    if (head === 'operations' && method === 'GET') return jsonResponse(OPERATIONS);
    if (head === 'favorites') {
      if (parts.length === 1 && method === 'GET') return jsonResponse(state.favorites);
      if (parts.length === 1 && method === 'POST') {
        const data = await readJson(request);
        const item = { id: nextId(), name: String(data.name || '未命名收藏'), steps: data.steps || [] };
        state.favorites.push(item); saveState(); return jsonResponse(item, 201);
      }
      if (parts.length === 2 && method === 'DELETE') {
        state.favorites = state.favorites.filter((f) => String(f.id) !== String(parts[1]));
        saveState(); return jsonResponse({ ok: true });
      }
    }

    if (head === 'export' && method === 'POST') {
      const options = await readJson(request);
      const taskId = startTask((task) => runExport(options, task));
      return jsonResponse({ task_id: taskId }, 202);
    }
    if (head === 'tasks' && parts[2] !== 'cancel' && method === 'GET') {
      const task = tasks.get(parts[1]);
      if (!task) return err('任务不存在', 404);
      return jsonResponse(task);
    }
    if (head === 'tasks' && parts[2] === 'cancel' && method === 'POST') return jsonResponse({ ok: true });

    if (head === 'engines' && method === 'GET') {
      return jsonResponse({ ffmpeg: { available: true, version: '浏览器内置解码', path: 'Web Audio' }, demucs: { available: false }, pymss: { available: false }, uvr: { available: false } });
    }
    if ((head === 'tools' || head === 'models' || head === 'storage') && method === 'GET') {
      if (head === 'storage') return jsonResponse({ files: [], total_bytes: 0 });
      return jsonResponse([]);
    }
    if (head === 'bilibili' && parts[1] === 'auth' && method === 'GET') return jsonResponse({ logged_in: false });
    if (head === 'uploads' && method === 'DELETE') return jsonResponse({ ok: true });

    if (method !== 'GET') return err('浏览器试用版暂不支持此功能，请下载本地完整版使用', 501);
    return err('浏览器试用版无此资源', 404);
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    let path;
    try { path = new URL(url, location.href).pathname; } catch (_) { return nativeFetch(input, init); }
    const match = path.match(/(?:^|\/)api(\/.*)$/);
    if (!match) return nativeFetch(input, init);
    const request = input instanceof Request ? input : new Request(url, init || {});
    return dispatch(match[1], (request.method || 'GET').toUpperCase(), request)
      .catch((error) => err(error && error.message ? error.message : '浏览器试用版内部错误', 500));
  };

  window.MusicxPages = { state: () => state, projectState, getEntry, prepareAudio };
})();
