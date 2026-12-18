"""详细回答的多轮检索（2026-12-18，借鉴 DILAbot）：规划给出原文短语做精确检索；
看过第一轮结果后，模型可再按线索追查至多 FOLLOW_ROUNDS 轮；每一步推进度给前端。

起因：问「五種不翻」，向量检索 5 段、10 段都调不出《翻譯名義集》（生产只读实测），
而全文索引精确查「生善故不翻」前五条就有它。DILAbot 用便宜的 Flash 模型反复精确检索，
答得比佛津深。"""

import contextlib
from types import SimpleNamespace

import pytest

import app.services.deep_retrieval as dr
from app.services.rag_retrieval import bare_phrase, pick_phrase_chunk


@contextlib.asynccontextmanager
async def _fake_session():
    yield object()


def _src(text_id: int, juan: int = 1, title: str = "某經"):
    return SimpleNamespace(text_id=text_id, juan_num=juan, title_zh=title, chunk_text=f"{title}的內容")


# ── 规划输出解析 ──────────────────────────────────────────────


def test_parse_plan_reads_queries_and_phrases_and_still_accepts_the_old_array():
    raw = '好的 {"queries": ["玄奘 五種不翻", "x"], "phrases": ["生善故不翻", "般若", "五種不翻"]}'
    plan = dr.parse_plan(raw, "为什么般若不翻？")
    assert plan.queries == ["玄奘 五種不翻"]
    # 原文短语至少 3 字：两字词（般若）全藏到处都是，精确检索没有区分度
    assert plan.phrases == ["生善故不翻", "五種不翻"]
    old = dr.parse_plan('["中论 二谛", "唯识 三性"]', "q")
    assert old.queries == ["中论 二谛", "唯识 三性"] and old.phrases == []
    assert dr.parse_plan("看不懂", "q").queries == []


def test_parse_followup_done_or_more_searches():
    assert dr.parse_followup('{"done": true}').done is True
    more = dr.parse_followup('{"done": false, "phrases": ["翻譯名義集"], "queries": ["法雲 翻譯名義集 序"]}')
    assert more.done is False and more.phrases == ["翻譯名義集"] and more.queries == ["法雲 翻譯名義集 序"]
    # 解析不了 = 不再追查（宁可少查，不能卡住）
    assert dr.parse_followup("乱码").done is True
    # 什么都没给也算查完
    assert dr.parse_followup('{"done": false}').done is True


# ── 精确检索工具的纯函数 ─────────────────────────────────────


def test_bare_phrase_strips_punctuation_and_spaces():
    assert bare_phrase("「生善故不翻」，") == "生善故不翻"
    assert bare_phrase("般若 尊重") == "般若尊重"


def test_pick_phrase_chunk_finds_the_chunk_carrying_the_phrase_across_line_breaks():
    chunks = [
        {"chunk_index": 0, "chunk_text": "唐奘法師明五種不翻：一、祕密故不翻"},
        {"chunk_index": 1, "chunk_text": "五、生善故\n不翻，如般若尊重，智慧輕淺"},
    ]
    assert pick_phrase_chunk(chunks, "生善故不翻")["chunk_index"] == 1
    assert pick_phrase_chunk(chunks, "生善故不翻".replace("善", "惡")) is None


# ── 循环 ─────────────────────────────────────────────────────


def _patch_tools(monkeypatch, phrase_hits: dict[str, list], query_hits: dict[str, list] | None = None):
    calls = {"phrase": [], "query": []}

    async def fake_retrieve(db, query, **kw):
        calls["query"].append(query)
        if query == "Q":
            return [_src(1)], "[出处: 主]\n主检索"
        got = (query_hits or {}).get(query, [])
        return got, "".join(f"[出处: {s.title_zh}]\n…" for s in got)

    async def fake_phrase(db, phrase, **kw):
        calls["phrase"].append((phrase, kw.get("exclude_juans")))
        got = phrase_hits.get(phrase, [])
        return got, "".join(f"[出处: {s.title_zh}]\n…{phrase}…" for s in got)

    monkeypatch.setattr(dr, "retrieve_rag_context", fake_retrieve)
    monkeypatch.setattr(dr, "retrieve_phrase_context", fake_phrase)
    monkeypatch.setattr(dr, "async_session", _fake_session)
    return calls


def _llm(*replies):
    """依次返回规划、第 1 轮追查、第 2 轮追查……的回复；并记录模型看到的内容。"""
    seen: list[str] = []
    it = iter(replies)

    async def call(messages, max_tokens):
        seen.append(messages[-1]["content"])
        return next(it)

    call.seen = seen
    return call


@pytest.mark.anyio
async def test_planned_phrases_are_searched_exactly_and_merged(monkeypatch):
    calls = _patch_tools(monkeypatch, {"生善故不翻": [_src(2131, 1, "翻譯名義集")]})
    llm = _llm('{"queries": [], "phrases": ["生善故不翻"]}', '{"done": true}')
    steps: list[dict] = []
    sources, ctx = await dr.retrieve_detail_context(None, "Q", llm_call=llm, progress=steps.append)
    assert [s.text_id for s in sources] == [1, 2131]
    assert "[精确检索原文：生善故不翻]" in ctx
    # 已在主检索里的卷不再重复取
    assert calls["phrase"][0][1] == frozenset({(1, 1)})
    assert {"kind": "phrase", "q": "生善故不翻", "n": 1} in steps


@pytest.mark.anyio
async def test_follow_up_round_sees_what_was_found_and_can_search_again(monkeypatch):
    calls = _patch_tools(
        monkeypatch,
        {"五種不翻": [_src(9, 25, "三藏法數")], "生善故不翻": [_src(2131, 1, "翻譯名義集")]},
    )
    llm = _llm(
        '{"queries": [], "phrases": ["五種不翻"]}',
        '{"done": false, "phrases": ["生善故不翻"]}',
        '{"done": true}',
    )
    sources, _ = await dr.retrieve_detail_context(None, "Q", llm_call=llm)
    assert [s.text_id for s in sources] == [1, 9, 2131]
    # 追查那一轮，模型看得到已找到的经名卷数
    assert "三藏法數" in llm.seen[1] and "第25卷" in llm.seen[1]
    assert [p for p, _ in calls["phrase"]] == ["五種不翻", "生善故不翻"]


@pytest.mark.anyio
async def test_follow_up_rounds_are_capped(monkeypatch):
    _patch_tools(monkeypatch, {f"短語{i}號": [_src(100 + i)] for i in range(10)})
    replies = ['{"phrases": ["短語0號"]}'] + [f'{{"done": false, "phrases": ["短語{i}號"]}}' for i in range(1, 10)]
    llm = _llm(*replies)
    sources, _ = await dr.retrieve_detail_context(None, "Q", llm_call=llm)
    # 规划 1 次 + 追查至多 FOLLOW_ROUNDS 次
    assert len(llm.seen) == 1 + dr.FOLLOW_ROUNDS
    assert len(sources) == 1 + 1 + dr.FOLLOW_ROUNDS


@pytest.mark.anyio
async def test_follow_up_stops_when_a_round_finds_nothing_new(monkeypatch):
    _patch_tools(monkeypatch, {"甲乙丙": [_src(5)]})
    llm = _llm('{"phrases": ["甲乙丙"]}', '{"done": false, "phrases": ["查不到的"]}', '{"done": false, "phrases": ["又一個"]}')
    await dr.retrieve_detail_context(None, "Q", llm_call=llm)
    # 第一轮追查一无所获就收手，不再问第二轮
    assert len(llm.seen) == 2


@pytest.mark.anyio
async def test_follow_up_model_failure_keeps_what_was_found(monkeypatch):
    _patch_tools(monkeypatch, {"甲乙丙": [_src(5)]})
    replies = iter(['{"phrases": ["甲乙丙"]}'])

    async def llm(messages, max_tokens):
        try:
            return next(replies)
        except StopIteration:
            raise TimeoutError from None

    sources, _ = await dr.retrieve_detail_context(None, "Q", llm_call=llm)
    assert [s.text_id for s in sources] == [1, 5]


@pytest.mark.anyio
async def test_loop_llm_is_used_for_follow_ups_when_given(monkeypatch):
    _patch_tools(monkeypatch, {"甲乙丙": [_src(5)]})
    main = _llm('{"phrases": ["甲乙丙"]}')
    loop = _llm('{"done": true}')
    await dr.retrieve_detail_context(None, "Q", llm_call=main, loop_llm_call=loop)
    assert len(main.seen) == 1 and len(loop.seen) == 1


@pytest.mark.anyio
async def test_progress_reports_each_search_step(monkeypatch):
    _patch_tools(monkeypatch, {"甲乙丙": [_src(5)]}, {"中論 二諦": [_src(6), _src(7)]})
    llm = _llm('{"queries": ["中論 二諦"], "phrases": ["甲乙丙"]}', '{"done": true}')
    steps: list[dict] = []
    await dr.retrieve_detail_context(None, "Q", llm_call=llm, progress=steps.append)
    assert {"kind": "query", "q": "中論 二諦", "n": 2} in steps
    assert {"kind": "phrase", "q": "甲乙丙", "n": 1} in steps
    assert steps[-1] == {"kind": "review"} or {"kind": "review"} in steps


@pytest.mark.anyio
async def test_follow_up_questions_keep_the_old_single_round(monkeypatch):
    # 真实提问实测：多轮只在首问、贴原文上有可测的好处；追问照旧（只做语义子查询）
    calls = _patch_tools(monkeypatch, {"甲乙丙": [_src(5)]}, {"中論 二諦": [_src(6)]})
    llm = _llm('{"queries": ["中論 二諦"], "phrases": ["甲乙丙"]}', '{"done": false, "phrases": ["又一個"]}')
    sources, _ = await dr.retrieve_detail_context(None, "Q", llm_call=llm, prev_query="中观的二谛是什么")
    assert [s.text_id for s in sources] == [1, 6]
    assert calls["phrase"] == []  # 不做原文精确检索
    assert len(llm.seen) == 1  # 不追查
