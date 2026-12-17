/** 简→繁的词典建表要 100 毫秒上下（手机上几倍），简体、英文读者用不到它，不许在加载时就建。 */
import { describe, expect, it, vi } from "vitest";

const built: string[] = [];
vi.mock("opencc-js", async (importOriginal) => {
  const real = await importOriginal<typeof import("opencc-js")>();
  return {
    ...real,
    Converter: (options: { from: string; to: string }) => {
      built.push(`${options.from}→${options.to}`);
      return real.Converter(options as never);
    },
  };
});

describe("繁简转换的词典用到时才建", () => {
  it("加载、简体界面转换都不建简→繁；繁体界面第一次用到时才建，只建一次", async () => {
    const { localizeHan, localizeTitle } = await import("./hanScript");
    expect(built).not.toContain("cn→tw");
    expect(localizeHan("大方廣佛華嚴經", "zh")).toBe("大方广佛华严经");
    expect(localizeTitle("智旭著", "en")).toBe("智旭著");
    expect(built).not.toContain("cn→tw");
    expect(localizeHan("大方广佛华严经", "zh-Hant")).toBe("大方廣佛華嚴經");
    localizeHan("佛说阿弥陀经", "zh-Hant");
    expect(built.filter((b) => b === "cn→tw")).toHaveLength(1);
  });
});
