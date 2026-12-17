import type { HomeShowcase } from "../api/client";
import { scriptForLanguage } from "../utils/hanLocale";

/**
 * 首页功能卡预览文字的小工具（纯函数，便于测试）。
 *
 * 三种界面语言各用各的文字：简体、繁体取后端转好的对应字段（首页不加载 OpenCC），
 * 英文界面不显示中文问题与释义，改用英文静态文案（本身就是一个问题、一个词条）。后端字段缺失（滚动部署、旧缓存）时，
 * 中文界面退回原字段，英文界面返回空、由调用方用静态文案。
 */

export const isChineseUI = (language: string): boolean => language.startsWith("zh");

/** 热门问题池。繁简两个数组下标对齐，同一个随机下标取到的是同一句。 */
export function questionPool(chat: HomeShowcase["chat"] | undefined, language: string): string[] {
  if (!chat || !isChineseUI(language)) return [];
  if (scriptForLanguage(language) === "traditional") return chat.questions_hant ?? chat.questions;
  return chat.questions;
}

/** 数据源名池。库里的中文名本身繁简混杂，所以简体界面也要取转好的那份。 */
export function sourceNamePool(sources: HomeShowcase["sources"] | undefined, language: string): string[] {
  if (!sources) return [];
  const names = sources.names_i18n;
  if (!isChineseUI(language)) return names?.map((n) => n.en) ?? [];
  if (!names) return sources.names ?? [];
  return names.map((n) => (scriptForLanguage(language) === "traditional" ? n.hant : n.hans));
}

/** 简体界面用后端转好的简体版，繁体界面用原文；简体版缺失（旧缓存）时回退原文。 */
export function pickHan(original: string, hans: string | null | undefined, language: string): string {
  if (scriptForLanguage(language) === "traditional") return original;
  return hans || original;
}

/**
 * 静态文案能带去的 ?q=。英文界面没有随机内容，文案本身就是一个问题，或「词条 — 释义」；
 * 中文文案写的是「例如：…」，只在取数失败时出现，不带——英文文案没加载到、退回中文时同理。
 */
export function staticQuery(text: string, language: string): string | null {
  return isChineseUI(language) || /[\u3400-\u9fff]/.test(text) ? null : text.split(" — ")[0];
}

/** 估算显示宽度：CJK/全角按 1，其余（拉丁字母、数字、空格）按约半格。 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[⺀-鿿豈-﫿＀-￯]/.test(ch) ? 1 : 0.55;
  return w;
}

/**
 * 数据源卡：从打乱的名字里依次取，总宽不超过 budget（「667 个来源 ·」之外还放得下多少字），
 * 至少保留一个。此前固定取 3 个，经常在第二行中途被省略号切断成「8400…」。
 * 打头的名字自己就超宽时跳过，先用后面放得下的；全都放不下才给第一个，由样式截断。
 */
export function fitSourceNames(names: string[], budget: number): string[] {
  const start = Math.max(0, names.findIndex((n) => displayWidth(n) <= budget));
  const out: string[] = [];
  let used = 0;
  for (const n of names.slice(start)) {
    const w = displayWidth(n) + (out.length ? 1 : 0); // 「、」
    if (out.length && used + w > budget) break;
    out.push(n);
    used += w;
  }
  return out;
}
