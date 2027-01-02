/**
 * 佛教史长卷的排布逻辑（纯函数，便于测试）。数据见 public/history-people.json
 * （backend/scripts/build_history_timeline.py 由 DILA 人名规范库生成）。
 */
import { dynastySpan } from "../data/historyDynasties";

export interface HistoryLink {
  t: string;
  u: string;
  lh?: string;
  c?: string;
}

export interface HistoryPerson {
  id: string;
  n: string;
  dn: string;
  alt: string[];
  dy: string;
  /** 宗派泳道（译经 三论 义学 天台 华严 唯识 律 净土 禅 密 其他），见 backend/scripts/history_core_people.tsv */
  sc: string;
  b: [number, number] | null;
  d: [number, number] | null;
  monk: boolean;
  /** 女性（DILA sex=2） */
  f?: boolean;
  /** 比丘尼（名单标记；她们按宗派与僧人同在一道） */
  nun?: boolean;
  tr: boolean;
  bio: string;
  te: string[];
  st: string[];
  bios: HistoryLink[];
  men: HistoryLink[];
  works: HistoryLink[];
  wn: number;
  /** 籍贯 / 葬地 [经度, 纬度, 地名, 可信度]（DILA 地名库） */
  o?: [number, number, string, string];
  bu?: [number, number, string, string];
}

export interface HistoryData {
  source: string;
  source_url: string;
  license: string;
  license_url: string;
  people: HistoryPerson[];
}

/** 在长卷上的位置。kind：生卒俱全 / 只知卒年 / 只知生年 / 据小传里的纪年 / 只知朝代。 */
export interface PersonSpan {
  start: number;
  end: number;
  kind: "full" | "death" | "birth" | "bio" | "dynasty";
  /** 生年或卒年是区间（DILA 记「+0602 ~ +0603」）或推算 → 显示「约」 */
  approx: boolean;
}

/** 只知卒年时往前推多少年画生卒条（虚线起头），只知生年同理。 */
export const ASSUMED_LIFE = 60;

export function personSpan(p: HistoryPerson): PersonSpan | null {
  const approx = !!((p.b && p.b[0] !== p.b[1]) || (p.d && p.d[0] !== p.d[1]));
  if (p.b && p.d) return { start: p.b[0], end: p.d[1], kind: "full", approx };
  if (p.d) return { start: p.d[0] - ASSUMED_LIFE, end: p.d[1], kind: "death", approx: true };
  if (p.b) return { start: p.b[0], end: p.b[1] + ASSUMED_LIFE, kind: "birth", approx: true };
  const dyn = dynastySpan(p.dy);
  // 小传里的纪年（「建和二年（148）」）落在本朝之内的，当作活动年代
  const years = [...p.bio.matchAll(/[（(](\d{2,4})[）)]/g)]
    .map((m) => Number(m[1]))
    .filter((y) => (dyn ? y >= dyn[0] && y <= dyn[1] : y > 0 && y < 2000));
  if (years.length) {
    const lo = Math.min(...years);
    const hi = Math.max(...years);
    return { start: lo - 10, end: Math.max(hi, lo) + 10, kind: "bio", approx: true };
  }
  if (dyn) return { start: dyn[0], end: dyn[1], kind: "dynasty", approx: true };
  return null;
}

/** 某年在世：生卒俱全或只缺一头的按条算；只有朝代的不算（不知道在不在）。 */
export function aliveAt(span: PersonSpan | null, year: number): boolean {
  if (!span || span.kind === "dynasty") return false;
  return year >= span.start && year <= span.end;
}

export interface PlacedPerson {
  person: HistoryPerson;
  span: PersonSpan;
  row: number;
}

/**
 * 贪心分行：按起始年排序，放进第一条「上一个人（连同名字）已经结束」的行。
 * 名字放不进条子、写在右侧时也要占地方：labelPx 返回右侧名字的宽度（放得进条子里就返回 0）。
 */
export function packRows(
  people: HistoryPerson[],
  pxPerYear: number,
  labelPx: (p: HistoryPerson) => number,
  gapPx = 6,
): { placed: PlacedPerson[]; rows: number } {
  const items = people
    .map((person) => ({ person, span: personSpan(person) }))
    .filter((x): x is { person: HistoryPerson; span: PersonSpan } => !!x.span)
    .sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
  const rowEnds: number[] = [];
  const placed: PlacedPerson[] = [];
  // 只知朝代的人条子横跨整个朝代、又不知道确切年代，排在有年份的人下面，免得把主体搅乱
  const dated = items.filter((x) => x.span.kind !== "dynasty");
  const undated = items.filter((x) => x.span.kind === "dynasty");
  let floor = 0;
  for (const it of [...dated, ...undated]) {
    if (it === undated[0]) {
      floor = rowEnds.length;
    }
    const barPx = (it.span.end - it.span.start) * pxPerYear;
    const label = labelPx(it.person);
    const needPx = barPx + (label > 0 ? label + 4 : 0);
    const startPx = it.span.start * pxPerYear;
    let row = rowEnds.findIndex((end, i) => i >= floor && end + gapPx <= startPx);
    if (row === -1) {
      row = rowEnds.length;
      rowEnds.push(0);
    }
    rowEnds[row] = startPx + needPx;
    placed.push({ ...it, row });
  }
  return { placed, rows: rowEnds.length };
}

/** 宗派泳道的先后：译经在最前（佛教入华从译经开始），其余大致按宗派成立先后，「其他」垫底。 */
export const SCHOOL_ORDER = ["译经", "三论", "义学", "天台", "华严", "唯识", "律", "净土", "禅", "密", "其他"]; // i18n-exempt — 数据里的宗派值，显示走 history.school.* 键

/** 宗派值 → 翻译键后缀 */
export const SCHOOL_KEY: Record<string, string> = {
  译经: "translation", // i18n-exempt
  三论: "sanlun", // i18n-exempt
  义学: "yixue", // i18n-exempt
  天台: "tiantai", // i18n-exempt
  华严: "huayan", // i18n-exempt
  唯识: "weishi", // i18n-exempt
  律: "vinaya", // i18n-exempt
  净土: "pureland", // i18n-exempt
  禅: "chan", // i18n-exempt
  密: "esoteric", // i18n-exempt
  其他: "other", // i18n-exempt
};

export interface LaneLayout {
  items: PlacedPerson[];
  /** 每条泳道：标题占 firstRow 那一行，人物从下一行起 */
  lanes: Array<{ key: string; firstRow: number; rows: number; count: number }>;
  rows: number;
}

/**
 * 按宗派分泳道：每条泳道先占一行写名字，再在泳道内贪心分行。groupBy 为 null 时不分泳道（按年代看）。
 */
export function layoutLanes(
  people: HistoryPerson[],
  pxPerYear: number,
  labelPx: (p: HistoryPerson) => number,
  groupBy: ((p: HistoryPerson) => string) | null,
  order: string[] = SCHOOL_ORDER,
): LaneLayout {
  if (!groupBy) {
    const { placed, rows } = packRows(people, pxPerYear, labelPx);
    return { items: placed, lanes: [], rows };
  }
  const groups = new Map<string, HistoryPerson[]>();
  for (const p of people) {
    const k = order.includes(groupBy(p)) ? groupBy(p) : order[order.length - 1];
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const items: PlacedPerson[] = [];
  const lanes: LaneLayout["lanes"] = [];
  let row = 0;
  for (const key of order) {
    const members = groups.get(key);
    if (!members?.length) continue;
    const { placed, rows } = packRows(members, pxPerYear, labelPx);
    lanes.push({ key, firstRow: row, rows: rows + 1, count: placed.length });
    for (const it of placed) items.push({ ...it, row: row + 1 + it.row });
    row += rows + 1;
  }
  return { items, lanes, rows: row };
}

/** 《开元释教录》夹注记下译出年份的一部经（public/history-translations.json，见 backend/scripts/build_history_translations.py） */
export interface TranslationItem {
  /** 公元年（DILA 时间规范库换算） */
  y: number;
  /** 经名、卷数（如「四十卷」） */
  t: string;
  j: string;
  /** 译人（通行名） */
  w: string;
  /** 夹注原文，从年号起（如「弘始四年正月五日出至九年閏五月重校正」） */
  h: string;
  /** 开元录卷次、行首（p0512b04 的 0512b04） */
  ju: number;
  lh: string;
  /** 藏内经典 id（对上了才有） */
  tid?: number;
}

export interface TranslationData {
  source: string;
  /** 开元录在佛津的经典 id */
  kaiyuan: number;
  /** CBETA Online 行号前缀（T55n2154）：佛津阅读页不显示夹注，出处链到 CBETA Online 那一行 */
  cbeta: string;
  items: TranslationItem[];
}

/** 译经长河：按 binYears 一格分组（只算开元录记了译出年份的，不估算） */
export function translationBins(items: TranslationItem[], from: number, to: number, binYears = 10): TranslationItem[][] {
  const bins: TranslationItem[][] = Array.from({ length: Math.ceil((to - from) / binYears) }, () => []);
  for (const it of items) {
    const i = Math.floor((it.y - from) / binYears);
    if (i >= 0 && i < bins.length) bins[i].push(it);
  }
  return bins;
}

/** 人名里 OpenCC 不归并的异体：毘/毗（求那毘地、毘目智仙……两种写法都通行） */
export function foldNameVariants(s: string): string {
  return s.replace(/毘/g, "毗"); // i18n-exempt — 异体字归并表，不是界面文案
}

/**
 * 长卷找人：人物名单之外，还搜译经长河里的译师和大事（名单只收几百位，开元录里个别译师不在其中）。
 * norm 把两边都转成同一种字形再比（页面传「转简体」），这样简体、繁体输入都能对上繁体数据。
 * 2026-12-08 读者输入求那毘地、彦琮、静琬：三位都不在名单里，旧搜索只搜名单且搜不到时什么都不显示。
 */
export function searchHistory<E extends { id: string; y: number; s: string; t: string }>(
  query: string,
  people: HistoryPerson[],
  items: TranslationItem[],
  events: E[],
  norm: (s: string) => string,
): { people: HistoryPerson[]; translators: Array<{ w: string; n: number; y: number }>; events: E[] } {
  const q = norm(query.trim());
  if (!q) return { people: [], translators: [], events: [] };
  const hit = (s: string) => norm(s).includes(q);
  const known = new Set<string>();
  for (const p of people) for (const n of [p.n, p.dn, ...p.alt]) known.add(norm(n));
  const byW = new Map<string, { w: string; n: number; y: number }>();
  for (const it of items) {
    if (!hit(it.w) || known.has(norm(it.w))) continue;
    const cur = byW.get(it.w);
    if (cur) {
      cur.n += 1;
      cur.y = Math.min(cur.y, it.y);
    } else byW.set(it.w, { w: it.w, n: 1, y: it.y });
  }
  return {
    people: people.filter((p) => [p.n, p.dn, ...p.alt].some(hit)),
    translators: [...byW.values()].sort((a, b) => a.y - b.y),
    events: events.filter((e) => hit(e.s) || hit(e.t)),
  };
}

/** 「638–713」「约602–664」「?–535」；生卒都不详返回空串。DILA 的年份区间显示为「约 + 较早年」（approx 由界面语言给）。 */
export function formatYears(p: HistoryPerson, approx = "~"): string {
  const y = (v: [number, number] | null) => (v ? (v[0] === v[1] ? `${v[0]}` : `${approx}${v[0]}`) : "?");
  if (!p.b && !p.d) return "";
  return `${y(p.b)}–${y(p.d)}`;
}

/**
 * 繁转简把「著」一律转成「着」的几处：「著《宗鏡錄》」「著有」「撰著」→「着」。OpenCC 认得「显著」「名著」
 * 「著作」，但不认得「著」直接带书名号这种写法（11-26 实测 311 人小传里 73 人中招）。只在「着」紧贴书名号，
 * 或前后是撰/所/另/编/合/有这类表示著述的字时改回——小传是现代书面语，助词「着」不会紧贴书名号。
 */
export function fixZhuAfterSimplify(s: string): string {
  return s
    .replace(/着(?=[《〈])/g, "著") // i18n-exempt — 文字校正规则，不是界面文案
    .replace(/(撰|所|另|编|合|自|并|亦|又|兼|曾)着/g, "$1著") // i18n-exempt — 文字校正规则，不是界面文案
    .replace(/着(有|述|作)/g, "著$1") // i18n-exempt — 文字校正规则，不是界面文案
    .replace(/(最|杂|名|显|论)着/g, "$1著") // i18n-exempt — 文字校正规则，不是界面文案
    // 「着安乐集二卷」：后面几个字内就是书名（集/论/疏/记/录/钞），且前面不是随/接/跟/顺这类助词搭配
    .replace(/(?<![随接跟顺沿朝向为])着(?=[^，。、；（）《》]{1,6}(集|论|疏|记|录|钞)(?![^，。]))/g, "著") // i18n-exempt — 文字校正规则，不是界面文案
    .replace(/(?<![随接跟顺沿朝向为])着(?=[^，。、；（）《》]{1,6}(集|论|疏|记|录|钞)[一二三四五六七八九十]+卷)/g, "著"); // i18n-exempt — 文字校正规则，不是界面文案
}

/** 人物身份：译经师 / 僧 / 比丘尼 / 居士。比丘尼与僧人同在各宗泳道里，身份看名单标记 nun（DILA 的「是否僧人」对比丘尼常缺）。 */
export function personRole(p: HistoryPerson): "translator" | "monk" | "nun" | "lay" {
  if (p.tr) return "translator";
  if (p.nun) return "nun";
  return p.monk ? "monk" : "lay";
}

/** 本传行迹的一站（history-journeys.json，见 backend/scripts/build_history_journeys.py） */
export interface JourneyStop {
  /** DILA 地名编号（求法行程里 DILA 没收的地点没有） */
  pl?: string;
  /** 原文里的地名写法 */
  n: string;
  lon: number;
  lat: number;
  /** 关系点明确记的年份（约一成有；没有就不显示，不推算） */
  y?: number;
  /** 本传原文那一句（佛津经文库切出，逐字一致） */
  q: string;
  /** 阅读页那一行 */
  u: string;
  /** 葬地（DILA 人名库 placeOfBurial，且本传原文写到安葬） */
  burial?: 1;
  /** 年份据引文里的年号换算（DILA 时间规范库） */
  yq?: 1;
  /** 求法行程：年份按书中夏坐、住留次第推算（显示「约」） */
  ya?: 1;
  /** 求法行程：位置为推定或有异说 */
  gq?: 1;
  /** 求法行程：走海路到达这一站（地图上这一段画虚线） */
  sea?: 1;
  /** 求法行程：另一部书（《大唐西域記》）此国条的阅读页链接 */
  x?: string;
}

export interface Journey {
  /** 所据本传，如「梁高僧傳 · 鳩摩羅什傳」 */
  b: string;
  stops: JourneyStop[];
  /** 求法僧「据本人游记」的完整行程（法显、义净、玄奘），见 history-pilgrimages.json */
  own?: Journey;
  /** 求法行程里 x 链接所指的书名，如「大唐西域記」 */
  see?: string;
}

/** history-pilgrimages.json（backend/scripts/build_history_pilgrimages.py） */
export interface PilgrimData {
  pilgrims: Record<string, Journey>;
}

/** 把求法行程挂到对应人物的行迹上：有本传行迹就挂在 own，没有就直接当行迹 */
export function mergePilgrims(journeys: Record<string, Journey>, pilgrims: Record<string, Journey> | undefined): Record<string, Journey> {
  if (!pilgrims) return journeys;
  const out = { ...journeys };
  for (const [pid, own] of Object.entries(pilgrims)) {
    out[pid] = out[pid] ? { ...out[pid], own } : own;
  }
  return out;
}

export interface PlaceVisits {
  n: string;
  lon: number;
  lat: number;
  /** 本传里到过这里的（佛津收录的）人 */
  v: Array<{ p: string; y?: number; q: string; u: string }>;
}

/** 相遇：两位（佛津收录的）人物在某地同在一句传文里（history-journeys.json 的 meets） */
export interface Meet {
  /** 对方 */
  p: string;
  pl: string;
  n: string;
  lon: number;
  lat: number;
  y?: number;
  q: string;
  u: string;
}

export interface JourneyData {
  source: string;
  source_url: string;
  license: string;
  license_url: string;
  journeys: Record<string, Journey>;
  places: Record<string, PlaceVisits>;
  /** 旧数据没有这个字段 */
  meets?: Record<string, Meet[]>;
}

/** 地图上靠得很近（约 50 公里内）的站合成一组：同一座城里的寺、城郊的寺（草堂寺离长安城约 30 公里）、来回到过的地方。
 * 一生行迹的视野下这个距离在屏幕上本来就分不开；卡片里仍逐站列出 */
export function groupStops(stops: Array<{ lon: number; lat: number }>, eps = 0.5): Array<{ idx: number[] }> {
  const groups: Array<{ lon: number; lat: number; idx: number[] }> = [];
  stops.forEach((st, i) => {
    const g = groups.find((x) => Math.abs(x.lon - st.lon) < eps && Math.abs(x.lat - st.lat) < eps);
    if (g) g.idx.push(i);
    else groups.push({ lon: st.lon, lat: st.lat, idx: [i] });
  });
  return groups.map((g) => ({ idx: g.idx }));
}

/**
 * 一组站号写成文字：直接列出「9、10、11」「1、5、6、7」（0 起的下标 → 1 起的站号），写在地图地名后面。
 * 11-29 先用过「9–11」「1·5–7」，用户看不懂（横线、间隔号太书面），改成逐个列出；
 * 超过 4 站只列前 4 个加「…」，完整的看卡片里的逐站列表。
 */
export function stopNumbers(idx: number[]): string {
  const n = idx.map((i) => i + 1);
  return n.length > 4 ? `${n.slice(0, 4).join("、")}…` : n.join("、");
}

/** 合并点的地名：两个以内照写（「长安·逍遥园」），更多写前两个加「等 N 处」 */
export function placeNames(names: string[], more: (n: number) => string): string {
  return names.length <= 2 ? names.join("·") : `${names.slice(0, 2).join("·")}${more(names.length)}`;
}

/** 引文外面要再套一层「」显示：原文里的「」改成『』，免得出现「…「…」」两层同样的引号（中文排版内层用『』） */
export function innerQuotes(s: string): string {
  return s.replace(/「/g, "『").replace(/」/g, "』");
}

// ---- 大事名的排布 ----

/** right：名字在菱形右边（平常）；left：名字翻到菱形左边；compact：只画菱形 */
export type EventLabel = "right" | "left" | "compact";
export interface PlacedEvent<T> {
  ev: T;
  row: number;
  label: EventLabel;
}

const EVT_DIAMOND = 12;
const EVT_GAP = 4;

/**
 * 大事标记分行。一行放不下换下一行；每行都满时，先把某一行最后那个的名字翻到菱形左边，
 * 翻不开才收起它的名字（只留菱形，名字在悬停提示里）。菱形不压在别的名字上。
 * 2027-01-02 前只有「收起」一招，默认刻度下三件事没有名字，「法顯西行」还被「不敬王者論」的菱形压住。
 */
export function placeEvents<T extends { y: number; s: string }>(events: T[], xOf: (year: number) => number, rowCount: number): Array<PlacedEvent<T>> {
  type Item = PlacedEvent<T> & { x: number; w: number };
  const rows: Item[][] = Array.from({ length: rowCount }, () => []);
  const endOf = (it: Item | undefined) => (!it ? -Infinity : it.label === "right" ? it.x + it.w : it.x + EVT_DIAMOND);
  const last = (r: Item[], back = 1) => r[r.length - back];
  const out: Item[] = [];
  for (const ev of events) {
    const it: Item = { ev, row: 0, label: "right", x: xOf(ev.y) - 5, w: ev.s.length * 12 + 20 };
    let row = rows.findIndex((r) => endOf(last(r)) + EVT_GAP <= it.x);
    if (row === -1) {
      row = rows.findIndex((r) => {
        const p = last(r);
        const left = p.x + EVT_DIAMOND - p.w;
        return p.label === "right" && p.x + EVT_DIAMOND + EVT_GAP <= it.x && left >= 0 && endOf(last(r, 2)) + EVT_GAP <= left;
      });
      if (row !== -1) last(rows[row]).label = "left";
    }
    if (row === -1) {
      row = rows.findIndex((r) => last(r).label !== "compact" && last(r).x + EVT_DIAMOND + EVT_GAP <= it.x);
      if (row !== -1) last(rows[row]).label = "compact";
    }
    if (row === -1) {
      // 还是让不开：新来的只画菱形，放在最早空出的一行
      it.label = "compact";
      const ends = rows.map((r) => endOf(last(r)));
      row = ends.indexOf(Math.min(...ends));
    }
    it.row = row;
    rows[row].push(it);
    out.push(it);
  }
  return out.map(({ ev, row, label }) => ({ ev, row, label }));
}

// ---- 长卷可见区：这一屏没人时指个方向 ----

/** 长卷当前看得见的范围：横向像素 [left, right]，纵向行号 [firstRow, lastRow] */
export interface ScrollWindow {
  left: number;
  right: number;
  firstRow: number;
  lastRow: number;
}
export interface LaneHint {
  /** 泳道（按年代看时没有泳道，为空串） */
  lane: string;
  side: "left" | "right";
  /** 横向最近的那个人 */
  id: string;
}

/** 露出不到这么多像素的条子不算看得见 */
const PEEK_PX = 16;
/** 眼前有人的行不到这个比例，也算「没什么人」（按年代看时往下滚，只剩最底下几位生卒不详的） */
const SPARSE = 0.25;

/**
 * 各泳道在当前画面里的那几行，如果（几乎）看不到人，给出往哪边、最近的是谁。
 * 人按年代横着排开，停在公元初年往下滚，唯识、华严整条都是空的（2027-01-02 实测八屏里有两屏一个人都没有），
 * 读者看不出人在右边。
 * 眼前还有零星几人时只往 prefer（上一次点提示的方向）指，否则会在两个人之间来回打转。
 */
export function laneHints(
  items: PlacedPerson[],
  lanes: LaneLayout["lanes"],
  rows: number,
  win: ScrollWindow,
  xOf: (year: number) => number,
  prefer: LaneHint["side"] = "right",
): LaneHint[] {
  const groups = lanes.length ? lanes.map((l) => ({ key: l.key, from: l.firstRow, to: l.firstRow + l.rows - 1 })) : [{ key: "", from: 0, to: rows - 1 }];
  const out: LaneHint[] = [];
  for (const g of groups) {
    const from = Math.max(g.from, win.firstRow);
    const to = Math.min(g.to, win.lastRow);
    if (from > to) continue;
    const best: Partial<Record<LaneHint["side"], { d: number; id: string }>> = {};
    const seen = new Set<number>();
    for (const it of items) {
      if (it.row < from || it.row > to) continue;
      const a = xOf(it.span.start);
      const b = Math.max(a + PEEK_PX, xOf(it.span.end));
      if (b >= win.left + PEEK_PX && a <= win.right - PEEK_PX) {
        seen.add(it.row);
        continue;
      }
      const side = a > win.right - PEEK_PX ? "right" : "left";
      const d = side === "right" ? a - win.right : win.left - b;
      const old = best[side];
      if (!old || d < old.d) best[side] = { d, id: it.person.id };
    }
    if (seen.size > (to - from + 1) * SPARSE) continue;
    const nearer = best.left && (!best.right || best.left.d < best.right.d) ? "left" : "right";
    const side = seen.size > 0 ? prefer : nearer;
    const hit = best[side];
    if (hit) out.push({ lane: g.key, side, id: hit.id });
  }
  return out;
}

/**
 * 跳到某个朝代时，纵向停在哪一行。眼前这几行里那一朝的人已经不少（不低于最密处的一半）就不动；
 * 否则挪到最密的地方——明清的人多在下面的禅宗、净土，停在最上面的译经泳道只看到空白。
 */
export function rowForYears(items: PlacedPerson[], from: number, to: number, topRow: number, rowsInView: number): number {
  const perRow = new Map<number, number>();
  let last = 0;
  for (const it of items) {
    last = Math.max(last, it.row);
    if (it.span.start < to && it.span.end > from) perRow.set(it.row, (perRow.get(it.row) ?? 0) + 1);
  }
  const n = Math.max(1, rowsInView);
  const count = (r: number) => {
    let c = 0;
    for (let i = r; i < r + n; i++) c += perRow.get(i) ?? 0;
    return c;
  };
  let best = topRow;
  let bestCount = count(topRow);
  const here = bestCount;
  for (let r = 0; r <= Math.max(0, last - n + 1); r++) {
    const c = count(r);
    if (c > bestCount) {
      best = r;
      bestCount = c;
    }
  }
  return here * 2 >= bestCount ? topRow : best;
}
