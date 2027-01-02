"""把已在库的 CBETA 经跟到新的一版：换正文，同时把所有指着正文位置的数据一起挪好。

CBETA 一年发三版，多数改动是标点。正文一换，按字符位置或检索片段编号指着它的数据
（检索片段、跨藏对读、读者批注、读诵时间点……）就都要跟着动。直接重导 + 重建向量会让片段重新编号，
8 万多条对读随之错位；所以这里一般不重切片段，而是：

  1. 把新旧正文去掉标点空白后逐字对齐，得到「旧位置 → 新位置」的对照；
  2. 检索片段原地换成新正文里同一段字，编号不变；只有用字真变了的片段才重算向量；
  3. 跨藏对读、逐句对读、批注、读诵时间点按同一张对照表挪位置；
  4. 正文与以上改动在同一个事务里提交（向量事先算好），再重写校勘、行号、夹注、序文及其检索字段
     （它们本来就从 XML 来）。第 4 步中途断了，重跑会补做：正文已是这一版、但没记进断点文件的经，
     照样重写这些。

例外是大段补字的卷（以前整篇序或咒语没收进来）和新增的卷：原地撑大会得到一个几万字的片段，向量等于
没有，所以整卷重切、重算向量；MITRA 对读的片段编号跟着换。这种卷若有跨藏对读指着，则不重切，报出来。

只动库里已有正文的经，不建新经。以下情况整部跳过并报出来，由人看过再用 --allow 放行：新版多出卷；
用字差异过大（手工修过的卷，如資持記卷十一，重导会冲掉）；缺字「□」变多。库里有而新版没有的卷、
没有 XML 的经，--allow 也不放行。
正文一字未变的经只更新版本号与标点类型。小处手工改过的字脚本看不出来——先 --dry-run，看它列出的
「用字有变」各卷。

跑完后要做（脚本结尾也会提示）：重启后端（行号定位有进程内缓存）；用
realign_highlights.py 核对前端数据里写死的高亮位置，有改动就提交；跑一次检索回归。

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
from elasticsearch.helpers import async_bulk
from import_cbeta_canons import disk_used_pct
from sqlalchemy import select
from sqlalchemy import text as sql
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import settings
from app.core.elasticsearch import CONTENT_INDEX_NAME, init_es
from app.core.xml_parser import (
    find_all_xml_files,
    gaiji_ready,
    is_front_matter,
    parse_prefaces,
    parse_tei_apparatus,
    parse_tei_xml,
    punctuation_type,
)
from app.models.text import BuddhistText
from app.services.embedding import chunk_text, generate_embeddings_batch
from app.services.gaiji import build_normalizer

# 一卷里增删改的字超过这个比例（且超过这个字数）就当「可能不是同一份底本」，整部跳过，人看过再放行
MAX_CHANGED_RATIO = 0.05
MAX_CHANGED_CHARS = 60
EMBED_BATCH = 20
MAX_CHUNK_CHARS = 1000  # 原地撑到这么长的片段就不合用了（正常 500 字），整卷重切
MIN_CHUNK_CHARS = 10
PROBE = 12  # 容错定位时，两头各取这么多字去找

_OPENING = {"Ps", "Pi"}  # 「『《（ 之类：跟着后面的字走


def is_text(ch: str) -> bool:
    """算「字」的字符：不含标点、空白、线框符号。私用区（缺字）算字。"""
    return ch.isalnum() or unicodedata.category(ch) == "Co"


def is_glyph_code(ch: str) -> bool:
    """缺字的私用区编码。"""
    return unicodedata.category(ch) == "Co"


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
        pos = max(0, pos)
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
        pos = min(pos, len(self.old))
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

    def span(self, start: int, end: int, whole: bool = False) -> tuple[int, int]:
        """whole=True（检索片段用）：原来贴着卷首、卷末的，新版在卷首卷末补的字也收进来，不留空白；
        对读、读诵时间点指的是具体那几个字，不收。"""
        s = 0 if whole and start <= 0 else self.start(start)
        e = len(self.new) if whole and end >= len(self.old) else self.end(end)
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
    # 只容许两种不同：缺字编码换成了字；旧片段里混进的阿拉伯编号（阿含经「325（三二五）」）已去掉。
    # 般若类经文相邻几段只差一两个字，按相似度放行会配错段
    for tag, i1, i2, j1, j2 in SequenceMatcher(None, needle, text[s:e], autojunk=False).get_opcodes():
        gone = needle[i1:i2]
        glyph = len(gone) <= 3 and j2 - j1 <= 4 and any(map(is_glyph_code, gone))
        number = j1 == j2 and gone.isascii() and gone.isdigit()
        if tag != "equal" and not (glyph or number):
            return None
    return origin[s], origin[e - 1] + 1


@dataclass
class WorkPlan:
    status: str  # changed / same / skip
    reason: str = ""
    maps: dict[int, OffsetMap] = field(default_factory=dict)
    new_juans: list[int] = field(default_factory=list)


def plan_work(stored: dict[int, str], parsed: dict[int, str], allow: bool = False) -> WorkPlan:
    """这部经该怎么处理。stored / parsed = {卷号: 正文}；allow = 人看过，差异大、多出卷、「□」变多也放行。"""
    if not parsed:
        return WorkPlan("skip", "没有 XML")
    gone, added = set(stored) - set(parsed), sorted(set(parsed) - set(stored))
    if gone or (added and not allow):
        return WorkPlan(
            "skip", f"卷数对不上：库里独有 {sorted(gone)}，新版独有 {added}"
        )  # fmt: skip
    maps = {}
    for jn in sorted(stored):
        if stored[jn] == parsed[jn]:
            continue
        if not allow and parsed[jn].count("□") > stored[jn].count("□"):
            return WorkPlan("skip", f"卷 {jn} 的「□」比库里多（缺字表不全？）")
        m = OffsetMap(stored[jn], parsed[jn])
        if not allow and m.changed > MAX_CHANGED_CHARS and m.changed > MAX_CHANGED_RATIO * max(1, len(stored[jn])):
            return WorkPlan("skip", f"卷 {jn} 用字差异 {m.changed} 字，不像同一底本（手工修过？）")
        maps[jn] = m
    return WorkPlan("changed" if maps or added else "same", maps=maps, new_juans=added)


@dataclass
class JuanChunks:
    """一卷的检索片段：old = {片段编号: 旧文字}；updates = [(id, 新文字, 用字变了没有)]。"""

    old: dict[int, str]
    updates: list[tuple[int, str, bool]]
    spans: dict[int, tuple[int, int]] = field(default_factory=dict)  # {片段编号: 在新正文里的位置}


async def plan_chunks(session: AsyncSession, text_id: int, jn: int, m: OffsetMap, tally: Counter) -> JuanChunks:
    rows = (
        await session.execute(
            sql("SELECT id, chunk_index, chunk_text FROM text_embeddings WHERE text_id=:t AND juan_num=:j"),
            {"t": text_id, "j": jn},
        )
    ).all()
    flat = ("".join(c for c in m.old if is_text(c)), [i for i, c in enumerate(m.old) if is_text(c)])
    updates, spans, lost = [], {}, 0
    for cid, idx, chunk in rows:
        at = locate_chunk(m.old, chunk, idx * 450, flat)
        new = ""
        if at is not None:
            span = m.span(*at, whole=True)
            new = m.new[slice(*span)]
        if len(new.strip()) < MIN_CHUNK_CHARS:  # 找不到，或那一段新版已经没有了
            lost += 1
            continue
        spans[idx] = span
        if new != chunk:
            updates.append((cid, new, bare(new) != bare(chunk)))
    out = JuanChunks({r[1]: r[2] for r in rows}, updates, spans)
    if lost and not needs_rechunk(m, out):
        tally["片段没找到位置，保持原样"] += lost
    return out


def needs_rechunk(m: OffsetMap, c: JuanChunks) -> bool:
    """补进来的字太多，原地换文字会留下超长片段；或者有旧片段在新正文里没有了着落。"""
    return m.changed > MAX_CHANGED_CHARS and (
        len(c.spans) < len(c.old) or any(len(new) > MAX_CHUNK_CHARS for _, new, _ in c.updates)
    )


def cut(content: str) -> dict[int, str]:
    """{片段编号: 文字}，与 repair_stale_embeddings.py 同一切法。"""
    return {i: c for i, c in enumerate(chunk_text(content)) if len(c.strip()) >= MIN_CHUNK_CHARS}


def new_chunk_index(zh: str, chunks: dict[int, str], hint: int) -> int | None:
    """对读的汉文句子现在落在哪个片段：含有整句的片段里取离旧位置最近的；一个都没有就取旧位置所在的。"""
    want = bare(zh)
    near = min(chunks, key=lambda i: abs(i * 450 + 250 - hint), default=None)
    holding = [i for i, c in chunks.items() if want and want in bare(c)]
    return min(holding, key=lambda i: abs(i * 450 + 250 - hint)) if holding else near


async def rechunk(session: AsyncSession, text_id: int, jn: int, chunks: dict[int, str], vectors: list,
                  was: JuanChunks | None) -> None:  # fmt: skip
    where = {"t": text_id, "j": jn}
    await session.execute(sql("DELETE FROM text_embeddings WHERE text_id=:t AND juan_num=:j"), where)
    if chunks:
        await session.execute(
            sql("""INSERT INTO text_embeddings (text_id, juan_num, chunk_index, chunk_text, embedding)
                   VALUES (:t, :j, :i, :c, CAST(:e AS vector))"""),
            [{**where, "i": i, "c": c, "e": "[" + ",".join(map(str, v)) + "]"}
             for (i, c), v in zip(chunks.items(), vectors, strict=True)],  # fmt: skip
        )
    rows = (
        await session.execute(
            sql("""SELECT id, chunk_index, zh_text FROM mitra_alignments
                   WHERE text_id=:t AND juan_num=:j AND chunk_index IS NOT NULL"""),
            where,
        )
    ).all()
    moved = []
    for i, idx, zh in rows:
        s, e = (was.spans if was else {}).get(idx, (idx * 450, idx * 450 + 500))
        moved.append({"i": i, "c": new_chunk_index(zh, chunks, (s + e) // 2)})
    if moved:
        await session.execute(sql("UPDATE mitra_alignments SET chunk_index=:c WHERE id=:i"), moved)


async def has_pairs(session: AsyncSession, text_id: int, jn: int) -> bool:
    """有没有跨藏对读（或待审的候选）按片段编号指着这一卷。"""
    q = " UNION ALL ".join(
        f"SELECT 1 FROM {t} WHERE text_{s}_id=:t AND text_{s}_juan_num=:j"
        for t in ("alignment_pairs", "alignment_candidates") for s in "ab"
    )  # fmt: skip
    return (await session.execute(sql(f"SELECT EXISTS ({q})"), {"t": text_id, "j": jn})).scalar()


async def embed(texts: list[str]) -> list[list[float]]:
    out: list[list[float]] = []
    for k in range(0, len(texts), EMBED_BATCH):
        for attempt in range(5):
            try:
                out += await generate_embeddings_batch(texts[k : k + EMBED_BATCH])
                break
            except Exception:
                if attempt == 4:
                    raise
                await asyncio.sleep(3 * (attempt + 1))
    return out


def same_words(a: str, b: str) -> bool:
    a, b = bare(a), bare(b)
    return a == b or SequenceMatcher(None, a, b, autojunk=False).ratio() >= 0.9


async def move_pairs(session: AsyncSession, text_id: int, jn: int, m: OffsetMap, chunks: dict[int, str],
                     tally: Counter) -> None:  # fmt: skip
    """跨藏对读（片段级、逐句）的字符位置。旧位置上的字先与它该指的文字核对，对不上的（位置本来就错、
    或存的是片段内的相对位置）不动，只计数——照着错位置换算只会错得更隐蔽。"""
    where = {"t": text_id, "j": jn}
    for side in "ab":
        rows = (
            await session.execute(
                sql(f"""SELECT id, text_{side}_char_start, text_{side}_char_end, text_{side}_chunk_index
                        FROM alignment_pairs WHERE text_{side}_id=:t AND text_{side}_juan_num=:j
                          AND text_{side}_lang='lzh' AND text_{side}_char_start IS NOT NULL"""),
                where,
            )
        ).all()
        params = []
        for i, s, e, idx in rows:
            if idx in chunks and not same_words(m.old[s:e], chunks[idx]):
                tally["⚠️ 对读位置原本就对不上，没动"] += 1
                print(f"  没动 alignment_pairs id={i} {side}（text {text_id} 卷 {jn}）", flush=True)
                continue
            ns, ne = m.span(s, e)
            params.append({"i": i, "s": ns, "e": ne})
        if params:
            await session.execute(
                sql(f"UPDATE alignment_pairs SET text_{side}_char_start=:s, text_{side}_char_end=:e WHERE id=:i"), params
            )
            tally["对读挪位置"] += len(params)

        rows = (
            await session.execute(
                sql(f"""SELECT id, text_{side}_char_start, text_{side}_char_end, sent_{side}_text
                        FROM sentence_alignments WHERE text_{side}_id=:t AND text_{side}_juan_num=:j
                          AND text_{side}_lang='lzh'"""),
                where,
            )
        ).all()
        params = []
        for i, s, e, sent in rows:
            if bare(m.old[s:e]) != bare(sent):
                tally["⚠️ 逐句对读位置原本就对不上，没动"] += 1
                print(f"  没动 sentence_alignments id={i} {side}（text {text_id} 卷 {jn}）", flush=True)
                continue
            ns, ne = m.span(s, e)
            params.append({"i": i, "s": ns, "e": ne, "x": m.new[ns:ne]})
        if params:
            # 唯一约束含起点：先全部挪到互不相同的负数，再写真值，免得撞上还没挪的那一行
            await session.execute(
                sql(f"UPDATE sentence_alignments SET text_{side}_char_start=-id WHERE id = ANY(:i)"),
                {"i": [p["i"] for p in params]},
            )
            await session.execute(
                sql(f"""UPDATE sentence_alignments SET text_{side}_char_start=:s, text_{side}_char_end=:e,
                        sent_{side}_text=:x WHERE id=:i"""),
                params,
            )
            tally["逐句对读挪位置"] += len(params)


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


def apparatus_row(e: dict, stored: dict[int, str]) -> tuple:
    """一条校勘写进库里会是什么样（与 import_apparatus.import_work 同一规则），供比对。"""
    aligned = e["aligned"]
    if aligned and e["char_start"] is not None:
        span = stored.get(e["juan_num"], "")[e["char_start"] : e["char_end"]]
        aligned = span.replace("\n", "").replace(" ", "") == e["lemma"]
    readings = sorted((r["reading"], tuple(r["witnesses"]), r["resp"] or "", r["is_omission"]) for r in e["readings"])
    return (e["lemma"], e["lemma_siglum"], e["char_start"], e["char_end"], aligned, readings)


async def derived_is_current(session: AsyncSession, text_id: int, files: list, stored: dict[int, str]) -> bool:
    """正文没变的经：库里的行号、校勘、夹注、序文是否已与这一版 XML 相同。"""

    async def rows(q: str) -> list[tuple]:
        return [tuple(r) for r in (await session.execute(sql(q), {"t": text_id})).all()]

    lines: dict[tuple, int] = {}
    apps: dict[tuple, tuple] = {}
    for f in files:
        data = parse_tei_apparatus(f)
        for la in data["line_anchors"]:
            lines.setdefault((la["juan_num"], la["line"]), la["offset"])
        for e in data["entries"]:
            if e["juan_num"] is not None:
                apps.setdefault((e["juan_num"], e["app_n"]), apparatus_row(e, stored))
    have = {(j, ref): o for j, ref, o in await rows(
        "SELECT juan_num, line_ref, char_offset FROM text_line_anchors WHERE text_id=:t")}  # fmt: skip
    if have != lines:
        return False
    db_apps = {(j, n): (*rest, []) for j, n, *rest in await rows(
        """SELECT juan_num, app_n, lemma, lemma_siglum, char_start, char_end, aligned
           FROM text_apparatus WHERE text_id=:t""")}  # fmt: skip
    for j, n, reading, wit, resp, omission in await rows(
        """SELECT a.juan_num, a.app_n, r.reading, r.witnesses, r.resp, r.is_omission FROM apparatus_reading r
           JOIN text_apparatus a ON a.id = r.apparatus_id WHERE a.text_id=:t"""
    ):
        db_apps[(j, n)][-1].append((reading, tuple(wit), resp or "", omission))
    if {k: (*v[:-1], sorted(v[-1])) for k, v in db_apps.items()} != apps:
        return False

    notes = import_inline_notes.notes_for_work(files, stored)[0]
    want = sorted((jn, n["offset"], i, n["text"]) for jn, ns in notes.items() for i, n in enumerate(ns))
    if sorted(await rows("SELECT juan_num, char_offset, seq, content FROM text_inline_notes WHERE text_id=:t")) != want:
        return False
    prefaces, _ = import_prefaces.choose([p for f in files for p in parse_prefaces(f)], stored)
    want = [(i, p["juan_num"], p["title"][:200], p["content"], p["line_ref"]) for i, p in enumerate(prefaces)]
    have = await rows("SELECT seq, juan_num, title, content, line_ref FROM text_prefaces WHERE text_id=:t ORDER BY seq")
    return have == want


async def rewrite_derived(factory, es, bt_id: int, xml_dir: str, tally: Counter) -> None:
    """从 XML 来的其余数据：校勘、行号、夹注、序文，以及后两者的检索字段。可重复执行。"""
    async with factory() as session:
        counts = await import_apparatus.import_work(session, await session.get(BuddhistText, bt_id), xml_dir)
        if counts.get("anchor_juans_skipped"):
            tally["⚠️ 行号没写的卷"] += counts["anchor_juans_skipped"]
        await import_inline_notes.import_work(session, await session.get(BuddhistText, bt_id), xml_dir)
        await import_prefaces.import_work(session, await session.get(BuddhistText, bt_id), xml_dir, False)
        bt = await session.get(BuddhistText, bt_id)
        if is_front_matter(bt.cbeta_id):
            return  # 现代附文不进检索
        rows = (
            await session.execute(
                sql("""SELECT c.juan_num,
                         (SELECT string_agg(n.content, '　' ORDER BY n.seq) FROM text_inline_notes n
                           WHERE n.text_id=c.text_id AND n.juan_num=c.juan_num),
                         (SELECT string_agg(p.title || chr(10) || p.content, '　' ORDER BY p.seq) FROM text_prefaces p
                           WHERE p.text_id=c.text_id AND p.juan_num=c.juan_num)
                       FROM text_contents c WHERE c.text_id=:t AND c.lang='lzh'"""),
                {"t": bt_id},
            )
        ).all()
    # 与 index_inline_notes.py / index_prefaces.py 同一写法；没有的写 null（等于清掉旧的）
    await async_bulk(
        es,
        [
            {"_op_type": "update", "_index": CONTENT_INDEX_NAME, "_id": f"{bt_id}_{jn}_lzh",
             "doc": {"notes": notes, "prefaces": prefaces}}  # fmt: skip
            for jn, notes, prefaces in rows
        ],
    )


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
        plan = plan_work(stored, parsed, allow=cbeta_id in args.allow)
        tally[f"经：{plan.status}"] += 1
        if plan.status == "skip":
            print(f"  跳过 {cbeta_id}：{plan.reason}", flush=True)
            return plan.status
        tally["卷：只动标点空白"] += sum(m.same_text for m in plan.maps.values())
        tally["卷：用字有变"] += sum(not m.same_text for m in plan.maps.values())
        tally["卷：新增"] += len(plan.new_juans)
        if args.dry_run:
            words = {jn: m.changed for jn, m in plan.maps.items() if not m.same_text}
            words |= {jn: f"新增 {len(parsed[jn])}" for jn in plan.new_juans}
            boxes = {jn: n for jn in parsed if (n := parsed[jn].count("□") - stored.get(jn, "").count("□")) > 0}
            if boxes:
                print(f"  「□」变多 {cbeta_id}：" + "，".join(f"卷{jn} {n} 个" for jn, n in boxes.items()), flush=True)
            if words:
                print(f"  用字有变 {cbeta_id}：" + "，".join(f"卷{jn} {n} 字" for jn, n in words.items()), flush=True)
            return plan.status

        if plan.status == "same":
            # 夹注、校勘等可能变了而正文没变；也可能是上次断在后半截。逐项比对，有差别（或已是这一版、
            # 说明是重跑，检索字段是否写过无从得知）才重写——全库重写一遍是 1,100 多万条行号。
            rerun = bt.cbeta_release == args.release
            rewrite = rerun or not await derived_is_current(session, bt_id, files, stored)
            tally["正文未变、校勘夹注等有更新"] += rewrite and not rerun
            # 版本号先写：重写中途断了，重跑时认得出是 rerun，会整套再做一遍
            bt.cbeta_release, bt.cbeta_punctuation = args.release, punctuation_type(files)
            await session.commit()
            if not rewrite:
                return plan.status
        else:
            chunks = {jn: await plan_chunks(session, bt_id, jn, m, tally) for jn, m in plan.maps.items()}
            redo = {jn: cut(parsed[jn]) for jn in plan.new_juans}
            for jn, m in plan.maps.items():
                if not needs_rechunk(m, chunks[jn]):
                    continue
                if await has_pairs(session, bt_id, jn):
                    tally["⚠️ 有跨藏对读，没重切片段"] += 1
                    print(f"  没重切 {cbeta_id} 卷 {jn}：有跨藏对读指着旧片段", flush=True)
                else:
                    redo[jn] = cut(parsed[jn])
            await session.rollback()  # 等上游算向量时不占着事务
            fresh = {jn: await embed(list(c.values())) for jn, c in redo.items()}
            updates = [u for jn, c in chunks.items() if jn not in redo for u in c.updates]
            todo = [(cid, new) for cid, new, changed in updates if changed]
            vectors = await embed([new for _, new in todo])

            bt = await session.get(BuddhistText, bt_id)
            if updates:
                await session.execute(
                    sql("UPDATE text_embeddings SET chunk_text=:c WHERE id=:i"), [{"i": u[0], "c": u[1]} for u in updates]
                )
            if todo:
                await session.execute(
                    sql("UPDATE text_embeddings SET embedding=CAST(:e AS vector) WHERE id=:i"),
                    [{"i": t[0], "e": "[" + ",".join(map(str, v)) + "]"} for t, v in zip(todo, vectors, strict=True)],
                )
            for jn, c in redo.items():
                await rechunk(session, bt_id, jn, c, fresh[jn], chunks.get(jn))
            for jn, m in plan.maps.items():
                await move_pairs(session, bt_id, jn, m, chunks[jn].old, tally)
                await move_annotations_and_audio(session, bt_id, jn, m, tally)
            await import_content.import_work(
                session, es, bt, args.xml_dir, gaiji_normalizer=normalizer, release=args.release
            )
            await session.commit()
            tally["片段换文字"] += len(updates)
            tally["片段重算向量"] += len(todo)
            tally["卷：重切片段"] += len(redo)
    await rewrite_derived(factory, es, bt_id, args.xml_dir, tally)
    return plan.status


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--release", type=import_content.cbeta_release, required=True)
    ap.add_argument("--xml-dir", required=True, help="该版 xml-p5（git 标签，如 2026R3）")
    ap.add_argument("--works", help="只做这些经，逗号分隔；不给则为全部有正文的 CBETA 经")
    ap.add_argument("--exclude", default="", help="不做这些经，逗号分隔")
    ap.add_argument("--allow", default="", help="人看过、差异大也放行的经，逗号分隔")
    ap.add_argument("--done-file", help="断点文件：做完的经号，重跑时跳过")
    ap.add_argument("--dry-run", action="store_true", help="只比对、不写库")
    ap.add_argument("--max-disk-pct", type=float, default=86.0)
    args = ap.parse_args()
    args.allow = {w for w in args.allow.split(",") if w}
    if not gaiji_ready():
        ap.error("缺字表没加载到：继续跑会把缺字写成「□」")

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
            except Exception as exc:  # 一部出错不拖累其余；没记进断点文件，重跑时会接着做完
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
        print("接着：重启后端 → 跑 realign_highlights.py → 跑检索回归", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
