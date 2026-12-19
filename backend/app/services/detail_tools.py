"""「详细回答」的检索工具：让模型自己决定查什么（2026-12-19，第二版多轮检索）。

为什么：同 DILAbot 比 15 题，两位异家评委都判佛津输的 8 题，输因集中在三处——教义问题拿后世
注疏当依据（讲中观与唯识，引的是性相判教）、漏要点（罗什译典漏《小品》《思益》）、查不到根本原典。
原来的追查只有「语义检索」和「原文短语」两招，前者几乎总被注疏占满（近 30 天 42% 的普通回答
参考经文里没有一部经律论）。这里给模型六样工具：

- root   只在经、律、论（T0001–T1692）里做语义检索
- read   打开指定的一部书，在书里找讲某事的段落，读一整段
- phrase 全藏精确查一句原文
- parallel 给一部经里的一句，把各异译本的**对应段落**一起找出来（对不上的译本明说，不许拿来比）
- works  按译者/作者列出著述目录（事实清单，不是经文，不进 sources）
- dict   查佛学辞典（释义参考，不进 sources）

每个工具返回 ``Found``：sources 给引文护栏核对出处，context 给模型读，note 给模型在下一轮看。
任何失败都返回空结果，绝不让一次检索拖垮作答。
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass, field

from sqlalchemy import text as sql_text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.chat import ChatSource
from app.services.dictionary_related import _RANK, CARD_SOURCES
from app.services.embedding import generate_embedding, similarity_search
from app.services.named_works import _to_traditional, resolve_named_work
from app.services.passage_align import best_window, flatten, speaker_note, treatise_start, window_around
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
TOOLS = ("root", "read", "phrase", "parallel", "works", "dict")
_TITLED = ("read", "parallel")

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
        title = str(it.get("title") or "").strip().strip("《》")[:40] if tool in _TITLED else ""
        if tool not in TOOLS or len(q) < 2 or (tool in _TITLED and len(title) < 2):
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
    notes = await _speaker_notes(db, rows, who, expand)
    blocks = [
        "\n".join(x for x in (f"[版本: {who[r['text_id']]}]" if who.get(r["text_id"]) else "", notes[i], _format_context_block(r)) if x)
        for i, r in enumerate(rows)
    ]
    return Found(sources=srcs, context="\n\n".join(blocks), n=len(srcs))


def _is_treatise(edition: str) -> bool:
    """釋經論、毘曇、中觀、瑜伽、論集（T1505–T1692）：一段话里常有论敌与论主往复。"""
    m = re.match(r"T(\d{4})", edition or "")
    return bool(m) and 1505 <= int(m.group(1)) <= 1692


async def _speaker_notes(db: AsyncSession, rows: list[dict], who: dict[int, str], expand: int) -> list[str]:
    """论书的段落往前读到最近的说话人标记（并改写 ``context_text``），返回给模型看的提示。"""
    notes = [""] * len(rows)
    for i, r in enumerate(rows):
        if not _is_treatise(who.get(r["text_id"], "")):
            continue
        try:
            flat = flatten((await _juans(db, r["text_id"], [r["juan_num"]])).get(r["juan_num"], ""))
            chunk = flatten(r.get("chunk_text") or "")
            pos = flat.find(chunk[:24]) if len(chunk) >= 20 else -1
            if pos < 0:
                continue
            passage = flat[treatise_start(flat, pos, expand) : pos + len(chunk) + expand]
            r["context_text"] = passage
            notes[i] = speaker_note(passage)
        except Exception:
            logger.warning("detail tool: speaker lookup failed", exc_info=True)
    return notes


async def _juans(db: AsyncSession, text_id: int, juans: list[int] | None = None) -> dict[int, str]:
    rows = await db.execute(
        sql_text(
            "SELECT juan_num, content FROM text_contents WHERE text_id = :t AND lang = 'lzh' "
            "AND (CAST(:j AS int[]) IS NULL OR juan_num = ANY(:j)) ORDER BY juan_num"
        ),
        {"t": text_id, "j": juans},
    )
    return {r[0]: r[1] or "" for r in rows}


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


async def same_title_note(db: AsyncSession, sources: list[ChatSource]) -> str:
    """资料里有同名的不同译本时，逐段写明各是哪一本。首轮检索的段落只标书名，模型会把广本《心經》
    舍利子发问的情节说成玄奘略本的上下文（2026-12-20 评测，两位评委都指出）。没有同名的返回空串。"""
    by_title: dict[str, dict[int, list[ChatSource]]] = {}
    for s in sources:
        if s.title_zh:
            by_title.setdefault(s.title_zh, {}).setdefault(s.text_id, []).append(s)
    dup = {t: g for t, g in by_title.items() if len(g) > 1}
    if not dup:
        return ""
    who = await _editions(db, {tid for g in dup.values() for tid in g})
    lines = []
    for title, group in dup.items():
        lines.append(f"《{title}》有 {len(group)} 个不同的本子：")
        for tid, items in group.items():
            heads = "」「".join(flatten(x.chunk_text)[:24] for x in items[:3])
            lines.append(f"- {who.get(tid) or '译者不详'}：以「{heads}」开头的段落")
    return (
        "[同名不同本：下列同名经典是不同的译本，情节、问答、字句各有出入。讲某一本的上下文，只能用那一本的段落；"
        "别的本子里才有的情节，要写明是哪一本的]\n" + "\n".join(lines) + "\n\n"
    )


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
    if sources:
        who = await _editions(db, {s.text_id for s in sources})
        rows = [{"text_id": s.text_id, "juan_num": s.juan_num, "chunk_text": s.chunk_text} for s in sources]
        for s, note in zip(sources, await _speaker_notes(db, rows, who, ROOT_EXPAND), strict=True):
            if note:
                context += f"\n《{s.title_zh}》第{s.juan_num}卷这段{note}"
    return Found(sources=sources, context=context, n=len(sources), note="" if sources else "全藏没有这句原文")


# 大正藏把同一部经的各译本编号排在一起（T0235–T0239 五译《金剛經》、T0474–T0476 三译《維摩》），
# 故在前后这么多号里找；对不对得上由 best_window 的得分定，邻号的别的经得分不到 0.15（2026-12-20 实测）。
PARALLEL_SPAN = 6
PARALLEL_MIN = 0.22
PARALLEL_MAX = 6
PARALLEL_MAX_JUANS = 12


async def _parallel(db: AsyncSession, a: Action, exclude: frozenset, read: frozenset) -> Found:
    """``a.title`` 里的一句 ``a.q`` → 本经与各异译本的对应段落，一起给模型。"""
    quote = _to_traditional(a.q)
    base = None
    for tid in await resolve_title(db, a.title):
        for juan, body in (await _juans(db, tid)).items():
            win, _ = window_around(body, quote)
            if win:
                base = (tid, juan, win)
                break
        if base:
            break
    if not base:
        return Found(note=f"《{a.title}》里没有逐字找到这一句，无法对照异译")
    tid, juan, win = base
    bodies = await _juans(db, tid)
    total = sum(len(flatten(b)) for b in bodies.values()) or 1
    before = sum(len(flatten(b)) for j, b in bodies.items() if j < juan)
    rel = (before + max(0, flatten(bodies[juan]).find(win))) / total
    cand = (
        await db.execute(
            sql_text(
                "SELECT o.id, o.title_zh, o.lang, o.source_id, o.cbeta_id, o.dynasty, o.translator FROM buddhist_texts b "
                "JOIN buddhist_texts o ON o.lang = 'lzh' AND o.has_content AND o.cbeta_id ~ '^T[0-9]{4}' "
                "AND abs(CAST(substr(o.cbeta_id, 2, 4) AS int) - CAST(substr(b.cbeta_id, 2, 4) AS int)) <= :n "
                "WHERE b.id = :t AND b.cbeta_id ~ '^T[0-9]{4}' ORDER BY (o.id <> b.id), o.cbeta_id"
            ),
            {"t": tid, "n": PARALLEL_SPAN},
        )
    ).mappings().all()
    hits: list[tuple[dict, int, str]] = []
    for c in cand:
        if c["id"] == tid:
            hits.insert(0, (dict(c), juan, win))
            continue
        parts = await _juans(db, c["id"])
        nums = list(parts)
        if len(nums) > PARALLEL_MAX_JUANS:  # 大部头只看相对位置附近几卷
            mid = int(rel * len(nums))
            nums = nums[max(0, mid - PARALLEL_MAX_JUANS // 2) : mid + PARALLEL_MAX_JUANS // 2]
            here = None
        else:
            here = rel
        flats = {j: flatten(parts[j]) for j in nums}
        score, pos, _ = await asyncio.to_thread(best_window, "".join(flats.values()), win, quote, here)
        if score < PARALLEL_MIN:
            continue
        for j, f in flats.items():
            if pos < len(f):
                hits.append((dict(c), j, f[max(0, pos - 40) : pos + len(win) + 120]))
                break
            pos -= len(f)
    if len(hits) < 2:
        return Found(note=f"没有找到《{a.title}》这一句的异译对应段落，不要比较异译")
    hits = hits[: PARALLEL_MAX + 1]
    rows = [
        {"text_id": c["id"], "juan_num": j, "chunk_index": 0, "chunk_text": seg, "score": 1.0, "title_zh": c["title_zh"] or "",
         "lang": c["lang"], "source_id": c["source_id"], "cbeta_id": c["cbeta_id"]}
        for c, j, seg in hits
    ]
    blocks = [
        f"[{'本经' if i == 0 else '异译'}: {' '.join(x.strip() for x in (c['cbeta_id'], c['dynasty'], c['translator']) if x and x.strip())}]\n"
        + _format_context_block(r)
        for i, ((c, _, _), r) in enumerate(zip(hits, rows, strict=True))
    ]
    head = (
        f"[异译对照：「{quote}」在各译本里的对应段落。比较译文只用下面这几段；没列出的译本就是没对上，不要拿它来比。"
        "说哪一译多了什么、少了什么之前，先把两边逐项列出来数清楚]"
    )
    return Found(sources=_to_chat_sources(rows), context=head + "\n" + "\n\n".join(blocks), n=len(hits) - 1)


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


_RUN = {"root": _root, "read": _read, "phrase": _phrase, "parallel": _parallel, "works": _works, "dict": _dict}


async def run_action(db: AsyncSession, action: Action, exclude: frozenset, read: frozenset = frozenset()) -> Found:
    """exclude = 已有的 (书, 卷)；read = 已读过的 (书, 卷, 段)。"""
    return await _RUN[action.tool](db, action, exclude, read)
