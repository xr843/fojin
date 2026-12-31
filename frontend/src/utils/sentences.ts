const CJK_END = "。！？";
const CLOSERS = "」』”’）";

/**
 * 按句切开：中文在 。！？ 之后，西文在 . ! ? 加空格之后（「92.5%」这类后面不跟空格的点不算）。
 * 只用来决定哪里可以换行，不求分得准：「e.g. the」「Dr. Smith」会被多切一刀，后果只是那个
 * 空格处多一个换行点。中文句末标点后面若跟着空格，那个空格不保留。
 */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let ended = false; // 已经写到句末标点，后面只可能再跟收尾的引号、括号
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    cur += ch;
    ended = CJK_END.includes(ch) || (ended && CLOSERS.includes(ch));
    const cjkEnd = ended && !(next && (CJK_END + CLOSERS).includes(next));
    const latinEnd = ".!?".includes(ch) && next === " ";
    if (!cjkEnd && !latinEnd) continue;
    out.push(cur.trim());
    cur = "";
    ended = false;
    if (next === " ") i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
