"""「详细回答」的多步检索：先让模型列出要查的子问题，再逐条检索、合并。

为什么（2026-12-03 DILAbot 同题对比，异家判官两位）：佛津详细回答 17 题输 2:15 / 5:12。
判官挑出的错多是**一次检索只用原问题**造成的：问玄奘西行背景，检索没调出《慈恩传》，
模型凭记忆写「十一岁出家」；问中观与唯识，没调出《中论》，把天台三谛当成中观；问念佛
只调出明清文献。DILAbot 是一个会多次调工具的 agent，它会分头去查人物、经论、辞典。

做法（不引入 agent 循环，保持一次作答）：
1. 规划：同一个模型、关思考、温度 0，给 2–4 条子查询（人名 / 经论名 / 术语 + 要查的事）。
   与主检索并行，不增加串行等待；失败或超时就当没有子查询，照旧作答。
2. 每条子查询检索 3 段（跳过主检索已有的卷，补读前后文；各用独立会话并行），合进 sources 与上下文。
   sources 一并下发：引文护栏按 sources 核对出处，子查询调出的经也要能被正确引用。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable

from sqlalchemy.ext.asyncio import AsyncSession

from app.database import async_session
from app.services.rag_retrieval import retrieve_rag_context

logger = logging.getLogger(__name__)

MAIN_CHUNKS = 10
EXPAND_CHARS = 300
SUBQUERY_CHUNKS = 3
MAX_SUBQUERIES = 4
# 准备阶段不发数据，前端 30 秒无数据判断流（client.ts STREAM_STALL_MS）：规划 + 一轮并行子检索要留在这之内
PLAN_TIMEOUT_S = 12
SUBQUERY_TIMEOUT_S = 12

PLAN_PROMPT = (
    "你是佛学文献检索助手。为了全面、准确地回答用户的问题，列出 2–4 条要到汉文大藏经与佛学辞典里检索的子查询。\n"
    "要求：每条是一个短句，含具体的人名、经论名、术语或事件，各条覆盖问题的不同方面；"
    "优先指向根本经论（经、律、论本身）与一手史料（如僧传、行记），而不是后世通俗著作；"
    "问题涉及不同宗派或学说比较时，每一方各给一条。\n"
    '只输出一个 JSON 数组，例如 ["玄奘 出家 年岁 大慈恩寺三藏法师传", "中论 二谛 世俗谛 第一义谛"]，不要解释。'
)

_JSON_ARRAY_RE = re.compile(r"\[.*\]", re.S)


def parse_subqueries(raw: str, question: str) -> list[str]:
    """Model output → up to MAX_SUBQUERIES distinct short queries (never the question itself)."""
    m = _JSON_ARRAY_RE.search(raw or "")
    if not m:
        return []
    try:
        items = json.loads(m.group(0))
    except ValueError:
        return []
    out: list[str] = []
    for it in items if isinstance(items, list) else []:
        q = str(it).strip()
        if 2 <= len(q) <= 60 and q != question.strip() and q not in out:
            out.append(q)
    return out[:MAX_SUBQUERIES]


LlmCall = Callable[[list[dict], int], Awaitable[str]]


async def plan_subqueries(question: str, llm_call: LlmCall, prev_query: str | None = None) -> list[str]:
    # 追问（「他为什么要西行？」）要连上一问一起给，否则子查询不知道「他」是谁
    user = f"上一问：{prev_query[:200]}\n本问：{question[:500]}" if prev_query else question[:500]
    messages = [{"role": "system", "content": PLAN_PROMPT}, {"role": "user", "content": user}]
    try:
        raw = await asyncio.wait_for(llm_call(messages, 300), timeout=PLAN_TIMEOUT_S)
    except Exception:
        logger.warning("detail planner failed; answering with main retrieval only", exc_info=True)
        return []
    subs = parse_subqueries(raw, question)
    logger.info("detail planner: %d subqueries %s", len(subs), subs)
    return subs


async def retrieve_detail_context(
    db: AsyncSession,
    question: str,
    *,
    llm_call: LlmCall | None,
    prev_query: str | None = None,
    named_works: list[str] | None = None,
) -> tuple[list, str]:
    """(sources, context_text) for a detailed answer: main retrieval + per-subquery retrieval."""
    plan_task = asyncio.create_task(plan_subqueries(question, llm_call, prev_query)) if llm_call else None
    try:
        sources, context = await retrieve_rag_context(
            db, question, prev_query=prev_query, named_works=named_works,
            max_chunks=MAIN_CHUNKS, expand_chars=EXPAND_CHARS,
        )
    except BaseException:
        if plan_task:
            plan_task.cancel()
        raise
    subs = await plan_task if plan_task else []
    if not subs:
        return sources, context
    seen = frozenset((s.text_id, s.juan_num) for s in sources)

    # 每条子查询的全库检索自己还会开约 4 个会话；限 2 条同时跑，免得两个详细回答叠在一起挤满连接池
    gate = asyncio.Semaphore(2)

    async def one(sq: str):
        # 各用独立会话并行：串行 4 轮检索会让准备阶段超过前端 30 秒断流线；而且检索内部出错会
        # rollback 它所在的会话——用主会话会连带回滚这次提问已 flush 未提交的额度扣减。
        try:
            async with gate, async_session() as sub_db:
                return sq, await asyncio.wait_for(
                    retrieve_rag_context(
                        sub_db, sq, max_chunks=SUBQUERY_CHUNKS, expand_chars=EXPAND_CHARS,
                        exclude_juans=seen, chunks_only=True,
                    ),
                    timeout=SUBQUERY_TIMEOUT_S,
                )
        except Exception:
            logger.warning("detail subquery retrieval failed (%r)", sq, exc_info=True)
            return sq, None

    extra_blocks: list[str] = []
    taken = set(seen)
    for sq, got in await asyncio.gather(*(one(sq) for sq in subs)):
        if not got:
            continue
        sub_sources, sub_ctx = got
        # 并行的几条子查询之间可能撞同一卷：只留第一次出现的出处（上下文块重复一次无害）
        new_sources = [x for x in sub_sources if (x.text_id, x.juan_num) not in taken]
        if not new_sources:
            continue
        taken |= {(x.text_id, x.juan_num) for x in new_sources}
        sources = [*sources, *new_sources]
        extra_blocks.append(f"[检索子问题：{sq}]\n{sub_ctx}")
    if extra_blocks:
        context = context + "\n\n" + "\n\n".join(extra_blocks)
    return sources, context
