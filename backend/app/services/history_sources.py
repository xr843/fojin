"""读旧对话时，把每条参考段落的 ``chunk_text`` 裁短再下发。

为什么：大陆读者打开长对话经常超时（2026-12-28 核查：30 天 278 次，服务端全部正常
返回，卡在线路上，响应越大越容易失败），而响应里约八成是参考段落全文，打开时并不需要——
点开引文时，引文面板会按 (text_id, juan_num, chunk_index) 另取原文。

为什么不整段去掉：前端用 ``chunk_text`` 做两件事，去掉会显示错——
  1. ``pickSourceForQuote``：判断引句在哪一段里，**引文上显示的卷号**由此决定；
  2. 悬停预览里「所引卷片段」取前 90 字。
所以含有被引句子的段落整段保留，其余只留开头一小段。裁出来的始终是原文的前缀，
不会让原本不匹配的段落变成匹配。
"""

import re

from app.schemas.chat import ChatSource
from app.services.quote_verifier import _blockquote_before, normalise_for_match

# 前端 CitationPreview.EXCERPT_CHARS = 90，超过 90 字才加省略号，所以要多留几个字。
HEAD_CHARS = 100

# 与前端 injectCitationLinks / PRECEDING_QUOTE_RE 同形：4 字起捕获、归一后满 6 字才用来定段。
_MARKER_RE = re.compile(r"【《[^》【】\n]+》[^】【\n]*】")
_INLINE_QUOTE_RE = re.compile(
    r"[「『“‘\"]([^「『“‘\"」』”’]{4,400})[」』”’\"][^【】「『“‘\"」』”’]{0,80}$"
)
_MIN_MATCH_CHARS = 6


def _cited_quotes(answer: str) -> set[str]:
    """回答里每个【《经名》…】标记所引的句子（归一化后）。"""
    quotes: set[str] = set()
    for marker in _MARKER_RE.finditer(answer):
        before = answer[max(0, marker.start() - 1000):marker.start()]
        m = _INLINE_QUOTE_RE.search(before[-520:])
        quote = m.group(1) if m else _blockquote_before(before)
        if quote:
            normalised = normalise_for_match(quote)
            if len(normalised) >= _MIN_MATCH_CHARS:
                quotes.add(normalised)
    return quotes


def _head(text: str) -> str:
    """原文的前缀，含至多 HEAD_CHARS 个非空白字符（CBETA 原文带硬换行，空白不计数）。"""
    seen = 0
    for i, ch in enumerate(text):
        if not ch.isspace():
            seen += 1
            if seen > HEAD_CHARS:
                return text[:i]
    return text


def slim_history_sources(answer: str, sources: list[dict] | None) -> list[ChatSource] | None:
    """历史消息的参考段落：含被引句子的整段保留，其余只留开头；跨藏对照段前端不用，不下发。"""
    if not sources:
        return None
    quotes = _cited_quotes(answer or "")
    out: list[ChatSource] = []
    for raw in sources:
        source = ChatSource(**raw)
        source.parallel_chunks = []
        head = _head(source.chunk_text)
        if head != source.chunk_text:
            normalised = normalise_for_match(source.chunk_text) if quotes else ""
            if not any(q in normalised for q in quotes):
                source.chunk_text = head
        out.append(source)
    return out
