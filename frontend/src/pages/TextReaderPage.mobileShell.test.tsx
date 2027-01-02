import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { useThemeStore } from "../stores/themeStore";
import type { TextId } from "../types/branded";

/**
 * 手机阅读外壳（设计文档 docs/superpowers/specs/2026-11-29-mobile-app-like-design.md 第一期）：
 * 一行顶栏 + 沉浸模式 + 底部五格工具栏。电脑与平板的版面不变。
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

function installMatchMedia(width: "phone" | "tablet" | "desktop") {
  window.matchMedia = ((query: string) => ({
    matches:
      (width !== "desktop" && query === "(max-width: 1024px)") ||
      (width === "phone" && query === "(max-width: 768px)"),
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
  // jsdom 的 Range 没有排版信息：划选浮层要用选区位置，给一个固定的矩形
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () =>
      ({ left: 100, right: 140, top: 200, bottom: 220, width: 40, height: 20, x: 100, y: 200, toJSON: () => ({}) }) as DOMRect;
  }
  if (!window.requestAnimationFrame) {
    window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number) as typeof window.requestAnimationFrame;
  }
});

const TEXT_ID = 69 as TextId;
// 第二行以「爾時」起头；行号锚点各在两行行首，夹注接在「如是我聞」之后
const CONTENT = "如是我聞：一時，薄伽梵住最勝光曜七寶莊嚴。\n爾時世尊告諸比丘。";

let fetchMock: ReturnType<typeof vi.fn>;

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
    content: CONTENT, char_count: 30,
    prev_juan: null, next_juan: 2, canon: "taisho", canon_label: "大正藏",
    cbeta_punctuation: "ai",
  });
  vi.mocked(getJuanLanguages).mockResolvedValue({
    text_id: TEXT_ID, juan_num: 1, languages: ["lzh", "en"], default_lang: "lzh",
  });
  vi.mocked(getJuanLineAnchors).mockResolvedValue({
    text_id: TEXT_ID, juan_num: 1,
    anchors: [{ char_offset: 0, line_ref: "0688b01" }, { char_offset: 22, line_ref: "0688b02" }],
  } as never);
  vi.mocked(getJuanInlineNotes).mockResolvedValue({ notes: [{ char_offset: 4, content: "夹注文" }] } as never);
  vi.mocked(getJuanAudio).mockRejectedValue(new Error("404"));
  vi.mocked(getJuanApparatus).mockResolvedValue({
    text_id: TEXT_ID, juan_num: 1,
    entries: [{ char_start: 8, char_end: 11, lemma: "薄伽梵", lemma_siglum: "【大】", readings: [{ reading: "婆伽婆", witnesses: ["【宋】"], is_omission: false, resp: null }] }],
  } as never);
  vi.mocked(getTextIdentifiers).mockResolvedValue([
    { id: 1, source_name: "CBETA 中華電子佛典協會", source_url: "https://www.cbeta.org" },
  ] as never);
  vi.mocked(checkBookmark).mockResolvedValue(false);
  vi.mocked(searchDictionaryGrouped).mockResolvedValue({ total: 0, page: null, page_size: null, groups: [] } as never);
  // CBETA 册号表与目次是静态文件：默认都拿不到（非 json），个别用例自己换
  fetchMock = vi.fn().mockResolvedValue(new Response("<html></html>", { headers: { "content-type": "text/html" } }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.getSelection()?.removeAllRanges();
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
});

async function renderReader(entries: string[] = ["/texts/69/read"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const r = render(
    <HelmetProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
          <Routes>
            <Route path="/texts/:id/read" element={<TextReaderPage />} />
            <Route path="/texts/:id" element={<div>DETAIL-PAGE</div>} />
            <Route path="/search" element={<div>SEARCH-PAGE</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </HelmetProvider>,
  );
  await screen.findByText(/如是我聞/);
  return r;
}

const shell = (c: HTMLElement) => c.querySelector(".reader-with-sidebar") as HTMLElement;
const immersive = (c: HTMLElement) => shell(c).classList.contains("reader-m-immersive");
/** 正文第一段里的纯文字节点所在元素（<p>） */
const firstPara = (c: HTMLElement) => c.querySelector(".reader-body p") as HTMLElement;

function tap(el: Element, holdMs = 0) {
  const t0 = 1_000_000;
  const now = vi.spyOn(Date, "now").mockReturnValue(t0);
  fireEvent.pointerDown(el);
  now.mockReturnValue(t0 + holdMs);
  fireEvent.mouseDown(el);
  fireEvent.mouseUp(el);
  fireEvent.click(el);
  now.mockRestore();
}

describe("手机首屏：一行顶栏 + 底部工具栏（白话过门前四格）", () => {
  it("顶栏只有 返回 · 经名 · 卷；面包屑、经名大标题、出处行、原工具栏不再渲染；没有 AI 浮钮", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    const top = container.querySelector(".reader-m-topbar") as HTMLElement;
    expect(within(top).getByRole("button", { name: "返回" })).toBeTruthy();
    expect(within(top).getByRole("button", { name: "经典信息与出处" }).textContent).toBe("解深密经"); // 简体界面：顶栏经名转简体（数据里是 CBETA 繁体「解深密經」）
    expect(top.querySelector(".juan-select")).not.toBeNull();

    expect(container.querySelector(".reader-breadcrumb")).toBeNull();
    expect(container.querySelector(".reader-header")).toBeNull();
    expect(container.querySelector(".reader-nav")).toBeNull();
    expect(container.querySelector(".reader-ai-fab")).toBeNull();

    const bar = container.querySelector(".reader-m-toolbar") as HTMLElement;
    const labels = within(bar).getAllByRole("button").map((b) => b.textContent);
    expect(labels).toEqual(["目录", "问小津", "字号与日夜", "更多"]);
    expect(shell(container).classList.contains("reader-m-shell")).toBe(true);
  });

  it("出处没丢：经末有署名，「更多」和点经名的信息面板里也有（CBETA 署名是许可义务）", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    const colophon = container.querySelector(".reader-m-colophon") as HTMLElement;
    expect(await within(colophon).findByRole("link", { name: /CBETA/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /更多/ }));
    const more = (await screen.findByRole("menu")).closest(".ant-drawer") as HTMLElement;
    expect(within(more).getByRole("link", { name: /CBETA/ }).getAttribute("href")).toBe("https://www.cbeta.org");
    expect(within(more).getByText("大正藏")).toBeTruthy();
    expect(within(more).getByText("标点：AI 所加（CBETA），尚未经人工校订，仅供参考")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "经典信息与出处" }));
    const info = (await screen.findByText("经典信息")).closest(".ant-drawer") as HTMLElement;
    expect(within(info).getByRole("link", { name: /CBETA/ })).toBeTruthy();
    expect(within(info).getByText("标点：AI 所加（CBETA），尚未经人工校订，仅供参考")).toBeTruthy();
    // 原面包屑的去处都还在
    expect(within(info).getByRole("link", { name: "经典详情" }).getAttribute("href")).toBe("/texts/69");
    expect(within(info).getByRole("link", { name: "读经" }).getAttribute("href")).toBe("/read");
  });
});

describe("电脑与平板：版面不变", () => {
  for (const width of ["desktop", "tablet"] as const) {
    it(`${width}：面包屑、经名标题、出处行、原工具栏照旧，没有手机外壳`, async () => {
      installMatchMedia(width);
      const { container } = await renderReader();
      expect(container.querySelector(".reader-breadcrumb")).not.toBeNull();
      const header = container.querySelector(".reader-header") as HTMLElement;
      expect(header).not.toBeNull();
      expect(await within(header).findByRole("link", { name: /CBETA/ })).toBeTruthy();
      expect(header.querySelector(".reader-nav .juan-select")).not.toBeNull();

      expect(container.querySelector(".reader-m-topbar")).toBeNull();
      expect(container.querySelector(".reader-m-toolbar")).toBeNull();
      expect(container.querySelector(".reader-m-colophon")).toBeNull();
      expect(shell(container).className).not.toMatch(/reader-m-/);
      // AI 入口：电脑默认内联面板，平板是浮钮 —— 都与改动前一样
      if (width === "desktop") expect(container.querySelector(".reader-ai-sidebar")).not.toBeNull();
      else expect(container.querySelector(".reader-ai-fab")).not.toBeNull();
    });
  }

  it("电脑：点正文不会进沉浸模式", async () => {
    installMatchMedia("desktop");
    const { container } = await renderReader();
    tap(firstPara(container));
    expect(shell(container).className).not.toMatch(/reader-m-/);
  });
});

describe("沉浸模式：轻点正文切换上下栏", () => {
  it("点普通文字：上下栏收起；再点一次：出现", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    const top = container.querySelector(".reader-m-topbar") as HTMLElement;
    const bar = container.querySelector(".reader-m-toolbar") as HTMLElement;
    expect(immersive(container)).toBe(false);

    tap(firstPara(container));
    expect(immersive(container)).toBe(true);
    expect(top.classList.contains("is-hidden")).toBe(true);
    expect(bar.classList.contains("is-hidden")).toBe(true);

    tap(firstPara(container));
    expect(immersive(container)).toBe(false);
    expect(bar.classList.contains("is-hidden")).toBe(false);
  });

  it("点正文空白处（正文容器本身）也切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    tap(container.querySelector(".reader-body") as HTMLElement);
    expect(immersive(container)).toBe(true);
  });

  it("点行号锚点不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    const line = await waitFor(() => {
      const el = container.querySelector(".cbeta-line");
      if (!el) throw new Error("no anchor yet");
      return el;
    });
    tap(line);
    expect(immersive(container)).toBe(false);
  });

  it("点夹注不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    const note = await screen.findByText(/夹注文/);
    expect(note.classList.contains("inline-note")).toBe(true);
    tap(note);
    expect(immersive(container)).toBe(false);
  });

  // 2026-11-29 真机：点「跨藏对照」毫无反应——面板以宽屏侧栏渲染，在手机列布局里排到整卷经文之后
  // （金刚经实测在第 14,760px）。手机必须在底部抽屉里打开。
  it("跨藏对照：手机在底部抽屉里打开，不排到经文末尾", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /更多/ }));
    fireEvent.click(within(await screen.findByRole("menu")).getByText("跨藏对照"));
    const drawer = await waitFor(() => {
      const el = document.querySelector(".reader-parallel-drawer .ant-drawer-content");
      if (!el) throw new Error("no drawer yet");
      return el;
    });
    expect(drawer).toBeTruthy();
    // 宽屏侧栏不得出现在手机版面里
    expect(container.querySelector(".reader-ai-sidebar .reader-parallel-panel, .reader-ai-sidebar")).toBeNull();
  });

  it("点校勘标记 [n]：照原逻辑弹出校注，不切换；校注开着时点正文只关校注、不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /更多/ }));
    fireEvent.click(within(await screen.findByRole("menu")).getByText("校勘"));
    const marker = await waitFor(() => {
      const el = container.querySelector(".apparatus-marker");
      if (!el) throw new Error("no marker yet");
      return el;
    });
    tap(marker);
    expect(await screen.findByText("婆伽婆")).toBeTruthy();
    expect(immersive(container)).toBe(false);

    tap(firstPara(container));
    expect(immersive(container)).toBe(false);
  });

  it("点整句高亮标记（?hl= 引文）不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader(["/texts/69/read?hl=0-3"]);
    const mark = await waitFor(() => {
      const el = container.querySelector(".quote-mark");
      if (!el) throw new Error("no quote mark yet");
      return el;
    });
    tap(mark);
    expect(immersive(container)).toBe(false);
  });

  it("点正文里的链接不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    // 正文里的链接（行号浮条的 SAT 原页链接等）都是 <a>；这里直接放一个进正文，看判据认不认
    const a = document.createElement("a");
    a.href = "#x";
    a.textContent = "链接";
    firstPara(container).appendChild(a);
    tap(a);
    expect(immersive(container)).toBe(false);
  });

  it("已有划选时点正文不切换；划选照原逻辑弹出浮层与行号浮条（引用）", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    await waitFor(() => expect(container.querySelector(".cbeta-line")).not.toBeNull());
    const p = firstPara(container);
    const textNode = Array.from(p.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.includes("如是"))!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 2);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);

    tap(p);
    expect(immersive(container)).toBe(false);
    // 原有划词逻辑没被吃掉：辞典浮层与「复制引用」浮条都出现
    expect(await screen.findByText("复制引用")).toBeTruthy();
    expect(document.querySelector(".reader-dict-popover")).not.toBeNull();

    // 点浮条上的按钮（引用）也不切换
    tap(screen.getByText("复制引用"));
    expect(immersive(container)).toBe(false);
  });

  // 2026-11-29 安卓真机（Chrome/WebAPK）用 CDP 记下长按选字的事件序列：
  // touchstart → contextmenu → pointercancel → touchcancel —— 没有 touchend，也没有 mouseup。
  // 原先手机只靠 touchend 弹浮层，于是白话 / 查辞典 / 全藏出处 / 问小津在安卓上从来弹不出来
  // （30 天手机划选 8 会话、后续功能 0）。按真机序列模拟，不发 mouseup / touchend。
  it("安卓长按选字（只有 touchcancel、没有 touchend）后，浮层照样弹出", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    await waitFor(() => expect(container.querySelector(".cbeta-line")).not.toBeNull());
    const p = firstPara(container);
    const textNode = Array.from(p.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.includes("如是"))!;
    fireEvent.touchStart(p);
    fireEvent.contextMenu(p);
    fireEvent.touchCancel(p);
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 2);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await waitFor(() => expect(document.querySelector(".reader-dict-popover")).not.toBeNull(), { timeout: 2000 });
    window.getSelection()!.removeAllRanges();
  });

  it("鼠标拖选途中不因 selectionchange 提前弹浮层（只认触摸）", async () => {
    installMatchMedia("desktop");
    const { container } = await renderReader();
    await waitFor(() => expect(container.querySelector(".cbeta-line")).not.toBeNull());
    const p = firstPara(container);
    const textNode = Array.from(p.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.includes("如是"))!;
    fireEvent.mouseDown(p);
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 2);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise((r) => setTimeout(r, 700));
    expect(document.querySelector(".reader-dict-popover")).toBeNull();
    window.getSelection()!.removeAllRanges();
  });

  it("浮层开着时点正文：只关浮层，不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    const p = firstPara(container);
    const textNode = Array.from(p.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.includes("如是"))!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 2);
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(p);
    await waitFor(() => expect(document.querySelector(".reader-dict-popover")).not.toBeNull());
    window.getSelection()!.removeAllRanges();

    tap(p);
    expect(immersive(container)).toBe(false);
  });

  it("长按（划词）不切换", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    tap(firstPara(container), 700);
    expect(immersive(container)).toBe(false);
  });

  it("往下读时上下栏收起，往回滑时出现；回到顶部附近总是出现", async () => {
    installMatchMedia("phone");
    Object.defineProperty(document.documentElement, "scrollHeight", { value: 20000, configurable: true });
    const { container } = await renderReader();
    const scrollTo = (y: number) =>
      act(() => {
        Object.defineProperty(window, "scrollY", { value: y, configurable: true });
        window.dispatchEvent(new Event("scroll"));
      });
    scrollTo(300);
    scrollTo(600);
    expect(immersive(container)).toBe(true);
    scrollTo(500);
    expect(immersive(container)).toBe(false);
    scrollTo(900);
    expect(immersive(container)).toBe(true);
    scrollTo(50);
    expect(immersive(container)).toBe(false);
  });
});

describe("底部工具栏每一格", () => {
  it("目录：有 CBETA 目次时打开目次", async () => {
    installMatchMedia("phone");
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes("cbeta-toc")
        ? new Response(JSON.stringify([[1, "序品第一", 1, "0688b01"]]), { headers: { "content-type": "application/json" } })
        : new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    );
    await renderReader();
    const bar = document.querySelector(".reader-m-toolbar") as HTMLElement;
    await waitFor(() => expect(within(bar).getByRole("button", { name: /目录/ })).not.toBeDisabled());
    fireEvent.click(within(bar).getByRole("button", { name: /目录/ }));
    expect(await screen.findByText("序品第一")).toBeTruthy();
  });

  it("目录：没有目次的多卷经退回卷目，点一卷就换卷", async () => {
    installMatchMedia("phone");
    await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /目录/ }));
    const sheet = (await screen.findByText("卷目")).closest(".ant-drawer") as HTMLElement;
    fireEvent.click(within(sheet).getByRole("button", { name: "第 2 卷 (7,000字)" }));
    await waitFor(() => expect(getJuanContent).toHaveBeenCalledWith(TEXT_ID, 2));
  });

  // 逐段白话第一轮评测不过门（GATE_PARAGRAPH.md），过门前工具栏只有四格、不放出「白话」。
  // 开关本身的记忆行为由 useReaderVernacularMode.test.tsx 覆盖。
  it("白话：评测过门前工具栏不显示这一格，只剩四格", async () => {
    installMatchMedia("phone");
    const { container } = await renderReader();
    expect(screen.queryByRole("button", { name: /白话/ })).toBeNull();
    expect(container.querySelector(".reader-m-toolbar.is-4")).not.toBeNull();
    expect(container.querySelectorAll(".reader-m-toolbar .reader-m-tool")).toHaveLength(4);
  });

  it("问小津：打开原来的 AI 解读抽屉", async () => {
    installMatchMedia("phone");
    await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /问小津/ }));
    await waitFor(() => expect(document.querySelector(".reader-ai-drawer .ant-drawer-open, .reader-ai-drawer.ant-drawer-open")).not.toBeNull());
  });

  it("字号与日夜：主题切换复用全站主题状态", async () => {
    installMatchMedia("phone");
    useThemeStore.getState().setMode("system");
    await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /字号与日夜/ }));
    fireEvent.click(await screen.findByText("深色"));
    expect(useThemeStore.getState().mode).toBe("dark");
    useThemeStore.getState().setMode("system");
  });

  it("更多：原菜单全部项都在，外加对照语言", async () => {
    installMatchMedia("phone");
    await renderReader();
    fireEvent.click(screen.getByRole("button", { name: /更多/ }));
    const menu = await screen.findByRole("menu");
    for (const name of ["收藏", "标注", "引用", "行首", "导出", "校勘", "跨藏对照"]) {
      // 行首只对行号可靠的藏开放：本用例没给册号表，不出现
      if (name === "行首") continue;
      expect(within(menu).getByText(name)).toBeTruthy();
    }
    const sheet = menu.closest(".ant-drawer") as HTMLElement;
    expect(within(sheet).getByText("对照语言")).toBeTruthy();
  });
});

describe("顶栏「返回」", () => {
  it("从站内点进来：退回上一页", async () => {
    installMatchMedia("phone");
    await renderReader(["/search", "/texts/69/read"]);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(await screen.findByText("SEARCH-PAGE")).toBeTruthy();
  });

  it("直接打开链接进来：退到这部经的详情页", async () => {
    installMatchMedia("phone");
    await renderReader();
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(await screen.findByText("DETAIL-PAGE")).toBeTruthy();
  });
});
