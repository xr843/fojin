/** 首页「接着读」：一行最多 3 条、显示卷号、× 移除会写回存储并通知父组件、清空后整栏消失。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import HomeRecentReading from "./HomeRecentReading";
import { getReadingHistory, recordReading } from "../utils/readingHistory";

function seed(n: number) {
  for (let i = 1; i <= n; i++) recordReading({ textId: i, title: `经${i}`, juan: i, ratio: 0 });
}

function renderBar(onChange = vi.fn()) {
  const r = render(
    <MemoryRouter>
      <HomeRecentReading initial={getReadingHistory()} onChange={onChange} />
    </MemoryRouter>,
  );
  return { ...r, onChange };
}

describe("HomeRecentReading", () => {
  beforeEach(() => localStorage.clear());

  it("最多显示 3 条，最新的在前，带卷号，链接直达那一卷", () => {
    seed(7);
    renderBar();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain("《经7》");
    expect(items[0].textContent).toContain("第7卷");
    expect(items[0].querySelector("a")?.getAttribute("href")).toBe("/texts/7/read?juan=7");
  });

  it("点 × 移除：存储里删掉、通知父组件；原地留「已移除」占位，鼠标离开整行才由第 4 条补位", () => {
    seed(7);
    const { onChange, container } = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "从最近阅读中移除《经7》" }));

    expect(getReadingHistory().map((e) => e.textId)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].map((e: { textId: number }) => e.textId)).toEqual([6, 5, 4, 3, 2, 1]);
    // 12-02 读者录屏：删掉后整行立刻重排，下一部经名滑到鼠标下被误点进阅读页 —— 现在原地占位、不是链接
    let items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain("已移除");
    expect(items[0].querySelector("a")).toBeNull();
    expect(items[1].textContent).toContain("《经6》");

    fireEvent.mouseLeave(container.querySelector(".home-recent")!);
    items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain("《经6》");
    expect(items[2].textContent).toContain("《经4》");
  });

  it("没有记录不渲染；删光最后一条、鼠标离开后整栏消失", () => {
    const empty = renderBar();
    expect(empty.container.querySelector(".home-recent")).toBeNull();
    empty.unmount();

    seed(1);
    const { container } = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "从最近阅读中移除《经1》" }));
    expect(container.querySelector(".home-recent")).not.toBeNull();
    fireEvent.mouseLeave(container.querySelector(".home-recent")!);
    expect(container.querySelector(".home-recent")).toBeNull();
  });

  it("清空：整栏消失、阅读记录本身不删（阅读页还要用来接着上次的位置）；之后再读的经重新出现", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T08:00:00Z"));
    seed(3);
    vi.setSystemTime(new Date("2026-12-02T08:01:00Z"));
    const first = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(first.container.querySelector(".home-recent")).toBeNull();
    expect(getReadingHistory()).toHaveLength(3);
    first.unmount();

    // 重新进首页：清空前的记录不再显示
    const again = renderBar();
    expect(again.container.querySelector(".home-recent")).toBeNull();
    again.unmount();

    vi.setSystemTime(new Date("2026-12-02T09:00:00Z"));
    recordReading({ textId: 99, title: "新读的经", juan: 2, ratio: 0 });
    renderBar();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain("《新读的经》");
    vi.useRealTimers();
  });
});
