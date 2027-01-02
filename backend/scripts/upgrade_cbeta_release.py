"""把已在库的 CBETA 经跟到新的一版：换正文，同时把所有指着正文位置的数据一起挪好。

CBETA 一年发三版，多数改动是标点。正文一换，按字符位置或检索片段编号指着它的数据
（检索片段、跨藏对读、读者批注、读诵时间点……）就都要跟着动。直接重导 + 重建向量会让片段重新编号，
8 万多条对读随之错位；所以这里不重切片段，而是：

  1. 把新旧正文去掉标点空白后逐字对齐，得到「旧位置 → 新位置」的对照；
  2. 检索片段原地换成新正文里同一段字，编号不变；只有用字真变了的片段才重算向量；
  3. 跨藏对读、逐句对读、批注、读诵时间点按同一张对照表挪位置；
  4. 正文与以上改动在同一个事务里提交，再重写校勘、行号、夹注、序文（它们本来就从 XML 来）。

只动库里已有正文的经，不建新经。以下情况整部跳过并报出来，由人看：卷数对不上；用字差异过大
（手工修过的卷，如資持記卷十一，重导会冲掉）；没有 XML。正文一字未变的经只更新版本号与标点类型。

跑完后要做（脚本结尾也会提示）：
  python scripts/index_inline_notes.py && python scripts/index_prefaces.py   # 夹注、序文的检索字段
  重启后端（行号定位有进程内缓存）；重新生成 frontend/src/data/dailyPassages.json（高亮位置）

用法（一次性容器里跑，别在线上容器里 exec——内存上限 1GB）：
    python scripts/upgrade_cbeta_release.py --release 2026.R3 --xml-dir /data/xml-p5-2026R3 --dry-run
    python scripts/upgrade_cbeta_release.py --release 2026.R3 --xml-dir ... --works T0099,T0235
    python scripts/upgrade_cbeta_release.py --release 2026.R3 --xml-dir ... --done-file /data/up.done
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
import time
import unicodedata
from bisect import bisect_left
from collections import Counter
from dataclasses import dataclass, field
from difflib import SequenceMatcher

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import import_apparatus
import import_content
import import_inline_notes
import import_prefaces
from import_cbeta_canons import disk_used_pct
from sqlalchemy import select
from sqlalchemy import text as sql
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import settings
from app.core.elasticsearch import init_es
from app.core.xml_parser import find_all_xml_files, parse_tei_xml, punctuation_type
from app.models.text import BuddhistText
from app.services.embedding import generate_embeddings_batch
from app.services.gaiji import build_normalizer

# 一卷里增删改的字超过这个比例（且超过这个字数）就当「不是同一份底本」，整部跳过
MAX_CHANGED_RATIO = 0.05
MAX_CHANGED_CHARS = 600
EMBED_BATCH = 20
PROBE = 12  # 容错定位时，两头各取这么多字去找

_OPENING = {"Ps", "Pi"}  # 「『《（ 之类：跟着后面的字走


def is_text(ch: str) -> bool:
    """算「字」的字符：不含标点、空白、线框符号。私用区（缺字）算字。"""
    return ch.isalnum() or unicodedata.category(ch) == "Co"


class OffsetMap:
    """旧正文的字符位置 → 新正文的字符位置。"""

    def __init__(self, old: str, new: str):
        self.old, self.new = old, new
        self._ko = [i for i, c in enumerate(old) if is_text(c)]
        self._kn = [i for i, c in enumerate(new) if is_text(c)]
        so, sn = "".join(old[i] for i in self._ko), "".join(new[i] for i in self._kn)
        self.same_text = so == sn
        self.changed = 0
        if self.same_text:
            self._fwd = self._back = None
            return
        # _fwd[k]：旧第 k 个字（被删则取其后第一个还在的）在新正文里的序号；_back[k]：被删则取其前一个
        n = len(so)
        self._fwd, self._back = [0] * n, [0] * n
        for tag, i1, i2, j1, j2 in SequenceMatcher(None, so, sn, autojunk=False).get_opcodes():
            if tag == "equal":
                for d in range(i2 - i1):
                    self._fwd[i1 + d] = self._back[i1 + d] = j1 + d
                continue
            self.changed += max(i2 - i1, j2 - j1)
            for d in range(i2 - i1):
                if i2 - i1 == j2 - j1:  # 等长替换：逐字对应
                    self._fwd[i1 + d] = self._back[i1 + d] = j1 + d
                else:  # 换成不等长的一段：起点取整段之首，终点取整段之末
                    self._fwd[i1 + d] = j1
                    self._back[i1 + d] = j2 - 1

    def start(self, pos: int) -> int:
        if pos <= 0:
            return 0
        k = bisect_left(self._ko, pos)
        if k >= len(self._ko):
            return len(self.new)
        j = k if self.same_text else self._fwd[k]
        if j >= len(self._kn):
            return len(self.new)
        at = self._kn[j]
        if self._ko[k] != pos:  # 原来从标点起：把紧挨在前的开引号、开括号带上
            while at > 0 and unicodedata.category(self.new[at - 1]) in _OPENING:
                at -= 1
        return at

    def end(self, pos: int) -> int:
        """终点（不含）。"""
        if pos >= len(self.old):
            return len(self.new)
        k = bisect_left(self._ko, pos) - 1
        if k < 0:
            return 0
        j = k if self.same_text else self._back[k]
        if j < 0:
            return 0
        at = self._kn[j] + 1
        if self._ko[k] + 1 != pos:  # 原来收在标点：把紧跟在后的句读、闭引号带上，到换行或开引号为止
            while at < len(self.new) and not is_text(self.new[at]) and self.new[at] != "\n":
                if unicodedata.category(self.new[at]) in _OPENING:
                    break
                at += 1
        return at

    def span(self, start: int, end: int) -> tuple[int, int]:
        s, e = self.start(start), self.end(end)
        return (s, e) if e >= s else (s, s)


def bare(s: str) -> str:
    return "".join(c for c in s if is_text(c))


def locate_chunk(old: str, chunk: str, expected: int, flat: tuple[str, list[int]]) -> tuple[int, int] | None:
    """检索片段在旧正文里的位置：先逐字找，找不到再去标点找；出现多次取离预期位置最近的。"""

    def nearest(hay: str, needle: str, at: int) -> int | None:
        best = None
        i = hay.find(needle)
        while i >= 0:
            if best is None or abs(i - at) < abs(best - at):
                best = i
            elif i > at:
                break
            i = hay.find(needle, i + 1)
        return best

    i = nearest(old, chunk, expected)
    if i is not None:
        return i, i + len(chunk)
    text, origin = flat
    needle = bare(chunk)
    if len(needle) < 10:
        return None
    guess = bisect_left(origin, expected)
    k = nearest(text, needle, guess)
    if k is not None:
        return origin[k], origin[k + len(needle) - 1] + 1

    # 个别字对不上（旧片段里的缺字还是私用区编码，正文后来换成了通行字）：从两头各找一小段对得上的，
    # 定出首尾，再核对整段确实是同一段话
    def probe(offsets) -> tuple[int, int] | None:
        for off in offsets:
            p = needle[off : off + PROBE]
            if len(p) == PROBE and (at := nearest(text, p, guess + off)) is not None:
                return at, off
        return None

    last = len(needle) - PROBE
    head, tail = probe(range(0, last + 1, 3)), probe(range(last, -1, -3))
    if not head or not tail:
        return None
    s, e = max(0, head[0] - head[1]), min(len(text), tail[0] + len(needle) - tail[1])
    if not 0.9 * len(needle) <= e - s <= 1.1 * len(needle):
        return None
    if SequenceMatcher(None, needle, text[s:e], autojunk=False).ratio() < 0.9:
        return None
    return origin[s], origin[e - 1] + 1


@dataclass
class WorkPlan:
    status: str  # changed / same / skip
    reason: str = ""
    maps: dict[int, OffsetMap] = field(default_factory=dict)


def plan_work(stored: dict[int, str], parsed: dict[int, str]) -> WorkPlan:
    """这部经该怎么处理。stored / parsed = {卷号: 正文}。"""
    if not parsed:
        return WorkPlan("skip", "没有 XML")
    if set(stored) != set(parsed):
        return WorkPlan(
            "skip", f"卷数对不上：库里独有 {sorted(set(stored) - set(parsed))}，新版独有 {sorted(set(parsed) - set(stored))}"
        )  # fmt: skip
    maps = {}
    for jn in sorted(stored):
        if stored[jn] == parsed[jn]:
            continue
        m = OffsetMap(stored[jn], parsed[jn])
        if m.changed > MAX_CHANGED_CHARS and m.changed > MAX_CHANGED_RATIO * max(1, len(stored[jn])):
            return WorkPlan("skip", f"卷 {jn} 用字差异 {m.changed} 字，不像同一底本（手工修过？）")
        maps[jn] = m
    return WorkPlan("changed" if maps else "same", maps=maps)


async def move_chunks(session: AsyncSession, text_id: int, jn: int, m: OffsetMap, tally: Counter) -> list[int]:
    """检索片段原地换成新正文；返回用字变了、要重算向量的片段 id。"""
    rows = (
        await session.execute(
            sql("SELECT id, chunk_index, chunk_text FROM text_embeddings WHERE text_id=:t AND juan_num=:j ORDER BY chunk_index"),
            {"t": text_id, "j": jn},
        )
    ).all()  # fmt: skip
    flat = ("".join(c for c in m.old if is_text(c)), [i for i, c in enumerate(m.old) if is_text(c)])
    updates, reembed = [], []
    for cid, idx, chunk in rows:
        at = locate_chunk(m.old, chunk, idx * 450, flat)
        if at is None:
            tally["片段没找到位置，保持原样"] += 1
            continue
        s, e = m.span(*at)
        new = m.new[s:e]
        if len(new.strip()) < 10:
            tally["片段没找到位置，保持原样"] += 1
            continue
        if new == chunk:
            continue
        updates.append({"i": cid, "c": new})
        if bare(new) != bare(chunk):
            reembed.append(cid)
    if updates:
        await session.execute(sql("UPDATE text_embeddings SET chunk_text=:c WHERE id=:i"), updates)
    tally["片段换文字"] += len(updates)
    return reembed


async def move_pairs(session: AsyncSession, text_id: int, jn: int, m: OffsetMap, tally: Counter) -> None:
    """跨藏对读（片段级、逐句）的字符位置。"""
    for table, side in (("alignment_pairs", "a"), ("alignment_pairs", "b"),
                        ("sentence_alignments", "a"), ("sentence_alignments", "b")):  # fmt: skip
        rows = (
            await session.execute(
                sql(f"""SELECT id, text_{side}_char_start, text_{side}_char_end FROM {table}
                        WHERE text_{side}_id=:t AND text_{side}_juan_num=:j AND text_{side}_lang='lzh'
                          AND text_{side}_char_start IS NOT NULL"""),
                {"t": text_id, "j": jn},
            )
        ).all()
        if not rows:
            continue
        params = [{"i": i, "s": (p := m.span(s, e))[0], "e": p[1], "x": m.new[p[0] : p[1]]} for i, s, e in rows]
        extra = f", sent_{side}_text=:x" if table == "sentence_alignments" else ""
        if not extra:
            params = [{k: v for k, v in p.items() if k != "x"} for p in params]
        await session.execute(
            sql(f"UPDATE {table} SET text_{side}_char_start=:s, text_{side}_char_end=:e{extra} WHERE id=:i"), params
        )
        tally[f"{table} 挪位置"] += len(params)


async def move_annotations_and_audio(session: AsyncSession, text_id: int, jn: int, m: OffsetMap, tally: Counter) -> None:
    where = {"t": text_id, "j": jn}
    rows = (
        await session.execute(
            sql("SELECT id, start_pos, end_pos FROM annotations WHERE text_id=:t AND juan_num=:j"), where
        )
    ).all()
    if rows:
        # 批注的 end_pos 与读者划选时所存一致：终点不含；起止相同的（整卷批注）只挪起点
        params = []
        for i, s, e in rows:
            ns, ne = m.span(s, e) if e > s else (m.start(s),) * 2
            params.append({"i": i, "s": ns, "e": ne})
        await session.execute(sql("UPDATE annotations SET start_pos=:s, end_pos=:e WHERE id=:i"), params)
        tally["批注挪位置"] += len(params)
    audio = (
        await session.execute(
            sql("SELECT id FROM text_audio WHERE text_id=:t AND juan_num=:j"), where  # lang 是读音（zh），不是正文语言
        )
    ).all()
    for (aid,) in audio:
        cues = (
            await session.execute(sql("SELECT id, char_start, char_end FROM text_audio_cues WHERE audio_id=:a"), {"a": aid})
        ).all()  # fmt: skip
        params = [{"i": i, "s": (p := m.span(s, e))[0], "e": p[1]} for i, s, e in cues]
        if params:
            await session.execute(sql("UPDATE text_audio_cues SET char_start=:s, char_end=:e WHERE id=:i"), params)
        if not m.same_text:
            tally["⚠️ 有录音的卷用字变了"] += 1
        tally["读诵时间点挪位置"] += len(params)


async def reembed(factory, ids: list[int]) -> int:
    """重算这些片段的向量。不在事务里等上游。"""
    done = 0
    for k in range(0, len(ids), EMBED_BATCH):
        batch = ids[k : k + EMBED_BATCH]
        async with factory() as s:
            rows = (
                await s.execute(sql("SELECT id, chunk_text FROM text_embeddings WHERE id = ANY(:i)"), {"i": batch})
            ).all()
        for attempt in range(5):
            try:
                vecs = await generate_embeddings_batch([r[1] for r in rows])
                break
            except Exception:
                if attempt == 4:
                    raise
                await asyncio.sleep(3 * (attempt + 1))
        async with factory() as s:
            await s.execute(
                sql("UPDATE text_embeddings SET embedding=CAST(:e AS vector) WHERE id=:i"),
                [{"i": r[0], "e": "[" + ",".join(map(str, v)) + "]"} for r, v in zip(rows, vecs, strict=True)],
            )
            await s.commit()
        done += len(rows)
    return done


async def upgrade_work(factory, es, bt_id: int, args, normalizer, tally: Counter) -> str:
    async with factory() as session:
        bt = await session.get(BuddhistText, bt_id)
        cbeta_id = bt.cbeta_id
        files = find_all_xml_files(cbeta_id, args.xml_dir)
        parsed: dict[int, str] = {}
        for f in files:
            for j in parse_tei_xml(f):
                parsed.setdefault(j["juan_num"], j["content"])
        stored = dict(
            (
                await session.execute(
                    sql("SELECT juan_num, content FROM text_contents WHERE text_id=:t AND lang='lzh'"), {"t": bt_id}
                )
            ).all()
        )
        plan = plan_work(stored, parsed)
        tally[f"经：{plan.status}"] += 1
        if plan.status == "skip":
            print(f"  跳过 {cbeta_id}：{plan.reason}", flush=True)
            return plan.status
        tally["卷：只动标点空白"] += sum(m.same_text for m in plan.maps.values())
        tally["卷：用字有变"] += sum(not m.same_text for m in plan.maps.values())
        if args.dry_run:
            return plan.status
        if plan.status == "same":
            bt.cbeta_release, bt.cbeta_punctuation = args.release, punctuation_type(files)
            await session.commit()
            return plan.status

        todo: list[int] = []
        for jn, m in plan.maps.items():
            todo += await move_chunks(session, bt_id, jn, m, tally)
            await move_pairs(session, bt_id, jn, m, tally)
            await move_annotations_and_audio(session, bt_id, jn, m, tally)
        await import_content.import_work(
            session, es, bt, args.xml_dir, gaiji_normalizer=normalizer, release=args.release
        )
        await session.commit()

        bt = await session.get(BuddhistText, bt_id)
        counts = await import_apparatus.import_work(session, bt, args.xml_dir)
        if counts.get("anchor_juans_skipped"):
            tally["⚠️ 行号没写的卷"] += counts["anchor_juans_skipped"]
        await import_inline_notes.import_work(session, await session.get(BuddhistText, bt_id), args.xml_dir)
        await import_prefaces.import_work(session, await session.get(BuddhistText, bt_id), args.xml_dir, False)
    if todo:
        tally["片段重算向量"] += await reembed(factory, todo)
    return plan.status


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--release", type=import_content.cbeta_release, required=True)
    ap.add_argument("--xml-dir", required=True, help="该版 xml-p5（git 标签，如 2026R3）")
    ap.add_argument("--works", help="只做这些经，逗号分隔；不给则为全部有正文的 CBETA 经")
    ap.add_argument("--exclude", default="", help="不做这些经，逗号分隔")
    ap.add_argument("--done-file", help="断点文件：做完的经号，重跑时跳过")
    ap.add_argument("--dry-run", action="store_true", help="只比对、不写库")
    ap.add_argument("--max-disk-pct", type=float, default=86.0)
    args = ap.parse_args()

    done: set[str] = set()
    if args.done_file and os.path.exists(args.done_file):
        with open(args.done_file) as f:
            done = set(f.read().split())
    skip = done | {w for w in args.exclude.split(",") if w}

    engine = create_async_engine(settings.database_url)
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    es = None if args.dry_run else (await init_es()).options(request_timeout=120, retry_on_timeout=True, max_retries=3)
    tally: Counter = Counter()
    failed: list[str] = []
    t0 = time.time()
    try:
        async with factory() as s:
            normalizer = None if args.dry_run else await build_normalizer(s)
            q = (
                select(BuddhistText.id, BuddhistText.cbeta_id)
                .where(BuddhistText.cbeta_release.is_not(None), BuddhistText.has_content.is_(True))
                .order_by(BuddhistText.cbeta_id)
            )
            if args.works:
                q = q.where(BuddhistText.cbeta_id.in_(args.works.split(",")))
            works = [(i, c) for i, c in (await s.execute(q)).all() if c not in skip]
        print(f"{len(works)} 部待处理（已跳过 {len(skip)}）", flush=True)
        for n, (tid, cid) in enumerate(works, 1):
            pct = disk_used_pct("/app")
            if not args.dry_run and pct >= args.max_disk_pct:
                print(f"🛑 磁盘 {pct:.1f}% ≥ {args.max_disk_pct}%，停在 {cid} 之前；已完成的不受影响", flush=True)
                return 1
            try:
                status = await upgrade_work(factory, es, tid, args, normalizer, tally)
            except Exception as exc:  # 一部出错不拖累其余；整部回滚，重跑时会再做
                failed.append(cid)
                print(f"  失败 {cid}：{type(exc).__name__}: {str(exc)[:300]}", flush=True)
                continue
            if args.done_file and not args.dry_run and status != "skip":
                with open(args.done_file, "a") as f:
                    f.write(cid + "\n")
            if n % 100 == 0 or n == len(works):
                print(f"  {n}/{len(works)}（{cid}） 磁盘 {pct:.1f}% {time.time() - t0:.0f}s {dict(tally)}", flush=True)
    finally:
        if es is not None:
            await es.close()
        await engine.dispose()
    print(f"完成：{dict(tally)}；失败 {len(failed)} {failed[:20]}", flush=True)
    if not args.dry_run:
        print("接着：index_inline_notes.py、index_prefaces.py → 重启后端 → 重新生成 dailyPassages.json", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
