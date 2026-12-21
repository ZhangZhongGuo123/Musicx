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
  return normalized;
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
