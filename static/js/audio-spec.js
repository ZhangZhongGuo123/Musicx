// 音频参数的唯一来源。
// 这里的默认值与后端 AUDIO_SPEC 保持一致；页面加载后会由 /api/project 下发的
// spec 覆盖，因此以后调整 EQ 频段、包络范围只需要改后端一处。
export const AUDIO_SPEC = {
  track_eq: {
    bands: [
      { type: "lowshelf", freq: 80, gain: 0, q: 0.7, enabled: true, slope: 24 },
      { type: "peaking", freq: 500, gain: 0, q: 1.0, enabled: true, slope: 24 },
      { type: "peaking", freq: 3000, gain: 0, q: 1.0, enabled: true, slope: 24 },
      { type: "highshelf", freq: 12000, gain: 0, q: 0.7, enabled: true, slope: 24 },
    ],
    max_bands: 8,
    freq_range: [20, 20000],
    q_range: [0.1, 10],
    gain_range: [-24, 24],
  },
  fade: { curve: "tri", linear_amplitude: true },
  envelope: { gain_range: [0, 2] },
  clip_gain_range: [0, 4],
  track_volume_range: [0, 1.5],
};

export function applyAudioSpec(spec) {
  if (!spec || typeof spec !== "object") return;
  if (spec.track_eq) {
    const bands = Array.isArray(spec.track_eq.bands) ? spec.track_eq.bands : null;
    if (bands && bands.length) {
      AUDIO_SPEC.track_eq.bands = bands.map(
        (band, index) => ({ ...AUDIO_SPEC.track_eq.bands[index], ...band }),
      );
    }
    if (Number.isInteger(spec.track_eq.max_bands) && spec.track_eq.max_bands > 0) {
      AUDIO_SPEC.track_eq.max_bands = spec.track_eq.max_bands;
    }
    for (const key of ["freq_range", "q_range", "gain_range"]) {
      if (Array.isArray(spec.track_eq[key]) && spec.track_eq[key].length === 2) {
        AUDIO_SPEC.track_eq[key] = spec.track_eq[key];
      }
    }
  }
  if (spec.fade) Object.assign(AUDIO_SPEC.fade, spec.fade);
  if (spec.envelope) Object.assign(AUDIO_SPEC.envelope, spec.envelope);
  if (Array.isArray(spec.clip_gain_range)) AUDIO_SPEC.clip_gain_range = spec.clip_gain_range;
  if (Array.isArray(spec.track_volume_range)) {
    AUDIO_SPEC.track_volume_range = spec.track_volume_range;
  }
}

export function clampValue(value, min, max) {
  return Math.max(min, Math.min(max, Number(value) || 0));
}

// 轨道 EQ 频段：后端存什么就还原什么，缺省位置用默认频段补齐。
const EQ_TYPES = ["lowpass", "highpass", "lowshelf", "peaking", "highshelf", "notch", "bandpass"];
const EQ_SLOPES = [12, 24, 36, 48];

export function trackEqBands(track, { padToMax = false } = {}) {
  const raw = Array.isArray(track && track.eq) ? track.eq : [];
  const spec = AUDIO_SPEC.track_eq;
  const maxBands = Math.max(spec.bands.length, spec.max_bands || 8);
  const count = padToMax
    ? maxBands
    : Math.max(spec.bands.length, Math.min(maxBands, raw.length));
  const valueOr = (value, fallback) => {
    if (value === null || value === undefined || value === "") return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return Array.from({ length: count }, (_, index) => {
    const fallback = spec.bands[index] || {
      type: "peaking",
      freq: 1000,
      gain: 0,
      q: 1,
      enabled: false,
      slope: 24,
    };
    const band = raw[index] ? { ...fallback, ...raw[index] } : { ...fallback };
    return {
      type: EQ_TYPES.includes(band.type)
        ? band.type
        : fallback.type,
      freq: clampValue(valueOr(band.freq, fallback.freq), ...spec.freq_range),
      gain: clampValue(valueOr(band.gain, 0), ...spec.gain_range),
      q: clampValue(valueOr(band.q, fallback.q), ...spec.q_range),
      enabled: band.enabled !== false,
      slope: EQ_SLOPES.includes(Number(band.slope)) ? Number(band.slope) : 24,
    };
  });
}

export function eqBandStages(band) {
  if (!band || band.enabled === false) return [];
  if (band.type !== "lowpass" && band.type !== "highpass") {
    return [{
      type: band.type || "peaking",
      freq: band.freq,
      gain: band.gain,
      q: band.q,
    }];
  }
  const sections = Math.max(1, Math.min(4, Math.round(Number(band.slope || 24) / 12)));
  const order = sections * 2;
  return Array.from({ length: sections }, (_, index) => ({
    type: band.type,
    freq: band.freq,
    gain: 0,
    q: 1 / (2 * Math.cos(((2 * index + 1) * Math.PI) / (2 * order))),
  }));
}
