/** public/theme-init.js：首帧之前定下主题与界面语言。文件不经打包，只能把源码读出来跑。 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { chineseFromLanguages, UI_LANG_STORAGE_KEY } from "./i18nDetect";

const SRC = readFileSync(resolve(process.cwd(), "public/theme-init.js"), "utf-8");

interface Env {
  search?: string;
  store?: Record<string, string>;
  languages?: string[];
  prefersDark?: boolean;
}

function run({ search = "", store = {}, languages = [], prefersDark = false }: Env) {
  const attrs: Record<string, string> = {};
  const storage = { getItem: (k: string) => store[k] ?? null };
  const window = { matchMedia: () => ({ matches: prefersDark }), localStorage: storage, sessionStorage: storage };
  const document = { documentElement: { setAttribute: (k: string, v: string) => void (attrs[k] = v) } };
  new Function("window", "document", "navigator", "location", SRC)(window, document, { languages }, { search });
  return attrs;
}

/** 两种存储都由 get 给出（浏览器里它们就是 window 上的取值器），跑完脚本返回 window */
function runWithStorage(get: () => unknown, attrs: Record<string, string> = {}) {
  const window = { matchMedia: () => ({ matches: true }) };
  for (const k of ["localStorage", "sessionStorage"]) Object.defineProperty(window, k, { configurable: true, get });
  new Function("window", "document", "navigator", "location", SRC)(
    window, { documentElement: { setAttribute: (k: string, v: string) => void (attrs[k] = v) } }, { languages: ["en-US"] }, { search: "" },
  );
  return window as unknown as { localStorage: Storage; sessionStorage: Storage };
}
const BLOCKED: [string, () => unknown][] = [
  ["设了「阻止所有 Cookie」，一碰就抛错", () => { throw new DOMException("denied", "SecurityError"); }],
  ["App 内置浏览器没开 DOM 存储，拿到的是 null", () => null],
];

describe("浏览器不让用本地存储时，换成只在本页有效的内存版：站内四十多处直接读写，缺了它每个页面都显示「页面渲染出错」", () => {
  it.each(BLOCKED)("%s：读写照常", (_, get) => {
    const w = runWithStorage(get);
    for (const s of [w.localStorage, w.sessionStorage]) {
      expect(s.getItem("a")).toBeNull();
      expect(s.getItem("toString")).toBeNull();
      s.setItem("a", 1 as unknown as string);
      expect([s.getItem("a"), s.length, s.key(0), s.key(1)]).toEqual(["1", 1, "a", null]);
      s.removeItem("a");
      expect(s.length).toBe(0);
      s.setItem("b", "2");
      s.clear();
      expect(s.getItem("b")).toBeNull();
    }
    w.localStorage.setItem("only", "local");
    expect(w.sessionStorage.getItem("only")).toBeNull();
  });

  it("正常浏览器原样不动", () => {
    const real = { getItem: () => null };
    expect(runWithStorage(() => real).localStorage).toBe(real);
  });
});

describe("主题", () => {
  it("没存过就跟随系统；存过按存的", () => {
    expect(run({ prefersDark: true })["data-theme"]).toBe("dark");
    expect(run({ prefersDark: false })["data-theme"]).toBe("light");
    expect(run({ prefersDark: true, store: { "fojin-theme": '{"state":{"mode":"light"}}' } })["data-theme"]).toBe("light");
  });
});

describe("界面语言：与 i18n.ts 的检测顺序一致（?lang= → 主动选过的 → 列表里有中文 → 浏览器语言 → 简体）", () => {
  it.each<[string, Env, string]>([
    ["简体浏览器", { languages: ["zh-CN", "zh"] }, "zh"],
    ["英文在前但列表里有中文", { languages: ["en-GB", "zh-CN"] }, "zh"],
    ["台湾浏览器", { languages: ["zh-TW", "zh", "en"] }, "zh-Hant"],
    ["香港排在英文后面", { languages: ["en-US", "zh-HK"] }, "zh-Hant"],
    ["英文浏览器", { languages: ["en-US", "en"] }, "en"],
    ["日文浏览器没有对应界面，回到简体", { languages: ["ja-JP"] }, "zh"],
    ["日文在前、英文在后", { languages: ["ja", "en-US"] }, "en"],
    ["主动选过英文，压过中文浏览器", { languages: ["zh-CN"], store: { [UI_LANG_STORAGE_KEY]: "en" } }, "en"],
    ["网址带 ?lang=，压过主动选过的", { search: "?x=1&lang=zh-Hant", store: { [UI_LANG_STORAGE_KEY]: "en" } }, "zh-Hant"],
    ["乱写的 ?lang= 忽略", { search: "?lang=xx", languages: ["en"] }, "en"],
    ["什么都没有", {}, "zh"],
  ])("%s", (_, env, expected) => {
    expect(run(env)["data-ui-lang"]).toBe(expected);
  });

  it.each([["zh-Hant-HK"], ["zh-MO"], ["zh-SG"], ["zh"], ["zha"]])("中文细分与 chineseFromLanguages 同一规则：%s", (code) => {
    const rule = chineseFromLanguages([code]);
    if (rule) expect(run({ languages: [code] })["data-ui-lang"]).toBe(rule);
    else expect(run({ languages: [code, "en"] })["data-ui-lang"]).toBe("en");
  });

  it.each(BLOCKED)("%s：主题与语言照样定下来", (_, get) => {
    const attrs: Record<string, string> = {};
    runWithStorage(get, attrs);
    expect(attrs).toEqual({ "data-theme": "dark", "data-ui-lang": "en" });
  });
  });
