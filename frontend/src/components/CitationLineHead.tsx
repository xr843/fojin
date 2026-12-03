import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { QuoteMatch } from "../api/client";
import { lookupLineHead } from "./citationLineHeadLookup";

/**
 * 已逐字核验的引文：显示它在 CBETA 里的行首（如 T08n0251_p0848c09），可直接复制引用。
 * 对标 DILAbot 每条引文标到行（2026-12-03）。引文面板与回答正文里的内联引文共用
 * citationLineHeadLookup.ts 的缓存与并发队列；本组件只负责「进视口才查」与渲染。
 */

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
  const ref = useRef<HTMLSpanElement>(null);
  // 没有 IntersectionObserver（老浏览器 / jsdom）就当作已可见，立即查。
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [match, setMatch] = useState<QuoteMatch | null>(null);

  useEffect(() => {
    if (visible || !ref.current) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setVisible(true);
        io.disconnect();
      }
    });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    lookupLineHead(quote, textId, juanNum, urn).then((m) => alive && setMatch(m));
    return () => {
      alive = false;
    };
  }, [visible, quote, textId, juanNum, urn]);

  // 查到之前留一个空的占位 span 给 IntersectionObserver 观察：没有文字、没有类名（无边距），
  // 不改变正文的 textContent。
  if (!match?.cbeta_line_head) return <span ref={ref} />;
  return (
    <span ref={ref} className={className} title={match.citation ?? undefined}>
      {t("chat.cpanel.line_head", { ref: match.cbeta_line_head })}
    </span>
  );
}
