import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import i18n from "../i18n";
import enTranslation from "../../public/locales/en/translation.json";
import ExcerptsList from "./ExcerptsList";
import { deleteExcerpt, listExcerpts } from "../api/client";

vi.mock("../api/client", () => ({
  listExcerpts: vi.fn(),
  deleteExcerpt: vi.fn(),
  updateExcerptNote: vi.fn(),
}));

beforeEach(async () => {
  i18n.addResourceBundle("en", "translation", enTranslation, true, true);
  await i18n.changeLanguage("en");
});

it("删掉最后一页仅剩的一条后退回前一页，而不是显示「还没有摘录」", async () => {
  let items = Array.from({ length: 21 }, (_, i) => ({
    id: i + 1, text_id: 1, title_zh: "T", juan_num: 1, quote: `Q-${i + 1}`, note: null,
    line_ref: null, created_at: "2026-06-26T00:00:00Z",
  }));
  vi.mocked(listExcerpts).mockImplementation(async ({ page = 1 } = {}) =>
    ({ total: items.length, page, size: 20, items: items.slice((page - 1) * 20, page * 20) }) as unknown as
      Awaited<ReturnType<typeof listExcerpts>>);
  vi.mocked(deleteExcerpt).mockImplementation(async (id: number) => {
    items = items.filter((i) => i.id !== id);
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><ExcerptsList /></MemoryRouter>
    </QueryClientProvider>,
  );

  await screen.findByText("Q-1");
  fireEvent.click(screen.getByTitle("2"));
  await screen.findByText("Q-21");
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await screen.findByText("Delete this excerpt?");
  fireEvent.click(screen.getAllByRole("button", { name: "Delete" }).slice(-1)[0]);

  expect(await screen.findByText("Q-1")).toBeInTheDocument();
});
