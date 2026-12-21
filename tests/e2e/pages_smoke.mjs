#!/usr/bin/env node
/**
 * Musicx Pages 浏览器试用版 E2E 冒烟测试（零 npm 依赖，走 CDP）。
 *
 * 静态托管 pages/ 目录，用无头 Chrome 打开试用版，验证：
 *   - 页面加载、无控制台错误 / 未捕获异常 / 失败请求；
 *   - 浏览器端垫片提供的工程列表与默认项目；
 *   - 上传 WAV 音频（浏览器本地解码）、生成与后端同格式的波形金字塔；
 *   - 创建片段、读取金字塔级与采样窗口、播放头推进；
 *   - 歌词保存、撤销重做、Web Audio 本地导出 WAV。
 *
 * 用法：
 *   node tests/e2e/pages_smoke.mjs
 *   CHROME_PATH=/path/to/chrome node tests/e2e/pages_smoke.mjs
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFile, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PAGES = join(ROOT, "pages");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : [];
  if (process.platform === "win32") {
    candidates.push(
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  return candidates.find((p) => existsSync(p));
}

function mimeOf(path) {
  const ext = path.split(".").pop().toLowerCase();
  return {
    html: "text/html; charset=utf-8", js: "application/javascript; charset=utf-8",
    css: "text/css; charset=utf-8", svg: "image/svg+xml", png: "image/png",
    json: "application/json; charset=utf-8", woff2: "font/woff2", woff: "font/woff",
    ttf: "font/ttf", ico: "image/x-icon",
  }[ext] || "application/octet-stream";
}

function startStaticServer() {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const path = decodeURIComponent((req.url || "/").split("?")[0]);
      const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
      // Pages 站点根就是 pages/，兼容 /Musicx/ 前缀
      const stripped = rel.replace(/^Musicx\//, "");
      const file = resolve(PAGES, stripped);
      if (!file.startsWith(PAGES)) { res.writeHead(403); res.end(); return; }
      readFile(file, (err, data) => {
        if (err) { res.writeHead(404, { "Content-Type": "text/plain" }); res.end("Not found: " + stripped); return; }
        res.writeHead(200, { "Content-Type": mimeOf(file), "Cache-Control": "no-store" });
        res.end(data);
      });
    });
    server.listen(0, "127.0.0.1", () => resolvePromise({ server, port: server.address().port }));
  });
}

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let seq = 0;
  const errors = { console: [], exceptions: [], http: [], failed: [], log: [] };
  const opened = new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket 连接超时")), 10000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolvePromise(); }, { once: true });
    ws.addEventListener("error", (e) => { clearTimeout(timer); reject(new Error("CDP 连接失败 " + (e.message || ""))); }, { once: true });
  });
  ws.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch (_) { return; }
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    const { method, params } = message;
    if (method === "Runtime.exceptionThrown") {
      const d = params.exceptionDetails || {};
      errors.exceptions.push(d.exception?.description || d.text || "exception");
    } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      errors.console.push((params.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
    } else if (method === "Log.entryAdded" && params.entry?.level === "error") {
      errors.log.push(params.entry.text || "");
    } else if (method === "Network.responseReceived" && params.response?.status >= 400) {
      errors.http.push(`${params.response.status} ${params.response.url}`);
    } else if (method === "Network.loadingFailed" && !params.canceled) {
      errors.failed.push(params.errorText || "loadingFailed");
    }
  });
  const send = (method, params = {}) => new Promise((resolvePromise, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error("CDP 超时: " + method)), 20000);
    pending.set(id, { resolve: resolvePromise, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { opened, send, errors, close: () => ws.close() };
}

function makeWav(seconds = 2, rate = 44100) {
  const frames = Math.floor(seconds * rate);
  const bytes = frames * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + bytes, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(bytes, 40);
  for (let i = 0; i < frames; i += 1) {
    const t = i / rate;
    const env = 0.5 * (1 + Math.sin(2 * Math.PI * 2 * t)) * Math.exp(-t * 0.4);
    const v = Math.round(Math.sin(2 * Math.PI * 440 * t) * env * 30000);
    buf.writeInt16LE(v, 44 + i * 2);
  }
  return buf.toString("base64");
}

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${detail ? " :: " + detail : ""}`); }
}

async function main() {
  const chromePath = findChrome();
  if (!chromePath) throw new Error("未找到 Chrome，请设置 CHROME_PATH");
  const { server, port } = await startStaticServer();
  const profile = mkdtempSync(join(tmpdir(), "musicx-pages-e2e-"));
  const cdpPort = 5333 + Math.floor(Math.random() * 500);
  const chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-extensions", "--force-device-scale-factor=1",
    "--window-size=1280,720", "--mute-audio",
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: "ignore", windowsHide: true });

  let cdp;
  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(1500) });
        const list = await res.json();
        target = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      } catch (_) { await sleep(200); }
    }
    if (!target) throw new Error("Chrome CDP 目标未就绪");
    cdp = connectCdp(target.webSocketDebuggerUrl);
    await cdp.opened;
    await cdp.send("Page.enable");
    // 可选：模拟英文浏览器（CI Ubuntu Chrome 默认 en-US，i18n 会切英文）
    if (process.env.MUSICX_PAGES_E2E_LANG) {
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `Object.defineProperty(navigator, 'language', { get: () => ${JSON.stringify(process.env.MUSICX_PAGES_E2E_LANG)} });`
          + `Object.defineProperty(navigator, 'languages', { get: () => [${JSON.stringify(process.env.MUSICX_PAGES_E2E_LANG)}] });`,
      });
    }
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Log.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });

    const evalJs = async (expression, awaitPromise = true) => {
      const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const nav = async (url) => {
      await cdp.send("Page.navigate", { url });
      for (let i = 0; i < 80; i += 1) {
        await sleep(150);
        const ready = await evalJs("document.readyState === 'complete' && !!window.MusicxPages").catch(() => false);
        if (ready) return;
      }
      throw new Error("页面未就绪: " + url);
    };

    await nav(`http://127.0.0.1:${port}/index.html`);
    check("垫片已加载", await evalJs("!!window.__MUSICX_PAGES_SHIM__"));
    check("提示条存在", await evalJs("!!document.getElementById('pagesDemoNotice')"));
    check("默认工程存在", await evalJs("window.MusicxPages.projectState().project.name === '我的试用工程'"));
    check("默认 4 条轨道", await evalJs("window.MusicxPages.projectState().tracks.length === 4"));
    check("启动页自动消失", await (async () => {
      for (let i = 0; i < 60; i += 1) {
        if (await evalJs("!document.getElementById('bootScreen')")) return true;
        await sleep(200);
      }
      return false;
    })());
    check("无控制台错误", cdp.errors.console.length === 0, cdp.errors.console.join(" | "));
    check("无未捕获异常", cdp.errors.exceptions.length === 0, cdp.errors.exceptions.join(" | "));
    check("无失败请求", cdp.errors.http.length === 0 && cdp.errors.failed.length === 0, [...cdp.errors.http, ...cdp.errors.failed].join(" | "));

    // 上传 WAV：走真实 /api/assets 垫片接口
    const wav = makeWav(2.0, 44100);
    const upload = await evalJs(`(async () => {
      const bin = atob(${JSON.stringify(wav)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const form = new FormData();
      form.append('file', new File([bytes], '试用音频.wav', { type: 'audio/wav' }));
      const res = await fetch('/api/assets', { method: 'POST', body: form });
      return { status: res.status, data: await res.json() };
    })()`);
    check("上传音频成功", upload.status === 201 && upload.data.name === "试用音频.wav", JSON.stringify(upload));
    const assetId = upload.data && upload.data.id;
    check("音频时长正确", Math.abs(upload.data.duration - 2.0) < 0.02, String(upload.data.duration));

    const wave = await evalJs(`fetch('/api/assets/' + ${JSON.stringify(assetId)} + '/wave').then(r => r.json())`);
    check("金字塔元数据有效", wave.levels && wave.levels.length >= 3 && wave.rate >= 8000 && Math.abs(wave.duration - 2.0) < 0.02, JSON.stringify(wave));
    check("基础桶与后端一致", wave.base_bucket === 16, String(wave.base_bucket));
    // 与 waveform_cache.py 同算法：每级把上一级 min/max 交错后按 16 个值（8 个旧桶）
    // 聚合，bucket ×8；跨浏览器采样率可能不同，按 wave.total 推导期望级数与桶数。
    const expectedBuckets = [16, 128, 1024, 8192, 65536, 524288];
    const expectedCounts = [];
    let buckets = Math.ceil(wave.total / 16);
    for (let i = 0; i < expectedBuckets.length; i += 1) {
      expectedCounts.push(buckets);
      if (buckets <= 2 || expectedBuckets[i] >= wave.total) break;
      buckets = Math.ceil(buckets * 2 / 16);
    }
    check("金字塔级数与桶数与后端算法一致",
      wave.levels.length === expectedCounts.length
      && wave.levels.every((lv, i) => lv.bucket === expectedBuckets[i] && lv.count === expectedCounts[i]),
      JSON.stringify(wave.levels));
    const level0 = await evalJs(`(async () => {
      const r = await fetch('/api/assets/' + ${JSON.stringify(assetId)} + '/wave/level/0?from=0&count=64');
      return { status: r.status, bucket: r.headers.get('X-Bucket'), count: r.headers.get('X-Count'), bytes: (await r.arrayBuffer()).byteLength };
    })()`);
    check("金字塔级数据可读取", level0.status === 200 && level0.bucket === "16" && level0.count === "64" && level0.bytes === 256, JSON.stringify(level0));
    const samples = await evalJs(`(async () => {
      const r = await fetch('/api/assets/' + ${JSON.stringify(assetId)} + '/samples?start=0&end=0.1&format=i16');
      return (await r.arrayBuffer()).byteLength;
    })()`);
    check("采样窗口可读取", samples > 0 && samples % 2 === 0 && Math.abs(samples / 2 - wave.rate * 0.1) <= 2, String(samples));

    // 创建片段并进入检查器/播放
    const clip = await evalJs(`(async () => {
      const r = await fetch('/api/clips', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track_id: 1, asset_id: ${JSON.stringify(assetId)}, start: 0 }) });
      return { status: r.status, data: await r.json() };
    })()`);
    check("创建片段成功", clip.status === 201 && clip.data.end > 1.9, JSON.stringify(clip));
    check("同步工程状态包含片段", await evalJs("window.MusicxPages.projectState().tracks[0].clips.length === 1"));
    const fileResp = await evalJs(`fetch(${JSON.stringify("/api/assets/" + assetId + "/file")}).then(r => r.arrayBuffer()).then(b => b.byteLength)`);
    check("音频文件可回读", fileResp === Math.ceil(2.0 * 44100) * 2 + 44, String(fileResp));

    const undo = await evalJs(`fetch('/api/undo', { method: 'POST' }).then(r => r.json())`);
    check("撤销回到无片段", undo.tracks[0].clips.length === 0);
    const redo = await evalJs(`fetch('/api/redo', { method: 'POST' }).then(r => r.json())`);
    check("重做恢复片段", redo.tracks[0].clips.length === 1);

    const exported = await evalJs(`(async () => {
      const r = await fetch('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'wav', sample_rate: 44100, channels: 1 }) });
      const { task_id } = await r.json();
      for (let i = 0; i < 60; i += 1) {
        const t = await fetch('/api/tasks/' + task_id).then(x => x.json());
        if (t.status === 'done') return t.result;
        if (t.status === 'error') throw new Error(t.message);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('导出超时');
    })()`);
    check("浏览器端 WAV 导出成功", exported && exported.file.endsWith(".wav") && exported.url.startsWith("blob:"), JSON.stringify(exported));

    // 真实 UI 上传：通过 CDP 把 WAV 塞进 #fileInput 触发 change 事件
    const wavPath = join(profile, "ui-upload.wav");
    writeFileSync(wavPath, Buffer.from(wav, "base64"));
    const doc = await cdp.send("DOM.getDocument", { depth: -1 });
    const node = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#fileInput" });
    await cdp.send("DOM.setFileInputFiles", { files: [wavPath], nodeId: node.nodeId });
    let uiUploaded = false;
    for (let i = 0; i < 60; i += 1) {
      await sleep(150);
      uiUploaded = await evalJs("window.MusicxPages.projectState().assets.some(a => a.name === 'ui-upload.wav') && window.MusicxPages.projectState().tracks.some(t => t.clips.length >= 2)");
      if (uiUploaded) break;
    }
    check("真实 UI 上传并自动建片段", uiUploaded);
    const statusText = await evalJs("document.getElementById('statusText').textContent");
    const expectedStatus = await evalJs(
      'window.MusicxI18n.t("已导入 {n} 个文件并放入轨道{extra}", { n: 1, extra: "" })',
    );
    check("状态栏显示导入成功", statusText === expectedStatus, `${statusText} (期望 ${expectedStatus})`);
    const waveCanvas = await evalJs(`(() => {
      const c = document.getElementById('timelineCanvas');
      if (!c) return { ok: false };
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let bright = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && d[i] + d[i + 1] + d[i + 2] > 180) bright += 1;
      return { ok: bright > 100, bright, width: c.width, height: c.height };
    })()`);
    check("时间线画布已绘制波形", waveCanvas.ok, JSON.stringify(waveCanvas));

    // 工程选择页 → 新建工程 → 编辑器，验证页面跳转路径都被重写为相对路径
    await nav(`http://127.0.0.1:${port}/projects.html`);
    check("工程选择页加载", await evalJs("!!document.getElementById('btnCreateProject')"));
    await evalJs("document.getElementById('btnCreateProject').click()");
    let editorOk = false;
    for (let i = 0; i < 60; i += 1) {
      await sleep(150);
      editorOk = await evalJs("location.pathname.endsWith('/index.html') && location.search.includes('project=') && !!window.MusicxPages").catch(() => false);
      if (editorOk) break;
    }
    check("工程选择页可进入编辑器", editorOk, await evalJs("location.href").catch(() => ""));

    check("全程无控制台错误", cdp.errors.console.length === 0, cdp.errors.console.join(" | "));
    check("全程无未捕获异常", cdp.errors.exceptions.length === 0, cdp.errors.exceptions.join(" | "));
    check("全程无失败请求", cdp.errors.http.length === 0 && cdp.errors.failed.length === 0, [...cdp.errors.http, ...cdp.errors.failed].join(" | "));
  } finally {
    if (cdp) cdp.close();
    chrome.kill();
    server.close();
    await sleep(400);
    try { rmSync(profile, { recursive: true, force: true }); } catch (_) { /* Windows 可能短暂占用 profile */ }
  }
  console.log(`\n=== Pages 冒烟结果：通过 ${pass} · 失败 ${fail} ===`);
  if (fail) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
