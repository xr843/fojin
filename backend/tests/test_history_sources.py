"""旧对话的参考段落裁短：省流量，但引文的定段、卷号和悬停摘录必须与裁短前一致。"""

from app.services.history_sources import HEAD_CHARS, slim_history_sources

FILLER = "如是我聞一時佛在舍衛國祇樹給孤獨園與大比丘眾千二百五十人俱\n" * 12
CITED = FILLER + "色不異空，空不異色，\n色即是空，空即是色" + FILLER


def _src(text: str, juan: int = 1, **kw) -> dict:
    return {"text_id": 7, "juan_num": juan, "chunk_index": 3, "chunk_text": text, "score": 0.9, "title_zh": "心經", **kw}


def test_uncited_passage_keeps_only_its_opening():
    [s] = slim_history_sources("没有引用任何原文。", [_src(FILLER)])
    assert FILLER.startswith(s.chunk_text)
    assert len("".join(s.chunk_text.split())) == HEAD_CHARS
    assert (s.text_id, s.juan_num, s.chunk_index, s.title_zh) == (7, 1, 3, "心經")


def test_passage_holding_a_simplified_inline_quote_is_kept_whole():
    answer = "经中说「色不异空，空不异色，色即是空」【《心经》第2卷】。"
    first, second = slim_history_sources(answer, [_src(FILLER), _src(CITED, juan=2)])
    assert second.chunk_text == CITED
    assert len(first.chunk_text) < len(FILLER)


def test_passage_holding_a_blockquote_is_kept_whole():
    answer = "原文：\n\n> 色不异空，空不异色，\n> 色即是空，空即是色\n\n【《心经》第2卷】"
    [s] = slim_history_sources(answer, [_src(CITED, juan=2)])
    assert s.chunk_text == CITED


def test_six_char_quote_still_anchors():
    """前端归一后满 6 字就用来定段（后端核验是 12 字），门槛要按前端的来。"""
    [s] = slim_history_sources("「空即是色也」或「空不异色色即」【《心经》】", [_src(CITED)])
    assert s.chunk_text == CITED


def test_short_passage_and_empty_sources_untouched():
    [s] = slim_history_sources("", [_src("色不異空")])
    assert s.chunk_text == "色不異空"
    assert slim_history_sources("x", None) is None
    assert slim_history_sources("x", []) is None


def test_parallel_chunks_are_dropped_and_input_is_not_mutated():
    raw = _src(FILLER, parallel_chunks=[{"text_id": 1, "juan_num": 1, "chunk_index": 0, "chunk_text": "x", "lang": "pi"}])
    [s] = slim_history_sources("", [raw])
    assert s.parallel_chunks == []
    assert raw["chunk_text"] == FILLER and raw["parallel_chunks"]
