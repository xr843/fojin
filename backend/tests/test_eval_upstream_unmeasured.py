"""夜间检索评测：上游限流导致的空检索不得计成「答错」。

2026-12-05 起 26 晚有 22 晚报红，全是硅基流动限流（429）：检索按设计降级、不抛异常，
评测便把「没查成」当成「没查到」记分。限流的晚上红、不限流的晚上全绿。"""

import argparse
import logging

import pytest
from eval import run_eval

QUESTIONS = [{"id": f"q{i}", "question": f"问{i}", "category": "term_explanation"} for i in range(8)]


class _Session:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


@pytest.fixture
def upstream(monkeypatch):
    """Scripted retrieval: each entry is the log message a call emits ("" = healthy)."""
    script: list[str] = []
    slept: list[float] = []

    async def fake_retrieve(session, question):
        if message := (script.pop(0) if script else ""):
            logging.getLogger("app.services.embedding").warning(message)
            return [], ""
        return [], "ctx"

    async def fake_sleep(seconds):
        slept.append(seconds)

    monkeypatch.setattr(run_eval, "retrieve_rag_context", fake_retrieve)
    monkeypatch.setattr(run_eval, "async_session", _Session)
    monkeypatch.setattr(run_eval.asyncio, "sleep", fake_sleep)
    return script, slept


def _args(pace=0):
    return argparse.Namespace(no_llm=True, temperature=0, pace=pace)


async def test_a_rate_limited_question_is_retried_and_then_counts_normally(upstream):
    script, slept = upstream
    script += ["Embedding API returned HTTP 429"]
    results = await run_eval._run_questions(QUESTIONS[:1], _args(), {})
    assert "unmeasured" not in results[0]
    assert results[0]["context_length"] == 3
    assert slept == [60]


async def test_a_question_that_never_recovers_is_marked_not_scored_as_a_miss(upstream):
    script, _ = upstream
    script += ["API reranker failed, falling back to keyword reranking"] * 3
    results = await run_eval._run_questions(QUESTIONS[:2], _args(), {})
    assert results[0]["unmeasured"].startswith("API reranker failed")
    assert "unmeasured" not in results[1]


async def test_run_stops_early_when_upstream_is_down(upstream):
    script, _ = upstream
    script += ["Embedding API returned HTTP 503"] * 100
    results = await run_eval._run_questions(QUESTIONS, _args(), {})
    assert len(results) == run_eval.MAX_UNMEASURED + 1


async def test_unrelated_warnings_do_not_trigger_a_retry(upstream):
    script, slept = upstream
    script += ["batch embedding failed for 3 queries"]
    await run_eval._run_questions(QUESTIONS[:1], _args(), {})
    assert slept == []


async def test_pace_waits_between_questions_only(upstream):
    _, slept = upstream
    await run_eval._run_questions(QUESTIONS[:3], _args(pace=2), {})
    assert slept == [2, 2]


async def _main_exit(monkeypatch, tmp_path, *, unmeasured: bool, regressed: bool) -> int:
    row = {**QUESTIONS[0], "scores": {}, "timing": {"total_s": 1}, "retrieval_metrics": {"recall@5": 0.1}}
    if unmeasured:
        row["unmeasured"] = "Embedding API returned HTTP 429"

    async def fake_run(*_a, **_k):
        return [row]

    async def noop():
        return None

    monkeypatch.setattr(run_eval, "_run_questions", fake_run)
    monkeypatch.setattr(run_eval, "init_es", noop)
    monkeypatch.setattr(run_eval, "close_es", noop)
    monkeypatch.setattr(run_eval, "generate_report", lambda *a, **k: "")
    monkeypatch.setattr(run_eval, "REPORTS_DIR", tmp_path)
    monkeypatch.setattr(run_eval, "compare_baseline", lambda *a, **k: (["recall@5"] if regressed else [], None))
    monkeypatch.setattr("sys.argv", ["x", "--no-llm", "--baseline", "b.json", "--fail-on-regression"])
    try:
        await run_eval.main()
    except SystemExit as exc:
        return exc.code
    return 0


async def test_exit_codes_tell_not_measured_from_regressed(monkeypatch, tmp_path):
    assert await _main_exit(monkeypatch, tmp_path, unmeasured=True, regressed=True) == run_eval.EXIT_UNMEASURED
    assert await _main_exit(monkeypatch, tmp_path, unmeasured=True, regressed=False) == run_eval.EXIT_UNMEASURED
    assert await _main_exit(monkeypatch, tmp_path, unmeasured=False, regressed=True) == 1
    assert await _main_exit(monkeypatch, tmp_path, unmeasured=False, regressed=False) == 0
