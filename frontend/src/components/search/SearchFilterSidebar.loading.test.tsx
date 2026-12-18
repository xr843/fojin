import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import SearchFilterSidebar from "./SearchFilterSidebar";
import type { FacetSelection } from "../../utils/searchFacets";

// 手机宽度
vi.mock("../../hooks/useNarrowViewport", () => ({ useNarrowViewport: () => true }));

const NONE: FacetSelection = { canon: [], lang: [], dynasty: [], section: [] };
const noop = () => {};

describe("手机搜索页：结果加载中「筛选」按钮先占住位置", () => {
  it("加载中：摆一个点不了的「筛选」按钮，结果到了不会把下面整页往下推（真机 0.57 的跳动）", () => {
    render(<SearchFilterSidebar facets={undefined} loading selection={NONE} onToggle={noop} onClear={noop} />);
    const btn = screen.getByRole("button", { name: /筛选/ });
    expect(btn).toBeDisabled();
  });

  it("加载完且没有任何可选项：仍不摆一个点开是空的按钮", () => {
    const { container } = render(
      <SearchFilterSidebar facets={null} loading={false} selection={NONE} onToggle={noop} onClear={noop} />,
    );
    expect(container.querySelector(".s-filter-toggle")).toBeNull();
  });
});
