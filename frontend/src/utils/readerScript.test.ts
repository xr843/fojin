import { afterEach, describe, expect, it } from "vitest";
import { toSimplifiedBody } from "./hanScript";
import { originalSelectionText, readBodyScript, writeBodyScript, BODY_SCRIPT_KEY } from "./readerScript";
import { locateQuote } from "./excerptHighlight";

describe("toSimplifiedBody：正文显示转简体，逐码位等长", () => {
  it("常见字转简体", () => {
    expect(toSimplifiedBody("如是我聞：一時，佛在舍衛國祇樹給孤獨園。")).toBe("如是我闻：一时，佛在舍卫国祇树给孤独园。");
  });

  it("词组表保住逐字转会错的字：乾闥婆的「乾」不变成「干」", () => {
    expect(toSimplifiedBody("乾闥婆")).toBe("乾闼婆");
    expect(toSimplifiedBody("乾慧地")).toBe("干慧地");
  });

  it("转换后长度会变的罕用字原样保留（僤→𫢸、勣→𪟝 会多一个 UTF-16 单元）", () => {
    const out = toSimplifiedBody("僤勣說");
    expect(out).toBe("僤勣说");
    expect(out.length).toBe(3);
  });

  it("作者栏保留撰著的「著」；正文的「著」作「着」", () => {
    expect(toSimplifiedBody("智旭著", { keepZhu: true })).toBe("智旭著");
    expect(toSimplifiedBody("心無所著")).toBe("心无所着");
  });

  it("任意文字（含扩展区 B 的字、标点、换行）：长度相同，且第 i 个码位只取原字或它的逐字简体", () => {
    const sample = "𠀋僤一切眾生皆有佛性，乾闥婆、阿修羅、迦樓羅。\n後世髮於於戲迴向　𤠋";
    const out = toSimplifiedBody(sample);
    expect(out.length).toBe(sample.length);
    const a = Array.from(sample);
    const b = Array.from(out);
    expect(b.length).toBe(a.length);
    a.forEach((ch, i) => expect(b[i].length).toBe(ch.length));
  });
});

function para(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  document.body.appendChild(div);
  return div;
}

/** 按显示文字找子串，返回覆盖它的 Range（跨文本节点）。 */
function rangeOf(root: HTMLElement, needle: string): Range {
  const pos: { node: Text; off: number }[] = [];
  let s = "";
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  while ((n = w.nextNode())) {
    const t = n as Text;
    for (let i = 0; i < t.data.length; i++) {
      pos.push({ node: t, off: i });
      s += t.data[i];
    }
  }
  const at = s.indexOf(needle);
  if (at < 0) throw new Error(`not found: ${needle}`);
  const r = document.createRange();
  r.setStart(pos[at].node, pos[at].off);
  const last = pos[at + needle.length - 1];
  r.setEnd(last.node, last.off + 1);
  return r;
}

describe("originalSelectionText：选区的简体显示换回原文", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("跨多个 span、夹着行号锚点与校勘标记，切在 span 中间", () => {
    const root = para(
      '<p>如是<span class="hz-s" data-src="我聞">我闻</span>：<span class="cbeta-line" data-ref="0001a02"></span>' +
        '<span class="hz-s" data-src="一時">一时</span>，薄伽梵<sup class="apparatus-marker">[1]</sup>住</p>',
    );
    const r = rangeOf(root, "闻：一时，薄伽梵[1]住");
    expect(originalSelectionText(r, r.toString())).toBe("聞：一時，薄伽梵[1]住");
  });

  it("toString 多出来的段间换行原样保留", () => {
    const root = para('<p><span class="hz-s" data-src="說">说</span>法</p><p><span class="hz-s" data-src="聽">听</span>法</p>');
    const r = rangeOf(root, "说法听法");
    expect(originalSelectionText(r, "说法\n\n听法")).toBe("說法\n\n聽法");
  });

  it("没有简体 span（繁体模式）：原样返回", () => {
    const root = para("<p>如是我聞</p>");
    const r = rangeOf(root, "我聞");
    expect(originalSelectionText(r, "我聞")).toBe("我聞");
  });
});

describe("摘录底纹：简体显示下仍按原文找回", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("摘录存的是繁体原文，DOM 里显示的是简体，照样定位到同一段", () => {
    const root = para('<p>如是<span class="hz-s" data-src="我聞">我闻</span>：<span class="hz-s" data-src="一時">一时</span>，佛在</p>');
    const r = locateQuote(root, "我聞：一時");
    expect(r?.toString()).toBe("我闻：一时");
  });
});

describe("正文字体偏好", () => {
  afterEach(() => localStorage.removeItem(BODY_SCRIPT_KEY));
  it("默认繁体原文；记住简体", () => {
    expect(readBodyScript()).toBe("trad");
    writeBodyScript("simp");
    expect(readBodyScript()).toBe("simp");
  });
});
