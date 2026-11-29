import { useCallback, useSyncExternalStore } from "react";

/**
 * 逐段白话是否对读者开放。第一轮评测不过门（backend/eval/vernacular/GATE_PARAGRAPH.md：复核后严重 3/40，
 * 2 段是漏译整句），过门之前工具栏不放出「白话」按钮。过门后改成 true 并接上 ParagraphVernacular。
 */
export const PARAGRAPH_VERNACULAR_ENABLED = false;

/** 阅读页「逐段白话」开关的持久化键（设计文档「接口约定」，第二期组件与主会话接线都认这个名字）。 */
export const READER_VERNACULAR_KEY = "fojin.reader.vernacular";

const listeners = new Set<() => void>();
/** localStorage 不可用时的本页内存值（null = 没用过兜底）。 */
let memoryFallback: boolean | null = null;

function read(): boolean {
  if (memoryFallback !== null) return memoryFallback;
  try {
    return localStorage.getItem(READER_VERNACULAR_KEY) === "1";
  } catch {
    return false; // 隐私模式等：读不到就当关着
  }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  // 别的标签页改了开关，这一页跟着变
  const onStorage = (e: StorageEvent) => {
    if (e.key === READER_VERNACULAR_KEY) cb();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * 逐段白话开关：[是否开启, 设置]。同一页里多处调用共享同一个值（工具栏按钮、段落组件），
 * 记在 localStorage，下次打开阅读页仍保持。写不进 localStorage 时本页内照样生效。
 */
export function useReaderVernacularMode(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, read, () => false);
  const set = useCallback((next: boolean) => {
    try {
      if (next) localStorage.setItem(READER_VERNACULAR_KEY, "1");
      else localStorage.removeItem(READER_VERNACULAR_KEY);
    } catch {
      /* 记不住就只在内存里 */
      memoryFallback = next;
    }
    listeners.forEach((l) => l());
  }, []);
  return [on, set];
}
