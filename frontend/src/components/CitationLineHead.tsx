import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { verifyQuote, type QuoteMatch } from "../api/client";

/**
 * 已逐字核验的引文：显示它在 CBETA 里的行首（如 T08n0251_p0848c09），可直接复制引用。
 * 对标 DILAbot 每条引文标到行（2026-12-03）。只在引文面板打开时按需查一次（开放核验接口，
 * 用回答参考经文里的 URN 作出处提示），查不到行就什么也不显示，不影响原有「已逐字核验」。
 * 不用 react-query：引文面板在多处（含无 QueryClient 的测试）渲染，自带一个模块级缓存即可。
 * 回答正文里的内联引文（CitationPreview.tsx 的 InlineCitation）也用它，与面板共用同一份缓存，
 * 同一句引文全页只查一次；className 区分两处的样式。
 */
const cache = new Map<string, Promise<QuoteMatch | null>>();

function lookup(quote: string, textId: number, juanNum: number, urn?: string | null): Promise<QuoteMatch | null> {
  const key = `${textId}:${juanNum}:${quote}`;
  let p = cache.get(key);
  if (!p) {
    p = verifyQuote(quote, { cite: urn ?? undefined, juan: juanNum })
      .then((v) => v.matches.find((x) => x.text_id === textId && x.juan_num === juanNum && x.cbeta_line_head) ?? null)
      .catch(() => null);
    cache.set(key, p);
  }
  return p;
}

export default function CitationLineHead({
  quote,
  textId,
  juanNum,
  urn,
  className = "chat-cpanel-line",
}: {
  quote: string;
  textId: number;
  juanNum: number;
  urn?: string | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const [match, setMatch] = useState<QuoteMatch | null>(null);
  useEffect(() => {
    let alive = true;
    lookup(quote, textId, juanNum, urn).then((m) => alive && setMatch(m));
    return () => {
      alive = false;
    };
  }, [quote, textId, juanNum, urn]);
  if (!match?.cbeta_line_head) return null;
  return (
    <span className={className} title={match.citation ?? undefined}>
      {t("chat.cpanel.line_head", { ref: match.cbeta_line_head })}
    </span>
  );
}
