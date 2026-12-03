"""Public monthly verifiability report for /chat answers (「AI 问答核对率报告」).

Aggregates ``chat_answer_diagnostics`` — one row per served answer, written by
``chat_trust.persist_answer_diagnostics`` — into per-month totals. Only sums and
counts leave the database: no question text, no user id, no per-answer row.

What the stored counters mean (read before changing a formula)
---------------------------------------------------------------
Both guards run on the model's raw answer and write down what they changed;
``build_trust_status`` then counts markers on the **corrected, served** answer.

* ``quote_checked_count`` — quoted passages (「…」/blockquote paired with a
  citation, ``MIN_QUOTE_CHARS`` and up) present in the *served* answer. A quote
  that failed the verbatim check has already had its quote marks stripped by
  ``verify_quoted_content``, so it is NOT in this count. It is therefore the
  number of quotes that **passed**. NULL on rows written before migration 0171.
* ``quote_mutation_count`` — quotes downgraded to prose because they were not
  verbatim in the cited source.
  ⇒ quotes the verifier examined = checked + mutated, and
    verbatim rate = checked / (checked + mutated).
  (``checked − mutated`` over ``checked`` would subtract the failures twice.)
* ``citation_count`` — 【《…》】 markers in the *served* answer. A citation the
  guard removed (``unverified_title`` / ``placeholder_title`` — the bracket is
  dropped) is no longer there; a fascicle the guard corrected still is.
  ⇒ citations the model wrote = served + removed, and
    correction rate = citation_mutation_count / (served + removed).
  The removed count is read from the ``citation_mutations`` JSON (always an
  array in production; ``json_typeof`` guards anything else).

Months are calendar months in Asia/Shanghai, matching the admin dashboards.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.cache import cache_get, cache_set

REPORT_TZ_NAME = "Asia/Shanghai"
REPORT_TZ = ZoneInfo(REPORT_TZ_NAME)
FULL_MONTHS = 6
SMALL_SAMPLE_ANSWERS = 30
CACHE_KEY = "transparency:verification:v1"
CACHE_TTL = 3600

# citation_guard kinds that drop the 【】 bracket (the citation leaves the served
# answer). fascicle_corrected / fascicle_placeholder keep it.
REMOVED_CITATION_KINDS = ("unverified_title", "placeholder_title")

_COUNTERS = (
    "answers",
    "answers_with_citations",
    "citations_served",
    "citations_removed",
    "citations_corrected",
    "answers_quote_measured",
    "quotes_verbatim",
    "quotes_downgraded",
)

_MONTHLY_SQL = text(
    """
    WITH r AS (
        SELECT
            to_char(date_trunc('month', timezone(:tz, d.created_at)), 'YYYY-MM') AS month,
            d.citation_count,
            d.citation_mutation_count,
            d.quote_checked_count,
            d.quote_mutation_count,
            (
                SELECT count(*)
                FROM json_array_elements(
                    CASE WHEN json_typeof(d.citation_mutations) = 'array'
                         THEN d.citation_mutations ELSE '[]'::json END
                ) AS e
                WHERE e->>'kind' IN ('unverified_title', 'placeholder_title')
            ) AS citations_removed
        FROM chat_answer_diagnostics d
        WHERE d.created_at >= :since
    )
    SELECT
        month,
        count(*) AS answers,
        count(*) FILTER (WHERE citation_count > 0) AS answers_with_citations,
        coalesce(sum(citation_count), 0) AS citations_served,
        coalesce(sum(citations_removed), 0) AS citations_removed,
        coalesce(sum(citation_mutation_count), 0) AS citations_corrected,
        count(quote_checked_count) AS answers_quote_measured,
        coalesce(sum(quote_checked_count), 0) AS quotes_verbatim,
        coalesce(sum(quote_mutation_count) FILTER (WHERE quote_checked_count IS NOT NULL), 0)
            AS quotes_downgraded
    FROM r
    GROUP BY month
    ORDER BY month
    """
)


def _month_start(year: int, month: int) -> datetime:
    return datetime(year, month, 1, tzinfo=REPORT_TZ)


def _shift_month(year: int, month: int, delta: int) -> tuple[int, int]:
    idx = year * 12 + (month - 1) + delta
    return idx // 12, idx % 12 + 1


def report_window(now: datetime, full_months: int = FULL_MONTHS) -> tuple[datetime, list[str]]:
    """(UTC start of the window, month keys oldest→newest incl. the current month)."""
    local = now.astimezone(REPORT_TZ)
    keys: list[str] = []
    for delta in range(-full_months, 1):
        y, m = _shift_month(local.year, local.month, delta)
        keys.append(f"{y:04d}-{m:02d}")
    y0, m0 = _shift_month(local.year, local.month, -full_months)
    return _month_start(y0, m0).astimezone(UTC), keys


def _rate(numerator: int, denominator: int) -> float | None:
    if denominator <= 0:
        return None
    return round(numerator / denominator, 4)


def summarize(counts: Mapping[str, Any]) -> dict[str, Any]:
    """Derive the public metrics from one bucket of raw counters."""
    c = {k: int(counts.get(k) or 0) for k in _COUNTERS}
    citations_written = c["citations_served"] + c["citations_removed"]
    quotes_examined = c["quotes_verbatim"] + c["quotes_downgraded"]
    return {
        "answers": c["answers"],
        "answers_with_citations": c["answers_with_citations"],
        "citations_written": citations_written,
        "citations_corrected": c["citations_corrected"],
        "citation_correction_rate": _rate(c["citations_corrected"], citations_written),
        "answers_quote_measured": c["answers_quote_measured"],
        "quotes_examined": quotes_examined,
        "quotes_verbatim": c["quotes_verbatim"],
        "quotes_downgraded": c["quotes_downgraded"],
        "verbatim_rate": _rate(c["quotes_verbatim"], quotes_examined),
        "small_sample": c["answers"] < SMALL_SAMPLE_ANSWERS,
    }


def build_report(rows: Iterable[Mapping[str, Any]], now: datetime) -> dict[str, Any]:
    """Pure: monthly raw counters (from ``_MONTHLY_SQL``) → the public report.

    Every month in the window is present (an empty month reports zeros with
    null rates); rows outside the window are ignored."""
    _, keys = report_window(now)
    by_month = {str(r["month"]): r for r in rows}
    totals = dict.fromkeys(_COUNTERS, 0)
    months = []
    for key in keys:
        raw = by_month.get(key, {})
        for k in _COUNTERS:
            totals[k] += int(raw.get(k) or 0)
        months.append({"month": key, "partial": key == keys[-1], **summarize(raw)})
    return {
        "generated_at": now.astimezone(UTC).isoformat(),
        "timezone": REPORT_TZ_NAME,
        "small_sample_threshold": SMALL_SAMPLE_ANSWERS,
        "months": months,
        "totals": summarize(totals),
    }


async def fetch_monthly_counts(db: AsyncSession, since: datetime) -> list[dict[str, Any]]:
    result = await db.execute(_MONTHLY_SQL, {"tz": REPORT_TZ_NAME, "since": since})
    return [dict(row) for row in result.mappings().all()]


async def get_verification_report(db: AsyncSession, redis=None, now: datetime | None = None) -> dict[str, Any]:
    """Cached (Redis, ~1h) monthly report; works without Redis."""
    cached = await cache_get(redis, CACHE_KEY)
    if cached is not None:
        return cached
    now = now or datetime.now(UTC)
    since, _ = report_window(now)
    rows = await fetch_monthly_counts(db, since)
    report = build_report(rows, now)
    await cache_set(redis, CACHE_KEY, report, CACHE_TTL)
    return report
