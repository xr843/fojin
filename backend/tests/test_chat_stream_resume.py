"""问答流断线续传（2026-12-09）：帧按提问编号暂存，断线后凭编号从头重放并跟到结束。"""

import asyncio

import pytest

from app.api.chat import _survive_disconnect
from app.services import stream_buffer
from app.services.stream_buffer import (
    STREAM_BUFFER_TTL_S,
    StreamRecorder,
    claim_stream,
    replay_stream,
    stream_exists,
    stream_key,
)

RID = "0123456789abcdef0123456789abcdef"


class FakeRedis:
    def __init__(self):
        self.lists: dict[str, list[str]] = {}
        self.ttl: dict[str, int] = {}
        self.strings: dict[str, str] = {}
        self.fail = False

    async def rpush(self, key, *items):
        if self.fail:
            raise ConnectionError("redis down")
        self.lists.setdefault(key, []).extend(items)

    async def expire(self, key, ttl):
        self.ttl[key] = ttl

    async def set(self, key, value, nx=False, ex=None):
        if self.fail:
            raise ConnectionError("redis down")
        if nx and key in self.strings:
            return None
        self.strings[key] = value
        return True

    async def exists(self, *keys):
        return sum(k in self.lists or k in self.strings for k in keys)

    async def lrange(self, key, start, stop):
        assert stop == -1
        return [x.encode() for x in self.lists.get(key, [])[start:]]  # 真 Redis 回字节


async def _collect(agen):
    return [x async for x in agen]


@pytest.mark.asyncio
async def test_frames_are_recorded_and_replayed_in_order_until_done():
    redis = FakeRedis()
    now = [0.0]
    rec = StreamRecorder(redis, RID, clock=lambda: now[0])
    await rec.open()
    assert await stream_exists(redis, RID)  # 请求一到就占位
    for i in range(6):
        now[0] += 0.1  # 每 0.25 秒才写一次，不是逐帧写
        await rec.add(f"data: {i}\n\n")
    await rec.close()
    assert len(redis.lists[stream_key(RID)]) < 6 + 2
    assert redis.ttl[stream_key(RID)] == STREAM_BUFFER_TTL_S
    assert "".join(await _collect(replay_stream(redis, RID))) == "".join(f"data: {i}\n\n" for i in range(6))


@pytest.mark.asyncio
async def test_replay_follows_a_generation_still_in_progress():
    redis = FakeRedis()
    rec = StreamRecorder(redis, RID, clock=lambda: 0.0)
    await rec.open()
    got: list[str] = []

    async def reader():
        async for x in replay_stream(redis, RID, sleep=lambda _s: asyncio.sleep(0.002)):
            got.append(x)

    task = asyncio.create_task(reader())
    await redis.rpush(stream_key(RID), "data: a\n\n")
    await asyncio.sleep(0.01)
    assert got == ["data: a\n\n"] and not task.done()  # 还没结束，等着后面的帧
    await redis.rpush(stream_key(RID), "data: b\n\n")
    await rec.close()
    await asyncio.wait_for(task, 1)
    assert got == ["data: a\n\n", "data: b\n\n"]


@pytest.mark.asyncio
async def test_replay_gives_up_when_generation_task_is_gone_and_sends_keepalives_meanwhile():
    redis = FakeRedis()
    await StreamRecorder(redis, RID).open()  # 占了位但再没写过（部署重启把生成任务掐了）

    async def no_sleep(_s):
        return None

    out = await _collect(replay_stream(redis, RID, sleep=no_sleep, idle_limit_s=25))
    assert out and set(out) == {": keepalive\n\n"}  # 期间发心跳（两层 nginx 120 秒读超时），然后正常结束


@pytest.mark.asyncio
async def test_unknown_request_id_is_distinguishable_from_in_progress():
    assert not await stream_exists(FakeRedis(), RID)
    assert not await stream_exists(None, RID)


@pytest.mark.asyncio
async def test_redis_failure_never_breaks_the_answer_and_no_id_means_no_writes():
    redis = FakeRedis()
    redis.fail = True

    async def fake_stream():
        for i in range(3):
            yield f"data: {i}\n\n"

    rec = StreamRecorder(redis, RID)
    assert await _collect(_survive_disconnect(fake_stream(), rec)) == [f"data: {i}\n\n" for i in range(3)]

    redis2 = FakeRedis()
    assert await _collect(_survive_disconnect(fake_stream(), StreamRecorder(redis2, None))) == [f"data: {i}\n\n" for i in range(3)]
    assert redis2.lists == {}


@pytest.mark.asyncio
async def test_browser_disconnect_mid_answer_then_resume_gets_the_whole_answer():
    """端到端：浏览器收到一半断开（响应被取消），生成照常跑完；凭编号续传拿到完整回答。"""
    redis = FakeRedis()

    async def fake_stream():
        yield "data: 1\n\n"
        await asyncio.sleep(0.05)
        yield "data: 2\n\n"
        await asyncio.sleep(0.05)
        yield "data: done\n\n"

    got = []

    async def consume():
        async for chunk in _survive_disconnect(fake_stream(), StreamRecorder(redis, RID)):
            got.append(chunk)

    consumer = asyncio.create_task(consume())
    await asyncio.sleep(0.02)
    consumer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await consumer
    assert got == ["data: 1\n\n"]
    resumed = await asyncio.wait_for(_collect(replay_stream(redis, RID, sleep=lambda _s: asyncio.sleep(0.01))), 2)
    assert "".join(resumed) == "data: 1\n\ndata: 2\n\ndata: done\n\n"


@pytest.mark.asyncio
async def test_resume_endpoint_tells_unknown_from_unavailable_and_replays():
    """接口约定：没见过=404 且 detail 固定（浏览器据此自动重发）；查不了=503（不许重发）；见过=重放。"""
    import httpx
    from fastapi import FastAPI

    from app.api import chat as chat_api

    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api")
    redis = FakeRedis()
    app.state.redis = redis
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as client:
        r = await client.get(f"/api/chat/stream/resume/{RID}")
        assert (r.status_code, r.json()["detail"]) == (404, "unknown request")

        rec = StreamRecorder(redis, RID)
        await rec.open()
        await rec.add('data: {"type": "token", "content": "字"}\n\n')
        await rec.close()
        r = await client.get(f"/api/chat/stream/resume/{RID}")
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
        assert r.text == 'data: {"type": "token", "content": "字"}\n\n'

        assert (await client.get("/api/chat/stream/resume/not-a-valid-id")).status_code == 422

        app.state.redis = None
        assert (await client.get(f"/api/chat/stream/resume/{RID}")).status_code == 503


@pytest.mark.asyncio
async def test_claim_lets_only_the_first_arrival_of_a_request_id_generate():
    redis = FakeRedis()
    assert await claim_stream(redis, RID) is True
    assert await stream_exists(redis, RID)  # 入口一占位就算「见过」，不用等第一帧
    assert await claim_stream(redis, RID) is False
    # 查不了时照常生成（此时续传接口回 503，浏览器不会重发，不会重复）
    assert await claim_stream(None, RID) is True
    assert await claim_stream(redis, None) is True
    broken = FakeRedis()
    broken.fail = True
    assert await claim_stream(broken, RID) is True


@pytest.mark.asyncio
async def test_hung_redis_does_not_stall_the_answer(monkeypatch):
    monkeypatch.setattr(stream_buffer, "WRITE_TIMEOUT_S", 0.05)

    class HungRedis(FakeRedis):
        async def rpush(self, key, *items):
            await asyncio.sleep(30)

    async def fake_stream():
        for i in range(3):
            yield f"data: {i}\n\n"

    out = await asyncio.wait_for(_collect(_survive_disconnect(fake_stream(), StreamRecorder(HungRedis(), RID))), 2)
    assert out == [f"data: {i}\n\n" for i in range(3)]


@pytest.mark.asyncio
async def test_duplicate_post_with_same_request_id_replays_instead_of_generating_twice(monkeypatch):
    """浏览器自动重发撞上仍在生成的第一次：第二个 POST 拿到第一次的流，生成只跑一遍。"""
    import httpx
    from fastapi import FastAPI

    from app.api import chat as chat_api

    calls = []

    async def fake_send_message_stream(*_a, **kw):
        calls.append(kw.get("guest_result_id"))
        yield 'data: {"type": "token", "content": "一"}\n\n'
        await asyncio.sleep(0.05)
        yield 'data: {"type": "done"}\n\n'

    monkeypatch.setattr(chat_api, "send_message_stream", fake_send_message_stream)
    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api")
    app.state.redis = FakeRedis()
    body = {"message": "五蕴是什么", "client_request_id": RID}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as client:
        first, second = await asyncio.gather(
            client.post("/api/chat/stream", json=body), client.post("/api/chat/stream", json=body)
        )
    assert calls == [RID]
    expected = 'data: {"type": "token", "content": "一"}\n\ndata: {"type": "done"}\n\n'
    assert first.text == expected and second.text == expected
