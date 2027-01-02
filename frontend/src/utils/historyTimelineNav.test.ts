import { describe, expect, it } from "vitest";
import EVENTS_DATA from "../data/historyEvents.json";
import { laneHints, placeEvents, rowForYears, type HistoryPerson, type PlacedPerson } from "./historyTimeline";

const at = (id: string, start: number, end: number, row: number): PlacedPerson => ({
  person: { id } as HistoryPerson,
  span: { start, end, kind: "full", approx: false },
  row,
});
const x = (y: number) => 24 + y * 2.2;

describe("大事名的排布（真实年表）", () => {
  const events = EVENTS_DATA.events.slice().sort((a, b) => a.y - b.y);
  const box = (p: ReturnType<typeof placeEvents<(typeof events)[number]>>[number], px: number) => {
    const left = 24 + p.ev.y * px - 5;
    const w = p.ev.s.length * 12 + 20;
    return p.label === "right" ? [left, left + w] : p.label === "left" ? [left + 12 - w, left + 12] : [left, left + 12];
  };

  it("默认刻度：43 件都有名字", () => {
    const placed = placeEvents(events, x, 4);
    expect(placed).toHaveLength(events.length);
    expect(placed.filter((p) => p.label === "compact")).toEqual([]);
  });

  it.each([1, 1.5, 2.2, 3.2, 4.6, 6.5])("每年 %s 像素：同一行里谁也不压谁（原先「不敬王者论」的菱形压住「法显西行」）", (px) => {
    const placed = placeEvents(events, (y) => 24 + y * px, 4);
    for (const a of placed)
      for (const b of placed) {
        if (a === b || a.row !== b.row || a.ev.y > b.ev.y) continue;
        expect(box(a, px)[1], `${a.ev.s} / ${b.ev.s}`).toBeLessThanOrEqual(box(b, px)[0]);
      }
  });
});

describe("眼前没人的泳道指方向", () => {
  const items = [at("maoteng", 13, 73, 1), at("xuanzang", 602, 664, 4), at("kuiji", 632, 682, 5), at("ouyang", 1871, 1943, 4)];
  const lanes = [
    { key: "译经", firstRow: 0, rows: 3, count: 1 },
    { key: "唯识", firstRow: 3, rows: 3, count: 3 },
  ];
  const win = (left: number) => ({ left, right: left + 1000, firstRow: 0, lastRow: 10 });

  it("停在公元初年：唯识往右，最近的是玄奘；译经有人，不提示", () => {
    expect(laneHints(items, lanes, 6, win(0), x)).toEqual([{ lane: "唯识", side: "right", id: "xuanzang" }]);
  });
  it("停在宋代：译经往左；唯识两头都有人，指近的那头", () => {
    expect(laneHints(items, lanes, 6, win(x(900)), x)).toEqual([
      { lane: "译经", side: "left", id: "maoteng" },
      { lane: "唯识", side: "left", id: "kuiji" },
    ]);
  });
  it("泳道不在画面里：不提示", () => {
    expect(laneHints(items, lanes, 6, { ...win(0), lastRow: 2 }, x)).toEqual([]);
  });
  it("按年代看（没有泳道）：二十行里只剩一位，也提示", () => {
    const many = [at("a", 30, 200, 19), ...Array.from({ length: 19 }, (_, i) => at(`b${i}`, 900 + i, 960, i))];
    expect(laneHints(many, [], 20, { left: 0, right: 1000, firstRow: 0, lastRow: 19 }, x)).toEqual([{ lane: "", side: "right", id: "b0" }]);
  });
});

describe("方向提示不来回打转", () => {
  it("一路点下去：只往一个方向走，直到没有更远的人", () => {
    // 二十行里稀稀拉拉三个人：跳到哪个都算「没什么人」
    const few = [at("a", 30, 200, 19), at("b", 700, 760, 18), at("c", 1300, 1360, 17)];
    let left = 0;
    let side: "left" | "right" = "right";
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      const [h] = laneHints(few, [], 20, { left, right: left + 1000, firstRow: 0, lastRow: 19 }, x, side);
      if (!h) break;
      seen.push(h.id);
      side = h.side;
      const p = few.find((f) => f.person.id === h.id)!;
      left = Math.max(0, h.side === "right" ? x(p.span.start) - 300 : x(p.span.end) - 700);
    }
    expect(seen).toEqual(["b", "c"]);
  });
});

describe("跳到朝代时停在哪一行", () => {
  const ming = Array.from({ length: 12 }, (_, i) => at(`m${i}`, 1500, 1580, 40 + i));
  const items = [at("han", 30, 90, 0), ...ming];
  it("眼前那几行没有明代的人：挪到明代人最密的地方", () => {
    expect(rowForYears(items, 1368, 1644, 0, 12)).toBe(40);
  });
  it("眼前已经不少：不动", () => {
    expect(rowForYears(items, 1368, 1644, 44, 12)).toBe(44);
  });
});
