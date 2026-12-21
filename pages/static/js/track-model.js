export function trackById(tracks, trackId) {
  return tracks.find((track) => track.id === trackId) || null;
}

export function trackParentId(tracks, track) {
  if (!track || !track.parent_id) return "";
  return tracks.some((item) => item.id === track.parent_id) ? track.parent_id : "";
}

export function trackChildren(tracks, parentId) {
  if (!parentId) return [];
  return tracks.filter((track) => track.parent_id === parentId);
}

export function subtreeTrackIds(tracks, rootId) {
  const ids = new Set([rootId]);
  let changed = true;
  let guard = 0;
  while (changed && guard < 64) {
    changed = false;
    guard += 1;
    tracks.forEach((item) => {
      if (!ids.has(item.id) && item.parent_id && ids.has(item.parent_id)) {
        ids.add(item.id);
        changed = true;
      }
    });
  }
  return ids;
}

export function trackDescendantCount(tracks, trackId) {
  return Math.max(0, subtreeTrackIds(tracks, trackId).size - 1);
}

export function isTrackHidden(tracks, collapsedTracks, track) {
  if (!track) return false;
  const collapsed = collapsedTracks instanceof Set ? collapsedTracks : null;
  if (!collapsed || !collapsed.size) return false;
  let cursor = track;
  let guard = 0;
  while (cursor && guard < 64) {
    const parentId = trackParentId(tracks, cursor);
    if (!parentId) return false;
    if (collapsed.has(parentId)) return true;
    cursor = trackById(tracks, parentId);
    guard += 1;
  }
  return false;
}

function defaultStorage() {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch (error) {
    return null;
  }
}

export function loadCollapsedTrackIds(projectId, tracks, storage = defaultStorage()) {
  let saved = [];
  try {
    saved = JSON.parse(storage?.getItem(`musicx.collapsedTracks.${projectId}`) || "[]");
  } catch (error) {
    saved = [];
  }
  const ids = new Set(tracks.map((track) => track.id));
  return new Set(
    Array.isArray(saved)
      ? saved.filter((id) => ids.has(id) && trackDescendantCount(tracks, id) > 0)
      : [],
  );
}

export function pruneCollapsedTrackIds(tracks, collapsedTracks) {
  const validParents = new Set(
    tracks
      .filter((track) => trackDescendantCount(tracks, track.id) > 0)
      .map((track) => track.id),
  );
  return new Set(
    [...(collapsedTracks || [])].filter((id) => validParents.has(id)),
  );
}

export function persistCollapsedTrackIds(projectId, collapsedTracks, storage = defaultStorage()) {
  if (projectId == null) return;
  try {
    storage?.setItem(
      `musicx.collapsedTracks.${projectId}`,
      JSON.stringify([...(collapsedTracks || [])]),
    );
  } catch (error) {
    // 忽略隐私模式下的存储失败
  }
}

export function toggleTrackCollapse(tracks, collapsedTracks, trackId) {
  const track = trackById(tracks, trackId);
  const descendantCount = track ? trackDescendantCount(tracks, trackId) : 0;
  if (!track || descendantCount === 0) return null;
  const next = new Set(collapsedTracks || []);
  if (next.has(trackId)) next.delete(trackId);
  else next.add(trackId);
  const hidden = subtreeTrackIds(tracks, trackId);
  hidden.delete(trackId);
  return {
    track,
    collapsedTracks: next,
    collapsed: next.has(trackId),
    descendantCount,
    hiddenTrackIds: hidden,
  };
}
