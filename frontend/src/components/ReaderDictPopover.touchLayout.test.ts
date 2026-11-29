import { describe, expect, it } from "vitest";
import {
  TOUCH_BOTTOM_RESERVE,
  TOUCH_HANDLE_H,
  TOUCH_LOCATOR_H,
  TOUCH_NATIVE_BAR_H,
  TOUCH_TOP_RESERVE,
  touchPopoverLayout,
} from "./ReaderDictPopover.types";

// 安卓真机（390×844 视口，2026-11-29）：系统选字菜单在选区上方约 64px 内、把手在选区下方约 40px 内、
// Chrome 点按搜索卡片占底部约 96px。浮层与行号浮条都不能落进这三块。
const VH = 844;

function overlaps(a0: number, a1: number, b0: number, b1: number) {
  return Math.max(a0, b0) < Math.min(a1, b1);
}

describe("触屏划词浮层布局", () => {
  it("选区在屏幕中上部：浮层放在把手下方，不进系统菜单、不进底部卡片", () => {
    const L = touchPopoverLayout(300, 324, VH);
    expect(L.below).toBe(true);
    const top = L.top!;
    expect(top).toBeGreaterThanOrEqual(324 + TOUCH_HANDLE_H);
    expect(top + L.maxHeight).toBeLessThanOrEqual(VH - TOUCH_BOTTOM_RESERVE);
    // 行号浮条在系统菜单上方，也不压顶栏
    expect(overlaps(L.locatorTop, L.locatorTop + TOUCH_LOCATOR_H, 300 - TOUCH_NATIVE_BAR_H, 300)).toBe(false);
    expect(L.locatorTop).toBeGreaterThanOrEqual(TOUCH_TOP_RESERVE);
  });

  it("选区靠近底部：浮层放到系统菜单与行号浮条之上，底边不进系统菜单", () => {
    const L = touchPopoverLayout(640, 664, VH);
    expect(L.below).toBe(false);
    const popBottomEdge = VH - L.bottom!;
    expect(popBottomEdge).toBeLessThanOrEqual(640 - TOUCH_NATIVE_BAR_H);
    expect(popBottomEdge - L.maxHeight).toBeGreaterThanOrEqual(TOUCH_TOP_RESERVE);
    // 浮条在浮层与系统菜单之间：不压系统菜单、不压浮层、不压把手
    expect(L.locatorTop + TOUCH_LOCATOR_H).toBeLessThanOrEqual(640 - TOUCH_NATIVE_BAR_H);
    expect(L.locatorTop).toBeGreaterThanOrEqual(popBottomEdge);
    expect(overlaps(L.locatorTop, L.locatorTop + TOUCH_LOCATOR_H, 664, 664 + TOUCH_HANDLE_H)).toBe(false);
  });

  it("真机那次（「長老」在 y≈510 / 534）：浮层不与系统菜单（选区上方 64px）重叠", () => {
    const L = touchPopoverLayout(510, 534, VH);
    const [p0, p1] = L.below ? [L.top!, L.top! + L.maxHeight] : [VH - L.bottom! - L.maxHeight, VH - L.bottom!];
    expect(overlaps(p0, p1, 510 - TOUCH_NATIVE_BAR_H, 510)).toBe(false);
    expect(overlaps(p0, p1, 510, 534 + TOUCH_HANDLE_H)).toBe(false);
  });
});
