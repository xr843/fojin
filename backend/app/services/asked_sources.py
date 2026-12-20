"""读者点名的书、问到的人、问的修行持戒事项 → 该拿给模型看的那部原典。

为什么（2026-12-20，近 60 天 1,347 个首问，只统计不看题面）：读者写了书名、藏内也有这部书、检索却没带给
模型的有 101 个（7.5%）——常用简称（《正理》《婆沙》《光记》《智论》）一个都认不出，没加书名号的书名完全没处理；
问人物 3.7%、问修行持戒 3.9%，也常只带回后世转述（问慧能引《宗統編年》，问玄奘引《金剛新眼疏》，
因此把出家年岁写错）。rag_retrieval 里原有的对照表只管几十部常见经、名句和教义词。

只加不减：原有参考段落一段不动，至多另加 MAX_ADDED 段。认不准就不加。
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from opencc import OpenCC
from sqlalchemy import text as sql_text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.services.named_works import CARD_WORK_ALIASES, extract_named_works, resolve_named_work

logger = logging.getLogger(__name__)
_t2s = OpenCC("t2s")

MAX_ADDED = 2
# 更长的多半是贴进来的原文，里面的书名、人名不是读者在问的
MAX_QUERY_CHARS = 200

# 书名号里的简称 → 大藏经编号。题名、译者均在生产库核对过（2026-12-20）。
SHORT_TITLES: dict[str, str] = {
    "俱舍": "T1558", "正理": "T1562", "正理论": "T1562", "顺正理": "T1562", "顺正理论": "T1562",
    "显宗论": "T1563", "显宗": "T1563", "婆沙": "T1545", "婆沙论": "T1545", "大毗婆沙": "T1545",
    "大毗婆沙论": "T1545", "光记": "T1821", "俱舍论记": "T1821", "宝疏": "T1822", "颂疏": "T1823",
    "发智论": "T1544", "发智": "T1544", "集论": "T1605", "阿毗达磨集论": "T1605", "杂集论": "T1606",
    "杂集": "T1606", "瑜伽": "T1579", "瑜伽论": "T1579", "智论": "T1509", "大论": "T1509",
    "起信论": "T1666", "起信": "T1666", "成论": "T1646", "摄论": "T1594", "摄大乘论": "T1594",
    "唯识三十颂": "T1586", "三十颂": "T1586", "唯识三十论": "T1586", "述记": "T1830",
    "百法": "T1614", "百法明门论": "T1614", "释摩诃衍论": "T1668", "摩诃衍论": "T1668",
    "僧祇": "T1425", "僧祇律": "T1425", "四分": "T1428", "五分律": "T1421", "十诵": "T1435",
    "行事钞": "T1804", "事钞": "T1804", "含注戒本": "T1806", "羯磨": "T1808",
    "占察经": "T0839", "占察善恶业报经": "T0839", "增一阿含经": "T0125", "增一阿含": "T0125",
    "杂阿含": "T0099", "中阿含": "T0026", "长阿含": "T0001", "童蒙止观": "T1915", "小止观": "T1915",
    "还源观": "T1876", "四教仪": "T1931", "次第法门": "T1916", "释禅波罗蜜": "T1916",
    "大集": "T0397", "鸯掘摩罗经": "T0120", "央掘摩罗经": "T0120", "五方便念佛门": "T1962",
    "证道歌": "T2014", "传灯录": "T2076", "景德传灯录": "T2076",
}

# 没加书名号时：词尾须是这些字，才当书名（「念佛三昧」「四念处」也是藏内书名，读者多半在问教义）
_TITLE_TAIL = "经论律疏记传录钞颂"
# 「…经济」「…论坛」之类跨词误认
_NOT_TITLE_NEXT = {"经": "济验常过营历理典商销络费办纬", "论": "坛述证点", "记": "得录忆者住", "传": "统承播说"}

# 修行、持戒：词 → 专讲这件事的经论
PRACTICE_SOURCES: dict[str, str] = {
    "五戒": "T1488", "在家戒": "T1488", "居士戒": "T1488", "八关斋": "T1488", "三皈": "T1488", "皈依三宝": "T1488",
    "菩萨戒": "T1484", "十善": "T0600",
    "打坐": "T1915", "静坐": "T1915", "坐禅": "T1915", "禅修": "T1915", "昏沉": "T1915", "掉举": "T1915",
    "数息": "T0602", "安般": "T0602", "十念往生": "T0365",
}
_PRACTICE_KEYS = sorted(PRACTICE_SOURCES, key=len, reverse=True)


@dataclass(frozen=True)
class Asked:
    """kind: work（点名的书）/ person（问到的人）/ practice（修行持戒）。juan=0 表示全书里找。"""

    kind: str
    name: str
    cbeta_id: str = ""
    juan: int = 0


@lru_cache(maxsize=1)
def _people() -> list[tuple[str, str, int]]:
    """[(简体人名, 编号, 卷)]，长名在前。"""
    raw = json.loads((Path(__file__).parent.parent / "data" / "person_sources.json").read_text(encoding="utf-8"))
    found = {_t2s.convert(k): (v[0], int(v[1])) for k, v in raw["people"].items()}
    return [(k, *found[k]) for k in sorted(found, key=len, reverse=True)]


def _bare_title(query: str, titles: list[str]) -> str | None:
    """没加书名号的书名；``titles`` 为简体题名，长的在前。"""
    for t in titles:
        pos = query.find(t)
        while pos != -1:
            nxt = query[pos + len(t) : pos + len(t) + 1]
            if not nxt or nxt not in _NOT_TITLE_NEXT.get(t[-1], ""):
                return t
            pos = query.find(t, pos + 1)
    return None


def detect(query: str, titles: list[str]) -> list[Asked]:
    """读者点名要看的原典，至多 MAX_ADDED 个。点了书名就只管书；没有才看人物，再没有才看修行持戒。"""
    q = _t2s.convert(query or "")
    if not q.strip() or len(q) > MAX_QUERY_CHARS:
        return []
    works: list[Asked] = []
    for name in extract_named_works(q):
        name = name.replace("阿毗达摩", "阿毗达磨")  # 藏经题名用「磨」
        works.append(Asked("work", name, SHORT_TITLES.get(name, "")))
    if not works:
        t = _bare_title(q, titles)
        if t:
            works.append(Asked("work", t, SHORT_TITLES.get(t, "")))
    if works:
        return works[:MAX_ADDED]
    for name, cid, juan in _people():
        if name in q:
            return [Asked("person", name, cid, juan)]
    for k in _PRACTICE_KEYS:
        if k in q:
            return [Asked("practice", k, PRACTICE_SOURCES[k])]
    return []


_titles_cache: list[str] | None = None


async def known_titles(db: AsyncSession) -> list[str]:
    """可以不加书名号就认出来的书名（简体，长的在前）。按进程缓存，题名表是静态的。"""
    global _titles_cache
    if _titles_cache is None:
        rows = await db.execute(
            sql_text(
                "SELECT DISTINCT title_zh FROM buddhist_texts WHERE lang = 'lzh' AND has_content "
                "AND length(title_zh) BETWEEN 3 AND 14"
            )
        )
        names = {_t2s.convert(r[0]) for r in rows} | {k for k in CARD_WORK_ALIASES if len(k) >= 3}
        names |= {k for k in SHORT_TITLES if len(k) >= 3}
        _titles_cache = sorted((n for n in names if n[-1] in _TITLE_TAIL and len(n) >= 3), key=len, reverse=True)
    return _titles_cache


_SCOPED_SQL = (
    "SELECT te.text_id, te.juan_num, te.chunk_index, te.chunk_text, 1 - (te.embedding <=> $1::vector) AS score, "
    "COALESCE(bt.title_zh, '') AS title_zh, bt.lang, bt.source_id, bt.cbeta_id "
    "FROM text_embeddings te JOIN buddhist_texts bt ON bt.id = te.text_id "
    "WHERE te.text_id = ANY($2::int[]) AND ($3::int = 0 OR te.juan_num = $3::int) AND te.embedding IS NOT NULL "
    "ORDER BY te.embedding <=> $1::vector LIMIT 8"
)


async def _ids(db: AsyncSession, a: Asked) -> list[int]:
    if not a.cbeta_id:
        return list(await resolve_named_work(db, a.name))
    rows = await db.execute(
        sql_text("SELECT id FROM buddhist_texts WHERE cbeta_id = :c AND lang = 'lzh' AND has_content"), {"c": a.cbeta_id}
    )
    return [r[0] for r in rows]


def _pick(rows: list[dict], a: Asked) -> dict | None:
    """高僧传一卷载十几个人：只要写到这个人名（或名的后两字）的段，没有就不要，免得张冠李戴。"""
    if a.kind != "person" or not a.juan:
        return rows[0] if rows else None
    keys = (a.name, a.name[-2:])
    return next((r for r in rows if any(k in _t2s.convert(r["chunk_text"]) for k in keys)), None)


async def add_asked_sources(db: AsyncSession, query: str, embedding: list[float], selected: list[dict]) -> list[dict]:
    """点名的书、问到的人：切题的一段放最前；修行持戒：放最后。已经有这部书（这一卷）的不加。"""
    front: list[dict] = []
    back: list[dict] = []
    vec = "[" + ",".join(str(x) for x in embedding) + "]"
    for a in detect(query, await known_titles(db)):
        if a.kind == "practice" and not settings.enable_asked_practice:
            continue
        ids = await _ids(db, a)
        if not ids or any(r["text_id"] in ids and (not a.juan or r["juan_num"] == a.juan) for r in [*selected, *front]):
            continue
        conn = await db.connection()
        rows = (await conn.exec_driver_sql(_SCOPED_SQL, (vec, ids, a.juan))).mappings().all()
        hit = _pick([dict(r) for r in rows], a)
        if hit is None:
            continue
        logger.info("asked source (%s): +《%s》#%s", a.kind, hit["title_zh"], hit["juan_num"])
        (back if a.kind == "practice" else front).append(hit)
    return [*front, *selected, *back] if front or back else selected
