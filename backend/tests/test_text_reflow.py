"""Reflow tests — port of the frontend reflowText heuristic.

These pin the segment classification (prose merge, verse, structural lines)
so the exported HTML/EPUB/DOCX matches the web reader's layout.
"""

from app.services.text_reflow import Segment, reflow


def _types(segs: list[Segment]) -> list[str]:
    return [s.type for s in segs]


def test_prose_lines_merge_into_one_paragraph():
    # CBETA hard-wraps prose every ~18 chars; reflow rejoins into flowing paras.
    raw = "聖眾，故先讚德方申敬禮。諸言所表謂佛\n世尊具眾德故，故先讚歎然後歸禮。"
    segs = reflow(raw)
    prose = [s for s in segs if s.type == "prose"]
    assert len(prose) == 1
    assert prose[0].text == "聖眾，故先讚德方申敬禮。諸言所表謂佛世尊具眾德故，故先讚歎然後歸禮。"


def test_blank_line_breaks_paragraph_only_after_sentence_end():
    # Break only when the previous line ends with sentence-final punctuation.
    # Use multi-clause prose lines (3+ puncts) so they aren't caught as verse.
    raw = "聖眾，故先讚德方申敬禮，具眾德故。\n\n諸言所表，謂佛世尊，具眾德故。"
    segs = reflow(raw)
    assert _types(segs) == ["prose", "break", "prose"]

    # Mid-word blank (no sentence-final punct) must NOT break.
    raw2 = "淨\n\n色相海。"
    segs2 = reflow(raw2)
    assert [s.type for s in segs2] == ["prose"]
    assert segs2[0].text == "淨色相海。"


def test_juan_byline_section_head_are_structural():
    raw = (
        "大方廣佛華嚴經\n"
        "大方廣佛華嚴經卷第一\n"
        "于闐國三藏實叉難陀奉　制譯\n"
        "世主妙嚴品第一之一\n"
        "爾時世尊，處於此座，於一切法成最正覺。"
    )
    segs = reflow(raw)
    by_type = {s.type: s.text for s in segs}
    assert by_type["head"] == "大方廣佛華嚴經"
    assert by_type["juan"] == "大方廣佛華嚴經卷第一"
    assert by_type["byline"] == "于闐國三藏實叉難陀奉　制譯"
    assert by_type["section"] == "世主妙嚴品第一之一"
    assert by_type["prose"] == "爾時世尊，處於此座，於一切法成最正覺。"


def test_opening_verse_detected_before_first_prose():
    # Equal-length clause lines before any 論曰 are opening verses.
    raw = "諸一切種諸冥滅，\n拔眾生出生死泥，"
    segs = reflow(raw)
    assert _types(segs) == ["verse", "verse"]


def test_verse_block_after_marker_then_prose_exits():
    raw = "頌曰：\n身從無相中受生，\n猶如幻出諸形相。\n論曰：如是等義。"
    segs = reflow(raw)
    types = _types(segs)
    assert "verse" in types
    # the 論曰 line is prose, not verse
    assert segs[-1].type == "prose"
    assert segs[-1].text.startswith("論曰")


def test_empty_input_yields_no_segments():
    assert reflow("") == []
    assert reflow("\n\n") == []


def test_juan_digit_class_is_ascii_only_like_js():
    # JS RegExp \d matches ASCII digits only; Python's Unicode \d also matches
    # fullwidth digits. We pin ASCII-only so the export mirrors the web reader.
    # ASCII digit juan → recognised
    assert reflow("大方廣佛華嚴經卷第1")[0].type == "juan"
    # Fullwidth-digit juan → NOT a juan (matches JS), falls through to prose
    assert reflow("大方廣佛華嚴經卷第１")[0].type != "juan"


def test_prose_line_ending_in_byline_word_stays_prose():
    # 增壹阿含經卷二十九（2026-12-24 读者反馈）：硬折行断在「前記」，曾被当成署名靠右显示
    raw = "世尊告曰：「舍利弗比丘神力最大。」\n\n龍王白佛言：「世尊前記\n言：『目連比丘神足第一，無過是者。』」\n\n世尊告曰："
    segs = reflow(raw)
    assert "byline" not in _types(segs)
    assert any(s.text == "龍王白佛言：「世尊前記言：『目連比丘神足第一，無過是者。』」" for s in segs)


def test_unfinished_line_mid_paragraph_stays_prose():
    # 增壹阿含經卷二十六：「以造 / 鐵厨」
    raw = "爾時。\n\n是時，釋\n提桓因告自在天子曰：「毘沙門今日以造\n鐵厨，與佛、比丘僧作飯食。」"
    assert "byline" not in _types(reflow(raw))


def test_section_title_after_unpunctuated_uddana_kept():
    # 攝頌末尾没有句号，其下的品题不能并进正文
    raw = "增壹阿含經卷第十九\n\n阿夷、法本末舍利、婆迦梨\n增壹阿含經等趣四諦品第二十七\n（一）\n\n聞如是："
    sections = [s.text for s in reflow(raw) if s.type == "section"]
    assert sections == ["增壹阿含經等趣四諦品第二十七", "（一）"]


def test_title_after_unfinished_line_kept_and_numbered_items_one_per_line():
    raw = "爾時。\n\n諸行無常、\n（一）緣起\n\n七滅諍法。\n（1）現前毘尼。\n（2）憶念毘尼。"
    segs = reflow(raw)
    assert [s.text for s in segs if s.type == "section"] == ["（一）緣起"]
    assert [s.text for s in segs if s.type == "prose"][-2:] == ["（1）現前毘尼。", "（2）憶念毘尼。"]


def test_imperial_byline_not_merged_into_scripture():
    raw = "經卷第三\n\n明教大師臣天息災奉　詔譯\n如是我聞：一時，佛在舍衛國。"
    assert [s.text for s in reflow(raw) if s.type == "byline"] == ["明教大師臣天息災奉　詔譯"]


def test_numbered_items_closed_by_semicolon_stay_on_own_lines():
    segs = reflow("爾時。\n\n略有四種。\n（一）有善；\n（二）有車；\n（三）有螺；")
    assert [s.text for s in segs if s.type == "prose"][-3:] == ["（一）有善；", "（二）有車；", "（三）有螺；"]
