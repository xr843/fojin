"""跟版脚本：换正文时，指着正文位置的数据要挪到同一段字上。"""

import random

import pytest
from scripts.upgrade_cbeta_release import (
    JuanChunks,
    OffsetMap,
    apparatus_row,
    bare,
    cut,
    locate_chunk,
    needs_rechunk,
    new_chunk_index,
    plan_work,
)

from app.core import xml_parser
from app.core.xml_parser import punctuation_type

OLD = "如是我聞一時佛在舍衛國\n祇樹給孤獨園與大比丘眾千二百五十人俱"
NEW = "如是我聞：「一時，佛在舍衛國\n祇樹給孤獨園，與大比丘眾千二百五十人俱。」"


def test_span_follows_the_same_characters():
    m = OffsetMap(OLD, NEW)
    s, e = OLD.index("佛在"), OLD.index("國") + 1
    ns, ne = m.span(s, e)
    assert m.same_text and NEW[ns:ne] == "佛在舍衛國"


def test_every_span_keeps_its_characters_whatever_the_punctuation():
    """随机加减标点与换行：任意一段挪过去，字必须完全一样。"""
    rng = random.Random(7)
    chars = [chr(0x4E00 + rng.randrange(300)) for _ in range(160)]  # 字种少，重复多

    def punctuate() -> str:
        return "".join(c + rng.choice(["", "", "", "，", "。", "」", "：「", "\n", "。」\n『"]) for c in chars)

    for _ in range(30):
        old, new = punctuate(), punctuate()
        m = OffsetMap(old, new)
        for _ in range(60):
            s, e = sorted(rng.sample(range(len(old) + 1), 2))
            ns, ne = m.span(s, e)
            assert bare(new[ns:ne]) == bare(old[s:e])


def test_span_that_began_or_ended_on_punctuation_keeps_it():
    old, new = "佛言。「善哉善哉。」阿難白佛", "佛言：「善哉！善哉！」阿難白佛"
    m = OffsetMap(old, new)
    s, e = old.index("「"), old.index("阿")
    ns, ne = m.span(s, e)
    assert new[ns:ne] == "「善哉！善哉！」"


def test_inserted_passage_is_taken_in_and_later_offsets_shift():
    old, new = "甲乙丙丁戊己庚辛", "甲乙丙丁，子丑寅卯。戊己庚辛"
    m = OffsetMap(old, new)
    assert not m.same_text and m.changed == 4
    assert new[slice(*m.span(4, 8))] == "戊己庚辛"
    assert new[slice(*m.span(2, 6))] == "丙丁，子丑寅卯。戊己"


def test_substitution_and_deletion():
    m = OffsetMap("處四不施罝綱者字", "處四不施罝網者字")
    assert m.new[slice(*m.span(4, 6))] == "罝網"
    m = OffsetMap("甲乙丙丁戊", "甲丁戊")
    assert m.new[slice(*m.span(1, 4))] == "丁"
    assert m.span(1, 3) == (1, 1)  # 整段被删：空段，不越界
    assert OffsetMap("甲乙丙", "甲").span(1, 3) == (1, 1)


def test_text_added_at_the_ends_goes_to_chunks_but_not_to_pointers():
    """卷首卷末新补的字：检索片段要收进来；对读、读诵时间点仍只指原来那几个字。"""
    old, new = "甲乙丙丁。", "卷第一\n甲乙丙丁。\n經卷第一終"
    m = OffsetMap(old, new)
    assert new[slice(*m.span(0, len(old)))] == "甲乙丙丁。"
    assert m.span(0, len(old), whole=True) == (0, len(new))
    assert new[slice(*m.span(2, 4))] == "丙丁"


def test_private_use_glyphs_count_as_characters():
    assert bare("\ue001，□甲─") == "\ue001甲"


def _flat(s):
    keep = [i for i, c in enumerate(s) if bare(c)]
    return "".join(s[i] for i in keep), keep


def test_locate_chunk_prefers_the_expected_position():
    unit = "爾時世尊而說偈言諸行無常是生滅法"
    old = unit + "中間" + unit
    assert locate_chunk(old, unit, 0, _flat(old)) == (0, 16)
    assert locate_chunk(old, unit, 18, _flat(old)) == (18, 34)


def test_locate_chunk_ignores_punctuation_then_gives_up():
    old = "爾時，世尊而說偈言：諸行無常，是生滅法"
    at = locate_chunk(old, "爾時世尊。而說偈言諸行無常", 0, _flat(old))
    assert at and old[slice(*at)] == "爾時，世尊而說偈言：諸行無常"
    assert locate_chunk(old, "完全不在這一卷裡的另一段文字", 0, _flat(old)) is None


def test_locate_chunk_tolerates_old_private_use_glyphs():
    """旧片段里的缺字是私用区编码，正文已换成通行字（生产上很常見）；但不同的段落不能硬配。"""
    old = "上堂舉野狐話曰不落不昧誣人之罪，卍不昧不落無繩自縛可憐柳絮隨春風自西自東，僧問如何是佛師曰麻三斤"
    chunk = "上堂。舉野狐話曰不落不昧誣人之罪\U000f141f不昧不落無繩自縛可憐柳絮隨春風自西自東"
    at = locate_chunk(old, chunk, 0, _flat(old))
    assert at and old[slice(*at)] == old[: old.index("，僧")]
    agama = "諸比丘聞佛所說歡喜奉行（三二五）如是我聞一時佛住舍衛國祇樹給孤獨園"
    at = locate_chunk(agama, agama.replace("（三二五）", "\n325（三二五）"), 0, _flat(agama))
    assert at and agama[slice(*at)] == agama
    other = "上堂舉野狐話曰不落不昧" + "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳" + "可憐柳絮隨春風自西自東"
    assert locate_chunk(old, other, 0, _flat(old)) is None


def test_locate_chunk_does_not_take_a_near_twin():
    """般若类经文：相邻几段只差一两个字，不能拿「不見色」去配「不見觸」。"""
    def para(x):
        return f"菩薩摩訶薩修行般若波羅蜜多時不見{x}若常若無常不見{x}若樂若苦不見{x}若我若無我不見{x}若淨若不淨"

    old = para("色") + para("受")
    assert locate_chunk(old, para("觸"), 0, _flat(old)) is None
    # 整段很长、只有几个字不同，也不能配（按相似度会放行）
    long = "".join(chr(0x5000 + i) for i in range(400))
    old = long + para("色")
    assert locate_chunk(old, long + para("觸"), 0, _flat(old)) is None


def test_plan_work():
    assert plan_work({1: OLD}, {1: OLD}).status == "same"
    p = plan_work({1: OLD, 2: OLD}, {1: OLD, 2: NEW})
    assert p.status == "changed" and list(p.maps) == [2]
    assert plan_work({1: OLD}, {}).status == "skip"
    assert plan_work({1: OLD, 2: OLD}, {1: OLD}).status == "skip"


def test_plan_work_skips_hand_repaired_juan():
    """資持記卷十一那样手工换过整段的卷：重导会冲掉，必须跳过。"""
    a = "".join(chr(0x4E00 + i % 3000) for i in range(3000))
    b = "".join(chr(0x6000 + i % 2000) for i in range(3000))
    p = plan_work({11: a}, {11: b})
    assert p.status == "skip" and "卷 11" in p.reason


@pytest.mark.parametrize(
    "label,code",
    [("新式標點", "new"), ("AI 標點", "ai"), ("原書標點", "original"), ("基本句讀", "basic"), ("別的寫法", None)],
)
def test_punctuation_type(tmp_path, label, code):
    f = tmp_path / "X01n0001.xml"
    f.write_text(
        f'<TEI><teiHeader><punctuation resp="x"><p>{label}</p></punctuation></teiHeader><text/></TEI>', encoding="utf-8"
    )
    assert punctuation_type([f]) == code


def test_punctuation_type_unknown_when_files_disagree(tmp_path):
    fs = []
    for i, label in enumerate(("新式標點", "原書標點")):
        f = tmp_path / f"{i}.xml"
        f.write_text(f"<TEI><teiHeader><punctuation><p>{label}</p></punctuation></teiHeader></TEI>", encoding="utf-8")
        fs.append(f)
    assert punctuation_type(fs) is None
    assert punctuation_type([]) is None


def test_plan_work_skips_when_missing_glyph_boxes_increase():
    """缺字表没加载到时，缺字会变成「□」——不能拿这样的正文覆盖库里的。"""
    p = plan_work({1: "甲乙丙\U00020000丁"}, {1: "甲乙丙□丁"})
    assert p.status == "skip" and "□" in p.reason
    assert plan_work({1: "甲□丙"}, {1: "甲□，丙"}).status == "changed"


def test_plan_work_short_juan_needs_a_human_look_and_can_be_allowed():
    a, b = "".join(chr(0x4E00 + i) for i in range(300)), "".join(chr(0x6000 + i) for i in range(300))
    assert plan_work({1: a}, {1: b}).status == "skip"
    assert plan_work({1: a}, {1: b}, allow=True).status == "changed"


def test_plan_work_allow_lets_new_juans_in_but_never_drops_one():
    """出三藏記集卷六以后整卷是序，以前没收进来：人看过之后放行，新卷照收。"""
    assert plan_work({1: OLD}, {1: OLD, 2: NEW}).status == "skip"
    p = plan_work({1: OLD}, {1: OLD, 2: NEW}, allow=True)
    assert p.status == "changed" and p.new_juans == [2] and not p.maps
    assert plan_work({1: OLD, 2: OLD}, {1: OLD}, allow=True).status == "skip"
    assert plan_work({1: "甲乙丙"}, {1: "甲□乙丙"}, allow=True).status == "changed"


def test_juan_that_grew_a_lot_is_rechunked():
    """只剩卷名的卷补回正文：唯一那个片段会被撑成整卷，要重切。"""
    title = "閑居編第二十九終"
    body = "".join(chr(0x4E00 + i % 3000) for i in range(3000))
    grown = OffsetMap(title, title + body)
    assert needs_rechunk(grown, JuanChunks({0: title}, [(1, title + body, True)], {0: (0, 3008)}))
    # 只改标点、或只补一两个字的，不重切
    small = OffsetMap(body, body + "補")
    assert not needs_rechunk(small, JuanChunks({0: body}, [(1, body + "補", True)], {0: (0, 3001)}))
    chunks = cut(title + body)
    assert max(map(len, chunks.values())) == 500 and "".join(chunks[i][:450] for i in chunks)[:3008] == title + body


def test_parallels_follow_their_sentence_to_the_new_chunk():
    body = "".join(chr(0x4E00 + i) for i in range(2000))
    chunks = cut(body)
    sentence = body[1400:1420]
    assert sentence in chunks[new_chunk_index(sentence, chunks, 0)]
    # 同一句出现两次：取离原位置近的
    twice = {0: "甲乙丙丁", 1: "戊己", 5: "甲乙丙丁"}
    assert new_chunk_index("甲乙，丙丁", twice, 5 * 450) == 5
    assert new_chunk_index("無此句", twice, 700) == 1


def test_gaiji_ready_is_false_when_nothing_loaded(monkeypatch):
    monkeypatch.setattr(xml_parser, "_GAIJI_LOADED", True)
    monkeypatch.setattr(xml_parser, "_GAIJI_MAP", {})
    assert xml_parser.gaiji_ready() is False
    monkeypatch.setattr(xml_parser, "_GAIJI_MAP", {"CB00001": "㸦"})
    assert xml_parser.gaiji_ready() is True


def test_apparatus_row_notices_a_moved_anchor():
    """同一条校勘从前一处「世尊」改锚到后一处：编号、原文、异文都没变，也要看得出不同。"""
    stored = {1: "世尊告諸比丘世尊默然"}
    e = {"juan_num": 1, "char_start": 0, "char_end": 2, "lemma": "世尊", "lemma_siglum": "【大】", "aligned": True,
         "readings": [{"reading": "佛", "witnesses": ["【宋】"], "resp": None, "is_omission": False}]}  # fmt: skip
    a = apparatus_row(e, stored)
    assert a != apparatus_row({**e, "char_start": 6, "char_end": 8}, stored)
    assert a[4] is True
    assert apparatus_row({**e, "char_start": 1, "char_end": 3}, stored)[4] is False
