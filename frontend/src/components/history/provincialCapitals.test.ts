import { describe, expect, it } from "vitest";
import { addProvincialCapitals, CAPITALS_LAYER, CAPITALS_SOURCE, MINOR_CITY_MINZOOM, PROVINCIAL_CAPITALS } from "./provincialCapitals";

// 两套底图里 place 图层的真实过滤条件（2026-12-01 从 MapTiler style.json 抄下）
const LANDSCAPE = [
  { id: "Town labels", type: "symbol", "source-layer": "place", minzoom: 7, filter: ["all", ["==", "class", "town"]], layout: {}, paint: {} },
  { id: "City labels", type: "symbol", "source-layer": "place", minzoom: 3, filter: ["all", ["==", "class", "city"], ["!=", "capital", 2]], layout: { "text-font": ["Noto Sans Semi Bold"] }, paint: { "text-color": "hsl(13, 21%, 52%)" } },
  { id: "Capital city labels", type: "symbol", "source-layer": "place", minzoom: 3, filter: ["all", ["match", ["get", "class"], ["city"], true, false], ["match", ["get", "capital"], [2], true, false]], layout: {}, paint: {} },
];
const DARK = [
  { id: "Place labels", type: "symbol", "source-layer": "place", minzoom: 4, filter: ["!in", "class", "continent", "country", "state", "region", "province", "city", "town", "place"], layout: {}, paint: {} },
  { id: "City labels", type: "symbol", "source-layer": "place", minzoom: 4, filter: ["all", ["==", "class", "city"], ["!=", "capital", 2]], layout: {}, paint: { "text-color": "hsl(0, 0%, 100%)" } },
  { id: "Capital city labels", type: "symbol", "source-layer": "place", minzoom: 4, filter: ["all", ["==", "class", "city"], ["==", "capital", 2]], layout: {}, paint: {} },
];
const style = (layers: object[]) => ({ sources: {} as Record<string, unknown>, layers: JSON.parse(JSON.stringify(layers)) });

describe("佛教史地图：省级行政区首府", () => {
  it("34 个省级行政区首府全部自带（深色底图首都层 4 级才出现，不能靠它显示北京、台北）", () => {
    expect(PROVINCIAL_CAPITALS).toHaveLength(34);
    const names = PROVINCIAL_CAPITALS.map((c) => c.zh);
    for (const n of ["合肥", "杭州", "南京", "福州", "广州", "南昌", "长沙", "石家庄", "哈尔滨", "海口", "拉萨", "乌鲁木齐", "香港", "澳门"]) {
      expect(names).toContain(n);
    }
    expect(names).toContain("北京");
    expect(names).toContain("台北");
  });

  it.each([["浅色 landscape", LANDSCAPE], ["深色 streets-v2-dark", DARK]])("%s：普通城市层与首都层推迟，乡镇层、其他地名不动", (_, layers) => {
    const s = addProvincialCapitals(style(layers));
    const mz = Object.fromEntries(s.layers.map((l: { id: string; minzoom?: number }) => [l.id, l.minzoom]));
    expect(mz["City labels"]).toBe(MINOR_CITY_MINZOOM);
    expect(mz["Capital city labels"]).toBe(MINOR_CITY_MINZOOM);
    if (mz["Place labels"] !== undefined) expect(mz["Place labels"]).toBe(4);
    if (mz["Town labels"] !== undefined) expect(mz["Town labels"]).toBe(7);
  });

  it("新层紧跟普通城市层、沿用其颜色；繁体界面用繁体名", () => {
    const s = addProvincialCapitals(style(DARK), true);
    const i = s.layers.findIndex((l: { id: string }) => l.id === CAPITALS_LAYER);
    expect(s.layers[i - 1].id).toBe("City labels");
    expect(s.layers[i].paint["text-color"]).toBe("hsl(0, 0%, 100%)");
    const names = (s.sources[CAPITALS_SOURCE] as { data: { features: { properties: { name: string } }[] } }).data.features.map((f) => f.properties.name);
    expect(names).toContain("瀋陽");
    expect(names).toContain("烏魯木齊");
  });
});
