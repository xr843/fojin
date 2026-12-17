import { useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { festivalName, passageFontFile, passageInScript, pickDaily, quotePassage, splitClauses } from "../utils/dailyPassage";
import { trackWhenReady } from "../analyticsSignals";

/**
 * 首页「今日经句」：直接显示当天那一句（北京时间零点换），点进 /daily 看白话、做分享图、读原文。
 * 原先只是热门检索行里的一个小按钮，读者看着像检索词、不点开就看不到经句（2026-11-25 用户反馈）。
 * 不引 hanScript（OpenCC 会进首屏），繁简靠池里预先算好的字段。
 */
export default function HomeDaily() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [{ passage, festival }] = useState(() => pickDaily(new Date()));
  const { text, title } = passageInScript(passage, lang);
  const quoted = quotePassage(text, lang);
  // 佛教节日当天，标签换成节日名（如「观世音菩萨圣诞」），读者一眼知道今天为何是这一句
  const label = festivalName(festival, lang) ?? t("daily.home_tag");

  // 只下这一句的字体（几 KB）。font-display: block：文件小、和脚本前后脚就到，短暂留白
  // 好过先用宋体写一遍再换成毛笔；真超过 3 秒没到，浏览器自己会先用宋体顶上。
  const fontFile = passageFontFile(passage, lang);
  const family = fontFile && `FoJin Passage ${fontFile.slice(-16, -6)}`;

  return (
    <>
      {fontFile && (
        <style>{`@font-face{font-family:"${family}";src:url("${fontFile}") format("woff2");font-display:block}`}</style>
      )}
      <Link to="/daily" className="home-daily" aria-label={`${label}：${quoted} ——《${title}》`} onClick={() => trackWhenReady("home_daily")}>
        <span className={festival ? "home-daily-label home-daily-label--festival" : "home-daily-label"}>{label}</span>
        <span className="home-daily-text" lang="zh" style={{ fontFamily: `${family ? `"${family}", ` : ""}"Noto Serif SC", serif` }}>
          {splitClauses(quoted).map((c, i) => (
            <span key={i} className="home-daily-clause">
              {c}
            </span>
          ))}
        </span>
        <span className="home-daily-source">——《{title}》</span>
      </Link>
    </>
  );
}
