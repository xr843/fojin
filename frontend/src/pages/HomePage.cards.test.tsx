/** 首页五张功能卡：显示什么就带什么去；每种界面语言各用各的文字；手机上说明也在。 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router";
import i18n from "../i18n";
import enTranslation from "../../public/locales/en/translation.json";
import zhHantTranslation from "../../public/locales/zh-Hant/translation.json";
import { phoneViewport } from "../test/mockMatchMedia";
import { getHomeShowcase } from "../api/client";
import HomePage from "./HomePage";

const SHOWCASE = {
  sources: {
    sources: 667,
    texts: 11648,
    names: ["天台教學辭典"],
    names_i18n: [{ hans: "天台教学辞典", hant: "天台教學辭典", en: "Tiantai Teachings Dictionary" }],
  },
  chat: { questions: ["日莲宗与净土真宗有何差别？"], questions_hant: ["日蓮宗與淨土真宗有何差別？"] },
  dictionary: { terms: [{ term: "菩提", definition: "舊譯為道，新譯為覺", definition_hans: "旧译为道，新译为觉" }] },
  kg: null,
  geo: null,
};

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  const never = () => new Promise<never>(() => {});
  return { ...actual, getStats: vi.fn(never), getFilters: vi.fn(never), getHomeShowcase: vi.fn(async () => SHOWCASE) };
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

const cards = (c: HTMLElement) =>
  [...c.querySelectorAll<HTMLAnchorElement>(".home-feature-card")].map((a) => ({
    href: decodeURIComponent(a.getAttribute("href")!),
    // 段内空格渲染成不可断行的（见 PhraseText），比对时还原
    desc: a.querySelector(".home-feature-desc")!.textContent!.replace(/\u00a0/g, " "),
    text: a.textContent!,
  }));

beforeEach(() => {
  localStorage.clear();
  i18n.addResourceBundle("en", "translation", enTranslation, true, true);
  i18n.addResourceBundle("zh-Hant", "translation", zhHantTranslation, true, true);
});
afterEach(async () => {
  await i18n.changeLanguage("zh");
});

describe("显示什么就带什么去", () => {
  it("简体：问答卡链接里的问题就是卡上那句，辞典卡链接的词头就是卡上那个词", async () => {
    const { container } = renderHome();
    await screen.findByText(/日莲宗与净土真宗/);
    const [chat, , dict, sources] = cards(container);
    expect(chat.href).toBe(`/chat?q=${chat.desc}`);
    expect(dict.href).toBe("/dictionary?q=菩提");
    expect(dict.desc).toBe("菩提 — 旧译为道，新译为觉");
    expect(sources.desc).toContain("天台教学辞典");
  });

  it("繁体：问题、数据源名都是繁体，带去的也是繁体那句", async () => {
    await i18n.changeLanguage("zh-Hant");
    const { container } = renderHome();
    await screen.findByText(/日蓮宗與淨土真宗/);
    const [chat, , dict, sources] = cards(container);
    expect(chat.href).toBe("/chat?q=日蓮宗與淨土真宗有何差別？");
    expect(dict.desc).toBe("菩提 — 舊譯為道，新譯為覺");
    expect(sources.desc).toContain("天台教學辭典");
  });

  it("英文：五张卡没有一个汉字；静态文案写着一个问题、一个词条，点进去就是它们", async () => {
    await i18n.changeLanguage("en");
    const { container } = renderHome();
    await screen.findByText(/Tiantai Teachings Dictionary/);
    const all = cards(container);
    for (const c of all) expect(c.text).not.toMatch(/[一-鿿]/);
    expect(all[0].desc).toMatch(/\?$/);
    expect(all[0].href).toBe(`/chat?q=${all[0].desc}`);
    expect(all[2].desc).toMatch(/^prajñā — /);
    expect(all.slice(1).map((c) => c.href)).toEqual(["/read", "/dictionary?q=prajñā", "/sources", "/history"]);
  });

  it("中文静态文案带着「例如：」，不是一个能直接问的问题，不带 ?q=", async () => {
    vi.mocked(getHomeShowcase).mockRejectedValueOnce(new Error("503"));
    const { container } = renderHome();
    await waitFor(() => expect(getHomeShowcase).toHaveBeenCalled());
    expect(cards(container)[0]).toMatchObject({ href: "/chat", desc: expect.stringContaining("例如") });
  });
});

/** 线上 2026-12-17 的 12 个名字。中文说明只在词与词之间换行，「667 个来源 ·」占掉第一行，名字只有第二行可用。 */
const LIVE_NAMES = [
  "巴利专名辞典", "亚洲典籍图书馆", "BuddhaNexus 平行语料", "Hopkins 藏梵英辞典", "天台教学辞典", "韩国民族文化大百科全书",
  "佛光大辞典数位版", "佛光山电子大藏经", "犍陀罗语辞典", "旭日全球佛教研究网络出版物", "84000 藏传佛典翻译", "Gotama AI 早期佛教AI平台",
];

describe("数据源卡：名字要在一行里放完，不许出现「巴利专名辞典、…」", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(Array.from({ length: 16 }, (_, i) => (i + 0.5) / 16))("随机数 %f", async (r) => {
    vi.spyOn(Math, "random").mockReturnValue(r);
    vi.mocked(getHomeShowcase).mockResolvedValueOnce({
      ...SHOWCASE,
      sources: { ...SHOWCASE.sources, names_i18n: LIVE_NAMES.map((n) => ({ hans: n, hant: n, en: n })) },
    });
    const { container, unmount } = renderHome();
    await waitFor(() => expect(cards(container)[3].desc).toContain("667"));
    const name = cards(container)[3].desc.split(" · ")[1];
    expect(LIVE_NAMES).toContain(name); // 正好一个完整的名字，没有拼第二个
    expect([...name].reduce((w, c) => w + (/[\u3400-\u9fff]/.test(c) ? 1 : 0.55), 0)).toBeLessThanOrEqual(9.5);
    unmount();
  });
});

describe("手机（≤768px）", () => {
  let restore: () => void;
  beforeEach(() => (restore = phoneViewport()));
  afterEach(() => restore());

  it("长卷卡用一行放得下的短说明", async () => {
    const { container } = renderHome();
    await waitFor(() => expect(cards(container)).toHaveLength(5));
    expect(cards(container)[4].desc).toBe("三百位高僧，一轴看尽");
  });

  it("样式表里任何断点都不许再把说明藏掉：链接带着它，藏了读者就不知道会带去什么", () => {
    const css = readFileSync(resolve(__dirname, "../styles/home.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    const hidden = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
      ([, sel, body]) => sel.split(",").some((x) => x.trim().endsWith(".home-feature-desc")) && /display:\s*none/.test(body),
    );
    expect(hidden).toEqual([]);
  });

  it("手机上说明只占一行时，<wbr> 必须一起关掉：nowrap 挡不住它，会折成三四行叠到别的卡上", () => {
    const css = readFileSync(resolve(__dirname, "../styles/home.css"), "utf-8");
    const phone = css.slice(css.indexOf("@media (max-width: 768px)"));
    expect(phone).toMatch(/\.home-feature-desc\s*\{[^}]*white-space:\s*nowrap/);
    expect(phone).toMatch(/\.home-feature-desc wbr\s*\{\s*display:\s*none/);
  });

  it("问答以下各行右侧给小津让位：常见手机一打开它就停在辞典那一行上，原先会盖住释义末尾三四个字", () => {
    const css = readFileSync(resolve(__dirname, "../styles/home.css"), "utf-8");
    const phone = css.slice(css.indexOf("@media (max-width: 768px)"));
    const gap = phone.match(/\.home-feature-card:nth-child\(n \+ 2\) \.home-feature-desc\s*\{\s*margin-right:\s*(\d+)px/);
    expect(Number(gap?.[1])).toBeGreaterThanOrEqual(41); // 小津左缘比说明右缘多进来 39–41px（320–600 宽实测）
  });
});

describe("搜索栏", () => {
  it("只剩输入框和搜索按钮，不再有数据源筛选", () => {
    const { container } = renderHome();
    expect(container.querySelector(".search-combo")!.querySelectorAll("button")).toHaveLength(1);
    expect(container.querySelector(".search-combo-input")).not.toBeNull();
  });
});
