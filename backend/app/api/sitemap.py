"""Dynamic sitemap.xml endpoints for SEO."""

import logging
import math
from datetime import date
from urllib.parse import quote

from fastapi import APIRouter, Response
from fastapi.responses import Response as FastAPIResponse
from sqlalchemy import select

from app.api.seo_dict import count_distinct_headwords, get_distinct_headwords
from app.database import async_session
from app.models.knowledge_graph import KGEntity
from app.services.seo_lang import lang_url
from app.services.text import get_all_juan_pages, get_all_text_ids_with_dates

logger = logging.getLogger(__name__)
router = APIRouter(tags=["sitemap"])

BASE_URL = "https://fojin.app"
TEXTS_PER_BATCH = 40_000
PERSONS_PER_BATCH = 20_000
DICT_PER_BATCH = 40_000

STATIC_PAGES = [
    ("/", "daily", "1.0"),
    ("/search", "daily", "0.9"),
    ("/sources", "weekly", "0.8"),
    ("/dictionary", "weekly", "0.8"),
    ("/collections", "weekly", "0.7"),
    ("/kg", "weekly", "0.7"),
    ("/chat", "weekly", "0.6"),
    # 「这句经，佛真的说过吗？」核对页（入口页可收录；?q= 结果页 noindex）。
    ("/verify", "monthly", "0.8"),
    # AI 问答核对率报告（月度汇总数字，每小时刷新）。
    ("/transparency", "monthly", "0.6"),
    ("/privacy", "yearly", "0.3"),
    # (/agents left this sitemap on 2026-11-17: the developer portal now lives
    # at https://fojin.ai/developers and fojin.app/agents 301s there; it is
    # listed in fojin.ai's own sitemap instead.)
    # Sutra landing pages
    ("/sutras/heart-sutra", "monthly", "0.9"),
    ("/sutras/diamond-sutra", "monthly", "0.9"),
    ("/sutras/lotus-sutra", "monthly", "0.9"),
    ("/sutras/avatamsaka-sutra", "monthly", "0.9"),
    ("/sutras/shurangama-sutra", "monthly", "0.9"),
    ("/sutras/amitabha-sutra", "monthly", "0.9"),
    ("/sutras/ksitigarbha-sutra", "monthly", "0.9"),
    ("/sutras/medicine-buddha-sutra", "monthly", "0.9"),
    ("/sutras/platform-sutra", "monthly", "0.9"),
    ("/sutras/vimalakirti-sutra", "monthly", "0.9"),
    # Full cross-canon browse (~1000 aligned texts) — a larger index than
    # /collections, and previously not listed at all.
    ("/cross-canon", "weekly", "0.7"),
    # Curated series deep links. These mirror the ids in
    # frontend/src/content/collectionLocales/*.json; tests/test_sitemap_collections.py
    # fails if the two lists drift apart.
    ("/collections/huayan", "monthly", "0.7"),
    ("/collections/prajna", "monthly", "0.7"),
    ("/collections/lotus", "monthly", "0.7"),
    ("/collections/shurangama", "monthly", "0.7"),
    ("/collections/pureland", "monthly", "0.7"),
    ("/collections/yogacara", "monthly", "0.7"),
    ("/collections/chan", "monthly", "0.7"),
    ("/collections/vinaya", "monthly", "0.7"),
    ("/collections/agama", "monthly", "0.7"),
    ("/collections/esoteric", "monthly", "0.7"),
    ("/collections/nirvana", "monthly", "0.7"),
    ("/collections/abhidharma", "monthly", "0.7"),
    ("/collections/pali-canon", "monthly", "0.7"),
]


# Pages that have no per-language variants: /search results are not indexed
# (robots.txt disallows /search?).
_NO_ALTERNATES = {"/search"}
_URLSET_WITH_XHTML = (
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">'
)


def _alternate_lines(path: str) -> list[str]:
    """The four hreflang alternates for ``path`` — same URLs the pages themselves declare.

    See app/services/seo_lang.py and docs/superpowers/specs/2026-10-11-i18n-seo-design.md.
    """
    pairs = [("zh-Hans", "zh"), ("zh-Hant", "zh-Hant"), ("en", "en"), ("x-default", "zh")]
    return [
        f'    <xhtml:link rel="alternate" hreflang="{code}" href="{lang_url(BASE_URL, path, lang)}"/>'
        for code, lang in pairs
    ]


def _xml_response(content: str) -> Response:
    return Response(
        content=content,
        media_type="application/xml",
        headers={"Cache-Control": "public, max-age=3600"},
    )


async def _get_person_count(session) -> int:
    from sqlalchemy import func
    result = await session.execute(
        select(func.count(KGEntity.id)).where(KGEntity.entity_type == "person")
    )
    return result.scalar() or 0


@router.api_route("/sitemap.xml", methods=["GET", "HEAD"])
async def sitemap_index() -> Response:
    """Sitemap index pointing to sub-sitemaps."""
    async with async_session() as session:
        texts = await get_all_text_ids_with_dates(session)
        person_count = await _get_person_count(session)
        dict_count = await count_distinct_headwords(session)

    text_batches = max(1, math.ceil(len(texts) / TEXTS_PER_BATCH))
    person_batches = max(1, math.ceil(person_count / PERSONS_PER_BATCH)) if person_count else 0
    dict_batches = max(1, math.ceil(dict_count / DICT_PER_BATCH)) if dict_count else 0

    sitemaps = ['<?xml version="1.0" encoding="UTF-8"?>']
    sitemaps.append('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
    sitemaps.append(f"  <sitemap><loc>{BASE_URL}/sitemap-static.xml</loc></sitemap>")
    for i in range(text_batches):
        sitemaps.append(f"  <sitemap><loc>{BASE_URL}/sitemap-texts-{i}.xml</loc></sitemap>")
    sitemaps.append(f"  <sitemap><loc>{BASE_URL}/sitemap-juans.xml</loc></sitemap>")
    for i in range(person_batches):
        sitemaps.append(f"  <sitemap><loc>{BASE_URL}/sitemap-persons-{i}.xml</loc></sitemap>")
    for i in range(dict_batches):
        sitemaps.append(f"  <sitemap><loc>{BASE_URL}/sitemap-dict-{i}.xml</loc></sitemap>")
    sitemaps.append(f"  <sitemap><loc>{BASE_URL}/sitemap-history-people.xml</loc></sitemap>")
    sitemaps.append("</sitemapindex>")

    return _xml_response("\n".join(sitemaps))


@router.api_route("/sitemap-static.xml", methods=["GET", "HEAD"])
async def sitemap_static() -> Response:
    """Static pages sitemap with today's date as lastmod hint."""
    today = date.today().isoformat()
    lines = ['<?xml version="1.0" encoding="UTF-8"?>']
    lines.append(_URLSET_WITH_XHTML)
    for path, changefreq, priority in STATIC_PAGES:
        lines.append("  <url>")
        lines.append(f"    <loc>{BASE_URL}{path}</loc>")
        if path not in _NO_ALTERNATES:
            lines.extend(_alternate_lines(path))
        lines.append(f"    <lastmod>{today}</lastmod>")
        lines.append(f"    <changefreq>{changefreq}</changefreq>")
        lines.append(f"    <priority>{priority}</priority>")
        lines.append("  </url>")
    lines.append("</urlset>")

    return _xml_response("\n".join(lines))


@router.api_route("/sitemap-history-people.xml", methods=["GET", "HEAD"])
async def sitemap_history_people() -> Response:
    """佛教史长卷 372 位人物的独立页（app/api/seo_history_people.py），附三种语言的 hreflang。"""
    from app.api.seo_history import _data

    try:
        people = (await _data("history-people.json")).get("people", [])
    except Exception as e:  # 前端静态文件取不到时给空表，不让整个站点地图 500
        logger.warning("history people sitemap: data unavailable: %s", e)
        people = []
    lines = ['<?xml version="1.0" encoding="UTF-8"?>', _URLSET_WITH_XHTML]
    for p in people:
        path = f"/history/people/{p['id']}"
        lines.append("  <url>")
        lines.append(f"    <loc>{BASE_URL}{path}</loc>")
        lines.extend(_alternate_lines(path))
        lines.append("    <changefreq>monthly</changefreq>")
        lines.append("    <priority>0.6</priority>")
        lines.append("  </url>")
    lines.append("</urlset>")
    return _xml_response("\n".join(lines))


@router.api_route("/sitemap-dict-{batch}.xml", methods=["GET", "HEAD"])
async def sitemap_dict(batch: int) -> FastAPIResponse:
    """Dictionary headword sitemap, paginated by batch number.

    Backed by ``app.api.seo_dict.dict_seo_html`` — ~300k unique headwords
    across 700k+ entries. Largest content surface FoJin offers; previously
    invisible to search engines.
    """
    if batch < 0:
        return Response(content="Not Found", status_code=404)

    offset = batch * DICT_PER_BATCH
    async with async_session() as session:
        rows = await get_distinct_headwords(session, offset=offset, limit=DICT_PER_BATCH)

    if not rows:
        return Response(content="Not Found", status_code=404)

    today = date.today().isoformat()
    lines = ['<?xml version="1.0" encoding="UTF-8"?>']
    lines.append('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
    for headword, entry_count in rows:
        # Skip pathological headwords that would generate junk URLs.
        if not headword or len(headword) > 200 or "\n" in headword or "\t" in headword:
            continue
        # quote() with safe='' encodes everything; Google handles UTF-8 URLs
        # but we still encode for correctness against intermediate proxies.
        encoded = quote(headword, safe="")
        priority = "0.7" if entry_count >= 3 else "0.4"
        lines.append("  <url>")
        lines.append(f"    <loc>{BASE_URL}/dict/{encoded}</loc>")
        lines.append(f"    <lastmod>{today}</lastmod>")
        lines.append("    <changefreq>monthly</changefreq>")
        lines.append(f"    <priority>{priority}</priority>")
        lines.append("  </url>")
    lines.append("</urlset>")

    return _xml_response("\n".join(lines))


@router.api_route("/sitemap-persons-{batch}.xml", methods=["GET", "HEAD"])
async def sitemap_persons(batch: int) -> FastAPIResponse:
    """KG ``person`` entity sitemap, paginated by batch number.

    Backed by ``app.api.seo_persons.person_seo_html`` — these URLs were
    invisible to search engines until 2026-05; cumulatively they are the
    largest single content surface FoJin offers.
    """
    if batch < 0:
        return Response(content="Not Found", status_code=404)

    offset = batch * PERSONS_PER_BATCH
    async with async_session() as session:
        rows = await session.execute(
            select(KGEntity.id, KGEntity.created_at)
            .where(KGEntity.entity_type == "person")
            .order_by(KGEntity.id.asc())
            .offset(offset)
            .limit(PERSONS_PER_BATCH)
        )
        batch_persons = rows.all()

    if not batch_persons:
        return Response(content="Not Found", status_code=404)

    lines = ['<?xml version="1.0" encoding="UTF-8"?>']
    lines.append('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
    for pid, created_at in batch_persons:
        lastmod = created_at.strftime("%Y-%m-%d") if created_at else date.today().isoformat()
        lines.append("  <url>")
        lines.append(f"    <loc>{BASE_URL}/persons/{pid}</loc>")
        lines.append(f"    <lastmod>{lastmod}</lastmod>")
        lines.append("    <changefreq>monthly</changefreq>")
        lines.append("    <priority>0.5</priority>")
        lines.append("  </url>")
    lines.append("</urlset>")

    return _xml_response("\n".join(lines))


@router.api_route("/sitemap-texts-{batch}.xml", methods=["GET", "HEAD"])
async def sitemap_texts(batch: int) -> FastAPIResponse:
    """Text pages sitemap, paginated by batch number."""
    if batch < 0:
        return Response(content="Not Found", status_code=404)

    async with async_session() as session:
        texts = await get_all_text_ids_with_dates(session)

    start = batch * TEXTS_PER_BATCH
    if start >= len(texts):
        return Response(content="Not Found", status_code=404)

    end = min(start + TEXTS_PER_BATCH, len(texts))
    batch_texts = texts[start:end]

    lines = ['<?xml version="1.0" encoding="UTF-8"?>']
    lines.append(_URLSET_WITH_XHTML)
    for text_id, date_str in batch_texts:
        lines.append("  <url>")
        lines.append(f"    <loc>{BASE_URL}/texts/{text_id}</loc>")
        lines.extend(_alternate_lines(f"/texts/{text_id}"))
        lines.append(f"    <lastmod>{date_str}</lastmod>")
        lines.append("    <changefreq>monthly</changefreq>")
        lines.append("    <priority>0.6</priority>")
        lines.append("  </url>")
    lines.append("</urlset>")

    return _xml_response("\n".join(lines))


@router.api_route("/sitemap-juans.xml", methods=["GET", "HEAD"])
async def sitemap_juans() -> FastAPIResponse:
    """One reader page per Chinese fascicle (~20k; a sitemap file may hold 50k)."""
    async with async_session() as session:
        pages = await get_all_juan_pages(session)
    lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    lines.extend(
        f"  <url><loc>{BASE_URL}/texts/{tid}/read?juan={juan}</loc><lastmod>{day}</lastmod></url>" for tid, juan, day in pages
    )
    lines.append("</urlset>")
    return _xml_response("\n".join(lines))
