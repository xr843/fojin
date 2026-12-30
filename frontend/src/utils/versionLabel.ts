import type { ChatSource } from "../api/client";
import { scriptForLanguage } from "./hanLocale";
import { localizeTitle } from "./hanScript";
import { rawVersionSuffix } from "./versionOf";

/** 「 · 鸠摩罗什译」，字形跟隨界面語言。繁體界面原樣用語料的字：再轉一遍會把「仁岳」改成「仁嶽」。 */
export function versionSuffix(urn: string | null | undefined, language: string): string {
  const suffix = rawVersionSuffix(urn);
  return scriptForLanguage(language) === "traditional" ? suffix : localizeTitle(suffix, language);
}

/** 從這條回答的來源裡找某部書的 urn（引文鏈接只帶 text_id）。 */
export function urnOf(sources: ChatSource[] | null | undefined, textId: number | undefined): string | null | undefined {
  return sources?.find((s) => s.text_id === textId && s.urn)?.urn;
}
