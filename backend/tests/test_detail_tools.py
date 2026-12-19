"""详细回答第二版：模型自己挑工具查（detail_tools + deep_retrieval.retrieve_with_tools）。"""

import contextlib
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest

import app.services.deep_retrieval as dr
import app.services.detail_tools as dt
import app.services.embedding as emb
import app.services.passage_align as pa
from app.services import prompt_builder as pb
from app.services.detail_tools import Action, Found, parse_actions


@contextlib.asynccontextmanager
async def _fake_session():
    yield object()


def _src(text_id: int, juan: int = 1, chunk: int = 0, title: str = "某經"):
    return SimpleNamespace(text_id=text_id, juan_num=juan, chunk_index=chunk, title_zh=title, chunk_text="如是我聞")


def test_parse_actions_keeps_only_usable_ones():
    got = parse_actions(
        [
            {"tool": "read", "title": "《中論》", "q": "二諦"},
            {"tool": "read", "title": "《中論》", "q": "二諦"},  # 重复
            {"tool": "read", "q": "没有书名"},
            {"tool": "rm", "q": "不认识的工具"},
            {"tool": "root", "q": ""},
            "不是对象",
            {"tool": "works", "q": "鳩摩羅什", "title": "书名对别的工具没意义"},
        ],
        5,
    )
    assert got == [Action("read", "二諦", "中論"), Action("works", "鳩摩羅什")]
    assert parse_actions(None, 5) == []


def test_agent_replies_that_cannot_be_parsed_end_the_loop():
    assert dr.parse_agent_next("我觉得够了") == []
    assert dr.parse_agent_next('{"done": true, "actions": [{"tool":"root","q":"三性"}]}') == []
    assert dr.parse_agent_next('{"done": false, "actions": [{"tool":"root","q":"三性"}]}') == [Action("root", "三性")]
    assert dr.parse_agent_plan("乱码") == ([], [])


async def _run(plan: str, nexts: list[str], results: dict, main=None):
    calls: list[tuple] = []

    async def fake_action(db, action, exclude, read=frozenset()):
        calls.append((action, exclude, read))
        r = results.get(action.q)
        if isinstance(r, Exception):
            raise r
        return r or Found(note="没有找到")

    steps: list[dict] = []
    with (
        patch.object(dr, "retrieve_rag_context", AsyncMock(return_value=(main or [_src(1)], "主检索"))),
        patch.object(dr, "run_action", side_effect=fake_action),
        patch.object(dr, "prime_embeddings", AsyncMock()),
        patch.object(dr, "async_session", _fake_session),
    ):
        loop = AsyncMock(side_effect=nexts)
        out = await dr.retrieve_with_tools(
            None, "中观与唯识有何不同？", llm_call=AsyncMock(return_value=plan), loop_llm_call=loop, progress=steps.append
        )
    return out, calls, steps, loop


@pytest.mark.anyio
async def test_targeted_findings_come_before_the_main_retrieval_under_an_outline():
    (sources, ctx), calls, steps, loop = await _run(
        '{"aspects": ["中观：二谛"], "actions": [{"tool": "read", "title": "中論", "q": "二諦"}]}',
        ['{"done": false, "actions": [{"tool": "root", "q": "三性"}, {"tool": "read", "title": "中論", "q": "二諦"}]}', '{"done": true}'],
        {"二諦": Found([_src(40, 4, 7)], "[中論段]", n=1), "三性": Found([_src(44, 8)], "[成唯識論段]", n=1)},
    )
    assert ctx.startswith(dr.OUTLINE_MARK) and "1. 中观：二谛" in ctx
    assert ctx.index("[中論段]") < ctx.index("[成唯識論段]") < ctx.index("主检索")
    assert [s.text_id for s in sources] == [1, 40, 44]
    # 已做过的检索不再做；第二轮知道哪些卷、哪些段已经有了
    assert [a.q for a, _, _ in calls] == ["二諦", "三性"]
    assert (40, 4) in calls[1][1] and {(40, 4, 6), (40, 4, 7), (40, 4, 8)} <= calls[1][2]
    assert [s["kind"] for s in steps] == ["main", "read", "review", "root", "review"]
    # 第二轮把找到的内容给模型看
    assert "《某經》第4卷" in loop.await_args_list[0].args[0][1]["content"]


@pytest.mark.anyio
async def test_a_failing_tool_or_planner_never_breaks_the_answer():
    (sources, ctx), *_ = await _run(
        '{"aspects": ["a"], "actions": [{"tool": "root", "q": "三性"}]}', ['{"done": true}'], {"三性": RuntimeError("db")}
    )
    assert [s.text_id for s in sources] == [1] and ctx.endswith("主检索")
    (sources, ctx), calls, *_ = await _run("", [], {})
    assert ctx == "主检索" and calls == []


@pytest.mark.anyio
async def test_rounds_are_bounded():
    nexts = [f'{{"done": false, "actions": [{{"tool": "root", "q": "第{i}問"}}]}}' for i in range(20)]
    _, calls, _, loop = await _run('{"actions": [{"tool": "root", "q": "三性"}]}', nexts, {})
    assert len(calls) == dr.AGENT_ROUNDS


@pytest.mark.anyio
async def test_switch_and_followups(monkeypatch):
    new = AsyncMock(return_value=([], "新"))
    monkeypatch.setattr(dr, "retrieve_with_tools", new)
    monkeypatch.setattr(dr, "retrieve_rag_context", AsyncMock(return_value=([], "旧")))
    llm = AsyncMock(return_value="[]")
    monkeypatch.setattr(dr.settings, "detail_tools", False)
    assert (await dr.retrieve_detail_context(None, "Q", llm_call=llm))[1] == "旧"
    monkeypatch.setattr(dr.settings, "detail_tools", True)
    assert (await dr.retrieve_detail_context(None, "Q", llm_call=llm))[1] == "新"
    # 追问照旧走老路
    assert (await dr.retrieve_detail_context(None, "他呢", llm_call=llm, prev_query="玄奘"))[1] == "旧"


def test_outline_answers_get_the_extra_writing_rules_and_more_room():
    body = "經文" * 15000
    with_outline = pb._build_llm_messages([], dr.OUTLINE_MARK + body, "Q", detail=True)
    plain = pb._build_llm_messages([], body, "Q", detail=True)
    assert pb.DETAIL_TOOLS_SUFFIX in with_outline[0]["content"]
    assert pb.DETAIL_TOOLS_SUFFIX not in plain[0]["content"]
    assert sum(len(m["content"]) for m in with_outline) > sum(len(m["content"]) for m in plain)


@pytest.mark.anyio
async def test_read_skips_passages_already_read(monkeypatch):
    rows = [{"text_id": 40, "juan_num": 4, "chunk_index": i, "chunk_text": "x", "title_zh": "中論", "score": 0.5} for i in (7, 8)]
    monkeypatch.setattr(dt, "resolve_title", AsyncMock(return_value=[40]))
    monkeypatch.setattr(dt, "generate_embedding", AsyncMock(return_value=[0.0]))
    monkeypatch.setattr(dt, "similarity_search", AsyncMock(return_value=rows))
    pack = AsyncMock(return_value=Found(n=1))
    monkeypatch.setattr(dt, "_pack", pack)
    a = Action("read", "二諦", "中論")
    await dt.run_action(None, a, frozenset({(40, 4)}), frozenset({(40, 4, 7)}))
    assert [r["chunk_index"] for r in pack.await_args.args[1]] == [8]
    got = await dt.run_action(None, a, frozenset(), frozenset({(40, 4, 7), (40, 4, 8)}))
    assert got.n == 0 and "已经读过" in got.note


@pytest.mark.anyio
async def test_embedding_waits_out_a_rate_limit(monkeypatch):
    replies = [429, 200]

    def handler(request):
        code = replies.pop(0)
        return httpx.Response(code, json={"data": [{"index": 0, "embedding": [1.0]}]})

    real = httpx.AsyncClient
    monkeypatch.setattr(emb.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(emb, "_RATE_LIMIT_DELAYS_S", (0, 0))
    emb._embedding_cache.clear()
    assert await emb.generate_embedding("限流后重试") == [1.0]
    assert replies == []


@pytest.mark.anyio
async def test_prime_embeddings_sends_one_request(monkeypatch):
    emb._embedding_cache.clear()
    batch = AsyncMock(return_value=[[1.0], [2.0]])
    monkeypatch.setattr(emb, "generate_embeddings_batch", batch)
    await emb.prime_embeddings(["甲", "乙", "甲"])
    batch.assert_awaited_once_with(["甲", "乙"])
    assert await emb.generate_embedding("乙") == [2.0]


# ── 异译对段与说话人（2026-12-20，passage_align）────────────────────

LUOSHI = (
    "如是我聞：一時，佛在舍衛國。「須菩提！於意云何？菩薩莊嚴佛土不？」「不也，世尊！何以故？莊嚴佛土者，則非莊嚴，是名莊嚴。」"
    "「是故須菩提，諸菩薩摩訶薩應如是生清淨心，不應住色生心，不應住聲、香、味、觸、法生心，應無所住而生其心。"
    "須菩提！譬如有人，身如須彌山王，於意云何？是身為大不？」" + "佛告須菩提，受持讀誦。" * 60
)
LIUZHI = (
    "如是我聞：一時，婆伽婆在舍婆提城。「若菩薩作是言：『我莊嚴佛國土。』彼菩薩不實語。如來所說莊嚴佛土者，則非莊嚴，是名莊嚴佛土。"
    "是故須菩提！諸菩薩摩訶薩，應如是生清淨心，而無所住，不住色生心，不住聲、香、味、觸、法生心，應無所住而生其心。「須菩提！譬如有人，身如須彌山王。」"
    + "佛告須菩提，受持讀誦。" * 20
    + "若心有住，則為非住。不應住色生心，不應住聲、香、味、觸、法生心，應生無所住心。是故佛說：菩薩心不住色布施。"
    + "佛告須菩提，受持讀誦。" * 35
)


def test_translations_are_aligned_to_the_matching_passage_not_a_lookalike():
    win, rel = pa.window_around(LUOSHI, "應無所住而生其心")
    score, _, seg = pa.best_window(LIUZHI, win, "應無所住而生其心", rel)
    assert "應無所住而生其心" in seg and "應生無所住心" not in seg and score > dt.PARALLEL_MIN
    other = "所謂愛清淨位是菩薩位，見清淨位是菩薩位。" * 40
    assert pa.best_window(other, win, "應無所住而生其心", rel)[0] < dt.PARALLEL_MIN
    assert pa.window_around(LUOSHI, "色即是空") == ("", 0.0)


def test_treatise_passage_reaches_back_to_who_is_speaking():
    said = "相應論師有作是說：汝就真性立有為空，" + "依他起自性有，遍計所執自性無。" * 28
    text = "一切有為皆空，所立義成。" * 30 + said + "若此義言依他起性亦無所有故立為空，汝便墮落如上所說過失深坑。"
    pos = text.index("若此義言")
    start = pa.treatise_start(text, pos, 300)
    assert text[start:].startswith("相應論師有作是說")
    assert "相應論師有作是說" in pa.speaker_note(text[start:])
    assert pa.speaker_note("一切有為法皆空，自性不可得。") == ""
    # 附近没有标记就只按常规往前读
    plain = "一切有為皆空。" * 200
    assert pa.treatise_start(plain, 1000, 300) == 700
    assert dt._is_treatise("T1578 唐 玄奘譯") and not dt._is_treatise("T0235 姚秦 鳩摩羅什")


@pytest.mark.anyio
async def test_parallel_tool_returns_matched_translations_only(monkeypatch):
    texts = {1: LUOSHI, 2: LIUZHI, 3: "所謂愛清淨位是菩薩位，見清淨位是菩薩位。" * 40}

    async def juans(db, tid, nums=None):
        return {1: texts[tid]}

    cand = [
        {"id": i, "title_zh": "金剛般若波羅蜜經", "lang": "lzh", "source_id": 1, "cbeta_id": c, "dynasty": d, "translator": t}
        for i, c, d, t in ((1, "T0235", "姚秦", "鳩摩羅什"), (2, "T0236a", "魏", "菩提流支"), (3, "T0240", "唐", "菩提流志"))
    ]
    db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(mappings=lambda: SimpleNamespace(all=lambda: cand))))
    monkeypatch.setattr(dt, "resolve_title", AsyncMock(return_value=[1]))
    monkeypatch.setattr(dt, "_juans", juans)
    got = await dt.run_action(db, Action("parallel", "應無所住而生其心", "金剛般若波羅蜜經"), frozenset())
    assert [s.text_id for s in got.sources] == [1, 2] and got.n == 1
    assert "[本经: T0235 姚秦 鳩摩羅什]" in got.context and "[异译: T0236a 魏 菩提流支]" in got.context
    miss = await dt.run_action(db, Action("parallel", "色即是空空即是色", "金剛般若波羅蜜經"), frozenset())
    assert miss.n == 0 and "没有逐字找到" in miss.note


@pytest.mark.anyio
async def test_same_titled_translations_are_told_apart(monkeypatch):
    monkeypatch.setattr(dt, "_editions", AsyncMock(return_value={1: "T0251 唐 玄奘", 2: "T0253 唐 般若共利言等"}))
    a, b, c = _src(1, title="般若波羅蜜多心經"), _src(2, title="般若波羅蜜多心經"), _src(3, title="中論")
    note = await dt.same_title_note(None, [a, b, c])
    assert "T0251 唐 玄奘" in note and "T0253 唐 般若共利言等" in note and "中論" not in note
    assert await dt.same_title_note(None, [a, c]) == ""
    (_, ctx), *_ = await _run('{"aspects": ["出处"], "actions": []}', [], {}, main=[a, b])
    assert ctx.index(dr.OUTLINE_MARK) < ctx.index("同名不同本") < ctx.index("主检索")
