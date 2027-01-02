import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from realign_highlights import LINK, is_aligned, links, relocate

CONTENT = "前文一段。\n中大通元年。京城大疫，帝於重雲殿\n為百姓設救苦齋，復幸同泰寺，設\n四部無遮大會。後文"
QUOTE = "中大通元年。京城大疫……復幸同泰寺。設四部無遮大會。"
LINES = [0, 6, 23, 39]


def span(s: str) -> tuple[int, int]:
    i = CONTENT.index(s)
    return i, i + len(s) - 1


def test_is_aligned_end_is_inclusive_and_punctuation_is_ignored():
    first, last = span("中大通元年。京城大疫")
    assert is_aligned(CONTENT, first, last, QUOTE)
    assert not is_aligned(CONTENT, first, last - 1, QUOTE)
    assert not is_aligned(CONTENT, first + 1, last + 1, QUOTE)


def test_starting_on_the_previous_punctuation_counts_as_drifted():
    content = "指地而言：『天上天下，唯我為尊。』"
    first = content.index("天上")
    assert is_aligned(content, first, first + 9, "天上天下，唯我為尊。")
    assert not is_aligned(content, first - 2, first + 9, "天上天下，唯我為尊。")  # 從「：」起
    assert is_aligned(content, first - 1, first + 9, "天上天下，唯我為尊。")  # 帶開引號沒問題


def test_relocate_picks_the_fragment_on_the_line_the_link_points_to():
    assert relocate(CONTENT, 6, 23, QUOTE) == span("中大通元年。京城大疫")
    # 标点变了、跨行，仍认得；句末标点带上
    assert relocate(CONTENT, 23, 39, QUOTE) == span("復幸同泰寺，設\n四部無遮大會。")
    # 链接指着这一段的第二行
    assert relocate(CONTENT, 39, None, QUOTE) == span("復幸同泰寺，設\n四部無遮大會。")


def test_relocate_refuses_to_guess():
    assert relocate(CONTENT, 0, 6, QUOTE) is None  # 引文不在这一行
    assert relocate(CONTENT, None, None, QUOTE) is None  # 行号不存在
    assert relocate(CONTENT, 6, 23, "庫裡沒有的話") is None
    assert relocate("甲乙丙丁，戊己庚辛。", 0, None, "甲乙丙丁……戊己庚辛。") is None  # 一行裡有兩段


def test_links_carries_the_quote_of_the_enclosing_entry():
    url = "/texts/73/read?juan=37&anchor=p0350b05&hl=1-9"
    data = {"events": [{"q": "甲", "refs": [{"src": "佛祖統紀", "u": url}]}, {"text": "乙", "reader_path": url}]}
    assert [(m[0], q) for m, q in links(data)] == [(url, "甲"), (url, "乙")]
    assert LINK.search("/texts/14243/read?juan=4&anchor=pb120a07&hl=6063-6076")[4] == "b120a07"
