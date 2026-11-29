import { afterEach, describe, expect, it } from "vitest";
import { LONG_PRESS_MS, shouldToggleChrome } from "./readerImmersive";

const plain = { overlayOpenAtDown: false, selectionAtDown: false, pressMs: 80 };

function body(html: string): HTMLElement {
  document.body.innerHTML = `<div class="reader-body"><p>${html}</p></div>`;
  return document.body.querySelector("p") as HTMLElement;
}

afterEach(() => {
  document.body.innerHTML = "";
  window.getSelection()?.removeAllRanges();
});

describe("shouldToggleChrome：轻点正文才切换上下栏", () => {
  it("普通文字、正文空白：切换", () => {
    const p = body("如是我聞");
    expect(shouldToggleChrome(p, plain)).toBe(true);
    expect(shouldToggleChrome(p.parentElement, plain)).toBe(true);
  });

  it.each([
    ["链接", `<a href="#">x</a>`, "a"],
    ["按钮", `<button>x</button>`, "button"],
    ["行号锚点", `<span class="cbeta-line" data-ref="0001a01"></span>`, ".cbeta-line"],
    ["校勘标记", `<sup class="apparatus-marker">[1]</sup>`, ".apparatus-marker"],
    ["夹注", `<span class="inline-note">（注）</span>`, ".inline-note"],
    ["整句高亮标记", `<span class="quote-mark" data-q="start"></span>`, ".quote-mark"],
    ["行号浮条（引用）", `<div class="cbeta-line-locator"><span>T08</span></div>`, ".cbeta-line-locator span"],
    ["辞典浮层", `<div class="reader-dict-popover"><b>词</b></div>`, ".reader-dict-popover b"],
    ["校注气泡", `<div class="ant-popover"><i>异文</i></div>`, ".ant-popover i"],
    ["链接里的子元素", `<a href="#"><b>x</b></a>`, "a b"],
  ])("点%s：不切换", (_name, html, sel) => {
    const p = body(`前文${html}后文`);
    expect(shouldToggleChrome(p.querySelector(sel), plain)).toBe(false);
  });

  it("按下时有浮层开着（这一下是关浮层）：不切换", () => {
    const p = body("如是我聞");
    expect(shouldToggleChrome(p, { ...plain, overlayOpenAtDown: true })).toBe(false);
  });

  it("按下时有划选（手机上点选区外先取消选区再 click）：不切换", () => {
    const p = body("如是我聞");
    expect(shouldToggleChrome(p, { ...plain, selectionAtDown: true })).toBe(false);
  });

  it("click 时仍有划选：不切换", () => {
    const p = body("如是我聞");
    const r = document.createRange();
    r.setStart(p.firstChild!, 0);
    r.setEnd(p.firstChild!, 2);
    window.getSelection()!.addRange(r);
    expect(shouldToggleChrome(p, plain)).toBe(false);
  });

  it("长按：不切换；没收到按下事件（键盘等）按轻点算", () => {
    const p = body("如是我聞");
    expect(shouldToggleChrome(p, { ...plain, pressMs: LONG_PRESS_MS })).toBe(false);
    expect(shouldToggleChrome(p, { ...plain, pressMs: null })).toBe(true);
  });

  it("目标不是元素（null / 文本节点之外）：不切换", () => {
    expect(shouldToggleChrome(null, plain)).toBe(false);
  });
});
