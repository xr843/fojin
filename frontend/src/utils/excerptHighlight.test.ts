import { describe, it, expect } from "vitest";
import { locateQuote, normalizeQuote } from "./excerptHighlight";

function mount(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

describe("locateQuote", () => {
  it("跨硬换行、跨行号锚点、跳过校勘标记找回原文", () => {
    const el = mount(
      '<p><span class="cbeta-line" data-ref="0413a06"></span>善男子！有十四音<sup class="apparatus-marker">[3]</sup>名\n' +
        '<span class="cbeta-line" data-ref="0413a07"></span>為字義，所言字者</p>',
    );
    // 划选时 toString 带进了换行与校勘标记
    const r = locateQuote(el, "有十四音[3]名\n為字義", "0413a06");
    expect(r).not.toBeNull();
    expect(normalizeQuote(r!.toString())).toBe("有十四音[3]名為字義".replace("[3]", ""));
    el.remove();
  });

  it("同一句出现两次时，取记下的那一行之后的那处", () => {
    const el = mount(
      '<p><span class="cbeta-line" data-ref="0001a01"></span>如是我聞。</p>' +
        '<p><span class="cbeta-line" data-ref="0002b05"></span>復次，如是我聞。</p>',
    );
    const r = locateQuote(el, "如是我聞", "0002b05")!;
    expect(r.startContainer.textContent).toBe("復次，如是我聞。");
    el.remove();
  });

  it("行号对不上时退回全卷第一处；原文不在就返回 null", () => {
    const el = mount('<p><span class="cbeta-line" data-ref="0001a01"></span>如是我聞。</p>');
    expect(locateQuote(el, "如是我聞", "9999z99")).not.toBeNull();
    expect(locateQuote(el, "一時佛在", "0001a01")).toBeNull();
    el.remove();
  });

  it("经文换了标点、字没变，摘录仍找得回（含夹注里的标点）；字变了就不认", () => {
    const el = mount(
      '<p><span class="cbeta-line" data-ref="0001a01"></span>謂煗、頂、忍、世第一法<span class="inline-note">（煗，依明得定）</span>，是加行故。</p>',
    );
    const r = locateQuote(el, "謂煗頂忍，世第一法（煗依明得定）。是加行故", "0001a01")!;
    expect(r).not.toBeNull();
    expect(r.toString()).toBe("謂煗、頂、忍、世第一法（煗，依明得定），是加行故");
    expect(locateQuote(el, "謂煗頂忍，世第二法", "0001a01")).toBeNull();
    expect(locateQuote(el, "。」", "0001a01")).toBeNull();
    el.remove();
  });

  it("原样对得上的优先：只差标点的另一处在前面也不抢", () => {
    const el = mount("<p>如是，我聞一時。又云如是我聞一時。</p>");
    const r = locateQuote(el, "如是我聞一時")!;
    expect(r.startOffset).toBe("如是，我聞一時。又云".length);
    el.remove();
  });

  it("夹注：新划选连夹注一起找得回；此前存的摘录（不含夹注）跳过夹注也找得回", () => {
    const el = mount(
      '<p><span class="cbeta-line" data-ref="0512b04"></span>摩訶般若波羅蜜經四十卷<span class="inline-note">（弘始五年出）</span>小品般若</p>',
    );
    expect(locateQuote(el, "四十卷（弘始五年出）小品", "0512b04")?.toString()).toBe("四十卷（弘始五年出）小品");
    const old = locateQuote(el, "四十卷小品", "0512b04");
    expect(old).not.toBeNull();
    expect(old!.toString()).toContain("四十卷");
    el.remove();
  });
});

