import logging
import os

from pydantic_settings import BaseSettings

logger = logging.getLogger(__name__)

_DEFAULT_JWT_SECRET = "dev-only-insecure-default-replace-in-production"


class Settings(BaseSettings):
    # PostgreSQL
    postgres_host: str = "localhost"
    postgres_port: int = 5432
    postgres_db: str = "fojin"
    postgres_user: str = "fojin"
    postgres_password: str = ""

    # Elasticsearch
    es_host: str = "http://localhost:9200"
    es_user: str = "elastic"
    es_password: str = ""  # empty → connect without auth (backward compatible)

    # Redis
    redis_host: str = "localhost"
    redis_port: int = 6379
    redis_password: str = ""

    # Umami (self-hosted analytics). The same Umami instance also tracks other
    # sites, so every query against it must be scoped to fojin's website row —
    # matched by domain so no UUID has to be copied into the environment.
    umami_site_domain: str = "fojin.app"

    # JWT
    jwt_secret_key: str = os.environ.get("JWT_SECRET_KEY", _DEFAULT_JWT_SECRET)
    jwt_algorithm: str = "HS256"
    # 30 days. This is the *idle* budget: sliding renewal only fires while a
    # token is still alive, so the real rule readers experience is "away longer
    # than this and you sign in again". At 8 hours that meant every overnight
    # return — measured on prod (90 days, 159 signed-in users): 42% of returns
    # landed on a dead token and 45% of users were logged out at least once,
    # with 400 of those returns in the 8-24h band alone. 30 days covers 99% of
    # them. The cost is a longer window for a stolen localStorage token, which
    # is why /auth/logout-all exists (see app/services/auth.py).
    jwt_expire_minutes: int = 60 * 24 * 30
    # Sliding renewal (app/services/token_renewal.py): an authenticated request
    # past the token's half-life gets a fresh token back, so an active reader is
    # never logged out mid-use. This caps how long that chain may run — after it,
    # they sign in again. Not a substitute for revocation: changing a password or
    # calling /auth/logout-all bumps password_version and kills every existing
    # token immediately.
    jwt_absolute_max_days: int = 90

    # BYOK API key encryption — independent of jwt_secret_key so rotating
    # one doesn't silently destroy the other (see P0-1 audit).  Must be a
    # base64-urlsafe 32-byte key in Fernet.generate_key() format.  In
    # production this is fail-fast at boot; in dev a temporary key is
    # generated on each boot, which means stored ciphertexts won't decrypt
    # across restarts — intentional, to avoid silent dev/prod divergence.
    api_key_encryption_key: str = os.environ.get("API_KEY_ENCRYPTION_KEY", "")

    # LLM (OpenAI-compatible API) — primary model
    llm_api_url: str = "https://api.openai.com/v1"
    llm_api_key: str = ""
    llm_model: str = "gpt-4o-mini"

    # 思考档位（只对 DeepSeek V4 生效，见 llm_client.thinking_params）。
    # 空 = 不下发任何字段 = 上游默认（官方默认 high），与配置它之前的线上行为
    # 逐字节相同。可选 off / low / high / max。
    # ⚠️ 改这个值等于改答案：换默认档前必须跑 `python -m eval.run_eval
    # --temperature 0` 比引用准确性与逐字保真度，见 answer-fidelity-is-the-bar。
    # 它存在的直接原因是这个开关此前根本不存在 —— 2026-08-13 实测，默认档下同一
    # 个问题的首个正文字在 77-188 秒之间，而 low 档 16-29 秒、关闭 1 秒。
    chat_reasoning_effort: str = ""

    # LLM fallback — platform secondary model used when the primary provider
    # fails before any tokens have been streamed. Leave empty to disable.
    llm_fallback_api_url: str = ""
    llm_fallback_api_key: str = ""
    llm_fallback_model: str = ""
    # 阅读器「白话」所用模型，见 app/services/vernacular.py 与 eval/vernacular/GATE.md
    vernacular_model: str = "deepseek-v4-flash"
    # 详细回答多轮检索里「看结果、决定再查什么」那几步所用的模型（deep_retrieval）。
    # 空 = 与作答同一个模型。只在平台额度（非自带 Key）时生效。
    # 2026-12-18 三臂同窗 90 题：追查用 flash 比全程 pro 逐字 96.4% vs 93.3%、卷号 94.4% vs 91.5%、
    # 首字快 3 秒；对现行盲评 Sonnet 49:33、DeepSeek 55:27。规划仍用作答模型。
    detail_loop_model: str = "deepseek-v4-flash"
    # /chat：用户贴了经文时，把那段原文所在的检索块放进上下文第 1 位（passage_locator）
    enable_paste_locate: bool = True
    # 研读记忆是否进入作答（services/study_memory.py）。2026-11-24 同窗配对评测 90 题
    # （eval/reports/study-memory-2026-11.md）三条预注册门槛全过：逐字 87.7→92.2%、卷号
    # 91.9→95.8%、首字比值中位 1.11（门槛 1.15）；90 题里 1 次「你最近在读…」式复述。
    # 回滚：改成 False 重新部署——「接着研读」入口与个人中心记录页不受影响。
    study_memory_inject: bool = True
    # /chat：会话首问的中文检索臂被 HNSW 漏空时改扫二值量化旁路表（迁移 0186）
    enable_lzh_empty_fallback: bool = True
    # /chat 普通回答：选出的参考段落里一部经、律、论都没有时，另外补一段切题的（rag_retrieval.add_root_passage）。
    # 2026-12-19：近 30 天 42% 的普通回答如此。只加不减——10-09 试过压低注疏的排名，答案卷号准确率反而降
    # 4～6 点（见 enable_canonical_prior）。ratio：补来的段相关分至少要有已选最低一段的几成。
    #
    # 同窗评测（只取会补到原典的题；现行各跑两遍）：
    #   自拟首问 30 题：逐字 100% vs 98.6/100%，卷号 97.4% vs 94.4/98.7%；盲评（Claude）17:12、20:10
    #   真实提问 39 题：逐字 100% vs 95.2/100%，卷号 93.9% vs 93.4/92.6%；盲评（DeepSeek）21:16、18:14
    #     其中追问 29 题 19:9、16:7；首问 8 题 2:6、1:6——与自拟首问相反，题少，定不了
    # 所以先只给追问用；首问要放开，先补测首问。详细回答（max_chunks 有值）没测过，不启用。
    enable_root_supplement: bool = True
    root_supplement_followups_only: bool = True
    root_supplement_ratio: float = 0.85
    # /chat 普通回答：读者点名的书、问到的人，另带一段对应原典（services/asked_sources）。
    # 12-20 真实首问评测：点名书盲评 17:8、人物 6:1，引句与所标书卷相符 161/162（原来 197/198）。
    # 修行持戒只有 1:2，没看出好处，单独留一个开关、默认关。
    enable_asked_sources: bool = True
    enable_asked_practice: bool = False
    # /chat 多轮上下文窗口（prompt_builder._build_llm_messages）。
    # chat_max_input_tokens 是「系统提示 + 检索片段 + 本轮提问 + 历史」的总预算；
    # 本轮提问/附件钳制与检索片段截断仍按固定的 6000 基础预算算（行为不随窗口变），
    # 多出来的部分只给历史用。chat_history_max_messages 是最多带入的历史条数。
    # 回滚到扩窗之前的行为：CHAT_MAX_INPUT_TOKENS=6000 + CHAT_HISTORY_MAX_MESSAGES=10
    # （docker-compose 已转发这两个变量，改 .env 后重建后端容器即生效，不用发版）。
    # 16000/20 的依据见 backend/eval/reports/multiturn-context-2026-10.md。
    chat_max_input_tokens: int = 16000
    chat_history_max_messages: int = 20

    # Embedding (can use a separate provider)
    embedding_api_url: str = ""  # Falls back to llm_api_url if empty
    embedding_api_key: str = ""  # Falls back to llm_api_key if empty
    embedding_model: str = "BAAI/bge-m3"
    embedding_dim: int = 1024

    # Reranker (optional API-based cross-encoder, e.g. SiliconFlow bge-reranker-v2-m3)
    reranker_api_url: str = ""   # e.g. https://api.siliconflow.cn/v1
    reranker_api_key: str = ""   # Falls back to embedding_api_key if empty
    reranker_model: str = "BAAI/bge-reranker-v2-m3"

    # Feed the imported MITRA cross-lingual parallels (mitra_alignments,
    # ~908K Skt/Tib↔汉 sentence pairs) into the chat RAG context, not just the
    # reader panel. Adds [跨藏对读] evidence for languages the small self-built
    # alignment_pairs table doesn't cover (esp. Sanskrit). Set false to roll
    # back to alignment_pairs-only parallels without a redeploy.
    enable_mitra_rag_parallels: bool = True

    # Quality gate for the MITRA parallels: keep only rows whose proxy quality
    # score (mitra_e_score) clears mitra_min_score. NULL-permissive — unscored
    # rows (the whole table until a prod backfill runs) still flow, so enabling
    # this before the backfill is a no-op. Governs ALL MITRA read paths via
    # services.mitra_gate: the RAG context (_attach_mitra_parallels), the
    # citation drawer (get_chunk_parallels) and the coverage catalog
    # (compute_alignment_catalog). Set false to drop the predicate everywhere
    # and fall back to ungated (pre-gate) behavior, without a redeploy.
    mitra_min_score: float = 0.30
    enable_mitra_score_gate: bool = True

    # Canonical-tier prior on RAG results: demote 卍續藏 (cbeta_id "X…", which
    # is almost entirely commentary) below the root canons before the top-5 cut.
    # X is 200K of the 425K Chinese chunks, and commentary is terser texts'
    # natural competitor — it repeats the root's vocabulary at higher term
    # density, so both vector search and the cross-encoder reward it. 「五蕴是
    # 什么」 came back with four 心經注疏 and no root sutra.
    #
    # Measured on production (2026-08-21, 90-question eval, retrieval only):
    #   Hit@5 0.342 → 0.384 · lenient Hit@5 0.466 → 0.534 · MRR 0.214 → 0.230
    #   passage-type Hit@5 0.270 → 0.317 · attribution unchanged at 0.800
    # The curve saturates at 0.55 and is flat from there to dropping X outright,
    # so the value below buys the whole effect; anything lower only distorts
    # scores further. Average X chunks in the served five: 2.24 → 0.79.
    #
    # ⚠️ Default OFF. It reorders 71 of 90 served contexts, and the ruler that
    # measured it has only 2 卍續藏 titles among 89 gold sources — so it cannot
    # see the case this prior would hurt (a reader asking what a commentator
    # said). Turn it on together with an LLM-arm faithfulness run, not before.
    #
    # ⛔ That run was done (2026-10-09, prod, 90 questions, temp 0, all arms in
    # the same window, plus an off-vs-off arm to measure noise). Retrieval gain
    # reproduced (strict Hit@5 0.342 → 0.384), but fascicle accuracy of the
    # answers' quotes fell in every comparison: −5.6 / −4.2 / −6.2 pp against an
    # off-vs-off noise of 2.0 pp (paired per question 7 better : 15 worse), and
    # the model quoted ~20% less. Verbatim rate: −4.6 pp in round 1, −1.0 pp in
    # round 2. Better sources in the prompt did not make answers more faithful,
    # so it stays off. Re-measure before reopening; a retrieval-only win is not
    # enough.
    # Never applies in master-persona mode: a Chan master's scoped corpus IS
    # 語錄 (古尊宿語錄 is an X text), and demoting it there is simply wrong.
    enable_canonical_prior: bool = False
    canonical_prior_penalty: float = 0.55

    # Sentence-level 逐句对读 read path (Phase 4 Package C). Gates
    # GET /alignment/sentences/{text_id}/{juan_num}, which serves the future
    # reader's sentence-by-sentence parallel view out of ``sentence_alignments``.
    # Ships DARK (default False): the endpoint returns a clean empty payload
    # (total=0, pairs=[]) instead of querying, so the contract is live and
    # client.ts types can land before the prod refinement job
    # (refine_sentence_alignments.py) populates the table or any UI exists.
    # Flip true via env once BOTH the data is backfilled and the reader UI
    # ships; set false again to instantly roll back to the dark state without a
    # redeploy (and even when true, an empty table self-serves the same empty
    # payload — never an error).
    enable_sentence_parallels: bool = False

    # Open-data bulk exports (/api/exports/*). Ships OFF: the endpoints are
    # unauthenticated and stream whole datasets with no overall cap — a single
    # /exports/kg.json is 50.7 MB / 62 s against production data — and they sit
    # outside STRICT_PATHS, so one IP could hold hundreds of concurrent
    # long-running streams and exhaust the connection pool. The feature is
    # intended (versioned, licensed datasets), just not ready to be public.
    # When off the routes are not registered at all: 404, absent from OpenAPI.
    # Before turning this on, give the heavy paths their own STRICT_PATHS
    # entries.
    enable_open_data_exports: bool = False

    # Observability — expose Prometheus metrics at /metrics (app root, not
    # /api; not proxied by nginx, so network-internal only). Set false to
    # not mount the endpoint at all. See app/core/metrics.py.
    metrics_enabled: bool = True

    # 典津 API (guji.cckb.cn)
    dianjin_api_key: str = ""
    dianjin_api_url: str = "https://guji.cckb.cn/api"

    # 百度搜索资源平台 - 主动推送 API token（可选）。领取：ziyuan.baidu.com →
    # 站点管理 → 普通收录 → API 提交。仅 scripts/baidu_push.py 使用，用来把新
    # 页面 URL 主动推给百度收录；未设置时该脚本报错退出（不静默跳过），不影响
    # 应用本身启动或运行。
    baidu_push_token: str = ""

    # OAuth: GitHub
    github_client_id: str = ""
    github_client_secret: str = ""

    # OAuth: Google
    google_client_id: str = ""
    google_client_secret: str = ""

    # Phone/SMS login. Ships OFF: nothing in the frontend calls
    # /auth/sms/send-code or /auth/sms/login, but they were mounted in
    # production anyway — and /sms/login auto-registers an unknown number
    # into a JWT, so it was an unauthenticated auth surface with no users
    # and no monitoring. When off the routes are not registered at all.
    # Turning it on in production requires the full credential set below
    # (enforced at boot); an enabled-but-unconfigured SMS login is exactly
    # the state that used to print live login codes to the app log.
    enable_sms_login: bool = False

    # SMS: Alibaba Cloud
    aliyun_sms_access_key_id: str = ""
    aliyun_sms_access_key_secret: str = ""
    aliyun_sms_sign_name: str = "佛津"
    aliyun_sms_template_code: str = ""

    # OAuth callback base URL (e.g. https://fojin.app)
    oauth_redirect_base: str = "http://localhost:3000"

    # Public origin of the site, for absolute links handed to third parties
    # (agents, citers) who have no host to attach a relative path to.
    # api/sitemap.py and api/rss.py each carry their own BASE_URL constant and
    # predate this setting; they are SEO-critical and left alone rather than
    # refactored in passing. New code should use this.
    site_base_url: str = "https://fojin.app"

    # Chat attachment uploads — parsed-to-text files prepended to user
    # messages. Directory is created on first write; override per-env.
    upload_dir: str = "/data/uploads/chat"

    # Rate limiting (requests per minute)
    rate_limit_default: int = 200
    rate_limit_login: int = 10
    rate_limit_register: int = 5
    # SMS endpoints — per-IP defense in depth on top of the per-phone caps in
    # oauth.send_sms_code / verify_sms_code. send costs real money; verify is
    # the brute-force surface.
    rate_limit_sms_send: int = 3
    rate_limit_sms_verify: int = 10
    # Paid-inference endpoints (platform key): each request triggers embedding
    # and/or LLM calls, so cap them well below the default per-IP budget.
    rate_limit_semantic: int = 20
    rate_limit_research: int = 10
    rate_limit_ai_diff: int = 10
    # 阅读器「白话」：每次缓存未命中是一次平台 LLM 调用（flash 关思考，约 1 s）
    rate_limit_vernacular: int = 20
    # Open-world quote verification: no paid inference, but each call is an
    # ES phrase search plus full-fascicle source reads — same cost class as
    # /api/search/content (30/min).
    rate_limit_verify_quote: int = 30
    # 核对页「这句经，佛真的说过吗？」：一次最多 1 + 8 次 verify_quote 查找，
    # 结果图（/api/og/verify）同价——两者共用这一档。
    rate_limit_verify_claim: int = 10
    # fojin.ai 首页逐句核对：一次最多 8 句、每句最多 1 + 8 次查找（多数句子整句一次命中）。
    # 一段 40 句分 5 次送；6 次/分钟连查两段就排队一分钟（2026-11-22 实测），放到 12。
    # 按访客真实 IP 计（fojin.ai 页面直连 fojin.app，见 deploy/host-nginx/README.md）。
    rate_limit_verify_trace: int = 12
    rate_limit_commentary: int = 60
    # OPDS EPUB downloads (/api/opds/download/*.epub): a whole text is rendered per
    # request (T0001, 22 juan: 2.4 s), so cap per IP well below the default.
    rate_limit_opds_download: int = 10
    # Data-source codes whose full text the OPDS catalogue may list and serve.
    # A source also needs data_sources.redistribution_allowed = true. Add a code
    # only after its licence has been checked for bulk redistribution.
    opds_sources: list[str] = ["cbeta"]
    # Chat (AI Q&A) — the most expensive endpoint: RAG retrieval always uses the
    # platform embedding key (even for BYOK users) plus a long streaming LLM
    # call and a DB pool slot. 30/min/IP is generous for real use (a stream
    # takes seconds) while capping abuse far below the 200 default.
    rate_limit_chat: int = 30
    # Attachment upload — anonymous, 10 MB/file, written to host disk with no
    # GC. Real use is a handful of files before one chat turn, so this can be
    # much tighter than the chat limit itself.
    rate_limit_attachment_upload: int = 10

    @property
    def database_url(self) -> str:
        return (
            f"postgresql+asyncpg://{self.postgres_user}:{self.postgres_password}"
            f"@{self.postgres_host}:{self.postgres_port}/{self.postgres_db}"
        )

    @property
    def sync_database_url(self) -> str:
        return (
            f"postgresql://{self.postgres_user}:{self.postgres_password}"
            f"@{self.postgres_host}:{self.postgres_port}/{self.postgres_db}"
        )

    @property
    def redis_url(self) -> str:
        auth = f":{self.redis_password}@" if self.redis_password else ""
        return f"redis://{auth}{self.redis_host}:{self.redis_port}/0"

    model_config = {"env_file": ("../.env", ".env"), "env_file_encoding": "utf-8", "extra": "ignore"}


settings = Settings()

# Secure by default: an unset FOJIN_ENV is treated as production, so a bare
# `uvicorn` started outside docker-compose can't silently boot with the
# insecure default secrets. Local dev, tests, and alembic opt into the relaxed
# path by setting FOJIN_ENV=development explicitly (see backend/conftest.py and
# alembic/env.py).
_fojin_env = os.environ.get("FOJIN_ENV", "production").lower()

if _fojin_env != "development":
    if settings.jwt_secret_key == _DEFAULT_JWT_SECRET or len(settings.jwt_secret_key) < 32:
        raise RuntimeError(
            "FATAL: In production, JWT_SECRET_KEY must be set and at least 32 characters. "
            "Set the JWT_SECRET_KEY environment variable."
        )
    # Validate API_KEY_ENCRYPTION_KEY at boot.  Fernet construction is the
    # canonical "is this a usable key?" check — covers length, base64
    # alphabet, and padding in one call.
    if not settings.api_key_encryption_key:
        raise RuntimeError(
            "FATAL: In production, API_KEY_ENCRYPTION_KEY must be set. "
            "Generate one with: "
            "python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\""
        )
    # SMS login is off by default and its routes aren't mounted, so an unset
    # credential set is the normal state and must not block boot. But turning
    # it ON without credentials is the exact configuration that used to make
    # send_sms_code fall into "dev mode" and log live login codes, so an
    # enabled-but-incomplete config fails fast instead.
    if settings.enable_sms_login:
        _sms_missing = [
            name
            for name, value in (
                ("ALIYUN_SMS_ACCESS_KEY_ID", settings.aliyun_sms_access_key_id),
                ("ALIYUN_SMS_ACCESS_KEY_SECRET", settings.aliyun_sms_access_key_secret),
                ("ALIYUN_SMS_TEMPLATE_CODE", settings.aliyun_sms_template_code),
            )
            if not value
        ]
        if _sms_missing:
            raise RuntimeError(
                "FATAL: ENABLE_SMS_LOGIN is on but SMS is not fully configured. "
                f"Missing: {', '.join(_sms_missing)}. "
                "Set them, or unset ENABLE_SMS_LOGIN to disable phone login."
            )
    try:
        from cryptography.fernet import Fernet as _Fernet  # local import keeps tooling import paths clean

        _Fernet(settings.api_key_encryption_key.encode())
    except Exception as exc:  # pragma: no cover — exercised manually at boot
        raise RuntimeError(
            f"FATAL: API_KEY_ENCRYPTION_KEY is not a valid Fernet key: {exc}. "
            "Generate one with: "
            "python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\""
        ) from None
else:
    if settings.jwt_secret_key == _DEFAULT_JWT_SECRET:
        logger.warning(
            "JWT_SECRET_KEY not set — using insecure default. "
            "Set the JWT_SECRET_KEY environment variable in production!"
        )
    if not settings.api_key_encryption_key:
        # Dev fallback: ephemeral key.  Stored ciphertexts won't survive a
        # restart, but that's preferable to silently sharing a derived key
        # across machines (the bug we're fixing in prod).
        from cryptography.fernet import Fernet as _Fernet

        settings.api_key_encryption_key = _Fernet.generate_key().decode()
        logger.warning(
            "API_KEY_ENCRYPTION_KEY not set — generated an ephemeral dev key. "
            "Stored BYOK ciphertexts will not decrypt across restarts."
        )
