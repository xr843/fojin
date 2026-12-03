import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter, Routes, Route, useLocation } from "react-router";
import Layout from "./Layout";
import { useXiaojinStore } from "../stores/xiaojinStore";

/** 把当前路径渲染出来，供断言导航是否真的发生 */
function LocationProbe() {
  return <div data-testid="pathname">{useLocation().pathname}</div>;
}

function renderLayout(path = "/") {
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

describe("Layout 顶部导航", () => {
  // 跨藏对照独立浏览页(/cross-canon)暂从导航撤下：板块呈现效果待打磨，打磨后再
  // 对外公开。路由仍可 URL 直达，但顶部导航不应出现入口(与 dashboard/research 等
  // 隐藏项一致)。取消 Layout 中对应注释即可恢复本入口——届时把此断言改回点击导航。
  it("跨藏对照暂不在顶部导航出现（板块待打磨）", () => {
    renderLayout();

    expect(screen.queryByText("跨藏对照")).not.toBeInTheDocument();
  });

  // 开放数据(/exports)已从导航撤下：后端 /api/exports/* 由 ENABLE_OPEN_DATA_EXPORTS
  // 控制且默认关闭（未鉴权、无限流，单次 kg.json 达 50MB/60s）。留一条反向断言，
  // 避免入口在后端仍关闭的情况下被无意加回来。
  it("开放数据不在导航里（后端未开放前不应有入口）", () => {
    renderLayout();

    expect(screen.queryByText("开放数据")).toBeNull();
  });

  it("导航按真实使用量排序：AI 问答 · 读经 · 佛学辞典 · 数据源 · 佛教史", () => {
    const { container } = renderLayout();

    const order = ["AI 问答", "读经", "佛学辞典", "数据源", "佛教史"];
    for (const label of order) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    const text = container.textContent ?? "";
    const positions = order.map((label) => text.indexOf(label));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("当前板块高亮：在经文页时「读经」标为当前页，其他项不标", () => {
    renderLayout("/texts/9");
    const current = document.querySelectorAll('.nav-desktop [aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toContain("读经");
  });

  it("首页不高亮任何导航项", () => {
    renderLayout("/");
    expect(document.querySelectorAll('.nav-desktop [aria-current="page"]')).toHaveLength(0);
  });

  it("经典专题已由读经取代，不在导航里（/collections 仍可直达）", () => {
    renderLayout();
    expect(screen.queryByText("经典专题")).toBeNull();
  });

  it("佛教地理暂不在导航里（路由 /map 仍可直达）", () => {
    renderLayout();
    expect(screen.queryByText("佛教地理")).toBeNull();
  });
});


describe("页脚的「唤回小津」", () => {
  beforeEach(() => useXiaojinStore.setState({ hidden: false, masterId: null }));

  it("小津在场时不显示（别添无用的噪音）", () => {
    renderLayout();
    expect(screen.queryByText("唤回小津")).not.toBeInTheDocument();
  });

  it("退出后出现，点一下把小津放回来 —— 持久退出必须成对配这个入口", () => {
    useXiaojinStore.setState({ hidden: true });
    renderLayout();
    const recall = screen.getByText("唤回小津");
    fireEvent.click(recall);
    expect(useXiaojinStore.getState().hidden).toBe(false);
    expect(screen.queryByText("唤回小津")).not.toBeInTheDocument();
  });

  it("「唤回小津」露出时核对率报告入口让位（一行放不下会溢出 50px 页脚），收起后回来", () => {
    renderLayout("/sources");
    expect(screen.getByRole("link", { name: "核对率报告" })).toHaveAttribute("href", "/transparency");

    useXiaojinStore.setState({ hidden: true });
    renderLayout();
    expect(screen.getByText("唤回小津")).toBeInTheDocument();
    expect(screen.queryAllByRole("link", { name: "核对率报告" })).toHaveLength(1); // only the /sources render
    fireEvent.click(screen.getByText("唤回小津"));
    expect(screen.queryAllByRole("link", { name: "核对率报告" })).toHaveLength(2);
  });
});

describe("布局铬高度走 token", () => {
  // 顶栏 52 / 页脚 50 / 内容区内边距 24×2 曾各自写死在内联样式与 ChatPage 的 calc()
  // 里，合起来 150，而 ChatPage 以为是 120 —— 于是 /chat 文档比视口高 30px，发送后
  // 贴底把导航栏滚出视口。高度只能来自 global.css 的 token，内联样式只许引用它。
  it("顶栏与页脚的高度引用 --fj-header-h / --fj-footer-h，而不是裸数字", () => {
    const { container } = renderLayout();
    const header = container.querySelector(".ant-layout-header") as HTMLElement;
    const footer = container.querySelector(".ant-layout-footer") as HTMLElement;
    expect(header.style.height).toBe("var(--fj-header-h)");
    expect(footer.style.height).toBe("var(--fj-footer-h)");
  });
});
