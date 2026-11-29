/** 手机全局底部 Tab 接在 Layout 上的行为：手机才出、阅读页/问答页不出、高亮、「我的」去向、桌面完全不变。 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import Layout from "./Layout";
import { BOTTOM_TABS_CLASS } from "./BottomTabBar";
import { useAuthStore } from "../stores/authStore";
import { phoneViewport } from "../test/mockMatchMedia";

function LocationProbe() {
  return <div data-testid="pathname">{useLocation().pathname}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="*" element={<LocationProbe />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const tabs = () => document.querySelector("nav.bottom-tabs");

describe("手机（≤768px）", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = phoneViewport();
    useAuthStore.setState({ token: null, user: null });
    sessionStorage.clear();
  });
  afterEach(() => restore());

  it("首页显示四格：首页 · 读经 · 问答 · 我的，并高亮「首页」", () => {
    renderAt("/");
    const nav = tabs();
    expect(nav).not.toBeNull();
    const links = [...nav!.querySelectorAll("a")];
    expect(links.map((a) => a.textContent)).toEqual(["首页", "读经", "问答", "我的"]);
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/", "/read", "/chat", "/login"]);
    expect(nav!.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(nav!.querySelector('[aria-current="page"]')!.textContent).toBe("首页");
  });

  it("页面最底部有等高空白，<html> 打上标记供浮动元素让位；离开后标记撤掉", () => {
    const { unmount } = renderAt("/dictionary");
    expect(document.querySelector(".bottom-tabs-spacer")).not.toBeNull();
    expect(document.documentElement.classList.contains(BOTTOM_TABS_CLASS)).toBe(true);
    unmount();
    expect(document.documentElement.classList.contains(BOTTOM_TABS_CLASS)).toBe(false);
  });

  it("经文详情页高亮「读经」", () => {
    renderAt("/texts/9");
    expect(tabs()!.querySelector('[aria-current="page"]')!.textContent).toBe("读经");
  });

  it.each(["/texts/9/read", "/chat", "/chat/abc"])("%s 不显示 Tab，也不留空白、不打标记", (path) => {
    renderAt(path);
    expect(tabs()).toBeNull();
    expect(document.querySelector(".bottom-tabs-spacer")).toBeNull();
    expect(document.documentElement.classList.contains(BOTTOM_TABS_CLASS)).toBe(false);
  });

  it("未登录点「我的」去登录页，并记下登录后回个人中心", () => {
    renderAt("/");
    fireEvent.click(screen.getByText("我的"));
    expect(screen.getByTestId("pathname").textContent).toBe("/login");
    expect(sessionStorage.getItem("fojin.login.returnTo")).toBe("/profile");
  });

  it("已登录「我的」直达个人中心", () => {
    useAuthStore.setState({
      token: "t",
      user: { id: 1, username: "u", email: "u@x", display_name: null, role: "user", is_active: true, created_at: "" },
    });
    renderAt("/");
    expect(screen.getByText("我的").closest("a")!.getAttribute("href")).toBe("/profile");
  });

  it("顶栏汉堡菜单仍保留全部板块（辞典、数据源、佛教史不会因为 Tab 而找不到）", () => {
    renderAt("/");
    fireEvent.click(screen.getByLabelText("打开导航菜单"));
    const drawer = document.querySelector(".ant-drawer")!;
    for (const label of ["AI 问答", "读经", "佛学辞典", "数据源", "佛教史"]) {
      expect(drawer.textContent).toContain(label);
    }
  });
});

describe("桌面（>768px）不变", () => {
  it("任何页面都不渲染 Tab、不留空白、不打标记", () => {
    for (const path of ["/", "/dictionary", "/texts/9"]) {
      const { unmount } = renderAt(path);
      expect(tabs()).toBeNull();
      expect(document.querySelector(".bottom-tabs-spacer")).toBeNull();
      expect(document.documentElement.classList.contains(BOTTOM_TABS_CLASS)).toBe(false);
      unmount();
    }
  });
});
