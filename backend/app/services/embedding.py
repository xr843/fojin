import asyncio
import hashlib
import logging
from collections import OrderedDict

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.exceptions import EmbeddingServiceError

logger = logging.getLogger(__name__)

# In-process LRU cache for query embeddings (avoids repeated API calls for identical queries)
_EMBEDDING_CACHE_MAX = 256
_embedding_cache: OrderedDict[str, list[float]] = OrderedDict()


def _embedding_api_url() -> str:
    return settings.embedding_api_url or settings.llm_api_url


def _embedding_api_key() -> str:
    return settings.embedding_api_key or settings.llm_api_key


def chunk_text(content: str, chunk_size: int = 500, overlap: int = 50) -> list[str]:
    """Split text into overlapping chunks."""
    if not content:
        return []
    if overlap >= chunk_size:
        overlap = 0
    chunks = []
    start = 0
    while start < len(content):
        end = start + chunk_size
        chunks.append(content[start:end])
        start = end - overlap
    return chunks


# 上游按每分钟请求数限流（429），与全站共用：等一下再试，比「这次检索什么都没有」强
_RATE_LIMIT_DELAYS_S = (1.0, 2.5)


async def _post_embeddings(payload: str | list[str], timeout: float) -> dict:
    async with httpx.AsyncClient(timeout=timeout) as client:
        for delay in (*_RATE_LIMIT_DELAYS_S, None):
            resp = await client.post(
                f"{_embedding_api_url()}/embeddings",
                headers={"Authorization": f"Bearer {_embedding_api_key()}"},
                json={"model": settings.embedding_model, "input": payload},
            )
            if resp.status_code != 429 or delay is None:
                break
            await asyncio.sleep(delay)
        resp.raise_for_status()
        return resp.json()


def _remember(key: str, embedding: list[float]) -> None:
    _embedding_cache[key] = embedding
    if len(_embedding_cache) > _EMBEDDING_CACHE_MAX:
        _embedding_cache.popitem(last=False)


def _cache_key(text_content: str) -> str:
    return hashlib.md5(text_content.encode(), usedforsecurity=False).hexdigest()  # nosec B324


async def prime_embeddings(texts: list[str]) -> None:
    """一次请求把多条查询的向量取回放进缓存，随后各自 generate_embedding 直接命中——
    多轮检索一轮要查好几条，逐条请求会撞上游限流。失败只记日志：之后会逐条再试。"""
    todo = [x for x in dict.fromkeys(texts) if x and _cache_key(x) not in _embedding_cache]
    if len(todo) < 2:
        return
    try:
        for x, emb in zip(todo, await generate_embeddings_batch(todo), strict=True):
            _remember(_cache_key(x), emb)
    except Exception:
        logger.warning("batch embedding failed for %d queries", len(todo), exc_info=True)


async def generate_embedding(text_content: str) -> list[float]:
    """Call OpenAI-compatible API to generate embedding vector.

    Uses an in-process LRU cache to avoid repeated API calls for identical queries.
    Raises EmbeddingServiceError on network, HTTP, or response format errors.
    """
    cache_key = _cache_key(text_content)
    if cache_key in _embedding_cache:
        _embedding_cache.move_to_end(cache_key)
        logger.debug("Embedding cache hit for query (md5=%s)", cache_key[:8])
        return _embedding_cache[cache_key]

    try:
        data = await _post_embeddings(text_content, 30)
        embedding = data["data"][0]["embedding"]
    except httpx.TimeoutException as exc:
        logger.warning("Embedding API timed out")
        raise EmbeddingServiceError("向量服务响应超时") from exc
    except httpx.HTTPStatusError as exc:
        logger.warning("Embedding API returned HTTP %s", exc.response.status_code)
        raise EmbeddingServiceError(f"向量服务返回错误（HTTP {exc.response.status_code}）") from exc
    except (KeyError, IndexError) as exc:
        logger.error("Unexpected embedding API response format: %s", exc)
        raise EmbeddingServiceError("向量服务返回格式异常") from exc
    except httpx.HTTPError as exc:
        logger.warning("Embedding API connection error: %s", exc)
        raise EmbeddingServiceError("向量服务连接失败") from exc

    # Cache the result
    _remember(cache_key, embedding)
    return embedding


async def generate_embeddings_batch(texts: list[str]) -> list[list[float]]:
    """Generate embeddings for multiple texts in a single API call.

    OpenAI-compatible APIs accept a list of strings as `input`.
    Returns a list of embedding vectors in the same order as input.
    """
    try:
        data = await _post_embeddings(texts, 60)
        # API returns embeddings sorted by index
        return [item["embedding"] for item in sorted(data["data"], key=lambda x: x["index"])]
    except httpx.TimeoutException as exc:
        raise EmbeddingServiceError("向量服务响应超时") from exc
    except httpx.HTTPStatusError as exc:
        raise EmbeddingServiceError(f"向量服务返回错误（HTTP {exc.response.status_code}）") from exc
    except (KeyError, IndexError) as exc:
        raise EmbeddingServiceError("向量服务返回格式异常") from exc
    except httpx.HTTPError as exc:
        raise EmbeddingServiceError("向量服务连接失败") from exc


async def similarity_search(
    session: AsyncSession,
    query_embedding: list[float],
    limit: int = 5,
    scope_text_ids: list[int] | None = None,
    lang_list: list[str] | None = None,
) -> list[dict]:
    """Find most similar text chunks using pgvector cosine distance.

    Args:
        scope_text_ids: restrict search to these text_ids (master persona mode)
        lang_list: restrict search to these language codes ('lzh' | 'pi' | 'bo' | ...).
                   Used by trilingual RAG to retrieve per-canon top-K separately.

    Returns dicts including `lang` and `source_id` for downstream alignment-aware
    merging in rag_retrieval._merge_with_alignment.
    """
    embedding_str = "[" + ",".join(str(x) for x in query_embedding) + "]"
    raw_conn = await session.connection()

    # Widen pgvector HNSW search candidates beyond the postgres default of 40.
    # 100 is the pgvector docs recommended starting point — costs <5ms at our
    # ~50K-vector scale but materially improves recall, which matters for the
    # trilingual RAG path where each language only gets top-4 / top-8 slots.
    # SET LOCAL applies for the current transaction only; SQLAlchemy AsyncSession
    # auto-begins, so this binds to the same transaction as the SELECT below.
    await raw_conn.exec_driver_sql("SET LOCAL hnsw.ef_search = 100")

    base_select = (
        "SELECT te.text_id, te.juan_num, te.chunk_index, te.chunk_text, "
        "1 - (te.embedding <=> $1::vector) AS score, "
        "COALESCE(bt.title_zh, '') AS title_zh, "
        "bt.lang, bt.source_id, bt.cbeta_id "
        "FROM text_embeddings te "
        "LEFT JOIN buddhist_texts bt ON bt.id = te.text_id "
        "WHERE te.embedding IS NOT NULL"
    )
    filters: list[str] = []
    # Asymmetric scope contract — see chat.py wiring docstring. Empty
    # list intentionally falsy here: master with no indexed corpus
    # (Ajahn Chah, Hsing Yun, …) wants vector RAG over the full
    # corpus while precise retrieval is *disabled* by the same empty
    # list. Don't switch to `is not None` without rereading that
    # docstring — you'll force unindexed-master sessions to return
    # empty SQL results.
    if scope_text_ids:
        placeholders = ",".join(str(tid) for tid in scope_text_ids)
        filters.append(f"te.text_id IN ({placeholders})")  # nosec B608 — hardcoded MasterProfile IDs
    if lang_list:
        # Language codes are whitelist values from buddhist_texts.lang; inlining
        # is safe because callers pass hardcoded lists like ['lzh','pi','bo'].
        lang_placeholders = ",".join(f"'{_escape_lang(lang)}'" for lang in lang_list)
        filters.append(f"bt.lang IN ({lang_placeholders})")  # nosec B608
    where_clause = (" AND " + " AND ".join(filters)) if filters else ""

    sql = (
        base_select + where_clause
        + " ORDER BY te.embedding <=> $1::vector LIMIT $2"
    )
    result = await raw_conn.exec_driver_sql(sql, (embedding_str, limit))
    rows = result.fetchall()
    return [
        {
            "text_id": row[0],
            "juan_num": row[1],
            "chunk_index": row[2],
            "chunk_text": row[3],
            "score": float(row[4]),
            "title_zh": row[5],
            "lang": row[6] or "lzh",
            "source_id": row[7],
            "cbeta_id": row[8],
        }
        for row in rows
    ]


# 二值量化粗筛取多少条候选再按真余弦精排。2026-10-30 生产实测（35 道漏空首问，对照
# 关索引的精确扫描）：200 → 前 5 重合 4.09/5、首条一致 32/35、中位 259 ms；
# 1000 → 4.71/5、35/35、530 ms。兜底路径本就少见，取更接近精确扫描的 1000。
LZH_BQ_CANDIDATES = 1000


async def lzh_quantized_search(
    session: AsyncSession,
    query_embedding: list[float],
    limit: int = 15,
    candidates: int = LZH_BQ_CANDIDATES,
) -> list[dict]:
    """汉文片段的近似精确检索：不走 HNSW，扫 ``text_embeddings_bq``（迁移 0186）。

    HNSW 对部分查询够不到汉文区域，``similarity_search(lang_list=['lzh'])`` 就返回
    0 行。这里先按 1024 位二值码的汉明距离精扫整张汉文表（~71 MB，常驻内存）取
    ``candidates`` 条，再回主表按真余弦精排——结果与关索引的精确扫描几乎相同，
    耗时约 0.5 秒而不是 14–19 秒。返回与 ``similarity_search`` 同形的 dict。
    """
    embedding_str = "[" + ",".join(str(x) for x in query_embedding) + "]"
    raw_conn = await session.connection()
    # 精排按算出来的 score 排序（不是 ORDER BY embedding <=> q），规划器不会改走 HNSW。
    sql = (
        "WITH cand AS ("
        "  SELECT id FROM text_embeddings_bq"
        "  ORDER BY b <~> binary_quantize($1::vector)::bit(1024) LIMIT $2"
        ") "
        "SELECT te.text_id, te.juan_num, te.chunk_index, te.chunk_text, "
        "1 - (te.embedding <=> $1::vector) AS score, "
        "COALESCE(bt.title_zh, '') AS title_zh, bt.lang, bt.source_id, bt.cbeta_id "
        "FROM cand JOIN text_embeddings te ON te.id = cand.id "
        "JOIN buddhist_texts bt ON bt.id = te.text_id "
        "WHERE bt.lang = 'lzh' "
        "ORDER BY score DESC LIMIT $3"
    )
    result = await raw_conn.exec_driver_sql(sql, (embedding_str, candidates, limit))
    return [
        {
            "text_id": row[0],
            "juan_num": row[1],
            "chunk_index": row[2],
            "chunk_text": row[3],
            "score": float(row[4]),
            "title_zh": row[5],
            "lang": row[6] or "lzh",
            "source_id": row[7],
            "cbeta_id": row[8],
        }
        for row in result.fetchall()
    ]


def _escape_lang(lang: str) -> str:
    """Defense-in-depth for lang_list inlining. Only alphanumeric + underscore allowed."""
    return "".join(c for c in lang if c.isalnum() or c == "_")[:10]


async def source_similarity_search(
    session: AsyncSession,
    query_embedding: list[float],
    limit: int = 3,
    min_score: float = 0.5,
) -> list[dict]:
    """Find most relevant data sources using pgvector cosine distance."""
    embedding_str = "[" + ",".join(str(x) for x in query_embedding) + "]"
    raw_conn = await session.connection()
    await raw_conn.exec_driver_sql("SET LOCAL hnsw.ef_search = 100")
    result = await raw_conn.exec_driver_sql(
        "SELECT ds.id, ds.code, ds.name_zh, ds.description, ds.base_url, "
        "1 - (ds.embedding <=> $1::vector) AS score "
        "FROM data_sources ds "
        "WHERE ds.embedding IS NOT NULL AND ds.is_active = true "
        "ORDER BY ds.embedding <=> $1::vector "
        "LIMIT $2",
        (embedding_str, limit),
    )
    rows = result.fetchall()
    return [
        {
            "source_id": row[0],
            "code": row[1],
            "name_zh": row[2],
            "description": row[3],
            "base_url": row[4],
            "score": float(row[5]),
        }
        for row in rows
        if float(row[5]) >= min_score
    ]
