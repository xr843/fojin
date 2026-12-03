import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager, suppress

import redis.asyncio as aioredis
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app.config import settings
from app.core.auth import create_access_token, decode_token_claims
from app.core.deps import RENEWABLE_STATE_ATTR
from app.core.elasticsearch import close_es, get_es, init_es
from app.core.exceptions import FoJinError, fojin_error_to_http
from app.core.rate_limit import RateLimitMiddleware
from app.core.version import get_deploy_identity
from app.database import engine as async_engine
from app.services.token_renewal import original_issued_at, should_renew

try:
    from app.services.dianjin import get_dianjin_client
    _HAS_DIANJIN = True
except ImportError:
    _HAS_DIANJIN = False

# Lift application loggers to INFO so the ~13 ``logger.info`` calls we
# already place at notable boundaries (auth events, chat phase markers,
# model fallback, attachment parse failures, etc.) actually surface in
# ``docker logs fojin-backend``. Python's root logger defaults to WARNING
# and uvicorn never reconfigures it, so anything under the ``app.*``
# namespace was silently dropped — a chronic diagnostic gap (see
# feedback_log_before_second_guess and the 2026-06-09 T1579 juan-7
# reader-mode incident write-up). Scoped to ``app.*`` to avoid spamming
# logs with INFO from third-party libraries (sqlalchemy, httpx, etc.).
_app_logger = logging.getLogger("app")
_app_logger.setLevel(logging.INFO)
_root_has_handlers = bool(logging.getLogger().handlers)
if _root_has_handlers:
    # Pytest/caplog and any embedding runtime that already configured root
    # logging should receive app.* records through normal propagation.
    _app_logger.propagate = True
elif not _app_logger.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter(
        "%(asctime)s %(levelname)s %(name)s: %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S",
    ))
    _app_logger.addHandler(_h)
    # Don't propagate to root — uvicorn doesn't install a handler there
    # and the lastResort filter would re-drop INFO anyway, but it also
    # avoids duplicate lines if a future change adds a root handler.
    _app_logger.propagate = False
else:
    _app_logger.propagate = False

logger = logging.getLogger(__name__)
from datetime import UTC, datetime

from app.api import (
    admin,
    alignment,
    alignment_review,
    annotations,
    audio,
    auth,
    bookmarks,
    chat,
    citations,
    commentary,
    community,
    dictionary,
    excerpts,
    exports,
    feed,
    feedback,
    history,
    home,
    iiif,
    knowledge_graph,
    notification,
    og,
    opds,
    reader,
    relations,
    research,
    rss,
    search,
    search_unified,
    seo,
    seo_dict,
    seo_history,
    seo_history_people,
    seo_persons,
    share,
    sitemap,
    source_suggestions,
    sources,
    stats,
    study_memory,
    texts,
    transparency,
    urn,
    verification,
    works,
)

try:
    from app.api import dianjin
except ImportError:
    dianjin = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup
    app.state.redis = aioredis.from_url(settings.redis_url, decode_responses=True)
    await init_es()

    # Build the gaiji normalizer once and share across requests. ~10MB
    # in-memory snapshot of 31k CBETA gaiji entries; rebuilt only on
    # backend restart. Failure here is non-fatal — searches degrade
    # gracefully to the pre-1.3c2 path (no gaiji expansion).
    try:
        from app.database import async_session
        from app.services.gaiji import build_normalizer

        async with async_session() as session:
            app.state.gaiji_normalizer = await build_normalizer(session)
    except Exception:
        # Log loudly but do not block startup — search still works,
        # just without gaiji alternates.
        logging.getLogger("app").exception(
            "gaiji normalizer build failed; search will run without gaiji expansion"
        )
        app.state.gaiji_normalizer = None

    # Background loop: keep the cross-canon catalog cache warm so no real user
    # ever pays the ~20-25s cold compute (see app.api.alignment.ALIGNMENT_CATALOG_*).
    from app.api.alignment import catalog_warm_loop

    app.state.catalog_warm_task = asyncio.create_task(catalog_warm_loop(app.state.redis))

    # 经注对读包启动后在后台线程里先装载：带注疏全文的俱舍包约 7 MB，冷装载 ~4s，
    # 不预热的话每次部署后第一个贴俱舍原文的人要多等这 4 秒。不阻塞启动。
    from app.services.commentary import packages as _commentary_packages

    app.state.commentary_warm_task = asyncio.create_task(asyncio.to_thread(_commentary_packages))

    # Same idea for the map's /kg/geo payload: a cold recompute is ~7s (two seq
    # scans of kg_entities + serializing ~65k rows). With HTTP caching now in
    # front of it, organic traffic no longer keeps the Redis key warm, so the
    # first visitor after each TTL lapse would eat it. Warm it off the request path.
    from app.api.knowledge_graph import kg_geo_warm_loop

    app.state.kg_geo_warm_task = asyncio.create_task(kg_geo_warm_loop(app.state.redis))

    yield
    # Shutdown
    for _task_attr in ("catalog_warm_task", "kg_geo_warm_task"):
        warm_task = getattr(app.state, _task_attr, None)
        if warm_task is not None:
            warm_task.cancel()
            # Await the cancellation so it actually completes before the loop closes
            # (otherwise asyncio emits "Task exception was never retrieved" on teardown).
            with suppress(asyncio.CancelledError):
                await warm_task
    if _HAS_DIANJIN:
        await get_dianjin_client().close()
    await app.state.redis.close()
    await close_es()


_API_DESCRIPTION = """\
**FoJin (佛津)** is a Buddhist digital text platform aggregating scriptures,
translations, dictionaries, and scholarly resources from across the world.

## Overview / 概览

| Metric | Value |
|--------|-------|
| Texts / 经文 | 9,200+ across Mahayana, Theravada, Vajrayana traditions |
| Data sources / 数据源 | 500+ curated sources |
| Languages / 语言 | 30+ including Classical Chinese (lzh), Pali, Sanskrit, Tibetan, English |
| Dictionaries / 辞典 | 6 dictionaries, 285,000+ entries |
| AI Q&A / AI 问答 | RAG-powered Buddhist studies assistant |
| Knowledge Graph / 知识图谱 | Entities, relations, and graph traversal |

## Core Features / 核心功能

- **Full-text search** with faceted filtering by dynasty, language, category, and source
- **Content search** across scripture bodies with keyword highlighting
- **Parallel reading** for comparing translations side by side
- **AI chat** with Retrieval-Augmented Generation grounded in canonical texts
- **Knowledge graph** exploring relationships between people, texts, schools, and concepts
- **IIIF manifests** for interoperable image delivery
- **Citation export** in BibTeX, RIS, and Chicago formats
- **RSS & Sitemap** for syndication and SEO

## Data Attribution / 数据致谢

FoJin aggregates data from the following scholarly sources.
All data is used in compliance with its respective license.

| Source | License | Note |
|--------|---------|------|
| **[CBETA 中华电子佛典协会](https://www.cbeta.org/)** | CC BY-NC-SA 3.0 TW | 经文数据由 CBETA 中华电子佛典协会提供 / Buddhist text data provided by CBETA |
| **[SuttaCentral](https://suttacentral.net/)** | CC0 1.0 | Early Buddhist texts and translations |
| **[84000](https://read.84000.co/)** | CC BY-NC-ND 4.0 | Translating the Words of the Buddha |
| **[GRETIL](http://gretil.sub.uni-goettingen.de/)** | Not stated（未查得许可声明） | Goettingen Register of Electronic Texts in Indian Languages |
| **[DILA 法鼓佛教学院](https://www.dila.edu.tw/)** | Various | Buddhist authority databases and dictionaries |
| Other sources | Various | See `/api/sources` for full list with individual licenses |

## Rate Limits / 请求频率限制

| Scope | Limit |
|-------|-------|
| Global / 全局 | 200 requests / minute |
| Search / 搜索 | 60 requests / minute |
| Content search / 全文搜索 | 30 requests / minute |

Exceeding these limits returns HTTP 429. Include an `Authorization` header for higher quotas.

## Authentication / 认证

Most read endpoints are public. Write operations (bookmarks, annotations, chat history)
require a JWT Bearer token obtained via `/api/auth/login`.
"""

_OPENAPI_TAGS = [
    {
        "name": "search",
        "description": "Text search, content search, suggestions, and filters / 经文搜索、全文搜索、搜索建议与筛选项",
    },
    {
        "name": "texts",
        "description": "Buddhist text metadata and juan (scroll) content retrieval / 经文元数据与卷内容读取",
    },
    {
        "name": "dictionary",
        "description": "Buddhist dictionary lookup across 6 dictionaries with 285,000+ entries / 佛学辞典检索（六部辞典，28.5万+词条）",
    },
    {
        "name": "knowledge-graph",
        "description": "Knowledge graph: entities, relations, and graph traversal / 知识图谱：实体、关系与图遍历",
    },
    {
        "name": "chat",
        "description": "AI Q&A powered by RAG over canonical Buddhist texts / AI 问答（基于经文的检索增强生成）",
    },
    {
        "name": "relations",
        "description": "Text relations and parallel reading / 经文关系与平行对读",
    },
    {
        "name": "sources",
        "description": "Data source metadata, statistics, and distribution channels / 数据源信息、统计与发行渠道",
    },
    {
        "name": "citations",
        "description": "Academic citation generation (BibTeX, RIS, Chicago) / 学术引用导出",
    },
    {
        "name": "auth",
        "description": "User authentication and account management / 用户认证与账户管理",
    },
    {
        "name": "bookmarks",
        "description": "Personal bookmarks and collections / 个人书签与收藏",
    },
    {
        "name": "excerpts",
        "description": "Personal passage excerpts with notes (private) / 个人摘录（仅本人可见）",
    },
    {
        "name": "study-memory",
        "description": "What Xiaojin remembers about your study, and your answer preferences (private) / 研读记忆（仅本人可见）",
    },
    {
        "name": "history",
        "description": "Reading history tracking / 阅读历史记录",
    },
    {
        "name": "annotations",
        "description": "Text annotations and highlights / 经文批注与标记",
    },
    {
        "name": "exports",
        "description": "Export sutra texts (TXT/HTML/DOCX/EPUB) and open datasets "
        "(metadata CSV, knowledge graph JSON) / 导出经文（TXT/HTML/DOCX/EPUB）与开放数据集",
    },
    {
        "name": "iiif",
        "description": "IIIF manifests for interoperable image delivery / IIIF 标准图像清单",
    },
    {
        "name": "stats",
        "description": "Platform statistics and timeline data / 平台统计数据与时间线",
    },
    {
        "name": "feed",
        "description": "Activity feed: source updates and academic publications / 动态：数据源更新与学术动态",
    },
    {
        "name": "dianjin",
        "description": "Dianjin (典津) cross-platform ancient text federated search / 典津跨平台古籍联合检索",
    },
    {
        "name": "source-suggestions",
        "description": "Community-submitted data source suggestions / 社区数据源推荐",
    },
    {
        "name": "feedbacks",
        "description": "User feedback submission and management / 用户反馈",
    },
    {
        "name": "notifications",
        "description": "User notification management / 用户通知管理",
    },
    {
        "name": "admin",
        "description": "Admin dashboard and management (requires admin role) / 管理后台（需管理员权限）",
    },
    {
        "name": "sitemap",
        "description": "Dynamic XML sitemap for SEO / SEO 动态站点地图",
    },
    {
        "name": "rss",
        "description": "RSS 2.0 feed for recently added texts / RSS 订阅最新经文",
    },
]

app = FastAPI(
    title="FoJin API — Buddhist Digital Text Platform",
    description=_API_DESCRIPTION,
    version="3.0.0",
    lifespan=lifespan,
    license_info={
        "name": "Apache 2.0",
        "url": "https://www.apache.org/licenses/LICENSE-2.0",
    },
    openapi_tags=_OPENAPI_TAGS,
    docs_url="/docs",
    redoc_url="/redoc",
)

_cors_origins = os.environ.get(
    "CORS_ORIGINS", "http://localhost:3000,http://localhost:5173,http://localhost:5174"
).split(",")

# Order matters: the middleware added LAST is the OUTERMOST. The rate limiter is
# added first so CORS wraps it — otherwise its 429 leaves without
# Access-Control-Allow-Origin, the browser cannot read it or its Retry-After, and
# a cross-origin page (fojin.ai) reports a failure instead of waiting
# (2026-11-22). Wrapped this way, CORS preflights are also answered before they
# reach the limiter and no longer spend the budget.
app.add_middleware(RateLimitMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Accept", "X-Requested-With"],
    # 自定义响应头默认对 JS 不可见；不暴露的话跨源部署下续期头会被静默丢弃。
    expose_headers=["X-Renewed-Token"],
)
# GZip handled by nginx — removed from backend to avoid compressing SSE streams


# SecurityHeadersMiddleware removed in P2-3 cleanup.
# Security headers are set exclusively in frontend/nginx.conf to avoid
# duplicate headers on responses proxied through nginx (which the
# pre-fix audit found arriving as e.g. two X-Frame-Options values).


class RequestLoggingMiddleware(BaseHTTPMiddleware):
    """Log method, path, status code, and duration for every request."""

    async def dispatch(self, request: Request, call_next):
        start = time.perf_counter()
        response: Response = await call_next(request)
        duration_ms = (time.perf_counter() - start) * 1000
        logger.info(
            "%s %s %d %.1fms",
            request.method,
            request.url.path,
            response.status_code,
            duration_ms,
        )
        return response


class LastActiveMiddleware(BaseHTTPMiddleware):
    """Update user.last_active_at with 5-minute throttle."""

    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)

        # Only update for authenticated API requests
        auth_header = request.headers.get("authorization", "")
        if not auth_header.startswith("Bearer ") or not request.url.path.startswith("/api/"):
            return response

        try:
            from app.core.auth import verify_token
            token = auth_header[7:]
            result = verify_token(token)
            if result is None:
                return response
            user_id, _pwd_v = result

            redis_client = getattr(request.app.state, "redis", None)
            if redis_client is None:
                return response

            # 5-minute throttle via Redis
            key = f"last_active:{user_id}"
            if await redis_client.set(key, "1", nx=True, ex=300):
                from datetime import datetime

                from sqlalchemy import update

                from app.database import async_session
                from app.models.user import User

                async with async_session() as session:
                    await session.execute(
                        update(User)
                        .where(User.id == user_id)
                        .values(last_active_at=datetime.now(UTC))
                    )
                    await session.commit()
        except Exception:
            pass  # Never break request flow for activity tracking

        return response


RENEWED_TOKEN_HEADER = "X-Renewed-Token"


class TokenRenewalMiddleware(BaseHTTPMiddleware):
    """Hand back a fresh token when the current one is past its half-life.

    An 8-hour JWT with no refresh means a returning reader is silently demoted
    to a guest — quota drops from 200/day to an IP-shared 10/day and their
    conversation stops being saved to their account, with nothing said. Sliding
    renewal keeps an *active* session alive without a refresh-token store; idle
    tokens still age out.

    Only acts on requests that actually authenticated: the auth dependency sets
    ``RENEWABLE_STATE_ATTR`` after its ``password_version`` check, so a token
    whose session the user revoked (by changing their password) is never
    renewed. Deciding from the signature alone here would have re-armed exactly
    the sessions revocation exists to kill.

    Failures are swallowed. A missed renewal costs the reader nothing today —
    the token is still valid, that is the precondition for renewing at all — so
    it must never turn a working response into an error.
    """

    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        renewable = getattr(request.state, RENEWABLE_STATE_ATTR, None)
        if renewable is None:
            return response
        try:
            token, user_id, pwd_v = renewable
            claims = decode_token_claims(token)
            if claims is None:
                return response
            now = datetime.now(UTC)
            if not should_renew(
                claims,
                now=now,
                expire_minutes=settings.jwt_expire_minutes,
                absolute_max_days=settings.jwt_absolute_max_days,
            ):
                return response
            began = original_issued_at(claims, expire_minutes=settings.jwt_expire_minutes)
            response.headers[RENEWED_TOKEN_HEADER] = create_access_token(
                user_id, pwd_v, original_issued_at=began
            )
        except Exception:
            logging.getLogger("app.auth").warning("token renewal skipped", exc_info=True)
        return response


app.add_middleware(RequestLoggingMiddleware)
app.add_middleware(LastActiveMiddleware)
app.add_middleware(TokenRenewalMiddleware)


@app.exception_handler(FoJinError)
async def fojin_error_handler(request: Request, exc: FoJinError):
    http_exc = fojin_error_to_http(exc)
    return JSONResponse(
        status_code=http_exc.status_code,
        content={"detail": http_exc.detail},
    )


# Detailed 422 logger so silent client/server schema drift surfaces in
# backend logs instead of being swallowed into a generic "请求失败，请重试"
# in the frontend. The default RequestValidationError response body
# already carries the failing fields; this handler just teaches the
# server to also log them so we can grep without a browser dev-tools
# session. Kept intentionally lightweight — body content is summarised
# (len/type only) so we never leak user-typed text into the log.
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError


@app.exception_handler(RequestValidationError)
async def request_validation_logger(request: Request, exc: RequestValidationError):
    safe_errors = []
    for err in exc.errors():
        safe = {"loc": err.get("loc"), "type": err.get("type"), "msg": err.get("msg")}
        ctx = err.get("ctx")
        if isinstance(ctx, dict):
            # Pydantic stuffs raw exception instances (e.g. password
            # validator's ValueError) into ctx — they aren't JSON-safe
            # and the keys are noise for diagnosis. Only keep the numeric
            # constraint values we actually want to log.
            safe["ctx"] = {k: v for k, v in ctx.items() if k in {"max_length", "min_length", "limit"}}
        inp = err.get("input")
        if isinstance(inp, str):
            safe["input_len"] = len(inp)
        elif inp is not None:
            safe["input_type"] = type(inp).__name__
        safe_errors.append(safe)
    logger.warning(
        "422 validation_error path=%s method=%s errors=%s",
        request.url.path, request.method, safe_errors,
    )
    # Mirror FastAPI's default response body shape so the frontend's
    # existing 422 parsing keeps working. `jsonable_encoder` handles the
    # un-JSON-able ctx.error (ValueError instances from custom field
    # validators) the same way the default handler does.
    return JSONResponse(status_code=422, content={"detail": jsonable_encoder(exc.errors())})


# Phase 1 routers
app.include_router(auth.router, prefix="/api")
app.include_router(search.router, prefix="/api")
app.include_router(search_unified.router, prefix="/api")
app.include_router(texts.router, prefix="/api")
app.include_router(bookmarks.router, prefix="/api")
app.include_router(excerpts.router, prefix="/api")
app.include_router(study_memory.router, prefix="/api")
app.include_router(history.router, prefix="/api")

# Phase 2 routers
app.include_router(sources.router, prefix="/api")
app.include_router(relations.router, prefix="/api")
app.include_router(knowledge_graph.router, prefix="/api")
app.include_router(iiif.router, prefix="/api")
app.include_router(alignment.router, prefix="/api")
app.include_router(audio.router, prefix="/api")

# Phase 3 routers
app.include_router(chat.router, prefix="/api")
app.include_router(research.router, prefix="/api")
app.include_router(home.router, prefix="/api")
app.include_router(share.router, prefix="/api")
app.include_router(og.router, prefix="/api")
app.include_router(annotations.router, prefix="/api")

# Dictionary
app.include_router(dictionary.router, prefix="/api")

# Works (FRBR work spine) — read-only
app.include_router(works.router, prefix="/api")

# Citations
app.include_router(citations.router, prefix="/api")

# OPDS catalogue — e-book readers browse and download EPUB
app.include_router(opds.router, prefix="/api")

# URN resolver — stable text references
app.include_router(urn.router, prefix="/api")

# Quote verification — open-world verbatim check (AI-facing)
app.include_router(verification.router, prefix="/api")

# AI 问答核对率报告 — public monthly aggregates of chat_answer_diagnostics
app.include_router(transparency.router, prefix="/api")

# Commentary lookup — 一段经文，历代各家怎么注
app.include_router(commentary.router, prefix="/api")
app.include_router(community.router, prefix="/api")

# Phase 4 routers
# Off by default — see settings.enable_open_data_exports.
if settings.enable_open_data_exports:
    app.include_router(exports.router, prefix="/api")

# Dianjin (典津) cross-platform search — optional module
if dianjin is not None:
    app.include_router(dianjin.router, prefix="/api")

# Stats (dashboard + timeline)
app.include_router(stats.router, prefix="/api")

# Feed (source updates + academic publications)
app.include_router(feed.router, prefix="/api")

# Source suggestions (public)
app.include_router(source_suggestions.router, prefix="/api")

# Feedback
app.include_router(feedback.router, prefix="/api")
app.include_router(reader.router, prefix="/api")

# Admin dashboard
app.include_router(admin.router, prefix="/api")
app.include_router(alignment_review.router, prefix="/api")

# Notifications
app.include_router(notification.router, prefix="/api")

# SEO: sitemap at root (no /api prefix)
app.include_router(sitemap.router)

# SEO: RSS feed at root (no /api prefix)
app.include_router(rss.router)

# SEO: per-text HTML with injected meta tags (intercepts /texts/{id}
# and /texts/{id}/read so Google's no-JS crawler sees real titles
# instead of the homepage default).
app.include_router(seo.router)

# SEO: per-person SSR landing pages (43k+ KG person entities, previously
# invisible to search engines).
app.include_router(seo_persons.router)

# SEO: per-dictionary-headword SSR landing pages (~300k unique headwords
# across 700k+ entries).
app.include_router(seo_dict.router)

# SEO / share cards for /history（中国佛教史长卷）: per ?p= / ?e= / ?r= / ?tour= og:* so a shared
# person or event isn't carded as the homepage.
app.include_router(seo_history.router)
app.include_router(seo_history_people.router)  # /history/people/{DILA 编号}：长卷人物的可收录独立页


# Observability: instrument HTTP metrics and mount /metrics (network-internal;
# see app/core/metrics.py for the exposure model — nginx must not proxy it).
from app.core.metrics import setup_metrics

setup_metrics(app, enabled=settings.metrics_enabled)


@app.get("/api/health")
async def health(request: Request):
    components: dict[str, str] = {}

    # Check Redis
    try:
        redis_client = getattr(request.app.state, "redis", None)
        if redis_client:
            await redis_client.ping()
            components["redis"] = "ok"
        else:
            components["redis"] = "not_configured"
    except (ConnectionError, OSError, Exception) as e:
        logger.warning("Health check: Redis error: %s", e)
        components["redis"] = "error"

    # Check PostgreSQL
    try:
        from sqlalchemy import text as sa_text
        async with async_engine.connect() as conn:
            await conn.execute(sa_text("SELECT 1"))
        components["postgresql"] = "ok"
    except (ConnectionError, OSError, Exception) as e:
        logger.warning("Health check: PostgreSQL error: %s", e)
        components["postgresql"] = "error"

    # Check Elasticsearch
    try:
        es = get_es()
        if es:
            await es.ping()
            components["elasticsearch"] = "ok"
        else:
            components["elasticsearch"] = "not_configured"
    except (ConnectionError, OSError, Exception) as e:
        logger.warning("Health check: Elasticsearch error: %s", e)
        components["elasticsearch"] = "error"

    all_ok = all(v == "ok" for v in components.values())
    status = "ok" if all_ok else "degraded"
    return {"status": status, **components, "version": get_deploy_identity()}


@app.get("/api/version")
async def version():
    return get_deploy_identity()
