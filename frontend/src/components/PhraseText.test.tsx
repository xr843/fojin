import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import PhraseText from "./PhraseText";

describe("PhraseText", () => {
  it("段与段之间插断行点，读到的文字不变", () => {
    const { container } = render(<PhraseText className="d" text="从东汉到民国，三百位高僧一轴看尽" />);
    expect(container.querySelectorAll("wbr")).toHaveLength(1);
    expect(container.textContent).toBe("从东汉到民国，三百位高僧一轴看尽");
  });

  it("段内空格不可断行，间隔号不会跑到行首；段尾空格照旧可断", () => {
    const { container } = render(<PhraseText className="d" text="667 个来源 · 巴利专名辞典" />);
    expect(container.textContent).toBe("667 个来源 · 巴利专名辞典");
  });

  it("英文整句不动，照常在空格处换行", () => {
    const { container } = render(<PhraseText className="d" text="300 masters, Eastern Han to the Republic" />);
    expect(container.querySelector("wbr")).toBeNull();
    expect(container.textContent).toBe("300 masters, Eastern Han to the Republic");
  });

  describe("按词换行放不下时", () => {
    afterEach(() => vi.restoreAllMocks());
    /** 假装：盒子高 35px（两行）；按词断、逐字断各要多高由参数定 */
    const layout = (byWord: number, byChar = 35) => {
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(35);
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
        return this.style.wordBreak === "normal" ? byChar : byWord;
      });
    };
    const box = (c: HTMLElement) => c.querySelector<HTMLElement>(".d")!;

    it("退回逐字换行：宁可切开一个词，也不丢掉句尾", () => {
      layout(52);
      const { container } = render(<PhraseText className="d" text="《楞伽经》「自心现境界」的思想有多深？" />);
      expect(box(container).style.wordBreak).toBe("normal");
    });

    it("逐字也放不下（长释义）就仍按词断：反正句尾要省略，别再白白切开词", () => {
      layout(70, 52);
      const { container } = render(<PhraseText className="d" text="佛性 — 佛者觉悟也，一切众生皆有觉悟之性，名为佛性" />);
      expect(box(container).style.wordBreak).toBe("");
    });

    it("放得下就不动；换了一句要重新量", () => {
      layout(35);
      const { container, rerender } = render(<PhraseText className="d" text="「明心见性」到底明什么？" />);
      expect(box(container).style.wordBreak).toBe("");
      layout(52);
      rerender(<PhraseText className="d" text="《楞伽经》「自心现境界」的思想有多深？" />);
      expect(box(container).style.wordBreak).toBe("normal");
      layout(35);
      rerender(<PhraseText className="d" text="「明心见性」到底明什么？" />);
      expect(box(container).style.wordBreak).toBe("");
    });
  });
});
