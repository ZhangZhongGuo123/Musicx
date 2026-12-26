export const LYRIC_LANE_KIND_NAMES = {
  original: "原文",
  translation: "翻译",
  transliteration: "音译",
  custom: "歌词",
};

export const LYRIC_MIN_DURATION = 0.1;
export const LYRIC_FALLBACK_DURATION = 4;


export function newLyricLane(name = "歌词", kind = "custom", id = null) {
  return {
    id: id || Math.random().toString(16).slice(2, 10),
    name,
    kind,
    offset_ms: 0,
    lines: [],
  };
}

export function normalizeLyricWords(raw) {
  if (!Array.isArray(raw)) return [];
  const words = [];
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== "object") continue;
    const text = String(item.text || "");
    if (!text.trim()) continue;
    const time = Number(item.time);
    if (!Number.isFinite(time)) continue;
    const duration = Number(item.duration);
    words.push({
      text,
      time,
      duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    });
  }
  return words;
}

export function normalizeLyricLine(line) {
  const source = line && typeof line === "object" ? line : {};
  const normalized = {
    time: source.time === null || source.time === undefined ? null : Number(source.time),
    text: String(source.text || ""),
  };
  const duration = Number(source.duration);
  if (Number.isFinite(duration) && duration > 0) normalized.duration = duration;
  const end = Number(source.end);
  if (Number.isFinite(end) && end > 0) normalized.end = end;
  const words = normalizeLyricWords(source.words);
  if (words.length) normalized.words = words;
  return normalized;
}

export function lyricWordState(line, now) {
  const words = line && Array.isArray(line.words) ? line.words : [];
  if (!words.length) return null;
  let active = -1;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const time = Number(word.time);
    if (!Number.isFinite(time) || time > now + 0.02) break;
    active = i;
  }
  return { words, active };
}

export function normalizeLyrics(raw) {
  const lyrics = raw && typeof raw === "object" ? raw : {};
  let lanes = Array.isArray(lyrics.lanes) ? lyrics.lanes : [];
  lanes = lanes.map((lane, index) => {
    const source = lane && typeof lane === "object" ? lane : {};
    const kind = ["original", "translation", "transliteration", "custom"].includes(source.kind)
      ? source.kind
      : "custom";
    return {
      id: String(source.id || `lane${index}`),
      name: String(source.name || LYRIC_LANE_KIND_NAMES[kind] || `歌词轨 ${index + 1}`),
      kind,
      offset_ms: Number(source.offset_ms) || 0,
      lines: Array.isArray(source.lines)
        ? source.lines.map(normalizeLyricLine)
        : [],
    };
  });
  if (!lanes.length && Array.isArray(lyrics.lines) && lyrics.lines.length) {
    lanes = [{
      id: "lane0",
      name: "歌词",
      kind: "original",
      offset_ms: 0,
      lines: lyrics.lines.map(normalizeLyricLine),
    }];
  }
  if (!lanes.length) lanes = [newLyricLane("原文", "original")];
  return {
    title: lyrics.title || "",
    artist: lyrics.artist || "",
    album: lyrics.album || "",
    offset_ms: Number(lyrics.offset_ms) || 0,
    export_format: lyrics.export_format || "lrc",
    lanes,
    lines: lanes[0].lines,
  };
}

export function lyricNextStart(lane, lines, index) {
  for (let next = index + 1; next < lines.length; next += 1) {
    const value = lines[next].time;
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

export function lyricLineEnd(lane, lines, index) {
  const line = lines[index];
  if (!line) return null;
  const start = Number(line.time);
  if (!Number.isFinite(start)) return null;
  const duration = Number(line.duration);
  if (Number.isFinite(duration) && duration > 0) return start + duration;
  const end = Number(line.end);
  if (Number.isFinite(end) && end > start) return end;
  const next = lyricNextStart(lane, lines, index);
  if (next !== null && next > start) return next;
  return start + LYRIC_FALLBACK_DURATION;
}

export function lyricLineDuration(lane, lines, index) {
  const line = lines[index];
  if (!line) return LYRIC_FALLBACK_DURATION;
  const start = Number(line.time);
  const end = lyricLineEnd(lane, lines, index);
  if (!Number.isFinite(start) || end === null) return LYRIC_FALLBACK_DURATION;
  return Math.max(LYRIC_MIN_DURATION, end - start);
}

export function setLyricLineEnd(lane, lines, index, endValue) {
  const line = lines[index];
  if (!line) return;
  const start = Number(line.time) || 0;
  const end = Math.max(start + LYRIC_MIN_DURATION, Number(endValue) || 0);
  line.duration = Math.round((end - start) * 1000) / 1000;
  line.end = Math.round(end * 1000) / 1000;
}

export function setLyricLineDuration(lane, lines, index, seconds) {
  const line = lines[index];
  if (!line) return;
  const duration = Math.max(LYRIC_MIN_DURATION, Number(seconds) || 0);
  line.duration = Math.round(duration * 1000) / 1000;
  line.end = Math.round(((Number(line.time) || 0) + duration) * 1000) / 1000;
}

export function fillLyricDurations(lane, overwrite = false) {
  if (!lane || !Array.isArray(lane.lines)) return 0;
  const lines = lane.lines;
  let filled = 0;
  lines.forEach((line, index) => {
    if (!overwrite && Number(line.duration) > 0) return;
    if (!Number.isFinite(Number(line.time))) return;
    setLyricLineDuration(lane, lines, index, lyricLineDuration(lane, lines, index));
    filled += 1;
  });
  return filled;
}

export function sortLaneLines(lane) {
  if (!lane || !Array.isArray(lane.lines)) return;
  lane.lines.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
}

// ---------------------------------------------------------------------------
// 逐字编辑：纯数据操作，供歌词面板的逐字编辑器与单测共用
// ---------------------------------------------------------------------------

const WORD_EDIT_LIMIT = 200;
const WORD_MIN_GAP = 0.01;

function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function cloneWords(words) {
  return normalizeLyricWords(words).map((word) => ({ ...word }));
}

export function tokenizeLyricText(text, mode = "char") {
  const value = String(text || "").replace(/\r?\n/g, " ").trim();
  if (!value) return [];
  const tokens = [];
  const pattern = mode === "word"
    ? /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|\s+|./gu
    : /./gu;
  for (const match of value.matchAll(pattern)) {
    const piece = match[0];
    if (/^\s+$/.test(piece)) {
      // 空白不单独做逐字单元，附到前一个字/词尾部，保证拼接可还原原文
      if (tokens.length) tokens[tokens.length - 1] += piece;
      continue;
    }
    tokens.push(piece);
    if (tokens.length >= WORD_EDIT_LIMIT) break;
  }
  return tokens;
}

export function buildWordsFromText(text, start, duration, mode = "char") {
  const tokens = tokenizeLyricText(text, mode);
  if (!tokens.length) return [];
  const t0 = Math.max(0, Number(start) || 0);
  const span = Math.max(LYRIC_MIN_DURATION, Number(duration) || LYRIC_FALLBACK_DURATION);
  const step = span / tokens.length;
  return tokens.map((token, index) => ({
    text: token,
    time: round3(t0 + index * step),
    duration: round3(index === tokens.length - 1 ? t0 + span - (t0 + index * step) : step),
  }));
}

export function syncLineWords(line, words) {
  const clean = normalizeLyricWords(words);
  if (clean.length) {
    line.words = clean;
    line.text = clean.map((word) => word.text).join("").trim();
  } else {
    delete line.words;
  }
  return line;
}

export function updateLyricWord(words, index, patch) {
  const next = cloneWords(words);
  const target = next[index];
  if (!target || !patch || typeof patch !== "object") return next;
  if (patch.text !== undefined) target.text = String(patch.text);
  if (patch.time !== undefined) {
    const minTime = index > 0 ? next[index - 1].time + WORD_MIN_GAP : 0;
    const maxTime = index + 1 < next.length
      ? Math.max(minTime, next[index + 1].time - WORD_MIN_GAP)
      : Number.POSITIVE_INFINITY;
    target.time = round3(Math.min(maxTime, Math.max(minTime, Number(patch.time) || 0)));
    if (index > 0) {
      next[index - 1].duration = round3(Math.max(WORD_MIN_GAP, target.time - next[index - 1].time));
    }
  }
  if (patch.duration !== undefined) {
    target.duration = round3(Math.max(WORD_MIN_GAP, Number(patch.duration) || 0));
  }
  return next;
}

export function splitLyricWord(words, index, ratio = 0.5) {
  const next = cloneWords(words);
  const target = next[index];
  if (!target) return next;
  const chars = Array.from(target.text);
  if (chars.length < 2) return next;
  const fraction = Math.min(0.9, Math.max(0.1, Number(ratio) || 0.5));
  const cut = Math.max(1, Math.min(chars.length - 1, Math.round(chars.length * fraction)));
  const firstText = chars.slice(0, cut).join("").replace(/\s+$/, "");
  const secondText = chars.slice(cut).join("").replace(/^\s+/, "");
  if (!firstText.trim() || !secondText.trim()) return next;
  const firstDur = round3(Math.max(WORD_MIN_GAP, target.duration * fraction));
  next[index] = {
    text: firstText,
    time: target.time,
    duration: firstDur,
  };
  next.splice(index + 1, 0, {
    text: secondText,
    time: round3(target.time + firstDur),
    duration: round3(Math.max(WORD_MIN_GAP, target.duration - firstDur)),
  });
  return next;
}

export function mergeLyricWords(words, index) {
  const next = cloneWords(words);
  const first = next[index];
  const second = next[index + 1];
  if (!first || !second) return next;
  next[index] = {
    text: first.text + second.text,
    time: first.time,
    duration: round3(Math.max(WORD_MIN_GAP, second.time + second.duration - first.time)),
  };
  next.splice(index + 1, 1);
  return next;
}

export function deleteLyricWord(words, index) {
  const source = cloneWords(words);
  const removed = source[index];
  if (!removed) return source;
  source.splice(index, 1);
  if (index > 0 && source[index - 1]) {
    source[index - 1].duration = round3(
      Math.max(WORD_MIN_GAP, source[index - 1].duration + removed.duration),
    );
  }
  return source;
}

export function shiftLyricWords(words, delta) {
  const amount = Number(delta);
  if (!Number.isFinite(amount) || amount === 0) return cloneWords(words);
  return cloneWords(words).map((word) => ({
    ...word,
    time: round3(Math.max(0, word.time + amount)),
  }));
}

export function stampLyricWordAt(words, index, time) {
  const next = cloneWords(words);
  const target = next[index];
  if (!target) return next;
  const minTime = index > 0 ? next[index - 1].time + WORD_MIN_GAP : 0;
  const maxTime = index + 1 < next.length
    ? Math.max(minTime, next[index + 1].time - WORD_MIN_GAP)
    : Number.POSITIVE_INFINITY;
  const stamped = round3(Math.min(maxTime, Math.max(minTime, Number(time) || 0)));
  if (index > 0) {
    next[index - 1].duration = round3(Math.max(WORD_MIN_GAP, stamped - next[index - 1].time));
  }
  target.time = stamped;
  return next;
}

// 时间线逐字直拖：改相邻两字的分界（整句总时长不变）
export function moveLyricWordBoundary(words, boundaryIndex, delta) {
  const next = cloneWords(words);
  const prev = next[boundaryIndex - 1];
  const curr = next[boundaryIndex];
  if (!prev || !curr) return next;
  const minTime = prev.time + WORD_MIN_GAP;
  const maxTime = curr.time + Math.max(WORD_MIN_GAP, curr.duration) - WORD_MIN_GAP;
  const boundary = round3(Math.min(
    maxTime,
    Math.max(minTime, prev.time + prev.duration + (Number(delta) || 0)),
  ));
  prev.duration = round3(Math.max(WORD_MIN_GAP, boundary - prev.time));
  curr.duration = round3(Math.max(WORD_MIN_GAP, curr.time + curr.duration - boundary));
  curr.time = boundary;
  return next;
}

// 时间线逐字直拖：整字平移，前后邻字的时长自动让位（整句总时长不变）
export function moveLyricWord(words, index, delta, lineStart = 0, lineDuration = Number.POSITIVE_INFINITY) {
  const next = cloneWords(words);
  const target = next[index];
  if (!target) return next;
  const prev = next[index - 1];
  const following = next[index + 1];
  const lineEnd = Number.isFinite(lineDuration) ? Number(lineStart) + lineDuration : Number.POSITIVE_INFINITY;
  const minStart = prev ? prev.time + WORD_MIN_GAP : Number(lineStart) || 0;
  const maxStart = following
    ? Math.max(minStart, following.time - WORD_MIN_GAP)
    : Math.max(minStart, lineEnd - target.duration);
  const newStart = round3(Math.min(maxStart, Math.max(minStart, target.time + (Number(delta) || 0))));
  if (prev) prev.duration = round3(Math.max(WORD_MIN_GAP, newStart - prev.time));
  target.time = newStart;
  if (following) {
    const followingEnd = following.time + following.duration;
    following.time = round3(newStart + target.duration);
    following.duration = round3(Math.max(WORD_MIN_GAP, followingEnd - following.time));
  }
  return next;
}
