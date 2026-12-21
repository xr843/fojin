"""Server-side meta tag injection for SPA routes that need real SEO.

Google's standard crawler does not execute JavaScript, so the React-side
``react-helmet-async`` titles set by ``TextReaderPage`` and friends never
reach the search index. Every text URL ends up advertising the homepage
``<title>`` and ``<meta description>``, which is why GSC reports near-zero
impressions for content queries (sutra names, translator names, CBETA IDs).

This module intercepts a small allowlist of high-value routes — currently
just ``/texts/{id}`` and ``/texts/{id}/read`` — fetches the actual built
``index.html`` from the frontend nginx container, replaces the head meta
tags with text-specific values, and returns the patched HTML. The React
bundle still mounts in the user's browser exactly as before; this only
changes what crawlers (and link-preview bots) see.

The frontend ``index.html`` is cached for 2 seconds so a frontend redeploy
is picked up within seconds without restarting the backend.
"""

import json
import logging
import re
import time

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.xml_parser import is_front_matter
from app.database import get_db
from app.models.chat import SharedQA
from app.models.text import TextContent
from app.services.content import get_juan_prefaces
from app.services.seo_lang import (
    LANG_SHELL_SUFFIX,
    SeoLang,
    hreflang_tags,
    html_lang,
    lang_url,
    localize_title,
    og_locale,
    resolve_lang,
)
from app.services.text import get_text_by_id
from app.services.text_reflow import reflow

logger = logging.getLogger(__name__)

router = APIRouter(tags=["seo"])

# Inside the docker compose network, the nginx-served frontend is reachable
# at this hostname. The backend container has no filesystem access to the
# built dist/, so it has to fetch the entry HTML over HTTP.
_FRONTEND_INDEX_URL = "http://frontend/index.html"
# 只为同一瞬间的大量请求共用一次读取（内网取一个小文件）。不能久：前端更新后，旧模板引用的代码块
# 已不在服务器上，新访客会看到「此页面加载出错」；原为 60 秒，自动刷新一次拿到的还是旧模板（2026-12-21）。
_INDEX_HTML_CACHE_TTL = 2.0  # seconds
# Keyed by shell suffix ("" / ".zh-Hant" / ".en") → (fetched_at, html).
_index_html_cache: dict[str, tuple[float, str]] = {}

_TITLE_RE = re.compile(r"<title>[^<]*</title>", re.IGNORECASE)
_DESCRIPTION_RE = re.compile(
    r'<meta\s+name="description"\s+content="[^"]*"\s*/?>',
    re.IGNORECASE,
)
_CANONICAL_RE = re.compile(
    r'<link\s+rel="canonical"\s+href="[^"]*"\s*/?>',
    re.IGNORECASE,
)
_ROBOTS_RE = re.compile(
    r'<meta\s+name="robots"\s+content="[^"]*"\s*/?>',
    re.IGNORECASE,
)
_HEAD_CLOSE_RE = re.compile(r"</head>", re.IGNORECASE)
_HTML_LANG_RE = re.compile(r'<html\s+lang="[^"]*"', re.IGNORECASE)
_OG_LOCALE_RE = re.compile(r'<meta\s+property="og:locale"\s+content="[^"]*"\s*/?>', re.IGNORECASE)
_ROOT_DIV_RE = re.compile(r'<div\s+id="root"\s*></div>', re.IGNORECASE)

# Open Graph / Twitter equivalents of the three tags above. Without these the
# injected page keeps the SPA template's homepage og:* values, so *sharing any
# text or shared-QA link posts a card advertising the homepage* — wrong title,
# and an og:url that sends the reader to `/` instead of the thing being shared.
_OG_TITLE_RE = re.compile(r'<meta\s+property="og:title"\s+content="[^"]*"\s*/?>', re.IGNORECASE)
_OG_DESCRIPTION_RE = re.compile(r'<meta\s+property="og:description"\s+content="[^"]*"\s*/?>', re.IGNORECASE)
_OG_URL_RE = re.compile(r'<meta\s+property="og:url"\s+content="[^"]*"\s*/?>', re.IGNORECASE)
_TW_TITLE_RE = re.compile(r'<meta\s+name="twitter:title"\s+content="[^"]*"\s*/?>', re.IGNORECASE)
_TW_DESCRIPTION_RE = re.compile(r'<meta\s+name="twitter:description"\s+content="[^"]*"\s*/?>', re.IGNORECASE)

# Cap on how much text we inject into the SEO HTML body. Googlebot weighs the
# *first* ~2000 chars heaviest; injecting much more than this hits diminishing
# returns and inflates page weight for real users (the SEO block is rendered
# next to #root, hidden by CSS from browsers that run the app).
_SEO_BODY_CHAR_LIMIT = 1200
# 分卷页可收录后，书名页要链到每一卷（《大般若經》一册 200 卷）
_SEO_JUAN_LIST_LIMIT = 300


def _escape_meta_value(value: str) -> str:
    """Escape characters that would break out of an HTML attribute value.

    The backslash is escaped for a second, non-obvious reason: these values are
    spliced into the shell via ``re.sub``, whose *replacement template* itself
    interprets escape sequences. Without this, ``\\074`` would survive this
    function untouched and re-materialise as ``<`` after substitution. The
    call sites now use callable replacements (which disable template parsing
    entirely), so this is defence in depth against that being undone.

    ``&`` must stay first so the entities emitted below aren't double-escaped.
    """
    return (
        value.replace("&", "&amp;")
        .replace("\\", "&#92;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("'", "&#39;")
    )


def public_base_url(request: Request) -> str:
    """Base URL as the *outside world* sees it, i.e. with the real scheme.

    ``request.base_url`` reports the scheme of the connection uvicorn actually
    accepted. Behind our nginx hop that is always ``http``, so every URL built
    from it went out as ``http://`` — og:url, the JSON-LD ``url``, and every
    breadcrumb item. Cloudflare's Automatic HTTPS Rewrites then silently
    patched only the ``href``-bearing ``<link rel="canonical">``, leaving the
    page self-contradictory: canonical said https, og:url said http, and the
    sitemap (which hardcodes https) disagreed with both.

    nginx sets ``X-Forwarded-Proto`` with ``proxy_set_header``, which
    OVERWRITES any client-supplied value, so unlike ``X-Forwarded-For`` (which
    is *appended* to — see backend/entrypoint.sh for why we deliberately do not
    run uvicorn with ``--proxy-headers``) this header cannot be spoofed through
    the proxy and is safe to trust. Values other than http/https are ignored.
    """
    base = str(request.base_url).rstrip("/")
    forwarded = request.headers.get("x-forwarded-proto", "")
    scheme = forwarded.split(",")[0].strip().lower()
    if scheme in ("http", "https"):
        base = re.sub(r"^https?://", f"{scheme}://", base, count=1)
    return base


def _sub_literal(pattern: re.Pattern[str], replacement: str, html: str, *, count: int = 1) -> str:
    """``pattern.sub`` that treats ``replacement`` as a literal string.

    Passing a plain string to ``re.sub`` makes it a *replacement template*:
    ``\\1`` is a group reference (and raises ``re.error`` when the pattern has
    no such group), and ``\\074`` is an octal character escape that runs
    *after* our HTML escaping. Since every replacement here embeds
    user-controlled text, a callable — which ``re`` never parses — is the
    only safe form.
    """
    return pattern.sub(lambda _match: replacement, html, count=count)


async def _fetch_index_html(suffix: str = "") -> str:
    """Fetch the built index{suffix}.html from the frontend container with TTL caching.

    ``suffix`` selects the per-language shell the frontend build emits
    (``.zh-Hant`` / ``.en``). Behind the real frontend nginx a missing variant
    never 404s — its ``@spa`` fallback answers 200 with the simplified shell —
    so the page degrades to zh copy rather than failing. The 404 branch below
    only matters for a plain static file server.
    """
    now = time.monotonic()
    hit = _index_html_cache.get(suffix)
    if hit is not None and now - hit[0] < _INDEX_HTML_CACHE_TTL:
        return hit[1]

    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(f"http://frontend/index{suffix}.html")
            if suffix and resp.status_code == 404:
                resp = await client.get(_FRONTEND_INDEX_URL)
            resp.raise_for_status()
            html = resp.text
    except httpx.HTTPError as e:
        # 前端容器正在重建：用上一份顶着，不续期，下次请求再试
        if hit is None:
            raise
        logger.warning("Failed to refresh frontend index.html, serving the previous one: %s", e)
        return hit[1]

    _index_html_cache[suffix] = (now, html)
    return html


def _inject_meta(
    html: str,
    title: str,
    description: str,
    canonical_url: str,
    robots: str = "index, follow",
    *,
    lang: SeoLang = "zh",
    hreflang: str | None = None,
) -> str:
    """Replace title / description / canonical / robots **and the og:* + twitter:* mirrors**.

    Also stamps ``<html lang>`` / ``og:locale`` for ``lang`` and, when given,
    inserts the ``hreflang`` alternates before ``</head>``.

    The Open Graph tags matter as much as ``<title>`` here: they are what a
    WeChat or Twitter share card renders. Leaving the template's values in
    place meant every shared text — and every shared QA, which is the entire
    point of ``/share/qa/{id}`` — posted a card titled after the homepage,
    with an ``og:url`` pointing at ``/`` rather than the thing being shared.

    ``og:image`` is deliberately NOT touched: there is no per-text image, so
    the site-wide share card is the correct asset.

    If a canonical link is missing entirely (the default for the React SPA
    template), we add it just before the closing </head> tag.
    """
    safe_title = _escape_meta_value(title)
    safe_desc = _escape_meta_value(description)
    safe_canonical = _escape_meta_value(canonical_url)
    safe_robots = _escape_meta_value(robots)

    new_html = _sub_literal(_TITLE_RE, f"<title>{safe_title}</title>", html)
    new_html = _sub_literal(
        _DESCRIPTION_RE,
        f'<meta name="description" content="{safe_desc}" />',
        new_html,
    )
    new_html = _sub_literal(
        _ROBOTS_RE,
        f'<meta name="robots" content="{safe_robots}" />',
        new_html,
    )
    for pattern, replacement in (
        (_OG_TITLE_RE, f'<meta property="og:title" content="{safe_title}" />'),
        (_OG_DESCRIPTION_RE, f'<meta property="og:description" content="{safe_desc}" />'),
        (_OG_URL_RE, f'<meta property="og:url" content="{safe_canonical}" />'),
        (_TW_TITLE_RE, f'<meta name="twitter:title" content="{safe_title}" />'),
        (_TW_DESCRIPTION_RE, f'<meta name="twitter:description" content="{safe_desc}" />'),
    ):
        new_html = _sub_literal(pattern, replacement, new_html)
    canonical_tag = f'<link rel="canonical" href="{safe_canonical}" />'
    if _CANONICAL_RE.search(new_html):
        new_html = _sub_literal(_CANONICAL_RE, canonical_tag, new_html)
    else:
        new_html = _sub_literal(_HEAD_CLOSE_RE, f"  {canonical_tag}\n  </head>", new_html)
    new_html = _sub_literal(_HTML_LANG_RE, f'<html lang="{html_lang(lang)}"', new_html)
    new_html = _sub_literal(_OG_LOCALE_RE, f'<meta property="og:locale" content="{og_locale(lang)}" />', new_html)
    if hreflang:
        new_html = _sub_literal(_HEAD_CLOSE_RE, f"  {hreflang}\n  </head>", new_html)
    return new_html


# Crawler-facing copy for the text detail page, per UI language. The ``read``
# route is noindex and stays zh-only, so only ``detail`` consults this table.
_TEXT_COPY: dict[str, dict[str, str]] = {
    "zh": {
        "by": "{t}译",
        "tail": " — 佛津 FoJin",
        "sep": "，",
        "desc_tail": (
            "。佛津 FoJin 数字佛典平台提供全文阅读、平行对照、AI 智能问答与原典引用。"
            "汉传、藏传、南传、梵文、巴利文多语种佛教文献聚合检索。"
        ),
        "crumb_home": "佛津 FoJin",
        "crumb": "佛典阅读",
        "toc": "卷目录",
        "juan": "第 {n} 卷",
        "total": "…共 {n} 卷",
        "read": "阅读全文 »",
        "browse": "浏览全部佛典",
    },
    "zh-Hant": {
        "by": "{t}譯",
        "tail": " — 佛津 FoJin",
        "sep": "，",
        "desc_tail": (
            "。佛津 FoJin 數位佛典平台提供全文閱讀、平行對照、AI 智慧問答與原典引用。"
            "漢傳、藏傳、南傳、梵文、巴利文多語種佛教文獻聚合檢索。"
        ),
        "crumb_home": "佛津 FoJin",
        "crumb": "佛典閱讀",
        "toc": "卷目錄",
        "juan": "第 {n} 卷",
        "total": "…共 {n} 卷",
        "read": "閱讀全文 »",
        "browse": "瀏覽全部佛典",
    },
    "en": {
        "by": "trans. {t}",
        "tail": " — FoJin",
        "sep": ", ",
        "desc_tail": (
            ". Read the full text on FoJin, with parallel passages, AI Q&A that cites the original canon, "
            "and cross-canon search across Chinese, Tibetan, Pali and Sanskrit sources."
        ),
        "crumb_home": "FoJin",
        "crumb": "Texts",
        "toc": "Fascicles",
        "juan": "Fascicle {n}",
        "total": "…{n} fascicles in total",
        "read": "Read the full text »",
        "browse": "Browse all texts",
    },
}


# 题署末字已经说明了这个人做了什么（「通潤箋」「智旭述」），再接一个「译」就错了。
_ROLE_TAIL_RE = re.compile(r"[譯译撰述編编集錄录著輯辑註注記记解說说釋释纂造疏訂订校箋笺頌颂作鈔钞閱阅序刊）)]$")
_TRANSLATED_TAIL_RE = re.compile(r"[譯译]$")


def _byline(translator: str, lang: SeoLang) -> str:
    """题署 → 页面上的一句。「鳩摩羅什」→「鳩摩羅什译」；「通潤箋」原样。"""
    if lang == "en":
        return _TEXT_COPY["en"]["by"].format(t=translator) if not _is_authored(translator) else translator
    return translator if _ROLE_TAIL_RE.search(translator) else _TEXT_COPY[lang]["by"].format(t=translator)


def _is_authored(translator: str) -> bool:
    """题署写明是著述、注疏、编集，而不是翻译。"""
    return bool(_ROLE_TAIL_RE.search(translator)) and not _TRANSLATED_TAIL_RE.search(translator)


def _build_text_meta(text, request: Request, *, route: str, lang: SeoLang = "zh") -> tuple[str, str, str]:
    """Compose the per-text title, description, and canonical URL.

    ``route`` is either ``"detail"`` (``/texts/{id}``) or ``"read"``
    (``/texts/{id}/read``); the canonical is always self-referencing for the
    requested URL to avoid the bot/browser canonical mismatch that previously
    existed (the prerender Worker pointed ``/texts/{id}`` at itself, while
    this module pointed it at ``/read``).

    ``lang`` only matters for ``detail``; callers pass ``"zh"`` for ``read``.
    """
    copy = _TEXT_COPY[lang]
    title_zh = localize_title(text.title_zh or "佛典", lang)
    translator = (text.translator or "").strip()
    dynasty = (text.dynasty or "").strip()
    cbeta_id = (text.cbeta_id or "").strip()

    title_parts = [f"《{title_zh}》"]
    if translator:
        title_parts.append(" " + _byline(translator, lang))
    if route == "read":
        title_parts.append(" — 在线全文阅读 | 佛津 FoJin")
    else:
        title_parts.append(copy["tail"])
    title = "".join(title_parts)

    desc_parts = [f"《{title_zh}》"]
    meta_bits = []
    if dynasty:
        meta_bits.append(dynasty)
    if translator:
        meta_bits.append(_byline(translator, lang))
    if cbeta_id:
        meta_bits.append(f"CBETA {cbeta_id}")
    if meta_bits:
        desc_parts.append(copy["sep"] + copy["sep"].join(meta_bits))
    desc_parts.append(copy["desc_tail"])
    description = "".join(desc_parts)

    base = public_base_url(request)
    # base_url comes from the inbound request — under cloudflare/nginx the
    # forwarded scheme/host should already be set on the request.
    if route == "read":
        canonical = f"{base}/texts/{text.id}/read"
    else:
        canonical = lang_url(base, f"/texts/{text.id}", lang)
    return title, description, canonical


async def _serve_text_seo_html(
    text_id: int,
    request: Request,
    db: AsyncSession,
    *,
    route: str,
    robots: str = "index, follow",
) -> HTMLResponse:
    text = await get_text_by_id(db, text_id)
    if text is None:
        raise HTTPException(status_code=404, detail="text not found")
    # Only the indexable detail page has language variants; /read is noindex.
    lang: SeoLang = resolve_lang(request) if route == "detail" else "zh"
    try:
        html = await _fetch_index_html(LANG_SHELL_SUFFIX[lang])
    except httpx.HTTPError as e:
        logger.warning("Failed to fetch frontend index.html: %s", e)
        # Fall back to a minimal HTML so the bot still gets correct meta;
        # the user's browser would fail anyway since the bundle refs are
        # missing — but bots don't care about JS.
        title, description, canonical = _build_text_meta(text, request, route=route, lang=lang)
        fallback = (
            f'<!doctype html><html lang="{html_lang(lang)}"><head>'
            f"<title>{_escape_meta_value(title)}</title>"
            f'<meta name="description" content="{_escape_meta_value(description)}" />'
            f'<meta name="robots" content="{_escape_meta_value(robots)}" />'
            f'<link rel="canonical" href="{_escape_meta_value(canonical)}" />'
            "</head><body></body></html>"
        )
        return HTMLResponse(content=fallback, status_code=200)

    title, description, canonical = _build_text_meta(text, request, route=route, lang=lang)
    base_url = public_base_url(request)
    hreflang = hreflang_tags(base_url, f"/texts/{text.id}") if route == "detail" else None
    patched = _inject_meta(html, title, description, canonical, robots=robots, lang=lang, hreflang=hreflang)
    patched = _inject_text_jsonld(patched, _build_text_jsonld(text, canonical_url=canonical))

    # Detail route is the indexable surface — give Googlebot a real body.
    # Reader route stays a SPA shell (it's noindex anyway).
    if route == "detail":
        patched = _inject_text_jsonld(
            patched, _build_breadcrumb_jsonld(text, canonical_url=canonical, base_url=base_url, lang=lang)
        )
        try:
            body = await _fetch_text_seo_body(db, text.id)
        except Exception as e:  # body is best-effort — never block detail render
            logger.warning("SEO body fetch failed for text %s: %s", text.id, e)
            body = {"excerpt": "", "juans": [], "total_juans": 0}
        seo_block = _render_text_seo_body(text, body, base_url=base_url, lang=lang)
        if _ROOT_DIV_RE.search(patched):
            patched = _sub_literal(_ROOT_DIV_RE, f'<div id="root"></div>\n{seo_block}', patched)
        else:
            patched = patched.replace("</body>", f"{seo_block}\n</body>", 1)
    return HTMLResponse(content=patched)


# Languages that buddhist_texts.lang uses, mapped to BCP-47 codes that
# schema.org / search engines understand. ``lzh`` (literary Chinese) is the
# only one that requires translation; the rest are already valid BCP-47.
_LANG_TO_BCP47 = {
    "lzh": "lzh",  # already a registered IANA subtag for Literary Chinese
    "zh": "zh-Hant",
    "pi": "pi",
    "bo": "bo",
    "sa": "sa",
    "en": "en",
    "ja": "ja",
    "ko": "ko",
}


def _build_text_jsonld(text, *, canonical_url: str) -> dict:
    """Build a schema.org Book entry for a Buddhist canonical text.

    Crawlers and Google Scholar consume this to decide *what* the page is
    about, beyond what \\<title\\> / meta description carry. We populate the
    fields with the strongest signal we have — CBETA identifier, translator
    if known, dynasty as a publication date approximation, language code.
    """
    title_zh = (text.title_zh or "").strip()
    translator = (text.translator or "").strip()
    dynasty = (text.dynasty or "").strip()
    cbeta_id = (text.cbeta_id or "").strip()
    lang = (text.lang or "lzh").strip().lower()

    payload: dict = {
        "@context": "https://schema.org",
        "@type": "Book",
        "name": title_zh or "佛典",
        "url": canonical_url,
        "inLanguage": _LANG_TO_BCP47.get(lang, lang),
        "isAccessibleForFree": True,
    }
    if translator:
        payload["author" if _is_authored(translator) else "translator"] = {"@type": "Person", "name": translator}
    if dynasty:
        # ``datePublished`` is meant to be ISO-8601, but a free-form era
        # string ("唐"/"宋"/...) is what we have and is what Google's
        # structured-data tester accepts gracefully.
        payload["datePublished"] = dynasty
    if cbeta_id:
        payload["identifier"] = {
            "@type": "PropertyValue",
            "propertyID": "CBETA",
            "value": cbeta_id,
        }
    # Title transliterations into other scripts when available.
    alt_names = [
        getattr(text, "title_en", None),
        getattr(text, "title_sa", None),
        getattr(text, "title_pi", None),
        getattr(text, "title_bo", None),
    ]
    alt_names = [n for n in alt_names if n]
    if alt_names:
        payload["alternateName"] = alt_names
    payload["publisher"] = {
        "@type": "Organization",
        "name": "佛津 FoJin",
        "url": "https://fojin.app",
    }
    return payload


def _build_breadcrumb_jsonld(text, *, canonical_url: str, base_url: str, lang: SeoLang = "zh") -> dict:
    """BreadcrumbList JSON-LD so Google renders the path in rich results.

    Home › 全文检索 › {经名} maps the user's mental model better than the
    raw URL and is documented to lift CTR ~25% on Google search results.
    """
    copy = _TEXT_COPY[lang]
    title_zh = localize_title((text.title_zh or "").strip() or "佛典", lang)
    return {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {
                "@type": "ListItem",
                "position": 1,
                "name": copy["crumb_home"],
                "item": base_url if lang == "zh" else lang_url(base_url, "/", lang),
            },
            {
                "@type": "ListItem",
                "position": 2,
                "name": copy["crumb"],
                "item": lang_url(base_url, "/sources", lang),
            },
            {"@type": "ListItem", "position": 3, "name": f"《{title_zh}》", "item": canonical_url},
        ],
    }


# ── 分卷阅读页：把这一卷的正文放进初始 HTML ───────────────────────────────────
#
# 2026-12-19 在 ChatGPT 里问《法華經大窾》，它引的是 Deer Park 的分卷页：那边卷一的 HTML 里有
# 五万多字经文，佛津的 /read?juan=1 只有网站通用介绍、还标了 noindex，搜索工具无从知道我们有这部书。
#
# 正文放在 #root 之外、用 CSS 隐藏（<noscript> 里再打开），而不是放进 <noscript>：不少抓取器把
# <noscript> 整块丢掉。带 JS 的浏览器照旧只看到 React 阅读器，两边是同一份经文。
# 只限汉文（CBETA）：84000 的许可不许改编，SuttaCentral 的创始人请求不要用于 AI。
_JUAN_BODY_MAX_CHARS = 200_000
_SEO_HIDE_STYLE = "<style>#seo-content{display:none}</style><noscript><style>#seo-content{display:block}</style></noscript>"
_CBETA_CREDIT = (
    "本卷經文據中華電子佛典協會（CBETA）電子佛典集成，授權：CC BY-NC-SA 3.0 TW。"
    "引用請註明 CBETA 經號與卷次。"
)


async def _fetch_juan(db: AsyncSession, text_id: int, juan: int | None) -> tuple[int, str, list[int]] | None:
    """(卷号, 正文, 全部卷号)。juan 为 None 取第一卷；没有这一卷返回 None。"""
    nums = sorted(
        (
            await db.execute(
                select(TextContent.juan_num).where(TextContent.text_id == text_id, TextContent.lang == "lzh").distinct()
            )
        ).scalars()
    )
    if not nums or (juan is not None and juan not in nums):
        return None
    n = nums[0] if juan is None else juan
    content = (
        await db.execute(
            select(TextContent.content).where(
                TextContent.text_id == text_id, TextContent.juan_num == n, TextContent.lang == "lzh"
            )
        )
    ).scalar_one_or_none()
    return (n, content, nums) if (content or "").strip() else None


def _unwrap(content: str) -> list[str]:
    """正文 → 段落。CBETA 正文带每行 17 字的硬换行，直接输出会把「一貫之旨」断成两截，
    整句搜不到；按导出用的同一套规则（text_reflow）接起来。"""
    return [s.text.strip() for s in reflow(content) if s.text.strip()]


def _render_juan_body(
    text, juan: int, content: str, juans: list[int], *, base_url: str, prefaces: list[dict] | None = None
) -> str:
    esc = _escape_meta_value
    title = localize_title((text.title_zh or "佛典").strip(), "zh")
    translator = (text.translator or "").strip()
    cbeta_id = (text.cbeta_id or "").strip()
    meta = [b for b in (text.dynasty, _byline(translator, "zh") if translator else "", f"CBETA {cbeta_id}" if cbeta_id else "") if b]
    head = f"《{title}》" + (f"卷{juan}" if len(juans) > 1 else "")
    parts = [_SEO_HIDE_STYLE, '<main id="seo-content">', f"<h1>{esc(head)}</h1>", f"<p>{esc(' · '.join(meta))}</p>"]
    for pf in prefaces or []:
        parts.append(f"<section><h2>序：{esc(pf['title'] or '序')}</h2>")
        parts.extend(f"<p>{esc(p)}</p>" for p in _unwrap(pf["content"]))
        parts.append("</section>")
    if prefaces:
        parts.append(f"<h2>正文{f' 卷{juan}' if len(juans) > 1 else ''}</h2>")
    size = 0
    for p in _unwrap(content):
        size += len(p)
        if size > _JUAN_BODY_MAX_CHARS:
            parts.append("<p>…</p>")
            break
        parts.append(f"<p>{esc(p)}</p>")
    url = f"{base_url}/texts/{text.id}"
    i = juans.index(juan)
    links = [f'<a href="{url}">《{esc(title)}》</a>']
    if i > 0:
        links.append(f'<a href="{url}/read?juan={juans[i - 1]}">上一卷</a>')
    if i + 1 < len(juans):
        links.append(f'<a href="{url}/read?juan={juans[i + 1]}">下一卷</a>')
    parts.append(f"<nav>{' · '.join(links)}</nav><p>{_CBETA_CREDIT}</p></main>")
    return "".join(parts)


async def _fetch_text_seo_body(db: AsyncSession, text_id: int) -> dict:
    """Pull the first chunk of canonical text + juan TOC for SEO body injection.

    Returns a dict with ``excerpt`` (first ~1200 chars of juan 1, lightly
    cleaned) and ``juan_count`` (how many juan exist). The excerpt is what
    crawlers see; real users see the React-rendered
    reader instead.
    """
    excerpt_row = await db.execute(
        select(TextContent.content)
        .where(TextContent.text_id == text_id)
        .order_by(TextContent.juan_num.asc(), TextContent.id.asc())
        .limit(1)
    )
    raw = excerpt_row.scalar_one_or_none() or ""
    cleaned = _WHITESPACE_RUN_RE.sub(" ", raw).strip()
    if len(cleaned) > _SEO_BODY_CHAR_LIMIT:
        cleaned = cleaned[: _SEO_BODY_CHAR_LIMIT - 1].rstrip() + "…"

    count_row = await db.execute(select(TextContent.juan_num).where(TextContent.text_id == text_id).distinct())
    juans = sorted({r[0] for r in count_row.all() if r[0] is not None})
    return {"excerpt": cleaned, "juans": juans[:_SEO_JUAN_LIST_LIMIT], "total_juans": len(juans)}


def _render_text_seo_body(text, body: dict, *, base_url: str, lang: SeoLang = "zh") -> str:
    """Render the crawler-facing block inserted next to #root.

    The block contains: title, basic metadata, an excerpt of the canonical
    text, juan TOC, and breadcrumb links. Hidden by CSS from browsers that run the app
    (see _SEO_HIDE_STYLE); same content the app shows, so no cloaking.

    Links carry ``lang`` for non-zh variants so a reader arriving from the
    English / traditional page stays in that UI language.
    """
    copy = _TEXT_COPY[lang]
    lang_qs = "" if lang == "zh" else f"lang={lang}"
    title_zh = localize_title((text.title_zh or "佛典").strip(), lang)
    translator = (text.translator or "").strip()
    dynasty = (text.dynasty or "").strip()
    cbeta_id = (text.cbeta_id or "").strip()

    parts = [_SEO_HIDE_STYLE, '<main id="seo-content">']
    parts.append(f"<h1>《{_escape_meta_value(title_zh)}》</h1>")
    meta_bits = []
    if dynasty:
        meta_bits.append(_escape_meta_value(dynasty))
    if translator:
        meta_bits.append(_escape_meta_value(_byline(translator, lang)))
    if cbeta_id:
        meta_bits.append(f"CBETA {_escape_meta_value(cbeta_id)}")
    if meta_bits:
        parts.append("<p>" + " · ".join(meta_bits) + "</p>")

    if body.get("excerpt"):
        parts.append(f"<p>{_escape_meta_value(body['excerpt'])}</p>")

    read_url = f"{base_url}/texts/{text.id}/read"
    juans = body.get("juans") or []
    if len(juans) > 1:
        parts.append(f"<h2>{copy['toc']}</h2><ul>")
        for j in juans:
            qs = f"juan={int(j)}" + (f"&amp;{lang_qs}" if lang_qs else "")
            parts.append(f'<li><a href="{read_url}?{qs}">{copy["juan"].format(n=int(j))}</a></li>')
        if body.get("total_juans", 0) > _SEO_JUAN_LIST_LIMIT:
            parts.append(f"<li>{copy['total'].format(n=body['total_juans'])}</li>")
        parts.append("</ul>")

    read_href = f"{read_url}?{lang_qs}" if lang_qs else read_url
    parts.append(
        f'<p><a href="{read_href}">{copy["read"]}</a> · '
        f'<a href="{lang_url(base_url, "/sources", lang)}">{copy["browse"]}</a></p>'
    )
    parts.append("</main>")
    return "".join(parts)


def _inject_text_jsonld(html: str, payload: dict) -> str:
    """Insert a single \\<script type=\"application/ld+json\"\\> just before \\</head\\>.

    ``json.dumps`` does the escaping. We additionally guard against
    ``</script>`` appearing inside the payload (technically impossible from
    the fields we feed it, but cheap insurance).
    """
    blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    tag = f'<script type="application/ld+json">{blob}</script>'
    return _sub_literal(_HEAD_CLOSE_RE, f"  {tag}\n  </head>", html)


@router.get("/texts/{text_id}", response_class=HTMLResponse, include_in_schema=False)
async def text_detail_seo_html(text_id: int, request: Request, db: AsyncSession = Depends(get_db)):
    """SEO-friendly HTML for the text detail landing page (indexable)."""
    return await _serve_text_seo_html(text_id, request, db, route="detail")


def _juan_page(
    html: str, text, juan: int, content: str, juans: list[int], *, request: Request, prefaces: list[dict] | None = None
) -> str:
    base = public_base_url(request)
    canonical = f"{base}/texts/{text.id}/read?juan={juan}"
    title_zh = localize_title(text.title_zh or "佛典", "zh")
    translator = (text.translator or "").strip()
    part = f"卷{juan}" if len(juans) > 1 else ""
    title = f"《{title_zh}》{part} {_byline(translator, 'zh') if translator else ''}".rstrip() + " — 在线全文 | 佛津 FoJin"
    opening = "".join(_unwrap(content[:600]))[:110]
    desc = f"《{title_zh}》{part}全文，{'，'.join(b for b in (text.dynasty, _byline(translator, 'zh') if translator else '', f'CBETA {text.cbeta_id}' if text.cbeta_id else '') if b)}。{opening}…"
    patched = _inject_meta(html, title, desc, canonical, robots="index, follow")
    ld = _build_text_jsonld(text, canonical_url=canonical)
    if part:
        ld = {
            **{k: v for k, v in ld.items() if k not in ("name", "@type")},
            "@type": "Chapter", "name": f"{text.title_zh} 卷{juan}", "position": juan,
            "isPartOf": {"@type": "Book", "name": text.title_zh, "url": f"{base}/texts/{text.id}"},
        }
    patched = _inject_text_jsonld(patched, ld)
    body = _render_juan_body(text, juan, content, juans, base_url=base, prefaces=prefaces)
    if _ROOT_DIV_RE.search(patched):
        return _sub_literal(_ROOT_DIV_RE, f'<div id="root"></div>\n{body}', patched)
    return patched.replace("</body>", f"{body}\n</body>", 1)


@router.get("/texts/{text_id}/read", response_class=HTMLResponse, include_in_schema=False)
async def text_reader_seo_html(
    text_id: int, request: Request, juan: str | None = None, db: AsyncSession = Depends(get_db)
):
    """SEO-friendly HTML for the reader: one indexable page per fascicle (``?juan=N``).

    The fascicle's text is in the initial HTML (see ``_render_juan_body``). ``/read``
    without ``juan`` shows the first fascicle and canonicalises to it. Anything we can't
    serve in full — no Chinese text, unknown fascicle, CBETA's modern front matter —
    stays ``noindex`` as the whole route was before 2026-12-19.
    """
    text = await get_text_by_id(db, text_id)
    if text is None:
        raise HTTPException(status_code=404, detail="text not found")
    if not is_front_matter(text.cbeta_id):
        n = int(juan) if juan and juan.isascii() and juan.isdigit() and len(juan) <= 4 else None
        try:
            got = await _fetch_juan(db, text_id, n)
            html = await _fetch_index_html("") if got else None
            prefaces = await get_juan_prefaces(db, text_id, got[0]) if got else []
        except Exception as e:  # 正文取不到就退回旧的空壳，读者照样能打开
            logger.warning("SEO juan body failed for text %s: %s", text_id, e)
            got = html = None
        if got and html:
            return HTMLResponse(content=_juan_page(html, text, *got, request=request, prefaces=prefaces))
    return await _serve_text_seo_html(text_id, request, db, route="read", robots="noindex, follow")


# ── Shared Q&A SSR meta ──────────────────────────────────────


_MARKDOWN_FENCE_RE = re.compile(r"```[\s\S]*?```")
_MARKDOWN_INLINE_CODE_RE = re.compile(r"`([^`]*)`")
_MARKDOWN_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MARKDOWN_HEADING_RE = re.compile(r"^\s*#{1,6}\s*", re.MULTILINE)
_MARKDOWN_EMPHASIS_RE = re.compile(r"[*_]{1,3}([^*_]+)[*_]{1,3}")
_CITATION_BRACKETS_RE = re.compile(r"【[^】]*】")
_WHITESPACE_RUN_RE = re.compile(r"\s+")


def _strip_markdown(text: str) -> str:
    """Best-effort markdown → plain text for the meta description.

    The shared Q&A answer is markdown; meta descriptions are short plain
    strings. We strip code fences, inline code, links, headings, and
    emphasis markers, drop ``【…】`` citation pills, and collapse
    whitespace.
    """
    cleaned = _MARKDOWN_FENCE_RE.sub("", text)
    cleaned = _MARKDOWN_INLINE_CODE_RE.sub(r"\1", cleaned)
    cleaned = _MARKDOWN_LINK_RE.sub(r"\1", cleaned)
    cleaned = _MARKDOWN_HEADING_RE.sub("", cleaned)
    cleaned = _MARKDOWN_EMPHASIS_RE.sub(r"\1", cleaned)
    cleaned = _CITATION_BRACKETS_RE.sub("", cleaned)
    return _WHITESPACE_RUN_RE.sub(" ", cleaned).strip()


def _truncate_for_meta(value: str, *, limit: int) -> str:
    if len(value) <= limit:
        return value
    return value[: limit - 1].rstrip() + "…"


def _build_share_qa_meta(record: SharedQA, request: Request) -> dict[str, str]:
    """Compose meta values for ``/share/qa/{share_id}``."""
    question = (record.question or "").strip() or "佛学问答"
    title_question = _truncate_for_meta(question, limit=60)
    title = f"{title_question} - 佛津 AI 佛学问答"

    answer_plain = _strip_markdown(record.answer or "")
    description = _truncate_for_meta(answer_plain or question, limit=150)

    base = public_base_url(request)
    canonical = f"{base}/share/qa/{record.id}"
    og_image = f"{base}/api/og/share/qa/{record.id}"
    return {
        "title": title,
        "description": description,
        "canonical": canonical,
        "og_title": title_question,
        "og_description": description,
        "og_image": og_image,
    }


_OG_TAG_PATTERNS = (
    # First three reuse the named patterns defined near the top — the share-QA
    # path strips exactly the tags the text path rewrites, and two copies of
    # these regexes would drift apart the first time one side is edited.
    _OG_TITLE_RE,
    _OG_DESCRIPTION_RE,
    re.compile(r'<meta\s+property="og:image"\s+content="[^"]*"\s*/?>', re.IGNORECASE),
    re.compile(r'<meta\s+property="og:image:width"\s+content="[^"]*"\s*/?>', re.IGNORECASE),
    re.compile(r'<meta\s+property="og:image:height"\s+content="[^"]*"\s*/?>', re.IGNORECASE),
    re.compile(r'<meta\s+property="og:type"\s+content="[^"]*"\s*/?>', re.IGNORECASE),
    _OG_URL_RE,
    re.compile(r'<meta\s+name="twitter:card"\s+content="[^"]*"\s*/?>', re.IGNORECASE),
)


def _strip_existing_og_tags(html: str) -> str:
    """Remove any pre-existing og:* / twitter:card tags from index.html."""
    for pattern in _OG_TAG_PATTERNS:
        html = pattern.sub("", html)
    return html


def _inject_share_qa_meta(html: str, meta: dict[str, str]) -> str:
    """Inject share-Q&A specific meta tags into the SPA shell HTML.

    Reuses ``_inject_meta`` for ``<title>``, description, canonical, and
    robots; then appends og:* / twitter:card tags right before
    ``</head>`` so crawlers without JS see the per-question values
    instead of the homepage defaults.
    """
    new_html = _inject_meta(
        html,
        title=meta["title"],
        description=meta["description"],
        canonical_url=meta["canonical"],
        robots="index, follow",
    )
    new_html = _strip_existing_og_tags(new_html)
    og_tags = (
        f'<meta property="og:title" content="{_escape_meta_value(meta["og_title"])}" />\n'
        f'  <meta property="og:description" content="{_escape_meta_value(meta["og_description"])}" />\n'
        f'  <meta property="og:image" content="{_escape_meta_value(meta["og_image"])}" />\n'
        f'  <meta property="og:image:width" content="1200" />\n'
        f'  <meta property="og:image:height" content="630" />\n'
        f'  <meta property="og:type" content="article" />\n'
        f'  <meta property="og:url" content="{_escape_meta_value(meta["canonical"])}" />\n'
        f'  <meta name="twitter:card" content="summary_large_image" />\n  '
    )
    return _sub_literal(_HEAD_CLOSE_RE, f"  {og_tags}</head>", new_html)


@router.get("/share/qa/{share_id}", response_class=HTMLResponse, include_in_schema=False)
async def shared_qa_seo_html(share_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """SEO-friendly HTML for shared Q&A links.

    Public Q&A links used to inherit the homepage meta tags (generic
    title and a stock landscape og:image), so every link shared to
    linux.do / X / WeChat / Telegram looked identical and carried no
    information about the underlying question. This handler injects
    per-question title / description / canonical and points
    ``og:image`` at ``/api/og/share/qa/{id}`` for a dynamically
    rendered card.
    """
    record = await db.scalar(select(SharedQA).where(SharedQA.id == share_id))
    if record is None:
        raise HTTPException(status_code=404, detail="Shared Q&A not found")

    meta = _build_share_qa_meta(record, request)
    try:
        html = await _fetch_index_html()
    except httpx.HTTPError as e:
        logger.warning("Failed to fetch frontend index.html for share/qa: %s", e)
        fallback = (
            "<!doctype html><html><head>"
            f"<title>{_escape_meta_value(meta['title'])}</title>"
            f'<meta name="description" content="{_escape_meta_value(meta["description"])}" />'
            f'<meta property="og:title" content="{_escape_meta_value(meta["og_title"])}" />'
            f'<meta property="og:description" content="{_escape_meta_value(meta["og_description"])}" />'
            f'<meta property="og:image" content="{_escape_meta_value(meta["og_image"])}" />'
            f'<meta property="og:type" content="article" />'
            f'<meta name="twitter:card" content="summary_large_image" />'
            f'<link rel="canonical" href="{_escape_meta_value(meta["canonical"])}" />'
            "</head><body></body></html>"
        )
        return HTMLResponse(content=fallback, status_code=200)

    return HTMLResponse(content=_inject_share_qa_meta(html, meta))
