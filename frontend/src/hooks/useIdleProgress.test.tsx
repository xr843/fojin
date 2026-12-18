import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useIdleProgress } from "./useIdleProgress";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useIdleProgress", () => {
  it("每次浏览器空闲加一批，直到总数；一次只排一个回调，不会一口气做完", () => {
    const queue: (() => void)[] = [];
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => (queue.push(cb), queue.length));
    vi.stubGlobal("cancelIdleCallback", () => {});
    const { result } = renderHook(() => useIdleProgress(10, true, 4));
    expect(result.current).toBe(0);
    expect(queue.length).toBe(1);
    act(() => queue.shift()!());
    expect(result.current).toBe(4);
    act(() => queue.shift()!());
    expect(result.current).toBe(8);
    act(() => queue.shift()!());
    expect(result.current).toBe(10);
    expect(queue.length).toBe(0); // 到总数就停
  });

  it("还没就绪时不排队，返回 0", () => {
    const queue: (() => void)[] = [];
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => (queue.push(cb), 1));
    vi.stubGlobal("cancelIdleCallback", () => {});
    const { result } = renderHook(() => useIdleProgress(10, false, 4));
    expect(result.current).toBe(0);
    expect(queue.length).toBe(0);
  });

  it("没有 requestIdleCallback 的浏览器（Safari）退回定时器", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const { result } = renderHook(() => useIdleProgress(5, true, 5));
    expect(result.current).toBe(0);
    act(() => vi.advanceTimersByTime(400));
    expect(result.current).toBe(5);
  });
});
