"""「详细回答」的多轮检索：规划子问题与原文短语 → 检索 → 看过结果再按线索追查。

为什么（2026-12-03 DILAbot 同题对比，异家判官两位）：佛津详细回答 17 题输 2:15 / 5:12。
判官挑出的错多是**一次检索只用原问题**造成的：问玄奘西行背景，检索没调出《慈恩传》，
模型凭记忆写「十一岁出家」；问中观与唯识，没调出《中论》，把天台三谛当成中观；问念佛
只调出明清文献。DILAbot 是一个会多次调工具的 agent，它会分头去查人物、经论、辞典。

2026-12-18 再加两样（同样借鉴 DILAbot，它默认用的是更便宜的 DeepSeek V4.1 Flash，靠一题十来轮
「精确检索 + 读原文」答得深）：
- **原文短语精确检索**：问「五種不翻」，向量检索 5 段、10 段都调不出《翻譯名義集》，全文索引
  精确查「生善故不翻」前五条就有它（生产只读实测）。规划时让模型同时给出可能逐字出现在经文里的短语。
- **看过结果再追查**：第一轮之后把已找到的经名卷数与开头给模型看，它可以按线索再查至多
  FOLLOW_ROUNDS 轮，资料够了就停。每一步经 progress 推给前端（也让连接不会 30 秒无数据被判断流）。

做法：
1. 规划：关思考、温度 0，给 2–4 条子查询 + 至多 3 条原文短语。与主检索并行；失败或超时就当没有。
2. 每条子查询检索 3 段、每条短语精确检索至多 3 卷（跳过已有的卷，补读前后文；各用独立会话并行），
   合进 sources 与上下文。sources 一并下发：引文护栏按 sources 核对出处。
3. 追查：至多 FOLLOW_ROUNDS 轮；某轮什么新东西都没找到、模型说够了、出错或超时就停。
4. 追问（有上一问）只做第 1 步的语义子查询，与改动前相同。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import async_session
from app.services.detail_tools import Action, Found, parse_actions, run_action, same_title_note
from app.services.embedding import prime_embeddings
from app.services.rag_retrieval import retrieve_phrase_context, retrieve_rag_context

logger = logging.getLogger(__name__)

MAIN_CHUNKS = 10
EXPAND_CHARS = 300
SUBQUERY_CHUNKS = 3
MAX_SUBQUERIES = 4
MAX_PHRASES = 3
# 追查：规划之后至多再查几轮；每轮至多几次检索
FOLLOW_ROUNDS = 2
FOLLOW_MAX_SEARCHES = 3
# 准备阶段前端 30 秒无数据会判断流（client.ts STREAM_STALL_MS）。现在每一步都推进度、空档有心跳，
# 但单次调用仍要有上限；整个检索阶段也设总预算，超了就带着已找到的作答。
PLAN_TIMEOUT_S = 12
SUBQUERY_TIMEOUT_S = 12
FOLLOW_TIMEOUT_S = 15
LOOP_BUDGET_S = 60
# 追查时给模型看的已找到资料：每卷开头若干字
DIGEST_CHARS = 60
PHRASE_MIN_HAN = 3

PLAN_PROMPT = (
    "你是佛学文献检索助手。为了全面、准确地回答用户的问题，规划要到汉文大藏经与佛学辞典里做的检索。\n"
    "queries：2–4 条语义检索子查询。每条是一个短句，含具体的人名、经论名、术语或事件，各条覆盖问题的不同方面；"
    "优先指向根本经论（经、律、论本身）与一手史料（如僧传、行记），而不是后世通俗著作；"
    "问题涉及不同宗派或学说比较时，每一方各给一条。\n"
    "phrases：0–3 条你有把握会**逐字**出现在相关经文里的原文短语（繁体，3–12 字，如术语全称、名句、经文原句片段），"
    "用于全文精确检索；没有把握就留空，不要编造。\n"
    '只输出一个 JSON 对象，例如 {"queries": ["玄奘 出家 年岁 大慈恩寺三藏法师传", "中论 二谛 世俗谛 第一义谛"], '
    '"phrases": ["五種不翻", "生善故不翻"]}，不要解释。'
)

FOLLOW_PROMPT = (
    "你是佛学文献检索助手。下面是用户的问题，以及目前已检索到的资料（经名、卷数与开头）。\n"
    "判断资料是否足够准确、全面地回答：若还缺关键出处（如问题点名的经论、人物的一手史料、某句话的原始出处、"
    "资料里提到但还没查到的经论），给出至多 3 条补充检索；够了就结束。\n"
    "phrases 是会逐字出现在经文里的原文短语（繁体，3–12 字），queries 是语义检索短句。\n"
    '只输出一个 JSON 对象：够了输出 {"done": true}；要补查输出 {"done": false, "phrases": [...], "queries": [...]}，不要解释。'
)

# ── 第二版（2026-12-19，settings.detail_tools）：模型自己挑工具查，见 detail_tools ──────────
AGENT_MAIN_CHUNKS = 6
AGENT_ROUNDS = 4
AGENT_FIRST_ACTIONS = 6
AGENT_NEXT_ACTIONS = 4
AGENT_BUDGET_S = 75
# 提纲块的开头；prompt_builder 靠它认出「这次的资料是带提纲的」，追加相应的写作要求
OUTLINE_MARK = "【作答提纲】"

_TOOL_GUIDE = (
    "可用工具（tool）：\n"
    "- root：只在经、律、论本身里做语义检索（不含后世注疏）。q=含具体术语的短句。讲教义、修法时必用。\n"
    "- read：打开一部指定的书，读其中讲某事的一整段。title=书名（繁体，用藏经题名），q=要找的内容。"
    "人物生平读僧传、行状、行记；宗派主张读该宗自己的根本论典；修法读专讲修法的书。\n"
    "- phrase：全藏逐字查一句原文。q=繁体原文 4–12 字，须有把握逐字存在。查出处、名句、偈颂用。\n"
    "- parallel：对照异译。title=经名（繁体），q=该经里的一句原文（繁体，逐字）。一次取回各译本的对应段落；"
    "问出处、名句、译本差异时用，要比较异译就必须用它，不要靠 read 或 phrase 自己去配对。\n"
    "- works：按译者或作者列出藏内著述目录。q=人名（繁体）。问某人译了、写了什么时必用。\n"
    "- dict：查佛学辞典词条。q=术语或人名（繁体）。核对定义、年代、法相条目时用。\n"
)

AGENT_PLAN_PROMPT = (
    "你是佛学文献检索助手，要为一篇准确、全面、以根本原典为依据的回答准备资料。\n"
    "先想清楚：一位熟悉佛教文献的老师回答这个问题会讲哪几个方面，缺了哪个就不算答全。\n"
    "aspects：要点清单，每个不超过 30 字，具体到人名、书名、术语、情节或步骤。按题型想全：\n"
    "  教义、比较题（5–8 个）：名义、根本经论怎么说、关键概念逐个讲、两家争论的焦点、内部分歧、常见误解；\n"
    "  人物题（5–8 个）：生平关键情节与年代、师承、著译、主要思想、影响、史料异说；\n"
    "  问有哪些、译了什么（4–7 个）：按类别分，各类的代表作；\n"
    "  修法、持戒题（6–9 个）：准备、姿势或仪轨、具体步骤、次第、功课安排、常见问题与对治、禁忌；\n"
    "  出处题（2–4 个）：在哪部经哪一卷、上下文、异译怎么说、别的经里有没有同一句。\n"
    f"actions：第一轮要做的检索，至多 {AGENT_FIRST_ACTIONS} 个，覆盖各要点；先查根本经论与一手史料，再考虑后人注疏。"
    "比较两家学说时，两家各自的根本论典都要查。\n"
    + _TOOL_GUIDE +
    '只输出一个 JSON 对象，例如 {"aspects": ["中观：缘起即空、二谛"], "actions": [{"tool": "read", "title": "中論", "q": "二諦 世俗諦 第一義諦"}, '
    '{"tool": "root", "q": "三性 遍計所執 依他起 圓成實"}]}，不要解释。'
)

AGENT_NEXT_PROMPT = (
    "你是佛学文献检索助手。下面是用户的问题、回答要覆盖的要点，以及已做的检索和找到的内容。\n"
    "逐个要点检查：有没有可以引用的原典段落？没有、或只找到不切题的，就补查；同一件事换一种查法（换书名、换原文短语），"
    "不要重复已做过的检索。已找到的段落里提到更早的出处，去查那个出处。\n"
    f"每轮至多 {AGENT_NEXT_ACTIONS} 个检索；各要点都有切题原典了，或再查也不会有，就结束。\n"
    + _TOOL_GUIDE +
    '只输出一个 JSON 对象：够了输出 {"done": true}；要补查输出 {"done": false, "actions": [...]}，不要解释。'
)

_JSON_ARRAY_RE = re.compile(r"\[.*\]", re.S)
_JSON_OBJECT_RE = re.compile(r"\{.*\}", re.S)
_HAN_RE = re.compile(r"[\u3400-\u9fff]")


@dataclass
class Plan:
    queries: list[str] = field(default_factory=list)
    phrases: list[str] = field(default_factory=list)


@dataclass
class FollowUp:
    done: bool = True
    queries: list[str] = field(default_factory=list)
    phrases: list[str] = field(default_factory=list)


def _clean_queries(items, question: str, limit: int) -> list[str]:
    out: list[str] = []
    for it in items if isinstance(items, list) else []:
        q = str(it).strip()
        if 2 <= len(q) <= 60 and q != question.strip() and q not in out:
            out.append(q)
    return out[:limit]


def _clean_phrases(items, limit: int) -> list[str]:
    out: list[str] = []
    for it in items if isinstance(items, list) else []:
        p = str(it).strip()
        # 两字词（般若）全藏到处都是，精确检索没有区分度；太长的多半是模型自己组织的句子
        if PHRASE_MIN_HAN <= len(_HAN_RE.findall(p)) <= 20 and p not in out:
            out.append(p)
    return out[:limit]


def _load_json(raw: str, pattern: re.Pattern):
    m = pattern.search(raw or "")
    if not m:
        return None
    try:
        return json.loads(m.group(0))
    except ValueError:
        return None


def parse_subqueries(raw: str, question: str) -> list[str]:
    """Model output (JSON array) → up to MAX_SUBQUERIES distinct short queries (never the question itself)."""
    return _clean_queries(_load_json(raw, _JSON_ARRAY_RE), question, MAX_SUBQUERIES)


def parse_plan(raw: str, question: str) -> Plan:
    """新格式 {"queries": [...], "phrases": [...]}；旧格式（只有数组）仍认，当作 queries。"""
    obj = _load_json(raw, _JSON_OBJECT_RE)
    if isinstance(obj, dict):
        return Plan(
            queries=_clean_queries(obj.get("queries"), question, MAX_SUBQUERIES),
            phrases=_clean_phrases(obj.get("phrases"), MAX_PHRASES),
        )
    return Plan(queries=parse_subqueries(raw, question))


def parse_followup(raw: str) -> FollowUp:
    """解析不了、或没给任何补查，都算「查完了」——宁可少查，不能卡住。"""
    obj = _load_json(raw, _JSON_OBJECT_RE)
    if not isinstance(obj, dict) or obj.get("done") is True:
        return FollowUp(done=True)
    phrases = _clean_phrases(obj.get("phrases"), FOLLOW_MAX_SEARCHES)
    queries = _clean_queries(obj.get("queries"), "", FOLLOW_MAX_SEARCHES)
    room = FOLLOW_MAX_SEARCHES - len(phrases)
    queries = queries[: max(room, 0)]
    if not phrases and not queries:
        return FollowUp(done=True)
    return FollowUp(done=False, queries=queries, phrases=phrases)


LlmCall = Callable[[list[dict], int], Awaitable[str]]
Progress = Callable[[dict], None]


async def plan_subqueries(question: str, llm_call: LlmCall, prev_query: str | None = None) -> Plan:
    # 追问（「他为什么要西行？」）要连上一问一起给，否则子查询不知道「他」是谁
    user = f"上一问：{prev_query[:200]}\n本问：{question[:500]}" if prev_query else question[:500]
    messages = [{"role": "system", "content": PLAN_PROMPT}, {"role": "user", "content": user}]
    try:
        raw = await asyncio.wait_for(llm_call(messages, 400), timeout=PLAN_TIMEOUT_S)
    except Exception:
        logger.warning("detail planner failed; answering with main retrieval only", exc_info=True)
        return Plan()
    plan = parse_plan(raw, question)
    logger.info("detail planner: queries=%s phrases=%s", plan.queries, plan.phrases)
    return plan


def _digest(sources: list) -> str:
    lines = []
    for s in sources:
        title = getattr(s, "title_zh", None) or "（无题）"
        head = re.sub(r"\s+", "", getattr(s, "chunk_text", "") or "")[:DIGEST_CHARS]
        lines.append(f"- 《{title}》第{s.juan_num}卷：{head}")
    return "\n".join(lines)


async def _follow_up(
    question: str, prev_query: str | None, sources: list, llm_call: LlmCall
) -> FollowUp:
    asked = f"上一问：{prev_query[:200]}\n本问：{question[:500]}" if prev_query else question[:500]
    user = f"{asked}\n\n已检索到的资料：\n{_digest(sources)}"
    messages = [{"role": "system", "content": FOLLOW_PROMPT}, {"role": "user", "content": user}]
    try:
        raw = await asyncio.wait_for(llm_call(messages, 300), timeout=FOLLOW_TIMEOUT_S)
    except Exception:
        logger.warning("detail follow-up failed; answering with what was found", exc_info=True)
        return FollowUp(done=True)
    got = parse_followup(raw)
    logger.info("detail follow-up: done=%s queries=%s phrases=%s", got.done, got.queries, got.phrases)
    return got


async def retrieve_detail_context(
    db: AsyncSession,
    question: str,
    *,
    llm_call: LlmCall | None,
    prev_query: str | None = None,
    named_works: list[str] | None = None,
    loop_llm_call: LlmCall | None = None,
    progress: Progress | None = None,
) -> tuple[list, str]:
    """(sources, context_text) for a detailed answer: main retrieval + planned searches + follow-ups."""
    if settings.detail_tools and llm_call and not prev_query:
        return await retrieve_with_tools(
            db, question, llm_call=llm_call, loop_llm_call=loop_llm_call, named_works=named_works, progress=progress,
        )
    t0 = time.monotonic()

    def report(step: dict) -> None:
        if progress is not None:
            try:
                progress(step)
            except Exception:  # 进度只是显示，绝不能拖垮作答
                logger.debug("progress callback failed", exc_info=True)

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
    report({"kind": "main", "n": len(sources)})
    plan = await plan_task if plan_task else Plan()
    if prev_query:
        # 追问只用语义子查询（同 12-18 之前），不做原文精确检索与追查。真实提问 123 题实测：
        # 首问、贴原文用多轮后逐字 98.3% / 100%、卷号 97.4% / 100%；追问上多轮没有可测的好处，
        # 而同一份现行代码跑两次，追问的数字本身就起伏 2–3 个点（见 eval/README「噪声」）。
        plan.phrases = []
    if not plan.queries and not plan.phrases:
        return sources, context

    taken = {(x.text_id, x.juan_num) for x in sources}
    extra_blocks: list[str] = []
    # 每条检索自己还会开约 4 个会话；限 2 条同时跑，免得两个详细回答叠在一起挤满连接池
    gate = asyncio.Semaphore(2)

    async def run(kind: str, q: str, exclude: frozenset):
        # 各用独立会话：检索内部出错会 rollback 它所在的会话——用主会话会连带回滚这次提问
        # 已 flush 未提交的额度扣减。
        try:
            async with gate, async_session() as sub_db:
                if kind == "phrase":
                    coro = retrieve_phrase_context(sub_db, q, exclude_juans=exclude, expand_chars=EXPAND_CHARS)
                else:
                    coro = retrieve_rag_context(
                        sub_db, q, max_chunks=SUBQUERY_CHUNKS, expand_chars=EXPAND_CHARS,
                        exclude_juans=exclude, chunks_only=True,
                    )
                return await asyncio.wait_for(coro, timeout=SUBQUERY_TIMEOUT_S)
        except Exception:
            logger.warning("detail %s retrieval failed (%r)", kind, q, exc_info=True)
            return None

    async def round_(queries: list[str], phrases: list[str]) -> int:
        nonlocal sources
        exclude = frozenset(taken)
        jobs = [("query", q) for q in queries] + [("phrase", p) for p in phrases]
        added = 0
        for (kind, q), got in zip(jobs, await asyncio.gather(*(run(k, q, exclude) for k, q in jobs)), strict=True):
            new_sources = []
            if got:
                sub_sources, sub_ctx = got
                # 并行的几条之间可能撞同一卷：只留第一次出现的出处（上下文块重复一次无害）
                new_sources = [x for x in sub_sources if (x.text_id, x.juan_num) not in taken]
                if new_sources:
                    taken.update((x.text_id, x.juan_num) for x in new_sources)
                    sources = [*sources, *new_sources]
                    label = "精确检索原文" if kind == "phrase" else "检索子问题"
                    extra_blocks.append(f"[{label}：{q}]\n{sub_ctx}")
            added += len(new_sources)
            report({"kind": kind, "q": q, "n": len(new_sources)})
        return added

    await round_(plan.queries, plan.phrases)

    follow_llm = None if prev_query else (loop_llm_call or llm_call)
    for _ in range(FOLLOW_ROUNDS):
        if follow_llm is None or time.monotonic() - t0 > LOOP_BUDGET_S:
            break
        report({"kind": "review"})
        nxt = await _follow_up(question, prev_query, sources, follow_llm)
        if nxt.done:
            break
        if await round_(nxt.queries, nxt.phrases) == 0:
            break

    if extra_blocks:
        context = context + "\n\n" + "\n\n".join(extra_blocks)
    return sources, context


def parse_agent_plan(raw: str) -> tuple[list[str], list[Action]]:
    obj = _load_json(raw, _JSON_OBJECT_RE)
    if not isinstance(obj, dict):
        return [], []
    aspects = [str(a).strip()[:40] for a in obj.get("aspects") or [] if str(a).strip()] if isinstance(obj.get("aspects"), list) else []
    return aspects[:9], parse_actions(obj.get("actions"), AGENT_FIRST_ACTIONS)


def parse_agent_next(raw: str) -> list[Action]:
    """空列表 = 结束（模型说够了、或输出解析不了——宁可少查，不能卡住）。"""
    obj = _load_json(raw, _JSON_OBJECT_RE)
    if not isinstance(obj, dict) or obj.get("done") is True:
        return []
    return parse_actions(obj.get("actions"), AGENT_NEXT_ACTIONS)


def _agent_log(action: Action, found: Found) -> str:
    if found.sources:
        got = "；".join(
            f"《{getattr(s, 'title_zh', '') or '（无题）'}》第{s.juan_num}卷「{re.sub(chr(10), '', s.chunk_text or '')[:70]}」"
            for s in found.sources
        )
    else:
        got = found.note or "没有新结果"
    return f"- {action.tool} {action.label} → {got}"


async def retrieve_with_tools(
    db: AsyncSession,
    question: str,
    *,
    llm_call: LlmCall,
    loop_llm_call: LlmCall | None = None,
    named_works: list[str] | None = None,
    progress: Progress | None = None,
) -> tuple[list, str]:
    """第二版「详细回答」检索：列提纲 → 挑工具查 → 看结果补查（至多 AGENT_ROUNDS 轮）。
    只用于首问与贴原文；追问仍走 retrieve_detail_context 的旧路径。"""
    t0 = time.monotonic()

    def report(step: dict) -> None:
        if progress is not None:
            try:
                progress(step)
            except Exception:
                logger.debug("progress callback failed", exc_info=True)

    async def ask(call: LlmCall, system: str, user: str, cap: int, timeout: float) -> str:
        try:
            return await asyncio.wait_for(
                call([{"role": "system", "content": system}, {"role": "user", "content": user}], cap), timeout=timeout
            )
        except Exception:
            logger.warning("detail agent: model call failed", exc_info=True)
            return ""

    plan_task = asyncio.create_task(ask(llm_call, AGENT_PLAN_PROMPT, question[:800], 900, PLAN_TIMEOUT_S + 8))
    try:
        sources, main_context = await retrieve_rag_context(
            db, question, named_works=named_works, max_chunks=AGENT_MAIN_CHUNKS, expand_chars=EXPAND_CHARS,
        )
    except BaseException:
        plan_task.cancel()
        raise
    report({"kind": "main", "n": len(sources)})
    aspects, actions = parse_agent_plan(await plan_task)
    logger.info("detail agent plan: aspects=%s actions=%s", aspects, [(a.tool, a.label) for a in actions])

    taken = {(s.text_id, s.juan_num) for s in sources}
    # 已读过的段（含相邻段：read 前后各补 600 字，邻段多半已经在里面）
    read: set[tuple[int, int, int]] = set()
    done: set[Action] = set()
    log = [
        "- 初次检索 → " + ("；".join(f"《{s.title_zh}》第{s.juan_num}卷" for s in sources) or "没有结果")
    ]
    blocks: list[str] = []
    seen_context: set[str] = set()
    gate = asyncio.Semaphore(3)

    async def run(action: Action, exclude: frozenset) -> Found:
        try:
            async with gate, async_session() as sub_db:
                return await asyncio.wait_for(run_action(sub_db, action, exclude, frozenset(read)), timeout=SUBQUERY_TIMEOUT_S)
        except Exception:
            logger.warning("detail tool %s failed (%r)", action.tool, action.label, exc_info=True)
            return Found(note="这次检索出错")

    for _ in range(AGENT_ROUNDS):
        actions = [a for a in actions if a not in done]
        if not actions:
            break
        done.update(actions)
        exclude = frozenset(taken)
        await prime_embeddings([a.q for a in actions if a.tool in ("root", "read")])
        for action, found in zip(actions, await asyncio.gather(*(run(a, exclude) for a in actions)), strict=True):
            log.append(_agent_log(action, found))
            report({"kind": action.tool, "q": action.label, "n": found.n})
            if found.context and found.context not in seen_context:
                seen_context.add(found.context)
                blocks.append(found.context)
            # 同一卷的另一段也留作出处：引文护栏按 (书, 卷) 的所有片段核对
            sources = [*sources, *found.sources]
            taken.update((s.text_id, s.juan_num) for s in found.sources)
            read.update((s.text_id, s.juan_num, (s.chunk_index or 0) + d) for s in found.sources for d in (-1, 0, 1))
        if time.monotonic() - t0 > AGENT_BUDGET_S:
            break
        report({"kind": "review"})
        user = (
            f"问题：{question[:800]}\n\n要点：\n" + "\n".join(f"{i + 1}. {a}" for i, a in enumerate(aspects))
            + "\n\n已做的检索：\n" + "\n".join(log)
        )
        actions = parse_agent_next(await ask(loop_llm_call or llm_call, AGENT_NEXT_PROMPT, user, 500, FOLLOW_TIMEOUT_S))

    logger.info("detail agent: %d searches, %d sources, %.1fs", len(done), len(sources), time.monotonic() - t0)
    outline = ""
    if aspects:
        outline = (
            OUTLINE_MARK + "（检索前列出的要点，供安排结构；哪个要点没有资料支撑，就如实说明没有查到，不要凭记忆补引文）\n"
            + "\n".join(f"{i + 1}. {a}" for i, a in enumerate(aspects)) + "\n\n"
        )
    # 有针对性查来的在前：总长超限时从尾部截断，先丢泛检索的
    return sources, outline + await same_title_note(db, sources) + "\n\n".join([*blocks, main_context])
