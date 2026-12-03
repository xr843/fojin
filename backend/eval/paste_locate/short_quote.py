"""短引文出处定位评测（2026-12-03，判据写在跑之前）。容器内运行：

    docker exec -e PYTHONPATH=/tmp/sq:/app -w /app fojin-backend python -u /tmp/sq/short_quote.py

起因：DILAbot 同题对比里「一切有为法，如梦幻泡影」出自哪里——10 个汉字低于定位门槛 12，
没定位到《金刚经》，回答把出处标成《大般若经》卷1。新增：引号里 6–11 个汉字的短句，只在
大正藏经律论本身（T0001–T1692）里找，含它的经律论 ≤8 部才注入经号最小的一部。

门（全部满足才上线）：
- A 世俗误注入：独立集 A 的名句截成 6–11 字，包成「X」出自哪里？——注入 ≤ 1 条。
- B 真经文：从经律论随机抽 60 句 6–11 字短句（种子固定），包成「X」出自哪部经？——
  凡注入的，注入块必须逐字含该句且是经律论（100%）；注入率单独报告（多部共有会被拒，属预期）。
- C 名句：列表中的出处应与括号里的经号一致（报告，不设门；套语被拒属预期）。
"""

from __future__ import annotations

import asyncio
import random
import re

from sqlalchemy import text as sql_text

from app.core.elasticsearch import get_es, init_es
from app.database import async_session

try:
    from passage_locator import _SPLIT_RE, fast_normalise, han_count, locate_pasted_passage
except ImportError:
    from app.services.passage_locator import _SPLIT_RE, fast_normalise, han_count, locate_pasted_passage

from independent import SECULAR

FAMOUS = [
    ("一切有为法，如梦幻泡影", "T0235"), ("应无所住而生其心", "T0235"), ("色不异空，空不异色", "T0251"),
    ("若以色见我，以音声求我", "T0235"), ("是法平等，无有高下", "T0235"), ("制心一处，无事不办", "T0389"),
    ("心无罣碍，无罣碍故", "T0251"), ("诸恶莫作，众善奉行", "?"), ("一切众生皆有佛性", "T0374"),
    ("菩提本无树", "非经律论"), ("三界唯心，万法唯识", "?"), ("一即一切，一切即一", "?"),
]


def trim(line: str) -> str | None:
    out = ""
    for c in _SPLIT_RE.split(line):
        if not c:
            continue
        cand = (out + "，" + c) if out else c
        if han_count(cand) > 11:
            break
        out = cand
    return out if han_count(out) >= 6 else None


async def ask(msg: str):
    async with async_session() as db:
        return await locate_pasted_passage(get_es(), db, msg)


async def main() -> None:
    await init_es()
    a_lines = [t for lst in SECULAR.values() for ln in lst if (t := trim(ln))]
    a_hits = []
    for t in a_lines:
        loc = await ask(f"「{t}」出自哪里？")
        if loc:
            a_hits.append((t, loc.chunk.get("cbeta_id"), loc.chunk.get("title_zh")))
    print(f"A 世俗误注入 {len(a_hits)}/{len(a_lines)}（门 ≤1）")
    for h in a_hits:
        print("   ", h)

    async with async_session() as db:
        rows = (await db.execute(sql_text(
            "SELECT tc.content, bt.cbeta_id FROM text_contents tc JOIN buddhist_texts bt ON bt.id = tc.text_id "
            "WHERE bt.cbeta_id >= 'T0001' AND bt.cbeta_id < 'T1693' AND bt.lang = 'lzh' "
            "ORDER BY md5(tc.text_id::text || '-' || tc.juan_num::text || 'sq1203') LIMIT 400"
        ))).all()
    rng = random.Random(1203)
    b = []
    for content, cid in rows:
        sents = [s for s in re.split(r"[。！？；]", re.sub(r"\s+", "", content or "")) if 6 <= han_count(s) <= 11]
        if sents:
            b.append((rng.choice(sents), cid))
        if len(b) >= 60:
            break
    inj = bad = 0
    for s, cid in b:
        loc = await ask(f"「{s}」出自哪部经？")
        if not loc:
            continue
        inj += 1
        ok = fast_normalise(s) in fast_normalise(loc.chunk.get("chunk_text") or "") and "T0001" <= (loc.chunk.get("cbeta_id") or "") < "T1693"
        if not ok:
            bad += 1
            print("    B 错注入:", s, cid, "→", loc.chunk.get("cbeta_id"))
    print(f"B 真经文 {len(b)} 句：注入 {inj}，其中不含该句/非经律论 {bad}（门 0）")

    for q, want in FAMOUS:
        loc = await ask(f"「{q}」出自哪部经？")
        got = f"{loc.chunk.get('cbeta_id')} {loc.chunk.get('title_zh')} 共{loc.texts_with_window}部" if loc else "未注入"
        print(f"C {q} 期望 {want} → {got}")


asyncio.run(main())
