/** 本卷前的序：默认收起、标明是序；没有序、或接口失败时什么都不显示，不影响读经。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../i18n";

vi.mock("../api/client", () => ({ getJuanPrefaces: vi.fn() }));
import { getJuanPrefaces } from "../api/client";
import ReaderPrefaces from "./ReaderPrefaces";

const show = (client = new QueryClient()) =>
  render(
    <QueryClientProvider client={client}>
      <ReaderPrefaces textId={12547} juanNum={1} fontSize={18} renderTitle={(s) => s} renderBody={(s) => <p>{s}</p>} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vi.mocked(getJuanPrefaces).mockReset();
});

describe("ReaderPrefaces", () => {
  it("逐篇列出序题，默认收起，正文在里面", async () => {
    vi.mocked(getJuanPrefaces).mockResolvedValue({
      prefaces: [
        { title: "法華大窾自敘", content: "故以二經大義合解，命名大窾。", line_ref: "0674a03" },
        { title: "", content: "無題的序", line_ref: null },
      ],
    });
    const { container } = show();
    expect(await screen.findByText(/法華大窾自敘/)).toBeInTheDocument();
    const items = [...container.querySelectorAll("details")];
    expect(items.map((d) => d.open)).toEqual([false, false]);
    expect(items[0]).toHaveTextContent("命名大窾");
    expect(items[0].querySelector(".reader-preface-tag")).toHaveTextContent("序");
    expect(items[1].querySelector("summary")).toHaveTextContent("无题序");
  });

  it("没有序：不占位置", async () => {
    vi.mocked(getJuanPrefaces).mockResolvedValue({ prefaces: [] });
    const { container } = show();
    await waitFor(() => expect(getJuanPrefaces).toHaveBeenCalled());
    expect(container.querySelector("section")).toBeNull();
  });

  it("接口失败：不报错、不占位置", async () => {
    vi.mocked(getJuanPrefaces).mockRejectedValue(new Error("500"));
    const client = new QueryClient();
    const { container } = show(client);
    await waitFor(() => expect(client.getQueryState(["juanPrefaces", 12547, 1])?.status).toBe("error"));
    expect(container).toBeEmptyDOMElement();
  });
});
