import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { HelmetProvider } from "react-helmet-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import HistoryPage from "./HistoryPage";
import { mockMatchMedia } from "../test/mockMatchMedia";
import { rememberMapCanvas, resetHistoryMapWarm } from "../components/history/historyMapWarm";

// 地图依赖 WebGL，jsdom 里换成只列出点的替身
vi.mock("../utils/shareCard", () => ({
  renderShareCard: vi.fn(async () => new Blob(["png"], { type: "image/png" })),
}));
vi.mock("../components/history/HistoryMap", () => ({
  default: ({ points }: { points: Array<{ label: string }> }) => <ul data-testid="map">{points.map((p) => <li key={p.label}>{p.label}</li>)}</ul>,
}));

vi.mock("../data/historyTours.json", () => ({
  default: {
    tours: [
      {
        id: "weishi",
        group: "school",
        short: "唯識",
        title: "唯識傳承",
        intro: "玄奘傳窺基。",
        steps: [
          { id: "A000294", y: 645, t: "貞觀十九年回長安譯經。", pl: [108.95, 34.27, "長安"] },
          { id: "A001019", y: 670, t: "從玄奘學。", pl: [108.95, 34.27, "大慈恩寺"] },
        ],
      },
      {
        id: "tree",
        group: "school",
        short: "樹宗",
        family: "tree",
        branch: "主幹",
        title: "分叉",
        intro: "一師二徒。",
        steps: [
          { id: "A000294", y: 645, t: "師。" },
          { id: "A001019", y: 670, t: "徒一。", p: 0 },
          { id: "A001719", y: 680, t: "徒二（隔代）。", p: 0, gap: true },
        ],
      },
      {
        id: "roots",
        group: "school",
        short: "雙源",
        title: "兩個源頭",
        intro: "兩位初祖。",
        steps: [
          { id: "A000294", y: 645, t: "源一。" },
          { id: "A001719", y: 680, t: "源二。", p: -1 },
          { id: "A001019", y: 670, t: "源一之徒。", p: 0 },
        ],
      },
      {
        id: "tree2",
        group: "school",
        family: "tree",
        branch: "旁支",
        title: "旁支",
        intro: "只有窺基一站。",
        steps: [{ id: "A001019", y: 670, t: "窺基。" }],
      },
    ],
  },
}));
import type { HistoryData, HistoryPerson, TranslationData } from "../utils/historyTimeline";

function person(over: Partial<HistoryPerson>): HistoryPerson {
  return { id: "A0", n: "某", dn: "某", alt: [], dy: "唐", sc: "禅", b: null, d: null, monk: true, tr: false, bio: "", te: [], st: [], bios: [], men: [], works: [], wn: 0, ...over };
}

const DATA: HistoryData = {
  source: "DILA", source_url: "", license: "CC BY-SA 3.0", license_url: "",
  people: [
    person({
      id: "A000294", n: "玄奘", dn: "玄奘", sc: "唯识", b: [602, 603], d: [664, 664], tr: true, wn: 78, st: ["A001019"],
      bio: "俗姓陳，唯識宗創始人。",
      o: [112.821, 34.581, "緱氏", "high"],
      bu: [108.95, 34.15, "樊川", "high"],
      bios: [{ t: "唐高僧傳 · 釋玄奘傳", u: "/texts/71/read?juan=4&anchor=p0446c08", lh: "T50n2060_p0446c08" }],
      works: [{ t: "成唯識論", c: "T1585", u: "/texts/44" }],
    }),
    person({ id: "A001019", n: "窺基", dn: "窺基", sc: "唯识", b: [632, 632], d: [682, 682], te: ["A000294"], o: [108.9, 34.3, "長安", "high"] }),
    person({ id: "A001719", n: "慧能", dn: "惠能", b: [638, 638], d: [713, 713] }),
    person({ id: "A000366", n: "安世高", dn: "安清", dy: "東漢", sc: "译经", tr: true, wn: 34, bio: "建和二年（148），至洛陽譯經" }),
  ],
};

function Loc() {
  const l = useLocation();
  return <div data-testid="loc">{l.pathname + l.search}</div>;
}

function renderPage(url = "/history") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <HelmetProvider>
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[url]}>
          <HistoryPage />
          <Loc />
        </MemoryRouter>
      </QueryClientProvider>
    </HelmetProvider>,
  );
}

const TR: TranslationData = {
  source: "開元錄",
  kaiyuan: 76,
  cbeta: "T55n2154",
  items: [
    { y: 403, t: "摩訶般若波羅蜜經", j: "四十卷", w: "鳩摩羅什", h: "弘始五年癸卯四月二十三日出", ju: 4, lh: "0512b04", tid: 6 },
    { y: 406, t: "維摩詰所說經", j: "三卷", w: "鳩摩羅什", h: "弘始八年", ju: 4, lh: "0512b20" },
    { y: 645, t: "大菩薩藏經", j: "二十卷", w: "玄奘", h: "貞觀十九年", ju: 8, lh: "0555b01", tid: 9 },
  ],
};

// 本传行迹：慧能三站，第二站法性寺玄奘也到过（点地溯源）
const JR = {
  source: "DILA",
  source_url: "https://github.com/DILA-edu/biographies",
  license: "CC BY-SA 3.0",
  license_url: "https://creativecommons.org/licenses/by-sa/3.0/",
  journeys: {
    A001719: {
      b: "宋高僧傳 · 慧能傳",
      stops: [
        { pl: "PL1", n: "新興", lon: 112.2, lat: 22.7, q: "其本新興人也。", u: "/texts/72/read?juan=8&anchor=p0754c10" },
        { pl: "PL2", n: "法性寺", lon: 113.3, lat: 23.1, y: 676, q: "至南海法性寺。", u: "/texts/72/read?juan=8&anchor=p0755a01" },
        { pl: "PL3", n: "曹溪", lon: 113.6, lat: 24.6, q: "歸曹溪。", u: "/texts/72/read?juan=8&anchor=p0755a09" },
      ],
    },
  },
  meets: {
    A001719: [
      { p: "A000294", pl: "PL2", n: "法性寺", lon: 113.3, lat: 23.1, y: 676, q: "（測試）相遇一句。", u: "/texts/72/read?juan=8&anchor=p0755a02" },
    ],
  },
  places: {
    PL2: {
      n: "法性寺",
      lon: 113.3,
      lat: 23.1,
      v: [
        { p: "A001719", q: "至南海法性寺。", u: "/texts/72/read?juan=8&anchor=p0755a01" },
        { p: "A000294", q: "（測試）", u: "/texts/71/read?juan=4&anchor=p0446c08" },
      ],
    },
  },
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      const body = u.includes("translations") ? TR : u.includes("journeys") ? JR : DATA;
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
  Element.prototype.scrollTo = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

describe("佛教史长卷", () => {
  describe("第一次只画眼前几十行，空闲后补齐：一次画全 397 人，首次排版在真 Chrome 里要 300–450 毫秒", () => {
    // 120 个同时期的人，各占一行
    const MANY: HistoryData = {
      ...DATA,
      people: Array.from({ length: 120 }, (_, i) =>
        person({ id: `A9${String(i).padStart(4, "0")}`, n: `僧${i}`, dn: `僧${i}`, sc: "禅", b: [600, 600], d: [650, 650] }),
      ),
    };
    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes("people") ? MANY : String(url).includes("translations") ? TR : JR), { status: 200 })),
      );
    });

    it("先画前几十行，随后补齐", async () => {
      renderPage();
      await screen.findByRole("button", { name: "僧0" });
      const first = document.querySelectorAll(".history-bar").length;
      expect(first).toBeGreaterThan(20);
      expect(first).toBeLessThan(60);
      await waitFor(() => expect(document.querySelectorAll(".history-bar")).toHaveLength(120));
    });

    it("地图这次来过已经建好：和长卷一起出，不等空闲；没建好才等", async () => {
      // 浏览器一直不空闲
      vi.stubGlobal("requestIdleCallback", vi.fn(() => 1));
      vi.stubGlobal("cancelIdleCallback", vi.fn());
      const { unmount } = renderPage();
      await screen.findByRole("button", { name: "僧0" });
      await act(async () => {});
      expect(screen.queryByTestId("map")).toBeNull();
      unmount();
      rememberMapCanvas(document.createElement("canvas"));
      const again = renderPage();
      expect(await screen.findByTestId("map")).toBeInTheDocument();
      // 先关页面再撤替身（afterEach），否则卸载时找不到 cancelIdleCallback
      again.unmount();
      resetHistoryMapWarm();
    });

    it("深链到某人时一次画全：要滚到他那一行", async () => {
      renderPage("/history?p=A90110");
      await screen.findByRole("dialog");
      expect(document.querySelectorAll(".history-bar")).toHaveLength(120);
    });
  });

  it("每个人画成一条，显示通称（DILA 正名「惠能」显示为「慧能」）", async () => {
    renderPage();
    expect(await screen.findByRole("button", { name: "玄奘" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "慧能" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "安世高" })).toBeInTheDocument();
  });

  it("点名字：弹出人物卡，有僧传原文、著译链接，网址带上 ?p= 可分享", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "玄奘" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("link", { name: "唐高僧传 · 释玄奘传" })).toHaveAttribute("href", "/texts/71/read?juan=4&anchor=p0446c08");
    expect(within(dialog).getByRole("link", { name: "成唯识论" })).toHaveAttribute("href", "/texts/44");
    expect(within(dialog).getByText(/約602–664|约602–664/)).toBeInTheDocument();
    expect(screen.getByTestId("loc").textContent).toContain("p=A000294");
  });

  it("本传行迹：卡片按原文先后列站、每站有原文链接，地图标出各站；点一站高亮并列出到过这里的人，点名字换人", async () => {
    renderPage("/history?p=A001719");
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("本传行迹");
    const stops = within(dialog).getAllByRole("listitem").filter((li) => li.hasAttribute("data-stop"));
    expect(stops).toHaveLength(3);
    expect(within(stops[0]).getByRole("link", { name: "原文" })).toHaveAttribute("href", "/texts/72/read?juan=8&anchor=p0754c10");
    expect(within(stops[1]).getByText("676 年")).toBeInTheDocument();
    const map = within(await screen.findByTestId("map"));
    expect(map.getByText("新兴")).toBeInTheDocument();
    expect(map.getByText("曹溪")).toBeInTheDocument();

    expect(within(dialog).queryByText("到过这里的还有")).toBeNull();
    fireEvent.click(within(stops[1]).getByRole("button", { name: /法性寺/ }));
    await waitFor(() => expect(stops[1]).toHaveClass("is-active"));
    fireEvent.click(within(stops[1]).getByRole("button", { name: "玄奘" }));
    await waitFor(() => expect(screen.getByTestId("loc").textContent).toContain("p=A000294"));
  });

  it("求法行程：有本人游记时默认显示游记行程（约年、位置待考、西域記此国条），可切回本传", async () => {
    const PG = {
      pilgrims: {
        A001719: {
          b: "測試遊記",
          src: "T2053",
          see: "大唐西域記",
          stops: [
            { n: "長安", lon: 108.9, lat: 34.3, y: 629, q: "（測試）首塗。", u: "/texts/9/read?juan=1&anchor=p0222c01" },
            { n: "耶婆提", lon: 110.4, lat: -7, y: 412, ya: 1, gq: 1, q: "（測試）乃到一國。", u: "/texts/9/read?juan=1&anchor=p0222c02", x: "/texts/8/read?juan=1&anchor=p0870a17" },
          ],
        },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        const body = u.includes("pilgrimages") ? PG : u.includes("translations") ? TR : u.includes("journeys") ? JR : DATA;
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    renderPage("/history?p=A001719");
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("求法行程");
    let stops = within(dialog).getAllByRole("listitem").filter((li) => li.hasAttribute("data-stop"));
    expect(stops).toHaveLength(2);
    expect(within(stops[0]).getByText("629 年")).toBeInTheDocument();
    expect(within(stops[1]).getByText("约 412 年")).toBeInTheDocument();
    expect(within(stops[1]).getByText("位置待考")).toBeInTheDocument();
    expect(within(stops[1]).getByRole("link", { name: "《大唐西域记》此国条" })).toHaveAttribute("href", "/texts/8/read?juan=1&anchor=p0870a17");

    fireEvent.click(within(dialog).getByRole("tab", { name: "据本传" }));
    await within(dialog).findByText("本传行迹");
    stops = within(dialog).getAllByRole("listitem").filter((li) => li.hasAttribute("data-stop"));
    expect(stops).toHaveLength(3);
    expect(within(dialog).getByRole("tab", { name: "据本传" })).toHaveAttribute("aria-selected", "true");
  });

  it("相遇：卡片列出相遇的人、地点、年份与原文链接，点名字换人", async () => {
    renderPage("/history?p=A001719");
    const dialog = await screen.findByRole("dialog");
    const sec = (await within(dialog).findByText("相遇")).closest("section")!;
    expect(within(sec).getByText(/法性寺 · 676 年/)).toBeInTheDocument();
    expect(within(sec).getByRole("link", { name: "原文" })).toHaveAttribute("href", "/texts/72/read?juan=8&anchor=p0755a02");
    fireEvent.click(within(sec).getByRole("button", { name: "玄奘" }));
    await waitFor(() => expect(screen.getByTestId("loc").textContent).toContain("p=A000294"));
  });

  it("人物卡里点弟子：换成弟子的卡片", async () => {
    renderPage("/history?p=A000294");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "窥基" }));
    expect(screen.getByTestId("loc").textContent).toContain("p=A001019");
  });

  it("深链 ?y=650：列出那一年在世的人（只知朝代的不算）", async () => {
    renderPage("/history?y=650");
    await screen.findByText(/公元 650 年 · 唐 · 在世 3 位/);
    const bar = document.querySelector(".history-cursor-bar") as HTMLElement;
    expect(within(bar).getByRole("button", { name: "玄奘" })).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "窥基" })).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "慧能" })).toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: "安世高" })).toBeNull();
  });

  it("只看译经师：非译经师的条子隐藏", async () => {
    renderPage();
    await screen.findByRole("button", { name: "慧能" });
    fireEvent.click(screen.getByText("只看译经师"));
    expect(screen.queryByRole("button", { name: "慧能" })).toBeNull();
    expect(screen.getByRole("button", { name: "玄奘" })).toBeInTheDocument();
  });

  it("默认按宗派分泳道，?v=time 按年代混排", async () => {
    const { unmount } = renderPage();
    await screen.findByRole("button", { name: "玄奘" });
    const labels = [...document.querySelectorAll(".history-lane-label")].map((e) => e.textContent);
    expect(labels).toEqual(["译经1", "唯识2", "禅1"]);
    unmount();
    renderPage("/history?v=time");
    await screen.findByRole("button", { name: "玄奘" });
    expect(document.querySelectorAll(".history-lane-label")).toHaveLength(0);
  });

  it("选中一个人：画出到师、弟子的连线（弟子虚线）", async () => {
    renderPage("/history?p=A000294");
    await screen.findByRole("dialog");
    const paths = document.querySelectorAll(".history-lineage path");
    expect(paths).toHaveLength(1);
    expect(paths[0].getAttribute("class")).toBe("history-lineage-st");
  });

  it("导览：点路线 → 说明栏显示第 1 站，路线上的人标序号、其余变淡；下一站 / 方向键换站；退出", async () => {
    renderPage();
    await screen.findByRole("button", { name: "玄奘" });
    fireEvent.click(screen.getByRole("button", { name: "唯识" }));
    expect(screen.getByTestId("loc").textContent).toContain("tour=weishi");
    expect(await screen.findByText("第 1 / 2 站")).toBeInTheDocument();
    expect(screen.getByText("贞观十九年回长安译经。")).toBeInTheDocument();
    expect(document.querySelectorAll(".history-tour-num")).toHaveLength(2);
    expect(document.querySelector(".history-bar.is-tour-current")?.textContent).toContain("玄奘");
    const huineng = screen.getAllByRole("button", { name: "慧能" }).find((b) => b.classList.contains("history-bar"));
    expect(huineng?.className).toContain("is-dim");

    fireEvent.click(screen.getByRole("button", { name: "下一站" }));
    expect(await screen.findByText("第 2 / 2 站")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一站" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(await screen.findByText("第 1 / 2 站")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "退出导览" }));
    expect(screen.getByTestId("loc").textContent).not.toContain("tour=");
    expect(document.querySelectorAll(".history-tour-num")).toHaveLength(0);
  });

  it("分叉路线：每站连到自己的师（p），隔代画虚线；同组路线收在组名下", async () => {
    renderPage("/history?tour=tree");
    await screen.findByText("第 1 / 3 站");
    await waitFor(() => expect(document.querySelectorAll(".history-tour-num")).toHaveLength(3));
    const paths = [...document.querySelectorAll(".history-tour-path path")];
    expect(paths).toHaveLength(2);
    expect(paths.filter((x) => x.getAttribute("class") === "history-tour-gap")).toHaveLength(1);
    // 两条边都从同一个起点（玄奘）出发
    const starts = paths.map((x) => x.getAttribute("d")?.split(" C")[0]);
    expect(new Set(starts).size).toBe(1);
    // 同一家族只露一个按钮（树宗），说明栏标题是「家族短名 · 支线」，支线在说明栏里切换
    expect(screen.queryByRole("button", { name: "旁支" })).toBeInTheDocument();
    expect([...document.querySelectorAll(".history-tours button")].map((b) => b.textContent)).toEqual(["唯识", "树宗", "双源"]);
    expect(screen.getByText("树宗 · 主干")).toBeInTheDocument();
    // 切到旁支：树宗按钮仍是选中态；主干上的玄奘、慧能不变淡（同一家族），窥基是当前支线
    fireEvent.click(screen.getByRole("button", { name: "旁支" }));
    expect(screen.getByTestId("loc").textContent).toContain("tour=tree2");
    expect(screen.getByRole("button", { name: "树宗" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(document.querySelector(".history-bar.is-tour-current")?.textContent).toContain("窥基"));
    expect([...document.querySelectorAll(".history-bar.is-family")].map((b) => b.textContent).join()).toMatch(/玄奘/);
  });

  it("地图跟着变：平时标籍贯；点年份标那年在世的人；选中人标籍贯、葬地与师承；导览标各站地点", async () => {
    const { unmount } = renderPage();
    await screen.findByText(/高僧籍贯分布/);
    // 侧栏地图等浏览器空闲才挂上（useWhenIdle），所以要等它出现
    expect(within(await screen.findByTestId("map")).getAllByRole("listitem")).toHaveLength(2); // 两人有籍贯
    unmount();

    const r2 = renderPage("/history?y=650");
    await screen.findByText("公元 650 年在世的人 · 标在籍贯");
    expect(within(await screen.findByTestId("map")).getByText("玄奘")).toBeInTheDocument();
    r2.unmount();

    const r3 = renderPage("/history?p=A000294");
    await screen.findByRole("dialog");
    const m3 = within(await screen.findByTestId("map"));
    expect(m3.getByText("玄奘 · 籍贯 缑氏")).toBeInTheDocument();
    expect(m3.getByText("葬 樊川")).toBeInTheDocument();
    expect(m3.getByText("窥基")).toBeInTheDocument();
    r3.unmount();

    renderPage("/history?tour=weishi&s=1");
    const m4 = within(await screen.findByTestId("map"));
    expect(m4.getByText("玄奘 · 长安")).toBeInTheDocument();
    expect(m4.getByText("窥基 · 大慈恩寺")).toBeInTheDocument();
  });

  it("播放年代：从公元 60 年起每拍前进 5 年，暂停后停住；空格键也能播放", async () => {
    renderPage();
    await screen.findAllByRole("button", { name: "玄奘" });
    fireEvent.click(screen.getByRole("button", { name: /播放年代/ }));
    const loc = () => screen.getByTestId("loc").textContent ?? "";
    await waitFor(() => expect(loc()).toContain("y=60"));
    await waitFor(() => expect(loc()).toContain("y=65"), { timeout: 2000 });
    fireEvent.click(screen.getByRole("button", { name: /暂停/ }));
    const y = new URLSearchParams(screen.getByTestId("loc").textContent!.split("?")[1]).get("y");
    await new Promise((r) => setTimeout(r, 700));
    expect(new URLSearchParams(screen.getByTestId("loc").textContent!.split("?")[1]).get("y")).toBe(y);
    fireEvent.keyDown(window, { key: " " });
    expect(await screen.findByRole("button", { name: /暂停/ })).toBeInTheDocument();
  });

  it("p=-1：路线里另一个源头，不连线（密宗有善无畏、金刚智两位初祖）", async () => {
    renderPage("/history?tour=roots");
    await waitFor(() => expect(document.querySelectorAll(".history-tour-num")).toHaveLength(3));
    // 三站只有一条线：源一 → 源一之徒；源二不连
    expect(document.querySelectorAll(".history-tour-path path")).toHaveLength(1);
  });

  it("大事：顶部标记点开 → 跳到那一年，面板显示原文与出处链接；上一件 / 下一件；点空白处关闭", async () => {
    renderPage();
    await screen.findAllByRole("button", { name: "玄奘" });
    fireEvent.click(screen.getByRole("button", { name: "会昌法难" }));
    const loc = () => screen.getByTestId("loc").textContent ?? "";
    expect(loc()).toContain("e=huichang");
    expect(loc()).toContain("y=845");
    const panel = document.querySelector(".history-event-panel") as HTMLElement;
    expect(panel.querySelector(".history-event-quote")?.textContent).toContain("毁拆天下寺院");
    expect(within(panel).getByRole("link", { name: /《佛祖统纪》卷54/ }).getAttribute("href")).toMatch(/^\/texts\/\d+\/read\?juan=54&anchor=p0471b10/);
    fireEvent.click(within(panel).getByRole("button", { name: "下一件" }));
    expect(loc()).toContain("e=kaibao");
    fireEvent.click(document.querySelector(".history-canvas")!, { clientX: 300 });
    expect(loc()).not.toContain("e=");
    expect(document.querySelector(".history-event-panel")).toBeNull();
  });

  it("播放年代走到大事那一年会停下并打开它（公元 67 年永平求法）", async () => {
    renderPage("/history?y=55");
    await screen.findAllByRole("button", { name: "玄奘" });
    fireEvent.click(screen.getByRole("button", { name: /播放年代/ }));
    await waitFor(() => expect(screen.getByTestId("loc").textContent).toContain("e=yongping"), { timeout: 3000 });
    expect(screen.getByTestId("loc").textContent).toContain("y=67");
    fireEvent.click(screen.getByRole("button", { name: /暂停/ }));
  });

  it("导览中点大事：退出导览、显示大事面板（11-27 用户截图：导览说明栏压住了大事）；再开导览清掉大事", async () => {
    renderPage("/history?tour=weishi&s=1");
    await screen.findByText("第 2 / 2 站");
    await screen.findAllByRole("button", { name: /玄奘/ });
    fireEvent.click(screen.getByRole("button", { name: "会昌法难" }));
    const loc = () => screen.getByTestId("loc").textContent ?? "";
    expect(loc()).toContain("e=huichang");
    expect(loc()).not.toContain("tour=");
    expect(document.querySelector(".history-tour-panel")).toBeNull();
    expect(document.querySelector(".history-event-panel")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "唯识" }));
    expect(loc()).toContain("tour=weishi");
    expect(loc()).not.toContain("e=");
  });

  it("译经长河：每格是开元录记了年份的经；点一格列出这十年的经，有读经链接和开元录原文行；上一个十年；再点关掉", async () => {
    renderPage("/history?tour=weishi");
    await screen.findAllByRole("button", { name: "玄奘" });
    const loc = () => screen.getByTestId("loc").textContent ?? "";
    const bar = await screen.findByRole("button", { name: /^400–409 年 .* 译出 2 部$/ });
    fireEvent.click(bar);
    expect(loc()).toContain("r=400");
    expect(loc()).not.toContain("tour=");
    const panel = document.querySelector(".history-river-panel") as HTMLElement;
    expect(within(panel).getByRole("link", { name: "《摩诃般若波罗蜜经》" }).getAttribute("href")).toBe("/texts/6/read");
    // 没对上藏内经典的只列名，不给读经链接
    expect(within(panel).queryByRole("link", { name: "《维摩诘所说经》" })).toBeNull();
    // 夹注原文直接显示（佛津阅读页不显示夹注），出处链到 CBETA Online 那一行
    expect(panel.textContent).toContain("「弘始五年癸卯四月二十三日出」");
    expect(within(panel).getAllByRole("link", { name: /开元录卷4/ }).map((x) => x.getAttribute("href"))).toEqual([
      "https://cbetaonline.dila.edu.tw/zh/T55n2154_p0512b04",
      "https://cbetaonline.dila.edu.tw/zh/T55n2154_p0512b20",
    ]);
    expect(within(panel).getByRole("button", { name: "上一个十年" })).toBeDisabled();
    fireEvent.click(within(panel).getByRole("button", { name: "下一个十年" }));
    expect(loc()).toContain("r=640");
    fireEvent.click(screen.getByRole("button", { name: /^640–649 年/ }));
    expect(loc()).not.toContain("r=");
    expect(document.querySelector(".history-river-panel")).toBeNull();
  });

  it("分享：大事面板点「分享」出预览图；「复制链接」复制带 ?e= 的深链", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderPage("/history?e=huichang&y=845");
    await screen.findAllByRole("button", { name: "玄奘" });
    const panel = document.querySelector(".history-event-panel") as HTMLElement;
    fireEvent.click(within(panel).getByRole("button", { name: /分享/ }));
    const img = await screen.findByRole("img", { name: /会昌法难/ });
    expect(img.getAttribute("src")).toMatch(/^data:image\/png/);
    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/\/history\?e=huichang$/)));
  });

  it("选了年份：在世的人在长卷可见区下方时，长卷下边缘提示「下方还有 N 位在世」，点了滚过去；泳道标签显示本年人数", async () => {
    // jsdom 没有布局：让长卷可见区只够露出表头加第一行
    const ch = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return (this as HTMLElement).classList?.contains("history-scroll") ? 230 : 0;
      },
    });
    try {
      renderPage("/history?y=650");
      await screen.findAllByRole("button", { name: "玄奘" });
      const hint = await screen.findByRole("button", { name: /下方还有 \d+ 位在世/ });
      const scrollTo = Element.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
      scrollTo.mockClear();
      fireEvent.click(hint);
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: expect.any(Number) }));
      expect(document.querySelectorAll(".history-lane-alive").length).toBeGreaterThan(0);
    } finally {
      // clientHeight 原本定义在 Element.prototype 上，HTMLElement.prototype 没有自有属性：删掉替身即复原
      // （原先只在 ch 存在时复原，替身会漏到后面的用例里）
      if (ch) Object.defineProperty(HTMLElement.prototype, "clientHeight", ch);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
    }
  });

  it("不带参数打开：长卷从头展开（左边缘在东汉），不再居中停在 520 年", async () => {
    const scrollTo = Element.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
    scrollTo.mockClear();
    renderPage("/history");
    await screen.findAllByRole("button", { name: "玄奘" });
    const lefts = scrollTo.mock.calls.map((c) => (c[0] as ScrollToOptions)?.left).filter((x): x is number => typeof x === "number");
    expect(lefts.length).toBeGreaterThan(0);
    // 默认缩放每年 2.2px：公元 50 年在 ~110px 处；旧行为把 520 年居中，left 在 1000px 以上
    expect(lefts[0]).toBeLessThan(200);
  });
});


/**
 * 非全屏渲染结果不变：这组快照是在加入全屏模式**之前**的代码上生成的（2026-12-01），
 * 之后只允许多出地图面板右上角的「全屏」按钮（比对前去掉）。快照变了先看是不是全屏改动漏进了普通版面。
 */
describe("长卷找人：搜不到时要有回应（12-08 读者：输入求那毘地、彦琮、静琬页面没变化）", () => {
  const q = () => new URLSearchParams(screen.getByTestId("loc").textContent!.split("?")[1] ?? "");

  it("名单里没有的人：下拉显示「未收录」和「问小津」，而不是什么都不显示", async () => {
    renderPage();
    await screen.findByText("慧能");
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "某某某" } });
    expect(await screen.findByText(/长卷现收 \d+ 位，没有「某某某」/)).toBeInTheDocument();
    expect(screen.getByText(/问小津：某某某是谁/)).toBeInTheDocument();
  });

  it("拼音输入法组字途中（还没有汉字）不提示未收录", async () => {
    renderPage();
    await screen.findByText("慧能");
    const box = screen.getAllByRole("combobox")[0];
    fireEvent.change(box, { target: { value: "xuan'zang" } });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/没有「/)).toBeNull();
  });

  it("名单里没有、开元录有译经记录的译师：列出译经条目，点了打开译经长河那十年", async () => {
    renderPage();
    await screen.findByText("慧能");
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "鸠摩罗什" } });
    fireEvent.click(await screen.findByText(/译经 · 鸠摩罗什（开元录记 2 部，403 年起）/));
    expect(q().get("r")).toBe("400");
  });

  it("大事里提到的人或事：列出大事条目，点了打开那件大事", async () => {
    renderPage();
    await screen.findByText("慧能");
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "静琬" } });
    fireEvent.click(await screen.findByText(/大事 · .*静琬刻石经/));
    expect(q().get("e")).toBeTruthy();
  });

  it("全屏地图里选译经或大事条目：退出全屏回到长卷（面板在长卷上）", async () => {
    renderPage("/history?view=map");
    const fsEl = await screen.findByRole("region", { name: "佛教史全屏地图" });
    fireEvent.change(within(fsEl).getByRole("combobox"), { target: { value: "静琬" } });
    fireEvent.click(await screen.findByText(/大事 · .*静琬刻石经/));
    expect(q().get("e")).toBeTruthy();
    expect(q().get("view")).toBeNull();
  });
});

describe("佛教史长卷：普通版面（非全屏）不受全屏模式影响", () => {
  // 页面本体 + 人物卡抽屉（挂在 body 上）；别的用例留下的全局提示条不算
  const snap = () => {
    const box = document.createElement("div");
    for (const el of [document.querySelector(".history-page"), ...document.querySelectorAll(".ant-drawer")]) if (el) box.appendChild(el.cloneNode(true));
    box.querySelectorAll(".history-fs-enter, .history-fs-enter-toolbar").forEach((el) => el.remove());
    return box.innerHTML
      .replace(/rc_select_\d+/g, "rc_select_N")
      .replace(/«r[0-9a-z]+»|:r[0-9a-z]+:/g, "«rid»")
      // 抽屉进场动画的中间态类名（appear-start / appear-active）随机器快慢而变
      .replace(/ [a-z-]+-motion-[a-z]+-appear(-start|-active)?/g, "")
      // 动画进行中才有的 ant-drawer-panel-motion-right，同理
      .replace(/ ant-drawer-panel-motion-[a-z]+(?=")/g, "");
  };
  const ready = async () => {
    await waitFor(() => expect(document.querySelectorAll(".history-bar")).toHaveLength(4));
    await screen.findByTestId("map");
    await waitFor(() => expect(document.querySelector(".history-river-bar")).not.toBeNull());
  };

  it.each(["/history", "/history?y=650", "/history?tour=weishi&s=1", "/history?e=huichang"])("%s", async (url) => {
    renderPage(url);
    await ready();
    expect(snap()).toMatchSnapshot();
  });

  it("/history?p=A000294（人物卡开着）", async () => {
    renderPage("/history?p=A000294");
    await ready();
    await screen.findByRole("dialog");
    await waitFor(() => expect(within(screen.getByTestId("map")).getByText("窥基")).toBeInTheDocument());
    expect(snap()).toMatchSnapshot();
  });
});

describe("佛教史全屏地图（?view=map）", () => {
  it("不用 `.history-page:has(> .history-fs)` 藏长卷：这条选择器让页面上任何变动都要整页重新匹配，2026-12-18 实测一次插样式重算 61 毫秒里占 58，第一次点进佛教史卡一下", () => {
    const css = readFileSync(resolve(__dirname, "../components/history/historyFullscreen.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/\.history-page:has\(/);
    expect(css).toMatch(/\.history-page--fs > :not\(\.history-fs\)/);
  });

  const loc = () => screen.getByTestId("loc").textContent ?? "";
  const q = () => new URLSearchParams(loc().split("?")[1] ?? "");
  const fs = () => document.querySelector(".history-fs") as HTMLElement | null;

  it("?view=map 进入全屏：地图搬进全屏层（只挂一张）；退出后回到长卷，年份与选中的人都还在", async () => {
    renderPage("/history?view=map&y=650&p=A000294");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    await screen.findByTestId("map");
    expect(screen.getAllByTestId("map")).toHaveLength(1);
    expect(fs()!.contains(screen.getByTestId("map"))).toBe(true);
    expect(document.querySelector(".history-map")).toBeNull();
    // 人物卡（同一个抽屉）照样打开，在全屏里是右侧浮动卡片
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(document.querySelector(".history-fs-drawer")).not.toBeNull();
    // 长卷其余部分靠页面上的类名藏起来，退出时去掉
    expect(document.querySelector(".history-page")).toHaveClass("history-page--fs");
    fireEvent.click(within(fs()!).getByRole("button", { name: /退出全屏/ }));
    expect(fs()).toBeNull();
    expect(document.querySelector(".history-page")).not.toHaveClass("history-page--fs");
    expect(q().get("view")).toBeNull();
    expect(q().get("y")).toBe("650");
    expect(q().get("p")).toBe("A000294");
    expect(document.querySelector(".history-map")).not.toBeNull();
    expect(document.querySelector(".history-fs-drawer")).toBeNull();
  });

  it("入口：地图右上「全屏」按钮、F 键；输入框里打 F、Ctrl+F 不触发", async () => {
    renderPage("/history");
    await screen.findAllByRole("button", { name: "玄奘" });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "f" });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(q().get("view")).toBeNull();
    fireEvent.keyDown(window, { key: "f" });
    expect(q().get("view")).toBe("map");
    expect(fs()).not.toBeNull();
    fireEvent.click(within(fs()!).getByRole("button", { name: /退出全屏/ }));
    fireEvent.click(await screen.findByRole("button", { name: "全屏地图（F）" }));
    expect(q().get("view")).toBe("map");
  });

  it("Esc：人物卡开着先关卡片，再按一次退出全屏", async () => {
    renderPage("/history?view=map&p=A000294");
    await screen.findByRole("dialog");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q().get("p")).toBeNull();
    expect(q().get("view")).toBe("map");
    // 焦点在找人框（抽屉关闭后会把焦点还给它）：Esc 照样退出；候选列表展开时不退（让它先收起）
    const box = within(fs()!).getByRole("combobox");
    box.setAttribute("aria-expanded", "true");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(q().get("view")).toBe("map");
    box.setAttribute("aria-expanded", "false");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(q().get("view")).toBeNull();
  });

  it("← → 逐年、Shift ±10 年（只在全屏里；导览中方向键仍是换站）", async () => {
    const r = renderPage("/history?y=650");
    await screen.findAllByRole("button", { name: "玄奘" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(q().get("y")).toBe("650"); // 普通版面不变
    r.unmount();

    const r2 = renderPage("/history?view=map&y=650");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(q().get("y")).toBe("651");
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    expect(q().get("y")).toBe("661");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(q().get("y")).toBe("660");
    r2.unmount();

    renderPage("/history?view=map&tour=weishi");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(q().get("s")).toBe("1");
    expect(q().get("y")).toBeNull();
  });

  it("连按方向键（两次按键之间来不及重渲染）不丢步", async () => {
    renderPage("/history?view=map&y=77");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }));
    });
    expect(q().get("y")).toBe("88");
  });

  it("底部时间轴：拖动游标 / 输入年份跳过去，左下卡片列出那年在世的人，点名字打开人物卡", async () => {
    renderPage("/history?view=map");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    const card = () => screen.getByRole("region", { name: "这一年" });
    expect(within(card()).getByText(/拖动下方时间轴/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("slider", { name: "年代时间轴" }), { target: { value: "650" } });
    expect(q().get("y")).toBe("650");
    expect(within(card()).getByText("公元 650 年")).toBeInTheDocument();
    expect(within(card()).getByText("唐")).toBeInTheDocument();
    expect(within(card()).getByText("在世 3 位")).toBeInTheDocument();
    const year = screen.getByRole("spinbutton", { name: "跳到年份" });
    fireEvent.change(year, { target: { value: "660" } });
    fireEvent.keyDown(year, { key: "Enter" });
    expect(q().get("y")).toBe("660");
    fireEvent.click(within(card()).getByRole("button", { name: "窥基" }));
    expect(q().get("p")).toBe("A001019");
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("左上找人：与长卷同一套搜索，选中后打开人物卡", async () => {
    renderPage("/history?view=map");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    const box = within(fs()!).getByRole("combobox");
    fireEvent.change(box, { target: { value: "窥" } });
    fireEvent.click(await screen.findByText(/窥基 · 唐/));
    expect(q().get("p")).toBe("A001019");
  });

  it("播放与倍速：4× 时逐年一拍约 0.11 秒（1× 是 0.45 秒）", async () => {
    renderPage("/history?view=map&y=1430");
    await screen.findByRole("region", { name: "佛教史全屏地图" });
    fireEvent.click(screen.getByRole("radio", { name: "4×" }));
    fireEvent.click(within(fs()!).getByRole("button", { name: "播放年代" }));
    // 1× 走三拍至少 1.35 秒；4× 约 0.34 秒。时限 1.3 秒：整套并行跑时机器忙、4× 也会慢一倍（曾在 0.8 秒时限下偶发超时）
    await waitFor(() => expect(Number(q().get("y"))).toBeGreaterThanOrEqual(1445), { timeout: 1300 });
    fireEvent.click(within(fs()!).getByRole("button", { name: "暂停" }));
  });

  it("手机（≤768px）：概况卡收成底部一行、点开看名单；人物卡改成底部抽屉；时间轴不显示年份输入", async () => {
    const restore = mockMatchMedia((x) => /max-width:\s*768px/.test(x));
    try {
      renderPage("/history?view=map&y=650");
      await screen.findByRole("region", { name: "佛教史全屏地图" });
      const card = screen.getByRole("region", { name: "这一年" });
      expect(within(card).queryByRole("button", { name: "窥基" })).toBeNull();
      expect(screen.queryByRole("spinbutton", { name: "跳到年份" })).toBeNull();
      fireEvent.click(within(card).getByRole("button", { expanded: false }));
      fireEvent.click(within(card).getByRole("button", { name: "窥基" }));
      await screen.findByRole("dialog");
      expect(document.querySelector(".history-fs-drawer.ant-drawer-bottom")).not.toBeNull();
    } finally {
      restore();
    }
  });
});

describe("佛教史全屏长卷（?view=scroll）", () => {
  const loc = () => screen.getByTestId("loc").textContent ?? "";
  const q = () => new URLSearchParams(loc().split("?")[1] ?? "");
  const page = () => document.querySelector(".history-page") as HTMLElement;

  it("工具栏进出：长卷是同一个元素（滚动位置不丢），地图让位，年份还在", async () => {
    renderPage("/history?y=650");
    await screen.findByTestId("map");
    const scroll = document.querySelector(".history-scroll");
    fireEvent.click(screen.getByRole("button", { name: /全屏长卷/ }));
    expect(q().get("view")).toBe("scroll");
    expect(page()).toHaveClass("history-page--scrollfs");
    expect(document.querySelector(".history-scroll")).toBe(scroll);
    expect(screen.queryByTestId("map")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /退出全屏/ }));
    expect(q().get("view")).toBeNull();
    expect(q().get("y")).toBe("650");
    expect(page()).not.toHaveClass("history-page--scrollfs");
    expect(document.querySelector(".history-scroll")).toBe(scroll);
    expect(await screen.findByTestId("map")).toBeInTheDocument();
  });

  it("Esc：先关人物卡，再退出；方向键不改年份（那是全屏地图的）", async () => {
    renderPage("/history?view=scroll&y=650&p=A000294");
    await screen.findByRole("dialog");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(q().get("y")).toBe("650");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q().get("p")).toBeNull();
    expect(q().get("view")).toBe("scroll");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q().get("view")).toBeNull();
  });

  it("有行迹的人：侧栏地图让位后，地图嵌在人物卡里（点一站仍看得到在哪）", async () => {
    renderPage("/history?view=scroll&p=A001719");
    const card = await screen.findByRole("dialog");
    expect(await within(card).findByTestId("map")).toBeInTheDocument();
    expect(screen.getAllByTestId("map")).toHaveLength(1);
  });

  it("导览中打开有行迹的人：卡内地图画他的行迹，不是导览路线", async () => {
    renderPage("/history?view=scroll&tour=weishi&p=A001719");
    const card = await screen.findByRole("dialog");
    expect(await within(await within(card).findByTestId("map")).findByText(/新[興兴]/)).toBeInTheDocument();
  });

  it("全屏长卷里搜大事：就地打开面板，不退出全屏", async () => {
    renderPage("/history?view=scroll");
    await screen.findByText("慧能");
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "静琬" } });
    fireEvent.click(await screen.findByText(/大事 · .*静琬刻石经/));
    expect(q().get("e")).toBeTruthy();
    expect(q().get("view")).toBe("scroll");
    expect(document.querySelector(".history-event-panel")).not.toBeNull();
  });
});

describe("长卷好不好走（2027-01-02：按住拖不动、往下滚是空白、手机首屏只有 4 个人）", () => {
  const q = () => new URLSearchParams((screen.getByTestId("loc").textContent ?? "").split("?")[1] ?? "");
  const scroller = () => document.querySelector(".history-scroll") as HTMLElement;
  const leftOf = (sel: string) => parseFloat((document.querySelector(sel) as HTMLElement).style.left);
  /** jsdom 不排版：给长卷一个 1000×600 的可见区 */
  const sized = () => {
    const w = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    const h = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    return () => {
      w.mockRestore();
      h.mockRestore();
    };
  };

  it("点朝代名：滚到那一朝，不再当成选年份", async () => {
    renderPage();
    await screen.findByRole("button", { name: "玄奘" });
    const scrollTo = Element.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "跳到唐（618–907）" }));
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 24 + 618 * 2.2 }));
    expect(q().get("y")).toBeNull();
  });

  it("眼前没人的泳道：标出往哪边、最近的是谁，点了横着滚过去，不打开人物、不选年份", async () => {
    const restore = sized();
    try {
      renderPage();
      const hint = await screen.findByRole("button", { name: "往右看：玄奘 →" });
      expect(hint.closest(".history-lane-label")?.textContent).toContain("唯识");
      const scrollTo = Element.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
      scrollTo.mockClear();
      fireEvent.click(hint);
      expect((scrollTo.mock.calls[0][0] as ScrollToOptions).left).toBeGreaterThan(800);
      expect(q().toString()).toBe("");
    } finally {
      restore();
    }
  });

  it("分享出去的大事链接（只有 ?e=）：长卷停在那一年", async () => {
    const restore = sized();
    try {
      renderPage("/history?e=huichang");
      await screen.findByRole("button", { name: "玄奘" });
      const scrollTo = Element.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
      const lefts = scrollTo.mock.calls.map((c) => (c[0] as ScrollToOptions).left ?? 0);
      expect(Math.max(...lefts)).toBeCloseTo(24 + 845 * 2.2 - 500, 0);
    } finally {
      restore();
    }
  });

  it("缩放：画面中间的年份不变", async () => {
    const restore = sized();
    try {
      renderPage();
      await screen.findByRole("button", { name: "玄奘" });
      const el = scroller();
      const mid = (px: number) => (el.scrollLeft + 500 - 24) / px;
      el.scrollLeft = 1300;
      const before = mid(2.2);
      fireEvent.click(screen.getByRole("button", { name: "放大" }));
      expect(mid(3.2)).toBeCloseTo(before, 0);
    } finally {
      restore();
    }
  });

  it("手机（≤640px）默认用最小刻度，宽屏不变", async () => {
    renderPage();
    await screen.findByRole("button", { name: "玄奘" });
    const band = '.history-band[title^="跳到唐"]';
    expect(leftOf(band)).toBeCloseTo(24 + 618 * 2.2);
    document.body.innerHTML = "";
    const restore = mockMatchMedia((m) => /max-width:\s*(640|768|1024|1199)px/.test(m));
    try {
      renderPage();
      await screen.findByRole("button", { name: "玄奘" });
      expect(leftOf(band)).toBeCloseTo(24 + 618);
    } finally {
      restore();
    }
  });

  it("导览：「下一站」紧跟在站数后面，不在一整行的最右端", async () => {
    renderPage("/history?tour=weishi");
    const count = await screen.findByText("第 1 / 2 站");
    expect(count.nextElementSibling).toBe(screen.getByRole("button", { name: "下一站" }).parentElement);
  });
});
