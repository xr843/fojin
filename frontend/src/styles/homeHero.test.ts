import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";

/**
 * 首页英雄区的三条样式约定（2026-12-17）。jsdom 不加载 CSS，只能对样式表本身断言。
 *
 * 1. 浅色、深色各有自己的底图。深色原先是把浅色画压暗一点，画面停在半亮，11 类文字里
 *    9 类对比度只有 1.0–1.9。
 * 2. 「佛津」两字带 32px 字距，末字后面也有一份空白，整块居中时字就偏左 16px。左内边距
 *    必须与字距同值，换一档字号漏改其中一个就又歪了，所以两者共用 --track。
 * 3. 浅色给字加的「宣纸色光晕」到了深色会变成一圈白雾，深色必须逐个取消。
 */
const CSS = readFileSync(resolve(__dirname, "home.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  selectors: string[];
  body: string;
}

/** 摊平所有规则（@media / @supports 里的也算），选择器按逗号拆开。 */
const RULES: Rule[] = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1].split(",").map((s) => s.trim().replace(/\s+/g, " ")),
  body: m[2],
}));

const DARK = ':root[data-theme="dark"] ';
const bodiesOf = (selector: string) => RULES.filter((r) => r.selectors.includes(selector)).map((r) => r.body);

describe("首页英雄区：底图", () => {
  it.each([
    ["浅色", ".home-hero-bg", "landscape-day"],
    ["深色", `${DARK}.home-hero-bg`, "landscape-night"],
  ])("%s用自己的图，AVIF 与 WebP 两份都引用且文件存在", (_, selector, name) => {
    const css = bodiesOf(selector).join("\n");
    for (const ext of ["avif", "webp"]) {
      expect(css).toContain(`../assets/${name}.${ext}`);
      expect(existsSync(resolve(__dirname, `../assets/${name}.${ext}`)), `${name}.${ext}`).toBe(true);
    }
  });
});

describe("首页英雄区：站名与副标题居中", () => {
  it.each([".home-title", ".home-subtitle"])("%s 的字距与左内边距同取 --track，别处只改 --track", (selector) => {
    const [base, ...rest] = bodiesOf(selector);
    expect(base).toMatch(/letter-spacing:\s*var\(--track\)/);
    expect(base).toMatch(/padding-left:\s*var\(--track\)/);
    const overrides = [...rest, ...RULES.filter((r) => r.selectors.some((s) => s !== selector && s.endsWith(selector))).map((r) => r.body)];
    for (const body of overrides) expect(body).not.toMatch(/letter-spacing|padding-left/);
    expect(overrides.some((b) => b.includes("--track:"))).toBe(true);
  });
});

describe("首页英雄区：深色文字不带光晕也不带描边", () => {
  const lit = RULES.filter((r) => /text-shadow:(?!\s*none)/.test(r.body)).flatMap((r) => r.selectors);

  it("浅色有光晕的选择器，深色都写了 text-shadow: none", () => {
    const light = lit.filter((s) => !s.startsWith(":root"));
    expect(light.length).toBeGreaterThan(0);
    for (const s of light) expect(bodiesOf(`${DARK}${s}`).some((b) => /text-shadow:\s*none/.test(b)), s).toBe(true);
  });

  it("深色不再靠黑色描边撑可读性", () => {
    expect(lit.filter((s) => s.startsWith(DARK))).toEqual([]);
  });
});
