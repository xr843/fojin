import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";

/** 手机阅读外壳的 CSS：只在 ≤768px / .reader-m-shell 下生效；底部工具栏不遮最后一段。 */
const CSS = readFileSync(resolve(__dirname, "readerMobileShell.css"), "utf-8");

function mediaBlock(): string {
  const start = CSS.indexOf("@media (max-width: 768px) {");
  if (start < 0) throw new Error("768 media block not found");
  // 找到与之配对的右括号
  let depth = 0;
  for (let i = CSS.indexOf("{", start); i < CSS.length; i++) {
    if (CSS[i] === "{") depth++;
    else if (CSS[i] === "}" && --depth === 0) return CSS.slice(start, i + 1);
  }
  throw new Error("unbalanced");
}

describe("readerMobileShell.css", () => {
  it("断点与 PHONE_VIEWPORT_QUERY 同为 768px", () => {
    expect(CSS).toContain("@media (max-width: 768px)");
  });

  it("正文底部留出工具栏高度 + iOS 底部安全区，最后一段不被盖住", () => {
    const m = mediaBlock().match(/\.reader-m-shell \.reader-container \{([^}]*)\}/);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/padding-bottom:\s*calc\(var\(--reader-m-toolbar-h\) \+ var\(--reader-m-safe-bottom\)/);
    expect(m![1]).toMatch(/padding-top:\s*calc\(var\(--reader-m-topbar-h\)/);
  });

  it("工具栏本身让出底部安全区", () => {
    const m = CSS.match(/\n\.reader-m-toolbar \{([^}]*)\}/);
    expect(m![1]).toMatch(/padding-bottom:\s*var\(--reader-m-safe-bottom\)/);
    expect(CSS).toMatch(/--reader-m-safe-bottom:\s*env\(safe-area-inset-bottom/);
  });

  it("隐藏全站顶栏 / 页脚只在 768 断点内、且只在阅读外壳存在时", () => {
    const outside = CSS.replace(mediaBlock(), "");
    expect(outside).not.toMatch(/ant-layout-header|ant-layout-footer|layout-content-inner/);
    expect(mediaBlock()).toMatch(/body:has\(\.reader-m-shell\) \.ant-layout-header/);
  });

  it("768 断点外的规则都挂在 reader-m- 类上（不碰电脑版已有的类）", () => {
    const outside = CSS.replace(mediaBlock(), "").replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = outside
      .split("}")
      .map((chunk) => chunk.split("{")[0].trim())
      .filter((sel) => sel && !sel.startsWith("@") && sel !== ":root");
    for (const sel of selectors) {
      for (const part of sel.split(",")) expect(part.trim()).toMatch(/^\.reader-m-|^\s*$/);
    }
  });
});
