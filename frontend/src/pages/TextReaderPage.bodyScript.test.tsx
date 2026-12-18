import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter, Route, Routes } from "react-router";
import TextReaderPage from "./TextReaderPage";
import {
  checkBookmark,
  getJuanApparatus,
  getJuanAudio,
  getJuanContent,
  getJuanInlineNotes,
  getJuanLanguages,
  getJuanLineAnchors,
  getJuanList,
  getTextDetail,
  getTextIdentifiers,
  searchDictionaryGrouped,
} from "../api/client";
import { originalSelectionText } from "../utils/readerScript";
import type { TextId } from "../types/branded";

/**
 * 阅读页「正文：繁体原文 / 简体」：只改显示。屏幕上是简体，划选后查辞典 / 复制引用拿到的是原文，
 * ?hl= 整句高亮在两种模式下圈住同一段，默认繁体原文。
 */

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    getTextDetail: vi.fn(),
    getJuanList: vi.fn(),
    getJuanContent: vi.fn(),
    getJuanLanguages: vi.fn(),
    getJuanLineAnchors: vi.fn(),
    getJuanInlineNotes: vi.fn(),
    getJuanAudio: vi.fn(),
    getJuanApparatus: vi.fn(),
    getTextIdentifiers: vi.fn(),
    checkBookmark: vi.fn(),
    searchDictionaryGrouped: vi.fn(),
    sendChatMessageStream: vi.fn(),
    listExcerpts: vi.fn(),
  };
});

vi.mock("../api/chatModels", () => ({
  fetchChatModels: vi.fn().mockResolvedValue([]),
}));

function installMatchMedia(width: "phone" | "desktop" | "touch") {
  window.matchMedia = ((query: string) => ({
    matches:
      (width !== "desktop" && (query === "(max-width: 1024px)" || query === "(max-width: 768px)")) ||
      (width === "touch" && query === "(pointer: coarse)"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  const rect = { left: 100, right: 140, top: 200, bottom: 220, width: 40, height: 20, x: 100, y: 200, toJSON: () => ({}) };
  Range.prototype.getBoundingClientRect = () => rect as DOMRect;
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  if (!window.requestAnimationFrame) {
    window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number) as typeof window.requestAnimationFrame;
  }
});

const TEXT_ID = 69 as TextId;
// 0 如 1 是 2 我 3 聞 4 ： 5 一 6 時 7 ， 8 薄 9 伽 10 梵 11 住 …；夹注接在「聞」后面
const CONTENT = "如是我聞：一時，薄伽梵住最勝光曜七寶莊嚴。";
const writeText = vi.fn();

beforeEach(() => {
  vi.mocked(getTextDetail).mockResolvedValue({
    id: TEXT_ID, taisho_id: "T0676", cbeta_id: "T0676", title_zh: "解深密經",
    title_sa: null, title_bo: null, title_pi: null, translator: "玄奘", dynasty: "唐",
    fascicle_count: 5, category: null, subcategory: null, cbeta_url: null,
    has_content: true, content_char_count: 7574, lang: "lzh", created_at: "2026-01-01T00:00:00Z",
  });
  vi.mocked(getJuanList).mockResolvedValue({
    text_id: TEXT_ID, title_zh: "解深密經", total_juans: 5,
    juans: [{ juan_num: 1, char_count: 7574 }, { juan_num: 2, char_count: 7000 }],
  });
  vi.mocked(getJuanContent).mockResolvedValue({
    text_id: TEXT_ID, cbeta_id: "T0676", title_zh: "解深密經", juan_num: 1, total_juans: 5,
    content: CONTENT, char_count: 21,
    prev_juan: null, next_juan: 2, canon: "taisho", canon_label: "大正藏",
  });
  vi.mocked(getJuanLanguages).mockResolvedValue({
    text_id: TEXT_ID, juan_num: 1, languages: ["lzh"], default_lang: "lzh",
  });
  vi.mocked(getJuanLineAnchors).mockResolvedValue({
    text_id: TEXT_ID, juan_num: 1, anchors: [{ char_offset: 0, line_ref: "0688b01" }],
  } as never);
  vi.mocked(getJuanInlineNotes).mockResolvedValue({ notes: [{ char_offset: 4, content: "夾註文" }] } as never);
  vi.mocked(getJuanAudio).mockRejectedValue(new Error("404"));
  vi.mocked(getJuanApparatus).mockResolvedValue({
    text_id: TEXT_ID, juan_num: 1,
    entries: [{ char_start: 8, char_end: 11, lemma: "薄伽梵", lemma_siglum: "【大】", readings: [{ reading: "婆伽婆", witnesses: ["【宋】"], is_omission: false, resp: null }] }],
  } as never);
  vi.mocked(getTextIdentifiers).mockResolvedValue([] as never);
  vi.mocked(checkBookmark).mockResolvedValue(false);
  vi.mocked(searchDictionaryGrouped).mockResolvedValue({ total: 0, page: null, page_size: null, groups: [] } as never);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html></html>", { headers: { "content-type": "text/html" } })));
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.getSelection()?.removeAllRanges();
});

async function renderReader(url = "/texts/69/read") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const r = render(
    <HelmetProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/texts/:id/read" element={<TextReaderPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </HelmetProvider>,
  );
  await screen.findByText((_, el) => el?.tagName === "P" && /如是我/.test(el.textContent ?? ""));
  // 等夹注与行号都画上
  await waitFor(() => expect(r.container.querySelector(".reader-body .inline-note")).not.toBeNull());
  return r;
}

const body = (c: HTMLElement) => c.querySelector(".reader-body") as HTMLElement;

/** 按屏幕上显示的文字选中一段（可跨文本节点），返回 Range。 */
function selectShown(root: HTMLElement, needle: string): Range {
  const pos: { node: Text; off: number }[] = [];
  let s = "";
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  while ((n = w.nextNode())) {
    const t = n as Text;
    for (let i = 0; i < t.data.length; i++) {
      pos.push({ node: t, off: i });
      s += t.data[i];
    }
  }
  const at = s.indexOf(needle);
  if (at < 0) throw new Error(`not on screen: ${needle} in ${s}`);
  const r = document.createRange();
  r.setStart(pos[at].node, pos[at].off);
  const last = pos[at + needle.length - 1];
  r.setEnd(last.node, last.off + 1);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(r);
  return r;
}

function quoteBetween(container: HTMLElement): Range | null {
  const start = container.querySelector(".quote-mark[data-q='start']");
  const end = container.querySelector(".quote-mark[data-q='end']");
  if (!start || !end) return null;
  const range = document.createRange();
  range.setStartAfter(start);
  range.setEndBefore(end);
  return range;
}

describe("电脑：正文简繁切换", () => {
  beforeEach(() => installMatchMedia("desktop"));

  it("默认繁体原文：正文与夹注都是原文，DOM 里没有简体 span", async () => {
    const { container } = await renderReader();
    expect(body(container).textContent).toContain("如是我聞（夾註文）：一時，薄伽梵住最勝光曜七寶莊嚴。");
    expect(container.querySelector(".hz-s")).toBeNull();
    expect(screen.getByRole("button", { name: "简繁" })).toBeTruthy();
  });

  it("点「简繁」选简体：屏幕上是简体（含夹注），并记住", async () => {
    const { container } = await renderReader();
    fireEvent.click(screen.getByRole("button", { name: "简繁" }));
    fireEvent.click(await screen.findByText("简体"));
    await waitFor(() =>
      expect(body(container).textContent).toContain("如是我闻（夹注文）：一时，薄伽梵住最胜光曜七宝庄严。"),
    );
    expect(body(container).textContent).not.toMatch(/[聞時勝寶莊嚴]/);
    expect(localStorage.getItem("fojin-reader-body-script")).toBe("simp");
  });

  it("简体下划选：查辞典收到原文；复制引用写进剪贴板的是 CBETA 原文", async () => {
    localStorage.setItem("fojin-reader-body-script", "simp");
    const { container } = await renderReader();
    selectShown(body(container), "一时，薄伽梵");
    fireEvent.mouseUp(document.body);
    await waitFor(() => expect(searchDictionaryGrouped).toHaveBeenCalledWith({ q: "一時，薄伽梵" }));

    fireEvent.click(await screen.findByText("复制引用"));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).toContain("一時，薄伽梵");
    expect(copied).not.toContain("一时");
  });

  it("简体下划选跨夹注：拿到的原文与繁体模式下一模一样（夹注也还原）", async () => {
    localStorage.setItem("fojin-reader-body-script", "simp");
    const { container } = await renderReader();
    selectShown(body(container), "我闻（夹注文）：一时");
    fireEvent.mouseUp(document.body);
    await waitFor(() => expect(searchDictionaryGrouped).toHaveBeenCalledWith({ q: "我聞（夾註文）：一時" }));
  });

  it("?hl= 整句高亮：两种模式标记圈住同一段（简体下换回原文就是所查那句）", async () => {
    const trad = await renderReader("/texts/69/read?juan=1&hl=5-10");
    await waitFor(() => expect(quoteBetween(trad.container)?.toString()).toBe("一時，薄伽梵"));
    trad.unmount();

    localStorage.setItem("fojin-reader-body-script", "simp");
    const simp = await renderReader("/texts/69/read?juan=1&hl=5-10");
    await waitFor(() => expect(quoteBetween(simp.container)?.toString()).toBe("一时，薄伽梵"));
    const r = quoteBetween(simp.container)!;
    expect(originalSelectionText(r, r.toString())).toBe("一時，薄伽梵");
  });

  it("校勘 [n] 标记在简体下仍紧跟在「薄伽梵」后面", async () => {
    localStorage.setItem("fojin-reader-body-script", "simp");
    const { container } = await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /校勘/ }));
    await waitFor(() => expect(container.querySelector(".apparatus-marker")).not.toBeNull());
    expect(body(container).textContent).toContain("一时，薄伽梵[1]住");
  });
});

describe("手机：字号与日夜抽屉里的「正文」", () => {
  beforeEach(() => installMatchMedia("phone"));

  it("默认选中繁体原文；点「简体」后正文变简体，划选查辞典仍用原文", async () => {
    const { container } = await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /字号与日夜/ }));
    const trad = await screen.findByText("繁体原文");
    expect(trad.closest(".ant-segmented-item")!.classList.contains("ant-segmented-item-selected")).toBe(true);
    expect(body(container).textContent).toContain("如是我聞");

    fireEvent.click(screen.getByText("简体"));
    await waitFor(() => expect(body(container).textContent).toContain("如是我闻"));
    expect(localStorage.getItem("fojin-reader-body-script")).toBe("simp");

    selectShown(body(container), "七宝庄严");
    fireEvent.mouseUp(body(container));
    await waitFor(() => expect(searchDictionaryGrouped).toHaveBeenCalledWith({ q: "七寶莊嚴" }));
  });
});

describe("划词后的引用按钮：电脑浮在选区旁，触屏手机并进辞典浮层", () => {
  it("电脑：单独一条浮条，不在辞典浮层里", async () => {
    installMatchMedia("desktop");
    const { container } = await renderReader();
    selectShown(body(container), "薄伽梵");
    fireEvent.mouseUp(document.body);
    const btn = await screen.findByText("复制引用");
    expect(btn.closest(".cbeta-line-locator")).not.toBeNull();
    expect(btn.closest(".reader-dict-popover")).toBeNull();
  });

  it("触屏手机：引用按钮在辞典浮层里，页面上没有单独的浮条（真机上四层叠在一起）", async () => {
    installMatchMedia("touch");
    const { container } = await renderReader();
    selectShown(body(container), "薄伽梵");
    fireEvent.mouseUp(document.body);
    const btn = await screen.findByText("复制引用");
    expect(btn.closest(".reader-dict-popover")).not.toBeNull();
    expect(container.ownerDocument.querySelector(".cbeta-line-locator")).toBeNull();
    fireEvent.click(btn);
    expect(writeText).toHaveBeenCalled();
  });
});
