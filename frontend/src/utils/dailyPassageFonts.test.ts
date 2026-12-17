/** 首页「今日经句」的单句字体：清单与经句池对得上、文件都在，用的就是那一句的。 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "../data/dailyPassageFonts.json";
import { DAILY_FESTIVALS, DAILY_PASSAGES, passageFontFile } from "./dailyPassage";

const FILES = new Set(readdirSync(resolve(__dirname, "../../public/fonts/daily")));
const RERUN = "经句池改了，要重跑 backend/scripts/build_daily_fonts.py";

describe.each([
  ["轮换池", DAILY_PASSAGES, manifest.daily],
  ["节日池", DAILY_FESTIVALS, manifest.festivals],
] as const)("%s", (_, pool, fonts) => {
  it("一句一条、顺序对齐、原文指纹相同", () => {
    expect(fonts.length, RERUN).toBe(pool.length);
    pool.forEach((p, i) => {
      const src = createHash("sha256").update(`${p.text}\n${p.text_hans}`).digest("hex").slice(0, 8);
      expect(fonts[i].src, `${RERUN}：第 ${i} 条 ${p.text}`).toBe(src);
    });
  });

  it("每句按界面语言取到自己的文件，文件在 public/fonts/daily 里", () => {
    pool.forEach((p, i) => {
      expect(passageFontFile(p, "zh")).toBe(`/fonts/daily/${fonts[i].hans}.woff2`);
      expect(passageFontFile(p, "en")).toBe(`/fonts/daily/${fonts[i].hans}.woff2`);
      expect(passageFontFile(p, "zh-Hant")).toBe(`/fonts/daily/${fonts[i].hant}.woff2`);
      expect(FILES.has(`${fonts[i].hans}.woff2`) && FILES.has(`${fonts[i].hant}.woff2`), p.text).toBe(true);
    });
  });
});

it("不认识的经句（测试里手写的、旧数据）返回 null，由调用方退回宋体", () => {
  expect(passageFontFile({ ...DAILY_PASSAGES[0] }, "zh")).toBeNull();
});
