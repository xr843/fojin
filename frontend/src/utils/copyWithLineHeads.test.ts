/** 复制回答时，把已逐字核验引文的 CBETA 行首接在出处后面；查不到的保持原样，绝不编行号。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSource } from "../api/client";
import type { TextId } from "../types/branded";

vi.mock("../api/client", () => ({ verifyQuote: vi.fn() }));

import { verifyQuote } from "../api/client";
import { resetLineHeadLookupsForTests } from "../components/citationLineHeadLookup";
import { findCopyCitations, textWithLineHeads } from "./copyWithLineHeads";

const SRC: ChatSource = {
  text_id: 235 as TextId, juan_num: 1, chunk_index: 3, chunk_text: "應無所住而生其心", score: 0.9,
  title_zh: "金剛般若波羅蜜經", urn: "fojin:cbeta/T0235.1",
};
const A = "應無所住而生其心";
const B = "一切有為法如夢幻泡影";
const MARK = "【《金剛般若波羅蜜經》第1卷】";
const checked = (...qs: string[]) => qs.map((quote) => ({ title: "金剛般若波羅蜜經", juan: 1, quote }));
const hit = (head: string | null) => ({
  quote: "", verbatim: true, matches_capped: false,
  matches: [{ text_id: 235, juan_num: 1, cbeta_id: "T0235", title_zh: "金剛般若波羅蜜經", reader_url: null, canon_class: null, cbeta_line_head: head, citation: null }],
});
const copy = (content: string, quotes: string[], ms = 1000) =>
  textWithLineHeads(content, findCopyCitations(content, [SRC], checked(...quotes)), ms);

beforeEach(() => {
  resetLineHeadLookupsForTests();
  vi.mocked(verifyQuote).mockReset();
});

describe("复制文字带 CBETA 行首", () => {
  it("每条已核验引文各接自己的行首，其余文字一字不变", async () => {
    vi.mocked(verifyQuote).mockImplementation(async (q) => hit(q === A ? "T08n0235_p0749c22" : "T08n0235_p0752b28") as never);
    const out = await copy(`经云「${A}」${MARK}。\n\n又云「${B}」${MARK}。完`, [A, B]);
    expect(out).toBe(`经云「${A}」${MARK}(CBETA T08n0235_p0749c22)。\n\n又云「${B}」${MARK}(CBETA T08n0235_p0752b28)。完`);
  });

  it("没有核验过的引文不查、不加", async () => {
    const text = `经云「${A}」${MARK}。`;
    expect(await copy(text, [B])).toBe(text);
    expect(verifyQuote).not.toHaveBeenCalled();
  });

  it("没有行号、查询失败：保持原文", async () => {
    const text = `「${A}」${MARK}；「${B}」${MARK}`;
    vi.mocked(verifyQuote).mockImplementation(async (q) => {
      if (q === A) return hit(null) as never;
      throw new Error("429");
    });
    expect(await copy(text, [A, B])).toBe(text);
  });

  it("有一条迟迟查不到：到时间就复制，已查到的照样带上", async () => {
    vi.mocked(verifyQuote).mockImplementation((q) =>
      (q === A ? Promise.resolve(hit("T08n0235_p0749c22")) : new Promise(() => {})) as never);
    const out = await copy(`「${A}」${MARK}；「${B}」${MARK}`, [A, B], 30);
    expect(out).toBe(`「${A}」${MARK}(CBETA T08n0235_p0749c22)；「${B}」${MARK}`);
  });
});
