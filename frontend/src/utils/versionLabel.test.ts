import { describe, expect, it } from "vitest";
import type { ChatCheckedQuote, ChatSource } from "../api/client";
import type { TextId } from "../types/branded";
import labels from "../data/sameTitleLabels.json";
import { extractAnswerCitations } from "./answerCitations";
import { injectCitationLinks } from "./citationLinks";
import { versionSuffix } from "./versionLabel";

const src = (text_id: number, cbeta: string, title_zh: string, juan_num = 1, chunk_text = "", score = 0.5): ChatSource => ({
  text_id: text_id as TextId, juan_num, chunk_index: 0, chunk_text, score, title_zh, urn: `fojin:cbeta/${cbeta}.${juan_num}`,
});
const NORTH = src(15, "T0374", "大般涅槃經", 12, "一切眾生悉有佛性，如來常住無有變易。", 0.6);
const SOUTH = src(16, "T0375", "大般涅槃經", 11, "爾時佛告諸比丘，汝等當知是事如是。", 0.9);
const labelsOf = (md: string) => [...md.matchAll(/\[(【[^\]]*】)\]/g)].map((m) => m[1]);

describe("versionLabel", () => {
  it("names the translator in the reader's script", () => {
    expect(versionSuffix("fojin:cbeta/T0235.1", "zh")).toBe(" · 鸠摩罗什译");
    expect(versionSuffix("fojin:cbeta/T0235.1", "zh-Hant")).toBe(" · 鳩摩羅什譯");
    expect(versionSuffix("fojin:cbeta/X1505.1", "zh-Hant")).toBe(" · 仁岳述"); // 不改成「仁嶽」
    expect(versionSuffix("fojin:cbeta/T1598.3", "zh")).toBe(" · 无性造·玄奘译");
  });

  it("stays silent for a title no other work shares, a letter variant it does not know, or no urn", () => {
    expect(versionSuffix("fojin:cbeta/T0262.1", "zh")).toBe(""); // 妙法蓮華經
    expect(versionSuffix("fojin:cbeta/T0374z.1", "zh")).toBe("");
    expect(versionSuffix(null, "zh")).toBe("");
    expect(versionSuffix("fojin:sc/mn1", "zh")).toBe("");
  });

  it("never credits a Chinese or Japanese author as a translator", () => {
    // 庫裡只有人名的記錄，T1693 以後（疏鈔、語錄、日本撰述）與卍續藏是著作。
    const wrong = Object.entries(labels as Record<string, string>).filter(([id, label]) => {
      const m = id.match(/^([A-Z]+)(\d+)/)!;
      return label.endsWith("譯") && (m[1] === "X" || (m[1] === "T" && Number(m[2]) > 1692));
    });
    expect(wrong).toEqual([]);
  });

  it("has no unfinished entries", () => {
    for (const label of Object.values(labels as Record<string, string>)) {
      expect(label).toMatch(/^[^\s\d]{2,}$/);
      expect(label).not.toMatch(/失|闕|某/);
    }
  });
});

describe("inline citations of same-title works", () => {
  const quoteN = "「一切众生悉有佛性，如来常住无有变易。」";

  it("names the version whose text holds the quoted sentence", () => {
    const md = injectCitationLinks(
      `${quoteN}【《大般涅槃经》第12卷】又「尔时佛告诸比丘，汝等当知是事如是。」【《大般涅槃经》第11卷】`,
      [NORTH, SOUTH], "zh",
    );
    expect(labelsOf(md)).toEqual(["【《大般涅槃经》第12卷 · 昙无谶译】", "【《大般涅槃经》第11卷 · 慧严等改治】"]);
  });

  // 南本多承北本，同一句兩本都有：以回答所標的卷為準，不能按檢索分擇一。
  const SHARED = "一切眾生悉有佛性，如來常住無有變易。";
  const SOUTH_SAME = src(16, "T0375", "大般涅槃經", 25, SHARED, 0.95);

  it("follows the cited fascicle when both versions hold the sentence", () => {
    const md = injectCitationLinks(`${quoteN}【《大般涅槃经》第12卷】`, [NORTH, SOUTH_SAME], "zh");
    expect(labelsOf(md)).toEqual(["【《大般涅槃经》第12卷 · 昙无谶译】"]);
    expect(md).toContain("://15/12/");
  });

  it("does not guess when both hold it and the cited fascicle fits neither", () => {
    const md = injectCitationLinks(`${quoteN}【《大般涅槃经》第30卷】`, [NORTH, SOUTH_SAME], "zh");
    expect(labelsOf(md)[0]).not.toContain("·");
  });

  // 只檢索到南本第 25 卷、回答標的卻是第 27 卷：很可能引的是沒檢索到的北本。
  it("does not vouch when the sentence sits in another fascicle than the cited one", () => {
    const md = injectCitationLinks(`${quoteN}【《大般涅槃经》第27卷】`, [SOUTH_SAME], "zh");
    expect(labelsOf(md)[0]).not.toContain("·");
  });

  it("does not pass one quote's version on to another quote in the list", () => {
    const other = "尔时佛告诸比丘，汝等当知是事如是。";
    const checked = [{ title: "大般涅槃经", juan: 12, quote: other }] as ChatCheckedQuote[];
    const rows = extractAnswerCitations(`「${other}」又${quoteN}【《大般涅槃经》第12卷】`, [NORTH, SOUTH], "zh", checked);
    expect(rows.map((r) => [r.target.quote, r.target.versionSure])).toEqual([
      ["一切众生悉有佛性，如来常住无有变易。", true],
      [other, undefined],
    ]);
  });

  it("keeps the surer of two mentions of the same passage", () => {
    const rows = extractAnswerCitations(
      `${quoteN}【《大般涅槃经》】\n\n${quoteN}【《大般涅槃经》第12卷】`, [{ ...NORTH, score: 0.99 }, SOUTH_SAME], "zh",
    );
    expect(rows.map((r) => [r.target.textId, r.target.versionSure])).toEqual([[15, true]]);
  });

  it("does not guess when two versions were retrieved and there is no quote", () => {
    const md = injectCitationLinks("如来常住【《大般涅槃经》第12卷】", [NORTH, SOUTH], "zh");
    expect(labelsOf(md)).toEqual(["【《大般涅槃经》第12卷】"]);
  });

  it("does not vouch for a fascicle or a sentence the retrieved text does not have", () => {
    const only = [SOUTH];
    expect(labelsOf(injectCitationLinks("如来常住【《大般涅槃经》第39卷】", only, "zh"))).toEqual(["【《大般涅槃经》第39卷】"]);
    expect(labelsOf(injectCitationLinks(`${quoteN}【《大般涅槃经》第11卷】`, only, "zh"))).toEqual(["【《大般涅槃经》第11卷】"]);
  });

  it("tells the side panel which rows are sure, without disturbing the quote", () => {
    const rows = extractAnswerCitations(`${quoteN}【《大般涅槃经》第12卷】`, [NORTH, SOUTH], "zh");
    expect(rows[0].target).toMatchObject({ textId: 15, juanNum: 12, versionSure: true, quote: "一切众生悉有佛性，如来常住无有变易。" });
    const unsure = extractAnswerCitations("如来常住【《大般涅槃经》第12卷】", [NORTH, SOUTH], "zh");
    expect(unsure[0].target.versionSure).toBeUndefined();
  });

  it("leaves ordinary titles exactly as before", () => {
    const md = injectCitationLinks("【《妙法莲华经》第2卷】", [src(1, "T0262", "妙法蓮華經", 2)], "zh");
    expect(labelsOf(md)).toEqual(["【《妙法莲华经》第2卷】"]);
  });
});
