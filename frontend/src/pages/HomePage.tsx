import { useState, useRef, useCallback, useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { Helmet } from "react-helmet-async";
import { useQuery } from "@tanstack/react-query";
import { AutoComplete } from "antd";
import { SearchOutlined, InfoCircleOutlined, CloseOutlined } from "@ant-design/icons";
import { useTranslation } from "react-i18next";
import { AskIcon, DictIcon, HistoryIcon, ReadIcon, SourcesIcon } from "../components/HomeFeatureIcons";
import PhraseText from "../components/PhraseText";
import XiaojinPet from "../components/XiaojinPet";
import HomeRecentReading from "../components/HomeRecentReading";
import HomeDaily from "../components/HomeDaily";
import { getStats, getFilters, getSearchSuggestItems, getHomeShowcase } from "../api/client";
import { askQueryFrom, buildHomeSuggestOptions, itemsFromSuggestResponse, type SuggestGroup } from "./homeSuggest";
import { getLangName } from "../utils/sourceUrls";
import { getReadingHistory } from "../utils/readingHistory";
import { fitSourceNames, isChineseUI, pickHan, questionPool, sourceNamePool } from "./homeShowcase";
import { useAuthStore } from "../stores/authStore";
import { PHONE_VIEWPORT_QUERY, useNarrowViewport } from "../hooks/useNarrowViewport";
import "../styles/home.css"; // mobile-responsive v2.1
import { LangAlternates } from "../seo/LangAlternates";
import { trackWhenReady } from "../analyticsSignals";

const GUEST_TIP_KEY = "fojin.home.guestTipDismissed";

/** 代码点级截断：CBETA 题名偶含扩展 B 区汉字，String.slice 会撕裂代理对。 */
function truncateTitle(title: string, max = 12): string {
  const chars = Array.from(title);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : title;
}

export default function HomePage() {
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();
  const { user } = useAuthStore();
  const [query, setQuery] = useState("");
  // 关闭后记住（以前只存在组件 state 里，回到首页又会冒出来）
  const [tipDismissed, setTipDismissed] = useState(() => {
    try {
      return localStorage.getItem(GUEST_TIP_KEY) === "1";
    } catch {
      return false;
    }
  });
  const dismissTip = () => {
    setTipDismissed(true);
    try {
      localStorage.setItem(GUEST_TIP_KEY, "1");
    } catch {
      /* 隐私模式：本次会话内关闭即可 */
    }
  };
  const inputRef = useRef<HTMLInputElement>(null);
  // 一次性读取，避免每次 render 触碰 localStorage；「最近阅读」栏移除条目时回写这里，
  // 让下方「读经」卡的「继续读《…》」同步变化
  const [recentReading, setRecentReading] = useState(() => getReadingHistory());
  // 手机上「接着读」提到首屏最上方（像 App 首页顶部的「继续阅读」）；电脑上留在搜索框下方原处
  const phone = useNarrowViewport(PHONE_VIEWPORT_QUERY);

  const { data: stats } = useQuery({ queryKey: ["stats"], queryFn: getStats });
  const { data: filters } = useQuery({ queryKey: ["filters"], queryFn: getFilters });

  // Dynamic hero-card content. Best-effort: on error/loading, `showcase` is
  // undefined and each card renders its static `feature_*_desc` fallback.
  const { data: showcase } = useQuery({ queryKey: ["homeShowcase"], queryFn: getHomeShowcase, staleTime: 5 * 60_000 });

  // One random value per pool, fixed once at mount (a lazy initializer is the
  // allowed place for the impure Math.random). So every page load / refresh
  // shows a different pick from each cached pool — the cards feel alive without
  // any extra backend round-trip.
  const [rand] = useState(() => ({ sources: Math.random(), chat: Math.random(), dict: Math.random() }));

  // Pick one item from each cached pool using the per-mount random values, in
  // the UI language (see homeShowcase.ts). `null` → the card's static copy.
  const lang = i18n.language;
  const sc = useMemo(() => {
    const at = (r: number, len: number) => Math.floor(r * len) % Math.max(1, len);
    // Deterministic seeded shuffle. Uses only the passed seed (pure), so the
    // source names come in a fully-random order per load, not an overlapping
    // sliding window. The whole pool goes to fitSourceNames, which takes the
    // first one(s) that fit the card.
    const shuffle = (arr: string[], seed: number): string[] => {
      const a = arr.slice();
      let s = Math.floor(seed * 2 ** 31) || 1;
      const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };
    const questions = questionPool(showcase?.chat, lang);
    const terms = isChineseUI(lang) ? showcase?.dictionary?.terms ?? [] : [];
    const names = sourceNamePool(showcase?.sources, lang);
    return {
      sources: showcase?.sources && names.length
        ? { count: showcase.sources.sources, names: shuffle(names, rand.sources) }
        : null,
      chat: questions.length ? questions[at(rand.chat, questions.length)] : null,
      dict: terms.length ? terms[at(rand.dict, terms.length)] : null,
    };
  }, [showcase, rand, lang]);

  // 搜索联想：复用 SearchPage 已有的 /search/suggest 接口与防抖模式。
  // 后端按 type 排好序，这里分组显示（经名 / 词条 / 热门问题），末尾固定一行「问小津」
  // —— 首页主输入框此前只会搜索，而产品核心是问答（见 homeSuggest.ts）。
  const [acOptions, setAcOptions] = useState<SuggestGroup[]>([]);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const fetchSuggestions = useCallback((value: string) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!value || value.length < 1) {
      setAcOptions([]);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      try {
        const data = await getSearchSuggestItems(value);
        setAcOptions(buildHomeSuggestOptions(itemsFromSuggestResponse(data), value, t));
      } catch {
        // 联想挂了也要留「问小津」这一行 —— 它不依赖后端
        setAcOptions(buildHomeSuggestOptions([], value, t));
      }
    }, 300);
  }, [t]);

  const handleSearch = (q?: string) => {
    const term = (q ?? query).trim();
    if (term) {
      setAcOptions([]);
      navigate(`/search?${new URLSearchParams({ q: term }).toString()}`);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") handleSearch();
  };

  const langAllCount = filters?.languages_all
    ? new Set(filters.languages_all.map(getLangName)).size
    : 0;
  const srcCount = stats?.source_count ?? 0;
  const rawTags = t("home.hot_tags", { returnObjects: true });
  const hotTags: string[] = Array.isArray(rawTags) ? rawTags : [];
  // 热门检索不再单占一行：输入框为空时点开，下拉里列出这几个词
  const hotOptions = hotTags.length
    ? [{ label: t("home.hot_label"), options: hotTags.map((tag) => ({ value: tag, label: tag })) }]
    : [];

  // 五张功能卡与顶部导航一一对应、同顺序：AI 问答 · 读经 · 佛学辞典 · 数据源 · 佛教史
  // （2026-11-03 按 30 天真实使用重排，读经取代经典专题）。核对经文、佛教地理不在导航，
  // 卡片也不放；/verify、/map、/collections 路由仍可直达。导航增减时这里同步改。
  // 卡上写什么，链接就带什么（?q=）。英文界面没有随机内容，但静态文案本身就是一个问题、
  // 一个词条，同样带去；中文静态文案写的是「例如：…」，只在取数失败时出现，不带。
  const lastRead = recentReading[0];
  const english = !isChineseUI(lang);
  const question = sc.chat ?? (english ? t("home.feature_chat_desc") : null);
  const term = sc.dict?.term ?? (english ? t("home.feature_dict_desc").split(" — ")[0] : null);
  const cards = [
    {
      key: "chat",
      to: question ? `/chat?q=${encodeURIComponent(question)}` : "/chat",
      icon: <AskIcon />,
      title: t("home.feature_chat_title"),
      desc: question ?? t("home.feature_chat_desc"),
    },
    {
      // 有本地阅读记录就直达上次读到的卷，否则去 /read
      key: lastRead ? "read_continue" : "read",
      to: lastRead ? `/texts/${lastRead.textId}/read?juan=${lastRead.juan}` : "/read",
      icon: <ReadIcon />,
      title: t("home.feature_read_title"),
      desc: lastRead
        ? t("home.feature_read_continue", { title: truncateTitle(lastRead.title) })
        : t("home.feature_read_desc"),
    },
    {
      key: "dict",
      to: term ? `/dictionary?q=${encodeURIComponent(term)}` : "/dictionary",
      icon: <DictIcon />,
      title: t("home.feature_dict_title"),
      desc: sc.dict
        ? `${sc.dict.term}${sc.dict.definition ? ` — ${pickHan(sc.dict.definition, sc.dict.definition_hans, lang)}` : ""}`
        : t("home.feature_dict_desc"),
    },
    {
      key: "sources",
      to: "/sources",
      icon: <SourcesIcon />,
      title: t("home.feature_sources_title"),
      desc: sc.sources
        ? t("home.sc_sources_names", {
            sources: sc.sources.count.toLocaleString(),
            // 中文说明只在词与词之间换行，「667 个来源 ·」占掉第一行，名字只有第二行可用（平板
            // 一行约 10 个字）；手机整句就一行。英文按空格换行，两行连着用，放得下更长的
            names: fitSourceNames(sc.sources.names, english && !phone ? 14 : 9.5).join(english ? ", " : "、"),
          })
        : t("home.feature_sources_desc"),
    },
    {
      key: "history",
      to: "/history",
      icon: <HistoryIcon />,
      title: t("home.feature_history_title"),
      desc: phone ? t("home.feature_history_desc_short") : t("home.feature_history_desc"),
    },
  ];

  return (
    <div className="home-page">
      <Helmet>
        <title>{t("app.title")}</title>
      </Helmet>
      <LangAlternates path="/" />
      <section className="home-hero">
        {/* 底图由 home.css 按深浅色选（白天 / 月夜），图在 src/assets，由 scripts/build_landscape.py 生成 */}
        <div className="home-hero-bg" aria-hidden="true" />
        {phone && <HomeRecentReading variant="top" initial={recentReading} onChange={setRecentReading} />}
        <h1 className="home-title">
          <span className="home-title-accent">{t("home.title_accent")}</span>{t("home.title_rest")}
        </h1>
        <div className="home-subtitle">{t("app.tagline")}</div>

        {/* 合并搜索栏 */}
        <div className="search-combo">
          <div className="search-combo-bar">
            {/* 左侧原有「全部数据源」筛选，35 天 474 次首页搜索只用过 2 次，2026-12-17 撤下。
                /search?sources= 仍支持，数据源在下方卡片和 /sources。 */}
            <AutoComplete
              className="search-combo-ac"
              options={
                query.trim()
                  ? acOptions.map((g) => ({ label: t(g.label), options: g.options }))
                  : hotOptions
              }
              value={query}
              onChange={setQuery}
              onSearch={fetchSuggestions}
              onSelect={(value: string) => {
                if (!query.trim() && hotTags.includes(value)) {
                  // 空输入框点开下拉里的热门检索词（2026-11-25 由首页一行标签收进下拉）
                  if (typeof umami !== "undefined") umami.track("home_hot_tag", { tag: value });
                }
                const ask = askQueryFrom(value);
                if (ask) {
                  // 用户已按下「问小津」—— 等同于在 /chat 里按回车（send=1 深链契约）
                  setQuery(ask);
                  navigate(`/chat?q=${encodeURIComponent(ask)}&send=1`);
                  return;
                }
                handleSearch(value);
              }}
              popupMatchSelectWidth={320}
              listHeight={300} // 8 个热门词加组头一屏放下，不出滚动条
            >
              <input
                ref={inputRef}
                className="search-combo-input"
                placeholder={phone ? t("home.search_placeholder_short") : t("home.search_placeholder")}
                onKeyDown={handleKeyDown}
                aria-label={t("home.search_label")}
              />
            </AutoComplete>
            <button className="search-combo-btn" onClick={() => handleSearch()}>
              <SearchOutlined /> <span className="search-combo-btn-text">{t("home.search_btn")}</span>
            </button>
          </div>
        </div>

        {/* 今日经句：直接显示当天那一句，点进 /daily */}
        <HomeDaily />

        {/* 最近阅读：有本地阅读记录才出现（对标 CBETA Online 首页「最近操作」） */}
        {!phone && <HomeRecentReading initial={recentReading} onChange={setRecentReading} />}

        <div className="home-stats" role="group" aria-label={t("home.stat_label")}>
          <div className="home-stat-item">
            <div className="home-stat-num">
              {stats ? stats.total_texts.toLocaleString() : "—"}
            </div>
            <div className="home-stat-lbl">{t("home.stat_texts")}</div>
          </div>
          <div className="home-stat-item">
            <div className="home-stat-num">{srcCount || "—"}</div>
            <div className="home-stat-lbl">{t("home.stat_sources")}</div>
          </div>
          <div className="home-stat-item">
            <div className="home-stat-num">{langAllCount || "—"}</div>
            <div className="home-stat-lbl">{t("home.stat_langs")}</div>
          </div>
        </div>

        <div className="home-features">
          {cards.map((c) => (
            <Link
              key={c.key}
              className="home-feature-card"
              to={c.to}
              onClick={() => trackWhenReady("home_card", { card: c.key })}
            >
              {c.icon}
              <div className="home-feature-title">{c.title}</div>
              <PhraseText className="home-feature-desc" text={c.desc} />
            </Link>
          ))}
        </div>

        {!user && !tipDismissed && (
          <div className="home-tip">
            <InfoCircleOutlined style={{ marginRight: 6, flexShrink: 0 }} />
            <span>
              {t("home.guest_tip.before")}
              <Link to="/login" style={{ textDecoration: "underline" }}>
                {t("home.guest_tip.login")}
              </Link>
              {t("home.guest_tip.after")}
            </span>
            <button type="button" className="home-tip-close" onClick={dismissTip} aria-label={t("home.guest_tip.dismiss")}>
              <CloseOutlined />
            </button>
          </div>
        )}

        <div className="home-trust">
          {t("home.trust")} ·{" "}
          <Link className="home-trust-link" to="/sources">{t("home.trust_link")}</Link>
        </div>

      </section>

      {/* 小津：默认右下角，可拖到任意位置（位置记在 localStorage）。
          position:fixed，不参与 hero 的定高布局；意见反馈入口在它气泡底部。 */}
      <XiaojinPet />
    </div>
  );
}
