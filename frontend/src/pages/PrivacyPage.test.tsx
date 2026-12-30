import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { HelmetProvider } from "react-helmet-async";
import i18n from "../i18n";
import PrivacyPage, { type PrivacyContent } from "./PrivacyPage";
import zh from "../content/privacyLocales/zh.json";
import zhHant from "../content/privacyLocales/zh-Hant.json";
import en from "../content/privacyLocales/en.json";

const renderPage = () =>
  render(
    <HelmetProvider>
      <MemoryRouter>
        <PrivacyPage />
      </MemoryRouter>
    </HelmetProvider>,
  );

/** 各语言版本的结构：段落数、条目数，以及正文里出现的数字（期限）。 */
const shape = (c: PrivacyContent) =>
  c.sections.map((s) => ({
    id: s.id,
    items: s.items?.length ?? 0,
    paragraphs: s.paragraphs?.length ?? 0,
    warning: !!s.warning,
    numbers: (JSON.stringify([s.items, s.paragraphs]).match(/\d+/g) ?? []).filter((n) => !["1", "2027", "7"].includes(n)).sort(),
  }));

describe("PrivacyPage", () => {
  afterEach(() => i18n.changeLanguage("zh"));

  it("says the same thing in every language, including every retention period", () => {
    expect(shape(zhHant)).toEqual(shape(zh));
    expect(shape(en)).toEqual(shape(zh));
  });

  it("names every outside service that receives a question", () => {
    renderPage();
    for (const name of [/DeepSeek：/, /SiliconFlow/, /阿里云百炼/]) expect(screen.getByText(name)).toBeInTheDocument();
  });

  it("turns {email} into a mail link", () => {
    const { container } = renderPage();
    expect(screen.getAllByRole("link", { name: "contact@fojin.app" })[0]).toHaveAttribute("href", "mailto:contact@fojin.app");
    expect(container.textContent).not.toContain("{email}");
  });

  it("follows the interface language", async () => {
    i18n.addResourceBundle("en", "translation", { "footer.privacy": "Privacy" }); // no network in tests
    await i18n.changeLanguage("en");
    renderPage();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Privacy");
  });
});
