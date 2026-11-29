/**
 * 读诵播放条在手机上不得隐藏「AI 合成朗读」标注（诚信底线 + 模型许可证义务）。
 * PlayerBar.test 只能证明标注在 DOM 里——jsdom 不加载 CSS，2026-08-12 起手机上它一直被
 * `@media (max-width: 640px) { .reader-audio-meta { display: none } }` 藏着，组件测试全绿。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(__dirname, "../styles/reader.css"), "utf8");

describe("读诵播放条样式", () => {
  it("任何断点都不隐藏标注所在的 .reader-audio-meta / .reader-audio-note", () => {
    const blocks = css.match(/@media[^{]+\{([\s\S]*?)\n\}/g) ?? [];
    for (const b of blocks) {
      const hides = /\.reader-audio-(meta|note)[^{]*\{[^}]*display\s*:\s*none/.test(b);
      expect(hides, b.slice(0, 80)).toBe(false);
    }
  });
});
