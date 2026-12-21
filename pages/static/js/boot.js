(function () {
  'use strict';

  if (document.getElementById('bootScreen')) return;

  var markup =
    '<div id="bootScreen" class="boot-screen" role="dialog" aria-label="正在进入工作区">' +
      '<div class="boot-inner">' +
        '<img class="boot-logo" src="./static/assets/MusicxLogo.svg" alt="" width="40" height="40">' +
        '<div class="boot-brand">MUSICX</div>' +
        '<div class="boot-wave">' +
          '<svg viewBox="0 0 640 140" preserveAspectRatio="none" aria-hidden="true">' +
            '<defs><clipPath id="bootRevealClip"><rect id="bootRevealRect" x="0" y="0" width="0" height="140"></rect></clipPath></defs>' +
            '<g id="bootBarsDim" fill="#e6edf3" opacity="0.12"></g>' +
            '<g id="bootBarsBright" style="fill: var(--accent, #22d3ee)" opacity="0.9" clip-path="url(#bootRevealClip)"></g>' +
            '<line id="bootPlayhead" x1="0" y1="10" x2="0" y2="130" style="stroke: var(--accent, #22d3ee)" stroke-width="1.5" opacity="0.9"></line>' +
          '</svg>' +
        '</div>' +
        '<div class="boot-status"><span id="bootStatus">正在准备工作区</span><span id="bootPct" class="boot-pct">0%</span></div>' +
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
    var skipBtn = root.querySelector('#bootSkip');
    var NS = 'http://www.w3.org/2000/svg';
    var TOTAL = 96;
    var PITCH = 640 / TOTAL;
    var BAR = 3.6;
    var dismissed = false;
    var finished = false;
    var sawProgress = false;
    var progress = 0.03;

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

    // 进度只增不减，避免真实进度和动画互相回退
    function applyProgress(p, text) {
      progress = Math.max(progress, Math.min(1, Number(p) || 0));
      rect.setAttribute('width', (640 * progress).toFixed(1));
      var px = Math.min(638, Math.max(2, 640 * progress));
      playhead.setAttribute('x1', px);
      playhead.setAttribute('x2', px);
      playhead.setAttribute('opacity', progress >= 1 ? '0' : '0.9');
      pctEl.textContent = Math.round(progress * 100) + '%';
      if (text) {
        statusEl.textContent = text;
      } else if (progress >= 1) {
        statusEl.textContent = '就绪 · 即将进入工作区';
      }
      root.classList.toggle('is-ready', progress >= 1);
    }

    function setProgress(p, text) {
      if (finished || dismissed) return;
      sawProgress = true;
      applyProgress(p, text);
    }

    function finish() {
      if (finished || dismissed) return;
      finished = true;
      applyProgress(1, '就绪 · 即将进入工作区');
      window.setTimeout(dismiss, 420);
    }

    function dismiss() {
      if (dismissed) return;
      dismissed = true;
      root.classList.add('is-hidden');
      document.body.classList.remove('boot-lock');
      window.setTimeout(function () {
        if (root.parentNode) root.parentNode.removeChild(root);
      }, 260);
    }

    skipBtn.addEventListener('click', finish);

    // 工作区脚本没有上报进度时（例如前端异常）自动放行，避免永久卡在启动页
    window.setTimeout(function () {
      if (!sawProgress) finish();
    }, 8000);
    window.setTimeout(finish, 60000);

    window.MusicxBoot = {
      setProgress: setProgress,
      finish: finish,
      setStatus: function (text) {
        if (text && !finished && !dismissed) statusEl.textContent = text;
      }
    };

    applyProgress(progress, '正在准备工作区');
  }

  if (document.body) {
    mount();
  } else {
    document.addEventListener('DOMContentLoaded', mount);
  }
})();
