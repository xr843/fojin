import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { getJuanPrefaces } from "../api/client";
import { normalizeForMatch } from "../utils/citationMatch";

/**
 * 本卷正文前面的序、敘。默认收起，只列序题：读者来读的是经文，序不能把正文推下去好几屏；
 * 也明确标「序」，免得把作序人的话当成经文（《心經》前面有明太祖的御製序）。
 * 放在正文容器之外：划词引用按正文的字位置算行号，序不在其中。
 */
export default function ReaderPrefaces({
  textId,
  juanNum,
  fontSize,
  renderBody,
  renderTitle,
  quote,
}: {
  textId: number;
  juanNum: number;
  fontSize: number;
  renderBody: (text: string) => ReactNode;
  renderTitle: (title: string) => string;
  /** 从检索结果点进来时带的原文（?quote=）：在哪篇序里，就展开哪篇并滚过去。 */
  quote?: string | null;
}) {
  const { t } = useTranslation();
  const { data } = useQuery({
    queryKey: ["juanPrefaces", textId, juanNum],
    queryFn: () => getJuanPrefaces(textId, juanNum),
    enabled: textId > 0,
    staleTime: 3600000,
    retry: false,
  });
  const hit = useMemo(() => {
    const q = quote ? normalizeForMatch(quote) : "";
    return q.length < 4 ? -1 : (data?.prefaces ?? []).findIndex((p) => normalizeForMatch(p.title + p.content).includes(q));
  }, [data, quote]);
  const hitRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (hit >= 0) hitRef.current?.scrollIntoView?.({ block: "start" });
  }, [hit]);
  if (!data?.prefaces?.length) return null;
  return (
    <section className="reader-prefaces" aria-label={t("reader.preface.label")}>
      {data.prefaces.map((p, i) => (
        <details
          key={`${textId}:${juanNum}:${i}:${i === hit}`}
          ref={i === hit ? hitRef : undefined}
          open={i === hit || undefined}
          className="reader-preface"
        >
          <summary>
            <span className="reader-preface-tag">{t("reader.preface.tag")}</span>
            {renderTitle(p.title) || t("reader.preface.untitled")}
          </summary>
          <div className="reader-body" style={{ "--reader-font-size": `${fontSize}px` } as React.CSSProperties}>
            {renderBody(p.content)}
          </div>
        </details>
      ))}
    </section>
  );
}
