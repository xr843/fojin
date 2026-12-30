import asyncio
import json
import logging
import time as _time
from datetime import UTC, datetime

import httpx
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.deps import resolve_optional_user
from app.core.elasticsearch import get_es
from app.core.exceptions import (
    AccessDeniedError,
    QuotaExceededError,
    ServiceError,
    ValidationError,
)
from app.core.url_security import (
    create_pinned_https_transport,
    ensure_public_https_url_resolves,
)
from app.database import async_session
from app.models.chat import ChatAttachment, ChatMessage, ChatSession
from app.models.user import User
from app.schemas.chat import ChatResponse, ChatSource
from app.services.chat_quota import (  # noqa: F401
    FREE_DAILY_LIMIT_ANONYMOUS,
    FREE_DAILY_LIMIT_USER,
    _anon_quota_key,
    _check_anonymous_quota,
    _check_daily_quota,
    _validate_message,
    get_anonymous_quota_used,
)
from app.services.chat_sessions import (  # noqa: F401
    _resolve_session,
    create_session,
    delete_session,
    get_history,
    get_history_paginated,
    get_session,
    get_session_for_user,
    list_sessions,
    update_message_feedback,
    update_session,
)
from app.services.chat_trust import AnswerTiming, build_trust_status, persist_answer_diagnostic
from app.services.citation_guard import enforce_citation_whitelist, log_mutations
from app.services.citation_rescue import rescue_candidates, rescue_unretrieved_citations
from app.services.daily_metrics import ANONYMOUS_MESSAGES, increment_daily_metric
from app.services.deep_retrieval import retrieve_detail_context
from app.services.guest_result import note_early_end, stash_guest_result

# Moved to app.services.hot_questions in the P1-3 split; re-imported here so
# `from app.services.chat import get_hot_questions` (api layer) and
# patch("app.services.chat.<name>") in tests keep working unchanged.
from app.services.hot_questions import (  # noqa: F401
    DEFAULT_HOT_QUESTIONS,
    HOT_QUESTION_CATEGORIES,
    get_hot_question_prompt,
    get_hot_questions,
    get_random_hot_questions,
)
from app.services.llm_client import (  # noqa: F401
    ANTHROPIC_API_VERSION,
    PROVIDER_DEFAULT_MODELS,
    PROVIDER_URLS,
    _build_anthropic_body,
    _build_anthropic_headers,
    _byok_error_message,
    _convert_messages_for_anthropic,
    _detect_model_from_url,
    _is_anthropic,
    _is_reasoning_model,
    _platform_provider_matches,
    _resolve_fallback_llm_config,
    _resolve_llm_config,
    _resolve_with_model_override,
    _with_reasoning_headroom,
    configured_thinking_params,
    openai_temperature_kwargs,
    read_error_body,
    thinking_params,
)
from app.services.llm_cost import record_llm_cost
from app.services.master_profiles import get_master
from app.services.named_works import extract_named_works
from app.services.prompt_builder import (  # noqa: F401
    _FAILED_ANSWER_PREFIXES,
    _build_llm_messages,
    _build_reader_context_prompt,
    _build_reader_data_block,
    _classify_and_enhance_prompt,
    _estimate_tokens,
    _is_failed_answer,
    _is_meta_question,
    _strip_followup_suggestions,
    card_llm_message,
)
from app.services.quote_fulljuan import load_full_juan_check
from app.services.quote_verifier import juans_to_recheck, log_quote_mutations, verify_quoted_content
from app.services.rag_retrieval import retrieve_rag_context
from app.services.study_memory import build_study_memory, render_memory_block
from app.services.work_stats import lookup_work_stats

logger = logging.getLogger(__name__)


# SSE keepalive cadence during LLM streaming. Sized for the tightest
# documented idle-cut on the path: Cloudflare free-plan edge ≈100s,
# nginx ``proxy_read_timeout`` 120s. 25s gives ~4× headroom on both,
# while staying quiet enough that a fast-streaming model rarely emits
# a heartbeat at all. Comment-style SSE (``:\n\n``) is ignored by
# browsers per spec, so this is invisible to the frontend consumer.
LLM_STREAM_HEARTBEAT_INTERVAL_S = 25.0

# 详细回答准备阶段（多轮检索，见 deep_retrieval）的心跳：前端 30 秒收不到任何数据就判断流
# （client.ts STREAM_STALL_MS），任何字节都会重置那个计时，所以 8 秒没有新的检索步骤就发一行注释。
DETAIL_KEEPALIVE_S = 8.0


def _sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

# 推理进度事件的最小间隔。推理模型可产出数千 token 的 reasoning_content，逐块
# 转发等于把 SSE 流量放大数倍；聚合后一帧带一段文本，量级与正文相当。
# 0.25s（原 1.0s）：前端打字机以帧为节拍吐字，1 秒一帧的输入让追赶步进忽快
# 忽慢；0.25s 一帧约 10-20 字，吐字近匀速。帧头开销 ~70 B × 4 帧/秒，三分钟
# 的重推理也只多 ~50 KB，相对正文可忽略。
REASONING_EMIT_INTERVAL_S = 0.25

# 单个 reasoning 帧携带文本的上限，超出时**保尾弃头**。上游可能在一次网络读里
# 灌进上千字（重推理模型的常态），不封顶等于把单帧放大几十倍；而显示端要的是
# 「正在想什么」的活窗 —— 最新的想法在尾部。
#
# 为什么现在发文本了（2026-08-13，推翻同日更早「只发字数」的决定）：削推理档位
# 换速度已被 90 题 eval 证否（low 档逐字保真度 −12.9pp），等待的 30-180 秒是买
# 质量的钱、砍不掉，能改的只有等待的感受。护栏不变：文本只进前端**等待区**并
# 带「非回答」标签，正文一到整块销毁；此处它绝不写进 full_answer（见下方消费
# 循环的白名单注释），所以答案真实性的不变式原样成立。
REASONING_TEXT_FRAME_MAX_CHARS = 2000

# Fixed backoff before a single same-provider retry of a transient
# pre-first-token stream failure (see _stream_attempt). Kept short: the goal
# is to ride out a one-off blip (connection reset, upstream 5xx/429/timeout),
# not to wait out a sustained outage — that's what the platform fallback is
# for. No jitter: a per-request single retry doesn't need thundering-herd
# spread, and this module avoids time.monotonic-based randomness in the hot
# path.
LLM_STREAM_RETRY_BACKOFF_S = 0.5

# 每个 error 帧带一个稳定的机器可读 code。前端把它原样送进 Umami 的
# chat_stream_error 埋点 —— 断流率的分子这才分得开「配额用完」「上游超时」
# 「空回复」这些完全不同的成因。
#
# 为什么不直接把 message 送去分析：message 是给人看的中文长句，一次文案润色
# 就会把历史数据劈成两个桶；而且 message 由 str(exc) 拼出来，可能把上游返回
# 的内容带进分析库。code 是白名单，两个问题都没有。
def _error_frame(message: str, code: str) -> str:
    """SSE error frame. ``code`` must come from the fixed set below, not free text."""
    return (
        "data: "
        + json.dumps({"type": "error", "message": message, "code": code}, ensure_ascii=False)
        + "\n\n"
    )


# 准备阶段的应用级拒绝 → code。异常类名是稳定的，而 str(exc) 不是。
_PREP_ERROR_CODES = {
    "QuotaExceededError": "quota",
    "ValidationError": "validation",
    "AccessDeniedError": "access_denied",
    "ServiceError": "service",
}

# Provider → base URL mapping (most are OpenAI-compatible; Anthropic uses its own format)


async def _record_anonymous_message(sessionmaker, answer: str) -> None:
    """游客（无会话）成功答案的日计数 +1。

    内容刻意不落库（隐私——无账号即无删除入口），但管理面板的每日消息数
    只数 chat_messages 会漏掉全部游客流量，这里只记"数"。口径与登录侧
    对齐：失败/空答不计。计数失败绝不能影响用户——他已经拿到答案了。
    """
    if _is_failed_answer(answer):
        return
    try:
        async with sessionmaker() as db_cnt:
            await increment_daily_metric(db_cnt, ANONYMOUS_MESSAGES)
            await db_cnt.commit()
    except Exception:
        logger.exception("chat/stream anonymous daily-count failed")


async def _build_llm_http_client(
    api_url: str,
    provider: str,
    timeout: float,
) -> httpx.AsyncClient:
    if provider == "custom":
        transport = await create_pinned_https_transport(
            api_url,
            label="自定义 API 地址",
        )
        return httpx.AsyncClient(timeout=timeout, transport=transport)
    return httpx.AsyncClient(timeout=timeout)



def _master_scope_text_ids(master) -> list[int] | None:  # type: ignore[no-untyped-def]
    """Build the ``scope_text_ids`` value retrieve_rag_context expects.

    Asymmetric three-state contract — see also
    ``app/services/precise_retrieval.try_precise_text_retrieval`` and
    ``app/services/embedding.similarity_search`` for the consumer side:

    - ``master is None`` → return ``None``: no scope, full-corpus RAG.
    - ``master.fojin_text_ids == []`` → return ``[]``: master has no
      indexed corpus (Ajahn Chah, Hsing Yun, Yin Shun, Gampopa). The
      empty list is *deliberately preserved* — downstream
      ``similarity_search`` treats it as falsy and so leaves the
      vector path unfiltered (full-corpus RAG, the design intent),
      while ``try_precise_text_retrieval`` rejects every text_id
      against ``not in []`` and so disables precise retrieval. This
      asymmetry is the whole point: vector RAG runs across all texts
      because the master has no indexed corpus to scope against, but
      the precise short-circuit must NOT serve a 《大乘经》第N卷 query
      under a Theravada master and leak that text's chunk_text into
      the LLM's context.
    - ``master.fojin_text_ids == [ids…]`` → return the list: scoped
      vector + precise retrieval to those text_ids.

    Production trace 2026-05-07 (msg 4437): the previous
    falsy-coalesce ``master.fojin_text_ids if master and
    master.fojin_text_ids else None`` collapsed empty list → None,
    silently bypassing the precise scope check and serving 楞严经 to
    Ajahn Chah master mode. Only the persona prompt's prose refusal
    hid the breach from the user. Don't reintroduce ``or None``.
    """
    if master is None:
        return None
    return master.fojin_text_ids



async def _get_text_title(db: AsyncSession, text_id: int) -> str | None:
    """Get the Chinese title of a text by ID."""
    from app.models.text import BuddhistText
    result = await db.execute(select(BuddhistText.title_zh).where(BuddhistText.id == text_id))
    return result.scalar_one_or_none()







def _last_exchange_ids(history: list) -> set[int]:
    """本会话最后一轮问答的 id：最后一条 assistant + 它之前最近的一条 user。

    按 id 而不是 created_at 判先后 —— 一轮问答的两行是同一次提交写入的，时间戳
    可能相同，靠它排序会把 user/assistant 的先后弄反。还没有任何回答时返回空集。
    """
    by_id = sorted(history, key=lambda m: m.id)
    for i in range(len(by_id) - 1, -1, -1):
        if by_id[i].role != "assistant":
            continue
        ids = {by_id[i].id}
        for j in range(i - 1, -1, -1):
            if by_id[j].role == "user":
                ids.add(by_id[j].id)
                break
        return ids
    return set()


def _history_for_context(history: list, regenerate: bool) -> list:
    """「重新生成」时把最后一轮从 LLM 上下文里去掉：带着上一个（不满意的）答案，
    模型多半照抄。"""
    if not regenerate:
        return history
    drop = _last_exchange_ids(history)
    return [m for m in history if m.id not in drop]


async def _delete_last_exchange(db: AsyncSession, session_id: int) -> None:
    """删掉最后一轮问答的两行。不 commit —— 与随后 _save_messages 的写入同一事务，
    新答案没存成，旧的也不会丢。子表（反馈、诊断）靠外键 ON DELETE CASCADE。"""
    ids = _last_exchange_ids(await get_history(db, session_id))
    if ids:
        await db.execute(
            delete(ChatMessage).where(
                ChatMessage.id.in_(ids), ChatMessage.session_id == session_id,
            )
        )


async def _save_messages(
    db: AsyncSession, session_id: int, message: str, answer: str, sources: list[ChatSource]
) -> int | None:
    """Persist user + assistant messages and return the assistant message's id.

    The id lets the streaming caller emit a `message_id` SSE event so the
    frontend can attach the feedback / share buttons to the real
    chat_messages row instead of the local `Date.now()` placeholder it
    used while streaming. Returns None when the message cannot be
    persisted (defensive — current callers always supply a session)."""
    # Don't persist failed/empty generations — neither the user turn nor the
    # error reply. The user saw the error live via the stream/response; saving
    # it would leave a junk turn in history and poison the answer-quality data.
    if _is_failed_answer(answer):
        return None
    user_msg = ChatMessage(session_id=session_id, role="user", content=message)
    assistant_msg = ChatMessage(
        session_id=session_id,
        role="assistant",
        content=_strip_followup_suggestions(answer),
        sources=[s.model_dump() for s in sources] if sources else None,
    )
    db.add(user_msg)
    db.add(assistant_msg)
    await db.commit()
    await db.refresh(assistant_msg)
    return assistant_msg.id


def _thinking_params_for_request(
    model: str, *, message: str, master_id: str | None, text_id: int | None,
) -> dict:
    """按请求形态选思考档：meta 问题直接关，其余走配置档。

    meta 问题（你是谁 / 你好 / hello …，判定与 _prepare_chat 的跳过 RAG 分支
    完全同一条）不检索、META_INTRO_PROMPT 明令禁止引用 —— 没有任何引文保真度
    可损失，而上游默认档会为一句自我介绍跑几十秒推理。生产会话列表里这类
    问题占比可观（游客首次试探几乎都是它），关掉思考等于把这批请求从
    30-180s 拉回几秒，且质量无从受损。
    """
    if _is_meta_question(message) and not master_id and not text_id:
        return thinking_params(model, "off")
    return configured_thinking_params(model)


def _uses_detail_retrieval(detail: bool, master, scope_text_ids: list[int] | None) -> bool:
    """Full-canon detail answers only. A master persona's scope may be [] (no corpus
    yet), which still disables precise fascicle retrieval; the detail path passes no
    scope, so it must never handle master personas."""
    return bool(detail) and master is None and scope_text_ids is None


def _detail_loop_model(is_byok: bool) -> str:
    """详细回答追查那几步换用的模型；自带 Key 的读者一律用他自己选的模型——他的服务商未必有
    平台这个模型名，而且他的提问本来就只该发给他自己选的服务商。"""
    return "" if is_byok else settings.detail_loop_model


def _short_llm_call(api_url: str, api_key: str, model: str, provider: str | None):
    """A ``(messages, max_tokens) -> text`` closure for short auxiliary calls
    (the detail-answer planner): same endpoint and transport as the answer,
    thinking off, temperature 0."""

    async def call(messages: list[dict], max_tokens: int) -> str:
        async with await _build_llm_http_client(api_url, provider, 30) as client:
            if _is_anthropic(api_url, provider):
                body = _build_anthropic_body(
                    model, messages, temperature=0, max_tokens=_with_reasoning_headroom(model, max_tokens)
                )
                resp = await client.post(f"{api_url}/messages", headers=_build_anthropic_headers(api_key), json=body)
                resp.raise_for_status()
                return resp.json()["content"][0]["text"]
            resp = await client.post(
                f"{api_url}/chat/completions",
                headers={"Authorization": f"Bearer {api_key}"},
                json={"model": model, "messages": messages,
                      **openai_temperature_kwargs(provider, api_url, 0),
                      "max_tokens": _with_reasoning_headroom(model, max_tokens),
                      **thinking_params(model, "off")},
            )
            resp.raise_for_status()
            return resp.json()["choices"][0]["message"]["content"] or ""

    return call


async def _generate_session_title(
    api_url: str, api_key: str, model: str, message: str, answer: str,
    *, provider: str | None = None,
) -> str | None:
    """Ask LLM to generate a short session title (5-10 chars). Returns None on failure."""
    messages = [
        {"role": "system", "content": "用5-10个中文字概括以下对话的主题，只输出标题，不要标点符号。"},
        {"role": "user", "content": f"用户问：{message[:100]}\n回答：{answer[:200]}"},
    ]
    try:
        # Route through the shared client builder so a BYOK "custom" endpoint
        # gets the same IP-pinned, rebinding-proof transport as the main chat
        # path — a bare client here would re-resolve DNS and reopen SSRF.
        async with await _build_llm_http_client(api_url, provider, 10) as client:
            if _is_anthropic(api_url, provider):
                body = _build_anthropic_body(model, messages, temperature=0.3, max_tokens=_with_reasoning_headroom(model, 64))
                resp = await client.post(f"{api_url}/messages", headers=_build_anthropic_headers(api_key), json=body)
                resp.raise_for_status()
                title = resp.json()["content"][0]["text"].strip().strip("\"'《》")
            else:
                resp = await client.post(
                    f"{api_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json={"model": model, "messages": messages,
                          **openai_temperature_kwargs(provider, api_url, 0.3),
                          "max_tokens": _with_reasoning_headroom(model, 64),
                          # 标题一律关思考：给一个 5-10 字的标题跑上游默认的最高档
                          # 推理是纯等待（实测同档位在正式问答上要 77-188 秒），而
                          # 标题不进答案，关掉没有质量风险。留着 max_tokens 的推理
                          # 额度是因为「关不掉的模型」仍要防 #1095 那种推理饿死正文。
                          **thinking_params(model, "off")},
                )
                resp.raise_for_status()
                title = resp.json()["choices"][0]["message"]["content"].strip().strip("\"'《》")
            return title[:30] if title else None
    except Exception:
        logger.debug("Failed to generate session title, keeping default")
        return None


async def _load_and_render_attachments(
    db: AsyncSession,
    attachment_ids: list[int] | None,
    user_id: int | None,
) -> tuple[str, list[ChatAttachment]]:
    """Fetch ChatAttachment rows for the request and render them as a
    single text block prepended to the user's message.

    Ownership rules (see schemas/chat.py docstring on ``attachment_ids``):
    - logged-in user: rows where ``user_id`` matches OR is NULL (anon
      uploads are public-by-design — chat attachment uploads don't have
      an owner-binding step yet, so anyone with the id may consume).
    - anonymous user: only rows where ``user_id IS NULL``.

    Returns the rendered prefix (empty string if nothing to attach) and
    the list of attachment rows that survived the ownership filter,
    so the caller can mark them ``consumed_at`` after a successful
    LLM call.
    """
    if not attachment_ids:
        return "", []

    # Deduplicate while preserving caller order so the prompt is
    # deterministic. dict.fromkeys is the canonical idiom.
    ordered_ids = list(dict.fromkeys(attachment_ids))

    # consumed_at IS NULL makes attachments single-use: once an upload
    # has been folded into a chat message, its content can't be replayed
    # by a different caller guessing the (sequential, autoincrement) id.
    # This is the actual mitigation against anonymous-upload enumeration —
    # the user_id IS NULL allowance below is otherwise public-by-design.
    stmt = select(ChatAttachment).where(
        ChatAttachment.id.in_(ordered_ids),
        ChatAttachment.consumed_at.is_(None),
    )
    if user_id is None:
        stmt = stmt.where(ChatAttachment.user_id.is_(None))
    else:
        stmt = stmt.where(
            (ChatAttachment.user_id == user_id) | (ChatAttachment.user_id.is_(None))
        )
    result = await db.execute(stmt)
    rows = list(result.scalars().all())

    # Re-sort to caller order (SQL IN doesn't guarantee order).
    by_id = {row.id: row for row in rows}
    ordered_rows = [by_id[i] for i in ordered_ids if i in by_id]
    if not ordered_rows:
        return "", []

    parts: list[str] = []
    for row in ordered_rows:
        body = row.parsed_text
        if not body:
            body = f"(解析失败：{row.parse_error or '未知错误'})"
        char_count = len(body)
        parts.append(
            f"===== 附件: {row.filename} ({char_count} 字) =====\n"
            f"{body}\n"
            f"===== 附件结束 =====\n"
        )
    return "\n".join(parts) + "\n", ordered_rows


async def _mark_attachments_consumed(
    db: AsyncSession, pending_ids: list[int]
) -> None:
    """Best-effort: stamp ``consumed_at`` on the given attachment ids so a
    future GC cron can prune orphaned uploads. Failures here must not break
    the chat response — the message is already saved by the time we get
    called.

    Takes plain ids rather than ORM rows: in the streaming path the
    attachments are loaded by ``_load_and_render_attachments`` in the
    prep-phase session, which closes (and rolls back, expiring its
    instances) before this runs (see send_message_stream's two-phase
    session split). Reading ``row.id`` / ``row.consumed_at`` on those
    detached rows raises DetachedInstanceError — caught by the try/except
    below, which would then silently SKIP the stamp and defeat the
    ``consumed_at IS NULL`` single-use mitigation that defends against
    anonymous-upload id-enumeration (see schemas/chat.py ``attachment_ids``
    docstring). Callers compute ``pending_ids`` while the rows are still
    bound. The UPDATE keeps its own ``consumed_at IS NULL`` guard so a
    concurrent consume doesn't overwrite the original timestamp.
    """
    if not pending_ids:
        return
    now = datetime.now(UTC)
    try:
        await db.execute(
            update(ChatAttachment)
            .where(ChatAttachment.id.in_(pending_ids))
            # Defensive: if another concurrent path already consumed it,
            # don't overwrite the original consumption timestamp.
            .where(ChatAttachment.consumed_at.is_(None))
            .values(consumed_at=now)
        )
        await db.commit()
    except Exception:  # pragma: no cover — db quirks shouldn't surface to user
        logger.exception("Failed to mark attachments consumed")
        await db.rollback()


def _memory_applies(user_id: int | None, master_id: str | None, reading_context: dict | None, message: str) -> bool:
    """研读记忆只进普通问答路径：登录、无祖师、非阅读页、非元问题（见 services/study_memory.py），
    且总开关 settings.study_memory_inject 打开（默认关，理由见 config）。"""
    return (
        settings.study_memory_inject
        and user_id is not None
        and not master_id
        and not reading_context
        and not _is_meta_question(message)
    )


async def _prepare_chat(
    db: AsyncSession,
    user_id: int | None,
    message: str,
    session_id: int | None = None,
    user: User | None = None,
    client_ip: str | None = None,
    redis=None,
    master_id: str | None = None,
    text_id: int | None = None,
    juan_num: int | None = None,
    selected_text: str | None = None,
    page_content: str | None = None,
    hot_question_id: int | None = None,
    model_id: str | None = None,
    attachment_ids: list[int] | None = None,
    regenerate: bool = False,
    detail: bool = False,
    progress=None,
) -> tuple[ChatSession | None, str, str, str, bool, str, list[ChatSource], list[dict[str, str]], list[ChatAttachment]]:
    """Shared setup for send_message and send_message_stream.

    Returns (chat_session, api_url, api_key, model, is_byok, provider, sources, llm_messages, attachments).
    chat_session is None for anonymous users. ``attachments`` is the list
    of ChatAttachment rows that were ownership-validated and prepended to
    the user message; the caller marks them ``consumed_at`` after a
    successful LLM round-trip.
    """
    _validate_message(message)

    # Hot-question shortcut: if the client sent a card id, load the structured
    # prompt template but KEEP the caller's display message for RAG / history
    # / session-title generation. Only the final LLM turn uses the template.
    llm_message_override: str | None = None
    card_named_works: list[str] | None = None
    if hot_question_id is not None:
        hq = await get_hot_question_prompt(db, hot_question_id)
        if hq is not None:
            # Client may send a stale display_text — trust the DB copy so the
            # stored history always matches the currently active card.
            message = hq[0]
            # 模板末尾贴作答提示（见 CARD_THINKING_TAIL，2026-10-15 eval）。
            llm_message_override = card_llm_message(hq[1])
            # 模板点名的经论各保底一个检索槽（见 named_works，2026-10-16 eval）。
            card_named_works = extract_named_works(hq[1])

    # Resolve session first so ownership checks (403) come before config checks (503)
    chat_session = None
    if user_id is not None:
        chat_session = await _resolve_session(db, user_id, message, session_id)

    api_url, api_key, model, is_byok, provider = _resolve_with_model_override(user, model_id)

    if not is_byok and not api_key:
        raise ServiceError("平台 AI 服务暂未配置。请在个人中心配置自己的 API Key 使用 AI 问答功能。")

    if is_byok and provider == "custom":
        try:
            api_url = await ensure_public_https_url_resolves(api_url, label="自定义 API 地址")
        except ValueError as exc:
            raise ServiceError(f"自定义 API 地址不安全：{exc}") from None

    if user_id is not None:
        if not is_byok:
            await _check_daily_quota(db, user)
    else:
        # Anonymous user — check IP-based quota via Redis
        if client_ip:
            await _check_anonymous_quota(redis, client_ip)

    # Fetch history first so we can use previous context for RAG retrieval
    history = await get_history(db, chat_session.id) if chat_session else []
    history = _history_for_context(history, regenerate)

    # Extract last user message from history for context-aware retrieval
    prev_user_msg = None
    for msg in reversed(history):
        if msg.role == "user":
            prev_user_msg = msg.content[:200]
            break

    # RAG: hybrid retrieval (context-aware with conversation history)
    # When a master is selected, scope RAG to their core texts
    # Skip RAG entirely for meta questions about the assistant itself
    master = get_master(master_id) if master_id else None
    if _is_meta_question(message) and not master_id and not text_id:
        sources, context_text = [], ""
    else:
        scope_text_ids = _master_scope_text_ids(master)
        # 只在全库模式。祖师模式下 scope=[]（资料库为空的祖师）会关掉「按经名卷号直取原文」的精确检索；
        # retrieve_detail_context 不传 scope，等于把它重新打开（2026-05-07 越界事故 msg 4437 的同类）
        if _uses_detail_retrieval(detail, master, scope_text_ids):
            # 详细回答：主检索 10 段 + 模型规划的子查询各 3 段，均补读前后文（见 deep_retrieval）
            loop_model = _detail_loop_model(is_byok)
            sources, context_text = await retrieve_detail_context(
                db, message, prev_query=prev_user_msg, named_works=card_named_works,
                llm_call=_short_llm_call(api_url, api_key, model, provider),
                loop_llm_call=_short_llm_call(api_url, api_key, loop_model, provider) if loop_model else None,
                progress=progress,
            )
        else:
            sources, context_text = await retrieve_rag_context(
                db, message, prev_query=prev_user_msg, scope_text_ids=scope_text_ids,
                named_works=card_named_works,
                **({"max_chunks": 10, "expand_chars": 300} if detail else {}),
            )
        # 问「多少字 / 每卷字数」：补上收录文本的统计（不进 sources，不是经文出处）。
        # 放在检索片段前面：上下文超预算时 prompt_builder 从尾部截断，放后面会被截掉。
        stats_block = await lookup_work_stats(db, message, prev_user_msg)
        if stats_block:
            context_text = (stats_block + "\n\n" + context_text).strip()

    # Reading context: enhance prompt when user is reading a specific text
    reading_context = None
    if text_id:
        text_title = await _get_text_title(db, text_id)
        if text_title:
            reading_context = {
                "title": text_title,
                "juan_num": juan_num,
                "selected_text": selected_text,
                "page_content": page_content,
            }

    # Attachments: load + ownership-check, then prepend their parsed text
    # to whatever message the LLM is going to see. We deliberately do
    # this after RAG retrieval so a 100k-char PDF doesn't pollute the
    # query embedding — the attachment is *context for the LLM answer*,
    # not a search query.
    attachment_prefix, attachments = await _load_and_render_attachments(
        db, attachment_ids, user_id,
    )
    if attachment_prefix:
        if llm_message_override is not None:
            llm_message_override = attachment_prefix + llm_message_override
        else:
            llm_message_override = attachment_prefix + message

    # 研读记忆：只在普通问答路径（无祖师、非阅读页、非元问题）——与引文纪律后缀同一条、
    # 也是唯一被评测覆盖的路径（见 services/study_memory.py）。读者关掉了就是空串。
    memory_block = ""
    if _memory_applies(user_id, master_id, reading_context, message):
        try:
            # 包在 SAVEPOINT 里：查询出错只回滚这一小段，不把整个准备阶段的事务
            # （后面还要提交额度）弄成失败状态。
            async with db.begin_nested():
                memory = await build_study_memory(
                    db, user_id, exclude_session_id=chat_session.id if chat_session else None,
                )
            memory_block = render_memory_block(memory)
        except Exception:
            # 记忆是锦上添花：查不出来就照常作答，不能让一次提问失败。
            logger.warning("study memory build failed (user_id=%s)", user_id, exc_info=True)

    llm_messages = _build_llm_messages(
        history, context_text, message, master_id=master_id,
        reading_context=reading_context,
        llm_message_override=llm_message_override,
        memory_block=memory_block,
        detail=detail,
    )

    return (
        chat_session, api_url, api_key, model, is_byok, provider,
        sources, llm_messages, attachments,
    )


async def send_message(
    db: AsyncSession,
    user_id: int | None,
    message: str,
    session_id: int | None = None,
    user: User | None = None,
    client_ip: str | None = None,
    redis=None,
    master_id: str | None = None,
    text_id: int | None = None,
    juan_num: int | None = None,
    selected_text: str | None = None,
    page_content: str | None = None,
    hot_question_id: int | None = None,
    model_id: str | None = None,
    attachment_ids: list[int] | None = None,
) -> ChatResponse:
    _t0 = _time.monotonic()
    (
        chat_session, api_url, api_key, model, is_byok, provider,
        sources, llm_messages, attachments,
    ) = await _prepare_chat(
        db, user_id, message, session_id, user, client_ip=client_ip, redis=redis, master_id=master_id,
        text_id=text_id, juan_num=juan_num, selected_text=selected_text, page_content=page_content,
        hot_question_id=hot_question_id, model_id=model_id, attachment_ids=attachment_ids,
    )
    _t1 = _time.monotonic()
    logger.info("TIMING: _prepare_chat took %.2fs", _t1 - _t0)

    # Call LLM (with fallback for platform users only)
    async def _call_once(u: str, k: str, m: str, p: str) -> str:
        client_cm = await _build_llm_http_client(u, p, 60)
        async with client_cm as client:
            if _is_anthropic(u, p):
                body = _build_anthropic_body(m, llm_messages, max_tokens=_with_reasoning_headroom(m, 8000 if page_content else 2000))
                resp = await client.post(f"{u}/messages", headers=_build_anthropic_headers(k), json=body)
                resp.raise_for_status()
                return resp.json()["content"][0]["text"]
            resp = await client.post(
                f"{u}/chat/completions",
                headers={"Authorization": f"Bearer {k}"},
                json={"model": m, "messages": llm_messages,
                      **openai_temperature_kwargs(p, u, 0.7),
                      "max_tokens": _with_reasoning_headroom(m, 8000 if page_content else 2000),
                      **_thinking_params_for_request(m, message=message, master_id=master_id, text_id=text_id)},
            )
            resp.raise_for_status()
            return resp.json()["choices"][0]["message"]["content"]

    answer: str
    try:
        answer = await _call_once(api_url, api_key, model, provider)
        logger.info("TIMING: LLM call took %.2fs", _time.monotonic() - _t1)
    except (httpx.TimeoutException, httpx.HTTPStatusError, httpx.RequestError) as primary_exc:
        status = getattr(getattr(primary_exc, "response", None), "status_code", None)
        if is_byok and status in (400, 401, 403, 404, 422, 429):
            resp_body = primary_exc.response.text[:500] if isinstance(primary_exc, httpx.HTTPStatusError) and primary_exc.response else "N/A"
            logger.warning("BYOK LLM returned HTTP %s: %s | url=%s model=%s", status, resp_body, api_url, model)
            answer = _byok_error_message(primary_exc, status)
        else:
            fb = None if is_byok else _resolve_fallback_llm_config()
            if fb is not None:
                fb_url, fb_key, fb_model, fb_provider = fb
                logger.warning(
                    "Primary LLM failed (%s), falling back | primary=%s/%s fallback=%s/%s",
                    type(primary_exc).__name__, provider, model, fb_provider, fb_model,
                )
                try:
                    answer = await _call_once(fb_url, fb_key, fb_model, fb_provider)
                    # Record that this request was served by the fallback
                    api_url, api_key, model, provider = fb_url, fb_key, fb_model, fb_provider
                except (httpx.TimeoutException, httpx.HTTPStatusError, httpx.RequestError) as fb_exc:
                    logger.warning("Fallback LLM also failed: %s", fb_exc)
                    answer = "抱歉，AI 服务暂时不可用，请稍后重试。"
            elif isinstance(primary_exc, httpx.TimeoutException):
                logger.warning("LLM call timed out")
                answer = "抱歉，AI 服务响应超时，请稍后重试。"
            elif isinstance(primary_exc, httpx.HTTPStatusError):
                resp_body = primary_exc.response.text[:500] if primary_exc.response else "N/A"
                logger.warning("LLM returned HTTP %s: %s | url=%s model=%s", status, resp_body, api_url, model)
                answer = f"抱歉，AI 服务返回错误（HTTP {status}），请稍后重试。"
            else:
                logger.warning("LLM request error: %s", primary_exc)
                answer = "抱歉，AI 服务暂时不可用，请稍后重试。"
    except Exception:
        logger.exception("LLM call failed")
        answer = "抱歉，AI 服务暂时不可用，请稍后重试。"

    # Citation guard: rewrite any 【《X》第N卷】 the model produced that is
    # not anchored in the retrieved sources. See app/services/citation_guard
    # for the full rationale — this is the deterministic backstop after the
    # prompt's moral one.
    #
    # Record estimated spend of the served call (platform vs BYOK) using the
    # raw answer, before the guard rewrites it. Never raises into chat.
    record_llm_cost(
        model=model, provider=provider, is_byok=is_byok,
        prompt_messages=llm_messages, completion=answer,
    )
    sources = await _with_rescued_sources(answer, sources, async_session)
    answer, _citation_mutations = enforce_citation_whitelist(answer, sources)
    # Quote verifier runs after the citation guard so quotes attached
    # to citations the guard already stripped don't get double-flagged.
    # See app/services/quote_verifier for the substring-match contract;
    # quote_fulljuan rechecks chunk misses against the whole cited fascicle.
    full_juan_check = await load_full_juan_check(db, juans_to_recheck(answer, sources))
    answer, _quote_mutations = verify_quoted_content(answer, sources, full_juan_check=full_juan_check)
    trust_status = build_trust_status(
        answer,
        sources,
        citation_mutations=_citation_mutations,
        quote_mutations=_quote_mutations,
    )

    # Rows are still bound to this request session here, so reading
    # .id/.consumed_at is safe (unlike the streaming save phase).
    pending_attachment_ids = [a.id for a in attachments if a.consumed_at is None]
    if chat_session:
        assistant_msg_id = await _save_messages(db, chat_session.id, message, answer, sources)
        if assistant_msg_id is not None:
            log_mutations(assistant_msg_id, _citation_mutations)
            log_quote_mutations(assistant_msg_id, _quote_mutations)
            try:
                await persist_answer_diagnostic(
                    db,
                    message_id=assistant_msg_id,
                    trust_status=trust_status,
                    citation_mutations=_citation_mutations,
                    quote_mutations=_quote_mutations,
                )
            except Exception:
                await db.rollback()
                logger.exception(
                    "Failed to persist chat answer diagnostics (message_id=%s)",
                    assistant_msg_id,
                )
        await _mark_attachments_consumed(db, pending_attachment_ids)

        # Auto-generate a better session title for new sessions (first message)
        if chat_session.title == message[:50]:
            title = await _generate_session_title(api_url, api_key, model, message, answer, provider=provider)
            if title:
                chat_session.title = title
                await db.commit()
    elif not _is_failed_answer(answer):
        await _mark_attachments_consumed(db, pending_attachment_ids)

    return ChatResponse(
        session_id=chat_session.id if chat_session else 0,
        message=answer,
        sources=sources,
        trust_status=trust_status,
    )


# 上游告知「因长度上限停下」的 finish_reason：OpenAI 系是 length，Anthropic 是 max_tokens。
# 命中即向前端发 truncated 帧（渲染「继续写完」），并单独记一行日志；phase-2 那行日志
# 对每条回答都写 finish_reason，两者相除就是截断率。见 tests/test_chat_stream_truncated_event.py。
TRUNCATED_FINISH_REASONS = frozenset({"length", "max_tokens"})


async def _interleave_heartbeat(inner_gen, heartbeat_interval: float):
    """Wrap an async generator so heartbeat markers interleave during idle gaps.

    Yields ``("content", chunk)`` for each item produced by ``inner_gen`` and
    ``("ping", None)`` whenever ``heartbeat_interval`` seconds pass without a
    new chunk. The caller is expected to translate ``ping`` into a comment-style
    SSE frame (``: keepalive\\n\\n``) so intermediate proxies see traffic and
    don't reap an idle connection.

    Why this exists: ``/chat/stream`` in reader mode (``page_content`` set)
    runs DeepSeek V4 Pro for up to 120s on a long juan. When the model pauses
    generation for tens of seconds near the end, the underlying TCP stays
    quiet, and Cloudflare's free-plan edge (~100s) or nginx
    ``proxy_read_timeout`` (120s) silently sever the connection. The frontend
    XHR sees ``onerror`` (not a clean ``done`` event) and shows the
    "网络错误，请稍后重试" toast even though the answer was almost complete.
    See ``feedback_log_before_second_guess`` and the 2026-06-09 reader-mode
    incident on T1579 juan 7.

    Exceptions from ``inner_gen`` (e.g. ``httpx.TimeoutException``) are
    re-raised on the consumer side after the producer task finishes, so the
    outer fallback / retry logic is unchanged.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=64)

    async def _producer():
        try:
            # inner_gen 自己给出 kind（"content" / "reasoning" / "finish"），这里只透传。
            # 推理增量必须与正文分道：它绝不能进 full_answer，也不能置
            # received_first_token —— 见下方消费端的注释。
            async for item in inner_gen:
                # 显式守卫，不要退回 `async for kind, chunk in inner_gen`：若哪天
                # 有人传回产出裸 str 的生成器，两字一块的中文 chunk（流式里很常见）
                # 会被静默解成 kind="色", chunk="空"，而更长的块才报错 —— 间歇性的
                # 静默错乱，正是本次改动要根除的那类问题。
                if (
                    not isinstance(item, tuple)
                    or len(item) != 2
                    or item[0] not in ("content", "reasoning", "finish")
                ):
                    # 取值也要查，不只查形状：队列用 "done"/"error" 作哨兵，
                    # inner_gen 若产出 ("done", None) 会被消费端当作流正常结束，
                    # **静默截断答案**；产出 ("error", x) 会被当成上游异常抛出。
                    # 形状错了至少会报 ValueError，取值撞了则完全无声。
                    raise TypeError(
                        f"_interleave_heartbeat 的 inner_gen 必须产出 "
                        f'("content"|"reasoning"|"finish", text)，收到 {item!r:.80}'
                    )
                await queue.put(item)
            await queue.put(("done", None))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            # If the consumer already exited (e.g. cancelled the wrapper before
            # we got here), this put would block until the outer ``finally``
            # cancels us — which is fine, just non-obvious from this line alone.
            await queue.put(("error", exc))

    task = asyncio.create_task(_producer())
    try:
        while True:
            try:
                kind, payload = await asyncio.wait_for(
                    queue.get(), timeout=heartbeat_interval
                )
            except TimeoutError:
                yield ("ping", None)
                continue
            if kind == "done":
                return
            if kind == "error":
                raise payload  # type: ignore[misc]
            # 透传 producer 给的 kind（"content" / "reasoning"）。此处曾硬编码成
            # ("content", payload)，会把上游区分好的推理增量重新混成正文。
            yield (kind, payload)
    finally:
        if not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass


# Rescue budget: the whole step (title lookup + a few verify_quote calls) must
# never hold up the answer. On timeout or error the guard runs exactly as before.
RESCUE_TIMEOUT_S = 4.0


async def _with_rescued_sources(answer: str, sources: list[ChatSource], sessionmaker) -> list[ChatSource]:
    """``sources`` plus any fascicle that verbatim-confirms a citation of a text
    retrieval did not surface (see app/services/citation_rescue). Fail-open.

    The candidate scan is pure text; most answers have nothing to check, and
    then no DB session is opened at all (the stream path must not take a pool
    slot it does not need — see test_chat_stream_session_lifecycle)."""
    if not rescue_candidates(answer, sources):
        return sources
    try:
        async with sessionmaker() as db_rescue:
            extra = await asyncio.wait_for(
                rescue_unretrieved_citations(answer, sources, db_rescue, get_es()),
                timeout=RESCUE_TIMEOUT_S,
            )
    except Exception:
        logger.warning("chat: citation rescue skipped", exc_info=True)
        return sources
    if extra:
        logger.info(
            "chat: citation rescue added %d source(s): %s",
            len(extra),
            ", ".join(f"{x.title_zh}#{x.juan_num}" for x in extra),
        )
        return [*sources, *extra]
    return sources


def _answer_token_cap(page_content: str | None, detail: bool) -> int:
    """答案正文上限（推理余量另加）：读整页 8000；详细回答 4000（12-03 实验同参）；平时 2000。"""
    if page_content:
        return 8000
    return 4000 if detail else 2000


async def send_message_stream(
    user_id: int | None,
    message: str,
    session_id: int | None = None,
    user: User | None = None,
    client_ip: str | None = None,
    redis=None,
    master_id: str | None = None,
    text_id: int | None = None,
    juan_num: int | None = None,
    selected_text: str | None = None,
    page_content: str | None = None,
    hot_question_id: int | None = None,
    model_id: str | None = None,
    attachment_ids: list[int] | None = None,
    regenerate: bool = False,
    # 游客断线找回编号（见 services/guest_result.py）；登录用户忽略
    guest_result_id: str | None = None,
    # 「详细回答」：读者点了才走，见 _answer_token_cap 与 _prepare_chat
    detail: bool = False,
    # token: production SSE path passes the raw bearer token; the user is then
    # resolved INSIDE the prep-phase session (see Phase-1 below) instead of via
    # Depends(get_optional_user), which would pin a PG connection for the whole
    # 60-120s stream. Tests inject user_id/user directly and leave token=None.
    token: str | None = None,
    sessionmaker=async_session,
):
    """Async generator yielding SSE events for streaming chat responses.

    Yields session_id immediately after validation so the frontend gets
    a response within milliseconds, then does RAG retrieval + LLM streaming.

    **Session lifecycle**: this generator opens TWO short-lived DB sessions
    instead of holding one across the whole stream. Phase-1 (prep / RAG /
    quota) and phase-3 (save / mark consumed) each get their own session,
    and the LLM-streaming phase between them runs with no session checked
    out at all.

    The previous shape (single ``db: AsyncSession = Depends(get_db)``
    threaded through the whole generator) pinned a PG connection for the
    full 60-120s LLM-streaming window — a single user with two tabs plus
    an SEO crawler could exhaust the 10+20 pool in minutes (PR #649 +
    project_fojin_db_pool_streaming). Splitting the session here lets the
    pool churn at the rate of actual DB work (typically <1s of each
    request), not at the rate of LLM latency.

    ``sessionmaker`` defaults to the module-level ``async_session`` factory
    but is overridable for tests that want to assert no-DB-during-LLM
    behaviour with a counting wrapper. The endpoint is the only caller
    that uses the default.
    """
    # Flush Cloudflare's response buffer with a padded SSE comment (~2KB).
    yield ": " + " " * 2048 + "\n\n"

    # --- Phase 1: validation, quota, session, RAG (reuse _prepare_chat) ---
    # 立即告知前端正在检索，消除空白等待感
    yield f"data: {json.dumps({'type': 'searching', 'message': '正在检索相关经文...'}, ensure_ascii=False)}\n\n"

    # Capture the prep error (if any) so we can yield it OUTSIDE the
    # ``async with`` block — yielding inside would keep the session
    # checked out for the duration of the network write to the client,
    # defeating the point of the split.
    prep_result = None
    prep_error: Exception | None = None
    # Captured INSIDE the prep block (see below) as plain scalars so no
    # detached ORM attribute is read after the session closes.
    chat_session_id = 0
    pending_attachment_ids: list[int] = []
    _prep_t0 = _time.monotonic()
    async with sessionmaker() as db_prep:
        try:
            # Production SSE path: resolve the user from the raw token inside
            # THIS short-lived prep session, so no request-scoped session is
            # held across the LLM stream. Tests pass user_id/user directly
            # (token=None) and skip this. user_id is reassigned here so the
            # later prep-error / save-failure logs report the right id.
            if token is not None:
                user = await resolve_optional_user(token, db_prep)
                user_id = user.id if user else None
            # Anonymous quota keys on client_ip; logged-in users key on user_id
            # (preserves the old chat_stream behaviour of only passing the IP
            # when there is no authenticated user).
            effective_client_ip = client_ip if user is None else None
            prep_kwargs = dict(
                client_ip=effective_client_ip, redis=redis, master_id=master_id,
                text_id=text_id, juan_num=juan_num,
                selected_text=selected_text, page_content=page_content,
                hot_question_id=hot_question_id, model_id=model_id,
                attachment_ids=attachment_ids, regenerate=regenerate, detail=detail,
            )
            if not detail:
                prep_result = await _prepare_chat(db_prep, user_id, message, session_id, user, **prep_kwargs)
            else:
                # 详细回答的多轮检索要几十秒：每一步推给前端（显示「正在查什么」），空档发心跳，
                # 免得前端 30 秒收不到数据判断流（client.ts STREAM_STALL_MS）。
                steps: asyncio.Queue = asyncio.Queue()
                prep_task = asyncio.create_task(
                    _prepare_chat(
                        db_prep, user_id, message, session_id, user, progress=steps.put_nowait, **prep_kwargs
                    )
                )
                try:
                    while True:
                        getter = asyncio.create_task(steps.get())
                        done, _ = await asyncio.wait(
                            {prep_task, getter}, timeout=DETAIL_KEEPALIVE_S, return_when=asyncio.FIRST_COMPLETED
                        )
                        if getter in done:
                            yield _sse({"type": "search_step", **getter.result()})
                            continue
                        getter.cancel()
                        if prep_task in done:
                            break
                        yield ": keepalive\n\n"
                    while not steps.empty():
                        yield _sse({"type": "search_step", **steps.get_nowait()})
                finally:
                    if not prep_task.done():
                        prep_task.cancel()
                prep_result = prep_task.result()
            # Capture the ORM rows' plain scalar values WHILE the instances
            # are still bound to db_prep. On block exit, close() rolls back the
            # still-open prep transaction (create_session's refresh() + quota
            # flush() leave it open), and a rollback EXPIRES every instance —
            # independent of expire_on_commit=False. Any lazy attribute read
            # AFTER the block then raises DetachedInstanceError. For
            # chat_session.id that killed the SSE generator before any answer
            # or 'done' reached the client, so the frontend hung forever on
            # "正在检索经文并生成回答". The same hazard applies to the
            # attachment rows consumed in the post-stream save phase: reading
            # their .id/.consumed_at there would raise inside
            # _mark_attachments_consumed's try/except and silently skip the
            # single-use consumed_at stamp (the anti-enumeration guard). So
            # snapshot both here while still bound.
            _prep_cs = prep_result[0]
            chat_session_id = _prep_cs.id if _prep_cs else 0
            pending_attachment_ids = [
                a.id for a in prep_result[-1] if a.consumed_at is None
            ]
            # Persist prep-phase writes (the _check_daily_quota UPDATE) BEFORE
            # the block exits. Without this, close() rolls back the still-open
            # prep transaction (see the snapshot note above) and discards the
            # quota increment — making FREE_DAILY_LIMIT_USER a no-op on the
            # streaming path while the non-stream path persists it via
            # _save_messages. Scalars are already captured above, so the
            # commit's instance-expiry is harmless. Quota is the only pending
            # write here (create_session already committed; everything else in
            # _prepare_chat is SELECT-only).
            await db_prep.commit()
        except (ValidationError, QuotaExceededError, AccessDeniedError, ServiceError) as exc:
            prep_error = exc
    # db_prep is closed here — connection returned to the pool before any
    # LLM I/O begins, regardless of whether prep succeeded or surfaced an
    # app-level rejection.

    if prep_error is not None:
        # Surface app-level rejections (quota, auth, attachment ownership, RAG
        # underflow, etc.) into backend logs. The frontend already gets the
        # message via the SSE 'error' event, but server-side these used to be
        # invisible — every chat that failed at the prepare phase looked like
        # an HTTP 200 in the access log and the maintainer had no breadcrumb.
        logger.warning(
            "chat/stream prepare rejected: %s: %s (user_id=%s session_id=%s)",
            type(prep_error).__name__, prep_error, user_id, session_id,
        )
        await note_early_end(
            redis,
            reason=_PREP_ERROR_CODES.get(type(prep_error).__name__, "prepare"),
            error=type(prep_error).__name__,
            detail=str(prep_error)[:80],
            user_id=user_id,
            session_id=session_id,
            msg_len=len(message or ""),
        )
        yield _error_frame(
            str(prep_error),
            _PREP_ERROR_CODES.get(type(prep_error).__name__, "prepare"),
        )
        yield f"data: {json.dumps({'type': 'done'})}\n\n"
        return

    # 流式路径此前没有 prep 计时（send_message 的 "TIMING: _prepare_chat" 只在
    # 非流式路径打）—— 2026-08-13 排查延迟时这一环量不到，只能拿 rag_retrieval
    # 的 TIMING 当代理。reader 标记同理：page_content 决定 max_tokens 2000/8000，
    # 但日志里此前无从分辨 reader 模式占比。
    _prep_ms = int((_time.monotonic() - _prep_t0) * 1000)
    logger.info(
        "TIMING: stream prep took %.2fs (reader=%s)",
        _prep_ms / 1000, bool(page_content),
    )

    (
        _chat_session, api_url, api_key, model, is_byok, provider,
        sources, llm_messages, _attachments,
    ) = prep_result
    # NOTE: ``_chat_session`` and ``_attachments`` are detached here (prep
    # session closed) — never read their lazy attributes. Use the scalars
    # ``chat_session_id`` / ``pending_attachment_ids`` captured above.

    # Yield session_id immediately so frontend gets a fast response
    yield f"data: {json.dumps({'type': 'session_id', 'session_id': chat_session_id}, ensure_ascii=False)}\n\n"

    # 检索已完成、生成尚未开始 —— 这段等待此前只有一句静态文案，用户看不到任何
    # 「真的检索到了东西」的证据。这里发一个轻量事件填上它。
    #
    # 刻意不在这里发完整的 sources：
    #   1. 参考经文列表排在答案之后是有意为之（先论点后论据，见下方 sources 的注释）
    #   2. 前端的 injectCitationLinks 在 sources 为空时直接返回原文，所以流式期间
    #      它是空转的。一旦提前拿到 sources，它会开始改写「残缺文本」—— 流式中的
    #      经名可能只写了一半（《般若波），会出现包裹后又随新 token 变化的错包与闪烁。
    if sources:
        _seen_titles: list[str] = []
        for _s in sources:
            if _s.title_zh and _s.title_zh not in _seen_titles:
                _seen_titles.append(_s.title_zh)
        # refs：等待期就能点开原文的定位字段（首字前常等 30–180 秒，而检索 2–3 秒
        # 就完成了）。只带 text_id / juan_num / chunk_index / title_zh，**不带 chunk_text**
        # —— 它不是 sources：前端把它存在 retrieval 字段里、不喂 injectCitationLinks，
        # 上面那两条「不提前发 sources」的理由都不受影响。按 (text_id, juan_num) 去重、
        # 保持召回顺序、至多 8 条。
        _refs: list[dict] = []
        _seen_ref_keys: set[tuple[int, int]] = set()
        for _s in sources:
            _key = (_s.text_id, _s.juan_num)
            if _key in _seen_ref_keys:
                continue
            _seen_ref_keys.add(_key)
            _refs.append(
                {
                    "text_id": _s.text_id,
                    "juan_num": _s.juan_num,
                    "chunk_index": _s.chunk_index,
                    "title_zh": _s.title_zh,
                }
            )
            if len(_refs) >= 8:
                break
        # located：贴原文定位命中时，前端在模型作答前就显示「定位卡片」。同样只带
        # 定位字段和命中的那一小段（window），不带 chunk_text。完整字段随 sources 入库。
        _loc = next((_s for _s in sources if _s.located), None)
        _located_ev = (
            {
                "text_id": _loc.text_id,
                "juan_num": _loc.juan_num,
                "chunk_index": _loc.chunk_index,
                "title_zh": _loc.title_zh,
                "window": _loc.located_window,
                "texts": _loc.located_texts,
            }
            if _loc is not None
            else None
        )
        yield (
            "data: "
            + json.dumps(
                {
                    "type": "retrieved",
                    "count": len(sources),
                    # 只取前 3 部：召回通常 5-8 部，全列会把等待提示撑得比答案还长。
                    # count 仍是全量数字，所以「已检索 8 部经典：《A》《B》《C》」诚实。
                    "titles": _seen_titles[:3],
                    "refs": _refs,
                    "located": _located_ev,
                },
                ensure_ascii=False,
            )
            + "\n\n"
        )

    # --- Phase 3: stream LLM (with fallback on connect-before-first-token failures) ---
    async def _stream_llm_once(u: str, k: str, m: str, p: str):
        """Inner generator that yields content chunks. Raises httpx errors on failure."""
        timeout = 120 if page_content else 60
        client_cm = await _build_llm_http_client(u, p, timeout)
        if _is_anthropic(u, p):
            body = _build_anthropic_body(m, llm_messages, stream=True, max_tokens=_with_reasoning_headroom(m, _answer_token_cap(page_content, detail)))
            async with client_cm as client, client.stream(
                "POST", f"{u}/messages", headers=_build_anthropic_headers(k), json=body,
            ) as resp:
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    if not line.startswith("data: "):
                        continue
                    payload = line[6:]
                    try:
                        chunk = json.loads(payload)
                        event_type = chunk.get("type", "")
                        if event_type == "content_block_delta":
                            content = chunk.get("delta", {}).get("text", "")
                            if content:
                                yield "content", content
                        elif event_type == "message_delta":
                            # 收尾块：stop_reason=max_tokens 即被长度上限截断
                            stop = chunk.get("delta", {}).get("stop_reason")
                            if stop:
                                yield "finish", stop
                        elif event_type == "message_stop":
                            break
                    except (json.JSONDecodeError, KeyError):
                        continue
        else:
            async with client_cm as client, client.stream(
                "POST", f"{u}/chat/completions",
                headers={"Authorization": f"Bearer {k}"},
                json={"model": m, "messages": llm_messages,
                      **openai_temperature_kwargs(p, u, 0.7),
                      "max_tokens": _with_reasoning_headroom(m, _answer_token_cap(page_content, detail)), "stream": True,
                      **_thinking_params_for_request(m, message=message, master_id=master_id, text_id=text_id)},
            ) as resp:
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    if not line.startswith("data: "):
                        continue
                    payload = line[6:]
                    if payload.strip() == "[DONE]":
                        break
                    try:
                        chunk = json.loads(payload)
                        choice = chunk.get("choices", [{}])[0]
                        delta = choice.get("delta", {})
                        content = delta.get("content", "")
                        if content:
                            yield "content", content
                        else:
                            # 推理模型（deepseek-v4-* 等）在思考阶段发的是
                            # reasoning_content，此前这些块因 content 为空被整个丢弃
                            # —— 用户在 7–13 秒里只看到一句静态占位符，而服务端一直
                            # 在收数据。作为独立 kind 吐出去，供上游发进度事件。
                            reasoning = delta.get("reasoning_content", "")
                            if reasoning:
                                yield "reasoning", reasoning
                        # finish_reason 通常随一个 delta 为空的收尾块到达，但也有上游把它
                        # 挂在最后一个正文块上 —— 所以不能放在 content 分支之后用 continue
                        # 跳过。length 表示被 max_tokens 截断（见 TRUNCATED_FINISH_REASONS）。
                        finish = choice.get("finish_reason")
                        if finish:
                            yield "finish", finish
                    except (json.JSONDecodeError, IndexError, KeyError):
                        continue

    async def _stream_attempt(u: str, k: str, m: str, p: str):
        """One provider's stream, retried ONCE on a *transient* failure that
        happens *before* any token is yielded.

        Retrying after tokens have already streamed would duplicate output, so
        we only retry while this attempt has produced nothing (``yielded`` is
        False). Only transient failures are retried — a connection reset or an
        upstream 5xx/429/timeout usually succeeds on an immediate second try;
        a 4xx (bad key, model-not-found, invalid request) will just fail again,
        so we surface it straight away. This is the only resilience a BYOK
        request gets — it has no cross-provider fallback.
        """
        retried = False
        while True:
            yielded = False
            try:
                async for kind, chunk in _stream_llm_once(u, k, m, p):
                    # yielded 只由正文置真。重试语义是「已经吐过 token 就不重试，
                    # 否则会重复输出」—— 推理是短暂的进度信号，重复无害；答案重复
                    # 有害。只认正文恰好等价于本改动之前的行为（那时推理被丢弃，
                    # yielded 本来就不会因它置真）。
                    if kind == "content":
                        yielded = True
                    yield kind, chunk
                return
            except (httpx.TimeoutException, httpx.HTTPStatusError, httpx.RequestError) as exc:
                status = getattr(getattr(exc, "response", None), "status_code", None)
                transient = (
                    status in (429, 500, 502, 503, 504)
                    if isinstance(exc, httpx.HTTPStatusError)
                    # TimeoutException / ConnectError / ReadError etc. are all
                    # network-level and worth one retry.
                    else True
                )
                if yielded or retried or not transient:
                    raise
                if isinstance(exc, httpx.TimeoutException) and u == api_url and len(attempts) > 1:
                    raise   # 已经白等了一次超时，有备用线路就直接换，不让读者再等一轮
                retried = True
                logger.warning(
                    "LLM stream transient failure (%s, status=%s); retrying %s/%s once after %.1fs",
                    type(exc).__name__, status, p, m, LLM_STREAM_RETRY_BACKOFF_S,
                )
                await asyncio.sleep(LLM_STREAM_RETRY_BACKOFF_S)

    # Build attempt list: primary first, then platform fallback (only for non-BYOK)
    attempts: list[tuple[str, str, str, str, bool]] = [(api_url, api_key, model, provider, False)]
    if not is_byok:
        fb = _resolve_fallback_llm_config()
        if fb is not None:
            attempts.append((fb[0], fb[1], fb[2], fb[3], True))

    full_answer = ""
    received_first_token = False
    # 落库的耗时（chat_answer_diagnostics，迁移 0182）。首字 = 第一个**正文**字到达，
    # 不是推理片段；模型记实际服务的那个（主模型失败时是 fallback）。
    _first_token_at: float | None = None
    _served_model = model
    reasoning_chars = 0
    finish_reason: str | None = None
    last_reasoning_emit = 0.0
    # 本秒尚未发出的推理文本。fallback 切换时**不清空**（与 reasoning_chars 同一
    # 口径）—— 两个模型的推理在显示端可能相邻，但显示的是滚动活窗且答案一到就
    # 整块销毁，混排无害；清了反而让切换那一秒的窗口空白。
    pending_reasoning = ""
    phase2_start = _time.monotonic()
    try:
        for idx, (att_url, att_key, att_model, att_provider, is_fb) in enumerate(attempts):
            try:
                async for kind, content in _interleave_heartbeat(
                    _stream_attempt(att_url, att_key, att_model, att_provider),
                    heartbeat_interval=LLM_STREAM_HEARTBEAT_INTERVAL_S,
                ):
                    if kind == "ping":
                        # SSE comment frame — browsers ignore lines starting
                        # with ":", but the bytes keep CF/nginx from reaping
                        # the connection while the LLM pauses generation.
                        yield ": keepalive\n\n"
                        continue
                    if kind == "reasoning":
                        # 推理增量：只作为「仍在推进」的实证发出去，绝不碰
                        # full_answer（否则会被自己推翻的中间结论会变成答案正文），
                        # 也绝不置 received_first_token（否则下方的空回复兜底失效，
                        # 用户会永远卡在假的「正在检索…」上且没有重试按钮）。
                        reasoning_chars += len(content)
                        pending_reasoning += content
                        now = _time.monotonic()
                        # 节流：按秒聚合成一帧。帧里带上这一秒的推理文本（保尾
                        # 封顶），给前端等待区当「思考过程片段」显示 —— 它只进
                        # 独立的 reasoning 帧，绝不进 full_answer / token。
                        if now - last_reasoning_emit >= REASONING_EMIT_INTERVAL_S:
                            last_reasoning_emit = now
                            frame_text = pending_reasoning[-REASONING_TEXT_FRAME_MAX_CHARS:]
                            pending_reasoning = ""
                            yield (
                                "data: "
                                + json.dumps({"type": "reasoning", "chars": reasoning_chars,
                                              "text": frame_text},
                                             ensure_ascii=False)
                                + "\n\n"
                            )
                        continue
                    if kind == "finish":
                        # 只记录，不改流程：该不该发 truncated 要等正文收完再看
                        # （中途断流时这个 kind 根本不会到，finish_reason 保持 None）。
                        finish_reason = content
                        continue
                    if kind != "content":
                        # 白名单落地，不是黑名单。本轮引入了 kind 命名空间，而
                        # Anthropic 的 thinking_delta 已列为后续项 —— 若下一个加
                        # kind 的人忘了补 continue，黑名单写法会让新的非正文内容
                        # **默认**流进 full_answer 变成答案。默认方向必须是拒绝。
                        logger.warning("未知的流块类型，已丢弃: %s", kind)
                        continue
                    if not received_first_token:
                        received_first_token = True
                        _first_token_at = _time.monotonic()
                        _served_model = att_model
                        if is_fb:
                            logger.info(
                                "Serving via fallback LLM: %s/%s (primary %s/%s failed)",
                                att_provider, att_model, provider, model,
                            )
                    full_answer += content
                    yield f"data: {json.dumps({'type': 'token', 'content': content}, ensure_ascii=False)}\n\n"
                # Stream completed successfully — record which model actually answered
                api_url, api_key, model, provider = att_url, att_key, att_model, att_provider
                break
            except (httpx.TimeoutException, httpx.HTTPStatusError, httpx.RequestError) as exc:
                status = getattr(getattr(exc, "response", None), "status_code", None)
                if received_first_token:
                    logger.warning("LLM stream broke mid-stream: %s", exc)
                    error_msg = "抱歉，AI 回答中途中断，请稍后重试。"
                    yield _error_frame(error_msg, "upstream_mid_stream")
                    full_answer = full_answer or error_msg
                    break
                # Pre-first-token failure: try fallback if any remain
                if idx < len(attempts) - 1:
                    logger.warning(
                        "Primary LLM stream failed (%s, status=%s), trying fallback",
                        type(exc).__name__, status,
                    )
                    continue
                # Final attempt failed — surface the error
                if is_byok and status in (400, 401, 403, 404, 422, 429):
                    # ⚠️ 必须先 aread 再读 body：这里的响应是流式且未读的，直接取
                    # .text 会抛 ResponseNotRead —— 那样**错误处理器自己崩掉**，
                    # 掉进最外层 except，用户拿到通用的「AI 服务暂时不可用」，
                    # 归因码也退化成 internal。2026-08-13 生产实证。
                    resp_body = await read_error_body(exc)
                    logger.warning("BYOK LLM stream HTTP %s: %s | url=%s model=%s", status, resp_body, att_url, att_model)
                    error_msg = _byok_error_message(exc, status)
                    error_code = "byok_config"
                elif isinstance(exc, httpx.TimeoutException):
                    logger.warning("LLM stream timed out")
                    error_msg = "抱歉，AI 服务响应超时，请稍后重试。"
                    error_code = "upstream_timeout"
                elif isinstance(exc, httpx.HTTPStatusError):
                    resp_body = await read_error_body(exc)  # 同上：流式 body 要先 aread
                    logger.warning("LLM stream returned HTTP %s: %s | url=%s model=%s", status, resp_body, att_url, att_model)
                    error_msg = f"抱歉，AI 服务返回错误（HTTP {status}），请稍后重试。"
                    # status 进 code：上游 429（限流）和 5xx（挂了）要分开看，
                    # 两者的处置完全不同。取值来自 httpx 的响应码，不是自由文本。
                    error_code = f"upstream_http_{status}"
                else:
                    logger.warning("LLM stream request error: %s", exc)
                    error_msg = "抱歉，AI 服务暂时不可用，请稍后重试。"
                    error_code = "upstream_request"
                yield _error_frame(error_msg, error_code)
                full_answer = full_answer or error_msg
    except Exception:
        logger.exception("LLM stream failed")
        error_msg = "抱歉，AI 服务暂时不可用，请稍后重试。"
        yield _error_frame(error_msg, "internal")
        full_answer = full_answer or error_msg

    # 上面的 try 吞掉所有异常，所以这里总会执行：不论成败都有耗时可写。
    _answer_timing = AnswerTiming(
        prep_ms=_prep_ms,
        first_token_ms=(int((_first_token_at - _prep_t0) * 1000) if _first_token_at is not None else None),
        total_ms=int((_time.monotonic() - _prep_t0) * 1000),
        model=_served_model,
    )

    # reasoning 与 model 是这条日志里最贵的两个字段，别删：
    # 隐藏推理和可见答案共用同一个 max_tokens，所以「0 chars」的成因几乎总是
    # 「reasoning 把预算吃光了」—— 没有这两个数就分不清是模型选得不对、上游抽风、
    # 还是预算不够。而 provider 分不出 pro 和 flash（两者都是 deepseek），
    # 2026-08-01 那次排查因此得先去翻 Prometheus 的 model 标签才知道用的是哪个。
    # finish_reason 也别删：它是截断率的分母字段（每条回答都写），分子是下面那行
    # "answer truncated"。上限该不该从 2000 往上调，只看这两个数。
    logger.info(
        "chat/stream phase-2 LLM done in %.2fs (%d chars, reasoning=%d chars, "
        "session_id=%s, provider=%s, model=%s, reader=%s, finish_reason=%s)",
        _time.monotonic() - phase2_start,
        len(full_answer),
        reasoning_chars,
        chat_session_id,
        provider,
        model,
        bool(page_content),
        finish_reason,
    )

    # Empty-completion guard: the stream finished without ever producing an
    # answer token AND without emitting an error (an error path sets
    # ``full_answer = full_answer or error_msg``, so a still-empty
    # ``full_answer`` uniquely identifies "silent empty completion"). Left
    # alone we'd fall through to a bare ``done`` while the bubble is still on
    # the thinking placeholder — the frontend then hangs on "正在检索…"
    # forever with no answer, no error, and no retry. Surface it as an
    # ``error`` (mirrors the prep-error path above) so the client shows its
    # retry affordance, then close the stream. Nothing to citation-guard or
    # persist, so return early.
    if not received_first_token and not full_answer:
        logger.warning(
            "chat/stream produced no tokens and no error (session_id=%s, provider=%s)",
            chat_session_id, provider,
        )
        await note_early_end(
            redis,
            reason="empty_completion",
            provider=provider,
            user_id=user_id,
            session_id=chat_session_id,
            msg_len=len(message or ""),
        )
        empty_msg = "抱歉，本次未能生成任何回答内容，请重试。"
        yield _error_frame(empty_msg, "empty_completion")
        yield f"data: {json.dumps({'type': 'done'})}\n\n"
        return

    # 被 max_tokens 截断：告诉前端「没写完」，让它渲染「继续写完」。
    # ⚠️ 别把上面的 2000 当成真实上限：_with_reasoning_headroom 给推理模型再加 24000，
    # 所以 deepseek-v4-* 的实际额度是 26000（推理与正文共用）。2026-08-27 实测生产
    # 答案长度无截断悬崖、最长 12,883 字 —— 这条分支在默认模型下几乎不会走到，真正
    # 会撞上限的是 BYOK 选了非推理模型（额度就是 2000）或推理吃光预算的情况。
    # 详见 docs/OBSERVABILITY.md「上限的真实数字」。
    if finish_reason in TRUNCATED_FINISH_REASONS:
        logger.info(
            "chat/stream answer truncated (finish_reason=%s, chars=%d, session_id=%s, "
            "provider=%s, model=%s, reader=%s)",
            finish_reason, len(full_answer), chat_session_id, provider, model, bool(page_content),
        )
        yield f"data: {json.dumps({'type': 'truncated', 'reason': finish_reason})}\n\n"

    # Citation guard: rewrite any 【《X》第N卷】 not anchored in the
    # retrieved sources. The user has already seen the raw stream; we
    # emit a final 'citation_correction' event so the frontend can swap
    # the visible message to the corrected version, then persist only
    # the corrected version to chat_messages so reload + history are
    # canonical.
    #
    # SSE event ordering contract (must be preserved if events are
    # re-ordered later): no `token` events are emitted after
    # `citation_correction`. Frontend stream consumers in
    # frontend/src/pages/ChatPage.tsx and src/components/ReaderAIPanel.tsx
    # rely on this — once they swap the visible message to the corrected
    # text, a late `token` would re-append the LLM's raw output and
    # silently re-introduce the hallucination this guard exists to
    # prevent.
    cg_start = _time.monotonic()
    # Estimated spend of the served call (model/provider are the winning
    # attempt's after the stream loop; is_byok reflects platform vs BYOK).
    # Uses the raw full_answer, before the guard produces corrected_answer.
    record_llm_cost(
        model=model, provider=provider, is_byok=is_byok,
        prompt_messages=llm_messages, completion=full_answer,
    )
    sources = await _with_rescued_sources(full_answer, sources, sessionmaker)
    corrected_answer, _citation_mutations = enforce_citation_whitelist(full_answer, sources)
    # Quote verifier runs after citation_guard so flagged-and-stripped
    # citations don't carry their quotes into a second annotation. Chunk
    # misses are rechecked against the whole cited fascicle (fresh session,
    # same reason as the persist phase below — none is held across the stream).
    full_juan_check = None
    recheck_juans = juans_to_recheck(corrected_answer, sources)
    if recheck_juans:
        try:
            async with sessionmaker() as db_fj:
                full_juan_check = await load_full_juan_check(db_fj, recheck_juans)
        except Exception:
            logger.warning("chat/stream: quote full-juan fallback skipped", exc_info=True)
    corrected_answer, _quote_mutations = verify_quoted_content(
        corrected_answer, sources, full_juan_check=full_juan_check
    )
    trust_status = build_trust_status(
        corrected_answer,
        sources,
        citation_mutations=_citation_mutations,
        quote_mutations=_quote_mutations,
    )
    logger.info(
        "chat/stream phase-cg %.2fs (citations=%d, quotes=%d)",
        _time.monotonic() - cg_start,
        len(_citation_mutations),
        len(_quote_mutations),
    )
    # Emit one merged `citation_correction` event covering both
    # rewrites (citation + quote annotations) so the frontend swap is a
    # single state mutation rather than two.
    if _citation_mutations or _quote_mutations:
        yield (
            "data: "
            + json.dumps(
                {"type": "citation_correction", "content": corrected_answer},
                ensure_ascii=False,
            )
            + "\n\n"
        )

    yield (
        "data: "
        + json.dumps(
            {"type": "trust_status", "trust_status": trust_status.model_dump()},
            ensure_ascii=False,
        )
        + "\n\n"
    )

    # 回答完成后显示引用来源——先论点后论据，自然阅读顺序
    if sources:
        yield f"data: {json.dumps({'type': 'sources', 'sources': [s.model_dump() for s in sources]}, ensure_ascii=False)}\n\n"

    # --- Phase 3: persist messages + attachments ---
    # Fresh session so LLM-stream latency above didn't pin a pool slot.
    # Captured outside the block so the resulting yield happens after the
    # session is back in the pool (same reasoning as the prep block).
    #
    # Wrapped in try/except so a save-side failure (PG transient, unique
    # violation, etc.) still lets us emit ``done`` to the client. Without
    # this, an unhandled exception would escape the generator and the
    # frontend stream consumer would never see the completion event —
    # the user got their reply but the UI sits in "thinking…" until
    # they navigate away. The reply is unfortunately not persisted in
    # this failure mode; the alternative (silently retry / different
    # storage path) is out of scope for this refactor.
    assistant_msg_id: int | None = None
    if chat_session_id:
        save_start = _time.monotonic()
        try:
            async with sessionmaker() as db_save:
                # 「重新生成」= 替换：旧的那对随新答案同一事务删掉。失败答案不落库，
                # 旧的也留着 —— 点一下重新生成不能把原答案弄丢。
                if regenerate and not _is_failed_answer(corrected_answer):
                    await _delete_last_exchange(db_save, chat_session_id)
                assistant_msg_id = await _save_messages(
                    db_save, chat_session_id, message, corrected_answer, sources
                )
                if assistant_msg_id is not None:
                    log_mutations(assistant_msg_id, _citation_mutations)
                    log_quote_mutations(assistant_msg_id, _quote_mutations)
                await _mark_attachments_consumed(db_save, pending_attachment_ids)
                if assistant_msg_id is not None:
                    try:
                        await persist_answer_diagnostic(
                            db_save,
                            message_id=assistant_msg_id,
                            trust_status=trust_status,
                            citation_mutations=_citation_mutations,
                            quote_mutations=_quote_mutations,
                            timing=_answer_timing,
                        )
                    except Exception:
                        await db_save.rollback()
                        logger.exception(
                            "chat/stream diagnostic persist failed (message_id=%s)",
                            assistant_msg_id,
                        )
        except Exception:
            logger.exception(
                "chat/stream phase-3 save failed; user got the reply but it is "
                "not persisted (session_id=%s, user_id=%s)",
                chat_session_id, user_id,
            )
        logger.info(
            "chat/stream phase-3 save %.2fs (session_id=%s, assistant_msg_id=%s)",
            _time.monotonic() - save_start,
            chat_session_id,
            assistant_msg_id,
        )
        # db_save closed before the message_id yield below.

        # Emit the real chat_messages.id so the frontend can swap the
        # in-flight Date.now() placeholder. Without this, feedback /
        # share buttons on a freshly-streamed message PUT to a
        # nonexistent id — which is why the production feedback rate
        # has been zero despite the UI being wired in ChatPage.
        if assistant_msg_id is not None:
            yield (
                "data: "
                + json.dumps({"type": "message_id", "id": assistant_msg_id})
                + "\n\n"
            )
    else:
        await _record_anonymous_message(sessionmaker, corrected_answer)
        # 游客的附件同样只用一次。没答成的不标，好让读者带着原附件重试。
        if pending_attachment_ids and not _is_failed_answer(corrected_answer):
            try:
                async with sessionmaker() as db_save:
                    await _mark_attachments_consumed(db_save, pending_attachment_ids)
            except Exception:
                logger.exception("Failed to mark guest attachments consumed")
        if guest_result_id and not _is_failed_answer(corrected_answer):
            await stash_guest_result(
                redis,
                guest_result_id,
                {
                    "content": corrected_answer,
                    "sources": [s.model_dump() for s in sources] if sources else [],
                    "trust_status": trust_status.model_dump(),
                },
            )
    yield f"data: {json.dumps({'type': 'done'})}\n\n"


