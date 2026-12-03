"""详细回答的多步检索：子查询解析、合并去重、规划失败照常作答；详细回答的资料不再被截到约 2,300 字。"""

import contextlib
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

import app.services.deep_retrieval as dr
from app.services import prompt_builder as pb


@contextlib.asynccontextmanager
async def _fake_session():
    yield object()


def _src(text_id: int, juan: int = 1):
    return SimpleNamespace(text_id=text_id, juan_num=juan)


def test_parse_subqueries_takes_a_json_array_and_drops_junk():
    raw = '好的：\n["玄奘 出家 大慈恩寺三藏法师传", "玄奘 出家 大慈恩寺三藏法师传", "x", "玄奘西行的背景？", "中论 二谛", "唯识 三性", "多的"]'
    assert dr.parse_subqueries(raw, "玄奘西行的背景？") == ["玄奘 出家 大慈恩寺三藏法师传", "中论 二谛", "唯识 三性", "多的"]
    assert dr.parse_subqueries("没有数组", "q") == []
    assert dr.parse_subqueries("[不是json", "q") == []


@pytest.mark.anyio
async def test_subquery_hits_are_merged_skipping_fascicles_already_in_main_retrieval():
    calls = []

    async def fake_retrieve(db, query, **kw):
        calls.append((query, kw, db))
        if query == "Q":
            return [_src(1), _src(2)], "[出处: 主]\n主检索"
        return [_src(3)], f"[出处: 子]\n{query}"

    llm = AsyncMock(return_value='["慈恩传 出家", "中论 二谛"]')
    with (
        patch.object(dr, "retrieve_rag_context", side_effect=fake_retrieve),
        patch.object(dr, "async_session", _fake_session),
    ):
        sources, ctx = await dr.retrieve_detail_context(None, "Q", llm_call=llm)
    # 两条子查询并行、撞到同一卷 (3,1)：出处只留一次
    assert [s.text_id for s in sources] == [1, 2, 3]
    assert "[检索子问题：慈恩传 出家]" in ctx and ctx.startswith("[出处: 主]")
    main_kw = calls[0][1]
    assert main_kw["max_chunks"] == dr.MAIN_CHUNKS and main_kw["expand_chars"] == dr.EXPAND_CHARS
    sub_kw = calls[1][1]
    assert sub_kw["chunks_only"] is True and sub_kw["exclude_juans"] == frozenset({(1, 1), (2, 1)})
    # 子查询不用主会话（各自独立会话，出错 rollback 不会连带回滚额度扣减）
    assert calls[0][2] is None and all(c[2] is not None for c in calls[1:])


@pytest.mark.anyio
async def test_planner_failure_falls_back_to_main_retrieval():
    async def fake_retrieve(db, query, **kw):
        return [_src(1)], "主检索"

    llm = AsyncMock(side_effect=RuntimeError("upstream 500"))
    with patch.object(dr, "retrieve_rag_context", side_effect=fake_retrieve) as r:
        sources, ctx = await dr.retrieve_detail_context(None, "Q", llm_call=llm)
    assert ctx == "主检索" and len(sources) == 1
    assert r.call_count == 1


def test_detail_answer_context_is_not_cut_to_the_base_budget():
    unit = "如是我闻一时佛在舍卫国祇树给孤独园"
    ctx = ("[出处: 《某经》第1卷]\n" + unit) * 800  # 约 2.4 万字
    plain = pb._build_llm_messages([], ctx, "问", detail=False)
    deep = pb._build_llm_messages([], ctx, "问", detail=True)
    sent = lambda msgs: sum(m["content"].count(unit) for m in msgs) * len(unit)  # noqa: E731
    assert sent(plain) < 4000  # 普通回答仍受基础预算限制
    assert 10000 < sent(deep) <= pb.DETAIL_CONTEXT_MAX_CHARS  # 含每段出处标签，正文约 1.3 万字


@pytest.mark.anyio
async def test_planner_sees_the_previous_question_for_follow_ups():
    llm = AsyncMock(return_value="[]")
    await dr.plan_subqueries("他为什么要西行？", llm, prev_query="玄奘法师是谁")
    user = llm.call_args.args[0][1]["content"]
    assert "玄奘法师是谁" in user and "他为什么要西行" in user


def test_detail_answer_keeps_conversation_history():
    hist = [SimpleNamespace(role="user", content="玄奘法师是谁"), SimpleNamespace(role="assistant", content="玄奘是唐代高僧。" * 100)]
    ctx = ("[出处: 《某经》第1卷]\n" + "如是我闻一时佛在舍卫国" * 3) * 700  # 约 2.4 万字
    msgs = pb._build_llm_messages(hist, ctx, "他为什么要西行？", detail=True)
    assert any(m["content"] == "玄奘法师是谁" for m in msgs)
