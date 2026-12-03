"""AI 问答核对率报告 — pure aggregation + public route (/api/transparency/verification)."""

import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.services import citation_guard, transparency
from app.services.chat_trust import build_trust_status
from app.services.quote_verifier import verify_quoted_content
from app.services.transparency import (
    REMOVED_CITATION_KINDS,
    SMALL_SAMPLE_ANSWERS,
    build_report,
    get_verification_report,
    report_window,
    summarize,
)

NOW = datetime(2026, 12, 3, 4, 0, tzinfo=UTC)  # 2026-12-03 12:00 Asia/Shanghai


def _row(month: str, **kw):
    base = dict.fromkeys(transparency._COUNTERS, 0)
    base.update(kw)
    base["month"] = month
    return base


# ── window ────────────────────────────────────────────────────────────────


def test_window_is_six_full_months_plus_current_in_shanghai_time():
    since, keys = report_window(NOW)
    assert keys == ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]
    # 2026-06-01 00:00 CST
    assert since == datetime(2026, 5, 31, 16, 0, tzinfo=UTC)


def test_window_month_boundary_follows_shanghai_not_utc():
    # 2026-11-30 17:00 UTC is already 2026-12-01 01:00 in Shanghai.
    _, keys = report_window(datetime(2026, 11, 30, 17, 0, tzinfo=UTC))
    assert keys[-1] == "2026-12"


def test_window_wraps_year():
    _, keys = report_window(datetime(2027, 2, 10, tzinfo=UTC))
    assert keys[0] == "2026-08" and keys[-1] == "2027-02"


# ── metric definitions ────────────────────────────────────────────────────


def test_verbatim_rate_uses_passed_plus_downgraded_as_denominator():
    # quote_checked_count counts quotes still quoted in the served answer (the
    # ones that passed); downgraded ones were stripped before counting.
    m = summarize({"answers": 100, "quotes_verbatim": 90, "quotes_downgraded": 10})
    assert m["quotes_examined"] == 100
    assert m["verbatim_rate"] == 0.9


def test_citation_correction_rate_adds_removed_citations_back_to_denominator():
    m = summarize({
        "answers": 50, "citations_served": 95, "citations_removed": 5, "citations_corrected": 8,
    })
    assert m["citations_written"] == 100
    assert m["citation_correction_rate"] == 0.08


def test_zero_denominators_give_null_rates_not_errors():
    m = summarize({"answers": 40})
    assert m["verbatim_rate"] is None
    assert m["citation_correction_rate"] is None
    assert m["small_sample"] is False


def test_small_sample_flag_threshold():
    assert summarize({"answers": SMALL_SAMPLE_ANSWERS - 1})["small_sample"] is True
    assert summarize({"answers": SMALL_SAMPLE_ANSWERS})["small_sample"] is False
    assert summarize({})["small_sample"] is True


def test_none_counters_treated_as_zero():
    m = summarize({"answers": 31, "quotes_verbatim": None, "quotes_downgraded": None})
    assert m["quotes_examined"] == 0 and m["verbatim_rate"] is None


# ── report assembly ───────────────────────────────────────────────────────


def test_report_fills_missing_months_marks_current_partial_and_ignores_outside_rows():
    rows = [
        _row("2026-05", answers=999),  # outside the window
        _row("2026-11", answers=200, answers_quote_measured=200, quotes_verbatim=95, quotes_downgraded=5),
        _row("2026-12", answers=12, quotes_verbatim=3, quotes_downgraded=1),
    ]
    report = build_report(rows, NOW)
    months = {m["month"]: m for m in report["months"]}
    assert list(months) == ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]
    assert months["2026-06"]["answers"] == 0 and months["2026-06"]["verbatim_rate"] is None
    assert months["2026-11"]["verbatim_rate"] == 0.95 and not months["2026-11"]["partial"]
    assert months["2026-12"]["partial"] and months["2026-12"]["small_sample"]
    assert report["totals"]["answers"] == 212  # the out-of-window 999 is not counted
    assert report["totals"]["quotes_examined"] == 104
    assert report["timezone"] == "Asia/Shanghai"
    assert report["small_sample_threshold"] == SMALL_SAMPLE_ANSWERS


def test_report_carries_no_per_answer_fields():
    report = build_report([_row("2026-11", answers=40)], NOW)
    flat = json.dumps(report)
    for forbidden in ("message_id", "user_id", "question", "content", "quote_mutations\""):
        assert forbidden not in flat


# ── the counters really mean what the formulas assume ─────────────────────


def _src():
    from app.schemas.chat import ChatSource

    return [ChatSource(
        text_id=1, title_zh="金刚经", juan_num=1, score=0.9,
        chunk_text="是故须菩提，诸菩萨摩诃萨应如是生清净心，不应住色生心",
    )]


def test_quote_checked_count_excludes_downgraded_quotes():
    """The basis of verbatim_rate = checked / (checked + mutated)."""
    raw = (
        "经云「诸菩萨摩诃萨应如是生清净心」【《金刚经》第1卷】，"
        "又云「众生皆有佛性如来藏不空妙有此真实义」【《金刚经》第1卷】。"
    )
    corrected, mutations = verify_quoted_content(raw, _src())
    status = build_trust_status(corrected, _src(), citation_mutations=[], quote_mutations=mutations)
    assert status.quote_mutation_count == 1
    assert status.quote_checked_count == 1  # only the passing quote remains quoted


def test_removed_citation_kinds_drop_the_bracket_and_match_the_sql():
    corrected, muts = citation_guard.enforce_citation_whitelist("见【《不存在经》第3卷】。", _src())
    assert [m.kind for m in muts] == ["unverified_title"]
    assert "【《" not in corrected  # gone from citation_count of the served answer
    sql = transparency._MONTHLY_SQL.text
    for kind in REMOVED_CITATION_KINDS:
        assert f"'{kind}'" in sql


# ── caching + route ───────────────────────────────────────────────────────


def _db_with(rows):
    result = MagicMock()
    result.mappings.return_value.all.return_value = rows
    db = AsyncMock()
    db.execute.return_value = result
    return db


@pytest.mark.anyio
async def test_get_report_without_redis_queries_db():
    db = _db_with([_row("2026-11", answers=40, quotes_verbatim=9, quotes_downgraded=1)])
    report = await get_verification_report(db, None, now=NOW)
    assert db.execute.await_count == 1
    params = db.execute.await_args.args[1]
    assert params["since"] == datetime(2026, 5, 31, 16, 0, tzinfo=UTC)
    assert params["tz"] == "Asia/Shanghai"
    assert report["months"][-2]["verbatim_rate"] == 0.9


@pytest.mark.anyio
async def test_get_report_serves_cache_hit_without_db():
    redis = AsyncMock()
    redis.get.return_value = json.dumps({"cached": True})
    db = _db_with([])
    assert await get_verification_report(db, redis, now=NOW) == {"cached": True}
    db.execute.assert_not_awaited()


@pytest.mark.anyio
async def test_get_report_writes_cache_with_one_hour_ttl():
    redis = AsyncMock()
    redis.get.return_value = None
    await get_verification_report(_db_with([]), redis, now=NOW)
    key, ttl, _ = redis.setex.await_args.args
    assert key == transparency.CACHE_KEY
    assert 3000 <= ttl <= 4200


@pytest.mark.anyio
async def test_route_is_public_and_returns_report_shape(client):
    report = build_report([_row("2026-11", answers=40, citations_served=10, citations_corrected=1)], NOW)
    with patch("app.api.transparency.get_verification_report", new=AsyncMock(return_value=report)):
        resp = await client.get("/api/transparency/verification")
    assert resp.status_code == 200
    data = resp.json()
    assert set(data) == {"generated_at", "timezone", "small_sample_threshold", "months", "totals"}
    assert len(data["months"]) == 7
    nov = data["months"][-2]
    assert nov["month"] == "2026-11" and nov["citation_correction_rate"] == 0.1
    assert resp.headers["cache-control"].startswith("public")


@pytest.mark.anyio
async def test_route_end_to_end_with_mocked_session(client):
    from app.database import get_db
    from app.main import app

    db = _db_with([_row("2026-12", answers=5, quotes_verbatim=4, quotes_downgraded=1)])

    async def _get_db():
        yield db

    app.dependency_overrides[get_db] = _get_db
    try:
        with patch("app.services.transparency.cache_get", new=AsyncMock(return_value=None)), \
             patch("app.services.transparency.cache_set", new=AsyncMock()):
            resp = await client.get("/api/transparency/verification")
    finally:
        app.dependency_overrides.pop(get_db, None)
    assert resp.status_code == 200
    months = resp.json()["months"]
    assert months[-1]["partial"] is True
    assert db.execute.await_count == 1
