/**
 * 手机阅读页「轻点正文 → 切换上下栏」的判据。
 *
 * 只有点在正文的空白或普通文字上才切换；点在任何本来就有反应的东西上，照原逻辑处理、
 * 不切换 —— 否则读者点一下校勘 [n]，弹出注释的同时工具栏也跟着消失，像是点错了。
 */

/** 本来就有反应的元素：链接、按钮、表单、行号锚点、校勘标记、夹注、整句高亮标记、各种浮层。 */
const INTERACTIVE_SELECTOR = [
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[contenteditable='true']",
  ".apparatus-marker",
  ".cbeta-line",
  ".inline-note",
  ".quote-mark",
  ".ant-popover",
  ".reader-dict-popover",
  ".cbeta-line-locator",
].join(", ");

/** 按下到松开超过这么久算长按（长按是划词，不是轻点）。 */
export const LONG_PRESS_MS = 450;

export interface TapContext {
  /** 按下那一刻有没有浮层开着（辞典浮层、行号浮条、校勘注释）：这一下是用来关浮层的。 */
  overlayOpenAtDown: boolean;
  /** 按下那一刻有没有划选：手机上点选区外会先把选区取消、再来 click，这时看 click 时的选区已经晚了。 */
  selectionAtDown: boolean;
  /** 按下到这次 click 的毫秒数；没收到按下事件（键盘触发等）时为 null。 */
  pressMs: number | null;
}

export function shouldToggleChrome(target: EventTarget | null, ctx: TapContext): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(INTERACTIVE_SELECTOR)) return false;
  if (ctx.overlayOpenAtDown || ctx.selectionAtDown) return false;
  if (ctx.pressMs !== null && ctx.pressMs >= LONG_PRESS_MS) return false;
  // 已有划选：这一下是在处理选区（或手机上点选区外取消选择），不是要收起工具栏
  if (hasSelection()) return false;
  return true;
}

export function hasSelection(): boolean {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  return !!sel && !sel.isCollapsed && !!sel.toString().trim();
}

/** 页面上有没有开着的 antd 气泡（校勘注释用的就是 Popover）。 */
export function hasOpenPopover(doc: Document = document): boolean {
  return !!doc.querySelector(".ant-popover:not(.ant-popover-hidden)");
}
