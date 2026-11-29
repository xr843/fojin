/**
 * 「添加到桌面」引导的判断与状态（components/InstallBanner.tsx 用）。
 *
 * - 安卓 Chrome：浏览器认为可安装时会发 beforeinstallprompt。它在页面加载后很快就发，
 *   可能早于 React 挂载，所以 main.tsx 一开始就调 installPwaInstallCapture() 把事件存下来。
 * - iOS Safari：没有这个事件，只能文字说明「分享 → 添加到主屏幕」。
 * - 已经装成 App 打开（display-mode: standalone，或 iOS 的 navigator.standalone）时一律不提示。
 * - 第二次访问才提示（第一次来的人先看内容）；关掉后 30 天不再出现。
 * 存储读写全部吞异常：隐私模式拿不到存储时按「第一次来」处理，不提示。
 */

export const VISITS_KEY = "fojin.install.visits";
export const VISIT_SESSION_KEY = "fojin.install.visitCounted";
export const DISMISSED_KEY = "fojin.install.dismissedAt";
export const DISMISS_DAYS = 30;
const DAY_MS = 86_400_000;

/** Chrome 的 BeforeInstallPromptEvent（不在 TS 自带的 DOM 类型里） */
export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
let installed = false;

export function getDeferredPrompt(): BeforeInstallPromptEvent | null {
  return deferred;
}

/** prompt() 只能调一次，用过就清掉 */
export function clearDeferredPrompt(): void {
  deferred = null;
  listeners.forEach((fn) => fn());
}

export function onInstallPromptChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function installPwaInstallCapture(win: Window = window): void {
  if (installed) return;
  installed = true;
  win.addEventListener("beforeinstallprompt", (e) => {
    // 拦下浏览器自带的迷你提示条，由我们自己的横条在合适的时候再弹
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    listeners.forEach((fn) => fn());
  });
  win.addEventListener("appinstalled", () => clearDeferredPrompt());
}

/** 只给测试用：把模块状态清回初始 */
export function __resetPwaInstallForTest(): void {
  deferred = null;
  installed = false;
  listeners.clear();
}

export function isStandalone(win: Window = window): boolean {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof win.matchMedia !== "function") return false;
  return win.matchMedia("(display-mode: standalone)").matches;
}

/** iPhone / iPad 上的 Safari。iOS 上的 Chrome / Firefox / Edge 不算：它们的「添加到主屏幕」不在底部分享按钮里，一步说明会指错地方。 */
export function isIosSafari(ua: string, maxTouchPoints = 0): boolean {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);
  if (!ios) return false;
  return /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua);
}

/** 每个浏览器会话计一次访问，返回累计次数。 */
export function countVisit(local: Storage = localStorage, session: Storage = sessionStorage): number {
  try {
    const n = Number(local.getItem(VISITS_KEY) || 0) || 0;
    if (session.getItem(VISIT_SESSION_KEY) === "1") return n;
    session.setItem(VISIT_SESSION_KEY, "1");
    local.setItem(VISITS_KEY, String(n + 1));
    return n + 1;
  } catch {
    return 0;
  }
}

export function dismissedRecently(now: number, local: Storage = localStorage): boolean {
  try {
    const at = Number(local.getItem(DISMISSED_KEY) || 0);
    return at > 0 && now - at < DISMISS_DAYS * DAY_MS;
  } catch {
    return false;
  }
}

export function rememberDismiss(now: number, local: Storage = localStorage): void {
  try {
    local.setItem(DISMISSED_KEY, String(now));
  } catch {
    /* 拿不到存储：本页内关掉即可 */
  }
}

export type InstallPlatform = "android" | "ios";

/** 现在该不该显示横条、显示哪一种。null = 不显示。 */
export function installBannerPlatform(opts: {
  standalone: boolean;
  visits: number;
  dismissed: boolean;
  hasPrompt: boolean;
  iosSafari: boolean;
}): InstallPlatform | null {
  if (opts.standalone || opts.dismissed || opts.visits < 2) return null;
  if (opts.hasPrompt) return "android";
  if (opts.iosSafari) return "ios";
  return null;
}
