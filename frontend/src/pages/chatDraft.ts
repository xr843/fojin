/**
 * 问答输入框草稿：写进 localStorage，页面意外重载后原样恢复。
 *
 * 读者反馈（2026-11-29）：手机上写了很长一段问题，快写完时页面「刷新了一下」，全白写了。
 * 字多到超过输入框最大行数后框内出现滚动，手指往下拖回看前文、滚到框顶后手势会传给整页，
 * 触发手机浏览器的下拉刷新（global.css 已对问答页关掉）。手机切去别的 App 再回来、浏览器
 * 回收后台标签页，也会整页重载——这些都拦不住，所以草稿本身要能活过一次重载。
 *
 * 发送时输入框清空 → 草稿随之删除；超过 DRAFT_TTL_MS 的旧草稿不恢复，免得隔天打开冒出一段旧话。
 */
const DRAFT_KEY = "fojin.chat.draft";
export const DRAFT_TTL_MS = 12 * 60 * 60 * 1000;

export function loadChatDraft(now: number = Date.now(), storage: Storage | null = safeStorage()): string {
  if (!storage) return "";
  try {
    const raw = storage.getItem(DRAFT_KEY);
    if (!raw) return "";
    const { text, at } = JSON.parse(raw) as { text?: unknown; at?: unknown };
    if (typeof text !== "string" || typeof at !== "number" || now - at > DRAFT_TTL_MS) {
      storage.removeItem(DRAFT_KEY);
      return "";
    }
    return text;
  } catch {
    return "";
  }
}

export function saveChatDraft(text: string, now: number = Date.now(), storage: Storage | null = safeStorage()): void {
  if (!storage) return;
  try {
    if (text.trim() === "") storage.removeItem(DRAFT_KEY);
    else storage.setItem(DRAFT_KEY, JSON.stringify({ text, at: now }));
  } catch {
    /* 无痕模式 / 存储满：草稿只是兜底，存不了就算了 */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
