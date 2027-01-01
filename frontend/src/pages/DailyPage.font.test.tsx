/**
 * /daily 与分享图只下当天这一句的字体（2027-01-01）。
 * 原先用「整池一份」：句库从 47 扩到 120 句后两份共 440 KB，只为显示一句。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { HelmetProvider } from "react-helmet-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import DailyPage from "./DailyPage";
import { renderShareCard } from "../utils/shareCard";
import { passageFontFile, pickDaily } from "../utils/dailyPassage";

vi.mock("../utils/shareCard", () => ({
  renderShareCard: vi.fn(async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
}));

describe("每日一段页的字体", () => {
  it("页面声明的就是今天这一句的小字体，经句和分享图都用它，不再引整池字体", async () => {
    const { passage } = pickDaily(new Date());
    const file = passageFontFile(passage, "zh")!;
    expect(file).toMatch(/^\/fonts\/daily\/[0-9a-f]{10}\.woff2$/);
    const { container } = render(
      <HelmetProvider>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <DailyPage />
          </MemoryRouter>
        </QueryClientProvider>
      </HelmetProvider>,
    );
    const css = Array.from(container.querySelectorAll("style")).map((s) => s.textContent).join("\n");
    expect(css).toContain(`url("${file}")`);
    const family = /font-family:"([^"]+)"/.exec(css)![1];
    const used = container.querySelector<HTMLElement>(".daily-text")!.style.fontFamily;
    expect(used).toContain(family);
    expect(used).not.toMatch(/FoJin Daily/);

    fireEvent.click(screen.getByRole("button", { name: /分享/ }));
    await waitFor(() => expect(renderShareCard).toHaveBeenCalled());
    const arg = vi.mocked(renderShareCard).mock.calls[0][0];
    expect(arg.textFont).toContain(family);
    expect(arg.textFont).not.toMatch(/FoJin Daily/);
  });
});
