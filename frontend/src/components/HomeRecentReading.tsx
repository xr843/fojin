import { useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { CloseOutlined } from "@ant-design/icons";
import { clearHomeRecent, homeRecentEntries, removeReading, type ReadingEntry } from "../utils/readingHistory";
import { trackWhenReady } from "../analyticsSignals";

export const HOME_RECENT_MAX = 3;

/**
 * 首页「接着读」：一行文字链接，最多 3 部（《经名》第 N 卷），借鉴 CBETA Online 首页的「最近操作」。
 * 2026-11-25 由五张卡片改成一行：卡片是搜索框下最占地方的一块，而 30 天里只有约 1.5% 的首页访客点它。
 * 记录只存在本浏览器（localStorage），未登录也能用；每条有个小 ×（共用电脑时清掉），桌面悬停才显示。
 * variant="top"：手机首页把它提到首屏最上方（2026-11-29 第三期），样式见 home.css 的 .home-recent--top。
 *
 * 2026-12-02 读者反馈「想关掉，但不是每次都能关上」（录屏）：点 × 删掉一部后整行立刻重排、居中，
 * 下一部的经名正好滑到鼠标下，再点一下就进了阅读页；删掉的位置还会被更早的记录补上。改为：
 * - 删掉的那条原地留一个淡色「已移除」占位，鼠标离开这一行才收拢、补位——鼠标下不会换成别的链接；
 * - 行尾加「清空」：首页不再显示到目前为止的记录（之后再读的经照常出现），不删阅读页记住的位置。
 */
export default function HomeRecentReading({
  initial,
  onChange,
  variant = "inline",
}: {
  initial: ReadingEntry[];
  onChange?: (entries: ReadingEntry[]) => void;
  variant?: "inline" | "top";
}) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState(() => homeRecentEntries(initial).slice(0, HOME_RECENT_MAX));
  // 已点 × 但还没收拢的（textId）：原地占位，鼠标离开整行时才真正从列表里拿掉
  const [pending, setPending] = useState<ReadonlySet<number>>(() => new Set());
  const [rest, setRest] = useState<ReadingEntry[] | null>(null);

  if (entries.length === 0) return null;

  const remove = (textId: number) => {
    const after = removeReading(textId);
    setRest(after);
    setPending((p) => new Set(p).add(textId));
    onChange?.(after);
    trackWhenReady("home_recent_remove");
  };

  const collapse = () => {
    if (pending.size === 0 || !rest) return;
    setEntries(homeRecentEntries(rest).slice(0, HOME_RECENT_MAX));
    setPending(new Set());
  };

  const clearAll = () => {
    clearHomeRecent();
    setEntries([]);
    trackWhenReady("home_recent_clear");
  };

  return (
    <section
      className={variant === "top" ? "home-recent home-recent--top" : "home-recent"}
      aria-label={t("home.recent_reading")}
      onMouseLeave={collapse}
    >
      <span className="home-recent-label">{t("home.continue_reading")}</span>
      <ul className="home-recent-list">
        {entries.map((e) =>
          pending.has(e.textId) ? (
            <li key={e.textId} className="home-recent-item home-recent-item--removed" aria-live="polite">
              <span className="home-recent-open" aria-hidden>
                <span className="home-recent-title">《{e.title}》</span>
              </span>
              <span className="home-recent-removed-note">{t("home.recent_removed")}</span>
            </li>
          ) : (
            <li key={e.textId} className="home-recent-item">
              <Link
                to={`/texts/${e.textId}/read?juan=${e.juan}`}
                className="home-recent-open"
                title={`《${e.title}》${t("home.juan_n", { n: e.juan })}`}
                onClick={() => trackWhenReady("home_recent_read")}
              >
                <span className="home-recent-title">《{e.title}》</span>
                <span className="home-recent-meta">{t("home.juan_n", { n: e.juan })}</span>
              </Link>
              <button
                type="button"
                className="home-recent-del"
                aria-label={t("home.recent_remove", { title: e.title })}
                title={t("home.recent_remove", { title: e.title })}
                onClick={() => remove(e.textId)}
              >
                <CloseOutlined />
              </button>
            </li>
          ),
        )}
      </ul>
      <button type="button" className="home-recent-clear" title={t("home.recent_clear_tip")} onClick={clearAll}>
        {t("home.recent_clear")}
      </button>
    </section>
  );
}
