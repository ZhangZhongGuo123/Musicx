// Musicx 工作区 · 轨道配色与主题色联动
import { api } from "../api.js";
import { TRACK_COLORS } from "../app-state.js";
import { accentColor, loadTrackTheme, saveTrackTheme, themeTrackPalette } from "../theme.js";
import { $, setStatus } from "./core.js";
import { state } from "./runtime.js";
import { draw } from "./timeline-view.js";
import { renderTrackHeaders } from "./tracks.js";
import { renderMixer } from "./transport.js";

// 轨道配色：改颜色后这条轨道上的片段跟着变色（Cubase 的轨道色逻辑）
export const TRACK_COLOR_NAMES = [
  { name: "青色", color: "#22d3ee" },
  { name: "蓝色", color: "#60a5fa" },
  { name: "紫色", color: "#a78bfa" },
  { name: "黄色", color: "#fbbf24" },
  { name: "绿色", color: "#34d399" },
  { name: "粉色", color: "#fb7185" },
];

export function trackColorMenuItems(track) {
  return [
    ...TRACK_COLOR_NAMES.map((entry) => ({
      label: entry.name,
      dot: entry.color,
      action: () => setTrackColor(track, entry.color),
    })),
    { separator: true },
    { label: "恢复默认颜色", action: () => setTrackColor(track, "") },
  ];
}

export async function setTrackColor(track, color) {
  track.color = color;
  renderTrackHeaders();
  draw();
  // 混音面板上的色点用同一份轨道颜色，打开时顺手刷新
  const mixerBox = $("mixer");
  if (mixerBox && !mixerBox.classList.contains("hidden")) renderMixer();
  try {
    await api.patchTrack(track.id, { color });
    setStatus(color ? "轨道颜色已更新" : "已恢复默认轨道颜色");
  } catch (error) {
    setStatus(`轨道颜色保存失败：${error.message}`, "error");
  }
}
// ---------------------------------------------------------------------------
// 轨道配色跟随主题：只更新“默认色 / 上次自动上色”的轨道，自定义颜色保持不变。
// 调色板由当前主题色派生（themeTrackPalette），记在 musicx.trackTheme 里，
// 下次换主题时据此识别哪些轨道仍是自动色。
// ---------------------------------------------------------------------------

export const CLASSIC_TRACK_PALETTE = TRACK_COLORS.map((color) => String(color).toLowerCase());

export function refreshTrackColorViews() {
  renderTrackHeaders();
  draw();
  const mixerBox = $("mixer");
  if (mixerBox && !mixerBox.classList.contains("hidden")) renderMixer();
}

export let trackThemeSyncBusy = false;

export let trackThemeSyncPending = false;

export let trackThemePendingAnnounce = false;

export async function syncTrackTheme({ announce = false } = {}) {
  // 防止主题快速切换/工程加载时并发叠加 PATCH，也避免失败回滚触发递归。
  // 正在同步时若又来了新的主题切换，结束后补跑一次，避免停在旧主题的色板。
  if (trackThemeSyncBusy) {
    trackThemeSyncPending = true;
    trackThemePendingAnnounce = trackThemePendingAnnounce || announce;
    return [];
  }
  const prefs = loadTrackTheme();
  if (!prefs.enabled) return [];
  trackThemeSyncBusy = true;
  const changes = [];
  try {
    const palette = themeTrackPalette(accentColor());
    const managed = new Set([
      ...CLASSIC_TRACK_PALETTE,
      ...prefs.palette.map((color) => String(color).toLowerCase()),
    ]);
    // 先取服务端当前轨道颜色：页面外/其他标签页 PATCH 过的自定义色不能被本地旧 state 覆盖。
    // 读不到服务端状态时宁可本次不更新，也不拿可能过期的本地 state 去覆盖自定义色。
    let serverTracks = null;
    try {
      const snapshot = await api.getProject();
      if (snapshot && Array.isArray(snapshot.tracks)) {
        // 轨道 id 是服务端生成的字符串/UUID，不能转 Number（否则 Map 查不到）
        serverTracks = new Map(snapshot.tracks.map((track) => [String(track.id), track]));
      }
    } catch (error) {
      serverTracks = null;
    }
    if (!serverTracks) {
      setStatus("轨道配色跟随主题失败：无法读取当前轨道，请稍后重试", "error");
      return [];
    }
    // 读取期间用户可能已取消跟随：此时不应用任何颜色，也不写回 enabled:true
    if (!loadTrackTheme().enabled) return [];
    let localUpdated = false;
    state.tracks.forEach((track, index) => {
      const serverTrack = serverTracks.get(String(track.id)) || null;
      const serverColor = serverTrack ? String(serverTrack.color || "").toLowerCase() : null;
      if (serverTrack && serverColor !== String(track.color || "").toLowerCase()) {
        // 以服务端颜色为准修正本地显示；下面也据此判断是否属于“自动色”
        track.color = serverTrack.color || "";
        localUpdated = true;
      }
      const current = serverTrack ? serverColor : String(track.color || "").toLowerCase();
      if (!current || managed.has(current)) {
        const next = palette[index % palette.length];
        if (current !== next) changes.push({ track, color: next, previous: current });
      }
    });
    if (!changes.length) {
      if (localUpdated) refreshTrackColorViews();
      if (loadTrackTheme().enabled) saveTrackTheme({ enabled: true, palette });
      return [];
    }
    // 先乐观更新本地状态，再逐个 PATCH；失败时恢复本地颜色，不重新触发工程加载
    changes.forEach(({ track, color }) => {
      track.color = color;
    });
    refreshTrackColorViews();
    await Promise.all(changes.map(({ track, color }) => api.patchTrack(track.id, { color })));
    // PATCH 期间用户取消了“跟随”：不要把 storage 写回 enabled:true，回滚本地颜色并保留取消状态
    if (!loadTrackTheme().enabled) {
      changes.forEach(({ track, previous }) => {
        track.color = previous;
      });
      refreshTrackColorViews();
      return [];
    }
    // 全部 PATCH 成功且仍处于开启状态后才记录新色板；失败时保留旧色板以便下次重试
    saveTrackTheme({ enabled: true, palette });
    if (announce) setStatus(`已按当前主题色更新 ${changes.length} 条轨道`);
    return changes;
  } catch (error) {
    changes.forEach(({ track, previous }) => {
      track.color = previous;
    });
    refreshTrackColorViews();
    setStatus(`轨道配色跟随主题失败：${error.message}`, "error");
    return [];
  } finally {
    trackThemeSyncBusy = false;
    if (trackThemeSyncPending) {
      const pendingAnnounce = trackThemePendingAnnounce;
      trackThemeSyncPending = false;
      trackThemePendingAnnounce = false;
      setTimeout(() => {
        syncTrackTheme({ announce: pendingAnnounce }).catch(() => {});
      }, 0);
    }
  }
}

export async function setTrackThemeEnabled(enabled) {
  const prefs = loadTrackTheme();
  const next = Boolean(enabled);
  const wasEnabled = prefs.enabled;
  saveTrackTheme({ enabled: next, palette: prefs.palette });
  if (next) {
    // 已开启且已有色板时不重复同步（主题切换/导入由 onThemeChange 处理）；首次开启或缺色板则补同步
    if (!wasEnabled || !prefs.palette.length) {
      await syncTrackTheme({ announce: !wasEnabled });
    }
  } else {
    // 取消时丢弃排队中的补跑；飞行中的 sync 会在写回前重读 enabled 并放弃
    trackThemeSyncPending = false;
    trackThemePendingAnnounce = false;
    // 本来就没开启时（恢复默认/导入 false）只写回状态，不提示“已停止跟随”
    if (wasEnabled) setStatus("已停止轨道配色跟随主题（当前颜色保留）");
  }
}
