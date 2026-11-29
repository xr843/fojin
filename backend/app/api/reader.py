"""阅读器辅助接口：选中一句（或逐段）→ AI 白话释义。"""

from typing import Literal

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.client_ip import get_real_client_ip
from app.core.deps import get_optional_user
from app.core.exceptions import QuotaExceededError, ValidationError
from app.database import get_db
from app.models.user import User
from app.services.vernacular import (
    FREE_DAILY_PARAGRAPH_USER,
    get_vernacular,
)

router = APIRouter(prefix="/reader", tags=["reader"])

# 选文上限与前端 VERNACULAR_MAX_CHARS 保持一致，否则长选区会 422；
# 逐段模式前端按句末标点切成 ≤200 字的块（frontend/src/components/reader/paragraphChunks.ts），同一上限
VERNACULAR_MAX_CHARS = 200
CONTEXT_MAX_CHARS = 200

# 逐段额度用尽时回给前端的机读标记：限流中间件的 429 也是 429，
# 前端靠它分辨「今天用完了，停掉后续请求」与「请求太快，稍后可重试」
PARAGRAPH_QUOTA_CODE = "vernacular_paragraph_quota"


class VernacularRequest(BaseModel):
    text_id: int = Field(..., ge=1)
    sentence: str = Field(..., min_length=1, max_length=VERNACULAR_MAX_CHARS)
    before: str = Field("", max_length=CONTEXT_MAX_CHARS)
    after: str = Field("", max_length=CONTEXT_MAX_CHARS)
    # selection = 划选一句（默认，旧客户端不传）；paragraph = 阅读页逐段对照，单独额度与限流档
    mode: Literal["selection", "paragraph"] = "selection"


class VernacularResponse(BaseModel):
    translation: str
    uncertain: bool
    model: str
    prompt_version: str
    cached: bool
    # 只有 paragraph 模式（para-v2）给：逐句白话，与服务端切出的原文句子一一对应；
    # translation 是它们按序拼接。selection 模式不带这个字段（exclude_none），响应与原来逐字节相同
    sentences: list[str] | None = None


@router.post("/vernacular", response_model=VernacularResponse, response_model_exclude_none=True)
async def vernacular(
    payload: VernacularRequest,
    request: Request,
    user: User | None = Depends(get_optional_user),
    db: AsyncSession = Depends(get_db),
):
    """选文的 AI 白话释义（带标签、仅供参考）。公开接口；缓存未命中时消耗每日额度。

    限流档由查询参数 ``?mode=`` 决定（中间件读不到 JSON 体），所以查询参数一旦给出
    就必须与体里的 mode 一致——否则挂个 ``?mode=paragraph`` 就能让划选走宽松档。"""
    query_mode = request.query_params.get("mode")
    if query_mode is not None and query_mode != payload.mode:
        raise ValidationError("mode 查询参数与请求体不一致")

    redis = getattr(request.app.state, "redis", None)
    identity = f"user:{user.id}" if user else f"ip:{get_real_client_ip(request, default='unknown')}"
    try:
        result = await get_vernacular(
            db,
            text_id=payload.text_id,
            sentence=payload.sentence.strip(),
            before=payload.before,
            after=payload.after,
            redis=redis,
            quota_identity=identity,
            quota_is_authenticated=user is not None,
            mode=payload.mode,
        )
    except QuotaExceededError as exc:
        if payload.mode != "paragraph":
            raise  # 划选模式保持原响应不变
        if user is None:
            msg = f"今日逐段白话额度已用完（{exc.limit} 段/天）。登录后每天 {FREE_DAILY_PARAGRAPH_USER} 段。"
        else:
            msg = f"今日逐段白话额度已用完（{exc.limit} 段/天），明天再来。"
        return JSONResponse(
            status_code=429,
            content={"detail": msg, "code": PARAGRAPH_QUOTA_CODE, "limit": exc.limit},
        )
    return VernacularResponse(**result)
