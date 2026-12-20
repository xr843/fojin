"""RAG retrieval: pgvector semantic similarity search + reranking."""

import asyncio
import logging
import re
import time

import httpx
from opencc import OpenCC
from sqlalchemy import or_, select
from sqlalchemy import text as sql_text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from app.config import settings
from app.core.elasticsearch import get_es
from app.core.metrics import timed_rag_retrieval
from app.database import async_session
from app.models.dictionary import DictionaryEntry
from app.schemas.chat import ChatSource
from app.services.asked_sources import add_asked_sources
from app.services.embedding import (
    generate_embedding,
    lzh_quantized_search,
    similarity_search,
    source_similarity_search,
)
from app.services.named_works import MAX_NAMED_WORKS, resolve_named_work
from app.services.passage_locator import inject_located, locate_pasted_passage
from app.services.precise_retrieval import try_precise_text_retrieval
from app.services.urn import build_urn

logger = logging.getLogger(__name__)

# Minimum first-stage (vector cosine) score for a chunk to survive into the
# rerank candidate pool. Kept deliberately low because the cross-encoder reranker
# — not this coarse cosine floor — is the real relevance filter: a base sutra can
# lose the cosine race to its own dense commentaries yet score highest under the
# reranker, so an aggressive pre-filter here would discard it before the reranker
# ever sees it. The final top-MAX_CONTEXT_CHUNKS is chosen on the blended
# (vector + cross-encoder) score, which keeps genuine noise out of the answer.
MIN_RELEVANCE_SCORE = 0.25

# Maximum chunks to send to LLM after reranking (fewer but more relevant = better answers)
MAX_CONTEXT_CHUNKS = 5

# Upper bound on candidates cross-encoded per query (latency/cost + request-size
# guardrail). The post-dedup pool is well under this today; it just caps growth.
RERANK_CANDIDATE_LIMIT = 32

# Trilingual RAG: enable per-language retrieval + alignment-aware merging.
# When True, retrieve_rag_context fetches separately from lzh/pi/bo and then
# attaches parallel_chunks to primary hits via alignment_pairs lookup.
# Controlled by env var so it can be disabled in one place if needed.
ENABLE_PARALLEL_RAG = settings.enable_parallel_rag if hasattr(settings, "enable_parallel_rag") else True
# 贴原文定位（passage_locator）。上线依据见 eval/paste_locate/GATE.md。
ENABLE_PASTE_LOCATE = settings.enable_paste_locate

# 中文检索臂漏空兜底（_lzh_empty_fallback）。上线依据见迁移 0186 的文档串。
ENABLE_LZH_EMPTY_FALLBACK = settings.enable_lzh_empty_fallback

# Feed imported MITRA parallels (mitra_alignments, ~908K Skt/Tib↔汉 sentence
# pairs, chunk-anchored on the 汉 side) into the LLM context alongside the
# self-built alignment_pairs. MITRA's foreign side is inline source text with
# no ingested chunk, so it is LLM-context-only (never a clickable citation).
ENABLE_MITRA_RAG_PARALLELS = (
    settings.enable_mitra_rag_parallels if hasattr(settings, "enable_mitra_rag_parallels") else True
)
MITRA_CANDIDATE_K = 8  # MITRA rows fetched per primary chunk to rank (candidate pool)
MITRA_PARALLEL_SHOW = 2  # max MITRA parallels rendered per primary (new langs only)

# Quality gate on the MITRA candidate pool: keep only rows whose proxy quality
# score (mitra_e_score) clears MITRA_MIN_SCORE, and fetch best-scored first so
# the top-K pool is the highest-quality one. The predicate is NULL-PERMISSIVE —
# unscored rows still flow, so this is a no-op until a prod backfill populates
# mitra_e_score. Set enable_mitra_score_gate false to drop the predicate and
# restore the pre-gate confidence ordering (byte-for-byte the old behavior).
ENABLE_MITRA_SCORE_GATE = (
    settings.enable_mitra_score_gate if hasattr(settings, "enable_mitra_score_gate") else True
)
MITRA_MIN_SCORE = settings.mitra_min_score if hasattr(settings, "mitra_min_score") else 0.30

# Display labels for parallel-language annotations in the [跨藏对读] block.
_LANG_LABEL = {"pi": "巴利", "bo": "藏", "sa": "梵", "en": "英", "lzh": "汉"}

# Per-lang top-k budgets for parallel mode. Total retrieved = LZH_K + PI_K + BO_K.
# Keep larger for lzh since 95%+ users read Chinese and primary narrative stays in lzh.
# LZH_K is deliberately generous (well above MAX_CONTEXT_CHUNKS): the cross-encoder
# reranker only re-scores what vector search already retrieved, so a base sutra
# that loses the first-stage cosine race to its own dense commentaries (the 心经
# 本经 vs 心經注疏 failure mode) must still be inside this candidate pool for the
# reranker to be able to promote it. Final context is still capped at
# MAX_CONTEXT_CHUNKS after reranking.
PARALLEL_LZH_K = 15
PARALLEL_PI_K = 4
PARALLEL_BO_K = 4

# --- 本经召回保底 (root-sutra reserved slot) ---------------------------------
# When a user names a root sutra, dense commentaries out-rank the terse root in
# BOTH vector recall and the cross-encoder rerank, so the named sutra never
# reaches the LLM (the 本经召回缺口: e.g. "心经核心思想" → top-5 is 100% 心經注疏,
# root 般若波羅蜜多心經 absent even when force-fed into the candidate pool).
# Fix: detect the named root via a curated alias map and reserve it one context
# slot, bypassing both the cosine race and the rerank burial. Keyed by canonical
# root cbeta_id (stable); resolved to text_id at runtime. Maps the highest-traffic
# sutras only — high precision, no reliance on the dirty `category` field.
_ROOT_SUTRA_ALIASES: dict[str, str] = {
    "般若波羅蜜多心經": "T0251", "般若波罗蜜多心经": "T0251", "心經": "T0251", "心经": "T0251",
    "金剛般若": "T0235", "金刚般若": "T0235", "金剛經": "T0235", "金刚经": "T0235",
    "妙法蓮華經": "T0262", "妙法莲华经": "T0262", "法華經": "T0262", "法华经": "T0262",
    "普門品": "T0262", "普门品": "T0262",
    "觀無量壽經": "T0365", "观无量寿经": "T0365", "觀無量壽佛經": "T0365", "观无量寿佛经": "T0365",
    "無量壽經": "T0360", "无量寿经": "T0360",
    "阿彌陀經": "T0366", "阿弥陀经": "T0366",
    "地藏菩薩本願": "T0412", "地藏菩萨本愿": "T0412", "地藏經": "T0412", "地藏经": "T0412",
    "藥師經": "T0450", "药师经": "T0450", "藥師琉璃光": "T0450", "药师琉璃光": "T0450",
    "維摩詰": "T0475", "维摩诘": "T0475", "維摩經": "T0475", "维摩经": "T0475",
    "楞伽": "T0670",
    "圓覺經": "T0842", "圆觉经": "T0842",
    "首楞嚴": "T0945", "首楞严": "T0945", "楞嚴經": "T0945", "楞严经": "T0945",
    "大悲咒": "T1060", "千手千眼": "T1060",
    "六祖壇經": "T2008", "六祖坛经": "T2008", "壇經": "T2008", "坛经": "T2008",
    "四十二章經": "T0784", "四十二章经": "T0784",
    # 普门品 (Avalokiteśvara chapter) is fascicle of the Lotus T0262, not a
    # standalone cbeta_id — the per-chunk similarity picks the right fascicle.
}
# Longest alias first so e.g. "观无量寿经" (T0365) wins over "无量寿经" (T0360).
_ROOT_ALIAS_KEYS_BY_LEN = sorted(_ROOT_SUTRA_ALIASES, key=len, reverse=True)
_root_text_id_cache: dict[str, int | None] = {}

# The 2-char aliases 心经/坛经 are substrings of common non-sutra phrases that
# split 经 into a following compound: 担心|经济, 关心|经验, 论坛|经历, 开心|经常…
# Reject such a match when the char right after the alias starts a 经-word.
_AMBIGUOUS_SHORT_ALIASES = {"心经", "心經", "坛经", "壇經"}
_JING_COMPOUND_TAIL = set("济濟验驗常过過营營历歷理典商销銷书書文手度络絡费費办辦纬緯由")

# --- 义理术语→本典 (doctrine-term root slot, Case 2 of 本经召回缺口) ----------
# Abstract doctrine questions name no sutra ("缘起性空怎么理解"), so
# _detect_named_root never fires, and the foundational treatise (中论,
# 成唯识论…) loses the cosine race to dense later commentaries that repeat
# the term more often (BM25 would skew the same way — commentaries have
# higher term density than the source text, which is why hybrid keyword
# retrieval is NOT the fix here). Same curated-map + reserved-slot approach
# as the named-sutra fix above, keyed on high-precision doctrine terms.
# Multi-char terms only; root availability prod-verified 2026-06-11 (all
# mapped texts have content + embeddings). Known accepted false positives
# (deliberate trade-off, cost confined to the last slot on a Buddhist
# site): lexicalized chengyu 不二法门/本来面目/直指人心 and secular 顿悟
# also fire in everyday usage. Cross-boundary traps (毕竟空闲, 真空性质)
# are guarded via _AMBIGUOUS_DOCTRINE_TAILS below.
_DOCTRINE_TERM_ROOTS: dict[str, str] = {
    # 中观 → 中论 T1564
    "缘起性空": "T1564", "緣起性空": "T1564", "性空缘起": "T1564", "性空緣起": "T1564",
    "八不中道": "T1564", "空性": "T1564", "自性空": "T1564", "毕竟空": "T1564", "畢竟空": "T1564",
    # 唯识 → 成唯识论 T1585
    "唯识": "T1585", "唯識": "T1585", "阿赖耶": "T1585", "阿賴耶": "T1585",
    "末那识": "T1585", "末那識": "T1585", "三自性": "T1585",
    "遍计所执": "T1585", "遍計所執": "T1585", "依他起": "T1585", "圆成实": "T1585", "圓成實": "T1585",
    "转识成智": "T1585", "轉識成智": "T1585", "八识": "T1585", "八識": "T1585",
    # 佛性/如来藏 → 大般涅槃经 T0374
    "佛性": "T0374", "如来藏": "T0374", "如來藏": "T0374",
    "一阐提": "T0374", "一闡提": "T0374", "常乐我净": "T0374", "常樂我淨": "T0374",
    # 天台 → 摩诃止观 T1911
    "一念三千": "T1911", "三谛圆融": "T1911", "三諦圓融": "T1911",
    "一心三观": "T1911", "一心三觀": "T1911",
    # 华严宗义 → 华严五教章 T1866 (法藏)：四法界/十玄/六相 are patriarch-treatise
    # vocabulary — the 80-juan sutra never states them as doctrines, so a scoped
    # search over T0279 returns weakly related chunks. T1866 expounds them
    # directly (202 chunks, prod-verified). 因陀罗网 stays on the sutra: the
    # 帝网 imagery genuinely lives there.
    "法界缘起": "T1866", "法界緣起": "T1866", "四法界": "T1866",
    "事事无碍": "T1866", "事事無礙": "T1866", "十玄门": "T1866", "十玄門": "T1866",
    "六相圆融": "T1866", "六相圓融": "T1866",
    "因陀罗网": "T0279", "因陀羅網": "T0279",
    # 净土 → 阿弥陀经 T0366；带业往生的经证是观经下品下生 → T0365
    "念佛法门": "T0366", "念佛法門": "T0366", "净土法门": "T0366", "淨土法門": "T0366",
    "带业往生": "T0365", "帶業往生": "T0365", "西方极乐": "T0366", "西方極樂": "T0366",
    # 禅宗 → 六祖坛经 T2008
    "明心见性": "T2008", "明心見性": "T2008", "顿悟": "T2008", "頓悟": "T2008",
    "本来面目": "T2008", "本來面目": "T2008", "直指人心": "T2008", "见性成佛": "T2008", "見性成佛": "T2008",
    # 不二 → 维摩诘经 T0475
    "不二法门": "T0475", "不二法門": "T0475",
    # 法华 → 法华经 T0262
    "一佛乘": "T0262", "会三归一": "T0262", "會三歸一": "T0262", "开权显实": "T0262", "開權顯實": "T0262",
    # 根本教义 → 杂阿含 T0099
    "四圣谛": "T0099", "四聖諦": "T0099", "八正道": "T0099",
    "十二因缘": "T0099", "十二因緣": "T0099", "四念处": "T0099", "四念處": "T0099",
    "三法印": "T0099",
}
_DOCTRINE_KEYS_BY_LEN = sorted(_DOCTRINE_TERM_ROOTS, key=len, reverse=True)

# Cross-boundary guard, same mechanism as _AMBIGUOUS_SHORT_ALIASES: these terms'
# last char also heads common secular compounds, so 毕竟空|闲时间 ("after all,
# little free time") or 真空|性质 ("properties of vacuum", matching 空+性 across
# the word boundary) must not fire. Reject an occurrence when the next char
# completes such a compound; accept if ANY occurrence has a clean tail.
_AMBIGUOUS_DOCTRINE_TAILS: dict[str, set[str]] = {
    "毕竟空": set("气氣调調间間白闲閒着隙位缺旷曠地"),
    "畢竟空": set("气氣调調间間白闲閒着隙位缺旷曠地"),
    "空性": set("质質能格"),
}

# --- 规范名句→本经 (canonical-phrase root slot, Case 3 of 本经召回缺口) --------
# Attribution questions quote a famous line without naming the sutra
# ("「色不异空」出自哪部经?"), so neither _detect_named_root nor
# _detect_doctrine_root fires, and the terse root loses the cosine race to its
# verbose 注疏 (prod-measured 2026-06-22: root recall@5 ≈ 0 on these). Same
# curated-map + reserved-slot fix as Cases 1-2. Keys are deliberately limited to
# sutra-DISTINCTIVE lines (a unique fingerprint of one root, both 简/繁 listed) so
# no ambiguity guard is needed. Non-distinctive法数 like 五蕴皆空 / 一切有为法 are
# excluded on purpose: they recur across canons + 注疏 and read as doctrine, not
# attribution, so they would mis-fire on 义理 questions and wrongly grab slot #1.
# Attribution → the user wants THE source, so a match joins the named tier (slot #1).
_CANONICAL_PHRASE_ROOTS: dict[str, str] = {
    # 般若波罗蜜多心经 T0251
    "色不异空": "T0251", "色不異空": "T0251", "空不异色": "T0251", "空不異色": "T0251",
    "色即是空": "T0251", "空即是色": "T0251",
    "照见五蕴皆空": "T0251", "照見五蘊皆空": "T0251", "度一切苦厄": "T0251",
    "不垢不净": "T0251", "不垢不淨": "T0251", "不增不减": "T0251", "不增不減": "T0251",
    "是诸法空相": "T0251", "是諸法空相": "T0251",
    "心无罣碍": "T0251", "心無罣礙": "T0251", "心无挂碍": "T0251", "心無掛礙": "T0251",
    "远离颠倒梦想": "T0251", "遠離顛倒夢想": "T0251",
    "揭谛揭谛": "T0251", "揭諦揭諦": "T0251",
    # 金刚般若波罗蜜经 T0235
    "应无所住而生其心": "T0235", "應無所住而生其心": "T0235",
    "如梦幻泡影": "T0235", "如夢幻泡影": "T0235", "如露亦如电": "T0235", "如露亦如電": "T0235",
    "若以色见我": "T0235", "若以色見我": "T0235", "以音声求我": "T0235", "以音聲求我": "T0235",
    "是人行邪道": "T0235", "凡所有相皆是虚妄": "T0235", "凡所有相皆是虛妄": "T0235",
    "过去心不可得": "T0235", "過去心不可得": "T0235", "应作如是观": "T0235", "應作如是觀": "T0235",
    # 六祖大师法宝坛经 T2008
    "菩提本无树": "T2008", "菩提本無樹": "T2008", "明镜亦非台": "T2008", "明鏡亦非臺": "T2008",
    "本来无一物": "T2008", "本來無一物": "T2008", "何处惹尘埃": "T2008", "何處惹塵埃": "T2008",
}
_PHRASE_KEYS_BY_LEN = sorted(_CANONICAL_PHRASE_ROOTS, key=len, reverse=True)


def _detect_doctrine_root(query: str) -> str | None:
    """Return the root cbeta_id for the longest curated doctrine term present in
    the query, or None. Longest-match mirrors _detect_named_root; no key currently
    nests inside another, so the sort is future-proofing for added terms (e.g. a
    bare "缘起" entry must never shadow "法界缘起")."""
    for term in _DOCTRINE_KEYS_BY_LEN:
        if term not in query:
            continue
        bad_tails = _AMBIGUOUS_DOCTRINE_TAILS.get(term)
        if bad_tails:
            start, real = 0, False
            while (pos := query.find(term, start)) != -1:
                tail = query[pos + len(term): pos + len(term) + 1]
                if not tail or tail not in bad_tails:
                    real = True
                    break
                start = pos + 1
            if not real:
                continue
        return _DOCTRINE_TERM_ROOTS[term]
    return None


def _detect_named_root(query: str) -> str | None:
    """Return the canonical root cbeta_id of the longest curated sutra alias that
    appears in the query, or None. Longest-match disambiguates nested names; the
    2-char ambiguous aliases are rejected when followed by a 经-compound char so
    e.g. "担心经济压力" does not mis-fire as 心經."""
    for alias in _ROOT_ALIAS_KEYS_BY_LEN:
        if alias not in query:
            continue
        if alias in _AMBIGUOUS_SHORT_ALIASES:
            # Accept only if SOME occurrence isn't followed by a 经-compound char.
            start, real = 0, False
            while (pos := query.find(alias, start)) != -1:
                tail = query[pos + len(alias): pos + len(alias) + 1]
                if not tail or tail not in _JING_COMPOUND_TAIL:
                    real = True
                    break
                start = pos + 1
            if not real:
                continue
        return _ROOT_SUTRA_ALIASES[alias]
    return None


def _detect_phrase_root(query: str) -> str | None:
    """Return the root cbeta_id for a curated canonical phrase quoted in the query,
    or None. Targets attribution questions ("「色不异空」出自哪部经?") where the user
    quotes a distinctive sutra line without naming the sutra. Phrases are ≥4 chars
    and sutra-specific, so a plain longest-first substring match suffices."""
    for phrase in _PHRASE_KEYS_BY_LEN:
        if phrase in query:
            return _CANONICAL_PHRASE_ROOTS[phrase]
    return None


async def _resolve_root_text_id(db: AsyncSession, cbeta_id: str) -> int | None:
    """Resolve a root cbeta_id → buddhist_texts.id (lzh), cached per process."""
    if cbeta_id in _root_text_id_cache:
        return _root_text_id_cache[cbeta_id]
    row = (
        await db.execute(
            sql_text("SELECT id FROM buddhist_texts WHERE cbeta_id = :c AND lang = 'lzh' LIMIT 1"),
            {"c": cbeta_id},
        )
    ).first()
    tid = row[0] if row else None
    _root_text_id_cache[cbeta_id] = tid
    return tid


async def _inject_root_sutra_slot(
    db: AsyncSession, query: str, query_embedding: list[float], search_results: list[dict]
) -> list[dict]:
    """Reserve a context slot for the foundational text the query is about.

    Two-tier detection, mirroring the two cases of the 本经召回缺口:
      1. Named sutra (Case 1): user explicitly names a root sutra → its best
         chunk takes slot #1 (the user asked for THIS text).
      2. Doctrine term (Case 2): no sutra named, but the query contains a
         curated doctrine term (空性, 唯识, …) → the foundational treatise's
         best chunk takes the LAST slot. It belongs in context, but the user
         didn't name it, so it must not displace the reranked top hits.
    No-op when neither fires or the root is already present.

    Attribution by canonical phrase ("「色不异空」出自哪部经?") joins tier 1: the
    quoted line IS the answer's source, so its root takes slot #1 like a named one."""
    named = _detect_named_root(query) or _detect_phrase_root(query)
    cbeta_id = named or _detect_doctrine_root(query)
    if not cbeta_id:
        return search_results
    root_tid = await _resolve_root_text_id(db, cbeta_id)
    if root_tid is None:
        return search_results
    if any(r["text_id"] == root_tid for r in search_results):
        return search_results
    root_hits = await similarity_search(db, query_embedding, limit=1, scope_text_ids=[root_tid])
    if not root_hits:
        return search_results
    others = [r for r in search_results if r["text_id"] != root_tid]
    if named:
        logger.debug("本经召回保底: slot #1 for named root %s (text_id=%d)", cbeta_id, root_tid)
        # Root keeps its raw cosine (lower than the others' blended rerank
        # scores); it sits at slot 1 by construction — do NOT re-sort after this.
        return [root_hits[0], *others[: MAX_CONTEXT_CHUNKS - 1]]
    logger.debug("义理本典保底: last slot for doctrine root %s (text_id=%d)", cbeta_id, root_tid)
    return [*others[: MAX_CONTEXT_CHUNKS - 1], root_hits[0]]


async def _inject_named_work_slots(
    db: AsyncSession, named_works: list[str], query_embedding: list[float], search_results: list[dict]
) -> list[dict]:
    """卡片题点名的经论各保底一个上下文槽（见 named_works 模块说明）。

    每部经论在自己的范围里按问题语义取最相关的一段，排在最前；已经在结果里的不重复
    取。保底段之外至少留 2 个槽给原检索，总数不少于 MAX_CONTEXT_CHUNKS。"""
    present = {r["text_id"] for r in search_results}
    picked: list[dict] = []
    for name in named_works:
        if len(picked) >= MAX_NAMED_WORKS:
            break
        ids = await resolve_named_work(db, name)
        if not ids or present.intersection(ids):
            continue
        hits = await similarity_search(db, query_embedding, limit=1, scope_text_ids=list(ids))
        if hits:
            picked.append(hits[0])
            present.add(hits[0]["text_id"])
    if not picked:
        return search_results
    logger.info("named_works: 保底 %d 部 %s", len(picked), [h.get("title_zh") for h in picked])
    picked_ids = {h["text_id"] for h in picked}
    others = [r for r in search_results if r["text_id"] not in picked_ids]
    cap = max(MAX_CONTEXT_CHUNKS, len(picked) + 2)
    return [*picked, *others][:cap]


def _format_source_label(result: dict) -> str:
    if result.get("title_zh"):
        return f"《{result['title_zh']}》第{result['juan_num']}卷"
    return f"文本#{result['text_id']} 第{result['juan_num']}卷"


def _merge_with_alignment_sync(lzh_hits: list[dict], pi_hits: list[dict], bo_hits: list[dict]) -> list[dict]:
    """Merge per-language RAG hits into a single score-ranked list.

    Called in place of a single similarity_search when ENABLE_PARALLEL_RAG is on.
    Primary source (highest-ranked lzh) is preserved; pi/bo hits are interleaved
    by score so the LLM gets a cross-canon sampling. Alignment parallels are
    attached later in _attach_parallel_chunks, not here — keeps responsibilities
    separated.
    """
    merged: list[dict] = []
    merged.extend(lzh_hits)
    merged.extend(pi_hits)
    merged.extend(bo_hits)
    merged.sort(key=lambda r: r["score"], reverse=True)
    return merged


async def _attach_parallel_chunks(db: AsyncSession, results: list[dict]) -> None:
    """For each result in-place, populate its parallel_chunks via alignment_pairs.

    Looks up alignment_pairs for the (text_id, juan_num, chunk_index) tuple in
    both directions (text_a and text_b sides). For each match, fetches the
    aligned chunk's text from text_embeddings + title_zh from buddhist_texts.

    Implementation note: collapses the previous N+1 (1 alignment query per
    primary + 1 chunk-text query per parallel — up to 25 sequential awaits at
    5×5) into a single bulk SQL round-trip. Builds two CTEs:
      1. `primaries(idx, tid, juan, cidx)` — VALUES table of input tuples
      2. ranked alignment matches per primary, joined back to text_embeddings
         + buddhist_texts in one shot
    Then groups results in Python by primary index. Modifies `results` in
    place by setting result["parallel_chunks"] to a list of
    ParallelChunk-compatible dicts.
    """
    if not results:
        return
    for r in results:
        r.setdefault("parallel_chunks", [])
    try:
        # Build a VALUES list parametrized by primary index so we can match
        # alignment rows back to the right result. Index is 0-based.
        primary_keys: list[tuple[int, int, int, int]] = [
            (i, int(r["text_id"]), int(r["juan_num"]), int(r["chunk_index"])) for i, r in enumerate(results)
        ]
        # Construct the VALUES clause inline (small N, all integers — safe to
        # interpolate). Each row is `(idx, tid, juan, cidx)`.
        values_sql = ", ".join(f"({idx}, {tid}, {juan}, {cidx})" for idx, tid, juan, cidx in primary_keys)
        # Single bulk query:
        #   - primaries: input tuples with their original index
        #   - matches: alignment_pairs joined with primaries in either direction,
        #              returning the OTHER side
        #   - ranked: top-5 per primary by confidence
        #   - final: join ranked with text_embeddings + buddhist_texts to fetch
        #            chunk_text + title
        bulk_sql = sql_text(f"""
            WITH primaries(idx, tid, juan, cidx) AS (
                VALUES {values_sql}
            ),
            matches AS (
                SELECT
                    p.idx AS primary_idx,
                    CASE WHEN ap.text_a_id = p.tid AND ap.text_a_juan_num = p.juan AND ap.text_a_chunk_index = p.cidx
                         THEN ap.text_b_id ELSE ap.text_a_id END AS other_text_id,
                    CASE WHEN ap.text_a_id = p.tid AND ap.text_a_juan_num = p.juan AND ap.text_a_chunk_index = p.cidx
                         THEN ap.text_b_juan_num ELSE ap.text_a_juan_num END AS other_juan,
                    CASE WHEN ap.text_a_id = p.tid AND ap.text_a_juan_num = p.juan AND ap.text_a_chunk_index = p.cidx
                         THEN ap.text_b_chunk_index ELSE ap.text_a_chunk_index END AS other_chunk_idx,
                    CASE WHEN ap.text_a_id = p.tid AND ap.text_a_juan_num = p.juan AND ap.text_a_chunk_index = p.cidx
                         THEN ap.text_b_lang ELSE ap.text_a_lang END AS other_lang,
                    ap.confidence
                FROM primaries p
                JOIN alignment_pairs ap ON (
                    (ap.text_a_id = p.tid AND ap.text_a_juan_num = p.juan AND ap.text_a_chunk_index = p.cidx)
                    OR
                    (ap.text_b_id = p.tid AND ap.text_b_juan_num = p.juan AND ap.text_b_chunk_index = p.cidx)
                )
                WHERE ap.text_a_chunk_index IS NOT NULL
            ),
            ranked AS (
                SELECT m.*,
                       ROW_NUMBER() OVER (PARTITION BY m.primary_idx ORDER BY m.confidence DESC) AS rn
                FROM matches m
            )
            SELECT
                r.primary_idx,
                r.other_text_id,
                r.other_juan,
                r.other_chunk_idx,
                r.other_lang,
                r.confidence,
                te.chunk_text,
                COALESCE(bt.title_zh, bt.title_sa, bt.title_pi, bt.title_en, '') AS title,
                bt.cbeta_id
            FROM ranked r
            LEFT JOIN text_embeddings te
                ON te.text_id = r.other_text_id
               AND te.juan_num = r.other_juan
               AND te.chunk_index = r.other_chunk_idx
            LEFT JOIN buddhist_texts bt ON bt.id = r.other_text_id
            WHERE r.rn <= 5
            ORDER BY r.primary_idx, r.rn
        """)
        rows = (await db.execute(bulk_sql)).fetchall()
        for row in rows:
            primary_idx = row[0]
            chunk_text = row[6]
            # Skip parallels that have no chunk_text (LEFT JOIN miss) — matches
            # original behavior which only appended when the per-row fetch hit.
            if chunk_text is None:
                continue
            results[primary_idx]["parallel_chunks"].append(
                {
                    "text_id": row[1],
                    "juan_num": row[2],
                    "chunk_index": row[3],
                    "chunk_text": chunk_text,
                    "lang": row[4] or "lzh",
                    "title": row[7],
                    "confidence": float(row[5]),
                    # Cross-canon parallels (Pali/Tibetan) are exactly where a
                    # portable URN matters most; juan-level, None if unbuildable.
                    "urn": build_urn(row[8], row[2]),
                }
            )
    except Exception:
        logger.exception("Failed to attach parallel chunks")


def _group_mitra_rows(rows) -> dict[int, list[dict]]:
    """Group MITRA bulk-query rows by their primary index into inline
    foreign-parallel dicts. Pure (no I/O) so it's unit-testable.

    Row shape matches the SELECT in ``_attach_mitra_parallels``:
    ``(primary_idx, foreign_lang, foreign_text, zh_text, confidence)``. ``zh_text``
    is the 汉 side of the aligned sentence, kept for relevance ranking (see
    ``_rank_mitra_by_relevance``); it is not rendered. Rows with empty
    ``foreign_text`` are skipped (nothing to show the model).
    """
    grouped: dict[int, list[dict]] = {}
    for row in rows:
        primary_idx, lang, foreign_text, zh_text, confidence = row[0], row[1], row[2], row[3], row[4]
        if not foreign_text:
            continue
        grouped.setdefault(primary_idx, []).append(
            {
                "lang": lang or "",
                "chunk_text": foreign_text,
                "zh_text": zh_text or "",
                "confidence": float(confidence) if confidence is not None else 1.0,
            }
        )
    return grouped


def _cjk_overlap(query: str, text: str) -> int:
    """Count of distinct CJK characters shared between ``query`` and ``text``.

    A cheap, dependency-free relevance signal (same spirit as _keyword_rerank's
    character overlap): Buddhist doctrinal phrases are distinctive character
    sequences, so a MITRA sentence whose 汉 side shares more of the question's
    characters is the one the user actually asked about.
    """
    q = {c for c in query if "一" <= c <= "鿿"}
    if not q:
        return 0
    z = {c for c in text if "一" <= c <= "鿿"}
    return len(q & z)


def _rank_mitra_by_relevance(items: list[dict], query: str) -> list[dict]:
    """Re-order a primary's MITRA parallels so the sentence most relevant to the
    question comes first — instead of the previous highest-confidence-first.

    A chunk anchors many MITRA sentences (whole 500-char window); picking by
    confidence surfaced an arbitrary one (e.g. 「受想行识亦复如是」 for a 「色即是空」
    question). Rank by (汉-side overlap with the query) desc, then confidence
    desc as tie-breaker. Pure — no I/O. ``_format_context_block`` then dedups by
    language over this order, so the most relevant sentence per language wins.
    """
    return sorted(
        items,
        key=lambda it: (_cjk_overlap(query, it.get("zh_text", "")), it.get("confidence", 0.0)),
        reverse=True,
    )


async def _attach_mitra_parallels(db: AsyncSession, results: list[dict], query: str) -> None:
    """Attach MITRA cross-lingual parallels to each result's ``mitra_parallels``.

    Mirrors ``_attach_parallel_chunks``' single-bulk-query shape, but reads
    ``mitra_alignments`` (chunk-anchored on the 汉 side by (text_id, juan_num,
    chunk_index) — indexed by ix_mitra_align_chunk). Fetches the top-
    ``MITRA_CANDIDATE_K`` per primary by confidence, then re-ranks that pool by
    relevance to ``query`` (see ``_rank_mitra_by_relevance``) so the sentence the
    user actually asked about wins, not an arbitrary high-confidence one.

    Kept in a SEPARATE ``mitra_parallels`` key (not ``parallel_chunks``): MITRA's
    foreign side is inline source text with no ingested chunk, so it can't carry
    a ParallelChunk's required (text_id, juan_num, chunk_index) and must never be
    turned into a clickable citation. It is consumed only by
    ``_format_context_block`` (LLM context); it is intentionally NOT sent to the
    frontend/quote-verifier. Any DB failure is logged and swallowed (parallels
    are enrichment, never load-bearing) — same contract as _attach_parallel_chunks.
    """
    if not results:
        return
    for r in results:
        r.setdefault("mitra_parallels", [])
    try:
        primary_keys: list[tuple[int, int, int, int]] = [
            (i, int(r["text_id"]), int(r["juan_num"]), int(r["chunk_index"])) for i, r in enumerate(results)
        ]
        values_sql = ", ".join(f"({idx}, {tid}, {juan}, {cidx})" for idx, tid, juan, cidx in primary_keys)
        # Quality gate branches cleanly on the flag. When on, a NULL-PERMISSIVE
        # score predicate lets unscored (pre-backfill) rows through while scored
        # rows must clear MITRA_MIN_SCORE, and the window orders by mitra_e_score
        # first so Postgres can serve both via the ix_mitra_align_chunk_escore
        # partial index. When off, this is byte-for-byte the pre-gate query:
        # no predicate, original ma.confidence DESC ordering.
        if ENABLE_MITRA_SCORE_GATE:
            score_predicate = "AND (ma.mitra_e_score IS NULL OR ma.mitra_e_score >= :min_score)"
            order_expr = "ma.mitra_e_score DESC NULLS LAST, ma.id"
            params = {"min_score": MITRA_MIN_SCORE}
        else:
            score_predicate = ""
            order_expr = "ma.confidence DESC, ma.id"
            params = {}
        bulk_sql = sql_text(f"""
            WITH primaries(idx, tid, juan, cidx) AS (
                VALUES {values_sql}
            ),
            ranked AS (
                SELECT
                    p.idx AS primary_idx,
                    ma.foreign_lang,
                    ma.foreign_text,
                    ma.zh_text,
                    ma.confidence,
                    ROW_NUMBER() OVER (
                        PARTITION BY p.idx ORDER BY {order_expr}
                    ) AS rn
                FROM primaries p
                JOIN mitra_alignments ma
                    ON ma.text_id = p.tid
                   AND ma.juan_num = p.juan
                   AND ma.chunk_index = p.cidx
                   {score_predicate}
            )
            SELECT primary_idx, foreign_lang, foreign_text, zh_text, confidence
            FROM ranked
            WHERE rn <= {MITRA_CANDIDATE_K}
            ORDER BY primary_idx, rn
        """)
        rows = (await db.execute(bulk_sql, params)).fetchall()
        for idx, items in _group_mitra_rows(rows).items():
            # Re-rank the confidence-fetched pool by relevance to the question so
            # the sentence the user asked about surfaces (format then dedups by
            # language over this order and shows the top MITRA_PARALLEL_SHOW).
            results[idx]["mitra_parallels"] = _rank_mitra_by_relevance(items, query)
    except Exception:
        logger.exception("Failed to attach mitra parallels")



async def _expand_chunk_texts(db: AsyncSession, results: list[dict], expand_chars: int) -> None:
    """把每段检索块在本卷正文里前后各扩 ``expand_chars`` 字，写入 ``context_text``（只给模型看）。

    找不到块在正文里的位置（旧向量与新正文标点不同等）就保持原块。同一卷只取一次正文。
    """
    keys = {(r["text_id"], r["juan_num"]) for r in results if r.get("text_id") and r.get("juan_num")}
    contents: dict[tuple[int, int], str] = {}
    for tid, jn in keys:
        row = (
            await db.execute(
                sql_text("SELECT content FROM text_contents WHERE text_id=:t AND juan_num=:j AND lang='lzh'"),
                {"t": tid, "j": jn},
            )
        ).first()
        if row and row[0]:
            contents[(tid, jn)] = row[0]
    for r in results:
        body = contents.get((r.get("text_id"), r.get("juan_num")))
        chunk = r.get("chunk_text") or ""
        if not body or len(chunk) < 20:
            continue
        flat_body = body.replace("\n", "")
        probe = chunk.replace("\n", "")[:24]
        pos = flat_body.find(probe)
        if pos < 0:
            continue
        start = max(0, pos - expand_chars)
        end = min(len(flat_body), pos + len(chunk.replace("\n", "")) + expand_chars)
        r["context_text"] = flat_body[start:end]

def _format_context_block(result: dict) -> str:
    """Format a single RAG result into the LLM context string.

    Adds [跨藏对读] annotations when parallel_chunks are present, so the LLM
    knows it has cross-canon evidence available for the citation.
    """
    header = f"[出处: {_format_source_label(result)}]"
    if result.get("located_quote"):
        # 贴原文定位注入的块：逐字出现 ≠ 原始出处。佛典大量引用外典（儒道经典、诗文），
        # 而原著不在语料里；不说明这一点，模型会把引用它的佛书说成它的出处。
        header += (
            f"\n[用户原文定位] 本段逐字包含用户消息中的「{result['located_quote']}」。"
            "若该句另有更早的原始出处（如儒、道典籍或诗文），本书只是引用，不要把本书说成它的出处。"
        )
    if result.get("phrase_quote"):
        # 精确检索命中的段：同一句话常被后世注疏、类书转引，含这句 ≠ 这句出自本书。
        header += (
            f"\n[原文精确检索] 本段逐字含「{result['phrase_quote']}」。"
            "若本书是在转引别的经论，出处应写被引的那部，不要写本书。"
        )
    body = result.get("context_text") or result["chunk_text"]
    parallels = result.get("parallel_chunks") or []
    mitra = result.get("mitra_parallels") or []
    if parallels or mitra:
        parallel_lines = []
        shown_langs: set[str] = set()
        for p in parallels[:3]:  # cap at 3 clickable (alignment_pairs) parallels
            lang_label = _LANG_LABEL.get(p["lang"], p["lang"])
            shown_langs.add(p["lang"])
            title = p.get("title", "") or "其他藏经"
            parallel_lines.append(f"  · [{lang_label}] 《{title}》 第{p['juan_num']}卷: {p['chunk_text'][:300]}")
        # MITRA inline parallels: add only languages the alignment_pairs
        # parallels didn't already cover (esp. Sanskrit, which alignment_pairs
        # lacks) so the model sees maximally diverse cross-canon evidence
        # without redundant duplicates. Foreign side is inline source text, so
        # no 《title》第N卷 deep-link — marked (MITRA 对读) for provenance.
        mitra_shown = 0
        for mp in mitra:
            if mitra_shown >= MITRA_PARALLEL_SHOW:
                break
            if mp["lang"] in shown_langs:
                continue
            lang_label = _LANG_LABEL.get(mp["lang"], mp["lang"])
            shown_langs.add(mp["lang"])
            mitra_shown += 1
            parallel_lines.append(f"  · [{lang_label}] (MITRA 对读): {mp['chunk_text'][:300]}")
        if parallel_lines:
            parallel_block = "\n[跨藏对读 parallel_chunks]\n" + "\n".join(parallel_lines)
            return f"{header}\n{body}{parallel_block}"
    return f"{header}\n{body}"


def _to_chat_sources(results: list[dict]) -> list[ChatSource]:
    return [
        ChatSource(
            # mitra_parallels is an internal LLM-context-only field (inline
            # foreign text, no chunk coords) — never sent to the frontend.
            **{k: v for k, v in r.items() if k not in ("source_id", "cbeta_id", "mitra_parallels", "phrase_quote")}
            | {
                "source_id": r.get("source_id"),
                # Portable cross-canon citation id, juan-level (line anchors
                # aren't indexed yet). build_urn returns None on any id that
                # wouldn't round-trip, so this never breaks assembly.
                "urn": build_urn(r.get("cbeta_id"), r.get("juan_num")),
            }
        )
        for r in results
    ]


# ── 原文精确检索（详细回答的多轮检索用，见 deep_retrieval）──────────────────────
#
# 向量检索擅长「意思相近」，不擅长「这句原文在哪」：问「五種不翻」，5 段、10 段都调不出
# 《翻譯名義集》，而全文索引精确查「生善故不翻」前五条就有它（2026-12-18 生产只读实测）。
# DILAbot 答这类题主要靠反复精确检索。这里用 content.nopunct（去标点与 CBETA 硬换行）
# 做短语查询，命中的卷再到 text_embeddings 里取逐字含该短语的那一段。

PHRASE_MIN_HAN = 3
PHRASE_MAX_JUANS = 3
_PHRASE_STRIP_RE = re.compile(r"[\s\W_]+")


def bare_phrase(phrase: str) -> str:
    """去掉标点与空白：content.nopunct 里没有它们，带着查必然落空。"""
    return _PHRASE_STRIP_RE.sub("", phrase or "")


def pick_phrase_chunk(chunks: list[dict], phrase: str) -> dict | None:
    """一卷的检索块里，逐字含该短语的第一段（比对前去掉标点与换行）。"""
    want = bare_phrase(phrase)
    if not want:
        return None
    for c in sorted(chunks, key=lambda c: c.get("chunk_index", 0)):
        if want in bare_phrase(c.get("chunk_text") or ""):
            return c
    return None


async def retrieve_phrase_context(
    db: AsyncSession,
    phrase: str,
    *,
    exclude_juans: frozenset[tuple[int, int]] = frozenset(),
    max_juans: int = PHRASE_MAX_JUANS,
    expand_chars: int = 300,
) -> tuple[list[ChatSource], str]:
    """(sources, context) for the canon passages that carry ``phrase`` verbatim.

    繁简两种写法都查（模型给的短语可能是简体）；经律论本身排在前面，其余按相关度。
    任何失败都返回空，调用方照常作答。"""
    from app.services.passage_locator import _fetch_chunks, is_root_canon

    want = bare_phrase(phrase)
    if len(re.findall(r"[\u3400-\u9fff]", want)) < PHRASE_MIN_HAN:
        return [], ""
    variants = [v for v in dict.fromkeys([_s2t.convert(want), want]) if v]
    body = {
        "query": {
            "bool": {
                "should": [{"match_phrase": {"content.nopunct": {"query": v}}} for v in variants],
                "minimum_should_match": 1,
                "filter": [{"term": {"lang": "lzh"}}],
            }
        },
        "collapse": {"field": "text_id"},
        "size": max_juans + len(exclude_juans) + 6,
        "_source": ["text_id", "juan_num", "cbeta_id"],
    }
    try:
        resp = await get_es().search(index="text_contents", body=body, timeout="5s")
    except Exception:
        logger.warning("phrase search failed (%r)", phrase, exc_info=True)
        return [], ""
    hits = []
    for h in resp["hits"]["hits"]:
        src = h.get("_source") or {}
        key = (src.get("text_id"), src.get("juan_num"))
        if isinstance(key[0], int) and isinstance(key[1], int) and key not in exclude_juans:
            hits.append((not is_root_canon(src.get("cbeta_id")), key))
    hits.sort(key=lambda x: x[0])  # 稳定排序：经律论在前，同组内保持相关度次序
    juans = [k for _, k in hits][: max_juans * 2]
    if not juans:
        return [], ""
    chunks = await _fetch_chunks(db, juans)
    by_juan: dict[tuple[int, int], list[dict]] = {}
    for c in chunks:
        by_juan.setdefault((c["text_id"], c["juan_num"]), []).append(c)
    results: list[dict] = []
    for key in juans:
        hit = next((pick_phrase_chunk(by_juan.get(key, []), v) for v in variants if pick_phrase_chunk(by_juan.get(key, []), v)), None)
        if hit:
            results.append({**hit, "phrase_quote": want})
        if len(results) >= max_juans:
            break
    if not results:
        return [], ""
    if expand_chars > 0:
        try:
            await _expand_chunk_texts(db, results, expand_chars)
        except Exception:
            logger.warning("phrase context expansion failed; using bare chunks", exc_info=True)
    context = "\n\n".join(_format_context_block(r) for r in results)
    return _to_chat_sources(results), context


def _keyword_rerank(query: str, results: list[dict]) -> list[dict]:
    """Re-score results using keyword overlap + vector similarity.

    Works without any external API (zero-config improvement).
    Combines:
      - Original vector cosine similarity (70% weight)
      - Character-level keyword overlap between query and chunk (20% weight)
      - Title match boost when query mentions a specific sutra name (10% weight)
    """
    query_chars = set(query)
    for r in results:
        chunk_chars = set(r["chunk_text"][:500])
        keyword_overlap = len(query_chars & chunk_chars) / max(len(query_chars), 1)

        # Title boost: check if any multi-char segment of the title appears in query
        title_boost = 0.0
        title = r.get("title_zh", "")
        if title:
            # Extract meaningful segments (2+ chars) from title for matching
            for i in range(len(title)):
                for length in range(2, min(len(title) - i + 1, 8)):
                    segment = title[i : i + length]
                    if segment in query:
                        title_boost = 1.0
                        break
                if title_boost > 0:
                    break

        original_score = r["score"]
        r["score"] = original_score * 0.7 + keyword_overlap * 0.2 + title_boost * 0.1
        logger.debug(
            "Rerank [keyword]: text_id=%s juan=%s | vec=%.3f kw=%.3f title=%.1f -> final=%.3f",
            r["text_id"],
            r["juan_num"],
            original_score,
            keyword_overlap,
            title_boost,
            r["score"],
        )

    results.sort(key=lambda r: r["score"], reverse=True)
    return results


async def _api_rerank(query: str, results: list[dict]) -> list[dict]:
    """Re-score results using an external cross-encoder reranker API.

    Uses the Jina/BAAI reranker API format (compatible with SiliconFlow, Jina, etc.).
    Falls back to keyword reranking on failure.
    """
    api_url = settings.reranker_api_url
    api_key = settings.reranker_api_key or settings.embedding_api_key or settings.llm_api_key
    model = settings.reranker_model

    # Cap how many docs we cross-encode: bounds latency/cost and the request
    # body even if a future caller widens the candidate pool. Today the pool is
    # ~15-20 after dedup, well under this; results beyond it keep vector-only
    # score (api defaults to 0.0 below) and rank last.
    documents = [r["chunk_text"][:500] for r in results[:RERANK_CANDIDATE_LIMIT]]

    try:
        # Short timeout: the keyword fallback is cheap and local, so don't make a
        # reranker hiccup cost the user 15s of dead air on an interactive query.
        async with httpx.AsyncClient(timeout=6) as client:
            resp = await client.post(
                f"{api_url}/rerank",
                headers={"Authorization": f"Bearer {api_key}"},
                json={
                    "model": model,
                    "query": query,
                    "documents": documents,
                    "top_n": len(documents),
                },
            )
            resp.raise_for_status()
            data = resp.json()

        # API returns: {"results": [{"index": 0, "relevance_score": 0.95}, ...]}
        rerank_scores = {item["index"]: item["relevance_score"] for item in data["results"]}

        for i, r in enumerate(results):
            original_score = r["score"]
            api_score = rerank_scores.get(i, 0.0)
            # Blend: 40% vector similarity + 60% cross-encoder score
            r["score"] = original_score * 0.4 + api_score * 0.6
            logger.debug(
                "Rerank [API]: text_id=%s juan=%s | vec=%.3f api=%.3f -> final=%.3f",
                r["text_id"],
                r["juan_num"],
                original_score,
                api_score,
                r["score"],
            )

        results.sort(key=lambda r: r["score"], reverse=True)
        return results

    except Exception:
        logger.warning("API reranker failed, falling back to keyword reranking", exc_info=True)
        return _keyword_rerank(query, results)


def _is_continued_canon(result: dict) -> bool:
    """卍續藏 (X…) — the canon that is almost entirely commentary.

    Keyed on ``cbeta_id``, never on ``buddhist_texts.category``: that column has
    6,318 NULLs and is not trustworthy for tiering.
    """
    return (result.get("cbeta_id") or "").startswith("X")


def apply_canonical_prior(results: list[dict], *, scoped: bool = False) -> list[dict]:
    """Rank root-canon chunks above 卍續藏 commentary, config permitting.

    ``scoped=True`` (master-persona mode, i.e. a caller-supplied
    ``scope_text_ids``) returns the input untouched: that corpus was chosen
    deliberately and is frequently 語錄 — 古尊宿語錄 is itself an X text — so
    demoting it would fight the very selection the persona depends on. The rule
    lives here rather than at the call site so it is covered by a unit test
    instead of by reading.

    Commentary out-competes the text it comments on: it restates the root's
    vocabulary at higher term density, so both the vector search and the
    cross-encoder score it higher. Left alone, 「五蕴是什么」 comes back with four
    心經注疏 and no 心經. See ``settings.enable_canonical_prior`` for the measured
    effect and for why it ships off.

    Sorts on a derived key rather than rewriting ``score``: the score travels to
    the client on every ChatSource, and a penalised value there would misreport
    similarity to the reader. Ordering is identical either way — scaling one
    group by a constant and re-sorting is the same permutation. Python's sort is
    stable, so chunks that tie keep the reranker's ordering, and nothing is
    dropped: this only re-ranks, so a query whose only good evidence is a
    commentary still gets that commentary.
    """
    if scoped or not settings.enable_canonical_prior:
        return results
    penalty = settings.canonical_prior_penalty
    return sorted(
        results,
        key=lambda r: -(r["score"] * penalty if _is_continued_canon(r) else r["score"]),
    )


ROOT_SUPPLEMENT_K = 3


async def _root_canon_search(query_embedding: list[float]) -> list[dict]:
    """只在经、律、论（T0001–T1692）里做向量检索。自带会话；任何失败返回空，不影响主检索。"""
    try:
        async with async_session() as s:
            conn = await s.connection()
            await conn.exec_driver_sql("SET LOCAL hnsw.ef_search = 100")
            # 这个条件挡掉七成的块：近邻全是注疏的问题，不开迭代扫描会一行不剩
            await conn.exec_driver_sql("SET LOCAL hnsw.iterative_scan = relaxed_order")
            rows = (
                await conn.exec_driver_sql(
                    "SELECT te.text_id, te.juan_num, te.chunk_index, te.chunk_text, "
                    "1 - (te.embedding <=> $1::vector) AS score, COALESCE(bt.title_zh, '') AS title_zh, "
                    "bt.lang, bt.source_id, bt.cbeta_id "
                    "FROM text_embeddings te JOIN buddhist_texts bt ON bt.id = te.text_id "
                    "WHERE te.embedding IS NOT NULL AND bt.cbeta_id ~ '^T[0-9]{4}' "
                    "AND substr(bt.cbeta_id, 2, 4) <= '1692' "
                    "ORDER BY te.embedding <=> $1::vector LIMIT $2",
                    ("[" + ",".join(str(x) for x in query_embedding) + "]", ROOT_SUPPLEMENT_K),
                )
            ).mappings().all()
        return [dict(r) for r in rows]
    except Exception:
        logger.warning("root canon search failed; answering without a supplement", exc_info=True)
        return []


def add_root_passage(selected: list[dict], ranked: list[dict]) -> list[dict]:
    """已选段落里没有经、律、论时，在末尾另加一段最相关的——够切题才加，已选的一段不动。

    ``ranked`` 是重排后的全部候选（含专门从经律论里查来的），分数与 ``selected`` 同一把尺子。"""
    from app.services.passage_locator import is_root_canon

    if not selected or any(is_root_canon(r.get("cbeta_id")) for r in selected):
        return selected
    floor = min(r["score"] for r in selected) * settings.root_supplement_ratio
    have = {(r["text_id"], r["juan_num"]) for r in selected}
    best = next(
        (r for r in ranked if is_root_canon(r.get("cbeta_id")) and (r["text_id"], r["juan_num"]) not in have), None
    )
    if best is None or best["score"] < floor:
        return selected
    logger.info("root supplement: +《%s》#%s (%.3f, floor %.3f)", best.get("title_zh"), best["juan_num"], best["score"], floor)
    return [*selected, best]


def _has_cjk(text: str) -> bool:
    """Whether the string contains a CJK ideograph (same range as _cjk_overlap)."""
    return any("一" <= c <= "鿿" for c in text or "")


def drop_uncitable_foreign_sources(query: str, results: list[dict]) -> list[dict]:
    """汉文提问时，丢掉拿不出汉文引用的外语主来源。

    答案用 ``【《经名》第N卷】`` 引用。pi/bo/sa 的 6,349 部文本**无一**有汉字题名
    （lzh 的 4,182 部则全部有），所以它们进了主来源就只能产出
    ``【《Toh 134 (Kangyur)》第1卷】`` 这种对读者毫无用处的引用——生产 60 天实测
    71 条回答里真的出现了，另有 222 条（7.1%）五条引用全是这类条目。

    这不是跨藏对读：那条路走 ``parallel_chunks`` / ``mitra_parallels`` 两个独立字段，
    挂在 lzh 主来源上，不经过这里。这里挡的是「中文检索失败后拿外语条目冒充出处」。

    根因在索引层（HNSW 图对部分查询够不到真正的最近邻，lzh 臂返回 0 行），
    **但这条护栏与索引怎么修无关**：检索失败时系统不该假装成功。全部被丢掉时
    返回空列表，让上层走诚实的无来源路径（prompt_builder 不拼检索块、
    trust_state 记 no_sources），而不是让模型对着藏文编号编出处。

    非汉文提问（英文问巴利经典）原样返回——那时 SuttaCentral 条目正是该给的东西。
    """
    if not results or not _has_cjk(query):
        return results
    kept = [r for r in results if (r.get("lang") or "lzh") == "lzh"]
    if len(kept) == len(results):
        return results
    if not kept:
        # 埋点：没有它就只能靠翻库抽样，看不到真实发生率。WARNING 而非 INFO —— 这
        # 一条代表「这次提问的检索完全失败了」，是要被计数和告警的，不是流水账。
        logger.warning(
            "uncitable_foreign_only: 汉文提问的主来源全是无汉文题名的外语条目，已全部丢弃 "
            "(query=%r, dropped=%d, langs=%s, titles=%s)",
            query[:60],
            len(results),
            sorted({(r.get("lang") or "?") for r in results}),
            [(r.get("title_zh") or "")[:24] for r in results[:5]],
        )
    else:
        logger.info(
            "uncitable_foreign_partial: 丢掉 %d 条无汉文题名的外语来源，保留 %d 条汉文",
            len(results) - len(kept),
            len(kept),
        )
    return kept


async def _rerank(query: str, results: list[dict]) -> list[dict]:
    """Rerank results using API cross-encoder if configured, else keyword-based."""
    if not results:
        return results

    t0 = time.monotonic()

    if settings.reranker_api_url:
        reranked = await _api_rerank(query, results)
        logger.info("TIMING: API reranking took %.2fs (%d chunks)", time.monotonic() - t0, len(results))
    else:
        reranked = _keyword_rerank(query, results)
        logger.info("TIMING: Keyword reranking took %.2fs (%d chunks)", time.monotonic() - t0, len(results))

    return reranked


_s2t = OpenCC("s2t")
_t2s = OpenCC("t2s")

# Maximum dictionary definitions to include in RAG context
MAX_DICT_ENTRIES = 3
# Maximum characters per dictionary definition
MAX_DICT_DEF_CHARS = 200

# Pattern to extract CJK terms (2-8 chars) from user message
_CJK_TERM_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf]{2,8}")
# Common question words to strip before extracting terms
_QUESTION_WORDS = re.compile(
    r"什么是|是什么|什么叫|什么意思|怎么理解|如何理解|何谓|何为|"
    r"请问|请解释|解释一下|介绍一下|简述|详解|含义|意思|概念|定义|"
    r"的意思|是指|指的是|讲的是|说的是"
)


def _zh_variants(q: str) -> list[str]:
    """Return deduplicated [original, simplified, traditional] variants."""
    return list({q, _t2s.convert(q), _s2t.convert(q)})


async def _lookup_dictionary_terms(db: AsyncSession, query: str) -> str:
    """Look up Buddhist dictionary entries matching terms in the user query.

    Extracts CJK terms from the query and searches for exact headword matches,
    falling back to prefix matches. Returns formatted text block or empty string.
    """
    # Strip common question words to isolate the actual term
    cleaned = _QUESTION_WORDS.sub("", query).strip()
    # Extract candidate terms from cleaned query (CJK sequences of 2-8 chars)
    terms = _CJK_TERM_RE.findall(cleaned)
    # Also try the original query as fallback
    if not terms:
        terms = _CJK_TERM_RE.findall(query)
    if not terms:
        return ""

    # Deduplicate while preserving order, limit to first 5 terms
    seen: set[str] = set()
    unique_terms: list[str] = []
    for t in terms:
        if t not in seen:
            seen.add(t)
            unique_terms.append(t)
        if len(unique_terms) >= 5:
            break

    # Collect all variants for all terms
    all_variants: list[str] = []
    for term in unique_terms:
        all_variants.extend(_zh_variants(term))
    all_variants = list(set(all_variants))

    try:
        # Phase 1: exact headword match
        exact_conds = [DictionaryEntry.headword == v for v in all_variants]
        stmt = (
            select(DictionaryEntry)
            .where(or_(*exact_conds))
            .options(joinedload(DictionaryEntry.source))
            .limit(MAX_DICT_ENTRIES)
        )
        result = await db.execute(stmt)
        entries = list(result.unique().scalars().all())

        # Phase 2: prefix match if exact found too few
        if len(entries) < MAX_DICT_ENTRIES:
            prefix_conds = [DictionaryEntry.headword.startswith(v) for v in all_variants]
            seen_ids = {e.id for e in entries}
            stmt2 = (
                select(DictionaryEntry)
                .where(or_(*prefix_conds))
                .options(joinedload(DictionaryEntry.source))
                .limit(MAX_DICT_ENTRIES)
            )
            result2 = await db.execute(stmt2)
            for e in result2.unique().scalars().all():
                if e.id not in seen_ids and len(entries) < MAX_DICT_ENTRIES:
                    entries.append(e)
                    seen_ids.add(e.id)

        if not entries:
            return ""

        # Format dictionary entries
        lines: list[str] = []
        for e in entries:
            source_name = e.source.name_zh if e.source else "未知辞典"
            definition = (e.definition or "")[:MAX_DICT_DEF_CHARS]
            if e.definition and len(e.definition) > MAX_DICT_DEF_CHARS:
                definition += "…"
            lines.append(f"「{e.headword}」—— {source_name}：{definition}")

        return "【辞典参考】\n" + "\n".join(lines)

    except Exception:
        logger.warning("Dictionary lookup failed, skipping", exc_info=True)
        return ""


@timed_rag_retrieval
async def _lzh_empty_fallback(query: str, query_embedding: list[float]) -> list[dict]:
    """中文检索臂被 HNSW 漏空时，改扫二值量化旁路表补回本该有的那一路。

    补回的片段之后照样过阈值、重排、正藏先验——相关性标准与正常请求完全相同，
    不另设门槛。只在会话首问上用：2026-10-28 的配对评测只覆盖了首问（追问的检索
    词拼了上一问，漏空的形状没量过）；10 月那次把闲聊、修行笔记一起算进去，补出
    的出处约六成不相关，就是因为样本里混着这类提问。

    任何失败（旁路表还没建、超时）都退回 0 行，即改动前的「诚实无出处」路径。
    """
    t = time.monotonic()
    try:
        async with async_session() as s:
            hits = await lzh_quantized_search(s, query_embedding, limit=PARALLEL_LZH_K)
    except Exception:
        logger.warning("lzh_fallback failed; serving without Chinese sources", exc_info=True)
        return []
    logger.info(
        "lzh_fallback: 旁路表补回 %d 行, top=%.3f, took %.2fs (query=%r)",
        len(hits),
        hits[0]["score"] if hits else 0.0,
        time.monotonic() - t,
        query[:60],
    )
    return hits


async def _locate_pasted_passage_safe(query: str):
    """Run the pasted-passage locator on its own session; never raise.

    Runs concurrently with the query embedding, so it costs no added latency on
    the common path. Any failure (ES hiccup, DB error) degrades to plain vector
    retrieval — the locator only ever adds evidence, it never gates an answer."""
    t0 = time.monotonic()
    try:
        async with async_session() as s:
            located = await locate_pasted_passage(get_es(), s, query)
    except Exception:
        logger.warning("paste_locate failed; continuing with vector RAG", exc_info=True)
        return None
    if located is not None:
        logger.info(
            "paste_locate hit: %s 第%d卷 chunk %d, window %d 字 in %d text(s), %.2fs",
            located.chunk.get("cbeta_id"), located.chunk["juan_num"], located.chunk["chunk_index"],
            located.window_han, located.texts_with_window, time.monotonic() - t0,
        )
    return located


async def retrieve_rag_context(
    db: AsyncSession,
    query: str,
    *,
    prev_query: str | None = None,
    pgvector_limit: int = 15,
    scope_text_ids: list[int] | None = None,
    named_works: list[str] | None = None,
    max_chunks: int | None = None,
    expand_chars: int = 0,
    exclude_juans: frozenset[tuple[int, int]] = frozenset(),
    chunks_only: bool = False,
) -> tuple[list[ChatSource], str]:
    """Run pgvector similarity search and return (sources, context_text).

    ``max_chunks`` / ``expand_chars``（2026-12-03「深答」实验旋钮，默认等于现行为）：
    送给模型的段数上限（默认 MAX_CONTEXT_CHUNKS=5），以及每段前后各补多少字原文
    （默认 0 = 只给检索块本身）。补字只进模型上下文，不改 sources（前端与入库照旧）。
    对标 DILAbot 的「先定位、再读整段」——它的回答立在整段上下文上，而不是 500 字的碎片。

    Pipeline:
      1. Embed query → pgvector HNSW top-K retrieval
      2. Filter by MIN_RELEVANCE_SCORE, dedupe by (text_id, juan_num)
      3. Rerank (keyword-based or API cross-encoder)
      4. Cap at MAX_CONTEXT_CHUNKS (5) results

    When prev_query is provided (from conversation history), it is prepended
    to the current query for embedding generation, enabling context-aware
    retrieval in multi-turn conversations.

    named_works: 卡片模板点名的经论（extract_named_works 的结果），各保底一个槽。

    exclude_juans / chunks_only（详细回答的子查询检索用，见 deep_retrieval）：跳过已在
    主检索里的卷；只要经文块——不做精确卷检索、贴原文定位、数据源推荐与辞典附录。
    """
    sources: list[ChatSource] = []
    context_text = ""
    t0 = time.monotonic()

    # Precise retrieval short-circuit: when the user explicitly names a
    # 《经名》第N卷 we go to text_contents directly. Vector retrieval
    # over 678K chunks can return thematically-similar passages from the
    # wrong text — and the LLM has no signal that the user asked for a
    # specific fascicle. Returns None unless the pattern is unambiguous
    # AND the title resolves to exactly one buddhist_texts row AND that
    # fascicle has non-empty content; on any miss we fall through to
    # vector RAG below.
    try:
        precise = None if chunks_only else await try_precise_text_retrieval(
            db, query, scope_text_ids=scope_text_ids,
        )
    except Exception:
        logger.exception("precise_retrieval failed; falling back to vector RAG")
        precise = None
    if precise:
        # info 而非 debug：这条提前 return 绕过了下面全部 6 个 TIMING 埋点（含
        # 「Total RAG retrieval」）。若它不输出，生产日志里这类请求就完全没有
        # 检索侧计时，而且无法区分「走了精确检索所以快」与「日志没打出来」——
        # 那正好是分段计时唯一要回答的问题的盲区。
        logger.info(
            "TIMING: Precise retrieval hit, took %.2fs (%d source(s), skipped vector RAG)",
            time.monotonic() - t0, len(precise),
        )
        context_text = "\n\n".join(_format_context_block({
            "text_id": s.text_id,
            "juan_num": s.juan_num,
            "chunk_index": s.chunk_index,
            "chunk_text": s.chunk_text,
            "title_zh": s.title_zh,
            "score": s.score,
        }) for s in precise)
        return precise, context_text

    # 贴原文定位：用户贴了经文就把那段原文本身放进上下文（全库模式；祖师模式的
    # 语料是刻意圈定的，不越界）。与 embedding 并行，见 _locate_pasted_passage_safe。
    locate_task = (
        asyncio.create_task(_locate_pasted_passage_safe(query))
        if ENABLE_PASTE_LOCATE and not scope_text_ids and not chunks_only
        else None
    )

    try:
        search_query = f"{prev_query} {query}" if prev_query else query
        query_embedding = await generate_embedding(search_query)
        t1 = time.monotonic()
        logger.info("TIMING: Embedding took %.2fs", t1 - t0)

        # Text chunk retrieval: two modes depending on ENABLE_PARALLEL_RAG.
        # Asymmetric scope contract — see chat.py wiring docstring.
        # Empty list is intentionally treated as "no scope" here so
        # masters with no indexed corpus (Ajahn Chah, Hsing Yun, …) get
        # full-corpus parallel RAG; the same empty list disables
        # precise retrieval (see precise_retrieval.try_precise_text_retrieval).
        if ENABLE_PARALLEL_RAG and not scope_text_ids:
            # Per-language top-k retrieval, then alignment-aware merging.
            # scope_text_ids (master persona mode) bypasses parallel mode
            # since master's scriptures are already filtered to a specific set.
            #
            # The three language searches and the source search are mutually
            # independent (same query_embedding, no shared state), so run them
            # concurrently instead of serially. Each MUST get its own session:
            # one AsyncSession multiplexes a single asyncpg connection and
            # cannot run concurrent queries ("another operation is in progress").
            # Returned rows are plain dicts, so they stay valid after the
            # session closes. During this sub-second window an in-flight
            # /chat/stream holds up to 5 pooled connections (1 prep session +
            # 4 search) before the LLM-streaming phase releases them all
            # (pool 10+20) — fine at this site's concurrency, but watch
            # pg_stat_activity if traffic grows.
            async def _vsearch(limit, lang_list):
                async with async_session() as s:
                    return await similarity_search(
                        s, query_embedding, limit=limit, lang_list=lang_list
                    )

            async def _ssearch():
                async with async_session() as s:
                    return await source_similarity_search(
                        s, query_embedding, limit=3, min_score=0.5
                    )

            async def _rsearch():
                if not settings.enable_root_supplement or chunks_only or max_chunks or not _has_cjk(search_query):
                    return []
                if settings.root_supplement_followups_only and not prev_query:
                    return []
                return await _root_canon_search(query_embedding)

            lzh_hits, pi_hits, bo_hits, source_results, root_hits = await asyncio.gather(
                _vsearch(PARALLEL_LZH_K, ["lzh"]),
                _vsearch(PARALLEL_PI_K, ["pi"]),
                _vsearch(PARALLEL_BO_K, ["bo"]),
                _ssearch(),
                _rsearch(),
            )
            # 根因埋点：汉文提问而 lzh 臂一行都没返回 —— 这不是「语料里没有」，而是
            # HNSW 图对这条 query 够不到汉文区域（2026-09-22 实测：ef_search 从 100
            # 提到 1000 也一行不出，而精确扫描的真正最近邻是 0.596 的《釋門正統》)。
            # 下游的 drop_uncitable_foreign_sources 只在「有外语来源被丢掉」时打点，
            # 三条臂全空时它拿到空列表直接早退，所以真实发生率只能在这里数。
            if not lzh_hits and _has_cjk(search_query):
                logger.warning(
                    "lzh_arm_empty: 汉文提问的中文检索臂返回 0 行 (query=%r, pi=%d, bo=%d)",
                    query[:60],
                    len(pi_hits),
                    len(bo_hits),
                )
                if ENABLE_LZH_EMPTY_FALLBACK and not prev_query:
                    lzh_hits = await _lzh_empty_fallback(query, query_embedding)
            text_results = _merge_with_alignment_sync(lzh_hits, pi_hits, bo_hits)
        else:
            root_hits = []  # 祖师模式的语料是刻意圈定的，不补
            text_results = await similarity_search(
                db, query_embedding, limit=pgvector_limit, scope_text_ids=scope_text_ids
            )
            source_results = await source_similarity_search(db, query_embedding, limit=3, min_score=0.5)

        logger.info("TIMING: pgvector search took %.2fs", time.monotonic() - t1)

        # Filter out low-relevance chunks and deduplicate by (text_id, juan_num)
        seen = set()
        filtered = []
        for r in text_results:
            if r["score"] < MIN_RELEVANCE_SCORE:
                continue
            key = (r["text_id"], r["juan_num"])
            if key in seen:
                continue
            seen.add(key)
            filtered.append(r)

        # 专门从经律论里查来的候选：与主检索一起打分（同一次重排请求，分数才可比），打完再分开——
        # 主检索的名次不受它们影响，只给下面的 add_root_passage 用。
        extra_roots = [
            {**r, "_root_extra": True}
            for r in root_hits
            if r["score"] >= MIN_RELEVANCE_SCORE and (r["text_id"], r["juan_num"]) not in seen
        ]

        # Rerank filtered results
        ranked_all = await _rerank(query, [*filtered, *extra_roots])
        reranked = [r for r in ranked_all if not r.get("_root_extra")]

        # Canonical-tier prior — must run BEFORE the cut, since its whole job is
        # to let a root sutra sitting at rank 6-15 take a served slot from the
        # commentary above it.
        reranked = apply_canonical_prior(reranked, scoped=bool(scope_text_ids))

        # 汉文提问不得拿无汉文题名的外语条目当主来源 —— 必须在截断**之前**，
        # 否则外语条目先占掉 top-5 的格子，排在第 6 位往后的汉文来源永远上不来。
        # 判语言用 search_query（含 prev_query）而非 query：多轮会话里的追问可能一个
        # 汉字都没有（「ok?」），但整场对话是中文的，答案也是中文的。检索 embedding
        # 本来就是用 search_query 生成的，护栏与它同源才不会出现「埋点报了没拦住」。
        reranked = drop_uncitable_foreign_sources(search_query, reranked)
        if exclude_juans:
            reranked = [r for r in reranked if (r["text_id"], r["juan_num"]) not in exclude_juans]

        # Cap at MAX_CONTEXT_CHUNKS (fewer but more relevant after reranking)
        cap = max_chunks or MAX_CONTEXT_CHUNKS
        search_results = reranked[:cap]

        # 本经召回保底: if the user named a root sutra, guarantee it a context
        # slot — vector recall + rerank otherwise bury the terse root under its
        # own dense commentaries. Full-corpus mode only; master personas keep
        # their scoped corpus untouched. Isolated so a hiccup in the extra
        # similarity_search degrades to the un-injected top-5 rather than
        # bubbling to the outer rollback and wiping a good answer.
        if not scope_text_ids:
            try:
                search_results = await _inject_root_sutra_slot(
                    db, query, query_embedding, search_results
                )
            except Exception:
                logger.warning("本经召回保底 injection failed; using un-injected results", exc_info=True)
            if named_works:
                try:
                    search_results = await _inject_named_work_slots(
                        db, named_works, query_embedding, search_results
                    )
                except Exception:
                    logger.warning("named_works injection failed; using un-injected results", exc_info=True)

            elif settings.enable_asked_sources and not max_chunks and not chunks_only:
                # 读者点名的书、问到的人、问的修行持戒 → 另加对应原典，原有段落不动（见 asked_sources）
                try:
                    async with async_session() as s:
                        search_results = await add_asked_sources(
                            s, query, query_embedding, search_results, _rerank
                        )
                except Exception:
                    logger.warning("asked sources failed; answering without them", exc_info=True)

        if root_hits:
            search_results = add_root_passage(search_results, ranked_all)

        # 贴原文定位放在最后：它是用户亲手给出的原文，排第 1 位，压过上面所有排序。
        if locate_task is not None:
            located = await locate_task
            locate_task = None
            if located is not None:
                # located_*：随 sources 下发并入库，前端的「定位卡片」读它。窗口取
                # 语料自己的字（抽屉按它高亮，繁简/异体都对得上），去掉 CBETA 硬换行。
                card_window = re.sub(r"\s+", "", located.source_span or located.window_text)[:200]
                chunk = {
                    **located.chunk,
                    "located_quote": located.window_text[:60],
                    "located": True,
                    "located_window": card_window,
                    "located_texts": located.texts_with_window,
                }
                search_results = inject_located(chunk, search_results, max(cap, len(search_results)))

        if exclude_juans:
            # 本经保底 / 点名保底可能把已排除的卷又塞回来（子查询常点名根本经论）
            search_results = [r for r in search_results if (r["text_id"], r["juan_num"]) not in exclude_juans]

        # Attach alignment parallels to sources (only if parallel mode on).
        # Query alignment_pairs for each primary hit; if found, inject the
        # aligned chunks' text into parallel_chunks for downstream use.
        if ENABLE_PARALLEL_RAG and search_results:
            await _attach_parallel_chunks(db, search_results)
            # Also surface the imported MITRA parallels (esp. Sanskrit) to the
            # LLM — reader panel already shows them; this brings them to the
            # answer side. Separate mitra_parallels key, LLM-context-only.
            if ENABLE_MITRA_RAG_PARALLELS:
                await _attach_mitra_parallels(db, search_results, query)

        sources = _to_chat_sources(search_results)
        if expand_chars > 0:
            try:
                await _expand_chunk_texts(db, search_results, expand_chars)
            except Exception:
                logger.warning("context expansion failed; using bare chunks", exc_info=True)
        context_parts = [_format_context_block(r) for r in search_results]
        context_text = "\n\n".join(context_parts)

        # Append source recommendations if any matched
        if source_results and not chunks_only:
            logger.debug(
                "Found %d relevant data sources (scores: %s)",
                len(source_results),
                [f"{s['name_zh']}={s['score']:.3f}" for s in source_results],
            )
            source_lines = []
            for s in source_results:
                desc = (s["description"] or "")[:80]
                url = s["base_url"] or ""
                source_lines.append(f"- {s['name_zh']}：{desc}（{url}）")
            context_text += "\n\n[相关数据源推荐]\n" + "\n".join(source_lines)

        # Dictionary term lookup for authoritative definitions
        t_dict = time.monotonic()
        dict_text = "" if chunks_only else await _lookup_dictionary_terms(db, query)
        if dict_text:
            context_text += "\n\n" + dict_text
            logger.info("TIMING: Dictionary lookup took %.2fs", time.monotonic() - t_dict)
    except Exception:
        logger.exception("Embedding/search failed, proceeding without RAG context")
        await db.rollback()
    finally:
        # 检索中途抛错时别留下悬空的定位任务
        if locate_task is not None and not locate_task.done():
            locate_task.cancel()

    logger.info("TIMING: Total RAG retrieval took %.2fs (results: %d)", time.monotonic() - t0, len(sources))
    return sources, context_text
