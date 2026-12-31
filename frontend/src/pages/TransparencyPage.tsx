import { Link } from "react-router";
import { Helmet } from "react-helmet-async";
import SentenceLines from "../components/SentenceLines";
import { Alert, Spin } from "antd";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { LangAlternates } from "../seo/LangAlternates";
import { getVerificationReport, type VerificationMonth } from "../api/transparency";
import "../styles/sources.css";
import "../styles/transparency.css";

/** 0.9543 → "95.4%"; null (nothing to divide by) → "—". */
function formatRate(rate: number | null): string {
  return rate == null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

/**
 * The verifier's rules changed in 2026-10 (#1277 elided quotes, #1281 variant characters +
 * whole-fascicle fallback): before that, some correct quotes were counted as mismatches, so
 * earlier months understate the verbatim rate. "YYYY-MM" strings compare lexicographically.
 */
const RULES_FIXED_FROM = "2026-10";

/** i18next 的 returnObjects：语言包还没到时返回的是键名字符串，不是数组。 */
function list(v: unknown): string[] {
  return Array.isArray(v) ? (v as string[]) : [];
}

function isBeforeRuleFix(m: VerificationMonth): boolean {
  return m.answers > 0 && m.month < RULES_FIXED_FROM;
}

function MonthRow({ m, lang }: { m: VerificationMonth; lang: string }) {
  const { t } = useTranslation();
  const n = (v: number) => v.toLocaleString(lang);
  const empty = m.answers === 0;
  const partlyMeasured = !empty && m.answers_quote_measured < m.answers;
  return (
    <tr className={empty ? "is-empty" : undefined}>
      <th scope="row">
        <span className="transparency-month">{m.month}</span>
        {m.partial && <span className="transparency-tag">{t("transparency.tag_partial")}</span>}
        {!empty && m.small_sample && (
          <span className="transparency-tag is-warn">{t("transparency.tag_small_sample")}</span>
        )}
        {isBeforeRuleFix(m) && <span className="transparency-tag">{t("transparency.tag_old_rules")}</span>}
      </th>
      {empty ? (
        <td colSpan={5} className="transparency-norecord">
          {t("transparency.no_record")}
        </td>
      ) : (
        <>
          <td data-label={t("transparency.col_answers")}>{n(m.answers)}</td>
          <td data-label={t("transparency.col_with_citations")}>{n(m.answers_with_citations)}</td>
          <td data-label={t("transparency.col_quotes")}>
            {n(m.quotes_examined)}
            {partlyMeasured && (
              <span className="transparency-sub">
                {t("transparency.measured_of", { n: n(m.answers_quote_measured), total: n(m.answers) })}
              </span>
            )}
          </td>
          <td className="transparency-rate-cell" data-label={t("transparency.col_verbatim")}>
            <span className="transparency-rate">{formatRate(m.verbatim_rate)}</span>
            {m.verbatim_rate != null && (
              <span className="transparency-bar" aria-hidden>
                <span style={{ width: `${Math.max(0, Math.min(1, m.verbatim_rate)) * 100}%` }} />
              </span>
            )}
          </td>
          <td data-label={t("transparency.col_correction")}>
            <span className="transparency-rate">{formatRate(m.citation_correction_rate)}</span>
            <span className="transparency-sub">
              {t("transparency.corrected_of", { n: n(m.citations_corrected), total: n(m.citations_written) })}
            </span>
          </td>
        </>
      )}
    </tr>
  );
}

export default function TransparencyPage() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || "zh";
  const report = useQuery({
    queryKey: ["transparency-verification"],
    queryFn: getVerificationReport,
    staleTime: 30 * 60 * 1000,
    retry: 1,
  });
  const data = report.data;
  // Newest first: the month readers care about sits at the top. Months before the first one
  // with any record are dropped — a trailing "no records" row reads as an unfinished table.
  // A gap between months with records stays, so the timeline has no silent hole.
  const months = data ? [...data.months].reverse() : [];
  while (months.length && months[months.length - 1].answers === 0) months.pop();
  const totals = data?.totals;
  const updated = data
    ? new Date(data.generated_at).toLocaleString(lang, { timeZone: "Asia/Shanghai", hour12: false })
    : "";

  return (
    <div className="sources-page transparency-page">
      <Helmet>
        <title>{t("transparency.page_title")}</title>
        <meta name="description" content={t("transparency.page_desc")} />
      </Helmet>
      <LangAlternates path="/transparency" />

      <div className="sources-header">
        <h1 className="sources-title">{t("transparency.title")}</h1>
        <p className="sources-desc">
          <SentenceLines text={t("transparency.subtitle")} />
        </p>
      </div>

      <section className="transparency-section">
        <h2>{t("transparency.how_title")}</h2>
        <ol className="transparency-how">
          <li>{t("transparency.how_citation")}</li>
          <li>{t("transparency.how_quote")}</li>
          <li>{t("transparency.how_meaning")}</li>
        </ol>
      </section>

      {report.isLoading && (
        <div className="transparency-loading">
          <Spin />
        </div>
      )}
      {report.isError && <Alert type="warning" showIcon message={t("transparency.error")} />}

      {data && totals && (
        <>
          {totals.verbatim_rate != null && (
            <p className="transparency-headline">
              {t("transparency.headline", {
                n: totals.quotes_examined.toLocaleString(lang),
                rate: formatRate(totals.verbatim_rate),
                fixed: totals.quotes_downgraded.toLocaleString(lang),
              })}
            </p>
          )}
          <section className="transparency-section">
            <h2>{t("transparency.table_title")}</h2>
            <div className="transparency-table-wrap">
              <table className="transparency-table">
                <thead>
                  <tr>
                    <th scope="col">{t("transparency.col_month")}</th>
                    <th scope="col">{t("transparency.col_answers")}</th>
                    <th scope="col">{t("transparency.col_with_citations")}</th>
                    <th scope="col">{t("transparency.col_quotes")}</th>
                    <th scope="col">{t("transparency.col_verbatim")}</th>
                    <th scope="col">{t("transparency.col_correction")}</th>
                  </tr>
                </thead>
                <tbody>
                  {months.map((m) => (
                    <MonthRow key={m.month} m={m} lang={lang} />
                  ))}
                </tbody>
              </table>
            </div>
            {months.some(isBeforeRuleFix) && (
              <p className="transparency-note">{t("transparency.old_rules_note")}</p>
            )}
            <p className="transparency-note">
              {t("transparency.small_sample_note", { n: data.small_sample_threshold })}
            </p>
            <p className="transparency-updated">{t("transparency.updated", { time: updated })}</p>
          </section>
        </>
      )}

      <section className="transparency-section">
        <h2>{t("transparency.defs_title")}</h2>
        <dl className="transparency-defs">
          <dt>{t("transparency.col_answers")}</dt>
          <dd>{t("transparency.def_answers")}</dd>
          <dt>{t("transparency.col_quotes")}</dt>
          <dd>{t("transparency.def_quotes")}</dd>
          <dt>{t("transparency.col_verbatim")}</dt>
          <dd>{t("transparency.def_verbatim")}</dd>
          <dt>{t("transparency.col_correction")}</dt>
          <dd>{t("transparency.def_correction")}</dd>
          <dt>{t("transparency.col_with_citations")}</dt>
          <dd>{t("transparency.def_with_citations")}</dd>
        </dl>
      </section>

      {/* 原先是一整段四百多字，十几件事用分号连着（2026-12-31：读不下去）。分成两组短句：
          哪些引文没核对到、读数字时要注意什么。与上面「定义」和表下说明重复的内容不再写。 */}
      <section className="transparency-section">
        <h2>{t("transparency.unchecked_title")}</h2>
        <ul className="transparency-list">
          {list(t("transparency.unchecked_items", { returnObjects: true })).map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>

      <section className="transparency-section">
        <h2>{t("transparency.notes_title")}</h2>
        <ul className="transparency-list">
          {list(t("transparency.notes_items", { returnObjects: true })).map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className="transparency-note">
          {t("transparency.try_verify")} <Link to="/verify">{t("transparency.try_verify_link")}</Link>
        </p>
      </section>
    </div>
  );
}
