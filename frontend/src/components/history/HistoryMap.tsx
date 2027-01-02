import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Map, Source, Layer, Popup, AttributionControl, useMap, type MapRef, type MapLayerMouseEvent } from "react-map-gl/maplibre";
import type { ExpressionSpecification, StyleSpecification } from "maplibre-gl";
import { useTranslation } from "react-i18next";
import { patchZhLabels } from "../kg-map/zhMapStyle";
import { localizeHan } from "../../utils/hanScript";
import { addProvincialCapitals, CAPITALS_LAYER } from "./provincialCapitals";
import {
  addSacredPlaces,
  CHINA_BOUNDS,
  CHINA_CAMERA,
  clusterModern,
  clusterPlaceNames,
  clusterPoints,
  clusterRadius,
  SILKROAD_BOUNDS,
  softenHillshade,
  type MapCluster,
  type MapExtent,
} from "./historyMapLayers";
import HistoryMapLegend from "./HistoryMapLegend";
import { isSavedMapLost, rememberMapCanvas, styleCache } from "./historyMapWarm";
import "maplibre-gl/dist/maplibre-gl.css";
import "./historyMap.css";

export { default as HistoryMapLegend } from "./HistoryMapLegend";
export type { MapExtent } from "./historyMapLayers";

/**
 * 佛教史长卷旁边的地图（借鉴「江山时序」时间与地图联动）。只画有出处的点：
 * - 籍贯 / 葬地：DILA 人名库的 placeOfOrigin / placeOfBurial → DILA 地名库坐标；
 * - 导览各站：该站说明里写到的地点（historyTours.json 的 pl）；
 * - 本传行迹：DILA 高僧传标注的人—地关系点，逐站附本传原文（history-journeys.json）。
 * 底图与 /map 同一个 MapTiler key（限 fojin.app 来源）。
 * 可读性（12-01）：同地多人聚合并标人数、坐标不确定画空心、悬停看古地名与这里的高僧、佛教重镇古名层、
 * 晕渲调淡、「中国本部 / 东传之路」视野切换——见 historyMapLayers.ts。
 */

const MAPTILER_KEY = "sBS5GCqJuftwymqkp64I";
const styleUrl = (dark: boolean) =>
  dark
    ? `https://api.maptiler.com/maps/streets-v2-dark/style.json?key=${MAPTILER_KEY}&language=zh`
    : `https://api.maptiler.com/maps/landscape/style.json?key=${MAPTILER_KEY}&language=zh`;

async function loadStyle(dark: boolean, traditional: boolean): Promise<StyleSpecification> {
  const key = `${dark}|${traditional}`;
  if (styleCache[key]) return styleCache[key];
  const r = await fetch(styleUrl(dark));
  if (!r.ok) throw new Error(`map style ${r.status}`);
  const s = addProvincialCapitals(patchZhLabels(await r.json(), traditional), traditional);
  const local = (x: string) => (traditional ? x : localizeHan(x, "zh"));
  styleCache[key] = addSacredPlaces(softenHillshade(s), { dark, localize: local }) as unknown as StyleSpecification;
  return styleCache[key];
}

const NO_PADDING = { top: 0, left: 0, right: 0, bottom: 0 };

/** 署名收成「ⓘ」（maplibre 的 compact 署名在小画布上先展开显示）。放在 AttributionControl 后面，等它挂好再收 */
function CollapseAttribution() {
  const { current: map } = useMap();
  useEffect(() => {
    map?.getContainer().querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  }, [map]);
  return null;
}

export interface MapPoint {
  id: string;
  lon: number;
  lat: number;
  label: string;
  /** base：所有人的籍贯（淡）；alive：游标年份在世；focus：选中的人；related：师/弟子；burial：葬地；tour：导览站；current：当前站 */
  kind: "base" | "alive" | "focus" | "related" | "burial" | "tour" | "current";
  /** 导览站序（1 起） */
  n?: number;
  /** 圆点里显示的站号文字（合并的几站：「9–11」「1·5·7」）；不给就用 n */
  nl?: string;
  /** 点到哪个人 */
  person?: string;
  /** 本传行迹的第几站（0 起）：点它选中这一站 */
  stop?: number;
  /** 古地名（不给就按 person 查 DILA 籍贯 / 葬地，见 historyMapLayers.placeOf） */
  place?: string;
  /** 坐标不确定（画空心点）；不给就按 DILA 可信度 */
  low?: boolean;
}

export interface MapEdge {
  from: [number, number];
  to: [number, number];
  gap?: boolean;
}

const COLORS: Record<MapPoint["kind"], string> = {
  base: "#8a7a62",
  alive: "#8b2500",
  focus: "#b23a1a",
  related: "#b23a1a",
  burial: "#5c4f3d",
  tour: "#b23a1a",
  current: "#b23a1a",
};

const colorExpr: ExpressionSpecification = ["match", ["get", "kind"], ...Object.entries(COLORS).flat(), "#8b2500"] as unknown as ExpressionSpecification;
const isLow: ExpressionSpecification = ["==", ["get", "low"], 1];
const isMany: ExpressionSpecification = [">", ["get", "count"], 1];
/** 深色底图上空心圈用的亮朱色（原色 #8b2500 在深蓝底上几乎看不见，12-01 实测） */
export const HOLLOW_DARK = "#f0946a";
/** 悬停提示里最多列几个名字，其余写「等 N 人」 */
export const TIP_NAMES = 5;

/** 触屏没有悬停：点按先出提示（名字可点），不直接打开人物 */
const isTouch = () => typeof window !== "undefined" && !!window.matchMedia?.("(hover: none)").matches;

export default function HistoryMap({
  points,
  edges,
  focus,
  dark,
  traditional = false,
  onPick,
  onPickStop,
  compactAttribution = false,
  attribution,
  overlay = null,
  extent,
  onExtentChange,
  showLegend = false,
  showExtentToggle = !compactAttribution,
  padRight = 0,
  padBottom = 0,
}: {
  points: MapPoint[];
  edges: MapEdge[];
  /** 镜头要看的点（单点飞过去，多点框住） */
  focus: Array<[number, number]>;
  dark: boolean;
  /** 繁体界面：底图地名优先用繁体 */
  traditional?: boolean;
  onPick: (personId: string) => void;
  /** 点了行迹的某一站 */
  onPickStop?: (i: number) => void;
  /** 小地图（手机人物卡里）：署名一开始就收成「ⓘ」，免得盖住四分之一画面 */
  compactAttribution?: boolean;
  attribution: string;
  /** 地图右下角的大字年份（如「645 · 唐」），播放年份时看时代流转 */
  overlay?: string | null;
  /** 视野：china=中国本部（默认，与原来一样）；silkroad=东传之路（含天竺、西域）。改这个值镜头跟着切 */
  extent?: MapExtent;
  /** 地图内切换按钮切了视野 */
  onExtentChange?: (e: MapExtent) => void;
  /** 地图左下角自带一份图例（全屏模式的卡片里另放 HistoryMapLegend 时不必开） */
  showLegend?: boolean;
  /** 地图内「中国本部 / 东传之路」切换按钮（默认显示；手机人物卡里的小地图默认不显示） */
  showExtentToggle?: boolean;
  /** 地图右侧/底部被浮动卡片盖住的像素：镜头取景（飞向人物、框住行迹）避开这块 */
  padRight?: number;
  padBottom?: number;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const ref = useRef<MapRef>(null);
  // 底图地名改中文（MapTiler 的 language 参数对中文不生效，要改样式里的文字层，与 /map 共用同一补丁）
  const [style, setStyle] = useState<StyleSpecification | null>(() => styleCache[`${dark}|${traditional}`] ?? null);
  useEffect(() => {
    let cancelled = false;
    loadStyle(dark, traditional)
      .then((s) => {
        if (!cancelled) setStyle(s);
      })
      .catch(() => {
        if (!cancelled) setStyle(null);
      });
    return () => {
      cancelled = true;
    };
  }, [dark, traditional]);

  // 同地多人合成一个点（见 historyMapLayers.clusterPoints）
  const clusters = useMemo(() => clusterPoints(points), [points]);
  const pointData = useMemo(
    () => ({
      type: "FeatureCollection" as const,
      features: clusters.map((c, i) => {
        const p = c.members[0];
        const count = c.members.length;
        return {
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [c.lon, c.lat] },
          properties: {
            cid: i,
            id: p.id,
            label: count > 1 ? t("history.map_cluster_label", { name: p.label, n: count }) : p.label,
            kind: p.kind,
            n: p.n ?? 0,
            nl: p.nl ?? String(p.n ?? ""),
            person: count > 1 ? "" : (p.person ?? ""),
            stop: p.stop ?? -1,
            count,
            low: c.low ? 1 : 0,
            r: clusterRadius(p.kind, count),
          },
        };
      }),
    }),
    [clusters, t],
  );
  const edgeData = useMemo(
    () => ({
      type: "FeatureCollection" as const,
      features: edges.map((e, i) => ({
        type: "Feature" as const,
        geometry: { type: "LineString" as const, coordinates: [e.from, e.to] },
        properties: { i, gap: e.gap ? 1 : 0 },
      })),
    }),
    [edges],
  );

  // 镜头：一个点飞过去，多个点框住。地图要等底图样式取回才在；
  // 在那之前到的镜头请求先记着，拿到地图时补上（见 attach；11-27 实测：选中玄奘后地图停在全国视野不动）
  const focusRef = useRef(focus);
  useEffect(() => {
    focusRef.current = focus;
  });
  const padRef = useRef({ r: padRight, b: padBottom });
  useEffect(() => {
    padRef.current = { r: padRight, b: padBottom };
  }, [padRight, padBottom]);
  const applyFocus = (animate: boolean) => {
    const map = ref.current;
    const f = focusRef.current;
    if (!map || f.length === 0) return;
    const duration = animate ? 900 : 0;
    if (f.length === 1) {
      map.flyTo({ center: f[0], zoom: Math.max(map.getZoom(), 5.2), duration, padding: { top: 0, left: 0, right: padRef.current.r, bottom: padRef.current.b } });
      return;
    }
    const lons = f.map((x) => x[0]);
    const lats = f.map((x) => x[1]);
    map.fitBounds(
      [
        [Math.min(...lons), Math.min(...lats)],
        [Math.max(...lons), Math.max(...lats)],
      ],
      { padding: { top: 56, left: 56, right: 56 + padRef.current.r, bottom: 56 + padRef.current.b }, maxZoom: 6.5, duration },
    );
  };
  const focusKey = focus.map((f) => f.join(",")).join(";");
  useEffect(() => {
    applyFocus(true);
    // focusKey 足以代表 focus 的变化；applyFocus 读 ref
  }, [focusKey]);

  // 视野：外面给的 extent 变了就跟着变；地图内按钮也能切（再通知外面）
  const [ext, setExt] = useState<MapExtent>(extent ?? "china");
  const [prevExtent, setPrevExtent] = useState(extent);
  if (extent !== prevExtent) {
    setPrevExtent(extent);
    if (extent) setExt(extent);
  }
  // 中国本部：窄面板沿用 3.6 级；全屏宽画布上 3.6 级会把印度、中亚都框进来，按中国本部范围放大
  const chinaZoom = (map: NonNullable<typeof ref.current>) =>
    Math.max(CHINA_CAMERA.zoom, map.cameraForBounds(CHINA_BOUNDS, { padding: 24 })?.zoom ?? 0);
  const extInit = useRef(ext);
  useEffect(() => {
    const map = ref.current;
    if (!map || extInit.current === ext) return;
    extInit.current = ext;
    if (ext === "silkroad") map.fitBounds(SILKROAD_BOUNDS, { padding: 24, duration: 900 });
    else map.flyTo({ center: [CHINA_CAMERA.longitude, CHINA_CAMERA.latitude], zoom: chinaZoom(map), duration: 900 });
  }, [ext]);

  // 离开页面时地图不销毁，收着下次用（reuseMaps）：重建一次要先空白、再出地名、再出圆点、最后铺底图，
  // 前后约 0.9 秒，读者每次点「佛教史」都觉得卡一下（2027-01-02）。
  // 收着的地图停在上一位用它的地方（缩放、转角、给人物卡让出的边距都在），所以拿到手先全部归位。
  const extRef = useRef(ext);
  useEffect(() => {
    extRef.current = ext;
  });
  // 收着的那张坏了就另建一张、用完销毁，和从前一样
  const [reuse] = useState(() => !isSavedMapLost());
  const attach = useCallback((map: MapRef | null) => {
    ref.current = map;
    if (!map) return;
    if (reuse) rememberMapCanvas(map.getCanvas());
    // 焦点落到画面外的提示框时，浏览器会把容器滚过去，整张图错位。maplibre 只在建图时的容器上防了这个，
    // 复用会换容器，要补上（容器随页面丢弃，不必解除）
    const box = map.getContainer();
    box.addEventListener("scroll", () => {
      box.scrollTop = 0;
      box.scrollLeft = 0;
    });
    map.stop();
    map.jumpTo({ center: [CHINA_CAMERA.longitude, CHINA_CAMERA.latitude], zoom: CHINA_CAMERA.zoom, bearing: 0, pitch: 0, padding: NO_PADDING });
    if (extRef.current === "silkroad") map.fitBounds(SILKROAD_BOUNDS, { padding: 24, duration: 0 });
    else map.jumpTo({ zoom: chinaZoom(map) });
    applyFocus(false);
    // 只在拿到 / 放下地图时跑：applyFocus、chinaZoom 只读 ref，reuse 挂上后不变
  }, [reuse]);
  const pickExtent = (e: MapExtent) => {
    setExt(e);
    onExtentChange?.(e);
  };

  // 悬停提示（鼠标）与钉住的提示（触屏点按，或点了多人聚合点）
  const [hover, setHover] = useState<MapCluster | null>(null);
  const [pinned, setPinned] = useState<MapCluster | null>(null);
  const clusterOf = (e: MapLayerMouseEvent) => {
    const f = e.features?.find((x) => x.layer?.id === "hm-points");
    const cid = Number(f?.properties?.cid ?? -1);
    return cid >= 0 ? (clusters[cid] ?? null) : null;
  };

  const onClick = (e: MapLayerMouseEvent) => {
    const c = clusterOf(e);
    if (c && (c.members.length > 1 || isTouch())) {
      setPinned(c);
      setHover(null);
      return;
    }
    setPinned(null);
    const f = e.features?.[0];
    const stop = Number(f?.properties?.stop ?? -1);
    if (stop >= 0 && onPickStop) {
      onPickStop(stop);
      return;
    }
    const person = f?.properties?.person as string | undefined;
    if (person) onPick(person);
  };

  const L = (s: string) => localizeHan(s, lang);
  const tip = (c: MapCluster, pin: boolean) => {
    const names = clusterPlaceNames(c).map(L);
    const modern = clusterModern(c);
    const shown = pin ? c.members : c.members.slice(0, TIP_NAMES);
    return (
      <div className="hm-tip" data-testid={pin ? "hm-tip-pinned" : "hm-tip"}>
        {names.length > 0 && (
          <div className="hm-tip-place">
            <span className="hm-tip-kind">{t(c.kind === "burial" ? "history.map_tip_burial" : "history.map_origin")}</span>
            {names.slice(0, 2).join("、")}
            {names.length > 2 && t("history.map_more_places", { n: names.length })}
            {modern && <span className="hm-tip-modern">{t("history.map_tip_modern", { m: L(modern) })}</span>}
            {c.low && <span className="hm-tip-low">{t("history.map_tip_uncertain")}</span>}
          </div>
        )}
        {pin ? (
          <ul className="hm-tip-people">
            {shown.map((m) => (
              <li key={m.id}>
                {m.person ? (
                  <button
                    type="button"
                    onClick={() => {
                      setPinned(null);
                      onPick(m.person!);
                    }}
                  >
                    {m.label}
                  </button>
                ) : (
                  m.label
                )}
              </li>
            ))}
          </ul>
        ) : (
          <div className="hm-tip-names">
            {shown.map((m) => m.label).join("、")}
            {c.members.length > TIP_NAMES && ` ${t("history.map_tip_more", { n: c.members.length })}`}
          </div>
        )}
      </div>
    );
  };
  const live = (c: MapCluster | null) => (c && clusters.includes(c) ? c : null);
  const hovered = live(hover);
  const pinnedC = live(pinned);

  if (!style) return null;
  // 籍贯圆点、人数、连线插在省会层之下：省会与重镇古名写在圆点上面（原来「五台山」被人数圆点切成「五②山」）。
  // 行迹站与人名仍在最上层。样式里没有省会层（测试桩等）就照旧放在最上面。
  const labelsBelow = style.layers?.some((l) => l.id === CAPITALS_LAYER) ? CAPITALS_LAYER : undefined;
  return (
    <>
    {overlay && <div className="history-map-year" aria-hidden>{overlay}</div>}
    <Map
      ref={attach}
      reuseMaps={reuse}
      initialViewState={ext === "silkroad" ? { bounds: SILKROAD_BOUNDS, fitBoundsOptions: { padding: 24 } } : { ...CHINA_CAMERA }}
      mapStyle={style}
      localIdeographFontFamily="'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', serif"
      interactiveLayerIds={["hm-points", "hm-tour"]}
      onClick={onClick}
      onMouseMove={(e) => {
        if (isTouch()) return;
        const c = clusterOf(e);
        if (c !== hover) setHover(c);
      }}
      onMouseLeave={() => setHover(null)}
      cursor={hovered ? "pointer" : "default"}
      // 署名用组件挂：写在这里的只在建地图那一刻生效，复用时换了语言也不会变
      attributionControl={false}
      style={{ width: "100%", height: "100%" }}
      dragRotate={false}
      pitchWithRotate={false}
    >
      <AttributionControl key={attribution} compact customAttribution={attribution} />
      {compactAttribution && <CollapseAttribution key={`c-${attribution}`} />}
      <Source id="hm-edges" type="geojson" data={edgeData}>
        <Layer
          id="hm-edges-solid"
          beforeId={labelsBelow}
          type="line"
          filter={["==", ["get", "gap"], 0]}
          paint={{ "line-color": COLORS.tour, "line-width": 2, "line-opacity": 0.75 }}
          layout={{ "line-cap": "round" }}
        />
        <Layer
          id="hm-edges-gap"
          beforeId={labelsBelow}
          type="line"
          filter={["==", ["get", "gap"], 1]}
          paint={{ "line-color": COLORS.tour, "line-width": 2, "line-opacity": 0.6, "line-dasharray": [2, 2] }}
        />
      </Source>
      <Source id="hm-pts" type="geojson" data={pointData}>
        <Layer
          id="hm-points"
          beforeId={labelsBelow}
          type="circle"
          filter={["!", ["in", ["get", "kind"], ["literal", ["tour", "current"]]]]}
          // 多人点画大的压在下面：sort-key 小的先画
          layout={{ "circle-sort-key": ["-", 0, ["get", "count"]] }}
          paint={{
            "circle-color": colorExpr,
            "circle-radius": ["get", "r"],
            // 坐标不确定：只画圈不填色（空心）
            "circle-opacity": ["case", isLow, 0, ["match", ["get", "kind"], "base", ["case", isMany, 0.75, 0.45], 0.9]],
            "circle-stroke-color": ["case", isLow, dark ? HOLLOW_DARK : colorExpr, "#ffffff"],
            "circle-stroke-width": ["case", isLow, 1.6, ["match", ["get", "kind"], "base", ["case", isMany, 1, 0], 1.2]],
          }}
        />
        <Layer
          id="hm-count"
          beforeId={labelsBelow}
          type="symbol"
          filter={["all", isMany, ["!", ["in", ["get", "kind"], ["literal", ["tour", "current"]]]]]}
          layout={{
            "text-field": ["to-string", ["get", "count"]],
            "text-size": 9,
            "text-allow-overlap": true,
            "text-ignore-placement": true,
            "text-font": ["Noto Sans Regular"],
          }}
          paint={{ "text-color": ["case", isLow, dark ? HOLLOW_DARK : colorExpr, "#ffffff"] }}
        />
        <Layer
          id="hm-tour"
          type="circle"
          filter={["in", ["get", "kind"], ["literal", ["tour", "current"]]]}
          paint={{
            "circle-color": colorExpr,
            "circle-radius": ["match", ["get", "kind"], "current", 11, 8],
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": 1.5,
          }}
        />
        <Layer
          id="hm-tour-n"
          type="symbol"
          // n=0 是大事地点（没有站序），不写数字
          filter={["all", ["in", ["get", "kind"], ["literal", ["tour", "current"]]], [">", ["get", "n"], 0]]}
          layout={{ "text-field": ["get", "nl"], "text-size": 10, "text-allow-overlap": true, "text-font": ["Noto Sans Regular"] }}
          paint={{ "text-color": "#ffffff" }}
        />
        <Layer
          id="hm-labels"
          type="symbol"
          filter={["!=", ["get", "kind"], "base"]}
          layout={{
            "text-field": ["get", "label"],
            "text-size": ["match", ["get", "kind"], "current", 14, "focus", 14, 12],
            // 聚合点变大了，名字跟着往下挪，别压在圆点上
            "text-offset": ["case", isMany, ["literal", [0, 1.5]], ["literal", [0, 1.1]]],
            "text-anchor": "top",
            "text-max-width": 10,
            // 当前站、选中的人优先摆字，其余撞了就让（text-allow-overlap 不支持按点取值，写成表达式整层都不画）
            "symbol-sort-key": ["match", ["get", "kind"], "current", 0, "focus", 0, 1],
            "text-font": ["Noto Sans Regular"],
          }}
          paint={{
            "text-color": dark ? "#f2e8d8" : "#2b2318",
            "text-halo-color": dark ? "#1a1612" : "#fbf7ef",
            "text-halo-width": 1.6,
          }}
        />
      </Source>
      {hovered && !pinnedC && (
        <Popup longitude={hovered.lon} latitude={hovered.lat} closeButton={false} closeOnClick={false} offset={10} className="hm-popup" maxWidth="260px">
          {tip(hovered, false)}
        </Popup>
      )}
      {pinnedC && (
        <Popup longitude={pinnedC.lon} latitude={pinnedC.lat} closeOnClick={false} onClose={() => setPinned(null)} offset={10} className="hm-popup hm-popup--pinned" maxWidth="280px">
          {tip(pinnedC, true)}
        </Popup>
      )}
      {showExtentToggle && (
        <div className="hm-extent" role="group" aria-label={t("history.map_extent_label")}>
          {(["china", "silkroad"] as const).map((e) => (
            <button key={e} type="button" aria-pressed={ext === e} className={ext === e ? "is-on" : ""} onClick={() => pickExtent(e)}>
              {t(e === "china" ? "history.map_extent_china" : "history.map_extent_silkroad")}
            </button>
          ))}
        </div>
      )}
      {showLegend && <HistoryMapLegend className="hm-legend--inmap" />}
    </Map>
    </>
  );
}
