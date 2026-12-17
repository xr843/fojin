import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 2026-12-17 实测：英文首页首次下载 5.6 MB，其中 3.2 MB 是整套马善政字体，只为写
 * 「FoJin」五个字母。字体文件在 public/ 里不经打包，多大都不会有人提醒，用这条守住。
 */
const CSS = readFileSync(resolve(__dirname, "fonts.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
const FILES = [...CSS.matchAll(/url\('\/fonts\/([^']+\.woff2)'\)/g)].map((m) => m[1]);

describe("fonts.css 引用的字体文件", () => {
  it("至少能找到品牌字体", () => {
    expect(FILES.length).toBeGreaterThan(2);
  });

  it.each([...new Set(FILES)])("%s 存在且不超过 200 KB", (file) => {
    const path = resolve(__dirname, "../../public/fonts", file);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).size).toBeLessThan(200 * 1024);
  });
});
