// 分轨角色 → 中文标签与色点。覆盖 UVR / PyMSS 53 stems 模型输出，
// 未知角色在 assetBadge 里退回素材名，不再笼统显示「分轨」。
const STEM_ROLE_LABELS = {
  vocals: "人声", lead: "主唱", backing: "和声",
  accordion: "手风琴", acoustic_guitar: "原声吉他", banjo: "班卓琴",
  bass: "贝斯", bassoon: "巴松管", bells: "钟铃", bowed_strings: "弓弦乐",
  brass: "铜管", cello: "大提琴", clarinet: "单簧管", congas: "康加鼓",
  digital_piano: "电钢琴", dobro: "多布罗琴", double_bass: "低音提琴",
  drums: "鼓组", electric_guitar: "电吉他", flute: "长笛", french_horn: "圆号",
  glockenspiel: "钢片琴", guitar: "吉他", harmonica: "口琴", harp: "竖琴",
  harpsichord: "羽管键琴", hihat: "踩镲", keys: "键盘", kick: "底鼓",
  mandolin: "曼陀林", marimba: "马林巴", oboe: "双簧管", organ: "管风琴",
  percussion: "打击乐", piano: "钢琴", saxophone: "萨克斯", sitar: "西塔琴",
  snare: "军鼓", strings: "弦乐", synth: "合成器", tambourine: "铃鼓",
  timpani: "定音鼓", toms: "嗵鼓", triangle: "三角铁", trombone: "长号",
  trumpet: "小号", tuba: "大号", ukulele: "尤克里里", viola: "中提琴",
  violin: "小提琴", wind_chimes: "风铃", wind: "管乐", woodwind: "木管",
  noreverb: "干声", reverb: "混响", dry: "干声", restored: "修复",
  noise: "噪声", instrumental: "伴奏", other: "其他",
};

const STEM_DOT_COLORS = {
  vocals: "#22d3ee", lead: "#f472b6", backing: "#fbbf24",
  accordion: "#f9a8d4", acoustic_guitar: "#34d399", banjo: "#fcd34d",
  bass: "#a78bfa", bassoon: "#c084fc", bells: "#fde047", bowed_strings: "#fb7185",
  brass: "#fbbf24", cello: "#f472b6", clarinet: "#67e8f9", congas: "#fdba74",
  digital_piano: "#fb7185", dobro: "#6ee7b7", double_bass: "#818cf8",
  drums: "#60a5fa", electric_guitar: "#10b981", flute: "#7dd3fc", french_horn: "#f59e0b",
  glockenspiel: "#fef08a", guitar: "#34d399", harmonica: "#fda4af", harp: "#a5b4fc",
  harpsichord: "#f9a8d4", hihat: "#93c5fd", keys: "#c4b5fd", kick: "#3b82f6",
  mandolin: "#86efac", marimba: "#d9f99d", oboe: "#fcd34d", organ: "#c084fc",
  percussion: "#fb923c", piano: "#fb7185", saxophone: "#fbbf24", sitar: "#facc15",
  snare: "#60a5fa", strings: "#f472b6", synth: "#22d3ee", tambourine: "#fde047",
  timpani: "#f97316", toms: "#60a5fa", triangle: "#fef08a", trombone: "#f59e0b",
  trumpet: "#fbbf24", tuba: "#d97706", ukulele: "#4ade80", viola: "#e879f9",
  violin: "#f0abfc", wind_chimes: "#a5f3fc", wind: "#7dd3fc", woodwind: "#67e8f9",
  noreverb: "#94a3b8", reverb: "#818cf8", dry: "#94a3b8", restored: "#34d399",
  noise: "#64748b", instrumental: "#8b98a5", other: "#fbbf24", mix: "#a78bfa",
};

function buildRemixAssetIndex(state) {
  const stems = new Map();
  const mixes = new Set();
  (state.tracks || []).forEach((track) => {
    (track.clips || []).forEach((clip) => {
      const remix = clip.remix;
      if (!remix) return;
      if (remix.mix_asset_id) mixes.add(remix.mix_asset_id);
      (remix.stems || []).forEach((stem) => {
        if (!stem.asset_id) return;
        stems.set(stem.asset_id, { remix, stem });
      });
    });
  });
  return { stems, mixes };
}

function assetBadge(asset, remixAssets) {
  if (asset.stem_role === "mix" || remixAssets.mixes.has(asset.id)) return "再平衡";
  const remixStem = remixAssets.stems.get(asset.id);
  const role = remixStem?.stem?.stem || asset.stem_role;
  if (!role) return "";
  return STEM_ROLE_LABELS[role] || remixStem?.stem?.label || "";
}

function assetRemixGain(asset, remixAssets) {
  const entry = remixAssets.stems.get(asset.id);
  if (!entry) return null;
  const gain = Number(entry.remix.gains?.[entry.stem.stem] ?? 1);
  return Number.isFinite(gain) ? Math.round(gain * 100) : null;
}

// 子素材关系：后端 parent_asset_id（分离 / 人声拆分 / 再平衡）优先，
// 同时保留从片段 remix 推导的兜底，兼容旧工程数据。
function buildAssetTree(state) {
  const assets = state.assets || [];
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const parentOf = new Map();
  const link = (childId, parentId) => {
    if (!childId || !parentId || childId === parentId) return;
    if (!byId.has(childId) || !byId.has(parentId) || parentOf.has(childId)) return;
    parentOf.set(childId, parentId);
  };

  assets.forEach((asset) => {
    if (asset.parent_asset_id) link(asset.id, asset.parent_asset_id);
  });
  (state.tracks || []).forEach((track) => {
    (track.clips || []).forEach((clip) => {
      const remix = clip.remix;
      if (!remix) return;
      const parent = remix.source_asset_id && byId.has(remix.source_asset_id)
        ? remix.source_asset_id
        : clip.asset_id;
      if (!byId.has(parent)) return;
      (remix.stems || []).forEach((stem) => link(stem.asset_id, parent));
      link(remix.mix_asset_id, parent);
    });
  });

  // 断开循环，保证渲染不会递归回自身
  for (const childId of [...parentOf.keys()]) {
    const seen = new Set([childId]);
    let cursor = parentOf.get(childId);
    let guard = 0;
    while (cursor && guard < 32) {
      if (seen.has(cursor)) {
        parentOf.delete(childId);
        break;
      }
      seen.add(cursor);
      cursor = parentOf.get(cursor);
      guard += 1;
    }
  }

  const children = new Map();
  const roots = [];
  assets.forEach((asset) => {
    const parentId = parentOf.get(asset.id);
    if (parentId && byId.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(asset);
    } else {
      roots.push(asset);
    }
  });
  return { byId, parentOf, children, roots };
}

function assetExtLabel(name) {
  return (String(name || "").match(/\.([a-z0-9]{2,4})$/i) || [null, "AUD"])[1].toUpperCase();
}

function highlightMatch(text, keyword, escapeHtml) {
  const source = String(text || "");
  if (!keyword) return escapeHtml(source);
  const index = source.toLowerCase().indexOf(keyword);
  if (index < 0) return escapeHtml(source);
  return `${escapeHtml(source.slice(0, index))}<mark>${escapeHtml(source.slice(index, index + keyword.length))}</mark>${escapeHtml(source.slice(index + keyword.length))}`;
}

function renderAssetEmpty(list, state, keyword, escapeHtml) {
  if (!state.assets.length) {
    list.innerHTML = `
      <div class="asset-empty">
        <i class="ui-icon icon-waves"></i>
        <p>还没有素材</p>
        <span>点击「上传」或把音频拖进窗口</span>
      </div>`;
    return;
  }
  list.innerHTML = `
    <div class="asset-empty">
      <i class="ui-icon icon-search"></i>
      <p>没有匹配的素材</p>
      <span>${keyword ? "换个关键词，或清除当前搜索" : "素材列表为空"}</span>
      ${keyword ? '<button type="button" data-clear-search>清除搜索</button>' : ""}
    </div>`;
}

export function renderAssetPanel({ state, list, summaryEl, countEl, clearButton, escapeHtml, formatDuration }) {
  if (!list) return;
  const keyword = state.assetFilter.trim().toLowerCase();
  if (clearButton) clearButton.classList.toggle("hidden", !keyword);

  if (!state.assets.length) {
    if (summaryEl) summaryEl.textContent = "全部素材";
    if (countEl) countEl.textContent = "0 个";
    renderAssetEmpty(list, state, keyword, escapeHtml);
    return;
  }

  if (!(state.collapsedAssets instanceof Set)) state.collapsedAssets = new Set();
  const collapsed = state.collapsedAssets;
  const remixAssets = buildRemixAssetIndex(state);
  const tree = buildAssetTree(state);
  const metaTr = (text) => (typeof window !== "undefined" && window.MusicxI18n ? window.MusicxI18n.t(text) : text);
  const baseMeta = (asset) => `${(asset.sample_rate / 1000).toFixed(1)} kHz · ${metaTr(asset.channels === 2 ? "立体声" : "单声道")}`;

  // 搜索：命中素材及其所有祖先都保留，分组在搜索时自动展开
  const matchIds = new Set();
  if (keyword) {
    state.assets.forEach((asset) => {
      const badge = assetBadge(asset, remixAssets).toLowerCase();
      if (asset.name.toLowerCase().includes(keyword) || badge.includes(keyword)) {
        matchIds.add(asset.id);
      }
    });
  }
  const branchIds = new Set(matchIds);
  for (const matchedId of [...matchIds]) {
    let cursor = tree.parentOf.get(matchedId);
    let guard = 0;
    while (cursor && guard < 32) {
      branchIds.add(cursor);
      cursor = tree.parentOf.get(cursor);
      guard += 1;
    }
  }

  const isExpanded = (asset) => Boolean(keyword) || !collapsed.has(asset.id);
  const titleFor = (asset, label) => `${asset.name} · ${label || formatDuration(asset.duration)} · 拖到轨道或双击插入`;

  function renderChild(asset, depth = 1) {
    const badge = assetBadge(asset, remixAssets);
    const gain = assetRemixGain(asset, remixAssets);
    const childList = tree.children.get(asset.id) || [];
    const visibleChildren = keyword
      ? childList.filter((child) => branchIds.has(child.id))
      : childList;
    const hasChildren = visibleChildren.length > 0;
    const expanded = hasChildren && isExpanded(asset);
    const selected = state.selectedAssetId === asset.id ? " selected" : "";
    const role = asset.stem_role || "other";
    const color = STEM_DOT_COLORS[role] || "var(--muted-2)";
    const label = badge || asset.name;
    const labelHtml = keyword
      ? highlightMatch(label, keyword, escapeHtml)
      : escapeHtml(label);
    const gainHtml = gain === null
      ? `<span class="stem-gain">${formatDuration(asset.duration)}</span>`
      : `<span class="stem-gain remix">再平衡 ${gain}%</span>`;
    return `
      <div class="asset-stem-wrap" data-stem-depth="${depth}">
        <div class="asset-stem${selected}" draggable="true" data-id="${asset.id}"
             title="${escapeHtml(titleFor(asset, badge ? `${badge} · ${formatDuration(asset.duration)}` : ""))}">
          ${hasChildren
            ? `<button type="button" class="asset-stem-expand${expanded ? " open" : ""}" data-expand="${asset.id}"
                       title="${expanded ? "收起子素材" : "展开子素材"}" aria-expanded="${expanded}"><span class="asset-caret"></span></button>`
            : '<span class="asset-stem-indent"></span>'}
          <span class="stem-dot" style="--stem-color:${color}"></span>
          <span class="stem-name">${labelHtml}</span>
          ${gainHtml}
        </div>
        ${expanded ? `<div class="asset-stems asset-stems-nested">${visibleChildren.map((child) => renderChild(child, depth + 1)).join("")}</div>` : ""}
      </div>`;
  }

  function renderTop(asset) {
    const ext = assetExtLabel(asset.name);
    const extClass = `ext-${ext.toLowerCase()}`;
    const selected = state.selectedAssetId === asset.id ? " selected" : "";
    const nameHtml = highlightMatch(asset.name, keyword, escapeHtml);
    const badge = assetBadge(asset, remixAssets);
    const gain = assetRemixGain(asset, remixAssets);
    const childList = tree.children.get(asset.id) || [];
    const visibleChildren = keyword
      ? childList.filter((child) => branchIds.has(child.id))
      : childList;
    const hasChildren = visibleChildren.length > 0;
    const expanded = hasChildren && isExpanded(asset);
    const badgeHtml = badge ? `<span class="asset-tag">${escapeHtml(badge)}</span>` : "";
    const groupTag = hasChildren
      ? `<span class="asset-tag asset-group-tag" title="${childList.length} 个子素材">${childList.length} 子素材</span>`
      : "";
    const gainMeta = gain === null ? "" : ` · 再平衡 ${gain}%`;
    const remixLocked = remixAssets.stems.has(asset.id);
    const fileName = `${asset.name} · ${formatDuration(asset.duration)} · 拖到轨道或双击插入`;

    if (childList.length) {
      return `
        <div class="asset-group-block">
          <div class="asset-item grouped${selected}" draggable="true" data-id="${asset.id}"
               title="${escapeHtml(fileName)}">
            <button type="button" class="asset-expand${expanded ? " open" : ""}" data-expand="${asset.id}"
                    title="${expanded ? "收起子素材" : `展开 ${childList.length} 个子素材`}" aria-expanded="${expanded}">
              <span class="asset-caret"></span>
            </button>
            <span class="asset-ext ${extClass}">${escapeHtml(ext)}</span>
            <div class="asset-main">
              <div class="asset-name-row">
                <span class="asset-name">${nameHtml}</span>
                ${badgeHtml}
                ${groupTag}
              </div>
              <div class="asset-meta">${baseMeta(asset)}${gainMeta}${childList.length ? ` · ${childList.length} 个子素材` : ""}</div>
            </div>
            <div class="asset-tail">
              <span class="asset-dur">${formatDuration(asset.duration)}</span>
            </div>
          </div>
          ${expanded ? `<div class="asset-stems">${visibleChildren.map((child) => renderChild(child)).join("")}</div>` : ""}
        </div>`;
    }

    const deleteButton = remixLocked
      ? ""
      : `<button class="asset-act danger" data-delete="${asset.id}" title="删除素材"><i class="ui-icon icon-trash"></i></button>`;
    return `
      <div class="asset-item${selected}" draggable="true" data-id="${asset.id}"
           title="${escapeHtml(fileName)}">
        <span class="asset-ext ${extClass}">${escapeHtml(ext)}</span>
        <div class="asset-main">
          <div class="asset-name-row">
            <span class="asset-name">${nameHtml}</span>
            ${badgeHtml}
          </div>
          <div class="asset-meta">${baseMeta(asset)}${gainMeta}</div>
        </div>
        <div class="asset-tail">
          <span class="asset-dur">${formatDuration(asset.duration)}</span>
          <div class="asset-actions">
            <button class="asset-act" data-insert="${asset.id}" title="插入到当前轨道"><i class="ui-icon icon-track-add"></i></button>
            ${deleteButton}
          </div>
        </div>
      </div>`;
  }

  const roots = tree.roots.filter((asset) => !keyword || branchIds.has(asset.id));
  const matchedCount = keyword ? matchIds.size : state.assets.length;

  if (summaryEl) summaryEl.textContent = keyword ? "搜索结果" : "全部素材";
  if (countEl) {
    countEl.textContent = keyword
      ? `${matchedCount} / ${state.assets.length}`
      : `${state.assets.length} 个`;
  }
  if (!roots.length) {
    renderAssetEmpty(list, state, keyword, escapeHtml);
    return;
  }

  const scrollTop = list.scrollTop;
  list.innerHTML = roots.map(renderTop).join("");
  list.scrollTop = scrollTop;
}
