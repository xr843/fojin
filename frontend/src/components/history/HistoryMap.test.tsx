import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { forwardRef, useImperativeHandle, type ReactNode } from "react";
import HistoryMap, { HistoryMapLegend, type MapPoint } from "./HistoryMap";
import { SILKROAD_BOUNDS } from "./historyMapLayers";
import { isHistoryMapWarm, resetHistoryMapWarm } from "./historyMapWarm";

// WebGL-free stand-in：记下 HistoryMap 交给地图的 props，镜头方法换成 spy
const mapProps: Array<Record<string, unknown>> = [];
// cameraForBounds：窄面板框住中国本部只要 3 级（< 3.6，沿用 3.6）；测试可改成宽画布的 4.6
const canvas = document.createElement("canvas");
const container = document.createElement("div");
const camera = {
  fitBounds: vi.fn(),
  flyTo: vi.fn(),
  jumpTo: vi.fn(),
  stop: vi.fn(),
  cameraForBounds: vi.fn(() => ({ zoom: 3 })),
  getZoom: () => 3.6,
  getCanvas: () => canvas,
  getContainer: () => container,
};
const layerProps: Array<Record<string, unknown>> = [];
const attribProps: Array<Record<string, unknown>> = [];
vi.mock("react-map-gl/maplibre", () => ({
  Map: forwardRef((props: Record<string, unknown> & { children?: ReactNode }, ref) => {
    useImperativeHandle(ref, () => camera, []);
    mapProps.push(props);
    return <div data-testid="map">{props.children}</div>;
  }),
  Source: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Layer: (props: Record<string, unknown>) => {
    layerProps.push(props);
    return null;
  },
  AttributionControl: (props: Record<string, unknown>) => {
    attribProps.push(props);
    return null;
  },
  useMap: () => ({ current: camera }),
  Popup: ({ children }: { children?: ReactNode }) => <div className="popup">{children}</div>,
}));

const last = () => mapProps[mapProps.length - 1] as Record<string, (e: unknown) => void>;
/** 模拟在 hm-points 第 cid 个点上的鼠标事件 */
const onPoint = (cid: number, extra: Record<string, unknown> = {}) => ({
  features: [{ layer: { id: "hm-points" }, properties: { cid, stop: -1, person: "", ...extra } }],
});

const P = (id: string, lon: number, lat: number, extra: Partial<MapPoint> = {}): MapPoint => ({
  id,
  lon,
  lat,
  label: `人${id}`,
  kind: "alive",
  person: id,
  place: "某地",
  ...extra,
});
// 同一处 7 人（悬停只列 5 个 + 「等 7 人」）、另一处 1 人
const SEVEN = Array.from({ length: 7 }, (_, i) => P(`p${i}`, 120, 30 + i * 0.01));
const POINTS = [...SEVEN, P("solo", 100, 25, { place: "他处" })];

async function renderMap(props: Partial<Parameters<typeof HistoryMap>[0]> = {}) {
  const onPick = vi.fn();
  const onPickStop = vi.fn();
  const utils = render(
    <HistoryMap points={POINTS} edges={[]} focus={[]} dark={false} onPick={onPick} onPickStop={onPickStop} attribution="DILA" {...props} />,
  );
  await screen.findByTestId("map");
  return { ...utils, onPick, onPickStop };
}

beforeEach(() => {
  resetHistoryMapWarm();
  mapProps.length = 0;
  layerProps.length = 0;
  camera.fitBounds.mockClear();
  camera.flyTo.mockClear();
  camera.jumpTo.mockClear();
  camera.stop.mockClear();
  attribProps.length = 0;
  camera.cameraForBounds.mockImplementation(() => ({ zoom: 3 }));
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ layers: [], sources: {} }) } as Response)));
});
afterEach(() => vi.unstubAllGlobals());

describe("HistoryMap 可读性", () => {
  it("默认视野与原来一样（中国本部 112,32 / 3.6 级）；地图内切到「东传之路」框住天竺西域并通知外面", async () => {
    const onExtentChange = vi.fn();
    await renderMap({ onExtentChange });
    expect(last().initialViewState).toEqual({ longitude: 112, latitude: 32, zoom: 3.6 });
    const china = screen.getByRole("button", { name: "中国本部" });
    const silk = screen.getByRole("button", { name: "东传之路" });
    expect(china).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(silk);
    expect(silk).toHaveAttribute("aria-pressed", "true");
    expect(onExtentChange).toHaveBeenCalledWith("silkroad");
    expect(camera.fitBounds).toHaveBeenCalledWith(SILKROAD_BOUNDS, expect.anything());
    fireEvent.click(china);
    expect(camera.flyTo).toHaveBeenCalledWith(expect.objectContaining({ center: [112, 32], zoom: 3.6 }));
  });

  it("全屏宽画布：「中国本部」按中国本部范围放大（3.6 级会把印度、中亚都框进来）", async () => {
    camera.cameraForBounds.mockImplementation(() => ({ zoom: 4.6 }));
    const { unmount } = await renderMap({ extent: "silkroad" });
    fireEvent.click(screen.getByRole("button", { name: "中国本部" }));
    expect(camera.flyTo).toHaveBeenCalledWith(expect.objectContaining({ center: [112, 32], zoom: 4.6 }));
    unmount();
    // 打开时就是中国本部：拿到地图就放大
    await renderMap();
    expect(camera.jumpTo).toHaveBeenCalledWith({ zoom: 4.6 });
  });

  it("籍贯圆点、人数、连线画在省会层之下（重镇古名不被圆点切断）；行迹站与人名仍在最上层", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ layers: [{ id: "City labels", type: "symbol", source: "openmaptiles", "source-layer": "place", filter: ["==", "class", "city"], paint: {}, layout: {} }], sources: {} }) } as Response)));
    await renderMap();
    const before = Object.fromEntries(layerProps.map((l) => [l.id as string, l.beforeId]));
    for (const id of ["hm-points", "hm-count", "hm-edges-solid", "hm-edges-gap"]) expect(before[id]).toBe("hm-capitals-label");
    for (const id of ["hm-tour", "hm-tour-n", "hm-labels"]) expect(before[id]).toBeUndefined();
  });

  it("extent=silkroad 一打开就是东传之路视野；外面改 extent 镜头跟着切", async () => {
    const { rerender, onPick } = await renderMap({ extent: "silkroad" });
    expect(last().initialViewState).toMatchObject({ bounds: SILKROAD_BOUNDS });
    rerender(<HistoryMap points={POINTS} edges={[]} focus={[]} dark={false} onPick={onPick} attribution="DILA" extent="china" />);
    expect(camera.flyTo).toHaveBeenCalledWith(expect.objectContaining({ center: [112, 32] }));
    expect(screen.getByRole("button", { name: "中国本部" })).toHaveAttribute("aria-pressed", "true");
  });

  it("手机人物卡里的小地图（compactAttribution）默认不放切换按钮；图例默认不显示、showLegend 才有", async () => {
    const { unmount } = await renderMap({ compactAttribution: true });
    expect(screen.queryByRole("button", { name: "东传之路" })).toBeNull();
    expect(screen.queryByRole("list", { name: "图例" })).toBeNull();
    unmount();
    await renderMap({ showLegend: true });
    expect(screen.getByRole("list", { name: "图例" })).toBeInTheDocument();
  });

  it("悬停聚合点：古地名 + 最多 5 个名字 + 「等 7 人」", async () => {
    await renderMap();
    act(() => last().onMouseMove(onPoint(0)));
    const tip = screen.getByTestId("hm-tip");
    expect(tip).toHaveTextContent("某地");
    expect(tip).toHaveTextContent("人p0、人p1、人p2、人p3、人p4");
    expect(tip).not.toHaveTextContent("人p5");
    expect(tip).toHaveTextContent("等 7 人");
    act(() => last().onMouseLeave(undefined));
    expect(screen.queryByTestId("hm-tip")).toBeNull();
  });

  it("点多人聚合点：不直接打开某人，弹出名单，点名字才选人", async () => {
    const { onPick } = await renderMap();
    act(() => last().onClick(onPoint(0)));
    expect(onPick).not.toHaveBeenCalled();
    const pinned = screen.getByTestId("hm-tip-pinned");
    fireEvent.click(within(pinned).getByRole("button", { name: "人p6" }));
    expect(onPick).toHaveBeenCalledWith("p6");
  });

  it("点单人点、行迹站：回调与原来一样", async () => {
    const { onPick, onPickStop } = await renderMap();
    act(() => last().onClick(onPoint(1, { person: "solo" })));
    expect(onPick).toHaveBeenCalledWith("solo");
    act(() => last().onClick({ features: [{ layer: { id: "hm-tour" }, properties: { stop: 3 } }] }));
    expect(onPickStop).toHaveBeenCalledWith(3);
  });
});

// 每次点「佛教史」地图都重建、前后空白约 0.9 秒（2027-01-02 用户反馈「每次点都卡一下」）
describe("HistoryMap 离开再回来", () => {
  it("地图收着复用；底图样式只取一次，第二次打开立刻就有", async () => {
    const { unmount } = await renderMap({ dark: true, traditional: true });
    expect(last().reuseMaps).toBe(true);
    const first = last().mapStyle;
    unmount();
    mapProps.length = 0;
    vi.mocked(fetch).mockClear();
    render(<HistoryMap points={POINTS} edges={[]} focus={[]} dark traditional onPick={vi.fn()} attribution="DILA" />);
    // 不等任何异步：第一次渲染就有地图，且是同一份样式（换了对象地图会重载底图）
    expect(screen.getByTestId("map")).toBeInTheDocument();
    expect(last().mapStyle).toBe(first);
    await act(async () => {});
    expect(fetch).not.toHaveBeenCalled();
  });

  it("拿到地图先停下动画、全部归位，再看该看的地方（上次可能放大过、给人物卡让过边）", async () => {
    await renderMap({ focus: [[108.9, 34.2]] });
    expect(camera.stop).toHaveBeenCalled();
    expect(camera.jumpTo.mock.calls[0][0]).toEqual({
      center: [112, 32],
      zoom: 3.6,
      bearing: 0,
      pitch: 0,
      padding: { top: 0, left: 0, right: 0, bottom: 0 },
    });
    expect(camera.flyTo).toHaveBeenCalledWith(expect.objectContaining({ center: [108.9, 34.2], duration: 0 }));
    expect(camera.stop.mock.invocationCallOrder[0]).toBeLessThan(camera.jumpTo.mock.invocationCallOrder[0]);
    expect(camera.jumpTo.mock.invocationCallOrder[0]).toBeLessThan(camera.flyTo.mock.invocationCallOrder[0]);
  });

  it("收着的时候显卡资源被收回：哪怕后来归还了，也另建一张", async () => {
    expect(isHistoryMapWarm()).toBe(false);
    (await renderMap()).unmount();
    expect(isHistoryMapWarm()).toBe(true);
    canvas.dispatchEvent(new Event("webglcontextlost"));
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    expect(isHistoryMapWarm()).toBe(false);
    await renderMap();
    expect(last().reuseMaps).toBe(false);
  });

  it("容器被焦点带着滚动就归零（复用换了容器，maplibre 自带的防护不在了）", async () => {
    await renderMap();
    container.scrollTop = 151;
    container.dispatchEvent(new Event("scroll"));
    expect(container.scrollTop).toBe(0);
  });

  it("默认看「东传之路」的（全屏地图）：拿到地图就框住天竺西域，不带动画", async () => {
    await renderMap({ extent: "silkroad" });
    expect(camera.fitBounds).toHaveBeenCalledWith(SILKROAD_BOUNDS, { padding: 24, duration: 0 });
  });

  it("手机人物卡小地图：署名一开始收成「ⓘ」；别处保持展开", async () => {
    container.innerHTML = '<div class="maplibregl-ctrl-attrib maplibregl-compact-show"></div>';
    const attrib = container.firstElementChild!;
    (await renderMap()).unmount();
    expect(attrib).toHaveClass("maplibregl-compact-show");
    await renderMap({ compactAttribution: true });
    expect(attrib).not.toHaveClass("maplibregl-compact-show");
  });

  it("署名随组件挂上（写在建地图参数里的，复用时不会更新）", async () => {
    await renderMap({ attribution: "新署名" });
    expect(last().attributionControl).toBe(false);
    expect(attribProps[attribProps.length - 1]).toMatchObject({ compact: true, customAttribution: "新署名" });
  });

  it("底图取不到（如 403）不留坏样式，下次打开重新取", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) } as Response)));
    const props = { points: POINTS, edges: [], focus: [] as Array<[number, number]>, dark: true, traditional: false, onPick: vi.fn(), attribution: "DILA" };
    const { unmount } = render(<HistoryMap {...props} />);
    await act(async () => {});
    expect(screen.queryByTestId("map")).toBeNull();
    unmount();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ layers: [], sources: {} }) } as Response)));
    render(<HistoryMap {...props} />);
    expect(await screen.findByTestId("map")).toBeInTheDocument();
  });
});

describe("HistoryMapLegend", () => {
  it("籍贯 / 葬地 / 行迹站 / 空心＝坐标不确定 / 人数 / 重镇 六项", () => {
    render(<HistoryMapLegend />);
    const items = within(screen.getByRole("list", { name: "图例" })).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual(["籍贯", "葬地", "1行迹 / 导览站", "空心＝坐标不确定", "3数字＝同地人数", "佛教重镇（古名）"]);
  });
});
