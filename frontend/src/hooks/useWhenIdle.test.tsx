import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWhenIdle } from "./useWhenIdle";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useWhenIdle", () => {
  it("条件满足后等浏览器空闲才变 true：佛教史的地图要等时间轴画出来再初始化", () => {
    let idle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => ((idle = cb), 1));
    vi.stubGlobal("cancelIdleCallback", () => {});
    const { result, rerender } = renderHook(({ on }) => useWhenIdle(on), { initialProps: { on: false } });
    expect(result.current).toBe(false);
    expect(idle).toBeUndefined(); // 数据没到，不排队
    rerender({ on: true });
    expect(result.current).toBe(false);
    act(() => idle!());
    expect(result.current).toBe(true);
    rerender({ on: false }); // 一旦就绪就不再收回，地图不会被拆掉重建
    expect(result.current).toBe(true);
  });

  it("没有 requestIdleCallback 的浏览器（Safari）退回定时器", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const { result } = renderHook(() => useWhenIdle(true));
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(400));
    expect(result.current).toBe(true);
  });
});
