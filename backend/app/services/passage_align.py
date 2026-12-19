"""两件「引文是真的、解说却错」的防错工具（2026-12-20）。

佛津「详细回答」第三版评测时查出的三处实错，引文都逐字对得上，错在解说：
- 比异译拿错段落：菩提流支译《金剛經》里「應無所住而生其心」「應生無所住心」都有，是两段话，
  只搜到后一段就说「流支本没有『而』字」；
- 论书里说话人弄反：《大乘掌珍論》「相應論師有作是說：……汝便墮落如上所說過失深坑」是论敌的话，
  被当成论主清辨的批评。
引文护栏只核「有没有这句、卷号对不对」，管不到这类错，所以在给模型的资料里就要讲清楚。
本模块只有纯函数，不碰数据库。
"""

from __future__ import annotations

import re

_STRIP_RE = re.compile(r"[\s\W_]+")
_SENT_RE = re.compile(r"[^。！？；]*[。！？；]?[」』]*")

# ── 异译对段 ─────────────────────────────────────────────


def bare(s: str) -> str:
    return _STRIP_RE.sub("", s or "")


def _grams(s: str) -> set[str]:
    b = bare(s)
    return {b[i : i + 2] for i in range(len(b) - 1)}


def flatten(body: str) -> str:
    return re.sub(r"\s+", "", body or "")


def window_around(body: str, quote: str, pad: int = 120) -> tuple[str, float]:
    """``quote`` 在 ``body`` 里的前后文与相对位置（0–1；比对时不计标点与换行）；找不到返回 ("", 0.0)。"""
    flat = flatten(body)
    want = bare(quote)
    if not want:
        return "", 0.0
    kept = [i for i, ch in enumerate(flat) if bare(ch)]
    pos = "".join(flat[i] for i in kept).find(want)
    if pos < 0:
        return "", 0.0
    start, end = kept[pos], kept[pos + len(want) - 1] + 1
    return flat[max(0, start - pad) : end + pad], start / len(flat)


def best_window(body: str, context: str, quote: str, rel: float | None = None) -> tuple[float, int, str]:
    """另一译本 ``body`` 里与 ``context``（含 ``quote`` 的前后文）最对得上的一段：(得分 0–1, 起点, 原文)。

    只看 ``quote`` 本身会认错段（同一句话在一部经里常出现几次、措辞略变），所以前后文占一半分；
    各译本叙事的先后大体一致，离 ``rel``（原句在本经里的相对位置）越远扣得越多。"""
    flat = flatten(body)
    ctx, quo = _grams(context), _grams(quote)
    if not flat or not ctx or not quo:
        return 0.0, 0, ""
    sents, starts, n = [], [], 0
    for m in _SENT_RE.finditer(flat):
        if m.group(0):
            sents.append(m.group(0))
            starts.append(n)
            n += len(m.group(0))
    size = max(len(context), 80)
    best, span = 0.0, (0, 0)
    for i in range(len(sents)):
        n, j = 0, i
        while j < len(sents) and n < size:
            n += len(sents[j])
            j += 1
        got = _grams("".join(sents[i:j]))
        score = 0.5 * len(ctx & got) / len(ctx) + 0.5 * len(quo & got) / len(quo)
        if rel is not None:
            score *= max(0.0, 1 - 1.5 * abs((starts[i] + n / 2) / len(flat) - rel))
        if score > best:
            best, span = score, (i, j)
    if span == (0, 0):
        return 0.0, 0, ""
    return best, starts[span[0]], "".join(sents[span[0] : span[1]])


# ── 论书的说话人 ─────────────────────────────────────────

# 「相應論師有作是說：」「有餘師說：」「問曰：」「論曰：」——提起一段话的人
_SPEAKER_RE = re.compile(
    r"(?:^|(?<=[。！？；」』]))"
    r"([^。！？；：「」『』]{0,16}"
    r"(?:作[是如][是此]?[說言難問釋]|[說言]曰|[有諸餘彼][^。！？；：「」，]{0,6}[說言難]|問曰|答曰|難曰|論曰|釋曰|頌曰|問|答))"
    r"[：，]"
)


def speaker_marks(text: str) -> list[tuple[int, str]]:
    """文中提起说话人的标记：[(位置, 标记)]。"""
    return [(m.start(1), m.group(1)) for m in _SPEAKER_RE.finditer(text or "")]


def treatise_start(flat: str, pos: int, pad: int, reach: int = 900) -> int:
    """论书的片段要从哪里读起：至少往前 ``pad`` 字；``reach`` 字内另有说话人标记的，读到最近那个标记。"""
    start = max(0, pos - pad)
    if speaker_marks(flat[start:pos]):
        return start
    lo = max(0, pos - reach)
    marks = speaker_marks(flat[lo:pos])
    return lo + marks[-1][0] if marks else start


def speaker_note(passage: str) -> str:
    """给模型看的一行提示：这段论书里先后有谁在说话。没有标记返回空串。"""
    names: list[str] = []
    for _, n in speaker_marks(passage):
        if n not in names:
            names.append(n)
    if not names:
        return ""
    return (
        "[说话人提示：这段论书里有「" + "」「".join(names[:6]) + "」等起头。紧接其后的话是那一方说的，到论主驳难或下一个起头为止，"
        "不一定是论主自己的主张；引用前先判明是谁说的，判不明就不引]"
    )
