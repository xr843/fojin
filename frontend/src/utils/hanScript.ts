/**
 * Render Han text in the script the UI language asks for.
 *
 * Backend text titles (`title_zh`) are passed through from CBETA, which stores
 * traditional Chinese, while the hand-curated page copy is written per locale.
 * Rendering the upstream string verbatim put 大方廣佛華嚴經 directly under
 * 华严经系列 for 中文简体 readers — the corpus's script leaking into the UI.
 * The script a title renders in should follow the reader's language.
 *
 * Conversion is OpenCC's 1 char → 1 char mapping (same lib the citation matcher
 * already folds with), so offsets are preserved and non-Han text is untouched.
 * Text already in the target script comes back as is (see toHant).
 */
import * as OpenCC from "opencc-js";
import { scriptForLanguage, type HanScript } from "./hanLocale";

/**
 * 第一次用到才建表。简→繁的词典建表约 100 毫秒（手机上几倍），原先在加载时就建，
 * 简体、英文读者用不到它，却每次打开佛教史、问答、阅读页都要卡这一下（2026-12-18 实测）。
 */
export function lazyConverter(options: Parameters<typeof OpenCC.Converter>[0]): (text: string) => string {
  let convert: ((text: string) => string) | undefined;
  return (text) => (convert ??= OpenCC.Converter(options))(text);
}

const toSimplified = lazyConverter({ from: "tw", to: "cn" });
const toTraditional = lazyConverter({ from: "cn", to: "tw" });

export { scriptForLanguage };
export type { HanScript };

/** 转换前后有几个字不同 */
function changed(text: string, convert: (s: string) => string): number {
  const out = Array.from(convert(text));
  return Array.from(text).reduce((n, ch, i) => n + (ch === out[i] ? 0 : 1), 0);
}

/** 繁简同形、OpenCC 按现代用法转错的佛教用词 */
const HANT_FIXES: Array<[string, string]> = [["佈施", "布施"], ["佔察", "占察"], ["唸", "念"]]; // i18n-exempt — 文字校正规则

/**
 * 给繁体界面用。CBETA 的经名、经文本来就是繁体，再按「简→繁」转一遍会改错一字两用的字：
 * 「若人欲了知」→「若人慾了知」、「毘婆尸佛經」→「毘婆屍佛經」、「占察」→「佔察」（2026-12-17 线上实测，
 * 11,648 部经名里有 181 部变样）。所以先数两边的证据：繁体字不比简体字少，就是繁体，原样返回。
 * 「著」简体也用（著作、无著），不算繁体的证据。
 */
function toHant(text: string): string {
  const traditional = changed(text.replace(/著/g, ""), toSimplified); // i18n-exempt — 文字校正规则
  if (traditional > 0 && traditional >= changed(text, toTraditional)) return text;
  return HANT_FIXES.reduce((s, [wrong, right]) => s.split(wrong).join(right), toTraditional(text));
}

/** Convert `text` into the Han script matching `language`. */
export function localizeHan(text: string, language: string): string {
  if (!text) return text;
  try {
    return scriptForLanguage(language) === "traditional" ? toHant(text) : toSimplified(text);
  } catch {
    // Never let a converter hiccup blank out a title.
    return text;
  }
}

/*
 * 繁转简后「著」的校正。OpenCC tw→cn 把「著」按「着」处理（「執著」→「执着」对），但「著」作「撰著」讲时
 * 也一律转成「着」：作者栏「智旭著」→「智旭着」、经名「楊仁山居士遺著」→「遗着」、辞典「著有《…》」→「着有」。
 * 2026-11-27 生产实测：作者栏 159 条、经名 4 条、辞典摘录约千条中招。
 * 只用在经名 / 作者栏 / 辞典释义这类现代说明文字上——经文原文里「無所著」「著衣」的「着」本来就对，不能套。
 */
const ZHU_AUTHOR_BEFORE = "(杂|遗|新|编|辑|撰|论|名|合|原|另)着"; // i18n-exempt — 文字校正规则
const ZHU_RULES_COMMON: Array<[RegExp, string]> = [
  [/着(?=[《〈])/g, "著"], // i18n-exempt — 文字校正规则； 着《宗镜录》
  [/着(语|述|作)/g, "著$1"], // i18n-exempt — 文字校正规则； 着语（禅宗著语）、着述
  [new RegExp(ZHU_AUTHOR_BEFORE, "g"), "$1著"], // i18n-exempt — 文字校正规则； 杂着、遗着、编着、辑着、论着
  [/无着(?=菩萨|论师|造|所造|、世亲|与世亲)/g, "无著"], // i18n-exempt — 文字校正规则； 无著菩萨（Asaṅga）
];

function applyZhu(s: string, rules: Array<[RegExp, string]>): string {
  return rules.reduce((acc, [re, to]) => acc.replace(re, to), s);
}

/** 经名、作者 / 译者栏（「智旭著」「圓悟著（全角空格）真啟編」「宗杲集並著語」）：转换后校正「著」。 */
export function localizeTitle(text: string, language: string): string {
  const out = localizeHan(text, language);
  if (!out || scriptForLanguage(language) === "traditional" || !out.includes("着")) return out; // i18n-exempt — 文字校正规则
  return applyZhu(out, [
    ...ZHU_RULES_COMMON,
    // 「某某着」在末尾或分隔符前＝撰著；执着 / 染着 / 贪着这类除外
    [/(?<![执染贪爱取味耽])着(?=$|[\s\u3000，,、；;并（(])/g, "著"], // i18n-exempt — 文字校正规则
    [/无着/g, "无著"], // i18n-exempt — 文字校正规则；作者栏 / 经名里的「無著」是人名（无著菩萨、无著道忠、无著妙总）
  ]);
}

/** 辞典释义这类现代白话（里面常夹经文引语）：只改有把握的几种「著」。 */
export function localizeProse(text: string, language: string): string {
  const out = localizeHan(text, language);
  if (!out || scriptForLanguage(language) === "traditional" || !out.includes("着")) return out; // i18n-exempt — 文字校正规则
  return applyZhu(out, [
    ...ZHU_RULES_COMMON,
    [/(^|[。，；：、）\s])着有(?![、，。；者])/g, "$1著有"], // i18n-exempt — 文字校正规则；「著有《…》」：句首 / 标点后（「执着有」不动）
    [/另着有/g, "另著有"], // i18n-exempt — 文字校正规则
    [/）着(?=[。，；])/g, "）著"], // i18n-exempt — 文字校正规则；「寂光（1580～1645）著。」
    [/着(?=[，,][^。]{0,12}?译)/g, "著"], // i18n-exempt — 文字校正规则；「龙树菩萨著，后秦鸠摩罗什译」
    [/(菩萨|大师|禅师|法师|论师|尊者)着(?=[。，；])/g, "$1著"], // i18n-exempt — 文字校正规则
    [/(?<![无不])所着(?=之|有|[。，；])/g, "所著"], // i18n-exempt — 文字校正规则；「空海所著之」，「无所着」不动
  ]);
}


/*
 * 阅读页「正文：简体」的显示转换。经文的一切功能（划选取字、?hl= 整句高亮、行号锚点、校勘 [n]、夹注、
 * 摘录底纹）都按原文的 UTF-16 偏移定位，所以这里必须**逐码位等长**：第 i 个码位只由原文第 i 个码位决定，
 * 宁可少转不可错位。
 * - 先整段走 OpenCC 词组转换（tw→cn，与经名同一个转换器），码位数不变时逐位采用——词组表能保住「乾闥婆」
 *   的「乾」（逐字转会变成「干」）；但只在它等于「原字」或「逐字转换结果」时才采用，所以词组表不会把别的字
 *   挪到这一位上（即使某个词组长短有变、后面整体错一位，也只会退回逐字）。
 * - 逐字转换后 UTF-16 长度变了的字（约 660 个罕用字转成扩展区 B 以后的字，如「僤→𫢸」「勣→𪟝」）原样保留繁体。
 * - 作者栏（byline）里的「著」是撰著，保留「著」；正文里的「著」照 OpenCC 作「着」（執著→执着、著衣→着衣）。
 */
const charCache = new Map<string, string>();
function charToSimplified(ch: string): string {
  let out = charCache.get(ch);
  if (out === undefined) {
    try {
      out = toSimplified(ch);
    } catch {
      out = ch;
    }
    if (out.length !== ch.length) out = ch;
    charCache.set(ch, out);
  }
  return out;
}

const bodyCache = new Map<string, string>();
const BODY_CACHE_MAX = 4000;

/** 经文正文转简体（只用于显示）：返回值与 text 的 UTF-16 长度、逐位对应关系完全一致。 */
export function toSimplifiedBody(text: string, opts: { keepZhu?: boolean } = {}): string {
  if (!text) return text;
  const cacheKey = (opts.keepZhu ? "1" : "0") + text;
  const hit = bodyCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const src = Array.from(text);
  let phrase: string[] | null = null;
  try {
    const p = Array.from(toSimplified(text));
    if (p.length === src.length) phrase = p;
  } catch {
    phrase = null;
  }
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const per = charToSimplified(ch);
    let pick = per;
    if (phrase && (phrase[i] === ch || phrase[i] === per)) pick = phrase[i];
    if (opts.keepZhu && ch === "著") pick = ch; // i18n-exempt — 文字校正规则
    out += pick;
  }
  if (out.length !== text.length) out = text; // 理论上到不了；保险
  if (bodyCache.size >= BODY_CACHE_MAX) bodyCache.clear();
  bodyCache.set(cacheKey, out);
  return out;
}
