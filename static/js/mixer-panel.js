import { AUDIO_SPEC, clampValue } from "./audio-spec.js";
import { TRACK_COLORS } from "./app-state.js";


export function mixerTracksFor(state) {
  return (state.tracks || []).filter((track) => (track.clips || []).length > 0);
}


export function mixerStripHtml(track, color, escapeHtml) {
  const volume = Math.round((track.volume ?? 1) * 100);
  return `
    <div class="mixer-strip ${track.muted ? "muted" : ""} ${track.solo ? "soloed" : ""}" data-track="${track.id}">
      <div class="mixer-top">
        <span class="mixer-dot" style="background: ${color}"></span>
        <span class="mixer-name" title="${escapeHtml(track.name)}">${escapeHtml(track.name)}</span>
        <span class="mixer-count">${track.clips.length} 片段</span>
        <button class="th-btn ${track.solo ? "on" : ""}" data-mix="solo" title="独奏">S</button>
        <button class="th-btn ${track.muted ? "on" : ""}" data-mix="mute" title="静音">M</button>
      </div>
      <div class="mixer-slider-row">
        <input class="mixer-fader" type="range" min="0" max="${Math.round(AUDIO_SPEC.track_volume_range[1] * 100)}" step="1" value="${volume}" data-mix="volume">
        <span class="mixer-value"><span class="vol-num">${volume}</span><span class="vol-pct">%</span></span>
      </div>
      <div class="mixer-meter"><div class="mixer-meter-fill" data-meter="${track.id}"></div></div>
    </div>
  `;
}


export function mixerMasterHtml(masterVolume) {
  const maxPercent = Math.round(AUDIO_SPEC.track_volume_range[1] * 100);
  const volume = Math.round((masterVolume ?? 1) * 100);
  return `
    <div class="mixer-master" data-mix-master>
      <div class="mixer-top">
        <span class="mixer-dot mixer-dot-master"></span>
        <span class="mixer-name" title="总电平：作用于最终混音输出，播放与导出都会生效">总电平</span>
        <span class="mixer-count">Master</span>
      </div>
      <div class="mixer-slider-row">
        <input class="mixer-fader" type="range" min="0" max="${maxPercent}" step="1" value="${volume}" data-mix="master">
        <span class="mixer-value" data-mix-master-value><span class="vol-num">${volume}</span><span class="vol-pct">%</span></span>
      </div>
      <div class="mixer-meter mixer-meter-master"><div class="mixer-meter-fill" data-meter="__master__"></div></div>
    </div>
  `;
}


// 总电平入参统一为 0–1.5 的倍数，这里做一次归一化，避免百分比/倍数混用
export function normalizeMasterVolume(value) {
  const max = Number(AUDIO_SPEC.track_volume_range[1]) || 1.5;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(0, Math.min(max, parsed));
}


export function masterVolumeKey(projectId) {
  return `musicx.masterVolume.${projectId ?? "default"}`;
}


export function loadMasterVolume(projectId) {
  try {
    const stored = localStorage.getItem(masterVolumeKey(projectId));
    // 没有存过就按 100% 处理；注意不能直接 Number(null)，那是 0，会把总电平默认成静音
    if (stored === null || stored === "") return 1;
    const raw = Number(stored);
    if (Number.isFinite(raw) && raw >= 0 && raw <= 150) return raw / 100;
  } catch (error) {
    // 隐私模式下忽略读取失败
  }
  return 1;
}


export function saveMasterVolume(projectId, volume) {
  try {
    localStorage.setItem(masterVolumeKey(projectId), String(Math.round((volume ?? 1) * 100)));
  } catch (error) {
    // 忽略存储失败
  }
}


export function createMixerController({
  state,
  api,
  player,
  setStatus,
  setVolumeText,
  startInlineNumber,
  renderTrackHeaders,
  draw,
  escapeHtml,
  getElement = (id) => document.getElementById(id),
  documentRef = document,
}) {
  let meterTimer = null;
  let saveTimer = null;
  let interacting = false;

  function updateHeaderVolume(track) {
    const header = documentRef.querySelector(`.track-header[data-track="${track.id}"]`);
    if (!header) return;
    const slider = header.querySelector('input[data-act="volume"]');
    if (slider) slider.value = track.volume;
    const label = header.querySelector(".th-vol-val");
    setVolumeText(label, Math.round((track.volume ?? 1) * 100));
  }

  function updateHeaderState(track) {
    const header = documentRef.querySelector(`.track-header[data-track="${track.id}"]`);
    if (!header) return;
    const mute = header.querySelector('button[data-act="mute"]');
    const solo = header.querySelector('button[data-act="solo"]');
    if (mute) mute.classList.toggle("on", track.muted);
    if (solo) solo.classList.toggle("on", track.solo);
  }

  function updateFader(track) {
    const strip = documentRef.querySelector(`.mixer-strip[data-track="${track.id}"]`);
    if (!strip) return;
    const fader = strip.querySelector(".mixer-fader");
    const value = strip.querySelector(".mixer-value");
    if (fader) fader.value = Math.round(track.volume * 100);
    setVolumeText(value, Math.round(track.volume * 100));
  }

  function setMasterVolume(volume, options = {}) {
    // 入参统一是 0–1.5 的音量倍数（不是百分比）；之前在这里又除了一次 100，
    // 导致拖到 0.5 会被算成 0.005，界面立刻跳回 0%。
    const next = normalizeMasterVolume(volume);
    state.masterVolume = next;
    const box = getElement("mixer");
    const master = box ? box.querySelector("[data-mix-master]") : null;
    if (master) {
      const fader = master.querySelector('input[data-mix="master"]');
      if (fader) fader.value = Math.round(next * 100);
      setVolumeText(master.querySelector("[data-mix-master-value]"), Math.round(next * 100));
    }
    player.setMasterVolume(next);
    saveMasterVolume(state.activeProjectId, next);
    if (!options.silent) {
      setStatus(`总电平 ${Math.round(next * 100)}%`, "ok");
    }
  }

  function updateDimming() {
    const anySolo = state.tracks.some((track) => track.solo);
    documentRef.querySelectorAll(".mixer-strip").forEach((strip) => {
      const track = state.tracks.find((item) => item.id === strip.dataset.track);
      if (!track) return;
      strip.classList.toggle("muted", track.muted || (anySolo && !track.solo));
      strip.classList.toggle("soloed", track.solo);
      const mute = strip.querySelector('button[data-mix="mute"]');
      const solo = strip.querySelector('button[data-mix="solo"]');
      if (mute) mute.classList.toggle("on", track.muted);
      if (solo) solo.classList.toggle("on", track.solo);
    });
  }

  function stopMeters() {
    if (meterTimer) {
      clearInterval(meterTimer);
      meterTimer = null;
    }
    documentRef.querySelectorAll(".mixer-meter-fill").forEach((element) => {
      element.style.width = "0%";
    });
  }

  function startMeters() {
    if (meterTimer) return;
    meterTimer = setInterval(() => {
      const mixer = getElement("mixer");
      if (!mixer || mixer.classList.contains("hidden")) {
        stopMeters();
        return;
      }
      const levels = player.getLevels();
      documentRef.querySelectorAll(".mixer-meter-fill").forEach((element) => {
        const level = levels[element.dataset.meter] || 0;
        element.style.width = `${Math.round(level * 100)}%`;
      });
    }, 80);
  }

  function bindMasterEditors(box) {
    const master = box.querySelector("[data-mix-master]");
    if (!master) return;
    const fader = master.querySelector('input[data-mix="master"]');
    if (fader) {
      fader.addEventListener("input", () => {
        setMasterVolume(Number(fader.value) / 100);
      });
      fader.addEventListener("change", () => {
        setMasterVolume(Number(fader.value) / 100);
      });
    }
    const valueEl = master.querySelector("[data-mix-master-value]");
    if (valueEl) {
      valueEl.classList.add("editable");
      valueEl.addEventListener("click", () => {
        const numberElement = valueEl.querySelector(".vol-num") || valueEl;
        const maxPercent = Math.round(AUDIO_SPEC.track_volume_range[1] * 100);
        startInlineNumber(
          numberElement,
          String(Math.round((state.masterVolume ?? 1) * 100)),
          async (num) => {
            const percent = clampValue(num, 0, maxPercent);
            numberElement.textContent = String(Math.round(percent));
            setMasterVolume(percent / 100);
          },
        );
      });
    }
  }

  function render() {
    const box = getElement("mixer");
    if (!box) return;
    // 正在拖动推子/编辑数值时不要重建 DOM，否则拖到一半控件就被替换掉，看起来"拖不动"
    if (interacting) return;
    if (!box.dataset.mixDragBound) {
      box.dataset.mixDragBound = "1";
      box.addEventListener("pointerdown", (event) => {
        if (event.target.closest('input[type="range"], .mixer-value')) interacting = true;
      });
      (typeof window === "undefined" ? null : window)?.addEventListener("pointerup", () => {
        interacting = false;
      });
    }
    const tracks = mixerTracksFor(state);
    if (!tracks.length) {
      box.innerHTML = '<div class="empty">时间线上还没有音频。拖入素材或分离出音轨后，这里会出现每条轨道的音量推子。</div>';
      stopMeters();
      return;
    }

    const strips = tracks.map((track) => {
      const index = state.tracks.indexOf(track);
      const color = track.color || TRACK_COLORS[index % TRACK_COLORS.length];
      return mixerStripHtml(track, color, escapeHtml);
    }).join("");
    box.innerHTML = `
      <div class="mixer-head-row">
        <span class="mixer-title">轨道混音 · 再平衡</span>
        <button id="btnResetMix" class="mini mixer-reset">重置全部</button>
      </div>
      ${mixerMasterHtml(state.masterVolume)}
      ${strips}
    `;

    box.querySelectorAll('input[data-mix="volume"]').forEach((input) => {
      input.addEventListener("input", () => {
        const strip = input.closest(".mixer-strip");
        const track = state.tracks.find((item) => item.id === strip.dataset.track);
        if (!track) return;
        track.volume = Number(input.value) / 100;
        const value = strip.querySelector(".mixer-value");
        setVolumeText(value, input.value);
        updateHeaderVolume(track);
        player.applyMix(state);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(async () => {
          try {
            await api.patchTrack(track.id, { volume: track.volume });
          } catch (error) {
            setStatus(`音量保存失败：${error.message}`, "error");
          }
        }, 180);
      });
    });

    box.querySelectorAll(".mixer-strip .mixer-value").forEach((element) => {
      element.classList.add("editable");
      element.addEventListener("click", () => {
        const strip = element.closest(".mixer-strip");
        const track = state.tracks.find((item) => item.id === strip.dataset.track);
        if (!track) return;
        const numberElement = element.querySelector(".vol-num") || element;
        startInlineNumber(
          numberElement,
          String(Math.round((track.volume ?? 1) * 100)),
          async (num) => {
            const maxPercent = Math.round(AUDIO_SPEC.track_volume_range[1] * 100);
            const volume = clampValue(num, 0, maxPercent) / 100;
            track.volume = volume;
            numberElement.textContent = String(Math.round(volume * 100));
            const fader = strip.querySelector(".mixer-fader");
            if (fader) fader.value = Math.round(volume * 100);
            updateHeaderVolume(track);
            player.applyMix(state);
            try {
              await api.patchTrack(track.id, { volume });
            } catch (error) {
              setStatus(`音量保存失败：${error.message}`, "error");
            }
          },
        );
      });
    });

    bindMasterEditors(box);

    box.querySelectorAll("button[data-mix]").forEach((button) => {
      button.addEventListener("click", async () => {
        const strip = button.closest(".mixer-strip");
        const track = state.tracks.find((item) => item.id === strip.dataset.track);
        if (!track) return;
        if (button.dataset.mix === "mute") track.muted = !track.muted;
        else track.solo = !track.solo;
        player.applyMix(state);
        updateHeaderState(track);
        updateDimming();
        renderTrackHeaders();
        draw();
        try {
          await api.patchTrack(track.id, { muted: track.muted, solo: track.solo });
        } catch (error) {
          setStatus(`轨道更新失败：${error.message}`, "error");
        }
      });
    });

    const reset = box.querySelector("#btnResetMix");
    if (reset) reset.addEventListener("click", resetMixer);
    startMeters();
  }

  async function resetMixer() {
    const tracks = mixerTracksFor(state);
    if (!tracks.length) return;
    tracks.forEach((track) => {
      track.volume = 1;
      track.muted = false;
      track.solo = false;
    });
    player.applyMix(state);
    setMasterVolume(1, { silent: true });
    renderTrackHeaders();
    render();
    setStatus("混音已重置为 100%");
    try {
      await Promise.all(tracks.map((track) => api.patchTrack(track.id, {
        volume: 1,
        muted: false,
        solo: false,
      })));
    } catch (error) {
      setStatus(`重置失败：${error.message}`, "error");
    }
  }

  return { render, reset: resetMixer, updateFader, stopMeters, setMasterVolume };
}
