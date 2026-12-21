export function normalizeEngine(value) {
  return value === "uvr" || value === "pymss" ? value : "demucs";
}

export function downloadedSeparationModels(models) {
  return (Array.isArray(models) ? models : [])
    .filter((model) => model && (model.cached || model.reused_from));
}

function separationStemCount(model) {
  const explicit = Number(model && model.stems);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const text = `${model && model.id || ""} ${model && model.label || ""} ${model && model.desc || ""}`;
  const match = text.match(/(\d+)\s*轨/i);
  if (match) return Number(match[1]);
  const englishMatch = text.match(/\b(\d+)\s*(?:stems?|tracks?)\b/i);
  if (englishMatch) return Number(englishMatch[1]);
  const chineseMatch = text.match(/([三四五六七八九十])\s*轨/);
  if (chineseMatch) {
    return { 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[chineseMatch[1]];
  }
  const modelId = String(model && model.id || "");
  if (/^htdemucs_6s$/i.test(modelId)) return 6;
  if (/^htdemucs(?:_ft)?$/i.test(modelId)) return 4;
  return 0;
}

export function separationOutputCount(model, engineId) {
  const explicit = separationStemCount(model);
  if (explicit > 1) return explicit;
  const targetStems = modelTargetStems(model);
  const targetCount = targetStems
    .split(/[\/,;|]+/)
    .map((stem) => stem.trim())
    .filter(Boolean)
    .length;
  if (targetCount > 1) return targetCount;
  if (engineId === "demucs") return model && model.id === "htdemucs_6s" ? 6 : 4;
  return 2;
}

function modelTargetStems(model) {
  const targetStems = Array.isArray(model && model.target_stems)
    ? model.target_stems
    : [];
  const listedStems = Array.isArray(model && model.stems)
    ? model.stems
    : [];
  const stems = targetStems.length
    ? targetStems
    : listedStems.length
      ? listedStems
      : model && model.target_stem
        ? [model.target_stem]
        : [];
  return stems.map((stem) => String(stem || "").toLowerCase()).join(" ");
}

export function modelsForSeparationCategory(models, category) {
  const vocalAccompaniment = /(?:人声|vocal(?:s)?)\s*[\/／&和-]\s*(?:伴奏|instrumental|no[\s_-]*vocal|其他|other)|(?:伴奏|instrumental|no[\s_-]*vocal|其他|other)\s*[\/／&和-]\s*(?:人声|vocal(?:s)?)/i;
  const vocalOrInstrumentalExtraction = /人声提取|伴奏(?:\/|／)?(?:无人声|no[\s_-]*vocal)?提取|人声\s*[-/／]\s*伴奏/i;
  const multistemGroup = /多轨|分乐器|multi[\s-]*(?:stem|track)/i;
  const instrumentGroup = /鼓|打击乐|贝斯|低音|吉他|钢琴|键盘|弦乐|管乐|风声|乐器|drums?|bass|guitar|keys|piano|strings?|winds?/i;
  const multistemLabel = /(?:[三四五六七八九十]|\d{2,}|[3-9])\s*轨|\b(?:[3-9]\d*|\d{2,})\s*(?:stems?|tracks?)\b/i;
  const vocalSpecialtyGroup = /和声|男女声|合唱|chorus|说话人|语音|气声|呼吸|二重唱|双人/i;
  return (Array.isArray(models) ? models : []).flatMap((model) => {
    if (!model || model.supported === false) return [];
    if (model.engine === "uvr" && model.arch && !model.method) return [];
    const classification = modelCategory(model);
    if (classification !== "separate" && classification !== "other") return [];
    const text = `${model.id || ""} ${model.label || ""} ${model.group || ""} ${model.desc || ""}`;
    const group = String(model.group || "");
    const targetStems = modelTargetStems(model);
    const isInstrumentalSplit = separationStemCount(model) > 2
      || multistemGroup.test(text)
      || multistemLabel.test(text)
      || /demucs|htdemucs|mvsep|四轨|六轨|多轨/i.test(group)
      || instrumentGroup.test(group)
      || (!vocalSpecialtyGroup.test(group) && instrumentGroup.test(targetStems));
    const isVocalOrInstrumental = vocalAccompaniment.test(text)
      || vocalOrInstrumentalExtraction.test(group)
      || /(?:vocals?|voices?|instrumental|no[\s_-]*vocal)/i.test(targetStems);
    const modelGroup = isInstrumentalSplit
      ? "instrumental"
      : isVocalOrInstrumental
        ? "separate"
        : classification === "other" || classification === "separate"
          ? "other"
          : "";
    if (modelGroup === category) return [model];
    if (modelGroup === "other" && (category === "separate" || category === "instrumental")) {
      return [{ ...model, group: "其他" }];
    }
    return [];
  });
}


export function mergeCatalogIntoEngine(engine, data) {
  const current = Array.isArray(engine && engine.models) ? engine.models : [];
  const keyOf = (item) => String((item && item.id) || "")
    .toLowerCase()
    .replace(/\.(pth|ckpt|onnx|safetensors|bin)$/i, "");
  const seen = new Set();
  const merged = [];
  // 内置推荐模型排在最前，官方目录里的其余模型追加在后面。
  current.forEach((item) => {
    if (!item || !item.id) return;
    const key = keyOf(item);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(item);
  });
  const catalog = Array.isArray(data && data.models) ? data.models : [];
  catalog.forEach((item) => {
    if (!item || !item.id || item.supported === false) return;
    const key = keyOf(item);
    if (seen.has(key)) {
      // 内置条目优先，只补全官方目录提供的体积和缓存状态。
      const hit = merged.find((entry) => keyOf(entry) === key);
      if (hit) {
        if (!hit.size) hit.size = Number(item.size || 0);
        if (item.cached) hit.cached = true;
        if (item.reused_from) hit.reused_from = item.reused_from;
        if ((!hit.label || hit.label === hit.id) && item.label) hit.label = item.label;
        if ((!hit.group || /^(?:其他|更多模型|全部)$/i.test(hit.group)) && item.group) {
          hit.group = item.group;
        }
        if (!hit.arch && item.arch) hit.arch = item.arch;
        if (!hit.method && item.method) hit.method = item.method;
        if (!hit.stems && Array.isArray(item.stems)) hit.stems = item.stems;
        if (
          (!Array.isArray(hit.target_stems) || !hit.target_stems.length)
          && Array.isArray(item.target_stems || item.stems)
        ) {
          hit.target_stems = item.target_stems || item.stems;
        }
      }
      return;
    }
    seen.add(key);
    merged.push({
      id: item.id,
      label: item.label || item.id,
      desc: item.desc || "",
      group: item.group || "更多模型",
      arch: item.arch || "",
      method: item.method || "",
      cached: Boolean(item.cached),
      reused_from: item.reused_from || "",
      stems: item.stems,
      target_stems: Array.isArray(item.target_stems)
        ? item.target_stems
        : Array.isArray(item.stems) ? item.stems : [],
      size: Number(item.size || 0),
    });
  });
  if (engine) engine.models = merged;
  return merged.length;
}


export function separationModelTitle(model) {
  const label = String((model && model.label) || (model && model.id) || "");
  const head = label.split("·")[0].trim();
  return head || label;
}


export function separationModelSpec(model) {
  const label = String((model && model.label) || "");
  return label
    .split("·")
    .slice(1)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" · ");
}


export function separationModelGroups(engineId, models) {
  const items = Array.isArray(models) ? models.filter(Boolean) : [];
  let baseGroups;
  if (engineId === "demucs") {
    const buckets = [
      ["推荐", items.filter((model) => model.id === "htdemucs" || model.id === "htdemucs_ft")],
      ["多轨", items.filter((model) => model.id === "htdemucs_6s")],
      ["更多模型", items.filter((model) => !["htdemucs", "htdemucs_ft", "htdemucs_6s"].includes(model.id))],
    ];
    baseGroups = buckets
      .filter(([, grouped]) => grouped.length)
      .map(([title, grouped]) => ({ title, models: grouped }));
  } else {
    const preferred = [
      "人声 / 伴奏",
      "高精度 RoFormer",
      "四轨 / 多轨",
      "多轨 / 分乐器",
      "修复 / 降噪",
      "降噪 / 去混响",
      "卡拉 OK / 主唱和声",
      "卡拉 OK",
      "人群 / 特殊",
      "更多模型",
    ];
    const groups = new Map();
    items.forEach((model) => {
      const title = model.group || "人声 / 伴奏";
      if (!groups.has(title)) groups.set(title, []);
      groups.get(title).push(model);
    });
    baseGroups = Array.from(groups.entries())
      .sort(([a], [b]) => {
        const indexA = preferred.includes(a) ? preferred.indexOf(a) : 99;
        const indexB = preferred.includes(b) ? preferred.indexOf(b) : 99;
        return indexA - indexB;
      })
      .map(([title, grouped]) => ({ title, models: grouped }));
  }

  // 已下载模型置顶，并保留它原本所属的分类用于卡片标注。
  const downloaded = [];
  const subgroups = new Map();
  const rest = [];
  baseGroups.forEach((group) => {
    const remain = [];
    group.models.forEach((model) => {
      if (model.cached || model.reused_from) {
        downloaded.push(model);
        subgroups.set(model, group.title);
      } else {
        remain.push(model);
      }
    });
    if (remain.length) rest.push({ title: group.title, models: remain });
  });
  if (downloaded.length) {
    rest.unshift({
      title: "已下载",
      downloaded: true,
      models: downloaded,
      subgroups,
    });
  }
  return rest;
}


export function separationClipChoices(tracks) {
  const items = [];
  (Array.isArray(tracks) ? tracks : []).forEach((track) => {
    const clips = Array.isArray(track && track.clips) ? track.clips : [];
    clips.forEach((clip) => items.push({ clip, track }));
  });
  return items;
}


// 模型归类：按引擎目录里的分组 + 模型自身名称，归到 AI 处理分类。
// separate：人声/伴奏、多轨、分乐器等；denoise：降噪/串音/修复；
// dereverb：去混响/去回声；vocals：主唱/和声/伴唱（人声拆分）。
const REVERB_RE = /reverb|deverb|de-?echo|deecho|de-?effect|deeffect|去混响|去回声|混响|回声/i;
const DENOISE_RE = /denoise|de-noise|denoiser|noise|噪声|串音|bleed|修复|restor|repair|enhanc|降噪|去噪|谐波/i;
const VOCAL_RE = /karaoke|kara\d|卡拉|主唱|和声|伴唱|backing vocal|bve|solo voice|lead vocal/i;
const VOCAL_EXCLUDE_RE = /男女|男声|女声|合唱|chorus|四部|气声|呼吸|说话人|二重唱|双人|duet/i;
const VOCAL_ACCOMPANIMENT_RE = /(?:人声|vocal(?:s)?)\s*[\/／&和-]\s*(?:伴奏|instrumental|no[\s_-]*vocal|其他|other)|(?:伴奏|instrumental|no[\s_-]*vocal|其他|other)\s*[\/／&和-]\s*(?:人声|vocal(?:s)?)/i;
const OTHER_GROUP_RE = /^(?:其他|更多模型|全部|all|others?|misc(?:ellaneous)?|unknown|uncategorized|通用源分离)$/i;
const SEPARATE_GROUP_RE = /人声\s*[-/／]\s*伴奏|人声提取|高精度|多轨|分乐器|人群|特殊|推荐|伴奏|双向分离|四轨|六轨|mvsep|demucs|htdemucs|vr sp|vr mgm|vr hp2|中央|宽声像|声像|单声道|立体声|相似|差异|鼓|打击乐|贝斯|吉他|弦乐|管乐|钢琴|分轨/i;
const SEPARATE_NAME_RE = /htdemucs|demucs|mvsep|bs[-_ ]?roformer|mdx(?:23c)?|vr[-_ ]?(?:sp|mgm|hp2)/i;


export function modelCategory(model) {
  if (!model) return "separate";
  const group = String(model.group || "").trim().toLowerCase();
  const own = `${model.id || ""} ${model.label || ""}`.toLowerCase();
  const targets = modelTargetStems(model);
  const combined = `${own} ${targets}`;
  // 混合分组「降噪 / 去混响」：靠模型自己的名字区分去混响与降噪
  if (/降噪/.test(group) && /混响|回声/.test(group)) {
    if (REVERB_RE.test(own)) return "dereverb";
    if (DENOISE_RE.test(own)) return "denoise";
    return "separate";
  }
  if (/卡拉\s*ok|卡拉ok|主唱|和声|伴唱/.test(group) && !VOCAL_EXCLUDE_RE.test(group)) return "vocals";
  if (/去混响|去回声|混响|回声/.test(group)) return "dereverb";
  if (/降噪|修复|噪声|串音|谐波/.test(group)) return "denoise";
  if (VOCAL_ACCOMPANIMENT_RE.test(`${group} ${own}`)) return "separate";
  if (SEPARATE_GROUP_RE.test(group)) return "separate";
  // 分组没有明确语义时，先用模型输出目标和名称判断，再留给「其他」兜底。
  if (/restored|repair/i.test(targets)) return "denoise";
  if (
    /(?:vocals?|voices?)/i.test(targets)
    && /(?:instrumental|no[\s_-]*vocal)/i.test(targets)
  ) return "separate";
  if (/^(?:vocals?|voices?|instrumental|no[\s_-]*vocal)$/i.test(targets)) return "separate";
  if (REVERB_RE.test(combined)) return "dereverb";
  if (VOCAL_RE.test(combined) && !VOCAL_EXCLUDE_RE.test(combined)) return "vocals";
  if (DENOISE_RE.test(combined)) return "denoise";
  if (SEPARATE_NAME_RE.test(own)) return "separate";
  if (OTHER_GROUP_RE.test(group)) return "other";
  return "other";
}


// 去掉引擎目录里同一条模型的多种写法（不同前缀/别名），便于去重
export function vocalModelKey(id) {
  return String(id || "").toLowerCase()
    .replace(/\.(ckpt|pth|onnx|safetensors|bin)$/i, "")
    .replace(/^(?:mdx-net|roformer|vr arch single|demucs v4|historical denoiser|medleyvox|mdx23c)\s+model\s*(?:v\d+)?\s*:\s*/i, "")
    .replace(/\s*\|\s*\(.*$/, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}


// 人声拆分可用的模型：从各引擎目录里挑出「主唱 / 和声 / 伴唱 / 卡拉OK」类模型。
// 目录还没合并时退回后端已知的 vocal_split_models。
export function vocalModelsFromEngines(enginesStatus, fallbackModels = []) {
  const out = [];
  const seen = new Set();
  const push = (model, engine) => {
    if (!model || !model.id) return;
    const key = vocalModelKey(model.id);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ ...model, engine });
  };
  ["uvr", "pymss"].forEach((engineId) => {
    const engine = enginesStatus && enginesStatus[engineId];
    if (!engine || !engine.available) return;
    (engine.models || []).forEach((model) => {
      if (!model || !model.id || model.supported === false) return;
      if (modelCategory(model) !== "vocals") return;
      push(model, engineId);
    });
  });
  if (!out.length) (fallbackModels || []).forEach((model) => push(model, "uvr"));
  out.sort((a, b) => Number(Boolean(b.cached || b.reused_from))
    - Number(Boolean(a.cached || a.reused_from)));
  return out;
}


export function pymssNeedsDownload(engineId, modelId, enginesStatus) {
  if (engineId !== "pymss" || !modelId) return false;
  const engine = enginesStatus && enginesStatus[engineId];
  if (!engine) return false;
  const info = (engine.models || []).find((item) => item.id === modelId);
  // 找不到条目时不额外下载：后端分离任务里也会先下载，不会跳过。
  return Boolean(info && !info.cached && !info.reused_from);
}
