"""Import CBETA prefaces (序 / 敘) into text_prefaces.

Only touches text_prefaces; idempotent per work (delete + reinsert). A preface whose opening is
already in the stored body (資持記 juan 11 was repaired by hand with its preface in) is skipped,
and so is one for a juan the work doesn't have.

Run in a one-off container, not the live backend (imports can exceed its 1GB limit):
    python scripts/import_prefaces.py --work X0614 [--dry-run]
    python scripts/import_prefaces.py --all [--xml-dir /xml]
"""

import argparse
import asyncio
import os
import re
import sys

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.config import settings
from app.core.xml_parser import find_all_xml_files, parse_prefaces
from app.models.text import BuddhistText, TextContent, TextPreface

DEFAULT_XML_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "xml-p5")
PROBE_CHARS = 30


def _flat(s: str) -> str:
    return re.sub(r"[\W_]+", "", s)


def choose(prefaces: list[dict], stored: dict[int, str]) -> tuple[list[dict], int]:
    """(要写入的, 跳过的条数)。stored = {卷号: 库里正文}。"""
    flat = {j: _flat(c) for j, c in stored.items()}
    keep, skipped = [], 0
    for p in prefaces:
        probe = _flat(p["content"])[:PROBE_CHARS]
        if p["juan_num"] not in stored or not probe or any(probe in c for c in flat.values()):
            skipped += 1
        else:
            keep.append(p)
    return keep, skipped


async def import_work(session: AsyncSession, bt: BuddhistText, xml_dir: str, dry_run: bool) -> tuple[int, int, int]:
    xml_files = find_all_xml_files(bt.cbeta_id, xml_dir)
    prefaces = [p for f in xml_files if _has_preface(f) for p in parse_prefaces(f)]
    if not prefaces:
        if xml_files and not dry_run:  # 有 XML 但（新版）已无序：旧的要删
            await session.execute(delete(TextPreface).where(TextPreface.text_id == bt.id))
            await session.commit()
        return 0, 0, 0
    rows = await session.execute(
        select(TextContent.juan_num, TextContent.content).where(TextContent.text_id == bt.id, TextContent.lang == "lzh")
    )
    keep, skipped = choose(prefaces, dict(rows.all()))
    if not dry_run:
        await session.execute(delete(TextPreface).where(TextPreface.text_id == bt.id))
        session.add_all(
            TextPreface(text_id=bt.id, seq=i, juan_num=p["juan_num"], title=p["title"][:200], content=p["content"],
                        char_count=p["char_count"], line_ref=p["line_ref"])  # fmt: skip
            for i, p in enumerate(keep)
        )
        await session.commit()
    session.expunge_all()
    return len(keep), skipped, sum(p["char_count"] for p in keep)


def _has_preface(path) -> bool:
    with open(path, encoding="utf8") as f:
        return 'type="xu"' in f.read()


async def main() -> None:
    ap = argparse.ArgumentParser(description="Import CBETA prefaces (序)")
    ap.add_argument("--work")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--dry-run", action="store_true", help="count only, write nothing")
    ap.add_argument("--xml-dir", default=DEFAULT_XML_DIR)
    args = ap.parse_args()
    if not args.work and not args.all:
        ap.error("--work or --all is required")
    engine = create_async_engine(settings.database_url)
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            q = select(BuddhistText).where(BuddhistText.lang == "lzh").order_by(BuddhistText.cbeta_id)
            if args.work:
                q = q.where(BuddhistText.cbeta_id == args.work)
            works = n = skipped = chars = 0
            for i, bt in enumerate((await session.execute(q)).scalars().all(), 1):
                k, s, c = await import_work(session, bt, args.xml_dir, args.dry_run)
                works, n, skipped, chars = works + bool(k), n + k, skipped + s, chars + c
                if i % 500 == 0:
                    print(f"  {i} 部：有序 {works} 部 {n} 篇 {chars} 字，跳过 {skipped}", flush=True)
            print(f"完成{'（试跑，未写入）' if args.dry_run else ''}：{works} 部 {n} 篇 {chars} 字，跳过 {skipped} 篇")
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
