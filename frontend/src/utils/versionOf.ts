import labels from "../data/sameTitleLabels.json";

const LABELS: Record<string, string> = labels;
const WORK_RE = /^fojin:cbeta\/([A-Za-z]+\d+[A-Za-z]?)/;

/**
 * 同名而譯作者不同的典籍，查出「誰譯／誰撰」（語料原字，繁體）；不需要或不知道時為 ""。
 *
 * 《大般涅槃經》有曇無讖、慧嚴、法顯三個本子，《金剛經疏》之類更多；只寫經名，讀者對不上
 * 手邊的書。對照表由 backend/scripts/export_same_title_labels.py 導出並逐條看過，
 * 只收「同名且譯作者能區分」的書——其餘經名本來就不會混，不加字。
 *
 * 單獨成檔：分享頁的經名照語料原字顯示，用不到繁簡轉換，不該為此多載 1.2 MB 的字典。
 */
export function versionOf(urn: string | null | undefined): string {
  const work = urn?.match(WORK_RE)?.[1];
  return (work && LABELS[work]) || "";
}

/** 接在「《經名》第 N 卷」後面的那一截（語料原字），沒有就是空串。 */
export function rawVersionSuffix(urn: string | null | undefined): string {
  const version = versionOf(urn);
  return version ? ` · ${version}` : "";
}
