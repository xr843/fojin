/**
 * 把一句中文切成小段，段与段之间才允许换行。
 *
 * 浏览器对中文是任意两字之间都能断，功能卡一行只有十来个字，常把词切成两半
 * （「…菩萨阶位有何差 / 别？」「法 / 华经」）。`word-break: auto-phrase` 只支持日文，
 * 所以自己切：先按标点分，标点之间 9 字以内的整段不拆（系统分词词典不认识「法华经」
 * 「巴利」，按词拆反而切开它们）；更长的才用 Intl.Segmenter 按词拆。
 * 渲染时段间插 <wbr>，配合 CSS `word-break: keep-all`（components/PhraseText.tsx）。
 */

interface WordSegmenter {
  segment(input: string): Iterable<{ segment: string }>;
}
type WordSegmenterCtor = new (locale: string, options: { granularity: "word" }) => WordSegmenter;

/** 不能出现在行首的：收尾标点、连接号、空白 */
const CLOSING = /^[，。？！、；：」』》〉）】”’…·—%\s]/;
/** 不能留在行尾的：起始括号 */
const OPENING = /[「『《〈（【“‘]$/;
const HAN = /[\u3400-\u9fff]/;
/** 一段 = 一串非标点 + 跟在后面的标点与空白；空格两边都不是汉字标点时算同一段（「667 个来源」） */
const RUN = /[^，。？！、；：…·—]+[，。？！、；：…·—\s]*/g;
/** 带括号的一块（《起信论》「空」），或两块之间的普通文字 */
const BRACKETED = /[「『《〈（【][^」』》〉）】]{1,9}[」』》〉）】]|[^「『《〈（【]+|[「『《〈（【]/g;
/** 整段不拆的上限：平板上的卡片一行正好 9 个字 */
const KEEP_WHOLE = 9;

/** 单个汉字，或一串非汉字 */
const CHARS = /[\u3400-\u9fff]|[^\u3400-\u9fff]+/g;

let segmenter: WordSegmenter | undefined;

function words(text: string): string[] {
  const Ctor = (Intl as unknown as { Segmenter?: WordSegmenterCtor }).Segmenter;
  // 老浏览器（Firefox < 125 等）没有它：退回逐字可断，和浏览器默认的中文换行一样
  if (!Ctor) return text.match(CHARS) ?? [];
  segmenter ??= new Ctor("zh", { granularity: "word" });
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

function splitWords(run: string): string[] {
  const out: string[] = [];
  const push = (piece: string) => {
    const last = out.length - 1;
    if (last >= 0 && (CLOSING.test(piece) || OPENING.test(out[last]))) out[last] += piece;
    else out.push(piece);
  };
  for (const part of run.match(BRACKETED) ?? [run]) {
    if (OPENING.test(part[0])) push(part);
    else words(part).forEach(push);
  }
  return out;
}

export function phraseChunks(text: string): string[] {
  if (!text) return [];
  if (!HAN.test(text)) return [text];
  const runs = text.match(RUN);
  // 开头就是标点（不该出现）或拼不回原文时不冒险，整句返回
  if (!runs || runs.join("") !== text) return [text];
  return runs.flatMap((run) => (run.replace(/[，。？！、；：…·—\s]+$/, "").length <= KEEP_WHOLE ? [run] : splitWords(run)));
}
