import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import SentenceLines from "./SentenceLines";
import { splitSentences } from "../utils/sentences";

describe("splitSentences", () => {
  it("中文在句号后切开，句尾的引号留在本句", () => {
    expect(splitSentences("按月公开：引文有多少逐字一致。只有汇总数字，不含用户信息。")).toEqual([
      "按月公开：引文有多少逐字一致。",
      "只有汇总数字，不含用户信息。",
    ]);
    expect(splitSentences("他说：「如是我闻。」然后离开。")).toEqual(["他说：「如是我闻。」", "然后离开。"]);
  });

  it("西文在句点加空格后切开，后面不跟空格的点（小数点）不算", () => {
    expect(splitSentences("Published monthly: 92.5% matched, e.g.quotes. Aggregate numbers only.")).toEqual([
      "Published monthly: 92.5% matched, e.g.quotes.",
      "Aggregate numbers only.",
    ]);
  });

  it("只有一句、没有句末标点都原样返回", () => {
    expect(splitSentences("全球佛教古籍数字资源")).toEqual(["全球佛教古籍数字资源"]);
    expect(splitSentences("")).toEqual([]);
  });
});

describe("SentenceLines", () => {
  it("每句一个 inline-block；整段文字不变，西文句间留一个空格", () => {
    const zh = render(<p><SentenceLines text="第一句。第二句。" /></p>);
    expect([...zh.container.querySelectorAll(".fj-sentence")].map((e) => e.textContent)).toEqual(["第一句。", "第二句。"]);
    expect(zh.container.textContent).toBe("第一句。第二句。");
    const en = render(<p><SentenceLines text="One. Two." /></p>);
    expect(en.container.textContent).toBe("One. Two.");
  });
});
