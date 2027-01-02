import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, type ReactNode } from "react";
import { Link, useLocation, useParams, useNavigate, useSearchParams } from "react-router";
import { extendToSentenceEnd, findQuoteSpans } from "../utils/citationMatch";
import { useTranslation } from "react-i18next";
import { Helmet } from "react-helmet-async";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Typography, Spin, Button, Select, Breadcrumb, Row, Col, message, Tooltip, Tag, Popover, Dropdown, Drawer, type MenuProps } from "antd";
import { getLastPosition, recordReading } from "../utils/readingHistory";
import ReaderPrefaces from "../components/ReaderPrefaces";
import { localizeTitle, toSimplifiedBody } from "../utils/hanScript";
import { SIMP_SPAN_CLASS, originalSelectionText, readBodyScript, writeBodyScript, type BodyScript } from "../utils/readerScript";
import {
  HomeOutlined,
  LeftOutlined,
  RightOutlined,
  FontSizeOutlined,
  BookOutlined,
  EditOutlined,
  HeartOutlined,
  HeartFilled,
  RobotOutlined,
  GlobalOutlined,
  DiffOutlined,
  VerticalAlignTopOutlined,
  DownloadOutlined,
  SoundOutlined,
  ExportOutlined,
  CheckOutlined,
  UnorderedListOutlined,
  NumberOutlined,
} from "@ant-design/icons";
import { trackAudio } from "../audio/telemetry";
import { useAudioPlayer } from "../audio/useAudioPlayback";
import { getJuanList, getJuanContent, getJuanLanguages, getTextDetail, checkBookmark, addBookmark, listExcerpts, removeBookmark, searchDictionaryGrouped, getJuanApparatus, getJuanLineAnchors, getJuanInlineNotes, getJuanAudio, type ApparatusEntryItem } from "../api/client";
import { isNarrowViewport, useNarrowViewport, PHONE_VIEWPORT_QUERY } from "../hooks/useNarrowViewport";

const AI_PANEL_PREF_KEY = "fojin.reader.aiPanel";
function readAiPanelPref(): "open" | "closed" | null {
  try {
    const v = localStorage.getItem(AI_PANEL_PREF_KEY);
    return v === "open" || v === "closed" ? v : null;
  } catch {
    return null;
  }
}
import { useAuthStore } from "../stores/authStore";
import { satLineUrl } from "../utils/satUrls";
import {
  CBETA_STEMS_URL,
  formatCbetaCitation,
  lineHead,
  lineLevelSupported,
  stemFor,
  type CbetaStems,
} from "../utils/cbetaCitation";
import ReaderTocDrawer, { type TocEntry } from "../components/ReaderTocDrawer";
import CitationGenerator from "../components/CitationGenerator";
import SourceAttribution from "../components/SourceAttribution";
import AnnotationPanel from "../components/AnnotationPanel";
import { ReaderDictPopover } from "../components/ReaderDictPopover";
import { DICT_POPOVER_INIT, MAX_WORD_LEN, dictPopoverAbove, type DictPopoverState, isTouchPhone } from "../components/ReaderDictPopover.types";
import ReaderAIPanel from "../components/ReaderAIPanel";
import { clearExcerptPaint, paintExcerpts } from "../utils/excerptHighlight";
import { captureScrollAnchor, findScrollContainer, restoreScrollAnchor, type ScrollAnchor } from "../utils/scrollAnchor";
import ReaderParallelPanel from "../components/ReaderParallelPanel";
import {
  ReaderAppearanceSheet,
  ReaderInfoSheet,
  ReaderJuanListSheet,
  ReaderMobileToolbar,
  ReaderMobileTopBar,
  ReaderMoreSheet,
} from "../components/reader/ReaderMobileChrome";
import { PARAGRAPH_VERNACULAR_ENABLED, useReaderVernacularMode } from "../hooks/useReaderVernacularMode";
import { punctuationNote } from "../utils/punctuationNote";
import { hasOpenPopover, hasSelection, shouldToggleChrome } from "../utils/readerImmersive";

import "../styles/versions-panel.css";
import "../styles/reader.css";

const LANG_LABEL_KEYS: Record<string, string> = {
  lzh: "reader.lang.lzh",
  pi: "reader.lang.pi",
  en: "reader.lang.en",
  sa: "reader.lang.sa",
  bo: "reader.lang.bo",
  ja: "reader.lang.ja",
};

const FONT_SIZE_MIN = 14;
const FONT_SIZE_MAX = 28;
const FONT_SIZE_STEP = 2;
const FONT_SIZE_KEY = "fojin-reader-font-size";

/** 手机浮钮收起/出现的阈值（px）：离顶多少以内永远显示；离经末多少以内永远显示；小于多少的滚动当抖动忽略。 */
const FAB_TUCK_MIN_OFFSET = 120;
const FAB_REVEAL_NEAR_END = 120;
const FAB_SCROLL_JITTER = 8;

import { reflowText, type TextSegment } from "../utils/textReflow";


type TFn = (key: string, opts?: Record<string, unknown>) => string;
// start/end are UTF-16 offsets into the content string (converted from the
// backend's Python code-point offsets) so they index the reflowed segments.
interface ApparatusNumbered { entry: ApparatusEntryItem; no: number; start: number; end: number }
// off = UTF-16 offset of a CBETA <lb> line anchor within the content.
interface LineAnchorConv { off: number; ref: string }
/** stem：本卷的 CBETA 文件主名（如 T08n0235），用于行首显示；null = 不显示行首。 */
/** ?hl= 所查整句的范围（UTF-16 偏移，[start, end)）：在两端插零宽 .quote-mark，标记之间常亮。 */
interface QuoteSpan { start: number; end: number }
/** 夹注：off = 它在正文里的 UTF-16 位置。after：off-1 那个字在某一段里，夹注接在它后面；
 * 否则（前一个字是被重排丢掉的换行——段首就是夹注）放在 off 那个字前面。全卷统一定，保证只画一次。 */
interface InlineNoteConv { off: number; text: string; after: boolean }
type ReaderCtx = {
  numbered: ApparatusNumbered[];
  lineAnchors: LineAnchorConv[];
  stem: string | null;
  t: TFn;
  quote?: QuoteSpan | null;
  notes?: InlineNoteConv[];
} | null;

/** Build a map from Python code-point index → JS UTF-16 index for `raw`.
 * Backend offsets are code-point indices; supplementary-plane CJK (surrogate
 * pairs) would otherwise drift the mapping. Index `[n]` = UTF-16 offset; the
 * final sentinel covers an offset at end-of-string. */
function cpToU16Map(raw: string): number[] {
  const map: number[] = [];
  let u = 0;
  for (const ch of raw) {
    map.push(u);
    u += ch.length;
  }
  map.push(u);
  return map;
}

/** 校注的文字形式，接在引用后面，照 CBETA：「[1] 來【大】，不來【明】」；脱文写〔－〕。 */
function formatApparatusNote(no: number, entry: ApparatusEntryItem): string {
  const variants = entry.readings
    .map((r) => `${r.is_omission ? "〔－〕" : r.reading}${r.witnesses.join("")}`)
    .join("，");
  return `[${no}] ${entry.lemma}${entry.lemma_siglum ?? ""}${variants ? `，${variants}` : ""}`;
}

/** CBETA-style inline apparatus marker: a clickable superscript [n] placed
 * right after the lemma; clicking opens a 校注 popover with base text + variants. */
function ApparatusMarker({ no, entry, t }: { no: number; entry: ApparatusEntryItem; t: TFn }) {
  const content = (
    <div style={{ maxWidth: 320 }}>
      <div style={{ marginBottom: 6 }}>
        {entry.lemma_siglum && <Tag color="gold" style={{ marginInlineEnd: 4 }}>{entry.lemma_siglum}</Tag>}
        <span style={{ fontWeight: 600 }}>{entry.lemma}</span>
      </div>
      {entry.readings.map((r, idx) => (
        <div key={idx} style={{ marginTop: 2 }}>
          {r.witnesses.map((w) => (
            <Tag key={w} style={{ marginInlineEnd: 2 }}>{w}</Tag>
          ))}
          <span>{r.is_omission ? t("reader.apparatus.omission") : r.reading}</span>
          {r.resp && (
            <span style={{ color: "var(--fj-text-secondary)", fontSize: 12, marginInlineStart: 4 }}>
              {t("reader.apparatus.corrector", { resp: r.resp })}
            </span>
          )}
        </div>
      ))}
    </div>
  );
  return (
    <Popover content={content} title={t("reader.apparatus.note")} trigger="click">
      <sup className="apparatus-marker">[{no}]</sup>
    </Popover>
  );
}

/** 正文显示用的文字：简体模式下把 text[a, b) 里与原文不同的部分包进 span.hz-s（data-src = 原文），
 * 划选取字 / 摘录底纹据此换回原文（见 utils/readerScript.ts）。繁体模式原样返回字符串，DOM 与以前一样。 */
function bodyText(text: string, shown: string, a: number, b: number): ReactNode {
  const o = text.slice(a, b);
  if (shown === text) return o;
  const d = shown.slice(a, b);
  if (d === o) return o;
  return (
    <span key={`hz${a}`} className={SIMP_SPAN_CLASS} data-src={o}>
      {d}
    </span>
  );
}

function shownText(text: string, type: TextSegment["type"], script: BodyScript): string {
  return script === "simp" ? toSimplifiedBody(text, { keepZhu: type === "byline" }) : text;
}

/** Splice into a text-bearing segment, by content offset: visible apparatus
 * markers (校勘 [n]) after each lemma, and zero-width line-anchor spans (carrying
 * the CBETA page-col-line ref) for the on-demand citation locator and URN scroll. */
function renderSegmentChildren(
  seg: Extract<TextSegment, { text: string }>,
  ctx: NonNullable<ReaderCtx>,
  script: BodyScript = "trad",
): ReactNode {
  const { numbered, lineAnchors, stem, t, quote, notes = [] } = ctx;
  const { text, offsets } = seg;
  // 简体模式：shown 与 text 逐位等长，下面所有按位置的切分对两者通用。
  const shown = shownText(text, seg.type, script);
  const whole = () => bodyText(text, shown, 0, text.length);
  if (!offsets.length || (!numbered.length && !lineAnchors.length && !quote && !notes.length)) return whole();
  const segStart = offsets[0];
  const segEnd = offsets[offsets.length - 1];
  const offToLocal = new Map<number, number>();
  for (let k = 0; k < offsets.length; k++) offToLocal.set(offsets[k], k);

  // order: line anchors (0) before apparatus markers (1) when at the same position.
  const ins: { pos: number; order: number; node: ReactNode }[] = [];
  for (const la of lineAnchors) {
    if (la.off < segStart || la.off > segEnd || !offToLocal.has(la.off)) continue;
    const pos = offToLocal.get(la.off)!;
    // Zero-width anchor for the citation locator + URN scroll.
    // data-lh：完整行首（T08n0235_p0749a05），「行首 / 原书换行」开关打开时由 CSS 显示出来。
    ins.push({
      pos,
      order: 0,
      // 段首那一行标 cbeta-line-start：「原书换行」时它不必再换一次行（否则每段开头空一行）。
      node: (
        <span
          key={`ln${la.ref}`}
          className={pos === 0 ? "cbeta-line cbeta-line-start" : "cbeta-line"}
          data-ref={la.ref}
          data-lh={stem ? lineHead(stem, la.ref) : undefined}
        />
      ),
    });
  }
  if (quote) {
    // 起点标记排在同位置的行号之后、校勘标记之前；终点标记跟在所查最后一个字后面。
    if (offToLocal.has(quote.start)) {
      ins.push({ pos: offToLocal.get(quote.start)!, order: 0.5, node: <span key="qs" className="quote-mark" data-q="start" /> });
    }
    const last = quote.end - 1;
    if (offToLocal.has(last)) {
      ins.push({ pos: offToLocal.get(last)! + 1, order: 2, node: <span key="qe" className="quote-mark" data-q="end" /> });
    }
  }
  // 夹注跟在它前面那个字之后；前一个字是被丢掉的换行时（段首就是夹注）放在 off 那个字之前（见 InlineNoteConv）。
  // 排在校勘标记之后（校勘标在正文字上）。
  notes.forEach((n, k) => {
    const key = n.after ? n.off - 1 : n.off;
    if (!offToLocal.has(key)) return;
    const pos = offToLocal.get(key)! + (n.after ? 1 : 0);
    ins.push({
      pos,
      order: 1.5,
      node: (
        <span key={`nt${k}`} className="inline-note">
          （{bodyText(n.text, shownText(n.text, "prose", script), 0, n.text.length)}）
        </span>
      ),
    });
  });
  for (const m of numbered) {
    const cs = m.start;
    if (cs < segStart || cs > segEnd || !offToLocal.has(cs)) continue;
    // Marker goes right after the lemma. The lemma's chars are contiguous in the
    // reflowed segment (any "\n" between source lines was dropped), so its end is
    // locStart + the lemma's own length — robust when the lemma is followed by or
    // spans a line break (where char_end would point at a dropped "\n").
    const pos = Math.min(offToLocal.get(cs)! + m.entry.lemma.length, text.length);
    ins.push({ pos, order: 1, node: <ApparatusMarker key={`ap${m.no}`} no={m.no} entry={m.entry} t={t} /> });
  }
  if (!ins.length) return whole();
  ins.sort((a, b) => a.pos - b.pos || a.order - b.order);
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const it of ins) {
    if (it.pos > cursor) nodes.push(bodyText(text, shown, cursor, it.pos));
    nodes.push(it.node);
    cursor = Math.max(cursor, it.pos);
  }
  if (cursor < text.length) nodes.push(bodyText(text, shown, cursor, text.length));
  return nodes;
}

/** 触摸选字后，选区停止变化多久再弹划词浮层（拖选区把手时不连弹）。 */
const SELECTION_SETTLE_MS = 450;

function renderSegment(seg: TextSegment, i: number, ctx?: ReaderCtx, script: BodyScript = "trad") {
  if (seg.type === "break") return <br key={i} />;
  const children = ctx
    ? renderSegmentChildren(seg, ctx, script)
    : bodyText(seg.text, shownText(seg.text, seg.type, script), 0, seg.text.length);
  return <p key={i} className={`text-${seg.type}`}>{children}</p>;
}

/** 高亮深链的目标：从 startEl 之后到 endEl 之前（都是 .cbeta-line 锚点）。
 * 目标行有锚点时 = 这一行（它的锚点 → 下一个锚点）；目标行没存锚点时（标题行、段首行，
 * 约占 14–50%）= 前后两个锚点之间的那一段，必然含目标行——目次跳转时正好是品名那几行。
 * CBETA 自己只滚到段落、不标行。用 CSS Custom Highlight API：不改 DOM、不打断选区与校勘
 * 标记；不支持的浏览器退回整段闪烁。返回清理函数。 */
function highlightCbetaSpan(startEl: HTMLElement | null, endEl: HTMLElement | null): () => void {
  const anchorEl = startEl ?? endEl;
  if (!anchorEl) return () => {};
  const p = anchorEl.closest("p");
  if (typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined") {
    const range = document.createRange();
    if (startEl) range.setStartAfter(startEl);
    else {
      const ep = endEl!.closest("p");
      if (ep) range.setStart(ep, 0);
      else range.setStartBefore(endEl!);
    }
    if (endEl) range.setEndBefore(endEl);
    else {
      const sp = startEl!.closest("p");
      if (sp) range.setEnd(sp, sp.childNodes.length);
      else range.setEndAfter(startEl!);
    }
    CSS.highlights.set("cbeta-target-line", new Highlight(range));
    const timer = setTimeout(() => CSS.highlights.delete("cbeta-target-line"), 4000);
    return () => {
      clearTimeout(timer);
      CSS.highlights.delete("cbeta-target-line");
    };
  }
  if (!p) return () => {};
  p.classList.add("cbeta-line-flash");
  const timer = setTimeout(() => p.classList.remove("cbeta-line-flash"), 2200);
  return () => {
    clearTimeout(timer);
    p.classList.remove("cbeta-line-flash");
  };
}

/** 选区边界落在元素上（三击选段、拖到段尾等）时，startContainer 是整个 <p>，按它找
 * 「之前最近的行号」会退到上一段末行。换成边界处的那个子节点：起点取 offset 处的子节点，
 * 终点取 offset 之前的那个。文本节点原样返回。 */
function boundaryNode(container: Node, offset: number, side: "start" | "end"): Node {
  if (container.nodeType === Node.TEXT_NODE) return container;
  const kids = container.childNodes;
  if (side === "start") return kids[offset] ?? kids[kids.length - 1] ?? container;
  return kids[offset - 1] ?? kids[0] ?? container;
}

/** CBETA line ref (e.g. "0001a09") of the embedded <span class="cbeta-line">
 * nearest before `startNode` — i.e. the page-col-line the selection sits in. */
function nearestLineRef(container: HTMLElement, startNode: Node): string | null {
  let ref: string | null = null;
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(".cbeta-line"))) {
    const pos = el.compareDocumentPosition(startNode);
    if (pos === 0 || pos & Node.DOCUMENT_POSITION_FOLLOWING) {
      ref = el.dataset.ref ?? ref; // el is at/before the selection → candidate
    } else {
      break; // anchors are in document order; rest are after the selection
    }
  }
  return ref;
}

/** 静态参考文件：缺失时 SPA 兜底会回 200 + index.html，按内容类型判断，拿不到就当没有。 */
async function fetchStaticJson<T>(url: string): Promise<T | null> {
  const r = await fetch(url);
  if (!r.ok || !(r.headers.get("content-type") ?? "").includes("json")) return null;
  try {
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

/** 行首显示：关 / 行首（行内小字页栏行）/ 原书换行（每行另起，行首写全，同 CBETA「原書換行 + 顯示行首」）。 */
type LineHeadMode = "off" | "labels" | "orig";
const LINE_HEAD_KEY = "fojin-reader-linehead";
function readLineHeadMode(): LineHeadMode {
  try {
    const v = localStorage.getItem(LINE_HEAD_KEY);
    if (v === "labels" || v === "orig") return v;
  } catch {
    /* noop */
  }
  return "off";
}

function getInitialFontSize(): number {
  try {
    const v = localStorage.getItem(FONT_SIZE_KEY);
    if (v) return Math.min(Math.max(Number(v), FONT_SIZE_MIN), FONT_SIZE_MAX);
  } catch { /* noop */ }
  return 18;
}

/** 划词查辞典浮层状态 */
export default function TextReaderPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const textId = Number(id);
  const initialJuanParam = searchParams.get("juan");
  const initialJuan = initialJuanParam ? parseInt(initialJuanParam, 10) : 1;
  const highlightChunkParam = searchParams.get("highlight_chunk");
  const highlightChunkIndex = highlightChunkParam ? parseInt(highlightChunkParam, 10) : null;
  // 续读：URL 显式指定卷或深链高亮时尊重 URL；否则恢复上次阅读位置。
  // 首次渲染时一次性决定（惰性 state），resumeRef 用它做初值，供滚动恢复
  // effect 消费后置空。
  const [initialReading] = useState<{ juan: number; resume: { juan: number; ratio: number } | null }>(() => {
    const last = highlightChunkParam ? null : getLastPosition(Number(id));
    if (initialJuanParam && Number.isFinite(initialJuan) && initialJuan > 0) {
      // URL 显式指定卷：尊重 URL；若与记录同卷（如详情页"继续阅读"），仍恢复滚动。
      const resume = last && last.juan === initialJuan && last.ratio > 0.03
        ? { juan: initialJuan, ratio: last.ratio }
        : null;
      return { juan: initialJuan, resume };
    }
    if (last && last.juan > 0 && (last.juan > 1 || last.ratio > 0.03)) {
      return { juan: last.juan, resume: { juan: last.juan, ratio: last.ratio } };
    }
    return { juan: 1, resume: null };
  });
  const resumeRef = useRef<{ juan: number; ratio: number } | null>(initialReading.resume);
  const [juanNum, setJuanNum] = useState(initialReading.juan);
  const [fontSize, setFontSize] = useState(getInitialFontSize);
  const { t, i18n } = useTranslation();
  const getLangLabel = useCallback((lang: string) => {
    const key = LANG_LABEL_KEYS[lang];
    return key ? t(key) : lang;
  }, [t]);
  const [citationOpen, setCitationOpen] = useState(false);
  const [annotationOpen, setAnnotationOpen] = useState(false);
  const [apparatusOn, setApparatusOn] = useState(false);
  const [parallelPanelOpen, setParallelPanelOpen] = useState(false);

  const [bookmarkLoading, setBookmarkLoading] = useState(false);
  const [compareLang, setCompareLang] = useState<string | null>(null);
  // 回到顶部按钮：滚过一屏后浮现；落点跟随"阅读列"右下角
  const [showBackTop, setShowBackTop] = useState(false);
  const [backTopStyle, setBackTopStyle] = useState<{ right: number; bottom: number }>({ right: 24, bottom: 84 });
  const { user } = useAuthStore();
  const queryClient = useQueryClient();
  const readerContentRef = useRef<HTMLDivElement>(null);

  // AI panel state
  // 窄屏（≤1024px，与 reader.css 的 Tablet 断点同值）默认收起：内联侧栏在列布局里
  // 会把经文挤进一个 178px 的滚动盒、一行都不露（2026-08-25 Playwright 390px 实测），
  // 用户得先发现并关掉 AI 面板才能读经。惰性初值而不是 effect 里 setState ——
  // react-hooks/set-state-in-effect 会红。
  const narrow = useNarrowViewport();
  // 桌面记住上次的开合：默认开着 420px 的面板，每次进阅读页都要重新关一次，是噪音。
  // 只在宽屏读写 —— 窄屏的「默认关」是布局所迫，不是用户的选择，不该写进偏好。
  const [aiPanelOpen, setAiPanelOpen] = useState(() => !isNarrowViewport() && readAiPanelPref() !== "closed");
  useEffect(() => {
    if (narrow) return;
    try {
      localStorage.setItem(AI_PANEL_PREF_KEY, aiPanelOpen ? "open" : "closed");
    } catch {
      /* 隐私模式等：记不住就算了 */
    }
  }, [aiPanelOpen, narrow]);
  const [aiPanelWidth, setAiPanelWidth] = useState(420);
  const [aiSelectedText, setAiSelectedText] = useState<string | undefined>();
  const lastSelectRef = useRef("");
  const isDraggingRef = useRef(false);

  // 多语对读 panel state (inline flex sidebar, same pattern as AI panel)
  const [parallelPanelWidth, setParallelPanelWidth] = useState(480);
  const isDraggingParallelRef = useRef(false);

  // 侧栏开合会让经文栏变宽/变窄、真实滚动元素也跟着换（reader-ai-active），读者正在看
  // 的那句会被甩出视野（2026-11-21 用户录屏）。开合前记锚点，排版后滚回原处。
  // 手机上面板是底部抽屉、不改经文排版，不需要。
  const lastSelRangeRef = useRef<Range | null>(null);
  const pendingAnchorRef = useRef<ScrollAnchor | null>(null);
  const keepReadingAnchor = useCallback(() => {
    if (narrow || !readerContentRef.current) return;
    pendingAnchorRef.current = captureScrollAnchor(readerContentRef.current, lastSelRangeRef.current);
  }, [narrow]);

  const handleAskXiaojin = useCallback((text: string) => {
    if (typeof umami !== "undefined") umami.track("reader_ask_xiaojin", { id: textId, chars: text.length });
    if (!aiPanelOpen) keepReadingAnchor();
    setAiSelectedText(text);
    setAiPanelOpen(true);
  }, [textId, aiPanelOpen, keepReadingAnchor]);

  // 手动开关 AI 面板（不含首次按偏好恢复）：面板桌面默认展开，主动关掉的人多少，
  // 说明它是帮手还是挡路。
  const toggleAiPanel = useCallback((open: boolean) => {
    if (typeof umami !== "undefined") umami.track("reader_ai_toggle", { id: textId, open: open ? 1 : 0 });
    if (open !== aiPanelOpen) keepReadingAnchor();
    setAiPanelOpen(open);
  }, [textId, aiPanelOpen, keepReadingAnchor]);

  const toggleParallelPanel = useCallback((open?: boolean) => {
    keepReadingAnchor();
    setParallelPanelOpen((v) => (open === undefined ? !v : open));
  }, [keepReadingAnchor]);

  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const el = readerContentRef.current;
    if (!anchor || !el) return;
    pendingAnchorRef.current = null;
    restoreScrollAnchor(anchor, el);
    // 再校一次：面板内容、滚动条出现等会在下一帧再动一下版面
    const raf = requestAnimationFrame(() => restoreScrollAnchor(anchor, el));
    return () => cancelAnimationFrame(raf);
  }, [aiPanelOpen, parallelPanelOpen]);


  // Drag to resize 多语对读 panel
  const handleParallelDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingParallelRef.current = true;
    const startX = e.clientX;
    const startWidth = parallelPanelWidth;
    const onMouseMove = (ev: MouseEvent) => {
      if (!isDraggingParallelRef.current) return;
      const delta = startX - ev.clientX;
      setParallelPanelWidth(Math.max(320, Math.min(startWidth + delta, 720)));
    };
    const onMouseUp = () => {
      isDraggingParallelRef.current = false;
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [parallelPanelWidth]);

  // Drag to resize AI panel
  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingRef.current = true;
    const startX = e.clientX;
    const startWidth = aiPanelWidth;

    const onMouseMove = (ev: MouseEvent) => {
      if (!isDraggingRef.current) return;
      const delta = startX - ev.clientX;
      setAiPanelWidth(Math.max(300, Math.min(startWidth + delta, 700)));
    };
    const onMouseUp = () => {
      isDraggingRef.current = false;
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [aiPanelWidth]);
  const handleSelectedTextConsumed = useCallback(() => {
    setAiSelectedText(undefined);
  }, []);

  // 划词查辞典
  const [dictPopover, setDictPopover] = useState<DictPopoverState>(DICT_POPOVER_INIT);
  // On-demand citation locator: the CBETA line ref at the current selection.
  // ref / endRef：选区起止所在的页栏行；quote：选中的原文；markerNos：选区里的校勘 [n]（校勘打开时）。
  const [lineLocator, setLineLocator] = useState<{
    ref: string;
    endRef: string | null;
    x: number;
    /** 选区顶边 / 底边（视口坐标） */
    top: number;
    bottom: number;
    quote: string;
    markerNos: number[];
  } | null>(null);
  const closeDictPopover = useCallback(() => {
    setDictPopover(DICT_POPOVER_INIT);
    setLineLocator(null);
  }, []);

  const downloadExport = useCallback((format: "txt" | "html" | "docx" | "epub", juan: number | null) => {
    const params = new URLSearchParams({ format });
    if (juan != null) params.set("juan", String(juan));
    // A plain anchor navigation lets the browser handle the Content-Disposition
    // download; no auth header is needed (export is a public read endpoint).
    const a = document.createElement("a");
    a.href = `/api/texts/${textId}/export?${params.toString()}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [textId]);

  const handleTextSelect = useCallback(async () => {
    const sel = window.getSelection();
    // 正文切到简体显示时，屏幕上是简体，但辞典 / 白话 / 全藏出处 / 问小津 / 引用复制 / 摘录都要原文：
    // 按 DOM 里记的原文换回来（见 utils/readerScript.ts）。
    const shown = sel?.toString() ?? "";
    const text = (shown && sel?.rangeCount ? originalSelectionText(sel.getRangeAt(0), shown) : shown).trim();
    // 1–500 字才弹浮层；>500 视为误选，忽略
    if (text.length < 1 || text.length > 500) return;

    // 获取选中文字的位置
    const range = sel?.getRangeAt(0);
    if (!range) return;
    lastSelRangeRef.current = range.cloneRange();
    const rect = range.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.bottom;

    // Citation locator: CBETA page-col-line at the selection (needs embedded anchors).
    const containerEl = readerContentRef.current;
    const ref = containerEl ? nearestLineRef(containerEl, boundaryNode(range.startContainer, range.startOffset, "start")) : null;
    const endRef = containerEl ? nearestLineRef(containerEl, boundaryNode(range.endContainer, range.endOffset, "end")) : null;
    // 选区里的校勘标记：引用时把对应的校注接在出处后面（同 CBETA 引用複製）。
    const markerNos = containerEl
      ? Array.from(containerEl.querySelectorAll<HTMLElement>(".apparatus-marker"))
          .filter((el) => range.intersectsNode(el))
          .map((el) => Number(el.textContent?.replace(/[[\]]/g, "")))
          .filter((n) => Number.isFinite(n))
      : [];
    setLineLocator(ref ? { ref, endRef, x, top: rect.top, bottom: rect.bottom, quote: text, markerNos } : null);

    // 短词查辞典；整句选择只显示「问小津」，不查辞典
    const isWord = text.length <= MAX_WORD_LEN;
    setDictPopover({ visible: true, text, x, y, selTop: rect.top, loading: isWord, result: null });
    // 划选是读者「卡住了」的最直接信号：先量有多少（2026-11-08 起），再决定要不要在
    // 这里主动给「这段什么意思 / 注疏怎么讲」。同一段连按不重复记。
    const isNewSelection = lastSelectRef.current !== text;
    lastSelectRef.current = text;
    if (typeof umami !== "undefined" && isNewSelection) {
      umami.track("reader_select", { id: textId, kind: isWord ? "word" : "passage" });
    }
    if (!isWord) return;

    try {
      const result = await searchDictionaryGrouped({ q: text });
      // 与 reader_select 同一个去重：同一个词重复触发（再按一下、点浮层旁边）不重复计
      if (typeof umami !== "undefined" && isNewSelection) {
        umami.track("reader_dict_result", { id: textId, hit: result.total > 0 ? 1 : 0 });
      }
      setDictPopover((prev) =>
        prev.text === text ? { ...prev, loading: false, result } : prev,
      );
    } catch {
      setDictPopover((prev) =>
        prev.text === text ? { ...prev, loading: false, result: { total: 0, page: null, page_size: null, groups: [] } } : prev,
      );
    }
  }, [textId]);

  // 监听 mouseup / touchend 划词事件
  useEffect(() => {
    const container = readerContentRef.current;
    if (!container) return;

    // mouseup 挂在 document 上，而不是正文容器：划一句话时手一滑拖出正文右缘（很常见），
    // 松手点落在容器外，挂在容器上就收不到——浮层（问小津 / 白话 / 查辞典）一声不响地
    // 不出现（2026-11-08 真机实测）。改为只看「选区是不是起于正文里」。
    const onMouseUp = (e: MouseEvent) => {
      // 点浮层 / 行号浮条内部不处理
      const target = e.target as HTMLElement;
      if (target.closest(".reader-dict-popover, .cbeta-line-locator")) return;
      const anchor = window.getSelection()?.anchorNode;
      if (!anchor || !container.contains(anchor)) return;
      handleTextSelect();
    };

    const onTouchEnd = () => {
      // 延迟以确保 selection 已更新
      setTimeout(handleTextSelect, 100);
    };

    // 安卓长按选字（2026-11-29 真机 CDP 实测）：touchstart → contextmenu → pointercancel →
    // touchcancel，既没有 touchend 也没有 mouseup；之后拖选区两端的把手也不在正文上产生 touchend。
    // 只靠上面两个事件，浮层（白话 / 查辞典 / 全藏出处 / 问小津）在安卓上从来弹不出。
    // 改为：最近一次按下是触摸时，选区变化停住 SELECTION_SETTLE_MS 后再弹。鼠标拖选不走这条
    // （拖到一半停一下会提前弹），仍由 mouseup 负责。
    let lastPointerTouch = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const onTouchStart = () => {
      lastPointerTouch = true;
    };
    const onMouseDown = () => {
      lastPointerTouch = false;
    };
    const onSelectionChange = () => {
      if (!lastPointerTouch) return;
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.anchorNode || !container.contains(sel.anchorNode)) return;
        handleTextSelect();
      }, SELECTION_SETTLE_MS);
    };

    document.addEventListener("mouseup", onMouseUp);
    container.addEventListener("touchend", onTouchEnd);
    document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (settleTimer) clearTimeout(settleTimer);
      document.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchstart", onTouchStart, { capture: true });
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [handleTextSelect]);

  // 点击浮层外部关闭
  useEffect(() => {
    if (!dictPopover.visible) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // 行号浮条（复制引用 / 行首 / 链接 / SAT）也算浮层内部：此前不在豁免里，按下鼠标
      // 那一刻浮条就被关掉，click 落空——这几颗按钮自上线起就点不动（2026-10-17 实测）。
      if (!target.closest(".reader-dict-popover, .cbeta-line-locator")) {
        closeDictPopover();
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [dictPopover.visible, closeDictPopover]);

  const { data: bookmarked = false } = useQuery({
    queryKey: ["bookmark", textId],
    queryFn: () => checkBookmark(textId),
    enabled: !!textId && !!user,
  });

  const toggleBookmark = async () => {
    if (!user) {
      message.info(t("reader.bookmark.login_required"));
      return;
    }
    setBookmarkLoading(true);
    try {
      if (bookmarked) {
        await removeBookmark(textId);
        message.success(t("reader.bookmark.removed"));
      } else {
        await addBookmark(textId);
        message.success(t("reader.bookmark.added"));
      }
      queryClient.invalidateQueries({ queryKey: ["bookmark", textId] });
      queryClient.invalidateQueries({ queryKey: ["bookmarks"] });
    } catch {
      message.error(t("reader.bookmark.failed"));
    } finally {
      setBookmarkLoading(false);
    }
  };

  const { data: juanList } = useQuery({
    queryKey: ["juanList", textId],
    queryFn: () => getJuanList(textId),
    enabled: !!textId,
  });
  // 有约 40 部经只存了某几卷（《金剛般若波羅蜜經傳外傳》只有卷下）：没有要开的那一卷时，开离它最近的一卷，
  // 否则「在线阅读」默认开卷一，什么也看不到。渲染时直接改 state，改完即在列表里，不会循环。
  const juans = juanList?.juans;
  if (juans?.length && !juans.some((j) => j.juan_num === juanNum)) {
    setJuanNum(juans.reduce((a, b) => (Math.abs(b.juan_num - juanNum) < Math.abs(a.juan_num - juanNum) ? b : a)).juan_num);
  }

  const { data: content, isLoading } = useQuery({
    queryKey: ["juanContent", textId, juanNum],
    queryFn: () => getJuanContent(textId, juanNum),
    enabled: !!textId,
  });

  // 个人摘录：登录后取本卷的摘录，在经文里画底纹（CSS Custom Highlight，不改经文 DOM）。
  // 经文 DOM 会因繁简切换、校勘显隐等整块重建，旧 Range 随之失效，所以盯着容器变化重画。
  const { data: juanExcerpts } = useQuery({
    queryKey: ["excerpts", textId, juanNum],
    queryFn: () => listExcerpts({ text_id: textId, juan_num: juanNum, size: 500 }),
    enabled: !!user && !!textId,
    staleTime: 60_000,
  });
  useEffect(() => {
    const el = readerContentRef.current;
    const items = user ? juanExcerpts?.items ?? [] : [];
    if (!el || !content?.content) return;
    paintExcerpts(el, items);
    let timer: number | undefined;
    const obs = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => paintExcerpts(el, items), 150);
    });
    obs.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      obs.disconnect();
      window.clearTimeout(timer);
      clearExcerptPaint();
    };
  }, [juanExcerpts, content, user]);

  const { data: textDetail } = useQuery({
    queryKey: ["text", textId],
    queryFn: () => getTextDetail(textId),
    enabled: !!textId,
  });

  const { data: langData } = useQuery({
    queryKey: ["juanLanguages", textId, juanNum],
    queryFn: () => getJuanLanguages(Number(textId), juanNum),
    enabled: !!textId,
  });

  // Umami: track text reading when detail loads
  useEffect(() => {
    if (textDetail && typeof umami !== "undefined") {
      umami.track("read", { id: String(textId), title: textDetail.title_zh || "" });
    }
  }, [textId, textDetail]);

  // 续读 · 恢复滚动位置。坐标系说明：阅读锚点取视口上 1/3 处。测量公式
  // (innerHeight/3 - rect.top) / rect.height 只依赖 viewport 坐标，对
  // document 滚动和 .reader-container 元素滚动（AI 面板打开时 reader.css
  // 把滚动权交给容器）都成立；恢复用 scrollBy 增量同理对两种 scroller 通用。
  useEffect(() => {
    const resume = resumeRef.current;
    if (!resume || resume.juan !== juanNum) return;
    if (!content?.content) return;
    const raf = requestAnimationFrame(() => {
      // 消费 ref 放在 rAF 内：StrictMode 下 effect 第一轮的 cleanup 会取消
      // rAF，此时 ref 未消费，第二轮才能重试（否则暖缓存时续读静默失效）。
      if (!resumeRef.current) return;
      resumeRef.current = null;
      const el = readerContentRef.current;
      if (!el) return;
      if (resume.ratio > 0.03) {
        const rect = el.getBoundingClientRect();
        const delta = rect.top + rect.height * resume.ratio - window.innerHeight / 3;
        const scroller = findScrollContainer(el);
        if (scroller) scroller.scrollTop += delta;
        else window.scrollBy({ top: delta });
      }
      message.info(t("reader.resume.positioned", { n: resume.juan }), 2.5);
    });
    return () => cancelAnimationFrame(raf);
  }, [content, juanNum, t]);

  // 续读 · 记录阅读位置。trailing-throttle 1.5s；进卷时也记录一次；卸载时
  // flush 未落盘的最后位置。capture: true 是关键 —— AI 面板打开时滚动发生在
  // .reader-container 上，scroll 事件不冒泡，只有捕获阶段能在 window 收到。
  useEffect(() => {
    if (!content?.content) return;
    let timer: number | undefined;
    const record = () => {
      timer = undefined;
      const el = readerContentRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;
      recordReading({
        textId,
        // 按当前界面语言存经名：首页「读经」卡与「继续阅读」不能加载 OpenCC（550 KB），
        // 只能原样显示存下来的标题；存繁体会让简体界面混排。阅读页本就加载了 OpenCC。
        title: content.title_zh
          ? localizeTitle(content.title_zh, i18n.language)
          : t("reader.text_fallback", { id: textId }),
        juan: juanNum,
        ratio: (window.innerHeight / 3 - rect.top) / rect.height,
      });
    };
    const onScroll = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(record, 1500);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      if (timer !== undefined) {
        window.clearTimeout(timer);
        record(); // flush：离开页面/换卷前把最后 1.5s 内的滚动落盘
      }
    };
  }, [content, textId, juanNum, t, i18n.language]);

  // 回到顶部：滚过 ~一屏后浮现按钮。和续读同理，AI 面板打开时滚动发生在
  // .reader-container（不冒泡），只能在 window 捕获阶段收到 scroll 事件；
  // 偏移量按真实 scroller 取值，document 滚动时回退 window.scrollY。
  useEffect(() => {
    const update = () => {
      const el = readerContentRef.current;
      const scroller = el ? findScrollContainer(el) : null;
      const offset = scroller ? scroller.scrollTop : window.scrollY;
      setShowBackTop(offset > 400);
    };
    update();
    window.addEventListener("scroll", update, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", update, { capture: true });
    // aiPanelOpen/parallelPanelOpen 都会切换真实 scroller（reader-ai-active），需重评
  }, [content, aiPanelOpen, parallelPanelOpen]);

  // 按钮落点跟随"阅读列"右下角：实测 .reader-container 右缘，让按钮右缘落在其内侧 16px。
  // 直接量 DOM 而非按面板宽度推算 —— 面板未必贴视口右缘（滚动条/留白），且移动端面板纵向
  // 堆叠、阅读列占满宽度，量 DOM 对桌面并排 / 移动堆叠 / 居中三种布局都成立。
  // AI 面板关闭时右下角被 AI FAB 占据（bottom:24），按钮上移一档避免重叠。
  useEffect(() => {
    const compute = () => {
      const rc = readerContentRef.current?.closest(".reader-container");
      const viewportRight = document.documentElement.clientWidth;
      const right = rc
        ? Math.max(24, Math.round(viewportRight - rc.getBoundingClientRect().right + 16))
        : 24;
      setBackTopStyle({ right, bottom: aiPanelOpen ? 24 : 84 });
    };
    compute();
    window.addEventListener("resize", compute);
    return () => window.removeEventListener("resize", compute);
  }, [content, aiPanelOpen, parallelPanelOpen, aiPanelWidth, parallelPanelWidth]);

  // 手机：浮钮（AI 解读 / 回到顶部）往下读时收起、往回滑或到经末时出现。
  // 2026-10-10 生产 390×844 实测：48px 的 AI 浮钮 fixed 在 x 318–366 / y 772–820，
  // 正文列右缘到 372 —— 浮钮压在经文上（首屏遮住「應云何住？云何降伏其心」那一行
  // 末字，往下读时每一屏的右下角都被它盖住）。读经是一路往下滑的，往回滑是在「找
  // 东西」，这时再给入口；经末无处可滑，也给。
  // 按 narrow（≤1024）而不是手机断点：769–1024 的平板上 42em 阅读列也几乎贴满，浮钮同样压字。
  // narrow 布局从不锁高（见 reader-ai-active 的条件），滚动的永远是 document，直接读 window.scrollY；
  // 抽屉/双语栏里的内部滚动经捕获阶段也会到这里，但 scrollY 不变，delta=0 被忽略。
  const phone = useNarrowViewport(PHONE_VIEWPORT_QUERY);
  const [fabTucked, setFabTucked] = useState(false);
  useEffect(() => {
    // 手机另有一套（上下栏随滚动收放，见下一个 effect）；这里只管平板（769–1024）的浮钮
    if (!narrow || phone) return;
    let last = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const nearEnd = document.documentElement.scrollHeight - (y + window.innerHeight) < FAB_REVEAL_NEAR_END;
      if (nearEnd || y < FAB_TUCK_MIN_OFFSET) {
        setFabTucked(false);
        last = y;
        return;
      }
      const delta = y - last;
      if (Math.abs(delta) < FAB_SCROLL_JITTER) return;
      setFabTucked(delta > 0);
      last = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, [narrow, phone]);

  // 手机沉浸模式：顶栏与底部工具栏往下读时收起、往回滑时出现（门槛与浮钮同一套）；
  // 轻点正文空白 / 普通文字也能手动切换（见下面的点按 effect）。离顶部近、到经末时总是出现：
  // 顶部是刚进来找工具的时候，经末要能点到「下一卷」。
  const [chromeHidden, setChromeHidden] = useState(false);
  useEffect(() => {
    if (!phone) return;
    let last = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const nearEnd = document.documentElement.scrollHeight - (y + window.innerHeight) < FAB_REVEAL_NEAR_END;
      if (nearEnd || y < FAB_TUCK_MIN_OFFSET) {
        setChromeHidden(false);
        last = y;
        return;
      }
      const delta = y - last;
      if (Math.abs(delta) < FAB_SCROLL_JITTER) return;
      setChromeHidden(delta > 0);
      last = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, [phone]);
  const fabHidden = phone ? chromeHidden : narrow && fabTucked;

  // 轻点正文 → 切换上下栏。点到链接、行号、校勘 [n]、夹注、浮层，或这一下是用来关浮层 /
  // 取消划选的，或是长按（划词），一律不切换，照原逻辑处理 —— 判据见 utils/readerImmersive.ts。
  // 只看按下那一刻的浮层状态：document 的 mousedown 会先把辞典浮层关掉，等到 click 再看就晚了。
  const overlayOpenRef = useRef(false);
  useEffect(() => {
    overlayOpenRef.current = dictPopover.visible || !!lineLocator;
  }, [dictPopover.visible, lineLocator]);
  useEffect(() => {
    const el = readerContentRef.current;
    if (!phone || !el) return;
    let down: { at: number; overlay: boolean; selection: boolean } | null = null;
    const onDown = () => {
      down = { at: Date.now(), overlay: overlayOpenRef.current || hasOpenPopover(), selection: hasSelection() };
    };
    const onClick = (e: MouseEvent) => {
      const d = down;
      down = null;
      const toggle = shouldToggleChrome(e.target, {
        overlayOpenAtDown: d?.overlay ?? (overlayOpenRef.current || hasOpenPopover()),
        selectionAtDown: d?.selection ?? false,
        pressMs: d ? Date.now() - d.at : null,
      });
      if (toggle) setChromeHidden((v) => !v);
    };
    el.addEventListener("pointerdown", onDown, true);
    el.addEventListener("click", onClick);
    return () => {
      el.removeEventListener("pointerdown", onDown, true);
      el.removeEventListener("click", onClick);
    };
  }, [phone]);

  const scrollToTop = useCallback(() => {
    const el = readerContentRef.current;
    const scroller = el ? findScrollContainer(el) : null;
    if (scroller) scroller.scrollTo({ top: 0, behavior: "smooth" });
    else window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  // ?hl=<起>-<止>：fojin.ai / 核对页算出的所查整句（正文码位偏移，止含末字）。换成 UTF-16 偏移。
  const hlParam = searchParams.get("hl");
  // ?quote=<引文>：问答页原文面板的「在阅读器中打开」。用面板同一套匹配在整卷里找，
  // 先找被引文本块附近（highlight_chunk 约在第 N×450 字），免得短句认到别处。
  const quoteParam = searchParams.get("quote");
  const quoteSpan = useMemo<QuoteSpan | null>(() => {
    const raw = content?.content;
    const m = hlParam ? /^(\d+)-(\d+)$/.exec(hlParam) : null;
    if (raw && !m && quoteParam) {
      const near = highlightChunkIndex !== null && highlightChunkIndex >= 0 ? Math.max(0, highlightChunkIndex * 450 - 600) : 0;
      let spans = findQuoteSpans(raw.slice(near), quoteParam).map(([a, b]) => [a + near, b + near] as [number, number]);
      if (!spans.length && near > 0) spans = findQuoteSpans(raw, quoteParam);
      if (!spans.length) return null;
      const [start, end] = extendToSentenceEnd(raw, [spans[0][0], spans[spans.length - 1][1]]);
      return end - start <= 8000 ? { start, end } : null;
    }
    if (!raw || !m) return null;
    const first = Number(m[1]);
    const last = Number(m[2]);
    const map = cpToU16Map(raw);
    // map 比码位数多一项（末尾）；last 必须是正文里的一个字，整段合并的高亮也不超过 8000 字。
    if (last < first || last + 1 >= map.length || last - first > 8000) return null;
    return { start: map[first], end: map[last + 1] };
  }, [hlParam, quoteParam, highlightChunkIndex, content?.content]);

  // Deep-link from the chat citation drawer: ?highlight_chunk=N
  // Chunks are 500 chars wide with 50-char overlap (see scripts/archive/misc/generate_embeddings.py),
  // so chunk N starts at approximately char N * 450 in the juan body. After the
  // juan content paints, scroll the reader container to the matching fraction of
  // its scrollable height. Precision is ±1 paragraph, which is close enough for
  // the user to visually confirm — the drawer already showed them the exact text.
  const lastHighlightedChunkRef = useRef<string | null>(null);
  useEffect(() => {
    if (highlightChunkIndex === null || !Number.isFinite(highlightChunkIndex) || highlightChunkIndex < 0) return;
    if (!content?.content) return;
    // 找到了引文本身：由整句高亮负责精确滚动，不再按文本块比例大致滚。
    if (quoteSpan) return;
    const key = `${textId}-${juanNum}-${highlightChunkIndex}`;
    if (lastHighlightedChunkRef.current === key) return;
    lastHighlightedChunkRef.current = key;

    const chunkCharOffset = highlightChunkIndex * 450;
    const totalChars = content.content.length;
    if (totalChars <= 0) return;
    const ratio = Math.min(chunkCharOffset / totalChars, 0.95);

    // Wait for paint so the DOM reflects the juan's full rendered height.
    // Scroll the REAL scroller: with the AI panel open (the default) reader.css
    // hands scrolling to .reader-container, where window.scrollTo is a no-op.
    const raf = requestAnimationFrame(() => {
      const el = readerContentRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const delta = rect.top + rect.height * ratio - window.innerHeight / 3;
      const scroller = findScrollContainer(el);
      if (scroller) scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: "smooth" });
      else window.scrollBy({ top: delta, behavior: "smooth" });
    });
    return () => cancelAnimationFrame(raf);
  }, [highlightChunkIndex, content, textId, juanNum, quoteSpan]);

  const { data: compareContent, isLoading: compareLoading } = useQuery({
    queryKey: ["juanContent", textId, juanNum, compareLang],
    queryFn: () => getJuanContent(Number(textId), juanNum, compareLang!),
    enabled: !!compareLang,
    staleTime: 3600000,
  });

  // reflowText is a full line-by-line parse of the juan body (tens of thousands
  // of chars). Memoize on the raw content so font-size changes, bookmark toggles,
  // dict-popover opens, and AI-panel resize-drags don't re-parse the whole text
  // on every render. Keyed on content only — render-time concerns (font size) are
  // CSS, not part of the parse.
  const contentText = content?.content ?? null;
  const compareText = compareContent?.content ?? null;
  const reflowedContent = useMemo(
    () => (contentText ? reflowText(contentText) : []),
    [contentText],
  );
  const reflowedCompare = useMemo(
    () => (compareText ? reflowText(compareText) : []),
    [compareText],
  );

  // Critical apparatus (校勘异文): fetched lazily only when the 校勘 toggle is on.
  const { data: apparatusData } = useQuery({
    queryKey: ["juanApparatus", textId, juanNum],
    queryFn: () => getJuanApparatus(Number(textId), juanNum),
    enabled: apparatusOn && !!textId,
    staleTime: 3600000,
  });
  // Number aligned entries 1..N in reading order, converting the backend's
  // Python code-point offsets to JS UTF-16 offsets (see cpToU16Map).
  const apparatusNumbered = useMemo<ApparatusNumbered[]>(() => {
    const raw = content?.content;
    if (!apparatusData?.entries || !raw) return [];
    const m = cpToU16Map(raw);
    const conv = (cp: number) => (cp >= 0 && cp < m.length ? m[cp] : m[m.length - 1]);
    return [...apparatusData.entries]
      .sort((a, b) => a.char_start - b.char_start)
      .map((entry, idx) => ({ entry, no: idx + 1, start: conv(entry.char_start), end: conv(entry.char_end) }));
  }, [apparatusData, content?.content]);

  // CBETA <lb> line anchors for citation locating + URN scroll. Fetched for
  // every juan (small read); offsets converted code-point → UTF-16 like apparatus.
  const { data: lineAnchorData } = useQuery({
    queryKey: ["juanLineAnchors", textId, juanNum],
    queryFn: () => getJuanLineAnchors(Number(textId), juanNum),
    enabled: !!textId,
    staleTime: 3600000,
  });

  // 读诵音频：只有预生成过的卷才有，404 是正常态（不重试、不报错）。
  const { data: audioData } = useQuery({
    queryKey: ["juanAudio", textId, juanNum],
    queryFn: () => getJuanAudio(Number(textId), juanNum),
    // 只有本卷真有音频才问：此前每换一卷都无条件请求，只有心經有音频，其余全是 404。
    enabled: !!textId && content?.has_audio === true,
    staleTime: 3600000,
    retry: false,
  });
  const audioPlayer = useAudioPlayer();
  // 夹注 / 双行小注：原书正文的一部分，但不在 content 里（见 backend TextInlineNote），按位置插回。
  // 每卷都取（没有夹注的卷返回空）。
  const { data: inlineNoteData } = useQuery({
    queryKey: ["juanInlineNotes", textId, juanNum],
    queryFn: () => getJuanInlineNotes(Number(textId), juanNum),
    enabled: !!textId,
    staleTime: 3600000,
  });
  const inlineNotes = useMemo<InlineNoteConv[]>(() => {
    const raw = content?.content;
    if (!inlineNoteData?.notes?.length || !raw) return [];
    const m = cpToU16Map(raw);
    const conv = (cp: number) => (cp >= 0 && cp < m.length ? m[cp] : m[m.length - 1]);
    const notes = inlineNoteData.notes.map((n) => ({ off: conv(n.char_offset), text: n.content }));
    const shown = new Set<number>();
    for (const seg of reflowedContent) if ("offsets" in seg) for (const o of seg.offsets) shown.add(o);
    return notes.map((n) => ({ ...n, after: shown.has(n.off - 1) }));
  }, [inlineNoteData, content?.content, reflowedContent]);
  const lineAnchors = useMemo<LineAnchorConv[]>(() => {
    const raw = content?.content;
    if (!lineAnchorData?.anchors || !raw) return [];
    const m = cpToU16Map(raw);
    const conv = (cp: number) => (cp >= 0 && cp < m.length ? m[cp] : m[m.length - 1]);
    return lineAnchorData.anchors.map((a) => ({ off: conv(a.char_offset), ref: a.line_ref }));
  }, [lineAnchorData, content?.content]);


  // CBETA 参考数据（静态文件，见 backend/scripts/build_cbeta_reader_refs.py）：
  // 册号表（引用的「T08, no. 235」与行首「T08n0235_p0749a05」）和品/分目次。
  const cbetaId = content?.cbeta_id ?? null;
  // 行首/目次数据覆盖佛津收录的 CBETA 各藏（不只 T/X）；判断与行级引用同一份藏列表
  const isCbeta = !!cbetaId && lineLevelSupported(cbetaId);
  const { data: cbetaStems } = useQuery({
    queryKey: ["cbetaStems"],
    queryFn: () => fetchStaticJson<CbetaStems>(CBETA_STEMS_URL),
    enabled: isCbeta,
    staleTime: Infinity,
  });
  const stem = cbetaId ? stemFor(cbetaStems, cbetaId, juanNum) : null;
  // 行级（页栏行）只对行号可靠的藏开放（大正藏、卍续藏、嘉興藏等），见 utils/cbetaCitation.ts。
  const lineLevel = !!cbetaId && !!stem && lineLevelSupported(cbetaId);
  const { data: toc } = useQuery({
    queryKey: ["cbetaToc", cbetaId],
    queryFn: () => fetchStaticJson<TocEntry[]>(`/cbeta-toc/${cbetaId}.json`),
    enabled: isCbeta,
    staleTime: Infinity,
  });
  const [tocOpen, setTocOpen] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<{ ref: string; seq: number } | null>(null);
  const jumpSeq = useRef(0);
  const jumpToLine = (juan: number, ref: string) => {
    setJuanNum(juan);
    jumpSeq.current += 1;
    setJumpTarget({ ref, seq: jumpSeq.current });
    setTocOpen(false);
  };
  const [lineHeadMode, setLineHeadMode] = useState<LineHeadMode>(readLineHeadMode);
  const changeLineHeadMode = useCallback((m: LineHeadMode) => {
    setLineHeadMode(m);
    try {
      localStorage.setItem(LINE_HEAD_KEY, m);
    } catch {
      /* 隐私模式：记不住就算了 */
    }
  }, []);
  const effectiveLineHeadMode: LineHeadMode = lineLevel ? lineHeadMode : "off";
  // 正文：繁体原文（默认）/ 简体。只改显示，划选、引用、高亮、导出仍按原文（见 utils/readerScript.ts）。
  const [bodyScript, setBodyScript] = useState<BodyScript>(readBodyScript);
  const changeBodyScript = useCallback(
    (s: BodyScript) => {
      setBodyScript(s);
      writeBodyScript(s);
      if (typeof umami !== "undefined") umami.track("reader_body_script", { id: textId, script: s });
    },
    [textId],
  );

  // One context drives the inline layers: apparatus markers (only when toggled on)
  // and always-embedded zero-width line anchors (so selection/URN can locate a line).
  const readerCtx: ReaderCtx = (apparatusOn && apparatusNumbered.length) || lineAnchors.length || quoteSpan || inlineNotes.length
    ? { numbered: apparatusOn ? apparatusNumbered : [], lineAnchors, stem: lineLevel ? stem : null, t, quote: quoteSpan, notes: inlineNotes }
    : null;

  // URN deep-link: ?anchor=p0001a09 → scroll to that CBETA line + brief flash.
  //
  // Keeps trying for a second instead of looking once. `lineAnchors` being
  // non-empty means the *data* arrived, not that React has painted the spans
  // that carry it — a single requestAnimationFrame lands in the gap, finds
  // nothing, and returns. That is what it did in production: the target line
  // was in the DOM (verified: 640 anchors rendered, the wanted one 2,940px
  // down) and scrollIntoView on it worked when called by hand, but the page
  // sat at the top of the juan. Every URN, verify_quote hit and commentary
  // link that carried an anchor silently dropped the reader at the top.
  // 目次点击也走这里：jumpTarget 优先于 URL 的 ?anchor=。seq 让「再点同一条」也会重新定位。
  const anchorTarget = jumpTarget?.ref ?? searchParams.get("anchor")?.replace(/^p/, "") ?? null;
  useEffect(() => {
    if (!anchorTarget || !lineAnchors.length) return;
    // 目标行号不在本卷的锚点里（锚点是稀疏的：标题行、段首行没存）：大正藏取前后最近的两个
    // 锚点，高亮二者之间——必含目标行。卍续藏不猜：库里混着 R 版页码，「最近」可能是另一版的行。
    const refs = lineAnchors.map((a) => a.ref);
    const exact = refs.includes(anchorTarget);
    if (!exact && !lineLevel) return;
    const before = refs.filter((r) => r < anchorTarget).sort();
    const prevRef = exact ? anchorTarget : (before[before.length - 1] ?? null);
    const nextRef = refs.filter((r) => r > anchorTarget).sort()[0] ?? null;
    if (!prevRef && !nextRef) return;
    let raf = 0;
    let clear: (() => void) | undefined;
    let cancelled = false;
    let tries = 0;
    const find = (container: HTMLElement, ref: string | null) =>
      ref ? container.querySelector<HTMLElement>(`.cbeta-line[data-ref="${CSS.escape(ref)}"]`) : null;

    const attempt = () => {
      if (cancelled) return;
      const container = readerContentRef.current;
      // 带 ?hl= 且整句标记已画出：由下面的整句高亮负责滚动与高亮，这里不再闪整行
      // （整行会把同一行里不属于这句的字也亮出来）。
      if (container?.querySelector(".quote-mark")) return;
      const startEl = container ? find(container, prevRef) : null;
      const endEl = container ? find(container, nextRef) : null;
      const target = exact ? startEl : endEl ?? startEl;
      if (!container || !target) {
        // ~1s at 60fps. Give up quietly after that: the anchor may belong to
        // another juan, and nudging the reader somewhere arbitrary is worse
        // than leaving it where the reader put it.
        if (tries++ < 60) raf = requestAnimationFrame(attempt);
        return;
      }
      // Instant, not smooth. Measured on prod: a smooth scrollIntoView to this
      // line left .reader-container at scrollTop 0 even six seconds later,
      // while the same call without `behavior` landed it at 23,315 — a juan is
      // tens of thousands of pixels tall and the smooth path never completes
      // over that distance in this container. Instant is also what a deep link
      // wants: arrive at the line, don't animate past everything before it.
      target.scrollIntoView({ block: "center" });
      clear = highlightCbetaSpan(startEl, endEl);
    };

    raf = requestAnimationFrame(attempt);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      clear?.();
    };
  }, [anchorTarget, jumpTarget?.seq, lineAnchors, juanNum, lineLevel]);

  // ?hl= 所查整句：滚到句首，两个 .quote-mark 之间常亮（不定时消失），换卷或离开时清掉。
  // 与上面同样等 React 画出标记（最多约 1 秒）。不支持 CSS Highlight API 的浏览器
  // 给句子所在段落加常亮底色。
  useEffect(() => {
    if (!quoteSpan) return;
    let raf = 0;
    let tries = 0;
    let cancelled = false;
    let clear: (() => void) | undefined;
    const attempt = () => {
      if (cancelled) return;
      const container = readerContentRef.current;
      const startEl = container?.querySelector<HTMLElement>(".quote-mark[data-q='start']") ?? null;
      const endEl = container?.querySelector<HTMLElement>(".quote-mark[data-q='end']") ?? null;
      if (!startEl || !endEl) {
        if (tries++ < 60) raf = requestAnimationFrame(attempt);
        return;
      }
      startEl.scrollIntoView({ block: "center" });
      if (typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined") {
        const range = document.createRange();
        range.setStartAfter(startEl);
        range.setEndBefore(endEl);
        CSS.highlights.set("fojin-quote", new Highlight(range));
        clear = () => CSS.highlights.delete("fojin-quote");
      } else {
        const paras = new Set<HTMLElement>();
        for (const el of [startEl, endEl]) {
          const p = el.closest("p");
          if (p) paras.add(p);
        }
        paras.forEach((p) => p.classList.add("quote-target-fallback"));
        clear = () => paras.forEach((p) => p.classList.remove("quote-target-fallback"));
      }
    };
    raf = requestAnimationFrame(attempt);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      clear?.();
    };
  }, [quoteSpan, juanNum, lineAnchors]);

  // 播到哪，高亮到哪。复用 URN 深链已有的 .cbeta-line 定位机制 ——
  // 那里是瞬时 flash，这里是持续态。
  //
  // ⚠️ 自动滚屏必须真机验收：behavior:"smooth" 在 CDP 驱动的浏览器里
  //    完全不推进（疑 rAF 节流），CDP 下看不到问题不代表生产没问题。
  useEffect(() => {
    const root = readerContentRef.current;
    const raw = content?.content;
    if (!root || !raw || !audioData) return;
    const cur = audioPlayer.cueIndex;
    const isThisJuan =
      audioPlayer.track?.textId === Number(textId) && audioPlayer.track?.juanNum === juanNum;

    const clear = () =>
      root
        .querySelectorAll<HTMLElement>(".cbeta-line-playing")
        .forEach((el) => el.classList.remove("cbeta-line-playing"));

    if (!isThisJuan || cur < 0) {
      clear();
      return;
    }
    const cue = audioData.cues[cur];
    if (!cue) return;

    // cue.char_start 是 code-point 偏移，与 lineAnchors 同坐标系；
    // 取「不晚于该点」的最后一个行锚，即这一段所在的 CBETA 行。
    const m = cpToU16Map(raw);
    const startU16 = cue.char_start < m.length ? m[cue.char_start] : m[m.length - 1];
    let target: LineAnchorConv | null = null;
    for (const a of lineAnchors) {
      if (a.off <= startU16) target = a;
      else break;
    }
    if (!target) return;

    const el = root.querySelector<HTMLElement>(
      `.cbeta-line[data-ref="${CSS.escape(target.ref)}"]`,
    );
    if (!el) return;
    clear();
    const line = el.closest("p") ?? el;
    line.classList.add("cbeta-line-playing");

    // 只在该行滚出视野时才滚 —— 逐句跟随时每句都重新居中会晃得难受。
    //
    // ⚠️ 瞬时，不要 behavior:"smooth"。#1173 在生产上实测过：平滑
    // scrollIntoView 到某一行，六秒后 .reader-container 的 scrollTop 仍是 0，
    // 而去掉 behavior 的同一调用落到了 23,315 —— 一卷有几万像素高，
    // 平滑路径在这个容器里根本走不完。
    const box = line.getBoundingClientRect();
    const view = root.getBoundingClientRect();
    if (box.top < view.top || box.bottom > view.bottom) {
      line.scrollIntoView({ block: "center" });
    }
  }, [
    audioPlayer.cueIndex,
    audioPlayer.track,
    audioData,
    content,
    lineAnchors,
    textId,
    juanNum,
  ]);

  const changeFontSize = (delta: number) => {
    setFontSize((prev) => {
      const next = Math.min(Math.max(prev + delta, FONT_SIZE_MIN), FONT_SIZE_MAX);
      try { localStorage.setItem(FONT_SIZE_KEY, String(next)); } catch { /* noop */ }
      return next;
    });
  };

  // 桌面平铺按钮与手机「更多」菜单共用同一份动作，免得两处分叉。
  const openKabc = () => {
    if (!textDetail?.kabc_url) return;
    window.open(
      // Jump to the current juan in KABC: work URL + _T_{juan:03d}
      // (Goryeo juan numbering matches Taishō for the vast majority).
      `${textDetail.kabc_url}_T_${String(juanNum).padStart(3, "0")}`,
      "_blank",
      "noopener",
    );
  };
  const audioActive = audioPlayer.track?.textId === Number(textId) && audioPlayer.track?.juanNum === juanNum;
  const playAudio = () => {
    if (!audioData) return;
    // 意图信号：点了按钮 ≠ 听完，两个数的比值才是转化率
    trackAudio("audio_open", Number(textId), juanNum);
    audioPlayer.play({
      textId: Number(textId),
      juanNum,
      // 播放条与锁屏卡片的标题：经名（随界面语言转简繁）+ 卷。不用 reader.seo.title——
      // 它带「— 佛津」后缀，锁屏卡片的专辑名已是「佛津」，等于显示两遍。
      title: `${content?.title_zh ? localizeTitle(content.title_zh, i18n.language) : ""} ${t("reader.toc.juan", { n: juanNum })}`.trim(),
      audio: audioData,
    });
  };
  const exportItems = (["txt", "html", "docx", "epub"] as const).flatMap((fmt) => [
    {
      key: `${fmt}-juan`,
      label: `${t(`reader.export.${fmt}`)} · ${t("reader.export.this_juan")}`,
      onClick: () => downloadExport(fmt, juanNum),
    },
    {
      key: `${fmt}-all`,
      label: `${t(`reader.export.${fmt}`)} · ${t("reader.export.whole_text")}`,
      onClick: () => downloadExport(fmt, null),
    },
  ]);

  // 只有 1 卷（金剛經等）时不渲染翻卷按钮：生产上顶部与经末各一组永远禁用的「上一卷/下一卷」。
  // total_juans 未到时看 prev/next，有任一即多卷。
  const multiJuan =
    (content?.total_juans ?? juanList?.total_juans ?? 0) > 1 || !!content?.prev_juan || !!content?.next_juan;

  const fontControls = (
    <div className="reader-font-controls">
      <Button
        size="small"
        icon={<FontSizeOutlined />}
        disabled={fontSize <= FONT_SIZE_MIN}
        onClick={() => changeFontSize(-FONT_SIZE_STEP)}
      >
        A-
      </Button>
      <span className="font-size-label">{fontSize}</span>
      <Button
        size="small"
        icon={<FontSizeOutlined />}
        disabled={fontSize >= FONT_SIZE_MAX}
        onClick={() => changeFontSize(FONT_SIZE_STEP)}
      >
        A+
      </Button>
    </div>
  );

  // 手机「更多」：2026-10-10 生产 390px 实测，两排 9 颗工具按钮 + 字号行把首段正文推到
  // y=480，首屏只剩约 12 行经文。收进一个菜单，工具栏只剩一行。
  const checkMark = (on: boolean) => (on ? <CheckOutlined /> : null);
  // 行首：关 / 行首 / 原书换行（同 CBETA「顯示行首」「原書換行」）。只对行号可靠的藏提供，见 lineLevel。
  const lineHeadItems: MenuProps["items"] = (["off", "labels", "orig"] as const).map((m) => ({
    key: `lh-${m}`,
    label: t(`reader.lineref.mode_${m}`),
    extra: checkMark(effectiveLineHeadMode === m),
    onClick: () => changeLineHeadMode(m),
  }));
  const bodyScriptItems: MenuProps["items"] = (["trad", "simp"] as const).map((m) => ({
    key: `bs-${m}`,
    label: t(`reader.script.${m}`),
    extra: checkMark(bodyScript === m),
    onClick: () => changeBodyScript(m),
  }));
  const moreMenuItems: MenuProps["items"] = [
    {
      key: "bookmark",
      icon: bookmarked ? <HeartFilled style={{ color: "var(--fj-accent)" }} /> : <HeartOutlined />,
      label: bookmarked ? t("reader.bookmark.added") : t("reader.bookmark.add"),
      disabled: bookmarkLoading,
      onClick: toggleBookmark,
    },
    { key: "annotation", icon: <EditOutlined />, label: t("reader.annotation.button"), onClick: () => setAnnotationOpen(true) },
    ...(toc?.length
      ? [{ key: "toc", icon: <UnorderedListOutlined />, label: t("reader.toc.title"), onClick: () => setTocOpen(true) }]
      : []),
    { key: "citation", icon: <BookOutlined />, label: t("reader.citation.button"), onClick: () => setCitationOpen(true) },
    ...(lineLevel
      ? [{ key: "linehead", icon: <NumberOutlined />, label: t("reader.lineref.toggle"), children: lineHeadItems, popupClassName: "reader-more-dropdown" }]
      : []),
    { key: "export", icon: <DownloadOutlined />, label: t("reader.export.button"), children: exportItems, popupClassName: "reader-more-dropdown" },
    {
      key: "apparatus",
      icon: <DiffOutlined />,
      label: t("reader.apparatus.toggle"),
      extra: checkMark(apparatusOn),
      onClick: () => setApparatusOn((v) => !v),
    },
    ...(audioData
      ? [{ key: "audio", icon: <SoundOutlined />, label: t("reader.audio.button"), extra: checkMark(audioActive), onClick: playAudio }]
      : []),
    {
      key: "parallel",
      icon: <GlobalOutlined />,
      label: t("reader.parallel.button"),
      extra: checkMark(parallelPanelOpen),
      onClick: () => toggleParallelPanel(),
    },
    ...(textDetail?.kabc_url
      ? [{
          key: "kabc",
          icon: <GlobalOutlined />,
          // 外链标识与桌面按钮一致：它去的是东国大学 KABC，不是站内面板
          label: (
            <>
              {t("reader.kabc.button")}
              <ExportOutlined style={{ fontSize: 11, marginLeft: 4, opacity: 0.7 }} />
            </>
          ),
          title: t("reader.kabc.tooltip", { k: textDetail.goryeo_k }),
          onClick: openKabc,
        }]
      : []),
  ];

  // 选择框只有约 110–122px（桌面 140 宽、手机按剩余空间伸缩）：「第 22 卷 (9,820字)」
  // 要 131px、英文要 175px，会被截成「第 22 卷 (9,8…」。选中项只显示卷次，字数留在
  // 展开后的选项里 —— 字数是挑卷时才用得上的信息，认出「现在在哪一卷」只需卷次。
  // 下拉层默认与选择框同宽，选项照样被截，所以放宽到 232px（最长的
  // 「Fascicle 600 (12,345 chars)」约 215px；传数字而非 false，保留虚拟滚动 ——
  // 大般若經有 600 卷）。桌面放在工具栏、手机放在顶栏，同一个控件。
  const juanOptions =
    juanList?.juans.map((j) => ({
      value: j.juan_num,
      label: t("reader.juan.option", {
        n: j.juan_num,
        chars: j.char_count.toLocaleString(),
      }),
    })) || [{ value: 1, label: t("reader.juan.first") }];
  const juanSelect = (
    <Select
      className="juan-select"
      value={juanNum}
      onChange={setJuanNum}
      labelRender={({ value }) => t("reader.juan.option_short", { n: value })}
      popupMatchSelectWidth={232}
      options={juanOptions}
    />
  );
  const compareSelect = langData && langData.languages.length > 1 ? (
    <Select
      value={compareLang}
      onChange={(val) => setCompareLang(val || null)}
      placeholder={t("reader.compare.placeholder")}
      allowClear
      style={{ width: 120 }}
    >
      {langData.languages
        .filter((l) => l !== langData.default_lang)
        .map((l) => (
          <Select.Option key={l} value={l}>{getLangLabel(l)}</Select.Option>
        ))
      }
    </Select>
  ) : null;

  // 手机外壳的几张底部抽屉与白话开关
  const [vernacularOn, setVernacularOn] = useReaderVernacularMode();
  const [mInfoOpen, setMInfoOpen] = useState(false);
  const [mMoreOpen, setMMoreOpen] = useState(false);
  const [mAppearanceOpen, setMAppearanceOpen] = useState(false);
  const [mJuanListOpen, setMJuanListOpen] = useState(false);
  // 顶栏经名跟界面语言转简繁（与阅读历史、首页「接着读」同口径；真机实测简体界面下顶栏仍是繁体）
  const rawReaderTitle = content?.title_zh || juanList?.title_zh;
  const readerTitle = rawReaderTitle ? localizeTitle(rawReaderTitle, i18n.language) : t("reader.loading");
  const punctuation = punctuationNote(t, content?.cbeta_punctuation);
  const goBack = () => {
    // 从站内点进来的（有上一页）退回上一页；直接打开链接进来的，退到这部经的详情页
    if (location.key !== "default") navigate(-1);
    else navigate(`/texts/${textId}`);
  };
  const openMobileToc = () => {
    if (toc?.length) setTocOpen(true);
    else setMJuanListOpen(true);
  };
  const toggleVernacular = () => {
    const next = !vernacularOn;
    setVernacularOn(next);
    if (typeof umami !== "undefined") umami.track("reader_vernacular_toggle", { id: textId, on: next ? 1 : 0 });
    message.info(t(next ? "reader.mshell.vernacular_on" : "reader.mshell.vernacular_off"), 1.5);
  };

  // 关闭态的入口：两种形态（内联 / 抽屉）共用同一颗浮动按钮。
  const aiFab = (
    <Tooltip title={t("reader.ai.title")} placement="left">
      <Button
        className={`reader-ai-fab${fabHidden ? " reader-fab-tucked" : ""}`}
        type="primary"
        shape="circle"
        size="large"
        icon={<RobotOutlined />}
        onClick={() => toggleAiPanel(true)}
        aria-label={t("reader.ai.title")}
      />
    </Tooltip>
  );

  // 引用按钮（复制引用 / 行首 / 链接 / SAT 原页）：电脑上浮在选区旁；手机上并进辞典浮层底部
  // （2026-12-18 真机：单独一条与系统选字菜单、浮层、点按搜索四层叠在一起，选中的字几乎看不见）。
  const touchPhone = isTouchPhone();
  const citationButtons =
    lineLocator && content ? (
      <>
      {/* 行号可靠的藏给 CBETA 行首（T08n0235_p0749a05）；其余只标经号与卷。 */}
      <span className="cbeta-line-locator-ref">
        {lineLevel && stem ? lineHead(stem, lineLocator.ref) : `${content.cbeta_id} · ${t("reader.toc.juan", { n: juanNum })}`}
      </span>
      <button
        type="button"
        onClick={() => {
          const notes = lineLocator.markerNos
            .map((no) => apparatusNumbered.find((m) => m.no === no))
            .filter((m): m is ApparatusNumbered => !!m)
            .map((m) => formatApparatusNote(m.no, m.entry));
          navigator.clipboard?.writeText(
            formatCbetaCitation({
              title: content.title_zh,
              juan: juanNum,
              juanCount: content.total_juans ?? juanList?.total_juans ?? 1,
              quote: lineLocator.quote,
              cbetaId: content.cbeta_id,
              stem,
              release: content.cbeta_release,
              startRef: lineLocator.ref,
              endRef: lineLocator.endRef,
              notes,
            }),
          );
          message.success(t("reader.lineref.copied"));
          if (typeof umami !== "undefined") umami.track("reader_cite_copy", { id: textId, line: lineLevel ? 1 : 0 });
        }}
      >
        {t("reader.lineref.copy_citation")}
      </button>
      {lineLevel && stem && (
        <button
          type="button"
          title={t("reader.lineref.copy_linehead_tip")}
          onClick={() => {
            navigator.clipboard?.writeText(lineHead(stem, lineLocator.ref));
            message.success(t("reader.lineref.copied"));
          }}
        >
          {t("reader.lineref.copy_linehead")}
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          // 可以直接打开的网址：大正藏带到那一行，卍续藏带到那一卷。
          const url = new URL(`/texts/${textId}/read`, window.location.origin);
          url.searchParams.set("juan", String(juanNum));
          if (lineLevel) url.searchParams.set("anchor", `p${lineLocator.ref}`);
          navigator.clipboard?.writeText(url.toString());
          message.success(t("reader.lineref.copied"));
        }}
      >
        {t("reader.lineref.copy_link")}
      </button>
      {(() => {
        const satUrl = satLineUrl(content.cbeta_id, lineLocator.ref, juanNum);
        return satUrl ? (
          <a
            className="cbeta-line-locator-link"
            href={satUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={t("reader.lineref.sat_page_tip")}
            onClick={() => {
              if (typeof umami !== "undefined") umami.track("reader_sat_open", { id: textId });
            }}
          >
            {t("reader.lineref.sat_page")}
          </a>
        ) : null;
      })()}
      </>
    ) : null;

  return (
    <div
      className={`reader-with-sidebar${!narrow && (aiPanelOpen || parallelPanelOpen) ? " reader-ai-active" : ""}${
        phone ? ` reader-m-shell${chromeHidden ? " reader-m-immersive" : ""}` : ""
      }`}
    >
    <div className={`reader-container${compareLang ? " reader-bilingual" : ""}`}>
      <Helmet>
        <title>
          {content?.title_zh
            ? t("reader.seo.title", { title: content.title_zh, n: juanNum })
            : t("reader.seo.online_reading")}
        </title>
      </Helmet>

      {phone ? (
        <ReaderMobileTopBar
          title={readerTitle}
          juanSelect={juanSelect}
          hidden={chromeHidden}
          onBack={goBack}
          onTitleClick={() => setMInfoOpen(true)}
        />
      ) : (
      <>
      <Breadcrumb
        className="reader-breadcrumb"
        items={[
          {
            title: (
              <span style={{ cursor: "pointer" }} onClick={() => navigate("/")}>
                <HomeOutlined /> {t("reader.breadcrumb.home")}
              </span>
            ),
          },
          // 「读经」页有找经的搜索框，读完一部想换一部从这里回去（2026-11-26 读者反馈）
          { title: <Link to="/read">{t("nav.read")}</Link> },
          {
            title: (
              <span
                style={{ cursor: "pointer" }}
                onClick={() => navigate(`/texts/${textId}`)}
              >
                {t("reader.breadcrumb.detail")}
              </span>
            ),
          },
          { title: t("reader.breadcrumb.online_reading") },
        ]}
      />

      {/* Header */}
      <div className="reader-header">
        <Typography.Title level={3} style={{ marginBottom: 4 }}>
          {readerTitle}
          {content?.canon_label && (
            <Tooltip
              title={
                <>
                  {t("reader.canon.tooltip")}
                  {punctuation && <div>{punctuation}</div>}
                </>
              }
              placement="right"
            >
              <Tag
                style={{
                  cursor: "help",
                  marginLeft: 12,
                  verticalAlign: "middle",
                  fontSize: 13,
                  fontWeight: "normal",
                }}
              >
                {content.canon_label}
              </Tag>
            </Tooltip>
          )}
        </Typography.Title>

        {/* 数据源署名。上面的徽章是**藏经名**（大正藏 / 甘珠尔 / 巴利三藏），
            不是来源 —— CBETA(CC BY-NC-SA) 与 84000 都把署名列为许可条件，
            而 84000 的条款明确「只写译者不写 84000 本身不算数」。 */}
        <SourceAttribution textId={textId} />

        <div className="reader-nav">
          {juanSelect}
          {multiJuan && (
            <div className="nav-btn-group">
              <Button
                icon={<LeftOutlined />}
                disabled={!content?.prev_juan}
                onClick={() =>
                  content?.prev_juan && setJuanNum(content.prev_juan)
                }
              >
                {t("reader.nav.prev")}
              </Button>
              <Button
                disabled={!content?.next_juan}
                onClick={() =>
                  content?.next_juan && setJuanNum(content.next_juan)
                }
              >
                {t("reader.nav.next")} <RightOutlined />
              </Button>
            </div>
          )}
          <>
              {toc?.length ? (
                <Tooltip title={t("reader.toc.tooltip")}>
                  <Button size="small" icon={<UnorderedListOutlined />} onClick={() => setTocOpen(true)}>
                    {t("reader.toc.title")}
                  </Button>
                </Tooltip>
              ) : null}
              <Button
                size="small"
                icon={bookmarked ? <HeartFilled style={{ color: "var(--fj-accent)" }} /> : <HeartOutlined />}
                loading={bookmarkLoading}
                onClick={toggleBookmark}
              >
                {bookmarked ? t("reader.bookmark.added") : t("reader.bookmark.add")}
              </Button>
              <Button
                size="small"
                icon={<EditOutlined />}
                onClick={() => setAnnotationOpen(true)}
              >
                {t("reader.annotation.button")}
              </Button>
              <Button
                size="small"
                icon={<BookOutlined />}
                onClick={() => setCitationOpen(true)}
              >
                {t("reader.citation.button")}
              </Button>
              <Dropdown
                trigger={["click"]}
                menu={{ items: exportItems }}
              >
                <Button size="small" icon={<DownloadOutlined />}>
                  {t("reader.export.button")}
                </Button>
              </Dropdown>
              <Tooltip title={t("reader.apparatus.tooltip")}>
                <Button
                  size="small"
                  type={apparatusOn ? "primary" : "default"}
                  icon={<DiffOutlined />}
                  onClick={() => setApparatusOn((v) => !v)}
                >
                  {t("reader.apparatus.toggle")}
                </Button>
              </Tooltip>
              {lineLevel && (
                <Dropdown trigger={["click"]} menu={{ items: lineHeadItems }}>
                  <Tooltip title={t("reader.lineref.tooltip")}>
                    <Button
                      size="small"
                      type={effectiveLineHeadMode !== "off" ? "primary" : "default"}
                      icon={<NumberOutlined />}
                    >
                      {t("reader.lineref.toggle")}
                    </Button>
                  </Tooltip>
                </Dropdown>
              )}
              {audioData && (
                <Tooltip title={t("reader.audio.tooltip")}>
                  <Button
                    size="small"
                    type={audioActive ? "primary" : "default"}
                    icon={<SoundOutlined />}
                    onClick={playAudio}
                  >
                    {t("reader.audio.button")}
                  </Button>
                </Tooltip>
              )}
              <Tooltip title={t("reader.parallel.tooltip")}>
                <Button
                  size="small"
                  type={parallelPanelOpen ? "primary" : "default"}
                  icon={<GlobalOutlined />}
                  onClick={() => toggleParallelPanel()}
                >
                  {t("reader.parallel.button")}
                </Button>
              </Tooltip>
              {textDetail?.kabc_url && (
                <Tooltip title={t("reader.kabc.tooltip", { k: textDetail.goryeo_k })}>
                  <Button
                    size="small"
                    icon={<GlobalOutlined />}
                    onClick={openKabc}
                  >
                    {t("reader.kabc.button")}
                    {/* 外链标识：它去的是东国大学 KABC，不是站内面板 —— 别让它长得像「跨藏对照」 */}
                    <ExportOutlined style={{ fontSize: 11, marginLeft: 2, opacity: 0.7 }} />
                  </Button>
                </Tooltip>
              )}
              <Dropdown trigger={["click"]} menu={{ items: bodyScriptItems }}>
                <Tooltip title={t("reader.script.tooltip")}>
                  <Button
                    size="small"
                    className="reader-script-toggle"
                    autoInsertSpace={false}
                    type={bodyScript === "simp" ? "primary" : "default"}
                  >
                    {t("reader.script.toggle")}
                  </Button>
                </Tooltip>
              </Dropdown>
              {fontControls}
            </>
          {compareSelect}
        </div>
      </div>
      </>
      )}

      {content && (
        <ReaderPrefaces
          textId={Number(textId)}
          juanNum={juanNum}
          fontSize={fontSize}
          quote={quoteParam}
          renderTitle={(s) => shownText(s, "head", bodyScript)}
          renderBody={(s) => reflowText(s).map((seg, i) => renderSegment(seg, i, undefined, bodyScript))}
        />
      )}

      {/* Content */}
      <div
        ref={readerContentRef}
        className={effectiveLineHeadMode === "off" ? undefined : `reader-lh-${effectiveLineHeadMode}`}
        style={{ position: "relative" }}
      >
      {isLoading ? (
        <div style={{ textAlign: "center", padding: 80 }}>
          <Spin size="large" />
        </div>
      ) : content ? (
        compareLang ? (
          <Row gutter={24}>
            <Col xs={24} lg={12}>
              <div className="bilingual-column">
                <div className="bilingual-label">
                  {langData?.default_lang ? getLangLabel(langData.default_lang) : t("reader.compare.original")}
                </div>
                <div
                  className="reader-body"
                  style={{ "--reader-font-size": `${fontSize}px` } as React.CSSProperties}
                >
                  {reflowedContent.map((seg, i) => renderSegment(seg, i, readerCtx, bodyScript))}
                </div>
              </div>
            </Col>
            <Col xs={24} lg={12}>
              <div className="bilingual-column">
                <div className="bilingual-label">{getLangLabel(compareLang)}</div>
                {compareLoading ? (
                  <div style={{ textAlign: "center", padding: 80 }}><Spin /></div>
                ) : (
                  <div
                    className="reader-body"
                    style={{ "--reader-font-size": `${fontSize}px` } as React.CSSProperties}
                  >
                    {compareContent?.content
                      ? reflowedCompare.map((seg, i) => renderSegment(seg, i))
                      : t("reader.empty")}
                  </div>
                )}
              </div>
            </Col>
          </Row>
        ) : (
          <div
            className="reader-body"
            style={{ "--reader-font-size": `${fontSize}px` } as React.CSSProperties}
          >
            {reflowedContent.map((seg, i) => renderSegment(seg, i, readerCtx, bodyScript))}
          </div>
        )
      ) : (
        <Typography.Text type="secondary">{t("reader.empty")}</Typography.Text>
      )}
      <ReaderDictPopover
        state={dictPopover}
        citation={touchPhone ? citationButtons : undefined}
        onClose={closeDictPopover}
        onAsk={handleAskXiaojin}
        loggedIn={!!user}
        endLineRef={lineLocator?.endRef ?? null}
        context={
          content
            ? {
                textId,
                juanNum,
                title: content.title_zh,
                cbetaId: content.cbeta_id,
                lineRef: lineLocator?.ref ?? null,
                juanText: content.content,
              }
            : undefined
        }
      />
      {lineLocator && content && !touchPhone && (
        <div
          className="cbeta-line-locator"
          style={{
            position: "fixed",
            left: lineLocator.x,
            // 辞典浮层翻到选区上方时，浮条改到选区下方，两者不再叠在一起
            top: dictPopoverAbove(lineLocator.bottom, window.innerHeight)
              ? Math.min(lineLocator.bottom + 8, window.innerHeight - 40)
              : Math.max(lineLocator.top - 40, 8),
            transform: "translateX(-50%)",
          }}
        >
          {citationButtons}
        </div>
      )}
      </div>

      {/* Bottom navigation */}
      {content && multiJuan && (
        <div className="reader-bottom-nav">
          <Button
            disabled={!content.prev_juan}
            onClick={() =>
              content.prev_juan && setJuanNum(content.prev_juan)
            }
          >
            <LeftOutlined /> {t("reader.nav.prev")}
          </Button>
          <Button
            disabled={!content.next_juan}
            onClick={() =>
              content.next_juan && setJuanNum(content.next_juan)
            }
          >
            {t("reader.nav.next")} <RightOutlined />
          </Button>
        </div>
      )}

      {/* 手机：经名下的出处行不再常驻，经末补一行署名 —— 不点任何按钮也看得到出处（许可义务）；
          「更多」与点经名的信息面板里也各有一份。 */}
      {phone && content && (
        <div className="reader-m-colophon">
          <SourceAttribution textId={textId} />
        </div>
      )}

      {toc?.length ? (
        <ReaderTocDrawer
          open={tocOpen}
          onClose={() => setTocOpen(false)}
          toc={toc}
          currentJuan={juanNum}
          onJump={jumpToLine}
          placement={phone ? "bottom" : "left"}
        />
      ) : null}
      <CitationGenerator
        textId={textId}
        textData={textDetail}
        open={citationOpen}
        onClose={() => setCitationOpen(false)}
      />

      <AnnotationPanel
        textId={textId}
        juanNum={juanNum}
        visible={annotationOpen}
        onClose={() => setAnnotationOpen(false)}
      />

      {phone && (
        <>
          <ReaderMobileToolbar
            hidden={chromeHidden}
            tocDisabled={!toc?.length && !multiJuan}
            vernacularOn={vernacularOn}
            showVernacular={PARAGRAPH_VERNACULAR_ENABLED}
            onToc={openMobileToc}
            onToggleVernacular={toggleVernacular}
            onAsk={() => toggleAiPanel(true)}
            onAppearance={() => setMAppearanceOpen(true)}
            onMore={() => setMMoreOpen(true)}
          />
          <ReaderInfoSheet
            open={mInfoOpen}
            onClose={() => setMInfoOpen(false)}
            title={readerTitle}
            textId={textId}
            canonLabel={content?.canon_label}
            punctuation={punctuation}
          />
          <ReaderMoreSheet
            open={mMoreOpen}
            onClose={() => setMMoreOpen(false)}
            items={moreMenuItems}
            extra={compareSelect}
            textId={textId}
            canonLabel={content?.canon_label}
            punctuation={punctuation}
          />
          <ReaderAppearanceSheet
            open={mAppearanceOpen}
            onClose={() => setMAppearanceOpen(false)}
            fontControls={fontControls}
            bodyScript={bodyScript}
            onBodyScriptChange={changeBodyScript}
          />
          {!toc?.length && (
            <ReaderJuanListSheet
              open={mJuanListOpen}
              onClose={() => setMJuanListOpen(false)}
              juans={juanOptions}
              current={juanNum}
              onPick={setJuanNum}
            />
          )}
        </>
      )}

    </div>

    {/* 多语对读：宽屏是右侧内联面板 + 拖拽分割条（在 AI 面板左侧）；窄屏改底部抽屉——
        原先窄屏也渲染内联侧栏，列布局里它排到整卷经文之后（金刚经真机实测在第 14,760px），
        点了「跨藏对照」屏幕上毫无变化（2026-11-29）。 */}
    {narrow ? (
      <Drawer
        placement="bottom"
        height="70vh"
        open={parallelPanelOpen}
        onClose={() => toggleParallelPanel(false)}
        title={<span className="reader-ai-sidebar-title"><GlobalOutlined /> {t("reader.parallel.button")}</span>}
        rootClassName="reader-parallel-drawer"
      >
        <ReaderParallelPanel textId={textId} juanNum={juanNum} />
      </Drawer>
    ) : parallelPanelOpen && (
      <>
        <div className="reader-ai-divider" onMouseDown={handleParallelDragStart} />
        <div className="reader-ai-sidebar" style={{ width: parallelPanelWidth }}>
          <div className="reader-ai-sidebar-header">
            <span className="reader-ai-sidebar-title"><GlobalOutlined /> {t("reader.parallel.button")}</span>
            <Button type="text" size="small" onClick={() => toggleParallelPanel(false)}>✕</Button>
          </div>
          <ReaderParallelPanel textId={textId} juanNum={juanNum} />
        </div>
      </>
    )}

    {/* AI 解读：宽屏是最右侧内联面板 + 拖拽分割条；窄屏改底部抽屉 —— 内联侧栏在
        列布局里会把经文挤到看不见（.reader-ai-active 锁高 + 侧栏 60vh），抽屉盖在
        经文之上、随手可关，经文始终留在正常文档流里。 */}
    {narrow ? (
      <>
        <Drawer
          placement="bottom"
          height="62vh"
          open={aiPanelOpen}
          onClose={() => toggleAiPanel(false)}
          title={<span className="reader-ai-sidebar-title"><RobotOutlined /> {t("reader.ai.title")}</span>}
          rootClassName="reader-ai-drawer"
        >
          <ReaderAIPanel
            textId={textId}
            juanNum={juanNum}
            textTitle={content?.title_zh || textDetail?.title_zh || ""}
            juanContent={content?.content}
            selectedText={aiSelectedText}
            onSelectedTextConsumed={handleSelectedTextConsumed}
          />
        </Drawer>
        {/* 手机：入口在底部工具栏的「问小津」，不再另挂浮钮 */}
        {!aiPanelOpen && !phone && aiFab}
      </>
    ) : aiPanelOpen ? (
      <>
        <div className="reader-ai-divider" onMouseDown={handleDragStart} />
        <div className="reader-ai-sidebar" style={{ width: aiPanelWidth }}>
          <div className="reader-ai-sidebar-header">
            <span className="reader-ai-sidebar-title"><RobotOutlined /> {t("reader.ai.title")}</span>
            <Button type="text" size="small" onClick={() => toggleAiPanel(false)}>✕</Button>
          </div>
          <ReaderAIPanel
            textId={textId}
            juanNum={juanNum}
            textTitle={content?.title_zh || textDetail?.title_zh || ""}
            juanContent={content?.content}
            selectedText={aiSelectedText}
            onSelectedTextConsumed={handleSelectedTextConsumed}
          />
        </div>
      </>
    ) : (
      aiFab
    )}

    {/* 回到顶部：落点由 backTopStyle 动态计算（让开 AI 面板与 AI FAB） */}
    {showBackTop && (
      <Tooltip title={t("reader.backtop")} placement="left">
        <Button
          className={`reader-backtop-fab${fabHidden ? " reader-fab-tucked" : ""}`}
          style={backTopStyle}
          shape="circle"
          size="large"
          icon={<VerticalAlignTopOutlined />}
          onClick={scrollToTop}
          aria-label={t("reader.backtop")}
        />
      </Tooltip>
    )}
    </div>
  );
}
