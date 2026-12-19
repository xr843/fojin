"""Quoted-content verification for LLM answers.

The citation guard catches one class of hallucination: an answer that
wraps a fabricated reference in ``【《X》第N卷】`` form. This module
catches the other class: an answer whose ``【…】`` reference is real
but whose **quoted passage** before it is invented.

Production sample (2026-05-07): an answer correctly cited
``【《大般若经》第600卷】`` (which the guard then rejected because the
title wasn't retrieved), but the same answer also offered exact-looking
``"…乃至四句偈等，为他人说，其福胜彼"`` quotes — those passages came
from the LLM's training data, not from the retrieved fascicle. A
scholarly user verifying a citation will click through, find the
reference is real, and trust the quoted text — at which point any
substring of the quote that the LLM invented becomes laundered fake
data.

The check is deliberately conservative:

- We only verify quotes immediately attached to a ``【《X》第N卷】``
  reference (within ``MAX_QUOTE_CITATION_GAP_CHARS``). A loose mention
  of a passage somewhere else in the answer isn't bound to a specific
  source and so isn't checkable.
- We require the quoted segment to be at least ``MIN_QUOTE_CHARS``
  long. Short fragments produce too much normalisation noise (LLMs
  paraphrase short passages constantly).
- We normalise (NFKC fold + whitespace + punctuation strip) before
  the substring test. Anything that survives this and is still missing
  from the cited chunk's text is almost certainly invented, not
  paraphrased. We deliberately do **not** apply 简→繁 here: the cited
  source is canonical traditional, and an LLM that emits a 简-script
  quote inside a 繁-script source citation has already lost the
  attribution chain it claimed to preserve, so failing the check is
  the correct behaviour.
- On miss we **downgrade** the quote: strip its open/close marks (or the
  ``> `` blockquote prefix) so the passage reads as the model's own prose,
  still followed by its citation. fojin thus never *serves* a false verbatim
  quote — the earlier design only appended a caveat and left the misquote in
  place. Each downgrade is recorded as a ``QuoteMutation`` for telemetry (how
  often the model paraphrases-as-quote is a model-quality signal), and the
  trust status marks the answer ``quote_relaxed`` (a correction tier, not a
  warning) rather than ``quote_unverified``. The measured-but-useless prompt
  approach (PR #901) is why this is done deterministically instead.

The verifier is wired *after* ``enforce_citation_whitelist`` so quotes
attached to citations the guard already stripped (unverified titles)
don't get double-flagged.
"""

import logging
import re
import unicodedata
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from difflib import SequenceMatcher

from opencc import OpenCC

from app.schemas.chat import ChatSource
from app.services.text_titles import strip_volume_range

logger = logging.getLogger(__name__)

# 繁→简 fold for the substring test. The user asks in 简体 and the LLM
# answers — and quotes — in 简体, while CBETA stores 繁体. Rendering a quote
# in the reader's script is localisation, not a fidelity loss, so a script
# mismatch must not by itself fail verification.
_t2s = OpenCC("t2s")

# 异体字归并 —— 接在繁→简之后。OpenCC t2s 不碰这些字（虗/徧/煖/祇… 原样输出），
# 于是模型写「虚空」而 CBETA 作「虗空」，一句一字不差的引文就被判成伪造降级。
# 生产回放（2026-07-10 至 10-07，被降级的单段引文）：与所引整卷相似度 ≥0.85 的 133 条
# 里，约 30 条唯一差别就是下面这些字。只收「同一个字的不同写法」：曾/甞、伸/申、
# 辨/辯、賴/棃 这类回放里也出现过的是不同的字或不同的译音，一律不收——那是原文
# 真的不同。逐字 1→1 映射，归一化前后长度不变，下游按位置回指原文的地方不受影响。
_VARIANT_FOLD = str.maketrans({
    "虗": "虚", "徧": "遍", "煖": "暖", "煗": "暖", "竝": "并", "著": "着",
    "瞋": "嗔", "祇": "只", "秖": "只", "秪": "只", "衹": "只", "婬": "淫",
    "沈": "沉", "麁": "粗", "麄": "粗", "麤": "粗", "葢": "盖", "繇": "由",
    "玅": "妙", "挍": "校", "柰": "奈", "黙": "默", "瞖": "翳", "劒": "剑",
    "劔": "剑", "劎": "剑", "戹": "厄", "隣": "邻", "雑": "杂", "彊": "强",
    "蕰": "蕴", "罣": "挂",
})

# 检索阶段的反向写法：简体常用字在藏经里另有写法，而 OpenCC 与索引的繁→简
# 过滤器都不会把两者对上（挂→掛，藏经作罣；索引把罣原样留着）。上面的归并只管
# 「找到候选之后」的逐字比对；候选要先被 ES 召回，所以短语查询要另带一份藏经写法。
# 只收会让整句召回失败的字，且限定词形，免得把「挂」字的其他用法也改掉。
CANON_SPELLINGS: dict[str, str] = {
    "挂碍": "罣碍",
    "挂礙": "罣礙",
}


def canon_spelling_variants(s: str) -> list[str]:
    """``s`` with each simplified word rewritten in its canon spelling, if any."""
    alt = s
    for modern, canon in CANON_SPELLINGS.items():
        alt = alt.replace(modern, canon)
    return [alt] if alt != s else []


def fold_variants(s: str) -> str:
    """Map each variant form to one canonical character (1→1, length-preserving)."""
    return s.translate(_VARIANT_FOLD)


# Minimum length of a quoted segment we'll subject to verification.
# Below this, paraphrase noise dominates and false positives explode —
# LLMs routinely shorten "色不异空，空不异色" to "色不异空" and we don't
# want to flag that.
MIN_QUOTE_CHARS = 12

# Fuzzy-classification of a FAILED quote (measurement only — never changes
# the served answer). A failed quote whose best windowed similarity to the
# cited chunk is >= this is bucketed "near_miss" (almost verbatim: a variant
# character, edition/punctuation difference, or a correct quote the retriever
# didn't surface — i.e. likely-correct text the downgrade wrongly strips);
# below it is "absent" (a paraphrase or fabrication). 0.85 keeps 1–2 differing
# chars in a ~12-char quote on the near_miss side while excluding paraphrases.
NEAR_MISS_THRESHOLD = 0.85

# Cap on how many sliding windows _windowed_ratio evaluates, so a
# pathologically long chunk can't make failure-classification quadratic.
_MAX_RATIO_WINDOWS = 256

# Maximum distance (chars) between the closing quote and the start of
# the trailing 【《X》第N卷】 reference for them to count as bound. A
# user inserting two sentences of commentary between quote and
# citation would push the pair past this threshold and we'd skip
# verification — preferring under-verification to misattribution.
MAX_QUOTE_CITATION_GAP_CHARS = 80

# Match a CJK quote-mark pair followed within the gap window by a
# bracketed citation. Five quote-mark families are covered:
#
#   「…」    Chinese L-brackets (most common in 古典 引文)
#   『…』    Chinese double L-brackets (nested 引文)
#   “…”     Typographic curly double quotes (U+201C / U+201D) —
#             Markdown-rendered LLM output uses these by default
#   ‘…’     Typographic curly single quotes (U+2018 / U+2019)
#   "…"     ASCII straight quotes (LLMs occasionally emit these in
#             code-fenced / programmatic content)
#
# Production sample 2026-05-07 showed DeepSeek answers using U+201C /
# U+201D exclusively for inline quotes — an earlier scanner that only
# matched 「」 + ASCII `"` was silent on every production
# hallucination, defeating the entire module. Adding the curly forms
# is the fix.
#
# Markdown blockquote (``> …``) gets a dedicated multi-line scanner
# below — it needs different framing because the body is never wrapped
# in 「」/“”/'' and may span several lines.
_QUOTE_OPEN = "「『“‘\""
_QUOTE_CLOSE = "」』”’\""

# A quote body runs to the **first** mark that closes its own opener, and never
# across a line break. Both bounds are load-bearing, and both were missing:
#
# - Unbounded by its closing mark, the lazy body walked *past* it to whichever
#   later mark happened to sit within the gap window of a citation. CJK prose
#   uses 「」 for emphasis constantly (「念」「寻」), so an answer that emphasised
#   two terms and cited a source three lines down had the entire span between
#   them captured as one "quote" and then downgraded as fabricated.
# - Unbounded by the line, that walk crossed paragraphs, swallowing bullet
#   lists and markdown bold. Blockquotes are a separate multi-line construct
#   with their own scanner below; an inline quote is single-line.
#
# Prod diagnostics 2026-07-09 (chat_answer_diagnostics): 69% of the quotes
# bucketed ``absent`` contained a newline and 45% contained ``**``, mean length
# 145 chars — against 36 chars and zero newlines for the ``near_miss`` (real)
# ones. The verifier was mostly measuring itself.
#
# Only the *paired* mark terminates the body. Excluding every close mark from
# every body would trade over-capture for under-verification: U+2019 is both a
# closing single quote and the English apostrophe, so “the Buddha’s words” would
# stop being checked at all.
_QUOTE_PAIRS = {"「": "」", "『": "』", "“": "”", "‘": "’", '"': '"'}

# Groups capture every part so a failing quote can be *downgraded* — rebuilt as
# ``quote + gap + cite`` with the open/close marks dropped, turning a false
# verbatim quote into honest prose that still cites the source. One alternation
# branch per mark family, since stdlib ``re`` forbids reusing a group name and
# cannot backreference across two different characters.
_QUOTE_CITATION_RE = re.compile(
    r"(?:"
    + r"|".join(
        r"(?P<open" + str(i) + r">" + re.escape(o) + r")"
        r"(?P<quote" + str(i) + r">[^\n" + re.escape(c) + r"]"
        r"{" + str(MIN_QUOTE_CHARS) + r",400})"
        + re.escape(c)
        for i, (o, c) in enumerate(_QUOTE_PAIRS.items())
    )
    + r")"
    r"(?P<gap>[^\n]{0," + str(MAX_QUOTE_CITATION_GAP_CHARS) + r"}?)"
    r"(?P<cite>【《(?P<title>[^》]+)》(?:第(?P<juan>\d+)卷)?】)",
)


def _matched_quote(m: re.Match[str]) -> str:
    """The body of whichever mark-family branch matched."""
    for i in range(len(_QUOTE_PAIRS)):
        q = m.group("quote" + str(i))
        if q is not None:
            return q
    raise AssertionError("no quote branch matched")  # pragma: no cover

# Punctuation we strip from both sides of the substring test. Includes
# CJK and ASCII forms of every mark that might survive the LLM's
# tokeniser without surviving CBETA's. Whitespace handled separately.
_STRIP_PUNCT_RE = re.compile(
    r"[\s,.!?;:\"'\(\)\[\]\-_~`<>*"
    r"，。！？、；：「」『』“”‘’《》〈〉…—（）\[\]【】·•～　]+"
)


@dataclass(frozen=True)
class QuoteMutation:
    """Audit record for a single quote that failed verification."""

    quote: str
    title: str
    juan: int | None
    # 'no_matching_source' | 'quote_not_in_source' | 'blockquote_not_in_source'
    # The blockquote variant exists so the audit trail distinguishes
    # inline-paraphrase vs long-form-fabrication failure modes, which
    # have different LLM root causes and different downstream prompt
    # mitigations.
    reason: str
    # Fuzzy-match telemetry for the failed quote (measurement only — does NOT
    # affect the served answer). ``similarity`` is the best windowed
    # SequenceMatcher ratio of the normalised quote against the cited chunk
    # (0.0 when the cite matched no retrieved chunk). ``bucket`` is
    # "near_miss" (>= NEAR_MISS_THRESHOLD — a likely-correct quote the
    # retriever missed) or "absent" (paraphrase / fabrication). Defaulted so
    # every existing construction site and consumer stays valid.
    similarity: float = 0.0
    bucket: str = "absent"


def _normalise(s: str) -> str:
    """Aggressive normalisation for the substring test.

    Goals:
      1. NFKC fold so half/full-width forms compare equal
      2. 繁→简 fold so a simplified-Chinese quote matches a traditional
         CBETA source — without this every quote in a 简体 answer of a
         繁体 source false-fails, drowning the answer in ⚠️ notices
      3. Fold 异体字 (``_VARIANT_FOLD``) — 虗/虚, 徧/遍 … are one character
      4. Strip every punctuation and whitespace character so that an
         LLM that drops a comma doesn't false-positive
      5. Lowercase (no effect on CJK but covers stray Latin)
    """
    s = unicodedata.normalize("NFKC", s)
    s = fold_variants(_t2s.convert(s))
    s = _STRIP_PUNCT_RE.sub("", s)
    return s.lower()


# A 「…」/『…』/“…”/‘…’/"…" pair sitting within the usual gap window before a
# citation marker — the passage the LLM is attributing. Mirrors the frontend's
# PRECEDING_QUOTE_RE (utils/citationMatch.ts) so client and server anchor a
# citation to the same passage.
_PRECEDING_QUOTE_RE = re.compile(
    r"[「『“‘\"]"
    r"([^「『“‘\"」』”’]{" + str(MIN_QUOTE_CHARS) + r",400})"
    r"[」』”’\"]"
    r"[^【】「『“‘\"」』”’]{0," + str(MAX_QUOTE_CITATION_GAP_CHARS) + r"}$"
)


def _split_block_line(line: str) -> str | None:
    """``> text`` → ``text``; None when the line isn't part of a blockquote."""
    s = line.lstrip()
    return s[1:].lstrip("> ").rstrip() if s.startswith(">") else None


def _after_last_citation(body: str) -> str:
    """One block may hold several ``passage【出处】`` in a row — keep what follows the last marker."""
    return body.rsplit("】", 1)[-1].strip()


def _blockquote_before(text_before: str) -> str | None:
    """The blockquote nearest to the end of ``text_before`` (the marker may sit on its
    last line, or up to two lines / MAX_QUOTE_CITATION_GAP_CHARS below it).

    Line-based on purpose: the regex this replaces used ``$`` under MULTILINE, which
    matches at *any* line end, so in an answer with several blockquotes it returned the
    first one — somebody else's passage. Mirrors the frontend's precedingBlockquote."""
    lines = text_before.split("\n")
    end = len(lines) - 1
    while end > len(lines) - 4 and end >= 0 and _split_block_line(lines[end]) is None:
        end -= 1
    if end < 0 or _split_block_line(lines[end]) is None:
        return None
    if len("".join(lines[end + 1:])) > MAX_QUOTE_CITATION_GAP_CHARS:
        return None
    start = end
    while start > 0 and _split_block_line(lines[start - 1]) is not None:
        start -= 1
    body = " ".join(x for x in (_split_block_line(ln) for ln in lines[start:end + 1]) if x)
    return _after_last_citation(body) or None


def preceding_quote(text_before: str) -> str | None:
    """The quoted passage immediately preceding a citation marker, if any.

    Recognises both forms the LLM produces: an inline 「…」 pair and a Markdown
    blockquote block. Shared with citation_guard — the fascicle it picks must be
    the one that actually holds this passage, so both modules have to agree on
    what "this passage" is.
    """
    m = _PRECEDING_QUOTE_RE.search(text_before)
    if m:
        return m.group(1).strip()
    return _blockquote_before(text_before)


def normalise_for_match(s: str) -> str:
    """Public alias of the substring-test normaliser (NFKC + 繁→简 + strip
    punctuation + lowercase). Exported so citation_guard compares quotes to
    chunk text exactly the way the verifier will."""
    return _normalise(s)


def _find_sources(
    sources: Iterable[ChatSource], title: str, juan: int | None
) -> list[ChatSource]:
    """All retrieved chunks (and parallels) whose title/juan match the cite.

    RAG returns several chunks per text, and the quoted sentence is often
    not in the first-iterated one — so the verifier must check the quote
    against the *whole* candidate set, not a single hit. Returning the first
    match (as the earlier ``_find_source`` did) false-flagged a legitimate
    quote whenever it landed in a non-first retrieved chunk of the cited juan.

    Exact (title + juan) matches are returned when juan is given; if none
    match the juan, falls back to every title match (any juan) — the
    citation guard occasionally corrects a slightly-off fascicle number.

    Title comparison is 繁→简 folded: the LLM may write the title in 简体
    while CBETA stores it in 繁体, and an exact ``==`` would then miss the
    source and false-flag the quote as having no matching source.
    """
    target_title = _t2s.convert(strip_volume_range(title))
    exact: list[ChatSource] = []
    title_only: list[ChatSource] = []
    for s in sources:
        if s.title_zh and _t2s.convert(strip_volume_range(s.title_zh)) == target_title:
            if juan is not None and s.juan_num == juan:
                exact.append(s)
            else:
                title_only.append(s)
        # Always check parallels — a Pali / Tibetan parallel arrives
        # via alignment_pairs as a child of an unrelated lzh source,
        # so the parent's title_zh is never the parallel's title.
        for p in s.parallel_chunks:
            if not p.title or _t2s.convert(strip_volume_range(p.title)) != target_title:
                continue
            # Adapt the parallel chunk into a ChatSource-shaped carrier
            # so the substring test reads its chunk_text.
            carrier = ChatSource(
                text_id=p.text_id,
                juan_num=p.juan_num,
                chunk_index=p.chunk_index,
                chunk_text=p.chunk_text,
                score=1.0,
                title_zh=p.title,
                lang=p.lang,
            )
            if juan is None or p.juan_num == juan:
                exact.append(carrier)
            else:
                title_only.append(carrier)
    return exact or title_only


# 节引：「A……B」——省略号表示中间有删节，是古典引文的常规写法。归一化把省略号
# 当标点剥掉，「AB」作为连续串在原文里必然找不到，于是一句正确的节引被降级成
# 叙述。生产回放（2026-07-08 至 10-04，1,070 条降级里 438 条带省略号）：用整卷
# 原文独立裁决，311 条（71%）各段都按顺序原样在所引那一卷里——是误降；118 条
# 有一段原文没有，7 条顺序颠倒，这两类维持降级。真节引首尾跨度中位 68 字、97%
# 在 450 字内，即落在一个检索片段里，所以只用检索片段核验就能救回绝大部分。
_ELLIPSIS_RE = re.compile(r"…+|\.{3,}|⋯+")
# 每一段至少这么长才算证据：两三个字的段在 500 字片段里随处可见，按序命中不说明
# 什么。回放里真节引只有 10/311 有短于 4 字的段，宁可放弃它们。
MIN_ELIDED_SEGMENT_CHARS = 4


def _elided_segments(quote: str, normalise: Callable[[str], str] = _normalise) -> list[str] | None:
    """Normalised segments of an elided quote, or None when the quote is not
    an elision we can verify segment-wise (no inner ellipsis, or a segment too
    short to count as evidence). A leading/trailing-only ellipsis yields a
    single segment and is left to the plain substring test, which already
    ignores the stripped marks. ``normalise`` lets the whole-fascicle fallback
    use its per-character normaliser."""
    if not _ELLIPSIS_RE.search(quote):
        return None
    segments = [seg for seg in (normalise(p) for p in _ELLIPSIS_RE.split(quote)) if seg]
    if len(segments) < 2:
        return None
    if any(len(seg) < MIN_ELIDED_SEGMENT_CHARS for seg in segments):
        return None
    return segments


def _in_order(segments: list[str], haystack: str) -> bool:
    pos = 0
    for seg in segments:
        i = haystack.find(seg, pos)
        if i < 0:
            return False
        pos = i + len(seg)
    return True


def _elided_quote_verified(segments: list[str], candidates: list[ChatSource]) -> bool:
    """Every segment present, in the quoted order, within one retrieved chunk —
    or within the cited fascicle's retrieved chunks joined in reading order,
    for the few elisions that straddle a chunk seam."""
    texts = [_normalise(c.chunk_text) for c in candidates]
    if any(_in_order(segments, t) for t in texts):
        return True
    by_juan: dict[tuple[int, int], list[ChatSource]] = {}
    for c in candidates:
        by_juan.setdefault((c.text_id, c.juan_num), []).append(c)
    for chunks in by_juan.values():
        if len(chunks) < 2:
            continue
        joined = "".join(_normalise(c.chunk_text) for c in sorted(chunks, key=lambda c: c.chunk_index))
        if _in_order(segments, joined):
            return True
    return False


# 整卷兜底的判定函数：(引文原文, 候选检索片段, 所引卷号) → 是否在所引那一卷全文里。
# 由 quote_fulljuan 读库后构造；verifier 本身保持纯函数、不碰数据库。
FullJuanCheck = Callable[[str, list[ChatSource], int], bool]


def _quote_failure_reason(
    quote: str,
    title: str,
    juan: int | None,
    sources: list[ChatSource],
    *,
    blockquote: bool,
    full_juan_check: FullJuanCheck | None = None,
) -> str | None:
    """Return a failure reason if ``quote`` is not verbatim in the cited source,
    else None (verified). Same detection as before — only the *action* changed
    from flag-and-caveat to downgrade. An elided quote (「A……B」) verifies when
    each segment is verbatim and in order (see ``_elided_segments``). When the
    retrieved chunks don't contain it, ``full_juan_check`` (if given) gets the
    last word against the whole cited fascicle."""
    candidates = _find_sources(sources, title, juan)
    if not candidates:
        return "blockquote_not_in_source" if blockquote else "no_matching_source"
    normalised = _normalise(quote)
    if any(normalised in _normalise(c.chunk_text) for c in candidates):
        return None
    segments = _elided_segments(quote)
    if segments is not None and _elided_quote_verified(segments, candidates):
        return None
    if full_juan_check is not None and juan is not None and full_juan_check(quote, candidates, juan):
        return None
    return "blockquote_not_in_source" if blockquote else "quote_not_in_source"


def juans_to_recheck(answer: str, sources: list[ChatSource]) -> list[tuple[int, int]]:
    """``(text_id, juan)`` of every cited fascicle holding an inline quote that
    fails against the retrieved chunks — what ``quote_fulljuan`` should load.
    Only quotes whose cited title *was* retrieved (there are candidates) and
    that name a fascicle qualify: the fallback widens the haystack within the
    cited fascicle, it never accepts a quote from a text the answer didn't
    retrieve. Order-preserving, deduplicated."""
    if not answer or "【《" not in answer:
        return []
    keys: dict[tuple[int, int], None] = {}
    for m in _QUOTE_CITATION_RE.finditer(answer):
        quote = _matched_quote(m).strip()
        if len(quote) < MIN_QUOTE_CHARS or not m.group("juan"):
            continue
        juan = int(m.group("juan"))
        if _quote_failure_reason(quote, m.group("title"), juan, sources, blockquote=False) != "quote_not_in_source":
            continue
        for c in _find_sources(sources, m.group("title"), juan):
            keys.setdefault((c.text_id, juan), None)
    for bc in _iter_block_citations(answer):
        if bc.juan is None or _block_failure_reason(bc.quote, bc.title, bc.juan, sources) is None:
            continue
        for c in _find_sources(sources, bc.title, bc.juan):
            keys.setdefault((c.text_id, bc.juan), None)
    return list(keys)


def _windowed_ratio(needle: str, haystack: str) -> float:
    """Best ``SequenceMatcher`` ratio of ``needle`` against any same-length
    window of ``haystack``. Windowing stops a short quote's score from being
    diluted by a long (~500-char) chunk. Both inputs must already be
    ``_normalise``d. Coarse step + a window cap keep it O(reasonable); the
    tail window is always included so a match at the very end isn't missed."""
    if not needle or not haystack:
        return 0.0
    nlen = len(needle)
    if len(haystack) <= nlen:
        return SequenceMatcher(None, needle, haystack, autojunk=False).ratio()
    step = max(1, nlen // 4)
    starts = list(range(0, len(haystack) - nlen + 1, step))
    tail = len(haystack) - nlen
    if starts[-1] != tail:
        starts.append(tail)
    if len(starts) > _MAX_RATIO_WINDOWS:
        # Evenly subsample to bound cost on pathologically long chunks.
        stride = len(starts) / _MAX_RATIO_WINDOWS
        starts = [starts[int(i * stride)] for i in range(_MAX_RATIO_WINDOWS)]
    best = 0.0
    for s in starts:
        r = SequenceMatcher(None, needle, haystack[s : s + nlen], autojunk=False).ratio()
        if r > best:
            best = r
            if best >= 0.999:
                break
    return best


def _classify_failure(
    quote: str, title: str, juan: int | None, sources: list[ChatSource]
) -> tuple[float, str]:
    """Best fuzzy similarity + bucket for a quote that already FAILED the
    verbatim substring test. Measurement only — never changes the answer.

    ``similarity`` is the max windowed ratio of the normalised quote against
    any candidate chunk of the cited text (0.0 when the cite matched no
    retrieved chunk at all). ``bucket`` splits the two very different failure
    modes that a flat verified_rate conflates:
      * ``near_miss`` (>= ``NEAR_MISS_THRESHOLD``): almost verbatim — a variant
        character, an edition/punctuation difference, or a correct quote whose
        source chunk the retriever didn't surface. A likely-correct quote the
        downgrade wrongly strips.
      * ``absent``: nowhere near the source — a paraphrase or fabrication.
    """
    candidates = _find_sources(sources, title, juan)
    if not candidates:
        return 0.0, "absent"
    nq = _normalise(quote)
    similarity = max(
        (_windowed_ratio(nq, _normalise(c.chunk_text)) for c in candidates),
        default=0.0,
    )
    bucket = "near_miss" if similarity >= NEAR_MISS_THRESHOLD else "absent"
    return similarity, bucket


def verify_quoted_content(
    answer: str,
    sources: list[ChatSource],
    *,
    full_juan_check: FullJuanCheck | None = None,
) -> tuple[str, list[QuoteMutation]]:
    """Downgrade quoted segments that aren't verbatim in the cited source.

    Detection is unchanged (a ``「…」【《X》第N卷】`` / blockquote pair whose quote
    isn't a substring of any retrieved chunk of the cited text, 繁→简 folded).
    The *action* is now deterministic: instead of appending a caveat, the quote
    marks are stripped so the passage reads as the model's own prose while still
    citing the source — fojin never *serves* a false verbatim quote. Each
    downgrade is recorded as a ``QuoteMutation`` for telemetry.

    Returns ``(corrected_answer, mutations)``; an answer with no failing quotes
    is returned identical with an empty list. Idempotent: a downgraded passage
    carries no quote marks, so a second pass is a no-op (and returns no
    mutations — the served answer is already clean)."""
    if not answer or "【《" not in answer:
        return answer, []

    mutations: list[QuoteMutation] = []

    def _downgrade_inline(m: re.Match[str]) -> str:
        quote = _matched_quote(m).strip()
        if len(quote) < MIN_QUOTE_CHARS:
            return m.group(0)
        title = m.group("title")
        juan = int(m.group("juan")) if m.group("juan") else None
        reason = _quote_failure_reason(
            quote, title, juan, sources, blockquote=False, full_juan_check=full_juan_check
        )
        if reason is None:
            return m.group(0)
        similarity, bucket = _classify_failure(quote, title, juan, sources)
        mutations.append(QuoteMutation(
            quote=quote, title=title, juan=juan, reason=reason,
            similarity=similarity, bucket=bucket,
        ))
        # Drop the open/close marks: keep the text (now prose) + gap + citation.
        return _matched_quote(m) + m.group("gap") + m.group("cite")

    corrected = _QUOTE_CITATION_RE.sub(_downgrade_inline, answer)
    corrected = _downgrade_blockquotes(corrected, sources, mutations, full_juan_check)
    if mutations:
        near_miss = sum(1 for m in mutations if m.bucket == "near_miss")
        absent = len(mutations) - near_miss
        # One structured line per answer so a `grep quote_verify` over logs
        # shows how much of the (post-downgrade) "unverified" volume is
        # likely-correct near-misses vs. real paraphrase/fabrication —
        # i.e. how much of the low verified_rate is a measurement artifact.
        logger.info(
            "quote_verify buckets: near_miss=%d absent=%d total_failed=%d",
            near_miss, absent, len(mutations),
        )
    return corrected, mutations


@dataclass(frozen=True)
class QuoteCitation:
    """One (quoted passage, cited title, cited fascicle) triple in an answer."""

    quote: str
    title: str
    juan: int | None


def iter_quote_citations(answer: str) -> list[QuoteCitation]:
    """Every quoted passage the verifier examines, paired with its citation.

    The candidate predicate (paired marks / blockquote block, ``MIN_QUOTE_CHARS``)
    is the one both scanners apply before verifying anything. Exposed so callers
    that need to know *which* passages were checked — the eval's fascicle-accuracy
    metric, for one — derive them from the same pass that counts them, instead of
    re-implementing the pairing and drifting away from it.
    """
    if not answer or "\u3010\u300a" not in answer:
        return []
    out: list[QuoteCitation] = []
    for m in _QUOTE_CITATION_RE.finditer(answer):
        quote = _matched_quote(m).strip()
        if len(quote) >= MIN_QUOTE_CHARS:
            out.append(QuoteCitation(
                quote=quote,
                title=m.group("title"),
                juan=int(m.group("juan")) if m.group("juan") else None,
            ))
    out.extend(QuoteCitation(quote=bc.quote, title=bc.title, juan=bc.juan) for bc in _iter_block_citations(answer))
    return out


def count_checked_quotes(answer: str, sources: list[ChatSource]) -> int:
    """How many quoted passages :func:`verify_quoted_content` actually examines.

    Zero mutations means one of two very different things — every quote checked
    out, or the answer quoted nothing at all — and callers that score an answer
    cannot tell them apart from the mutation list alone. ``verified`` therefore
    used to be awarded to an answer that cited a source and quoted none of it:
    "no evidence" scored as "evidence checked out", and the metric rewarded a
    model for quoting the canon *less*.

    Delegates to :func:`iter_quote_citations` so the count and the list of what
    was counted can never disagree; ``test_count_checked_quotes_matches`` pins
    both to the verifier's own scanners.
    """
    return len(iter_quote_citations(answer))


_CITE_RE = re.compile(r"【《(?P<title>[^》\n]+)》(?:第(?P<juan>\d+)卷)?】")


@dataclass(frozen=True)
class _BlockCitation:
    """A blockquote passage and the citation it carries. ``lines`` = (first, last)
    line index of the passage in the answer — what a downgrade un-quotes."""

    quote: str
    title: str
    juan: int | None
    lines: tuple[int, int]
    cite_end: int


def _iter_block_citations(answer: str) -> list[_BlockCitation]:
    """Every ``> …`` passage paired with the citation next to it. The marker may sit

    1. at the end of the passage's own line — ``> 引文【《心經》第1卷】``
       (until 2026-12-19 this shape was never verified: 412 in 30 days, and 1 in 6
       of a sample was not verbatim at the cited place);
    2. alone on the block's final line — ``> ——【《心經》第1卷】``;
    3. below the block, within two lines and MAX_QUOTE_CITATION_GAP_CHARS.

    A passage is only ever paired with the *first* citation after it, and one wrapped
    in 「」 right before its marker is left to the inline scanner."""
    if ">" not in answer:
        return []
    lines = answer.split("\n")
    starts = [0]
    for ln in lines[:-1]:
        starts.append(starts[-1] + len(ln) + 1)
    out: list[_BlockCitation] = []
    line_no = 0
    prev_end = 0
    for m in _CITE_RE.finditer(answer):
        while line_no + 1 < len(starts) and starts[line_no + 1] <= m.start():
            line_no += 1
        floor, prev_end = prev_end, m.end()  # nothing before the previous citation belongs to this one
        if _PRECEDING_QUOTE_RE.search(answer[max(floor, m.start() - 520):m.start()]):
            continue
        last = line_no
        own = _split_block_line(answer[max(starts[last], floor):m.start()] if floor <= starts[last] else "")
        if floor > starts[last]:  # an earlier citation on this very line
            own = answer[floor:m.start()].strip() if _split_block_line(lines[last]) is not None else None
        if own is None:  # marker below the block
            gap_from = last
            while last > gap_from - 3 and last >= 0 and _split_block_line(lines[last]) is None:
                last -= 1
            if last < 0 or _split_block_line(lines[last]) is None:
                continue
            if starts[last] + len(lines[last]) < floor:
                continue
            if len(answer[starts[last] + len(lines[last]):m.start()].replace("\n", "")) > MAX_QUOTE_CITATION_GAP_CHARS:
                continue
            parts = [answer[max(starts[last], floor):starts[last] + len(lines[last])]]
        else:
            parts = [answer[max(starts[last], floor):m.start()]]
        first = last
        while first > 0 and starts[first] > floor and _split_block_line(lines[first - 1]) is not None:
            first -= 1
            parts.insert(0, answer[max(starts[first], floor):starts[first] + len(lines[first])])
        texts = [x if (x := _split_block_line(p)) is not None else p.strip() for p in parts]
        while first < last and not texts[0]:
            texts.pop(0)
            first += 1
        quote = " ".join(x for x in texts if x).strip().rstrip("—-– ").strip()
        if len(quote) < MIN_QUOTE_CHARS:
            continue
        out.append(_BlockCitation(
            quote=quote, title=m.group("title"),
            juan=int(m.group("juan")) if m.group("juan") else None, lines=(first, last), cite_end=m.end(),
        ))
    return out


def block_citation_ends(answer: str) -> set[int]:
    """End offsets of the citations that carry a blockquote passage (citation_health_report)."""
    return {bc.cite_end for bc in _iter_block_citations(answer)}


_LEAD_IN_RE = re.compile(r"^[^：:]{1,20}[：:]\s*")


def _block_failure_reason(
    quote: str, title: str, juan: int | None, sources: list[ChatSource],
    full_juan_check: FullJuanCheck | None = None,
) -> str | None:
    """Like ``_quote_failure_reason`` for a blockquote body. A block may open with the
    model's own lead-in (``> 六祖云：…``); the passage after it is what must be verbatim."""
    reason = _quote_failure_reason(quote, title, juan, sources, blockquote=True, full_juan_check=full_juan_check)
    if reason is None:
        return None
    body = _LEAD_IN_RE.sub("", quote, count=1)
    if body != quote and len(body) >= MIN_QUOTE_CHARS and _quote_failure_reason(
        body, title, juan, sources, blockquote=True, full_juan_check=full_juan_check
    ) is None:
        return None
    return reason


def _downgrade_blockquotes(
    answer: str, sources: list[ChatSource], mutations: list[QuoteMutation],
    full_juan_check: FullJuanCheck | None = None,
) -> str:
    """Downgrade blockquote passages that aren't verbatim in the cited source: drop the
    ``>`` of their lines so they read as the model's own paragraph (citation kept).
    Appends a QuoteMutation per downgrade to ``mutations``.

    A verifying passage is left untouched. Idempotent: a downgraded passage no longer
    starts with ``>``, so a second pass doesn't see it."""
    unquote: set[int] = set()
    for bc in _iter_block_citations(answer):
        reason = _block_failure_reason(bc.quote, bc.title, bc.juan, sources, full_juan_check)
        if reason is None:
            continue
        similarity, bucket = _classify_failure(bc.quote, bc.title, bc.juan, sources)
        mutations.append(QuoteMutation(
            quote=bc.quote, title=bc.title, juan=bc.juan, reason=reason,
            similarity=similarity, bucket=bucket,
        ))
        unquote.update(range(bc.lines[0], bc.lines[1] + 1))
    if not unquote:
        return answer
    lines = answer.split("\n")
    # ``> ——【…】`` on its own line goes with the passage it cites.
    for i in sorted(unquote):
        if i + 1 < len(lines) and i + 1 not in unquote:
            nxt = _split_block_line(lines[i + 1])
            if nxt and _CITE_RE.search(nxt) and not _CITE_RE.sub("", nxt).strip("—-– 。"):
                unquote.add(i + 1)
    out: list[str] = []
    for i, ln in enumerate(lines):
        if i in unquote:
            # Blank line at each edge: Markdown would otherwise fold the paragraph
            # back into a neighbouring blockquote ("lazy continuation").
            if i - 1 not in unquote and out and out[-1].strip():
                out.append("")
            out.append(_split_block_line(ln) or "")
            if i + 1 not in unquote and i + 1 < len(lines) and lines[i + 1].strip():
                out.append("")
        else:
            out.append(ln)
    return "\n".join(out)


def log_quote_mutations(
    chat_message_id: int | None,
    mutations: list[QuoteMutation],
) -> None:
    """One log line per failed quote so a future ``grep
    quote_verifier`` over backend logs surfaces volume + shape before
    a database column is wired up."""
    for m in mutations:
        logger.warning(
            "quote_verifier %s msg_id=%s title=%r juan=%s "
            "quote_len=%d quote_head=%r",
            m.reason,
            chat_message_id,
            m.title,
            m.juan,
            len(m.quote),
            m.quote[:40],
        )
