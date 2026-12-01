import { TIMELINE_END, TIMELINE_START } from "../../data/historyDynasties";

/** 放不下全名时的简称（只给名字长、年代短的朝代） */
export const BAND_SHORT: Record<string, string> = { 五代十國: "五代" }; // i18n-exempt — 朝代简称，显示时经 localizeHan
/** 色带字号 11px：汉字约 11px 宽、西文约 6.5px，左右各留 1px（实测 11px 两字恰在 24px 宽色带里完整显示） */
const textPx = (s: string) => [...s].reduce((w, c) => w + (/[\u3000-\u9fff\uf900-\ufaff]/.test(c) ? 11 : 6.5), 2);
/**
 * 色带上写什么：按色带的实际像素宽度判断（原来按年数判断，宽屏上五代十国 53 年只有约 45px，「國」被切掉）。
 * 放得下全名写全名；放得下简称写简称；都放不下返回 null（只留色块，名字在悬停提示里）。
 * trackPx 未知（尚未量到宽度）时退回按年数：phone 不足 150 年、宽屏不足 30 年不写。
 */
export function bandLabel(name: string, years: number, trackPx: number, phone: boolean): string | null {
  if (trackPx <= 0) return years < (phone ? 150 : 30) ? null : name;
  const px = (years / (TIMELINE_END - TIMELINE_START)) * trackPx;
  if (textPx(name) <= px) return name;
  const short = BAND_SHORT[name];
  if (short && textPx(short) <= px) return short;
  return null;
}
