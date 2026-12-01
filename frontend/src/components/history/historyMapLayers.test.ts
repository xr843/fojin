import { describe, expect, it } from "vitest";
import type { MapPoint } from "./HistoryMap";
import placesData from "./historyPlaces.json";
import { localizeHan } from "../../utils/hanScript";
import {
  addSacredPlaces,
  clusterModern,
  clusterPlaceNames,
  clusterPoints,
  clusterRadius,
  placeOf,
  SACRED_COLORS,
  SACRED_DOT_LAYER,
  SACRED_LABEL_LAYER,
  SACRED_PLACES,
  SACRED_SOURCE,
  softenHillshade,
} from "./historyMapLayers";

const pt = (id: string, lon: number, lat: number, extra: Partial<MapPoint> = {}): MapPoint => ({
  id,
  lon,
  lat,
  label: id,
  kind: "alive",
  person: id,
  ...extra,
});

describe("佛教史地图：同地多人聚合", () => {
  it("约 30 公里内合成一个点，远的分开", () => {
    // 0.1° 纬度 ≈ 11 公里；0.5° ≈ 55 公里
    const cs = clusterPoints([pt("a", 120, 30), pt("b", 120, 30.1), pt("c", 120, 30.5)]);
    expect(cs.map((c) => c.members.map((m) => m.id))).toEqual([["a", "b"], ["c"]]);
  });

  it("同古地名在 100 公里内也合并；同名但相隔千里（福建长乐 / 河南长乐）不合并", () => {
    const near = clusterPoints([pt("a", 120, 30, { place: "某地" }), pt("b", 120, 30.6, { place: "某地" })]);
    expect(near).toHaveLength(1);
    const far = clusterPoints([pt("a", 119.5, 25.9, { place: "長樂" }), pt("b", 114.3, 36.1, { place: "長樂" })]);
    expect(far).toHaveLength(2);
  });

  it("选中的人、葬地、导览 / 行迹站不聚合（各有含义与点击回调）；不同 kind 不混", () => {
    const cs = clusterPoints([
      pt("f", 120, 30, { kind: "focus" }),
      pt("bu", 120, 30, { kind: "burial" }),
      pt("t1", 120, 30, { kind: "tour", n: 1, stop: 0 }),
      pt("t2", 120, 30, { kind: "tour", n: 2, stop: 1 }),
      pt("r1", 120, 30, { kind: "related" }),
      pt("a1", 120, 30),
    ]);
    expect(cs).toHaveLength(6);
    expect(cs[2].members[0].stop).toBe(0);
  });

  it("全体坐标不确定才画空心；混入确定的就画实心、画在确定的那一点上", () => {
    const allLow = clusterPoints([pt("a", 120, 30, { low: true }), pt("b", 120, 30.05, { low: true })]);
    expect(allLow[0].low).toBe(true);
    const mixed = clusterPoints([pt("a", 120, 30, { low: true }), pt("b", 120, 30.05)]);
    expect(mixed[0].low).toBe(false);
    expect([mixed[0].lon, mixed[0].lat]).toEqual([120, 30.05]);
  });

  it("点大小：单人不变（与原来一致），人越多越大，有上限", () => {
    expect(clusterRadius("base", 1)).toBe(2.6);
    expect(clusterRadius("alive", 1)).toBe(5);
    expect(clusterRadius("alive", 3)).toBeGreaterThan(clusterRadius("alive", 2));
    expect(clusterRadius("alive", 500)).toBe(12);
  });
});

describe("佛教史地图：古地名 / 今地名（DILA 地名库）", () => {
  const people = placesData.people as unknown as Record<string, { o?: [number, number, string, string, string] }>;
  const [id, rec] = Object.entries(people).find(([, r]) => r.o?.[2] === "錢塘")!;
  const o = rec.o!;

  it("按人查籍贯：坐标对得上才给古地名、今地名与可信度", () => {
    expect(placeOf(pt(id, o[0], o[1]))).toEqual({ name: "錢塘", modern: "浙江省杭州市", low: false });
    // 坐标对不上（数据重新生成过）：宁可不显示
    expect(placeOf(pt(id, o[0] + 1, o[1]))).toBeNull();
    // 导览站不是籍贯
    expect(placeOf(pt(id, o[0], o[1], { kind: "tour" }))).toBeNull();
  });

  it("DILA 可信度不是 high 的籍贯 → low（空心）", () => {
    const [lid, lrec] = Object.entries(people).find(([, r]) => r.o && r.o[3] !== "high")!;
    expect(placeOf(pt(lid, lrec.o![0], lrec.o![1]))?.low).toBe(true);
  });

  it("今地名只是 DILA <district> 摘到省 + 地级市：没有横杠、不带区县、不写已撤销的巢湖市", () => {
    for (const r of Object.values(placesData.people as Record<string, Record<string, unknown[]>>)) {
      for (const row of Object.values(r)) {
        const modern = row[4] as string;
        expect(modern).not.toMatch(/-|縣$|巢湖市/);
        if (row[2] === "吳江") expect(modern).toBe("江蘇省蘇州市"); // DILA：…-蘇州市-吳江區
      }
    }
  });

  it("簇里今地名不一致就不写；古地名去重", () => {
    const c = clusterPoints([pt("a", 120, 30, { place: "甲" }), pt("b", 120, 30.01, { place: "乙" }), pt("c", 120, 30.02, { place: "甲" })])[0];
    expect(clusterPlaceNames(c)).toEqual(["甲", "乙"]);
    c.places[1] = { name: "乙", modern: "某省某市", low: false };
    c.places[0] = { name: "甲", modern: "另省另市", low: false };
    expect(clusterModern(c)).toBe("");
  });
});

// 两套底图的晕渲相关图层（2026-12-01 从 MapTiler style.json 抄下）
const LANDSCAPE = [
  { id: "Hillshade", type: "hillshade", paint: { "hillshade-exaggeration": ["interpolate", ["linear"], ["zoom"], 7.9, 0, 8, 0.1, 12, 0.3, 22, 0.5] } },
  { id: "Hand-drawn hillshade", type: "raster", paint: { "raster-contrast": 0.25, "raster-opacity": ["interpolate", ["linear"], ["zoom"], 0, 1, 2, 0.8, 4, 0.8, 6, 0.6, 9, 0.3, 22, 0.1] } },
  { id: "Land Gradient", type: "raster", paint: { "raster-contrast": 0.05 } },
];

describe("佛教史地图：晕渲调淡", () => {
  it("手绘晕渲 0–4 级不透明度从 0.8 压到一半左右，缩放级（输入）不动；其他栅格层不动", () => {
    const s = softenHillshade({ layers: JSON.parse(JSON.stringify(LANDSCAPE)) }, 0.5);
    const hand = s.layers.find((l: { id: string }) => l.id === "Hand-drawn hillshade").paint["raster-opacity"];
    expect(hand).toEqual(["interpolate", ["linear"], ["zoom"], 0, 0.5, 2, 0.4, 4, 0.4, 6, 0.3, 9, 0.15, 22, 0.05]);
    expect(s.layers.find((l: { id: string }) => l.id === "Hillshade").paint["hillshade-exaggeration"]).toEqual([
      "interpolate", ["linear"], ["zoom"], 7.9, 0, 8, 0.05, 12, 0.15, 22, 0.25,
    ]);
    expect(s.layers.find((l: { id: string }) => l.id === "Land Gradient").paint).toEqual({ "raster-contrast": 0.05 });
  });
});

describe("佛教史地图：佛教重镇古名层", () => {
  const base = () => ({
    sources: {} as Record<string, unknown>,
    layers: [{ id: "City labels", type: "symbol" }, { id: "hm-capitals-label", type: "symbol" }, { id: "Country labels", type: "symbol" }],
  });

  it("设计要求的重镇都在，坐标全部带 DILA 地名库编号", () => {
    const names = SACRED_PLACES.map((s) => s.n);
    for (const n of ["長安", "洛陽", "建康", "廬山", "五臺山", "天台山", "嵩山", "峨眉山", "九華山", "普陀山"]) expect(names).toContain(n);
    for (const s of SACRED_PLACES) expect(s.pl).toMatch(/^PL\d{12}$/);
  });

  it("插在省会层之上；简体界面转简体；深浅两套配色与省会层不同", () => {
    const light = addSacredPlaces(base(), { dark: false, localize: (x) => localizeHan(x, "zh") });
    const ids = light.layers.map((l: { id: string }) => l.id);
    expect(ids.indexOf(SACRED_DOT_LAYER)).toBe(ids.indexOf("hm-capitals-label") + 1);
    expect(ids.indexOf(SACRED_LABEL_LAYER)).toBe(ids.indexOf(SACRED_DOT_LAYER) + 1);
    const feats = (light.sources[SACRED_SOURCE] as { data: { features: { properties: { name: string } }[] } }).data.features;
    expect(feats.map((f) => f.properties.name)).toContain("五台山");
    const lbl = (s: ReturnType<typeof base>) => s.layers.find((l: { id: string }) => l.id === SACRED_LABEL_LAYER) as unknown as { paint: Record<string, string> };
    expect(lbl(light).paint["text-color"]).toBe(SACRED_COLORS.light.text);
    const dark = addSacredPlaces(base(), { dark: true, localize: (x) => x });
    expect(lbl(dark).paint["text-color"]).toBe(SACRED_COLORS.dark.text);
  });
});
