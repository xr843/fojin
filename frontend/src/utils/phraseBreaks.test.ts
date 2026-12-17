import { afterEach, describe, expect, it } from "vitest";
import { phraseChunks } from "./phraseBreaks";

const SAMPLES = [
  "「明心见性」到底明什么见什么？",
  "《起信论》一心二门怎么理解？",
  "从东汉到民国，三百位高僧一轴看尽",
  "667 个来源 · 巴利专名辞典",
  "菩提 — Bodhi，旧译为道，新译为觉",
  "300 masters, Eastern Han to the Republic",
];

describe("phraseChunks：说明只在词与词之间换行", () => {
  it.each(SAMPLES)("拼回去一字不差：%s", (s) => {
    expect(phraseChunks(s).join("")).toBe(s);
  });

  it.each(SAMPLES)("没有一段以收尾标点开头，也没有一段以起始括号结尾：%s", (s) => {
    for (const c of phraseChunks(s)) {
      expect(c).not.toMatch(/^[，。？！、；：」』》）…·\s]/);
      expect(c).not.toMatch(/[「『《（]$/);
    }
  });

  it.each([
    ["心经 · 金刚经 · 法华经 · 华严经", ["心经 · ", "金刚经 · ", "法华经 · ", "华严经"]],
    ["667 个来源 · 巴利专名辞典", ["667 个来源 · ", "巴利专名辞典"]],
    ["菩提 — Bodhi，旧译为道，新译为觉", ["菩提 — ", "Bodhi，", "旧译为道，", "新译为觉"]],
    ["从东汉到民国，三百位高僧一轴看尽", ["从东汉到民国，", "三百位高僧一轴看尽"]],
  ])("标点之间 9 字以内整段不拆——系统词典不认识「法华经」「巴利」，会把它们切开：%s", (s, chunks) => {
    expect(phraseChunks(s)).toEqual(chunks);
  });

  it("更长的一段才按词拆，仍不从词中间断开", () => {
    const chunks = phraseChunks("「明心见性」到底明什么见什么又为什么要见？");
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.some((c) => c.includes("到底"))).toBe(true);
    expect(chunks.some((c) => c.includes("为什么"))).toBe(true);
  });

  it("书名号、引号里的内容当一个整体", () => {
    expect(phraseChunks("《起信论》一心二门怎么理解？")[0]).toBe("《起信论》");
    expect(phraseChunks("如何理解《大智度论》里的「空」？")).toEqual(expect.arrayContaining(["《大智度论》"]));
  });

  it("没有汉字的句子整句返回：英文按空格换行就够了", () => {
    expect(phraseChunks("CBETA, SuttaCentral, 84000 and more")).toEqual(["CBETA, SuttaCentral, 84000 and more"]);
  });

  it("空串返回空数组", () => {
    expect(phraseChunks("")).toEqual([]);
  });

  describe("浏览器没有 Intl.Segmenter 时", () => {
    const intl = Intl as unknown as { Segmenter?: unknown };
    const original = intl.Segmenter;
    afterEach(() => {
      intl.Segmenter = original;
    });
    it("长句退回逐字可断（和浏览器默认一样），标点仍不落到行首；外文词不拆", () => {
      intl.Segmenter = undefined;
      const s = "阿罗汉与菩萨的终极目标Nirvana有何不同？";
      const chunks = phraseChunks(s);
      expect(chunks.join("")).toBe(s);
      expect(chunks.slice(0, 3)).toEqual(["阿", "罗", "汉"]);
      expect(chunks).toContain("Nirvana");
      expect(chunks[chunks.length - 1]).toBe("同？");
    });
    it("9 字以内的一段照样整段不拆", () => {
      intl.Segmenter = undefined;
      expect(phraseChunks("从东汉到民国")).toEqual(["从东汉到民国"]);
    });
  });
});
