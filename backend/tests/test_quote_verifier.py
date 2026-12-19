"""Tests for quote_verifier.

The verifier's job is to flag quoted passages whose **content** is
fabricated even when the surrounding ``【《X》第N卷】`` reference is
real. Tests therefore exercise both the happy path (quote really is in
chunk_text → no annotation) and the failure shapes the LLM is known to
produce (paraphrase, fabrication, wrong-juan citation).
"""

from app.schemas.chat import ChatSource, ParallelChunk
from app.services.quote_verifier import (
    QuoteMutation,
    _normalise,
    iter_quote_citations,
    juans_to_recheck,
    preceding_quote,
    verify_quoted_content,
)


def _src(text_id: int, title: str, juan: int, chunk_text: str) -> ChatSource:
    return ChatSource(
        text_id=text_id,
        juan_num=juan,
        chunk_index=0,
        chunk_text=chunk_text,
        score=0.9,
        title_zh=title,
        lang="lzh",
    )


# ──────────────────────────────────────────────────────────────────────
# Normaliser
# ──────────────────────────────────────────────────────────────────────


def test_normalise_strips_punct_and_whitespace():
    assert _normalise("色不异空，空不异色。") == "色不异空空不异色"


def test_normalise_handles_full_width_quotes_and_brackets():
    assert _normalise("「色不异空」") == "色不异空"
    assert _normalise("『色不异空』") == "色不异空"
    assert _normalise('"色不异空"') == "色不异空"


def test_normalise_nfkc_folds_full_to_half_width():
    """Half-width and full-width digits/letters in the LLM's output
    must compare equal to the canonical text after normalisation."""
    assert _normalise("般若123") == _normalise("般若１２３")


# ──────────────────────────────────────────────────────────────────────
# Verifier — happy paths
# ──────────────────────────────────────────────────────────────────────


def test_pass_through_when_no_citations():
    answer = "般若波罗蜜多。色即是空。"
    out, muts = verify_quoted_content(answer, [_src(1, "心經", 1, "色即是空，空即是色。")])
    assert out == answer
    assert muts == []


def test_quote_in_source_does_not_annotate():
    """A literal quote that appears as a substring of the cited
    chunk_text must pass without annotation. Otherwise we'd
    false-positive on every well-grounded answer."""
    chunk = "色不異空，空不異色，色即是空，空即是色，受想行識亦復如是。"
    src = _src(7, "心經", 1, chunk)
    answer = "经文说：「色不異空，空不異色，色即是空」【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_quote_with_extra_punctuation_in_llm_output_still_passes():
    """LLMs often copy a quote with stray full-width commas; the
    normaliser must absorb those without causing a false positive."""
    chunk = "色不異空空不異色色即是空空即是色"  # canonical without punct
    src = _src(7, "心經", 1, chunk)
    answer = '经云："色不異空，空不異色，色即是空。"【《心經》第1卷】'
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_quote_too_short_is_skipped():
    """Quotes below MIN_QUOTE_CHARS are paraphrase-noise prone; the
    verifier deliberately does not flag them."""
    src = _src(7, "心經", 1, "completely different content here")
    answer = "经云：「色即是空」【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


# ──────────────────────────────────────────────────────────────────────
# Verifier — failure paths
# ──────────────────────────────────────────────────────────────────────


def test_quote_not_in_source_is_downgraded_to_prose():
    """The flagship case: LLM cites a real source but the quote inside the 「…」
    was never in that chunk. The verifier now DOWNGRADES it — strips the quote
    marks so it reads as prose — while keeping the citation, and records the
    mutation. fojin never serves the false verbatim claim."""
    src = _src(7, "心經", 1, "实际原文：般若波罗蜜多，照见五蕴皆空。")
    answer = "经文明示：「众生皆有佛性，如来藏不空妙有」【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert "⚠️" not in out
    assert "「" not in out and "」" not in out          # marks stripped
    assert "众生皆有佛性，如来藏不空妙有" in out          # text kept as prose
    assert "【《心經》第1卷】" in out                     # citation preserved
    assert len(muts) == 1
    assert muts[0].reason == "quote_not_in_source"
    assert muts[0].title == "心經"
    assert muts[0].juan == 1


def test_no_matching_source_is_downgraded():
    """The quote is bound to a citation whose title isn't in sources at all.
    Still downgraded; the audit mutation keeps the 'wrong text' distinction."""
    src = _src(7, "心經", 1, "...")
    answer = "云：「众生皆有佛性，如来藏不空妙有」【《不存在经》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert "「" not in out                               # marks stripped
    assert "众生皆有佛性，如来藏不空妙有" in out
    assert len(muts) == 1
    assert muts[0].reason == "no_matching_source"


def test_juan_mismatch_falls_back_to_title_match():
    """Source has 心經 juan=1; LLM cites juan=2. If the quote is
    actually in the title's juan=1 chunk, the verifier accepts the
    title-only match — citation_guard handles fascicle correction
    separately, and double-flagging here would noise the user."""
    src = _src(7, "心經", 1, "色不異空空不異色色即是空。")
    answer = "经云：「色不異空空不異色色即是空」【《心經》第2卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_parallel_chunk_quotes_are_checkable():
    """A Pali parallel arrived via alignment_pairs; if the LLM cites
    the parallel's title and the quote is in the parallel's
    chunk_text, that should pass — parallel sources are legitimate
    targets for citation."""
    src = ChatSource(
        text_id=7, juan_num=1, chunk_index=0, chunk_text="...", score=0.9,
        title_zh="心經", lang="lzh",
        parallel_chunks=[
            ParallelChunk(
                text_id=99, juan_num=2, chunk_index=0,
                chunk_text="evaṃ me sutaṃ ekaṃ samayaṃ bhagavā",
                lang="pi", title="Mahāparinibbāna Sutta",
            )
        ],
    )
    answer = "云：「evaṃ me sutaṃ ekaṃ samayaṃ bhagavā」【《Mahāparinibbāna Sutta》第2卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_quote_in_non_first_retrieved_chunk_passes():
    """RAG returns several chunks per juan. A quote living in a later
    chunk must still verify — the verifier checks every candidate chunk,
    not just the first-iterated one. Before the multi-chunk fix this
    false-flagged a perfectly legitimate quote."""
    answer = "经中说「以五事交擾，渾濁真性，故名惡世」【《阿彌陀經疏鈔》第4卷】。"
    sources = [
        _src(12379, "阿彌陀經疏鈔", 4, "卷四前段……与引文无关的高分内容……"),
        _src(12379, "阿彌陀經疏鈔", 4, "……以五事交擾，渾濁真性，故名惡世……"),
    ]
    out, muts = verify_quoted_content(answer, sources)
    assert muts == []
    assert "⚠️" not in out


def test_simplified_answer_quote_verifies_against_traditional_source():
    """The user asks in 简体; the LLM answers and cites in 简体; CBETA stores
    繁体. A faithful simplified rendering of the traditional original must
    verify — script localisation is not a fidelity loss, and before the
    繁→简 fold every such quote drowned the answer in false ⚠️ notices."""
    answer = "经云「一切诸行皆是无常，是名第一」【《瑜伽师地论》第46卷】。"
    # CBETA-style source: traditional title AND traditional chunk text.
    src = _src(7, "瑜伽師地論", 46, "如彼頌言「一切諸行皆是無常，是名第一」唱拕南。")
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert "⚠️" not in out


def test_multiple_failing_quotes_are_all_downgraded():
    """Two fabricated quotes in one answer are both downgraded (marks stripped)
    and both logged."""
    src = _src(7, "心經", 1, "无关原文")
    answer = (
        "云：「假引文片段一假引文片段一假引文片段一」【《心經》第1卷】然后："
        "「假引文片段二假引文片段二假引文片段二」【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert "「" not in out and "」" not in out           # both downgraded
    assert "假引文片段一假引文片段一假引文片段一" in out
    assert "假引文片段二假引文片段二假引文片段二" in out
    assert len(muts) == 2


def test_downgrade_leaves_followup_block_intact():
    """Downgrading an inline fab must not disturb a trailing [追问] block."""
    src = _src(7, "心經", 1, "无关原文")
    answer = (
        "云：「假引文片段一假引文片段一假引文片段一」【《心經》第1卷】\n"
        "[追问] 问题一\n"
        "[追问] 问题二\n"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert len(muts) == 1
    assert "「" not in out                               # downgraded
    assert "[追问] 问题一" in out and "[追问] 问题二" in out


def test_distant_quote_and_citation_not_treated_as_pair():
    """If a quote is far from the trailing citation (commentary
    paragraph in between), they aren't bound — the verifier
    intentionally under-verifies to avoid over-flagging."""
    src = _src(7, "心經", 1, "无关原文")
    far = " " * 200  # > MAX_QUOTE_CITATION_GAP_CHARS
    answer = f"开始：「假引文一假引文二假引文三」{far}然后【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert "⚠️" not in out
    assert muts == []


def test_curly_double_quotes_match_quote_pattern():
    """Production sample 2026-05-07: DeepSeek emits typographic curly
    double quotes (U+201C / U+201D) for inline citations, never the
    ASCII " or 「」 forms. The regex must match them or the entire
    module is silent on real production output."""
    src = _src(7, "心經", 1, "无关原文，没有这段引文。")
    answer = "经云：“色不异空，空不异色，色即是空，色即是色”【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert "“" not in out and "”" not in out            # curly marks stripped
    assert "色不异空，空不异色" in out
    assert len(muts) == 1
    assert muts[0].reason == "quote_not_in_source"


def test_markdown_bold_inside_curly_quotes_strips_to_compare_content():
    """Common LLM output: “**色不異空**” — bold markers and
    curly quotes must both be normalised away so the substring check
    sees only the content, otherwise every formatted quote
    false-positives."""
    chunk = "色不異空空不異色色即是空空即是色"
    src = _src(7, "心經", 1, chunk)
    answer = "经云：“**色不異空，空不異色，色即是空，空即是色**”【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert "⚠️" not in out
    assert muts == []


def test_curly_single_quotes_also_supported():
    src = _src(7, "心經", 1, "实际原文：色即是空空即是色。")
    answer = "经云：‘伪造引文段落很长伪造引文段落很长’【《心經》第1卷】"
    _out, muts = verify_quoted_content(answer, [src])
    assert len(muts) == 1
    assert muts[0].reason == "quote_not_in_source"


def test_returns_dataclass_with_audit_fields():
    """Lock the audit shape so a future migration that persists these
    rows has a stable schema."""
    src = _src(7, "心經", 1, "")
    answer = "云：「假引文假引文假引文假引文」【《心經》第1卷】"
    _, muts = verify_quoted_content(answer, [src])
    assert isinstance(muts[0], QuoteMutation)
    assert muts[0].quote.startswith("假引文")
    assert muts[0].title == "心經"
    assert muts[0].juan == 1
    assert muts[0].reason == "quote_not_in_source"


# ──────────────────────────────────────────────────────────────────────
# Verifier — Markdown blockquote mode
# ──────────────────────────────────────────────────────────────────────
#
# LLMs frequently format long quotations as Markdown blockquotes:
#
#     > 色不異空，空不異色，
#     > 色即是空，空即是色。
#     >
#     > —— 【《心經》第1卷】
#
# The inline-quote scanner above cannot see these because the body is
# never wrapped in 「」/“”/'' and may span multiple lines. The block
# below exercises a dedicated multi-line scanner that pairs a contiguous
# `> …` block with a nearby `【《X》第N卷】` citation, with the same
# substring-test semantics as the inline path.


def test_blockquote_quote_in_source_does_not_annotate():
    """The happy path: a multi-line `> …` block whose stripped content
    appears verbatim in the cited chunk_text must not annotate."""
    chunk = "色不異空，空不異色，色即是空，空即是色，受想行識亦復如是。"
    src = _src(7, "心經", 1, chunk)
    answer = (
        "经云：\n\n"
        "> 色不異空，空不異色，\n"
        "> 色即是空，空即是色\n\n"
        "【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_blockquote_not_in_source_is_downgraded():
    """LLM fabricates a blockquote passage and pairs it with a real title.
    The `> ` markers are stripped so it becomes prose; the citation stays."""
    src = _src(7, "心經", 1, "实际原文：般若波罗蜜多，照见五蕴皆空。")
    answer = (
        "经文明示：\n\n"
        "> 众生皆有佛性，如来藏不空妙有，\n"
        "> 此乃如来真实义\n\n"
        "【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert "⚠️" not in out
    assert "> 众生皆有佛性" not in out                   # blockquote markers stripped
    assert "众生皆有佛性，如来藏不空妙有" in out          # text kept as prose
    assert "【《心經》第1卷】" in out
    assert len(muts) == 1
    assert muts[0].reason == "blockquote_not_in_source"
    assert muts[0].title == "心經"
    assert muts[0].juan == 1


def test_blockquote_simplified_quote_verifies_against_traditional_source():
    """Same 繁→简 fold semantics as the inline path — a simplified
    blockquote rendering of a traditional CBETA source must pass."""
    src = _src(7, "瑜伽師地論", 46, "如彼頌言「一切諸行皆是無常，是名第一」唱拕南。")
    answer = (
        "经云：\n\n"
        "> 一切诸行皆是无常，是名第一\n\n"
        "【《瑜伽师地论》第46卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_blockquote_with_citation_on_trailing_blockquote_line():
    """Common LLM style: citation lives on a final `> ——【《X》第N卷】`
    line inside the same blockquote block. Must still pair."""
    src = _src(7, "心經", 1, "色不異空空不異色色即是空空即是色。")
    answer = (
        "> 色不異空，空不異色，色即是空，空即是色\n"
        "> ——【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_blockquote_too_short_is_skipped():
    """Blockquote whose stripped content is < MIN_QUOTE_CHARS gets the
    same paraphrase-noise treatment as inline short quotes — skipped."""
    src = _src(7, "心經", 1, "completely different content here")
    answer = "经云：\n\n> 色即是空\n\n【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert out == answer
    assert muts == []


def test_blockquote_far_from_citation_not_treated_as_pair():
    """Same gap-window discipline as the inline path: a blockquote
    separated from the citation by several paragraphs of commentary is
    not bound to it and the verifier under-verifies rather than
    misattributes."""
    src = _src(7, "心經", 1, "无关原文")
    answer = (
        "> 假引文一假引文二假引文三假引文四\n\n"
        "中间穿插一段无关紧要的注释解说文字。" * 8
        + "\n\n【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert "⚠️" not in out
    assert muts == []


def test_downgrade_is_idempotent():
    """A downgraded passage carries no quote marks, so a second pass over the
    corrected answer is a no-op and reports no further mutations — the served
    answer is already clean."""
    src = _src(7, "心經", 1, "实际原文：般若波罗蜜多。")
    answer = (
        "经云：\n\n"
        "> 众生皆有佛性，如来藏不空妙有，此真实义\n\n"
        "【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert len(muts) == 1
    out2, muts2 = verify_quoted_content(out, [src])
    assert out2 == out       # no further change
    assert muts2 == []       # nothing left to downgrade


def test_blockquote_and_inline_failures_both_downgraded():
    """Mixed failure modes (one inline 「…」 fab + one `> …` fab) are both
    downgraded, both recorded in the audit list."""
    src = _src(7, "心經", 1, "无关原文")
    answer = (
        "云：「假引文片段一假引文片段一假引文片段一」【《心經》第1卷】\n\n"
        "又云：\n\n"
        "> 假引文片段二假引文片段二假引文片段二\n\n"
        "【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert "「" not in out and "> 假引文片段二" not in out   # both downgraded
    assert "假引文片段一假引文片段一假引文片段一" in out
    assert "假引文片段二假引文片段二假引文片段二" in out
    assert len(muts) == 2
    reasons = {m.reason for m in muts}
    assert reasons == {"quote_not_in_source", "blockquote_not_in_source"}


# ──────────────────────────────────────────────────────────────────────
# Over-capture: 「」 as CJK emphasis, not quotation
#
# Prod evidence (chat_answer_diagnostics, 2026-07-09): of 75 quotes the
# verifier bucketed ``absent``, 69% contained a newline, 45% contained
# markdown bold, mean length 145 chars — while the 3 ``near_miss`` (real)
# quotes averaged 36 chars with no newlines. The inline regex was walking
# past nested marks and across paragraphs to reach any citation within the
# gap window, so ordinary emphasis got downgraded as a fabricated quote.
# ──────────────────────────────────────────────────────────────────────


def test_emphasis_marks_are_not_extracted_as_a_quote():
    """CJK 「」 used for emphasis must not be captured as a quotation.

    The passage below quotes nothing verbatim; every 「…」 is emphasis and
    each is shorter than MIN_QUOTE_CHARS. Nothing should be downgraded, and
    the served answer must keep its emphasis marks intact."""
    src = _src(3, "瑜伽師地論", 3, "必与舍受相应，能持寻伺。")
    answer = (
        "「念」的功能正是维持、把持这种「寻」，如果伴随苦乐，寻就会波动。\n\n"
        "逐句消文：\n"
        "- **「第二依地门」**：这是论中分析此种心所的第二门。\n"
        "- 论中说必与舍受相应【《瑜伽師地論》第3卷】。\n"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert out == answer
    assert "「念」" in out and "「寻」" in out


def test_quote_capture_stops_at_the_first_closing_mark():
    """A quote must not swallow a later 「…」 pair to reach a citation."""
    src = _src(3, "瑜伽師地論", 3, "无关原文")
    answer = "「甲」中间夹了很多很多很多的散文字句「乙」【《瑜伽師地論》第3卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert out == answer


def test_quote_does_not_span_a_newline():
    """An inline quote is a single-line construct; blockquotes have their own
    scanner. A 「 that never closes on its line must not capture across lines."""
    src = _src(7, "心經", 1, "无关原文")
    answer = "开头出现一个孤立的「引号但这一行没有闭合\n下一行才闭合了引号」【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert out == answer


def test_mismatched_open_and_close_marks_do_not_pair():
    """「 must be closed by 」 — not by ” or a straight quote."""
    src = _src(7, "心經", 1, "无关原文")
    answer = '云：「这是一段足够长的假引文内容啊”【《心經》第1卷】'
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert out == answer


def test_real_paraphrase_as_quote_is_still_downgraded():
    """Regression guard: the actual feature must survive the precision fix."""
    src = _src(7, "心經", 1, "五陰覆蓋，使昏迷故。")
    answer = "论云：「五阴覆盖般若灵明，使众生心识昏蒙」【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert len(muts) == 1
    assert "「" not in out
    assert "五阴覆盖般若灵明，使众生心识昏蒙" in out


def test_real_verbatim_quote_still_verifies():
    """Regression guard: a genuine verbatim quote is left alone."""
    src = _src(7, "心經", 1, "舍利子，色不异空，空不异色，色即是空。")
    answer = "经云：「色不异空，空不异色，色即是空」【《心經》第1卷】"
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert out == answer


def test_quote_does_not_bind_to_a_citation_across_paragraphs():
    """The gap window is 80 chars of *the same line*, per the module docstring:
    a quote separated from the citation by commentary isn't attributable to it."""
    src = _src(7, "心經", 1, "无关原文")
    answer = (
        "论中说：「一段足够长的十二字以上引文」，此处先不展开。\n\n"
        "下面这段解说与上文无关【《心經》第1卷】"
    )
    out, muts = verify_quoted_content(answer, [src])
    assert muts == []
    assert out == answer


def test_english_quote_with_typographic_apostrophe_is_still_checked():
    """U+2019 doubles as a closing single quote *and* an English apostrophe.
    Excluding it from every quote body would silently stop verifying English
    quotes (84000 / SuttaCentral translations), trading over-capture for
    under-verification. Only the mark that *pairs* with the opener may end it."""
    src = _src(9, "Dhammapada", 1, "Unrelated canonical text.")
    answer = '“the Buddha’s own words, plainly stated”【《Dhammapada》第1卷】'
    _, muts = verify_quoted_content(answer, [src])
    assert len(muts) == 1
    assert muts[0].quote == "the Buddha’s own words, plainly stated"


def test_count_checked_quotes_matches_the_verifier():
    """The counter and the verifier must agree on what counts as a quote:
    when every quote fails, one mutation is recorded per checked quote."""
    from app.services.quote_verifier import count_checked_quotes

    src = _src(7, "心經", 1, "无关原文")
    answer = (
        "云：「假引文片段一假引文片段一」【《心經》第1卷】\n"
        "又：「假引文片段二假引文片段二」【《心經》第1卷】"
    )
    _, muts = verify_quoted_content(answer, [src])
    assert count_checked_quotes(answer, [src]) == len(muts) == 2


def test_count_checked_quotes_ignores_emphasis_and_short_fragments():
    from app.services.quote_verifier import count_checked_quotes

    src = _src(3, "瑜伽師地論", 3, "必与舍受相应。")
    answer = "「念」维持「寻」，论中说必与舍受相应【《瑜伽師地論》第3卷】。"
    assert count_checked_quotes(answer, [src]) == 0


# ──────────────────────────────────────────────────────────────────────
# 节引（「A……B」）——生产里 41% 的降级带省略号，其中 71% 是被误降的真节引
# ──────────────────────────────────────────────────────────────────────

_JINGANG = (
    "佛告須菩提：諸菩薩摩訶薩應如是降伏其心：所有一切眾生之類，若卵生、若胎生、"
    "若濕生、若化生，我皆令入無餘涅槃而滅度之。如是滅度無量無數無邊眾生，"
    "實無眾生得滅度者。何以故？須菩提！若菩薩有我相、人相、眾生相、壽者相，即非菩薩。"
)


def _chunk(idx: int, text: str, *, text_id: int = 7, juan: int = 1) -> ChatSource:
    return ChatSource(
        text_id=text_id, juan_num=juan, chunk_index=idx, chunk_text=text,
        score=0.9, title_zh="金剛般若波羅蜜經", lang="lzh",
    )


def _verify(quote: str, chunks: list[ChatSource]):
    answer = f"经中说：「{quote}」【《金剛般若波羅蜜經》第1卷】"
    return verify_quoted_content(answer, chunks)


def test_elided_quote_in_order_is_verified_not_downgraded():
    quote = "所有一切眾生之類……我皆令入無餘涅槃而滅度之"
    out, muts = _verify(quote, [_chunk(0, _JINGANG)])
    assert muts == []
    assert f"「{quote}」" in out  # 引号保留，仍是逐字引文


def test_elided_quote_accepts_ascii_and_midline_ellipsis_forms():
    for mark in ("...", "⋯⋯", "…"):
        quote = f"所有一切眾生之類{mark}我皆令入無餘涅槃而滅度之"
        _, muts = _verify(quote, [_chunk(0, _JINGANG)])
        assert muts == [], mark


def test_elided_quote_with_a_fabricated_segment_is_still_downgraded():
    quote = "所有一切眾生之類……皆當成就無上菩提之果"  # 第二段原文没有
    out, muts = _verify(quote, [_chunk(0, _JINGANG)])
    assert len(muts) == 1 and muts[0].reason == "quote_not_in_source"
    assert "「" not in out.split("经中说：")[1].split("【")[0]


def test_elided_quote_in_reversed_order_is_still_downgraded():
    quote = "我皆令入無餘涅槃而滅度之……所有一切眾生之類"
    _, muts = _verify(quote, [_chunk(0, _JINGANG)])
    assert len(muts) == 1


def test_elided_quote_with_a_too_short_segment_is_not_rescued():
    # 第二段「須菩」只有 2 字、确实按序出现在片段里——短段随处可见，不算证据
    quote = "所有一切眾生之類……須菩"
    assert _JINGANG.index("須菩", _JINGANG.index("所有一切眾生之類")) > 0
    _, muts = _verify(quote, [_chunk(0, _JINGANG)])
    assert len(muts) == 1


def test_elided_quote_straddling_two_chunks_of_the_cited_fascicle():
    a, b = _JINGANG[:60], _JINGANG[60:]
    quote = "所有一切眾生之類……實無眾生得滅度者"
    assert "所有一切眾生之類" in a and "實無眾生得滅度者" in b
    _, muts = _verify(quote, [_chunk(1, b), _chunk(0, a)])  # 检索返回顺序与阅读顺序相反
    assert muts == []


def test_elided_segments_from_two_different_texts_are_not_joined():
    a, b = _JINGANG[:60], _JINGANG[60:]
    quote = "所有一切眾生之類……實無眾生得滅度者"
    _, muts = _verify(quote, [_chunk(0, a, text_id=7), _chunk(1, b, text_id=8)])
    assert len(muts) == 1


def test_elided_blockquote_is_verified_too():
    answer = "> 所有一切眾生之類……\n> 我皆令入無餘涅槃而滅度之\n\n【《金剛般若波羅蜜經》第1卷】"
    out, muts = verify_quoted_content(answer, [_chunk(0, _JINGANG)])
    assert muts == []
    assert out == answer


def test_quote_in_split_work_finds_its_suffixed_source():
    # 引文挂在《成唯識論證義》下，库里书名是「成唯識論證義(第1卷-第3卷)」——必须能找到这条来源去核对
    from app.services.quote_verifier import _find_sources

    src = _src(822, "成唯識論證義(第1卷-第3卷)", 2, "異因居過去，熟果即現在，故名異熟。")
    found = _find_sources([src], "成唯識論證義", 2)
    assert [s.text_id for s in found] == [822]


# ── 出处写在引用块里面的引文（2026-12-19：30 天 412 处从没被核验过）──────────────

_TAN = "善知識！我此法門，以定慧為本。大眾！勿迷，言定慧別。"
_SINKYO = "色不異空，空不異色，色即是空，空即是色。"


def _two_sources():
    return [
        ChatSource(text_id=1, juan_num=1, chunk_index=0, chunk_text=_TAN, score=0.9, title_zh="六祖大師法寶壇經"),
        ChatSource(text_id=2, juan_num=1, chunk_index=0, chunk_text=_SINKYO, score=0.8, title_zh="心經"),
    ]


def test_block_with_marker_on_its_own_text_line_is_checked():
    ok = f"六祖说：\n\n> {_TAN}【《六祖大師法寶壇經》第1卷】\n\n完"
    assert [c.quote for c in iter_quote_citations(ok)] == [_TAN]
    assert verify_quoted_content(ok, _two_sources()) == (ok, [])


def test_forged_block_with_inline_marker_is_downgraded_once():
    bad = "六祖说：\n\n> 定就是慧的身体，慧就是定的作用啊。【《六祖大師法寶壇經》第1卷】\n\n完"
    out, muts = verify_quoted_content(bad, _two_sources())
    assert out == "六祖说：\n\n定就是慧的身体，慧就是定的作用啊。【《六祖大師法寶壇經》第1卷】\n\n完"
    assert [m.reason for m in muts] == ["blockquote_not_in_source"]
    assert verify_quoted_content(out, _two_sources()) == (out, [])


def test_several_passages_in_one_block_are_judged_separately():
    ans = f"> {_TAN}【《六祖大師法寶壇經》第1卷】\n> 空就是色色就是空没有差别。【《心經》第1卷】\n> {_SINKYO}【《心經》第1卷】"
    out, muts = verify_quoted_content(ans, _two_sources())
    assert [m.title for m in muts] == ["心經"]
    assert out.split("\n") == [
        f"> {_TAN}【《六祖大師法寶壇經》第1卷】", "", "空就是色色就是空没有差别。【《心經》第1卷】", "",
        f"> {_SINKYO}【《心經》第1卷】",
    ]


def test_block_already_cited_is_not_paired_with_a_later_citation():
    """旧正则会把第一段经文配给下一段正文里的出处，误判成假引文。"""
    ans = f"> {_TAN}【《六祖大師法寶壇經》第1卷】\n\n《心经》也讲空【《心經》第1卷】。"
    assert [(c.quote, c.title) for c in iter_quote_citations(ans)] == [(_TAN, "六祖大師法寶壇經")]
    assert verify_quoted_content(ans, _two_sources()) == (ans, [])


def test_block_may_open_with_the_models_own_lead_in():
    ans = f"> 六祖云：{_TAN}【《六祖大師法寶壇經》第1卷】"
    assert verify_quoted_content(ans, _two_sources()) == (ans, [])


def test_quoted_passage_inside_a_block_is_left_to_the_inline_scanner():
    ans = f"> 「{_TAN}」【《六祖大師法寶壇經》第1卷】"
    assert len(iter_quote_citations(ans)) == 1
    assert verify_quoted_content(ans, _two_sources()) == (ans, [])


def test_block_failure_gets_the_full_fascicle_recheck():
    """检索片段里没有、但所引那一卷全文里有：引用块与行内引文同样不该误降。"""
    ans = "> 何期自性本自清淨何期自性本不生滅。【《六祖大師法寶壇經》第1卷】"
    assert juans_to_recheck(ans, _two_sources()) == [(1, 1)]
    assert verify_quoted_content(ans, _two_sources(), full_juan_check=lambda *_: True) == (ans, [])


def test_preceding_quote_takes_the_nearest_block():
    before = f"> {_TAN}【《六祖大師法寶壇經》第1卷】\n\n又：\n\n> {_SINKYO}"
    assert preceding_quote(before) == _SINKYO
    assert preceding_quote(f"> {_TAN}\n\n一\n\n二\n\n三\n\n四") is None
