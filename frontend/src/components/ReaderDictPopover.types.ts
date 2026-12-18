import type { DictGroupedSearchResponse } from "../api/client";

/** 划词查辞典浮层状态 */
export interface DictPopoverState {
  visible: boolean;
  text: string;
  x: number;
  /** 选区底边（视口坐标） */
  y: number;
  /** 选区顶边（视口坐标）；浮层翻到上方时锚在它之上，不盖住选中的那一行 */
  selTop: number;
  loading: boolean;
  result: DictGroupedSearchResponse | null;
}

export const DICT_POPOVER_INIT: DictPopoverState = {
  visible: false,
  text: "",
  x: 0,
  y: 0,
  selTop: 0,
  loading: false,
  result: null,
};

/** 超过此长度视为「整句选择」：只提供问小津，不查辞典 */
export const MAX_WORD_LEN = 20;

/** 浮层估计高度，须与 reader.css 的 .reader-dict-popover 一致（2026-11-08 字号放大后约 400） */
export const DICT_POPOVER_HEIGHT = 400;

/**
 * 选区下方放不下浮层时，浮层翻到选区上方。行号浮条（复制引用 / 行首 / SAT 原页）
 * 平时在选区上方，此时要改到选区下方让位——否则浮条正好压在浮层底部的释义上
 * （2026-11-12 用户截图：普賢菩薩一条被浮条盖住两行）。
 */
export function dictPopoverAbove(selBottom: number, viewportH: number): boolean {
  return selBottom + 8 + DICT_POPOVER_HEIGHT > viewportH - 8;
}

/**
 * 触屏手机上的划词浮层布局（2026-11-29 安卓真机）。系统的选字菜单（复制 / 全选 / 网页搜索…）
 * 网页关不掉，默认弹在选区上方；选区两端还有拖动把手；Chrome 的「点按搜索」卡片会从底部升起。
 * 这里给每样东西留出位置，浮层放到空间大的一侧、超出就滚动。
 * 2026-12-18 起手机上的引用（复制引用 / 行首 / 链接 / SAT 原页）并进浮层底部，不再单独浮一条：
 * 真机上浮条、系统菜单、浮层、点按搜索四层叠在一起，选中的字几乎看不见。
 */
export const TOUCH_HANDLE_H = 40; // 选区下方的拖动把手
export const TOUCH_NATIVE_BAR_H = 64; // 系统选字菜单（在选区上方）
export const TOUCH_TOP_RESERVE = 56; // 阅读页一行顶栏
export const TOUCH_BOTTOM_RESERVE = 96; // Chrome 点按搜索卡片

export interface TouchPopoverLayout {
  /** 浮层在选区下方（top 定位）还是系统菜单上方（bottom 定位） */
  below: boolean;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export function touchPopoverLayout(selTop: number, selBottom: number, viewportH: number): TouchPopoverLayout {
  const roomBelow = viewportH - TOUCH_BOTTOM_RESERVE - (selBottom + TOUCH_HANDLE_H);
  // 选区上方：先让出系统菜单，再让出顶栏
  const aboveEdge = selTop - TOUCH_NATIVE_BAR_H;
  const roomAbove = aboveEdge - TOUCH_TOP_RESERVE;
  if (roomBelow >= 200 || roomBelow >= roomAbove) {
    return { below: true, top: selBottom + TOUCH_HANDLE_H, maxHeight: Math.max(roomBelow, 160) };
  }
  return { below: false, bottom: viewportH - aboveEdge, maxHeight: Math.max(roomAbove, 160) };
}

/** 是否按触屏布局：粗指针（手指）且手机宽度 */
export function isTouchPhone(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches && window.matchMedia("(max-width: 768px)").matches;
}
