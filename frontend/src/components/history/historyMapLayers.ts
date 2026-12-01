/**
 * 佛教史地图的可读性改造（2026-12-01，设计见 docs/superpowers/specs/2026-12-01-history-fullscreen-map-design.md B 节）：
 * - 同地多人聚合成一个点（同名或约 30 公里内），点大小随人数、标人数；坐标不确定（DILA cert≠high）画空心点；
 * - 悬停提示用的古地名 / 今地名（historyPlaces.json，由 backend/scripts/build_history_places.py 从 DILA 地名库生成）；
 * - 佛教重镇古名层（长安、洛阳、建康、五台山……坐标同样取自 DILA 地名库，编号见 json 的 sacred[].pl）；
 * - 底图手绘晕渲调淡，数据点更醒目；
 * - 「中国本部 / 东传之路」两种视野。
 * 都是纯函数，便于单测。
 */
import placesData from "./historyPlaces.json";
import type { MapPoint } from "./HistoryMap";

export type MapExtent = "china" | "silkroad";

/** 中国本部：沿用原来的初始视野（中心与缩放级不变） */
export const CHINA_CAMERA = { longitude: 112, latitude: 32, zoom: 3.6 } as const;
/** 中国本部的地理范围：大画布（全屏）上按它放大，小面板仍用 CHINA_CAMERA（取两者中较大的缩放级） */
export const CHINA_BOUNDS: [[number, number], [number, number]] = [
  [97, 18],
  [127, 46],
];
/** 东传之路：含天竺、西域（约东经 60–135、北纬 5–50） */
export const SILKROAD_BOUNDS: [[number, number], [number, number]] = [
  [60, 5],
  [135, 50],
];

/** [经度, 纬度, 古地名, DILA 可信度, 今地名（DILA 没有就是空串）] */
type PlaceRow = [number, number, string, string, string];
const PEOPLE = placesData.people as unknown as Record<string, { o?: PlaceRow; bu?: PlaceRow }>;
export const SACRED_PLACES = placesData.sacred as Array<{ pl: string; n: string; lon: number; lat: number }>;

export interface PlaceInfo {
  /** 古地名（DILA 原文写法，繁体） */
  name: string;
  /** 今地名（DILA <district> 摘到地级市；没有就是空串——不编） */
  modern: string;
  /** 坐标不确定（DILA cert 不是 high） */
  low: boolean;
}

/**
 * 这个点是谁的籍贯 / 葬地，对应哪个古地名。点上自带 place/low 时以点为准；
 * 否则按人查 historyPlaces.json，且坐标必须对得上（数据重新生成过、对不上就宁可不显示）。
 */
export function placeOf(p: MapPoint): PlaceInfo | null {
  if (p.place) return { name: p.place, modern: "", low: !!p.low };
  if (!p.person || p.kind === "tour" || p.kind === "current") return null;
  const rec = PEOPLE[p.person];
  const row = p.kind === "burial" ? rec?.bu : rec?.o;
  if (!row || Math.abs(row[0] - p.lon) > 0.002 || Math.abs(row[1] - p.lat) > 0.002) return null;
  return { name: row[2], modern: row[4], low: p.low ?? row[3] !== "high" };
}

/** 两点间大圆距离（公里） */
export function distanceKm(a: [number, number], b: [number, number]): number {
  const r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r;
  const dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const CLUSTER_KM = 30;
export const SAME_NAME_KM = 100;
/** 只聚合「人」的点；选中的人（focus）、葬地、导览 / 行迹各站有各自的意思，原样保留 */
const CLUSTER_KINDS = new Set<MapPoint["kind"]>(["base", "alive", "related"]);

export interface MapCluster {
  /** 地图上画在哪（取第一个坐标确定的成员） */
  lon: number;
  lat: number;
  kind: MapPoint["kind"];
  members: MapPoint[];
  places: Array<PlaceInfo | null>;
  /** 全体成员坐标都不确定 → 空心点 */
  low: boolean;
}

/**
 * 同一 kind 里，同古地名或相距 ≤ CLUSTER_KM 公里的点合成一个。贪心：按原顺序逐个并入第一个够近的簇。
 * 其他 kind（focus / burial / tour / current）每个点自成一簇，属性原样带过去。
 */
export function clusterPoints(points: MapPoint[], km = CLUSTER_KM): MapCluster[] {
  const out: MapCluster[] = [];
  for (const p of points) {
    const info = placeOf(p);
    const low = info ? info.low : !!p.low;
    if (CLUSTER_KINDS.has(p.kind)) {
      const hit = out.find(
        (c) =>
          c.kind === p.kind &&
          // 同名也要在 SAME_NAME_KM 内：福建长乐与河南长乐同名不同地
          (distanceKm([c.lon, c.lat], [p.lon, p.lat]) <= km ||
            (!!info && c.places.some((x) => x?.name === info.name) && distanceKm([c.lon, c.lat], [p.lon, p.lat]) <= SAME_NAME_KM)),
      );
      if (hit) {
        hit.members.push(p);
        hit.places.push(info);
        // 簇原先全是坐标不确定的点、新来的确定：改画在确定的那一点上
        if (hit.low && !low) {
          hit.lon = p.lon;
          hit.lat = p.lat;
        }
        hit.low = hit.low && low;
        continue;
      }
    }
    out.push({ lon: p.lon, lat: p.lat, kind: p.kind, members: [p], places: [info], low });
  }
  return out;
}

/** 簇里出现的古地名（去重、按出现先后） */
export function clusterPlaceNames(c: MapCluster): string[] {
  return [...new Set(c.places.filter((x): x is PlaceInfo => !!x).map((x) => x.name))];
}

/** 今地名：簇里各成员的今地名一致才给，不一致或缺就不给 */
export function clusterModern(c: MapCluster): string {
  const ms = new Set(c.places.filter((x): x is PlaceInfo => !!x).map((x) => x.modern));
  return ms.size === 1 ? [...ms][0] : "";
}

/** 圆点半径：单人沿用原来的大小；多人随人数开方增大，上限免得盖住半个省 */
export function clusterRadius(kind: MapPoint["kind"], count: number): number {
  const single: Partial<Record<MapPoint["kind"], number>> = { base: 2.6, focus: 7, related: 5, burial: 5 };
  const r1 = single[kind] ?? 5;
  if (count <= 1) return r1;
  return Math.min(Math.max(r1, 4.5) + 1.7 * Math.sqrt(count - 1), 12);
}

type AnyLayer = { id: string; type: string; source?: string; minzoom?: number; maxzoom?: number; layout?: Record<string, unknown>; paint?: Record<string, unknown> };
type StyleLike = { layers?: AnyLayer[]; sources?: Record<string, unknown> };

/** 把 interpolate / step 表达式里的输出值（或常数）乘以 factor */
function scaleOutputs(v: unknown, factor: number): unknown {
  if (typeof v === "number") return +(v * factor).toFixed(3);
  if (Array.isArray(v) && v[0] === "interpolate") {
    const head = v.slice(0, 3);
    const stops = v.slice(3).map((x, i) => (i % 2 === 1 && typeof x === "number" ? +(x * factor).toFixed(3) : x));
    return [...head, ...stops];
  }
  return v;
}

export const HILLSHADE_FACTOR = 0.55;

/**
 * 地形晕渲调淡：浅色 landscape 底图的「手绘晕渲」栅格层 0–4 级不透明度 0.8，压得数据点发灰；
 * DEM 晕渲层（8 级起）的夸张度一并压低。深色 streets-v2-dark 没有晕渲层，原样不动。
 */
export function softenHillshade<T extends StyleLike>(style: T, factor = HILLSHADE_FACTOR): T {
  for (const l of style.layers ?? []) {
    if (l.type === "raster" && /hillshade/i.test(l.id)) {
      l.paint = { ...l.paint, "raster-opacity": scaleOutputs(l.paint?.["raster-opacity"] ?? 1, factor) };
    } else if (l.type === "hillshade") {
      l.paint = { ...l.paint, "hillshade-exaggeration": scaleOutputs(l.paint?.["hillshade-exaggeration"] ?? 0.5, factor) };
    }
  }
  return style;
}

export const SACRED_SOURCE = "hm-sacred";
export const SACRED_DOT_LAYER = "hm-sacred-dot";
export const SACRED_LABEL_LAYER = "hm-sacred-label";
/** 重镇古名的颜色：朱褐（浅）/ 金褐（深），与省会层的灰褐 / 白区分开 */
export const SACRED_COLORS = {
  light: { text: "#9a3d12", halo: "#fbf7ef" },
  dark: { text: "#e9b47c", halo: "#1a1612" },
} as const;

/**
 * 佛教重镇古名层：小圆圈 + 稍小、加字距的朱褐色字，和现代省会（底图城市名配色、无圆点）一眼分开。
 * 插在省会层之上（摆字时优先于省会；名字可在点的四周换位，长安与西安能并存）。
 * ⚠️底图的中文字形统一走 localIdeographFontFamily（整张图一种本地字体），无法单给这一层换仿宋 / 楷体，只能靠颜色、字距与圆圈区分。
 */
export function addSacredPlaces<T extends StyleLike>(style: T, opts: { dark: boolean; localize: (s: string) => string }): T {
  if (!style.layers || !style.sources) return style;
  const c = opts.dark ? SACRED_COLORS.dark : SACRED_COLORS.light;
  style.sources[SACRED_SOURCE] = {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: SACRED_PLACES.map((s, i) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
        properties: { name: opts.localize(s.n), order: i },
      })),
    },
  };
  const dot: AnyLayer = {
    id: SACRED_DOT_LAYER,
    type: "circle",
    source: SACRED_SOURCE,
    paint: {
      "circle-radius": 2.6,
      "circle-color": c.halo,
      "circle-stroke-color": c.text,
      "circle-stroke-width": 1.3,
    },
  };
  const label: AnyLayer = {
    id: SACRED_LABEL_LAYER,
    type: "symbol",
    source: SACRED_SOURCE,
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["Noto Sans Regular"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 3, 10.5, 6, 12, 10, 14],
      "text-letter-spacing": 0.12,
      "text-padding": 1,
      "text-variable-anchor": ["right", "left", "top", "bottom", "top-right", "bottom-right", "top-left", "bottom-left"],
      "text-radial-offset": 0.55,
      "text-justify": "auto",
      "symbol-sort-key": ["get", "order"],
    },
    paint: { "text-color": c.text, "text-halo-color": c.halo, "text-halo-width": 1.4 },
  };
  const capIdx = style.layers.findIndex((l) => l.id === "hm-capitals-label");
  const at = capIdx >= 0 ? capIdx + 1 : style.layers.length;
  style.layers.splice(at, 0, dot, label);
  return style;
}
