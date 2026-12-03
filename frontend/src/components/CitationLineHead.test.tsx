/** 已逐字核验引文显示 CBETA 行首：只取所引那部经那一卷的命中；查不到行不显示。
 *  核验接口限流 30 次/分钟：进视口才查、同时最多 2 个在途、失败不缓存。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { QuoteVerdict } from "../api/client";

const HIT = {
  quote: "色不異空",
  verbatim: true,
  matches_capped: false,
  matches: [
    { text_id: 10008, juan_num: 403, cbeta_id: "T0220c", title_zh: "大般若", reader_url: null, canon_class: null, cbeta_line_head: "T07n0220c_p0014a11" },
    { text_id: 9, juan_num: 1, cbeta_id: "T0251", title_zh: "心經", reader_url: null, canon_class: null, cbeta_line_head: "T08n0251_p0848c09", citation: "《般若波羅蜜多心經》卷1" },
  ],
} as unknown as QuoteVerdict;

vi.mock("../api/client", () => ({ verifyQuote: vi.fn() }));

import CitationLineHead from "./CitationLineHead";
import { MAX_IN_FLIGHT, resetLineHeadLookupsForTests } from "./citationLineHeadLookup";
import { verifyQuote } from "../api/client";

const tick = () => act(() => new Promise((r) => setTimeout(r, 20)));

beforeEach(() => {
  resetLineHeadLookupsForTests();
  vi.mocked(verifyQuote).mockReset();
  vi.mocked(verifyQuote).mockImplementation(async () => HIT);
});

describe("CitationLineHead", () => {
  it("显示所引那部经那一卷的行首（不是藏经里更早的另一处），带出处提示调用核验接口", async () => {
    render(<CitationLineHead quote="色不異空" textId={9} juanNum={1} urn="fojin:cbeta/T0251.1" />);
    expect(await screen.findByText("行首 T08n0251_p0848c09")).toHaveAttribute("title", "《般若波羅蜜多心經》卷1");
    expect(verifyQuote).toHaveBeenCalledWith("色不異空", { cite: "fojin:cbeta/T0251.1", juan: 1 });
  });

  it("所引经卷不在命中里：什么也不显示", async () => {
    const { container } = render(<CitationLineHead quote="色不異空" textId={777} juanNum={3} />);
    await tick();
    expect(container.textContent).toBe("");
  });

  it("「查到了但没有行」是真实结果，会缓存：再挂载不重复请求", async () => {
    const first = render(<CitationLineHead quote="色不異空" textId={777} juanNum={3} />);
    await tick();
    first.unmount();
    render(<CitationLineHead quote="色不異空" textId={777} juanNum={3} />);
    await tick();
    expect(verifyQuote).toHaveBeenCalledTimes(1);
  });

  it("请求失败（如 429）不缓存：这次不显示，下次挂载会重试并显示", async () => {
    vi.mocked(verifyQuote).mockRejectedValueOnce(Object.assign(new Error("429"), { response: { status: 429 } }));
    const first = render(<CitationLineHead quote="色不異空" textId={9} juanNum={1} />);
    await tick();
    expect(first.container.textContent).toBe("");
    first.unmount();

    render(<CitationLineHead quote="色不異空" textId={9} juanNum={1} />);
    expect(await screen.findByText("行首 T08n0251_p0848c09")).toBeInTheDocument();
    expect(verifyQuote).toHaveBeenCalledTimes(2);
  });

  it(`全页同时最多 ${MAX_IN_FLIGHT} 个核验请求在途，其余排队、前一个结束才发下一个`, async () => {
    const pending: Array<() => void> = [];
    vi.mocked(verifyQuote).mockImplementation(
      () => new Promise<QuoteVerdict>((resolve) => pending.push(() => resolve(HIT))),
    );
    render(
      <>
        {["甲", "乙", "丙", "丁", "戊"].map((q) => (
          <CitationLineHead key={q} quote={q} textId={9} juanNum={1} />
        ))}
      </>,
    );
    await tick();
    expect(MAX_IN_FLIGHT).toBe(2);
    expect(verifyQuote).toHaveBeenCalledTimes(2);

    await act(async () => pending[0]());
    await tick();
    expect(verifyQuote).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[1]();
      pending[2]();
    });
    await tick();
    expect(verifyQuote).toHaveBeenCalledTimes(5);
    await act(async () => {
      pending[3]();
      pending[4]();
    });
    await tick();
    expect(screen.getAllByText("行首 T08n0251_p0848c09")).toHaveLength(5);
  });

  describe("有 IntersectionObserver 时", () => {
    let fire: (() => void) | null = null;
    beforeEach(() => {
      fire = null;
      class FakeIO {
        constructor(private cb: IntersectionObserverCallback) {}
        observe() {
          fire = () => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() {}
        unobserve() {}
        takeRecords() {
          return [];
        }
      }
      vi.stubGlobal("IntersectionObserver", FakeIO);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("滚动进视口之前不发请求，进视口后才查并显示", async () => {
      render(<CitationLineHead quote="色不異空" textId={9} juanNum={1} />);
      await tick();
      expect(verifyQuote).not.toHaveBeenCalled();
      expect(fire).not.toBeNull();

      act(() => fire!());
      expect(await screen.findByText("行首 T08n0251_p0848c09")).toBeInTheDocument();
      expect(verifyQuote).toHaveBeenCalledTimes(1);
    });
  });
});
