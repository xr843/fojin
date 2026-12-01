"""问答流在浏览器断开后仍在服务器上跑完（2026-12-01：断开即取消，断线找回永远取不到）。"""

import asyncio

import pytest

from app.api.chat import _DETACHED_STREAMS, _survive_disconnect


@pytest.mark.asyncio
async def test_generation_finishes_after_consumer_is_cancelled():
    saved = []

    async def fake_stream():
        yield "data: 1\n\n"
        await asyncio.sleep(0.05)
        yield "data: 2\n\n"
        await asyncio.sleep(0.05)
        saved.append("落库")  # 真实生成器在流末尾落库 / 写游客结果
        yield "data: done\n\n"

    got = []

    async def consume():
        async for chunk in _survive_disconnect(fake_stream()):
            got.append(chunk)

    consumer = asyncio.create_task(consume())
    await asyncio.sleep(0.02)
    consumer.cancel()  # 浏览器断开：StreamingResponse 取消响应生成器
    with pytest.raises(asyncio.CancelledError):
        await consumer
    assert got == ["data: 1\n\n"]
    for _ in range(50):
        if saved:
            break
        await asyncio.sleep(0.02)
    assert saved == ["落库"]
    await asyncio.sleep(0.01)
    assert not _DETACHED_STREAMS


@pytest.mark.asyncio
async def test_normal_consumption_yields_everything_in_order():
    async def fake_stream():
        for i in range(5):
            yield f"data: {i}\n\n"

    assert [c async for c in _survive_disconnect(fake_stream())] == [f"data: {i}\n\n" for i in range(5)]
