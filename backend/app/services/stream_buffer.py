"""问答流断线续传：回答生成时把已发出的 SSE 帧按提问编号暂存在 Redis，断线后凭编号接着收。

为什么（2026-12-09 实测，12-01 以来 51 次断流只找回 31 次）：原来的找回是「等整条回答写完，再回库
按问题原文去找」。三种情况找不回来——
- 带附件的提问：存库的是「附件正文＋问题」，和读者打的字对不上（回答存好后浏览器来取了 8 次，
  次次取到、次次没认出来）；
- 请求根本没到服务器（提问 3 秒就断、服务器无此请求）：页面空等 3 分钟才报失败；
- 等待期间读者只看到「连接中断」，要等整条写完才有字。

做法：浏览器每次提问带一个 128 位随机编号（``client_request_id``，游客找回早就在用）。生成任务把发给
浏览器的每一帧同时追加到 ``chat:stream:{编号}``；续传接口从头重放这些帧并跟到结束。编号没见过就是
请求没到，浏览器可以立刻重发。只存 10 分钟，不进数据库；Redis 出错只记日志，绝不影响正常回答。
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable

logger = logging.getLogger(__name__)

STREAM_BUFFER_TTL_S = 600
# 攒够这么久才写一次 Redis：模型吐字时每秒几十帧，逐帧写是几千次往返
FLUSH_INTERVAL_S = 0.25
# 列表里的结束标记（真实帧都是 "data: …" / ": keepalive"，不会撞上）
_DONE = "\x00done"
# 续传时列表多久没有新内容就放弃（生成任务被部署重启掐掉时不会写结束标记）。
# 推理模型思考期间每 25 秒至少有一帧心跳，150 秒没动静就是任务没了。
REPLAY_IDLE_LIMIT_S = 150
REPLAY_POLL_S = 0.3
REPLAY_KEEPALIVE_S = 10


def stream_key(request_id: str) -> str:
    return f"chat:stream:{request_id}"


def _text(item) -> str:
    return item.decode() if isinstance(item, bytes) else item


class StreamRecorder:
    """把一次回答的 SSE 帧追加进 Redis。没有 Redis / 没有编号时所有方法都是空操作。"""

    def __init__(self, redis, request_id: str | None, clock: Callable[[], float] = time.monotonic):
        self._redis = redis if request_id else None
        self._key = stream_key(request_id) if request_id else ""
        self._clock = clock
        self._buf: list[str] = []
        self._last_flush = clock()

    async def _push(self, *items: str) -> None:
        if self._redis is None:
            return
        try:
            await self._redis.rpush(self._key, *items)
            await self._redis.expire(self._key, STREAM_BUFFER_TTL_S)
        except Exception as exc:  # 续传只是退路：出一次错就停用，别拖慢或打断回答
            logger.warning("stream buffer write failed, resume disabled for this answer: %s", exc)
            self._redis = None

    async def open(self) -> None:
        """请求一到就占位：续传接口据此区分「还在生成」和「服务器没收到这次提问」。"""
        await self._push("")

    async def add(self, chunk: str | bytes) -> None:
        if self._redis is None:
            return
        self._buf.append(_text(chunk))
        if self._clock() - self._last_flush >= FLUSH_INTERVAL_S:
            await self._flush()

    async def _flush(self) -> None:
        self._last_flush = self._clock()
        if self._buf:
            batch, self._buf = "".join(self._buf), []
            await self._push(batch)

    async def close(self) -> None:
        if self._redis is None:
            return
        batch, self._buf = "".join(self._buf), []
        await self._push(*([batch] if batch else []), _DONE)


async def stream_exists(redis, request_id: str) -> bool:
    if redis is None:
        return False
    return bool(await redis.exists(stream_key(request_id)))


async def replay_stream(
    redis,
    request_id: str,
    *,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    idle_limit_s: float = REPLAY_IDLE_LIMIT_S,
) -> AsyncIterator[str]:
    """从头重放已暂存的帧，并跟着生成任务直到结束标记。

    浏览器在续传开始时会清掉已显示的半截回答、按重放重新填（重放是一口气发完的，看上去是「字一下子
    回来，然后接着往下写」）。不做「从第 N 帧接着发」：浏览器不知道自己收到了第几批，算错一位就丢字。
    """
    key = stream_key(request_id)
    idx = 0
    idle = 0.0
    since_keepalive = 0.0
    while True:
        items = await redis.lrange(key, idx, -1)
        if items:
            idx += len(items)
            idle = since_keepalive = 0.0
            for raw in items:
                item = _text(raw)
                if item == _DONE:
                    return
                if item:
                    yield item
            continue
        await sleep(REPLAY_POLL_S)
        idle += REPLAY_POLL_S
        since_keepalive += REPLAY_POLL_S
        if idle >= idle_limit_s:
            logger.warning("stream replay gave up after %.0fs idle (generation task gone?)", idle)
            return
        if since_keepalive >= REPLAY_KEEPALIVE_S:
            since_keepalive = 0.0
            yield ": keepalive\n\n"
