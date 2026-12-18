"""详细回答：准备阶段的多轮检索每一步都推给前端（search_step），空档发心跳。

为什么：多轮检索（deep_retrieval）要几十秒；前端 30 秒收不到任何数据就判断流（client.ts
STREAM_STALL_MS），而且读者只看到一个转圈不知道在干什么。DILAbot 会一行行列出查了什么。
普通回答不走这条路，行为与改动前完全一样。"""

import asyncio
from unittest.mock import AsyncMock, patch

import pytest

import app.services.chat as chat
from app.core.exceptions import QuotaExceededError
from tests.test_chat_stream_retrieved_event import _events, _FakeSessionmaker, _make_prepare_chat_return, _sources
from tests.test_chat_stream_truncated_event import _mock_client_from_lines, _openai_lines


async def _run(prepare, *, detail: bool):
    chunks: list[str] = []
    with patch("app.services.chat._prepare_chat", prepare), \
         patch("app.services.chat._save_messages", new_callable=AsyncMock, return_value=99), \
         patch("app.services.chat._mark_attachments_consumed", new_callable=AsyncMock), \
         patch("app.services.chat.httpx.AsyncClient", _mock_client_from_lines(_openai_lines(["答"], "stop"))):
        async for c in chat.send_message_stream(
            user_id=1, message="为什么般若不翻", sessionmaker=_FakeSessionmaker(), detail=detail,
        ):
            chunks.append(c)
    return chunks


@pytest.mark.anyio
async def test_detail_streams_each_search_step_before_the_answer(monkeypatch):
    monkeypatch.setattr(chat, "DETAIL_KEEPALIVE_S", 0.05)

    async def prepare(*args, progress=None, **kw):
        progress({"kind": "main", "n": 10})
        await asyncio.sleep(0.2)  # 一段没有新步骤的空档：要有心跳
        progress({"kind": "phrase", "q": "生善故不翻", "n": 1})
        progress({"kind": "review"})
        return _make_prepare_chat_return(_sources())

    chunks = await _run(prepare, detail=True)
    events = _events(chunks)
    steps = [e for e in events if e.get("type") == "search_step"]
    assert steps == [
        {"type": "search_step", "kind": "main", "n": 10},
        {"type": "search_step", "kind": "phrase", "q": "生善故不翻", "n": 1},
        {"type": "search_step", "kind": "review"},
    ]
    assert any(c.startswith(": keepalive") for c in chunks)
    types = [e.get("type") for e in events]
    # 检索步骤都在正文之前
    assert max(i for i, t in enumerate(types) if t == "search_step") < types.index("token") if "token" in types else True


@pytest.mark.anyio
async def test_concise_answer_does_not_take_the_progress_path():
    seen = {}

    async def prepare(*args, **kw):
        seen.update(kw)
        return _make_prepare_chat_return(_sources())

    events = _events(await _run(prepare, detail=False))
    assert "progress" not in seen
    assert not [e for e in events if e.get("type") == "search_step"]


@pytest.mark.anyio
async def test_detail_prep_error_still_reaches_the_client():
    async def prepare(*args, progress=None, **kw):
        progress({"kind": "main", "n": 3})
        raise QuotaExceededError(10)

    events = _events(await _run(prepare, detail=True))
    assert any(e.get("type") == "error" for e in events)
