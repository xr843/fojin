import { useEffect } from "react";
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { HomeOutlined, UserOutlined } from "@ant-design/icons";
import { AskIcon, ReadIcon } from "./HomeFeatureIcons";
import { useAuthStore } from "../stores/authStore";
import { PHONE_VIEWPORT_QUERY, useNarrowViewport } from "../hooks/useNarrowViewport";
import { trackWhenReady } from "../analyticsSignals";
import { activeBottomTab, bottomTabsHidden, type BottomTabKey } from "./bottomTabs";
import "../styles/bottom-tabs.css";

/** <html> 上的标记：页面上其他贴底浮动的东西（小津、问小津浮钮、回到顶部、播放条…）据此让出 Tab 的高度。 */
export const BOTTOM_TABS_CLASS = "fj-has-bottom-tabs";

/**
 * 手机（≤768px）全局底部 Tab：首页 · 读经 · 问答 · 我的。桌面不渲染任何东西。
 * 「我的」：已登录去个人中心；未登录去登录页，并记下登录后回到个人中心（ProtectedRoute 同一个键）。
 * 除了固定在底部的那一条，还在页面流的最末尾放一块等高空白，页脚和最后一段内容不会被它盖住。
 */
export default function BottomTabBar() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const user = useAuthStore((s) => s.user);
  const phone = useNarrowViewport(PHONE_VIEWPORT_QUERY);
  const show = phone && !bottomTabsHidden(pathname);

  useEffect(() => {
    if (!show) return;
    const root = document.documentElement;
    root.classList.add(BOTTOM_TABS_CLASS);
    return () => root.classList.remove(BOTTOM_TABS_CLASS);
  }, [show]);

  if (!show) return null;

  const active = activeBottomTab(pathname);
  const tabs: Array<{ key: BottomTabKey; to: string; icon: React.ReactNode; label: string; onClick?: () => void }> = [
    { key: "home", to: "/", icon: <HomeOutlined />, label: t("nav.tab_home") },
    { key: "read", to: "/read", icon: <ReadIcon nav />, label: t("nav.read") },
    { key: "chat", to: "/chat", icon: <AskIcon nav />, label: t("nav.tab_chat") },
    {
      key: "me",
      to: user ? "/profile" : "/login",
      icon: <UserOutlined />,
      label: t("nav.tab_me"),
      onClick: user
        ? undefined
        : () => {
            try {
              sessionStorage.setItem("fojin.login.returnTo", "/profile");
            } catch {
              /* 隐私模式：登录后回首页，也能用 */
            }
          },
    },
  ];

  return (
    <>
      <div className="bottom-tabs-spacer" aria-hidden="true" />
      <nav className="bottom-tabs" aria-label={t("nav.tabs_label")}>
        {tabs.map((tab) => (
          <Link
            key={tab.key}
            to={tab.to}
            className={tab.key === active ? "bottom-tab is-active" : "bottom-tab"}
            aria-current={tab.key === active ? "page" : undefined}
            onClick={() => {
              tab.onClick?.();
              trackWhenReady("bottom_tab", { tab: tab.key });
            }}
          >
            <span className="bottom-tab-icon" aria-hidden="true">{tab.icon}</span>
            <span className="bottom-tab-label">{tab.label}</span>
          </Link>
        ))}
      </nav>
    </>
  );
}
