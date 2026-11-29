"""Redis sliding window rate limiter middleware."""

import logging
import time

import redis.exceptions as redis_exc
from fastapi import Request, Response
from starlette.middleware.base import BaseHTTPMiddleware

from app.config import settings
from app.core.client_ip import get_real_client_ip

logger = logging.getLogger(__name__)

# Stricter rate limits for sensitive/expensive endpoints (requests per minute)
STRICT_PATHS: dict[str, int] = {
    "/api/auth/login": settings.rate_limit_login,
    "/api/auth/register": settings.rate_limit_register,
    "/api/auth/change-password": 5,
    # Same class as change-password: it bumps password_version, invalidating
    # every token the account holds. Nobody signs out of everywhere six times a
    # minute, and the default 200/min bucket is no bucket at all here.
    "/api/auth/logout-all": 5,
    # 忘记密码：申请会写进管理员收件箱，重置接口要挡令牌爆破（令牌 256 位，挡的是噪声）。
    "/api/auth/reset-request": 3,
    "/api/auth/reset-password": 10,
    "/api/auth/sms/send-code": settings.rate_limit_sms_send,
    "/api/auth/sms/login": settings.rate_limit_sms_verify,
    "/api/search": 60,
    "/api/search/content": 30,
    # Paid-inference endpoints (embedding / LLM on the platform key).
    "/api/search/semantic": settings.rate_limit_semantic,
    "/api/research/query": settings.rate_limit_research,
    "/api/alignment/ai-diff": settings.rate_limit_ai_diff,
    "/api/reader/vernacular": settings.rate_limit_vernacular,
    # Open-world quote verification — ES phrase search + fascicle reads per
    # call; the hosted MCP endpoint fronts it with its own per-client window.
    "/api/verify/quote": settings.rate_limit_verify_quote,
    # Human-facing claim check and its result image: whole text + up to 8
    # clauses per call. The image recomputes the verdict server-side (never
    # trusts a verdict in the URL), so it costs the same.
    "/api/verify/claim": settings.rate_limit_verify_claim,
    "/api/og/verify": settings.rate_limit_verify_claim,
    # fojin.ai 首页逐句核对：一次最多 8 句，每句同 /claim 的开销。
    "/api/verify/trace": settings.rate_limit_verify_trace,
    # 经注对读：包常驻内存，单次查询只是子串定位——比核验便宜，
    # 但仍是全文检索，别落进 200/min 的默认桶。
    "/api/commentary/passage": settings.rate_limit_commentary,
    # Chat / AI Q&A — the most expensive endpoint (platform-key RAG embedding +
    # streaming LLM + a held DB pool slot), previously left at the loose
    # default. Exact-path map (STRICT_PATHS.get(path)), so both routes are
    # listed; each gets its own per-IP window at the same limit (production
    # traffic is effectively all /stream).
    "/api/chat": settings.rate_limit_chat,
    "/api/chat/stream": settings.rate_limit_chat,
    # Unauthenticated 10 MB upload that lands on host disk and is never
    # garbage-collected. At the loose default this was ~2 GB/min/IP of
    # permanent writes, plus the CPU of parsing each one.
    "/api/chat/attachments": settings.rate_limit_attachment_upload,
    # 开发者微信二维码（fojin平台交流群邀请）：只有名单内用户取得到，但每次都读文件；
    # 正常人一次展开取一次，10 次/分钟足够，防止名单内账号被拿来高频刷。
    "/api/community/invite/qr": 10,
}


# Prefix-matched limits for parameterised paths; one shared window per prefix,
# so /download/1.epub and /download/2.epub draw on the same budget.
STRICT_PREFIXES: dict[str, int] = {
    "/api/opds/download/": settings.rate_limit_opds_download,
}

# 同一路径按查询参数另立一档（独立窗口）。逐段白话与划选白话共用 /api/reader/vernacular，
# 但前者一屏就要好几次调用；mode 在 JSON 体里，中间件读不到，所以前端同时带 ?mode=paragraph，
# 接口层再校验两处一致（不一致 422），防止有人挂个查询参数把划选也换成宽松档。
STRICT_QUERY_VARIANTS: dict[str, tuple[str, str, int]] = {
    "/api/reader/vernacular": ("mode", "paragraph", settings.rate_limit_vernacular_paragraph),
}


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Global rate limit middleware based on client IP."""

    async def dispatch(self, request: Request, call_next):
        redis_client = getattr(request.app.state, "redis", None)
        if not redis_client:
            return await call_next(request)

        # Internal callers — the hosted fojin-mcp container, compose
        # healthchecks — reach this port over the docker network or loopback.
        # The only public path is nginx, and nginx always appends
        # X-Forwarded-For, so a request without that header cannot have come
        # from the internet. Per-IP limiting such traffic is worse than
        # useless: every internal caller shares one 172.x address, so all
        # fojin-mcp users would burn a single /api/search/semantic budget.
        if "x-forwarded-for" not in request.headers:
            return await call_next(request)

        # Behind Nginx reverse proxy, request.client.host is always the
        # internal Docker IP. Use the shared helper to extract the real
        # client IP from X-Forwarded-For — taking the LAST entry, since
        # nginx's $proxy_add_x_forwarded_for appends the trusted on-the-wire
        # IP to any client-supplied value. Taking the first entry would
        # let clients forge their source IP and bypass rate limiting.
        client_ip = get_real_client_ip(request, default="unknown")
        path = request.url.path
        minute_window = int(time.time()) // 60

        # Determine rate limit for this path
        strict_limit = STRICT_PATHS.get(path)
        strict_key = path
        if strict_limit is None:
            for prefix, limit in STRICT_PREFIXES.items():
                if path.startswith(prefix):
                    strict_limit, strict_key = limit, prefix
                    break
        variant = STRICT_QUERY_VARIANTS.get(path)
        if variant is not None and request.query_params.get(variant[0]) == variant[1]:
            strict_limit, strict_key = variant[2], f"{path}?{variant[0]}={variant[1]}"
        rate_limit = strict_limit if strict_limit is not None else settings.rate_limit_default

        # Use path-specific key for strict paths to avoid sharing budget
        if strict_limit is not None:
            window_key = f"ratelimit:{client_ip}:{strict_key}:{minute_window}"
        else:
            window_key = f"ratelimit:{client_ip}:{minute_window}"

        try:
            current = await redis_client.incr(window_key)
            if current == 1:
                await redis_client.expire(window_key, 120)  # 2 min TTL

            if current > rate_limit:
                return Response(
                    content='{"detail":"请求频率超限，请稍后再试"}',
                    status_code=429,
                    media_type="application/json",
                    headers={"Retry-After": "60"},
                )
        except (redis_exc.ConnectionError, redis_exc.TimeoutError, redis_exc.RedisError):
            logger.warning("Redis rate-limit check failed, allowing request", exc_info=True)

        response = await call_next(request)
        return response
