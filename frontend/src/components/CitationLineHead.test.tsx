/** 已逐字核验引文显示 CBETA 行首：只取所引那部经那一卷的命中；查不到行不显示。 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("../api/client", () => ({
  verifyQuote: vi.fn(async () => ({
    quote: "色不異空",
    verbatim: true,
    matches_capped: false,
    matches: [
      { text_id: 10008, juan_num: 403, cbeta_id: "T0220c", title_zh: "大般若", reader_url: null, canon_class: null, cbeta_line_head: "T07n0220c_p0014a11" },
      { text_id: 9, juan_num: 1, cbeta_id: "T0251", title_zh: "心經", reader_url: null, canon_class: null, cbeta_line_head: "T08n0251_p0848c09", citation: "《般若波羅蜜多心經》卷1" },
    ],
  })),
}));

import CitationLineHead from "./CitationLineHead";
import { verifyQuote } from "../api/client";

describe("CitationLineHead", () => {
  it("显示所引那部经那一卷的行首（不是藏经里更早的另一处），带出处提示调用核验接口", async () => {
    render(<CitationLineHead quote="色不異空" textId={9} juanNum={1} urn="fojin:cbeta/T0251.1" />);
    expect(await screen.findByText("行首 T08n0251_p0848c09")).toHaveAttribute("title", "《般若波羅蜜多心經》卷1");
    expect(verifyQuote).toHaveBeenCalledWith("色不異空", { cite: "fojin:cbeta/T0251.1", juan: 1 });
  });

  it("所引经卷不在命中里：什么也不显示", async () => {
    const { container } = render(<CitationLineHead quote="色不異空" textId={777} juanNum={3} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
  });
});
