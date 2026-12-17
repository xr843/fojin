import { useEffect, useState } from "react";

/**
 * `ready` 变 true 之后，等浏览器空闲（最多 1.5 秒）才返回 true；之后一直是 true。
 *
 * 给开销大、又不必和页面同时出来的东西用。佛教史页原先地图和时间轴同一刻初始化，
 * 第一次点进去主线程要连续忙 2 秒左右（2026-12-18 真 Chrome 实测），读者觉得「卡一下」。
 */
export function useWhenIdle(ready: boolean): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (!ready || idle) return;
    const done = () => setIdle(true);
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(done, { timeout: 1500 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(done, 300);
    return () => clearTimeout(id);
  }, [ready, idle]);
  return idle;
}
