import { activeNavPath } from "./navActive";

/**
 * 手机全局底部 Tab（首页 · 读经 · 问答 · 我的）的两条路由规则。
 *
 * 阅读页（/texts/:id/read）和问答页（/chat 及其子路由）有自己的底部栏（阅读工具栏 / 输入框），
 * 在那里再叠一条 Tab 会把正文和输入框挤掉一截，所以不显示（设计文档 2026-11-29 第三期）。
 */
export function bottomTabsHidden(pathname: string): boolean {
  if (/^\/texts\/[^/]+\/read\/?$/.test(pathname)) return true;
  return pathname === "/chat" || pathname.startsWith("/chat/");
}

export type BottomTabKey = "home" | "read" | "chat" | "me";

/** 当前路由该高亮哪一格；不属于任何一格（辞典、数据源…）时返回 null。 */
export function activeBottomTab(pathname: string): BottomTabKey | null {
  if (pathname === "/") return "home";
  if (pathname === "/profile" || pathname === "/login" || pathname === "/reset-password") return "me";
  const nav = activeNavPath(pathname);
  if (nav === "/read") return "read";
  if (nav === "/chat") return "chat";
  return null;
}
