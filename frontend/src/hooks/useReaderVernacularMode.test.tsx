import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { READER_VERNACULAR_KEY, useReaderVernacularMode } from "./useReaderVernacularMode";

afterEach(() => {
  localStorage.removeItem(READER_VERNACULAR_KEY);
});

describe("useReaderVernacularMode", () => {
  it("默认关；打开后写进 localStorage（键 fojin.reader.vernacular），关掉后清除", () => {
    const { result } = renderHook(() => useReaderVernacularMode());
    expect(result.current[0]).toBe(false);

    act(() => result.current[1](true));
    expect(result.current[0]).toBe(true);
    expect(localStorage.getItem("fojin.reader.vernacular")).toBe("1");

    act(() => result.current[1](false));
    expect(result.current[0]).toBe(false);
    expect(localStorage.getItem("fojin.reader.vernacular")).toBeNull();
  });

  it("上次开着：再进来仍是开的", () => {
    localStorage.setItem("fojin.reader.vernacular", "1");
    const { result } = renderHook(() => useReaderVernacularMode());
    expect(result.current[0]).toBe(true);
  });

  it("同一页里两处调用共享同一个值（工具栏按钮与段落组件不会各说各话）", () => {
    const a = renderHook(() => useReaderVernacularMode());
    const b = renderHook(() => useReaderVernacularMode());
    act(() => a.result.current[1](true));
    expect(b.result.current[0]).toBe(true);
  });
});
