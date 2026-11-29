/**
 * 测试用：按查询串决定 matchMedia 的结果。setup.ts 的默认桩一律 false（= 宽屏），
 * 要测手机分支时用 phoneViewport() 换成「≤768px 命中」，测完 restore()。
 */
export function mockMatchMedia(matches: (query: string) => boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = (query: string) =>
    ({
      matches: matches(query),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
  return () => {
    window.matchMedia = original;
  };
}

/** 390 宽手机：max-width 768 / 1024 都命中，其余（display-mode、prefers-* …）不命中 */
export function phoneViewport(): () => void {
  return mockMatchMedia((q) => /max-width:\s*(768|1024)px/.test(q));
}
