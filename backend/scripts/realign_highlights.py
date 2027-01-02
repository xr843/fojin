"""核对并修正前端数据里写死的高亮位置（?hl=起-止）。

首页经句、节日经句、佛教史大事的「看原文」链接带着正文里的字符位置。经文重新导入后
（哪怕只改了标点）位置就会偏，读者点过去亮的是别的字。这里按每条数据自带的引文，在它
指的那一行重新找位置。**重导任何一部经之后都要跑一遍**，有改动就提交改过的 JSON。

- 位置是码位，起止都含（与 TextReaderPage 的 ?hl= 一致）；
- 比对只看字，不看标点、空白；
- 只读数据库。定不下来的会逐条打印 ``!!``，并以退出码 1 结束；``--check`` 时位置偏了也算。

用法（在后端容器里）::

    python scripts/realign_highlights.py --in /data/hl-in --out /data/hl-out
    python scripts/realign_highlights.py --in /data/hl-in --check
"""

import argparse
import asyncio
import json
import os
import re
import sys
from collections.abc import Iterator

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))

from sqlalchemy import text as sql
from sqlalchemy.ext.asyncio import create_async_engine
from upgrade_cbeta_release import bare, is_text

from app.config import settings

LINK = re.compile(r"(/texts/(\d+)/read\?juan=(\d+)&anchor=p?(\w+)&hl=)(\d+)-(\d+)")
# 引文里的省略号把它分成几段，「｜」分开不同出处
_SPLIT = re.compile(r"…+|｜")
_CLOSING = "。，；：、？！」』》）"
_NOT_A_START = (*_CLOSING, "", " ", "\n", "\u3000")


def links(node: object, quote: str = "") -> Iterator[tuple[re.Match, str]]:
    """逐个给出链接和它所属那条数据的引文（大事的 q、经句的 text）。"""
    if isinstance(node, dict):
        quote = node.get("q") or node.get("text") or quote
        for v in node.values():
            if isinstance(v, str) and (m := LINK.search(v)):
                yield m, quote
            else:
                yield from links(v, quote)
    elif isinstance(node, list):
        for v in node:
            yield from links(v, quote)


def fragments(quote: str) -> list[str]:
    return [b for p in _SPLIT.split(quote) if (b := bare(p))]


def is_aligned(content: str, first: int, last: int, quote: str) -> bool:
    """字与某一段相同，且不是从上一句的标点起头（标点增减时最常见的偏法）。"""
    return content[first : first + 1] not in _NOT_A_START and bare(content[first : last + 1]) in fragments(quote)


def relocate(content: str, line_start: int | None, line_end: int | None, quote: str) -> tuple[int, int] | None:
    """引文中落在这一行的那一段，在正文里的起止（都含）。一段跨几行时，从哪行指过来都算；
    这一行碰到不止一段就不猜，交给人看。"""
    if line_start is None:
        return None
    end_of_line = len(content) if line_end is None else line_end
    at = [i for i, c in enumerate(content) if is_text(c)]
    flat = "".join(content[i] for i in at)
    hits = set()
    for frag in fragments(quote):
        k = flat.find(frag)
        while k >= 0:
            first, last = at[k], at[k + len(frag) - 1]
            if first < end_of_line and last >= line_start:
                hits.add((first, last))
            k = flat.find(frag, k + 1)
    if len(hits) != 1:
        return None
    first, last = hits.pop()
    while last + 1 < len(content) and content[last + 1] in _CLOSING:
        last += 1
    while content[last] in "，、；：":  # 句中停顿不带，句末标点带
        last -= 1
    return first, last


async def main(src_dir: str, out_dir: str | None) -> int:
    engine = create_async_engine(settings.database_url)
    missing = moved = 0
    async with engine.connect() as db:
        await db.execute(sql("SET TRANSACTION READ ONLY"))
        for name in sorted(os.listdir(src_dir)):
            with open(os.path.join(src_dir, name), encoding="utf8") as f:
                raw = f.read()
            new: dict[str, str] = {}
            total = 0
            for m, quote in links(json.loads(raw)):
                total += 1
                key = {"t": int(m[2]), "j": int(m[3])}
                first, last = int(m[5]), int(m[6])
                content = (
                    await db.execute(
                        sql("SELECT content FROM text_contents WHERE text_id=:t AND juan_num=:j AND lang='lzh'"), key
                    )
                ).scalar() or ""
                if is_aligned(content, first, last, quote):
                    continue
                rows = (
                    await db.execute(
                        sql(
                            "SELECT line_ref, char_offset FROM text_line_anchors"
                            " WHERE text_id=:t AND juan_num=:j ORDER BY char_offset"
                        ),
                        key,
                    )
                ).all()
                start = next((o for ref, o in rows if ref.lstrip("p") == m[4]), None)
                end = next((o for _, o in rows if start is not None and o > start), None)
                got = relocate(content, start, end, quote)
                if got is None:
                    missing += 1
                    print(f"!! {name} {m[0]} 定不下来（这一行里没有引文，或不止一段）：{quote[:60]}")
                    continue
                moved += 1
                new[m[0]] = f"{m[1]}{got[0]}-{got[1]}"
                print(f"改 {name} {m[0]} → {got[0]}-{got[1]} {content[got[0] : got[1] + 1]!r}")
            print(f"{name}：共 {total} 处")
            if out_dir:
                with open(os.path.join(out_dir, name), "w", encoding="utf8") as f:
                    f.write(LINK.sub(lambda m, new=new: new.get(m[0], m[0]), raw))
    await engine.dispose()
    print(f"偏了 {moved} 处，定不下来 {missing} 处")
    return 1 if missing or (moved and not out_dir) else 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="src", required=True)
    ap.add_argument("--out")
    ap.add_argument("--check", action="store_true", help="只核对，不写文件")
    a = ap.parse_args()
    if bool(a.out) == a.check:
        ap.error("--out 与 --check 二选一")
    sys.exit(asyncio.run(main(a.src, a.out)))
