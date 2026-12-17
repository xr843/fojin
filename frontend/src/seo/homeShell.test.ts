import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { heroAssetsFrom, withHeroPreload } from "./homeShell";

const template = readFileSync(resolve(__dirname, "../../index.html"), "utf-8");
const FILES = ["index-a1.js", "landscape-day-Ab_1.avif", "landscape-day-zz.webp", "landscape-night-C-2.avif", "landscape-night-y.webp"];

describe("heroAssetsFrom", () => {
  it("从 dist/assets 的文件名里认出带哈希的两张 AVIF", () => {
    expect(heroAssetsFrom(FILES)).toEqual({ day: "/assets/landscape-day-Ab_1.avif", night: "/assets/landscape-night-C-2.avif" });
  });

  it("缺了任何一张就让构建失败，不许悄悄发一个没有预加载的首页", () => {
    expect(() => heroAssetsFrom(FILES.filter((f) => !f.includes("night")))).toThrow(/landscape-night/);
  });
});

describe("withHeroPreload", () => {
  const html = withHeroPreload(template, heroAssetsFrom(FILES));

  it("两张图各一条预加载，按系统深浅色只下一张", () => {
    const links = html.match(/<link rel="preload" as="image"[^>]*>/g) ?? [];
    expect(links).toHaveLength(2);
    expect(links[0]).toContain('href="/assets/landscape-day-Ab_1.avif"');
    expect(links[0]).toContain('media="(prefers-color-scheme: light)"');
    expect(links[1]).toContain('href="/assets/landscape-night-C-2.avif"');
    expect(links[1]).toContain('media="(prefers-color-scheme: dark)"');
    for (const l of links) expect(l).toContain('type="image/avif"');
  });

  it("排在主题脚本之后：data-theme 仍要最先定下来", () => {
    expect(html.indexOf("/theme-init.js")).toBeLessThan(html.indexOf('as="image"'));
  });

  it("总外壳自己不带底图预加载——其他页面用不着，白下一张", () => {
    expect(template).not.toMatch(/rel="preload"[^>]*as="image"/);
    expect(template).not.toContain("landscape-bg.webp\" as=");
  });

  it("不动 root 容器：后端按原样匹配它来注入 SEO 正文", () => {
    expect(html).toContain('<div id="root"></div>');
  });
});
