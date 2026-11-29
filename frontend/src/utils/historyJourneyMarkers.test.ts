import { describe, expect, it } from "vitest";
import { groupStops, placeNames, stopNumbers } from "./historyTimeline";
import JR from "../../public/history-journeys.json";

describe("行迹地图：同地多站合成一个点", () => {
  it("站号标签：逐个列出，超过 4 站列前 4 个加省略号", () => {
    expect(stopNumbers([8, 9, 10])).toBe("9、10、11");
    expect(stopNumbers([0, 4, 5, 6])).toBe("1、5、6、7");
    expect(stopNumbers([3])).toBe("4");
    expect(stopNumbers([0, 2, 4, 6, 8])).toBe("1、3、5、7…");
  });

  it("鸠摩罗什：龟兹与新寺（1、5、6、7）、长安与逍遥园（9、10、11）各合成一个点", () => {
    const stops = (JR as { journeys: Record<string, { stops: Array<{ n: string; lon: number; lat: number }> }> }).journeys
      .A001583.stops;
    const labels = groupStops(stops).map((g) => [stopNumbers(g.idx), [...new Set(g.idx.map((i) => stops[i].n))].join("·")]);
    const byName = Object.fromEntries(labels.map(([nl, n]) => [n, nl]));
    const qiuci = Object.entries(byName).find(([n]) => n.includes("龜茲"));
    const changan = Object.entries(byName).find(([n]) => n.includes("長安"));
    expect(qiuci?.[1]).toBe("1、5、6、7");
    expect(changan?.[1]).toBe("9、10、11");
    // 合并后没有两个点落在同一处
    const keys = groupStops(stops).map((g) => `${stops[g.idx[0]].lon.toFixed(1)},${stops[g.idx[0]].lat.toFixed(1)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("合并点地名：两个以内照写，更多写前两个加「等 N 处」", () => {
    const more = (n: number) => `等 ${n} 处`;
    expect(placeNames(["长安", "逍遥园"], more)).toBe("长安·逍遥园");
    expect(placeNames(["摩揭陀国", "伽耶城", "伽耶山", "大菩提寺"], more)).toBe("摩揭陀国·伽耶城等 4 处");
  });
});
