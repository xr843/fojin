// Pre-paint init. Loaded as a render-blocking <script src> in index.html's
// <head> (NOT inline): the production CSP is `script-src 'self'` with no
// 'unsafe-inline'/nonce/hash, so an inline block would be silently dropped in
// prod (dev/CI send no CSP, hiding the bug) — same reason sw-update.js is external.
//
// data-theme：首帧之前定下深浅色，刷新时不闪错主题。读 zustand-persist 的
// {"state":{"mode":"…"}}，必须与 src/stores/themeStore.ts 的 resolveTheme() 一致。
//
// data-ui-lang：首页骨架（src/seo/homeShell.ts）只在界面语言与外壳语言一致时显示文字，
// 免得英文读者先看到一闪而过的中文。检测顺序必须与 src/i18n.ts 一致；这里只给骨架用，
// 页面本身的语言仍由 i18n 决定。
//
// 本地存储：浏览器不让用时换成只在本页有效的内存版，功能照常，只是关掉页面就不记得了。设了
// 「阻止所有 Cookie」的浏览器一碰 localStorage 就抛错，有的 App 内置浏览器给的是 null；站内
// 四十多处直接读写它，缺了这一层，每个页面都只显示「页面渲染出错」（2026-12-17 实测）。
// 放在这里是因为它必须比所有脚本都先跑。
//
// 以上都由 src/themeInit.test.ts 守着。
(function () {
  ["localStorage", "sessionStorage"].forEach(function (name) {
    try {
      window[name].getItem("fojin-theme");
      return;
    } catch (e) {}
    var data = Object.create(null);
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        value: {
          getItem: function (k) { return k in data ? data[k] : null; },
          setItem: function (k, v) { data[k] = String(v); },
          removeItem: function (k) { delete data[k]; },
          clear: function () { data = Object.create(null); },
          key: function (i) { return Object.keys(data)[i] || null; },
          get length() { return Object.keys(data).length; }
        }
      });
    } catch (e) {}
  });

  function stored(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function theme() {
    var mode = "system";
    try {
      mode = (JSON.parse(stored("fojin-theme") || "{}").state || {}).mode;
    } catch (e) {}
    if (mode === "light" || mode === "dark") return mode;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function uiLang() {
    var supported = ["zh", "zh-Hant", "en"];
    var langs = navigator.languages || [];
    var chinese;
    for (var i = 0; i < langs.length && !chinese; i++) {
      if (/^zh\b/i.test(langs[i])) chinese = /^zh-(tw|hk|mo|hant)/i.test(langs[i]) ? "zh-Hant" : "zh";
    }
    var query = (/[?&]lang=([^&]*)/.exec(location.search) || [])[1];
    var candidates = [query, stored("fojin.uiLang"), chinese].concat([].slice.call(langs));
    for (var j = 0; j < candidates.length; j++) {
      if (supported.indexOf(candidates[j]) >= 0) return candidates[j];
    }
    for (var k = 0; k < candidates.length; k++) {
      var base = String(candidates[k] || "").split("-")[0];
      if (supported.indexOf(base) >= 0) return base;
    }
    return "zh";
  }

  var root = document.documentElement;
  try {
    root.setAttribute("data-theme", theme());
  } catch (e) {}
  try {
    root.setAttribute("data-ui-lang", uiLang());
  } catch (e) {}
})();
