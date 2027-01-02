"""<cb:tt>（悉曇字與漢字對照）里的汉字要进正文：咒语的漢字音譯、梵漢辞书的字义。梵字本身不收。"""

from app.core.xml_parser import parse_tei_xml

NS = 'xmlns="http://www.tei-c.org/ns/1.0" xmlns:cb="http://www.cbeta.org/ns/1.0"'
SA = '<cb:t xml:lang="sa-Sidd"><g ref="#SD-A5A9">\U00104169</g></cb:t>'


def _tt(zh: str, sa: str = SA, lang: str = "zh-Hant") -> str:
    return f'<cb:tt place="inline">{sa}<cb:t xml:lang="{lang}">{zh}</cb:t></cb:tt>'


def _juan(tmp_path, inner: str) -> dict:
    p = tmp_path / "T18n0001.xml"
    p.write_text(f"<TEI {NS}><text><body>{inner}</body></text></TEI>", encoding="utf-8")
    (juan,) = parse_tei_xml(p)
    return juan


def test_chinese_side_stays_in_the_sentence(tmp_path):
    juan = _juan(tmp_path, f"<p>想{_tt('吽')}字為大智</p>")
    assert juan["content"] == "想吽字為大智"


def test_small_gloss_becomes_an_inline_note(tmp_path):
    yin = "<cb:yin><cb:zi>囉怛曩</cb:zi><cb:sg>二合</cb:sg></cb:yin>"
    juan = _juan(tmp_path, f"<p>{_tt('曩謨')}{_tt(yin)}{_tt('怛囉<note place=\"inline\">引</note>')}</p>")
    assert juan["content"] == "曩謨囉怛曩怛囉"
    assert juan["inline_notes"] == [{"offset": 5, "text": "二合"}, {"offset": 7, "text": "引"}]


def test_opening_quote_written_on_the_siddham_cell_is_kept(tmp_path):
    opening = '<cb:t xml:lang="sa-Sidd">「<g ref="#SD-A5A9">\U00104169</g></cb:t>'
    assert _juan(tmp_path, f"<p>{_tt('唵', opening)}{_tt('吽」')}</p>")["content"] == "「唵吽」"
    # 汉字那格自己也写了开引号：不重复
    assert _juan(tmp_path, f"<p>{_tt('「唵', opening)}{_tt('吽」')}</p>")["content"] == "「唵吽」"


def test_sound_and_meaning_columns_are_separated(tmp_path):
    entry = f'<cb:tt>{SA}<cb:t xml:lang="zh-x-yy">素哩也</cb:t><cb:t xml:lang="zh-Hant">日</cb:t></cb:tt>'
    assert _juan(tmp_path, f"<p>{entry}</p>")["content"] == "素哩也\u3000日"


def test_pair_without_a_paragraph_around_it(tmp_path):
    juan = _juan(tmp_path, f'<cb:div type="other"><lb n="0001a01" ed="T"/>{_tt("阿")}<lb n="0001a02" ed="T"/><p>正文。</p></cb:div>')
    assert juan["content"] == "阿\n\n正文。"
    assert juan["line_anchors"] == [{"offset": 0, "line": "0001a01"}, {"offset": 3, "line": "0001a02"}]


def test_line_marker_inside_a_pair_is_kept(tmp_path):
    pair = f'<cb:tt>{SA}\n<lb n="0058a09" ed="T"/><cb:t xml:lang="zh-Hant">阿</cb:t></cb:tt>'
    juan = _juan(tmp_path, f"<p>觀{pair}字</p>")
    assert juan["content"] == "觀阿字"
    assert juan["line_anchors"] == [{"offset": 1, "line": "0058a09"}]


def test_rows_of_siddham_and_chinese(tmp_path):
    """2026 年起的新写法：一行梵字、一行漢字。丢掉的梵字行不留空行，行里格子外的话也要收。"""
    sa = '<cb:t xml:lang="sa-Sidd"><g ref="#SD-A5A9">\U00104169</g></cb:t>'

    def row(*zh, after=""):
        return "".join(f'<cb:t xml:lang="zh-Hant">{z}</cb:t>' for z in zh) + after

    def tt(a, b, chinese, opening=""):
        return (
            f'<lb n="{a}" ed="T"/><cb:tt><cb:ttr>{opening}{sa}{sa}</cb:ttr>\n<lb n="{b}" ed="T"/>'
            f"<cb:ttr>{chinese}</cb:ttr></cb:tt>"
        )

    first = tt("0699b02", "0699b03", row("唵", "吒", after="\u3000在菩薩頂。"), opening="「")
    second = tt("0699b04", "0699b05", row("娑嚩<note place=\"inline\">二合</note>", "賀」"))
    juan = _juan(tmp_path, f"<p>{first}\n{second}</p>")
    assert juan["content"] == "「唵吒\u3000在菩薩頂。\n娑嚩賀」"
    assert juan["inline_notes"] == [{"offset": 12, "text": "二合"}]
    assert juan["line_anchors"] == [{"offset": 0, "line": "0699b03"}, {"offset": 10, "line": "0699b05"}]


def test_siddham_only_adds_nothing(tmp_path):
    only = f'<cb:tt>{SA}\n<lb n="0058a09" ed="T"/><cb:t/></cb:tt>'
    assert _juan(tmp_path, f"<p>{only}</p><p>正文。</p>{only}<p>又。</p>")["content"] == "正文。\n\n又。"


def test_pair_inside_an_inline_note(tmp_path):
    juan = _juan(tmp_path, f"<p>真言<note place=\"inline\">謂{_tt('唵')}字</note>竟</p>")
    assert (juan["content"], juan["inline_notes"]) == ("真言竟", [{"offset": 2, "text": "謂唵字"}])
