import type { ChatSource } from "../api/client";
import { localizeTitle } from "./hanScript";
import labels from "../data/sameTitleLabels.json";

/**
 * 同名而譯作者不同的典籍，標出「誰譯／誰撰」。
 *
 * 《大般涅槃經》有曇無讖、慧嚴、法顯三個本子，《金剛經疏》之類更多；只寫經名，
 * 讀者對不上手邊的書。對照表由 backend/scripts/export_same_title_labels.py 導出並逐條看過，
 * 只收「同名且譯作者能區分」的書——其餘經名本來就不會混，不加字。
 */
const LABELS: Record<string, string> = labels;
const WORK_RE = /^fojin:cbeta\/([A-Za-z]+\d+[A-Za-z]?)/;

/** 「鸠摩罗什译」；不需要或不知道時為 ""。字形跟隨界面語言，與經名一致。 */
export function versionLabel(urn: string | null | undefined, language: string): string {
  const work = urn?.match(WORK_RE)?.[1];
  const label = work ? LABELS[work] : undefined;
  return label ? localizeTitle(label, language) : "";
}

/** 接在「《經名》· 第 N 卷」後面的那一截，沒有就是空串。 */
export function versionSuffix(urn: string | null | undefined, language: string): string {
  const label = versionLabel(urn, language);
  return label ? ` · ${label}` : "";
}

/** 從這條回答的來源裡找某部書的 urn（引文鏈接只帶 text_id）。 */
export function urnOf(sources: ChatSource[] | null | undefined, textId: number | undefined): string | null | undefined {
  return sources?.find((s) => s.text_id === textId && s.urn)?.urn;
}
