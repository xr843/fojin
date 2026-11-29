/**
 * 站内 <Link> 上不许写 data-umami-event（2026-11-29 真机实测）。
 *
 * Umami 的 script.js 在捕获阶段监听点击：带 data-umami-event 的 <a href> 会被
 * preventDefault()，发完统计再 `location.href = href`——React Router 看到事件已被拦下就不做
 * 站内跳转，于是每点一次都整页重载（大陆网络下几秒白屏）；整页重载后阅读页的「返回」也以为
 * 没有上一页，跳去了经典详情。本地与测试环境不加载 Umami，组件测试与无头截图全看不出来。
 * 站内链接埋点改用 onClick={() => trackWhenReady(...)}。按钮、target="_blank" 的站外链接不受影响。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return tsxFiles(p);
    return p.endsWith(".tsx") && !p.includes(".test.") ? [p] : [];
  });
}

/** 每个 data-umami-event 属性所在的 JSX 开标签名 */
function offendingLinks(src: string): number[] {
  const lines: number[] = [];
  const re = /data-umami-event=/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const before = src.slice(0, m.index);
    const tags = [...before.matchAll(/<([A-Za-z][\w.]*)[\s>]/g)];
    const tag = tags[tags.length - 1]?.[1];
    if (tag === "Link" || tag === "NavLink") lines.push(before.split("\n").length);
  }
  return lines;
}

describe("站内链接埋点不能用 data-umami-event", () => {
  it("检测器本身能认出 <Link data-umami-event>", () => {
    expect(offendingLinks('<Link to="/x"\n  data-umami-event="a">x</Link>')).toEqual([2]);
    expect(offendingLinks('<button data-umami-event="a">x</button>')).toEqual([]);
  });

  it("src 里没有一处 <Link>/<NavLink> 带 data-umami-event", () => {
    const root = join(__dirname);
    const bad = tsxFiles(root).flatMap((f) => offendingLinks(readFileSync(f, "utf8")).map((l) => `${f}:${l}`));
    expect(bad).toEqual([]);
  });
});
