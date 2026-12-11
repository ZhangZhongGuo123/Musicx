(function () {
  'use strict';

  if (document.getElementById('bootScreen')) return;

  var markup =
    '<div id="bootScreen" class="boot-screen" role="dialog" aria-label="正在进入工作区">' +
      '<div class="boot-inner">' +
        '<img class="boot-logo" src="/static/assets/MusicxLogo.svg" alt="" width="40" height="40">' +
        '<div class="boot-brand">MUSICX</div>' +
        '<div class="boot-wave">' +
          '<svg viewBox="0 0 640 140" preserveAspectRatio="none" aria-hidden="true">' +
            '<defs><clipPath id="bootRevealClip"><rect id="bootRevealRect" x="0" y="0" width="0" height="140"></rect></clipPath></defs>' +
            '<g id="bootBarsDim" fill="#e6edf3" opacity="0.12"></g>' +
            '<g id="bootBarsBright" fill="#22d3ee" opacity="0.9" clip-path="url(#bootRevealClip)"></g>' +
            '<line id="bootPlayhead" x1="0" y1="10" x2="0" y2="130" stroke="#22d3ee" stroke-width="1.5" opacity="0.9"></line>' +
          '</svg>' +
        '</div>' +
        '<div class="boot-status"><span id="bootStatus">正在初始化音频引擎</span><span id="bootPct" class="boot-pct">0%</span></div>' +
        '<div class="boot-actions"><button type="button" id="bootEnter" class="boot-btn primary" disabled>进入工作区</button></div>' +
      '</div>' +
      '<button type="button" id="bootSkip" class="boot-skip">跳过</button>' +
    '</div>';

  function mount() {
    var host = document.createElement('div');
    host.innerHTML = markup;
    var root = host.firstElementChild;
    document.body.appendChild(root);
    document.body.classList.add('boot-lock');

    var dim = root.querySelector('#bootBarsDim');
    var bright = root.querySelector('#bootBarsBright');
    var rect = root.querySelector('#bootRevealRect');
    var playhead = root.querySelector('#bootPlayhead');
    var statusEl = root.querySelector('#bootStatus');
    var pctEl = root.querySelector('#bootPct');
    var enterBtn = root.querySelector('#bootEnter');
    var skipBtn = root.querySelector('#bootSkip');
    var NS = 'http://www.w3.org/2000/svg';
    var TOTAL = 96;
    var PITCH = 640 / TOTAL;
    var BAR = 3.6;
    var DUR = 2400;
    var raf = 0;
    var t0 = 0;

    var seed = 2026;
    function rnd() {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    }

    for (var i = 0; i < TOTAL; i++) {
      var env = 0.55 + 0.45 * Math.sin(Math.PI * i / (TOTAL - 1));
      var h = 8 + 56 * Math.pow(rnd(), 1.3) * env;
      var x = i * PITCH + (PITCH - BAR) / 2;
      var y = 70 - h / 2;
      [dim, bright].forEach(function (group) {
        var bar = document.createElementNS(NS, 'rect');
        bar.setAttribute('x', x.toFixed(2));
        bar.setAttribute('y', y.toFixed(2));
        bar.setAttribute('width', BAR);
        bar.setAttribute('height', h.toFixed(2));
        bar.setAttribute('rx', '1.8');
        group.appendChild(bar);
      });
    }

    function setProgress(p) {
      rect.setAttribute('width', (640 * p).toFixed(1));
      var px = Math.min(638, Math.max(2, 640 * p));
      playhead.setAttribute('x1', px);
      playhead.setAttribute('x2', px);
      playhead.setAttribute('opacity', p >= 1 ? '0' : '0.9');
      pctEl.textContent = Math.round(p * 100) + '%';
      statusEl.textContent = p >= 1 ? '就绪 · 即将进入工作区'
        : p < 0.25 ? '正在初始化音频引擎'
        : p < 0.6 ? '正在加载 Demucs 模型'
        : p < 0.85 ? '正在解码波形峰值'
        : '正在准备界面';
    }

    function tick(now) {
      if (!t0) t0 = now;
      var p = Math.min(1, (now - t0) / DUR);
      setProgress(p);
      if (p < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        root.classList.add('is-ready');
        enterBtn.disabled = false;
      }
    }

    function dismiss() {
      if (raf) cancelAnimationFrame(raf);
      root.classList.add('is-hidden');
      document.body.classList.remove('boot-lock');
      window.setTimeout(function () {
        if (root.parentNode) root.parentNode.removeChild(root);
      }, 260);
    }

    enterBtn.addEventListener('click', dismiss);
    skipBtn.addEventListener('click', dismiss);

    setProgress(0);
    raf = requestAnimationFrame(tick);
  }

  if (document.body) {
    mount();
  } else {
    document.addEventListener('DOMContentLoaded', mount);
  }
})();
