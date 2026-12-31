import { lazy, Suspense } from "react";
import { Routes, Route } from "react-router";
import { ConfigProvider, Spin } from "antd";
import { useTranslation } from "react-i18next";
import { useApplyTheme } from "./hooks/useTheme";
import { buildAntdTheme } from "./theme/antdTheme";
import zhCN from "antd/locale/zh_CN";
import enUS from "antd/locale/en_US";
import jaJP from "antd/locale/ja_JP";
import koKR from "antd/locale/ko_KR";
import thTH from "antd/locale/th_TH";
import viVN from "antd/locale/vi_VN";
import Layout from "./components/Layout";
import ErrorBoundary from "./components/ErrorBoundary";
import RouteErrorBoundary from "./components/RouteErrorBoundary";
import ProtectedRoute from "./components/ProtectedRoute";
import RedirectKeepingSearch from "./components/RedirectKeepingSearch";

const antdLocales: Record<string, typeof zhCN> = { zh: zhCN, en: enUS, ja: jaJP, ko: koKR, th: thTH, vi: viVN };
import HomePage from "./pages/HomePage";
const SearchPage = lazy(() => import("./pages/SearchPage"));
const TextDetailPage = lazy(() => import("./pages/TextDetailPage"));
const TextReaderRoute = lazy(() => import("./pages/TextReaderRoute"));

const SourcesPage = lazy(() => import("./pages/SourcesPage"));
const LoginPage = lazy(() => import("./pages/LoginPage"));
const ResetPasswordPage = lazy(() => import("./pages/ResetPasswordPage"));
const ProfilePage = lazy(() => import("./pages/ProfilePage"));
const ParallelReaderPage = lazy(() => import("./pages/ParallelReaderPage"));
const KnowledgeGraphPage = lazy(() => import("./pages/KnowledgeGraphPage"));
const HistoryPage = lazy(() => import("./pages/HistoryPage"));
const PersonPage = lazy(() => import("./pages/PersonPage"));
const ChatPage = lazy(() => import("./pages/ChatPage"));
const ResearchPage = lazy(() => import("./pages/ResearchPage"));
const DictionaryPage = lazy(() => import("./pages/DictionaryPage"));
const VerifyPage = lazy(() => import("./pages/VerifyPage"));
const TransparencyPage = lazy(() => import("./pages/TransparencyPage"));
const PrivacyPage = lazy(() => import("./pages/PrivacyPage"));
const SutraLandingPage = lazy(() => import("./pages/SutraLandingPage"));
const WorkDetailPage = lazy(() => import("./pages/WorkDetailPage"));
const CollectionsPage = lazy(() => import("./pages/CollectionsPage"));
const ReadPage = lazy(() => import("./pages/ReadPage"));
const ReadAloudPage = lazy(() => import("./pages/ReadAloudPage"));
const CrossCanonPage = lazy(() => import("./pages/CrossCanonPage"));
const AdminDashboardPage = lazy(() => import("./pages/AdminDashboardPage"));
const DailyPage = lazy(() => import("./pages/DailyPage"));
const AdminAnswerQualityPage = lazy(() => import("./pages/AdminAnswerQualityPage"));
const AdminUsersPage = lazy(() => import("./pages/AdminUsersPage"));
const AdminInboxPage = lazy(() => import("./pages/AdminInboxPage"));
const AdminAuditLogPage = lazy(() => import("./pages/AdminAuditLogPage"));
const AdminAlignmentPage = lazy(() => import("./pages/AdminAlignmentPage"));
const NotFoundPage = lazy(() => import("./pages/NotFoundPage"));
const TimelinePage = lazy(() => import("./pages/TimelinePage"));
const DashboardPage = lazy(() => import("./pages/DashboardPage"));
const KGMapPage = lazy(() => import("./pages/KGMapPage"));
const ActivityFeedPage = lazy(() => import("./pages/ActivityFeedPage"));
const SharedQAPage = lazy(() => import("./pages/SharedQAPage"));

function Loading() {
  return (
    <div style={{ textAlign: "center", padding: 80 }}>
      <Spin size="large" />
    </div>
  );
}

function App() {
  const { i18n } = useTranslation();
  const antLocale = antdLocales[i18n.language] || zhCN;
  const effective = useApplyTheme();
  return (
    <ConfigProvider locale={antLocale} theme={buildAntdTheme(effective === "dark")}>
      <ErrorBoundary>
        <Suspense fallback={<Loading />}>
          <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<HomePage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/texts/:id" element={<TextDetailPage />} />
            <Route path="/texts/:id/read" element={<TextReaderRoute />} />
            <Route path="/sources" element={<SourcesPage />} />
            <Route path="/read-aloud" element={<ReadAloudPage />} />
            <Route path="/read" element={<ReadPage />} />
            <Route path="/collections" element={<CollectionsPage />} />
            <Route path="/daily" element={<DailyPage />} />
            <Route path="/collections/:collectionId" element={<CollectionsPage />} />
            <Route path="/cross-canon" element={<CrossCanonPage />} />
            {/* /topics 已并入 /collections（nginx 对爬虫做 301）；这条兜站内旧链接与 PWA 旧壳。 */}
            <Route path="/topics" element={<RedirectKeepingSearch to="/collections" />} />
            <Route path="/sutras/:slug" element={<SutraLandingPage />} />
            <Route path="/works/:slug" element={<RouteErrorBoundary><WorkDetailPage /></RouteErrorBoundary>} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/dictionary" element={<DictionaryPage />} />
            <Route path="/verify" element={<RouteErrorBoundary><VerifyPage /></RouteErrorBoundary>} />
            <Route path="/transparency" element={<RouteErrorBoundary><TransparencyPage /></RouteErrorBoundary>} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/chat" element={<RouteErrorBoundary><ChatPage /></RouteErrorBoundary>} />
            <Route path="/research" element={<RouteErrorBoundary><ResearchPage /></RouteErrorBoundary>} />
            <Route path="/share/qa/:id" element={<RouteErrorBoundary><SharedQAPage /></RouteErrorBoundary>} />
            <Route element={<ProtectedRoute />}>
              <Route path="/profile" element={<ProfilePage />} />
            </Route>
            <Route element={<ProtectedRoute requiredRole="admin" />}>
              <Route path="/admin" element={<AdminDashboardPage />} />
              <Route path="/admin/answer-quality" element={<AdminAnswerQualityPage />} />
              <Route path="/admin/users" element={<AdminUsersPage />} />
              <Route path="/admin/inbox" element={<AdminInboxPage />} />
              <Route path="/admin/suggestions" element={<AdminInboxPage />} />
              <Route path="/admin/annotations" element={<AdminInboxPage />} />
              <Route path="/admin/feedbacks" element={<AdminInboxPage />} />
              <Route path="/admin/audit-log" element={<AdminAuditLogPage />} />
              <Route path="/admin/alignment" element={<AdminAlignmentPage />} />
              <Route path="/admin/alignment/review" element={<AdminAlignmentPage />} />
            </Route>
            <Route path="/parallel/:textId" element={<ParallelReaderPage />} />
            <Route path="/history" element={<RouteErrorBoundary><HistoryPage /></RouteErrorBoundary>} />
            <Route path="/kg" element={<RouteErrorBoundary><KnowledgeGraphPage /></RouteErrorBoundary>} />
            <Route path="/person/:id" element={<RouteErrorBoundary><PersonPage /></RouteErrorBoundary>} />
            {/* /exports 暂不对外公开 — 见 Layout.tsx 导航项注释与 ENABLE_OPEN_DATA_EXPORTS */}
            <Route path="/timeline" element={<TimelinePage />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/map" element={<RouteErrorBoundary><KGMapPage /></RouteErrorBoundary>} />
            <Route path="/activity" element={<ActivityFeedPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
          </Routes>
        </Suspense>
      </ErrorBoundary>
    </ConfigProvider>
  );
}

export default App;
