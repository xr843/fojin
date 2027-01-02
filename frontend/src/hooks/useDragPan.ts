import { useEffect, type RefObject } from "react";

/** 挪动超过这么多像素才算拖动，不到的仍是点击 */
const THRESHOLD = 5;

/**
 * 鼠标按住拖动来平移一个可滚动的元素（佛教史长卷：普通鼠标没有横向滚轮，原先只能去拉底部滚动条，
 * 按住拖还会被当成点击选中一个年份——2027-01-02 真 Chrome 实测）。
 *
 * - 只管鼠标左键；触屏、触控笔用浏览器自带的滑动。
 * - 拖动结束时浏览器还会补发一次 click，要吞掉，否则松手就点开了人或年份。
 * - 按在滚动条上的不管。
 */
export function useDragPan(ref: RefObject<HTMLElement | null>, ready: boolean, onPan?: () => void): void {
  useEffect(() => {
    const el = ref.current;
    if (!ready || !el) return;
    let from: { x: number; y: number; left: number; top: number } | null = null;
    let panning = false;
    let swallow = false;
    let timer = 0;

    const end = () => {
      from = null;
      if (!panning) return;
      panning = false;
      el.classList.remove("is-panning");
      // click 紧跟在松手之后；没有来（在别的元素上松手）就作废，不能留着吞掉下一次点击
      swallow = true;
      timer = window.setTimeout(() => {
        swallow = false;
      }, 0);
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      const r = el.getBoundingClientRect();
      const onBar = e.clientX - r.left - el.clientLeft >= el.clientWidth || e.clientY - r.top - el.clientTop >= el.clientHeight;
      if (onBar) return;
      from = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    };
    const onMove = (e: PointerEvent) => {
      if (!from) return;
      // 在浏览器窗口外松的手：收不到 pointerup，回来时按键已经抬起
      if (e.buttons === 0) return end();
      const dx = e.clientX - from.x;
      const dy = e.clientY - from.y;
      if (!panning) {
        if (Math.hypot(dx, dy) < THRESHOLD) return;
        panning = true;
        // 从人物条上起拖，按下时焦点留在了条子上：松手后按空格会打开这个人，而不是播放
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused !== el && el.contains(focused)) focused.blur();
        el.classList.add("is-panning");
        onPan?.();
      }
      el.scrollLeft = from.left - dx;
      el.scrollTop = from.top - dy;
    };
    const onClick = (e: MouseEvent) => {
      if (!swallow) return;
      swallow = false;
      e.stopPropagation();
      e.preventDefault();
    };

    el.addEventListener("pointerdown", onDown);
    el.addEventListener("click", onClick, true);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("click", onClick, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.clearTimeout(timer);
      el.classList.remove("is-panning");
    };
  }, [ref, ready, onPan]);
}
