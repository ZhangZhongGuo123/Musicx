/* Musicx i18n 语言模块（无依赖，浏览器经典脚本）
 *
 * 设计：
 *   - 源语言是简体中文：界面代码里写的中文就是“键”，无需改动现有模板。
 *   - 语言包通过 MusicxI18n.registerLocale(code, { label, dict, patterns }) 注册；
 *     dict 精确匹配，patterns 支持 {0} {1} 占位符，用来匹配运行时拼接出的句子。
 *   - 静态 DOM、动态插入的节点、title / placeholder / aria-label 等属性都会被自动翻译，
 *     业务代码只需照常写中文；特殊场景可调用 MusicxI18n.t("中文", { n: 3 })。
 *   - 语言清单在 /static/locales/index.js，新增语言无需改动本文件或页面结构。
 */
(function () {
  "use strict";

  if (window.MusicxI18n) return;

  var STORAGE_KEY = "musicx.locale";
  var DEFAULT_LOCALE = "zh-CN";
  var TRANSLATABLE_ATTRS = ["title", "placeholder", "aria-label", "alt", "data-tooltip"];
  var SKIP_SELECTOR = [
    "[data-i18n-skip]",
    "script",
    "style",
    "noscript",
    "textarea",
    "code",
    "pre",
    "[contenteditable='true']"
  ].join(",");
  // 属性翻译单独排除：textarea 的正文是用户输入不能碰，但它的 placeholder / title 等提示要翻译
  var ATTR_SKIP_SELECTOR = [
    "[data-i18n-skip]",
    "script",
    "style",
    "noscript",
    "code",
    "pre",
    "[contenteditable='true']"
  ].join(",");

  var locales = Object.create(null); // code -> { code, label, shortLabel, htmlLang, title, dict, patterns, compiled }
  var current = DEFAULT_LOCALE;
  var manifest = [];
  var loaded = Object.create(null); // code -> Promise
  var initialized = false;
  var applying = false;
  var originalTitle = "";
  var observer = null;
  var appliedText = new WeakMap(); // Text -> { orig, out }
  var appliedAttrs = new WeakMap(); // Element -> Map(attr -> { orig, out })
  var watchedAttrNodes = new Set();
  var pendingRoots = new Set();
  var flushScheduled = false;

  // ------------------------------------------------------------------ utils
  function normalizeSpace(s) {
    return String(s == null ? "" : s).replace(/\u00a0/g, " ").trim();
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function compilePatterns(patterns) {
    var list = [];
    if (!patterns) return list;
    Object.keys(patterns).forEach(function (key) {
      var parts = key.split(/(\{\w+\})/g);
      var re = "^";
      var names = [];
      parts.forEach(function (part) {
        var m = /^\{(\w+)\}$/.exec(part);
        if (m) {
          re += "([\\s\\S]+?)";
          names.push(m[1]);
        } else if (part) {
          re += escapeRegExp(part).replace(/\s+/g, "\\s+");
        }
      });
      re += "$";
      try {
        list.push({ re: new RegExp(re), names: names, value: patterns[key], key: key });
      } catch (err) {
        /* 忽略非法模式，避免整包失效 */
      }
    });
    // 长句优先，避免短模式抢先匹配
    list.sort(function (a, b) {
      return b.key.length - a.key.length;
    });
    return list;
  }

  function compileLocale(def) {
    var locale = {
      code: def.code,
      label: def.label || def.code,
      shortLabel: def.shortLabel || String(def.label || def.code).slice(0, 2),
      htmlLang: def.htmlLang || def.code,
      title: def.title || "",
      dict: def.dict || {},
      patterns: compilePatterns(def.patterns)
    };
    return locale;
  }

  // ------------------------------------------------------------- registration
  function registerLocale(code, def) {
    if (!code) return;
    var payload = Object.assign({}, def || {}, { code: code });
    locales[code] = compileLocale(payload);
    loaded[code] = Promise.resolve(locales[code]);
    updateSwitchers();
    if (initialized && code === current) {
      retranslateAll();
      dispatchChange();
    }
  }

  function getManifest() {
    return (Array.isArray(window.MUSICX_LOCALES) ? window.MUSICX_LOCALES : []).slice();
  }

  function loadLocale(code) {
    if (locales[code]) return Promise.resolve(locales[code]);
    if (loaded[code]) return loaded[code];
    var meta = manifest.find(function (item) {
      return item.code === code;
    });
    if (!meta || !meta.file) {
      loaded[code] = Promise.resolve(null);
      return loaded[code];
    }
    loaded[code] = new Promise(function (resolve) {
      var script = document.createElement("script");
      script.src = meta.file;
      script.async = true;
      script.dataset.musicxLocale = code;
      script.onload = function () {
        resolve(locales[code] || null);
      };
      script.onerror = function () {
        resolve(null);
      };
      document.head.appendChild(script);
    });
    return loaded[code];
  }

  // ------------------------------------------------------------- translation
  function translateWith(locale, text, depth) {
    if (!locale || locale.code === DEFAULT_LOCALE) return text;
    var dict = locale.dict;
    if (Object.prototype.hasOwnProperty.call(dict, text)) return dict[text];
    var patterns = locale.patterns;
    var level = depth || 0;
    for (var i = 0; i < patterns.length; i += 1) {
      var p = patterns[i];
      var m = p.re.exec(text);
      if (!m) continue;
      var out = p.value;
      for (var g = 0; g < p.names.length; g += 1) {
        var captured = m[g + 1] == null ? "" : m[g + 1];
        // 捕获到的片段本身可能是一个短词条（如主题色名），再查一层词表
        if (level < 2 && captured) {
          captured = translateWith(locale, captured, level + 1);
        }
        out = out.split("{" + p.names[g] + "}").join(captured);
      }
      return out;
    }
    return text;
  }

  function translateText(text) {
    var locale = locales[current];
    if (!locale || current === DEFAULT_LOCALE || !text) return text;
    var lead = /^\s*/.exec(text)[0];
    var trail = /\s*$/.exec(text)[0];
    var core = text.slice(lead.length, text.length - trail.length);
    if (!core) return text;
    var out = translateWith(locale, core);
    if (out === core) return text;
    return lead + out + trail;
  }

  /** 显式翻译：t("已选择 {n} 个片段", { n: 3 })；也支持 t("中文") 直接取词条 */
  function t(text, vars) {
    var raw = String(text == null ? "" : text);
    var out = translateText(raw);
    if (!vars || typeof vars !== "object") return out;
    Object.keys(vars).forEach(function (k) {
      out = out.split("{" + k + "}").join(vars[k]);
    });
    return out;
  }

  function isSkipped(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      return Boolean(el.closest(SKIP_SELECTOR));
    } catch (err) {
      return false;
    }
  }

  function translateTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    var parent = node.parentNode;
    if (!parent) return;
    if (parent.nodeType === 1 && isSkipped(parent)) return;
    var raw = node.nodeValue;
    var state = appliedText.get(node);
    if (state && raw !== state.out) {
      // 业务代码直接改了 nodeValue，视为新的原文
      state = null;
    }
    var orig = state ? state.orig : raw;
    var out = translateText(orig);
    if (out === raw && state && state.out === raw) return;
    if (!state) appliedText.set(node, { orig: orig, out: raw });
    state = appliedText.get(node);
    if (out !== raw) {
      applying = true;
      node.nodeValue = out;
      applying = false;
    }
    state.out = out;
  }

  function translateAttrs(el) {
    if (!el || el.nodeType !== 1) return;
    try {
      if (el.closest(ATTR_SKIP_SELECTOR)) return;
    } catch (err) {
      /* 忽略 */
    }
    var map = appliedAttrs.get(el);
    for (var i = 0; i < TRANSLATABLE_ATTRS.length; i += 1) {
      var name = TRANSLATABLE_ATTRS[i];
      if (!el.hasAttribute(name)) continue;
      var raw = el.getAttribute(name);
      if (!raw) continue;
      var state = map && map.get(name);
      if (state && raw !== state.out) state = null;
      var orig = state ? state.orig : raw;
      var out = translateText(orig);
      if (out !== raw) {
        applying = true;
        el.setAttribute(name, out);
        applying = false;
      }
      if (out !== orig || state) {
        if (!map) {
          map = new Map();
          appliedAttrs.set(el, map);
          watchedAttrNodes.add(el);
        }
        map.set(name, { orig: orig, out: out });
      }
    }
  }

  function translateTree(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      translateTextNode(root);
      return;
    }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) translateAttrs(root);
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: function (n) {
        if (n.nodeType === 3) {
          // textarea 里的文本是用户输入 / 初始值，不翻译；元素本身仍要接受以便翻译 placeholder 等属性
          var parentEl = n.parentNode;
          if (parentEl && parentEl.nodeType === 1 && (parentEl.tagName === "TEXTAREA" || parentEl.tagName === "SCRIPT" || parentEl.tagName === "STYLE" || parentEl.tagName === "NOSCRIPT" || parentEl.tagName === "CODE" || parentEl.tagName === "PRE")) {
            return NodeFilter.FILTER_REJECT;
          }
        }
        if (n.nodeType === 1 && (n.tagName === "SCRIPT" || n.tagName === "STYLE" || n.tagName === "NOSCRIPT" || n.tagName === "CODE" || n.tagName === "PRE")) {
          return NodeFilter.FILTER_REJECT;
        }
        if (n.nodeType === 1 && n.hasAttribute && n.hasAttribute("data-i18n-skip")) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    var node = walker.currentNode;
    var guard = 0;
    while (node && guard < 20000) {
      guard += 1;
      if (node.nodeType === 1) translateAttrs(node);
      else if (node.nodeType === 3) translateTextNode(node);
      node = walker.nextNode();
    }
  }

  function restoreTextNodes(root) {
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var node = walker.nextNode();
    while (node) {
      var state = appliedText.get(node);
      if (state && node.nodeValue === state.out && state.out !== state.orig) {
        applying = true;
        node.nodeValue = state.orig;
        applying = false;
      }
      node = walker.nextNode();
    }
    if (root.nodeType === 1 || root.nodeType === 9) {
      var all = root.querySelectorAll ? root.querySelectorAll("*") : [];
      if (root.nodeType === 1) translateAttrsForRestore(root);
      for (var i = 0; i < all.length; i += 1) translateAttrsForRestore(all[i]);
    }
  }

  function translateAttrsForRestore(el) {
    var map = appliedAttrs.get(el);
    if (!map) return;
    map.forEach(function (state, name) {
      if (el.getAttribute(name) === state.out && state.out !== state.orig) {
        applying = true;
        el.setAttribute(name, state.orig);
        applying = false;
      }
    });
  }

  function retranslateAll() {
    if (!document.body) return;
    var locale = locales[current];
    applying = true;
    if (observer) observer.disconnect();
    try {
      restoreTextNodes(document.body);
      if (locale && locale.code !== DEFAULT_LOCALE) translateTree(document.body);
      // 标题单独处理：优先按页面自身标题查词条（各页标题不同），查不到才回退到语言包默认标题
      var translatedTitle = translateText(originalTitle);
      var title = (locale && locale.code !== DEFAULT_LOCALE && translatedTitle === originalTitle && locale.title)
        ? locale.title
        : translatedTitle;
      if (title) document.title = title;
      if (locale) document.documentElement.lang = locale.htmlLang || locale.code;
      updateSwitchers();
    } finally {
      applying = false;
      if (observer && initialized) {
        observer.observe(document.body, OBSERVE_OPTS);
        observer.takeRecords();
      }
    }
  }

  function applyLocaleStyles() {
    // 预留：RTL 语言可在这里给 <html> 加 dir
  }

  // --------------------------------------------------------------- observers
  function flush() {
    flushScheduled = false;
    if (!initialized) {
      pendingRoots.clear();
      return;
    }
    if (applying) return;
    applying = true;
    try {
      pendingRoots.forEach(function (node) {
        if (node && node.isConnected) translateTree(node);
      });
    } finally {
      applying = false;
    }
    pendingRoots.clear();
    // 清理已脱离文档的属性节点
    if (watchedAttrNodes.size > 400) {
      watchedAttrNodes.forEach(function (el) {
        if (!el.isConnected) watchedAttrNodes.delete(el);
      });
    }
  }

  function schedule(root) {
    pendingRoots.add(root);
    if (!flushScheduled) {
      flushScheduled = true;
      Promise.resolve().then(flush);
    }
  }

  function onMutations(mutations) {
    if (!initialized || applying) return;
    for (var i = 0; i < mutations.length; i += 1) {
      var m = mutations[i];
      if (m.type === "childList") {
        for (var j = 0; j < m.addedNodes.length; j += 1) {
          var added = m.addedNodes[j];
          if (added.nodeType === 1 && added.tagName === "SCRIPT") continue;
          schedule(added);
        }
      } else if (m.type === "characterData") {
        if (m.target.parentNode && m.target.parentNode.nodeType === 1 && m.target.parentNode.closest && m.target.parentNode.closest("[data-i18n-skip],script,style,noscript,textarea,code,pre")) continue;
        schedule(m.target);
      } else if (m.type === "attributes") {
        if (TRANSLATABLE_ATTRS.indexOf(m.attributeName) !== -1) schedule(m.target);
      }
    }
  }

  var OBSERVE_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATABLE_ATTRS
  };

  function observe() {
    if (observer || !document.body) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, OBSERVE_OPTS);
  }

  // ---------------------------------------------------------------- switcher
  function buildOptions(select) {
    var list = getManifest();
    var seen = Object.create(null);
    select.innerHTML = "";
    list.forEach(function (item) {
      if (!item || !item.code || seen[item.code]) return;
      seen[item.code] = true;
      var locale = locales[item.code];
      var opt = document.createElement("option");
      opt.value = item.code;
      opt.textContent = (locale && locale.label) || item.label || item.code;
      select.appendChild(opt);
    });
    Object.keys(locales).forEach(function (code) {
      if (seen[code]) return;
      seen[code] = true;
      var opt = document.createElement("option");
      opt.value = code;
      opt.textContent = locales[code].label || code;
      select.appendChild(opt);
    });
  }

  function updateSwitchers() {
    if (!document) return;
    var selects = document.querySelectorAll("[data-i18n-lang-switcher]");
    for (var i = 0; i < selects.length; i += 1) {
      var select = selects[i];
      if (!select._musicxLangBound) {
        if (!select.options.length) buildOptions(select);
        select.value = current;
        select._musicxLangBound = true;
        select.addEventListener("change", function (ev) {
          setLocale(ev.target.value);
        });
      }
      select.value = current;
    }
  }

  function labelFor(code) {
    var locale = locales[code];
    if (locale && locale.label) return locale.label;
    var meta = manifest.find(function (m) {
      return m.code === code;
    });
    return (meta && meta.label) || code;
  }

  // ------------------------------------------------------------------ public
  function getLocale() {
    return current;
  }

  function getAvailableLocales() {
    return manifest.map(function (m) {
      return { code: m.code, label: labelFor(m.code) };
    });
  }

  function dispatchChange() {
    try {
      document.dispatchEvent(new CustomEvent("musicx:localechange", { detail: { locale: current } }));
    } catch (err) {
      /* 忽略 */
    }
  }

  function setLocale(code) {
    if (!code) return Promise.resolve(current);
    return loadLocale(code).then(function (locale) {
      if (!locale) return current;
      current = code;
      try {
        window.localStorage.setItem(STORAGE_KEY, code);
      } catch (err) {
        /* 隐私模式忽略 */
      }
      retranslateAll();
      applyLocaleStyles();
      dispatchChange();
      return current;
    });
  }

  function detectInitialLocale() {
    var saved = "";
    try {
      saved = window.localStorage.getItem(STORAGE_KEY) || "";
    } catch (err) {
      saved = "";
    }
    var codes = manifest.map(function (m) {
      return m.code;
    });
    if (saved && codes.indexOf(saved) !== -1) return saved;
    var nav = (navigator.language || navigator.userLanguage || "zh-CN").toLowerCase();
    if (nav.indexOf("zh") === 0) return "zh-CN";
    // 浏览器语言精确/前缀匹配语言清单
    for (var i = 0; i < codes.length; i += 1) {
      if (codes[i].toLowerCase() === nav || codes[i].toLowerCase().split("-")[0] === nav.split("-")[0]) {
        if (codes[i] !== DEFAULT_LOCALE) return codes[i];
      }
    }
    return DEFAULT_LOCALE;
  }

  function init() {
    if (initialized) return Promise.resolve(current);
    manifest = getManifest();
    if (!locales[DEFAULT_LOCALE]) {
      locales[DEFAULT_LOCALE] = compileLocale({
        code: DEFAULT_LOCALE,
        label: "简体中文",
        shortLabel: "中",
        htmlLang: "zh-CN"
      });
      loaded[DEFAULT_LOCALE] = Promise.resolve(locales[DEFAULT_LOCALE]);
    }
    originalTitle = document.title || "";
    initialized = true;
    updateSwitchers();
    observe();
    // 先按当前语言立即翻译一次（例如默认中文无需等待），再异步加载目标语言
    // 目标为中文时直接无操作
    var target = detectInitialLocale();
    if (target === DEFAULT_LOCALE) {
      translateTree(document.body);
      return Promise.resolve(current);
    }
    // 初始化时直接把目标语言包写进来，避免闪烁
    var meta = manifest.find(function (m) {
      return m.code === target;
    });
    if (meta && meta.file) {
      return new Promise(function (resolve) {
        var script = document.createElement("script");
        script.src = meta.file;
        script.async = false;
        script.onload = function () {
          if (locales[target]) {
            current = target;
            retranslateAll();
            dispatchChange();
          }
          resolve(current);
        };
        script.onerror = function () {
          resolve(current);
        };
        document.head.appendChild(script);
      });
    }
    return setLocale(target);
  }

  window.MusicxI18n = {
    STORAGE_KEY: STORAGE_KEY,
    DEFAULT_LOCALE: DEFAULT_LOCALE,
    registerLocale: registerLocale,
    setLocale: setLocale,
    getLocale: getLocale,
    getAvailableLocales: getAvailableLocales,
    t: t,
    translate: translateText,
    apply: translateTree,
    init: init
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      init();
    });
  } else {
    init();
  }
})();
