import { describe, expect, it } from "vitest";
import type { ChatSource } from "../api/client";
import type { TextId } from "../types/branded";
import labels from "../data/sameTitleLabels.json";
import { injectCitationLinks } from "./citationLinks";
import { versionLabel, versionSuffix } from "./versionLabel";

const src = (text_id: number, cbeta: string, title_zh: string, juan_num = 1, chunk_text = "", score = 0.5): ChatSource => ({
  text_id: text_id as TextId, juan_num, chunk_index: 0, chunk_text, score, title_zh, urn: `fojin:cbeta/${cbeta}.${juan_num}`,
});
const NORTH = src(15, "T0374", "大般涅槃經", 12, "一切眾生悉有佛性，如來常住無有變易。", 0.6);
const SOUTH = src(16, "T0375", "大般涅槃經", 11, "爾時佛告諸比丘，汝等當知是事如是。", 0.9);
const labelsOf = (md: string) => [...md.matchAll(/\[(【[^\]]*】)\]/g)].map((m) => m[1]);

describe("versionLabel", () => {
  it("names the translator in the reader's script", () => {
    expect(versionLabel("fojin:cbeta/T0235.1", "zh")).toBe("鸠摩罗什译");
    expect(versionLabel("fojin:cbeta/T0235.1", "zh-Hant")).toBe("鳩摩羅什譯");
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
  it("labels the first citation of a version, not every repeat", () => {
    const md = injectCitationLinks("甲【《大般涅槃经》第12卷】乙【《大般涅槃经》第12卷】", [NORTH], "zh");
    expect(labelsOf(md)).toEqual(["【《大般涅槃经》第12卷 · 昙无谶译】", "【《大般涅槃经》第12卷】"]);
  });

  it("labels again when the answer switches version, by the quoted sentence", () => {
    const md = injectCitationLinks(
      "「一切众生悉有佛性，如来常住无有变易。」【《大般涅槃经》第12卷】又「尔时佛告诸比丘，汝等当知是事如是。」【《大般涅槃经》第11卷】",
      [NORTH, SOUTH], "zh",
    );
    expect(labelsOf(md)).toEqual(["【《大般涅槃经》第12卷 · 昙无谶译】", "【《大般涅槃经》第11卷 · 慧严等改治】"]);
  });

  it("does not guess when two versions were retrieved and no quote settles it", () => {
    const md = injectCitationLinks("如来常住【《大般涅槃经》第12卷】", [NORTH, SOUTH], "zh");
    expect(labelsOf(md)).toEqual(["【《大般涅槃经》第12卷】"]);
  });

  it("leaves ordinary titles exactly as before", () => {
    const md = injectCitationLinks("【《妙法莲华经》第2卷】", [src(1, "T0262", "妙法蓮華經", 2)], "zh");
    expect(labelsOf(md)).toEqual(["【《妙法莲华经》第2卷】"]);
  });
});
