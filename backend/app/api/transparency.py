"""Public transparency endpoints — aggregate numbers anyone may read."""

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.schemas.transparency import VerificationReport
from app.services.transparency import CACHE_TTL, get_verification_report

router = APIRouter(prefix="/transparency", tags=["transparency"])


@router.get("/verification", response_model=VerificationReport)
async def verification_report(
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    """Monthly verbatim-quote and citation-correction rates of served /chat answers.

    Public, no auth, aggregate only. Redis-cached for about an hour when Redis is
    available; computed directly otherwise.
    """
    redis = getattr(request.app.state, "redis", None)
    report = await get_verification_report(db, redis)
    response.headers["Cache-Control"] = f"public, max-age={CACHE_TTL}"
    return report
