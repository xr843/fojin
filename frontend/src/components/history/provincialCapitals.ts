/**
 * 省级行政区首府（2026-12-01 用户问：佛教史地图为什么没显示每个省、直辖市、自治区的省会）。
 *
 * 底图（MapTiler landscape / streets-v2-dark）给省会没有任何优先：城市名按自带排名抢位置、字距留白
 * text-padding 10，全国视野下合肥、杭州、南京、福州、广州等被包头、嘉峪关、淮南挤掉；县也算「城市」，
 * 长沙显示成了「长沙县」。这里自带一层，坐标取自 MapTiler 矢量瓦片里同名城市点（与底图严丝合缝）。
 * 北京、台北也在这一层：深色底图的「首都」层要到 4 级才出现，默认 3.6 级时深色模式下北京、台北都没有（12-01 实测）；
 * 底图首都层随普通城市层一起推迟，避免两个北京。
 */
export interface ProvincialCapital {
  zh: string;
  hant: string;
  lon: number;
  lat: number;
}

export const PROVINCIAL_CAPITALS: ProvincialCapital[] = [
  { zh: "北京", hant: "北京", lon: 116.389, lat: 39.906 }, // i18n-exempt —— 地名数据
  { zh: "台北", hant: "臺北", lon: 121.564, lat: 25.036 }, // i18n-exempt —— 地名数据
  { zh: "上海", hant: "上海", lon: 121.47, lat: 31.232 }, // i18n-exempt —— 地名数据
  { zh: "天津", hant: "天津", lon: 117.197, lat: 39.083 }, // i18n-exempt —— 地名数据
  { zh: "重庆", hant: "重慶", lon: 106.545, lat: 29.564 }, // i18n-exempt —— 地名数据
  { zh: "石家庄", hant: "石家莊", lon: 114.51, lat: 38.044 }, // i18n-exempt —— 地名数据
  { zh: "太原", hant: "太原", lon: 112.544, lat: 37.871 }, // i18n-exempt —— 地名数据
  { zh: "呼和浩特", hant: "呼和浩特", lon: 111.66, lat: 40.818 }, // i18n-exempt —— 地名数据
  { zh: "沈阳", hant: "瀋陽", lon: 123.426, lat: 41.804 }, // i18n-exempt —— 地名数据
  { zh: "长春", hant: "長春", lon: 125.316, lat: 43.886 }, // i18n-exempt —— 地名数据
  { zh: "哈尔滨", hant: "哈爾濱", lon: 126.628, lat: 45.76 }, // i18n-exempt —— 地名数据
  { zh: "南京", hant: "南京", lon: 118.779, lat: 32.045 }, // i18n-exempt —— 地名数据
  { zh: "杭州", hant: "杭州", lon: 120.207, lat: 30.25 }, // i18n-exempt —— 地名数据
  { zh: "合肥", hant: "合肥", lon: 117.279, lat: 31.868 }, // i18n-exempt —— 地名数据
  { zh: "福州", hant: "福州", lon: 119.29, lat: 26.077 }, // i18n-exempt —— 地名数据
  { zh: "南昌", hant: "南昌", lon: 115.9, lat: 28.676 }, // i18n-exempt —— 地名数据
  { zh: "济南", hant: "濟南", lon: 117.114, lat: 36.651 }, // i18n-exempt —— 地名数据
  { zh: "郑州", hant: "鄭州", lon: 113.621, lat: 34.746 }, // i18n-exempt —— 地名数据
  { zh: "武汉", hant: "武漢", lon: 114.291, lat: 30.581 }, // i18n-exempt —— 地名数据
  { zh: "长沙", hant: "長沙", lon: 112.972, lat: 28.198 }, // i18n-exempt —— 地名数据
  { zh: "广州", hant: "廣州", lon: 113.258, lat: 23.13 }, // i18n-exempt —— 地名数据
  { zh: "南宁", hant: "南寧", lon: 108.32, lat: 22.817 }, // i18n-exempt —— 地名数据
  { zh: "海口", hant: "海口", lon: 110.196, lat: 20.046 }, // i18n-exempt —— 地名数据
  { zh: "成都", hant: "成都", lon: 104.062, lat: 30.662 }, // i18n-exempt —— 地名数据
  { zh: "贵阳", hant: "貴陽", lon: 106.71, lat: 26.589 }, // i18n-exempt —— 地名数据
  { zh: "昆明", hant: "昆明", lon: 102.717, lat: 25.041 }, // i18n-exempt —— 地名数据
  { zh: "拉萨", hant: "拉薩", lon: 91.115, lat: 29.655 }, // i18n-exempt —— 地名数据
  { zh: "西安", hant: "西安", lon: 108.94, lat: 34.262 }, // i18n-exempt —— 地名数据
  { zh: "兰州", hant: "蘭州", lon: 103.837, lat: 36.054 }, // i18n-exempt —— 地名数据
  { zh: "西宁", hant: "西寧", lon: 101.777, lat: 36.616 }, // i18n-exempt —— 地名数据
  { zh: "银川", hant: "銀川", lon: 106.227, lat: 38.488 }, // i18n-exempt —— 地名数据
  { zh: "乌鲁木齐", hant: "烏魯木齊", lon: 87.616, lat: 43.823 }, // i18n-exempt —— 地名数据
  { zh: "香港", hant: "香港", lon: 114.055, lat: 22.411 }, // i18n-exempt —— 地名数据
  { zh: "澳门", hant: "澳門", lon: 113.56, lat: 22.137 }, // i18n-exempt —— 地名数据
];

type AnyLayer = { id: string; type: string; source?: string; "source-layer"?: string; minzoom?: number; filter?: unknown; layout?: Record<string, unknown>; paint?: Record<string, unknown> };
type StyleLike = { layers?: AnyLayer[]; sources?: Record<string, unknown> };

/**
 * 底图里城市名的层（普通城市与首都）：place 图层上，过滤条件**正向**选中 class=city——
 * ["==","class","city"] 或 ["match",["get","class"],["city"],true,false]（两套底图写法不同）。
 * ⚠️不能只看有没有 "city" 字样：深色底图的 Place labels 用 ["!in","class",…,"city",…] 排除城市。
 */
function isCityLayer(l: AnyLayer): boolean {
  if (l.type !== "symbol" || l["source-layer"] !== "place") return false;
  const f = JSON.stringify(l.filter ?? "").replace(/\s/g, "");
  return f.includes('["==","class","city"]') || f.includes('["match",["get","class"],["city"],true,false]');
}

/** 普通城市层（不含首都）：新层插在它后面、沿用它的字体与颜色 */
function isMinorCityLayer(l: AnyLayer): boolean {
  return isCityLayer(l) && JSON.stringify(l.filter ?? "").replace(/\s/g, "").includes('["!=","capital",2]');
}

export const CAPITALS_SOURCE = "hm-capitals";
export const CAPITALS_LAYER = "hm-capitals-label";
/** 放大到这一级之前，底图普通城市名不显示（全国视野下与省会抢位置）；放大后恢复 */
export const MINOR_CITY_MINZOOM = 6;

/**
 * 给底图样式加「省级行政区首府」一层，并把普通城市名推迟到 MINOR_CITY_MINZOOM 才出现。
 * 字体、颜色沿用底图城市名（深色底图自动跟着变）；字距留白调小、可在点的上下左右换位，挤不下时不直接消失。
 */
export function addProvincialCapitals<T extends StyleLike>(style: T, traditional = false): T {
  if (!style.layers || !style.sources) return style;
  const cityLayers = style.layers.filter(isCityLayer);
  const ref = cityLayers.find(isMinorCityLayer) ?? cityLayers[0];
  for (const l of cityLayers) l.minzoom = Math.max(l.minzoom ?? 0, MINOR_CITY_MINZOOM);
  style.sources[CAPITALS_SOURCE] = {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: PROVINCIAL_CAPITALS.map((c) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [c.lon, c.lat] },
        // 摆放顺序从西往东：先摆的占位，名字默认在点左侧；东边的后摆、左侧放不下就换右侧/上下。
        // 按列表顺序摆时，石家庄先摆、名字占了太原的位置，太原被挤掉（12-01 实测）。
        properties: { name: traditional ? c.hant : c.zh, order: c.lon },
      })),
    },
  };
  const layer: AnyLayer = {
    id: CAPITALS_LAYER,
    type: "symbol",
    source: CAPITALS_SOURCE,
    layout: {
      "text-field": ["get", "name"],
      "text-font": ref?.layout?.["text-font"] ?? ["Noto Sans Regular"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 3, 11, 6, 12, 10, 14],
      "text-padding": 1,
      "text-variable-anchor": ["left", "right", "top", "bottom", "top-left", "top-right", "bottom-left", "bottom-right"],
      "text-radial-offset": 0.5,
      "text-justify": "auto",
      "symbol-sort-key": ["get", "order"],
    },
    paint: {
      "text-color": ref?.paint?.["text-color"] ?? "hsl(13, 21%, 52%)",
      "text-halo-color": ref?.paint?.["text-halo-color"] ?? "#ffffff",
      "text-halo-width": 1.2,
    },
  };
  // 放在底图普通城市名那一层之后（同一高度），我们的数据点由地图组件后加、压在最上面
  const at = ref ? style.layers.indexOf(ref) + 1 : style.layers.length;
  style.layers.splice(at, 0, layer);
  return style;
}
