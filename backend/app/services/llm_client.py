"""LLM provider adapters and config resolution.

Extracted verbatim from ``app.services.chat`` (P1-3 god-file split):
provider URL/model tables, Anthropic wire-format adapters, reasoning-model
token headroom, BYOK error mapping, and primary/override/fallback config
resolution. NOTE: ``_build_llm_http_client`` deliberately stays in
``app.services.chat`` — tests patch ``app.services.chat.httpx`` to
intercept client construction, and moving it would silently break them.
"""

import logging

import httpx

from app.config import settings
from app.core.crypto import decrypt_api_key
from app.core.exceptions import ServiceError
from app.core.url_security import normalize_public_https_url
from app.models.user import User

logger = logging.getLogger(__name__)


PROVIDER_URLS = {
    # 国内
    "deepseek": "https://api.deepseek.com/v1",
    "dashscope": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "zhipu": "https://open.bigmodel.cn/api/paas/v4",
    "moonshot": "https://api.moonshot.cn/v1",
    # Kimi Code 会员订阅 Key（sk-kimi- 前缀）只在 coding 端点有效，开放平台
    # api.moonshot.cn 对它一律回 401（issue #1253）。模型 ID 见
    # https://www.kimi.com/code/docs/en/ （k3 / k3-256k / kimi-for-coding /
    # kimi-for-coding-highspeed，OpenAI 兼容）。
    "kimi_code": "https://api.kimi.com/coding/v1",
    "doubao": "https://ark.cn-beijing.volces.com/api/v3",
    "minimax": "https://api.minimax.chat/v1",
    "stepfun": "https://api.stepfun.com/v1",
    "baichuan": "https://api.baichuan-ai.com/v1",
    "yi": "https://api.lingyiwanwu.com/v1",
    "siliconflow": "https://api.siliconflow.cn/v1",
    # 国际
    "openai": "https://api.openai.com/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai",
    "groq": "https://api.groq.com/openai/v1",
    "mistral": "https://api.mistral.ai/v1",
    "xai": "https://api.x.ai/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "anthropic": "https://api.anthropic.com/v1",
}

# Provider → default model
PROVIDER_DEFAULT_MODELS = {
    # 国内
    "deepseek": "deepseek-v4-flash",
    # 2026-07-31 按厂商官方模型列表核对。这里比目录更要紧：自带 Key 但没指定模型的
    # 用户走的就是这个默认值，而 qwen3.6-plus 已经从阿里的列表里消失了 —— 那种情况
    # 不是"退回上一代"，是直接 model not found。
    "dashscope": "qwen3.7-plus",
    "zhipu": "glm-5.2",
    "moonshot": "kimi-k3",
    # 默认取会员门槛最低的 kimi-for-coding（Andante 档可用）；k3 要 Moderato 及以上。
    "kimi_code": "kimi-for-coding",
    "doubao": "doubao-seed-2-1-pro-260628",   # 1.5 已落后两代
    "minimax": "MiniMax-Text-01",
    "stepfun": "step-1-8k",
    "baichuan": "Baichuan4-Air",
    "yi": "yi-lightning",
    "siliconflow": "Qwen/Qwen2.5-7B-Instruct",
    # 国际
    "openai": "gpt-5.6-luna",
    # gemini-2.0 系列 2026-06 已停服（官方文档标 Shut down）
    "gemini": "gemini-3.6-flash",
    "groq": "llama-3.3-70b-versatile",
    "mistral": "mistral-small-latest",
    "xai": "grok-2-latest",
    "openrouter": "openai/gpt-5.6-luna",
    "anthropic": "claude-sonnet-5",
}

# Anthropic uses a different API format; detect by provider or URL
ANTHROPIC_API_VERSION = "2023-06-01"

# Kimi Code 会员端点只接受 temperature=1 或不携带 —— 我们固定发 0.7/0.3，它回
# 400 "invalid temperature: only 1 is allowed for this model"（issue #1253 实测
# 2026-09-24）。preset provider 和「自定义」填该端点两种路径都要覆盖，所以按
# provider 或 URL 双重判定。不携带而不是发 temperature=1：1 是端点当前的实现
# 细节，不携带才是协议上"用上游默认"的稳妥写法。
_NO_TEMPERATURE_PROVIDERS = frozenset({"kimi_code"})
_NO_TEMPERATURE_URL_MARKERS = ("api.kimi.com/coding", "api.kimi.ai/coding")


def openai_temperature_kwargs(provider: str | None, api_url: str, temperature: float) -> dict:
    """端点不接受固定采样温度时返回空 dict，否则返回 {"temperature": t}。

    调用方 ``**`` 展开进 OpenAI 兼容请求体；返回空 dict 即不携带该字段。
    """
    if provider in _NO_TEMPERATURE_PROVIDERS or any(m in api_url for m in _NO_TEMPERATURE_URL_MARKERS):
        return {}
    return {"temperature": temperature}


def _is_anthropic(api_url: str, provider: str | None = None) -> bool:
    return provider == "anthropic" or "api.anthropic.com" in api_url


def _build_anthropic_headers(api_key: str) -> dict:
    return {
        "x-api-key": api_key,
        "anthropic-version": ANTHROPIC_API_VERSION,
        "content-type": "application/json",
    }


def _convert_messages_for_anthropic(messages: list[dict]) -> tuple[str, list[dict]]:
    """Extract system prompt and convert messages to Anthropic format."""
    system = ""
    user_messages = []
    for m in messages:
        if m["role"] == "system":
            system = m["content"] if not system else system + "\n\n" + m["content"]
        else:
            user_messages.append({"role": m["role"], "content": m["content"]})
    return system, user_messages


# Reasoning models (deepseek-v4*, deepseek-reasoner, *-thinking, o1/o3) emit
# hidden reasoning_content that shares the max_tokens budget with the visible
# answer. A tight cap — notably the 30 used for session titles — gets fully
# consumed by the reasoning trace, leaving content empty / answers truncated.
# bare "reasoner"/"thinking" are intentional broad substring matches (catch any
# provider's *-reasoner / *-thinking variant); "deepseek-v4" is explicit since
# its reasoning isn't reflected in the name. "deepseek-flash" 是 2026-10-17 起官方
# 推荐的新名（V4.1-Flash-1017）——旧名 deepseek-v4-flash 只是「暂时」路由过去；
# 漏认它实测 45/90 答案被 length 截断（总额度只剩 2000）。
_REASONING_MODEL_MARKERS = (
    "deepseek-v4", "deepseek-flash", "reasoner", "thinking", "-o1", "-o3", "/o1", "/o3",
)


def _is_reasoning_model(model: str | None) -> bool:
    m = (model or "").lower()
    return any(k in m for k in _REASONING_MODEL_MARKERS)


# 隐藏推理与可见答案共用同一个 max_tokens。这个额度必须大到「推理再长也饿不死
# 答案」——它是天花板不是目标，推理少的模型（pro 实测只用约 1k）一分钱都不多花。
#
# 曾经是 4000，那是 2026-06-23 针对**标题**（30 token 上限）定的，从没在「重推理
# 模型 + 完整 RAG 答案」上验证过。2026-08-01 生产实测把它打穿：同一问题、同一把
# BYOK Key、同一端点，只换模型 ——
#   deepseek-v4-pro    8 个推理事件、首字 11.2s、1,515 字、38s 完成
#   deepseek-v4-flash  57–66 个推理事件、11,826 字符推理（≈7,884 token）、正文 0 字
# 而当时整个上限只有 2000+4000=6000：推理独自顶穿天花板，模型被 length 截断，
# 正文一个 token 都没轮到，用户等 60–69 秒只拿到「未能生成任何回答内容」。
# 24000 ≈ 实测推理量的 3 倍，相对该档 384K 的最大输出仍是很小的一块。
_REASONING_HEADROOM_TOKENS = 24000


def _with_reasoning_headroom(model: str | None, max_tokens: int) -> int:
    """Add budget for hidden reasoning_content on reasoning models so the
    visible answer isn't starved. max_tokens is a ceiling, not a target, so
    this is ~free for responses that don't hit the old cap — it only prevents
    reasoning from eating the entire short cap (empty titles) or truncating
    long answers."""
    return max_tokens + _REASONING_HEADROOM_TOKENS if _is_reasoning_model(model) else max_tokens


# 思考档位。**与 _is_reasoning_model 是两个不同的名单，不要合并**：那个名单管
# 「要不要留推理额度」，宁可多算（o1/o3/*-thinking 都算上，多留额度无害）；这个
# 名单管「往请求体里塞私有字段」，只能少算 —— 除 Anthropic 外的七家共用同一个
# OpenAI 兼容 body builder，把 DeepSeek 的字段发给 OpenAI / Gemini 会被 400 拒掉，
# 那位自带 Key 的用户直接问不出话。所以这里只列**官方文档写明支持**的型号。
# 见 api-docs.deepseek.com/guides/thinking_mode/
_THINKING_CAPABLE_MARKERS = ("deepseek-v4", "deepseek-flash")

# 官方接受的档位。"off" 是我们这侧的叫法，映射到 thinking.type=disabled；
# 不要用 Anthropic 格式的 reasoning.effort=none，DeepSeek 的兼容端点不认。
_THINKING_EFFORTS = ("low", "high", "max")


def thinking_params(model: str | None, effort: str | None) -> dict:
    """DeepSeek V4 思考档位对应的请求体字段；不适用时返回空 dict。

    ``effort`` 取值：``None``/``""`` 不发任何字段（= 上游默认，官方默认是 high）、
    ``"off"`` 关闭思考、``"low"``/``"high"``/``"max"`` 显式指定档位。

    为什么默认是「什么都不发」而不是显式 high：默认必须与配置这个开关之前的线上
    行为逐字节相同，否则开关本身就成了一次未经 eval 的答案改动。

    2026-08-13 生产实测，同一条真实提示词、同一模型 deepseek-v4-pro，各跑两次 ——
    首个正文字：不带参数 77.1s / 187.9s，low 档 29.3s / 15.7s，关闭 1.0s / 1.2s。
    等待时间几乎全是隐藏推理（正文要等推理吐完才开始流）。
    """
    if not effort:
        return {}
    m = (model or "").lower()
    if not any(k in m for k in _THINKING_CAPABLE_MARKERS):
        return {}
    e = effort.strip().lower()
    if e == "off":
        return {"thinking": {"type": "disabled"}}
    if e in _THINKING_EFFORTS:
        return {"thinking": {"type": "enabled"}, "reasoning_effort": e}
    # 非法值当作没配：.env 里一个笔误不该让全站每一次问答都吃 400。
    logger.warning(
        "未知的思考档位 %r，已忽略（可选：off / %s）", effort, " / ".join(_THINKING_EFFORTS)
    )
    return {}


def configured_thinking_params(model: str | None) -> dict:
    """正式问答用的档位 —— 取自 ``settings.chat_reasoning_effort``。

    单独一个函数而不是让 chat.py 直接读 settings：调用点有三处（流式、非流式、
    eval），读配置的口径必须只有一份，否则迟早会有一处忘了跟着改。
    """
    return thinking_params(model, settings.chat_reasoning_effort)


def _build_anthropic_body(model: str, messages: list[dict], *, temperature: float = 0.7,
                          max_tokens: int = 2000, stream: bool = False) -> dict:
    system, user_messages = _convert_messages_for_anthropic(messages)
    body: dict = {"model": model, "messages": user_messages, "temperature": temperature, "max_tokens": max_tokens}
    if system:
        body["system"] = system
    if stream:
        body["stream"] = True
    return body


async def read_error_body(exc: Exception, limit: int = 500) -> str:
    """取上游错误响应的正文；**流式响应必须先 aread**，否则 .text 抛 ResponseNotRead。

    2026-08-13：流式路径的 except 块直接取 ``exc.response.text``，于是错误处理器
    自己崩了，401 / 429 / 5xx 一律掉进最外层 ``except Exception``，用户永远只看到
    「抱歉，AI 服务暂时不可用」，归因码也全成了 internal。

    读完 body 还有第二个好处：``_byok_error_message`` 靠 body 里的关键词分辨
    「模型 ID 不存在」「余额不足」「Key 无效」—— 读不到 body 时它只能一律回落到
    「Key 无效」，等于把三种配置错误说成同一种。

    ⚠️ 非流式响应（``client.post``）本来就已读，aread 是幂等的空操作，安全。
    """
    resp = getattr(exc, "response", None)
    if resp is None:
        return "N/A"
    try:
        await resp.aread()
        return resp.text[:limit]
    except Exception:
        return "N/A"


def _byok_error_message(exc: Exception, status: int | None) -> str:
    """Map upstream BYOK errors to user-friendly Chinese messages.

    Many users see "API Key 无效或已过期" when the actual cause is a wrong
    model ID or insufficient balance — DashScope/DeepSeek/etc. tend to
    return 401/400/404 with descriptive bodies that we should surface.
    """
    body = ""
    if isinstance(exc, httpx.HTTPStatusError) and exc.response is not None:
        try:
            body = exc.response.text[:600]
        except Exception:
            body = ""
    body_low = body.lower()

    # Model-not-found / model-not-authorized — most common foot-gun
    model_signals = ("model not found", "model_not_found", "modelnotfound", "no such model",
                     "does not exist", "not exist", "unsupported model", "invalid model",
                     "model 不存在", "模型不存在", "未开通", "无权访问")
    if any(sig in body_low for sig in (s.lower() for s in model_signals)):
        return "AI 服务返回：所选模型 ID 不存在或您的账号未开通该模型，请在个人中心检查「模型」字段（建议点击下方推荐预设）。"

    # Insufficient balance / quota
    balance_signals = ("insufficient balance", "insufficient_balance", "no balance",
                       "balance is insufficient", "quota exceeded", "out of credits",
                       "余额不足", "额度不足", "欠费", "余额")
    if any(sig in body_low for sig in (s.lower() for s in balance_signals)):
        return "AI 服务返回：您的 API 账户余额不足或额度耗尽，请前往服务商控制台充值。"

    # Auth failure — actual key invalid
    auth_signals = ("invalid api key", "invalid_api_key", "incorrect api key",
                    "authentication", "unauthorized", "api key 无效", "key 无效")
    if status == 401 and any(sig in body_low for sig in (s.lower() for s in auth_signals)):
        return "您的 API Key 无效或已过期，请在个人中心重新配置。"

    # Fixed-temperature rejection — e.g. Kimi Code coding endpoint only accepts
    # temperature=1 or the field omitted (issue #1253). With the kimi_code preset
    # we omit it; this branch covers users pointing a "custom" provider at such
    # an endpoint (and any other upstream with the same restriction).
    if status == 400 and "temperature" in body_low:
        return "AI 服务返回 400：该模型不接受自定义 temperature 值（部分端点仅允许固定采样温度），请改用该服务商的推荐预设配置。"

    # Status-only fallbacks (couldn't recognize body, but status hints at cause)
    if status == 401:
        return "AI 服务返回 401（认证失败）：请检查个人中心 API Key 是否正确，或确认所选模型是否已开通。"
    if status == 404:
        return "AI 服务返回 404：所选模型 ID 不存在，请在个人中心检查「模型」字段（建议点击下方推荐预设）。"
    if status == 429:
        return "AI 服务返回 429：触发限流，请稍后重试或升级您的服务商套餐。"
    if status is not None:
        return f"AI 服务返回错误（HTTP {status}），请稍后重试或检查个人中心配置。"
    return "抱歉，AI 服务暂时不可用，请稍后重试。"


def _detect_model_from_url(api_url: str) -> str:
    """Infer a default model name from the API URL when LLM_MODEL is empty."""
    for provider, url in PROVIDER_URLS.items():
        if url in api_url or api_url in url:
            return PROVIDER_DEFAULT_MODELS[provider]
    return "gpt-4o-mini"


def _resolve_llm_config(user: User | None) -> tuple[str, str, str, bool, str]:
    """Return (api_url, api_key, model, is_byok, provider) based on user's BYOK or platform default."""
    if user and user.encrypted_api_key:
        try:
            key = decrypt_api_key(user.encrypted_api_key, user.api_key_kdf_version)
        except Exception as exc:
            logger.warning("Failed to decrypt user %s API key: %s", user.id, exc)
            raise ServiceError("您的 API Key 解密失败，请在个人中心重新配置。") from None

        provider = user.api_provider or "openai"
        if provider == "custom":
            try:
                url = normalize_public_https_url(user.api_custom_url, label="自定义 API 地址")
            except ValueError as exc:
                raise ServiceError(f"自定义 API 地址不安全：{exc}") from None
            model = user.api_model or "gpt-4o-mini"
        else:
            url = PROVIDER_URLS.get(provider, settings.llm_api_url)
            model = user.api_model or PROVIDER_DEFAULT_MODELS.get(provider, settings.llm_model)
        return url, key, model, True, provider
    url = settings.llm_api_url or "https://api.openai.com/v1"
    model = settings.llm_model or _detect_model_from_url(url)
    return url, settings.llm_api_key, model, False, "openai"


def _resolve_with_model_override(
    user: User | None, model_id: str | None
) -> tuple[str, str, str, bool, str]:
    """Same as _resolve_llm_config but allows a per-message model override.

    Selection precedence:
    1. model_id from request → look up CATALOG → if user has BYOK matching the
       same provider, use BYOK key with the catalog model. Else use platform
       key (only works for providers with a configured platform key —
       DeepSeek today).
    2. No model_id → fall back to _resolve_llm_config (BYOK or platform default).

    Raises ServiceError when model_id refers to a provider for which neither
    BYOK nor a platform key is available.
    """
    from app.services.llm_catalog import CATALOG_BY_ID  # local import to avoid cycle if any

    if not model_id:
        return _resolve_llm_config(user)
    opt = CATALOG_BY_ID.get(model_id)
    if not opt:
        # unknown id — silently fall back rather than 400, so a stale
        # localStorage value doesn't break chat
        logger.info("Unknown model_id %r from client; falling back to default", model_id)
        return _resolve_llm_config(user)
    # BYOK matching the catalog provider → use user's key, override model
    if user and user.encrypted_api_key:
        try:
            user_provider = user.api_provider or "openai"
            if user_provider == opt.provider:
                key = decrypt_api_key(user.encrypted_api_key, user.api_key_kdf_version)
                url = PROVIDER_URLS.get(opt.provider, settings.llm_api_url)
                return url, key, opt.model, True, opt.provider
        except Exception as exc:  # pragma: no cover — same handling as _resolve_llm_config
            logger.warning("Failed to decrypt user %s API key: %s", user.id, exc)
            raise ServiceError("您的 API Key 解密失败，请在个人中心重新配置。") from None
    # Platform path — only works when the platform-configured llm_api_url
    # matches this provider. Match by host prefix (rstrip trailing slashes)
    # to avoid false positives where one URL is a substring of another
    # (e.g. operator setting LLM_API_URL=https://api. would otherwise
    # match every provider).
    if _platform_provider_matches(opt.provider) and settings.llm_api_key:
        expected_url = PROVIDER_URLS[opt.provider]
        return expected_url, settings.llm_api_key, opt.model, False, opt.provider
    # Provider not available on platform; user has no matching BYOK
    raise ServiceError(
        f"所选模型「{opt.label}」需要在个人中心配置 {opt.provider} 服务商的 API Key 后使用。"
    )


def _platform_provider_matches(provider: str) -> bool:
    """True iff the platform-configured llm_api_url points at this provider.

    Uses host-anchored matching (after stripping trailing slashes) so that
    e.g. ``https://api.deepseek.com/v1`` and ``https://api.deepseek.com``
    both count as deepseek, but ``https://api.`` does not match every
    provider.
    """
    expected = PROVIDER_URLS.get(provider, "").rstrip("/")
    platform = (settings.llm_api_url or "").rstrip("/")
    if not expected or not platform:
        return False
    return platform == expected or platform.startswith(expected + "/") or expected.startswith(platform + "/")


def _resolve_fallback_llm_config() -> tuple[str, str, str, str] | None:
    """Platform fallback LLM, used only when the primary platform model fails
    before any tokens have been streamed. Returns (url, key, model, provider)
    or None if fallback is not configured. BYOK users never hit this path.

    三项（地址 / Key / 模型）必须都填：少填模型时若按服务商默认值补上，读者会在
    不知情的情况下拿到一个从没评测过的模型的回答。
    """
    url, model = settings.llm_fallback_api_url, settings.llm_fallback_model
    if not (settings.llm_fallback_api_key and url and model):
        return None
    provider = "openai"
    for p, u in PROVIDER_URLS.items():
        if u in url or url in u:
            provider = p
            break
    return url, settings.llm_fallback_api_key, model, provider
