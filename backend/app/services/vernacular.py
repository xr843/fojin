"""阅读器「白话」：选中一句，给出带标签的 AI 白话释义。

模型与提示词经 backend/eval/vernacular 评测过门才上线（见 GATE.md）：
默认 deepseek-v4-flash 关思考——n=40 盲评严重误译 1/40、p95 1.2 s；
默认思考档质量相近但 p95 53 s，不过延迟门。可用 settings.vernacular_model
切换（pro 关思考同样过门：严重 2/40、p95 2.7 s）。

结果按（提示词版本, 模型, 经, 选文, 近邻语境）缓存 30 天；只有缓存未命中才
消耗调用者的每日额度。

两种调用方式（mode）：
- selection：读者划选一句（默认，原有行为）。
- paragraph：阅读页「逐段白话对照」，前端把段落按句末标点切成 ≤200 字的块逐块请求。
  额度单独计（一屏就要好几块，不能和划选抢同一份）。上线门见 eval/vernacular/GATE_PARAGRAPH.md。
  第二轮起走提示词 para-v2：服务端把块按句末标点切成编号句子，模型逐句输出 JSON 数组，
  句数不等 / 某句为空 / 某句明显过短 → 重试一次，仍不合格就报错——绝不返回缺句的译文
  （第一轮 3 段严重里 2 段是静默漏译整句）。缓存键含 para-v2，与 selection（v1）不再共用。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from datetime import date

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.exceptions import LLMServiceError, ParagraphVernacularError, QuotaExceededError, TextNotFoundError
from app.models.text import BuddhistText
from app.services.llm_client import thinking_params
from app.services.vernacular_prompt import (
    PARAGRAPH_PROMPT_VERSION,
    PARAGRAPH_SYSTEM_PROMPT,
    PROMPT_VERSION,
    SYSTEM_PROMPT,
    build_paragraph_user_message,
    build_user_message,
)

logger = logging.getLogger(__name__)

FREE_DAILY_VERNACULAR_ANONYMOUS = 30
FREE_DAILY_VERNACULAR_USER = 200
# 逐段白话的每日新生成块数（缓存命中不计）。一卷约 30–80 块，游客够读两三卷
FREE_DAILY_PARAGRAPH_ANONYMOUS = 150
FREE_DAILY_PARAGRAPH_USER = 600
MODES = ("selection", "paragraph")
CACHE_TTL_SECONDS = 30 * 86400
# 缓存键只取紧邻选文的语境：同一句在不同选区边界下应命中同一条缓存
CACHE_CONTEXT_CHARS = 60


def resolve_model(mode: str = "selection") -> str:
    if mode == "paragraph" and settings.vernacular_paragraph_model:
        return settings.vernacular_paragraph_model
    return settings.vernacular_model or "deepseek-v4-flash"


def cache_key(model: str, text_id: int, sentence: str, before: str, after: str, version: str = PROMPT_VERSION) -> str:
    payload = json.dumps(
        {
            "v": version,
            "m": model,
            "t": text_id,
            "s": sentence,
            "b": before[-CACHE_CONTEXT_CHARS:],
            "a": after[:CACHE_CONTEXT_CHARS],
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    return "vern:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()


def quota_limit(mode: str, is_authenticated: bool) -> int:
    if mode == "paragraph":
        return FREE_DAILY_PARAGRAPH_USER if is_authenticated else FREE_DAILY_PARAGRAPH_ANONYMOUS
    return FREE_DAILY_VERNACULAR_USER if is_authenticated else FREE_DAILY_VERNACULAR_ANONYMOUS


def quota_key(mode: str, identity: str) -> str:
    # selection 沿用原键名，上线当天已有的计数不丢
    prefix = "vern_quota_para" if mode == "paragraph" else "vern_quota"
    return f"{prefix}:{identity}:{date.today().isoformat()}"


async def _check_quota(redis, identity: str | None, is_authenticated: bool, mode: str = "selection") -> None:
    """每日新生成额度。Redis 不可用时放行——STRICT_PATHS 的每分钟限流兜底。"""
    if redis is None or identity is None:
        return
    limit = quota_limit(mode, is_authenticated)
    key = quota_key(mode, identity)
    try:
        current = await redis.incr(key)
        if current == 1:
            await redis.expire(key, 86400)
    except Exception:
        logger.warning("vernacular quota check failed; allowing", exc_info=True)
        return
    if current > limit:
        raise QuotaExceededError(limit=limit)


async def _cache_get(redis, key: str) -> dict | None:
    if redis is None:
        return None
    try:
        raw = await redis.get(key)
    except Exception:
        logger.warning("vernacular cache read failed", exc_info=True)
        return None
    return json.loads(raw) if raw else None


async def _cache_set(redis, key: str, value: dict) -> None:
    if redis is None:
        return
    try:
        await redis.set(key, json.dumps(value, ensure_ascii=False), ex=CACHE_TTL_SECONDS)
    except Exception:
        logger.warning("vernacular cache write failed", exc_info=True)


async def _chat_json(model: str, system: str, user_msg: str, max_tokens: int, timeout: float = 30) -> dict:
    """单次非流式调用，返回模型输出的 JSON 对象。HTTP 错/截断/非 JSON 一律抛 LLMServiceError。"""
    if not settings.llm_api_key:
        raise LLMServiceError("白话释义未配置模型")
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_msg},
        ],
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
        **thinking_params(model, "off"),
    }
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(
                f"{settings.llm_api_url.rstrip('/')}/chat/completions",
                headers={"Authorization": f"Bearer {settings.llm_api_key}"},
                json=body,
            )
            resp.raise_for_status()
            data = resp.json()
    except httpx.HTTPError as e:
        logger.warning("vernacular LLM call failed: %r", e)
        raise LLMServiceError() from e

    choice = data["choices"][0]
    if choice.get("finish_reason") != "stop":
        logger.warning("vernacular LLM finish_reason=%s", choice.get("finish_reason"))
        raise LLMServiceError()
    try:
        parsed = json.loads(choice["message"].get("content") or "")
    except json.JSONDecodeError as e:
        logger.warning("vernacular LLM returned non-JSON")
        raise LLMServiceError() from e
    if not isinstance(parsed, dict):
        logger.warning("vernacular LLM returned non-object JSON")
        raise LLMServiceError()
    return parsed


async def call_llm(model: str, user_msg: str) -> tuple[str, bool]:
    """划选模式（v1）。返回 (译文, uncertain)。截断/空返回/非 JSON 一律视为失败，
    绝不把半句译文发给读者。"""
    parsed = await _chat_json(model, SYSTEM_PROMPT, user_msg, 800)
    translation = str(parsed.get("translation") or "").strip()
    if not translation:
        raise LLMServiceError()
    return translation, bool(parsed.get("uncertain"))


# ---- 逐段模式（para-v2）：切句 → 逐句译 → 校验 → 不合格重试一次 → 仍不合格报错 ----

# 句末标点；其后紧跟的收引号/括号归入本句（「……。」『……？』）
PARA_SENT_END = "。！？；：!?;"
PARA_CLOSERS = "」』）)〕】\"'”’"
_HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0003134f]")
# 某句白话的汉字数 < 原句汉字数 × 这个比例 → 判为明显漏译。白话一般比文言长，0.4 只拦「只剩个零头」
MIN_LENGTH_RATIO = 0.4
PARAGRAPH_MAX_ATTEMPTS = 2  # 首次 + 重试一次
PARAGRAPH_MAX_TOKENS = 1600  # 块 ≤200 字，逐句 JSON + 注释；v1 的 800 对整块偏紧
# 每次尝试的超时：两次合计 40 s，必须小于前端 getVernacular 的 45 s，否则重试完成前浏览器已放弃
PARAGRAPH_ATTEMPT_TIMEOUT_S = 20


def han_count(text: str) -> int:
    return len(_HAN_RE.findall(text))


def split_sentences(text: str) -> list[str]:
    """按句末标点（。！？；：及其后紧跟的收引号）把一块原文切成句；拼回去与原文（去首尾空白）逐字相同。
    不含汉字的碎片（孤立的收引号、标点）并入前一句，避免出现「译不出来」的空句。"""
    text = text.strip()
    pieces: list[str] = []
    start = i = 0
    while i < len(text):
        if text[i] in PARA_SENT_END:
            j = i + 1
            while j < len(text) and text[j] in PARA_CLOSERS:
                j += 1
            pieces.append(text[start:j])
            start = i = j
        else:
            i += 1
    if start < len(text):
        pieces.append(text[start:])
    out: list[str] = []
    for p in pieces:
        # 无汉字的碎片并入前一句；前一句本身无汉字（开头的孤立收引号）则把本句并过去
        if out and (han_count(p) == 0 or han_count(out[-1]) == 0):
            out[-1] += p
        else:
            out.append(p)
    return [p for p in out if p.strip()]


def strip_echoed_number(i: int, text: str) -> str:
    """模型偶尔把输入里的编号「3. 」抄进白话。只去掉与本条序号相同的前缀，别的数字不动。"""
    return re.sub(rf"^\s*{i}\s*[.．、]\s*", "", text, count=1)


def check_sentences(source: list[str], output: object) -> str | None:
    """校验模型逐句输出；合格返回 None，否则返回原因（写日志、进评测记录）。"""
    if not isinstance(output, list):
        return "sentences 不是数组"
    if len(output) != len(source):
        return f"句数不等：原文 {len(source)} 句，白话 {len(output)} 句"
    for i, (src, out) in enumerate(zip(source, output, strict=True), 1):
        if not isinstance(out, str) or not out.strip():
            return f"第 {i} 句白话为空"
        need = han_count(src) * MIN_LENGTH_RATIO
        if han_count(out) < need:
            return f"第 {i} 句白话过短：原句 {han_count(src)} 字，白话 {han_count(out)} 字"
    return None


async def call_llm_paragraph(
    model: str,
    *,
    sentences: list[str],
    title: str,
    translator: str | None,
    before: str,
    after: str,
) -> tuple[list[str], bool, int]:
    """返回 (逐句白话, uncertain, 尝试次数)。任何一次失败（HTTP/截断/非 JSON/句数/空句/过短）
    都重试，最多 PARAGRAPH_MAX_ATTEMPTS 次；全失败抛 ParagraphVernacularError。"""
    if not settings.llm_api_key:
        raise LLMServiceError("白话释义未配置模型")
    user_msg = build_paragraph_user_message(
        sentences=sentences, title=title, translator=translator, before=before, after=after
    )
    reasons: list[str] = []
    for attempt in range(1, PARAGRAPH_MAX_ATTEMPTS + 1):
        try:
            parsed = await _chat_json(
                model, PARAGRAPH_SYSTEM_PROMPT, user_msg, PARAGRAPH_MAX_TOKENS, PARAGRAPH_ATTEMPT_TIMEOUT_S
            )
        except LLMServiceError as e:
            reasons.append(f"调用失败：{e.message}")
            continue
        output = parsed.get("sentences")
        reason = check_sentences(sentences, output)
        if reason is None:
            vern = [strip_echoed_number(i, s).strip() for i, s in enumerate(output, 1)]
            return vern, bool(parsed.get("uncertain")), attempt
        logger.warning("vernacular paragraph attempt %d rejected: %s", attempt, reason)
        reasons.append(reason)
    logger.warning("vernacular paragraph gave up after %d attempts: %s", len(reasons), reasons)
    raise ParagraphVernacularError(reasons)


async def get_vernacular(
    db: AsyncSession,
    *,
    text_id: int,
    sentence: str,
    before: str,
    after: str,
    redis=None,
    quota_identity: str | None = None,
    quota_is_authenticated: bool = False,
    mode: str = "selection",
) -> dict:
    if mode not in MODES:
        raise ValueError(f"unknown vernacular mode: {mode}")
    text = await db.scalar(select(BuddhistText).where(BuddhistText.id == text_id))
    if text is None:
        raise TextNotFoundError(text_id=text_id)

    model = resolve_model(mode)
    version = PARAGRAPH_PROMPT_VERSION if mode == "paragraph" else PROMPT_VERSION
    key = cache_key(model, text_id, sentence, before, after, version)
    hit = await _cache_get(redis, key)
    if hit is not None:
        return {**hit, "cached": True}

    await _check_quota(redis, quota_identity, quota_is_authenticated, mode)
    if mode == "paragraph":
        sentences, uncertain, _attempts = await call_llm_paragraph(
            model,
            sentences=split_sentences(sentence),
            title=text.title_zh,
            translator=text.translator,
            before=before,
            after=after,
        )
        result = {
            "translation": "".join(sentences),
            "sentences": sentences,
            "uncertain": uncertain,
            "model": model,
            "prompt_version": PARAGRAPH_PROMPT_VERSION,
        }
        await _cache_set(redis, key, result)
        return {**result, "cached": False}

    translation, uncertain = await call_llm(
        model,
        build_user_message(
            sentence=sentence,
            title=text.title_zh,
            translator=text.translator,
            before=before,
            after=after,
        ),
    )
    result = {
        "translation": translation,
        "uncertain": uncertain,
        "model": model,
        "prompt_version": PROMPT_VERSION,
    }
    await _cache_set(redis, key, result)
    return {**result, "cached": False}
