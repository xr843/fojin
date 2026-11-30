/**
 * 每个 <Popconfirm> 都要显式给 okText / cancelText（2026-11-30 管理员截图：确认框按钮显示英文「Cancel / OK」）。
 * 仓库惯例是逐个写中文按钮文字（AdminUsersPage 等），漏写的那几处在中文界面里露出 antd 默认英文。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return tsxFiles(p);
    return p.endsWith(".tsx") && !p.includes(".test.") ? [p] : [];
  });
}

function openTag(src: string, start: number): string {
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    const c = src[j];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return src.slice(start, j);
  }
  return src.slice(start);
}

describe("Popconfirm 按钮文字", () => {
  it("每个 <Popconfirm> 都显式写了 okText 与 cancelText", () => {
    const missing: string[] = [];
    for (const f of tsxFiles(__dirname)) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/<Popconfirm\b/g)) {
        const tag = openTag(src, m.index!);
        if (!tag.includes("okText") || !tag.includes("cancelText")) missing.push(`${f}:${src.slice(0, m.index).split("\n").length}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
