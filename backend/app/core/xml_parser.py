"""
CBETA TEI P5 XML parser.

Parses CBETA XML files and extracts plain text content split by juan (fascicle).
Handles <milestone unit="juan">, <cb:juan>, <p>, <lg>/<l>, <head> elements.
Skips <note>, <app> (critical apparatus) elements. Inline notes (<note place="inline">,
夹注 / 双行小注 — part of the original text, e.g. all the glosses of 一切經音義) are not
put into the body; they are returned separately with their offset (juan["inline_notes"]),
so the stored body and every offset into it stay exactly as before.
Resolves gaiji (缺字) via cbeta_gaiji.json for PUA characters.
"""

import copy
import json
import logging
import re
from pathlib import Path

import httpx
from lxml import etree

logger = logging.getLogger(__name__)

# CBETA TEI namespace
TEI_NS = "http://www.tei-c.org/ns/1.0"
CB_NS = "http://www.cbeta.org/ns/1.0"
NSMAP = {"tei": TEI_NS, "cb": CB_NS}
XML_ID = "{http://www.w3.org/XML/1998/namespace}id"
XML_LANG = "{http://www.w3.org/XML/1998/namespace}lang"

# <anchor> and <lb> markers are emitted into the extracted text as control-char
# sentinels (\x00 never appears in CBETA text) so their position within the
# FINAL cleaned juan content can be recovered. They are stripped out before the
# content is stored; the recovered offsets drive the standoff critical apparatus
# (校勘异文) and <lb> page-col-line anchors.
#   anchor:  \x00A:<xml:id>\x00      line:  \x00L:<n>\x00      inline note:  \x00N:<note text>\x00
_SENTINEL_RE = re.compile("\x00([ALN]):([^\x00]*)\x00")
_NOTE_SENTINEL_RE = re.compile("\x00N:[^\x00]*\x00")


def _is_inline_note(elem) -> bool:
    return elem.tag == f"{{{TEI_NS}}}note" and elem.get("place") == "inline"


def _note_text(elem) -> str:
    """Plain text of an inline note: gaiji resolved; editorial notes, apparatus, anchors and
    <lb> inside it dropped (an <lb> inside a note never became a line anchor — kept that way so
    line anchors are unchanged). A nested inline note is kept in parentheses."""
    parts = [elem.text or ""]
    for child in elem:
        if child.tag == f"{{{TEI_NS}}}g":
            parts.append(_resolve_gaiji(child))
        elif _is_inline_note(child) or child.tag == CB_SG:
            parts.append(f"（{_note_text(child)}）")
        elif child.tag == CB_T and not (child.get(XML_LANG) or "").startswith("zh"):
            pass  # 夹注里的悉曇字
        elif child.tag in SKIP_TAGS or child.tag in (f"{{{TEI_NS}}}anchor", f"{{{TEI_NS}}}lb"):
            pass
        else:
            parts.append(_note_text(child))
        if child.tail:
            parts.append(child.tail)
    return re.sub(r"\s*\n\s*", "", "".join(parts)).strip().replace("\x00", "")


def _bare(text: str) -> str:
    """text without inline-note sentinels — what the body looked like before notes were kept."""
    return _NOTE_SENTINEL_RE.sub("", text)


def _strip_keep_notes(text: str) -> str:
    """str.strip() that treats inline-note sentinels as transparent: removes exactly the
    whitespace the old parser's .strip() removed from the note-free text, keeping the notes."""
    if "\x00N:" not in text:
        return text.strip()
    parts = _NOTE_SENTINEL_RE.split(text)
    notes = _NOTE_SENTINEL_RE.findall(text)
    for i in range(len(parts)):
        parts[i] = parts[i].lstrip()
        if parts[i]:
            break
    for i in range(len(parts) - 1, -1, -1):
        parts[i] = parts[i].rstrip()
        if parts[i]:
            break
    out = [parts[0]]
    for n, part in zip(notes, parts[1:], strict=True):
        out += [n, part]
    return "".join(out)

# Elements whose text content we want to extract (leaf content elements)
CONTENT_TAGS = {
    f"{{{TEI_NS}}}p",
    f"{{{TEI_NS}}}l",       # verse line
    f"{{{TEI_NS}}}head",
    f"{{{TEI_NS}}}item",    # list entries — catalog/科文 texts (T2178-2182, X "科" series) are entirely <list><item>
}

# Elements to skip entirely (including their children)
def is_alt_edition_lb(elem) -> bool:
    """并列的别版行号：卍续藏里的新文丰版 `ed="R022"` 等、印順著作集 `type="old"`（旧版）。

    这些 <lb> 的页栏行编号属于另一个版本，会和本藏行号撞车（X0288 的 R022 0005a10 在卷首，
    X 的 0005a10 在后面），一律不进行号锚点。全藏实测只有 X 带 R 版（约 417 万条，与 X 版 421 万
    条交替出现），其他各藏的 <lb> 只有本藏 ed。
    """
    return bool(re.match(r"R\d", elem.get("ed", ""))) or elem.get("type") == "old"


SKIP_TAGS = {
    f"{{{TEI_NS}}}note",
    f"{{{TEI_NS}}}app",
    f"{{{TEI_NS}}}rdg",
    f"{{{TEI_NS}}}ref",
    f"{{{CB_NS}}}mulu",     # table of contents entry (e.g. "2" in juan heading)
}

# <cb:tt> 悉曇／蘭札字與漢字對照：一个 <cb:t> 是梵字（字体里没有，不收），其余是漢字音譯或字義。
TT = f"{{{CB_NS}}}tt"
_TEXT_TAGS = (CONTENT_TAGS - {f"{{{TEI_NS}}}head"}) | {TT}  # 有它们才算「这一卷有正文」，只有标题不算
CB_T = f"{{{CB_NS}}}t"
CB_TTR = f"{{{CB_NS}}}ttr"
CB_SG = f"{{{CB_NS}}}sg"  # 音譯字旁的小字「二合」「引」，与咒语里 <note place="inline"> 写的是同一种注
_LINE_MARK_RE = re.compile("\x00L:[^\x00]*\x00")

# CBETA gaiji (缺字) mapping: CB ID → best available character
_GAIJI_MAP: dict[str, str] = {}
_GAIJI_LOADED = False

GAIJI_JSON_URL = "https://raw.githubusercontent.com/cbeta-org/cbeta_gaiji/master/cbeta_gaiji.json"
GAIJI_CACHE_PATH = Path(__file__).parent.parent.parent / "data" / "cbeta_gaiji.json"


def _is_pua(c: str) -> bool:
    """Check if a character is in a Private Use Area (displays as □)."""
    cp = ord(c)
    return (0xE000 <= cp <= 0xF8FF) or (0xF0000 <= cp <= 0xFFFFD) or (0x100000 <= cp <= 0x10FFFD)


def _load_gaiji():
    """Load CBETA gaiji mapping from local cache or remote."""
    global _GAIJI_MAP, _GAIJI_LOADED
    if _GAIJI_LOADED:
        return

    # Try local cache first
    if GAIJI_CACHE_PATH.exists():
        try:
            raw = json.loads(GAIJI_CACHE_PATH.read_text(encoding="utf-8"))
            _build_gaiji_map(raw)
            _GAIJI_LOADED = True
            logger.info("Loaded %d gaiji entries from cache", len(_GAIJI_MAP))
            return
        except Exception:
            logger.warning("Failed to load gaiji cache, will download", exc_info=True)

    # Download from GitHub
    try:
        resp = httpx.get(GAIJI_JSON_URL, timeout=30, follow_redirects=True)
        resp.raise_for_status()
        raw = resp.json()
        # Save cache
        GAIJI_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        GAIJI_CACHE_PATH.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        _build_gaiji_map(raw)
        _GAIJI_LOADED = True
        logger.info("Downloaded and cached %d gaiji entries", len(_GAIJI_MAP))
    except Exception:
        logger.warning("Failed to download gaiji mapping", exc_info=True)
        _GAIJI_LOADED = True  # Don't retry on every call


def gaiji_ready() -> bool:
    """Whether the gaiji mapping is loaded. Without it every missing glyph silently becomes □, so
    scripts that overwrite stored text must check this first."""
    _load_gaiji()
    return bool(_GAIJI_MAP)


def _build_gaiji_map(raw: dict):
    """Build CB ID → best character mapping from cbeta_gaiji.json."""
    for cb_id, info in raw.items():
        # Priority: uni_char > norm_uni_char > norm_big5_char > composition
        char = info.get("uni_char") or ""
        if char and not any(_is_pua(c) for c in char):
            _GAIJI_MAP[cb_id] = char
            continue
        norm = info.get("norm_uni_char") or info.get("norm_big5_char") or ""
        if norm:
            _GAIJI_MAP[cb_id] = norm
            continue
        comp = info.get("composition") or ""
        if comp:
            _GAIJI_MAP[cb_id] = comp


def _resolve_gaiji(elem) -> str:
    """Resolve a <g ref="#CBxxxxx"> element to its best Unicode character."""
    _load_gaiji()
    ref = elem.get("ref", "")
    cb_id = ref.lstrip("#") if ref.startswith("#") else ref

    # Try gaiji map
    if cb_id and cb_id in _GAIJI_MAP:
        return _GAIJI_MAP[cb_id]

    # Fallback: use the element's text content if it's not PUA
    text = elem.text or ""
    if text and not any(_is_pua(c) for c in text):
        return text

    # Last resort: try to extract from the charDecl in the same document
    return "□"


def _is_zh(cell) -> bool:
    return (cell.get(XML_LANG) or "").startswith("zh")


def _extract_tt(elem) -> str:
    """The Chinese side of a <cb:tt> (Siddham ↔ Chinese pair): the transliteration of a dharani, or a
    glossary entry. Dropping the whole element lost the Chinese too — some 120 works printed 「想字」
    for 「想吽字」 and left whole dharanis out (found 2027-01-02).

    Two layouts: cells side by side (<cb:tt><cb:t/><cb:t/></cb:tt>), and, since 2026.R1, whole lines
    (<cb:tt><cb:ttr/><lb/><cb:ttr/></cb:tt>) — one row of Siddham, one row of Chinese.

    The Siddham is not kept: its glyphs are private-use codes no font here has. What is kept of it is
    an opening quote (CBETA writes 「 on the Siddham side only and 」 on the Chinese one) and the last
    <lb>. Line breaks next to a dropped row go too, or every other line would be blank. Two Chinese
    cells side by side are two columns (sound | meaning) and get a full-width space between them.
    """
    out: list[str] = []
    opening = mark = ""
    newline = False
    columns = 0
    for child in elem:
        text = ""
        if child.tag in (CB_TTR, CB_T):
            row = child.tag == CB_TTR
            cells = child.findall(CB_T) if row else [child]
            text = _extract_text(child)
            if any(_is_zh(c) for c in cells):
                if row:
                    for c in cells:  # 一行里偶尔夹着梵字格
                        if not _is_zh(c) and (sa := _extract_text(c)):
                            text = text.replace(sa, "", 1)
                    text = re.sub(r"^\s+|\s+$", "", text)
            else:
                mark = (_LINE_MARK_RE.findall(text) or [mark])[-1]
                if quote := re.match("[「『]+", _bare_marks(text).strip()):
                    opening = quote.group()
                text = ""
        elif child.tag == f"{{{TEI_NS}}}lb" and (n := child.get("n")) and not is_alt_edition_lb(child):
            mark = f"\x00L:{n}\x00"
        if text:
            if out and newline:
                out.append("\n")
            out.append(mark)
            if _bare_marks(text).strip():  # 否则只有夹注，不算一栏
                if columns and child.tag == CB_T:
                    out.append("\u3000")
                elif opening and not _bare_marks(text).startswith(opening):
                    out.append(opening)
                opening = ""
                columns += 1
            out.append(text)
            mark, newline = "", False
        if child.tail and "\n" in child.tail:
            newline = True
    if not columns:  # 没有汉字：照旧不进正文，只留夹注
        return "".join(_NOTE_SENTINEL_RE.findall("".join(out)))
    return "".join(out) + mark


def _bare_marks(text: str) -> str:
    return _SENTINEL_RE.sub("", text)


def _extract_text(elem) -> str:
    """Recursively extract text from an element, skipping note/app elements."""
    parts = []

    if elem.tag in SKIP_TAGS:
        return ""

    if elem.text:
        parts.append(elem.text)

    for child in elem:
        if _is_inline_note(child):
            # 夹注：不进正文，记下位置（见 _clean_anchors）
            note = _note_text(child)
            if note:
                parts.append(f"\x00N:{note}\x00")
            if child.tail:
                parts.append(child.tail)
        elif child.tag == TT:
            pair = _extract_tt(child)
            # 梵字那一行的行号下面没有字：与漢字行的行号挨着时只留后一个（同 _parse_body 的 pending_lb）
            if pair.startswith("\x00L:") and parts and _LINE_MARK_RE.fullmatch(parts[-1]):
                parts.pop()
            parts.append(pair)
            if child.tail:
                parts.append(child.tail)
        elif child.tag == CB_SG:
            note = _note_text(child)
            if note:
                parts.append(f"\x00N:{note}\x00")
            if child.tail:
                parts.append(child.tail)
        elif child.tag in SKIP_TAGS:
            # Skip this child but get its tail
            if child.tail:
                parts.append(child.tail)
        elif child.tag == f"{{{TEI_NS}}}g":
            # Resolve gaiji (缺字) to best available character
            parts.append(_resolve_gaiji(child))
            if child.tail:
                parts.append(child.tail)
        elif child.tag == f"{{{TEI_NS}}}anchor":
            # Standoff apparatus anchor — emit a sentinel so its offset in the
            # cleaned content can be recovered (see _clean_anchors).
            aid = child.get(XML_ID)
            if aid:
                parts.append(f"\x00A:{aid}\x00")
            if child.tail:
                parts.append(child.tail)
        elif child.tag == f"{{{TEI_NS}}}lb":
            # Page-column-line marker (e.g. n="0001a09"). 段内的别版行号同样跳过（见 is_alt_edition_lb）。
            n = child.get("n")
            if n and not is_alt_edition_lb(child):
                parts.append(f"\x00L:{n}\x00")
            if child.tail:
                parts.append(child.tail)
        else:
            parts.append(_extract_text(child))
            if child.tail:
                parts.append(child.tail)

    return "".join(parts)


def _extract_reading_text(elem) -> str:
    """Extract the textual reading of an apparatus <lem>/<rdg>.

    Unlike _extract_text this does NOT bail on SKIP_TAGS — <rdg> is itself a
    skip tag in the body, but here we want its content. Resolves gaiji, drops
    nested editorial <note>, and treats <space> (omission) as empty.
    """
    parts: list[str] = []
    if elem.text:
        parts.append(elem.text)
    for child in elem:
        ctag = child.tag
        if ctag == f"{{{TEI_NS}}}g":
            parts.append(_resolve_gaiji(child))
        elif ctag in (f"{{{TEI_NS}}}note", f"{{{TEI_NS}}}space"):
            pass
        else:
            parts.append(_extract_reading_text(child))
        if child.tail:
            parts.append(child.tail)
    return "".join(parts)


def _clean_anchors(text: str) -> tuple[str, dict[str, int], list[dict], list[dict]]:
    """Strip anchor/line/note sentinels from text, recovering their char offsets.

    Returns (clean_text, {anchor_id: offset}, [{"offset": o, "line": ref}],
    [{"offset": o, "text": note}]) — a note's offset is where it sat in the text (it follows
    the character before it).
    Offsets are indices into clean_text. Walking sentinels left-to-right and
    tracking only the cleaned length keeps every offset exact.
    """
    anchors: dict[str, int] = {}
    line_anchors: list[dict] = []
    notes: list[dict] = []
    out: list[str] = []
    clean_len = 0
    i = 0
    for m in _SENTINEL_RE.finditer(text):
        chunk = text[i:m.start()]
        out.append(chunk)
        clean_len += len(chunk)
        kind, payload = m.group(1), m.group(2)
        if kind == "A":
            anchors[payload] = clean_len
        elif kind == "N":
            notes.append({"offset": clean_len, "text": payload})
        else:
            line_anchors.append({"offset": clean_len, "line": payload})
        i = m.end()
    out.append(text[i:])
    return "".join(out), anchors, line_anchors, notes


def parse_tei_xml(xml_path: str | Path) -> list[dict]:
    """
    Parse a CBETA TEI XML file and return a list of juan dicts.

    Returns:
        [{"juan_num": 1, "content": "...", "char_count": N}, ...]
    """
    xml_path = Path(xml_path)
    if not xml_path.exists():
        return []

    try:
        tree = etree.parse(str(xml_path))
    except etree.XMLSyntaxError:
        return []
    root = tree.getroot()

    # Find <body> element
    body = root.find(f".//{{{TEI_NS}}}body")
    if body is None:
        return []
    return _parse_body(body)


_PUNCTUATION_CODES = {"新式標點": "new", "原書標點": "original", "基本句讀": "basic", "AI標點": "ai"}


def punctuation_type(xml_files: list[Path]) -> str | None:
    """Who punctuated a work, per its TEI header (<editorialDecl><punctuation>): new / original / basic / ai.
    None when the header does not say, says something unknown, or the files of the work disagree."""
    found = set()
    for path in xml_files:
        with open(path, encoding="utf-8") as f:
            head = f.read().split("</teiHeader>", 1)[0]
        m = re.search(r"<punctuation\b[^>]*>(.*?)</punctuation>", head, re.S)
        found.add(_PUNCTUATION_CODES.get(re.sub(r"<[^>]+>|\s", "", m.group(1))) if m else None)
    return found.pop() if len(found) == 1 else None


def parse_prefaces(xml_path: str | Path) -> list[dict]:
    """The 序 / 敘 (<cb:div type="xu">) that ``parse_tei_xml`` keeps out of the scripture body.

    [{"juan_num", "title", "content", "char_count", "line_ref"}] in source order. They are the
    author's own or a contemporary's introduction — why the book was written, what its title
    means — and 1,494 CBETA files carry one (~2.9M characters, measured 2026-12-19): 通潤 explains
    the name 「大窾」 only in his preface. Kept apart from the body for the reason given in
    ``_parse_body``; the reader shows them above juan text, labelled as prefaces.

    Juans whose *only* text is a preface already have it as their body (``_xu_that_is_body``) → not
    returned here.
    Inline notes are written into the text in （）.
    """
    try:
        root = etree.parse(str(xml_path)).getroot()
    except (OSError, etree.XMLSyntaxError):
        return []
    body = root.find(f".//{{{TEI_NS}}}body")
    if body is None:
        return []
    out: list[dict] = []
    juan = 1
    inside: set = set()
    in_body = _xu_that_is_body(body)
    for elem in body.iter():
        if not isinstance(elem.tag, str):
            continue
        if elem.tag == f"{{{TEI_NS}}}milestone" and elem.get("unit") == "juan":
            juan = int(n) if (n := elem.get("n") or "").isdigit() else juan + 1
        if elem in in_body:
            continue
        if elem.tag != f"{{{CB_NS}}}div" or elem.get("type") != "xu" or elem.getparent() in inside:
            if elem.getparent() in inside:
                inside.add(elem)
            continue
        inside.add(elem)
        div = copy.deepcopy(elem)
        div.tail = None
        div.set("type", "other")  # 让正文那一套规则（段落、偈颂、行号、夹注）来读它
        for nested in div.iter(f"{{{CB_NS}}}div"):
            if nested.get("type") == "xu":
                nested.set("type", "other")
        wrapper = etree.Element(f"{{{TEI_NS}}}body")
        wrapper.append(div)
        parts = _parse_body(wrapper)
        text = "\n".join(_with_notes(p["content"], p["inline_notes"]) for p in parts).strip()
        if not text:
            continue
        # CBETA 在卍续藏的序题前面加了自己的编号「No. 614-A」，不是书里的字
        text = re.sub(r"^No\.\s*\d+[a-z]?(?:-[A-Z])?\s*", "", text)
        head = next(elem.iter(f"{{{TEI_NS}}}head"), None)
        first, _, rest = text.partition("\n")
        # 有 <head> 时第一行就是序题，单独存，正文里不重复
        title, text = (first.strip(), rest.strip()) if head is not None and rest.strip() and len(first) <= 60 else ("", text)
        anchors = next((p["line_anchors"] for p in parts if p["line_anchors"]), [])
        out.append({
            "juan_num": juan,
            "title": title or "序",
            "content": text,
            "char_count": len(re.sub(r"\s", "", text)),
            "line_ref": anchors[0]["line"] if anchors else None,
        })
    # 全书只有序：parse_tei_xml 已把它当正文收了，不再重复
    return [] if out and _only_prefaces(body) else out


def _with_notes(text: str, notes: list[dict]) -> str:
    for n in sorted(notes, key=lambda n: -n["offset"]):
        text = f"{text[:n['offset']]}（{n['text']}）{text[n['offset']:]}"
    return text


def _xu_that_is_body(body) -> set:
    """The <cb:div type="xu"> that are the text of their juan, not a preface printed before it.

    文集、語錄把「序」当作一种文体，整卷收作者给别人写的序（閑居編卷二至十五、出三藏記集卷六至十二）。
    当成书前序挪走，那一卷就只剩卷名，或者整卷不见。两种情况认作正文：
    - 序里面自己带分卷标记（一个 div 包着好几卷）；
    - 那一卷除了卷名、标题、作者以外，没有别的文字。
    """
    juan = 1
    xus: dict[int, list] = {}
    has_text: set[int] = set()
    inside: set = set()
    out: set = set()
    for elem in body.iter():
        if not isinstance(elem.tag, str):
            continue
        # 分卷规则与 _parse_body 相同
        if elem.tag == f"{{{TEI_NS}}}milestone" and elem.get("unit") == "juan":
            juan = int(n) if (n := elem.get("n") or "").isdigit() else juan + 1
        elif (
            elem.tag == f"{{{CB_NS}}}juan"
            and elem.get("fun") == "open"
            and (digits := re.sub(r"[^0-9]", "", elem.get("n") or ""))
        ):
            juan = int(digits)
        if elem.getparent() in inside:
            inside.add(elem)
        elif elem.tag == f"{{{CB_NS}}}div" and elem.get("type") == "xu":
            inside.add(elem)
            if any(m.get("unit") == "juan" for m in elem.iter(f"{{{TEI_NS}}}milestone")):
                out.add(elem)
            else:
                xus.setdefault(juan, []).append(elem)
        elif (
            juan not in has_text
            and elem.tag in _TEXT_TAGS
            and _bare_marks(_extract_tt(elem) if elem.tag == TT else _extract_text(elem)).strip()
        ):
            has_text.add(juan)
    for jn, divs in xus.items():
        if jn not in has_text:
            out.update(divs)
    for div in list(out):  # 里面再套的序也是正文
        out.update(d for d in div.iter(f"{{{CB_NS}}}div") if d.get("type") == "xu")
    return out


def _only_prefaces(body) -> bool:
    probe = copy.deepcopy(body)
    for div in list(probe.iter(f"{{{CB_NS}}}div")):
        if div.get("type") == "xu" and div.getparent() is not None:
            div.getparent().remove(div)
    return not _parse_body(probe)


def _parse_body(body) -> list[dict]:
    juans: list[dict] = []
    xu_in_body = _xu_that_is_body(body)
    current_juan = 1
    current_lines: list[str] = []
    preface_lines: list[str] = []  # sidelined <cb:div type="xu"> paratext
    # CBETA 段首那一行的 <lb> 写在 <p>/<head>/<byline> 外面（<lb n="0395a07"/><p>如是我聞…），
    # _extract_text 只看得见元素内部的 <lb>，这些行号原先整条丢失：段首行的字被算到
    # 上一段末行，复制引用 / 行首 / SAT 原页都指错一行（2026-11-12 T0278 普賢菩薩 b11→b10）。
    # 先记着，贴到下一段正文的开头。连续几个 <lb> 之间没有正文（卷首空行、被跳过的经号行）
    # 时只留最后一个：前面那几行没有字可选，贴上去只会让「行首」显示叠出空行号。
    pending_lb: list[str] = []
    # 整段只有夹注（正文为空，如音義、直音里词条下另起一段的注）：不能自成一行（会多出换行、后面位置全变），
    # 接到前一段末尾；本卷还没有正文时先记着，贴到下一段开头。
    pending_notes: list[str] = []

    def with_pending_lb(text: str) -> str:
        if pending_notes:
            text = "".join(pending_notes) + text
            pending_notes.clear()
        if not pending_lb:
            return text
        out = pending_lb[-1] + text
        pending_lb.clear()
        return out

    def attach_orphan_notes(text: str) -> None:
        notes = "".join(_NOTE_SENTINEL_RE.findall(text))
        if not notes:
            return
        if current_lines:
            current_lines[-1] += notes
        else:
            pending_notes.append(notes)

    def flush_juan():
        nonlocal current_lines
        # Keep blank lines (paragraph boundaries) but strip leading/trailing empties
        text = "\n".join(current_lines)
        text = _strip_keep_notes(text)
        clean, anchors, line_anchors, notes = _clean_anchors(text)
        if clean:
            juans.append({
                "juan_num": current_juan,
                "content": clean,
                "char_count": len(clean.replace("\n", "").replace(" ", "")),
                "anchors": anchors,
                "line_anchors": line_anchors,
                "inline_notes": notes,
            })
        current_lines = []

    def process_element(elem):
        nonlocal current_juan, current_lines, preface_lines

        tag = elem.tag

        if tag == f"{{{TEI_NS}}}lb":
            n = elem.get("n")
            # 并列的别版行号不算：卍续藏 ed="R022" 等（新文丰版）、印順著作集 type="old"（旧版）。
            # 它们的编号会和本藏撞车（X0288 的 R022 0005a10 在卷首、X 0005a10 在后面），
            # 段外只留最后一个 <lb>，混进来就会把行号贴错位置。
            if n and not is_alt_edition_lb(elem):
                pending_lb.append(f"\x00L:{n}\x00")
            return

        # Check for juan boundaries
        if tag == f"{{{TEI_NS}}}milestone":
            unit = elem.get("unit", "")
            if unit == "juan":
                # New juan starts
                flush_juan()
                n = elem.get("n", "")
                try:
                    current_juan = int(n)
                except ValueError:
                    current_juan += 1
                return

        if tag == f"{{{CB_NS}}}juan":
            fun = elem.get("fun", "")
            if fun == "open":
                # Only use cb:juan to set juan_num if no milestone preceded it.
                # When milestone already set current_juan, cb:juan just provides title text.
                n = elem.get("n", "")
                n_clean = re.sub(r"[^0-9]", "", n)  # "001a" → "1"
                if n_clean:
                    juan_int = int(n_clean)
                    if juan_int != current_juan:
                        # Different juan — flush and update
                        flush_juan()
                        current_juan = juan_int
                # Extract juan title text (e.g. "阿毘達磨俱舍論卷第一")
                juan_text = _strip_keep_notes(_extract_text(elem))
                if _bare(juan_text):
                    current_lines.append(with_pending_lb(juan_text))
            return

        # Extract byline (author/translator info)
        if tag == f"{{{TEI_NS}}}byline":
            text = _strip_keep_notes(_extract_text(elem))
            if _bare(text):
                current_lines.append(with_pending_lb(text))
            return

        # 直接放在 <cb:div>/<form> 底下、没有 <p> 包着的对照
        if tag == TT:
            text = _strip_keep_notes(_extract_tt(elem))
            if _bare(text):
                current_lines.append(with_pending_lb(text))
            else:
                attach_orphan_notes(text)
            return

        # Skip certain elements
        if tag in SKIP_TAGS:
            return

        # Extract text from content elements
        if tag in CONTENT_TAGS:
            text = _strip_keep_notes(_extract_text(elem))
            # 整段只有夹注（正文为空）的段落照旧不进正文——进了就多一行、后面的位置全变；夹注接到前一段末尾
            if not _bare(text):
                attach_orphan_notes(text)
            else:
                # Insert blank line between <p> elements to preserve paragraph
                # boundaries. The frontend reflowText handles mid-word splits
                # by only breaking when the previous line ends with punctuation.
                if tag == f"{{{TEI_NS}}}p" and current_lines:
                    current_lines.append("")
                current_lines.append(with_pending_lb(text))
            return

        # For <lg> (verse group), process children
        if tag == f"{{{TEI_NS}}}lg":
            for child in elem:
                process_element(child)
            return

        # Sideline front-matter preface divs (序 / type="xu"). These are paratext
        # — e.g. the imperial 御製序 prepended to short sutras like 心經 (T0251) —
        # which would otherwise fold into juan 1, bury the scripture body, and
        # cripple RAG recall of the root text. Captured separately (not into
        # current_lines) so it is excluded from the scripture body, yet still
        # available as a fallback below if a work has NO other content (some
        # CBETA fragments are preface-only) — never silently emptied.
        # Deliberately narrow: only type="xu", not a general front-matter filter.
        # Nor when the 序 are themselves the text of the juan: see _xu_that_is_body.
        if tag == f"{{{CB_NS}}}div" and elem.get("type") == "xu" and elem not in xu_in_body:
            pending_lb.clear()  # 序文前的行号不属于正文，别贴到正文开头
            preface_text = _strip_keep_notes(_extract_text(elem))
            if _bare(preface_text):
                preface_lines.append(preface_text)
            return

        # For div/cb:div and other container elements, recurse
        if tag in (f"{{{TEI_NS}}}div", f"{{{CB_NS}}}div",
                   f"{{{TEI_NS}}}body", f"{{{TEI_NS}}}text",
                   f"{{{TEI_NS}}}front", f"{{{TEI_NS}}}back"):
            for child in elem:
                process_element(child)
            return

        # For other elements that might contain text
        for child in elem:
            process_element(child)

    process_element(body)
    flush_juan()

    # If no juans were found but there is content, treat everything as juan 1
    if not juans and current_lines:
        text = _strip_keep_notes("\n".join(line for line in current_lines if _bare(line).strip()))
        clean, anchors, line_anchors, notes = _clean_anchors(text)
        if clean:
            juans.append({
                "juan_num": 1,
                "content": clean,
                "char_count": len(clean.replace("\n", "").replace(" ", "")),
                "anchors": anchors,
                "line_anchors": line_anchors,
                "inline_notes": notes,
            })

    # Last resort: a preface-only work (no scripture body at all). Emit the
    # sidelined paratext rather than returning [] — which import_work would
    # silently skip, leaving the work with has_content=False and unindexed.
    if not juans and preface_lines:
        text = _strip_keep_notes("\n".join(preface_lines))
        clean, anchors, line_anchors, notes = _clean_anchors(text)
        if clean:
            juans.append({
                "juan_num": 1,
                "content": clean,
                "char_count": len(clean.replace("\n", "").replace(" ", "")),
                "anchors": anchors,
                "line_anchors": line_anchors,
                "inline_notes": notes,
            })

    return juans


def resolve_xml_path(cbeta_id: str, xml_base_dir: str) -> Path | None:
    """
    Resolve the XML file path for a given CBETA work ID.

    CBETA xml-p5 repository structure:
        xml-p5/{Collection}/{Volume}/{WorkID}.xml
    e.g.:
        xml-p5/T/T01/T01n0001.xml  (for T0001)
        xml-p5/X/X01/X01n0001.xml  (for X0001)
        xml-p5/J/J01/J01nA042.xml  (for JA042)

    Some works span multiple files:
        T01n0001_001.xml, T01n0001_002.xml, ...
    """
    base = Path(xml_base_dir)

    parsed = _parse_cbeta_id(cbeta_id)
    if not parsed:
        return None

    collection, padded_id, suffix = parsed

    collection_dir = base / collection
    if not collection_dir.exists():
        return None

    pattern = f"*n{padded_id}{suffix}.xml"

    for vol_dir in sorted(collection_dir.iterdir()):
        if not vol_dir.is_dir():
            continue
        matches = list(vol_dir.glob(pattern))
        if matches:
            return matches[0]

        multi_pattern = f"*n{padded_id}{suffix}_*.xml"
        multi_matches = sorted(vol_dir.glob(multi_pattern))
        if multi_matches:
            return multi_matches[0]

    return None


def _parse_cbeta_id(cbeta_id: str) -> tuple[str, str, str] | None:
    """
    Parse a CBETA work ID into (collection_dir, file_id_part, suffix).

    Standard: T0001 → ('T', '0001', '')
    J series: JA042 → ('J', 'A042', ''), JB127 → ('J', 'B127', '')
    Suffix: T0128a → 'a'; T2012A 傳心法要 and T2012B 宛陵錄 are two different works — case matters
    """
    # J collection special case: JA042, JB127 → dir=J, id_part=A042, B127
    m = re.match(r"^J([AB])(\d+)([a-zA-Z]?)$", cbeta_id)
    if m:
        sub = m.group(1)  # A or B
        num_str = m.group(2).zfill(3)
        suffix = m.group(3)
        return ("J", f"{sub}{num_str}", suffix)

    # 补遗编号：B00na001 → Ba001、ZW08na044 → ZWa044（大藏經補編、藏外佛教文獻等的附录篇）
    m = re.match(r"^([A-Z]+)a(\d+)([a-zA-Z]?)$", cbeta_id)
    if m:
        return (m.group(1), f"a{m.group(2).zfill(3)}", m.group(3))

    # Standard: T0001, X0001, etc.
    m = re.match(r"^([A-Z]+)(\d+)([a-zA-Z]?)$", cbeta_id)
    if m:
        return (m.group(1), m.group(2).zfill(4), m.group(3))

    return None


# 补遗编号（Ba001、ZWa044、GAa001、Ia001…）在 CBETA 里全是现代编者写的前后附文：出版/编辑说明、解题、
# 卷首语、目录、征稿启事、编委会名单、鸣谢等（2026-11-25 逐篇核对 112 篇，无一是古籍原文）。
# 库里保留（直接打开原网址仍可读），但不进搜索索引、不进站点地图。
FRONT_MATTER_ID_RE = re.compile(r"^[A-Z]+a\d+[a-z]?$")


def is_front_matter(cbeta_id: str | None) -> bool:
    return bool(cbeta_id) and bool(FRONT_MATTER_ID_RE.match(cbeta_id))


def collection_of(cbeta_id: str | None) -> str | None:
    """经号所属的藏：T0235 → T、JB095 → J、GA0023 → GA、X0288 → X；认不出返回 None。

    按藏筛经时不能用 startswith：「G」会把 GA/GB 也选进来，「T」会把 TX 选进来。
    """
    parsed = _parse_cbeta_id(cbeta_id or "")
    return parsed[0] if parsed else None


def find_all_xml_files(cbeta_id: str, xml_base_dir: str) -> list[Path]:
    """Find all XML files for a work (handles multi-file works)."""
    base = Path(xml_base_dir)

    parsed = _parse_cbeta_id(cbeta_id)
    if not parsed:
        return []

    collection, padded_id, suffix = parsed

    collection_dir = base / collection
    if not collection_dir.exists():
        return []

    all_files = []
    for vol_dir in sorted(collection_dir.iterdir()):
        if not vol_dir.is_dir():
            continue

        # Single file
        pattern = f"*n{padded_id}{suffix}.xml"
        all_files.extend(vol_dir.glob(pattern))

        # Multi-file
        multi_pattern = f"*n{padded_id}{suffix}_*.xml"
        all_files.extend(vol_dir.glob(multi_pattern))

    return sorted(set(all_files))


# --------------------------------------------------------------------------
# Critical apparatus (校勘异文) — standoff <app> parsing
# --------------------------------------------------------------------------

def parse_witnesses(root) -> dict[str, str]:
    """Map witness xml:id → readable siglum, e.g. {"wit1": "【宋】"}.

    Each text declares its own witness list, so sigla MUST be resolved per-file;
    the same xml:id means different canons in different texts.
    """
    out: dict[str, str] = {}
    for w in root.findall(f".//{{{TEI_NS}}}witness"):
        wid = w.get(XML_ID)
        if wid:
            out[wid] = "".join(w.itertext()).strip()
    return out


def parse_resp(root) -> dict[str, str]:
    """Map respStmt xml:id → corrector name, e.g. {"resp2": "Taisho"}."""
    out: dict[str, str] = {}
    for rs in root.findall(f".//{{{TEI_NS}}}respStmt"):
        rid = rs.get(XML_ID)
        if not rid:
            continue
        name = rs.find(f"{{{TEI_NS}}}name")
        out[rid] = (name.text or "").strip() if name is not None else ""
    return out


def _sigla(wit_attr: str | None, witnesses: dict[str, str]) -> list[str]:
    """Resolve a space-separated wit="#wit1 #wit2" attribute to sigla."""
    sigla = []
    for ref in (wit_attr or "").split():
        wid = ref.lstrip("#")
        sigla.append(witnesses.get(wid, wid))
    return sigla


def parse_apparatus(root, witnesses: dict[str, str], resps: dict[str, str]) -> list[dict]:
    """Parse all standoff <app> entries (in <back>) into structured dicts.

    Each entry: {app_n, from, to, lemma, lemma_siglum, readings:[...]}.
    A reading: {reading, witnesses:[siglum], resp, is_omission}.
    """
    apps: list[dict] = []
    for app in root.findall(f".//{{{TEI_NS}}}app"):
        frm = (app.get("from") or "").lstrip("#")
        to = (app.get("to") or "").lstrip("#")
        lem = app.find(f"{{{TEI_NS}}}lem")
        if lem is None:
            continue
        lemma = _extract_reading_text(lem).strip()
        lem_sigla = _sigla(lem.get("wit"), witnesses)
        readings: list[dict] = []
        for rdg in app.findall(f"{{{TEI_NS}}}rdg"):
            reading = _extract_reading_text(rdg).strip()
            # <space/> with no text content marks an omission in that witness.
            is_omission = rdg.find(f"{{{TEI_NS}}}space") is not None and not reading
            resp_ids = (rdg.get("resp") or "").split()
            resp = resps.get(resp_ids[0].lstrip("#"), "") if resp_ids else ""
            readings.append({
                "reading": reading,
                "witnesses": _sigla(rdg.get("wit"), witnesses),
                "resp": resp,
                "is_omission": is_omission,
            })
        app_n = frm[3:] if frm.startswith("beg") else frm  # beg0001004 → 0001004
        apps.append({
            "app_n": app_n,
            "from": frm,
            "to": to,
            "lemma": lemma,
            "lemma_siglum": lem_sigla[0] if lem_sigla else "",
            "readings": readings,
        })
    return apps


def parse_tei_apparatus(xml_path: str | Path) -> dict:
    """Parse a CBETA file's critical apparatus, resolved to content offsets.

    Returns {"witnesses": {id: siglum}, "entries": [...]}, where each entry is
    {app_n, juan_num, char_start, char_end, lemma, lemma_siglum, aligned,
    readings}. `aligned` is True iff content[char_start:char_end] == lemma —
    the offsets are computed against the same body parse import_content stores,
    so an unaligned entry (cross-juan span, anchor inside a skipped tag, …) is
    flagged rather than silently mispositioned.
    """
    xml_path = Path(xml_path)
    if not xml_path.exists():
        return {"witnesses": {}, "entries": [], "line_anchors": [], "contents": {}}
    try:
        tree = etree.parse(str(xml_path))
    except etree.XMLSyntaxError:
        return {"witnesses": {}, "entries": [], "line_anchors": [], "contents": {}}
    root = tree.getroot()

    witnesses = parse_witnesses(root)
    resps = parse_resp(root)
    apps = parse_apparatus(root, witnesses, resps)

    # Map every anchor id → (juan_num, offset) from the body parse.
    juans = parse_tei_xml(xml_path)
    contents: dict[int, str] = {}
    anchor_loc: dict[str, tuple[int, int]] = {}
    line_anchors: list[dict] = []
    for j in juans:
        contents[j["juan_num"]] = j["content"]
        for aid, off in j.get("anchors", {}).items():
            anchor_loc[aid] = (j["juan_num"], off)
        for la in j.get("line_anchors", []):
            line_anchors.append({"juan_num": j["juan_num"], "offset": la["offset"], "line": la["line"]})

    entries: list[dict] = []
    for app in apps:
        loc_f = anchor_loc.get(app["from"])
        loc_t = anchor_loc.get(app["to"])
        if not loc_f or not loc_t or loc_f[0] != loc_t[0]:
            # Anchor missing or span crosses a juan boundary — keep the variant
            # but mark it unaligned (no resolvable position in stored content).
            entries.append({
                "app_n": app["app_n"],
                "juan_num": loc_f[0] if loc_f else (loc_t[0] if loc_t else None),
                "char_start": None,
                "char_end": None,
                "lemma": app["lemma"],
                "lemma_siglum": app["lemma_siglum"],
                "aligned": False,
                "readings": app["readings"],
            })
            continue
        juan_num, start = loc_f
        _, end = loc_t
        # The span may contain "\n" the parser inserted at line/paragraph
        # boundaries; the lemma text does not. Offsets are still correct, so
        # compare with whitespace stripped.
        span = contents.get(juan_num, "")[start:end]
        # Empty lemma would "align" to any whitespace-only span — require a
        # non-empty lemma so a malformed <lem> is flagged, not falsely matched.
        aligned = bool(app["lemma"]) and span.replace("\n", "").replace(" ", "") == app["lemma"]
        entries.append({
            "app_n": app["app_n"],
            "juan_num": juan_num,
            "char_start": start,
            "char_end": end,
            "lemma": app["lemma"],
            "lemma_siglum": app["lemma_siglum"],
            "aligned": aligned,
            "readings": app["readings"],
        })
    return {"witnesses": witnesses, "entries": entries, "line_anchors": line_anchors, "contents": contents}
