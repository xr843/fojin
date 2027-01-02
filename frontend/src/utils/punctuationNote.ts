import type { TFunction } from "i18next";

/** 「标点是谁加的」一句话（后端 cbeta_punctuation）。不明、非 CBETA 来源或旧后端副本不带时返回 null，不猜。 */
export function punctuationNote(t: TFunction, code: string | null | undefined): string | null {
  switch (code) {
    case "ai": return t("reader.punctuation.ai");
    case "new": return t("reader.punctuation.new");
    case "original": return t("reader.punctuation.original");
    case "basic": return t("reader.punctuation.basic");
    default: return null;
  }
}
