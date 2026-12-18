import { useEffect, useState } from "react";

/**
 * 分批补画：ready 之后每逢浏览器空闲把计数加 step，直到 total。
 * 用来把一大片「看不见但要留在 DOM 里」的内容（如数据源页收起的组）拆成几次空闲时补上，
 * 不在打开页面时一口气画完把手机卡住。没有 requestIdleCallback 的浏览器（Safari）退回 setTimeout。
 */
export function useIdleProgress(total: number, ready: boolean, step: number): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!ready || count >= total) return;
    const next = () => setCount((c) => Math.min(c + step, total));
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(next, { timeout: 2000 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(next, 300);
    return () => clearTimeout(id);
  }, [ready, count, total, step]);
  return Math.min(count, total);
}
