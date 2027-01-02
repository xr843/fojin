import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Helmet } from "react-helmet-async";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { AutoComplete, Button, Drawer, Empty, Segmented, Spin, Tooltip } from "antd";
import { MinusOutlined, PauseOutlined, CaretRightOutlined, PlusOutlined, FullscreenOutlined, FullscreenExitOutlined } from "@ant-design/icons";
import { localizeHan, scriptForLanguage } from "../utils/hanScript";
import { BANDS, TIMELINE_END, TIMELINE_START, dynastyAt, type DynastyBand } from "../data/historyDynasties";
import { innerQuotes,
  aliveAt,
  fixZhuAfterSimplify,
  foldNameVariants,
  formatYears,
  laneHints,
  layoutLanes,
  placeEvents,
  rowForYears,
  type LaneHint,
  personRole,
  personSpan,
  searchHistory,
  SCHOOL_KEY,
  translationBins,
  type TranslationData,
  type TranslationItem,
  type HistoryData,
  type HistoryPerson,
  type Journey,
  type PilgrimData,
  type JourneyData,
  type Meet,
  type PersonSpan,
  type PlaceVisits,
  groupStops,
  mergePilgrims,
  placeNames,
  stopNumbers,
} from "../utils/historyTimeline";
import TOURS_DATA from "../data/historyTours.json";
import EVENTS_DATA from "../data/historyEvents.json";
import { useEffectiveTheme } from "../hooks/useTheme";
import { PHONE_VIEWPORT_QUERY, isNarrowViewport, useNarrowViewport } from "../hooks/useNarrowViewport";
import { useDragPan } from "../hooks/useDragPan";
import { useWhenIdle } from "../hooks/useWhenIdle";
import { isHistoryMapWarm } from "../components/history/historyMapWarm";
import type { MapEdge, MapPoint } from "../components/history/HistoryMap";
// 直接从图例文件导入：从 HistoryMap 导入会把整个地图库拉进首屏
import HistoryMapLegend from "../components/history/HistoryMapLegend";
import HistoryShareButton from "../components/history/HistoryShareButton";
import HistoryFullscreen, { type FsSpeed } from "../components/history/HistoryFullscreen";
import "../styles/history.css";

// 地图（maplibre 约 800KB）单独分包：长卷先出来，地图随后
const HistoryMap = lazy(() => import("../components/history/HistoryMap"));

/** 导览路线。step.p：上一站（师）在本路线里的序号，缺省为前一站——传承分叉时（临济下分黄龙、杨岐）画成树；
 *  gap：中间隔了几代（道邃→羲寂），连线画虚线。g：分组（禅宗五条归在一起）。 */
interface TourStep {
  id: string;
  y: number;
  t: string;
  /** 该站地点 [经度, 纬度, 地名]（DILA 地名库），说不准的不标 */
  pl?: [number, number, string];
  p?: number;
  gap?: boolean;
}
interface HistoryTour {
  id: string;
  /** 分组。现只有 school（佛法东传＋八宗）一组；保留字段以便以后再分 */
  group: "transmission" | "school";
  /** 按钮上的短名（两字）；同一宗派的支线只有家族首条有 */
  short?: string;
  /** 同一宗派的几条支线（禅宗五支）：按钮只显示一个，支线在说明栏里选 */
  family?: string;
  branch?: string;
  title: string;
  intro: string;
  steps: TourStep[];
}
// JSON 推断不出元组类型，按约定断言（historyTours.json 的格式见文件头 _note）
const TOURS = TOURS_DATA.tours as unknown as HistoryTour[];

/** 大事年表：每条原文都在 CBETA 逐字命中（historyEvents.json 文件头 _note） */
interface HistoryEvent {
  id: string;
  y: number;
  approx?: boolean;
  s: string;
  t: string;
  q: string;
  refs: Array<{ src: string; juan: number; lh: string; u: string }>;
  pl?: [number, number, string];
  note?: string;
}
const EVENTS = (EVENTS_DATA.events as unknown as HistoryEvent[]).slice().sort((a, b) => a.y - b.y);
/** 按钮上露出的路线：没有家族的，加上每个家族的首条（禅宗 → 东土六祖） */
const TOUR_BUTTONS = TOURS.filter((x) => !x.family || x.family === x.id);
/** 数据里出现过的分组（2026-11-27 起只剩一组「佛法东传＋八宗」，只有一组时不画组框和组名） */
const TOUR_GROUPS = [...new Set(TOUR_BUTTONS.map((x) => x.group))];

const ZOOMS = [1, 1.5, 2.2, 3.2, 4.6, 6.5];
const DEFAULT_ZOOM = 2;
/** 手机屏窄：默认刻度下首屏只有公元 0–170 年、4 个人，缩到最小是 0–360 年、16 个人（2027-01-02 实测） */
const PHONE_ZOOM = 0;
/** ≤640px 的手机版面，与 history.css 同一断点 */
const SHEET_QUERY = "(max-width: 640px)";
const AXIS_H = 26;
const BAND_H = 22;
const RIVER_H = 36;
/** 大事：最多四行（默认刻度下 43 件都有名字）；缩小后排不下的只画菱形（名字在悬停提示里），点击照样能打开 */
const EVENT_ROW_H = 17;
const EVENT_ROWS = 4;
const EVENT_H = EVENT_ROW_H * EVENT_ROWS + 4;
const ROW_H = 24;
/** 第一次只画前这么多行（约 960px，盖住常见屏幕的首屏），其余等浏览器空闲再补。见 allRowsReady */
const FIRST_ROWS = 40;
const TOP = AXIS_H + BAND_H * 2 + EVENT_H + RIVER_H + 10;
const PAD = 24;
const CHAR_PX = 13;
/** 播放年代：从公元 60 年（白马寺前后）起，每拍 5 年 */
const PLAY_FROM = 60;
const PLAY_STEP_YEARS = 5;
/** 中国本部的框（播放年代时地图固定看这里） */
const CHINA_VIEW: Array<[number, number]> = [
  [102, 22],
  [123, 41],
];

/** 分享图正文太长会挤出卡片：按字截断加省略号 */
function clipText(s: string, n: number): string {
  const chars = Array.from(s.replace(/\s+/g, ""));
  return chars.length <= n ? chars.join("") : `${chars.slice(0, n - 1).join("")}…`;
}

function track(name: string, data?: Record<string, string | number>) {
  if (typeof umami !== "undefined") umami.track(name, data);
}

async function fetchHistory(): Promise<HistoryData> {
  const r = await fetch("/history-people.json");
  if (!r.ok) throw new Error(`history data ${r.status}`);
  return r.json();
}

/** 本传行迹 + 点地溯源（约 370KB）：选中人物时才取 */
async function fetchJourneys(): Promise<JourneyData> {
  // 求法僧「据本人游记」行程另存一份，取不到也不影响本传行迹
  const [r, rp] = await Promise.all([fetch("/history-journeys.json"), fetch("/history-pilgrimages.json").catch(() => null)]);
  if (!r.ok) throw new Error(`history journeys ${r.status}`);
  const data: JourneyData = await r.json();
  const pd: PilgrimData | null = rp && rp.ok ? await rp.json().catch(() => null) : null;
  return { ...data, journeys: mergePilgrims(data.journeys, pd?.pilgrims) };
}

/** 开元录译出年份（译经长河），见 backend/scripts/build_history_translations.py */
async function fetchTranslations(): Promise<TranslationData> {
  const r = await fetch("/history-translations.json");
  if (!r.ok) throw new Error(`history translations ${r.status}`);
  return r.json();
}

const RIVER_BIN = 10;

/** 读者往右走到了哪里：可见区中线越过这些年份时各记一次（每次打开页面），用来判断「走不动」改好没有 */
const REACH_YEARS = [600, 900, 1300, 1700];

/** 从第 i 格往 dir 方向找下一个有经的格子，没有返回 -1 */
function nearestBin(bins: unknown[][], i: number, dir: 1 | -1): number {
  for (let k = i + dir; k >= 0 && k < bins.length; k += dir) if (bins[k].length > 0) return k;
  return -1;
}

/**
 * 中国佛教史长卷：从东汉到民国，核心人物的一生排成一条时间轴（借鉴「江山时序」的拖时间轴读史）。
 * 点名字看生平、师承、僧传本传原文与藏内著译；点时间轴看那一年谁在世。
 * 数据：DILA 人名规范库（CC BY-SA 3.0），见 backend/scripts/build_history_timeline.py。
 */
export default function HistoryPage() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const L = useCallback((s: string) => fixZhuAfterSimplify(localizeHan(s, lang)), [lang]);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { data, isLoading, isError } = useQuery({ queryKey: ["history-people"], queryFn: fetchHistory, staleTime: Infinity });
  // 第一次点进来要卡一下（2026-12-18 真 Chrome 实测），分三步把活摊开：
  // 1. 人物条先只画前 FIRST_ROWS 行，空闲时补齐——一次画全 397 人，首次排版要 300–450 毫秒；
  // 2. 补齐之后再等一次空闲，才初始化侧栏地图（地图库、WebGL、底图约占主线程 1 秒）。
  const allRowsReady = useWhenIdle(!!data);
  // 深链到某人、导览时人物条本来就一次画全（见人物条那里），地图不必再等一轮
  const mapIdle = useWhenIdle(allRowsReady || (!!data && (!!params.get("p") || !!params.get("tour"))));
  // 地图已经建好、收着的（这次打开网站后来过本页）：拿回来用很快，和长卷一起出，不必等
  const [mapWarm] = useState(isHistoryMapWarm);
  const sideMapReady = mapIdle || mapWarm;

  const [zoom, setZoom] = useState(() => (isNarrowViewport(SHEET_QUERY) ? PHONE_ZOOM : DEFAULT_ZOOM));
  // 自动播放中（见下方「自动播放」一节）
  const [playing, setPlaying] = useState(false);
  const [onlyTr, setOnlyTr] = useState(false);
  const [search, setSearch] = useState("");
  const selectedId = params.get("p");
  // 大事：?e=huichang
  const selEvent = EVENTS.find((x) => x.id === params.get("e")) ?? null;
  // 默认按宗派分泳道；?v=time 按年代混排
  const byYear = params.get("v") === "time";
  // 导览：?tour=chan&s=2（第 3 站）
  const tour = TOURS.find((x) => x.id === params.get("tour")) ?? null;
  const stepIdx = tour ? Math.min(Math.max(0, Number(params.get("s")) || 0), tour.steps.length - 1) : 0;
  const step = tour ? tour.steps[stepIdx] : null;
  const yParam = Number(params.get("y"));
  const cursor = params.get("y") && Number.isFinite(yParam) ? yParam : null;
  const scrollRef = useRef<HTMLDivElement>(null);
  // 窄于 1200px：地图默认收起、人物卡盖在长卷上
  const narrow = useNarrowViewport("(max-width: 1199px)");
  // 手机：导览 / 大事 / 译经长河面板改成底部弹层（history.css），长卷留在弹层上方
  const phone = useNarrowViewport(SHEET_QUERY);
  // 全屏地图（?view=map，借鉴「江山时序」）：地图铺满、底部朝代时间轴；年份、播放、选中的人、导览都与长卷共用
  const fullscreen = params.get("view") === "map";
  // 全屏长卷（?view=scroll，2027-01-02 读者：地图能全屏、长卷不行，要上下翻）：页面自己铺满视口，
  // 标题、图例、侧栏地图让位，长卷占满余下高度。长卷一直是同一个元素，进出时滚动位置不丢
  const scrollFull = params.get("view") === "scroll";
  // 全屏版面的手机断点与阅读页同一个数（≤768px：概况卡、人物卡改底部抽屉）
  const fsPhone = useNarrowViewport(PHONE_VIEWPORT_QUERY);
  // 播放倍速（全屏时间轴上选；只加快逐年那一拍，大事停顿、导览换站不变）
  const [speed, setSpeed] = useState<FsSpeed>(1);

  const px = ZOOMS[zoom];
  const byId = useMemo(() => new Map((data?.people ?? []).map((p) => [p.id, p])), [data]);
  const spans = useMemo(() => new Map((data?.people ?? []).map((p) => [p.id, personSpan(p)])), [data]);
  const shown = useMemo(() => (data?.people ?? []).filter((p) => !onlyTr || p.tr), [data, onlyTr]);

  const { items: placed, lanes, rows } = useMemo(() => {
    const labelFn = (p: HistoryPerson) => {
      const s = spans.get(p.id);
      const barPx = s ? (s.end - s.start) * px : 0;
      const labelPx = p.n.length * CHAR_PX + 10;
      return barPx >= labelPx ? 0 : labelPx;
    };
    return layoutLanes(shown, px, labelFn, byYear ? null : (p) => p.sc);
  }, [shown, px, spans, byYear]);

  const { data: trData } = useQuery({ queryKey: ["history-translations"], queryFn: fetchTranslations, staleTime: Infinity });
  const river = useMemo(() => translationBins(trData?.items ?? [], TIMELINE_START, TIMELINE_END, RIVER_BIN), [trData]);
  const riverMax = Math.max(1, ...river.map((b) => b.length));
  // 译经长河点开的十年：?r=650
  const rParam = params.get("r");
  const riverIdx = rParam !== null && Number.isFinite(Number(rParam)) ? Math.floor((Number(rParam) - TIMELINE_START) / RIVER_BIN) : -1;
  const selRiver = riverIdx >= 0 && river[riverIdx]?.length ? riverIdx : -1;

  const selected = selectedId ? byId.get(selectedId) ?? null : null;
  // 本传行迹：选中过人物才取（约 370KB），取过就留着
  const { data: jData } = useQuery({
    queryKey: ["history-journeys"],
    queryFn: fetchJourneys,
    staleTime: Infinity,
    enabled: !!selectedId,
  });
  const jEntry: Journey | undefined = selected ? jData?.journeys?.[selected.id] : undefined;
  // 法显、义净、玄奘有两份行迹：据本人游记（默认）与据本传，人物卡上切换
  const [trackSel, setTrackSel] = useState<{ p: string; t: "own" | "bio" } | null>(null);
  const trackKind: "own" | "bio" = jEntry?.own ? (trackSel && selected && trackSel.p === selected.id ? trackSel.t : "own") : "bio";
  const journey: Journey | undefined = jEntry && trackKind === "own" && jEntry.own ? jEntry.own : jEntry;
  // 行迹里选中的那一站（换人就清掉：记的是「谁的第几站」）
  const [stopSel, setStopSel] = useState<{ p: string; i: number } | null>(null);
  const activeStop = stopSel && selected && stopSel.p === selected.id ? stopSel.i : null;
  const pickTrack = useCallback(
    (t2: "own" | "bio") => {
      if (!selected) return;
      setTrackSel({ p: selected.id, t: t2 });
      setStopSel(null);
      track("history_journey_track", { t: t2 });
    },
    [selected],
  );
  const pickStop = useCallback(
    (i: number, via: string) => {
      if (!selected) return;
      setStopSel({ p: selected.id, i });
      track("history_journey_stop", { via });
    },
    [selected],
  );
  const related = useMemo(() => new Set(selected ? [...selected.te, ...selected.st] : []), [selected]);

  const xOf = (year: number) => PAD + (year - TIMELINE_START) * px;
  // 人物卡开着时右边多留一块，最右端的人（印光、虚云）才能滚到卡片左边
  const width = PAD * 2 + (TIMELINE_END - TIMELINE_START) * px + (selected ? 480 : 0);
  const height = TOP + rows * ROW_H + 16;

  const setParam = useCallback(
    (key: string, value: string | null) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  /** 选一件大事：游标跳到那一年（看那年谁在世），面板显示原文与出处 */
  const selectEvent = useCallback(
    (id: string | null, via: string) => {
      const ev = EVENTS.find((x) => x.id === id);
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (!ev) next.delete("e");
          else {
            next.set("e", ev.id);
            next.set("y", String(ev.y));
            next.delete("r");
            // 点大事＝看这件事：退出导览、关人物卡（否则导览说明栏和导览地图会压住大事面板——11-27 用户截图）
            // 播放年代时自动打开的大事不在导览里，这里不影响
            if (via !== "play") {
              next.delete("tour");
              next.delete("s");
              next.delete("p");
            }
          }
          return next;
        },
        { replace: true },
      );
      if (ev) track("history_event", { id: ev.id, via });
    },
    [setParams],
  );

  /** 点译经长河的一格：列出这十年开元录记下译出的经（退出导览、关人物卡和大事面板，同大事） */
  const selectRiver = useCallback(
    (idx: number | null, via: string) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (idx === null) next.delete("r");
          else {
            next.set("r", String(TIMELINE_START + idx * RIVER_BIN));
            for (const k of ["e", "tour", "s", "p"]) next.delete(k);
          }
          return next;
        },
        { replace: true },
      );
      if (idx !== null) track("history_river", { y: TIMELINE_START + idx * RIVER_BIN, via });
    },
    [setParams],
  );

  const scrollToYear = useCallback(
    (year: number, top?: number) => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTo({ left: Math.max(0, xOf(year) - el.clientWidth / 2), top: top ?? el.scrollTop });
    },
    // xOf 只依赖 px
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [px],
  );

  // 缩放时眼前的年份不动：原先只改刻度、不改滚动位置，在唐代点「放大」会跳到南北朝
  const lastPx = useRef(px);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const old = lastPx.current;
    lastPx.current = px;
    if (!el || old === px || el.scrollLeft <= 0) return;
    const half = el.clientWidth / 2;
    el.scrollLeft = Math.max(0, ((el.scrollLeft + half - PAD) / old) * px + PAD - half);
  }, [px]);

  const openPerson = useCallback(
    (id: string, via: string) => {
      setParam("p", id);
      setPlaying(false);
      track("history_open_person", { id, via });
    },
    [setParam],
  );

  // 深链 / 搜索选中 / 导览换站：这个人不在视野里就滚过去。右侧人物卡会挡住约 460px，横向可见区要扣掉；
  // 分宗派泳道后人可能在很下面，纵向也要判断（11-26 实测：?p=智顗 停在最上面的译经泳道）。
  const placedById = useMemo(() => new Map(placed.map((x) => [x.person.id, x])), [placed]);
  const ensureVisible = useCallback(
    (id: string, coveredRight: boolean) => {
      const pl = placedById.get(id);
      const el = scrollRef.current;
      if (!pl || !el) return;
      const covered = coveredRight ? Math.min(460, el.clientWidth * 0.5) : 0;
      const left = xOf(pl.span.start);
      const right = Math.min(xOf(pl.span.end), left + 200);
      const hVisible = left >= el.scrollLeft && right <= el.scrollLeft + el.clientWidth - covered;
      const rowTop = TOP + pl.row * ROW_H;
      const vVisible = rowTop >= el.scrollTop + TOP && rowTop + ROW_H <= el.scrollTop + el.clientHeight;
      if (hVisible && vVisible) return;
      el.scrollTo({
        left: hVisible ? el.scrollLeft : Math.max(0, left - (el.clientWidth - covered) / 3),
        top: vVisible ? el.scrollTop : Math.max(0, rowTop - TOP - 3 * ROW_H),
      });
    },
    // xOf 只依赖 px
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [placedById, px],
  );
  // 长卷可见宽度：深链打开时人物卡、地图在首帧之后才排好版，长卷随之变窄，
  // 只在选中那一刻判断会把人留在地图后面（11-29 用户截图：?p=法显 停在公元 0–300 年）。宽度一变就再判断一次。
  const [scrollW, setScrollW] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setScrollW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [data]);
  const lastSeen = useRef({ id: selectedId, full: scrollFull });
  useEffect(() => {
    // 进出全屏长卷时长卷宽度会变，但人没换：读者可能已经滚到别处，不要拽回选中的人
    const { id, full } = lastSeen.current;
    lastSeen.current = { id: selectedId, full: scrollFull };
    if (id === selectedId && full !== scrollFull) return;
    // 宽屏时页面右侧给人物卡让位（history-page--card），长卷不被挡；窄屏人物卡盖在上面，要扣掉
    if (selectedId) ensureVisible(selectedId, narrow);
    // scrollFull 不进依赖：只用来认出「这次变宽变窄是进出全屏引起的」
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, ensureVisible, narrow, scrollW]);
  useEffect(() => {
    if (step && !selectedId) ensureVisible(step.id, false);
    // 只在换站时滚；关掉人物卡不要把视野拽回来
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step?.id, placedById]);

  /** 上一次点提示的方向。读者自己换了地方（点朝代、拖动、回到最左）就复位，否则点过一次「往左看」后，
   *  眼前只剩一两人的泳道不再提示右边还有人 */
  const hintSide = useRef<LaneHint["side"]>("right");
  /** 点朝代名：那一朝的开头放到左边，纵向挪到那一朝人多的地方 */
  const jumpToBand = (b: DynastyBand) => {
    const el = scrollRef.current;
    if (!el) return;
    setPlaying(false);
    const inView = Math.max(1, Math.floor((el.clientHeight - TOP) / ROW_H));
    const topRow = Math.round(el.scrollTop / ROW_H);
    hintSide.current = "right";
    const row = rowForYears(placed, b.from, b.to, topRow, inView);
    el.scrollTo({
      left: Math.max(0, xOf(b.from) - Math.min(90, el.clientWidth * 0.2)),
      top: row === topRow ? el.scrollTop : row * ROW_H,
    });
    track("history_band", { d: b.name });
  };
  /** 点「往右看：某某」：只横着走，不换行 */
  const jumpToHint = (h: LaneHint, byKeyboard: boolean) => {
    const el = scrollRef.current;
    const pl = placedById.get(h.id);
    if (!el || !pl) return;
    setPlaying(false);
    hintSide.current = h.side;
    const x = h.side === "right" ? xOf(pl.span.start) - el.clientWidth * 0.3 : xOf(pl.span.end) - el.clientWidth * 0.7;
    el.scrollTo({ left: Math.max(0, x), top: el.scrollTop });
    // 提示按钮随即消失：键盘操作的，焦点接到那个人的条子上，不然掉回页面开头
    if (byKeyboard) el.querySelector<HTMLElement>(`[data-pid="${h.id}"]`)?.focus({ preventScroll: true });
    track("history_lane_hint", { lane: h.lane || "all", side: h.side });
  };

  const startTour = useCallback(
    (id: string | null) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete("p");
          next.delete("s");
          if (id) {
            next.set("tour", id);
            next.delete("y");
            next.delete("e");
            next.delete("r");
          } else next.delete("tour");
          return next;
        },
        { replace: true },
      );
      // 换路线 / 退出导览时停下
      setPlaying(false);
      if (id) track("history_tour", { id });
    },
    [setParams],
  );
  const goStep = useCallback(
    (k: number) => {
      if (!tour) return;
      const s2 = Math.min(Math.max(0, k), tour.steps.length - 1);
      setParam("s", String(s2));
      track("history_tour_step", { id: tour.id, s: s2 });
    },
    [tour, setParam],
  );
  // 导览中左右方向键换站（焦点在输入框时不抢）
  useEffect(() => {
    if (!tour) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (e.key === "ArrowRight") goStep(stepIdx + 1);
      else if (e.key === "ArrowLeft") goStep(stepIdx - 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tour, stepIdx, goStep]);
  const tourOrder = useMemo(() => new Map((tour?.steps ?? []).map((x, i) => [x.id, i])), [tour]);
  // 同一宗派的几条支线：说明栏里选支线；长卷上整个宗派的人都不变淡（当前支线另有序号与高亮）
  const tourFamily = useMemo(() => (tour?.family ? TOURS.filter((x) => x.family === tour.family) : []), [tour]);
  const tourFamilyRoot = tourFamily.find((x) => x.id === x.family) ?? null;
  const familyIds = useMemo(() => new Set(tourFamily.flatMap((x) => x.steps.map((st) => st.id))), [tourFamily]);

  // ---- 自动播放（借鉴江山时序的「拖动时间看天下」）：导览中逐站走，否则年份每拍前进 5 年 ----
  const togglePlay = useCallback(() => {
    setPlaying((v) => {
      if (!v) track("history_play", { mode: tour ? "tour" : "years" });
      return !v;
    });
  }, [tour]);
  useEffect(() => {
    if (!playing) return;
    const id = window.setTimeout(
      () => {
        if (tour) {
          if (stepIdx >= tour.steps.length - 1) setPlaying(false);
          else goStep(stepIdx + 1);
          return;
        }
        const next = cursor === null ? PLAY_FROM : cursor + PLAY_STEP_YEARS;
        // 这一拍里有大事：游标停在那一年并打开它（下一拍多停一会儿读原文）
        const hit = EVENTS.find((ev) => ev.y > (cursor ?? PLAY_FROM - 1) && ev.y <= next);
        if (hit) selectEvent(hit.id, "play");
        else if (next > 1949) setPlaying(false);
        else setParam("y", String(next));
      },
      tour ? 4500 : cursor === null ? 0 : selEvent && selEvent.y === cursor ? 3200 : 450 / speed,
    );
    return () => window.clearTimeout(id);
  }, [playing, tour, stepIdx, cursor, goStep, setParam, selectEvent, selEvent, speed]);
  // 空格键播放 / 暂停（焦点在输入框、按钮上时不抢）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== " " || (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "BUTTON" || el.isContentEditable))) return;
      e.preventDefault();
      togglePlay();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay]);

  // ---- 全屏地图：进出、跳年份、快捷键 ----
  const setFullscreen = useCallback(
    (on: boolean, via: string) => {
      setParam("view", on ? "map" : null);
      track("history_fullscreen", { on: String(on), via });
    },
    [setParam],
  );
  const setScrollFull = useCallback(
    (on: boolean, via: string) => {
      setParam("view", on ? "scroll" : null);
      track("history_scroll_fullscreen", { on: String(on), via });
    },
    [setParam],
  );
  /** 全屏时间轴：拖动 / 输入跳到某一年，或（delta）在当前年份上前后挪（同点长卷：关掉大事与译经面板）；手动跳年时停下播放。
   *  挪动按 latestYear（最近一次写进去的年份）算：按住方向键连发时两次按键之间来不及重渲染，
   *  cursor 和 setParams 的 prev 都还是旧的，会丢步（真机实测 77 → → Shift→ 得 87） */
  const latestYear = useRef(cursor);
  useEffect(() => {
    latestYear.current = cursor;
  }, [cursor]);
  const goYear = useCallback(
    (year: number, via: string, delta = false) => {
      setPlaying(false);
      const base = latestYear.current;
      const y = Math.min(TIMELINE_END, Math.max(TIMELINE_START, Math.round(delta ? (base ?? PLAY_FROM - year) + year : year)));
      latestYear.current = y;
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("y", String(y));
          next.delete("e");
          next.delete("r");
          return next;
        },
        { replace: true },
      );
      if (via !== "drag" && via !== "key") track("history_cursor", { year: y });
    },
    [setParams],
  );
  // F 进入全屏地图；全屏（地图、长卷都是）中 Esc 先关人物卡、再退出；← → 逐年、Shift ±10 年（导览中方向键仍是换站，见上）。
  // 除 Esc 外，焦点在输入框（找人、年份、时间轴滑块）时都不抢；带 Ctrl / ⌘ / Alt 的组合键（Ctrl+F 查找）也不抢。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      // Esc 在输入框里也算：选完人、关了卡片，焦点会被抽屉还回找人框（真机实测），这时 Esc 应当退出全屏；
      // 只有找人候选列表正展开时让给它（Esc 先收起列表）
      if ((fullscreen || scrollFull) && e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !(typing && el?.getAttribute("aria-expanded") === "true")) {
        if (selectedId) setParam("p", null);
        else if (scrollFull) setScrollFull(false, "key");
        else setFullscreen(false, "key");
        return;
      }
      if (typing) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!fullscreen) {
        if (e.key === "f" || e.key === "F") {
          e.preventDefault();
          setFullscreen(true, "key");
        }
        return;
      }
      if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && !tour) {
        e.preventDefault();
        const d = (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 10 : 1);
        goYear(d, "key", true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen, scrollFull, selectedId, tour, setParam, setFullscreen, setScrollFull, goYear]);


  // 播放年份时让游标留在长卷视野里（落到右侧三分之一外就往前翻一屏）
  useEffect(() => {
    const el = scrollRef.current;
    if (!playing || tour || cursor === null || !el) return;
    const x = xOf(cursor);
    if (x < el.scrollLeft + 40 || x > el.scrollLeft + el.clientWidth * 0.7) el.scrollTo({ left: Math.max(0, x - el.clientWidth * 0.25) });
    // xOf 只依赖 px
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, cursor, tour, px]);

  // 首次打开：没指定人、年份、导览时从头展开——滚到最左（公元元年），永平求法、摄摩腾都在首屏。
  // （先试过对准公元 50 年，摄摩腾的条从更早开始，名字被左边缘切掉。）
  // 原先居中停在 520 年（东晋—唐，最密的一段），读者一进来站在故事中间，左边三百年看不见，
  // 左边缘还切掉「朱士行」「竺法护」半个名字（2026-11-27 用户截图）。
  const initialScrolled = useRef(false);
  useEffect(() => {
    if (initialScrolled.current || !data || !scrollRef.current) return;
    initialScrolled.current = true;
    // 有人物或导览时由上面的 ensureVisible 负责定位，这里不能再把视野拽回 520 年
    if (selectedId || tour) return;
    if (cursor !== null) scrollToYear(cursor);
    // 分享出去的大事链接只带 ?e=，没有年份
    else if (selEvent) scrollToYear(selEvent.y);
    else if (rParam !== null && Number.isFinite(Number(rParam))) scrollToYear(Number(rParam) + 5);
    else scrollRef.current.scrollTo({ left: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const onCanvasClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest(".history-bar")) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const year = Math.round((e.clientX - rect.left - PAD) / px + TIMELINE_START);
    if (year < TIMELINE_START || year > TIMELINE_END) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("y", String(year));
        next.delete("e");
        next.delete("r");
        return next;
      },
      { replace: true },
    );
    track("history_cursor", { year });
  };

  const alive = useMemo(
    () => (cursor === null ? [] : shown.filter((p) => aliveAt(spans.get(p.id) ?? null, cursor))),
    [cursor, shown, spans],
  );

  // 选了年份后，那年在世的人分散在各宗派泳道里，多半在长卷可见区外（11-27 用户：1947 年「在世 7 位」只看见法尊）。
  // 记下长卷的纵向可见区，算出上下各还有几位，在长卷边缘提示、点了滚过去。
  // 没选年份时用不着，不记（否则每滚一帧整页重画一次）。
  const [view, setView] = useState({ top: 0, h: 0 });
  const hasCursor = cursor !== null;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasCursor) return;
    let raf = 0;
    const read = () => {
      raf = 0;
      setView((v) => (v.top === el.scrollTop && v.h === el.clientHeight ? v : { top: el.scrollTop, h: el.clientHeight }));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(read);
    };
    read();
    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    // 进出全屏长卷时窗口大小没变、长卷高度变了：也要重算
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onScroll);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [data, hasCursor]);

  // 按住鼠标拖动长卷
  const panned = useRef(false);
  const onPan = useCallback(() => {
    // 播放年代会把画面拽回那一年：读者自己拖了就停下（同点朝代名）
    setPlaying(false);
    hintSide.current = "right";
    if (panned.current) return;
    panned.current = true;
    track("history_pan");
  }, []);
  useDragPan(scrollRef, !!data, onPan);

  // 眼前这几行没有人的泳道：标出往哪边、最近的是谁（只在结果变了才重画）；顺带记读者走到了哪一年
  const [hints, setHints] = useState<LaneHint[]>([]);
  const reached = useRef(new Set<number>());
  const guided = !!(selectedId || tour || cursor !== null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const read = () => {
      raf = 0;
      if (!el.clientWidth) return;
      const win = {
        left: el.scrollLeft,
        right: el.scrollLeft + el.clientWidth,
        firstRow: Math.ceil((el.scrollTop - ROW_H / 2) / ROW_H),
        lastRow: Math.floor((el.scrollTop + el.clientHeight - TOP - ROW_H / 2) / ROW_H),
      };
      if (el.scrollLeft <= 0) hintSide.current = "right";
      const next = laneHints(placed, lanes, rows, win, (y) => PAD + (y - TIMELINE_START) * px, hintSide.current);
      setHints((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
      if (el.scrollLeft <= 0) return;
      const mid = TIMELINE_START + (el.scrollLeft + el.clientWidth / 2 - PAD) / px;
      for (const y of REACH_YEARS) {
        if (mid < y || reached.current.has(y)) continue;
        reached.current.add(y);
        track("history_reach", { y: String(y), mode: guided ? "guided" : "free" });
      }
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(read);
    };
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onScroll);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [placed, lanes, rows, px, guided]);
  // 手机上选了年份：已有「上方 / 下方还有 N 位在世」指路，屏窄放不下两种提示
  const hintByLane = new Map((phone && hasCursor ? [] : hints).map((h) => [h.lane, h]));
  const aliveRows = useMemo(
    () => alive.map((p) => placedById.get(p.id)?.row).filter((r): r is number => r !== undefined),
    [alive, placedById],
  );
  // 表头（年代刻度、朝代、大事、译经长河）吸顶占 TOP 高，人物行的可见区是 [top+TOP, top+h]
  const aliveAbove = aliveRows.filter((r) => TOP + r * ROW_H + ROW_H <= view.top + TOP);
  const aliveBelow = aliveRows.filter((r) => view.h > 0 && TOP + r * ROW_H >= view.top + view.h);
  const scrollToRow = (row: number) => {
    scrollRef.current?.scrollTo({ top: Math.max(0, TOP + row * ROW_H - TOP - 2 * ROW_H) });
  };

  // ---- 地图：随导览 / 选中的人 / 游标年份变 ----
  const dark = useEffectiveTheme() === "dark";
  // 地图嵌在人物卡里（手机；全屏长卷没有侧栏地图）：只画这个人的行迹
  const mapInCard = (phone || scrollFull) && !fullscreen && !!selected && !!journey;
  const [mapOpen, setMapOpen] = useState<boolean | null>(null);
  const showMap = mapOpen ?? !narrow;
  const mapModel = useMemo((): { points: MapPoint[]; edges: MapEdge[]; focus: Array<[number, number]>; caption: string } => {
    const people = data?.people ?? [];
    const ll = (v: { 0: number; 1: number }) => [v[0], v[1]] as [number, number];
    // 导览中打开人物卡：卡内地图要画行迹，画成导览路线会对不上站号
    if (tour && !mapInCard) {
      const pts: MapPoint[] = [];
      const edges: MapEdge[] = [];
      tour.steps.forEach((st, i) => {
        if (!st.pl) return;
        const who = byId.get(st.id);
        pts.push({ id: `t${i}`, lon: st.pl[0], lat: st.pl[1], label: `${L(who?.n ?? "")} · ${L(st.pl[2])}`, kind: i === stepIdx ? "current" : "tour", n: i + 1, person: st.id });
        // 连到最近一个有地点的上游（师）
        let p = st.p ?? i - 1;
        while (p >= 0 && !tour.steps[p]?.pl) p = tour.steps[p]?.p ?? p - 1;
        const par = p >= 0 ? tour.steps[p] : null;
        if (i > 0 && par?.pl) edges.push({ from: ll(par.pl), to: ll(st.pl), gap: st.gap });
      });
      const cur = tour.steps[stepIdx]?.pl;
      return {
        points: pts,
        edges,
        focus: stepIdx === 0 || !cur ? pts.map((x) => [x.lon, x.lat] as [number, number]) : [ll(cur)],
        caption: t("history.map_tour"),
      };
    }
    if (selected && journey) {
      // 本传行迹：按原文先后编号、连线；选中某站就飞过去。
      // 同一处（或几乎同一处）的几站合成一个点、逐个写出站号（「9、10、11」）——罗什的长安、龟兹原先叠成重影（11-29 用户截图）
      const groups = groupStops(journey.stops);
      const pts: MapPoint[] = groups.map((g) => ({
        id: `j${g.idx[0]}`,
        lon: journey.stops[g.idx[0]].lon,
        lat: journey.stops[g.idx[0]].lat,
        // 合并的点：圆点里只写第一站号，全部站号另起一行写在地名下（「长安·逍遥园 / 第 9、10、11 站」）——
        // 写进圆点里全角「、」放不下、被截断（11-29 真机截图）
        // 地名最多写两个、其余写「等 N 处」：玄奘在摩揭陀一带十几处合成一个点，全写出来压住半张地图（11-29）
        label:
          placeNames([...new Set(g.idx.map((i) => L(journey.stops[i].n)))], (n) => t("history.map_more_places", { n })) +
          (g.idx.length > 1 ? `\n${t("history.map_stops", { n: stopNumbers(g.idx) })}` : ""),
        kind: activeStop !== null && g.idx.includes(activeStop) ? ("current" as const) : ("tour" as const),
        n: g.idx[0] + 1,
        stop: activeStop !== null && g.idx.includes(activeStop) ? activeStop : g.idx[0],
      }));
      const edges: MapEdge[] = journey.stops.slice(1).map((st, i) => ({
        // 求法行程里走海路到达的一段画虚线
        gap: !!st.sea,
        from: [journey.stops[i].lon, journey.stops[i].lat] as [number, number],
        to: [st.lon, st.lat] as [number, number],
      }));
      const cur = activeStop !== null ? journey.stops[activeStop] : null;
      return {
        points: pts,
        edges,
        focus: cur ? [[cur.lon, cur.lat]] : pts.map((x) => [x.lon, x.lat] as [number, number]),
        caption: t(trackKind === "own" ? "history.map_own_journey" : "history.map_journey", { n: L(selected.n) }),
      };
    }
    if (selected) {
      const pts: MapPoint[] = [];
      const edges: MapEdge[] = [];
      if (selected.o) pts.push({ id: "o", lon: selected.o[0], lat: selected.o[1], label: `${L(selected.n)} · ${t("history.map_origin")} ${L(selected.o[2])}`, kind: "focus", person: selected.id });
      if (selected.bu) pts.push({ id: "bu", lon: selected.bu[0], lat: selected.bu[1], label: `${t("history.map_burial")} ${L(selected.bu[2])}`, kind: "burial", person: selected.id });
      for (const rid of [...selected.te, ...selected.st]) {
        const r = byId.get(rid);
        if (!r?.o) continue;
        pts.push({ id: `r${rid}`, lon: r.o[0], lat: r.o[1], label: L(r.n), kind: "related", person: rid });
        if (selected.o) edges.push({ from: ll(r.o), to: ll(selected.o) });
      }
      return { points: pts, edges, focus: pts.map((x) => [x.lon, x.lat] as [number, number]), caption: t("history.map_person") };
    }
    if (cursor !== null) {
      const pts: MapPoint[] = alive
        .filter((p) => p.o)
        .map((p) => ({ id: p.id, lon: p.o![0], lat: p.o![1], label: L(p.n), kind: "alive" as const, person: p.id }));
      // 选中的大事有地点：标出来并飞过去（原文没写地点的不标）
      const evPl = selEvent?.y === cursor ? selEvent.pl : undefined;
      if (evPl && selEvent) {
        pts.push({ id: `e-${selEvent.id}`, lon: evPl[0], lat: evPl[1], label: `${L(selEvent.s)} · ${L(evPl[2])}`, kind: "current", n: 0 });
        return { points: pts, edges: [], focus: playing ? CHINA_VIEW : [[evPl[0], evPl[1]]], caption: t("history.map_event", { y: cursor }) };
      }
      // 播放中镜头不动（每 5 年重新框一次会晃得看不清），停下来再框住那一年的人
      // 播放中镜头固定在中国本部（每 5 年重新框一次会晃；西域、天竺籍的人会把镜头拉到整个亚洲）
      return {
        points: pts,
        edges: [],
        focus: playing ? CHINA_VIEW : pts.length < 2 ? [] : pts.map((x) => [x.lon, x.lat] as [number, number]),
        caption: t("history.map_alive", { y: cursor }),
      };
    }
    return {
      points: people.filter((p) => shown.includes(p) && p.o).map((p) => ({ id: p.id, lon: p.o![0], lat: p.o![1], label: L(p.n), kind: "base" as const, person: p.id })),
      edges: [],
      focus: [],
      caption: t("history.map_base"),
    };
  }, [data, tour, stepIdx, mapInCard, selected, journey, trackKind, activeStop, cursor, alive, shown, byId, L, t, playing, selEvent]);

  // 找人：名单之外还搜译经长河的译师与大事；都没有时也要给一行回应（12-08 读者：输入后页面没变化）
  const options = useMemo(() => {
    const q = search.trim();
    if (!q || !data) return [];
    // 毘/毗 是 OpenCC 不归并的异体（求那毘地、毘目智仙……），两种写法都要能搜到
    const r = searchHistory(q, data.people, trData?.items ?? [], EVENTS, (x) => foldNameVariants(localizeHan(x, "zh-Hans")));
    const out: Array<{ value: string; label: string; disabled?: boolean }> = [
      ...r.people.slice(0, 20).map((p) => ({
        value: `p:${p.id}`,
        label: `${L(p.n)} · ${L(p.dy)} ${formatYears(p, t("history.approx"))}`,
      })),
      ...r.translators.slice(0, 6).map((x) => ({
        value: `r:${x.y}`,
        label: t("history.search_translator", { name: L(x.w), n: x.n, y: x.y }),
      })),
      ...r.events.slice(0, 6).map((e) => ({
        value: `e:${e.id}`,
        label: t("history.search_event", { y: e.y, s: L(e.s) }),
      })),
    ];
    // 三类都没有才说「未收录」；拼音输入法组字途中（还没有汉字）不提示，否则会闪「没有 xuan'zang」
    if (out.length === 0 && /\p{Script=Han}/u.test(q)) {
      out.push({ value: "none", disabled: true, label: t("history.search_none", { n: data.people.length, q }) });
      out.push({ value: `ask:${q}`, label: t("history.search_ask", { q }) });
    }
    return out;
  }, [search, data, trData, L, t]);

  /** 选中搜索下拉里的一条：人物开卡片；译师开译经长河那十年；大事开大事面板（后两种面板在长卷上，全屏地图时先退出，全屏长卷里就地打开）；问小津去问答页 */
  const pickSearch = useCallback(
    (value: string, via: string) => {
      const i = value.indexOf(":");
      const kind = value.slice(0, i);
      const arg = value.slice(i + 1);
      if (i < 0) return;
      setSearch("");
      if (kind === "p") return openPerson(arg, via);
      if (kind === "ask") {
        track("history_search_ask", { via });
        navigate(`/chat?q=${encodeURIComponent(t("history.search_ask_q", { q: arg }))}`);
        return;
      }
      const ev = kind === "e" ? EVENTS.find((x) => x.id === arg) : undefined;
      if (kind !== "r" && !ev) return;
      const bin = Math.floor(Number(arg) / RIVER_BIN) * RIVER_BIN;
      setPlaying(false);
      // 一次改完全部参数：连调两次 setParams，后一次会按旧网址覆盖前一次（全屏参数删不掉）
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const k of ["e", "r", "tour", "s", "p"]) next.delete(k);
          if (next.get("view") === "map") next.delete("view");
          if (ev) {
            next.set("e", ev.id);
            next.set("y", String(ev.y));
          } else next.set("r", String(bin));
          return next;
        },
        { replace: true },
      );
      if (ev) track("history_event", { id: ev.id, via });
      else track("history_river", { y: bin, via });
      // 搜索来的条目多半不在当前视野里，滚到那一年（点长卷上的标记则本来就在眼前）
      scrollToYear(ev ? ev.y : bin + RIVER_BIN / 2);
    },
    [openPerson, navigate, t, setParams, scrollToYear],
  );

  const ticks = useMemo(() => {
    const step = px >= 4 ? 25 : px >= 2 ? 50 : 100;
    const out: number[] = [];
    for (let y = Math.ceil(TIMELINE_START / step) * step; y <= TIMELINE_END; y += step) out.push(y);
    return out;
  }, [px]);

  const eventsPlaced = useMemo(() => placeEvents(EVENTS, (y) => PAD + (y - TIMELINE_START) * px, EVENT_ROWS), [px]);

  const kindNote = (s: PersonSpan | null | undefined) =>
    s && s.kind !== "full" ? t(`history.kind_${s.kind}`) : null;

  // 手机上弹层打开时把长卷滚到顶栏下方：弹层压住屏幕下半，长卷要在它上面看得见
  const sheetOpen = !!(tour || selEvent || selRiver >= 0);
  const sheetKey = tour ? `t:${tour.id}` : selEvent ? `e:${selEvent.id}` : selRiver >= 0 ? `r:${selRiver}` : "";
  useEffect(() => {
    if (!phone || !sheetKey || scrollFull) return; // 全屏长卷已经在最上面，页面不滚
    const el = scrollRef.current;
    if (!el) return;
    const headerH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--fj-header-h")) || 56;
    window.scrollTo({ top: window.scrollY + el.getBoundingClientRect().top - headerH - 6 });
    // data：深链打开时长卷要等数据到了才画出来，那时再滚一次
  }, [phone, sheetKey, data, scrollFull]);

  return (
    <div className={`history-page${selected && !narrow ? " history-page--card" : ""}${phone && sheetOpen ? " history-page--sheet" : ""}${fullscreen && data ? " history-page--fs" : ""}${scrollFull ? ` history-page--scrollfs${sheetOpen ? " history-page--panel" : ""}` : ""}`}>
      <Helmet>
        <title>{`${t("history.title")} - ${t("app.name")}`}</title>
        <meta name="description" content={t("history.meta_desc")} />
      </Helmet>

      <header className="history-head">
        <div>
          <h1 className="history-title">{t("history.title")}</h1>
          <p className="history-sub">{t("history.subtitle", { n: data?.people.length ?? 300 })}</p>
        </div>
        <nav className="history-views" aria-label={t("history.views")}>
          <span className="history-view history-view--on">{t("history.view_timeline")}</span>
          <Link className="history-view" to="/kg">
            {t("history.view_graph")}
          </Link>
        </nav>
      </header>

      <div className="history-tools">
        <AutoComplete
          className="history-search"
          options={options}
          value={search}
          onChange={setSearch}
          onSelect={(v: string) => pickSearch(v, "search")}
          placeholder={t("history.search_placeholder")}
          aria-label={t("history.search_placeholder")}
          allowClear
        />
        <div className="history-tools-row">
        <Segmented
          value={byYear ? "time" : "school"}
          onChange={(v) => {
            setParam("v", v === "time" ? "time" : null);
            track("history_view", { view: String(v) });
          }}
          options={[
            { label: t("history.view_by_school"), value: "school" },
            { label: t("history.view_by_year"), value: "time" },
          ]}
        />
        <Segmented
          value={onlyTr ? "tr" : "all"}
          onChange={(v) => setOnlyTr(v === "tr")}
          options={[
            { label: t("history.filter_all"), value: "all" },
            { label: t("history.filter_translators"), value: "tr" },
          ]}
        />
        <Button
          size="small"
          type={playing ? "primary" : "default"}
          icon={playing ? <PauseOutlined /> : <CaretRightOutlined />}
          onClick={togglePlay}
          aria-pressed={playing}
        >
          {playing ? t("history.pause") : tour ? t("history.play_tour") : t("history.play_years")}
        </Button>
        {!scrollFull && (
          <Button size="small" onClick={() => { setMapOpen(!showMap); track("history_map_toggle", { open: String(!showMap) }); }}>
            {showMap ? t("history.map_hide") : t("history.map_show")}
          </Button>
        )}
        {!scrollFull && (
          <Button size="small" className="history-fs-enter-toolbar" icon={<FullscreenOutlined />} onClick={() => setScrollFull(true, "toolbar")}>
            {t("history.scrollfs_enter")}
          </Button>
        )}
        {/* 手机默认收起地图、看不到地图右上角的全屏钮：工具栏也给一个入口 */}
        <Button size="small" className="history-fs-enter-toolbar" icon={<FullscreenOutlined />} onClick={() => setFullscreen(true, "toolbar")}>
          {t("history.fs_enter")}
        </Button>
        <span className="history-zoom">
          <Tooltip title={t("history.zoom_out")}>
            <Button size="small" icon={<MinusOutlined />} aria-label={t("history.zoom_out")} disabled={zoom === 0} onClick={() => setZoom((z) => Math.max(0, z - 1))} />
          </Tooltip>
          <Tooltip title={t("history.zoom_in")}>
            <Button size="small" icon={<PlusOutlined />} aria-label={t("history.zoom_in")} disabled={zoom === ZOOMS.length - 1} onClick={() => setZoom((z) => Math.min(ZOOMS.length - 1, z + 1))} />
          </Tooltip>
        </span>
        {scrollFull && (
          <Tooltip title={phone ? null : t("history.fs_exit_tip")}>
            <Button size="small" type="primary" className="history-scrollfs-exit" icon={<FullscreenExitOutlined />} onClick={() => setScrollFull(false, "button")}>
              {t("history.fs_exit")}
            </Button>
          </Tooltip>
        )}
        </div>
      </div>

      <div className="history-tours" role="group" aria-label={t("history.tours")}>
        <span className="history-tours-k">{t("history.tours")}</span>
        {TOUR_GROUPS.map((g) => (
          <span key={g} className={TOUR_GROUPS.length > 1 ? "history-tours-group" : "history-tours-row"}>
            {TOUR_GROUPS.length > 1 && <span className="history-tours-gname">{t(`history.tours_${g}`)}</span>}
            {TOUR_BUTTONS.filter((x) => x.group === g).map((x) => {
              // 禅宗按钮：在禅宗任何一支里都算选中
              const on = !!tour && (tour.id === x.id || (!!x.family && tour.family === x.family));
              return (
                <button
                  key={x.id}
                  type="button"
                  className={`history-chip${on ? " history-chip--on" : ""}`}
                  aria-pressed={on}
                  title={L(x.family ? TOURS.filter((y) => y.family === x.family).map((y) => y.branch ?? y.title).join("、") : x.title)}
                  onClick={() => startTour(on ? null : x.id)}
                >
                  {L(x.short ?? x.title)}
                </button>
              );
            })}
          </span>
        ))}
      </div>

      {tour && step ? (
        <div className="history-tour-panel" role="status">
          <div className="history-tour-head">
            <strong>{L(tourFamilyRoot ? `${tourFamilyRoot.short ?? ""} · ${tour.branch ?? tour.title}` : tour.title)}</strong>
            <span className="history-tour-intro">{L(tour.intro)}</span>
            <button type="button" className="history-chip history-chip--clear" onClick={() => startTour(null)}>
              {t("history.tour_exit")}
            </button>
          </div>
          {tourFamily.length > 1 && (
            <div className="history-tour-branches" role="group" aria-label={t("history.tour_branches")}>
              <span className="history-tour-branches-k">{t("history.tour_branches")}</span>
              {tourFamily.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  className={`history-chip${x.id === tour.id ? " history-chip--on" : ""}`}
                  aria-pressed={x.id === tour.id}
                  onClick={() => x.id !== tour.id && startTour(x.id)}
                >
                  {L(x.branch ?? x.title)}
                </button>
              ))}
            </div>
          )}
          <div className="history-tour-step">
            {/* 换站按钮跟在站数后面：原先在最右端，宽屏上离说明隔着一整屏，电脑上 28 人开导览只有 2 人点过（2027-01-02） */}
            <span className="history-tour-count">{t("history.tour_step", { k: stepIdx + 1, n: tour.steps.length })}</span>
            <span className="history-tour-nav">
              <Button size="small" disabled={stepIdx === 0} onClick={() => goStep(stepIdx - 1)}>
                {t("history.tour_prev")}
              </Button>
              <Button size="small" type="primary" disabled={stepIdx === tour.steps.length - 1} onClick={() => goStep(stepIdx + 1)}>
                {t("history.tour_next")}
              </Button>
            </span>
            <button type="button" className="history-tour-name" onClick={() => openPerson(step.id, "tour")}>
              {L(byId.get(step.id)?.n ?? "")}
            </button>
            <span className="history-tour-years">{byId.get(step.id) ? formatYears(byId.get(step.id)!, t("history.approx")) : ""}</span>
            <span className="history-tour-text">{L(step.t)}</span>
          </div>
        </div>
      ) : (
      <>
      {selEvent && (
        <div className="history-event-panel" role="status">
          <div className="history-tour-head">
            <strong>
              {t("history.event_year", { y: `${selEvent.approx ? t("history.approx") : ""}${selEvent.y}` })} · {L(dynastyAt(selEvent.y)?.name ?? "")} · {L(selEvent.s)}
            </strong>
            <span className="history-tour-intro">{L(selEvent.t)}</span>
            <span className="history-tour-nav">
              <Button size="small" disabled={EVENTS[0].id === selEvent.id} onClick={() => selectEvent(EVENTS[EVENTS.indexOf(selEvent) - 1]?.id ?? null, "prev")}>
                {t("history.event_prev")}
              </Button>
              <Button size="small" disabled={EVENTS[EVENTS.length - 1].id === selEvent.id} onClick={() => selectEvent(EVENTS[EVENTS.indexOf(selEvent) + 1]?.id ?? null, "next")}>
                {t("history.event_next")}
              </Button>
              <HistoryShareButton
                heading={`${t("history.title")} · ${t("history.event_year", { y: `${selEvent.approx ? t("history.approx") : ""}${selEvent.y}` })} · ${L(selEvent.s)}`}
                text={clipText(L(selEvent.q.split("｜")[0]), 140)}
                source={selEvent.refs[0] ? t("history.event_ref", { src: L(selEvent.refs[0].src), juan: selEvent.refs[0].juan }) : ""}
                url={`${window.location.origin}/history?e=${selEvent.id}`}
                fileName={`fojin-history-${selEvent.id}.png`}
                onShare={(step) => track("history_share", { kind: "event", step })}
              />
              <button type="button" className="history-chip history-chip--clear" onClick={() => selectEvent(null, "close")} aria-label={t("history.event_close")}>
                ×
              </button>
            </span>
          </div>
          <blockquote className="history-event-quote">
            {selEvent.q.split("｜").map((q) => (
              <span key={q}>「{innerQuotes(L(q))}」</span>
            ))}
          </blockquote>
          <div className="history-event-refs">
            <span className="history-tour-branches-k">{t("history.event_sources")}</span>
            {selEvent.refs.map((r) => (
              <Link key={r.lh} to={r.u} onClick={() => track("history_link", { kind: "event" })}>
                {t("history.event_ref", { src: L(r.src), juan: r.juan })}
                <span className="history-card-cid">{r.lh}</span>
              </Link>
            ))}
            {selEvent.note && <span className="history-event-note">{L(selEvent.note)}</span>}
          </div>
        </div>
      )}
      {!selEvent && selRiver >= 0 && trData && (
        <RiverPanel
          items={river[selRiver]}
          start={TIMELINE_START + selRiver * RIVER_BIN}
          cbeta={trData.cbeta}
          prev={nearestBin(river, selRiver, -1)}
          next={nearestBin(river, selRiver, 1)}
          onGo={(i) => selectRiver(i, "nav")}
          onClose={() => selectRiver(null, "close")}
          L={L}
        />
      )}
      {/* 全屏长卷里没选年份时不占这一行提示 */}
      {!(scrollFull && cursor === null) && (
      <div className="history-cursor-bar" role="status">
        {cursor === null ? (
          <span className="history-hint">{t("history.cursor_prompt")}</span>
        ) : (
          <>
            <strong>{t("history.cursor", { y: cursor, d: L(dynastyAt(cursor)?.name ?? ""), n: alive.length })}</strong>
            <button type="button" className="history-chip history-chip--clear" onClick={() => setParam("y", null)} aria-label={t("history.clear_cursor")}>
              ×
            </button>
            <span className="history-alive">
              {alive.length === 0
                ? t("history.cursor_none")
                : alive.slice(0, 40).map((p) => (
                    <button key={p.id} type="button" className="history-chip" onClick={() => openPerson(p.id, "cursor")}>
                      {L(p.n)}
                    </button>
                  ))}
            </span>
          </>
        )}
      </div>
      )}
      </>
      )}

      {isLoading ? (
        <div className="history-loading"><Spin /></div>
      ) : isError || !data ? (
        <Empty description={t("history.load_error")} />
      ) : (
        <div className={`history-main${showMap && !scrollFull ? " history-main--map" : ""}`}>
        <div className="history-scroll-wrap">
        {cursor !== null && aliveAbove.length > 0 && (
          <button
            type="button"
            className="history-alive-hint history-alive-hint--up"
            // 表头下第一行留给吸顶的泳道名
            style={{ top: TOP + 24 }}
            onClick={() => scrollToRow(Math.max(...aliveAbove))}
          >
            {t("history.alive_above", { n: aliveAbove.length })}
          </button>
        )}
        {cursor !== null && aliveBelow.length > 0 && (
          <button type="button" className="history-alive-hint history-alive-hint--down" onClick={() => scrollToRow(Math.min(...aliveBelow))}>
            {t("history.alive_below", { n: aliveBelow.length })}
          </button>
        )}
        <div className="history-scroll" ref={scrollRef}>
          <div className="history-canvas" style={{ width, height }} onClick={onCanvasClick}>
            {ticks.map((y) => (
              <div key={y} className="history-tick" style={{ left: xOf(y) }} />
            ))}
            {/* 刻度、朝代、译经长河：纵向滚动时吸顶，横向跟着长卷走 */}
            <div className="history-header" style={{ width, height: TOP - 6 }}>
              {ticks.map((y) => (
                <span key={y} className="history-tick-label" style={{ left: xOf(y) }}>
                  {y}
                </span>
              ))}
              {BANDS.map((b) => (
                <button
                  key={`${b.name}-${b.from}`}
                  type="button"
                  className={`history-band history-band--${b.row}`}
                  style={{ left: xOf(b.from), width: (b.to - b.from) * px, top: AXIS_H + b.row * BAND_H }}
                  title={t("history.band_jump", { d: L(b.name), a: b.from, b: b.to })}
                  aria-label={t("history.band_jump", { d: L(b.name), a: b.from, b: b.to })}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpToBand(b);
                  }}
                >
                  {(b.to - b.from) * px > L(b.name).length * 12 + 6 ? <span>{L(b.name)}</span> : ""}
                </button>
              ))}
              <div className="history-events" style={{ top: AXIS_H + BAND_H * 2 + 2, height: EVENT_H }}>
                <span className="history-river-label">{t("history.events")}</span>
                {eventsPlaced.map(({ ev, row, label }) => (
                  <button
                    key={ev.id}
                    type="button"
                    aria-label={L(ev.s)}
                    className={`history-evt${label === "right" ? "" : ` history-evt--${label}`}${selEvent?.id === ev.id ? " is-on" : ""}`}
                    // 名字翻到左边的：右端（菱形）对准那一年
                    style={label === "left" ? { right: width - xOf(ev.y) - 7, top: row * EVENT_ROW_H } : { left: xOf(ev.y) - 5, top: row * EVENT_ROW_H }}
                    title={`${ev.approx ? t("history.approx") : ""}${ev.y} · ${L(ev.s)}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectEvent(ev.id, "marker");
                    }}
                  >
                    <i aria-hidden />
                    {label !== "compact" && L(ev.s)}
                  </button>
                ))}
              </div>
              <div className="history-river" style={{ top: AXIS_H + BAND_H * 2 + EVENT_H + 4, height: RIVER_H }} title={t("history.river_hint")}>
                <span className="history-river-label">{t("history.river")}</span>
                {river.map((b, i) =>
                  b.length > 0 ? (
                    <button
                      key={i}
                      type="button"
                      className={`history-river-bar${i === selRiver ? " is-on" : ""}`}
                      aria-label={t("history.river_decade", { a: TIMELINE_START + i * RIVER_BIN, b: TIMELINE_START + i * RIVER_BIN + RIVER_BIN - 1, d: L(dynastyAt(TIMELINE_START + i * RIVER_BIN + 5)?.name ?? ""), n: b.length })}
                      title={`${TIMELINE_START + i * RIVER_BIN}–${TIMELINE_START + i * RIVER_BIN + RIVER_BIN - 1} · ${b.length}`}
                      style={{ left: xOf(TIMELINE_START + i * RIVER_BIN), width: Math.max(2, RIVER_BIN * px - 1), height: Math.max(3, (b.length / riverMax) * (RIVER_H - 4)) }}
                      onClick={(e) => {
                        e.stopPropagation();
                        selectRiver(i === selRiver ? null : i, "bar");
                      }}
                    />
                  ) : null,
                )}
              </div>
            </div>
            {lanes.map((l, i) => (
              <div
                key={l.key}
                className={`history-lane${i % 2 ? " history-lane--alt" : ""}`}
                style={{ top: TOP + l.firstRow * ROW_H, height: l.rows * ROW_H, width }}
              />
            ))}
            {cursor !== null && <div className="history-cursor" style={{ left: xOf(cursor), height }} />}
            {tour && !selected && <TourPath steps={tour.steps} current={step?.id ?? ""} placedById={placedById} xOf={xOf} width={width} height={height} />}
            {selected && (
              <LineageLines
                selectedId={selected.id}
                related={[...selected.te.map((id) => [id, "te"] as const), ...selected.st.map((id) => [id, "st"] as const)]}
                placedById={placedById}
                xOf={xOf}
                width={width}
                height={height}
              />
            )}
            {placed.map(({ person: p, span, row }) => {
              // 深链到某人、导览时要滚到下面的行，一次画全
              if (row >= FIRST_ROWS && !allRowsReady && !selectedId && !tour) return null;
              const left = xOf(span.start);
              const w = Math.max(3, (span.end - span.start) * px);
              const inside = w >= p.n.length * CHAR_PX + 10;
              const cls = [
                "history-bar",
                `history-bar--${span.kind}`,
                { translator: "history-bar--tr", monk: "history-bar--monk", nun: "history-bar--monk", lay: "history-bar--lay" }[personRole(p)],
                selectedId === p.id ? "is-selected" : "",
                related.has(p.id) ? "is-related" : "",
                selected && selectedId !== p.id && !related.has(p.id) ? "is-dim" : "",
                !selected && tour && !tourOrder.has(p.id) && !familyIds.has(p.id) ? "is-dim" : "",
                !selected && tour && !tourOrder.has(p.id) && familyIds.has(p.id) ? "is-family" : "",
                !selected && tour && tourOrder.has(p.id) ? "is-tour" : "",
                !selected && step?.id === p.id ? "is-tour-current" : "",
              ].join(" ");
              return (
                <button
                  key={p.id}
                  type="button"
                  data-pid={p.id}
                  className={cls}
                  style={{ left, top: TOP + row * ROW_H, width: w }}
                  title={`${L(p.n)} ${formatYears(p, t("history.approx")) || t("history.years_unknown")} · ${L(p.dy)}`}
                  onClick={() => openPerson(p.id, "bar")}
                >
                  {!selected && tourOrder.has(p.id) && <span className="history-tour-num">{(tourOrder.get(p.id) ?? 0) + 1}</span>}
                  <span className={inside ? "history-bar-name" : "history-bar-name history-bar-name--out"} style={inside ? undefined : { left: w + 4 }}>
                    {L(p.n)}
                  </span>
                </button>
              );
            })}
            {/* 泳道名单独一层，压在人物条上面：往下滚时停在表头下方（禅宗一道有四十多行，滚到中间原先看不出是哪一宗） */}
            {(lanes.length ? lanes : [{ key: "", firstRow: 0, rows, count: 0 }]).map((l) => {
              const hint = hintByLane.get(l.key);
              const inLane = cursor === null ? 0 : aliveRows.filter((r) => r >= l.firstRow && r < l.firstRow + l.rows).length;
              if (!l.key && !hint) return null;
              return (
                <div key={l.key} className="history-lane-over" style={{ top: TOP + l.firstRow * ROW_H, height: l.rows * ROW_H, width }}>
                  <span className={l.key ? "history-lane-label" : "history-lane-label history-lane-label--bare"} style={{ top: TOP - 5 }}>
                    {l.key && t(`history.school.${SCHOOL_KEY[l.key] ?? "other"}`)}
                    {l.key && <small>{l.count}</small>}
                    {l.key && inLane > 0 && <small className="history-lane-alive">{t("history.lane_alive", { n: inLane })}</small>}
                    {hint && (
                      <button
                        type="button"
                        className="history-lane-hint"
                        onClick={(e) => {
                          e.stopPropagation();
                          jumpToHint(hint, e.detail === 0);
                        }}
                      >
                        {t(`history.look_${hint.side}`, { n: L(byId.get(hint.id)?.n ?? "") })}
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
        </div>
        {/* 全屏时地图搬到全屏层里，这里不再挂第二张（省一个 WebGL 上下文） */}
        {showMap && !fullscreen && !scrollFull && (
          <aside className="history-map" aria-label={t("history.map_title")}>
            <div className="history-map-caption">{mapModel.caption}</div>
            <Tooltip title={t("history.fs_enter_tip")} placement="left">
              <button type="button" className="history-fs-enter" aria-label={t("history.fs_enter_tip")} onClick={() => setFullscreen(true, "button")}>
                <FullscreenOutlined />
              </button>
            </Tooltip>
            {sideMapReady ? (
            <Suspense fallback={<div className="history-loading"><Spin /></div>}>
              <HistoryMap
                points={mapModel.points}
                edges={mapModel.edges}
                focus={mapModel.focus}
                dark={dark}
                traditional={scriptForLanguage(lang) === "traditional"}
                onPick={(id) => openPerson(id, "map")}
                onPickStop={(i) => pickStop(i, "map")}
                attribution={t("history.map_attribution")}
                overlay={!tour && !selected && cursor !== null ? `${cursor} · ${L(dynastyAt(cursor)?.name ?? "")}` : null}
              />
            </Suspense>
            ) : (
              <div className="history-loading"><Spin /></div>
            )}
          </aside>
        )}
        </div>
      )}

      <p className="history-legend">
        <span><i className="history-swatch history-bar--tr" />{t("history.legend_translator")}</span>
        <span><i className="history-swatch history-bar--monk" />{t("history.legend_monk")}</span>
        <span><i className="history-swatch history-bar--lay" />{t("history.legend_lay")}</span>
        <span><i className="history-swatch history-swatch--approx" />{t("history.legend_approx")}</span>
      </p>
      <p className="history-attrib">
        {t("history.attribution_before")}
        <a href="https://authority.dila.edu.tw/person/" target="_blank" rel="noopener noreferrer">
          {t("history.attribution_source")}
        </a>
        {t("history.attribution_after")}
        <a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener noreferrer">CC BY-SA 3.0</a>
        {t("history.attribution_end")}
      </p>

      {fullscreen && data && (
        <HistoryFullscreen
          map={
            <Suspense fallback={<div className="history-loading"><Spin /></div>}>
              <HistoryMap
                points={mapModel.points}
                edges={mapModel.edges}
                focus={mapModel.focus}
                dark={dark}
                traditional={scriptForLanguage(lang) === "traditional"}
                onPick={(id) => openPerson(id, "fs-map")}
                onPickStop={(i) => pickStop(i, "map")}
                attribution={t("history.map_attribution")}
                // 全屏画面够大：默认看到天竺、西域（13% 高僧的籍贯在中国本部之外）
                extent="silkroad"
                // 人物卡开着时（宽屏右侧 440px 浮动卡 / 手机底部 62vh 抽屉），取景避开它
                padRight={selected && !fsPhone ? 460 : 0}
                padBottom={selected && fsPhone ? Math.round(window.innerHeight * 0.62) : 0}
              />
            </Suspense>
          }
          caption={mapModel.caption}
          cursor={cursor}
          alive={alive.map((p) => ({ id: p.id, name: L(p.n) }))}
          onPickPerson={openPerson}
          onYear={goYear}
          playing={playing}
          onTogglePlay={togglePlay}
          speed={speed}
          onSpeed={setSpeed}
          search={search}
          searchOptions={options}
          onSearch={setSearch}
          onSearchSelect={(v) => pickSearch(v, "fs-search")}
          notice={
            tour && step ? (
              <>
                <strong>{L(tourFamilyRoot ? `${tourFamilyRoot.short ?? ""} · ${tour.branch ?? tour.title}` : tour.title)}</strong>
                {" · "}
                {t("history.tour_step", { k: stepIdx + 1, n: tour.steps.length })}
                {" · "}
                <button type="button" className="history-tour-name" onClick={() => openPerson(step.id, "fs-tour")}>
                  {L(byId.get(step.id)?.n ?? "")}
                </button>
                <div>{L(step.t)}</div>
                <div className="history-fs-notice-actions">
                  <Button size="small" disabled={stepIdx === 0} onClick={() => goStep(stepIdx - 1)}>
                    {t("history.tour_prev")}
                  </Button>
                  <Button size="small" type="primary" disabled={stepIdx === tour.steps.length - 1} onClick={() => goStep(stepIdx + 1)}>
                    {t("history.tour_next")}
                  </Button>
                  <Button size="small" onClick={() => startTour(null)}>
                    {t("history.tour_exit")}
                  </Button>
                </div>
              </>
            ) : selEvent ? (
              <>
                <strong>
                  {t("history.event_year", { y: `${selEvent.approx ? t("history.approx") : ""}${selEvent.y}` })} · {L(selEvent.s)}
                </strong>
                <div>{L(selEvent.t)}</div>
                <blockquote className="history-fs-quote">「{innerQuotes(clipText(L(selEvent.q.split("｜")[0]), 90))}」</blockquote>
                <div className="history-fs-notice-actions">
                  <Button size="small" onClick={() => setFullscreen(false, "event")}>
                    {t("history.fs_event_more")}
                  </Button>
                  <Button size="small" autoInsertSpace={false} onClick={() => selectEvent(null, "close")}>
                    {t("history.event_close")}
                  </Button>
                </div>
              </>
            ) : null
          }
          legend={<HistoryMapLegend />}
          onExit={() => setFullscreen(false, "button")}
          phone={fsPhone}
          L={L}
        />
      )}

      <Drawer
        open={!!selected}
        onClose={() => setParam("p", null)}
        // 全屏地图里：宽屏是右侧浮动卡片（不压住底部时间轴，见 historyFullscreen.css），手机是底部抽屉
        {...(fullscreen ? { rootClassName: "history-fs-drawer", placement: fsPhone ? ("bottom" as const) : ("right" as const), height: "62vh" } : {})}
        width="min(440px, 100vw)"
        // 不加遮罩：卡片开着时长卷仍可见、可点（看师承连线、换人）
        mask={false}
        title={selected ? L(selected.n) : ""}
        destroyOnHidden
      >
        {selected && (
          <PersonCard
            p={selected}
            span={spans.get(selected.id) ?? null}
            byId={byId}
            L={L}
            kindNote={kindNote(spans.get(selected.id))}
            onOpen={(id) => openPerson(id, "lineage")}
            journey={journey}
            jTrack={jEntry?.own ? { kind: trackKind, own: jEntry.own.b, bio: jEntry.b, onChange: pickTrack } : undefined}
            places={jData?.places ?? undefined}
            activeStop={activeStop}
            onStop={(i) => pickStop(i, "card")}
            onOpenFromPlace={(id) => openPerson(id, "place")}
            meets={selected ? jData?.meets?.[selected.id] : undefined}
            mapSlot={
              // 手机上人物卡铺满全屏、长卷旁的地图默认收起，行迹「点一站在地图上看」看不到：卡片里嵌一张小地图（11-29 实测）
              // 全屏长卷没有侧栏地图，同样嵌在卡片里
              mapInCard ? (
                <div className="history-journey-map">
                  <Suspense fallback={<div className="history-loading"><Spin /></div>}>
                    <HistoryMap
                      points={mapModel.points}
                      edges={mapModel.edges}
                      focus={mapModel.focus}
                      dark={dark}
                      traditional={scriptForLanguage(lang) === "traditional"}
                      onPick={(id) => openPerson(id, "map")}
                      onPickStop={(i) => pickStop(i, "map")}
                      compactAttribution
                      attribution={t("history.map_attribution")}
                    />
                  </Suspense>
                </div>
              ) : null
            }
          />
        )}
      </Drawer>
    </div>
  );
}

/**
 * 译经长河点开的一格：这十年开元录记下译出的经，逐部给读经链接和夹注原文。
 * 佛津阅读页不显示夹注（11-27 生产实测：开元录卷4 只见经名卷数），出处链到 CBETA Online 那一行。
 */
function RiverPanel({
  items,
  start,
  cbeta,
  prev,
  next,
  onGo,
  onClose,
  L,
}: {
  items: TranslationItem[];
  start: number;
  cbeta: string;
  prev: number;
  next: number;
  onGo: (i: number) => void;
  onClose: () => void;
  L: (s: string) => string;
}) {
  const { t } = useTranslation();
  return (
    <div className="history-event-panel history-river-panel" role="status">
      <div className="history-tour-head">
        <strong>{t("history.river_decade", { a: start, b: start + RIVER_BIN - 1, d: L(dynastyAt(start + 5)?.name ?? ""), n: items.length })}</strong>
        <span className="history-tour-intro">{t("history.river_intro")}</span>
        <span className="history-tour-nav">
          <Button size="small" disabled={prev < 0} onClick={() => onGo(prev)}>
            {t("history.river_prev")}
          </Button>
          <Button size="small" disabled={next < 0} onClick={() => onGo(next)}>
            {t("history.river_next")}
          </Button>
          <button type="button" className="history-chip history-chip--clear" onClick={onClose} aria-label={t("history.river_close")}>
            ×
          </button>
        </span>
      </div>
      <ol className="history-river-list">
        {items.map((x) => (
          <li key={`${x.lh}-${x.t}`}>
            <span className="history-river-y">{x.y}</span>
            {x.tid ? (
              <Link to={`/texts/${x.tid}/read`} onClick={() => track("history_link", { kind: "river_text" })}>
                《{L(x.t)}》
              </Link>
            ) : (
              <span>《{L(x.t)}》</span>
            )}
            <span className="history-river-j">{L(x.j)}</span>
            <span className="history-river-w">{L(x.w)}</span>
            <span className="history-river-src">
              「{innerQuotes(L(x.h))}」
              <a
                href={`https://cbetaonline.dila.edu.tw/zh/${cbeta}_p${x.lh}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => track("history_link", { kind: "river_src" })}
              >
                {t("history.river_src", { juan: x.ju })} ↗
              </a>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function PersonCard({
  p,
  span,
  byId,
  L,
  kindNote,
  onOpen,
  journey,
  jTrack,
  places,
  activeStop,
  onStop,
  onOpenFromPlace,
  mapSlot = null,
  meets,
}: {
  p: HistoryPerson;
  span: PersonSpan | null;
  byId: Map<string, HistoryPerson>;
  L: (s: string) => string;
  kindNote: string | null;
  onOpen: (id: string) => void;
  journey?: Journey;
  jTrack?: JourneyTrack;
  places?: Record<string, PlaceVisits>;
  activeStop: number | null;
  onStop: (i: number) => void;
  onOpenFromPlace: (id: string) => void;
  /** 手机上嵌在行迹上方的小地图 */
  mapSlot?: ReactNode;
  meets?: Meet[];
}) {
  const { t } = useTranslation();
  const years = formatYears(p, t("history.approx"));
  const role = t(`history.role_${personRole(p)}`);
  const people = (ids: string[]) =>
    ids
      .map((id) => byId.get(id))
      .filter((x): x is HistoryPerson => !!x)
      .map((x) => (
        <button key={x.id} type="button" className="history-chip" onClick={() => onOpen(x.id)}>
          {L(x.n)}
        </button>
      ));
  return (
    <div className="history-card">
      <p className="history-card-meta">
        {[...new Set([L(p.dy), years || t("history.years_unknown"), role, t(`history.school.${SCHOOL_KEY[p.sc] ?? "other"}`)])].filter(Boolean).join(" · ")}
        {span && span.kind !== "full" && kindNote && <span className="history-card-note">{kindNote}</span>}
      </p>
      {(p.dn !== p.n || p.alt.length > 0) && (
        <p className="history-card-alt">
          {t("history.alt_names")}
          {[p.dn !== p.n ? p.dn : null, ...p.alt].filter(Boolean).slice(0, 6).map((n) => L(n as string)).join("、")}
        </p>
      )}
      {p.bio && <p className="history-card-bio">{L(p.bio)}</p>}
      <div className="history-card-share">
        <HistoryShareButton
          heading={`${t("history.title")} · ${L(p.n)}${years ? `（${years}）` : ""}`}
          text={clipText(L(p.bio || p.n), 150)}
          source={t("history.card_source_person")}
          url={`${window.location.origin}/history?p=${p.id}`}
          fileName={`fojin-history-${p.id}.png`}
          onShare={(step) => track("history_share", { kind: "person", step })}
        />
      </div>

      {(p.te.length > 0 || p.st.length > 0) && (
        <section>
          {p.te.length > 0 && (
            <div className="history-card-row">
              <span className="history-card-k">{t("history.teachers")}</span>
              {people(p.te)}
            </div>
          )}
          {p.st.length > 0 && (
            <div className="history-card-row">
              <span className="history-card-k">{t("history.students")}</span>
              {people(p.st)}
            </div>
          )}
        </section>
      )}

      {journey && (
        <JourneyList
          p={p}
          mapSlot={mapSlot}
          journey={journey}
          track={jTrack}
          places={places}
          byId={byId}
          L={L}
          activeStop={activeStop}
          onStop={onStop}
          onOpenPerson={onOpenFromPlace}
        />
      )}

      {meets && meets.length > 0 && (
        <section className="history-meets">
          <h4>{t("history.meets_title")}</h4>
          <ul>
            {meets
              .filter((m) => byId.has(m.p))
              .map((m, i) => (
                <li key={`${m.p}-${m.pl}-${i}`}>
                  <button type="button" className="history-chip" onClick={() => onOpenFromPlace(m.p)}>
                    {L(byId.get(m.p)!.n)}
                  </button>
                  <span className="history-meets-at">
                    {L(m.n)}
                    {m.y !== undefined && ` · ${t("history.journey_year", { y: m.y })}`}
                  </span>
                  <p className="history-journey-q">
                    「{innerQuotes(L(m.q))}」
                    <Link to={m.u} onClick={() => track("history_link", { kind: "meet" })}>
                      {t("history.journey_read")}
                    </Link>
                  </p>
                </li>
              ))}
          </ul>
        </section>
      )}

      {(p.bios.length > 0 || p.men.length > 0) && (
        <section>
          <h4>{p.bios.length > 0 ? t("history.bios") : t("history.mentions")}</h4>
          <ul className="history-card-links">
            {(p.bios.length > 0 ? p.bios : p.men).map((b) => (
              <li key={b.u}>
                <Link to={b.u} onClick={() => track("history_link", { kind: p.bios.length ? "bio" : "mention" })}>
                  {L(b.t)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {p.works.length > 0 && (
        <section>
          <h4>{t("history.works")}</h4>
          <ul className="history-card-links history-card-links--works">
            {p.works.map((w) => (
              <li key={w.u}>
                <Link to={w.u} onClick={() => track("history_link", { kind: "work" })}>
                  {L(w.t)}
                </Link>
                <span className="history-card-cid">{w.c}</span>
              </li>
            ))}
          </ul>
          {p.wn > p.works.length && <p className="history-card-more">{t("history.works_more", { n: p.wn, m: p.works.length })}</p>}
        </section>
      )}

      <p className="history-card-src">
        {t("history.bio_source")}
        <a href={`https://authority.dila.edu.tw/person/search.php?aid=${p.id}`} target="_blank" rel="noopener noreferrer">
          {t("history.dila_link")}
        </a>
        {" · "}
        {/* 可被搜索引擎收录的独立页（服务端整页渲染，app/api/seo_history_people.py） */}
        <a href={`/history/people/${p.id}`} onClick={() => track("history_link", { kind: "person_page" })}>
          {t("history.person_page")}
        </a>
      </p>
    </div>
  );
}

/**
 * 本传行迹（借鉴「江山时序」的点人溯事）：按本传原文先后列出到过的地方，每站附原文一句、点「原文」到阅读页那一行；
 * 同一地点佛津还收了谁到过，列在下面（点地溯源），点名字换人。
 * 数据：DILA 高僧传 TEI 的人—地关系点，引文从佛津经文库按行号切出（backend/scripts/build_history_journeys.py）。
 */
interface JourneyTrack {
  kind: "own" | "bio";
  own: string;
  bio: string;
  onChange: (t: "own" | "bio") => void;
}

function JourneyList({
  p,
  mapSlot,
  journey,
  track: trk,
  places,
  byId,
  L,
  activeStop,
  onStop,
  onOpenPerson,
}: {
  p: HistoryPerson;
  mapSlot?: ReactNode;
  journey: Journey;
  track?: JourneyTrack;
  places?: Record<string, PlaceVisits>;
  byId: Map<string, HistoryPerson>;
  L: (s: string) => string;
  activeStop: number | null;
  onStop: (i: number) => void;
  onOpenPerson: (id: string) => void;
}) {
  const { t } = useTranslation();
  const own = trk?.kind === "own";
  const listRef = useRef<HTMLOListElement>(null);
  // 从地图上点了某站：把卡片里那一站滚进视野
  useEffect(() => {
    if (activeStop === null) return;
    listRef.current?.querySelector(`[data-stop="${activeStop}"]`)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [activeStop]);
  return (
    <section className="history-journey">
      <h4>{t(own ? "history.journey_own_title" : "history.journey_title")}</h4>
      {trk && (
        <div className="history-journey-tabs" role="tablist">
          {(["own", "bio"] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={trk.kind === k} className={trk.kind === k ? "is-on" : undefined} onClick={() => trk.onChange(k)}>
              {t(k === "own" ? "history.journey_tab_own" : "history.journey_tab_bio")}
            </button>
          ))}
        </div>
      )}
      <p className="history-journey-note">
        {t(own ? "history.journey_own_note" : "history.journey_note", { b: L(journey.b) })}
        {own && journey.stops.some((x) => x.sea) && t("history.journey_sea_note")}
      </p>
      {mapSlot}
      <ol ref={listRef}>
        {journey.stops.map((st, i) => {
          const others = (st.pl ? (places?.[st.pl]?.v ?? []) : []).filter((v) => v.p !== p.id && byId.has(v.p)).slice(0, 6);
          return (
            <li key={`${st.pl ?? st.n}-${i}`} data-stop={i} className={i === activeStop ? "is-active" : undefined}>
              <button type="button" className="history-journey-head" onClick={() => onStop(i)} aria-pressed={i === activeStop}>
                <span className="history-journey-n">{i + 1}</span>
                <span className="history-journey-place">{L(st.n)}</span>
                {st.y !== undefined && (
                  <span className="history-journey-y">{t(st.ya ? "history.journey_year_approx" : "history.journey_year", { y: st.y })}</span>
                )}
                {st.gq && <span className="history-journey-gq" title={t("history.journey_geo_uncertain_tip")}>{t("history.journey_geo_uncertain")}</span>}
                {st.burial && <span className="history-journey-burial">{t("history.journey_burial")}</span>}
              </button>
              <p className="history-journey-q">
                「{innerQuotes(L(st.q))}」
                <Link to={st.u} onClick={() => track("history_link", { kind: own ? "pilgrim" : "journey" })}>
                  {t("history.journey_read")}
                </Link>
                {st.x && journey.see && (
                  <Link to={st.x} className="history-journey-see" onClick={() => track("history_link", { kind: "pilgrim_see" })}>
                    {t("history.journey_see", { b: L(journey.see) })}
                  </Link>
                )}
              </p>
              {i === activeStop && others.length > 0 && (
                <div className="history-card-row history-journey-also">
                  <span className="history-card-k">{t("history.journey_also")}</span>
                  {others.map((v) => (
                    <button key={v.p} type="button" className="history-chip" onClick={() => onOpenPerson(v.p)}>
                      {L(byId.get(v.p)!.n)}
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {own ? (
        <p className="history-card-src">{t("history.journey_own_source")}</p>
      ) : (
      <p className="history-card-src">
        {t("history.journey_source_before")}
        <a href="https://github.com/DILA-edu/biographies" target="_blank" rel="noopener noreferrer">
          {t("history.journey_source_link")}
        </a>
        {t("history.journey_source_after")}
      </p>
      )}
    </section>
  );
}

/** 选中一个人时，把他和师、弟子的条子连起来：师在上游用实线，弟子用虚线。 */
function LineageLines({
  selectedId,
  related,
  placedById,
  xOf,
  width,
  height,
}: {
  selectedId: string;
  related: ReadonlyArray<readonly [string, "te" | "st"]>;
  placedById: Map<string, { span: PersonSpan; row: number }>;
  xOf: (year: number) => number;
  width: number;
  height: number;
}) {
  const me = placedById.get(selectedId);
  if (!me) return null;
  const y = (row: number) => TOP + row * ROW_H + 9;
  const x1 = xOf(me.span.start) + 6;
  const y1 = y(me.row);
  return (
    <svg className="history-lineage" width={width} height={height} aria-hidden>
      {related.map(([id, kind]) => {
        const o = placedById.get(id);
        if (!o) return null;
        const x2 = Math.min(Math.max(x1, xOf(o.span.start) + 6), xOf(o.span.end) - 6);
        const y2 = y(o.row);
        const mid = (y1 + y2) / 2;
        return (
          <path
            key={id}
            d={`M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`}
            className={kind === "te" ? "history-lineage-te" : "history-lineage-st"}
          />
        );
      })}
    </svg>
  );
}

/** 导览：按师承把路线上的人连起来——每站连到它的上一站（step.p，缺省为前一站），分叉时自然成树；隔代的画虚线。 */
function TourPath({
  steps,
  current,
  placedById,
  xOf,
  width,
  height,
}: {
  steps: TourStep[];
  current: string;
  placedById: Map<string, { span: PersonSpan; row: number }>;
  xOf: (year: number) => number;
  width: number;
  height: number;
}) {
  const pt = (id: string) => {
    const pl = placedById.get(id);
    return pl ? { x: xOf(pl.span.start) + 8, y: TOP + pl.row * ROW_H + 9 } : null;
  };
  const edges = steps.flatMap((st, i) => {
    if (i === 0) return [];
    const parent = steps[st.p ?? i - 1];
    const a = parent ? pt(parent.id) : null;
    const b = pt(st.id);
    return a && b ? [{ key: `${i}`, a, b, gap: !!st.gap }] : [];
  });
  const cur = pt(current);
  return (
    <svg className="history-lineage history-tour-path" width={width} height={height} aria-hidden>
      {edges.map(({ key, a, b, gap }) => (
        <path key={key} d={`M ${a.x} ${a.y} C ${a.x} ${(a.y + b.y) / 2}, ${b.x} ${(a.y + b.y) / 2}, ${b.x} ${b.y}`} className={gap ? "history-tour-gap" : undefined} />
      ))}
      {cur && <circle cx={cur.x} cy={cur.y} r={13} />}
    </svg>
  );
}
