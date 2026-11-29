/**
 * 逐段白话的切块规则——前端组件与评测脚本（backend/eval/vernacular/sample_paragraph.mjs）
 * 共用这一份，保证评测量的就是读者拿到的块。
 *
 * 规则：
 * 1. 先按句末标点（。？！；及其后紧跟的收引号/括号）切成句；
 * 2. 相邻句贪心拼成 ≤ max 字的块（少发请求、块内语义完整）；
 * 3. 单句超过 max：再按句中标点（，、：）切分句拼块；分句仍超长则硬切。
 * 每块 ≤ max 字（后端 VERNACULAR_MAX_CHARS = 200，超了会 422）。
 *
 * 本文件不 import 任何东西：评测脚本用 `node --experimental-strip-types` 直接加载它。
 */

export const PARAGRAPH_CHUNK_MAX = 200;
/** 每块带的前后语境字数（后端上限 200，缓存键只取紧邻 60 字） */
export const PARAGRAPH_CONTEXT_CHARS = 150;

const SENT_END = "。？！；"; // i18n-exempt: 句末标点字面匹配
const SOFT_END = "，、：,:"; // i18n-exempt: 句中标点字面匹配
const CLOSERS = "」』）)〕】\"'”’"; // i18n-exempt: 收引号/括号字面匹配

/** 在 ends 里的标点（连同其后紧跟的收引号）之后切开；不丢字。 */
function cutAfter(text: string, ends: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    if (ends.includes(text[i])) {
      let j = i + 1;
      while (j < text.length && CLOSERS.includes(text[j])) j++;
      out.push(text.slice(start, j));
      start = j;
      i = j;
    } else {
      i++;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** 把若干片贪心拼成 ≤ max 的块。单片超长时交给 split 进一步切。 */
function pack(pieces: string[], max: number, split: (p: string) => string[]): string[] {
  const out: string[] = [];
  let buf = "";
  for (const piece of pieces) {
    if (piece.length > max) {
      if (buf) out.push(buf);
      buf = "";
      out.push(...split(piece));
      continue;
    }
    if (buf.length + piece.length > max) {
      out.push(buf);
      buf = piece;
    } else {
      buf += piece;
    }
  }
  if (buf) out.push(buf);
  return out;
}

function hardCut(text: string, max: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += max) out.push(text.slice(i, i + max));
  return out;
}

/** 把一段原文切成按序的块，每块 ≤ max 字；拼回去与原文（去首尾空白）逐字相同。 */
export function splitParagraph(paragraph: string, max: number = PARAGRAPH_CHUNK_MAX): string[] {
  const text = paragraph.trim();
  if (!text) return [];
  if (text.length <= max) return [text];
  const bySoft = (sentence: string) => pack(cutAfter(sentence, SOFT_END), max, (c) => hardCut(c, max));
  return pack(cutAfter(text, SENT_END), max, bySoft).filter((c) => c.trim().length > 0);
}

export interface ChunkRequest {
  sentence: string;
  before: string;
  after: string;
}

/**
 * 每块的请求体：前文 = 段前文字 + 本段已出现的块（取末尾 ctx 字），
 * 后文 = 本段其后的块 + 段后文字（取开头 ctx 字）。
 */
export function chunkRequests(
  chunks: string[],
  before: string = "",
  after: string = "",
  ctx: number = PARAGRAPH_CONTEXT_CHARS,
): ChunkRequest[] {
  return chunks.map((sentence, i) => {
    const pre = before + chunks.slice(0, i).join("");
    const post = chunks.slice(i + 1).join("") + after;
    return {
      sentence: sentence.trim(),
      before: ctx > 0 ? pre.slice(-ctx) : "",
      after: post.slice(0, ctx),
    };
  });
}
