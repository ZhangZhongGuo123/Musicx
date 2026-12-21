export const MIN_CLIP = 0.05;
export const MAX_ZOOM = 2000000;

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function formatDuration(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return "";
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(0)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

export function formatTimecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const millis = Math.floor((safe - Math.floor(safe)) * 1000);
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

export function projectEndFor(tracks) {
  let end = 0;
  for (const track of tracks || []) {
    for (const clip of track.clips || []) {
      end = Math.max(end, clip.start + clip.src_out - clip.src_in);
    }
  }
  return end;
}

export function snapStepFor(pxPerSec) {
  const steps = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];
  return steps.find((step) => step * pxPerSec >= 7) || 5;
}

export function snapTimeFor(value, options) {
  const {
    free = false,
    snapGrid = false,
    bpm = 120,
    timeSig = "4/4",
    pxPerSec = 60,
    playhead = 0,
  } = options || {};
  if (free) {
    return Math.max(0, Math.round(value * 1000) / 1000);
  }
  let result = value;
  if (snapGrid) {
    const beat = 60 / (bpm || 120);
    const beatsPerBar = parseInt(String(timeSig || "4/4"), 10) || 4;
    const grid = beat * pxPerSec >= 18 ? beat : beat * beatsPerBar;
    result = Math.round(value / grid) * grid;
  } else {
    const step = snapStepFor(pxPerSec);
    result = Math.round(value / step) * step;
  }
  if (Math.abs((value - playhead) * pxPerSec) < 6) {
    result = playhead;
  }
  return Math.max(0, Math.round(result * 1000) / 1000);
}

export function sampleRateFor(project) {
  return Number(project && project.sample_rate) || 48000;
}

export function beatsPerBarFor(timeSig) {
  return Math.max(1, parseInt(String(timeSig || "4/4"), 10) || 4);
}

export function secondsPerBeatFor(bpm) {
  const safe = Math.max(20, Math.min(300, Number(bpm) || 120));
  return 60 / safe;
}

export function positionPartsFor(seconds, timing) {
  const safe = Math.max(0, Number(seconds) || 0);
  const perBar = beatsPerBarFor(timing.timeSig);
  const totalBeats = safe / secondsPerBeatFor(timing.bpm);
  const barIndex = Math.floor(totalBeats / perBar);
  const beat = totalBeats - barIndex * perBar;
  return {
    bar: barIndex + 1,
    beat: beat + 1,
    beatFraction: beat,
    samples: Math.round(safe * sampleRateFor(timing.project)),
    seconds: safe,
  };
}

export function formatBarsFor(seconds, timing, digits = 2) {
  const parts = positionPartsFor(seconds, timing);
  let beatText = parts.beat.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  if (!beatText) beatText = "1";
  return `${parts.bar}.${beatText}`;
}

export function parseBarsFor(text, timing) {
  const cleaned = String(text || "")
    .trim()
    .replace(/[\uFF0C,]/g, " ")
    .replace(/[\uFF0E\u3002]/g, ".")
    .replace(/\s+/g, " ");
  if (!cleaned) return null;
  let bar;
  let beat = 1;
  let match = cleaned.match(/^(\d+)\s+(\d+(?:\.\d+)?)$/);
  if (match) {
    bar = Number(match[1]);
    beat = Number(match[2]);
  } else {
    match = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
    if (!match) return null;
    bar = Number(match[1]);
    if (match[3] !== undefined) {
      // 与时间码显示 / 分段输入一致：第三段是 0 起始的十六分音符（0–3）
      const sixteenth = Number(match[3]);
      if (!Number.isFinite(sixteenth) || sixteenth < 0 || sixteenth > 3) return null;
      beat = Number(match[2]) + sixteenth / 4;
    } else if (match[2] !== undefined) {
      beat = Number(match[2]);
    }
  }
  if (!Number.isFinite(bar) || bar < 1) return null;
  if (!Number.isFinite(beat) || beat < 1) return null;
  return ((bar - 1) * beatsPerBarFor(timing.timeSig) + (beat - 1)) * secondsPerBeatFor(timing.bpm);
}

export function parseSeconds(text) {
  const cleaned = String(text || "").trim();
  const match = cleaned.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (match) return Number(match[1]) * 60 + Number(match[2]);
  const value = Number(cleaned);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseGotoFor(unit, text, timing) {
  if (unit === "samples") {
    const value = Number(String(text || "").replace(/[,\uFF0C\s]/g, ""));
    return Number.isFinite(value) && value >= 0 ? value / sampleRateFor(timing.project) : null;
  }
  if (unit === "seconds") return parseSeconds(text);
  return parseBarsFor(text, timing);
}

export function formatGotoValueFor(unit, seconds, timing) {
  if (unit === "samples") return String(positionPartsFor(seconds, timing).samples);
  if (unit === "seconds") return formatTimecode(seconds);
  return formatBarsFor(seconds, timing, 3);
}

export function replacePositionSegmentFor(seconds, key, value, timing) {
  const current = Math.max(0, Number(seconds) || 0);
  const parts = positionPartsFor(current, timing);
  const perBar = beatsPerBarFor(timing.timeSig);
  const spb = secondsPerBeatFor(timing.bpm);
  let time = current;
  if (key === "samples") {
    time = Math.max(0, Math.round(value)) / sampleRateFor(timing.project);
  } else if (key === "bar") {
    const bar = Math.max(1, Math.floor(value));
    time = ((bar - 1) * perBar + parts.beatFraction) * spb;
  } else if (key === "beat") {
    const beat = Math.max(1, Math.min(perBar, value));
    const fraction = parts.beatFraction - Math.floor(parts.beatFraction);
    time = ((parts.bar - 1) * perBar + (beat - 1) + fraction) * spb;
  } else if (key === "sixteenth") {
    const sixteenth = Math.max(0, Math.min(3, Math.floor(value)));
    const base = Math.floor(parts.beatFraction);
    time = ((parts.bar - 1) * perBar + base + sixteenth / 4) * spb;
  } else {
    const totalMs = Math.round(current * 1000);
    let minutes = Math.floor(totalMs / 60000);
    let secs = Math.floor((totalMs % 60000) / 1000);
    let millis = totalMs % 1000;
    if (key === "min") minutes = Math.max(0, Math.floor(value));
    else if (key === "sec") secs = Math.max(0, Math.min(59, Math.floor(value)));
    else if (key === "ms") millis = Math.max(0, Math.min(999, Math.floor(value)));
    else return current;
    time = minutes * 60 + secs + millis / 1000;
  }
  return Math.max(0, time);
}

export function createTimelineMath({
  state,
  timeline,
  viewport,
  maxZoom = MAX_ZOOM,
}) {
  const timing = () => ({
    bpm: state.bpm,
    timeSig: state.timeSig,
    project: state.project,
  });
  const projectEnd = () => projectEndFor(state.tracks);
  const sampleRate = () => sampleRateFor(state.project);
  const beatsPerBar = () => beatsPerBarFor(state.timeSig);
  const secondsPerBeat = () => secondsPerBeatFor(state.bpm);
  const positionParts = (seconds) => positionPartsFor(seconds, timing());
  const formatBars = (seconds, digits = 2) => formatBarsFor(seconds, timing(), digits);
  const parseBars = (text) => parseBarsFor(text, timing());

  return {
    clamp,
    maxZoom: () => maxZoom,
    viewCenterTime: () => timeline.xToTime(viewport.clientWidth / 2),
    projectSpan: () => Math.max(
      30,
      state.viewDuration || 30,
      viewport.clientWidth / Math.max(1, state.pxPerSec),
    ),
    ensureTimeVisible(time, margin = 24) {
      const width = viewport.clientWidth;
      const x = timeline.timeToX(time);
      if (x >= margin && x <= width - margin) return false;
      const span = width / Math.max(1, state.pxPerSec);
      return timeline.setOrigin(time - span * 0.2);
    },
    formatDuration,
    formatBytes,
    formatTimecode,
    projectEnd,
    snapStep: () => snapStepFor(state.pxPerSec),
    snapTime: (value, free = false) => snapTimeFor(value, {
      free,
      snapGrid: state.snapGrid,
      bpm: state.bpm,
      timeSig: state.timeSig,
      pxPerSec: state.pxPerSec,
      playhead: state.playhead,
    }),
    updateViewDuration: () => {
      state.viewDuration = Math.max(30, projectEnd() + 5);
    },
    sampleRate,
    beatsPerBar,
    secondsPerBeat,
    positionParts,
    formatBars,
    parseBars,
    parseSeconds,
    parseGoto: (unit, text) => parseGotoFor(unit, text, timing()),
    formatGotoValue: (unit, seconds) => formatGotoValueFor(unit, seconds, timing()),
    replacePositionSegment: (seconds, key, value) => replacePositionSegmentFor(
      seconds,
      key,
      value,
      timing(),
    ),
  };
}
