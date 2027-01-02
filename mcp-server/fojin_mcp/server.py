"""fojin MCP server — exposes fojin's verified cross-canon Buddhist corpus as
tools any MCP client (Claude, ChatGPT, research tooling) can call.

Thin layer: each tool delegates to :class:`fojin_mcp.client.FojinClient` (the
tested core) and returns its citation-carrying result. The design promise is
that every passage a tool surfaces comes with a portable ``urn``
(``fojin:cbeta/T0251.1``) the calling model can cite and resolve — the AI-facing
side of fojin's "每一句都能点回原典" contract.

Read-only by construction: the client only issues GETs against public
endpoints. Configure the target with ``FOJIN_API_BASE_URL`` (defaults to prod).

Two transports:

    fojin-mcp                                  # stdio (local clients, default)
    fojin-mcp --transport streamable-http      # hosted endpoint (mcp.fojin.ai)

The hosted mode is stateless JSON request/response (no long SSE streams) and
adds per-IP rate limiting + access logging — see :mod:`fojin_mcp.http`.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from mcp.server.mcpserver import MCPServer
from starlette.requests import Request
from starlette.responses import JSONResponse

from . import __version__
from .client import DEFAULT_BASE_URL, FojinAPIError, FojinClient

_BASE_URL = os.environ.get("FOJIN_API_BASE_URL", DEFAULT_BASE_URL)

tool_logger = logging.getLogger("fojin_mcp.tools")

# Process-wide client shared across tool calls (one connection pool, one
# cbeta-id cache) — created by the lifespan below unless something (tests,
# an embedder) already installed one.
_client: FojinClient | None = None

# Backend courtesy cap: at most N tool executions in flight at once (each may
# fan out further upstream calls, bounded by the client's own enrich cap).
_upstream_gate = asyncio.Semaphore(int(os.environ.get("FOJIN_MCP_MAX_CONCURRENCY", "8")))


@asynccontextmanager
async def _lifespan(_server: MCPServer) -> AsyncIterator[dict[str, Any]]:
    global _client
    created = _client is None
    if created:
        _client = FojinClient(_BASE_URL)
    try:
        yield {}
    finally:
        if created and _client is not None:
            client, _client = _client, None
            await client.aclose()


mcp = MCPServer(
    "fojin",
    version=__version__,
    website_url="https://fojin.app",
    instructions=(
        "fojin = a verified corpus of the Buddhist canons (Chinese/CBETA, Pali, Sanskrit, "
        "Tibetan) for AI agents. 佛津：给 AI 用的佛典原文库。\n"
        "WHEN TO USE: any time the user's request involves a Buddhist scripture, sutra, "
        "sutta, 佛经/經文/经论/注疏, a Buddhist term, or a quotation attributed to the "
        "Buddha or a Buddhist master — including when you are writing an answer that "
        "will quote such a text.\n"
        "RULES: (1) Before you show the user ANY quotation from Buddhist scripture, call "
        "verify_quote on it — models routinely produce plausible but non-existent quotes; "
        "only present it as a quotation if `verbatim` is true, otherwise say it is a "
        "paraphrase or use `closest`. (2) Cite with the `citation` / `line_urn` / "
        "`reader_url` the tools return; do not reconstruct third-party links. (3) Respect "
        "the `license` returned with each passage: CBETA text is CC BY-NC-SA 3.0 TW "
        "(attribute CBETA, non-commercial, share-alike).\n"
        "TYPICAL FLOW: search_corpus (find where something is said) → read_passage "
        "(get the real text) → verify_quote (check the exact words) → cite (paste-ready "
        "citation, BibTeX/RIS). lookup_dictionary for terms; get_parallels to compare "
        "Chinese/Pali/Tibetan versions; commentaries for what classical commentators said."
    ),
    lifespan=_lifespan,
)


async def _call(tool: str, coro_factory: Any) -> Any:
    """Run one client call, mapping FojinAPIError to a tool-visible error dict
    instead of raising — a failed upstream call should tell the model what went
    wrong, not crash the tool invocation."""
    start = time.monotonic()
    ok = True
    try:
        async with _upstream_gate:
            client = _client
            if client is not None:
                try:
                    return await coro_factory(client)
                except FojinAPIError as exc:
                    ok = False
                    return {"error": str(exc)}
            # No lifespan ran (e.g. embedded use) — fall back to an ephemeral
            # client so the tool still works, just without pooling.
            async with FojinClient(_BASE_URL) as tmp:
                try:
                    return await coro_factory(tmp)
                except FojinAPIError as exc:
                    ok = False
                    return {"error": str(exc)}
    finally:
        tool_logger.info(
            '{"tool": "%s", "ms": %.1f, "ok": %s}',
            tool,
            (time.monotonic() - start) * 1000,
            "true" if ok else "false",
        )


@mcp.tool()
async def search_corpus(query: str, limit: int = 10, lang: str | None = None) -> dict:
    """Find where the Buddhist canon talks about something (佛经检索 / 哪部经讲到…).

    Use when the user asks which sutra/text says X, wants sources on a topic, or
    you need a real passage instead of recalling one. Semantic search over 10K+
    texts in Classical Chinese, Pali, Sanskrit, Tibetan and English; each hit has
    a `urn`, title, snippet, similarity and `license`. `lang` filters by code
    (lzh=Classical Chinese, pi=Pali, sa=Sanskrit, bo=Tibetan, en=English).
    Next step: read_passage with the hit's text_id/juan_num to get the actual text.
    """
    return await _call("search_corpus", lambda c: c.search_corpus(query, limit=limit, lang=lang))


@mcp.tool()
async def read_passage(text_id: int, juan_num: int) -> dict:
    """Get the actual text of one fascicle (卷) — quote from this, not from memory.

    Use after search_corpus (pass its `text_id`/`juan_num`) whenever you are going
    to quote, summarise or explain a specific passage. Returns the canonical text
    with its `urn`.
    """
    return await _call("read_passage", lambda c: c.read_passage(text_id, juan_num))


@mcp.tool()
async def get_parallels(text_id: int, juan_num: int) -> dict:
    """Cross-canon parallel passages aligned to a fascicle.

    fojin's alignment moat: given a Chinese fascicle, returns the aligned
    Pali/Tibetan/Sanskrit parallels so you can compare how a passage is
    rendered across traditions.

    A fascicle returns parallels for the *whole* juan — often hundreds. To
    narrow them to one passage, match the passage against `source_chunks[].text`
    and keep the parallels whose `aligns_source_chunk` equals that chunk_index.

    `urn` is filled for parallels that are fojin works; rows with
    `source="mitra-parallel"` are inline Skt/Tib sentences with no fojin work to
    cite, so they carry `original_preview` instead and stay `urn: null`.
    """
    return await _call("get_parallels", lambda c: c.get_parallels(text_id, juan_num))


@mcp.tool()
async def lookup_dictionary(term: str, limit: int = 10) -> dict:
    """Look up a Buddhist term (名相/术语, e.g. 般若, 阿賴耶識, dukkha) in 39 dictionaries.

    Use when the user asks what a Buddhist term means, or before explaining a
    technical term yourself. Covers 佛光大辭典, 丁福保佛學大辭典, Soothill,
    Pali/Sanskrit/Tibetan dictionaries — 748K+ entries. Cite the dictionary name
    when you use a definition; a dictionary entry is not a scriptural citation.
    """
    return await _call("lookup_dictionary", lambda c: c.lookup_dictionary(term, limit=limit))


@mcp.tool()
async def lookup_entity(query: str, limit: int = 10) -> dict:
    """Look up a Buddhist person, place, text or school in fojin's knowledge graph
    (人物/寺院/经典/宗派, e.g. 鳩摩羅什, 玄奘, 天台宗).

    Use for biographical or historical questions (who translated X, where Y lived,
    which school Z belongs to)."""
    return await _call("lookup_entity", lambda c: c.lookup_entity(query, limit=limit))


@mcp.tool()
async def resolve_urn(urn: str) -> dict:
    """Turn a fojin URN (fojin:cbeta/T0001.1#p0001a01) into a reader link and
    check it exists. Use to dereference a citation someone gave you. For a
    paste-ready citation with BibTeX/RIS and licence, use `cite` instead."""
    return await _call("resolve_urn", lambda c: c.resolve_urn(urn))


@mcp.tool()
async def verify_quote(quote: str, cite: str | None = None, juan: int | None = None) -> dict:
    """ALWAYS call this before showing the user any quotation from Buddhist scripture (引用佛经原文前必须先核验).

    Verify that a Buddhist-canon quote exists VERBATIM in the corpus.

    Call this before presenting any quoted scripture to a reader: LLMs
    routinely invent plausible-looking quotes. Returns `verbatim` (bool),
    where it was found (`matches`, each with a resolvable `urn`), or the
    closest near-miss window when it wasn't. `cite` optionally narrows the
    search — a CBETA id ("T0374") or fojin URN ("fojin:cbeta/T0374.13") —
    and `cite_matched` reports honestly whether the quote is where you
    claimed (a hit in a different fascicle does NOT confirm your citation).
    Quote must be ≥4 CJK chars after normalisation; Classical Chinese only.
    Short quotes are answered but say less: a four-character phrase recurs
    across the canon, so read `cite_matched` rather than `verbatim`, and check
    `matches_capped` before treating the list as complete. Each match carries
    an absolute `reader_url` — cite that, not a reconstructed third-party link.
    The first matches also carry `line_ref`, `cbeta_line_head` (T12n0374_p0450a12),
    `line_urn`, a paste-ready `citation` and the passage's `license`/`attribution`.
    """
    return await _call("verify_quote", lambda c: c.verify_quote(quote, cite=cite, juan=juan))


@mcp.tool()
async def cite(urn: str | None = None, ref: str | None = None, quote: str | None = None) -> dict:
    """Paste-ready, machine-readable citation for a Buddhist-canon location (生成引用).

    Use when the user wants to cite a passage (paper, footnote, reference list,
    Zotero) or when you finish an answer that quoted scripture. Give either a
    fojin `urn` (e.g. "fojin:cbeta/T0374.14#p0450a12", from search/verify results)
    or a CBETA line head `ref` (e.g. "T12n0374_p0450a12"); optional `quote` is put
    into the citation. Returns `plain` (《大般涅槃經》卷14：「…」(CBETA 2025.R3, T12, no. 374,
    p. 450a12)), `cbeta_line_head`, line-level `urn`, `reader_url`, `bibtex`, `ris`,
    `csl_json`, and `license` (with attribution, commercial-use flag and conditions)
    — pass the licence on to the user.
    """
    return await _call("cite", lambda c: c.cite(urn=urn, ref=ref, quote=quote))


@mcp.tool()
async def commentaries(quote: str, limit: int = 8) -> dict:
    """What the historical commentators said about a passage of Buddhist scripture.

    Give a line of a sūtra and get back the classical commentaries that gloss
    it — each with the commentator's own words, the work it comes from, a
    quality tier, and a resolvable citation. This is the layer no other tool
    exposes for the Chinese canon: CBETA marks up almost none of it, and the
    alignment behind this was derived text by text.

    Two things to read carefully rather than skim. `total` is how many
    commentators the passage actually has — `truncated` says the list you got
    is a sample. And coverage is partial: roughly half of what a commentator
    wrote is not aligned, so an absent commentator means "not in the data",
    never "he said nothing". When nothing matches, `available_sutras` tells
    you which sūtras have data at all — do not read a miss as silence from the
    tradition.
    """
    return await _call("commentaries", lambda c: c.commentaries(quote, limit=limit))


@mcp.custom_route("/healthz", methods=["GET"])
async def healthz(_request: Request) -> JSONResponse:
    """Liveness for the hosted endpoint (nginx/compose healthchecks)."""
    return JSONResponse({"status": "ok", "service": "fojin-mcp", "version": __version__})


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="fojin-mcp",
        description="MCP server over fojin's cross-canon Buddhist corpus.",
    )
    parser.add_argument(
        "--transport",
        choices=["stdio", "streamable-http"],
        default=os.environ.get("FOJIN_MCP_TRANSPORT", "stdio"),
        help="stdio for local clients (default); streamable-http to host an endpoint",
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("FOJIN_MCP_HOST", "127.0.0.1"),
        help="bind address for streamable-http (default 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("FOJIN_MCP_PORT", "8765")),
        help="bind port for streamable-http (default 8765)",
    )
    parser.add_argument(
        "--public-host",
        action="append",
        dest="public_hosts",
        default=None,
        help=(
            "public hostname(s) accepted in the Host header (repeatable); "
            "default from FOJIN_MCP_PUBLIC_HOSTS or mcp.fojin.ai"
        ),
    )
    parser.add_argument(
        "--rate-limit",
        type=int,
        default=int(os.environ.get("FOJIN_MCP_RATE_LIMIT", "30")),
        help="requests per window per client IP (default 30)",
    )
    parser.add_argument(
        "--rate-window",
        type=float,
        default=float(os.environ.get("FOJIN_MCP_RATE_WINDOW", "60")),
        help="rate-limit window in seconds (default 60)",
    )
    parser.add_argument(
        "--no-trust-proxy-headers",
        action="store_true",
        help="ignore CF-Connecting-IP/X-Real-IP (when not behind nginx/Cloudflare)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    """Console-script / ``python -m fojin_mcp`` entry point."""
    args = _parse_args(argv)
    if args.transport == "stdio":
        mcp.run()
        return
    from .http import serve_http

    public_hosts = args.public_hosts
    if public_hosts is None:
        env_hosts = os.environ.get("FOJIN_MCP_PUBLIC_HOSTS", "")
        public_hosts = [h.strip() for h in env_hosts.split(",") if h.strip()] or None
    serve_http(
        host=args.host,
        port=args.port,
        public_hosts=public_hosts,
        rate_limit=args.rate_limit,
        rate_window=args.rate_window,
        trust_proxy_headers=not args.no_trust_proxy_headers,
    )


if __name__ == "__main__":
    main()
