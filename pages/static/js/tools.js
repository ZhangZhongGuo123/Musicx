(function () {
  'use strict';

  // 语言模块：工具页的数据多来自后端（中文原文），渲染时逐段翻译
  function tr(text, vars) {
    return window.MusicxI18n ? window.MusicxI18n.t(text, vars) : text;
  }

  var state = {
    root: null,
    options: { compact: false },
    data: null,
    loading: false,
    busy: null,
    task: null,
    pollTimer: 0,
    catalog: {
      engine: 'uvr',
      items: [],
      total: 0,
      cached: 0,
      loading: false,
      loaded: false,
      error: '',
      reqId: 0
    },
    search: '',
    download: null,
    manager: null,
    installQueue: null,
    batchIndex: 0,
    batchTotal: 0,
    activeInstallId: '',
    gpu: null
  };

  function api(url, options) {
    return fetch(url, options).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error((data && data.error) || ('请求失败：' + response.status));
        return data;
      });
    });
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    var value = Number(bytes || 0);
    if (!value) return '';
    if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(0) + ' MB';
    return Math.round(value / 1024) + ' KB';
  }

  function needsGpuUpgrade(tool) {
    var status = tool.status || {};
    return Boolean(
      state.gpu
      && state.gpu.cuda
      && tool.gpu_capable
      && status.available
      && status.runtime !== 'GPU'
    );
  }

  function toolStateText(tool) {
    var status = tool.status || {};
    if (status.available) {
      if (needsGpuUpgrade(tool)) return { text: '已安装 · CPU', kind: 'warn' };
      if (status.runtime === 'GPU') return { text: '已安装 · GPU', kind: 'ok' };
      return { text: '已安装', kind: 'ok' };
    }
    if (tool.required) return { text: '缺失 · 必需', kind: 'warn' };
    if (tool.detect_only || tool.id === 'rubberband') return { text: '随 FFmpeg', kind: '' };
    return { text: '可选未装', kind: '' };
  }

  function toolDetail(tool) {
    var status = tool.status || {};
    var parts = [];
    if (status.available) {
      if (status.runtime) parts.push(tr(status.runtime === 'GPU' ? 'GPU 加速' : 'CPU 运行'));
      if (status.version) parts.push(status.version);
      if (status.gpu) parts.push(status.gpu);
      if (status.models_total) {
        parts.push(tr('模型 {n}/{total}', { n: Number(status.models_cached || 0), total: Number(status.models_total) }));
      }
      if (status.path) parts.push(status.path);
    } else {
      if (tool.approx_size) parts.push(tool.approx_size);
      if (status.error) parts.push(status.error);
    }
    return parts.filter(Boolean).map(function (part) { return tr(part); });
  }

  function toolCard(tool) {
    var status = tool.status || {};
    var available = Boolean(status.available);
    var stateInfo = toolStateText(tool);
    var detail = toolDetail(tool);
    var installable = !tool.detect_only && tool.id !== 'rubberband';
    var homepage = tool.homepage
      ? '<a class="tools-link" href="' + esc(tool.homepage) + '" target="_blank" rel="noopener">官网 / 手动下载</a>'
      : '';
    var actions = '';
    var upgrade = needsGpuUpgrade(tool);
    if (upgrade) {
      actions = [
        '<div class="tool-actions">',
        '<button type="button" class="tool-btn primary" data-install="' + esc(tool.id) + '">升级为 GPU 版</button>',
        '<span class="tool-note">检测到 NVIDIA 显卡，当前是 CPU 版本，点击自动重装 CUDA 版本。</span>',
        homepage,
        '</div>'
      ].join('');
    } else if (!available && installable) {
      actions = [
        '<div class="tool-actions">',
        '<button type="button" class="tool-btn primary" data-install="' + esc(tool.id) + '">下载安装</button>',
        tool.install_note ? '<span class="tool-note">' + esc(tr(tool.install_note)) + '</span>' : '',
        homepage,
        '</div>'
      ].join('');
    } else if (tool.install_note || homepage) {
      actions = '<div class="tool-actions">'
        + (tool.install_note ? '<span class="tool-note">' + esc(tr(tool.install_note)) + '</span>' : '')
        + homepage
        + '</div>';
    }
    return [
      '<article class="tool-card' + (tool.required ? ' is-required' : '') + (available ? ' is-ready' : '') + '">',
      '  <div class="tool-card-head">',
      '    <div>',
      '      <div class="tool-name">' + esc(tool.name),
      tool.required ? '<span class="tool-badge required">必需</span>' : '',
      '      </div>',
      '      <div class="tool-tagline">' + esc(tr(tool.tagline || '')) + '</div>',
      '    </div>',
      '    <span class="tool-state ' + esc(stateInfo.kind) + '">' + esc(tr(stateInfo.text)) + '</span>',
      '  </div>',
      '  <p class="tool-desc">' + esc(tr(tool.desc || '')) + '</p>',
      detail.length ? '<div class="tool-meta">' + detail.map(esc).join(' · ') + '</div>' : '',
      actions,
      '</article>'
    ].join('');
  }

  function renderToolsSection() {
    var data = state.data;
    if (!data) {
      return '<div class="catalog-empty">' + (state.loading ? '正在检测本机工具…' : '还没有工具信息') + '</div>';
    }
    var categories = data.categories || [];
    var tools = data.tools || [];
    var html = [];
    categories.forEach(function (category) {
      var items = tools.filter(function (tool) { return tool.category === category.id; });
      if (!items.length) return;
      html.push('<div class="tools-category">' + esc(tr(category.title)) + '</div>');
      html.push('<div class="tool-grid">');
      items.forEach(function (tool) { html.push(toolCard(tool)); });
      html.push('</div>');
    });
    return html.join('');
  }

  function catalogTabs() {
    var engines = [
      { id: 'demucs', label: 'Demucs' },
      { id: 'uvr', label: 'UVR / MDX / RoFormer' },
      { id: 'pymss', label: 'PyMSS' }
    ];
    return engines.map(function (engine) {
      return '<button type="button" class="catalog-tab' + (state.catalog.engine === engine.id ? ' active' : '') + '" data-cat-engine="' + engine.id + '">' + engine.label + '</button>';
    }).join('');
  }

  function renderCatalogSection() {
    if (state.options.compact) {
      return [
        '<p class="tools-hint">模型权重可以提前下载，避免首次分离时长时间等待。',
        '打开 <a class="tools-link" href="./tools.html" target="_blank" rel="noopener">完整工具页</a> 浏览并预下载全部模型。</p>'
      ].join('');
    }
    return [
      '<section class="tools-section">',
      '  <div class="tools-section-head">',
      '    <h2>模型下载</h2>',
      '    <div class="catalog-head-right">',
      '      <span class="catalog-summary" data-role="catalog-summary">' + catalogSummaryText() + '</span>',
      '      <button type="button" class="tool-btn" id="openModelManager" title="管理模型搜索目录：启用/停用、添加目录">模型目录管理</button>',
      '    </div>',
      '  </div>',
      '  <div class="catalog-toolbar">',
      '    <div class="catalog-tabs">' + catalogTabs() + '</div>',
      '    <input id="catalogSearch" class="catalog-search" type="search" placeholder="搜索模型名称或分类" autocomplete="off" value="' + esc(state.search) + '">',
      '    <button type="button" class="tool-btn" id="catalogRefresh">刷新目录</button>',
      '  </div>',
      '  <div class="catalog-body" id="catalogBody"></div>',
      '  <p class="tools-hint">UVR 与 PyMSS 的目录来自官方模型库；模型权重通用，GPU/CPU 由引擎运行时决定，安装 GPU 版引擎后会自动走 CUDA。</p>',
      '</section>'
    ].join('');
  }

  function catalogSummaryText() {
    if (state.catalog.loading) return '正在读取模型目录…';
    if (state.catalog.error) return tr(state.catalog.error);
    if (!state.catalog.loaded) return '选择引擎后加载';
    return tr('已下载 {cached} / {total}', { cached: state.catalog.cached, total: state.catalog.total });
  }

  function groupModels(items, engine) {
    var groups = {};
    items.forEach(function (item) {
      var group = item.group || '其他';
      if (!groups[group]) groups[group] = [];
      groups[group].push(item);
    });
    var preferred = engine === 'demucs'
      ? ['推荐', '多轨', '更多模型']
      : ['人声 / 伴奏', '高精度 RoFormer', '四轨 / 多轨', '多轨 / 分乐器', '修复 / 降噪', '降噪 / 去混响', '卡拉 OK', '卡拉 OK / 主唱和声', '人群 / 特殊'];
    var keys = Object.keys(groups);
    keys.sort(function (a, b) {
      var indexA = preferred.indexOf(a);
      var indexB = preferred.indexOf(b);
      if (indexA < 0) indexA = 99;
      if (indexB < 0) indexB = 99;
      if (indexA !== indexB) return indexA - indexB;
      return a.localeCompare(b);
    });
    return keys.map(function (key) {
      return { title: key, models: groups[key] };
    });
  }

  var ARCH_LABELS = {
    'mel_band_roformer': 'Mel-Band RoFormer',
    'bs_roformer': 'BS-RoFormer',
    'roformer': 'RoFormer',
    'conformer': 'Conformer',
    'mdx23c': 'MDX23C',
    'mdx': 'MDX-Net',
    'mdxc': 'MDX-Net C',
    'vr': 'VR Arch',
    'scnet': 'SCNet',
    'apollo': 'Apollo',
    'bandit': 'Bandit',
    'bandit_v2': 'Bandit v2',
    'htdemucs': 'HTDemucs',
    'demucs': 'Demucs',
    'legacy_demucs': 'Demucs',
    'legacy_tasnet': 'TasNet',
    'spleeter': 'Spleeter'
  };

  var STEM_LABELS = {
    vocals: '人声',
    vocal: '人声',
    voices: '人声',
    instrumental: '伴奏',
    instrument: '伴奏',
    accompaniment: '伴奏',
    drums: '鼓',
    bass: '贝斯',
    other: '其他',
    piano: '钢琴',
    guitar: '吉他',
    crowd: '人群',
    speech: '语音',
    music: '音乐',
    noise: '噪声',
    reverb: '混响',
    dry: '干声',
    echo: '回声',
    karaoke: '卡拉OK',
    lead: '主唱',
    backing: '和声',
    aspiration: '气声',
    bleed: '串音',
    sfx: '音效',
    effects: '音效',
    center: '中置',
    wide: '宽声场',
    similarity: '相似',
    difference: '差异',
    restored: '修复',
    clean: '干净'
  };

  function archLabel(value) {
    var text = String(value || '').trim();
    if (!text) return '';
    return ARCH_LABELS[text.toLowerCase()] || text;
  }

  function stemLabel(value) {
    var text = String(value || '').trim();
    if (!text) return '';
    return text
      .split('/')
      .map(function (part) {
        var item = part.trim();
        if (!item) return '';
        var label = STEM_LABELS[item.toLowerCase()];
        if (label) return label;
        var negative = item.toLowerCase().match(/^no\s+(.+)$/);
        if (negative && STEM_LABELS[negative[1]]) return tr('无' + STEM_LABELS[negative[1]]);
        return item;
      })
      .filter(Boolean)
      .join(' / ');
  }

  function modelRow(item, engine) {
    var cached = Boolean(item.cached || item.reused_from);
    var meta = [];
    if (item.arch) meta.push(archLabel(item.arch));
    if (item.stems && item.stems.length) meta.push(tr(item.stems.map(stemLabel).join(' / ')));
    var size = formatBytes(item.size);
    if (size) meta.push(size);
    if (item.supported === false) meta.push(tr('当前版本不支持'));
    var engineTool = (state.data && state.data.tools || []).find(function (tool) { return tool.id === engine; });
    var engineReady = Boolean(engineTool && engineTool.status && engineTool.status.available);
    var dl = state.download && state.download.engine === engine && state.download.model === item.id ? state.download : null;
    var buttonLabel = engine === 'uvr' ? '在 UVR6 安装' : '下载';
    var action = '';
    if (cached || engine === 'demucs' || !state.data) {
      // 工具还在检测时不渲染按钮，避免把"还在检测"误报成"先安装引擎"
      action = '';
    } else if (!engineReady) {
      action = '<span class="catalog-badge">先安装引擎</span>';
    } else if (dl && dl.status === 'running') {
      // 保留 data-download：paintDownloadRow 靠它找到按钮才能刷新百分比
      action = '<button type="button" class="tool-btn" data-download="' + esc(item.id) + '" data-engine="' + esc(engine) + '" disabled>' + esc(tr('下载中 {pct}%', { pct: dl.pct })) + '</button>';
    } else if (dl && dl.status === 'error') {
      action = '<button type="button" class="tool-btn" data-download="' + esc(item.id) + '" data-engine="' + esc(engine) + '">重试</button>';
    } else {
      action = '<button type="button" class="tool-btn" data-download="' + esc(item.id) + '" data-engine="' + esc(engine) + '">' + buttonLabel + '</button>';
    }
    var label = String(item.label || item.id);
    var showId = label.toLowerCase() !== String(item.id).toLowerCase();
    var running = Boolean(dl && dl.status === 'running');
    var failed = Boolean(dl && dl.status === 'error');
    return [
      '<div class="catalog-model-item" data-row-engine="' + esc(engine) + '" data-row-model="' + esc(item.id) + '">',
      '  <div class="catalog-model' + (cached ? ' is-cached' : '') + (running ? ' is-downloading' : '') + '">',
      '    <div class="catalog-model-main">',
      '      <span class="catalog-model-name">' + esc(label) + '</span>',
      showId ? '      <span class="catalog-model-id">' + esc(item.id) + '</span>' : '',
      '    </div>',
      meta.length ? '    <span class="catalog-model-meta">' + esc(meta.join(' · ')) + '</span>' : '',
      '    <span class="catalog-badge' + (cached ? ' ok' : '') + '">' + (item.reused_from ? '复用本地' : cached ? '已下载' : '未下载') + '</span>',
      '    ' + action,
      '  </div>',
      '  <div class="catalog-row-progress' + (running ? '' : ' hidden') + '"><div class="catalog-row-fill" style="width:' + ((dl && dl.pct) || 0) + '%"></div></div>',
      '  <div class="catalog-row-error' + (failed ? '' : ' hidden') + '">' + (failed ? esc(tr(dl.error || '下载失败')) : '') + '</div>',
      '</div>'
    ].join('\n');
  }

  // 只改正在下载/失败的那一行，避免每秒重绘 345 行导致列表闪烁
  function paintDownloadRow() {
    var body = state.root && state.root.querySelector('#catalogBody');
    if (!body) return;
    var dl = state.download;
    body.querySelectorAll('.catalog-model-item').forEach(function (wrap) {
      if (!dl || wrap.getAttribute('data-row-engine') !== dl.engine || wrap.getAttribute('data-row-model') !== dl.model) {
        var staleBar = wrap.querySelector('.catalog-row-progress');
        if (staleBar) staleBar.classList.add('hidden');
        var staleErr = wrap.querySelector('.catalog-row-error');
        if (staleErr) staleErr.classList.add('hidden');
        var staleRow = wrap.querySelector('.catalog-model');
        if (staleRow) staleRow.classList.remove('is-downloading');
        return;
      }
      var running = dl.status === 'running';
      var failed = dl.status === 'error';
      var row = wrap.querySelector('.catalog-model');
      var btn = wrap.querySelector('[data-download]');
      var bar = wrap.querySelector('.catalog-row-progress');
      var fill = wrap.querySelector('.catalog-row-fill');
      var err = wrap.querySelector('.catalog-row-error');
      if (row) row.classList.toggle('is-downloading', running);
      if (bar) bar.classList.toggle('hidden', !running);
      if (fill) fill.style.width = dl.pct + '%';
      if (err) {
        err.classList.toggle('hidden', !failed);
        if (failed) err.textContent = tr(dl.error || '下载失败');
      }
      if (btn) {
        if (running) {
          btn.disabled = true;
          btn.textContent = tr('下载中 {pct}%', { pct: dl.pct });
        } else if (failed) {
          btn.disabled = false;
          btn.textContent = tr('重试');
        } else {
          btn.disabled = false;
          btn.textContent = tr(btn.getAttribute('data-engine') === 'uvr' ? '在 UVR6 安装' : '下载');
        }
      }
    });
  }

  function renderCatalogBody() {
    var body = state.root.querySelector('#catalogBody');
    if (!body) return;
    if (state.catalog.loading && !state.catalog.items.length) {
      body.innerHTML = '<div class="catalog-empty">正在读取模型目录…</div>';
      return;
    }
    if (state.catalog.error) {
      body.innerHTML = '<div class="catalog-empty">' + esc(tr(state.catalog.error)) + '</div>';
      return;
    }
    var keyword = state.search.trim().toLowerCase();
    var items = state.catalog.items.filter(function (item) {
      if (!keyword) return true;
      return (String(item.label || '') + ' ' + String(item.id || '') + ' ' + String(item.group || '')).toLowerCase().indexOf(keyword) >= 0;
    });
    if (!items.length) {
      body.innerHTML = '<div class="catalog-empty">没有匹配的模型</div>';
      return;
    }
    var groups = groupModels(items, state.catalog.engine);
    var html = [];
    groups.forEach(function (group) {
      html.push('<h3 class="catalog-group-title">' + esc(tr(group.title)) + ' · ' + group.models.length + '</h3>');
      html.push('<div class="catalog-list">');
      group.models.forEach(function (item) { html.push(modelRow(item, state.catalog.engine)); });
      html.push('</div>');
    });
    body.innerHTML = html.join('');
    var summary = state.root.querySelector('[data-role="catalog-summary"]');
    if (summary) summary.textContent = catalogSummaryText();
  }

  function renderTask() {
    var box = state.root.querySelector('[data-role="tools-task"]');
    if (!box) return;
    var task = state.task;
    var active = Boolean(task || state.busy);
    box.classList.toggle('hidden', !active);
    if (!active) return;
    var message = box.querySelector('[data-role="task-message"]');
    var pctEl = box.querySelector('[data-role="task-pct"]');
    var fill = box.querySelector('[data-role="task-fill"]');
    var log = box.querySelector('[data-role="task-log"]');
    var progress = task && typeof task.progress === 'number' ? task.progress : 0;
    var pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
    var labels = { queued: '排队中', running: '进行中', done: '完成', error: '失败', cancelled: '已取消' };
    var status = task && task.status ? task.status : 'running';
    if (message) {
      var baseMsg = (task && (task.message || task.error)) || (state.busy ? state.busy.label : '');
      message.textContent = tr(baseMsg);
      if (labels[status] && status !== 'running') message.textContent += ' · ' + tr(labels[status]);
    }
    if (pctEl) pctEl.textContent = pct + '%';
    if (fill) fill.style.width = pct + '%';
    if (log) {
      log.textContent = tr((task && task.log) || (state.busy ? state.busy.label : ''));
      log.scrollTop = log.scrollHeight;
    }
    var busy = Boolean(state.busy || state.installQueue);
    state.root.querySelectorAll('[data-install]').forEach(function (button) {
      button.disabled = busy;
      if (busy && state.activeInstallId && button.getAttribute('data-install') === state.activeInstallId) {
        button.textContent = tr('安装中…');
      }
    });
    var installAll = state.root.querySelector('#toolsInstallAll');
    if (installAll) installAll.disabled = busy;
  }

  function render() {
    if (!state.root) return;
    var toolsHtml = state.data
      ? renderToolsSection()
      : '<div class="catalog-empty">' + (state.loading ? '正在检测本机工具…' : '等待检测') + '</div>';
    var missingInstallable = state.data
      ? state.data.tools.filter(function (tool) {
        return (!tool.detect_only && tool.id !== 'rubberband')
          && (!(tool.status && tool.status.available) || needsGpuUpgrade(tool));
      }).length
      : 0;
    var gpu = state.gpu || {};
    var gpuText = gpu.cuda
      ? tr('已检测到 {gpu} · 优先安装 GPU 版本', { gpu: gpu.name || 'NVIDIA GPU' })
      : (gpu.name ? tr('检测到 {gpu}，但没有可用的 CUDA · 安装 CPU 版本', { gpu: gpu.name }) : tr('未检测到可用 GPU · 安装 CPU 版本'));
    state.root.innerHTML = [
      '<div class="tools-head">',
      '  <div>',
      '    <h1>' + (state.options.compact ? '工具与运行环境' : '工具与模型中心') + '</h1>',
      '    <p>' + (state.options.compact
        ? 'FFmpeg 为必需组件；分离引擎可稍后安装，不影响基础编辑。'
        : 'FFmpeg 为必需组件；Demucs、UVR、PyMSS 与模型权重都可以在这里按需下载。') + '</p>',
      '    <p class="gpu-line">' + esc(gpuText) + '</p>',
      '  </div>',
      '  <div class="tools-head-actions">',
      missingInstallable > 0
        ? '<button type="button" class="tool-btn primary" id="toolsInstallAll">' + esc(tr('一键安装 / 升级（{n}）', { n: missingInstallable })) + '</button>'
        : '',
      '    <button type="button" class="tool-btn" id="toolsRefresh">重新检测</button>',
      '  </div>',
      '</div>',
      '<section class="tools-section">',
      '  <div class="tools-section-head"><h2>工具</h2><span class="sub">' + (state.loading ? '检测中…' : '安装完成后无需重启') + '</span></div>',
      toolsHtml,
      '</section>',
      renderCatalogSection(),
      '<div class="tools-task hidden" data-role="tools-task">',
      '  <div class="tools-task-head"><span data-role="task-message"></span><span data-role="task-pct">0%</span><button type="button" class="tools-task-close" data-role="task-close" title="关闭">×</button></div>',
      '  <div class="tools-progress"><div class="tools-progress-fill" data-role="task-fill"></div></div>',
      '  <pre class="tools-log" data-role="task-log"></pre>',
      '</div>'
    ].join('');
    bind();
    renderTask();
    if (!state.options.compact) {
      renderCatalogBody();
      if (!state.catalog.loaded && !state.catalog.loading) loadCatalog(state.catalog.engine);
    }
  }

  function bind() {
    var refresh = state.root.querySelector('#toolsRefresh');
    if (refresh) {
      refresh.addEventListener('click', function () { loadTools(true); });
    }
    var installAll = state.root.querySelector('#toolsInstallAll');
    if (installAll) {
      installAll.addEventListener('click', installAllMissing);
    }
    var taskClose = state.root.querySelector('[data-role="task-close"]');
    if (taskClose) {
      taskClose.addEventListener('click', function () {
        state.task = null;
        state.busy = null;
        if (state.download && state.download.status !== 'running') state.download = null;
        renderTask();
        renderCatalogBody();
      });
    }
    state.root.querySelectorAll('[data-install]').forEach(function (button) {
      button.addEventListener('click', function () {
        installTool(button.getAttribute('data-install'));
      });
    });
    state.root.querySelectorAll('[data-cat-engine]').forEach(function (button) {
      button.addEventListener('click', function () {
        var engine = button.getAttribute('data-cat-engine');
        if (engine === state.catalog.engine && state.catalog.loaded) return;
        state.catalog.engine = engine;
        state.catalog.items = [];
        state.catalog.total = 0;
        state.catalog.cached = 0;
        state.catalog.loaded = false;
        // 上一个引擎的目录请求可能还在飞：不复位 loading 会让新引擎永远等不到加载
        state.catalog.loading = false;
        state.catalog.error = '';
        state.search = '';
        try { localStorage.setItem('musicx.tools.engine', engine); } catch (err) { /* 忽略 */ }
        render();
      });
    });
    var search = state.root.querySelector('#catalogSearch');
    if (search) {
      search.addEventListener('input', function () {
        state.search = search.value;
        renderCatalogBody();
      });
    }
    var catalogRefresh = state.root.querySelector('#catalogRefresh');
    if (catalogRefresh) {
      catalogRefresh.addEventListener('click', function () {
        loadCatalog(state.catalog.engine, true);
      });
    }
    var openManager = state.root.querySelector('#openModelManager');
    if (openManager) {
      openManager.addEventListener('click', openModelManager);
    }
    // 目录行由 renderCatalogBody 异步生成，绑在会一直被替换的按钮上会失效，
    // 这里委托给 #catalogBody 容器（容器只在 render() 重建时换一次）。
    var catalogBody = state.root.querySelector('#catalogBody');
    if (catalogBody) {
      catalogBody.addEventListener('click', function (event) {
        var target = event.target && event.target.closest ? event.target.closest('[data-download]') : null;
        if (!target) return;
        downloadModel(target.getAttribute('data-engine'), target.getAttribute('data-download'));
      });
    }
  }

  function loadTools(force) {
    state.loading = true;
    if (!state.data) render();
    api('/api/tools' + (force ? '?force=1' : '')).then(function (data) {
      state.data = data;
      state.gpu = (data.system && data.system.gpu) || null;
      state.loading = false;
      render();
    }).catch(function (error) {
      state.loading = false;
      state.data = null;
      render();
      setTaskError(error.message);
    });
  }

  function loadCatalog(engine, force) {
    state.catalog.engine = engine;
    state.catalog.loading = true;
    state.catalog.error = '';
    state.catalog.reqId = Number(state.catalog.reqId || 0) + 1;
    var reqId = state.catalog.reqId;
    renderCatalogBody();
    var summary = state.root.querySelector('[data-role="catalog-summary"]');
    if (summary) summary.textContent = catalogSummaryText();
    api('/api/models/catalog?engine=' + encodeURIComponent(engine) + (force ? '&force=1' : '')).then(function (data) {
      // 期间切了引擎：丢弃旧请求的结果，别把上个目录的内容灌进来
      if (reqId !== state.catalog.reqId) return;
      state.catalog.items = data.models || [];
      state.catalog.total = Number(data.total || 0);
      state.catalog.cached = Number(data.cached || 0);
      state.catalog.loaded = true;
      state.catalog.loading = false;
      renderCatalogBody();
    }).catch(function (error) {
      if (reqId !== state.catalog.reqId) return;
      state.catalog.loading = false;
      state.catalog.loaded = true;
      state.catalog.error = error.message;
      renderCatalogBody();
    });
  }

  function setTaskError(message) {
    state.busy = null;
    state.task = { status: 'error', message: message, progress: 0, log: message };
    renderTask();
  }

  function pollTask(taskId, label, onDone) {
    state.busy = { id: taskId, label: label };
    state.task = { status: 'queued', message: label, progress: 0, log: '' };
    renderTask();
    clearTimeout(state.pollTimer);
    var tick = function () {
      api('/api/tasks/' + encodeURIComponent(taskId)).then(function (task) {
        state.task = task;
        renderTask();
        if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
          state.busy = null;
          state.activeInstallId = '';
          if (onDone) onDone(task.status === 'done', task);
          return;
        }
        state.pollTimer = setTimeout(tick, 800);
      }).catch(function (error) {
        state.activeInstallId = '';
        setTaskError(error.message);
      });
    };
    tick();
  }

  function installTool(toolId, options) {
    options = options || {};
    if (state.busy) return;
    state.activeInstallId = toolId;
    state.busy = { label: options.label || tr('正在安装 {tool}…', { tool: toolId }) };
    state.task = { status: 'running', message: tr('正在启动安装…'), progress: 0.01, log: '' };
    renderTask();
    api('/api/tools/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: toolId })
    }).then(function (data) {
      pollTask(data.task_id, options.label || tr('正在安装 {tool}…', { tool: toolId }), function (success) {
        if (!options.silent) loadTools(true);
        if (options.onDone) options.onDone(success);
      });
    }).catch(function (error) {
      state.activeInstallId = '';
      setTaskError(error.message);
      loadTools(true);
      if (options.onDone) options.onDone(false);
    });
  }

  function installAllMissing() {
    if (!state.data || state.installQueue) return;
    var missing = state.data.tools
      .filter(function (tool) {
        return (!tool.detect_only && tool.id !== 'rubberband')
          && (!(tool.status && tool.status.available) || needsGpuUpgrade(tool));
      })
      .map(function (tool) { return tool.id; });
    if (!missing.length) {
      state.task = { status: 'done', message: '全部工具已安装', progress: 1, log: '' };
      renderTask();
      return;
    }
    state.installQueue = missing.slice();
    state.batchIndex = 0;
    state.batchTotal = missing.length;
    runNextInstall();
  }

  function runNextInstall() {
    if (!state.installQueue || !state.installQueue.length) {
      state.installQueue = null;
      state.batchTotal = 0;
      loadTools(true);
      return;
    }
    var toolId = state.installQueue.shift();
    state.batchIndex += 1;
    installTool(toolId, {
      silent: true,
      label: tr('一键安装 {i}/{n}：{tool}', { i: state.batchIndex, n: state.batchTotal, tool: toolId }),
      onDone: function () { runNextInstall(); }
    });
  }

  function downloadModel(engine, model) {
    if (state.download && state.download.status === 'running') {
      setTaskError(tr('正在下载「{model}」，等它完成再下一个', { model: state.download.model }));
      return;
    }
    state.download = {
      engine: engine,
      model: model,
      status: 'running',
      pct: 0,
      message: tr('正在启动下载 {model}…', { model: model }),
      error: ''
    };
    state.task = { status: 'running', message: tr('正在启动下载 {model}…', { model: model }), progress: 0.01, log: '' };
    renderCatalogBody();
    renderTask();
    api('/api/models/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: engine, model: model })
    }).then(function (data) {
      pollDownload(engine, model, data.task_id);
    }).catch(function (error) {
      state.download.status = 'error';
      state.download.error = error.message;
      state.task = { status: 'error', message: error.message, progress: 0, log: error.message };
      renderCatalogBody();
      renderTask();
    });
  }

  function pollDownload(engine, model, taskId) {
    clearTimeout(state.pollTimer);
    var tick = function () {
      api('/api/tasks/' + encodeURIComponent(taskId)).then(function (task) {
        state.task = task;
        var dl = state.download;
        if (task.status === 'queued' || task.status === 'running') {
          if (dl && dl.model === model) {
            dl.pct = Math.round((task.progress || 0) * 100);
            dl.message = task.message || '';
            paintDownloadRow();
          }
          renderTask();
          state.pollTimer = setTimeout(tick, 500);
          return;
        }
        if (task.status === 'done') {
          if (dl && dl.model === model) {
            dl.status = 'done';
            dl.pct = 100;
          }
          // 先在本地把这一行翻成"已下载"，再后台重读目录确认
          var hit = (state.catalog.items || []).find(function (item) { return item.id === model; });
          if (hit && !hit.cached) {
            hit.cached = true;
            state.catalog.cached = Math.min(
              Number(state.catalog.cached || 0) + 1,
              Number(state.catalog.total || 0) || (state.catalog.items || []).length
            );
          }
          renderTask();
          if (state.catalog.engine === engine) renderCatalogBody();
          // 工具卡上的"模型 x/y"计数跟着更新；目录本身已经就地改好，
          // 不再整表重读（重读会让摘要闪一下"正在读取模型目录…"）
          loadTools(false);
          setTimeout(function () {
            if (state.download && state.download.model === model && state.download.status === 'done') {
              state.download = null;
              if (state.catalog.engine === engine) renderCatalogBody();
            }
          }, 4000);
          return;
        }
        var message = task.message || (task.status === 'cancelled' ? '已取消' : '下载失败');
        if (dl && dl.model === model) {
          dl.status = 'error';
          dl.error = message;
          paintDownloadRow();
        }
        renderTask();
        state.pollTimer = setTimeout(tick, 800);
      }).catch(function (error) {
        setTaskError(error.message);
      });
    };
    tick();
  }

  // ---------------------------------------------------------------------
  // 模型目录管理窗口
  // ---------------------------------------------------------------------

  var ROOT_SOURCE_LABELS = {
    default: '内置默认',
    env: '环境变量',
    user: '手动添加',
    discovered: '自动发现',
    managed: '统一总库'
  };
  var ROOT_ENGINE_LABELS = { any: '通用', uvr: 'UVR', demucs: 'Demucs' };

  function managerState() {
    if (!state.manager) {
      state.manager = {
        open: false,
        loading: false,
        status: null,
        error: '',
        busy: '',
        addPath: '',
        addEngine: 'any',
        picker: null,
        dirty: false,
        maskEl: null
      };
    }
    return state.manager;
  }

  function ensureManagerDom() {
    var mgr = managerState();
    if (mgr.maskEl) return mgr.maskEl;
    var mask = document.createElement('div');
    mask.id = 'modelManager';
    mask.className = 'mm-mask hidden';
    mask.addEventListener('click', function (event) {
      if (event.target === mask) {
        closeModelManager();
        return;
      }
      var action = event.target.closest ? event.target.closest('[data-mm]') : null;
      if (action) handleManagerAction(action);
    });
    mask.addEventListener('change', function (event) {
      var box = event.target;
      if (box && box.matches && box.matches('[data-mm-toggle]')) {
        toggleRoot(box.getAttribute('data-mm-toggle'), box.checked);
      } else if (box && box.id === 'mmAddEngine') {
        managerState().addEngine = box.value;
      }
    });
    mask.addEventListener('input', function (event) {
      if (event.target && event.target.id === 'mmAddPath') {
        managerState().addPath = event.target.value;
      }
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && managerState().open) closeModelManager();
    });
    document.body.appendChild(mask);
    mgr.maskEl = mask;
    return mask;
  }

  function openModelManager() {
    var mgr = managerState();
    mgr.open = true;
    ensureManagerDom().classList.remove('hidden');
    document.body.classList.add('mm-open');
    refreshModelManager();
  }

  function closeModelManager() {
    var mgr = managerState();
    mgr.open = false;
    if (mgr.maskEl) mgr.maskEl.classList.add('hidden');
    document.body.classList.remove('mm-open');
    if (mgr.dirty) {
      mgr.dirty = false;
      // 目录变化会影响工具卡上的模型计数与模型目录列表；走缓存接口刷新，不强制重探测
      loadTools(false);
      if (state.catalog.loaded) loadCatalog(state.catalog.engine, false);
    }
  }

  function refreshModelManager() {
    var mgr = managerState();
    if (!mgr.open) return;
    mgr.loading = true;
    if (!mgr.status) renderManager();
    api('/api/models').then(function (status) {
      mgr.status = status;
      mgr.loading = false;
      renderManager();
    }).catch(function (error) {
      mgr.loading = false;
      mgr.error = error.message;
      renderManager();
    });
  }

  function reloadManagerStatus() {
    var mgr = managerState();
    return api('/api/models').then(function (status) {
      mgr.status = status;
      renderManager();
      return status;
    });
  }

  function applyManagerStatus(status) {
    var mgr = managerState();
    mgr.status = status;
    mgr.dirty = true;
  }

  function rootRowHtml(root, busy) {
    var enabled = root.enabled !== false;
    var source = root.source || 'user';
    var removable = source === 'user' || source === 'discovered';
    var meta = [
      '<span class="mm-tag mm-source-' + esc(source) + '">' + esc(ROOT_SOURCE_LABELS[source] || source) + '</span>',
      '<span class="mm-tag">' + esc(ROOT_ENGINE_LABELS[root.engine] || root.engine || '通用') + '</span>'
    ];
    if (!root.exists) {
      meta.push('<span class="mm-count warn">目录不存在</span>');
    } else {
      meta.push('<span class="mm-count">' + Number(root.model_count || 0) + ' 个模型文件</span>');
    }
    return [
      '<div class="mm-row' + (enabled ? '' : ' is-off') + (root.exists ? '' : ' is-missing') + '">',
      '  <label class="mm-switch" title="' + (enabled ? '参与扫描（点击停用）' : '已停用（点击启用）') + '">',
      '    <input type="checkbox" data-mm-toggle="' + esc(root.path) + '"' + (enabled ? ' checked' : '') + (busy ? ' disabled' : '') + '>',
      '    <span class="mm-switch-ui"></span>',
      '  </label>',
      '  <div class="mm-row-main">',
      '    <div class="mm-path" title="' + esc(root.path) + '">' + esc(root.path) + '</div>',
      '    <div class="mm-meta">' + meta.join('') + '</div>',
      '  </div>',
      removable
        ? '<button type="button" class="mm-link danger" data-mm="remove-root" data-path="' + esc(root.path) + '"' + (busy ? ' disabled' : '') + '>移除</button>'
        : '<span class="mm-lock">' + (source === 'managed' ? '总库' : '内置') + '</span>',
      '</div>'
    ].join('\n');
  }

  function pickerHtml(picker) {
    // 改用系统原生文件夹选择窗口后，面板里只需要显示等待提示
    if (!picker || !picker.loading) return '';
    return '<div class="mm-picker-empty">请在弹出的系统文件夹窗口中选择目录…</div>';
  }

  function renderManager() {
    var mgr = managerState();
    var mask = mgr.maskEl;
    if (!mask) return;
    if (!mgr.open) {
      mask.classList.add('hidden');
      return;
    }
    mask.classList.remove('hidden');
    var status = mgr.status || {};
    var roots = status.roots || [];
    var busy = Boolean(mgr.busy) || Boolean(mgr.picker && mgr.picker.loading);
    var body;
    if (mgr.loading && !mgr.status) {
      body = '<div class="mm-empty">正在读取模型目录…</div>';
    } else {
      body = [
        mgr.error ? '<div class="mm-error">' + esc(mgr.error) + '</div>' : '',
        '<div class="mm-add">',
        '  <input id="mmAddPath" class="mm-input" type="text" spellcheck="false" placeholder="模型目录路径，例如 D:\\Models" value="' + esc(mgr.addPath || '') + '"' + (busy ? ' disabled' : '') + '>',
        '  <button type="button" class="tool-btn" data-mm="browse"' + (busy ? ' disabled' : '') + '>浏览…</button>',
        '  <select id="mmAddEngine" class="mm-select"' + (busy ? ' disabled' : '') + '>',
        ['any', 'uvr', 'demucs'].map(function (value) {
          return '<option value="' + value + '"' + (mgr.addEngine === value ? ' selected' : '') + '>' + ROOT_ENGINE_LABELS[value] + '</option>';
        }).join(''),
        '  </select>',
        '  <button type="button" class="tool-btn primary" data-mm="add"' + (busy ? ' disabled' : '') + '>添加目录</button>',
        '</div>',
        pickerHtml(mgr.picker),
        '<div class="mm-list">',
        roots.length
          ? roots.map(function (root) { return rootRowHtml(root, busy); }).join('')
          : '<div class="mm-empty">没有可扫描的目录</div>',
        '</div>'
      ].join('\n');
    }
    mask.innerHTML = [
      '<div class="mm-dialog" role="dialog" aria-modal="true" aria-label="模型目录管理">',
      '  <div class="mm-head">',
      '    <div>',
      '      <h3>模型目录管理</h3>',
      '      <p>勾选要参与搜索的目录（每个目录向下找 3 层）；取消勾选只是不从这里找，不会删除文件。</p>',
      '    </div>',
      '    <button type="button" class="mm-close" data-mm="close" title="关闭">×</button>',
      '  </div>',
      '  <div class="mm-summary">',
      '    <span>已索引 <b>' + Number(status.total || 0) + '</b> 个模型（Demucs ' + Number((status.by_engine || {}).demucs || 0) + ' · UVR ' + Number((status.by_engine || {}).uvr || 0) + '）</span>',
      '    <span>上次扫描：' + esc(status.last_scan || '尚未扫描') + '</span>',
      status.model_root ? '    <span>统一下载目录：<code>' + esc(status.model_root) + '</code></span>' : '',
      '  </div>',
      '  <div class="mm-body">' + body + '</div>',
      '  <div class="mm-foot">',
      '    <span class="mm-muted">' + esc(mgr.busy || '目录改动后会立即重新扫描') + '</span>',
      '    <button type="button" class="tool-btn" data-mm="rescan"' + (busy ? ' disabled' : '') + '>重新扫描全部</button>',
      '    <button type="button" class="tool-btn" data-mm="discover"' + (busy ? ' disabled' : '') + '>深度搜索本机</button>',
      '    <button type="button" class="tool-btn primary" data-mm="close">完成</button>',
      '  </div>',
      '</div>'
    ].join('\n');
  }

  function handleManagerAction(el) {
    var mgr = managerState();
    var action = el.getAttribute('data-mm');
    if (action === 'close') {
      closeModelManager();
    } else if (action === 'browse') {
      openPicker();
    } else if (action === 'add') {
      addModelRoot();
    } else if (action === 'rescan') {
      rescanRoots();
    } else if (action === 'discover') {
      discoverRoots();
    } else if (action === 'remove-root') {
      removeModelRoot(el.getAttribute('data-path'));
    }
  }

  function openPicker() {
    var mgr = managerState();
    if (mgr.picker && mgr.picker.loading) return;
    mgr.picker = { loading: true };
    mgr.error = '';
    renderManager();
    // 浏览器无法把文件夹的绝对路径交给网页，这里由本机弹出系统原生的文件夹选择窗口
    api('/api/fs/pick-dir', { method: 'POST' }).then(function (data) {
      var current = managerState();
      current.picker = null;
      if (data && data.path) {
        current.addPath = data.path;
        current.error = '';
      }
      renderManager();
    }).catch(function (error) {
      var current = managerState();
      current.picker = null;
      current.error = '无法打开系统文件夹选择窗口：' + error.message + '（可直接在输入框填写路径）';
      renderManager();
    });
  }

  function addModelRoot() {
    var mgr = managerState();
    var path = String(mgr.addPath || '').trim();
    if (!path) {
      mgr.error = '请先填写或选择一个目录';
      renderManager();
      return;
    }
    mgr.busy = '正在添加并扫描目录…';
    mgr.error = '';
    renderManager();
    api('/api/models/roots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path, engine: mgr.addEngine || 'any' })
    }).then(function (data) {
      mgr.busy = '';
      mgr.addPath = '';
      applyManagerStatus(data.status);
      renderManager();
    }).catch(function (error) {
      mgr.busy = '';
      mgr.error = error.message;
      renderManager();
    });
  }

  function toggleRoot(path, enabled) {
    var mgr = managerState();
    mgr.busy = enabled ? '正在启用目录并重新扫描…' : '正在停用目录并更新索引…';
    mgr.error = '';
    renderManager();
    api('/api/models/roots', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path, enabled: Boolean(enabled) })
    }).then(function (data) {
      mgr.busy = '';
      applyManagerStatus(data.status);
      renderManager();
    }).catch(function (error) {
      mgr.busy = '';
      mgr.error = error.message;
      reloadManagerStatus();
    });
  }

  function removeModelRoot(path) {
    if (!path) return;
    if (!window.confirm('不再扫描这个目录？\n只移除登记，磁盘上的文件不会删除。')) return;
    var mgr = managerState();
    mgr.busy = '正在移除目录并重新扫描…';
    mgr.error = '';
    renderManager();
    api('/api/models/roots', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path })
    }).then(function (data) {
      mgr.busy = '';
      applyManagerStatus(data.status);
      renderManager();
    }).catch(function (error) {
      mgr.busy = '';
      mgr.error = error.message;
      reloadManagerStatus();
    });
  }

  function rescanRoots() {
    var mgr = managerState();
    mgr.busy = '正在重新扫描全部目录…';
    mgr.error = '';
    renderManager();
    api('/api/models/scan', { method: 'POST' }).then(function (status) {
      mgr.busy = '';
      applyManagerStatus(status);
      renderManager();
    }).catch(function (error) {
      mgr.busy = '';
      mgr.error = error.message;
      renderManager();
    });
  }

  function discoverRoots() {
    var mgr = managerState();
    mgr.busy = '正在深度搜索本机目录（最多 25 秒）…';
    mgr.error = '';
    renderManager();
    api('/api/models/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deep: true })
    }).then(function (data) {
      mgr.busy = '';
      applyManagerStatus(data.status || {});
      renderManager();
    }).catch(function (error) {
      mgr.busy = '';
      mgr.error = error.message;
      renderManager();
    });
  }

  function mount(root, options) {
    if (!root) return;
    state.root = root;
    state.options = Object.assign({ compact: false }, options || {});
    try {
      var saved = localStorage.getItem('musicx.tools.engine');
      if (saved === 'demucs' || saved === 'uvr' || saved === 'pymss') state.catalog.engine = saved;
    } catch (err) { /* 忽略 */ }
    render();
    loadTools(false);
    if (/[?&]manage=1\b/.test(window.location.search)) {
      setTimeout(openModelManager, 0);
    }
  }

  window.MusicxTools = {
    mount: mount,
    refresh: function () {
      loadTools(true);
      if (state.catalog.loaded) loadCatalog(state.catalog.engine, true);
    }
  };
})();
