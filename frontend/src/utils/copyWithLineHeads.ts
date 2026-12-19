import type { ChatCheckedQuote, ChatSource } from "../api/client";
import { lookupLineHead } from "../components/citationLineHeadLookup";
import { isCheckedQuote } from "./answerCitations";
import { injectCitationLinks } from "./citationLinks";

/** 一条可以补行首的引文：`end` 是它的 【…】 标记在回答原文里的结束位置。 */
export interface CopyCitation {
  end: number;
  quote: string;
  textId: number;
  juanNum: number;
  urn?: string | null;
}

/** 复制时最多等行首查询多久。读者滚动看过的引文已有缓存，通常不用等。 */
export const COPY_LINE_HEAD_WAIT_MS = 1500;

/** 回答里已逐字核验的引文。与页面上显示行首的是同一条规则（isCheckedQuote）。 */
export function findCopyCitations(
  content: string,
  sources: ChatSource[] | null,
  checked: ChatCheckedQuote[] | null | undefined,
): CopyCitation[] {
  if (!sources?.length || !checked?.length) return [];
  const out: CopyCitation[] = [];
  injectCitationLinks(content, sources, "zh", (end, c) => {
    if (!c.quote || !isCheckedQuote(checked, c.titleZh, c.quote)) return;
    out.push({
      end,
      quote: c.quote,
      textId: c.textId,
      juanNum: c.juanNum,
      urn: sources.find((s) => s.text_id === c.textId)?.urn,
    });
  });
  return out;
}

const lookup = (c: CopyCitation) => lookupLineHead(c.quote, c.textId, c.juanNum, c.urn);

/** 鼠标移到复制按钮上就先查，点下去时多半已经有结果。 */
export function prefetchLineHeads(citations: CopyCitation[]): void {
  citations.forEach((c) => void lookup(c));
}

/** 在每条引文的出处后接上 `(CBETA T08n0235_p0749c22)`；查不到或超时的保持原样。 */
export async function textWithLineHeads(
  content: string,
  citations: CopyCitation[],
  waitMs: number = COPY_LINE_HEAD_WAIT_MS,
): Promise<string> {
  const heads: (string | null)[] = citations.map(() => null);
  const all = Promise.all(
    citations.map((c, i) => lookup(c).then((m) => { heads[i] = m?.cbeta_line_head ?? null; })),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
  clearTimeout(timer);
  let out = "";
  let from = 0;
  citations.forEach((c, i) => {
    if (!heads[i]) return;
    out += `${content.slice(from, c.end)}(CBETA ${heads[i]})`;
    from = c.end;
  });
  return out + content.slice(from);
}
