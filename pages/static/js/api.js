// 与后端通信的薄封装
let activeProjectId = null;

export function setApiProjectId(id) {
  activeProjectId = id == null ? null : Number(id);
}

async function request(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (activeProjectId && !headers.has("X-Project-Id")) {
    headers.set("X-Project-Id", String(activeProjectId));
  }
  const response = await fetch(url, { ...options, headers });
  let data = null;
  const type = response.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    data = await response.json();
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || `请求失败 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export const api = {
  getProject: () => request("/api/project"),

  getProjects: () => request("/api/projects"),

  createProject: async (name) => {
    return request("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  },

  activateProject: (id) => request(`/api/projects/${id}/activate`, { method: "POST" }),

  renameProject: (id, name) => request(`/api/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  }),

  updateProject: (id, patch) => request(`/api/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }),

  deleteProject: (id) => request(`/api/projects/${id}`, { method: "DELETE" }),

  cleanupTracks: (id) => request(`/api/projects/${id}/cleanup-tracks`, { method: "POST" }),

  deleteAsset: (id) => request(`/api/assets/${id}`, { method: "DELETE" }),

  getRender: () => request("/api/project/render"),

  uploadAsset: (file, onProgress = null) => uploadAsset(file, onProgress),

  createClip: (trackId, assetId, start, extra = {}) => request("/api/clips", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ track_id: trackId, asset_id: assetId, start, ...extra }),
  }),

  createMarker: (time, name) => request("/api/markers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ time, name }),
  }),

  updateMarker: (id, patch) => request(`/api/markers/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }),

  deleteMarker: (id) => request(`/api/markers/${id}`, { method: "DELETE" }),

  patchClip: (id, patch) => request(`/api/clips/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }),

  deleteClip: (id) => request(`/api/clips/${id}`, { method: "DELETE" }),

  splitClip: (id, at) => request(`/api/clips/${id}/split`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ at }),
  }),

  glueClip: (id) => request(`/api/clips/${id}/glue`, { method: "POST" }),

  undo: () => request("/api/undo", { method: "POST" }),

  redo: () => request("/api/redo", { method: "POST" }),

  patchTrack: (id, patch) => request(`/api/tracks/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }),

  createTrack: (name) => request("/api/tracks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  }),

  deleteTrack: (id) => request(`/api/tracks/${id}`, { method: "DELETE" }),

  duplicateTrack: (id) => request(`/api/tracks/${id}/duplicate`, { method: "POST" }),

  moveTrack: (id, direction) => request(`/api/tracks/${id}/move`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction }),
  }),

  detectBpm: (assetId, start, end) => {
    const query = new URLSearchParams();
    if (Number.isFinite(start)) query.set("start", String(start));
    if (Number.isFinite(end)) query.set("end", String(end));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/assets/${assetId}/bpm${suffix}`);
  },

  saveLyrics: (data) => request("/api/lyrics", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  }),

  importLyrics: (file) => {
    const form = new FormData();
    form.append("file", file);
    return request("/api/lyrics/import", { method: "POST", body: form });
  },

  exportLyrics: (format) => request("/api/lyrics/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format }),
  }),

  getOperations: () => request("/api/operations"),

  previewProcess: (id, steps) => request(`/api/clips/${id}/process/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ steps }),
  }),

  // 效果机架：渲染结果会替换片段引用，前端调它做自动应用
  applyRack: (id, steps, revision, sessionId) => {
    const body = { steps };
    if (revision != null) body.revision = revision;
    if (sessionId) body.session_id = sessionId;
    return request(`/api/clips/${id}/rack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  },

  processClip: (id, steps) => request(`/api/clips/${id}/process`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ steps }),
  }),

  processBatch: (clipIds, steps) => request("/api/clips/process-batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clip_ids: clipIds, steps }),
  }),

  spectralRepair: (id, region) => request(`/api/clips/${id}/spectral-repair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(region),
  }),

  diagnoseClip: (id) => request(`/api/clips/${id}/diagnose`),

  analyzeClipFrequency: (id) => request(`/api/clips/${id}/frequency`),

  getSamples: (assetId, start, end) => request(
    `/api/assets/${assetId}/samples?start=${start}&end=${end}`,
  ),

  editSample: (clipId, srcTime, value) => request(`/api/clips/${clipId}/sample-edit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ src_time: srcTime, value }),
  }),

  matchLoudness: (clipIds, targetLufs) => request("/api/clips/loudness-match", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clip_ids: clipIds, target_lufs: targetLufs }),
  }),

  stretchClips: (clipIds, factor) => request("/api/clips/stretch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clip_ids: clipIds, factor }),
  }),

  getFavorites: () => request("/api/favorites"),

  createFavorite: (name, steps) => request("/api/favorites", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, steps }),
  }),

  deleteFavorite: (id) => request(`/api/favorites/${id}`, { method: "DELETE" }),

  getEngines: (force = false) => request(`/api/engines${force ? "?force=1" : ""}`),

  aiDenoise: (clipId) => request(`/api/clips/${clipId}/ai-denoise`, { method: "POST" }),

  masterClip: (clipId, formData) => request(`/api/clips/${clipId}/master`, {
    method: "POST",
    body: formData,
  }),

  transcribeClip: (clipId, options = {}) => request(`/api/clips/${clipId}/transcribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  }),

  analyzeMusic: (clipId) => request(`/api/clips/${clipId}/music-analysis`, { method: "POST" }),

  importFromUrl: (url) => request("/api/assets/from-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  }),

  getBilibiliAuth: () => request("/api/bilibili/auth"),

  getBilibiliQr: () => request("/api/bilibili/login/qr"),

  pollBilibiliLogin: (key) => request(`/api/bilibili/login/poll?key=${encodeURIComponent(key)}`),

  logoutBilibili: () => request("/api/bilibili/logout", { method: "POST" }),

  getModels: () => request("/api/models"),

  getTools: (force = false) => request(`/api/tools${force ? "?force=1" : ""}`),

  installTool: (id) => request("/api/tools/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  }),

  getModelCatalog: (engine, force = false) => request(
    `/api/models/catalog?engine=${encodeURIComponent(engine)}${force ? "&force=1" : ""}`,
  ),

  downloadModel: (engine, model) => request("/api/models/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ engine, model }),
  }),

  scanModels: () => request("/api/models/scan", { method: "POST" }),

  getStorage: (minAgeHours = 6) => request(`/api/storage?min_age_hours=${minAgeHours}`),

  cleanupStorage: (categories, minAgeHours = 6) => request("/api/storage/cleanup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ categories, min_age_hours: minAgeHours }),
  }),

  addModelRoot: (path, engine = "any") => request("/api/models/roots", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, engine }),
  }),

  removeModelRoot: (path) => request("/api/models/roots", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  }),

  separate: (clipId, options) => request("/api/separate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clip_id: clipId, ...options }),
  }),

  splitVocals: (clipId, model, engine = "uvr") => request(`/api/clips/${clipId}/vocal-split`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, engine }),
  }),

  getTask: (id) => request(`/api/tasks/${id}`),

  cancelTask: (id) => request(`/api/tasks/${id}/cancel`, { method: "POST" }),

  updateRemix: (id, gains) => request(`/api/remixes/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gains }),
  }),

  exportProject: (options = {}) => request("/api/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  }),
};

// ---------------------------------------------------------------------------
// 上传上限与分片：大视频单个 FormData 请求会撞上 Flask 的 MAX_CONTENT_LENGTH
// （413 "The data value transmitted exceeds the capacity limit."），
// 超过 chunk_size 时改为逐片发送，片大小远低于单次请求上限。
// ---------------------------------------------------------------------------

let uploadConfigCache = null;

export function getUploadConfig() {
  if (!uploadConfigCache) {
    uploadConfigCache = request("/api/upload/config").catch((error) => {
      uploadConfigCache = null;
      throw error;
    });
  }
  return uploadConfigCache;
}

function randomUploadId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/g, "");
  }
  let id = "";
  for (let index = 0; index < 32; index += 1) {
    id += Math.floor(Math.random() * 16).toString(16);
  }
  return id;
}

function formatMb(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

async function uploadAsset(file, onProgress) {
  const config = await getUploadConfig();
  if (Number.isFinite(file.size) && file.size > config.max_total_bytes) {
    const error = new Error(
      `文件大小 ${formatMb(file.size)} MB 超过上限 ${formatMb(config.max_total_bytes)} MB`,
    );
    error.status = 413;
    throw error;
  }
  if (file.size <= config.chunk_size) {
    const form = new FormData();
    form.append("file", file);
    return request("/api/assets", { method: "POST", body: form });
  }

  const uploadId = randomUploadId();
  const total = Math.ceil(file.size / config.chunk_size);
  try {
    for (let index = 0; index < total; index += 1) {
      const form = new FormData();
      const start = index * config.chunk_size;
      const end = Math.min(file.size, start + config.chunk_size);
      form.append("upload_id", uploadId);
      form.append("chunk_index", String(index));
      form.append("total_chunks", String(total));
      form.append("file", file.slice(start, end));
      await request("/api/uploads/chunk", { method: "POST", body: form });
      if (onProgress) onProgress(index + 1, total);
    }
    return await request("/api/uploads/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upload_id: uploadId,
        filename: file.name,
        total_chunks: total,
      }),
    });
  } catch (error) {
    request(`/api/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE" })
      .catch(() => {});
    throw error;
  }
}
