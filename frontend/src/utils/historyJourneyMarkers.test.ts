import { describe, expect, it } from "vitest";
import { groupStops, stopNumbers } from "./historyTimeline";
import JR from "../../public/history-journeys.json";

describe("行迹地图：同地多站合成一个点", () => {
  it("站号标签：连续的写区间，不连续的用间隔号", () => {
    expect(stopNumbers([8, 9, 10])).toBe("9–11");
    expect(stopNumbers([0, 4, 6])).toBe("1·5·7");
    expect(stopNumbers([3])).toBe("4");
    expect(stopNumbers([0, 1, 5])).toBe("1·2·6");
  });

  it("鸠摩罗什：龟兹三次（1·5·7，含新寺则 1·5·6·7）、长安与逍遥园（9–11）各合成一个点", () => {
    const stops = (JR as { journeys: Record<string, { stops: Array<{ n: string; lon: number; lat: number }> }> }).journeys
      .A001583.stops;
    const labels = groupStops(stops).map((g) => [stopNumbers(g.idx), [...new Set(g.idx.map((i) => stops[i].n))].join("·")]);
    const byName = Object.fromEntries(labels.map(([nl, n]) => [n, nl]));
    const qiuci = Object.entries(byName).find(([n]) => n.includes("龜茲"));
    const changan = Object.entries(byName).find(([n]) => n.includes("長安"));
    expect(qiuci?.[1]).toMatch(/^1·5/);
    expect(changan?.[1]).toBe("9–11");
    // 合并后没有两个点落在同一处
    const keys = groupStops(stops).map((g) => `${stops[g.idx[0]].lon.toFixed(1)},${stops[g.idx[0]].lat.toFixed(1)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
