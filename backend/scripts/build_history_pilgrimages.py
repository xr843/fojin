"""求法僧「据本人游记」行程 → frontend/public/history-pilgrimages.json。

人工整理的逐站数据在 history_pilgrimages.json（同目录）：地名、原句、坐标、年份。本脚本只做两件事：
1. 校验每一站的原句在佛津经文库里逐字存在且只出现一次（去掉换行后比对）——写错一个字就报错停下；
2. 由原句位置算出卷号与行号（text_line_anchors），生成阅读页链接，不靠人手填行号。

用法（一次性容器，生产库只读）：
    python scripts/build_history_pilgrimages.py frontend/public/history-pilgrimages.json
本机核对（不连库，用导出的经文 JSON：{cbeta: {tid, title, juan: {n: {c, a: [[offset, line_ref]]}}}}）：
    python scripts/build_history_pilgrimages.py out.json --texts texts.json
"""

from __future__ import annotations

import argparse
import asyncio
import bisect
import json
import re
import sys
from pathlib import Path

CURATED = Path(__file__).with_name("history_pilgrimages.json")
KEEP = ("n", "pl", "lon", "lat", "y", "ya", "gq", "sea")


async def load_texts_from_db(cbetas: list[str]) -> dict:
    from sqlalchemy import text as sql

    from app.database import async_session

    out: dict = {}
    async with async_session() as db:
        for cb in cbetas:
            tid, title = (
                await db.execute(sql("SELECT id, title_zh FROM buddhist_texts WHERE cbeta_id=:c"), {"c": cb})
            ).one()
            rows = (
                await db.execute(
                    sql("SELECT juan_num, content FROM text_contents WHERE text_id=:t AND lang='lzh'"), {"t": tid}
                )
            ).all()
            anc = (
                await db.execute(
                    sql(
                        "SELECT juan_num, char_offset, line_ref FROM text_line_anchors "
                        "WHERE text_id=:t ORDER BY juan_num, char_offset"
                    ),
                    {"t": tid},
                )
            ).all()
            juan = {str(j): {"c": c, "a": []} for j, c in rows}
            for j, o, r in anc:
                if str(j) in juan:
                    juan[str(j)]["a"].append([o, r])
            out[cb] = {"tid": tid, "title": title, "juan": juan}
    return out


def locate(text: dict, q: str) -> tuple[str, str]:
    """原句在哪一卷、哪一行。去掉换行比对；必须恰好出现一次。"""
    hits = []
    for j, v in text["juan"].items():
        c = v["c"]
        keep = [i for i, ch in enumerate(c) if ch not in "\r\n"]
        flat = "".join(c[i] for i in keep)
        start = flat.find(q)
        while start >= 0:
            hits.append((j, keep[start], v["a"]))
            start = flat.find(q, start + 1)
    if len(hits) != 1:
        raise ValueError(f"原句出现 {len(hits)} 次（须恰好 1 次）：{q}")
    j, pos, anchors = hits[0]
    offs = [o for o, _ in anchors]
    k = bisect.bisect_right(offs, pos) - 1
    if k < 0:
        raise ValueError(f"原句前没有行号：{q}")
    return j, anchors[k][1]


def first_mention(text: dict, name: str) -> str | None:
    """地名在另一部書（如《大唐西域記》）裏第一次出現的那一行：阅读页链接。找不到就不给。"""
    for j in sorted(text["juan"], key=int):
        v = text["juan"][j]
        c = v["c"]
        keep = [i for i, ch in enumerate(c) if ch not in "\r\n"]
        flat = "".join(c[i] for i in keep)
        # 先找此國條的開頭（「某國，周……」「某國，東西……」），找不到再退回第一次出現
        k = next((m.start() for m in re.finditer(re.escape(name) + r"[，、]?(?:周|東西|南北)", flat)), -1)
        if k < 0:
            k = flat.find(name)
        if k >= 0:
            offs = [o for o, _ in v["a"]]
            a = bisect.bisect_right(offs, keep[k]) - 1
            if a >= 0:
                return f"/texts/{text['tid']}/read?juan={j}&anchor=p{v['a'][a][1].split('_p')[-1]}"
    return None


def build(curated: dict, texts: dict) -> dict:
    out = {}
    for pid, p in curated.items():
        if pid.startswith("_"):
            continue
        stops, last_y, errs = [], None, []
        for s in p["stops"]:
            src = s.get("src", p["src"])
            text = texts[src]
            try:
                j, line = locate(text, s["q"])
            except ValueError as e:
                errs.append(f"{s['n']}：{e}")
                continue
            if s.get("y") is not None:
                if last_y is not None and s["y"] < last_y:
                    raise ValueError(f"{pid} 年份倒退：{s['n']} {s['y']} < {last_y}")
                last_y = s["y"]
            st = {k: s[k] for k in KEEP if k in s}
            st["q"] = s["q"]
            st["lh"] = f"{src}_p{line}"
            st["u"] = f"/texts/{text['tid']}/read?juan={j}&anchor=p{line.split('_p')[-1]}"
            if p.get("see") and len(s["n"]) >= 2:
                x = first_mention(texts[p["see"]], s.get("xn", s["n"]))
                if x:
                    st["x"] = x
            stops.append(st)
        if errs:
            raise ValueError(f"{pid} 有 {len(errs)} 站原句核不上：\n" + "\n".join(errs))
        out[pid] = {"b": p["b"], "src": p["src"], "stops": stops}
        if p.get("see"):
            out[pid]["see"] = texts[p["see"]]["title"]
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--texts", help="导出的经文 JSON（本机核对用，不连库）")
    args = ap.parse_args(argv)
    curated = json.loads(CURATED.read_text(encoding="utf-8"))
    cbetas = sorted(
        {p["src"] for k, p in curated.items() if not k.startswith("_")}
        | {s["src"] for k, p in curated.items() if not k.startswith("_") for s in p["stops"] if "src" in s}
        | {p["see"] for k, p in curated.items() if not k.startswith("_") and p.get("see")}
    )
    if args.texts:
        texts = json.loads(Path(args.texts).read_text(encoding="utf-8"))
    else:
        texts = asyncio.run(load_texts_from_db(cbetas))
    try:
        pilgrims = build(curated, texts)
    except ValueError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1
    data = {
        "source": "佛津經文庫（CBETA）：求法僧本人游記，逐站人工整理並對照原文核過",
        "note": "ya=年份據書中夏坐、住留次第推算；gq=位置為推定或有異說",
        "pilgrims": pilgrims,
    }
    Path(args.out).write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print("pilgrims", {k: len(v["stops"]) for k, v in pilgrims.items()})
    return 0


if __name__ == "__main__":
    sys.exit(main())
