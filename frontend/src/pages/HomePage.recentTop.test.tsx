/** 手机首页把「接着读」提到首屏最上方（站名之上）；没有记录不占位；电脑上位置不变。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router";
import HomePage from "./HomePage";
import { phoneViewport } from "../test/mockMatchMedia";

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  const never = () => new Promise<never>(() => {});
  return { ...actual, getStats: vi.fn(never), getSources: vi.fn(never), getFilters: vi.fn(never), getHomeShowcase: vi.fn(never) };
});
vi.mock("../components/XiaojinPet", () => ({ default: () => null }));

function renderHome() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <HelmetProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>
    </HelmetProvider>,
  );
}

function seedHistory() {
  localStorage.setItem(
    "fojin-reading-history",
    JSON.stringify([{ textId: 8170, title: "永嘉证道歌", juan: 1, ratio: 0, ts: Date.now() }]),
  );
}

/** hero 里除背景图外的第一个元素 */
const firstContent = (c: HTMLElement) =>
  [...c.querySelector(".home-hero")!.children].find((el) => !el.classList.contains("home-hero-bg"))!;

beforeEach(() => localStorage.clear());

describe("手机（≤768px）", () => {
  let restore: () => void;
  beforeEach(() => (restore = phoneViewport()));
  afterEach(() => restore());

  it("有阅读记录：「接着读」是首屏第一块，在站名之上，且只出现一次", () => {
    seedHistory();
    const { container } = renderHome();
    const first = firstContent(container);
    expect(first.classList.contains("home-recent--top")).toBe(true);
    expect(first.textContent).toContain("《永嘉证道歌》");
    expect(container.querySelectorAll(".home-recent")).toHaveLength(1);
  });

  it("没有阅读记录：不占位，站名照旧是第一块", () => {
    const { container } = renderHome();
    expect(container.querySelector(".home-recent")).toBeNull();
    expect(firstContent(container).classList.contains("home-title")).toBe(true);
  });
});

describe("电脑（>768px）不变", () => {
  it("「接着读」仍在搜索框下方原处，不加顶部样式", () => {
    seedHistory();
    const { container } = renderHome();
    expect(firstContent(container).classList.contains("home-title")).toBe(true);
    const recent = container.querySelectorAll(".home-recent");
    expect(recent).toHaveLength(1);
    expect(recent[0].classList.contains("home-recent--top")).toBe(false);
    // 原位置：在搜索栏之后
    const search = container.querySelector(".search-combo")!;
    expect(search.compareDocumentPosition(recent[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
