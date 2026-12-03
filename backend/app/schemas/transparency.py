"""Schemas for the public verifiability report (GET /api/transparency/verification).

Aggregate counts only — nothing per answer, per question or per user.
Definitions live in ``app.services.transparency`` (module docstring).
"""

from pydantic import BaseModel

__all__ = ["VerificationMetrics", "VerificationMonth", "VerificationReport"]


class VerificationMetrics(BaseModel):
    answers: int
    answers_with_citations: int
    # Citations the model wrote = still in the served answer + removed by the guard.
    citations_written: int
    # Citations the guard removed or whose fascicle it corrected.
    citations_corrected: int
    citation_correction_rate: float | None
    # Answers whose quote count was recorded (NULL before migration 0171).
    answers_quote_measured: int
    # Quotes the verifier compared against the cited source = verbatim + downgraded.
    quotes_examined: int
    quotes_verbatim: int
    # Not verbatim in the source → quote marks removed before serving.
    quotes_downgraded: int
    verbatim_rate: float | None
    small_sample: bool


class VerificationMonth(VerificationMetrics):
    month: str  # "YYYY-MM", Asia/Shanghai calendar month
    partial: bool  # the current, still-running month


class VerificationReport(BaseModel):
    generated_at: str
    timezone: str
    small_sample_threshold: int
    months: list[VerificationMonth]
    totals: VerificationMetrics
