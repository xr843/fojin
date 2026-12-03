"""阅读器「白话」：缓存、额度、失败即拒绝、请求形态。

上线门见 eval/vernacular/GATE.md；这里钉住的是服务契约——尤其「截断/空返回/
非 JSON 一律报错」：半句白话发给读者比不给更糟。
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from app.core.exceptions import LLMServiceError, QuotaExceededError, TextNotFoundError
from app.core.rate_limit import STRICT_PATHS
from app.services import vernacular as v


class FakeRedis:
    def __init__(self) -> None:
        self.kv: dict[str, str] = {}
        self.counters: dict[str, int] = {}

    async def get(self, key):
        return self.kv.get(key)

    async def set(self, key, value, ex=None):
        self.kv[key] = value

    async def incr(self, key):
        self.counters[key] = self.counters.get(key, 0) + 1
        return self.counters[key]

    async def expire(self, key, ttl):
        return True


def _db_with_text(text=None):
    db = AsyncMock()
    db.scalar.return_value = text
    return db


TEXT = SimpleNamespace(id=7, title_zh="金剛般若波羅蜜經", translator="鳩摩羅什")
ARGS = {"text_id": 7, "sentence": "過去心不可得，現在心不可得，未來心不可得。", "before": "前" * 100, "after": "後" * 100}


@pytest.mark.anyio
async def test_cache_miss_calls_llm_caches_and_consumes_quota():
    r = FakeRedis()
    with patch.object(v, "call_llm", AsyncMock(return_value=("過去的心不可得……", False))) as llm:
        out = await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    assert out["translation"] == "過去的心不可得……" and out["cached"] is False
    assert out["model"] == v.resolve_model()
    llm.assert_awaited_once()
    assert sum(r.counters.values()) == 1
    assert len(r.kv) == 1


@pytest.mark.anyio
async def test_cache_hit_is_free_and_skips_llm():
    r = FakeRedis()
    with patch.object(v, "call_llm", AsyncMock(return_value=("译文", True))):
        await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    with patch.object(v, "call_llm", AsyncMock()) as llm:
        out = await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    llm.assert_not_awaited()
    assert out == {**out, "translation": "译文", "uncertain": True, "cached": True}
    assert sum(r.counters.values()) == 1  # 命中缓存不计额度


@pytest.mark.anyio
async def test_cache_key_ignores_far_context_but_not_near_context():
    m = "deepseek-v4-flash"
    base = v.cache_key(m, 7, "句", "遠" * 50 + "近" * 60, "近" * 60 + "遠" * 50)
    # 远处语境不同（选区边界不同）→ 同一条缓存
    assert base == v.cache_key(m, 7, "句", "別" * 50 + "近" * 60, "近" * 60 + "別" * 50)
    # 紧邻语境不同 → 不同缓存
    assert base != v.cache_key(m, 7, "句", "遠" * 50 + "異" * 60, "近" * 60 + "遠" * 50)
    # 提示词版本、模型、经 都进键
    assert base != v.cache_key("deepseek-v4-pro", 7, "句", "遠" * 50 + "近" * 60, "近" * 60 + "遠" * 50)


@pytest.mark.anyio
async def test_quota_exhausted_raises_before_llm():
    r = FakeRedis()
    r.counters[f"vern_quota:ip:1:{v.date.today().isoformat()}"] = v.FREE_DAILY_VERNACULAR_ANONYMOUS
    with patch.object(v, "call_llm", AsyncMock()) as llm, pytest.raises(QuotaExceededError):
        await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    llm.assert_not_awaited()


@pytest.mark.anyio
async def test_unknown_text_404():
    with pytest.raises(TextNotFoundError):
        await v.get_vernacular(_db_with_text(None), redis=FakeRedis(), **ARGS)


def _transport(payload: dict, captured: list) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content))
        return httpx.Response(200, json=payload)

    return httpx.MockTransport(handler)


def _completion(content: str, finish: str = "stop") -> dict:
    return {"choices": [{"finish_reason": finish, "message": {"content": content}}]}


async def _call_with(payload: dict, captured: list):
    real = httpx.AsyncClient

    def fake_client(*a, **kw):
        kw["transport"] = _transport(payload, captured)
        return real(*a, **kw)

    with patch.object(v.settings, "llm_api_key", "k"), patch.object(v.httpx, "AsyncClient", fake_client):
        return await v.call_llm("deepseek-v4-flash", "msg")


@pytest.mark.anyio
async def test_call_llm_parses_json_and_disables_thinking():
    captured: list = []
    out = await _call_with(_completion(json.dumps({"translation": "  白话  ", "uncertain": True})), captured)
    assert out == ("白话", True)
    body = captured[0]
    assert body["model"] == "deepseek-v4-flash"
    assert body["thinking"] == {"type": "disabled"}
    assert body["response_format"] == {"type": "json_object"}


@pytest.mark.anyio
@pytest.mark.parametrize(
    "payload",
    [
        _completion(json.dumps({"translation": "半句"}), finish="length"),  # 截断
        _completion("不是 JSON"),
        _completion(json.dumps({"translation": "   "})),  # 空译文
    ],
)
async def test_call_llm_rejects_truncated_or_malformed(payload):
    with pytest.raises(LLMServiceError):
        await _call_with(payload, [])


def test_endpoint_is_rate_limited():
    assert STRICT_PATHS.get("/api/reader/vernacular")


@pytest.mark.anyio
async def test_endpoint_rejects_overlong_sentence(client):
    resp = await client.post("/api/reader/vernacular", json={"text_id": 7, "sentence": "字" * 201})
    assert resp.status_code == 422


# ---- 逐段模式（mode=paragraph）：独立额度、共用缓存、独立限流档 ----


def _today() -> str:
    return v.date.today().isoformat()


@pytest.mark.anyio
async def test_default_mode_is_selection_and_uses_original_quota_key():
    r = FakeRedis()
    with patch.object(v, "call_llm", AsyncMock(return_value=("译文", False))):
        await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    # 不传 mode 的旧调用方：计数落在原来的键上，上线不清零已有计数
    assert r.counters == {f"vern_quota:ip:1:{_today()}": 1}


@pytest.mark.anyio
async def test_paragraph_quota_is_separate_from_selection():
    r = FakeRedis()
    # 划选额度已用完，逐段仍然可用
    r.counters[f"vern_quota:ip:1:{_today()}"] = v.FREE_DAILY_VERNACULAR_ANONYMOUS
    with patch.object(v, "call_llm_paragraph", AsyncMock(return_value=(["译文"], False, 1))) as llm:
        out = await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", mode="paragraph", **ARGS)
    llm.assert_awaited_once()
    assert out["cached"] is False
    assert r.counters[f"vern_quota_para:ip:1:{_today()}"] == 1
    assert r.counters[f"vern_quota:ip:1:{_today()}"] == v.FREE_DAILY_VERNACULAR_ANONYMOUS  # 没被逐段动过


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("authed", "limit"),
    [(False, v.FREE_DAILY_PARAGRAPH_ANONYMOUS), (True, v.FREE_DAILY_PARAGRAPH_USER)],
)
async def test_paragraph_quota_limits(authed, limit):
    assert (v.FREE_DAILY_PARAGRAPH_ANONYMOUS, v.FREE_DAILY_PARAGRAPH_USER) == (150, 600)
    ident = "user:9" if authed else "ip:1"
    r = FakeRedis()
    r.counters[f"vern_quota_para:{ident}:{_today()}"] = limit - 1
    kw = {"redis": r, "quota_identity": ident, "quota_is_authenticated": authed, "mode": "paragraph"}
    with patch.object(v, "call_llm_paragraph", AsyncMock(return_value=(["译文"], False, 1))):
        await v.get_vernacular(_db_with_text(TEXT), **kw, **ARGS)  # 第 limit 块仍放行
    with patch.object(v, "call_llm_paragraph", AsyncMock()) as llm, pytest.raises(QuotaExceededError) as ei:
        await v.get_vernacular(_db_with_text(TEXT), **kw, **{**ARGS, "sentence": "另一句。"})
    llm.assert_not_awaited()
    assert ei.value.limit == limit


@pytest.mark.anyio
async def test_paragraph_does_not_reuse_selection_v1_cache():
    """para-v2 起逐段不再读 selection（v1）的缓存：v1 是整句一条，正是会静默漏译的那种输出。"""
    r = FakeRedis()
    with patch.object(v, "call_llm", AsyncMock(return_value=("v1 译文", False))):
        await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    with patch.object(v, "call_llm_paragraph", AsyncMock(return_value=(["甲", "乙", "丙"], False, 1))) as llm:
        out = await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", mode="paragraph", **ARGS)
    llm.assert_awaited_once()
    assert out["cached"] is False and out["prompt_version"] == "para-v2"
    assert out["sentences"] == ["甲", "乙", "丙"] and out["translation"] == "甲乙丙"
    # 反过来：划选也读不到 para-v2 的缓存
    with patch.object(v, "call_llm", AsyncMock(return_value=("v1 again", False))) as sel:
        await v.get_vernacular(_db_with_text(TEXT), redis=FakeRedis(), quota_identity="ip:1", **ARGS)
    sel.assert_awaited_once()


@pytest.mark.anyio
async def test_paragraph_cache_hit_serves_sentences_for_free():
    r = FakeRedis()
    kw = {"redis": r, "quota_identity": "ip:1", "mode": "paragraph"}
    with patch.object(v, "call_llm_paragraph", AsyncMock(return_value=(["甲", "乙", "丙"], True, 2))):
        await v.get_vernacular(_db_with_text(TEXT), **kw, **ARGS)
    with patch.object(v, "call_llm_paragraph", AsyncMock()) as llm:
        out = await v.get_vernacular(_db_with_text(TEXT), **kw, **ARGS)
    llm.assert_not_awaited()
    assert out["cached"] is True and out["sentences"] == ["甲", "乙", "丙"] and out["uncertain"] is True
    assert r.counters[f"vern_quota_para:ip:1:{_today()}"] == 1


@pytest.mark.anyio
async def test_paragraph_sends_server_split_sentences():
    r = FakeRedis()
    with patch.object(v, "call_llm_paragraph", AsyncMock(return_value=(["甲", "乙", "丙"], False, 1))) as llm:
        await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", mode="paragraph", **ARGS)
    assert llm.await_args.kwargs["sentences"] == v.split_sentences(ARGS["sentence"])


@pytest.mark.anyio
async def test_paragraph_failure_is_not_cached_and_raises():
    r = FakeRedis()
    err = v.ParagraphVernacularError(["句数不等", "句数不等"])
    with patch.object(v, "call_llm_paragraph", AsyncMock(side_effect=err)), pytest.raises(LLMServiceError):
        await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", mode="paragraph", **ARGS)
    assert r.kv == {}


@pytest.mark.anyio
async def test_unknown_mode_rejected_in_service():
    with pytest.raises(ValueError):
        await v.get_vernacular(_db_with_text(TEXT), redis=FakeRedis(), mode="bulk", **ARGS)


_FAKE_RESULT = {"translation": "白话", "uncertain": False, "model": "m", "prompt_version": "v1", "cached": False}


@pytest.mark.anyio
async def test_endpoint_default_mode_is_selection(client):
    with patch("app.api.reader.get_vernacular", AsyncMock(return_value=_FAKE_RESULT)) as gv:
        resp = await client.post("/api/reader/vernacular", json={"text_id": 7, "sentence": "句。"})
    assert resp.status_code == 200
    assert gv.await_args.kwargs["mode"] == "selection"


@pytest.mark.anyio
async def test_endpoint_passes_paragraph_mode(client):
    with patch("app.api.reader.get_vernacular", AsyncMock(return_value=_FAKE_RESULT)) as gv:
        resp = await client.post(
            "/api/reader/vernacular?mode=paragraph", json={"text_id": 7, "sentence": "句。", "mode": "paragraph"}
        )
    assert resp.status_code == 200
    assert gv.await_args.kwargs["mode"] == "paragraph"


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("query", "body_mode"),
    [("?mode=paragraph", None), ("?mode=paragraph", "selection"), ("?mode=selection", "paragraph")],
)
async def test_endpoint_rejects_query_body_mode_mismatch(client, query, body_mode):
    """挂 ?mode=paragraph 换宽松限流档、体里却是划选 → 拒绝。"""
    body = {"text_id": 7, "sentence": "句。"}
    if body_mode:
        body["mode"] = body_mode
    with patch("app.api.reader.get_vernacular", AsyncMock(return_value=_FAKE_RESULT)) as gv:
        resp = await client.post(f"/api/reader/vernacular{query}", json=body)
    assert resp.status_code == 422
    gv.assert_not_awaited()


@pytest.mark.anyio
async def test_endpoint_rejects_unknown_mode(client):
    resp = await client.post("/api/reader/vernacular", json={"text_id": 7, "sentence": "句。", "mode": "bulk"})
    assert resp.status_code == 422


@pytest.mark.anyio
async def test_endpoint_paragraph_quota_carries_machine_code(client):
    err = QuotaExceededError(limit=v.FREE_DAILY_PARAGRAPH_ANONYMOUS)
    with patch("app.api.reader.get_vernacular", AsyncMock(side_effect=err)):
        resp = await client.post(
            "/api/reader/vernacular?mode=paragraph", json={"text_id": 7, "sentence": "句。", "mode": "paragraph"}
        )
    assert resp.status_code == 429
    body = resp.json()
    assert body["code"] == "vernacular_paragraph_quota"
    assert body["limit"] == 150
    assert "登录" in body["detail"]  # 游客：出路是登录


@pytest.mark.anyio
async def test_endpoint_selection_quota_response_unchanged(client):
    err = QuotaExceededError(limit=v.FREE_DAILY_VERNACULAR_ANONYMOUS)
    with patch("app.api.reader.get_vernacular", AsyncMock(side_effect=err)):
        resp = await client.post("/api/reader/vernacular", json={"text_id": 7, "sentence": "句。"})
    assert resp.status_code == 429
    assert resp.json() == {"detail": err.message}


class _CountingRedis:
    def __init__(self) -> None:
        self.counters: dict[str, int] = {}

    async def incr(self, key):
        self.counters[key] = self.counters.get(key, 0) + 1
        return self.counters[key]

    async def expire(self, key, ttl):
        return True


def _mw_request(query: bytes, redis):
    from starlette.requests import Request

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/reader/vernacular",
        "headers": [(b"x-forwarded-for", b"1.2.3.4")],
        "query_string": query,
        "client": ("172.18.0.9", 40000),
        "app": SimpleNamespace(state=SimpleNamespace(redis=redis)),
    }
    return Request(scope)


async def _hit(redis, query: bytes, n: int) -> list[int]:
    from starlette.responses import PlainTextResponse

    from app.core.rate_limit import RateLimitMiddleware

    async def ok(_req):
        return PlainTextResponse("ok")

    mw = RateLimitMiddleware(app=None)
    return [(await mw.dispatch(_mw_request(query, redis), ok)).status_code for _ in range(n)]


@pytest.mark.anyio
async def test_rate_limit_paragraph_has_its_own_wider_window():
    from app.config import settings

    sel_limit = settings.rate_limit_vernacular
    para_limit = settings.rate_limit_vernacular_paragraph
    assert (sel_limit, para_limit) == (20, 60)
    redis = _CountingRedis()
    # 划选：第 21 次被拦
    assert (await _hit(redis, b"", sel_limit + 1))[-1] == 429
    # 同一 IP 划选桶已满，逐段不受影响，且能用到 60 次
    para = await _hit(redis, b"mode=paragraph", para_limit + 1)
    assert para[:para_limit] == [200] * para_limit
    assert para[-1] == 429
    # 两个桶的键不同
    assert len(redis.counters) == 2


# ---- para-v2：切句、逐句校验、不合格重试一次、仍不合格报错 ----


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # 段末过渡句（第一轮 T1558-1 漏译的那种）单独成句
        ("彼說諸業總成八種。於此所說業差別中，頌曰：", ["彼說諸業總成八種。", "於此所說業差別中，頌曰："]),
        # 冒号也是句界；收引号归入前句
        ("師曰：「道由心悟，豈在坐也。」簡曰：", ["師曰：", "「道由心悟，豈在坐也。」", "簡曰："]),
        ("「何以故？」須菩提言。", ["「何以故？」", "須菩提言。"]),
        # 无句末标点：整块一句
        ("如是我聞", ["如是我聞"]),
        # 不含汉字的碎片并入相邻句，不产生「译不出来」的空句
        ("」也。是故。", ["」也。", "是故。"]),
        ("善哉。」」", ["善哉。」」"]),
        ("善哉！！是故。", ["善哉！！", "是故。"]),  # 连续标点：第二个「！」单独切出来也不成句
    ],
)
def test_split_sentences(text, expected):
    out = v.split_sentences(text)
    assert out == expected
    assert "".join(out) == text  # 不丢字


def test_split_sentences_never_drops_chars_on_real_sample():
    from pathlib import Path

    sample = Path(__file__).resolve().parents[1] / "eval" / "vernacular" / "sample_paragraph.jsonl"
    for line in sample.read_text(encoding="utf-8").splitlines():
        for chunk in json.loads(line)["chunks"]:
            parts = v.split_sentences(chunk["sentence"])
            assert "".join(parts) == chunk["sentence"].strip()
            assert all(v.han_count(p) > 0 for p in parts)


def test_check_sentences():
    src = ["於此所說業差別中，頌曰：", "此三定業并前不定總成四種。"]
    assert v.check_sentences(src, ["在这里所说的业的差别中，偈颂说：", "这三种定业加上前面的不定业，共成四种。"]) is None
    assert "句数不等" in v.check_sentences(src, ["只译了一句，这三种定业加上不定业共四种。"])
    assert "为空" in v.check_sentences(src, ["在这里所说的业的差别中，偈颂说：", "  "])
    assert "过短" in v.check_sentences(src, ["在这里所说的业的差别中，偈颂说：", "四种。"])  # 12 字 → 至少 4.8 字
    assert v.check_sentences(src, "不是数组") is not None
    # 品题短句：「頌曰：」2 字 → 白话至少 1 个汉字即可
    assert v.check_sentences(["頌曰："], ["偈说："]) is None
    assert v.check_sentences(["頌曰："], ["："]) is not None


def _seq_transport(contents: list[str], captured: list) -> httpx.MockTransport:
    it = iter(contents)

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content))
        return httpx.Response(200, json=_completion(next(it)))

    return httpx.MockTransport(handler)


async def _para_call(contents: list[str], captured: list, sentences: list[str]):
    real = httpx.AsyncClient
    transport = _seq_transport(contents, captured)  # 一次调用一个新 AsyncClient，响应序列要跨客户端共享

    def fake_client(*a, **kw):
        kw["transport"] = transport
        return real(*a, **kw)

    with patch.object(v.settings, "llm_api_key", "k"), patch.object(v.httpx, "AsyncClient", fake_client):
        return await v.call_llm_paragraph(
            "deepseek-v4-flash", sentences=sentences, title="壇經", translator=None, before="前", after="後"
        )


SRC3 = ["師曰：", "「道由心悟，豈在坐也。」", "簡曰："]
GOOD3 = json.dumps({"sentences": ["六祖说：", "「道要靠心去悟，哪里在于坐呢。」", "薛简说："], "uncertain": False})


@pytest.mark.anyio
async def test_paragraph_llm_first_try_ok_uses_v2_prompt():
    captured: list = []
    out = await _para_call([GOOD3], captured, SRC3)
    assert out == (["六祖说：", "「道要靠心去悟，哪里在于坐呢。」", "薛简说："], False, 1)
    assert len(captured) == 1
    body = captured[0]
    assert body["messages"][0]["content"] == v.PARAGRAPH_SYSTEM_PROMPT
    user = body["messages"][1]["content"]
    assert "（共 3 句）" in user and "1. 師曰：" in user and "3. 簡曰：" in user
    assert body["thinking"] == {"type": "disabled"}


@pytest.mark.anyio
async def test_paragraph_llm_count_mismatch_retries_then_succeeds():
    captured: list = []
    short = json.dumps({"sentences": ["六祖说：「道要靠心去悟，哪里在于坐呢。」"], "uncertain": False})
    out = await _para_call([short, GOOD3], captured, SRC3)
    assert out[2] == 2 and len(out[0]) == 3
    assert len(captured) == 2


@pytest.mark.anyio
async def test_paragraph_llm_count_mismatch_twice_raises():
    captured: list = []
    short = json.dumps({"sentences": ["六祖说：「道要靠心去悟，哪里在于坐呢。」"], "uncertain": False})
    with pytest.raises(v.ParagraphVernacularError) as ei:
        await _para_call([short, short, GOOD3], captured, SRC3)
    assert len(captured) == 2  # 只重试一次，不会第三次
    assert len(ei.value.reasons) == 2 and all("句数不等" in r for r in ei.value.reasons)
    assert isinstance(ei.value, LLMServiceError)  # 前端走「白话暂不可用 · 重试」


@pytest.mark.anyio
async def test_paragraph_llm_short_sentence_is_treated_as_omission():
    """句数对得上、但某句只剩零头（第一轮 T2008-3 那种「只译前半」）→ 同样重试、同样报错。"""
    src = ["宣詔第九神龍元年上元日，則天、中宗詔云：", "「朕請安、秀二師宮中供養。"]
    lazy = json.dumps({"sentences": ["神龙元年上元日，则天、中宗下诏说：", "（略）"], "uncertain": False})
    captured: list = []
    with pytest.raises(v.ParagraphVernacularError) as ei:
        await _para_call([lazy, lazy], captured, src)
    assert len(captured) == 2
    assert all("第 2 句白话过短" in r for r in ei.value.reasons)


@pytest.mark.anyio
async def test_paragraph_llm_malformed_then_ok_retries():
    captured: list = []
    out = await _para_call(["不是 JSON", GOOD3], captured, SRC3)
    assert out[2] == 2


# ---- selection 模式回归：para-v2 不得改动划选的任何行为 ----


@pytest.mark.anyio
async def test_selection_request_body_unchanged():
    captured: list = []
    await _call_with(_completion(json.dumps({"translation": "白话", "uncertain": False})), captured)
    body = captured[0]
    assert body["messages"][0]["content"] == v.SYSTEM_PROMPT
    assert body["messages"][1]["content"] == "msg"
    assert body["max_tokens"] == 800 and body["temperature"] == 0.2
    assert set(body) == {"model", "messages", "temperature", "max_tokens", "response_format", "thinking"}


def test_selection_cache_key_unchanged_from_v1():
    """划选缓存键必须与上线时逐字节相同，否则上线即全量缓存失效、重复扣额度。"""
    import hashlib

    payload = json.dumps(
        {"v": "v1", "m": "deepseek-v4-flash", "t": 7, "s": "句", "b": "前", "a": "後"},
        ensure_ascii=False,
        sort_keys=True,
    )
    expected = "vern:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()
    assert v.PROMPT_VERSION == "v1"
    assert v.cache_key("deepseek-v4-flash", 7, "句", "前", "後") == expected
    assert v.cache_key("deepseek-v4-flash", 7, "句", "前", "後", v.PARAGRAPH_PROMPT_VERSION) != expected


@pytest.mark.anyio
async def test_selection_never_uses_paragraph_path():
    r = FakeRedis()
    with (
        patch.object(v, "call_llm", AsyncMock(return_value=("白话", False))) as sel,
        patch.object(v, "call_llm_paragraph", AsyncMock()) as para,
    ):
        out = await v.get_vernacular(_db_with_text(TEXT), redis=r, quota_identity="ip:1", **ARGS)
    sel.assert_awaited_once()
    para.assert_not_awaited()
    assert "sentences" not in out and out["prompt_version"] == "v1"


@pytest.mark.anyio
async def test_endpoint_selection_response_has_no_sentences_field(client):
    with patch("app.api.reader.get_vernacular", AsyncMock(return_value=_FAKE_RESULT)):
        resp = await client.post("/api/reader/vernacular", json={"text_id": 7, "sentence": "句。"})
    assert resp.status_code == 200
    assert set(resp.json()) == {"translation", "uncertain", "model", "prompt_version", "cached"}


@pytest.mark.anyio
async def test_endpoint_paragraph_returns_sentences(client):
    fake = {**_FAKE_RESULT, "translation": "甲乙", "sentences": ["甲", "乙"], "prompt_version": "para-v2"}
    with patch("app.api.reader.get_vernacular", AsyncMock(return_value=fake)):
        resp = await client.post(
            "/api/reader/vernacular?mode=paragraph", json={"text_id": 7, "sentence": "句。", "mode": "paragraph"}
        )
    assert resp.status_code == 200
    assert resp.json()["sentences"] == ["甲", "乙"]


@pytest.mark.anyio
async def test_endpoint_paragraph_incomplete_is_an_error_not_partial_text(client):
    err = v.ParagraphVernacularError(["句数不等", "句数不等"])
    with patch("app.api.reader.get_vernacular", AsyncMock(side_effect=err)):
        resp = await client.post(
            "/api/reader/vernacular?mode=paragraph", json={"text_id": 7, "sentence": "句。", "mode": "paragraph"}
        )
    assert resp.status_code == 503  # 子类须在 STATUS_MAP 登记，否则落成 500
    assert "translation" not in resp.json()


def test_paragraph_retry_budget_fits_frontend_timeout():
    """两次尝试的超时合计必须小于前端 getVernacular 的 45 s（frontend/src/api/client.ts）。"""
    assert v.PARAGRAPH_MAX_ATTEMPTS * v.PARAGRAPH_ATTEMPT_TIMEOUT_S < 45


@pytest.mark.anyio
async def test_paragraph_attempt_uses_short_timeout():
    seen: list = []
    real = httpx.AsyncClient

    def fake_client(*a, **kw):
        seen.append(kw.get("timeout"))
        kw["transport"] = _seq_transport([GOOD3], [])
        return real(*a, **kw)

    with patch.object(v.settings, "llm_api_key", "k"), patch.object(v.httpx, "AsyncClient", fake_client):
        await v.call_llm_paragraph("m", sentences=SRC3, title="t", translator=None, before="", after="")
    assert seen == [v.PARAGRAPH_ATTEMPT_TIMEOUT_S]


@pytest.mark.anyio
async def test_paragraph_model_setting_does_not_touch_selection():
    """逐段选了更强的臂（单独设 vernacular_paragraph_model）时，划选仍用原模型。"""
    with (
        patch.object(v.settings, "vernacular_model", "deepseek-v4-flash"),
        patch.object(v.settings, "vernacular_paragraph_model", "deepseek-v4-pro"),
        patch.object(v, "call_llm", AsyncMock(return_value=("白话", False))) as sel,
        patch.object(v, "call_llm_paragraph", AsyncMock(return_value=(["甲"], False, 1))) as para,
    ):
        a = await v.get_vernacular(_db_with_text(TEXT), redis=FakeRedis(), quota_identity="ip:1", **ARGS)
        b = await v.get_vernacular(
            _db_with_text(TEXT), redis=FakeRedis(), quota_identity="ip:1", mode="paragraph", **ARGS
        )
    assert sel.await_args.args[0] == "deepseek-v4-flash" and a["model"] == "deepseek-v4-flash"
    assert para.await_args.args[0] == "deepseek-v4-pro" and b["model"] == "deepseek-v4-pro"
    assert v.resolve_model() == v.settings.vernacular_model  # 默认空 → 跟随


def test_paragraph_model_defaults_to_follow_selection():
    assert v.settings.vernacular_paragraph_model == ""


@pytest.mark.anyio
async def test_paragraph_strips_echoed_numbering_only_when_it_matches():
    echoed = json.dumps({"sentences": ["1. 六祖说：", "2、「道要靠心去悟，哪里在于坐呢。」", "3．薛简说："], "uncertain": False})
    out = await _para_call([echoed], [], SRC3)
    assert out[0] == ["六祖说：", "「道要靠心去悟，哪里在于坐呢。」", "薛简说："]
    assert v.strip_echoed_number(2, "3. 三种定业") == "3. 三种定业"  # 序号对不上：是正文里的数字，不动
