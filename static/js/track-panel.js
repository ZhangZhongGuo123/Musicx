import { LYRIC_TRACK_COLORS, TRACK_COLORS } from "./app-state.js";
import { AUDIO_SPEC } from "./audio-spec.js";
import { isTrackHidden, trackDescendantCount } from "./track-model.js";


const tr = (text, vars) => (typeof window !== "undefined" && window.MusicxI18n ? window.MusicxI18n.t(text, vars) : text);

const FALLBACK_LYRIC_LANE = {
  name: "歌词",
  kind: "original",
  lines: [],
};


export function renderTrackHeadersContent({
  state,
  escapeHtml,
  lyricKindNames = {},
}) {
  const soloMode = state.tracks.some((track) => track.solo);
  const trackIds = new Set(state.tracks.map((track) => track.id));
  const lanes = state.lyrics && Array.isArray(state.lyrics.lanes)
    ? state.lyrics.lanes
    : [];
  const displayLanes = lanes.length ? lanes : [FALLBACK_LYRIC_LANE];
  const laneCount = displayLanes.length;

  const lyricRows = displayLanes.map((lane, laneIndex) => {
    const active = laneIndex === state.activeLyricLane;
    const color = LYRIC_TRACK_COLORS[lane.kind] || LYRIC_TRACK_COLORS.custom;
    const kindLabel = lyricKindNames[lane.kind] || "歌词";
    return `
    <div class="track-header lyric-track ${active ? "active" : ""}"
         data-lyric-lane="${laneIndex}"
         style="--track-color: ${color}">
      <div class="th-head">
        <span class="th-index">${String(laneIndex + 1).padStart(2, "0")}</span>
        <span class="th-name" title="${escapeHtml(lane.name || "歌词")} · 单击重命名">${escapeHtml(lane.name || "歌词")}</span>
        <button class="th-eq" data-lyric-head-act="open" title="编辑歌词">词</button>
      </div>
      <div class="th-controls">
        <button class="th-btn" data-lyric-head-act="up" title="上移歌词轨" ${laneIndex === 0 ? "disabled" : ""}>↑</button>
        <button class="th-btn" data-lyric-head-act="down" title="下移歌词轨" ${laneIndex === laneCount - 1 ? "disabled" : ""}>↓</button>
        <span class="th-kind">${escapeHtml(kindLabel)}</span>
      </div>
      <div class="th-meta">${(lane.lines || []).length} 句 · 歌词轨（不发声）</div>
    </div>
    `;
  }).join("");

  const collapsed = state.collapsedTracks instanceof Set ? state.collapsedTracks : new Set();
  const selectedTracks = state.selectedTrackIds instanceof Set ? state.selectedTrackIds : new Set();
  const rows = state.tracks.map((track, index) => {
    if (isTrackHidden(state.tracks, collapsed, track)) return "";
    const isChild = Boolean(track.parent_id && trackIds.has(track.parent_id));
    const descendantCount = trackDescendantCount(state.tracks, track.id);
    const hasChildren = descendantCount > 0;
    const collapsedHere = hasChildren && collapsed.has(track.id);
    const classes = [
      "track-header",
      isChild ? "child" : "root-track",
      hasChildren ? "has-children" : "",
      collapsedHere ? "is-collapsed" : "",
      index === state.activeTrackIndex ? "active" : "",
      selectedTracks.has(track.id) ? "selected" : "",
      track.muted ? "muted" : "",
      track.solo ? "soloed" : "",
      soloMode && !track.solo ? "inactive" : "",
    ].filter(Boolean).join(" ");
    const lead = hasChildren
      ? `<button type="button" class="th-collapse${collapsedHere ? " collapsed" : ""}" data-act="collapse"
           title="${collapsedHere ? `展开 ${descendantCount} 条子轨` : `折叠 ${descendantCount} 条子轨`}"
           aria-expanded="${!collapsedHere}"><span class="th-caret"></span></button>`
      : (isChild ? "" : '<span class="th-collapse-spacer"></span>');
    const clipCount = track.clips.length;
    const metaParts = [clipCount === 1 ? tr("1 个片段") : tr("{n} 个片段", { n: clipCount })];
    if (hasChildren) {
      metaParts.push(collapsedHere ? tr("{n} 条子轨已折叠", { n: descendantCount }) : tr("{n} 条子轨", { n: descendantCount }));
    } else if (isChild) {
      metaParts.push(tr("子轨"));
    }
    // 轨道颜色：优先用用户设置的颜色，没有就按轨道序号取默认配色
    const trackColor = track.color || TRACK_COLORS[index % TRACK_COLORS.length];
    return `
    <div class="${classes}" data-track="${track.id}" style="--track-color: ${trackColor}">
      <div class="th-head">
        ${lead}
        <span class="th-index">${isChild ? "↳" : String(laneCount + index + 1).padStart(2, "0")}</span>
        <button type="button" class="th-color" data-act="color" title="轨道颜色（片段颜色会跟着变）"></button>
        <span class="th-name" title="${escapeHtml(track.name)} · 单击重命名">${escapeHtml(track.name)}</span>
        ${hasChildren ? `<span class="th-childcount" title="${descendantCount} 条子轨">${collapsedHere ? `+${descendantCount}` : descendantCount}</span>` : ""}
        <button class="th-eq" data-act="eq" title="轨道均衡">e</button>
      </div>
      <div class="th-controls">
        <button class="th-btn ${track.muted ? "on" : ""}" data-act="mute" title="${track.muted ? "取消静音" : "静音"}">M</button>
        <button class="th-btn ${track.solo ? "on" : ""}" data-act="solo" title="${track.solo ? "取消独奏" : "独奏"}">S</button>
        <input class="th-vol" type="range" min="0" max="${AUDIO_SPEC.track_volume_range[1]}" step="0.01" value="${track.volume}" data-act="volume" title="音量">
        <span class="th-vol-val" title="单击输入音量（0-${Math.round(AUDIO_SPEC.track_volume_range[1] * 100)}%）"><span class="vol-num">${Math.round((track.volume ?? 1) * 100)}</span><span class="vol-pct">%</span></span>
      </div>
      <div class="th-meta">${metaParts.join(" · ")}</div>
    </div>
    `;
  }).join("");

  return `
    <div class="headers-spacer"></div>
    ${lyricRows}
    ${rows}
  `;
}
