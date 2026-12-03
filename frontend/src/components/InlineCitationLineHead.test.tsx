/** 回答正文里已逐字核验的内联引文后面显示 CBETA 行首；未核验不显示；生成中不查。 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ChatSource } from "../api/client";
import type { TextId } from "../types/branded";
import type { ParsedCitation } from "../utils/citationLinks";

vi.mock("../api/client", () => ({
  verifyQuote: vi.fn(async (quote: string) => ({
    quote,
    verbatim: true,
    matches_capped: false,
    matches: [
      { text_id: 235, juan_num: 1, cbeta_id: "T0235", title_zh: "金剛般若波羅蜜經", reader_url: null, canon_class: null, cbeta_line_head: "T08n0235_p0752b28", citation: "《金剛般若波羅蜜經》卷1" },
    ],
  })),
}));

import { InlineCitation } from "./CitationPreview";
import { CitationPreviewContext, type CitationPreviewData } from "./citationPreviewContext";
import { verifyQuote } from "../api/client";
import { resetLineHeadLookupsForTests } from "./citationLineHeadLookup";

const MARK = "【《金刚般若波罗蜜经》第1卷】";
const SOURCE: ChatSource = {
  text_id: 235 as TextId, juan_num: 1, chunk_index: 3, chunk_text: "…", score: 0.9,
  title_zh: "金剛般若波羅蜜經", urn: "fojin:cbeta/T0235.1",
};

function tree(quote: string, data: CitationPreviewData) {
  const parsed: ParsedCitation = { textId: 235, juanNum: 1, chunkIndex: 3, titleZh: "金刚般若波罗蜜经", quote };
  return (
    <CitationPreviewContext.Provider value={data}>
      <p>
        {`「${quote}」`}
        <InlineCitation parsed={parsed} onOpen={() => {}}>{MARK}</InlineCitation>
      </p>
    </CitationPreviewContext.Provider>
  );
}

const checked = (quote: string) => [{ title: "金剛般若波羅蜜經", juan: 1, quote }];
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  resetLineHeadLookupsForTests();
  vi.mocked(verifyQuote).mockClear();
});

describe("内联引文的 CBETA 行首", () => {
  it("已逐字核验：引文后显示行首，带 URN 出处提示查询；按钮的可访问名不变", async () => {
    const q = "應無所住而生其心";
    const { container } = render(tree(q, { sources: [SOURCE], checkedQuotes: checked(q), streaming: false }));
    const line = await screen.findByText("行首 T08n0235_p0752b28");
    expect(line).toHaveClass("chat-inline-line");
    expect(line).toHaveAttribute("title", "《金剛般若波羅蜜經》卷1");
    expect(verifyQuote).toHaveBeenCalledWith(q, { cite: "fojin:cbeta/T0235.1", juan: 1 });
    expect(screen.getByRole("button", { name: MARK })).toBeInTheDocument();
    // 行首在按钮外，紧跟其后
    expect(container.querySelector(".chat-inline-cite + .chat-inline-line")).toBe(line);
  });

  it("未核验的引文：不查询、不显示", async () => {
    const { container } = render(
      tree("凡所有相皆是虛妄", { sources: [SOURCE], checkedQuotes: checked("別的句子"), streaming: false }),
    );
    await tick();
    expect(verifyQuote).not.toHaveBeenCalled();
    expect(container.querySelector(".chat-inline-line")).toBeNull();
  });

  it("生成中：即使在 checked_quotes 里也不查询；流结束后才查并显示", async () => {
    const q = "一切有為法如夢幻泡影";
    const { rerender } = render(tree(q, { sources: [SOURCE], checkedQuotes: checked(q), streaming: true }));
    await tick();
    expect(verifyQuote).not.toHaveBeenCalled();
    expect(screen.queryByText(/行首/)).toBeNull();

    rerender(tree(q, { sources: [SOURCE], checkedQuotes: checked(q), streaming: false }));
    expect(await screen.findByText("行首 T08n0235_p0752b28")).toBeInTheDocument();
    expect(verifyQuote).toHaveBeenCalledTimes(1);
  });
});
