"""序 / 敘：不进经文正文，但要单独留下来（parse_prefaces → text_prefaces → 阅读页 / 分卷页）。"""

from types import SimpleNamespace

from scripts.import_prefaces import choose

import app.api.seo as seo
from app.core.xml_parser import parse_prefaces, parse_tei_xml

NS = 'xmlns="http://www.tei-c.org/ns/1.0" xmlns:cb="http://www.cbeta.org/ns/1.0"'
XU = """<cb:div type="xu"><cb:mulu level="1" type="序">No. 614-A 法華大窾自敘</cb:mulu><head>No. 614-A
<lb n="0674a03" ed="X"/> 法華大窾自敘</head>
<lb n="0674a04" ed="X"/><p>涵泳日久，而後灼見二經一
<lb n="0674a05" ed="X"/>貫之旨<note place="inline">謂佛華法華</note>。故以二經大義合解，命名大窾。</p></cb:div>"""
BODY = '<lb n="0678a05" ed="X"/><cb:div type="other"><p>此經是如來原始要終、最尊最勝之極談也。</p></cb:div>'


def _xml(tmp_path, inner: str):
    p = tmp_path / "X31n0614.xml"
    p.write_text(f"<TEI {NS}><text><body>{inner}</body></text></TEI>", encoding="utf-8")
    return p


def test_prefaces_are_kept_apart_from_the_body(tmp_path):
    path = _xml(tmp_path, f'<milestone n="1" unit="juan"/>{XU}{BODY}<milestone n="2" unit="juan"/><cb:div type="xu"><p>卷二前的短序。</p></cb:div><p>卷二正文。</p>')
    first, second = parse_prefaces(path)
    assert (first["juan_num"], first["title"], first["line_ref"]) == (1, "法華大窾自敘", "0674a03")
    # CBETA 自己加的「No. 614-A」不是书里的字；夹注写进正文括号里；序题不重复
    assert first["content"].replace("\n", "") == "涵泳日久，而後灼見二經一貫之旨（謂佛華法華）。故以二經大義合解，命名大窾。"
    assert (second["juan_num"], second["title"], second["content"]) == (2, "", "卷二前的短序。") or second["title"] == "序"
    # 正文一个字都没变：里面仍然没有序
    juans = parse_tei_xml(path)
    assert [j["content"] for j in juans] == ["此經是如來原始要終、最尊最勝之極談也。", "卷二正文。"]


def test_a_work_that_is_only_a_preface_is_not_listed_twice(tmp_path):
    path = _xml(tmp_path, XU)
    assert "命名大窾" in parse_tei_xml(path)[0]["content"]
    assert parse_prefaces(path) == []


def test_nested_prefaces_are_one_entry(tmp_path):
    inner = '<cb:div type="xu"><head>總序</head><p>前半。</p><cb:div type="xu"><p>後半。</p></cb:div></cb:div>'
    got = parse_prefaces(_xml(tmp_path, f"{inner}{BODY}"))
    assert len(got) == 1 and "前半" in got[0]["content"] and "後半" in got[0]["content"]


def test_unreadable_files_have_no_prefaces(tmp_path):
    bad = tmp_path / "bad.xml"
    bad.write_text("<TEI><body>", encoding="utf-8")
    assert parse_prefaces(bad) == [] and parse_prefaces(tmp_path / "missing.xml") == []


def test_import_skips_what_the_stored_body_already_has():
    ps = [
        {"juan_num": 11, "content": "出家之士，稟戒為體，聚法居身；行必據宗，言必有本，凡厥施為。"},
        {"juan_num": 1, "content": "另一篇序，庫裡沒有。"},
        {"juan_num": 9, "content": "這一卷庫裡沒有。"},
    ]
    keep, skipped = choose(ps, {1: "正文", 11: "出家之士稟戒為體\n聚法居身行必據宗言必有本凡厥施為云云"})
    assert [p["juan_num"] for p in keep] == [1] and skipped == 2


def test_fascicle_page_shows_the_preface_first_and_labels_it():
    text = SimpleNamespace(id=12547, title_zh="法華經大窾", translator="通潤箋", dynasty="明", cbeta_id="X0614")
    html = seo._render_juan_body(
        text, 1, "此經是如來原始要終。", [1, 2], base_url="https://fojin.app",
        prefaces=[{"title": "法華大窾自敘", "content": "沉思，胸中著一疑團也。涵泳日久，而後灼見二經一\n貫之旨。故以二經大義合解，命名大窾。", "line_ref": "0674a03"}],
    )
    assert "<h2>序：法華大窾自敘</h2>" in html and "灼見二經一貫之旨" in html
    assert html.index("命名大窾") < html.index("<h2>正文 卷1</h2>") < html.index("此經是如來")


def test_a_juan_made_of_prefaces_is_body(tmp_path):
    """閑居編卷二：整卷是作者给别人写的序，序就是这一卷的正文；卷一开头那篇才是书前的序。"""
    path = _xml(
        tmp_path,
        f'<milestone n="1" unit="juan"/><cb:div type="xu"><head>閑居編序</head><p>吳遵路撰。</p></cb:div>{BODY}'
        '<milestone n="2" unit="juan"/><cb:juan n="002" fun="open"><cb:jhead>閑居編第二</cb:jhead></cb:juan><byline>智圓著</byline>'
        '<cb:div type="xu"><head>遺教經疏序</head><lb n="0870a05" ed="X"/><p>夫法身無象。</p><p>至理絕言。</p></cb:div>',
    )
    first, second = parse_tei_xml(path)
    assert "吳遵路" not in first["content"]
    assert second["content"] == "閑居編第二\n智圓著\n遺教經疏序\n\n夫法身無象。\n\n至理絕言。"
    assert any(a["line"] == "0870a05" for a in second["line_anchors"])
    assert [(p["juan_num"], p["title"]) for p in parse_prefaces(path)] == [(1, "閑居編序")]


def test_prefaces_spanning_several_juans_are_body(tmp_path):
    """出三藏記集卷六至十二：一个 <cb:div type="xu"> 包着好几卷，原先整段被挪走，七卷都不见了。"""
    path = _xml(
        tmp_path,
        '<milestone n="1" unit="juan"/><p>卷一正文。</p>'
        '<cb:div type="xu"><milestone n="6" unit="juan"/><cb:div type="xu"><head>經序第一</head><p>昔漢孝明皇帝。</p></cb:div>'
        '<milestone n="7" unit="juan"/><cb:div type="xu"><head>經序第二</head><p>般若之為經。</p></cb:div></cb:div>',
    )
    assert [(j["juan_num"], j["content"]) for j in parse_tei_xml(path)] == [
        (1, "卷一正文。"),
        (6, "經序第一\n\n昔漢孝明皇帝。"),
        (7, "經序第二\n\n般若之為經。"),
    ]
    assert parse_prefaces(path) == []
