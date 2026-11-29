import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { CloseOutlined } from "@ant-design/icons";
import { PHONE_VIEWPORT_QUERY, useNarrowViewport } from "../hooks/useNarrowViewport";
import { isUpdateReady, onUpdateReady } from "../utils/swUpdate";
import {
  clearDeferredPrompt,
  countVisit,
  dismissedRecently,
  getDeferredPrompt,
  installBannerPlatform,
  isIosSafari,
  isStandalone,
  onInstallPromptChange,
  rememberDismiss,
} from "../utils/pwaInstall";
import { trackWhenReady } from "../analyticsSignals";
import { bottomTabsHidden } from "./bottomTabs";
import "../styles/install-banner.css";

/**
 * 手机上「添加到桌面」的小横条（判断见 utils/pwaInstall.ts）。
 * 放在顶栏下方、跟着页面流走，不浮在底部：底部已有 Tab、小津、「佛津已更新」提示，再叠一条必然互相遮挡。
 * 「佛津已更新」出现时先让它说完，本条不出现，一次只给读者一个提示。
 * 阅读页与问答页不出现（那里要的是正文与输入框的每一行）。
 */
export default function InstallBanner() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const phone = useNarrowViewport(PHONE_VIEWPORT_QUERY);
  const [visits] = useState(() => countVisit());
  const [dismissed, setDismissed] = useState(() => dismissedRecently(Date.now()));
  const hasPrompt = useSyncExternalStore(onInstallPromptChange, () => getDeferredPrompt() !== null);
  const updateReady = useSyncExternalStore(onUpdateReady, isUpdateReady);

  const platform =
    phone && !updateReady && !bottomTabsHidden(pathname)
      ? installBannerPlatform({
          standalone: isStandalone(),
          visits,
          dismissed,
          hasPrompt,
          iosSafari: isIosSafari(navigator.userAgent, navigator.maxTouchPoints ?? 0),
        })
      : null;

  const shownRef = useRef(false);
  useEffect(() => {
    if (!platform || shownRef.current) return;
    shownRef.current = true;
    trackWhenReady("install_banner_show", { platform });
  }, [platform]);

  if (!platform) return null;

  const dismiss = () => {
    rememberDismiss(Date.now());
    setDismissed(true);
    trackWhenReady("install_banner_dismiss", { platform });
  };

  const install = async () => {
    const prompt = getDeferredPrompt();
    trackWhenReady("install_banner_click", { platform });
    if (!prompt) return;
    clearDeferredPrompt(); // prompt() 只能调一次
    try {
      await prompt.prompt();
      const { outcome } = await prompt.userChoice;
      trackWhenReady("install_banner_outcome", { outcome });
      // 在系统对话框里点了「取消」也算关过：30 天内不再问
      if (outcome !== "accepted") rememberDismiss(Date.now());
    } catch {
      /* 浏览器拒绝弹出：横条已经收起，不再打扰 */
    }
  };

  return (
    <div className="install-banner" role="region" aria-label={t("install.label")}>
      <img className="install-banner-icon" src="/icons/icon-192.png" alt="" width={28} height={28} />
      <span className="install-banner-text">{platform === "android" ? t("install.android_text") : t("install.ios_text")}</span>
      {platform === "android" && (
        <button type="button" className="install-banner-add" onClick={() => void install()}>
          {t("install.android_btn")}
        </button>
      )}
      <button type="button" className="install-banner-close" aria-label={t("install.dismiss")} onClick={dismiss}>
        <CloseOutlined />
      </button>
    </div>
  );
}
