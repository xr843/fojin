import { describe, expect, it } from "vitest";
import { chunkRequests, PARAGRAPH_CHUNK_MAX, splitParagraph } from "./paragraphChunks";

const S = (n: number, end = "。") => "字".repeat(n - 1) + end;

describe("splitParagraph", () => {
  it("短段整段一块（去首尾空白）", () => {
    expect(splitParagraph("  如是我聞。一時佛在舍衛國。 ")).toEqual(["如是我聞。一時佛在舍衛國。"]);
    expect(splitParagraph("   ")).toEqual([]);
  });

  it("长段按句末标点切块：每块 ≤200、拼回与原文相同、切点都在句末", () => {
    const para = [S(60), S(70, "？"), S(50, "！"), S(80), S(40, "；"), S(90), S(30)].join("");
    expect(para.length).toBeGreaterThan(PARAGRAPH_CHUNK_MAX);
    const chunks = splitParagraph(para);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(para);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(200);
      expect(c).toMatch(/[。？！；]$/);
    }
    // 贪心拼：60+70+50 = 180 一块，下一句 80 放不下
    expect(chunks[0].length).toBe(180);
  });

  it("收引号跟着句末标点走，不被切到下一块开头", () => {
    const para = "字".repeat(150) + "。」" + "字".repeat(100) + "。";
    const chunks = splitParagraph(para);
    expect(chunks[0].endsWith("。」")).toBe(true);
    expect(chunks[1].startsWith("」")).toBe(false);
  });

  it("单句超长：按逗号切；连逗号都没有就硬切，块仍 ≤200", () => {
    const longSentence = Array.from({ length: 8 }, () => "字".repeat(39) + "，").join("") + "字。";
    const chunks = splitParagraph(longSentence);
    expect(chunks.join("")).toBe(longSentence);
    expect(chunks.every((c) => c.length <= 200)).toBe(true);
    expect(chunks[0]).toMatch(/，$/);

    const noPunct = "字".repeat(450);
    const hard = splitParagraph(noPunct);
    expect(hard.map((c) => c.length)).toEqual([200, 200, 50]);
  });
});

describe("chunkRequests", () => {
  it("前文=段前+本段已出现块，后文=本段其后块+段后，各截 150 字", () => {
    const reqs = chunkRequests(["甲。", "乙。", "丙。"], "前".repeat(200), "後".repeat(200));
    expect(reqs[0].before).toBe("前".repeat(150));
    expect(reqs[0].after).toBe("乙。丙。" + "後".repeat(146));
    expect(reqs[1].before).toBe("前".repeat(148) + "甲。");
    expect(reqs[2].after).toBe("後".repeat(150));
    expect(reqs.map((r) => r.sentence)).toEqual(["甲。", "乙。", "丙。"]);
  });

  it("没有段前段后时语境为空串", () => {
    expect(chunkRequests(["甲。"])).toEqual([{ sentence: "甲。", before: "", after: "" }]);
  });
});
