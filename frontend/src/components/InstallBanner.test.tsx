/** 手机「添加到桌面」横条：第二次访问、手机、未安装才出；点添加弹系统对话框；关闭记 30 天；埋点；不与「佛津已更新」同时出。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import InstallBanner from "./InstallBanner";
import { DISMISSED_KEY, VISITS_KEY, __resetPwaInstallForTest, installPwaInstallCapture } from "../utils/pwaInstall";
import { handleControllerChange } from "../utils/swUpdate";
import { mockMatchMedia, phoneViewport } from "../test/mockMatchMedia";

const track = vi.fn();
vi.mock("../analyticsSignals", () => ({ trackWhenReady: (...a: unknown[]) => track(...a) }));

function renderAt(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <InstallBanner />
    </MemoryRouter>,
  );
}

function firePrompt(outcome: "accepted" | "dismissed" = "accepted") {
  const e = new Event("beforeinstallprompt", { cancelable: true }) as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: string }>;
  };
  e.prompt = vi.fn(() => Promise.resolve());
  e.userChoice = Promise.resolve({ outcome });
  act(() => {
    window.dispatchEvent(e);
  });
  return e;
}

/** 第二次访问：之前来过一次（上一个会话） */
function secondVisit() {
  localStorage.setItem(VISITS_KEY, "1");
}

let restore: () => void;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  track.mockClear();
  __resetPwaInstallForTest();
  installPwaInstallCapture(window);
  restore = phoneViewport();
});
afterEach(() => restore());

const banner = () => document.querySelector(".install-banner");

describe("安卓", () => {
  it("第二次访问且浏览器给了安装事件 → 出横条并记一次 show", () => {
    secondVisit();
    renderAt();
    expect(banner()).toBeNull(); // 事件还没来
    firePrompt();
    expect(screen.getByText("添加到桌面，像 App 一样打开")).toBeInTheDocument();
    expect(track).toHaveBeenCalledWith("install_banner_show", { platform: "android" });
  });

  it("第一次访问不出", () => {
    renderAt();
    firePrompt();
    expect(banner()).toBeNull();
  });

  it("点「添加」弹系统安装对话框，记 click 与结果，横条收起", async () => {
    secondVisit();
    renderAt();
    const e = firePrompt("accepted");
    await act(async () => {
      fireEvent.click(screen.getByText("添加"));
    });
    expect(e.prompt).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith("install_banner_click", { platform: "android" });
    expect(track).toHaveBeenCalledWith("install_banner_outcome", { outcome: "accepted" });
    expect(banner()).toBeNull();
  });

  it("点 × 关闭：记 dismiss、写下时间，再进来 30 天内不出", () => {
    secondVisit();
    const first = renderAt();
    firePrompt();
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(banner()).toBeNull();
    expect(track).toHaveBeenCalledWith("install_banner_dismiss", { platform: "android" });
    expect(Number(localStorage.getItem(DISMISSED_KEY))).toBeGreaterThan(0);
    first.unmount();

    renderAt();
    firePrompt();
    expect(banner()).toBeNull();
  });

  it("阅读页、问答页不出", () => {
    secondVisit();
    for (const p of ["/texts/9/read", "/chat"]) {
      const r = renderAt(p);
      firePrompt();
      expect(banner()).toBeNull();
      r.unmount();
    }
  });
});

describe("iOS Safari", () => {
  const realUA = navigator.userAgent;
  afterEach(() => Object.defineProperty(navigator, "userAgent", { value: realUA, configurable: true }));

  it("第二次访问出一步说明（没有「添加」按钮，只能关）", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      configurable: true,
    });
    secondVisit();
    renderAt();
    expect(screen.getByText(/点底部「分享」按钮/)).toBeInTheDocument();
    expect(screen.queryByText("添加")).toBeNull();
    expect(track).toHaveBeenCalledWith("install_banner_show", { platform: "ios" });
  });
});

describe("不出现的情形", () => {
  it("已经以 App 方式打开（display-mode: standalone）", () => {
    restore();
    restore = mockMatchMedia((q) => /max-width:\s*768px/.test(q) || q.includes("display-mode: standalone"));
    secondVisit();
    renderAt();
    firePrompt();
    expect(banner()).toBeNull();
  });

  it("桌面宽度", () => {
    restore();
    restore = mockMatchMedia(() => false);
    secondVisit();
    renderAt();
    firePrompt();
    expect(banner()).toBeNull();
  });

  it("「佛津已更新」提示在场时让开，不叠两条提示", () => {
    secondVisit();
    renderAt();
    firePrompt();
    expect(banner()).not.toBeNull();
    act(() => {
      handleControllerChange(10_000_000, 0, () => {}, true); // 打开已久 → 不自动刷新，改为提示
    });
    expect(banner()).toBeNull();
  });
});
