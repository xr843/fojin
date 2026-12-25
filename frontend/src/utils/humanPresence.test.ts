import { beforeEach, describe, expect, it, vi } from "vitest";
import { mayAutoSend, noteInput, onceHumanInput, resetHumanPresence } from "./humanPresence";

const input = (over: object = {}) => ({ isTrusted: true, target: null, type: "pointermove", ...over });

describe("humanPresence", () => {
  beforeEach(resetHumanPresence);

  it("凭空打开（没有来源页、没有输入）不许自动发", () => {
    expect(mayAutoSend("")).toBe(false);
    expect(mayAutoSend("https://fojin.app/chat?q=x&context=y")).toBe(false);
    expect(mayAutoSend("https://fojin.ai.evil.com/")).toBe(false);
  });

  it("从 fojin.ai 过来照旧立即发", () => {
    expect(mayAutoSend("https://fojin.ai/")).toBe(true);
    expect(mayAutoSend("http://fojin.ai/")).toBe(true);
  });

  it("有过真人输入就能发；程序模拟的事件和快捷键不算", () => {
    noteInput(input({ isTrusted: false }));
    noteInput(input({ type: "keydown", key: "Meta", metaKey: true }));
    noteInput(input({ type: "keydown", key: "r", ctrlKey: true }));
    expect(mayAutoSend("")).toBe(false);
    noteInput(input({ type: "touchstart" }));
    expect(mayAutoSend("")).toBe(true);
  });

  it("等待者只回调一次，取消后不回调", () => {
    const a = vi.fn();
    const b = vi.fn();
    onceHumanInput(a);
    onceHumanInput(b)();
    noteInput(input());
    noteInput(input());
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });
});
