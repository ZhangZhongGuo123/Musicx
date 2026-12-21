(function () {
  'use strict';

  // 语言模块：优先翻译动态拼接的文案
  function tr(text, vars) {
    return window.MusicxI18n ? window.MusicxI18n.t(text, vars) : text;
  }

  // 波形颜色跟随主题色：theme-boot.js 已在首屏把 --accent-rgb 写到 :root
  var accentRgbCache = '';
  function accentRgb() {
    if (accentRgbCache) return accentRgbCache;
    try {
      accentRgbCache = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim();
    } catch (error) {
      accentRgbCache = '';
    }
    return accentRgbCache || '34, 211, 238';
  }

  // ---------------------------------------------------------------------
  // 波形背景：阻尼弹性弦
  // 每条波形是一串有质量、有阻尼的采样点，鼠标只施加柔和的压力，
  // 松手后靠自身弹性回弹，并沿波线传播。
  // ---------------------------------------------------------------------
  var canvas = document.getElementById('waveCanvas');
  if (canvas) {
    var ctx = canvas.getContext('2d');
    var W = 0, H = 0, dpr = 1;
    var SP = 8, N = 0;
    var K = 34, C = 6.5, S = 72;
    var RAD = 150, FORCE = 560;
    var mx = null, my = null, tmx = 0, tmy = 0;
    var prevX = null, prevY = null;
    var pulse = 0, energy = 0, hovering = false;
    // 系统“减少动态效果”或外观里的“减少动效”任一生效时，都不播放背景波形动画
    var reduce = (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      || document.documentElement.getAttribute('data-motion') === 'reduce';
    var waves = [];
    var last = 0;
    var raf = 0;

    var layerDefs = [
      { base: 0.22, amp: 12, k: 2 * Math.PI / 460, sp: 0.10, ph: 0.6, a: 0.10, w: 1.1 },
      { base: 0.36, amp: 9, k: 2 * Math.PI / 320, sp: -0.08, ph: 2.1, a: 0.08, w: 1 },
      { base: 0.52, amp: 18, k: 2 * Math.PI / 540, sp: 0.08, ph: 4.0, a: 0.26, w: 1.4 },
      { base: 0.68, amp: 10, k: 2 * Math.PI / 380, sp: -0.10, ph: 1.2, a: 0.09, w: 1 },
      { base: 0.83, amp: 14, k: 2 * Math.PI / 480, sp: 0.07, ph: 3.2, a: 0.15, w: 1.2 }
    ];

    function build() {
      waves = layerDefs.map(function (def) {
        return {
          base: def.base,
          amp: def.amp,
          k: def.k,
          sp: def.sp,
          ph: def.ph,
          a: def.a,
          w: def.w,
          d: new Float32Array(N),
          v: new Float32Array(N),
          ys: new Float32Array(N)
        };
      });
    }

    function layout() {
      W = window.innerWidth;
      H = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      N = Math.max(2, Math.ceil(W / SP) + 1);
      build();
    }

    function physics(h) {
      var damp = Math.exp(-C * h);
      for (var wi = 0; wi < waves.length; wi++) {
        var w = waves[wi];
        var d = w.d, v = w.v, baseY = w.base * H;
        for (var i = 0; i < N; i++) {
          var l = i > 0 ? d[i - 1] : d[i];
          var r = i < N - 1 ? d[i + 1] : d[i];
          var acc = -K * d[i] + S * (l + r - 2 * d[i]);
          if (energy > 0.002) {
            var x = i * SP;
            var dx = x - mx, dy = baseY - my;
            var dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < RAD) {
              var t = 1 - dist / RAD;
              var f = t * t * (3 - 2 * t);
              acc += f * FORCE * energy;
            }
          }
          v[i] = (v[i] + acc * h) * damp;
          d[i] += v[i] * h;
          if (d[i] > 34) { d[i] = 34; v[i] = 0; }
          else if (d[i] < -34) { d[i] = -34; v[i] = 0; }
        }
      }
    }

    function draw(t) {
      ctx.clearRect(0, 0, W, H);
      for (var wi = 0; wi < waves.length; wi++) {
        var w = waves[wi];
        var d = w.d, ys = w.ys, baseY = w.base * H;
        for (var i = 0; i < N; i++) {
          var x = i * SP;
          ys[i] = baseY
            + Math.sin(x * w.k + t * w.sp + w.ph) * w.amp
            + Math.sin(x * w.k * 1.73 - t * w.sp * 0.55 + w.ph * 1.7) * w.amp * 0.28
            + d[i];
        }
        ctx.beginPath();
        ctx.moveTo(0, ys[0]);
        for (var j = 1; j < N - 1; j++) {
          ctx.quadraticCurveTo(j * SP, ys[j], j * SP + SP / 2, (ys[j] + ys[j + 1]) / 2);
        }
        ctx.lineTo((N - 1) * SP, ys[N - 1]);
        ctx.strokeStyle = 'rgba(' + accentRgb() + ', ' + w.a + ')';
        ctx.lineWidth = w.w;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }

    function frame(now) {
      if (!last) last = now;
      var dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!W || !H) {
        raf = requestAnimationFrame(frame);
        return;
      }
      if (mx === null) { mx = W / 2; my = H / 2; tmx = mx; tmy = my; }
      mx += (tmx - mx) * 0.14;
      my += (tmy - my) * 0.14;
      var target = hovering ? pulse : 0;
      pulse *= 0.90;
      energy += (target - energy) * 0.18;
      if (reduce) { energy = 0; pulse = 0; }
      var sub = 2, h = dt / sub;
      for (var s = 0; s < sub; s++) physics(h);
      draw(reduce ? 0 : now / 1000);
      raf = requestAnimationFrame(frame);
    }

    window.addEventListener('pointermove', function (e) {
      if (reduce) return;
      tmx = e.clientX;
      tmy = e.clientY;
      hovering = true;
      if (prevX !== null) {
        var dist = Math.abs(tmx - prevX) + Math.abs(tmy - prevY);
        pulse = Math.max(pulse, Math.min(1, dist / 12));
      }
      prevX = tmx;
      prevY = tmy;
    });
    window.addEventListener('blur', function () { hovering = false; });
    document.addEventListener('pointerout', function (e) {
      if (!e.relatedTarget) hovering = false;
    });
    window.addEventListener('resize', layout);

    layout();
    raf = requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------------
  // 四步向导
  // ---------------------------------------------------------------------
  var stepIdx = 1;
  var nodes = Array.prototype.slice.call(document.querySelectorAll('.step-node'));
  var panels = Array.prototype.slice.call(document.querySelectorAll('.panel'));
  var nextBtn = document.querySelector('[data-action="next"]');
  var backBtn = document.querySelector('[data-action="back"]');
  var note = document.querySelector('[data-role="note"]');
  var summary = document.querySelector('[data-role="summary-engine"]');
  var engines = Array.prototype.slice.call(document.querySelectorAll('.engine'));
  var skipLink = document.getElementById('skipSetup');
  var selected = 'demucs';
  var setupModels = document.getElementById('setupModels');
  var setupLog = document.querySelector('[data-role="setup-log"]');
  var setupTaskState = document.querySelector('[data-role="setup-task-state"]');
  var summaryModelRoot = document.querySelector('[data-role="summary-model-root"]');
  var summaryEnv = document.querySelector('[data-role="pill-summary-env"]');
  var refreshEnvBtn = document.querySelector('[data-action="refresh-env"]');
  var toolsMounted = false;

  // ---------------------------------------------------------------------
  // 本机模型搜索：运行时 + 已有模型目录
  // ---------------------------------------------------------------------
  var discoverFast = document.getElementById('discoverFast');
  var discoverDeep = document.getElementById('discoverDeep');
  var discoverState = document.querySelector('[data-role="discover-state"]');
  var discoverList = document.querySelector('[data-role="discover-list"]');
  var modelTotal = document.querySelector('[data-role="model-total"]');
  var modelSplit = document.querySelector('[data-role="model-split"]');
  var summaryModels = document.querySelector('[data-role="summary-models"]');
  var lastStatus = null;
  var discovering = false;
  var autoSearched = false;

  function api(url, options) {
    return fetch(url, options).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || ('请求失败：' + response.status));
        return data;
      });
    });
  }

  function makeItem(title, meta, badge, ok) {
    var item = document.createElement('div');
    item.className = 'discover-item';
    var head = document.createElement('div');
    head.className = 'discover-head';
    var name = document.createElement('span');
    name.className = 'discover-name';
    name.textContent = title;
    head.appendChild(name);
    if (badge) {
      var tag = document.createElement('span');
      tag.className = 'discover-badge' + (ok ? ' ok' : '');
      tag.textContent = badge;
      head.appendChild(tag);
    }
    item.appendChild(head);
    if (meta) {
      var path = document.createElement('div');
      path.className = 'discover-path';
      path.textContent = meta;
      item.appendChild(path);
    }
    return item;
  }

  function renderStatus(status) {
    lastStatus = status;
    var total = Number(status.total || 0);
    var byEngine = status.by_engine || {};
    var demucsCount = Number(byEngine.demucs || 0);
    var uvrCount = Number(byEngine.uvr || 0);
    if (modelTotal) modelTotal.textContent = tr('{n} 个', { n: total });
    if (modelSplit) modelSplit.textContent = demucsCount + ' / ' + uvrCount;
    if (summaryModels) summaryModels.textContent = tr('{n} 个', { n: total });
    if (status.model_root) {
      if (setupModels && !setupModels.value) setupModels.value = status.model_root;
      if (summaryModelRoot) summaryModelRoot.textContent = status.model_root;
    }

    if (!discoverList) return;
    discoverList.innerHTML = '';
    var runtimes = status.runtimes || [];
    var roots = (status.roots || []).filter(function (item) { return item.exists; });

    ['demucs', 'uvr'].forEach(function (engine) {
      var label = engine === 'demucs' ? 'Demucs' : 'UVR';
      var python = null;
      var exe = null;
      runtimes.forEach(function (item) {
        if (item.engine !== engine) return;
        if (item.kind === 'python' && !python) python = item;
        if (item.kind === 'exe' && !exe) exe = item;
      });
      if (python) {
        discoverList.appendChild(makeItem(label + ' 运行时', python.path, '已找到', true));
      } else if (exe) {
        discoverList.appendChild(makeItem(label + ' 程序', exe.path, '仅找到 GUI', false));
      }
    });

    var shown = roots.slice(0, 6);
    shown.forEach(function (root) {
      discoverList.appendChild(
        makeItem(
          (root.engine === 'demucs' ? 'Demucs' : root.engine === 'uvr' ? 'UVR' : '通用') + ' 模型目录',
          root.path,
          root.source === 'managed' ? '总库' : root.source === 'discovered' ? '自动搜到' : '已登记',
          true
        )
      );
    });
    if (roots.length > shown.length) {
      discoverList.appendChild(makeItem('还有 ' + (roots.length - shown.length) + ' 个目录', '', '', false));
    }
    if (!discoverList.childNodes.length) {
      discoverList.appendChild(makeItem('还没有找到模型', '可以点「深度搜索」，或把已有模型目录填到上面', '', false));
    }
  }

  function setDiscovering(active, deep) {
    discovering = active;
    [discoverFast, discoverDeep].forEach(function (button) {
      if (button) button.disabled = active;
    });
    if (discoverState && active) {
      discoverState.textContent = deep ? '正在深度搜索…' : '正在搜索本机…';
    }
  }

  function runDiscover(deep) {
    if (discovering) return;
    setDiscovering(true, deep);
    api('/api/models/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deep: !!deep })
    }).then(function (data) {
      renderStatus(data.status);
      var found = (data.discover && data.discover.roots ? data.discover.roots.length : 0);
      if (discoverState) {
        discoverState.textContent = found
          ? '找到 ' + found + ' 个模型目录'
          : '没有发现新目录';
      }
    }).catch(function (error) {
      if (discoverState) discoverState.textContent = error.message;
    }).then(function () {
      setDiscovering(false, deep);
      if (discoverState && discoverState.textContent === '') {
        discoverState.textContent = '搜索完成';
      }
    });
  }

  function loadStatus() {
    return api('/api/models').then(function (status) {
      renderStatus(status);
      return status;
    });
  }

  if (discoverFast) {
    discoverFast.addEventListener('click', function () { runDiscover(false); });
  }
  if (discoverDeep) {
    discoverDeep.addEventListener('click', function () { runDiscover(true); });
  }

  function setPill(selector, text, level) {
    var element = document.querySelector(selector);
    if (!element) return;
    element.textContent = text;
    var kind = level === true ? 'ok' : level;
    element.className = 'pill' + (kind === 'ok' ? ' ok' : kind === 'warn' ? ' warn' : '');
  }

  function formatBytes(bytes) {
    var value = Number(bytes || 0);
    if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(0) + ' MB';
    return Math.round(value / 1024) + ' KB';
  }

  function renderSetupState(state) {
    var environment = state.environment || {};
    var python = environment.python || {};
    var pythonMeta = document.querySelector('[data-role="meta-python"]');
    if (pythonMeta) {
      pythonMeta.textContent = (python.version || '未知版本') + ' · ' + (python.executable || '');
    }
    setPill('[data-role="pill-python"]', python.ok ? '就绪' : '版本过低', python.ok ? 'ok' : 'warn');

    var dependencies = environment.dependencies || {};
    var depsMeta = document.querySelector('[data-role="meta-deps"]');
    if (depsMeta) {
      depsMeta.textContent = 'Flask ' + (dependencies.flask || '?')
        + ' · numpy ' + (dependencies.numpy || '?') + ' · SQLite';
    }
    setPill('[data-role="pill-deps"]', '就绪', 'ok');

    var disk = environment.disk || {};
    var diskMeta = document.querySelector('[data-role="meta-disk"]');
    if (diskMeta) {
      var paths = environment.paths || {};
      diskMeta.textContent = (paths.data ? paths.data + ' · ' : '')
        + tr('剩余 {free} / 共 {total}', { free: formatBytes(disk.free), total: formatBytes(disk.total) });
    }
    setPill(
      '[data-role="pill-disk"]',
      disk.free > 2 * 1024 * 1024 * 1024 ? '充足' : '空间偏少',
      disk.free > 2 * 1024 * 1024 * 1024 ? 'ok' : 'warn'
    );

    if (setupModels && !setupModels.value && state.model_root) {
      setupModels.value = state.model_root;
    }
    if (summaryModelRoot) {
      summaryModelRoot.textContent = state.model_root || tr('未设置（使用默认目录）');
    }
  }

  function loadSetupState() {
    return api('/api/setup/state').then(function (state) {
      renderSetupState(state);
      return state;
    });
  }

  function loadEngines(force) {
    return api('/api/engines' + (force ? '?force=1' : '')).then(function (data) {
      var ffmpeg = data.ffmpeg || {};
      setPill(
        '[data-role="pill-ffmpeg"]',
        ffmpeg.available ? '就绪' : '缺失',
        ffmpeg.available ? 'ok' : 'warn'
      );
      var ffmpegMeta = document.querySelector('[data-role="meta-ffmpeg"]');
      if (ffmpegMeta) {
        ffmpegMeta.textContent = ffmpeg.available
          ? (ffmpeg.version || '可用') + ' · ' + (ffmpeg.path || 'ffmpeg')
          : (ffmpeg.error || '未找到 FFmpeg');
      }

      var demucs = data.demucs || {};
      setPill(
        '[data-role="pill-demucs"]',
        demucs.available ? '就绪' : '可选未装',
        demucs.available ? 'ok' : ''
      );
      var demucsMeta = document.querySelector('[data-role="meta-demucs"]');
      if (demucsMeta) {
        demucsMeta.textContent = demucs.available
          ? (demucs.device || 'CPU') + ' · ' + (demucs.python || '')
          : (demucs.error || '未找到 Demucs 运行环境');
      }

      var uvr = data.uvr || {};
      setPill(
        '[data-role="pill-uvr"]',
        uvr.available ? '就绪' : '可选未装',
        uvr.available ? 'ok' : ''
      );
      var uvrMeta = document.querySelector('[data-role="meta-uvr"]');
      if (uvrMeta) {
        uvrMeta.textContent = uvr.available
          ? (uvr.device || 'CPU') + ' · UVR6 ' + (uvr.version || '') + ' · ' + (uvr.models_dir || '')
          : (uvr.error || '未检测到 UVR6（装好即自动启用）');
      }

      if (summaryEnv) {
        var pymss = data.pymss || {};
        var ready = !!(ffmpeg.available && (demucs.available || uvr.available || pymss.available));
        summaryEnv.textContent = ready ? '就绪' : '基础可用';
        summaryEnv.className = 'pill' + (ready ? ' ok' : ' warn');
      }
      return data;
    }).catch(function () {
      if (summaryEnv) {
        summaryEnv.textContent = '检测失败';
        summaryEnv.className = 'pill warn';
      }
    });
  }

  function renderProcessSummary(state, engines, status) {
    if (!setupLog) return;
    var lines = [];
    var environment = (state && state.environment) || {};
    var python = environment.python || {};
    lines.push('Python ' + (python.version || tr('未知')) + ' · ' + tr(python.ok ? '就绪' : '版本过低'));
    var dependencies = environment.dependencies || {};
    lines.push(tr('依赖 Flask {flask} · numpy {numpy}', { flask: dependencies.flask || '?', numpy: dependencies.numpy || '?' }));
    if (engines) {
      lines.push('FFmpeg ' + tr(engines.ffmpeg && engines.ffmpeg.available ? '就绪' : '缺失'));
      if (engines.demucs) {
        lines.push('Demucs ' + (engines.demucs.available ? tr('就绪') + ' · ' + (engines.demucs.device || 'CPU') : tr('未安装')));
      }
      if (engines.uvr) {
        lines.push('UVR ' + (engines.uvr.available ? tr('就绪') + ' · ' + (engines.uvr.device || 'CPU') : tr('未安装')));
      }
      if (engines.pymss) {
        lines.push('PyMSS ' + (engines.pymss.available ? tr('就绪') + ' · ' + (engines.pymss.device || 'CPU') : tr('未安装')));
      }
    }
    if (status) {
      var byEngine = status.by_engine || {};
      lines.push(tr('模型索引 {n} 个（Demucs {demucs} / UVR {uvr}）', {
        n: Number(status.total || 0),
        demucs: Number(byEngine.demucs || 0),
        uvr: Number(byEngine.uvr || 0),
      }));
    }
    setupLog.textContent = lines.join('\n');
  }

  function refreshEnvironment() {
    if (setupTaskState) setupTaskState.textContent = '重新检测中…';
    if (setupLog) setupLog.textContent = tr('正在重新检测本机环境…');
    var statePromise = loadSetupState().catch(function () { return null; });
    var enginesPromise = loadEngines(true).catch(function () { return null; });
    var modelsPromise = loadStatus().catch(function () { return null; });
    Promise.all([statePromise, enginesPromise, modelsPromise]).then(function (results) {
      renderProcessSummary(results[0], results[1], results[2]);
      if (setupTaskState) setupTaskState.textContent = tr('检测完成');
    }).catch(function (error) {
      if (setupTaskState) setupTaskState.textContent = error.message;
    });
  }

  function mountTools() {
    if (toolsMounted || !window.MusicxTools) return;
    toolsMounted = true;
    window.MusicxTools.mount(document.getElementById('setupTools'), { compact: true });
  }

  if (refreshEnvBtn) {
    refreshEnvBtn.addEventListener('click', refreshEnvironment);
  }

  var initialPython = loadSetupState().catch(function () { return null; });
  var initialEngines = loadEngines().catch(function () { return null; });
  var initialModels = loadStatus().catch(function () { return null; });
  Promise.all([initialPython, initialEngines, initialModels]).then(function (results) {
    renderProcessSummary(results[0], results[1], results[2]);
    if (setupTaskState) setupTaskState.textContent = tr('检测完成');
  }).catch(function (error) {
    if (setupTaskState) setupTaskState.textContent = error.message;
  });

  function finish(skipped) {
    var payload = {
      skipped: !!skipped,
      engine: selected,
      model_root: setupModels ? setupModels.value.trim() : ''
    };
    if (note) note.textContent = '正在保存配置…';
    api('/api/setup/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function () {
      try {
        localStorage.setItem('musicx.setup.done', '1');
        localStorage.setItem('musicx.setup.engine', selected);
      } catch (err) { /* 隐私模式下忽略 */ }
      window.location.href = './index.html';
    }).catch(function (error) {
      if (note) note.textContent = error.message;
    });
  }

  function engineLabel() {
    if (selected === 'uvr') return 'UVR / RoFormer';
    if (selected === 'pymss') return 'PyMSS';
    return 'Demucs';
  }

  var stepCount = nodes.length || 5;

  function render() {
    nodes.forEach(function (node, i) {
      node.classList.toggle('is-active', i + 1 === stepIdx);
      node.classList.toggle('is-done', i + 1 < stepIdx);
    });
    panels.forEach(function (panel) {
      panel.classList.toggle('is-active', Number(panel.getAttribute('data-panel')) === stepIdx);
    });
    backBtn.disabled = stepIdx === 1;
    nextBtn.textContent = stepIdx === stepCount ? '进入工作区' : '继续';
    if (summary) summary.textContent = engineLabel();
    if (stepIdx === 2) mountTools();
    if (stepIdx === 3 && !autoSearched) {
      autoSearched = true;
      runDiscover(false);
    }
  }

  if (nextBtn && backBtn) {
    backBtn.addEventListener('click', function () {
      if (stepIdx > 1) {
        stepIdx--;
        if (note) note.textContent = '';
        render();
      }
    });
    nextBtn.addEventListener('click', function () {
      if (stepIdx < stepCount) {
        stepIdx++;
        if (note) note.textContent = '';
        render();
        return;
      }
      if (note) note.textContent = '配置已保存';
      finish(false);
    });
  }

  engines.forEach(function (btn) {
    btn.addEventListener('click', function () {
      selected = btn.getAttribute('data-engine');
      engines.forEach(function (item) {
        item.setAttribute('aria-pressed', item === btn ? 'true' : 'false');
      });
      if (summary) summary.textContent = engineLabel();
    });
  });

  if (skipLink) {
    skipLink.addEventListener('click', function (e) {
      e.preventDefault();
      finish(true);
    });
  }

  render();
})();
