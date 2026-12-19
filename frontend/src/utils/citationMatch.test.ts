import { describe, it, expect } from "vitest";
import {
  normalizeForMatch,
  extractPrecedingQuote,
  pickSourceForQuote,
  findQuoteSpan,
  findQuoteSpans,
  extendToSentenceEnd,
} from "./citationMatch";
import type { ChatSource } from "../api/client";

function src(partial: Partial<ChatSource>): ChatSource {
  return {
    text_id: 1 as ChatSource["text_id"],
    juan_num: 1,
    chunk_index: 0,
    chunk_text: "",
    score: 0,
    title_zh: "测试",
    ...partial,
  } as ChatSource;
}

describe("normalizeForMatch", () => {
  it("folds 繁→简 and strips punctuation", () => {
    // 繁: 以五事交擾，渾濁真性  简(input): 以五事交扰，浑浊真性
    expect(normalizeForMatch("以五事交擾，渾濁真性")).toBe(
      normalizeForMatch("以五事交扰，浑浊真性"),
    );
  });
});

describe("extractPrecedingQuote", () => {
  it("pulls a 「」 quote sitting before a marker", () => {
    const before = "蓮池大師說「以五事交扰，浑浊真性，故名恶世」";
    expect(extractPrecedingQuote(before)).toBe("以五事交扰，浑浊真性，故名恶世");
  });
  // 引用块（> …）里的引文：后端 quote_verifier.preceding_quote 认，前端曾不认，于是这类
  // 引文没有行首、点开也不高亮（2026-12-19 实测：占出处的 8%，涉及 11% 的回答）。
  it("引用块：出处写在块内最后一行", () => {
    expect(extractPrecedingQuote("六祖说：\n\n> 善知識！我此法門，以定慧為本。")).toBe("善知識！我此法門，以定慧為本。");
  });
  it("引用块：多行合成一句，出处写在块后", () => {
    expect(extractPrecedingQuote("經云：\n\n> 應無所住，\n> 而生其心。\n\n——")).toBe("應無所住，\n而生其心。");
  });
  it("多个引用块、同一块里有多条出处：都取紧挨着这条出处的那一句", () => {
    expect(extractPrecedingQuote("> 應無所住而生其心。【《金剛經》第1卷】\n\n又说：\n\n> 凡所有相皆是虛妄。")).toBe("凡所有相皆是虛妄。");
    expect(extractPrecedingQuote("> 應無所住而生其心。【《金剛經》第1卷】\n> 凡所有相皆是虛妄。")).toBe("凡所有相皆是虛妄。");
  });
  it("引用块和出处之间隔了一大段正文：不算这条出处的引文", () => {
    expect(extractPrecedingQuote(`> 應無所住而生其心。\n\n${"这是另外一段解说文字".repeat(12)}`)).toBeNull();
    expect(extractPrecedingQuote("> 應無所住而生其心。\n\n甲\n\n乙\n\n丙")).toBeNull();
  });
  it("出处前既有引号又有更早的引用块：取紧挨着的引号", () => {
    expect(extractPrecedingQuote("> 應無所住而生其心。\n\n又云「凡所有相皆是虛妄」")).toBe("凡所有相皆是虛妄");
  });
  it("pulls a curly-quote passage with a short gap before the marker", () => {
    const before = '答案中提到“以五事交扰，浑浊真性”，可见';
    expect(extractPrecedingQuote(before)).toBe("以五事交扰，浑浊真性");
  });
  it("returns null when there is no nearby quote", () => {
    expect(extractPrecedingQuote("这一段没有任何引号内容")).toBeNull();
  });
});

describe("pickSourceForQuote", () => {
  const candidates = [
    src({ chunk_index: 12, score: 0.9, chunk_text: "前略……不相干的高分内容……" }),
    src({ chunk_index: 50, score: 0.4, chunk_text: "……以五事交擾，渾濁真性，故名惡世……" }),
  ];

  it("picks the chunk containing the quote, not the top-scored one", () => {
    const picked = pickSourceForQuote(candidates, "以五事交扰，浑浊真性，故名恶世");
    expect(picked?.chunk_index).toBe(50);
  });

  it("returns null when no chunk contains the quote", () => {
    expect(pickSourceForQuote(candidates, "完全不存在的另一句话内容")).toBeNull();
  });

  it("returns null for an empty quote", () => {
    expect(pickSourceForQuote(candidates, null)).toBeNull();
  });
});

describe("findQuoteSpan", () => {
  it("locates a simplified quote inside traditional source text", () => {
    const hay = "如經所言，以五事交擾，渾濁真性，故名惡世，眾生難度。";
    const span = findQuoteSpan(hay, "以五事交扰，浑浊真性，故名恶世");
    expect(span).not.toBeNull();
    expect(hay.slice(span![0], span![1])).toBe("以五事交擾，渾濁真性，故名惡世");
  });

  it("tolerates punctuation differences between quote and source", () => {
    const hay = "以五事交擾渾濁真性故名惡世"; // source has no commas
    const span = findQuoteSpan(hay, "以五事交扰，浑浊真性，故名恶世");
    expect(span).not.toBeNull();
    expect(hay.slice(span![0], span![1])).toBe("以五事交擾渾濁真性故名惡世");
  });

  it("returns null when the quote is absent", () => {
    expect(findQuoteSpan("一段无关的原文", "以五事交扰，浑浊真性")).toBeNull();
  });
});


describe("findQuoteSpans — characters whose 繁→简 fold changes UTF-16 length", () => {
  // 生产实例（《楞伽經宗通》第7卷）：引句前出现 3 个兼容区「灰」U+2F835（2 个 UTF-16 单位），
  // OpenCC 把它折成 U+7070（1 个单位），高亮整体前移 3 格——标成「夫人。勝鬘經……不思」。
  const COMPAT_HUI = String.fromCodePoint(0x2f835);
  const QUOTE = "勝鬘經中說二種如來藏：一空如來藏，脫離一切煩惱；二不空如來藏，具過恒沙不思議佛法。";
  const HAY =
    `不如還我死${COMPAT_HUI}來。淋過死${COMPAT_HUI}無力，未淋過死\n${COMPAT_HUI}有力。為踰闍王夫人。勝鬘經中說二種\n` +
    "如來藏：一空如來藏，脫離一切煩惱；二不空如來\n\n藏，具過恒沙不思議佛法。佛為勝鬘夫人說此二";

  it("maps the hit back onto the raw string exactly (hard-wrapped quote)", () => {
    const [[s, e]] = findQuoteSpans(HAY, QUOTE);
    expect(HAY.slice(s, e).replace(/\n/g, "")).toBe(QUOTE);
  });

  it("maps a direct (unwrapped) hit exactly too", () => {
    const hay = `死${COMPAT_HUI}無力。${QUOTE}佛為`;
    const [[s, e]] = findQuoteSpans(hay, QUOTE);
    expect(hay.slice(s, e)).toBe(QUOTE);
  });

  it("matches a quote that itself contains such a character", () => {
    const hay = `前文。淋過死${COMPAT_HUI}無力，喻聲聞妄修。後文`;
    const [[s, e]] = findQuoteSpans(hay, "淋過死灰無力，喻聲聞妄修");
    expect(hay.slice(s, e)).toBe(`淋過死${COMPAT_HUI}無力，喻聲聞妄修`);
  });
});

// 2026-11-22 用户截图：问答页原文面板高亮停在「法門」，句号露在外面——引文取自回答里的
// 「……」，本身不带句号。所查内容恰好到原文一句话的末尾时，把句末标点一并亮上。
describe("extendToSentenceEnd", () => {
  const text = "如是我聞：一時，婆伽婆一切智人，演說甚深根聚法門。爾時，會中";

  it("所查内容止于句末时，带上原文的句号", () => {
    const span = findQuoteSpan(text, "一時，婆伽婆一切智人，演說甚深根聚法門")!;
    const [lo, hi] = extendToSentenceEnd(text, span);
    expect(text.slice(lo, hi)).toBe("一時，婆伽婆一切智人，演說甚深根聚法門。");
  });

  it("后面是逗号（句子没完）时不扩展", () => {
    const span = findQuoteSpan(text, "一時，婆伽婆一切智人")!;
    const [lo, hi] = extendToSentenceEnd(text, span);
    expect(text.slice(lo, hi)).toBe("一時，婆伽婆一切智人");
  });

  it("前面有开引号时，句号后的闭引号与开引号一起亮", () => {
    const t = "佛言：「善男子！隨汝所問，便可說之。」堅淨信";
    const span = findQuoteSpan(t, "善男子！隨汝所問，便可說之")!;
    const [lo, hi] = extendToSentenceEnd(t, span);
    expect(t.slice(lo, hi)).toBe("「善男子！隨汝所問，便可說之。」");
  });

  it("前面没有开引号时，不单独亮闭引号", () => {
    const t = "佛言：「善男子！隨汝所問，便可說之。」堅淨信";
    const span = findQuoteSpan(t, "隨汝所問，便可說之")!;
    const [lo, hi] = extendToSentenceEnd(t, span);
    expect(t.slice(lo, hi)).toBe("隨汝所問，便可說之。");
  });

  it("已经带着句号的不重复扩展", () => {
    const span = findQuoteSpan(text, "演說甚深根聚法門。")!;
    const [lo, hi] = extendToSentenceEnd(text, span);
    expect(text.slice(lo, hi)).toBe("演說甚深根聚法門。");
  });
});
