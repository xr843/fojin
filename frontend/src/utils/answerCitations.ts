import type { ChatCheckedQuote, ChatMessageItem, ChatSource } from "../api/client";
import type { CitationTarget } from "../components/CitationDrawer";
import { CITATION_URL_SCHEME, injectCitationLinks, parseCitationHref } from "./citationLinks";
import { normalizeForMatch } from "./citationMatch";

/** One explicit 【《经名》第N卷】 citation of an answer, as the side panel lists it. */
export interface AnswerCitation {
  key: string;
  /** Exactly what clicking the same citation inline opens. */
  target: CitationTarget;
  /** True ONLY when the backend listed this very passage (same title, same
   *  quoted text) in trust_status.checked_quotes — i.e. the verifier compared it
   *  verbatim against the cited fascicle and it held. Never inferred. */
  verbatimChecked: boolean;
}

// The explicit-marker links injectCitationLinks emits: label starts with 【.
// Bare 《title》 mentions (its pass 2) are prose name-drops, not citations.
const EXPLICIT_LINK_RE = new RegExp(
  String.raw`\[(【[^\]]*】)\]\((${CITATION_URL_SCHEME}://[^)\s]*)\)`,
  "g",
);

/** Was this exact (title, quote) verbatim-checked by the backend? The one rule —
 *  the side-panel badge and the inline hover preview both call this. */
export function isCheckedQuote(
  checked: ChatCheckedQuote[] | null | undefined,
  titleZh: string,
  quote: string | undefined,
): boolean {
  if (!checked || checked.length === 0 || !quote) return false;
  const nt = normalizeForMatch(titleZh);
  const nq = normalizeForMatch(quote);
  if (!nq) return false;
  return checked.some((c) => normalizeForMatch(c.title) === nt && normalizeForMatch(c.quote) === nq);
}

/**
 * The explicit citations of one answer, in order, deduplicated. Built by running
 * the SAME link injection the inline renderer uses and reading its links back, so
 * a panel row and the inline link it mirrors always open the same passage.
 */
export function extractAnswerCitations(
  content: string,
  sources: ChatSource[] | null,
  language: string,
  checked?: ChatCheckedQuote[] | null,
): AnswerCitation[] {
  if (!content || !sources || sources.length === 0) return [];
  const linked = injectCitationLinks(content, sources, language);
  const out: AnswerCitation[] = [];
  const seen = new Map<string, AnswerCitation>();
  for (const m of linked.matchAll(EXPLICIT_LINK_RE)) {
    const parsed = parseCitationHref(m[2]);
    if (!parsed) continue;
    const key = `${parsed.textId}:${parsed.juanNum}:${parsed.chunkIndex}:${parsed.quote ?? ""}`;
    const earlier = seen.get(key);
    if (earlier) {
      // 同一處先寫得含糊、後寫得明確（補了卷號）：以認得準的那次為準。
      if (parsed.versionSure) earlier.target = { ...earlier.target, versionSure: true };
      continue;
    }
    const row: AnswerCitation = {
      key,
      target: parsed,
      verbatimChecked: isCheckedQuote(checked, parsed.titleZh, parsed.quote),
    };
    seen.set(key, row);
    out.push(row);
  }
  return withUnshownCheckedQuotes(out, content, checked);
}

/**
 * The inline link carries only the quote nearest its 【】 marker, but the
 * verifier may have checked a different 「…」 in the same passage (prod session
 * 3652: 「已逐字核验 3 条」 next to 1 badge). Give every checked quote that no row
 * shows its own badged row, right after the citation of the same title and
 * fascicle, so the badges add up to the count. Only quotes that really occur in
 * the answer, under a fascicle the answer really cites — never invented.
 */
function withUnshownCheckedQuotes(
  rows: AnswerCitation[],
  content: string,
  checked: ChatCheckedQuote[] | null | undefined,
): AnswerCitation[] {
  if (!checked || checked.length === 0 || rows.length === 0) return rows;
  const nContent = normalizeForMatch(content);
  const shown = new Set(
    rows.filter((r) => r.target.quote).map((r) => `${normalizeForMatch(r.target.titleZh)}|${normalizeForMatch(r.target.quote!)}`),
  );
  const out = [...rows];
  for (const c of checked) {
    const nq = normalizeForMatch(c.quote);
    const nt = normalizeForMatch(c.title);
    if (!nq || shown.has(`${nt}|${nq}`) || !nContent.includes(nq)) continue;
    const anchor = out.findIndex(
      (r) => normalizeForMatch(r.target.titleZh) === nt && (c.juan == null || r.target.juanNum === c.juan),
    );
    if (anchor < 0) continue;
    const base = out[anchor].target;
    let at = anchor + 1;
    while (at < out.length && out[at].target.textId === base.textId && out[at].target.juanNum === base.juanNum) at++;
    out.splice(at, 0, {
      key: `${base.textId}:${base.juanNum}:${base.chunkIndex}:${c.quote}`,
      // 譯本是按原來那句認的，這一句未必出自同一個本子。
      target: { ...base, quote: c.quote, versionSure: undefined },
      verbatimChecked: true,
    });
    shown.add(`${nt}|${nq}`);
  }
  return out;
}

/** Retrieved sources deduplicated by (text, fascicle) — same rule as the
 *  「参考经文」 chips under an answer. */
export function distinctSourceFascicles(sources: ChatSource[] | null | undefined): ChatSource[] {
  if (!sources) return [];
  const seen = new Set<string>();
  const out: ChatSource[] = [];
  for (const s of sources) {
    if (!s.title_zh) continue;
    const key = `${s.text_id}:${s.juan_num}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** How many distinct texts (部) the answer's retrieval drew on. */
export function distinctSourceTextCount(sources: ChatSource[] | null | undefined): number {
  if (!sources) return 0;
  return new Set(sources.filter((s) => s.text_id > 0).map((s) => s.text_id)).size;
}

/**
 * How many distinct 出处 (text + fascicle) an answer explicitly cites — the number
 * on the entry chip under the answer. Deliberately NOT the panel's row count:
 * a row is one (出处, 引句) pair, and withUnshownCheckedQuotes adds extra rows for
 * checked quotes the inline links don't carry, so rows over-count 出处 and would
 * double-count against quote_checked_count. Counting 出处 keeps the two numbers
 * on the chip in different units (处 vs 条 quoted sentences).
 */
export function citedFascicleCount(
  content: string,
  sources: ChatSource[] | null,
  language: string,
): number {
  const rows = extractAnswerCitations(content, sources, language);
  return new Set(rows.map((r) => `${r.target.textId}:${r.target.juanNum}`)).size;
}

/** True when `target` is one of `m`'s explicit 【】 citations (an inline click),
 *  as opposed to a retrieved-source chip or the locate card. */
export function isExplicitCitationOf(m: ChatMessageItem, target: CitationTarget, language: string): boolean {
  return extractAnswerCitations(m.content, m.sources, language).some((c) => sameTarget(c.target, target));
}

function sameTarget(a: CitationTarget, b: CitationTarget): boolean {
  return (
    a.textId === b.textId &&
    a.juanNum === b.juanNum &&
    a.chunkIndex === b.chunkIndex &&
    (a.quote ?? "") === (b.quote ?? "")
  );
}

/**
 * Which assistant answer a just-opened citation belongs to. `preferred` is
 * checked first (a panel click always belongs to the panel's own answer), then
 * answers newest-first. Matches the answer's explicit citations, then its
 * retrieved sources (chip clicks carry no quote). null = not found.
 */
export function findAnswerForTarget(
  messages: ChatMessageItem[],
  target: CitationTarget,
  language: string,
  preferred?: ChatMessageItem | null,
): ChatMessageItem | null {
  const owns = (m: ChatMessageItem): boolean => {
    if (m.role !== "assistant") return false;
    if (extractAnswerCitations(m.content, m.sources, language).some((c) => sameTarget(c.target, target))) {
      return true;
    }
    return (m.sources ?? []).some(
      (s) =>
        s.text_id === target.textId &&
        s.juan_num === target.juanNum &&
        (s.chunk_index ?? -1) === target.chunkIndex,
    );
  };
  if (preferred && owns(preferred)) return preferred;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (owns(messages[i])) return messages[i];
  }
  return null;
}
