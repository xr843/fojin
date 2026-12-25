/**
 * 「这个页面上有没有真人」：给 /chat 自动发问的链接用（?q=…&context=… / &send=1）。
 *
 * 2026-12-25 生产实测：云机房里的爬虫逐个打开搜索页的「问小津」链接，页面一打开就自动发问，
 * 半天多出约 280 条游客提问，每条都真的调用了模型。它们每个 IP 只问一两次，按 IP 的每日额度拦不住；
 * 但它们只加载页面、不操作，而且几乎都没有来源页（306/322）。
 *
 * 所以自动发问要满足其一：
 * - 这次打开网页以来有过真人输入（站内点「问小津」走的是前端路由，点击本身就算）；
 * - 从 fojin.ai 点过来（用户在那边已经按过回车；两站之间传不过来输入记录，只能看来源页）。
 * 都不满足就先把问题填进输入框，等第一次真人输入再发。
 */
const EVENTS = ["pointermove", "pointerdown", "touchstart", "keydown", "wheel"] as const;
const TRUSTED_REFERRERS = new Set(["fojin.ai", "www.fojin.ai"]);

type InputLike = Pick<Event, "isTrusted" | "target" | "type"> & Partial<Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">>;

let seen = false;
const waiting = new Set<(e: InputLike) => void>();

/** 刷新、切标签这类快捷键不算「在看这个页面」：否则按 Ctrl+R 会先把问题发出去。 */
function isShortcut(e: InputLike): boolean {
  if (e.type !== "keydown") return false;
  return !!(e.ctrlKey || e.metaKey || e.altKey) || ["Control", "Meta", "Alt", "Shift"].includes(e.key ?? "");
}

/** 收到一次输入。程序模拟的事件 isTrusted 为 false，不算。导出给测试用（jsdom 造不出 isTrusted 事件）。 */
export function noteInput(e: InputLike): void {
  if (!e.isTrusted || isShortcut(e)) return;
  seen = true;
  const fns = [...waiting];
  waiting.clear();
  fns.forEach((fn) => fn(e));
}

export function installHumanPresence(): void {
  for (const type of EVENTS) window.addEventListener(type, noteInput, { capture: true, passive: true });
}

function fromTrustedSite(referrer: string): boolean {
  try {
    return TRUSTED_REFERRERS.has(new URL(referrer).hostname);
  } catch {
    return false; // 没有来源页
  }
}

/** 打开自动发问链接时，能不能立刻发。 */
export function mayAutoSend(referrer: string = document.referrer): boolean {
  return seen || fromTrustedSite(referrer);
}

/** 等下一次真人输入，只回调一次。返回取消函数。 */
export function onceHumanInput(fn: (e: InputLike) => void): () => void {
  waiting.add(fn);
  return () => {
    waiting.delete(fn);
  };
}

/** 仅测试用：回到「刚打开网页」的状态。 */
export function resetHumanPresence(): void {
  seen = false;
  waiting.clear();
}
