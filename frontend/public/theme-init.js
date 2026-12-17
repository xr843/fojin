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
// 页面本身的语言仍由 i18n 决定。两处都由 src/themeInit.test.ts 守着。
(function () {
  function stored(key) {
    try {
      return localStorage.getItem(key);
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
