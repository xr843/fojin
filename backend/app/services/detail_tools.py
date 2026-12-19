"""「详细回答」的检索工具：让模型自己决定查什么（2026-12-19，第二版多轮检索）。

为什么：同 DILAbot 比 15 题，两位异家评委都判佛津输的 8 题，输因集中在三处——教义问题拿后世
注疏当依据（讲中观与唯识，引的是性相判教）、漏要点（罗什译典漏《小品》《思益》）、查不到根本原典。
原来的追查只有「语义检索」和「原文短语」两招，前者几乎总被注疏占满（近 30 天 42% 的普通回答
参考经文里没有一部经律论）。这里给模型五样工具：

- root   只在经、律、论（T0001–T1692）里做语义检索
- read   打开指定的一部书，在书里找讲某事的段落，读一整段
- phrase 全藏精确查一句原文
- works  按译者/作者列出著述目录（事实清单，不是经文，不进 sources）
- dict   查佛学辞典（释义参考，不进 sources）

每个工具返回 ``Found``：sources 给引文护栏核对出处，context 给模型读，note 给模型在下一轮看。
任何失败都返回空结果，绝不让一次检索拖垮作答。
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

from sqlalchemy import text as sql_text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.chat import ChatSource
from app.services.dictionary_related import _RANK, CARD_SOURCES
from app.services.embedding import generate_embedding, similarity_search
from app.services.named_works import _to_traditional, resolve_named_work
from app.services.rag_retrieval import (
    _expand_chunk_texts,
    _format_context_block,
    _to_chat_sources,
    retrieve_phrase_context,
)

logger = logging.getLogger(__name__)

ROOT_K = 3
ROOT_EXPAND = 300
READ_EXPAND = 600
READ_K = 2
WORKS_MAX = 60
DICT_MAX = 3
DICT_CHARS = 500
_WS_RE = re.compile(r"\s+")
TOOLS = ("root", "read", "phrase", "works", "dict")

# 经、律、论本身（不含经疏以下）；同 passage_locator.is_root_canon 的口径
_ROOT_SQL = "b.cbeta_id ~ '^T[0-9]{4}' AND substr(b.cbeta_id, 2, 4) <= '1692'"


@dataclass
class Found:
    sources: list[ChatSource] = field(default_factory=list)
    context: str = ""
    note: str = ""
    n: int = 0


@dataclass(frozen=True)
class Action:
    tool: str
    q: str = ""
    title: str = ""

    @property
    def label(self) -> str:
        return f"《{self.title}》{self.q}" if self.title else self.q


def parse_actions(items, limit: int) -> list[Action]:
    """模型给的 [{tool, q, title}] → 去重后的合法动作；不认识的工具、空查询一律丢掉。"""
    out: list[Action] = []
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        tool = str(it.get("tool") or "").strip()
        q = str(it.get("q") or "").strip()[:60]
        title = str(it.get("title") or "").strip().strip("《》")[:40] if tool == "read" else ""
        if tool not in TOOLS or len(q) < 2 or (tool == "read" and len(title) < 2):
            continue
        a = Action(tool, q, title)
        if a not in out:
            out.append(a)
    return out[:limit]


async def resolve_title(db: AsyncSession, title: str) -> list[int]:
    """书名 → text_id。先走精确题名；再按「字依次出现」模糊找（六祖壇經 → 六祖大師法寶壇經），短题名、大正藏优先。"""
    ids = await resolve_named_work(db, title)
    if ids:
        return list(ids)
    trad = re.sub(r"[%_\s]", "", _to_traditional(title))
    if len(trad) < 2:
        return []
    rows = await db.execute(
        sql_text(
            "SELECT id FROM buddhist_texts WHERE title_zh LIKE :p AND lang = 'lzh' AND has_content "
            "ORDER BY (cbeta_id NOT LIKE 'T%'), length(title_zh), cbeta_id LIMIT 2"
        ),
        {"p": "%" + "%".join(trad) + "%"},
    )
    return [r[0] for r in rows]


def _dedupe(rows: list[dict], exclude: frozenset, k: int) -> list[dict]:
    out, seen = [], set()
    for r in rows:
        key = (r["text_id"], r["juan_num"])
        if key in exclude or key in seen:
            continue
        seen.add(key)
        out.append(r)
    return out[:k]


async def _pack(db: AsyncSession, rows: list[dict], expand: int) -> Found:
    if not rows:
        return Found(note="没有找到")
    try:
        await _expand_chunk_texts(db, rows, expand)
    except Exception:
        logger.warning("detail tool: context expansion failed", exc_info=True)
    srcs = _to_chat_sources(rows)
    who = await _editions(db, {r["text_id"] for r in rows})
    blocks = [f"[版本: {who[r['text_id']]}]\n{_format_context_block(r)}" if who.get(r["text_id"]) else _format_context_block(r) for r in rows]
    return Found(sources=srcs, context="\n\n".join(blocks), n=len(srcs))


async def _editions(db: AsyncSession, ids: set[int]) -> dict[int, str]:
    """text_id → 「T0253 唐 般若共利言等譯」。同名异译（《般若波羅蜜多心經》有好几部）只看书名分不出来。"""
    try:
        rows = await db.execute(
            sql_text("SELECT id, cbeta_id, dynasty, translator FROM buddhist_texts WHERE id = ANY(:i)"), {"i": list(ids)}
        )
        return {r[0]: " ".join(x.strip() for x in r[1:] if x and x.strip()) for r in rows}
    except Exception:
        logger.warning("detail tool: edition lookup failed", exc_info=True)
        return {}


async def _root(db: AsyncSession, a: Action, exclude: frozenset, read: frozenset) -> Found:
    emb = await generate_embedding(a.q)
    conn = await db.connection()
    await conn.exec_driver_sql("SET LOCAL hnsw.ef_search = 100")
    # 过滤条件挡掉七成的块；不开迭代扫描时，近邻全是注疏的问题会一行不剩
    await conn.exec_driver_sql("SET LOCAL hnsw.iterative_scan = relaxed_order")
    rows = (
        await conn.exec_driver_sql(
            "SELECT te.text_id, te.juan_num, te.chunk_index, te.chunk_text, 1 - (te.embedding <=> $1::vector) AS score, "  # nosec B608 — _ROOT_SQL 是常量
            "b.title_zh, b.lang, b.source_id, b.cbeta_id FROM text_embeddings te JOIN buddhist_texts b ON b.id = te.text_id "
            f"WHERE te.embedding IS NOT NULL AND {_ROOT_SQL} ORDER BY te.embedding <=> $1::vector LIMIT 12",
            ("[" + ",".join(str(x) for x in emb) + "]",),
        )
    ).mappings().all()
    return await _pack(db, _dedupe([dict(r) for r in rows], exclude, ROOT_K), ROOT_EXPAND)


async def _read(db: AsyncSession, a: Action, exclude: frozenset, read: frozenset) -> Found:
    ids = await resolve_title(db, a.title)
    if not ids:
        return Found(note=f"藏内没有题为《{a.title}》的书")
    emb = await generate_embedding(a.q)
    rows = await similarity_search(db, emb, limit=8, scope_text_ids=ids[:3])
    # 指名要读的书：已有同一卷也照读（那里可能是别的段落），只跳过读过的那几段
    fresh = [r for r in rows if (r["text_id"], r["juan_num"], r["chunk_index"]) not in read]
    if rows and not fresh:
        return Found(note="这部书里讲这件事的段落已经读过")
    return await _pack(db, _dedupe(fresh, frozenset(), READ_K), READ_EXPAND)


async def _phrase(db: AsyncSession, a: Action, exclude: frozenset, read: frozenset) -> Found:
    sources, context = await retrieve_phrase_context(db, a.q, exclude_juans=exclude, expand_chars=ROOT_EXPAND)
    return Found(sources=sources, context=context, n=len(sources), note="" if sources else "全藏没有这句原文")


async def _works(db: AsyncSession, a: Action, exclude: frozenset, read: frozenset) -> Found:
    name = re.sub(r"[%_\s]", "", _to_traditional(a.q))
    rows = (
        await db.execute(
            sql_text(
                "SELECT title_zh, cbeta_id, fascicle_count, translator FROM buddhist_texts WHERE lang = 'lzh' "
                "AND replace(translator, ' ', '') LIKE :p AND cbeta_id ~ '^[TX][0-9]' ORDER BY cbeta_id LIMIT :n"
            ),
            {"p": f"%{name}%", "n": WORKS_MAX + 1},
        )
    ).all()
    if not rows:
        return Found(note=f"目录里没有署名「{a.q}」的著述")
    more = "（仅列前若干部）" if len(rows) > WORKS_MAX else ""
    items = [f"《{r[0]}》{f'{r[2]}卷' if r[2] else ''}（{r[1]}，{(r[3] or '').strip()}）" for r in rows[:WORKS_MAX]]
    return Found(
        context=f"[藏经目录：题署含「{a.q}」者{more}。这是目录，不是经文，不要当作引文；题署有后世归名者，存疑的要说明]\n"
        + "；".join(items),
        note="；".join(r[0] for r in rows[:20]),
        n=len(items),
    )


async def _dict(db: AsyncSession, a: Action, exclude: frozenset, read: frozenset) -> Found:
    from app.services.rag_retrieval import _zh_variants

    rows = (
        await db.execute(
            sql_text(
                "SELECT e.headword, e.definition, s.name_zh, s.code FROM dictionary_entries e JOIN data_sources s ON s.id = e.source_id "
                "WHERE e.headword = ANY(:h) AND s.code = ANY(:c) LIMIT 40"
            ),
            {"h": list(dict.fromkeys([a.q, *_zh_variants(a.q)])), "c": list(CARD_SOURCES)},
        )
    ).all()
    rows = sorted((r for r in rows if (r[1] or "").strip()), key=lambda r: _RANK.get(r[3], 99))[:DICT_MAX]
    if not rows:
        return Found(note=f"辞典没有「{a.q}」条")
    lines = [f"「{r[0]}」—— {r[2]}：{_WS_RE.sub(' ', r[1]).strip()[:DICT_CHARS]}" for r in rows]
    return Found(context="[佛学辞典释义，供理解与核对事实；引经文仍须用上面的原典资料]\n" + "\n".join(lines), note=lines[0][:160], n=len(rows))


_RUN = {"root": _root, "read": _read, "phrase": _phrase, "works": _works, "dict": _dict}


async def run_action(db: AsyncSession, action: Action, exclude: frozenset, read: frozenset = frozenset()) -> Found:
    """exclude = 已有的 (书, 卷)；read = 已读过的 (书, 卷, 段)。"""
    return await _RUN[action.tool](db, action, exclude, read)
