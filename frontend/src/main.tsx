// MUST be imported before any antd usage. antd v5's static methods
// (message.*, notification.*, Modal.confirm/info/...) internally rely on the
// legacy ReactDOM.render, which React 19 removed — so on React 19 they
// silently do nothing: no toast, no confirm dialog. This patch calls antd's
// unstableSetRender to bridge them to React 19's createRoot. Without it,
// registration feedback, logout confirmation, and ~80 other feedback call
// sites across the app render nothing. See the react group bump (165f3f2,
// 2026-07-03) that introduced React 19.
import "@ant-design/v5-patch-for-react-19";
import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router";
import { HelmetProvider } from "react-helmet-async";
import App from "./App";
import i18n, { currentUILang } from "./i18n";
import "./styles/global.css";
import "./umami";
import { installAnalyticsSignals } from "./analyticsSignals";
import { dropServerCanonical } from "./seo/dropServerCanonical";
import { toSeoLang } from "./seo/langUrl";
import { installSwUpdateHandling } from "./utils/swUpdate";
import { installPwaInstallCapture } from "./utils/pwaInstall";
import { installHumanPresence } from "./utils/humanPresence";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000,
      retry: 1,
    },
  },
});

dropServerCanonical(window.location.pathname, toSeoLang(currentUILang(i18n)));
installSwUpdateHandling();
// 要在任何点击之前装好：站内点「问小津」靠这次点击证明是真人（见 utils/humanPresence.ts）
installHumanPresence();
// beforeinstallprompt 可能早于 React 挂载就发出，先存下来（见 utils/pwaInstall.ts）
installPwaInstallCapture();
installAnalyticsSignals();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HelmetProvider>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </HelmetProvider>
  </React.StrictMode>
);
