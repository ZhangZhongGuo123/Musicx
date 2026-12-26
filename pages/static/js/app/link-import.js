// Musicx 工作区 · 从链接导入与 B 站扫码登录
import { api } from "../api.js";
import { pollUtilityTask } from "./analysis.js";
import { $, setStatus } from "./core.js";
import { state } from "./runtime.js";
import { refreshAfterEdit } from "./transport.js";

// ---------------------------------------------------------------------------
// 从链接导入（含 B 站视频与扫码登录）
// ---------------------------------------------------------------------------

export let linkImportState = null;

export let biliQrTimer = null;

export let biliQrKey = "";

export const BILI_LINK_RE = /bilibili\.com|b23\.tv|bili2233\.cn|acg\.tv|\bBV[0-9A-Za-z]{10}\b|\bav\d+\b|\bep\d+\b|\bss\d+\b/i;

export const LINK_HINT_DEFAULT = "支持 B 站视频（BV / av / 番剧 / 分P / b23.tv 短链，整段分享文案也行）以及 yt-dlp 支持的其他链接；自动抽取音频。";

export function updateLinkHint() {
  const value = $("linkInput").value;
  const hint = $("linkHint");
  if (!value.trim()) {
    hint.textContent = LINK_HINT_DEFAULT;
    hint.className = "link-hint";
    return;
  }
  if (BILI_LINK_RE.test(value)) {
    hint.textContent = "已识别为 B 站链接：自动抽取音频；受限 / 大会员内容需先扫码登录。";
    hint.className = "link-hint is-bili";
  } else {
    hint.textContent = "将按音频链接下载（仅下载你有权使用的内容）。";
    hint.className = "link-hint";
  }
}

export function paintLinkAuth(info) {
  const text = $("linkAuthText");
  const dot = $("linkAuthDot");
  const loginBtn = $("btnBiliLogin");
  const logoutBtn = $("btnBiliLogout");
  if (!info) {
    text.textContent = "B 站：登录状态未知";
    dot.className = "link-auth-dot";
    loginBtn.textContent = "扫码登录";
    loginBtn.classList.remove("hidden");
    logoutBtn.classList.add("hidden");
    return;
  }
  if (info.logged_in) {
    const name = info.uname || "已登录";
    const vip = info.vip ? " · 大会员" : "";
    const offline = info.verified === false ? "（离线）" : "";
    text.textContent = `B 站：已登录 · ${name}${vip}${offline}`;
    dot.className = "link-auth-dot ok";
    loginBtn.classList.add("hidden");
    logoutBtn.classList.remove("hidden");
  } else if (info.expired) {
    text.textContent = "B 站：登录已过期，请重新扫码";
    dot.className = "link-auth-dot warn";
    loginBtn.textContent = "重新登录";
    loginBtn.classList.remove("hidden");
    logoutBtn.classList.add("hidden");
  } else {
    text.textContent = "B 站：未登录";
    dot.className = "link-auth-dot";
    loginBtn.textContent = "扫码登录";
    loginBtn.classList.remove("hidden");
    logoutBtn.classList.add("hidden");
  }
}

export async function refreshLinkAuth() {
  $("linkAuthText").textContent = "B 站：读取登录状态…";
  $("linkAuthDot").className = "link-auth-dot";
  $("btnBiliLogin").classList.add("hidden");
  $("btnBiliLogout").classList.add("hidden");
  try {
    paintLinkAuth(await api.getBilibiliAuth());
  } catch (error) {
    paintLinkAuth(null);
  }
}

export function openLinkImportDialog() {
  return new Promise((resolve) => {
    linkImportState = { resolve };
    $("linkInput").value = "";
    updateLinkHint();
    $("linkImportDialog").classList.remove("hidden");
    refreshLinkAuth();
    requestAnimationFrame(() => $("linkInput").focus());
  });
}

export function closeLinkImportDialog(value) {
  if (!linkImportState) return;
  const { resolve } = linkImportState;
  linkImportState = null;
  $("linkImportDialog").classList.add("hidden");
  resolve(value);
}

export function closeBiliQrDialog() {
  clearInterval(biliQrTimer);
  biliQrTimer = null;
  biliQrKey = "";
  $("biliLoginDialog").classList.add("hidden");
}

export async function startBiliQr() {
  clearInterval(biliQrTimer);
  biliQrTimer = null;
  biliQrKey = "";
  $("biliQrBox").innerHTML = '<div class="bili-qr-placeholder">正在获取二维码…</div>';
  $("biliQrStatus").textContent = "正在获取二维码…";
  $("biliQrStatus").className = "bili-qr-status";
  $("biliLoginDialog").classList.remove("hidden");
  try {
    const res = await api.getBilibiliQr();
    if (!res.ok) {
      $("biliQrBox").innerHTML = "";
      $("biliQrStatus").textContent = res.error || "二维码获取失败";
      $("biliQrStatus").className = "bili-qr-status error";
      return;
    }
    biliQrKey = res.key;
    $("biliQrBox").innerHTML = res.svg;
    $("biliQrStatus").textContent = "请使用 B 站手机客户端扫码";
  } catch (error) {
    $("biliQrBox").innerHTML = "";
    $("biliQrStatus").textContent = `二维码获取失败：${error.message}`;
    $("biliQrStatus").className = "bili-qr-status error";
    return;
  }
  biliQrTimer = setInterval(pollBiliQr, 2000);
}

export async function pollBiliQr() {
  const key = biliQrKey;
  if (!key) return;
  try {
    const res = await api.pollBilibiliLogin(key);
    if (key !== biliQrKey) return;
    $("biliQrStatus").textContent = res.message || "等待中";
    $("biliQrStatus").className = "bili-qr-status";
    if (res.code === 0) {
      clearInterval(biliQrTimer);
      biliQrTimer = null;
      biliQrKey = "";
      $("biliQrStatus").textContent = res.uname ? `登录成功：${res.uname}` : "登录成功";
      paintLinkAuth({ logged_in: true, uname: res.uname, vip: res.vip, verified: true });
      refreshLinkAuth();
      setTimeout(closeBiliQrDialog, 700);
    } else if (res.code === 86038) {
      clearInterval(biliQrTimer);
      biliQrTimer = null;
      $("biliQrStatus").textContent = "二维码已过期，请点「刷新二维码」";
      $("biliQrStatus").className = "bili-qr-status error";
    }
  } catch (error) {
    // 轮询瞬时失败不打断，下一轮再试
  }
}

export async function importFromLink(raw) {
  try {
    setStatus("正在解析链接…");
    const { task_id: taskId } = await api.importFromUrl(raw);
    await pollUtilityTask(taskId, "链接导入", async (result) => {
      const asset = result && result.asset;
      if (asset) {
        const track = state.tracks[state.activeTrackIndex] || state.tracks[0];
        if (track) await api.createClip(track.id, asset.id, state.playhead);
      }
      await refreshAfterEdit();
      setStatus(asset ? `已导入：${asset.name}` : "链接导入完成", "ok");
    });
  } catch (error) {
    setStatus(`链接导入失败：${error.message}`, "error");
  }
}

export function initLinkImportBindings() {
  $("btnAssetUrl").addEventListener("click", async () => {
    const raw = await openLinkImportDialog();
    if (!raw) return;
    await importFromLink(raw);
  });
  $("linkInput").addEventListener("input", updateLinkHint);
  $("linkInput").addEventListener("keydown", (event) => {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      $("btnLinkOk").click();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeLinkImportDialog(null);
    }
  });
  $("btnLinkOk").addEventListener("click", () => {
    const raw = $("linkInput").value.trim();
    if (!raw) {
      $("linkHint").textContent = "请先粘贴链接或 B 站分享文案";
      $("linkHint").className = "link-hint error";
      $("linkInput").focus();
      return;
    }
    closeLinkImportDialog(raw);
  });
  $("btnLinkCancel").addEventListener("click", () => closeLinkImportDialog(null));
  $("btnLinkClose").addEventListener("click", () => closeLinkImportDialog(null));
  $("linkImportDialog").addEventListener("click", (event) => {
    if (event.target.id === "linkImportDialog") closeLinkImportDialog(null);
  });
  $("btnBiliLogin").addEventListener("click", () => startBiliQr());
  $("btnBiliLogout").addEventListener("click", async () => {
    try {
      await api.logoutBilibili();
      setStatus("已退出 B 站登录", "ok");
      await refreshLinkAuth();
    } catch (error) {
      setStatus(`退出 B 站登录失败：${error.message}`, "error");
    }
  });
  $("btnBiliQrRefresh").addEventListener("click", () => startBiliQr());
  $("btnBiliQrClose").addEventListener("click", closeBiliQrDialog);
  $("btnBiliLoginClose").addEventListener("click", closeBiliQrDialog);
  $("biliLoginDialog").addEventListener("click", (event) => {
    if (event.target.id === "biliLoginDialog") closeBiliQrDialog();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("biliLoginDialog").classList.contains("hidden")) {
      closeBiliQrDialog();
    } else if (linkImportState) {
      closeLinkImportDialog(null);
    }
  });
}
