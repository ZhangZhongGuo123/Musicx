#!/usr/bin/env node
/**
 * Musicx 外观/歌词预览/窄屏 E2E 冒烟测试（零 npm 依赖）。
 *
 * 用 Node 24 内置的 WebSocket / fetch / node:child_process 直接走 Chrome
 * DevTools Protocol，不引入 Playwright/Puppeteer/package.json。脚本会：
 *   1. 用 PYTHON 启动 tests/e2e/server.py（临时 DB + 已跳过 setup 的默认项目）；
 *   2. 自动探测本机 Chrome/Chromium（也可用 CHROME_PATH 指定）；
 *   3. 以 headless Chrome 打开页面，覆盖主题色、歌词预览样式、浮窗宽度/
 *      标题栏/位置/锁定/拖动/歌词轨、持久化、方案保存与导入导出、界面密度/
 *      减少动效、轨道配色跟随主题、快捷键、旧弹窗 Esc、1280/1024 窄屏布局；
 *   4. 断言失败或出现 console.error / 未捕获异常 / 失败请求时以非零码退出；
 *   5. 结束时关闭 Chrome 与 Flask、清理临时 profile/DB（MUSICX_E2E_KEEP=1 可保留）。
 *
 * 用法（在仓库根目录或任意目录）：
 *   PYTHON=python node tests/e2e/appearance_smoke.mjs
 *   CHROME_PATH=/usr/bin/google-chrome node tests/e2e/appearance_smoke.mjs
 *
 * 环境变量：
 *   PYTHON                  Python 可执行文件（默认 Windows: python；其它: python3）
 *   CHROME_PATH             Chrome/Chromium 可执行文件；不设则自动探测
 *   MUSICX_E2E_PORT         临时服务端口；不设时优先 5099，占用则自动挑空闲端口
 *   MUSICX_E2E_ALLOW_PARTIAL=1
 *                           过渡模式：v2 控件/行为尚未就绪时跳过对应分组而不是失败
 *                           （CI 不设置；v2 落地后 strict 模式全量跑）
 *   MUSICX_E2E_ARTIFACTS    截图与 report.json 输出目录（可选，CI 不设）
 *   MUSICX_E2E_KEEP=1       保留临时目录便于排查
 *   MUSICX_E2E_ONLY=a,b     只跑指定分组 id（调试用，状态依赖可能不满足）
 *   MUSICX_E2E_DIAG=1       打印 1280/1024 顶栏布局诊断（.tb-fill 余量、按钮坐标），
 *                           排查跨平台字体宽度差异时用；不影响断言
 *   MUSICX_E2E_VERBOSE=1    实时打印 server.py 输出
 *
 * 允许的错误白名单见 IGNORED_HTTP / IGNORED_CONSOLE：
 *   - favicon.ico 404（浏览器自动请求，与功能无关）；
 *   - 页面 reload 时被浏览器取消的请求（net::ERR_ABORTED / canceled），
 *     例如上一次页面在启动期发出的 /api/engines 探测被刷新中断。
 * 除白名单外任何 console.error、未捕获异常、HTTP >= 400、加载失败都算失败。
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const IS_WIN = process.platform === "win32";
const ALLOW_PARTIAL = process.env.MUSICX_E2E_ALLOW_PARTIAL === "1";
const VERBOSE = process.env.MUSICX_E2E_VERBOSE === "1";
const KEEP = process.env.MUSICX_E2E_KEEP === "1";
const ONLY = (process.env.MUSICX_E2E_ONLY || "").split(",").map((item) => item.trim()).filter(Boolean);
const ARTIFACTS = process.env.MUSICX_E2E_ARTIFACTS ? resolve(process.env.MUSICX_E2E_ARTIFACTS) : "";
const PYTHON = process.env.PYTHON || (IS_WIN ? "python" : "python3");
const DEFAULT_PORT = 5099;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

class FatalError extends Error {}

const V2_IDS = [
  "btnMore",
  "schemeList",
  "savedSchemes",
  "schemeNameInput",
  "btnSchemeSave",
  "btnAppearanceExport",
  "btnAppearanceImport",
  "appearanceImportFile",
  "appearanceSchemeHint",
  "uiDensityGroup",
  "uiReduceMotion",
  "trackFollow",
  "lpWidth",
  "lpShowTitle",
  "lpLock",
  "lpLaneKind",
  "lpPositionGroup",
];

// 需要探测“是否存在”的控件：v2 新控件 + 分组 needs 里引用的既有控件。
// v2Ready 只看 V2_IDS（缺失时 partial 模式跳过 v2 分组）；present 供 needs 使用。
const PRESENT_IDS = [
  ...V2_IDS,
  "appearanceDialog",
  "btnAppearance",
  "btnAppearanceClose",
  "btnAppearanceDone",
  "btnAppearanceReset",
  "lyricsPreview",
  "lyricsStyleDemo",
  "themeSwatches",
  "lpPresets",
  "lpAlignGroup",
  "lpCurrentSize",
  "lpNextSize",
  "lpOpacity",
  "lpCurrentColor",
  "lpNextColor",
  "lpBgColor",
  "lpBold",
  "lpShowNext",
  "btnLyrics",
  "btnLyricsWindow",
  "btnLyricsPreview",
  "btnProjectMenu",
  "btnZoomIn",
  "btnZoomOut",
  "timelineCanvas",
  "fileInput",
  "wordEditorDialog",
  "btnWordEditorApply",
  "projectDialog",
  "contextMenu",
  "exportDialog",
  "statusText",
];

const SCHEME_IDS = ["midnight", "warm-paper", "studio", "mono", "high-contrast", "mint"];
const LANE_KINDS = ["active", "combo", "original", "translation", "transliteration", "custom"];
const POSITION_IDS = ["bottom-center", "bottom-left", "bottom-right", "top-center", "center"];

// 允许忽略的错误（见文件头说明）。
const IGNORED_HTTP = [/\/favicon\.ico(?:\?|$)/i];
const IGNORED_CONSOLE = [/favicon\.ico/i, /net::ERR_ABORTED/i, /Failed to load resource: net::ERR_ABORTED/i];
const IGNORED_FAILED = [/ERR_ABORTED/i, /NS_BINDING_ABORTED/i];

function fmt(value) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch (error) {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function colorToHex(value) {
  if (!value) return "";
  let text = String(value).trim().toLowerCase();
  if (text.startsWith("#")) {
    let hex = text.slice(1);
    if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
    if (hex.length === 8) hex = hex.slice(0, 6);
    return /^[0-9a-f]{6}$/.test(hex) ? `#${hex}` : text;
  }
  const match = text.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (match) {
    return `#${[1, 2, 3].map((i) => Math.round(Number(match[i])).toString(16).padStart(2, "0")).join("")}`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// 测试记录器
// ---------------------------------------------------------------------------

const checks = [];
let currentGroup = "setup";

const t = {
  setGroup(name) {
    currentGroup = name;
  },
  check(name, condition, detail = "") {
    const ok = Boolean(condition);
    checks.push({ group: currentGroup, name, status: ok ? "pass" : "fail", detail: ok ? "" : String(detail ?? "") });
    return ok;
  },
  eq(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    return t.check(name, ok, `actual=${fmt(actual)} expected=${fmt(expected)}`);
  },
  approx(name, actual, expected, tolerance = 1) {
    const ok = typeof actual === "number" && Math.abs(actual - expected) <= tolerance;
    return t.check(name, ok, `actual=${fmt(actual)} expected≈${expected} (±${tolerance})`);
  },
  skip(name, reason) {
    checks.push({ group: currentGroup, name, status: "skip", detail: reason });
  },
};

// ---------------------------------------------------------------------------
// 环境探测
// ---------------------------------------------------------------------------

function whichSync(command) {
  try {
    const result = spawnSync(IS_WIN ? "where" : "which", [command], { encoding: "utf8", windowsHide: true });
    if (result.status !== 0) return "";
    return String(result.stdout || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
  } catch (error) {
    return "";
  }
}

function findChrome() {
  const explicit = process.env.CHROME_PATH;
  if (explicit) {
    if (!existsSync(explicit)) throw new FatalError(`CHROME_PATH 指向的文件不存在：${explicit}`);
    return explicit;
  }
  const candidates = [];
  if (IS_WIN) {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(join(root, "Google", "Chrome", "Application", "chrome.exe"));
      candidates.push(join(root, "Chromium", "Application", "chrome.exe"));
    }
    // 没有 Chrome 时退回 Chromium 内核的 Edge（同样是 CDP，仅作兜底）。
    for (const root of roots) candidates.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    for (const command of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
      const found = whichSync(command);
      if (found) candidates.push(found);
    }
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    );
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "";
}

function listenFree(port) {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resolvePromise(true));
    });
  });
}

function ephemeralPort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const { port } = server.address();
      server.close(() => resolvePromise(port));
    });
  });
}

async function chooseServerPort() {
  const raw = process.env.MUSICX_E2E_PORT;
  if (raw) {
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new FatalError(`MUSICX_E2E_PORT 无效：${raw}`);
    return port;
  }
  if (await listenFree(DEFAULT_PORT)) return DEFAULT_PORT;
  return ephemeralPort();
}

// ---------------------------------------------------------------------------
// 子进程
// ---------------------------------------------------------------------------

function spawnServer(port, dataRoot) {
  const script = join(ROOT, "tests", "e2e", "server.py");
  if (!existsSync(script)) throw new FatalError(`找不到 ${script}`);
  const env = {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    MUSICX_NO_BROWSER: "1",
    MUSICX_E2E_PORT: String(port),
    MUSICX_E2E_TMP_DIR: dataRoot,
  };
  const proc = spawn(PYTHON, ["-u", script], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const chunks = [];
  const capture = (chunk) => {
    const text = String(chunk);
    chunks.push(text);
    if (chunks.length > 300) chunks.shift();
    if (VERBOSE) process.stdout.write(`[server] ${text}`);
  };
  proc.stdout.on("data", capture);
  proc.stderr.on("data", capture);
  proc.on("error", (error) => capture(`spawn error: ${error.message}\n`));
  return { proc, log: () => chunks.join("") };
}

async function waitForServer(port, server) {
  const base = `http://127.0.0.1:${port}`;
  const start = Date.now();
  while (Date.now() - start < 60000) {
    if (server.proc.exitCode !== null) {
      throw new FatalError(`tests/e2e/server.py 提前退出 (code=${server.proc.exitCode})\n${server.log()}`);
    }
    try {
      const response = await fetch(`${base}/api/setup/state`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const state = await response.json();
        if (state && state.done) return;
      }
    } catch (error) {
      // 还没监听或正在启动
    }
    await sleep(250);
  }
  throw new FatalError(`tests/e2e/server.py 60s 内未就绪\n${server.log()}`);
}

function spawnChrome(chromePath, cdpPort, profileDir) {
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-extensions",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--force-device-scale-factor=1",
    "--window-size=1280,720",
    "--mute-audio",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ];
  if (process.platform === "linux") {
    args.push("--disable-dev-shm-usage");
    // GitHub-hosted runners are non-root but containers sometimes still need
    // --no-sandbox; allow it explicitly on CI or when running as root.
    if (process.env.CI === "true" || (typeof process.getuid === "function" && process.getuid() === 0)) {
      args.push("--no-sandbox");
    }
  }
  return spawn(chromePath, args, { stdio: "ignore", windowsHide: true });
}

async function waitForCdpTarget(cdpPort, chrome) {
  const start = Date.now();
  while (Date.now() - start < 30000) {
    if (chrome.exitCode !== null) throw new FatalError(`Chrome 提前退出 (code=${chrome.exitCode})`);
    try {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        const list = await response.json();
        const page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch (error) {
      // Chrome 还没起来
    }
    await sleep(200);
  }
  throw new FatalError("Chrome CDP 目标 30s 内未就绪");
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (IS_WIN) {
    spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      proc.kill("SIGTERM");
    } catch (error) {
      /* ignore */
    }
    setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch (error) {
        /* ignore */
      }
    }, 600).unref();
  }
}

// ---------------------------------------------------------------------------
// 页面内工具（通过 addScriptToEvaluateOnNewDocument 注入，刷新后仍可用）
// ---------------------------------------------------------------------------

const PAGE_SCRIPT = String.raw`
(() => {
  if (window.__e2e) return;
  const q = (sel) => document.querySelector(sel);
  const qa = (sel) => Array.from(document.querySelectorAll(sel));
  const rect = (sel) => {
    const el = typeof sel === "string" ? q(sel) : sel;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const roundRect = (sel) => {
    const r = rect(sel);
    return r ? { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) } : null;
  };
  const visible = (sel) => {
    const el = q(sel);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  };
  const txt = (sel) => { const el = q(sel); return el ? el.textContent.trim() : null; };
  const css = (sel, prop) => { const el = q(sel); return el ? getComputedStyle(el).getPropertyValue(prop).trim() : null; };
  const rootVar = (prop) => getComputedStyle(document.documentElement).getPropertyValue(prop).trim();
  const inlineVar = (sel, prop) => { const el = q(sel); return el ? el.style.getPropertyValue(prop).trim() : null; };
  const store = (key) => {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? null : JSON.parse(raw);
    } catch (error) {
      return "__invalid__";
    }
  };
  const parseColor = (value) => {
    if (typeof value !== "string") return null;
    const v = value.trim().toLowerCase();
    if (!v || v === "transparent") return null;
    if (v.charAt(0) === "#") {
      let hex = v.slice(1);
      if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
      if (hex.length === 8) hex = hex.slice(0, 6);
      if (!/^[0-9a-f]{6}$/.test(hex)) return null;
      const n = parseInt(hex, 16);
      return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    }
    const m = v.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const parts = m[1].split(/[,\s\/]+/).filter(Boolean).map(Number);
      if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
        return { r: parts[0], g: parts[1], b: parts[2] };
      }
    }
    return null;
  };
  const channel = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  const luminance = (c) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  const contrast = (a, b) => {
    const ca = parseColor(a);
    const cb = parseColor(b);
    if (!ca || !cb) return 0;
    const la = luminance(ca);
    const lb = luminance(cb);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  window.__e2eErrors = [];
  window.addEventListener("error", (event) => {
    window.__e2eErrors.push("error: " + (event.message || (event.error && event.error.message) || "unknown"));
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    window.__e2eErrors.push("unhandledrejection: " + ((reason && (reason.stack || reason.message)) || String(reason)));
  });
  window.__e2e = { q, qa, rect, roundRect, visible, txt, css, rootVar, inlineVar, store, parseColor, contrast };
})();
`;

// ---------------------------------------------------------------------------
// CDP 客户端
// ---------------------------------------------------------------------------

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let seq = 0;
  const errors = {
    console: [],
    exceptions: [],
    http: [],
    failed: [],
    log: [],
    warnings: [],
  };

  const opened = new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new FatalError("CDP WebSocket 连接超时")), 10000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolvePromise(); }, { once: true });
    ws.addEventListener("error", (event) => { clearTimeout(timer); reject(new FatalError(`CDP WebSocket 连接失败：${event.message || ""}`)); }, { once: true });
  });

  ws.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`${message.error.message} (${entry.method})`));
      else entry.resolve(message.result);
      return;
    }
    const { method, params } = message;
    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails || {};
      errors.exceptions.push(details.exception?.description || details.text || "unknown exception");
    } else if (method === "Runtime.consoleAPICalled") {
      const text = (params.args || []).map((arg) => (arg.value !== undefined ? String(arg.value) : (arg.description || arg.type || ""))).join(" ");
      if (params.type === "error") errors.console.push(text);
      else if (params.type === "warning") errors.warnings.push(text);
    } else if (method === "Log.entryAdded") {
      const entry = params.entry || {};
      if (entry.level === "error") errors.log.push(`${entry.text || ""}${entry.url ? ` @ ${entry.url}` : ""}`.trim());
    } else if (method === "Network.responseReceived") {
      const response = params.response || {};
      if (response.status >= 400) errors.http.push(`${response.status} ${response.url || ""}`);
    } else if (method === "Network.loadingFailed") {
      if (params.canceled) return;
      const text = `${params.errorText || "loadingFailed"} ${params.requestId || ""}`.trim();
      if (!IGNORED_FAILED.some((re) => re.test(text))) errors.failed.push(text);
    }
  });

  async function send(method, params = {}, timeoutMs = 20000) {
    if (ws.readyState !== WebSocket.OPEN) throw new FatalError(`CDP 连接已关闭，无法发送 ${method}`);
    seq += 1;
    const id = seq;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 超时（${timeoutMs}ms）：${method}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolvePromise, reject, method, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      replMode: false,
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "evaluate error";
      throw new Error(`页面求值失败：${description}`);
    }
    return result.result.value;
  }

  async function connect() {
    await opened;
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Network.enable");
    await send("Log.enable");
    await send("DOM.enable");
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT });
  }

  return {
    ws,
    errors,
    send,
    evaluate,
    connect,
    close() {
      try {
        ws.close();
      } catch (error) {
        /* ignore */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const startedAt = Date.now();
  const artifactsDir = ARTIFACTS ? (mkdirSync(ARTIFACTS, { recursive: true }), ARTIFACTS) : "";
  const workRoot = mkdtempSync(join(tmpdir(), "musicx-e2e-"));
  const dataRoot = join(workRoot, "data-root");
  const profileDir = join(workRoot, "chrome-profile");
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  const importPath = join(workRoot, "import-appearance.json");
  const badImportPath = join(workRoot, "bad-appearance.json");
  // 内嵌 ASS 字幕的 MKV（需要本机 ffmpeg；没有则对应分组跳过）
  let embeddedMkv = "";
  try {
    const ffmpegBin = process.env.MUSICX_FFMPEG || "ffmpeg";
    const version = spawnSync(ffmpegBin, ["-version"], { stdio: "ignore", windowsHide: true });
    if (version.status === 0) {
      const assPath = join(workRoot, "embedded-subs.ass");
      const mkvPath = join(workRoot, "embedded-subs.mkv");
      writeFileSync(assPath, [
        "[Script Info]",
        "Title: 内嵌字幕测试",
        "ScriptType: v4.00+",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize",
        "Style: orig,Default,20",
        "Style: ts,Default,20",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
        "Dialogue: 0,0:00:00.23,0:00:04.17,orig,,0,0,0,,{\\kf74}君{\\kf17}と{\\kf80}夏{\\kf200}の",
        "Dialogue: 0,0:00:00.23,0:00:04.17,ts,,0,0,0,,与你在夏末结束之时",
      ].join("\n"), "utf8");
      const made = spawnSync(ffmpegBin, [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
        "-i", assPath,
        "-map", "0:a", "-map", "1:s",
        "-c:a", "aac", "-c:s", "ass",
        "-metadata:s:s:0", "language=jpn",
        mkvPath,
      ], { encoding: "utf8", windowsHide: true });
      if (made.status === 0 && existsSync(mkvPath)) embeddedMkv = mkvPath;
    }
  } catch (error) {
    embeddedMkv = "";
  }

  let server = null;
  let chrome = null;
  let cdp = null;
  let base = "";
  let fatal = null;
  let v2Ready = false;
  let present = new Set();
  let reportPath = "";

  async function shot(name) {
    if (!artifactsDir || !cdp) return;
    try {
      const result = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      writeFileSync(join(artifactsDir, name), Buffer.from(result.data, "base64"));
    } catch (error) {
      /* 截图失败不影响测试 */
    }
  }

  try {
    // 环境检查 -----------------------------------------------------------------
    process.stdout.write("=== Musicx 外观 E2E 冒烟测试 ===\n");
    if (typeof WebSocket !== "function" || typeof fetch !== "function") {
      throw new FatalError(`需要 Node 24（内置 WebSocket/fetch），当前版本 ${process.version}`);
    }
    if (!ALLOW_PARTIAL && ONLY.length) {
      process.stdout.write("提示：MUSICX_E2E_ONLY 仅用于调试，CI 不设置。\n");
    }
    const chromePath = findChrome();
    if (!chromePath) {
      throw new FatalError(
        "找不到 Chrome/Chromium。请安装 Google Chrome，或设置 CHROME_PATH 指向 chrome.exe / google-chrome / chromium。"
        + (IS_WIN ? " 已检查 Program Files / Program Files (x86) / LocalAppData 下的 Chrome、Chromium 与 Edge。" : " 已检查 google-chrome / chromium / chromium-browser。"),
      );
    }
    const serverPort = await chooseServerPort();
    const cdpPort = await ephemeralPort();
    base = `http://127.0.0.1:${serverPort}`;
    process.stdout.write(`Node ${process.version} · Chrome ${chromePath}\n`);
    process.stdout.write(`临时服务 ${base} · 临时目录 ${workRoot}\n`);
    if (ALLOW_PARTIAL) process.stdout.write("模式：MUSICX_E2E_ALLOW_PARTIAL=1（v2 未就绪时跳过对应分组）\n");

    // 启动 server / chrome ------------------------------------------------------
    server = spawnServer(serverPort, dataRoot);
    await waitForServer(serverPort, server);
    chrome = spawnChrome(chromePath, cdpPort, profileDir);
    const target = await waitForCdpTarget(cdpPort, chrome);
    cdp = connectCdp(target.webSocketDebuggerUrl);
    await cdp.connect();
    const { send, evaluate, errors: netErrors } = cdp;

    // 页面工具函数 --------------------------------------------------------------
    async function waitForBoot(timeout = 45000) {
      const start = Date.now();
      let state = null;
      while (Date.now() - start < timeout) {
        try {
          state = await evaluate(`(() => {
            const boot = document.getElementById("bootScreen");
            const select = document.getElementById("projectSelect");
            return {
              ready: document.readyState,
              bootGone: !boot || boot.classList.contains("is-hidden"),
              options: select ? select.options.length : 0,
              app: !!document.getElementById("app"),
            };
          })()`);
          if (state && state.bootGone && state.options > 0 && state.ready === "complete") {
            await sleep(500);
            return state;
          }
        } catch (error) {
          // 页面正在导航
        }
        await sleep(250);
      }
      throw new Error(`启动超时：${fmt(state)}`);
    }

    async function reload() {
      await send("Page.reload", { ignoreCache: false });
      await sleep(500);
      await waitForBoot();
      await sleep(400);
    }

    async function navigate(url) {
      await send("Page.navigate", { url });
      await sleep(600);
      await waitForBoot();
      await sleep(400);
    }

    async function click(selector, waitMs = 300) {
      const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
      if (!ok) throw new Error(`点击目标不存在：${selector}`);
      await sleep(waitMs);
    }

    // 当前界面语言下的文案（中文原文 → 当前 locale 的显示文本），
    // 让 E2E 在中文与英文浏览器下都能断言/定位，不依赖固定界面语言。
    async function tr(text) {
      return evaluate(`(() => (window.MusicxI18n ? window.MusicxI18n.t(${JSON.stringify(text)}) : ${JSON.stringify(text)}))()`);
    }

    async function clickMenuButton(textPart, waitMs = 320) {
      const ok = await evaluate(`(() => {
        const raw = ${JSON.stringify(textPart)};
        const localized = window.MusicxI18n ? window.MusicxI18n.t(raw) : raw;
        const button = Array.from(document.querySelectorAll("#contextMenu button")).find((item) => {
          const label = item.textContent || "";
          return label.includes(localized) || label.includes(raw);
        });
        if (!button) return false;
        button.click();
        return true;
      })()`);
      if (!ok) throw new Error(`菜单项不存在：${textPart}`);
      await sleep(waitMs);
    }

    async function setRange(selector, value) {
      const ok = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.value = ${JSON.stringify(String(value))};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      if (!ok) throw new Error(`输入目标不存在：${selector}`);
      await sleep(300);
    }

    async function setText(selector, value) {
      return setRange(selector, value);
    }

    async function setColor(selector, value) {
      return setRange(selector, value);
    }

    async function setCheckbox(selector, wanted) {
      const result = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false };
        if (el.checked !== ${Boolean(wanted)}) el.click();
        return { ok: true, checked: el.checked };
      })()`);
      if (!result.ok) throw new Error(`复选框不存在：${selector}`);
      await sleep(280);
      return result.checked;
    }

    async function typeHex(value) {
      const ok = await evaluate(`(() => {
        const el = document.getElementById("themeHexInput");
        if (!el) return false;
        el.focus();
        el.value = ${JSON.stringify(String(value))};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      if (!ok) throw new Error("找不到 #themeHexInput");
      await sleep(320);
    }

    async function blurHex() {
      await evaluate(`(() => { const el = document.getElementById("themeHexInput"); if (el) el.blur(); return true; })()`);
      await sleep(350);
    }

    async function blurActive() {
      await evaluate(`(() => { if (document.activeElement && typeof document.activeElement.blur === "function") document.activeElement.blur(); return true; })()`);
    }

    const KEY_SPECS = {
      Escape: { key: "Escape", code: "Escape", vk: 27 },
      Comma: { key: ",", code: "Comma", vk: 188 },
      KeyL: { key: "L", code: "KeyL", vk: 76 },
    };

    async function pressKey(name, modifiers = 0) {
      const spec = KEY_SPECS[name];
      if (!spec) throw new Error(`未知按键：${name}`);
      const baseSpec = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...baseSpec });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...baseSpec });
      await sleep(320);
    }

    async function getProject() {
      const response = await fetch(`${base}/api/project`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`GET /api/project -> ${response.status}`);
      return response.json();
    }

    async function waitForProject(predicate, description, timeout = 10000) {
      const start = Date.now();
      let last = null;
      while (Date.now() - start < timeout) {
        last = await getProject();
        if (predicate(last)) return last;
        await sleep(150);
      }
      throw new Error(`等待超时：${description}；tracks=${fmt((last && last.tracks || []).map((item) => item.color))}`);
    }

    async function patchTrackColor(trackId, color) {
      return evaluate(`(async () => {
        const response = await fetch(${JSON.stringify(`/api/tracks/${trackId}`)}, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ color: ${JSON.stringify(color)} }),
        });
        let body = null;
        try { body = await response.json(); } catch (error) {}
        return { ok: response.ok, status: response.status, body };
      })()`);
    }

    async function dialogState() {
      return evaluate(`(() => {
        const e = window.__e2e;
        const d = document.getElementById("appearanceDialog");
        if (!d) return { exists: false, visible: false, hidden: true };
        const panel = d.querySelector(".appearance-panel");
        const body = d.querySelector(".appearance-body");
        const pr = panel ? panel.getBoundingClientRect() : null;
        return {
          exists: true,
          hidden: d.classList.contains("hidden"),
          visible: e.visible("#appearanceDialog"),
          role: d.getAttribute("role"),
          ariaModal: d.getAttribute("aria-modal"),
          labelledby: d.getAttribute("aria-labelledby"),
          labelText: e.txt("#appearanceTitle"),
          rect: pr ? { left: Math.round(pr.left), top: Math.round(pr.top), right: Math.round(pr.right), bottom: Math.round(pr.bottom), width: Math.round(pr.width), height: Math.round(pr.height) } : null,
          bodyScrolls: body ? body.scrollHeight > body.clientHeight + 1 : false,
          panelOverflowX: panel ? Math.round(panel.scrollWidth - panel.clientWidth) : 0,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          activeId: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
          activeTag: document.activeElement ? document.activeElement.tagName : null,
          activeInDialog: d.contains(document.activeElement),
          expanded: document.getElementById("btnAppearance") ? document.getElementById("btnAppearance").getAttribute("aria-expanded") : null,
          btnActive: document.getElementById("btnAppearance") ? document.getElementById("btnAppearance").classList.contains("active") : null,
          visibleModals: Array.from(document.querySelectorAll(".modal:not(.hidden)")).map((item) => item.id),
          hasFocus: document.hasFocus(),
        };
      })()`);
    }

    async function openAppearance() {
      let state = await dialogState();
      if (!state.visible) {
        await click("#btnAppearance", 480);
        state = await dialogState();
      }
      if (!state.visible) throw new Error("外观弹窗没有打开");
      return state;
    }

    async function closeAppearance(button = "#btnAppearanceClose") {
      const state = await dialogState();
      if (state.visible) {
        await click(button, 420);
      }
    }

    async function rootState() {
      return evaluate(`(() => {
        const r = getComputedStyle(document.documentElement);
        const e = window.__e2e;
        return {
          accent: r.getPropertyValue("--accent").trim(),
          accentRgb: r.getPropertyValue("--accent-rgb").trim(),
          accentText: r.getPropertyValue("--accent-text").trim(),
          accentInk: r.getPropertyValue("--accent-ink").trim(),
          panel: r.getPropertyValue("--panel").trim(),
          density: document.documentElement.getAttribute("data-density"),
          motion: document.documentElement.getAttribute("data-motion"),
          theme: e.store("musicx.theme"),
          themeRaw: localStorage.getItem("musicx.theme"),
          uiPrefs: e.store("musicx.uiPrefs"),
          uiPrefsRaw: localStorage.getItem("musicx.uiPrefs"),
          trackTheme: e.store("musicx.trackTheme"),
          schemes: e.store("musicx.appearanceSchemes"),
          lyricsStyle: e.store("musicx.lyricsPreviewStyle"),
          lyricsPreview: e.store("musicx.lyricsPreview"),
          hasFocus: document.hasFocus(),
        };
      })()`);
    }

    async function demoState() {
      return evaluate(`(() => {
        const e = window.__e2e;
        const demo = document.getElementById("lyricsStyleDemo");
        const box = document.getElementById("lyricsPreview");
        const cur = document.getElementById("lpDemoCurrent");
        const next = document.getElementById("lpDemoNext");
        const head = demo ? demo.querySelector(".lp-demo-head") : null;
        const r = demo ? demo.getBoundingClientRect() : null;
        const handle = document.getElementById("lyricsPreviewHandle");
        return {
          demoVisible: e.visible("#lyricsStyleDemo"),
          demoWidth: r ? r.width : 0,
          fontSize: cur ? getComputedStyle(cur).fontSize : "",
          nextFontSize: next ? getComputedStyle(next).fontSize : "",
          color: cur ? getComputedStyle(cur).color : "",
          nextColor: next ? getComputedStyle(next).color : "",
          fontWeight: cur ? getComputedStyle(cur).fontWeight : "",
          align: demo ? getComputedStyle(demo).textAlign : "",
          bg: demo ? getComputedStyle(demo).backgroundColor : "",
          shadow: demo ? getComputedStyle(demo).boxShadow : "",
          nextDisplay: next ? getComputedStyle(next).display : "",
          headDisplay: head ? getComputedStyle(head).display : "",
          demoHeadless: demo ? demo.classList.contains("lp-headless") : false,
          previewHeadless: box ? box.classList.contains("lp-headless") : false,
          previewHidden: box ? box.classList.contains("hidden") : null,
          previewHandleDisplay: handle ? getComputedStyle(handle).display : "",
          vars: {
            currentSize: demo ? demo.style.getPropertyValue("--lp-current-size").trim() : "",
            nextSize: demo ? demo.style.getPropertyValue("--lp-next-size").trim() : "",
            currentColor: demo ? demo.style.getPropertyValue("--lp-current-color").trim() : "",
            nextColor: demo ? demo.style.getPropertyValue("--lp-next-color").trim() : "",
            bgRgb: demo ? demo.style.getPropertyValue("--lp-bg-rgb").trim() : "",
            bgAlpha: demo ? demo.style.getPropertyValue("--lp-bg-alpha").trim() : "",
            align: demo ? demo.style.getPropertyValue("--lp-align").trim() : "",
            weight: demo ? demo.style.getPropertyValue("--lp-weight").trim() : "",
            nextDisplay: demo ? demo.style.getPropertyValue("--lp-next-display").trim() : "",
            width: demo ? demo.style.getPropertyValue("--lp-width").trim() : "",
          },
          previewVars: {
            width: box ? box.style.getPropertyValue("--lp-width").trim() : "",
            bgAlpha: box ? box.style.getPropertyValue("--lp-bg-alpha").trim() : "",
            currentSize: box ? box.style.getPropertyValue("--lp-current-size").trim() : "",
            align: box ? box.style.getPropertyValue("--lp-align").trim() : "",
          },
        };
      })()`);
    }

    async function previewPos() {
      return evaluate(`(() => {
        const box = document.getElementById("lyricsPreview");
        if (!box) return { hidden: true, x: NaN, y: NaN, left: "", top: "", locked: null, laneKind: null, rect: null };
        return {
          hidden: box.classList.contains("hidden"),
          x: parseFloat(box.style.left),
          y: parseFloat(box.style.top),
          left: box.style.left,
          top: box.style.top,
          locked: box.dataset.locked,
          laneKind: box.dataset.laneKind,
          rect: window.__e2e.roundRect("#lyricsPreview"),
        };
      })()`);
    }

    function fitsViewport(rect, viewport) {
      if (!rect || !viewport) return false;
      return rect.left >= -1 && rect.top >= -1 && rect.right <= viewport.width + 1 && rect.bottom <= viewport.height + 1;
    }

    async function topbarState() {
      return evaluate(`(() => {
        const e = window.__e2e;
        const main = document.querySelector(".tb-main");
        if (!main) return null;
        const mr = main.getBoundingClientRect();
        const items = {};
        for (const id of ["btnAppearance", "btnTools", "btnExport", "btnMore"]) {
          const el = document.getElementById(id);
          if (!el) { items[id] = { exists: false }; continue; }
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          items[id] = {
            exists: true,
            display: cs.display,
            visible: e.visible("#" + id),
            left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom),
            width: Math.round(r.width), height: Math.round(r.height),
            inViewport: r.width > 0 && r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.bottom <= window.innerHeight + 1,
          };
        }
        const children = Array.from(main.children).map((node) => {
          const r = node.getBoundingClientRect();
          const cs = getComputedStyle(node);
          return {
            tag: node.tagName.toLowerCase(), id: node.id || "", cls: String(node.className || "").slice(0, 40),
            display: cs.display, width: Math.round(r.width), height: Math.round(r.height),
            centerY: Math.round((r.top + r.bottom) / 2), top: Math.round(r.top), bottom: Math.round(r.bottom),
          };
        }).filter((item) => item.display !== "none" && item.width > 0 && item.height > 0);
        return {
          viewport: { width: window.innerWidth, height: window.innerHeight },
          main: {
            height: Math.round(mr.height), top: Math.round(mr.top), bottom: Math.round(mr.bottom),
            scrollWidth: main.scrollWidth, clientWidth: main.clientWidth,
            overflowX: Math.max(0, main.scrollWidth - main.clientWidth),
            centerY: Math.round((mr.top + mr.bottom) / 2),
          },
          children,
          centers: children.map((item) => item.centerY),
          // .tb-fill 的宽度就是顶栏剩余空间；排查跨平台字体宽度变化时看它最直观。
          fillWidth: Math.round(Array.from(main.children)
            .filter((node) => node.classList && node.classList.contains("tb-fill"))
            .reduce((sum, node) => sum + node.getBoundingClientRect().width, 0)),
          items,
          toolbarVisible: e.visible(".tb-tools"),
          inspectorHidden: document.getElementById("app") ? document.getElementById("app").classList.contains("hide-right") : null,
          inspectorRailVisible: e.visible("#inspectorRail"),
          rightSidebarWidth: (() => { const el = document.querySelector(".sidebar.right"); return el ? Math.round(el.getBoundingClientRect().width) : 0; })(),
        };
      })()`);
    }

    // polish.css 控件放大后顶栏主行实测约 61px（Windows 字体）；
    // Linux/Noto CJK 行高更高，放宽到 80px，换行成两行仍会超过 100px。
    // 同时检查子项垂直中心分散度，确保仍是单行。
    const TOPBAR_SINGLE_ROW_MAX_H = 80;

    function topbarSingleRow(bar) {
      if (!bar) return false;
      const centers = bar.centers || [];
      const spread = centers.length ? Math.max(...centers) - Math.min(...centers) : 0;
      return bar.main.height <= TOPBAR_SINGLE_ROW_MAX_H && spread <= 12;
    }

    async function dragPoint(startX, startY, dx, dy, steps = 6) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: startX, y: startY, button: "none", buttons: 0 });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: startX, y: startY, button: "left", buttons: 1, clickCount: 1 });
      for (let step = 1; step <= steps; step += 1) {
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: startX + (dx * step) / steps,
          y: startY + (dy * step) / steps,
          button: "left",
          buttons: 1,
        });
        await sleep(25);
      }
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: startX + dx, y: startY + dy, button: "left", buttons: 0, clickCount: 1 });
      await sleep(300);
    }

    async function dragFrom(selector, dx, dy, options = {}) {
      const point = await evaluate(`(() => {
        const r = window.__e2e.rect(${JSON.stringify(selector)});
        if (!r || r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width * ${options.xRatio ?? 0.5}, y: r.top + r.height * ${options.yRatio ?? 0.5} };
      })()`);
      if (!point) throw new Error(`拖动目标不可见：${selector}`);
      await dragPoint(point.x, point.y, dx, dy);
    }

    // 启动页面：清空 localStorage 后刷新，确保从默认外观开始 --------------------
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: `${base}/editor` });
    await sleep(800);
    await waitForBoot();
    await evaluate(`(() => { localStorage.clear(); return true; })()`);
    await reload();
    await sleep(500);

    present = new Set(await evaluate(`(${JSON.stringify(PRESENT_IDS)}).filter((id) => !!document.getElementById(id))`));
    v2Ready = V2_IDS.every((id) => present.has(id));
    if (!v2Ready) {
      const missing = V2_IDS.filter((id) => !present.has(id));
      process.stdout.write(`${ALLOW_PARTIAL ? "提示" : "警告"}：v2 控件缺失 ${missing.join(", ")}\n`);
    }

    // 分组执行器 -----------------------------------------------------------------
    async function group(id, title, fn, options = {}) {
      if (ONLY.length && !ONLY.includes(id)) return;
      const name = `${id} · ${title}`;
      currentGroup = name;
      t.setGroup(name);
      const missing = (options.needs || []).filter((need) => !present.has(need));
      if (missing.length) {
        if (ALLOW_PARTIAL) {
          t.skip(`${title}（所需控件）`, `缺少 ${missing.join(", ")}`);
          return;
        }
        t.check(`${title}：所需控件存在`, false, `缺少 ${missing.join(", ")}`);
        return;
      }
      if (options.app && ALLOW_PARTIAL && !v2Ready) {
        t.skip(title, "v2 行为尚未就绪（MUSICX_E2E_ALLOW_PARTIAL=1）");
        return;
      }
      try {
        await fn();
      } catch (error) {
        t.check(`${title}：执行未抛错`, false, String((error && error.stack) || error).split("\n").slice(0, 4).join(" | "));
        try {
          await shot(`failure-${id}.png`);
        } catch (shotError) {
          /* ignore */
        }
      }
    }

    // =========================================================================
    // 1. 启动与默认项目
    // =========================================================================
    await group("boot", "启动与默认项目", async () => {
      t.check(
        "启动页已消失",
        await evaluate(`(() => { const boot = document.getElementById("bootScreen"); return !boot || boot.classList.contains("is-hidden"); })()`),
        "bootScreen 仍可见",
      );
      const options = await evaluate(`(() => {
        const select = document.getElementById("projectSelect");
        if (!select) return null;
        return { count: select.options.length, value: select.value, text: select.options[select.selectedIndex] ? select.options[select.selectedIndex].textContent : "" };
      })()`);
      t.check("项目下拉有默认项目", !!options && options.count >= 1 && !!options.value, fmt(options));
      const project = await getProject();
      t.eq("默认项目含 4 条轨道", project.tracks.length, 4);
      t.eq("轨道初始颜色为默认空值", project.tracks.map((item) => item.color || ""), ["", "", "", ""]);
      const bootErrors = await evaluate(`window.__e2eErrors || []`);
      t.eq("启动阶段无未捕获错误", bootErrors, []);
    });

    // =========================================================================
    // 2. 默认外观与 1280 顶栏
    // =========================================================================
    await group("initial", "默认外观与 1280 顶栏", async () => {
      const root = await rootState();
      t.eq("默认主题色 --accent = #22d3ee", root.accent, "#22d3ee");
      t.eq("默认主题色 --accent-rgb", root.accentRgb, "34, 211, 238");
      t.eq("默认 --accent-text = 主题色", root.accentText, "#22d3ee");
      t.eq("默认密度 data-density=comfortable", root.density, "comfortable");
      t.eq("默认动效 data-motion=auto", root.motion, "auto");
      t.check("默认不写主题 localStorage", root.themeRaw === null, `themeRaw=${root.themeRaw}`);
      t.check("默认不写 UI 偏好 localStorage", root.uiPrefsRaw === null, `uiPrefsRaw=${root.uiPrefsRaw}`);
      t.check("页面获得焦点（focus emulation）", root.hasFocus, "document.hasFocus() = false");

      const bar = await topbarState();
      if (process.env.MUSICX_E2E_DIAG === "1") {
        const compact = Object.fromEntries(Object.entries(bar.items).map(([key, item]) => [key, item.exists ? `${item.display}:${item.left}-${item.right} (h${item.height})` : "missing"]));
        process.stdout.write(`[diag] 1280 topbar main=${fmt({ ...bar.main, fill: bar.fillWidth })} items=${fmt(compact)}\n`);
        process.stdout.write(`[diag] 1280 children=${fmt(bar.children.map((item) => `${item.id || item.cls || item.tag}:${item.width}`))}\n`);
      }
      t.check(`1280 顶栏单行（高度 <= ${TOPBAR_SINGLE_ROW_MAX_H}px）`, bar && bar.main.height <= TOPBAR_SINGLE_ROW_MAX_H, fmt(bar && bar.main));
      t.check("1280 顶栏子项垂直居中同一行", bar && topbarSingleRow(bar), fmt(bar && { main: bar.main, centers: bar.centers }));
      t.check("1280 顶栏无横向溢出", bar && bar.main.overflowX <= 2, `overflowX=${bar && bar.main.overflowX}`);
      for (const id of ["btnAppearance", "btnTools", "btnExport"]) {
        t.check(`1280 ${id} 可见且在视口内`, bar && bar.items[id] && bar.items[id].visible && bar.items[id].inViewport, fmt(bar && bar.items[id]));
      }
      t.eq("初始没有可见弹窗", await evaluate(`Array.from(document.querySelectorAll(".modal:not(.hidden)")).map((item) => item.id)`), []);
      t.check("初始歌词浮窗隐藏", !(await evaluate(`window.__e2e.visible("#lyricsPreview")`)), "lyricsPreview 可见");

      if (v2Ready) {
        t.eq("1280 #btnMore 隐藏（display:none）", bar.items.btnMore && bar.items.btnMore.display, "none");
        t.check("1280 检查器默认展开", bar.inspectorHidden === false && !bar.inspectorRailVisible && bar.rightSidebarWidth > 100, `hidden=${bar.inspectorHidden} rail=${bar.inspectorRailVisible} width=${bar.rightSidebarWidth}`);
      }
    });

    // =========================================================================
    // 3. 外观弹窗语义与初始控件
    // =========================================================================
    await group("dialog", "外观弹窗语义与初始控件", async () => {
      await openAppearance();
      await sleep(250);
      const d = await dialogState();
      t.check("外观弹窗可见", d.visible, "弹窗仍隐藏");
      t.eq("弹窗 role=dialog", d.role, "dialog");
      t.eq("弹窗 aria-modal=true", d.ariaModal, "true");
      t.eq("弹窗 aria-labelledby=appearanceTitle", d.labelledby, "appearanceTitle");
      t.eq("弹窗标题文本为“外观”", d.labelText, await tr("外观"));
      t.check("焦点在弹窗内", d.activeInDialog && d.hasFocus, `active=${d.activeId} inDialog=${d.activeInDialog} hasFocus=${d.hasFocus}`);
      t.eq("弹窗打开后 aria-expanded=true", d.expanded, "true");
      t.check("弹窗打开后入口按钮 active", d.btnActive === true, "btnAppearance 未高亮");

      const counts = await evaluate(`({
        swatches: document.querySelectorAll("#themeSwatches .theme-swatch[data-accent]").length,
        presets: document.querySelectorAll("#lpPresets .lp-preset[data-lp-preset]").length,
        activeSwatches: Array.from(document.querySelectorAll("#themeSwatches .theme-swatch.is-active")).map((item) => item.dataset.accent),
        activePresets: Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset),
      })`);
      t.eq("9 个主题色块", counts.swatches, 9);
      t.eq("5 个歌词预设", counts.presets, 5);
      t.eq("默认选中青蓝", counts.activeSwatches, ["#22d3ee"]);
      t.eq("默认选中经典歌词预设", counts.activePresets, ["classic"]);

      t.check("弹窗完整在 1280×720 视口内", fitsViewport(d.rect, d.viewport), `rect=${fmt(d.rect)} viewport=${fmt(d.viewport)}`);
      t.check("弹窗面板无横向溢出", Math.abs(d.panelOverflowX) <= 1, `overflowX=${d.panelOverflowX}`);

      const demo = await demoState();
      t.check("演示区可见", demo.demoVisible, "演示区隐藏");
      t.eq("默认演示当前句字号 20px", demo.fontSize, "20px");
      t.eq("默认演示对齐 left", demo.align, "left");
      t.eq("默认演示背景 rgba(13, 17, 20, 0.94)", demo.bg, "rgba(13, 17, 20, 0.94)");
      t.eq("默认演示当前句颜色 rgb(230, 237, 243)", colorToHex(demo.color), "#e6edf3");

      if (v2Ready) {
        const v2 = await evaluate(`(() => {
          const e = window.__e2e;
          const q = (sel) => document.querySelector(sel);
          return {
            schemes: Array.from(document.querySelectorAll("#schemeList [data-scheme-id]")).map((item) => item.dataset.schemeId),
            saved: document.querySelectorAll("#savedSchemes .scheme-saved").length,
            densityActive: Array.from(document.querySelectorAll("#uiDensityGroup [data-density].is-active")).map((item) => item.dataset.density),
            comfortablePressed: q('#uiDensityGroup [data-density="comfortable"]').getAttribute("aria-pressed"),
            reduceMotion: q("#uiReduceMotion").checked,
            trackFollow: q("#trackFollow").checked,
            width: q("#lpWidth").value,
            widthLabel: e.txt("#lpWidthVal"),
            showTitle: q("#lpShowTitle").checked,
            lock: q("#lpLock").checked,
            lane: q("#lpLaneKind").value,
            laneOptions: Array.from(q("#lpLaneKind").options).map((item) => item.value),
            positions: Array.from(document.querySelectorAll("[data-lp-position]")).map((item) => item.dataset.lpPosition),
            positionGroup: !!q("#lpPositionGroup"),
            exportBtn: !!q("#btnAppearanceExport"),
            importBtn: !!q("#btnAppearanceImport"),
            importFile: !!q("#appearanceImportFile"),
            schemeHint: e.txt("#appearanceSchemeHint"),
          };
        })()`);
        t.eq("内置方案 6 个（初始已渲染）", v2.schemes, SCHEME_IDS);
        t.eq("初始没有已保存方案", v2.saved, 0);
        t.eq("初始密度选中舒适", v2.densityActive, ["comfortable"]);
        t.eq("舒适密度 aria-pressed=true", v2.comfortablePressed, "true");
        t.eq("初始未勾选减少动效", v2.reduceMotion, false);
        t.eq("初始未勾选轨道跟随", v2.trackFollow, false);
        t.eq("初始浮窗宽度 360", v2.width, "360");
        t.eq("初始浮窗宽度标签 360px", v2.widthLabel, "360px");
        t.eq("初始显示标题栏", v2.showTitle, true);
        t.eq("初始未锁定位置", v2.lock, false);
        t.eq("初始预览歌词轨 active", v2.lane, "active");
        t.eq("预览歌词轨 6 个选项", v2.laneOptions, LANE_KINDS);
        t.eq("浮窗位置 5 个快捷按钮", v2.positions, POSITION_IDS);
        t.check("浮窗位置按钮组存在", v2.positionGroup, "缺少 #lpPositionGroup");
        t.check("方案/导出/导入按钮存在", v2.exportBtn && v2.importBtn && v2.importFile, `export=${v2.exportBtn} import=${v2.importBtn} file=${v2.importFile}`);
      }
    });

    // =========================================================================
    // 4. 主题色与自定义对比度
    // =========================================================================
    await group("theme", "主题色与自定义对比度", async () => {
      await click('.theme-swatch[data-accent="#a78bfa"]', 420);
      let root = await rootState();
      t.eq("星紫：--accent=#a78bfa", root.accent, "#a78bfa");
      t.eq("星紫：--accent-rgb=167, 139, 250", root.accentRgb, "167, 139, 250");
      t.eq("星紫：--accent-text 保持预设色", root.accentText, "#a78bfa");
      t.eq("星紫：localStorage musicx.theme", root.theme, { accent: "#a78bfa" });
      t.eq(
        "星紫：色块选中",
        await evaluate(`Array.from(document.querySelectorAll("#themeSwatches .theme-swatch.is-active")).map((item) => item.dataset.accent)`),
        ["#a78bfa"],
      );
      t.eq("星紫：hex 输入框同步", await evaluate(`document.getElementById("themeHexInput").value`), "#a78bfa");
      t.eq("星紫：颜色选择器同步", await evaluate(`document.getElementById("themeColorInput").value`), "#a78bfa");
      t.check("星紫：提示文本非空", (await evaluate(`window.__e2e.txt("#themeColorHint") || ""`)).length > 0, "提示为空");
      const primaryBg = await evaluate(`getComputedStyle(document.getElementById("btnExport")).backgroundColor`);
      t.eq("星紫：主按钮背景跟随主题", colorToHex(primaryBg), "#a78bfa");

      // hex 自定义 #ff8a3d
      await typeHex("#ff8a3d");
      root = await rootState();
      t.eq("hex #ff8a3d：--accent", root.accent, "#ff8a3d");
      t.eq("hex #ff8a3d：localStorage", root.theme, { accent: "#ff8a3d" });
      t.eq("hex #ff8a3d：--accent-text 保持", root.accentText, "#ff8a3d");
      t.eq(
        "hex #ff8a3d：无预设选中",
        await evaluate(`Array.from(document.querySelectorAll("#themeSwatches .theme-swatch.is-active")).map((item) => item.dataset.accent)`),
        [],
      );
      t.eq("hex #ff8a3d：hex 输入值保留", await evaluate(`document.getElementById("themeHexInput").value`), "#ff8a3d");
      t.eq("hex #ff8a3d：颜色选择器同步", await evaluate(`document.getElementById("themeColorInput").value`), "#ff8a3d");

      // 深色自定义：--accent-text 必须提亮到与 --panel 对比度 >= 4.5
      await typeHex("#1d4ed8");
      const dark = await evaluate(`(() => {
        const e = window.__e2e;
        const r = getComputedStyle(document.documentElement);
        const accentText = r.getPropertyValue("--accent-text").trim();
        const panel = r.getPropertyValue("--panel").trim();
        return {
          accent: r.getPropertyValue("--accent").trim(),
          accentText,
          panel,
          contrast: e.contrast(accentText, panel),
          hint: e.txt("#themeColorHint") || "",
        };
      })()`);
      t.eq("深色 #1d4ed8：--accent 保持", dark.accent, "#1d4ed8");
      t.check("深色 #1d4ed8：--accent-text 与 --panel 对比度 >= 4.5", dark.contrast >= 4.5, `accentText=${dark.accentText} panel=${dark.panel} contrast=${dark.contrast.toFixed(2)}`);
      t.check("深色 #1d4ed8：--accent-text 已提亮（不等于原色）", colorToHex(dark.accentText) !== "#1d4ed8", `accentText=${dark.accentText}`);
      t.check("深色 #1d4ed8：给出可读性提示", dark.hint.length > 0, "提示为空");

      // 3 位简写：输入中不生效，blur 后规范化并生效
      await evaluate(`(() => {
        const el = document.getElementById("themeHexInput");
        el.focus();
        el.value = "#a78";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await sleep(350);
      t.eq("3 位 hex 输入中不立即应用", (await rootState()).accent, "#1d4ed8");
      await blurHex();
      root = await rootState();
      t.eq("3 位 hex 失焦后规范化为 #aa7788", root.accent, "#aa7788");
      t.eq("3 位 hex 失焦后输入框规范化", await evaluate(`document.getElementById("themeHexInput").value`), "#aa7788");

      // 颜色选择器
      await setColor("#themeColorInput", "#60a5fa");
      await sleep(200);
      root = await rootState();
      t.eq("颜色选择器：--accent=#60a5fa", root.accent, "#60a5fa");
      t.eq("颜色选择器：预设蔚蓝选中", await evaluate(`Array.from(document.querySelectorAll("#themeSwatches .theme-swatch.is-active")).map((item) => item.dataset.accent)`), ["#60a5fa"]);
      t.eq("颜色选择器：localStorage", root.theme, { accent: "#60a5fa" });

      // 切回星紫
      await click('.theme-swatch[data-accent="#a78bfa"]', 400);
      root = await rootState();
      t.eq("切回星紫：--accent", root.accent, "#a78bfa");
      t.eq("切回星紫：--accent-text", root.accentText, "#a78bfa");
      t.eq(
        "切回星紫：输入框重新同步",
        await evaluate(`({ hex: document.getElementById("themeHexInput").value, color: document.getElementById("themeColorInput").value })`),
        { hex: "#a78bfa", color: "#a78bfa" },
      );
    });

    // =========================================================================
    // 5. 歌词预览样式（核心）
    // =========================================================================
    await group("lyrics-basic", "歌词预览样式（核心）", async () => {
      // 墨纸：浅色底不透明度下限
      await click('.lp-preset[data-lp-preset="paper"]', 480);
      let demo = await demoState();
      t.eq(
        "墨纸：预设选中",
        await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
        ["paper"],
      );
      t.eq("墨纸：演示背景 rgba(245, 239, 230, 0.97)", demo.bg, "rgba(245, 239, 230, 0.97)");
      t.eq("墨纸：当前句深色文字", colorToHex(demo.color), "#1f1c18");
      const paper = await evaluate(`(() => {
        const op = document.getElementById("lpOpacity");
        return { min: op.min, value: op.value, title: op.title || "" };
      })()`);
      t.eq("墨纸：不透明度下限抬到 94", paper.min, "94");
      t.check("墨纸：不透明度下限有说明", paper.title.length > 0, "缺少 title 说明");
      await setRange("#lpOpacity", "20");
      await sleep(300);
      demo = await demoState();
      t.eq("墨纸：设 20 被钳制到 94", await evaluate(`document.getElementById("lpOpacity").value`), "94");
      t.eq("墨纸：不透明度标签 94%", await evaluate(`window.__e2e.txt("#lpOpacityVal")`), "94%");
      t.eq("墨纸：背景 alpha=0.94", demo.vars.bgAlpha, "0.94");
      t.eq("墨纸：存储 opacity=0.94", (await rootState()).lyricsStyle.opacity, 0.94);

      // 霓虹
      await click('.lp-preset[data-lp-preset="neon"]', 480);
      demo = await demoState();
      let root = await rootState();
      t.eq(
        "霓虹：预设选中",
        await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
        ["neon"],
      );
      t.eq("霓虹：当前句字号 22px", demo.fontSize, "22px");
      t.eq("霓虹：当前句使用主题色", colorToHex(demo.color), "#a78bfa");
      t.eq("霓虹：演示居中对齐", demo.align, "center");
      t.eq("霓虹：演示背景 rgba(7, 11, 14, 0.92)", demo.bg, "rgba(7, 11, 14, 0.92)");
      t.check("霓虹：主题色光晕", demo.shadow.includes("167, 139, 250"), `shadow=${demo.shadow}`);
      const align = await evaluate(`(() => {
        const center = document.querySelector('#lpAlignGroup [data-lp-align="center"]');
        const left = document.querySelector('#lpAlignGroup [data-lp-align="left"]');
        return {
          active: center.classList.contains("is-active"),
          pressed: center.getAttribute("aria-pressed"),
          leftActive: left.classList.contains("is-active"),
          leftPressed: left.getAttribute("aria-pressed"),
        };
      })()`);
      t.check("对齐“中”按钮有选中样式 is-active", align.active && align.pressed === "true", fmt(align));
      t.check("对齐“左”按钮未选中", !align.leftActive && align.leftPressed === "false", fmt(align));
      t.eq("霓虹：存储 preset=neon", root.lyricsStyle.preset, "neon");
      t.eq("霓虹：存储 align=center", root.lyricsStyle.align, "center");
      t.eq("霓虹：存储 currentColor=accent", root.lyricsStyle.currentColor, "accent");
      t.eq("霓虹：存储 opacity=0.92", root.lyricsStyle.opacity, 0.92);
      if (v2Ready) {
        t.eq("霓虹：存储 width=420", root.lyricsStyle.width, 420);
        t.eq("霓虹：存储 showTitle=true", root.lyricsStyle.showTitle, true);
        t.eq("霓虹：#lpWidth 值 420", await evaluate(`document.getElementById("lpWidth").value`), "420");
        t.eq("霓虹：#lpWidthVal 420px", await evaluate(`window.__e2e.txt("#lpWidthVal")`), "420px");
      }

      // 显示下一句
      await setCheckbox("#lpShowNext", false);
      await sleep(300);
      demo = await demoState();
      t.eq("关闭显示下一句：--lp-next-display=none", demo.vars.nextDisplay, "none");
      t.eq("关闭显示下一句：演示下一句隐藏", demo.nextDisplay, "none");
      await setCheckbox("#lpShowNext", true);
      await sleep(300);
      demo = await demoState();
      t.check("恢复显示下一句：演示下一句可见", demo.nextDisplay !== "none", `display=${demo.nextDisplay}`);

      // 加粗
      await setCheckbox("#lpBold", false);
      await sleep(300);
      demo = await demoState();
      t.eq("取消加粗：--lp-weight=500", demo.vars.weight, "500");
      t.eq("取消加粗：当前句 font-weight=500", demo.fontWeight, "500");
      await setCheckbox("#lpBold", true);
      await sleep(300);
      demo = await demoState();
      t.eq("恢复加粗：--lp-weight=600", demo.vars.weight, "600");

      // 下一句颜色
      await setColor("#lpNextColor", "#00ff88");
      await sleep(250);
      demo = await demoState();
      t.eq("下一句颜色 #00ff88 生效", colorToHex(demo.nextColor), "#00ff88");
      await click('.lp-preset[data-lp-preset="neon"]', 380);

      // 当前句跟随主题色 / 自定义当前句颜色
      await setCheckbox("#lpCurrentAccent", false);
      await sleep(300);
      demo = await demoState();
      t.eq("取消跟随主题色：当前句回退默认文字色", colorToHex(demo.color), "#e6edf3");
      let colorState = await evaluate(`(() => { const el = document.getElementById("lpCurrentColor"); return { disabled: el.disabled, value: el.value }; })()`);
      t.check("取消跟随主题色：当前句颜色选择器可编辑", colorState.disabled === false, fmt(colorState));
      await setColor("#lpCurrentColor", "#ffcc00");
      await sleep(250);
      demo = await demoState();
      t.eq("当前句颜色 #ffcc00 生效", colorToHex(demo.color), "#ffcc00");
      await click('.lp-preset[data-lp-preset="neon"]', 380);
      colorState = await evaluate(`(() => { const el = document.getElementById("lpCurrentColor"); return { disabled: el.disabled, checked: document.getElementById("lpCurrentAccent").checked }; })()`);
      t.check("恢复霓虹：当前句重新跟随主题色", colorState.checked === true && colorState.disabled === true, fmt(colorState));

      // 背景颜色
      await setColor("#lpBgColor", "#101820");
      await sleep(250);
      demo = await demoState();
      t.eq("背景颜色 #101820：--lp-bg-rgb", demo.vars.bgRgb, "16, 24, 32");
      t.check("背景颜色 #101820：演示背景更新", demo.bg.includes("16, 24, 32"), `bg=${demo.bg}`);
      await click('.lp-preset[data-lp-preset="neon"]', 380);

      // 字号
      await setRange("#lpCurrentSize", "26");
      await sleep(300);
      demo = await demoState();
      t.eq("当前句字号 26 → 26px", demo.fontSize, "26px");
      t.eq("当前句字号标签 26px", await evaluate(`window.__e2e.txt("#lpCurrentSizeVal")`), "26px");
      await setRange("#lpNextSize", "16");
      await sleep(300);
      demo = await demoState();
      t.eq("下一句字号 16 → 16px", demo.nextFontSize, "16px");

      // 定格核心状态：当前句 24 / 下一句 16 / 居中 / 自定义
      await setRange("#lpCurrentSize", "24");
      await sleep(250);
      await click('#lpAlignGroup [data-lp-align="center"]', 320);
      demo = await demoState();
      root = await rootState();
      t.eq("自定义歌词样式：preset=custom", root.lyricsStyle.preset, "custom");
      t.eq("自定义歌词样式：currentSize=24", root.lyricsStyle.currentSize, 24);
      t.eq("自定义歌词样式：nextSize=16", root.lyricsStyle.nextSize, 16);
      t.eq("自定义歌词样式：align=center", root.lyricsStyle.align, "center");
      t.eq("自定义歌词样式：当前句字号 24px", demo.fontSize, "24px");
      t.check("自定义歌词样式：出现“自定义”标记", await evaluate(`!!document.querySelector(".lp-preset-custom.is-active")`), "缺少自定义标记");
    });

    // =========================================================================
    // 6. 歌词浮窗 v2：宽度 / 标题栏 / 位置 / 锁定 / 歌词轨 / 拖动
    // =========================================================================
    await group(
      "lyrics-v2",
      "歌词浮窗宽度/标题栏/位置/锁定/拖动",
      async () => {
        // 宽度 480
        await setRange("#lpWidth", "480");
        await sleep(400);
        let demo = await demoState();
        t.eq("#lpWidth：演示 --lp-width=480px", demo.vars.width, "480px");
        t.eq("#lpWidth：浮窗 --lp-width=480px", demo.previewVars.width, "480px");
        t.eq("#lpWidth：标签 480px", await evaluate(`window.__e2e.txt("#lpWidthVal")`), "480px");
        t.approx("#lpWidth：演示实际宽度 480px", demo.demoWidth, 480, 2);
        let root = await rootState();
        t.eq("#lpWidth：存储 width=480", root.lyricsStyle.width, 480);

        // 不透明度 60
        await setRange("#lpOpacity", "60");
        await sleep(400);
        demo = await demoState();
        t.eq("不透明度 60：演示 --lp-bg-alpha=0.6", demo.vars.bgAlpha, "0.6");
        t.eq("不透明度 60：浮窗 --lp-bg-alpha=0.6", demo.previewVars.bgAlpha, "0.6");
        t.eq("不透明度 60：演示背景 rgba(7, 11, 14, 0.6)", demo.bg, "rgba(7, 11, 14, 0.6)");
        t.eq("不透明度 60：标签 60%", await evaluate(`window.__e2e.txt("#lpOpacityVal")`), "60%");
        root = await rootState();
        t.eq("不透明度 60：存储 opacity=0.6", root.lyricsStyle.opacity, 0.6);

        // 取消显示标题栏 → .lp-headless
        await setCheckbox("#lpShowTitle", false);
        await sleep(400);
        demo = await demoState();
        t.check("隐藏标题栏：演示区加 .lp-headless", demo.demoHeadless, "演示区缺少 lp-headless");
        t.check("隐藏标题栏：浮窗加 .lp-headless", demo.previewHeadless, "浮窗缺少 lp-headless");
        t.eq("隐藏标题栏：演示标题栏 display=none", demo.headDisplay, "none");
        t.eq("隐藏标题栏：浮窗标题栏 display=none", demo.previewHandleDisplay, "none");
        root = await rootState();
        t.eq("隐藏标题栏：存储 showTitle=false", root.lyricsStyle.showTitle, false);
        t.eq("隐藏标题栏：复选框未勾选", await evaluate(`document.getElementById("lpShowTitle").checked`), false);

        // 对齐“中”
        await click('#lpAlignGroup [data-lp-align="center"]', 320);
        demo = await demoState();
        t.eq("对齐中：演示 text-align=center", demo.align, "center");
        t.eq("对齐中：浮窗 --lp-align=center", demo.previewVars.align, "center");

        // 位置快捷定位（点击后面板仍开、浮窗在遮罩下可见）
        const positionRules = [
          ["bottom-left", "左下", (r, vw, vh) => r.left >= 8 && r.left <= 60 && r.bottom >= vh - 140 && r.bottom <= vh - 32],
          ["top-center", "顶部居中", (r, vw, vh) => r.top >= 80 && r.top <= 130 && Math.abs((r.left + r.right) / 2 - vw / 2) <= 3],
          ["center", "居中", (r, vw, vh) => Math.abs((r.left + r.right) / 2 - vw / 2) <= 3 && Math.abs((r.top + r.bottom) / 2 - vh / 2) <= 3],
          ["bottom-right", "右下", (r, vw, vh) => vw - r.right >= 8 && vw - r.right <= 60 && r.bottom >= vh - 140 && r.bottom <= vh - 32],
          ["bottom-center", "底部居中", (r, vw, vh) => r.bottom >= vh - 140 && r.bottom <= vh - 32 && Math.abs((r.left + r.right) / 2 - vw / 2) <= 3],
        ];
        for (const [position, label, predicate] of positionRules) {
          await click(`[data-lp-position="${position}"]`, 480);
          const pos = await previewPos();
          const viewport = { width: 1280, height: 720 };
          t.check(`位置“${label}”：浮窗显示`, !pos.hidden, "浮窗仍隐藏");
          t.check(`位置“${label}”：坐标区域正确且在视口内`, !!pos.rect && fitsViewport(pos.rect, viewport) && predicate(pos.rect, viewport.width, viewport.height), fmt(pos.rect));
        }
        // 定格 bottom-left
        await click('[data-lp-position="bottom-left"]', 480);
        let pos = await previewPos();

        // 锁定：先确认初始 false，再开关一次（锁定拖动在面板关闭后验证）
        t.eq("锁定初始 dataset.locked=false", pos.locked, "false");
        await setCheckbox("#lpLock", true);
        await sleep(350);
        pos = await previewPos();
        t.eq("勾选锁定：dataset.locked=true", pos.locked, "true");
        root = await rootState();
        t.eq("勾选锁定：存储 locked=true", root.lyricsPreview && root.lyricsPreview.locked, true);
        await setCheckbox("#lpLock", false);
        await sleep(350);
        pos = await previewPos();
        t.check("取消锁定：dataset.locked 非 true", pos.locked !== "true", `locked=${pos.locked}`);

        // 预览歌词轨
        const laneOptions = await evaluate(`Array.from(document.getElementById("lpLaneKind").options).map((item) => item.value)`);
        t.eq("预览歌词轨 6 个选项", laneOptions, LANE_KINDS);
        await setRange("#lpLaneKind", "translation");
        await sleep(350);
        pos = await previewPos();
        t.eq("选择翻译轨：dataset.laneKind=translation", pos.laneKind, "translation");
        root = await rootState();
        t.eq("选择翻译轨：存储 laneKind=translation", root.lyricsPreview && root.lyricsPreview.laneKind, "translation");
        await setRange("#lpLaneKind", "original");
        await sleep(300);
        pos = await previewPos();
        t.eq("选择原文轨：dataset.laneKind=original", pos.laneKind, "original");
        await setRange("#lpLaneKind", "translation");
        await sleep(350);

        // 浮窗样式（面板仍开着，浮窗在遮罩下）
        const floating = await evaluate(`(() => {
          const e = window.__e2e;
          const box = document.getElementById("lyricsPreview");
          const cur = document.getElementById("lyricsPreviewCurrent");
          const r = box.getBoundingClientRect();
          return {
            hidden: box.classList.contains("hidden"),
            width: Math.round(r.width),
            fontSize: getComputedStyle(cur).fontSize,
            color: getComputedStyle(cur).color,
            align: getComputedStyle(box).textAlign,
            bg: getComputedStyle(box).backgroundColor,
            headless: box.classList.contains("lp-headless"),
            handleDisplay: getComputedStyle(document.getElementById("lyricsPreviewHandle")).display,
            title: e.txt("#lyricsPreviewTitle"),
            laneKind: box.dataset.laneKind,
            locked: box.dataset.locked,
          };
        })()`);
        t.check("浮窗在遮罩下可见", !floating.hidden, "浮窗隐藏");
        t.approx("浮窗宽度 480px", floating.width, 480, 2);
        t.eq("浮窗当前句字号 24px", floating.fontSize, "24px");
        t.eq("浮窗当前句颜色=主题色", colorToHex(floating.color), "#a78bfa");
        t.eq("浮窗对齐 center", floating.align, "center");
        t.eq("浮窗背景 rgba(7, 11, 14, 0.6)", floating.bg, "rgba(7, 11, 14, 0.6)");
        t.check("浮窗带 .lp-headless", floating.headless, "缺少 lp-headless");
        t.eq("浮窗标题栏隐藏", floating.handleDisplay, "none");
        const previewTitlePrefix = await tr("歌词预览");
        t.check(
          "浮窗标题含“歌词预览”与项目名",
          typeof floating.title === "string" && floating.title.startsWith(previewTitlePrefix) && floating.title.includes("未命名项目"),
          `title=${floating.title}`,
        );

        // 在桌面预览中查看：面板关闭，浮窗留在原位
        const beforeShow = await previewPos();
        await click("#btnLyricsStyleShow", 550);
        let d = await dialogState();
        t.check("“在桌面预览中查看”：面板关闭", !d.visible, "面板仍可见");
        let afterShow = await previewPos();
        t.check("“在桌面预览中查看”：浮窗可见", !afterShow.hidden, "浮窗隐藏");
        t.eq("“在桌面预览中查看”：浮窗位置保持", [afterShow.x, afterShow.y], [beforeShow.x, beforeShow.y]);

        // A. 隐藏标题栏（当前 showTitle=false → .lp-headless）：从内容区拖动
        const headlessStart = await previewPos();
        await dragFrom("#lyricsPreviewCurrent", 50, -40, { xRatio: 0.5, yRatio: 0.5 });
        const headlessEnd = await previewPos();
        t.check(
          "隐藏标题栏后从内容区拖动：浮窗移动",
          Math.abs((headlessEnd.x - headlessStart.x) - 50) <= 3 && Math.abs((headlessEnd.y - headlessStart.y) + 40) <= 3,
          `from=(${headlessStart.x},${headlessStart.y}) to=(${headlessEnd.x},${headlessEnd.y})`,
        );
        t.check("内容区拖动后浮窗仍在视口内", fitsViewport(headlessEnd.rect, { width: 1280, height: 720 }), fmt(headlessEnd.rect));

        // B. 临时重新显示标题栏，验证从 #lyricsPreviewHandle 拖动
        await openAppearance();
        await sleep(300);
        t.eq("重新打开面板：显示标题栏仍未勾选", await evaluate(`document.getElementById("lpShowTitle").checked`), false);
        await setCheckbox("#lpShowTitle", true);
        await closeAppearance();
        await sleep(480);
        const handleMode = await evaluate(`(() => {
          const box = document.getElementById("lyricsPreview");
          const handle = document.getElementById("lyricsPreviewHandle");
          return { headless: box.classList.contains("lp-headless"), handleDisplay: getComputedStyle(handle).display };
        })()`);
        t.check("重新显示标题栏：浮窗移除 .lp-headless 且标题栏可见", handleMode.headless === false && handleMode.handleDisplay !== "none", fmt(handleMode));
        const handleStart = await previewPos();
        await dragFrom("#lyricsPreviewHandle", 60, -80, { xRatio: 0.3, yRatio: 0.5 });
        const handleEnd = await previewPos();
        t.check(
          "拖动（未锁定）：从标题栏拖拽移动浮窗",
          Math.abs((handleEnd.x - handleStart.x) - 60) <= 3 && Math.abs((handleEnd.y - handleStart.y) + 80) <= 3,
          `from=(${handleStart.x},${handleStart.y}) to=(${handleEnd.x},${handleEnd.y})`,
        );
        t.check("标题栏拖动后浮窗仍在视口内", fitsViewport(handleEnd.rect, { width: 1280, height: 720 }), fmt(handleEnd.rect));

        // C. 重新隐藏标题栏 + 勾选锁定 → 关闭面板 → 拖动应被忽略
        await openAppearance();
        await sleep(300);
        t.eq("重新打开面板：锁定未勾选", await evaluate(`document.getElementById("lpLock").checked`), false);
        await setCheckbox("#lpShowTitle", false);
        await setCheckbox("#lpLock", true);
        await sleep(400);
        pos = await previewPos();
        t.eq("勾选锁定：dataset.locked=true（拖动前）", pos.locked, "true");
        t.check("重新隐藏标题栏：浮窗恢复 .lp-headless", await evaluate(`document.getElementById("lyricsPreview").classList.contains("lp-headless")`), "缺少 lp-headless");
        await closeAppearance();
        await sleep(480);
        d = await dialogState();
        t.check("锁定后关闭面板", !d.visible, "面板仍可见");
        const lockedBefore = await previewPos();
        await dragFrom("#lyricsPreviewCurrent", 40, 40, { xRatio: 0.5, yRatio: 0.5 });
        const lockedAfter = await previewPos();
        t.check(
          "锁定后拖动：浮窗位置不变",
          lockedAfter.x === lockedBefore.x && lockedAfter.y === lockedBefore.y,
          `before=(${lockedBefore.x},${lockedBefore.y}) after=(${lockedAfter.x},${lockedAfter.y})`,
        );
        t.check("锁定后拖动：浮窗仍在原视口内", fitsViewport(lockedAfter.rect, { width: 1280, height: 720 }), fmt(lockedAfter.rect));

        // 重新打开面板确认锁定/标题栏回显，然后关闭（保持预览可见）
        await openAppearance();
        await sleep(300);
        t.eq("重新打开面板：锁定已勾选", await evaluate(`document.getElementById("lpLock").checked`), true);
        t.eq("重新打开面板：显示标题栏仍未勾选", await evaluate(`document.getElementById("lpShowTitle").checked`), false);
        await closeAppearance();
        await sleep(450);

        // 关闭浮窗按钮 → 隐藏；顶栏“预览”重新显示并保留位置/锁定
        const lockedPos = await previewPos();
        await click("#btnLyricsPreviewClose", 420);
        const closed = await previewPos();
        t.check("浮窗关闭按钮：浮窗隐藏", closed.hidden, "浮窗仍可见");
        root = await rootState();
        t.eq("浮窗关闭按钮：存储 visible=false", root.lyricsPreview && root.lyricsPreview.visible, false);
        t.eq("浮窗关闭按钮：位置/锁定/歌词轨保留", [root.lyricsPreview.x, root.lyricsPreview.y, root.lyricsPreview.locked, root.lyricsPreview.laneKind], [lockedPos.x, lockedPos.y, true, "translation"]);

        await click("#btnLyricsWindow", 480);
        const reopened = await previewPos();
        t.check("顶栏“预览”重新显示浮窗", !reopened.hidden, "浮窗隐藏");
        t.eq("重新显示：位置保留", [reopened.x, reopened.y], [lockedPos.x, lockedPos.y]);
        t.eq("重新显示：锁定保留", reopened.locked, "true");
        root = await rootState();
        t.eq("重新显示：存储 visible=true", root.lyricsPreview && root.lyricsPreview.visible, true);
        t.eq("musicx.lyricsPreview 字段", Object.keys(root.lyricsPreview || {}).sort(), ["laneKind", "locked", "visible", "x", "y"]);
      },
      { needs: ["lpWidth", "lpShowTitle", "lpLock", "lpLaneKind", "lpPositionGroup", "lyricsPreview"], app: true },
    );

    // =========================================================================
    // 7. 界面密度与减少动效
    // =========================================================================
    await group(
      "ui-prefs",
      "界面密度与减少动效",
      async () => {
        await openAppearance();
        await sleep(450);
        const beforeCompact = await topbarState();
        await click('#uiDensityGroup [data-density="compact"]', 650);
        let root = await rootState();
        t.eq("切换紧凑密度：html[data-density]=compact", root.density, "compact");
        t.eq("切换紧凑密度：存储 uiPrefs", root.uiPrefs, { density: "compact", reduceMotion: false });
        const density = await evaluate(`(() => {
          const compact = document.querySelector('#uiDensityGroup [data-density="compact"]');
          const comfortable = document.querySelector('#uiDensityGroup [data-density="comfortable"]');
          return {
            compactActive: compact.classList.contains("is-active"),
            compactPressed: compact.getAttribute("aria-pressed"),
            comfortableActive: comfortable.classList.contains("is-active"),
            comfortablePressed: comfortable.getAttribute("aria-pressed"),
          };
        })()`);
        t.check("紧凑密度按钮选中且 aria-pressed=true", density.compactActive && density.compactPressed === "true", fmt(density));
        t.check("舒适密度按钮取消选中", !density.comfortableActive && density.comfortablePressed === "false", fmt(density));
        const afterCompact = await topbarState();
        t.check(
          "紧凑密度：顶栏变矮",
          afterCompact && beforeCompact && afterCompact.main.height < beforeCompact.main.height,
          `before=${beforeCompact && beforeCompact.main.height} after=${afterCompact && afterCompact.main.height}`,
        );

        await setCheckbox("#uiReduceMotion", true);
        await sleep(450);
        root = await rootState();
        t.eq("开启减少动效：html[data-motion]=reduce", root.motion, "reduce");
        t.eq("开启减少动效：存储 uiPrefs", root.uiPrefs, { density: "compact", reduceMotion: true });
        const motion = await evaluate(`(() => {
          const btn = document.getElementById("btnAppearance");
          const cs = getComputedStyle(btn);
          return {
            checked: document.getElementById("uiReduceMotion").checked,
            transitionDuration: cs.transitionDuration,
            animationDuration: cs.animationDuration,
          };
        })()`);
        t.eq("减少动效：复选框勾选", motion.checked, true);
        t.check(
          "减少动效：过渡/动画时长被压到接近 0",
          parseFloat(motion.transitionDuration) <= 0.01 && parseFloat(motion.animationDuration) <= 0.01,
          fmt(motion),
        );
      },
      { needs: ["uiDensityGroup", "uiReduceMotion"] },
    );

    // =========================================================================
    // 8. 刷新后持久化
    // =========================================================================
    await group("persistence", "刷新后持久化", async () => {
      const beforePreview = await previewPos();
      await send("Page.reload", { ignoreCache: false });
      await sleep(600);
      await waitForBoot();
      await sleep(800);
      const root = await rootState();
      const demo = await demoState();
      const pv = await previewPos();

      t.eq("刷新后：主题色保持 #a78bfa", root.accent, "#a78bfa");
      t.eq("刷新后：主题 localStorage", root.theme, { accent: "#a78bfa" });
      t.eq("刷新后：歌词样式存储 preset=custom", root.lyricsStyle.preset, "custom");
      t.eq("刷新后：歌词样式存储 currentSize=24", root.lyricsStyle.currentSize, 24);
      t.eq("刷新后：歌词样式存储 nextSize=16", root.lyricsStyle.nextSize, 16);
      t.eq("刷新后：歌词样式存储 align=center", root.lyricsStyle.align, "center");
      t.eq("刷新后：歌词样式存储 currentColor=accent", root.lyricsStyle.currentColor, "accent");
      t.eq("刷新后：演示当前句字号 24px", demo.fontSize, "24px");
      t.eq("刷新后：演示居中对齐", demo.align, "center");
      t.eq("刷新后：演示当前句使用主题色", colorToHex(demo.color), "#a78bfa");

      if (v2Ready) {
        t.eq("刷新后：密度保持 compact", root.density, "compact");
        t.eq("刷新后：动效保持 reduce", root.motion, "reduce");
        t.eq("刷新后：UI 偏好存储", root.uiPrefs, { density: "compact", reduceMotion: true });
        t.eq("刷新后：歌词样式存储 width=480", root.lyricsStyle.width, 480);
        t.eq("刷新后：歌词样式存储 showTitle=false", root.lyricsStyle.showTitle, false);
        t.eq("刷新后：歌词样式存储 opacity=0.6", root.lyricsStyle.opacity, 0.6);
        t.check("刷新后：演示区 .lp-headless", demo.demoHeadless, "演示区缺少 lp-headless");
        t.eq("刷新后：演示区 --lp-width=480px", demo.vars.width, "480px");
        t.check("刷新后：浮窗仍可见", !pv.hidden, "浮窗隐藏");
        t.eq("刷新后：浮窗位置保持", [pv.x, pv.y], [beforePreview.x, beforePreview.y]);
        t.eq("刷新后：浮窗 dataset.locked=true", pv.locked, "true");
        t.eq("刷新后：浮窗 dataset.laneKind=translation", pv.laneKind, "translation");
        t.check("刷新后：浮窗 .lp-headless", demo.previewHeadless, "浮窗缺少 lp-headless");
        t.eq("刷新后：浮窗 --lp-width=480px", demo.previewVars.width, "480px");
        t.eq("刷新后：浮窗标题栏隐藏", demo.previewHandleDisplay, "none");
        t.approx("刷新后：浮窗宽度 480px", pv.rect && pv.rect.width, 480, 2);
        t.eq("刷新后：musicx.lyricsPreview.x/y", [root.lyricsPreview && root.lyricsPreview.x, root.lyricsPreview && root.lyricsPreview.y], [beforePreview.x, beforePreview.y]);
        t.eq("刷新后：musicx.lyricsPreview.visible/locked/laneKind", [root.lyricsPreview && root.lyricsPreview.visible, root.lyricsPreview && root.lyricsPreview.locked, root.lyricsPreview && root.lyricsPreview.laneKind], [true, true, "translation"]);

        // 打开面板回显
        await openAppearance();
        await sleep(500);
        const controls = await evaluate(`(() => {
          const g = (id) => document.getElementById(id);
          const e = window.__e2e;
          return {
            activeSwatch: document.querySelector("#themeSwatches .theme-swatch.is-active")?.dataset.accent,
            width: g("lpWidth").value,
            widthLabel: e.txt("#lpWidthVal"),
            showTitle: g("lpShowTitle").checked,
            opacity: g("lpOpacity").value,
            opacityLabel: e.txt("#lpOpacityVal"),
            align: document.querySelector("#lpAlignGroup .chip.is-active")?.dataset.lpAlign,
            lane: g("lpLaneKind").value,
            lock: g("lpLock").checked,
            density: document.querySelector("#uiDensityGroup .chip.is-active")?.dataset.density,
            reduceMotion: g("uiReduceMotion").checked,
            trackFollow: g("trackFollow").checked,
            demoHeadless: g("lyricsStyleDemo").classList.contains("lp-headless"),
          };
        })()`);
        t.eq("刷新后回显：主题色块", controls.activeSwatch, "#a78bfa");
        t.eq("刷新后回显：浮窗宽度 480", [controls.width, controls.widthLabel], ["480", "480px"]);
        t.eq("刷新后回显：显示标题栏未勾选", controls.showTitle, false);
        t.eq("刷新后回显：不透明度 60", [controls.opacity, controls.opacityLabel], ["60", "60%"]);
        t.eq("刷新后回显：对齐中", controls.align, "center");
        t.eq("刷新后回显：歌词轨 translation", controls.lane, "translation");
        t.eq("刷新后回显：锁定已勾选", controls.lock, true);
        t.eq("刷新后回显：密度 compact", controls.density, "compact");
        t.eq("刷新后回显：减少动效已勾选", controls.reduceMotion, true);
        t.eq("刷新后回显：轨道跟随未勾选", controls.trackFollow, false);
        t.check("刷新后回显：演示区仍 .lp-headless", controls.demoHeadless, "缺少 lp-headless");
        await closeAppearance();
        await sleep(400);

        // 关闭浮窗（保留位置/锁定）
        await click("#btnLyricsPreviewClose", 420);
        const pvClosed = await previewPos();
        t.check("刷新后关闭浮窗：隐藏", pvClosed.hidden, "浮窗仍可见");
        const rootClosed = await rootState();
        t.eq("刷新后关闭浮窗：存储 visible=false", rootClosed.lyricsPreview && rootClosed.lyricsPreview.visible, false);
        t.eq("刷新后关闭浮窗：位置/锁定保留", [rootClosed.lyricsPreview && rootClosed.lyricsPreview.x, rootClosed.lyricsPreview && rootClosed.lyricsPreview.y, rootClosed.lyricsPreview && rootClosed.lyricsPreview.locked], [beforePreview.x, beforePreview.y, true]);
      }
    });

    // =========================================================================
    // 9. 方案：内置 / 保存 / 应用 / 删除 / 导出 / 导入
    // =========================================================================
    await group(
      "schemes",
      "内置方案/我的方案/导入导出",
      async () => {
        await openAppearance();
        await sleep(480);
        const builtin = await evaluate(`Array.from(document.querySelectorAll("#schemeList [data-scheme-id]")).map((item) => item.dataset.schemeId)`);
        t.eq("内置方案 6 个且顺序正确", builtin, SCHEME_IDS);
        t.eq("初始没有已保存方案", await evaluate(`document.querySelectorAll("#savedSchemes .scheme-saved").length`), 0);

        // 内置方案只改 accent + 歌词预设，不动密度与轨道跟随
        await click('[data-scheme-id="midnight"]', 650);
        let root = await rootState();
        t.eq("内置方案·星夜霓虹：--accent=#a78bfa", root.accent, "#a78bfa");
        t.eq(
          "内置方案·星夜霓虹：歌词预设 neon",
          await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
          ["neon"],
        );
        t.eq("内置方案：演示当前句使用主题色", colorToHex((await demoState()).color), "#a78bfa");
        t.eq("内置方案：密度保持 compact", root.density, "compact");
        t.eq("内置方案：减少动效保持", root.motion, "reduce");
        t.eq("内置方案：轨道跟随保持关闭", await evaluate(`document.getElementById("trackFollow").checked`), false);
        t.check("内置方案：提示非空", (await evaluate(`window.__e2e.txt("#appearanceSchemeHint") || ""`)).length > 0, "提示为空");

        // 保存当前为方案
        await setText("#schemeNameInput", "我的测试方案");
        await click("#btnSchemeSave", 500);
        root = await rootState();
        t.eq("保存方案：数量 1", Array.isArray(root.schemes) ? root.schemes.length : -1, 1);
        const saved1 = (root.schemes && root.schemes[0]) || {};
        t.eq("保存方案：名称", saved1.name, "我的测试方案");
        t.eq("保存方案：accent", saved1.accent, "#a78bfa");
        t.eq("保存方案：歌词预设", saved1.lyricsPreviewStyle && saved1.lyricsPreviewStyle.preset, "neon");
        t.eq("保存方案：uiPrefs", saved1.uiPrefs, { density: "compact", reduceMotion: true });
        t.eq("保存方案：trackFollow", saved1.trackFollow, false);
        t.eq("保存方案：已保存列表渲染 1 项", await evaluate(`document.querySelectorAll("#savedSchemes .scheme-saved").length`), 1);
        t.check("保存方案：应用按钮存在", await evaluate(`!!document.querySelector('[data-saved-scheme="${saved1.id}"]')`), "缺少应用按钮");
        t.check("保存方案：删除按钮存在", await evaluate(`!!document.querySelector('[data-scheme-delete="${saved1.id}"]')`), "缺少删除按钮");
        t.eq("保存方案：名称输入框清空", await evaluate(`document.getElementById("schemeNameInput").value`), "");
        t.check("保存方案：提示非空", (await evaluate(`window.__e2e.txt("#appearanceSchemeHint") || ""`)).length > 0, "提示为空");

        // 空名称自动命名“我的方案 N”，再删除
        await click("#btnSchemeSave", 450);
        root = await rootState();
        t.eq("空名称自动命名：数量 2", Array.isArray(root.schemes) ? root.schemes.length : -1, 2);
        t.eq("空名称自动命名：我的方案 2", root.schemes && root.schemes[1] && root.schemes[1].name, "我的方案 2");
        const autoId = root.schemes && root.schemes[1] && root.schemes[1].id;
        await click(`[data-scheme-delete="${autoId}"]`, 450);
        root = await rootState();
        t.eq("删除方案：数量回到 1", Array.isArray(root.schemes) ? root.schemes.length : -1, 1);
        t.eq("删除方案：列表剩 1 项", await evaluate(`document.querySelectorAll("#savedSchemes .scheme-saved").length`), 1);
        t.check("删除方案：提示非空", (await evaluate(`window.__e2e.txt("#appearanceSchemeHint") || ""`)).length > 0, "提示为空");

        // 应用已保存方案：恢复 accent / 歌词 / 密度 / 轨道跟随四项
        await click('[data-scheme-id="warm-paper"]', 600);
        await click('#uiDensityGroup [data-density="comfortable"]', 450);
        await setCheckbox("#uiReduceMotion", false);
        await sleep(400);
        const changed = await rootState();
        t.eq("应用已存方案前：状态已改变", [changed.accent, changed.density, changed.motion], ["#fb923c", "comfortable", "auto"]);
        await click(`[data-saved-scheme="${saved1.id}"]`, 700);
        root = await rootState();
        t.eq("应用已存方案：恢复 accent", root.accent, "#a78bfa");
        t.eq(
          "应用已存方案：恢复歌词预设 neon",
          await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
          ["neon"],
        );
        t.eq("应用已存方案：恢复密度 compact", root.density, "compact");
        t.eq("应用已存方案：恢复减少动效", root.motion, "reduce");
        t.eq("应用已存方案：存储 uiPrefs", root.uiPrefs, { density: "compact", reduceMotion: true });
        t.eq("应用已存方案：轨道跟随关闭", await evaluate(`document.getElementById("trackFollow").checked`), false);
        t.check("应用已存方案：提示非空", (await evaluate(`window.__e2e.txt("#appearanceSchemeHint") || ""`)).length > 0, "提示为空");

        // 导出：拦截 Blob + 下载锚点，验证下载文件名与 JSON 内容
        await evaluate(`(() => {
          window.__e2eExport = null;
          window.__e2eLastBlob = null;
          if (!window.__e2eHooked) {
            window.__e2eHooked = true;
            window.__e2eOrigCreate = URL.createObjectURL.bind(URL);
            URL.createObjectURL = (blob) => { window.__e2eLastBlob = blob; return window.__e2eOrigCreate(blob); };
            const origClick = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () {
              if (this.download) { window.__e2eExport = { download: this.download, href: String(this.href || "") }; return; }
              return origClick.call(this);
            };
          }
          return true;
        })()`);
        await click("#btnAppearanceExport", 550);
        const exported = await evaluate(`(async () => {
          const info = window.__e2eExport;
          let text = null;
          if (window.__e2eLastBlob && typeof window.__e2eLastBlob.text === "function") text = await window.__e2eLastBlob.text();
          return { info, text, hint: window.__e2e.txt("#appearanceSchemeHint") || "" };
        })()`);
        t.check("导出外观：触发下载 musicx-appearance.json", exported.info && exported.info.download === "musicx-appearance.json", fmt(exported.info));
        let payload = null;
        try {
          payload = JSON.parse(exported.text);
        } catch (error) {
          /* invalid */
        }
        t.check("导出外观：文件是有效 JSON", !!payload, `text=${fmt(exported.text)}`);
        if (payload) {
          t.eq("导出外观：app/version", [payload.app, payload.version], ["Musicx", 1]);
          t.eq("导出外观：accent", payload.accent, "#a78bfa");
          t.eq("导出外观：lyricsPreviewStyle.preset", payload.lyricsPreviewStyle && payload.lyricsPreviewStyle.preset, "neon");
          t.eq("导出外观：uiPrefs", payload.uiPrefs, { density: "compact", reduceMotion: true });
          t.eq("导出外观：trackFollow", payload.trackFollow, false);
        }
        t.check("导出外观：提示非空", exported.hint.length > 0, "提示为空");

        // 导入：通过 CDP 给隐藏 file input 设置文件
        const importPayload = {
          app: "Musicx",
          version: 1,
          accent: "#fb923c",
          lyricsPreviewStyle: {
            preset: "paper",
            currentSize: 22,
            nextSize: 14,
            align: "left",
            bold: true,
            showNext: true,
            currentColor: "auto",
            nextColor: "auto",
            background: "#f5efe6",
            opacity: 0.97,
            width: 380,
            showTitle: true,
          },
          uiPrefs: { density: "comfortable", reduceMotion: false },
          trackFollow: false,
        };
        writeFileSync(importPath, JSON.stringify(importPayload, null, 2), "utf8");
        const doc = await send("DOM.getDocument", { depth: 1 });
        const inputNode = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#appearanceImportFile" });
        if (!inputNode || !inputNode.nodeId) throw new Error("找不到 #appearanceImportFile 节点");
        await send("DOM.setFileInputFiles", { files: [importPath], nodeId: inputNode.nodeId });
        await sleep(1000);
        root = await rootState();
        t.eq("导入外观：--accent=#fb923c", root.accent, "#fb923c");
        t.eq("导入外观：存储主题", root.theme, { accent: "#fb923c" });
        t.eq(
          "导入外观：歌词预设 paper",
          await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
          ["paper"],
        );
        t.eq("导入外观：密度 comfortable", root.density, "comfortable");
        t.eq("导入外观：动效 auto", root.motion, "auto");
        t.eq("导入外观：存储 uiPrefs", root.uiPrefs, { density: "comfortable", reduceMotion: false });
        t.eq("导入外观：浮窗宽度 380", root.lyricsStyle.width, 380);
        t.eq("导入外观：显示标题栏恢复", root.lyricsStyle.showTitle, true);
        t.check("导入外观：提示非空", (await evaluate(`window.__e2e.txt("#appearanceSchemeHint") || ""`)).length > 0, "提示为空");

        // 无效导入：错误提示 + 状态不变
        writeFileSync(badImportPath, JSON.stringify({ app: "OtherApp", version: 1, accent: "#ffffff" }), "utf8");
        await send("DOM.setFileInputFiles", { files: [badImportPath], nodeId: inputNode.nodeId });
        await sleep(900);
        const bad = await evaluate(`(() => {
          const hint = document.getElementById("appearanceSchemeHint");
          return { text: hint.textContent.trim(), isError: hint.classList.contains("is-error") };
        })()`);
        t.check("无效导入：提示为错误状态", bad.isError === true && bad.text.length > 0, fmt(bad));
        root = await rootState();
        t.eq("无效导入：主题色保持 #fb923c", root.accent, "#fb923c");
        t.eq(
          "无效导入：歌词预设保持 paper",
          await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
          ["paper"],
        );
        t.eq("无效导入：已保存方案仍为 1 个", Array.isArray(root.schemes) ? root.schemes.length : -1, 1);
      },
      {
        needs: [
          "schemeList",
          "savedSchemes",
          "schemeNameInput",
          "btnSchemeSave",
          "btnAppearanceExport",
          "btnAppearanceImport",
          "appearanceImportFile",
          "appearanceSchemeHint",
        ],
      },
    );

    // =========================================================================
    // 10. 快捷键与旧弹窗 Esc
    // =========================================================================
    await group(
      "shortcuts",
      "快捷键与旧弹窗 Esc",
      async () => {
        let d = await dialogState();
        if (d.visible) {
          await closeAppearance();
          await sleep(420);
        }
        d = await dialogState();
        t.check("快捷键前弹窗已关闭", !d.visible, "弹窗仍可见");
        t.eq("关闭后焦点归还 #btnAppearance", d.activeId, "btnAppearance");

        // Ctrl+, 打开外观
        await blurActive();
        await pressKey("Comma", 2);
        await sleep(450);
        d = await dialogState();
        t.check("Ctrl+, 打开外观弹窗", d.visible, "弹窗没有打开");
        t.check("Ctrl+, 焦点进入弹窗", d.activeInDialog, `active=${d.activeId}`);
        t.eq("Ctrl+, 只打开一个弹窗", d.visibleModals, ["appearanceDialog"]);
        await pressKey("Comma", 2);
        await sleep(400);
        d = await dialogState();
        t.check("Ctrl+, 重复按下不重复打开也不关闭", d.visible && d.visibleModals.length === 1, `visible=${d.visible} modals=${fmt(d.visibleModals)}`);

        // Esc 关闭并归还焦点
        await pressKey("Escape");
        await sleep(480);
        d = await dialogState();
        t.check("Esc 关闭外观弹窗", !d.visible, "弹窗仍可见");
        t.eq("Esc 关闭后焦点归还 #btnAppearance", d.activeId, "btnAppearance");
        t.eq("Esc 关闭后 aria-expanded=false", d.expanded, "false");

        // Ctrl+Shift+L 切换浮窗（输入框聚焦/弹窗打开时主快捷键会忽略，先移走焦点）
        await blurActive();
        const before = await previewPos();
        t.check("Ctrl+Shift+L 前浮窗隐藏", before.hidden, "浮窗已可见");
        await pressKey("KeyL", 2 | 8);
        await sleep(480);
        let pv = await previewPos();
        t.check("Ctrl+Shift+L 显示浮窗", !pv.hidden, "浮窗仍隐藏");
        await pressKey("KeyL", 2 | 8);
        await sleep(450);
        pv = await previewPos();
        t.check("Ctrl+Shift+L 再次按下隐藏浮窗", pv.hidden, "浮窗仍可见");

        // 旧弹窗 Esc：项目属性
        await click("#btnProjectMenu", 380);
        t.check("项目菜单可打开", await evaluate(`window.__e2e.visible("#contextMenu")`), "contextMenu 隐藏");
        await clickMenuButton("项目属性", 480);
        t.check("项目属性弹窗打开", await evaluate(`window.__e2e.visible("#projectDialog")`), "projectDialog 隐藏");
        t.check("打开项目属性后菜单隐藏", !(await evaluate(`window.__e2e.visible("#contextMenu")`)), "contextMenu 仍可见");
        await pressKey("Escape");
        await sleep(450);
        t.check("Esc 关闭项目属性弹窗", !(await evaluate(`window.__e2e.visible("#projectDialog")`)), "projectDialog 仍可见");
        t.eq("Esc 后无可见弹窗", await evaluate(`Array.from(document.querySelectorAll(".modal:not(.hidden)")).map((item) => item.id)`), []);

        // 顶栏“预览”切换浮窗；title 标注快捷键
        const winTitle = await evaluate(`document.getElementById("btnLyricsWindow").getAttribute("title") || ""`);
        t.check("顶栏“预览” title 标注 Ctrl+Shift+L", winTitle.includes("Ctrl+Shift+L"), `title=${winTitle}`);
        await click("#btnLyricsWindow", 450);
        pv = await previewPos();
        t.check("顶栏“预览”显示浮窗", !pv.hidden, "浮窗隐藏");
        await click("#btnLyricsWindow", 450);
        pv = await previewPos();
        t.check("顶栏“预览”再次点击隐藏浮窗", pv.hidden, "浮窗可见");

        // 歌词弹窗里的“桌面歌词”按钮切换浮窗
        await click("#btnLyrics", 550);
        t.check("歌词弹窗打开", await evaluate(`window.__e2e.visible("#lyricsDialog")`), "lyricsDialog 隐藏");
        await click("#btnLyricsPreview", 480);
        pv = await previewPos();
        t.check("歌词弹窗“桌面歌词”按钮显示浮窗", !pv.hidden, "浮窗隐藏");
        await click("#btnLyricsPreview", 450);
        pv = await previewPos();
        t.check("歌词弹窗“桌面歌词”按钮再次点击隐藏浮窗", pv.hidden, "浮窗可见");
        await pressKey("Escape");
        await sleep(450);
        t.check("Esc 关闭歌词弹窗", !(await evaluate(`window.__e2e.visible("#lyricsDialog")`)), "lyricsDialog 仍可见");
        t.eq("快捷键组结束时无可见弹窗", await evaluate(`Array.from(document.querySelectorAll(".modal:not(.hidden)")).map((item) => item.id)`), []);
        t.check("快捷键组结束时浮窗隐藏", (await previewPos()).hidden, "浮窗可见");
      },
      { needs: ["btnProjectMenu", "projectDialog", "btnLyricsWindow", "btnLyricsPreview", "btnLyrics"], app: true },
    );

    // =========================================================================
    // 11. 全部恢复默认（保留已保存方案）
    // =========================================================================
    await group("reset", "全部恢复默认（保留方案）", async () => {
      await openAppearance();
      await sleep(480);
      let root = await rootState();
      t.eq("重置前：主题色为导入的 #fb923c", root.accent, "#fb923c");
      if (v2Ready) {
        t.eq("重置前：已保存方案 1 个", Array.isArray(root.schemes) ? root.schemes.length : -1, 1);
        t.eq("重置前：密度 comfortable", root.density, "comfortable");
      }
      await click("#btnAppearanceReset", 650);
      root = await rootState();
      const demo = await demoState();
      t.eq("全部恢复默认：--accent=#22d3ee", root.accent, "#22d3ee");
      t.eq("全部恢复默认：--accent-text=#22d3ee", root.accentText, "#22d3ee");
      t.eq("全部恢复默认：主题 localStorage", root.theme, { accent: "#22d3ee" });
      t.eq(
        "全部恢复默认：色块选中青蓝",
        await evaluate(`Array.from(document.querySelectorAll("#themeSwatches .theme-swatch.is-active")).map((item) => item.dataset.accent)`),
        ["#22d3ee"],
      );
      t.eq(
        "全部恢复默认：hex 与颜色选择器同步",
        await evaluate(`({ hex: document.getElementById("themeHexInput").value, color: document.getElementById("themeColorInput").value })`),
        { hex: "#22d3ee", color: "#22d3ee" },
      );
      t.eq(
        "全部恢复默认：歌词预设 classic",
        await evaluate(`Array.from(document.querySelectorAll("#lpPresets .lp-preset.is-active")).map((item) => item.dataset.lpPreset)`),
        ["classic"],
      );
      t.eq("全部恢复默认：演示字号 20px", demo.fontSize, "20px");
      t.eq("全部恢复默认：演示对齐 left", demo.align, "left");
      t.eq("全部恢复默认：演示当前句颜色", colorToHex(demo.color), "#e6edf3");
      t.eq("全部恢复默认：演示背景默认", demo.bg, "rgba(13, 17, 20, 0.94)");
      t.check("全部恢复默认：演示区移除 .lp-headless", !demo.demoHeadless, "仍带 lp-headless");
      t.eq("全部恢复默认：歌词样式落盘字段", {
        preset: root.lyricsStyle.preset,
        currentSize: root.lyricsStyle.currentSize,
        nextSize: root.lyricsStyle.nextSize,
        width: root.lyricsStyle.width,
        showTitle: root.lyricsStyle.showTitle,
        opacity: root.lyricsStyle.opacity,
        align: root.lyricsStyle.align,
      }, {
        preset: "classic",
        currentSize: 20,
        nextSize: 13,
        width: 360,
        showTitle: true,
        opacity: 0.94,
        align: "left",
      });
      t.check("全部恢复默认：浮窗未显示", !(await evaluate(`window.__e2e.visible("#lyricsPreview")`)), "浮窗可见");
      if (v2Ready) {
        t.eq("全部恢复默认：密度 comfortable", root.density, "comfortable");
        t.eq("全部恢复默认：动效 auto", root.motion, "auto");
        t.eq("全部恢复默认：UI 偏好存储", root.uiPrefs, { density: "comfortable", reduceMotion: false });
        t.check("全部恢复默认：舒适密度选中", await evaluate(`document.querySelector('#uiDensityGroup [data-density="comfortable"]').classList.contains("is-active")`), "未选中");
        t.eq("全部恢复默认：减少动效未勾选", await evaluate(`document.getElementById("uiReduceMotion").checked`), false);
        t.eq("全部恢复默认：轨道跟随未勾选", await evaluate(`document.getElementById("trackFollow").checked`), false);
        // 之前从未开启过跟随时，值没变不会回调写 localStorage（保持 null 即默认关闭）
        t.check(
          "全部恢复默认：轨道跟随为关闭状态（未开启存储或 enabled=false）",
          root.trackTheme === null || root.trackTheme.enabled === false,
          `trackTheme=${fmt(root.trackTheme)}`,
        );
        t.eq("全部恢复默认：保留已保存方案", Array.isArray(root.schemes) ? root.schemes.length : -1, 1);
        t.eq("全部恢复默认：已保存方案仍渲染", await evaluate(`document.querySelectorAll("#savedSchemes .scheme-saved").length`), 1);
        t.eq("全部恢复默认：浮窗宽度回 360", await evaluate(`document.getElementById("lpWidth").value`), "360");
        t.eq("全部恢复默认：显示标题栏恢复勾选", await evaluate(`document.getElementById("lpShowTitle").checked`), true);
        t.check("全部恢复默认：浮窗移除 .lp-headless", !demo.previewHeadless, "仍带 lp-headless");
        t.check("全部恢复默认：提示非空", (await evaluate(`window.__e2e.txt("#appearanceSchemeHint") || ""`)).length > 0, "提示为空");
      }
      await click("#btnAppearanceDone", 450);
      const d = await dialogState();
      t.check("“完成”按钮关闭弹窗", !d.visible, "弹窗仍可见");
      t.eq("完成后焦点归还 #btnAppearance", d.activeId, "btnAppearance");
    });

    // =========================================================================
    // 12. 轨道配色跟随主题
    // =========================================================================
    await group(
      "track-follow",
      "轨道配色跟随主题",
      async () => {
        let project = await getProject();
        t.eq("轨道跟随前：4 条轨道", project.tracks.length, 4);
        t.eq("轨道跟随前：轨道颜色为默认空值", project.tracks.map((item) => item.color || ""), ["", "", "", ""]);
        await openAppearance();
        await sleep(480);
        t.eq("轨道跟随前：主题为默认青蓝", (await rootState()).accent, "#22d3ee");

        // 开启跟随 → 4 轨按主题色板上色
        await setCheckbox("#trackFollow", true);
        project = await waitForProject(
          (p) => p.tracks.length === 4 && p.tracks.every((item) => item.color) && p.tracks[0].color === "#22d3ee",
          "开启轨道跟随后 4 轨上色且首轨=主题色",
          15000,
        );
        let root = await rootState();
        let palette = (root.trackTheme && root.trackTheme.palette) || [];
        t.eq("轨道跟随：存储 enabled=true", root.trackTheme && root.trackTheme.enabled, true);
        t.eq("轨道跟随：调色板 6 色且首色=主题色", [palette.length, palette[0]], [6, "#22d3ee"]);
        t.check("轨道跟随：4 轨颜色均来自主题调色板", project.tracks.every((item) => palette.includes(item.color)), `colors=${fmt(project.tracks.map((item) => item.color))} palette=${fmt(palette)}`);
        const colors1 = project.tracks.map((item) => item.color);

        // 换主题 → 自动重算
        await click('.theme-swatch[data-accent="#fb923c"]', 350);
        project = await waitForProject(
          (p) => p.tracks.length === 4 && p.tracks[0].color === "#fb923c" && p.tracks.every((item) => item.color),
          "切落日橙后首轨跟随为 #fb923c",
          15000,
        );
        root = await rootState();
        palette = (root.trackTheme && root.trackTheme.palette) || [];
        t.eq("轨道跟随：切主题后调色板首色=#fb923c", palette[0], "#fb923c");
        const colors2 = project.tracks.map((item) => item.color);
        t.check("轨道跟随：换主题后至少 3 轨颜色更新", colors2.filter((color, index) => color !== colors1[index]).length >= 3, `before=${fmt(colors1)} after=${fmt(colors2)}`);
        t.check("轨道跟随：新颜色仍在主题色板内", colors2.every((color) => palette.includes(color)), `after=${fmt(colors2)} palette=${fmt(palette)}`);

        // 自定义颜色轨道不被覆盖
        const customId = project.tracks[1].id;
        const patch = await patchTrackColor(customId, "#123456");
        t.check("自定义轨道色：PATCH 成功", patch.ok, `status=${patch.status} body=${fmt(patch.body)}`);
        await waitForProject((p) => p.tracks[1].color === "#123456", "轨道 2 自定义色 #123456 落库", 8000);
        await click('.theme-swatch[data-accent="#34d399"]', 350);
        project = await waitForProject(
          (p) => p.tracks[0].color === "#34d399" && p.tracks[1].color === "#123456",
          "切薄荷后首轨=#34d399 且自定义轨保持 #123456",
          15000,
        );
        root = await rootState();
        palette = (root.trackTheme && root.trackTheme.palette) || [];
        const colors3 = project.tracks.map((item) => item.color);
        t.eq("自定义轨道色：切主题后仍为 #123456", colors3[1], "#123456");
        t.check("自定义轨道色：不在主题色板中仍被保留", !palette.includes("#123456"), `palette=${fmt(palette)}`);
        t.check("轨道跟随：其余轨道进入薄荷色板", [0, 2, 3].every((index) => palette.includes(colors3[index])), `colors=${fmt(colors3)} palette=${fmt(palette)}`);

        // 关闭开关 → 保留颜色；再切主题不再改色
        await setCheckbox("#trackFollow", false);
        await sleep(650);
        root = await rootState();
        t.eq("关闭轨道跟随：存储 enabled=false", root.trackTheme && root.trackTheme.enabled, false);
        const colorsOff = (await getProject()).tracks.map((item) => item.color);
        t.eq("关闭轨道跟随：颜色保留", colorsOff, colors3);
        await click('.theme-swatch[data-accent="#a78bfa"]', 350);
        await sleep(1100);
        const colorsStill = (await getProject()).tracks.map((item) => item.color);
        t.eq("关闭轨道跟随：再切主题不再改轨道色", colorsStill, colorsOff);

        // 再次开启 → 按当前星紫主题重算，自定义色仍保留
        await setCheckbox("#trackFollow", true);
        project = await waitForProject(
          (p) => p.tracks[0].color === "#a78bfa" && p.tracks[1].color === "#123456" && p.tracks.every((item) => item.color),
          "重新开启轨道跟随：按星紫主题重算且自定义色保留",
          15000,
        );
        root = await rootState();
        palette = (root.trackTheme && root.trackTheme.palette) || [];
        const colors4 = project.tracks.map((item) => item.color);
        t.eq("重新开启轨道跟随：自定义轨保持 #123456", colors4[1], "#123456");
        t.check("重新开启轨道跟随：其余轨道进入星紫色板", [0, 2, 3].every((index) => palette.includes(colors4[index])), `colors=${fmt(colors4)} palette=${fmt(palette)}`);
        t.eq("重新开启轨道跟随：存储 enabled=true", root.trackTheme && root.trackTheme.enabled, true);

        // 刷新后状态保持
        await send("Page.reload", { ignoreCache: false });
        await sleep(600);
        await waitForBoot();
        await sleep(1000);
        root = await rootState();
        project = await waitForProject(
          (p) => p.tracks[0].color === "#a78bfa" && p.tracks[1].color === "#123456",
          "刷新后轨道颜色保持",
          12000,
        );
        t.eq("刷新后：轨道跟随存储 enabled=true", root.trackTheme && root.trackTheme.enabled, true);
        t.eq("刷新后：主题色保持 #a78bfa", root.accent, "#a78bfa");
        t.eq("刷新后：自定义轨仍为 #123456", project.tracks[1].color, "#123456");
        t.eq("刷新后：首轨仍为星紫", project.tracks[0].color, "#a78bfa");
        await openAppearance();
        await sleep(480);
        t.eq("刷新后回显：#trackFollow 已勾选", await evaluate(`document.getElementById("trackFollow").checked`), true);

        // 收尾：关闭跟随，颜色保留
        await setCheckbox("#trackFollow", false);
        await sleep(650);
        root = await rootState();
        t.eq("收尾关闭轨道跟随：存储 enabled=false", root.trackTheme && root.trackTheme.enabled, false);
        const colorsFinal = (await getProject()).tracks.map((item) => item.color);
        t.eq("收尾关闭轨道跟随：颜色保留", colorsFinal, colors4);
        await closeAppearance();
        await sleep(420);
      },
      { needs: ["trackFollow"], app: true },
    );

    // =========================================================================
    // 13. 1280 / 1024 窄屏与“更多”菜单
    // =========================================================================
    await group(
      "layout",
      "1280/1024 窄屏与“更多”菜单",
      async () => {
        await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
        await sleep(750);
        let bar = await topbarState();
        t.eq("1280 视口宽度", bar.viewport.width, 1280);
        t.eq("1280 #btnMore display=none", bar.items.btnMore && bar.items.btnMore.display, "none");
        for (const id of ["btnAppearance", "btnTools", "btnExport"]) {
          t.check(`1280 ${id} 可见且在视口内`, bar.items[id] && bar.items[id].visible && bar.items[id].inViewport, fmt(bar.items[id]));
        }
        t.check("1280 顶栏单行且不溢出", topbarSingleRow(bar) && bar.main.overflowX <= 2, fmt({ main: bar.main, centers: bar.centers }));
        t.check("1280 检查器展开", bar.inspectorHidden === false && bar.rightSidebarWidth > 100, `hidden=${bar.inspectorHidden} width=${bar.rightSidebarWidth}`);

        await send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 720, deviceScaleFactor: 1, mobile: false });
        await sleep(900);
        bar = await topbarState();
        if (process.env.MUSICX_E2E_DIAG === "1") {
          const compact = Object.fromEntries(Object.entries(bar.items).map(([key, item]) => [key, item.exists ? `${item.display}:${item.left}-${item.right} (h${item.height})` : "missing"]));
          process.stdout.write(`[diag] 1024 topbar main=${fmt({ ...bar.main, fill: bar.fillWidth })} items=${fmt(compact)} inspectorHidden=${bar.inspectorHidden}\n`);
        }
        t.eq("1024 视口宽度", bar.viewport.width, 1024);
        t.check("1024 #btnMore 可见且在视口内", bar.items.btnMore && bar.items.btnMore.visible && bar.items.btnMore.inViewport, fmt(bar.items.btnMore));
        for (const id of ["btnAppearance", "btnTools", "btnExport"]) {
          t.check(`1024 ${id} 隐藏`, bar.items[id] && !bar.items[id].visible, fmt(bar.items[id]));
        }
        t.check("1024 顶栏单行不换行", topbarSingleRow(bar), fmt({ main: bar.main, centers: bar.centers }));
        t.check(
          "1024 右侧检查器自动收起",
          bar.inspectorHidden === true && bar.inspectorRailVisible === true,
          `hidden=${bar.inspectorHidden} rail=${bar.inspectorRailVisible} rightWidth=${bar.rightSidebarWidth}`,
        );

        // “更多”菜单
        await click("#btnMore", 420);
        const menu = await evaluate(`(() => {
          const e = window.__e2e;
          const menu = document.getElementById("contextMenu");
          const r = menu.getBoundingClientRect();
          return {
            visible: e.visible("#contextMenu"),
            withinViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
            labels: Array.from(menu.querySelectorAll("button")).map((item) => item.textContent.trim()),
          };
        })()`);
        t.check("“更多”菜单可打开", menu.visible, "contextMenu 隐藏");
        t.check("“更多”菜单位于视口内", menu.withinViewport, "菜单超出视口");
        t.eq("“更多”菜单 3 项", menu.labels.length, 3);
        const menuLabelsNeeded = [await tr("外观"), await tr("工具"), await tr("导出")];
        t.check(
          "“更多”菜单含外观/工具/导出",
          menuLabelsNeeded.every((needed) => menu.labels.some((label) => label.includes(needed))),
          fmt(menu.labels),
        );
        await clickMenuButton("外观", 650);
        let d = await dialogState();
        t.check("“更多”菜单打开外观弹窗", d.visible, "弹窗未打开");
        t.check("“更多”菜单点击后自动隐藏", !(await evaluate(`window.__e2e.visible("#contextMenu")`)), "contextMenu 仍可见");
        t.check("1024 外观弹窗完整在视口内", fitsViewport(d.rect, d.viewport), `rect=${fmt(d.rect)} viewport=${fmt(d.viewport)}`);
        t.check("1024 外观弹窗无横向溢出", Math.abs(d.panelOverflowX) <= 1, `overflowX=${d.panelOverflowX}`);
        t.check("1024 外观弹窗焦点在弹窗内", d.activeInDialog, `active=${d.activeId}`);
        await closeAppearance();
        await sleep(450);

        // “更多”菜单：导出（空工程提示、不弹导出窗口）
        await click("#btnMore", 380);
        await clickMenuButton("导出", 550);
        t.eq("“更多”菜单导出：菜单隐藏", await evaluate(`window.__e2e.visible("#contextMenu")`), false);
        t.eq("“更多”菜单导出：空工程不打开导出弹窗", await evaluate(`window.__e2e.visible("#exportDialog")`), false);
        const statusText = await evaluate(`window.__e2e.txt("#statusText") || ""`);
        const emptyExportHint = await tr("时间线为空，无法导出");
        t.check(
          "“更多”菜单导出：空工程给出提示",
          statusText.includes(emptyExportHint) || /时间线为空|无法导出/.test(statusText),
          `status=${statusText}`,
        );

        // 回到 1280
        await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
        await sleep(900);
        bar = await topbarState();
        t.eq("回到 1280：#btnMore display=none", bar.items.btnMore && bar.items.btnMore.display, "none");
        for (const id of ["btnAppearance", "btnTools", "btnExport"]) {
          t.check(`回到 1280：${id} 可见且在视口内`, bar.items[id] && bar.items[id].visible && bar.items[id].inViewport, fmt(bar.items[id]));
        }
        t.check("回到 1280：顶栏单行不溢出", topbarSingleRow(bar) && bar.main.overflowX <= 2, fmt({ main: bar.main, centers: bar.centers }));
        t.check("回到 1280：检查器恢复展开", bar.inspectorHidden === false && bar.rightSidebarWidth > 100, `hidden=${bar.inspectorHidden} width=${bar.rightSidebarWidth}`);
      },
      { needs: ["btnMore"], app: true },
    );

    // =========================================================================
    // 14. 内嵌字幕媒体自动填充歌词轨
    // =========================================================================
    await group(
      "embedded-lyrics",
      "内嵌 ASS 字幕的 MKV 自动填充歌词轨",
      async () => {
        if (!embeddedMkv) {
          t.skip("内嵌字幕上传", "本机未安装 ffmpeg，跳过");
          return;
        }
        const { root } = await send("DOM.getDocument", { depth: 1 });
        const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
        await send("DOM.setFileInputFiles", { files: [embeddedMkv], nodeId });
        let lyrics = { lanes: [] };
        for (let index = 0; index < 25; index += 1) {
          await sleep(250);
          lyrics = await evaluate(`(async () => (await (await fetch("/api/lyrics")).json()))()`);
          if (lyrics.lanes && lyrics.lanes.length >= 2) break;
        }
        const kinds = (lyrics.lanes || []).map((lane) => lane.kind);
        t.check("上传内嵌 ASS 字幕的 MKV 后自动生成歌词轨", kinds.length >= 2, fmt(kinds));
        t.check("内嵌 ASS 的 Style 拆成原文与翻译轨", kinds.includes("original") && kinds.includes("translation"), fmt(kinds));
        const wordCount = (lyrics.lanes || []).reduce(
          (sum, lane) => sum + (lane.lines || []).reduce((acc, line) => acc + (line.words || []).length, 0),
          0,
        );
        t.check("内嵌 ASS 的逐字时间保留", wordCount >= 3, `words=${wordCount}`);
        let status = "";
        for (let index = 0; index < 30; index += 1) {
          status = await evaluate(`document.getElementById("statusText").textContent || ""`);
          if (status.includes("内嵌歌词") || status.includes("失败")) break;
          await sleep(150);
        }
        t.check("状态栏提示内嵌歌词已自动载入", status.includes("内嵌歌词"), `status=${status}`);
        t.eq("内嵌歌词上传后无页面异常", await evaluate(`window.__e2eErrors || []`), []);
      },
      { needs: ["timelineCanvas", "fileInput"], app: true },
    );

    // =========================================================================
    // 15. 逐字歌词 + 缩放重绘回归
    // =========================================================================
    await group(
      "lyrics-zoom",
      "逐字歌词导入后缩放重绘",
      async () => {
        const imported = await evaluate(`(async () => {
          const lrc = [
            "[ar:测试]",
            "[ti:逐字缩放]",
            "[00:00.23][00:00.97][00:01.15][00:01.98][00:04.17]君と夏の終わり[00:04.17]",
            "[00:04.17][00:04.90][00:05.70][00:07.17]与你在夏末结束之时[00:07.17]",
          ].join("\\n");
          const form = new FormData();
          form.append("file", new Blob([lrc], { type: "text/plain" }), "zoom-words.lrc");
          const res = await fetch("/api/lyrics/import", { method: "POST", body: form });
          return { status: res.status, data: res.ok ? await res.json() : null };
        })()`);
        t.check("逐字 LRC 导入成功", imported.status === 200 && imported.data && imported.data.imported_lines > 0, fmt(imported));
        await send("Page.reload", { ignoreCache: false });
        await sleep(600);
        await waitForBoot();
        await sleep(800);
        for (let index = 0; index < 4; index += 1) {
          await click("#btnZoomIn", 120);
          await click("#btnZoomOut", 120);
        }
        await sleep(300);
        t.eq("逐字歌词缩放下无页面异常", await evaluate(`window.__e2eErrors || []`), []);
      },
      { needs: ["btnZoomIn", "btnZoomOut"], app: true },
    );

    // =========================================================================
    // 15. 拖入 ASS 字幕自动解析 + 逐字编辑回归
    // =========================================================================
    await group(
      "lyrics-drop-word-editor",
      "拖入 ASS 字幕自动解析与逐字编辑",
      async () => {
        const dropped = await evaluate(`(async () => {
          const ass = [
            "[Script Info]",
            "Title: drag test",
            "[V4+ Styles]",
            "Format: Name, Fontname, Fontsize",
            "Style: orig,Default,20",
            "Style: ts,Default,20",
            "[Events]",
            "Dialogue: 0,0:00:00.23,0:00:04.17,orig,,0,0,0,,{\\\\kf74}君{\\\\kf17}と{\\\\kf80}夏",
            "Dialogue: 0,0:00:00.23,0:00:04.17,ts,,0,0,0,,与你共度夏末",
          ].join("\\n");
          const dt = new DataTransfer();
          dt.items.add(new File([ass], "drag-words.ass", { type: "text/plain" }));
          const ev = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true });
          document.getElementById("timelineCanvas").dispatchEvent(ev);
          return { prevented: ev.defaultPrevented };
        })()`);
        t.check("ASS 拖放事件被接管", dropped.prevented, fmt(dropped));
        await sleep(900);
        const parsed = await evaluate(`(async () => {
          const res = await fetch("/api/lyrics");
          const data = await res.json();
          return {
            kinds: (data.lanes || []).map((lane) => lane.kind),
            words: (data.lanes || []).reduce((sum, lane) => sum + (lane.lines || []).reduce((s, line) => s + (line.words || []).length, 0), 0),
            lines: data.lines || [],
          };
        })()`);
        t.check("拖入 ASS 自动解析出原文/翻译轨", parsed.kinds.includes("original") && parsed.kinds.includes("translation"), fmt(parsed.kinds));
        t.check("拖入 ASS 保留逐字数据", parsed.words >= 3, `words=${parsed.words}`);

        await click("#btnLyrics", 420);
        await sleep(300);
        const wordBtn = await evaluate(`Boolean(document.querySelector('[data-lyric-words="0"]'))`);
        t.check("歌词面板出现逐字编辑按钮", wordBtn, "缺少 [data-lyric-words]");
        await click('[data-lyric-words="0"]', 300);
        await sleep(250);
        const editor = await evaluate(`(() => ({
          visible: !document.getElementById("wordEditorDialog").classList.contains("hidden"),
          rows: document.querySelectorAll("#wordEditorList .word-editor-row").length,
          firstText: document.querySelector('[data-word-text="0"]')?.value || "",
        }))()`);
        t.check("逐字编辑器打开并列出每个字", editor.visible && editor.rows >= 3, fmt(editor));
        t.eq("逐字编辑器首字为“君”", editor.firstText, "君");
        await evaluate(`(() => {
          const input = document.querySelector('[data-word-text="0"]');
          input.value = "君×";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await click("#btnWordEditorApply", 350);
        await sleep(600);
        const saved = await evaluate(`(async () => {
          const data = await (await fetch("/api/lyrics")).json();
          return { text: (data.lines || [])[0]?.text || "", words: ((data.lines || [])[0]?.words || []).length };
        })()`);
        t.check("逐字编辑应用后写回歌词轨", saved.text.includes("君×") && saved.words >= 3, fmt(saved));
        t.eq("逐字编辑后无页面异常", await evaluate(`window.__e2eErrors || []`), []);
        await click("#btnLyricsClose", 200);
        await sleep(200);

        // 时间线歌词块底部逐字带：拖「君 / と」分界 +0.2s
        // 适应窗口使视图原点归零，再在逐字带扫描「君 / と」分界手柄
        await click("#btnFit", 250);
        await sleep(200);
        const dragAt = await evaluate(`(() => {
          const c = document.getElementById("timelineCanvas");
          const r = c.getBoundingClientRect();
          const y = Math.round(r.top + 28 + 72 - 13);
          let found = null;
          for (let x = Math.round(r.left + 6); x < r.right - 20; x += 2) {
            c.dispatchEvent(new PointerEvent("pointermove", {
              bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse",
              clientX: x, clientY: y, buttons: 0,
            }));
            if (c.style.cursor === "ew-resize") { found = { x, y }; break; }
          }
          return found;
        })()`);
        t.check("逐字带存在可拖动的分界手柄", Boolean(dragAt), fmt(dragAt));
        if (dragAt) await dragPoint(dragAt.x, dragAt.y, 20, 0, 6);
        await sleep(600);
        const dragged = await evaluate(`(async () => {
          const data = await (await fetch("/api/lyrics")).json();
          return (data.lines || [])[0]?.words || [];
        })()`);
        t.check(
          "歌词轨上拖动逐字分界生效并持久化",
          dragged.length >= 3 && Number(dragged[0].duration) > 0.76
            && Math.abs(Number(dragged[0].duration) + Number(dragged[1].duration) - 0.91) < 0.03,
          fmt(dragged.slice(0, 2)),
        );
        t.eq("逐字直拖后无页面异常", await evaluate(`window.__e2eErrors || []`), []);
        await sleep(200);
      },
      { needs: ["timelineCanvas", "btnLyrics"], app: true },
    );

    // =========================================================================
    // 16. 错误汇总
    // =========================================================================
    await group("errors", "控制台/网络错误汇总", async () => {
      const pageErrors = (await evaluate(`window.__e2eErrors || []`)).map(String);
      const httpReal = [...new Set(netErrors.http.filter((item) => !IGNORED_HTTP.some((re) => re.test(item))))];
      const consoleReal = [...new Set(netErrors.console.filter((item) => {
        if (IGNORED_CONSOLE.some((re) => re.test(item))) return false;
        // 浏览器对失败资源自动打的一条 console.error；仅当所有 HTTP 失败都在白名单里时才忽略
        if (/Failed to load resource/i.test(item) && httpReal.length === 0) return false;
        return true;
      }))];
      const exceptionReal = [...new Set([...netErrors.exceptions.map(String), ...pageErrors])];
      const logReal = [...new Set(netErrors.log.filter((item) => !IGNORED_HTTP.some((re) => re.test(item))))];
      const failedReal = [...new Set(netErrors.failed.filter((item) => !IGNORED_FAILED.some((re) => re.test(item))))];
      t.eq("无未捕获异常（Runtime.exceptionThrown + window error）", exceptionReal, []);
      t.eq("无 console.error", consoleReal, []);
      t.eq("无 console/Log error 条目", logReal, []);
      t.eq("无失败的网络请求（HTTP >= 400）", httpReal, []);
      t.eq("无加载失败请求", failedReal, []);
      t.check("启动页未残留", await evaluate(`!document.getElementById("bootScreen")`), "bootScreen 仍存在");
      t.eq("结束时无可见弹窗", await evaluate(`Array.from(document.querySelectorAll(".modal:not(.hidden)")).map((item) => item.id)`), []);
      t.eq("结束时浮窗隐藏", await evaluate(`window.__e2e.visible("#lyricsPreview")`), false);
      t.check("结束时焦点不在输入框", await evaluate(`!(document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)`), `active=${await evaluate(`document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null`)}`);
    });
  } catch (error) {
    fatal = error;
  } finally {
    // 清理：关闭 WS / Chrome / server / 临时目录
    try {
      if (cdp) cdp.close();
    } catch (error) {
      /* ignore */
    }
    if (chrome) killTree(chrome);
    if (server) killTree(server.proc);
    await sleep(900);
    if (!KEEP) {
      try {
        rmSync(workRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
      } catch (error) {
        process.stdout.write(`警告：临时目录清理失败（可手动删除）：${workRoot}（${error.message}）\n`);
      }
    } else {
      process.stdout.write(`临时目录已保留：${workRoot}\n`);
    }

    // 汇总
    const failed = checks.filter((item) => item.status === "fail");
    const skipped = checks.filter((item) => item.status === "skip");
    const passed = checks.filter((item) => item.status === "pass");
    process.stdout.write("\n=== 检查明细 ===\n");
    let lastGroup = "";
    for (const item of checks) {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        process.stdout.write(`\n[${item.group}]\n`);
      }
      const mark = item.status === "pass" ? "PASS" : (item.status === "skip" ? "SKIP" : "FAIL");
      process.stdout.write(`  ${mark}  ${item.name}${item.detail ? `  —  ${item.detail}` : ""}\n`);
    }
    if (fatal) {
      process.stdout.write(`\n[FATAL] ${(fatal && fatal.stack) || fatal}\n`);
      if (server) {
        const log = server.log().trim();
        if (log) process.stdout.write(`\n--- server.py 输出（末尾）---\n${log.slice(-3000)}\n`);
      }
      process.stdout.write("\n=== 结果 ===\n");
      process.stdout.write(`通过 ${passed.length} · 失败 ${failed.length} · 跳过 ${skipped.length} · FATAL 1\n`);
    } else {
      process.stdout.write("\n=== 结果 ===\n");
      process.stdout.write(`分组 ${new Set(checks.map((item) => item.group)).size} · 通过 ${passed.length} · 失败 ${failed.length} · 跳过 ${skipped.length} · 耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
      if (skipped.length && ALLOW_PARTIAL) {
        process.stdout.write("说明：MUSICX_E2E_ALLOW_PARTIAL=1 下允许跳过尚未就绪的 v2 分组；CI 使用 strict 模式。\n");
      }
    }
    const report = {
      ok: !fatal && failed.length === 0,
      fatal: fatal ? String((fatal && fatal.stack) || fatal) : null,
      mode: ALLOW_PARTIAL ? "partial" : "strict",
      v2Ready,
      node: process.version,
      platform: process.platform,
      elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      summary: { passed: passed.length, failed: failed.length, skipped: skipped.length },
      checks,
      network: cdp ? cdp.errors : null,
    };
    if (artifactsDir) {
      reportPath = join(artifactsDir, "report.json");
      try {
        writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
        process.stdout.write(`报告已写入：${reportPath}\n`);
      } catch (error) {
        process.stdout.write(`警告：报告写入失败：${error.message}\n`);
      }
    }
    if (fatal || failed.length) {
      // 输出 GitHub Actions annotation，便于无日志权限时直接定位失败项
      const detail = failed.slice(0, 8)
        .map((item) => `${item.name}${item.detail ? ` (${item.detail})` : ""}`)
        .join(" | ");
      process.stdout.write(`::error::E2E 失败 ${failed.length} 项${fatal ? " + FATAL" : ""}${detail ? `：${detail}` : ""}\n`);
      process.exitCode = 1;
    } else {
      process.exitCode = 0;
    }
    // 清理未结束的进程句柄（Chrome 子进程可能还挂着一小会儿）
    setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
  }
}

main().catch((error) => {
  process.stderr.write(`\n[FATAL] ${(error && error.stack) || error}\n`);
  process.exit(1);
});
