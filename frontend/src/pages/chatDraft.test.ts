import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, loadChatDraft, saveChatDraft } from "./chatDraft";

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => { m.set(k, String(v)); },
  };
}

describe("chatDraft", () => {
  it("重载后恢复没发出去的长问题", () => {
    const s = memStorage();
    const text = "请问《大智度论》卷一说「如是我闻」…".repeat(20);
    saveChatDraft(text, 1000, s);
    expect(loadChatDraft(2000, s)).toBe(text);
  });

  it("发送后输入框清空 → 草稿删除", () => {
    const s = memStorage();
    saveChatDraft("什么是空性", 1000, s);
    saveChatDraft("", 1500, s);
    expect(loadChatDraft(2000, s)).toBe("");
    expect(s.length).toBe(0);
  });

  it("超过 12 小时的旧草稿不恢复", () => {
    const s = memStorage();
    saveChatDraft("昨天的问题", 0, s);
    expect(loadChatDraft(DRAFT_TTL_MS + 1, s)).toBe("");
  });

  it("存储坏数据或不可用时不崩", () => {
    const s = memStorage();
    s.setItem("fojin.chat.draft", "{坏");
    expect(loadChatDraft(0, s)).toBe("");
    expect(loadChatDraft(0, null)).toBe("");
    expect(() => saveChatDraft("x", 0, null)).not.toThrow();
  });
});
