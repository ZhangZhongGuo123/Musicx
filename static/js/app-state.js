const RULER_UNITS = ["bars", "seconds", "samples"];
const RULER_UNIT_LABELS = { bars: "小节 / 拍", seconds: "秒", samples: "采样点" };

export const TRACK_COLORS = [
  "#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24", "#34d399", "#fb7185",
];
export const TRACK_EQ_COLORS = [
  "#22d3ee", "#60a5fa", "#a78bfa", "#fbbf24",
  "#34d399", "#fb7185", "#f472b6", "#a3e635",
];
export const LYRIC_TRACK_COLORS = {
  original: "#fbbf24",
  translation: "#22d3ee",
  transliteration: "#a78bfa",
  custom: "#60a5fa",
};

export const FOLLOW_MODES = ["page", "continuous", "off"];
export const FOLLOW_MODE_LABELS = {
  page: "翻页跟随",
  continuous: "连续跟随",
  off: "不跟随",
};

export function loadRulerUnit() {
  try {
    const saved = localStorage.getItem("musicx.rulerUnit");
    return RULER_UNITS.includes(saved) ? saved : "bars";
  } catch (error) {
    return "bars";
  }
}

export function loadFollowMode() {
  try {
    const saved = localStorage.getItem("musicx.followMode");
    return FOLLOW_MODES.includes(saved) ? saved : "page";
  } catch (error) {
    return "page";
  }
}

export function createAppState() {
  return {
    project: null,
    projects: [],
    activeProjectId: null,
    assets: [],
    assetMap: new Map(),
    markers: [],
    tracks: [],
    selection: null,
    selectedIds: new Set(),
    selectedTrackIds: new Set(),
    trackSelectAnchor: null,
    activeTrackIndex: 0,
    playhead: 0,
    pxPerSec: 60,
    viewDuration: 30,
    loop: false,
    loopStart: null,
    loopEnd: null,
    marquee: null,
    bpm: 120,
    timeSig: "4/4",
    metronome: false,
    playRate: 1,
    masterVolume: 1,
    followMode: loadFollowMode(),
    snapGrid: false,
    spectralView: false,
    spectralSelection: null,
    selectedAssetId: null,
    assetFilter: "",
    collapsedTracks: new Set(),
    collapsedAssets: new Set(),
    tool: "select",
    dropPreview: null,
    draggingAssetId: null,
    hoverLyricWord: null,
    lyrics: {
      title: "",
      artist: "",
      album: "",
      offset_ms: 0,
      export_format: "lrc",
      lines: [],
      lanes: [],
    },
    selectedLyric: null,
    selectedLyrics: new Set(),
    activeLyricLane: 0,
    viewOrigin: 0,
    rulerUnit: loadRulerUnit(),
    sampleOverrides: new Map(),
  };
}

export { RULER_UNITS, RULER_UNIT_LABELS };
