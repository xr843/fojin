import { describe, expect, it } from "vitest";
import type { ChatMessageItem } from "../api/client";
import { mergeFreshIntoCopy } from "./sessionCopies";

const m = (id: number, content: string, feedback: string | null = null): ChatMessageItem =>
  ({ id, role: "assistant", content, sources: null, feedback, created_at: "2026-12-01T00:00:00Z" });

describe("mergeFreshIntoCopy：副本换成服务器最新内容", () => {
  const shown = [m(10, "甲"), m(11, "乙")];

  it("读者没动过：整份换掉", () => {
    const fresh = [m(10, "甲"), m(11, "乙"), m(12, "丙")];
    expect(mergeFreshIntoCopy(shown, shown, fresh)).toBe(fresh);
  });

  it("读者刚点了赞：新消息照样出现，赞也保留", () => {
    const prev = [m(10, "甲"), m(11, "乙", "up")];
    const out = mergeFreshIntoCopy(prev, shown, [m(10, "甲"), m(11, "乙"), m(12, "丙")]);
    expect(out.map((x) => [x.id, x.feedback])).toEqual([[10, null], [11, "up"], [12, null]]);
  });

  it("别的设备上点的赞不被旧副本盖掉", () => {
    const prev = [m(10, "甲", "down"), m(11, "乙")];
    const out = mergeFreshIntoCopy(prev, shown, [m(10, "甲"), m(11, "乙", "up")]);
    expect(out.map((x) => x.feedback)).toEqual(["down", "up"]);
  });

  it("已加载的更早消息保留在前面，不重复", () => {
    const prev = [m(1, "很早"), ...shown];
    const out = mergeFreshIntoCopy(prev, shown, [m(11, "乙"), m(12, "丙")]);
    expect(out.map((x) => x.id)).toEqual([1, 10, 11, 12]);   // 10 已不在最新一页里，中间不能缺
  });
});
