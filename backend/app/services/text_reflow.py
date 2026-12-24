"""Reflow CBETA hard-wrapped source text into layout segments.

A faithful Python port of the frontend ``reflowText`` (TextReaderPage.tsx) so
that exported HTML/EPUB/DOCX match the web reader's typography instead of the
raw one-line-per-source-line layout. Offsets are dropped (exports place no
inline apparatus markers), which keeps this a plain string transform.

Segment types mirror the frontend: prose / verse / break / head / juan /
byline / section.

Known parity caveat: length comparisons use ``len()`` (code points) while the
JS source uses ``.length`` (UTF-16 units). These differ only for
supplementary-plane glyphs (e.g. CJK Ext-B, U+20000+) sitting exactly on a
length threshold — rare enough that we accept the divergence rather than thread
UTF-16 width everywhere. ASCII-digit parity (``\d`` → ``0-9``) IS handled, since
fullwidth digits in juan/section titles are comparatively common.
"""

import re
from dataclasses import dataclass

_SENTENCE_END = re.compile(r"[。！？」』]$")
_VERSE_MARKER = re.compile(r"頌曰[：:]?|偈曰[：:]?")
_PROSE_MARKER = re.compile(r"^(論曰|述曰|疏曰|解曰|釋曰)")
_ALL_PUNCT = re.compile(r"[，。、；：！？]")
_VERSE_END = re.compile(r"[，。；]$")
_WS_GAP = re.compile(r"\s{2,}")


# 与前端 textReflow.ts 的 isMidParagraph / isParagraphLead 同一套规则，两边要一起改。
_ORD = "一二三四五六七八九十百千〇廿卅"
_NUMBERED = re.compile(rf"^[（(][{_ORD}0-9]+[）)]")
_BARE_NUMBER = re.compile(rf"^[（(][{_ORD}0-9]+[）)]$")
_FULL_TITLE = re.compile(
    rf"^[^\s，。：、「」《》]+(?:卷第[{_ORD}]+[上中下本末]?|[品經分]第[{_ORD}]+(?:之[{_ORD}]+|之餘)?)$"
)
_HAS_PAUSE = re.compile(r"[，。；：、？！「」『』]")
_LINE_CLOSED = re.compile(r"[。！？」』）]$")


@dataclass
class Segment:
    type: str  # prose | verse | break | head | juan | byline | section
    text: str = ""


def _is_verse(line: str) -> bool:
    n = len(line)
    if n < 4 or n > 22:
        return False
    if not _VERSE_END.search(line):
        return False
    all_puncts = len(_ALL_PUNCT.findall(line))
    if all_puncts > 2:
        return False
    if _WS_GAP.search(line):
        return True
    if all_puncts == 2:
        parts = re.split(r"[，。、；]", line)
        if len(parts) >= 2 and len(parts[0]) > 0 and len(parts[1]) > 0:
            ratio = min(len(parts[0]), len(parts[1])) / max(len(parts[0]), len(parts[1]))
            return ratio >= 0.5
    return all_puncts == 1 and n <= 12


def _is_head(line: str, idx: int) -> bool:
    if idx > 2:
        return False
    if len(line) > 15 or len(line) < 2:
        return False
    return bool(re.search(r"[經论論律品序疏記集傳]", line)) and not re.search(r"[，。；：！？、]", line)


def _is_juan(line: str) -> bool:
    # \d → 0-9 (ASCII only): mirror JS RegExp \d, which — unlike Python's
    # Unicode \d — does not match fullwidth digits. Keeps parity with the reader.
    return (
        bool(re.search(r"卷第?[一二三四五六七八九十百千0-9]+", line))
        and len(line) <= 25
        and not re.search(r"[，。：「」『』？！]", line)
    )


def _is_byline(line: str) -> bool:
    return (
        bool(re.search(r"[譯译述撰注疏記造]$", line))
        and 2 <= len(line) <= 25
        and not re.search(r"[，。；「」『』？！]|：$|[言曰云]：", line)
    )


def _is_section(line: str) -> bool:
    # \d → 0-9 (ASCII only) to mirror JS RegExp \d — see _is_juan.
    if re.match(r"^[（(][一二三四五六七八九十0-9]+[）)]", line):
        return not re.search(r"[，。；]", line)
    return (
        bool(re.search(r"[品分經]第[一二三四五六七八九十百0-9]+", line))
        and len(line) <= 20
        and not re.search(r"[，。]", line)
    )


def _is_sure_byline(line: str) -> bool:
    """「京兆西明寺沙門　慧暉　述」「明教大師臣天息災奉　詔譯」——形状已足够确定的署名。"""
    return _is_byline(line) and bool(re.search(r"(?:沙門|三藏).*\s|奉\s*[詔敕勅制]\s*譯$", line))


def _is_mid_paragraph(prev: str, cur: str, nxt: str, first_paragraph: bool) -> bool:
    """本行是不是上一行没说完的下文（调用方保证两行相邻、且已有正文在攒）。

    CBETA 按版面硬折行，正文行可能恰好断在「記／譯／造」等字上（增壹阿含經卷二十九
    「龍王白佛言：「世尊前記 / 言：…」），只看行内字形会误当署名、卷题或品题。
    """
    if _LINE_CLOSED.search(prev):
        return False
    # 标题/署名/列表条目前没有空行，会紧贴在上一段末行后面；自身无标点且其后就是空行的，仍按标题走
    if not nxt and len(cur) > 1 and not _HAS_PAUSE.search(cur) and not re.match(r"[^（]*）", cur):
        return False
    if _BARE_NUMBER.search(cur) or (_NUMBERED.search(cur) and prev.endswith("：")):
        return False
    if _FULL_TITLE.search(cur) or _is_sure_byline(cur):
        return False
    if _HAS_PAUSE.search(prev):
        return True
    # 无句读的古籍：上下两行都是等宽的满行且下面还连着，才算同一段
    if first_paragraph or (re.search(r"沙門|三藏", cur) and _is_byline(cur)):
        return False
    return bool(nxt) and len(prev) >= 15 and abs(len(prev) - len(cur)) <= 1 and not re.search(r"\s", prev + cur)


def reflow(raw: str) -> list[Segment]:
    lines = raw.split("\n")
    segments: list[Segment] = []
    prose_buf = ""

    def flush_prose() -> None:
        nonlocal prose_buf
        if prose_buf:
            segments.append(Segment("prose", prose_buf))
            prose_buf = ""

    in_verse_block = False
    before_first_prose = True
    first_nonempty_idx = -1
    last_nonempty_line = ""
    para_start = 0  # 当前行所在段的首行；解析器只在 <p> 前写空行，空行之后即新段

    for i, rawline in enumerate(lines):
        trimmed = rawline.strip()

        if trimmed == "":
            if _SENTENCE_END.search(last_nonempty_line):
                flush_prose()
                segments.append(Segment("break"))
            continue

        if i > 0 and lines[i - 1].strip() == "":
            para_start = i
        nxt = lines[i + 1].strip() if i + 1 < len(lines) else ""
        if para_start == i:
            # 段落首行，且同段下面是带句读的正文
            in_paragraph = (
                i > 0
                and bool(_HAS_PAUSE.search(nxt))
                and not _FULL_TITLE.search(trimmed)
                and not _is_sure_byline(trimmed)
            )
        else:
            in_paragraph = bool(prose_buf) and _is_mid_paragraph(lines[i - 1].strip(), trimmed, nxt, para_start == 0)

        last_nonempty_line = trimmed
        if first_nonempty_idx < 0:
            first_nonempty_idx = i
        rel_idx = i - first_nonempty_idx

        if not in_paragraph and _is_juan(trimmed):
            flush_prose()
            segments.append(Segment("juan", trimmed))
            continue
        if not in_paragraph and _is_byline(trimmed):
            flush_prose()
            segments.append(Segment("byline", trimmed))
            continue
        # 语录、文集里独立一行的分类标题「記」「疏」（空行之后又连着下文的「疏 / 云…」是正文）
        lone_label = trimmed in ("記", "疏") and (para_start != i or not nxt)
        if not in_paragraph and (_is_section(trimmed) or lone_label):
            flush_prose()
            segments.append(Segment("section", trimmed))
            continue
        if not in_paragraph and _is_head(trimmed, rel_idx):
            flush_prose()
            segments.append(Segment("head", trimmed))
            continue

        # 带句读的编号条目（「（一）有善；」）不是标题，但每条仍另起一行
        if _NUMBERED.search(trimmed) and (not in_paragraph or (i > 0 and lines[i - 1].strip().endswith("；"))):
            flush_prose()

        has_verse_marker = bool(_VERSE_MARKER.search(trimmed))
        is_prose_marker = bool(_PROSE_MARKER.search(trimmed))

        if is_prose_marker:
            before_first_prose = False
            in_verse_block = False
            if prose_buf:
                flush_prose()
            prose_buf = trimmed
            continue

        if has_verse_marker:
            before_first_prose = False
            prose_buf += trimmed
            flush_prose()
            in_verse_block = True
            continue

        if (in_verse_block or before_first_prose) and _is_verse(trimmed):
            flush_prose()
            segments.append(Segment("verse", trimmed))
            continue

        if in_verse_block and not _is_verse(trimmed):
            in_verse_block = False
        if before_first_prose and not _is_verse(trimmed):
            before_first_prose = False

        prose_buf += trimmed

    flush_prose()
    return segments
