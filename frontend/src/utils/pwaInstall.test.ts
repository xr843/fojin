import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISMISSED_KEY,
  __resetPwaInstallForTest,
  countVisit,
  dismissedRecently,
  getDeferredPrompt,
  installBannerPlatform,
  installPwaInstallCapture,
  isIosSafari,
  isStandalone,
  rememberDismiss,
} from "./pwaInstall";

const DAY = 86_400_000;
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  __resetPwaInstallForTest();
});

describe("iOS Safari 判断", () => {
  it("iPhone Safari 是；iPhone 上的 Chrome、安卓 Chrome 不是；iPadOS 报成 Mac 时靠触点数认出来", () => {
    expect(isIosSafari(IPHONE_SAFARI)).toBe(true);
    expect(isIosSafari(IPHONE_CHROME)).toBe(false);
    expect(isIosSafari(ANDROID_CHROME)).toBe(false);
    expect(isIosSafari(IPAD_DESKTOP_UA, 5)).toBe(true);
    expect(isIosSafari(IPAD_DESKTOP_UA, 0)).toBe(false); // 真 Mac
  });
});

describe("已安装判断", () => {
  it("display-mode: standalone 或 iOS 的 navigator.standalone 都算", () => {
    const mm = (m: boolean) => (() => ({ matches: m })) as unknown as typeof window.matchMedia;
    expect(isStandalone({ navigator: {}, matchMedia: mm(true) } as unknown as Window)).toBe(true);
    expect(isStandalone({ navigator: { standalone: true }, matchMedia: mm(false) } as unknown as Window)).toBe(true);
    expect(isStandalone({ navigator: {}, matchMedia: mm(false) } as unknown as Window)).toBe(false);
  });
});

describe("访问次数", () => {
  it("同一会话只计一次，新会话再加一", () => {
    expect(countVisit()).toBe(1);
    expect(countVisit()).toBe(1);
    sessionStorage.clear(); // 新会话
    expect(countVisit()).toBe(2);
  });
});

describe("关闭后 30 天不再出现", () => {
  it("29 天内算关过，31 天后重新提示", () => {
    const now = 1_000 * DAY;
    rememberDismiss(now);
    expect(localStorage.getItem(DISMISSED_KEY)).toBe(String(now));
    expect(dismissedRecently(now + 29 * DAY)).toBe(true);
    expect(dismissedRecently(now + 31 * DAY)).toBe(false);
  });
  it("从没关过不算", () => {
    expect(dismissedRecently(Date.now())).toBe(false);
  });
});

describe("该显示哪种横条", () => {
  const base = { standalone: false, visits: 2, dismissed: false, hasPrompt: false, iosSafari: false };
  it("第二次访问起：安卓有安装事件 → android；iOS Safari → ios；都不是 → 不显示", () => {
    expect(installBannerPlatform({ ...base, hasPrompt: true })).toBe("android");
    expect(installBannerPlatform({ ...base, iosSafari: true })).toBe("ios");
    expect(installBannerPlatform(base)).toBeNull();
  });
  it("第一次访问、已安装、30 天内关过——都不显示", () => {
    expect(installBannerPlatform({ ...base, hasPrompt: true, visits: 1 })).toBeNull();
    expect(installBannerPlatform({ ...base, hasPrompt: true, standalone: true })).toBeNull();
    expect(installBannerPlatform({ ...base, iosSafari: true, standalone: true })).toBeNull();
    expect(installBannerPlatform({ ...base, hasPrompt: true, dismissed: true })).toBeNull();
  });
});

describe("提前捕获 beforeinstallprompt", () => {
  it("拦下浏览器自带提示并存下事件；装好后（appinstalled）清掉", () => {
    installPwaInstallCapture(window);
    const e = new Event("beforeinstallprompt", { cancelable: true });
    const spy = vi.spyOn(e, "preventDefault");
    window.dispatchEvent(e);
    expect(spy).toHaveBeenCalled();
    expect(getDeferredPrompt()).toBe(e);
    window.dispatchEvent(new Event("appinstalled"));
    expect(getDeferredPrompt()).toBeNull();
  });
});
