import { useState, useRef, useCallback, useMemo, useEffect, useSyncExternalStore, lazy, Suspense, memo, type ReactNode } from "react";
import { useNavigate, useSearchParams, Link } from "react-router";
import { Helmet } from "react-helmet-async";
import { useTranslation } from "react-i18next";
import { Input, Button, message, Alert, Tooltip, Modal, Tag, Spin, Dropdown } from "antd";
import type { InputRef } from "antd";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import { MARKDOWN_REMARK_PLUGINS } from "../utils/markdownPlugins";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { CITATION_URL_SCHEME, injectCitationLinks, parseCitationHref } from "../utils/citationLinks";
import { localizeTitle } from "../utils/hanScript";
import { versionSuffix } from "../utils/versionLabel";
import ChatRelatedTerms from "../components/ChatRelatedTerms";
import { fetchSessionMessagesWithRetry, sessionLoadFailureKind } from "../utils/sessionLoad";
import { mergeFreshIntoCopy, readSessionCopy, removeSessionCopy, saveSessionCopy, type SessionCopy } from "../utils/sessionCopies";
import { isNearBottom } from "../utils/scrollBottom";
import {
  ArrowUpOutlined,
  ArrowRightOutlined,
  RobotOutlined,
  UserOutlined,
  DeleteOutlined,
  PlusOutlined,
  SettingOutlined,
  MenuOutlined,
  MenuFoldOutlined,
  DownloadOutlined,
  ReloadOutlined,
  DownOutlined,
  MoreOutlined,
  EditOutlined,
  PushpinOutlined,
  PushpinFilled,
  CloseOutlined,
} from "@ant-design/icons";
const ShareCard = lazy(() => import("../components/ShareCard"));
import CommunityInvite from "../components/CommunityInvite";
import ChatModelSelector from "../components/ChatModelSelector";
import { fetchChatModels, type ChatModelOption } from "../api/chatModels";
import MessageActions from "../components/MessageActions";
import ChatShortcutsHelp from "../components/ChatShortcutsHelp";
import MasterGallery, { MasterSeal } from "../components/MasterGallery";
import {
  RailSidebarIcon,
  RailNewChatIcon,
  RailSearchIcon,
  RailChatsIcon,
  RailSettingsIcon,
} from "../components/RailIcons";
import DraggableModal from "../components/DraggableModal";
import ReasoningExcerpt from "../components/ReasoningExcerpt";
import ChatSearchSteps from "../components/ChatSearchSteps";
import PassageLocateCard from "../components/PassageLocateCard";
import AnswerSummaryBar from "../components/AnswerSummaryBar";
import CitationSidebar, { type CitationPanelRequest } from "../components/CitationSidebar";
import StudyContinueStrip from "../components/StudyContinueStrip";
import AnswerCitationEntry from "../components/AnswerCitationEntry";
import { getMasters } from "../api/client";
import { findSavedAnswer, randomRequestId } from "./chatRecovery";
import type { CitationTarget } from "../components/CitationDrawer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  sendChatMessageStream,
  getGuestResult,
  type StreamStats,
  getChatSessions,
  getChatSessionMessages,
  deleteChatSession,
  updateChatSession,
  getApiKeyStatus,
  getChatQuota,
  getChunkContext,
  getRandomHotQuestions,
  updateChatMessageFeedback,
  type ChatMessageItem,
  type ChatSource,
  type ChatSessionItem,
  type ChatTrustStatus,
  type HotQuestionCard,
  type HotQuestionCategory,
} from "../api/client";
import {
  uploadChatAttachment,
  type ChatAttachmentMeta,
} from "../api/chatAttachments";
import {
  sessionExpired,
  sessionExpiredServer,
  subscribeSessionExpired,
  useAuthStore,
  type UserProfile,
} from "../stores/authStore";
import { expectedFirstTokenSeconds, recordFirstTokenMs } from "../utils/firstTokenStats";
import type { TextId } from "../types/branded";
import { useNarrowViewport } from "../hooks/useNarrowViewport";
import { COMPOSER_SHORT_VIEWPORT_QUERY, composerAutoSize } from "./chatComposer";
import { loadChatDraft, saveChatDraft } from "./chatDraft";
import { mayAutoSend, onceHumanInput } from "../utils/humanPresence";
import { MOD_KEY_LABEL, useChatShortcuts } from "../hooks/useChatShortcuts";
import { findCopyCitations, prefetchLineHeads, textWithLineHeads } from "../utils/copyWithLineHeads";
import { InlineCitation } from "../components/CitationPreview";
import { CitationPreviewContext } from "../components/citationPreviewContext";

// 登录用户的额度提示只在快用完时出现。常驻一个「今日剩余 198 次」是纯噪音 ——
// 而毫无预警地撞上上限、直接吃一个错误，才是真正会让人懵的那种体验。
const LOW_QUOTA_THRESHOLD = 20;
/** 桌面侧栏展开宽度：≥1440px 加宽到 264（220 下会话标题只露约 8 个字），以下保持 220。
 *  小屏不加宽是因为引文抽屉（默认 440px；宽屏常驻）与侧栏并排时，1280 屏对话列只剩
 *  约 400px，侧栏再宽 44px 就更挤；标题两行截断已能缓解小屏的辨认问题。 */
const SIDEBAR_EXPANDED_W_WIDE = 264;
const SIDEBAR_EXPANDED_W = 220;
const SIDEBAR_WIDE_QUERY = "(min-width: 1440px)";

const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_ACCEPT = ".pdf,.txt,.md,.docx,.csv,.html,.htm";

/** Collapse loose markdown lists into tight lists by removing blank lines between list items. */
function tightenLists(md: string): string {
  // "1.\n\n内容" → "1. 内容" (编号独占一行后跟空行)
  return md.replace(/^(\d+\.)\s*\n\n+/gm, "$1 ")
    // "内容\n\n2." → "内容\n2." (列表项之间的空行)
    .replace(/\n\n+(?=\d+\.\s)/g, "\n");
}

const HOT_QUESTION_CATEGORY_SLUGS: Record<HotQuestionCategory, string> = {
  "白话翻译": "plain_translation",
  "经文解读": "scripture_exegesis",
  "对比辨析": "comparison",
  "佛教史话": "buddhist_history",
};

/** Extract [追问] follow-up suggestions from assistant message text. */
function parseFollowUps(content: string): { cleanContent: string; suggestions: string[] } {
  const lines = content.split("\n");
  const suggestions: string[] = [];
  const cleanLines: string[] = [];
  for (const line of lines) {
    const match = line.trim().match(/^\[追问]\s*(.+)/);
    if (match) {
      suggestions.push(match[1].trim());
    } else {
      cleanLines.push(line);
    }
  }
  // Remove trailing empty lines left after stripping suggestions
  const cleaned = cleanLines.join("\n").replace(/\n+$/, "");
  return { cleanContent: cleaned, suggestions };
}

// Streaming placeholder / failure sentinels. These exact strings are stored
// in message state and compared by identity in several places below; the
// display sites render t("chat.thinking") / t("chat.request_failed") instead,
// so the stored sentinel survives a UI language switch.
const THINKING_SENTINEL = "正在检索经文并生成回答..."; // i18n-exempt
/** 一次发送的来源。空 = 用户主动提的新问题（记 "chat"）；其余是派生动作，各记各的事件。
 *
 *  CHAT_EVENTS —— /chat 的埋点目录与四个产品 KPI（核对率 / 隔天回访率 / 重发率 / 截断率）
 *  的定义在 docs/OBSERVABILITY.md「产品 KPI」一节。改事件名或新增事件先改那张表。 */
type SendOrigin = "retry" | "continue" | "regenerate";

const REQUEST_FAILED_SENTINEL = "请求失败，请重试"; // i18n-exempt

// rehype-sanitize's defaultSchema strips any <a href> whose protocol is not
// in its allowlist (http, https, mailto, tel, …). We add our custom citation
// scheme so the citation-drawer machinery below can intercept it instead of
// seeing href=undefined on every click.
const CHAT_SANITIZE_SCHEMA = {
  ...defaultSchema,
  protocols: {
    ...(defaultSchema.protocols ?? {}),
    href: [...(defaultSchema.protocols?.href ?? []), CITATION_URL_SCHEME],
  },
};

// react-markdown runs its own urlTransform before rehype plugins run; the
// built-in one rewrites any non-(http|https|mailto|…) URL to an empty string,
// which would nuke our fojin-citation:// scheme even before rehype-sanitize
// gets a chance to allow it. Pass through our scheme explicitly and delegate
// to the default for everything else.
const chatUrlTransform = (url: string): string => {
  if (url.startsWith(`${CITATION_URL_SCHEME}:`)) return url;
  return defaultUrlTransform(url);
};

// Pinned sessions leave the date groups entirely and form their own section at
// the top — that is the whole point of pinning. Leaving them ALSO in 今天/更早
// would show the same conversation twice and give two rows the same React key.
function groupSessions(sessions: ChatSessionItem[]): { label: string; items: ChatSessionItem[] }[] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  // 滚动 7 天而非自然周，所以文案是「7 天内」不是「本周」（周一时「本周」会装进上周的会话）。
  const weekAgo = new Date(today.getTime() - 7 * 86400000);

  const groups: Record<string, ChatSessionItem[]> = { pinned: [], today: [], yesterday: [], week: [], older: [] };
  for (const s of sessions) {
    if (s.pinned) {
      groups.pinned.push(s);
      continue;
    }
    const d = new Date(s.created_at);
    if (d >= today) groups.today.push(s);
    else if (d >= yesterday) groups.yesterday.push(s);
    else if (d >= weekAgo) groups.week.push(s);
    else groups.older.push(s);
  }

  // label is an i18n key — render with t(group.label)
  const result: { label: string; items: ChatSessionItem[] }[] = [];
  if (groups.pinned.length) result.push({ label: "chat.session_group_pinned", items: groups.pinned });
  if (groups.today.length) result.push({ label: "chat.session_group_today", items: groups.today });
  if (groups.yesterday.length) result.push({ label: "chat.session_group_yesterday", items: groups.yesterday });
  if (groups.week.length) result.push({ label: "chat.session_group_week", items: groups.week });
  if (groups.older.length) result.push({ label: "chat.session_group_older", items: groups.older });
  return result;
}

interface SessionRowProps {
  s: ChatSessionItem;
  active: boolean;
  onSelect: (id: number) => void;
  onRename: (s: ChatSessionItem) => void;
  onTogglePin: (s: ChatSessionItem) => void;
  onDelete: (id: number) => void;
}

/** One conversation in the sidebar, with its ⋯ menu (重命名 / 置顶 / 删除).
 *
 * Shared by the desktop sidebar and the mobile drawer, which render the same
 * list twice. Before this existed the two copies had already drifted apart in
 * their click handlers; a three-item menu duplicated by hand would drift again.
 */
function SessionRow({ s, active, onSelect, onRename, onTogglePin, onDelete }: SessionRowProps) {
  const { t } = useTranslation();
  const pinned = !!s.pinned;
  // 受控 open 有两个理由，都不是为了好看：
  // ① antd 的 Dropdown 不给触发器加任何 aria —— 读屏软件只会念「更多操作，按钮」，
  //    不会说这是个菜单、也不会说它已展开。aria-expanded 需要我们自己知道状态。
  // ② 鼠标点开时 antd 不把焦点移进菜单（实测 activeElement 仍是 body），Esc 因此
  //    没有接收者。挂一个 document 级监听补上。
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <div
      className="chat-session-row"
      data-active={active || undefined}
      // 选中/悬停的配色全部交给 CSS（见 .chat-session-row[data-active]）——
      // 行内 style 的优先级压过类选择器，留在这里会让 :hover 规则永远不生效。
      style={{
        padding: "7px 6px 7px 12px",
        borderRadius: 6,
        cursor: "pointer",
        fontSize: 13,
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: 4,
      }}
      onClick={() => onSelect(s.id)}
    >
      {/* 标题最多两行（.chat-session-title 的 line-clamp）。单行时 220px 侧栏只露
          约 8 个字，「《心经》「色不异空」与「…」」这类同前缀的会话彼此无法区分。
          title 属性在悬停时给出全文，两行仍放不下的长标题靠它补齐。 */}
      <span className="chat-session-title" title={s.title || undefined}>
        {pinned && (
          <PushpinFilled
            className="chat-session-pin-mark"
            style={{ fontSize: 10, marginRight: 4, opacity: 0.55 }}
          />
        )}
        {s.title || t("chat.new_chat")}
      </span>
      <Dropdown
        trigger={["click"]}
        placement="bottomRight"
        open={open}
        onOpenChange={setOpen}
        menu={{
          items: [
            { key: "rename", icon: <EditOutlined />, label: t("chat.rename") },
            { key: "pin", icon: <PushpinOutlined />, label: pinned ? t("chat.unpin") : t("chat.pin") },
            { type: "divider" },
            { key: "delete", icon: <DeleteOutlined />, label: t("chat.delete"), danger: true },
          ],
          onClick: ({ key, domEvent }) => {
            // 承重。菜单虽然渲染进 portal，但 React 合成事件沿**组件树**冒泡，
            // 而 Dropdown 在组件树里就挂在这一行内部 —— 不拦住的话，点「重命名」
            // 会同时触发整行的 onClick 把用户甩进这个会话。实测过：去掉这一行，
            // ChatPage.test.tsx 的「点菜单项不会顺带切换会话」立刻变红。
            domEvent.stopPropagation();
            if (key === "rename") onRename(s);
            else if (key === "pin") onTogglePin(s);
            else if (key === "delete") onDelete(s.id);
          },
        }}
      >
        {/* 必须是原生 <button>：Dropdown 的 click 触发器只听 click 事件，而浏览器
            只为真正的可交互元素把 Enter/空格合成成 click。span[role=button] 看着
            一样，键盘用户却永远打不开这个菜单。 */}
        <button
          type="button"
          className="chat-session-more"
          aria-label={t("chat.session_actions")}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreOutlined style={{ fontSize: 13 }} />
        </button>
      </Dropdown>
    </div>
  );
}

/** source_click 埋点的相位：retrieved = 等待期 chip；locate = 贴原文定位卡片。缺省 = 流末参考经文。 */
type SourceClickPhase = "retrieved" | "locate";

interface MessageBubbleProps {
  m: ChatMessageItem;
  isStreaming: boolean;
  sending: boolean;
  /** 只有最后一条回答可以「重新生成」：从中间分叉要作废后面的历史，语义复杂而没人需要。 */
  isLast?: boolean;
  /** 本机最近几次首字耗时的中位数（秒）；null = 没有样本，等待期不显示预期。 */
  expectedFirstTokenS?: number | null;
  /** 「换模型重答」可选的模型（已过滤为可用）。少于两个时不显示该按钮。 */
  regenerateModels?: ChatModelOption[];
  user: UserProfile | null;
  markdownComponents: Components;
  onSuggestionClick: (q: string) => void;
  onShare: (m: ChatMessageItem) => void;
  onRetry: (m: ChatMessageItem) => void;
  onContinue: (m: ChatMessageItem) => void;
  /** modelId 有值 = 只这一次换用该模型重答（不改输入框里的默认模型）。 */
  onRegenerate: (m: ChatMessageItem, modelId?: string) => void;
  /** 「详细回答」：用详细模式重答这一条 */
  onDetail?: (m: ChatMessageItem) => void;
  onFeedback: (m: ChatMessageItem, dir: "up" | "down") => void;
  onSourceClick: (source: ChatSource, phase?: SourceClickPhase, quote?: string) => void;
  /** 回答下方入口胶囊：展开右栏并列出这条回答的引文。 */
  onOpenCitationPanel: (m: ChatMessageItem) => void;
  /** 这条回答对应的读者问题（上一条 user 消息）；用来取「相关词条」卡片。 */
  question?: string;
}

/** One chat message row, memoised on (m, isStreaming, sending, user). A streaming
    token swaps only the streaming message's object identity (onToken does {...m}),
    so only THAT bubble re-renders — history is skipped. Previously the markdown
    preprocessing (parseFollowUps / injectCitationLinks / tightenLists + the
    react-markdown render) re-ran for every historical message on every token,
    which was the dominant "越聊越卡" jank in long conversations. */
function MessageBubbleInner({
  m, isStreaming, sending, user, markdownComponents, isLast = false, expectedFirstTokenS = null, regenerateModels,
  onSuggestionClick, onShare, onRetry, onContinue, onRegenerate, onDetail, onFeedback, onSourceClick, onOpenCitationPanel,
  question = "",
}: MessageBubbleProps) {
  // Read t here (not as a prop): on a mid-conversation language switch, i18next's
  // subscription re-renders the bubble — which memo does NOT block, since memo
  // only short-circuits parent-driven, prop-equal re-renders — so tooltips/toasts
  // update immediately, without `t` having to enter the comparator (and without
  // risking the per-token memo skip if t's identity weren't stable).
  const { t, i18n } = useTranslation();
  // CBETA 的 title_zh 恒为繁体；经名该用哪种字形由读者的界面语言决定，不由语料决定。
  // 只作用于**经名**——答案正文（尤其是通过了逐字核验的引文）一个字都不改写。
  const lang = i18n.language;
  const isAssistantText =
    m.role === "assistant" && m.content !== THINKING_SENTINEL && m.content !== REQUEST_FAILED_SENTINEL;

  // While streaming the 追问 block is incomplete, so skip parseFollowUps then
  // (matches the previous inline behaviour). Memoised so a re-render that isn't
  // a content change (e.g. `sending` toggling) doesn't re-parse.
  const { cleanContent, suggestions } = useMemo(() => {
    if (!isAssistantText) return { cleanContent: "", suggestions: [] as string[] };
    return isStreaming ? { cleanContent: m.content, suggestions: [] as string[] } : parseFollowUps(m.content);
  }, [isAssistantText, isStreaming, m.content]);

  const rendered = useMemo(
    () => (isAssistantText ? tightenLists(injectCitationLinks(cleanContent, m.sources, lang)) + (isStreaming ? " ▌" : "") : ""),
    [isAssistantText, cleanContent, m.sources, isStreaming, lang],
  );

  // 复制时要补 CBETA 行首的引文。生成中没有 checked_quotes，自然是空的。
  const copyCitations = useMemo(
    () => (isAssistantText && !isStreaming ? findCopyCitations(cleanContent, m.sources, m.trust_status?.checked_quotes) : []),
    [isAssistantText, isStreaming, cleanContent, m.sources, m.trust_status],
  );

  // Distinct retrieved sources (deduped by text + fascicle) shown as a
  // persistent "参考经文" list under the answer. Inline 【…】 citations only
  // appear when the LLM names the sutra in prose; this surfaces EVERY retrieved
  // source, so any of them can be opened in the citation drawer and checked
  // against the original one click away — even when the model paraphrased.
  const sourceChips = useMemo(() => {
    if (!isAssistantText || !m.sources) return [] as ChatSource[];
    const seen = new Set<string>();
    const out: ChatSource[] = [];
    for (const s of m.sources) {
      if (!s.title_zh) continue; // no title → nothing meaningful to label the chip with
      const key = `${s.text_id}:${s.juan_num}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
    return out;
  }, [isAssistantText, m.sources]);
  // 内联引文悬停预览读的是**这条**回答的 sources / checked_quotes。走 context 而不是
  // 按消息 id 回查：id 在流中途会被 message_id 换掉，而这里拿的就是 m 本身。
  const citationPreviewData = useMemo(
    () => ({ sources: m.sources, checkedQuotes: m.trust_status?.checked_quotes, streaming: isStreaming }),
    [m.sources, m.trust_status, isStreaming],
  );

  // 「已思考 N 秒」要自己走秒 —— 后端只在推理增量到达时发活性信号（约 1 次/秒
  // 且会随推理结束而停），秒数不能靠事件驱动。memo 不拦组件自身的 state 更新，
  // 所以这个 tick 只会重渲染这一个气泡。
  const reasoningSince = m.content === THINKING_SENTINEL ? m.reasoningSince : null;
  const [thinkingSeconds, setThinkingSeconds] = useState(0);
  useEffect(() => {
    if (!reasoningSince) return;
    // Date.now() 只能在 effect 的回调里读，不能在渲染期 —— React Compiler 的
    // react-hooks/purity 会把渲染期调用判为 error（CI 跑 --max-warnings 0）。
    // 也不在 effect 体内同步 setState（react-hooks/set-state-in-effect），所以
    // 只挂 interval：首帧显示「已思考 0 秒」本来就是对的，1 秒后开始走。
    const id = setInterval(
      () => setThinkingSeconds(Math.max(0, Math.floor((Date.now() - reasoningSince) / 1000))),
      1000,
    );
    return () => clearInterval(id);
  }, [reasoningSince]);

  return (
    // 排版全在 global.css（.chat-msg-*）：助手回答不套卡片、直接落在页面背景上，
    // 用户消息保留气泡。行内样式里断点和主题都够不着，所以挪成类名。
    <div className={`chat-msg-row chat-msg-row--${m.role}`}>
      <div className="chat-msg-avatar" aria-hidden>
        {m.role === "user" ? <UserOutlined /> : <RobotOutlined />}
      </div>
      <div className="chat-msg-col">
        {/* 贴原文定位卡片：没有定位结果时渲染 null。流式中靠 retrieval.located 先出现。 */}
        {m.role === "assistant" && (
          <PassageLocateCard
            sources={m.sources}
            retrieval={m.retrieval}
            onOpen={(s, quote) => onSourceClick(s, "locate", quote)}
          />
        )}
        <div className="chat-msg-body">
          {m.role === "assistant" ? (
            m.content === THINKING_SENTINEL ? (
              <>
                <div className="chat-thinking">
                  {/* 收进单个 span：.chat-thinking 是 inline-flex，为「一句短文案 +
                      三个点」设计的；多段内容直接铺进去会各自变成 flex 项，被挤成
                      竖排窄列。包一层后它仍只有两个 flex 项，内部按正常文本流换行。 */}
                  {/* 三段独立组合，不要把推理嵌进检索分支里 —— 生产上 retrieved
                      确实总先于 reasoning 到达，但那是时序巧合而非契约，任一方缺席
                      时另一方都应照常显示。 */}
                  <span className="chat-thinking-text">
                    {m.retrieval && (
                      <>
                        {t("chat.retrieved_hint", { n: m.retrieval.count })}
                        {/* 有 refs（新后端）就给可点 chip：等答案的同时先读原文。
                            点开走 onSourceClick 的 retrieved 相位 —— 与流末的「参考经文」
                            同一条抽屉。旧后端没有 refs 时退回纯文本经名。 */}
                        {m.retrieval.refs && m.retrieval.refs.length > 0
                          ? m.retrieval.refs.map((r) => (
                              <SourceChipButton
                                key={`${r.text_id}:${r.juan_num}`}
                                label={t("reader.citation.title_with_juan", { title: localizeTitle(r.title_zh ?? "", lang), n: r.juan_num })}
                                onClick={() => onSourceClick(
                                  { text_id: r.text_id as TextId, juan_num: r.juan_num, chunk_index: r.chunk_index ?? undefined, chunk_text: "", score: 0, title_zh: r.title_zh ?? undefined },
                                  "retrieved",
                                )}
                              />
                            ))
                          : m.retrieval.titles.map((tt) => (
                              <span key={tt} className="chat-retrieved-title">
                                {t("chat.retrieved_title", { title: tt })}
                              </span>
                            ))}
                        <span className="chat-retrieved-sep">·</span>
                      </>
                    )}
                    {/* 括号并在翻译值里，不写死在这里 —— 全角（）是 U+FF08/FF09，
                        落在半宽全宽形式区，i18n 扫描器的 CJK 正则结构上扫不到它，
                        门禁绿灯不能当作「英文界面没问题」的证据。英文值自带半角括号。 */}
                    {reasoningSince
                      ? `${t("chat.reasoning_hint")}${t("chat.thinking_seconds", { n: thinkingSeconds })}`
                      : m.retrieval
                        ? t("chat.generating")
                        : t("chat.thinking")}
                  </span>
                  <span className="chat-thinking-dots"><span /><span /><span /></span>
                </div>
                {m.searchSteps && m.searchSteps.length > 0 && <ChatSearchSteps steps={m.searchSteps} />}
                {/* 等待预期：本机最近几次首字耗时的中位数。首字要等 24-180 秒，不知道
                    该等多久的人等不及就手动停止再发（记成断流）。没有样本不显示 ——
                    宁可不说，也不编一个「通常 1-2 分钟」。 */}
                {expectedFirstTokenS != null && (
                  <div className="chat-wait-expectation">
                    {t("chat.expected_wait", { n: expectedFirstTokenS })}
                  </div>
                )}
                {/* 思考过程片段活窗（打字机组件）。只在哨兵分支里渲染 —— 正文
                    一到（content 被换掉）整块随分支消失，这是渲染层的保险；
                    onToken 另清 reasoningText，两道各自独立。 */}
                {m.reasoningText ? <ReasoningExcerpt text={m.reasoningText} /> : null}
              </>
            ) : m.content === REQUEST_FAILED_SENTINEL ? (
              t("chat.request_failed")
            ) : (
              <>
                <AnswerSummaryBar m={m} isStreaming={isStreaming} />
                <div className="chat-markdown">
                  <CitationPreviewContext.Provider value={citationPreviewData}>
                    <Markdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} rehypePlugins={[[rehypeSanitize, CHAT_SANITIZE_SCHEMA]]} urlTransform={chatUrlTransform} components={markdownComponents}>{rendered}</Markdown>
                  </CitationPreviewContext.Provider>
                </div>
                {/* 引文面板入口胶囊 + 信任状态（右栏默认收起，靠它按需展开）。流式中不渲染。 */}
                <AnswerCitationEntry m={m} isStreaming={isStreaming} onOpen={onOpenCitationPanel} />
                {sourceChips.length > 0 && (
                  <div className="chat-answer-sources">
                    <span className="chat-answer-sources-label">{t("chat.reference_sources")}</span>
                    {sourceChips.map((s) => (
                      <SourceChipButton
                        key={`${s.text_id}:${s.juan_num}`}
                        label={t("reader.citation.title_with_juan", { title: localizeTitle(s.title_zh ?? "", lang), n: s.juan_num }) + versionSuffix(s.urn, lang)}
                        onClick={() => onSourceClick(s)}
                      />
                    ))}
                  </div>
                )}
                {/* 相关问题做成竖排列表（对标 Perplexity / ChatGPT 的 Related），与上面
                    「参考经文」的胶囊在形状上就分开：胶囊 = 去读原文，整行 = 继续问。
                    两者原先都是金色描边胶囊，只差底色，实际看不出哪个是哪个。 */}
                {suggestions.length > 0 && !sending && (
                  <div className="chat-answer-followups" role="group" aria-label={t("chat.related_questions")}>
                    <div className="chat-answer-followups-title">{t("chat.related_questions")}</div>
                    {suggestions.map((q, i) => (
                      // 必须是原生 <button>：浏览器只为真正的可交互元素把 Enter/空格
                      // 合成成 click。span[role=button] 看着一模一样，键盘用户和读屏
                      // 用户却永远触发不了这些追问 —— 而它们是继续对话的主要入口。
                      <button
                        key={i}
                        type="button"
                        className="chat-followup-row"
                        onClick={() => onSuggestionClick(q)}
                      >
                        <span className="chat-followup-text">{q}</span>
                        <ArrowRightOutlined className="chat-followup-arrow" aria-hidden />
                      </button>
                    ))}
                  </div>
                )}
                {/* 相关词条：辞典释义卡片，单独请求、不经过引文核验，标「词条」与经文出处分开。 */}
                {!isStreaming && question && <ChatRelatedTerms question={question} />}
              </>
            )
          ) : (
            m.content
          )}
        </div>
        {/* 被 max_tokens 截断的回答：一句提示 + 一键续写。只在流结束后显示；失败哨兵不显示。
            按钮文案保持四个字 —— antd 会给恰好两个汉字的按钮插空格，按名字找按钮会恒假。 */}
        {m.role === "assistant" && m.truncated && !isStreaming
          && m.content !== REQUEST_FAILED_SENTINEL && (
          <div className="chat-truncated">
            <span>{t("chat.truncated_hint")}</span>
            <Button size="small" disabled={sending} onClick={() => onContinue(m)}>
              {t("chat.continue")}
            </Button>
          </div>
        )}
        {/* 操作栏（复制/分享/反馈/重试/重新生成/换模型重答）：显隐规则见 MessageActions。 */}
        {m.content !== THINKING_SENTINEL && !isStreaming && (
          <MessageActions
            m={m}
            copyText={isAssistantText ? cleanContent : m.content}
            resolveCopyText={copyCitations.length > 0 ? () => textWithLineHeads(cleanContent, copyCitations) : undefined}
            onCopyIntent={copyCitations.length > 0 ? () => prefetchLineHeads(copyCitations) : undefined}
            isLast={isLast}
            failed={m.content === REQUEST_FAILED_SENTINEL}
            sending={sending}
            loggedIn={!!user}
            models={regenerateModels}
            onShare={onShare}
            onRetry={onRetry}
            onRegenerate={onRegenerate}
            onDetail={onDetail}
            onFeedback={onFeedback}
          />
        )}
      </div>
    </div>
  );
}

/** 经文 chip：流末「参考经文」行与等待期 retrieved.refs 共用一个样子、一条抽屉。 */
function SourceChipButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: "inline-flex", alignItems: "center", gap: 4,
        padding: "3px 10px", borderRadius: 12,
        border: "1px solid rgba(176,141,87,0.5)", background: "rgba(176,141,87,0.06)",
        color: "var(--fj-ink-muted)", fontSize: 12, lineHeight: 1.6, cursor: "pointer", transition: "all 0.2s",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(176,141,87,0.16)"; e.currentTarget.style.color = "var(--fj-accent)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "rgba(176,141,87,0.06)"; e.currentTarget.style.color = "var(--fj-ink-muted)"; }}
    >
      {label}
    </button>
  );
}

export const MessageBubble = memo(
  MessageBubbleInner,
  (prev, next) =>
    prev.m === next.m &&
    prev.isStreaming === next.isStreaming &&
    prev.sending === next.sending &&
    prev.user === next.user &&
    prev.isLast === next.isLast &&
    prev.expectedFirstTokenS === next.expectedFirstTokenS &&
    prev.regenerateModels === next.regenerateModels &&
    prev.question === next.question,
);

/**
 * 游客输入区提示：一行小字（剩余次数 / 对话不会保存）+ 一个登录入口 + 关闭。
 * 原来是 antd 的蓝色 Alert，两行字、约 75px 高，手机上和输入框、页脚一起占掉
 * 844px 屏幕的约 274px（2026-11-17 生产 390px 实测）；颜色也不是站内配色。
 */
function GuestNote({ text, cta, onCta, onClose, closeLabel, warn = false, hidden = false }: {
  text: string;
  cta: string;
  onCta?: () => void;
  onClose?: () => void;
  closeLabel: string;
  warn?: boolean;
  hidden?: boolean;
}) {
  return (
    <div
      className={`chat-guest-note${warn ? " is-warn" : ""}`}
      role={hidden ? undefined : "status"}
      aria-hidden={hidden || undefined}
      style={hidden ? { visibility: "hidden" } : undefined}
    >
      <span className="chat-guest-note-text">{text}</span>
      <button type="button" className="chat-guest-note-cta" onClick={onCta} tabIndex={hidden ? -1 : undefined}>
        {cta}
      </button>
      <button type="button" className="chat-guest-note-close" aria-label={closeLabel} onClick={onClose} tabIndex={hidden ? -1 : undefined}>
        <CloseOutlined />
      </button>
    </div>
  );
}

/** 自动发问链接（带 context，或 send=1）要发的整段文字；不是这类链接时为 null。 */
function autoSendMessage(params: URLSearchParams): string | null {
  const q = params.get("q");
  const context = params.get("context");
  const source = params.get("source");
  if (!q || (!context && params.get("send") !== "1")) return null;
  if (!context) return q;
  return source
    ? `关于《${source}》中的这段经文：\n\n> ${context}\n\n${q}` // i18n-exempt — chat message payload sent to the zh RAG pipeline
    : `关于这段经文：\n\n> ${context}\n\n${q}`; // i18n-exempt — chat message payload sent to the zh RAG pipeline
}

export default function ChatPage() {
  const navigate = useNavigate();
  // 必须声明在 loadSession / handleNewChat 之前：引用声明在自己之后的绑定会让
  // React Compiler 对整个组件放弃编译，并把同组件里其它 useCallback 的手写依赖
  // 判成不可保留（见 PR #1077 里踩过的 4 个 lint error）。
  const [searchParams, setSearchParams] = useSearchParams();
  const { t, i18n } = useTranslation();
  const { user, token } = useAuthStore();
  // 不带 context 的 ?q= 是这个输入框的**初值**，不是一次副作用。
  //
  // 在此之前它被彻底丢掉：下面那个 effect 的守卫是
  // `if (!q || !context) return`，于是辞典那颗「问小津」按钮
  // （navigate(`/chat?q=因果`)）送来的词一个都没到过对话框 —— 用户点完只看见
  // 一个空白的 /chat，没有报错、没有日志、没有埋点。30 天里 dictionary→chat
  // 只有 71 次跳转，落地即失望。
  //
  // 只填不发是有意的：来的是一个词头而不是一句问题，用户多半要再改一笔；而且
  // 这种 URL 会被收藏、被分享，自动发送等于每打开一次就烧一次配额。
  // 也因此 ?q= 不必从地址栏抹掉 —— 它已经被消费成初值，留着还能让链接可复现。
  const [input, setInput] = useState(
    // send=1（小津气泡）与带 context 的 ?q= 都会被下面的 effect 直接发送，
    // 不能再灌进输入框，否则消息发出后草稿里还躺着一份同文。
    // 例外：还看不出有真人在（见 utils/humanPresence.ts）就不会立刻发，先填进来给人看见。
    // 都没有时恢复上次没发出去的草稿（页面意外重载，见 chatDraft.ts）。
    () => {
      const auto = autoSendMessage(searchParams);
      if (auto !== null) return mayAutoSend() ? "" : auto;
      return searchParams.get("q") ?? loadChatDraft();
    },
  );
  useEffect(() => saveChatDraft(input), [input]);
  // 外部入口（fojin.ai 祖师目录的「依此宗风提问」）用 ?master=<id> 带上宗风。只在挂载时
  // 读一次。id 不认识时 selectedMaster 为 null：界面照常显示「通用助手」，发送时也不带它
  // （见 activeMasterId），所以一个拼错或已下线的链接不会把未知 id 送到后端。
  const [masterId, setMasterId] = useState<string | null>(() => searchParams.get("master"));
  // 祖师长廊: opened from .chat-lineage-btn in the composer toolbar — the sole
  // entry point, in every state (empty and mid-thread alike).
  const [galleryOpen, setGalleryOpen] = useState(false);
  const { data: mastersData, isError: mastersError } = useQuery({
    queryKey: ["chat-masters"],
    queryFn: getMasters,
    staleTime: 60 * 60 * 1000, // curated data; effectively static
  });
  const selectedMaster = useMemo(
    () => mastersData?.find((m) => m.id === masterId) ?? null,
    [mastersData, masterId],
  );
  const activeMasterId = selectedMaster?.id ?? null;
  // Umami: where the current lineage came from — "link" = arrived with ?master=
  // (fojin.ai's catalogue / ask box), "gallery" = picked in 祖师长廊 here. Lets
  // us tell whether 法师模式 is used by fojin.app's own readers or only by
  // visitors sent from fojin.ai (the open question behind keeping the gallery).
  const masterViaRef = useRef<"link" | "gallery" | null>(searchParams.get("master") ? "link" : null);
  const masterLinkTrackedRef = useRef(false);
  useEffect(() => {
    if (masterLinkTrackedRef.current || masterViaRef.current !== "link" || !selectedMaster) return;
    masterLinkTrackedRef.current = true;
    if (typeof umami !== "undefined") {
      umami.track("master_link", {
        master: selectedMaster.id,
        source: searchParams.get("utm_source") ?? "direct",
      });
    }
  }, [selectedMaster, searchParams]);
  // 「换模型重答」下拉的模型列表。与 ChatModelSelector 各取各的：那边挂载时要校正
  // 陈旧的 localStorage 选择，这里只读。只列真能用的。
  const { data: chatModelsData } = useQuery({
    queryKey: ["chat-models", "regenerate-menu"],
    queryFn: fetchChatModels,
    staleTime: 10 * 60 * 1000,
  });
  const regenerateModels = useMemo(
    () => (chatModelsData ?? []).filter((x) => x.available),
    [chatModelsData],
  );
  const [modelId, setModelId] = useState<string>(() => {
    if (typeof window === "undefined") return "deepseek:v4-pro";
    return window.localStorage.getItem("fojin.chat.modelId") || "deepseek:v4-pro";
  });
  const handleModelChange = useCallback((id: string) => {
    setModelId(id);
    try { window.localStorage.setItem("fojin.chat.modelId", id); } catch { /* ignore */ }
  }, []);
  const [sessionId, setSessionId] = useState<number | undefined>();
  const [messages, setMessages] = useState<ChatMessageItem[]>(() => {
    // 登录归来恢复暂存对话（无论登录成功与否，回到 /chat 都不该丢对话）。
    // 读取放在惰性初始化（纯读取），removeItem 留给下面的挂载 effect。
    try {
      const raw = sessionStorage.getItem("fojin.chat.guestTranscript");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch { /* ignore */ }
    return [];
  });
  const [sending, setSending] = useState(false);
  // 等待预期：本机最近几次首字耗时的中位数；每次首字到达后更新。
  const [expectedFirstTokenS, setExpectedFirstTokenS] = useState<number | null>(
    () => expectedFirstTokenSeconds(),
  );
  // 游客转化钩子：游客拿到第一条 AI 回复后提示"登录可保存历史"。
  // 数据背景：月 730 chat 用户 vs 65 注册——多数游客不知道对话会丢。
  // 关闭后 14 天静默（localStorage）。
  const SAVE_HINT_KEY = "fojin.chat.saveHintDismissedAt";
  const [saveHintDismissed, setSaveHintDismissed] = useState(() => {
    try {
      const ts = Number(window.localStorage.getItem(SAVE_HINT_KEY));
      return Number.isFinite(ts) && Date.now() - ts < 14 * 86400_000;
    } catch { return false; }
  });
  // 游客配额横幅被用户关掉了（本页内有效）。它和保存提示合并成一条之后，关闭必须
  // 由这里显式记住：否则关掉合并横幅、保存提示消失的那一刻，配额那一半会当场复活。
  const [guestQuotaClosed, setGuestQuotaClosed] = useState(false);
  const dismissSaveHint = useCallback(() => {
    setSaveHintDismissed(true);
    try { window.localStorage.setItem(SAVE_HINT_KEY, String(Date.now())); } catch { /* ignore */ }
  }, []);
  // CTA：先暂存游客对话再去登录——navigate 卸载本组件，不存就把用户
  // 想保存的对话当场销毁。LoginPage 读 returnTo 回跳，本组件 mount 恢复。
  const goLoginKeepingTranscript = useCallback(() => {
    try {
      sessionStorage.setItem("fojin.chat.guestTranscript", JSON.stringify(messages));
      sessionStorage.setItem("fojin.login.returnTo", "/chat");
    } catch { /* ignore */ }
    navigate("/login");
  }, [messages, navigate]);
  useEffect(() => {
    try { sessionStorage.removeItem("fojin.chat.guestTranscript"); } catch { /* ignore */ }
  }, []);
  const [attachments, setAttachments] = useState<ChatAttachmentMeta[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("fojin.chat.sidebarCollapsed") === "1";
  });
  const setCollapsed = useCallback((next: boolean) => {
    setSidebarCollapsed(next);
    try { window.localStorage.setItem("fojin.chat.sidebarCollapsed", next ? "1" : "0"); } catch { /* ignore */ }
  }, []);
  const toggleSidebarCollapsed = () => setCollapsed(!sidebarCollapsed);
  const [sessionFilter, setSessionFilter] = useState("");
  // 收起态点搜索图标 → 展开侧栏并把光标送进搜索框。展开是异步的（输入框此刻还
  // 没挂载），所以用一个 ref 记下意图，等 sidebarCollapsed 落地后再 focus。
  // 用 ref 而不是 state：effect 里改 state 会被 React Compiler 判成
  // set-state-in-effect（本仓库是 error 级）。
  const sessionSearchRef = useRef<InputRef>(null);
  const wantSearchFocusRef = useRef(false);
  useEffect(() => {
    if (sidebarCollapsed || !wantSearchFocusRef.current) return;
    wantSearchFocusRef.current = false;
    sessionSearchRef.current?.focus();
  }, [sidebarCollapsed]);
  const handleRailSearch = useCallback(() => {
    wantSearchFocusRef.current = true;
    setCollapsed(false);
  }, [setCollapsed]);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [shareTarget, setShareTarget] = useState<{
    question: string;
    answer: string;
    sources: ChatSource[] | null;
  } | null>(null);
  const [citationTarget, setCitationTarget] = useState<CitationTarget | null>(null);
  // 回答下方入口胶囊的点击。按 created_at 认回答（流中途 message_id 会换掉 id）；
  // 每次点击一个新对象，CitationSidebar 按身份比较。只用参数 m、不读闭包里会变的状态，
  // 所以回调恒定 —— MessageBubble 的 memo 比较器不看回调，回调必须不会过期。
  const [citationPanelRequest, setCitationPanelRequest] = useState<CitationPanelRequest | null>(null);
  const handleOpenCitationPanel = useCallback((m: ChatMessageItem) => {
    setCitationTarget(null);
    setCitationPanelRequest({ key: m.created_at });
  }, []);
  const [citationPanelWidth, setCitationPanelWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("fojin-citation-panel-width");
      const n = saved ? parseInt(saved, 10) : NaN;
      return Number.isFinite(n) && n >= 360 && n <= 900 ? n : 440;
    } catch {
      return 440;
    }
  });
  const citationDragRef = useRef(false);
  const handleCitationDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    citationDragRef.current = true;
    const startX = e.clientX;
    const startWidth = citationPanelWidth;
    const onMove = (ev: MouseEvent) => {
      if (!citationDragRef.current) return;
      const delta = startX - ev.clientX;
      const next = Math.max(360, Math.min(startWidth + delta, 900));
      setCitationPanelWidth(next);
    };
    const onUp = () => {
      citationDragRef.current = false;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try {
        localStorage.setItem("fojin-citation-panel-width", String(citationPanelWidth));
      } catch { /* ignore */ }
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [citationPanelWidth]);
  // Persist width after state settles (separate effect so latest value is saved)
  useEffect(() => {
    try { localStorage.setItem("fojin-citation-panel-width", String(citationPanelWidth)); } catch { /* ignore */ }
  }, [citationPanelWidth]);
  const queryClient = useQueryClient();
  const bottomRef = useRef<HTMLDivElement>(null);
  const messagesTopRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const scrollTimerRef = useRef<number | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const { data: sessions, refetch: refetchSessions } = useQuery({
    queryKey: ["chatSessions"],
    queryFn: getChatSessions,
    enabled: !!user,
  });

  // Welcome-screen categorized cards: fetched fresh each mount, with
  // localStorage-backed FIFO exclusion so users don't see the same four
  // questions when they refresh the page or hit "换一批".
  const SEEN_STORAGE_KEY = "fojin-hot-questions-seen";
  const SEEN_CAP = 40;
  const readSeenIds = useCallback((): number[] => {
    try {
      const raw = localStorage.getItem(SEEN_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((n) => typeof n === "number") : [];
    } catch { return []; }
  }, []);
  const pushSeenIds = useCallback((ids: number[]) => {
    if (!ids.length) return;
    try {
      const current = readSeenIds();
      const next = [...current, ...ids].slice(-SEEN_CAP);
      localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(next));
    } catch { /* ignore storage errors */ }
  }, [readSeenIds]);

  const { data: welcomeCardsData, refetch: refetchWelcomeCards, isFetching: welcomeCardsLoading } = useQuery({
    queryKey: ["hotQuestionCards"],
    queryFn: () => getRandomHotQuestions(readSeenIds()),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (welcomeCardsData?.questions?.length) {
      pushSeenIds(welcomeCardsData.questions.map((q) => q.id));
    }
  }, [welcomeCardsData, pushSeenIds]);

  const { data: keyStatus } = useQuery({
    queryKey: ["apiKeyStatus"],
    queryFn: getApiKeyStatus,
    enabled: !!user,
  });

  // The key carries the user id so logging in or out refetches instead of
  // serving the other identity's cached answer. With a constant key and the
  // global 5-minute staleTime, a guest quota fetched before login stayed fresh
  // across the login and drove the logged-in banner — this is why the wrong
  // "剩余 10 次" survived signing in.
  //
  // `token` is in the key for a second reason, found the hard way (user 638,
  // 2026-08-18): the id alone separates 游客 from 本人, but NOT 本人-with-a-dead
  // -ticket from 本人-who-just-signed-back-in. /chat/quota answers an expired
  // token with 200 + `authenticated: false` rather than 401, so that "you are a
  // guest" reply gets cached under the *user's* key; signing in again produced
  // the identical key and the 5-minute staleTime served it straight back —
  // the 「登录状态已过期」 banner outlived the very login that fixed it. The
  // quota answer is only true for the credential it was fetched with, so the
  // credential belongs in the key. A renewed token (#1198) changes it too and
  // costs one extra 2ms fetch per rotation; that is the right trade.
  const { data: quota, refetch: refetchQuota, isPending: quotaPending } = useQuery({
    queryKey: ["chatQuota", user?.id ?? "anon", token ?? "anon"],
    queryFn: getChatQuota,
  });

  // 登录态是否"自己死掉了"。存在 sessionStorage 里（见 authStore），用
  // useSyncExternalStore 订阅——这是 React 读取外部可变源的正规做法，置位那一刻
  // 就重渲染，不必蹭别的 state 变化。
  const expired = useSyncExternalStore(
    subscribeSessionExpired,
    sessionExpired,
    sessionExpiredServer,
  );

  const filteredSessions = useMemo(
    () => sessions?.filter((s) => !sessionFilter || (s.title || "").includes(sessionFilter)),
    [sessions, sessionFilter],
  );
  const groupedSessions = useMemo(
    () => groupSessions(filteredSessions ?? []),
    [filteredSessions],
  );

  // Custom markdown components: intercept `fojin-citation://` scheme to
  // open the citation drawer, render `/texts/...` links via react-router,
  // and treat everything else as an external link.
  const markdownComponents = useMemo(() => ({
    a: ({ href, children }: { href?: string; children?: ReactNode }) => {
      if (href) {
        const parsed = parseCitationHref(href);
        if (parsed) {
          return (
            <InlineCitation
              parsed={parsed}
              onOpen={(via) => {
                // Behavioural quality signal: clicking a citation = engaging
                // with / trusting the cited source.
                if (typeof umami !== "undefined") {
                  // via 与侧栏面板的点击（via: "panel"）分开，核对率口径前后可比；
                  // 悬停卡片里的「打开原文」记 via: "preview"，另记一个专属事件。
                  if (via === "preview") umami.track("citation_preview_open", { text_id: parsed.textId });
                  umami.track("citation_click", { text_id: parsed.textId, via });
                }
                // chunkIndex < 0（无段级锚点）也在右栏打开：抽屉会取整卷原文，不再整页跳走。
                setCitationTarget(parsed);
              }}
            >
              {children}
            </InlineCitation>
          );
        }
      }
      if (href && href.startsWith("/texts/")) {
        return (
          <Link
            to={href}
            style={{
              color: "var(--fj-highlight)",
              textDecoration: "none",
              borderBottom: "1px dashed var(--fj-accent)",
              fontWeight: 500,
            }}
          >
            {children}
          </Link>
        );
      }
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    },
  }), []);

  /** 自动跟随流式输出，但用户上滚阅读时不抢滚动条。
   *
   *  `atBottomRef` 而非 state：onToken 的回调闭包在 handleSendMessage 内创建，
   *  不随 state 更新重建 —— 读 state 只会永远拿到闭包创建时的旧值。
   *  force 用于「用户刚发出消息」与「点击回到底部」这两处必须跟到底的场景。 */
  const scrollToBottom = useCallback((force = false) => {
    if (!force && !atBottomRef.current) return;
    // 单个待触发句柄、覆盖式重排：token 频率约 20/s，每次都新起一个 setTimeout
    // 会在一条长答案里排出上千个定时器，而它们要做的是同一件事。
    if (scrollTimerRef.current !== null) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null;
      // 触发时必须复判。上面的守卫只在「调用时」判过一次，而真正滚动发生在
      // 100ms 之后 —— 这 100ms 里用户完全可能已经上滚。少了这次复判，存量定时器
      // 会把视口拽回底部，而那次程序化滚动又触发 scroll 事件把 atBottom 翻回真，
      // 跟随重新锁死 —— 「流式生成中途上滚重读」这个正主场景等于没修。
      if (!force && !atBottomRef.current) return;
      // behavior:"auto" 而非 "smooth"，两个理由：
      //   1. 按 token 频率重复调 smooth 会互相打断，而目标位置又一直在下移，
      //      动画永远追不上；
      //   2. 平滑动画途中的中间态会持续触发 scroll 事件，把下面的 atBottom 判定
      //      误翻成「用户已离开底部」，在动画走完之前就把跟随关掉。
      // （另有实测：在 CDP 驱动的标签页里 smooth 完全不推进。但那可能是自动化
      //  环境属性而非页面缺陷，所以不作为改动依据 —— 上面两条才是。）
      bottomRef.current?.scrollIntoView({ behavior: "auto" });
    }, 100);
  }, []);

  const handleMessagesScroll = useCallback(() => {
    const near = isNearBottom(messagesScrollRef.current);
    atBottomRef.current = near;
    setShowJumpToBottom((prev) => (prev === !near ? prev : !near));
  }, [setShowJumpToBottom]);

  /** 深链 effect（下方）是否已经代用户自动发送过。挂在这里（syncSessionParam
   *  之前）是因为它的闭包要读这个 ref —— 用它区分「自动发送后残留的 ?q=」
   *  与「用户手动收藏的裸 ?q=」，前者清、后者留。 */
  const autoSentRef = useRef(false);

  /** 把「当前在读哪个会话」写进 URL（?s=）。
   *
   * 两个用处：① 去 /profile 配 Key 再返回时能落回原会话 —— 此前 sessionId 只是
   * 组件 state，一离开 /chat 就没了；② 顺带让单条对话可收藏。
   * 一律 replace：不然每切一次会话就往浏览历史塞一条，后退键会变得很难用。 */
  const syncSessionParam = useCallback((sid: number | undefined) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      // ⚠️ prev 不是实时 URL：react-router 的函数式 updater 读的是创建这个闭包
      // 那次渲染的 location。onSessionId 的闭包诞生于带 ?q=&send=（或 context）
      // 的首次渲染 —— 深链 effect 早已把它们 replace 掉，这里的 prev 又原样
      // 还魂，刷新这条 URL 就会重发一次、重扣一次配额（生产实测）。一次性的
      // 入场参数在写入会话号时一并清掉；裸 ?q= 的「只填不发、可收藏」不受影响
      // —— 那条路不发送、不产生会话号，根本走不到这里。
      next.delete("send");
      next.delete("context");
      next.delete("source");
      if (autoSentRef.current) next.delete("q");
      if (sid === undefined) next.delete("s");
      else next.set("s", String(sid));
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  /** silent：按 URL 恢复时用。链接可能是旧的（会话已删、或本就不属于自己，
   *  后端会 403/404），一进页面就弹错误提示只是噪音，退回空白首屏即可。 */
  // 「当前画面」的代次：发新问题、切会话、新建对话都 +1。断流找回是异步的，
  // 找回时代次已变（用户已经在看别的）就不能再用找回结果覆盖页面。
  const viewEpochRef = useRef(0);
  // 「画面上实际显示的」是哪一代。点开别的会话时代次立刻 +1，但要等内容真的换上来才算换了画面；
  // 没加载出来时画面还是原来那个对话，它迟到的会话号仍要认，否则下一问会另开一个会话。
  const shownEpochRef = useRef(0);
  const bumpViewEpoch = useCallback(() => {
    viewEpochRef.current += 1;
    return viewEpochRef.current;
  }, []);

  // 本机副本只存两种确定完整的内容：服务器刚返回的，和本次正常收完的回答（copyDueRef 记下要
  // 存到哪个会话号）。画面上出现过出错 / 停止 / 半截的回答，或还停在旧副本上没换成最新内容时
  // （liveBrokenRef），不从画面存。
  const copyDueRef = useRef<{ sid: number; epoch: number } | null>(null);
  const liveBrokenRef = useRef(false);
  /** 在哪一代画面上加载过更早的消息：副本换成最新内容时，「还有更早」不能被第一页的数字改回去。 */
  const olderLoadedEpochRef = useRef(-1);

  const loadSession = useCallback(async (sid: number, silent = false, scrollTo: "top" | "bottom" = "top") => {
    const myEpoch = bumpViewEpoch();
    const superseded = () => viewEpochRef.current !== myEpoch;
    const scrollAfterLoad = () => setTimeout(() => {
      if (scrollTo === "bottom") {
        // 断流找回：用户刚才在等的是最新那条回答，停在底部
        scrollToBottom(true);
        handleMessagesScroll();
        return;
      }
      // 加载历史会话时滚到顶部，让用户先看到问题。
      // behavior:"auto" 与上面的 scrollToBottom 保持一致 —— 平滑滚动在实测环境里
      // 是空操作，会让这个「滚到顶」的意图静默失效；而且这里是一次离散跳转，
      // 本来就不需要动画。
      messagesTopRef.current?.scrollIntoView({ behavior: "auto" });
      // 跳到顶部后底部有大量未读内容，把「回到底部」按钮的状态同步过来 ——
      // 程序化滚动不一定触发 scroll 事件，不能只靠事件更新。
      handleMessagesScroll();
    }, 100);
    const uid = useAuthStore.getState().user?.id;
    const fetching = fetchSessionMessagesWithRetry(sid);
    fetching.catch(() => { /* 下面会 await 并处理；这里只防止等副本时先失败被报成未处理 */ });
    // 本机有看过的那一份就先显示，不等网络。断流找回时跳过：那次要的正是副本里还没有的新回答。
    let copy: SessionCopy | null = null;
    if (uid != null && scrollTo === "top") {
      copy = await readSessionCopy(uid, sid);
      if (superseded()) return;
      if (copy) {
        shownEpochRef.current = myEpoch;
        liveBrokenRef.current = true;
        setSessionId(sid);
        syncSessionParam(sid);
        setMessages(copy.messages);
        setCurrentPage(1);
        setHasOlderMessages(copy.hasOlder);
        scrollAfterLoad();
      }
    }
    try {
      const data = await fetching;
      // 等的时候读者已经发了新问题 / 点了别的会话：迟到的结果不能盖掉画面。
      if (superseded()) return;
      const hasOlder = data.total > data.messages.length;
      shownEpochRef.current = myEpoch;
      liveBrokenRef.current = false;
      if (uid != null) void saveSessionCopy(uid, sid, data.messages, hasOlder);
      if (olderLoadedEpochRef.current !== myEpoch) setHasOlderMessages(hasOlder);
      if (copy) {
        const shown = copy.messages;
        setSessionId(sid);
        setMessages((prev) => mergeFreshIntoCopy(prev, shown, data.messages));
        return;
      }
      setSessionId(sid);
      syncSessionParam(sid);
      setMessages(data.messages);
      setCurrentPage(1);
      scrollAfterLoad();
    } catch (err) {
      const kind = sessionLoadFailureKind(err);
      // copy=1：读者看到了本机那一份，不是空白。复查失败次数时两者要分开数。
      if (typeof umami !== "undefined") umami.track("chat_session_load_failed", { kind, silent: silent ? 1 : 0, copy: copy ? 1 : 0 });
      // 只认「没登录 / 无权限 / 已删除」。限流（429）、超时（408）是一时的，副本要留着。
      const refused = kind === "http_401" || kind === "http_403" || kind === "http_404";
      if (refused && uid != null) void removeSessionCopy(uid, sid);
      if (superseded()) return;
      if (copy && !refused) {
        message.info(t("chat.load_session_copy"));
        return;
      }
      if (copy) {
        // 会话已删、无权限或登录失效：副本不该继续摆着。
        setSessionId(undefined);
        setMessages([]);
        setHasOlderMessages(false);
      }
      syncSessionParam(undefined);   // 别把打不开的 id 留在地址栏里
      // 网络类失败（请求已自动重试过仍不行）明说是网络问题、可以再点；会话被删/无权限等仍是原提示
      if (!silent) message.error(t(kind === "network" || kind === "timeout" || kind === "bad_body" ? "chat.load_session_network" : "chat.load_session_failed"));
    }
  }, [syncSessionParam, handleMessagesScroll, scrollToBottom, bumpViewEpoch, t]);

  // 一条回答正常收完后（onDone 记下会话号），等画面更新完再存。
  useEffect(() => {
    const due = copyDueRef.current;
    if (due === null || sending || !user) return;
    copyDueRef.current = null;
    if (due.epoch !== shownEpochRef.current) return;   // 同一刻画面已换成别的会话
    void saveSessionCopy(user.id, due.sid, messages, hasOlderMessages);
  }, [user, sending, messages, hasOlderMessages]);

  // 按 ?s= 恢复会话。**只在挂载后判这一次**，之后 URL 里的 s 一律视为本页面自己
  // 写进去的，不再回头去"恢复"。
  //
  // 守卫必须在读 s 之前就置位。此前它只在真的拿到 s 之后才置位，于是干净进入
  // /chat（没有 s）时守卫一直是 false；等流回传 session_id、syncSessionParam 把
  // ?s= 写进 URL，searchParams 一变这个 effect 就重跑，把**刚写进去的那个 id**
  // 当成历史会话去拉消息 —— 而此刻助手回答还没落库，拿回空数组，setMessages 把
  // 正在流式的对话整个替换掉：页面退回空白首屏，而「停止」按钮还在（sending 没
  // 人动）。用户看到的就是"问第一个问题问到一半，整个对话没了"。
  // 只发生在每次页面加载后的第一问 —— 此后守卫为真。
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const raw = searchParams.get("s");
    if (!raw) return;
    const sid = Number(raw);
    if (!Number.isInteger(sid) || sid <= 0) return;
    // 放进微任务里调：loadSession 第一句就是 await，实际不会同步 setState，但
    // React Compiler 只看调用点、不看 await，会判成 set-state-in-effect（error 级）。
    // 挪进回调既符合规则本意（"外部状态变化时在回调里 setState"），也不改变时序。
    queueMicrotask(() => { loadSession(sid, true); });
  }, [searchParams, loadSession]);

  const loadOlderMessages = async () => {
    if (!sessionId || loadingOlder) return;
    setLoadingOlder(true);
    const epoch = viewEpochRef.current;
    try {
      const nextPage = currentPage + 1;
      const data = await getChatSessionMessages(sessionId, nextPage, 50);
      if (viewEpochRef.current !== epoch) return;   // 等的时候已切到别的会话
      olderLoadedEpochRef.current = epoch;
      setMessages((prev) => {
        const have = new Set(prev.map((m) => m.id));
        return [...data.messages.filter((m) => !have.has(m.id)), ...prev];
      });
      setCurrentPage(nextPage);
      setHasOlderMessages(nextPage * 50 < data.total);
    } catch {
      message.error(t("chat.load_older_failed"));
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleNewChat = () => {
    shownEpochRef.current = bumpViewEpoch();
    liveBrokenRef.current = false;
    setSessionId(undefined);
    syncSessionParam(undefined);
    setMessages([]);
    setHasOlderMessages(false);
    setCurrentPage(1);
    // 必须显式复位这对状态。路径：打开历史会话 → loadSession 故意滚到顶、
    // atBottom 转假、↓ 按钮显示 → 点「新对话」→ messages 清空，但此时 scrollTop
    // 已是 0，内容收缩不会触发 scroll 事件（无需 clamp），所以按钮会留在空首屏
    // 右下角，点了什么也不会发生。handleDeleteSession 走的是同一条路。
    atBottomRef.current = true;
    setShowJumpToBottom(false);
  };

  // 声明在 handleDeleteSession 之前是必需的，不是排版偏好：删除当前会话要中断
  // 流，而 React Compiler 对「引用了声明在自己之后的绑定」会整支放弃编译，连带
  // 把同组件里其它 useCallback 的手写依赖数组判成不可保留（实测 4 个 error）。
  const [streamingId, setStreamingId] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const handleDeleteSession = (sid: number) => {
    Modal.confirm({
      title: t("chat.delete_session_title"),
      content: t("chat.delete_session_confirm"),
      okText: t("chat.delete"),
      cancelText: t("chat.cancel"),
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await deleteChatSession(sid);
          if (user) void removeSessionCopy(user.id, sid);
          if (sessionId === sid) {
            // 删掉正在生成的那个会话时必须先中断流。handleNewChat 只清 messages，
            // 而解锁 `sending` 的唯一出口是 onDone —— 不 abort 的话流会继续跑到
            // 天然结束（首字就要 6-18s，长答案更久），这期间 onToken 在空数组上
            // map（无声无息），输入框却因 `if (!msg || sending) return` 一直发不出
            // 东西。abort 会走 onError→onDone，把 sending/streamingId 一并复位。
            handleCancel();
            handleNewChat();
          }
          refetchSessions();
        } catch {
          message.error(t("chat.delete_failed"));
        }
      },
    });
  };

  // Rename runs through a real Modal rather than Modal.confirm: confirm()'s
  // content is rendered once and never re-rendered, so a controlled <Input>
  // inside it can't show what the user types.
  const [renameTarget, setRenameTarget] = useState<ChatSessionItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);

  const handleOpenRename = useCallback((s: ChatSessionItem) => {
    setRenameTarget(s);
    setRenameValue(s.title || "");
  }, []);

  const handleSubmitRename = useCallback(async () => {
    if (!renameTarget) return;
    const title = renameValue.trim();
    if (!title || title === renameTarget.title) {
      setRenameTarget(null);
      return;
    }
    setRenameSaving(true);
    try {
      await updateChatSession(renameTarget.id, { title });
      setRenameTarget(null);
      refetchSessions();
    } catch {
      message.error(t("chat.rename_failed"));
    } finally {
      setRenameSaving(false);
    }
  }, [renameTarget, renameValue, refetchSessions, t]);

  const handleTogglePin = useCallback(async (s: ChatSessionItem) => {
    try {
      await updateChatSession(s.id, { pinned: !s.pinned });
      refetchSessions();
    } catch {
      message.error(t("chat.pin_failed"));
    }
  }, [refetchSessions, t]);

  const handleFileChange = useCallback(async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    // Reset so picking the same file again fires onChange.
    e.target.value = "";
    if (!file) return;
    if (attachments.length >= MAX_ATTACHMENTS) {
      message.warning(t("chat.attachments_max", { n: MAX_ATTACHMENTS }));
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      message.error(t("chat.attachment_too_large"));
      return;
    }
    setUploadingAttachment(true);
    try {
      const meta = await uploadChatAttachment(file);
      setAttachments((prev) => [...prev, meta]);
      message.success(t("chat.attachment_uploaded", { filename: meta.filename, n: meta.char_count }));
    } catch (err: unknown) {
      const res = (err as { response?: { status?: number; data?: unknown } })?.response;
      // detail 只在后端自己回 JSON 时才有。两种情况下它不是字符串：反向代理
      // 挡下请求时 body 是 HTML 错误页；FastAPI 的 422 里 detail 是数组。
      // 不判类型就 `detail || 兜底`，前者掉进兜底、后者把 [object Object] 甩给用户。
      const raw = (res?.data as { detail?: unknown } | undefined)?.detail;
      const detail = typeof raw === "string" ? raw : undefined;
      // 413 常常不是后端发的：nginx 的 client_max_body_size 先于应用层生效，
      // 回的是一张没有 detail 的 HTML 页。此时说「稍后重试」是误导 —— 重试多少
      // 次都一样，用户需要知道的是文件太大。
      const fallback =
        res?.status === 413 ? t("chat.attachment_too_large") : t("chat.upload_failed");
      message.error(detail || fallback);
    } finally {
      setUploadingAttachment(false);
    }
  }, [attachments.length, t]);

  const handleRemoveAttachment = useCallback((id: number) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const handleSendMessage = useCallback(async (
    text: string,
    // modelOverride：只作用于这一次请求（「换模型重答」），不写回 modelId state、
    // 不落 localStorage —— 输入框里那个默认模型是用户的长期选择，一次试探不该改它。
    // replacedAnswerId：「重新生成 / 详细回答」要替换的那条旧回答，断流后回库找回时要排除它（chatRecovery.ts）。
    options?: {
      hotQuestionId?: number | null;
      origin?: SendOrigin;
      modelOverride?: string;
      detail?: boolean;
      replacedAnswerId?: number;
    },
  ) => {
    const msg = text.trim();
    if (!msg || sending) return;
    const myEpoch = bumpViewEpoch();
    shownEpochRef.current = myEpoch;
    const sessionIdAtSend = sessionId ?? null;
    const effectiveModelId = options?.modelOverride ?? modelId;
    const hotQuestionId = options?.hotQuestionId ?? null;

    // Umami: 只有用户主动发的新问题才记 "chat"（只记字数，不记提问文字）。重试走的是同一条
    // 函数，此前也无条件记一次 —— 30 天里 94 次 chat_retry 每次都把「提问数」多灌
    // 一次，而重发率、断流率的分母正是 chat。派生动作各记各的事件（见 CHAT_EVENTS）。
    if (typeof umami !== "undefined" && !options?.origin) {
      umami.track("chat", {
        chars: msg.length,
        master: activeMasterId ?? "none",
        ...(activeMasterId ? { master_via: masterViaRef.current ?? "gallery" } : {}),
      });
    }

    const userMsg: ChatMessageItem = {
      id: Date.now(),
      role: "user",
      content: msg,
      sources: null,
      created_at: new Date().toISOString(),
    };

    const assistantId = Date.now() + 1;
    setStreamingId(assistantId);
    const assistantMsg: ChatMessageItem = {
      id: assistantId,
      role: "assistant",
      content: THINKING_SENTINEL,
      sources: null,
      created_at: new Date().toISOString(),
      ...(options?.detail ? { detail: true } : {}),
    };

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setInput("");
    setSending(true);
    // Snapshot attachment ids for this send. Don't clear chips yet —
    // if the stream errors before the backend marks them consumed,
    // keeping the chips lets the user retry by hitting Send again
    // (consumed_at IS NULL on the backend means re-use is safe).
    // Cleared in onDone (success path) below.
    const attachmentIdsForSend = attachments.map((a) => a.id);
    // 用户刚按下发送，无条件跟到底部：这一下是用户自己的动作，不是流式推动的
    atBottomRef.current = true;
    setShowJumpToBottom(false);
    scrollToBottom(true);

    const abortController = new AbortController();
    abortRef.current = abortController;

    // 5 min — must exceed backend LLM call budget (120s for reader page_content)
    // plus the fallback chain, otherwise reasoning models on long passages
    // abort mid-stream and surface as "请求失败，请重试".
    const timeoutId = setTimeout(() => abortController.abort(), 300_000);

    // 断流埋点的两个本地计数。放在闭包里而不是 state / ref：每次发送都要一份
    // 全新的，且绝不能在 setMessages 的 updater 里做统计（StrictMode 会跑两遍）。
    //
    // 为什么非要前端来记：中途断流在服务端量不出来。docker logs 里那行
    // "LLM stream broke mid-stream" 随每次部署重建容器而清空；DB 侧也查不到 ——
    // _save_messages 把 user+assistant 两行一起写，断流时一行都不落，而游客
    // 根本不建 session、完全不落库。只有前端知道「这一条流吐没吐过 token」。
    let tokenCount = 0;
    let sawError = false;
    let savedSessionId = sessionId;
    let savedOnServer = false;
    let streamStats: StreamStats | null = null;
    // 断流后正在回库里找已生成的回答：期间气泡保持「生成中」，onDone 不得把它改成失败
    let recovering = false;

    // 响应耗时。和上面两个计数同理放在闭包里：每次发送要一份全新的，且绝不能在
    // setMessages 的 updater 里读时钟（StrictMode 下 updater 会跑两遍）。
    // Date.now() 只在回调里读、从不在渲染期读 —— 渲染期读时钟会被 React
    // Compiler 判为不纯（「已思考 N 秒」那处 :412 已经栽过一次）。
    const startedAt = Date.now();
    let firstTokenMs: number | null = null;
    // 提问编号：断线后凭它接着收（续传，登录与游客都用）；游客另可凭它取回整条答案（10 分钟内一次）。
    const requestId = randomRequestId();
    const guestRequestId = user ? null : requestId;
    // 这次回答中途自动接上过几次（续传 / 重发），只用于埋点
    let resumed: "resume" | "resend" | null = null;
    let partialBeforeResume: string | null = null;

    // 这条回答在 messages 里的 id 会**在流中途变**：后端在 done 之前先发
    // message_id（services/chat.py:1356 → :1361），onMessageId 用真实的
    // chat_messages.id 换掉 Date.now() 占位符。所以任何在 message_id 之后还要
    // 找到这条消息的回调，都必须认这个活变量，不能再认 assistantId ——
    // 2026-08-21 响应耗时上线当天就栽在这里：onDone 按占位符去找，匹配不上，
    // 耗时一个字都没写进去。而游客不落库、收不到 message_id，id 一直是占位符，
    // 所以以游客身份怎么试都是好的，只有登录用户看不到。
    let liveAssistantId = assistantId;
    // 所有「改这条回答」的 setMessages 都必须走这里：id 在**回调时**捕获，而不是在
    // updater 里读活变量。updater 是延后执行的 —— trust_status / sources / message_id
    // / done 常落在同一个 XHR chunk、同一个同步 tick 里到达，等 updater 跑起来时
    // onMessageId 已经把 liveAssistantId 改成真 id，而消息本身还挂着占位符；在
    // updater 里比较活变量就会去找一个此刻不存在的 id，把 sources 与 trust_status
    // 静默丢掉（生产实锤：登录用户流结束时引文不可点、无信任行，刷新后才有）。
    const patchLive = (patch: (m: ChatMessageItem) => ChatMessageItem) => {
      const id = liveAssistantId;
      setMessages((prev) => prev.map((m) => (m.id === id ? patch(m) : m)));
    };

    await sendChatMessageStream(msg, sessionId, activeMasterId, {
      onToken: (content: string) => {
        tokenCount += 1;
        if (firstTokenMs === null) {
          firstTokenMs = Date.now() - startedAt;
          recordFirstTokenMs(firstTokenMs);
          setExpectedFirstTokenS(expectedFirstTokenSeconds());
        }
        patchLive((m) => {
          const current = m.content === THINKING_SENTINEL ? "" : m.content;
          // reasoningText 随首个 token 销毁：被模型自己推翻的中间结论
          // 不能留在屏幕上（渲染层另有一道保险，两道各自独立）。全文移进
          // reasoningFinal，只在回答上方摘要条被用户主动展开时才显示。
          return {
            ...m,
            content: current + content,
            reasoningFinal: m.reasoningText ?? m.reasoningFinal ?? null,
            reasoningText: null,
          };
        });
        scrollToBottom();
      },
      onResume: (kind) => {
        // 断线后自动接上了。"resume"：服务器从头重放这次回答 —— 先把已显示的半截清回「生成中」，
        // 随后的帧会重新填满（思考片段、参考经文、信任行都会重发）；不清就会把同一段字接两遍。
        if (resumed === null) message.info(t("chat.stream.resuming"));
        resumed = kind;
        if (typeof umami !== "undefined") {
          umami.track("chat_resume", { kind, stage: tokenCount > 0 ? "mid_stream" : "no_token" });
        }
        if (kind !== "resume") return;
        tokenCount = 0;
        patchLive((m) => {
          // 记下清空前已显示的半截：万一续传和找回最后都失败，还回去（failLive），不能比不续传时更糟
          if (m.content !== THINKING_SENTINEL && m.content) partialBeforeResume = m.content;
          return { ...m, content: THINKING_SENTINEL, reasoningText: null, reasoningFinal: null };
        });
      },
      onCitationCorrection: (correctedAnswer: string) => {
        // Backend contract (see send_message_stream): no `token` events
        // arrive after `citation_correction`. If that contract is ever
        // broken, a late chunk would append to the corrected answer and
        // re-introduce the hallucination we just stripped.
        patchLive((m) => ({ ...m, content: correctedAnswer }));
      },
      onSources: (sources: ChatSource[]) => {
        patchLive((m) => ({ ...m, sources }));
        // Prefetch each citation's chunk context so the drawer opens instantly.
        for (const s of sources) {
          if (s.text_id == null || s.juan_num == null || s.chunk_index == null) continue;
          if (s.chunk_index < 0) continue;
          queryClient.prefetchQuery({
            queryKey: ["citation-context", s.text_id, s.juan_num, s.chunk_index],
            queryFn: () => getChunkContext(s.text_id, s.juan_num, s.chunk_index ?? 0, 2),
            staleTime: 15 * 60 * 1000,
          });
        }
      },
      onTrustStatus: (trustStatus: ChatTrustStatus) => {
        patchLive((m) => ({ ...m, trust_status: trustStatus }));
      },
      onSearching: (_searchMsg: string) => {
        // 搜索状态由初始占位符 "正在检索经文并生成回答..." 显示，不覆盖 content
      },
      onSearchStep: (step) => {
        // 详细回答的多轮检索：逐步追加到独立字段（与 onRetrieved 同一条约束，绝不碰 content）。
        patchLive((m) => ({ ...m, searchSteps: [...(m.searchSteps ?? []), step] }));
      },
      onReasoning: (r) => {
        // 计时（已思考 N 秒）+ 思考片段活窗。等待的 30-180 秒是买质量的钱
        // （削档已被 90 题 eval 证否），能改的只有等待的感受 —— 推理文本是
        // 现成的可读中文，此前整条丢掉。
        // 与 onRetrieved 同一条承重约束：只写独立字段，绝不碰 content。
        patchLive((m) => {
          const next = { ...m };
          if (next.reasoningSince == null) next.reasoningSince = Date.now();
          if (r.text) {
            // 全量累加、不截尾：打字机组件按前缀吐字，截尾会让前缀失配、
            // 整窗重排跳动。上限由推理预算天然封顶（≤ 数万字，流结束即清），
            // 显示端的活窗高度由 CSS clip 管。
            next.reasoningText = (next.reasoningText ?? "") + r.text;
          }
          return next;
        });
        // 活窗把气泡向下撑高 ~100px，而钉底发生在发送时 —— 不跟滚的话，已可
        // 滚动的对话里活窗整段等待期落在折叠线以下，token 一到又被销毁，用户
        // 从头到尾看不见它（对抗审查实锤的失效场景）。scrollToBottom 非 force
        // 自带「贴底才跟随 + 触发时复判」，用户上滚重读时不会被拽回。
        scrollToBottom();
      },
      onRetrieved: (retrieval) => {
        // 只写独立字段。绝不能写进 content —— THINKING_SENTINEL 是按身份比较的
        // 哨兵，onDone 里「流结束但从未收到 token → 转失败哨兵」的兜底靠它；
        // 一旦 content 被顶掉，用户会永远卡在假的「正在检索…」上且没有重试按钮。
        patchLive((m) => ({ ...m, retrieval }));
      },
      onMessageId: (realId: number) => {
        // Replace the in-flight Date.now() placeholder with the real
        // chat_messages.id so feedback / share buttons target the
        // correct row. Without this, every freshly-streamed message
        // would PUT feedback to a nonexistent id, which is why
        // production feedback rate is currently zero.
        // 旧 id 先捕获进 updater 的闭包再改活变量：updater 是延后执行的，
        // 若先改了活变量，它会去找一个还不存在的 id。
        savedOnServer = true;
        const placeholderId = liveAssistantId;
        liveAssistantId = realId;
        setMessages((prev) =>
          prev.map((m) => (m.id === placeholderId ? { ...m, id: realId } : m)),
        );
      },
      onSessionId: (newSessionId: number) => {
        savedSessionId = newSessionId;
        if (!sessionId) {
          // 等会话号的时候读者可能已点开别的会话：那时改会话号，下一问就会发进错的会话。
          if (shownEpochRef.current === myEpoch) {
            setSessionId(newSessionId);
            syncSessionParam(newSessionId);
          }
          if (user) refetchSessions();
        }
      },
      onTruncated: () => {
        // 截断是产品缺陷的信号（普通问答上限 2000 tokens，对贴长段求白话翻译不够），
        // 单独记一档；分母是 chat + answer_continue。上限先不动，量一周再定（R2b）。
        if (typeof umami !== "undefined") umami.track("answer_truncated");
        patchLive((m) => ({ ...m, truncated: true }));
      },
      onError: (errMsg: string, code?: string) => {
        sawError = true;
        if (shownEpochRef.current === myEpoch) liveBrokenRef.current = true;
        // mid_stream 与 no_token 必须分开：后者前端已能自愈（转失败哨兵 + 给出
        // 重试按钮），前者留下的是一段看似完整的半截答案 —— 没有失败标记、没有
        // 重试按钮，而分享/复制照常可用。分开记才知道真正要修的那部分占多少。
        //
        // 但 stage 只说了「什么时候断的」，没说「为什么断」，而两者的处置完全
        // 不同：配额用完是产品决策，上游超时是运维，空回复是模型选型。带上后端
        // 的 code 才分得开。
        //
        // 「用户按了停止」必须排除：abort 走的也是 onError，而推理模型要等
        // 24-180 秒才吐第一个字（生产日志实测最长 182.95s），等不及手动停止
        // 正是最典型的动作 —— 记进去就是把用户的不耐烦算成系统故障。
        if (typeof umami !== "undefined" && code !== "cancelled") {
          umami.track("chat_stream_error", {
            stage: tokenCount > 0 ? "mid_stream" : "no_token",
            reason: code ?? "unknown",
          });
        }
        // 游客撞上每日额度：把输入框上方的提示换成「已用完 · 登录」并重新显示（哪怕之前
        // 关掉过）。生产 30 天 9 个会话撞了 50 次额度、个个接着再问，只有 3 个去登录 ——
        // 报错只在气泡里，提示条还停在「还可提问 N 次」。
        if (code === "quota" && !user) {
          setGuestQuotaClosed(false);
          void refetchQuota();
        }
        // 连接断了不等于回答没生成：生产上这类断开几乎都在 Cloudflare→浏览器这一段，
        // 后端早已生成完并存库（排查见 chatRecovery.ts）。登录用户的回答在库里，先去找；
        // 游客不落库，找不回，照旧报错。
        // 游客：凭发送时的随机编号去取服务端暂存的答案（10 分钟内、取一次即删）。
        if ((code === "network" || code === "client_timeout" || code === "stalled") && !user && guestRequestId) {
          recovering = true;
          message.info(t("chat.stream.recovering"));
          void (async () => {
            const deadline = Date.now() + 3 * 60_000;
            while (Date.now() < deadline) {
              const got = await getGuestResult(guestRequestId);
              if (got && got.content) {
                const applied = viewEpochRef.current === myEpoch;
                if (typeof umami !== "undefined") {
                  umami.track("chat_recovered", {
                    reason: code,
                    stage: tokenCount > 0 ? "mid_stream" : "no_token",
                    applied: applied ? 1 : 0,
                    seconds: Math.round((Date.now() - startedAt) / 1000),
                    guest: 1,
                  });
                }
                if (!applied) return;
                patchLive((m) => ({
                  ...m,
                  content: got.content,
                  sources: got.sources ?? m.sources,
                  trust_status: got.trust_status ?? m.trust_status,
                  reasoningFinal: m.reasoningText ?? m.reasoningFinal ?? null,
                  reasoningText: null,
                }));
                message.success(t("chat.stream.recovered"));
                return;
              }
              await new Promise((r) => setTimeout(r, 4000));
            }
            patchLive((m) =>
              m.content === THINKING_SENTINEL ? { ...m, content: partialBeforeResume ?? REQUEST_FAILED_SENTINEL } : m,
            );
            message.error(errMsg);
          })();
          return;
        }
        if ((code === "network" || code === "client_timeout" || code === "stalled") && user) {
          recovering = true;
          message.info(t("chat.stream.recovering"));
          void (async () => {
            const sid = await findSavedAnswer(
              { question: msg, sessionId: sessionIdAtSend, startedAt, replacedAnswerId: options?.replacedAnswerId },
              {
                getSessions: getChatSessions,
                getLatestMessages: async (id) => (await getChatSessionMessages(id, 1, 50)).messages,
                sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
                now: Date.now,
              },
            );
            if (sid != null) {
              const applied = viewEpochRef.current === myEpoch;
              if (typeof umami !== "undefined") {
                umami.track("chat_recovered", {
                  reason: code,
                  stage: tokenCount > 0 ? "mid_stream" : "no_token",
                  applied: applied ? 1 : 0,
                  seconds: Math.round((Date.now() - startedAt) / 1000),
                });
              }
              // 用户已经在看别的（发了新问题 / 切了会话）：回答已在会话列表里，不抢画面
              if (!applied) return;
              await loadSession(sid, true, "bottom");
              if (!sessionIdAtSend) refetchSessions();
              message.success(t("chat.stream.recovered"));
              return;
            }
            patchLive((m) =>
              m.content === THINKING_SENTINEL ? { ...m, content: partialBeforeResume ?? REQUEST_FAILED_SENTINEL } : m,
            );
            message.error(errMsg);
          })();
          return;
        }
        message.error(errMsg);
        patchLive((m) =>
          m.content === THINKING_SENTINEL ? { ...m, content: partialBeforeResume ?? REQUEST_FAILED_SENTINEL } : m,
        );
      },
      onStreamStats: (st) => {
        streamStats = st;
      },
      onDone: () => {
        clearTimeout(timeoutId);
        abortRef.current = null;
        setStreamingId(0);
        setSending(false);
        // savedOnServer（收到过真实的消息编号）才算正常收完：连接无声断开时不会报错，但那是半截回答。
        if (shownEpochRef.current === myEpoch) {
          if (sawError || !savedOnServer) liveBrokenRef.current = true;
          else if (!liveBrokenRef.current && savedSessionId) copyDueRef.current = { sid: savedSessionId, epoch: myEpoch };
        }
        // 流结束了，却既没有 error 帧也没有任何 token —— 后端发了个光秃秃的 done。
        // 下面那段兜底会把气泡转成失败哨兵，但服务端不会为此留下任何痕迹，
        // 所以这里单独记一档。sawError 拦住重复计数。
        if (!sawError && tokenCount === 0 && typeof umami !== "undefined") {
          // 诊断（2026-11-28）：收到多少字节、哪些帧——分清「服务端没发正文」「发了没解析」「被截断」
          umami.track("chat_stream_error", {
            stage: "empty_done",
            reason: "silent_done",
            bytes: streamStats?.bytes ?? -1,
            frames: (streamStats?.frames ?? []).join(",").slice(0, 120),
            status: streamStats?.status ?? -1,
            msg_len: msg.length,
          });
        }
        // 中途断过、自动接上并正常收完：与 chat_resume（接上的那一刻）成对，才算得出续传成功率
        if (resumed && !sawError && tokenCount > 0 && typeof umami !== "undefined") {
          umami.track("chat_resume_ok", { kind: resumed, seconds: Math.round((Date.now() - startedAt) / 1000) });
        }
        // Empty completion: the stream ended without ever delivering a token
        // (and without an error frame — e.g. a bare `done`). If the bubble is
        // still the thinking placeholder, nothing will ever replace it and it
        // hangs on the fake "正在检索…" state forever. Convert it to the failure
        // sentinel so the existing retry button renders (mirrors onError). When
        // the backend already sent an `error`, onError ran first and the content
        // is no longer THINKING_SENTINEL, so this is a no-op — safe either way.
        // 同一次 map 里盖上耗时：totalMs 的有无就是「这条是本次会话生成的」，
        // 历史消息读回来时为空，于是不会显示一个没人计过的时间。失败与空回复
        // 也照记 —— 渲染层负责不给失败哨兵显示耗时，判据留在一处就够了。
        const totalMs = Date.now() - startedAt;
        patchLive((m) => {
          const settled = m.content === THINKING_SENTINEL && !recovering
            ? { ...m, content: partialBeforeResume ?? REQUEST_FAILED_SENTINEL }
            : m;
          return { ...settled, firstTokenMs, totalMs };
        });
        // Clear attachment chips only after successful stream completion.
        // On error the chips stay so the user can retry without re-uploading.
        if (attachmentIdsForSend.length > 0) {
          setAttachments((prev) => prev.filter((a) => !attachmentIdsForSend.includes(a.id)));
        }
        refetchQuota();
      },
    }, {
      signal: abortController.signal,
      hotQuestionId,
      regenerate: options?.origin === "regenerate",
      detail: options?.detail,
      // Only send model_id when the user has explicitly picked a non-default
      // model. Treating the default as "no override" lets _resolve_llm_config
      // pick the platform default for whatever LLM_API_URL is configured —
      // important for non-deepseek deployments where forcing a deepseek
      // catalog id would otherwise raise.
      modelId: effectiveModelId === "deepseek:v4-pro" ? null : effectiveModelId,
      attachmentIds: attachmentIdsForSend.length ? attachmentIdsForSend : null,
      clientRequestId: requestId,
    });
  }, [sending, sessionId, activeMasterId, modelId, user, attachments, refetchSessions, refetchQuota, queryClient, scrollToBottom, setShowJumpToBottom, syncSessionParam, loadSession, bumpViewEpoch, t]);

  const handleSend = useCallback(async () => {
    await handleSendMessage(input);
  }, [input, handleSendMessage]);

  // Hoisted so MessageBubble can stay memoised. These depend on `messages`, so
  // their identity changes when the list does — but the memo comparator ignores
  // callback props, and the history is append-only, so a memoised historical
  // bubble keeps a closure over an older `messages` whose relevant prefix (the
  // preceding user question / the message to retry) is unchanged. Feedback uses
  // the functional setMessages form, so it's correct regardless of staleness.
  const handleShareMessage = useCallback((m: ChatMessageItem) => {
    const idx = messages.findIndex((x) => x.id === m.id);
    let question = "";
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === "user") { question = messages[i].content; break; }
    }
    setShareTarget({
      question: question || t("chat.share_default_question"),
      answer: parseFollowUps(m.content).cleanContent,
      sources: m.sources,
    });
  }, [messages, t]);

  const handleRetryMessage = useCallback((m: ChatMessageItem) => {
    const idx = messages.findIndex((x) => x.id === m.id);
    const userMsg = idx > 0 ? messages[idx - 1] : null;
    if (userMsg && userMsg.role === "user") {
      // Behavioural signal: the retry button only appears on a failed answer,
      // so this measures failure-retries (reliability), not regenerate-on-dislike.
      if (typeof umami !== "undefined") {
        umami.track("chat_retry");
      }
      setMessages((prev) => prev.filter((x) => x.id !== m.id && x.id !== userMsg.id));
      handleSendMessage(userMsg.content, { origin: "retry" });
    }
  }, [messages, handleSendMessage]);

  const handleRegenerateMessage = useCallback((m: ChatMessageItem, modelOverride?: string) => {
    const idx = messages.findIndex((x) => x.id === m.id);
    const userMsg = idx > 0 ? messages[idx - 1] : null;
    if (!userMsg || userMsg.role !== "user") return;
    // 对答案不满意才会点：30 天里约 88 次「隔一会儿原样再发同一问题」就是没有这个
    // 按钮的代价。替换而不是追加 —— 后端把旧的那对从上下文里去掉（否则模型多半
    // 照抄），新答案落库时删旧的；游客不落库，只在视图里替换。
    // 换模型重答走同一条替换语义，只多带一个只作用于本次请求的 model 覆盖。
    if (typeof umami !== "undefined") {
      umami.track("chat_regenerate", modelOverride ? { model: modelOverride } : undefined);
    }
    setMessages((prev) => prev.filter((x) => x.id !== m.id && x.id !== userMsg.id));
    handleSendMessage(userMsg.content, { origin: "regenerate", modelOverride, replacedAnswerId: m.id });
  }, [messages, handleSendMessage]);

  // 「详细回答」：同一问题用详细模式重答（替换语义同「重新生成」）。12-03 盲评质量明显更好但更慢，
  // 所以做成读者主动点，而不是默认。
  const handleDetailMessage = useCallback((m: ChatMessageItem) => {
    const idx = messages.findIndex((x) => x.id === m.id);
    const userMsg = idx > 0 ? messages[idx - 1] : null;
    if (!userMsg || userMsg.role !== "user") return;
    if (typeof umami !== "undefined") {
      umami.track("chat_detail");
    }
    setMessages((prev) => prev.filter((x) => x.id !== m.id && x.id !== userMsg.id));
    handleSendMessage(userMsg.content, { origin: "regenerate", detail: true, replacedAnswerId: m.id });
  }, [messages, handleSendMessage]);

  const handleContinueMessage = useCallback((m: ChatMessageItem) => {
    // 带上中断处的结尾：游客不落库、没有服务端历史，光说「继续」模型接不上；
    // 登录用户虽有历史，结尾也帮模型对准断点、少重复。按钮随即收起，免得连点两次
    // 发出两条一样的续写 —— 续写若失败，失败气泡自带重试。
    if (typeof umami !== "undefined") umami.track("answer_continue");
    const tail = parseFollowUps(m.content).cleanContent.trimEnd().slice(-80);
    setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, truncated: false } : x)));
    handleSendMessage(t("chat.continue_prompt", { tail }), { origin: "continue" });
  }, [handleSendMessage, t]);

  const handleSourceClick = useCallback((s: ChatSource, phase?: SourceClickPhase, quote?: string) => {
    // Behavioural signal, mirroring inline citation clicks: opening a source
    // from the persistent list is engagement with / trust in the retrieved text.
    // phase=retrieved：答案还没来、用户先点开了原文 —— 单独可分，别混进流末的点击。
    if (typeof umami !== "undefined") {
      umami.track("source_click", phase ? { text_id: s.text_id, phase } : { text_id: s.text_id });
    }
    // 无段级锚点时 chunkIndex = -1：抽屉按整卷打开，不整页跳走。
    const chunkIndex = s.chunk_index ?? -1;
    setCitationTarget({
      textId: s.text_id,
      juanNum: s.juan_num,
      chunkIndex,
      titleZh: s.title_zh ?? "",
      // 定位卡片带上命中窗口，抽屉高亮那一句
      ...(quote ? { quote } : {}),
    });
  }, []);

  const handleFeedbackMessage = useCallback((m: ChatMessageItem, dir: "up" | "down") => {
    const newFeedback = m.feedback === dir ? null : dir;
    setMessages((prev) => prev.map((x) => x.id === m.id ? { ...x, feedback: newFeedback } : x));
    updateChatMessageFeedback(m.id, newFeedback as "up" | "down" | null).catch(() => {
      setMessages((prev) => prev.map((x) => x.id === m.id ? { ...x, feedback: m.feedback } : x));
    });
  }, []);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // 同一个 matchMedia 包装，这里判的是「宽屏」而非窄屏。
  const wideDesktop = useNarrowViewport(SIDEBAR_WIDE_QUERY);
  const shortViewport = useNarrowViewport(COMPOSER_SHORT_VIEWPORT_QUERY);
  const inConversation = messages.length > 0;
  const composerRows = useMemo(
    () => composerAutoSize(inConversation, shortViewport),
    [inConversation, shortViewport],
  );
  const sidebarExpandedW = wideDesktop ? SIDEBAR_EXPANDED_W_WIDE : SIDEBAR_EXPANDED_W;

  // 键盘快捷键（Esc 停止 / Ctrl·⌘+K 新对话 / ↑ 召回上一问 / 「/」聚焦 / ? 说明）。
  // 逻辑全在 useChatShortcuts，这里只接线。
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const lastUserText = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return messages[i].content;
    }
    return null;
  }, [messages]);
  const handleRecallLastQuestion = useCallback((text: string) => {
    setInput(text);
    // 光标放到末尾：受控值在下一帧才写进 DOM。
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);
  const toggleShortcutsHelp = useCallback(() => setShortcutsHelpOpen((v) => !v), []);
  useChatShortcuts({
    sending,
    inputRef,
    onStop: handleCancel,
    onNewChat: handleNewChat,
    lastUserText,
    onRecall: handleRecallLastQuestion,
    onToggleHelp: toggleShortcutsHelp,
  });

  // 带 ?master= 的自动发送链接（fojin.ai 首屏提问框）要等祖师列表回来：列表未到时
  // activeMasterId 为 null，此刻发送会把问题当「通用助手」发出。列表请求失败就不再等，
  // 按通用助手发，总比吞掉用户已经按过的回车好。
  const waitForMasters = !!searchParams.get("master") && mastersData === undefined && !mastersError;

  // Handle pre-filled message from URL params (e.g. from "Ask XiaoJin" button on reader page)
  useEffect(() => {
    // 自动发送只认两种显式意图：带 context（阅读页「问小津」）和 send=1
    // （首页小津气泡——用户在气泡里已经按过回车，落地再要他点一次等于吞掉
    // 那次回车）。裸 ?q= 仍然只填不发，由上面 input 的 useState 初值消费——
    // 那种 URL 会被收藏分享，自动发送等于每打开一次烧一次配额。别在这儿
    // setInput：react-hooks/set-state-in-effect 会红（实测），而且多绕一帧。
    const msg = autoSendMessage(searchParams);
    if (msg === null || autoSentRef.current) return;

    const consume = (andSend: boolean) => {
      autoSentRef.current = true;
      // 发送前把参数从 URL 抹掉：send=1 的链接刷新/回退时不该重发重扣配额。
      setSearchParams({}, { replace: true });
      if (andSend) void handleSendMessage(msg);
    };
    if (!mayAutoSend()) {
      // 凭空打开的链接（爬虫就是这样进来的）：问题已填在输入框里，等第一次真人输入再发。
      // 那一下若落在输入区，说明人要自己改或自己按发送——交给他，不抢着发：
      // 抢发会让紧跟着的点击落到刚变成「停止」的按钮上。
      return onceHumanInput((e) => {
        if (e.target instanceof Element && e.target.closest(".chat-input-shell")) consume(false);
        // 祖师列表还没到：已经知道有人在了，列表一到这个 effect 重跑就发
        else if (!waitForMasters) consume(true);
      });
    }
    if (!waitForMasters) consume(true);
  }, [searchParams, setSearchParams, handleSendMessage, waitForMasters]);

  /** 去配 Key。带上来源与当前会话，好让 /profile 给出一个能真正返回原会话的按钮 ——
   *  sessionId 只是组件 state，离开 /chat 就没了，光有「返回」会落在空白新对话上。 */
  const goConfigureKey = useCallback(() => {
    const q = new URLSearchParams({ tab: "apikey", from: "chat" });
    if (sessionId !== undefined) q.set("s", String(sessionId));
    navigate(`/profile?${q.toString()}`);
  }, [navigate, sessionId]);

  const handleExport = useCallback(() => {
    if (messages.length === 0) {
      message.warning(t("chat.export_empty"));
      return;
    }
    const sessionTitle = sessions?.find((s) => s.id === sessionId)?.title || t("chat.new_chat");
    const now = new Date().toLocaleString("zh-CN");
    let md = `# ${sessionTitle}\n${t("chat.export_time", { time: now })}\n\n`;
    for (const m of messages) {
      if (m.role === "user") {
        md += `## ${t("chat.export_role_user")}\n${m.content}\n\n`;
      } else {
        const { cleanContent } = parseFollowUps(m.content);
        md += `## ${t("chat.export_role_assistant")}\n${cleanContent}\n\n`;
        if (m.sources && m.sources.length > 0) {
          md += `**${t("chat.export_sources_label")}**\n`;
          for (const s of m.sources) {
            const title = s.title_zh
              // 导出的 .md 是给人读的：经名跟随导出时的界面语言，与用户屏幕上
              // 刚看到的 chip 一致，否则文件里的《雜阿含經》对不上页面的《杂阿含经》。
              ? t("chat.export_source_titled", { title: localizeTitle(s.title_zh, i18n.language), n: s.juan_num })
              : t("chat.export_source_untitled", { id: s.text_id, n: s.juan_num });
            md += `- 📖 ${title}${versionSuffix(s.urn, i18n.language)} (${Math.round(s.score * 100)}%)\n`;
          }
          md += "\n";
        }
      }
    }
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sessionTitle}-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }, [messages, sessions, sessionId, t, i18n.language]);

  // 「登录状态已过期」横幅的出现条件（判据的来由见渲染处注释）。提到这里是因为
  // 游客横幅要据它让位：输入区上方同一时刻最多一条，过期说明优先。
  const sessionExpiredBanner = !!quota && !quota.authenticated && (expired || !!user);

  // 游客输入区横幅的两个来源（渲染处合成一条，见那里的注释）。
  // 配额：过期者此刻确实是游客，但对他说「登录后额度更多」是答非所问 ——
  // 他刚才就是登录状态，这一条让位给下面那句过期说明（!expired）。
  const guestBannerQuota = !user && !expired && !keyStatus?.has_api_key && !!quota && quota.remaining >= 0
    && !guestQuotaClosed;
  // 保存提示同理让位给过期说明：401 已清掉 user，过期者首答后 !user 成立，两条会叠在
  // 一起说同一件事（去登录、否则对话不进账号）。过期那条的「重新登录」走的是同一个
  // goLoginKeepingTranscript，保存这条路并没有丢。
  const guestBannerSaveHint = !user && !sending && !saveHintDismissed && !sessionExpiredBanner
    && messages.some((m) => m.role === "assistant" && m.content !== REQUEST_FAILED_SENTINEL);

  return (
    <>
      <Helmet><title>{t("chat.page_title")}</title></Helmet>
      {/* className 是必需的，不是装饰：这个外壳的 display:flex 写在行内样式里，
          而行内样式没有任何 CSS 选择器够得到 —— 于是 global.css 里那条
          「移动端把引用面板铺满宽度」的规则结构上不可能生效为「堆叠」，面板
          只会在同一行里把对话列挤成 0 宽。给它一个类名，断点才改得动
          flex-direction。 */}
      {/* 空态打上 chat-shell--empty：手机上（≤768px）据此放开锁高，让标题/横幅/输入框/
          建议卡片按内容铺开、整页滚动；有对话后去掉，恢复锁高 + 输入框钉底。 */}
      <div className={`chat-shell${messages.length === 0 ? " chat-shell--empty" : ""}`}>

        {/* Mobile sidebar drawer (logged in only) */}
        {user && sidebarOpen && (
          <>
            <div className="chat-sidebar-overlay" onClick={() => setSidebarOpen(false)} />
            <div className="chat-sidebar-drawer">
              <Button className="chat-sidebar-new" icon={<PlusOutlined />} block onClick={() => { handleNewChat(); setSidebarOpen(false); }}>{t("chat.new_chat")}</Button>
              <div className="chat-session-list" style={{ flex: 1, overflow: "auto", marginTop: 8 }}>
                {groupedSessions.map((group) => (
                  <div key={group.label}>
                    <div style={{ fontSize: 11, color: "var(--fj-ink-muted)", opacity: 0.6, padding: "6px 12px 2px", fontWeight: 500 }}>
                      {t(group.label)}
                    </div>
                    {group.items.map((s) => (
                      <SessionRow
                        key={s.id}
                        s={s}
                        active={sessionId === s.id}
                        onSelect={(id) => { loadSession(id); setSidebarOpen(false); }}
                        onRename={handleOpenRename}
                        onTogglePin={handleTogglePin}
                        onDelete={handleDeleteSession}
                      />
                    ))}
                  </div>
                ))}
              </div>
              <div className="chat-sidebar-foot">
                <Button icon={<SettingOutlined />} block type="text" size="small"
                  style={{ color: "var(--fj-ink-muted)", fontSize: 12 }}
                  onClick={() => { goConfigureKey(); setSidebarOpen(false); }}>
                  {keyStatus?.has_api_key ? `${t("chat.key_configured")} (${keyStatus.provider})` : t("chat.configure_key")}
                </Button>
              </div>
            </div>
          </>
        )}

        {/* Sidebar (desktop, logged in only) */}
        {/* 展开宽：≥1440px 为 264，以下 220（理由见 SIDEBAR_EXPANDED_W 注释）。 */}
        {user && <div style={{ width: sidebarCollapsed ? 48 : sidebarExpandedW, flexShrink: 0, display: "flex", flexDirection: "column", gap: 8, transition: "width 0.18s ease" }}
             className="chat-sidebar"
             data-collapsed={sidebarCollapsed || undefined}>
          <Tooltip title={sidebarCollapsed ? t("chat.expand_sidebar") : t("chat.collapse_sidebar")} placement="right">
            <Button
              type="text"
              size="small"
              className={sidebarCollapsed ? "chat-rail-btn" : undefined}
              icon={sidebarCollapsed ? <RailSidebarIcon /> : <MenuFoldOutlined />}
              onClick={toggleSidebarCollapsed}
              aria-label={sidebarCollapsed ? t("chat.expand_sidebar") : t("chat.collapse_sidebar")}
              style={{ alignSelf: sidebarCollapsed ? "center" : "flex-end", color: "var(--fj-ink-muted)" }}
            />
          </Tooltip>
          {/* 收起态是一条图标轨：按钮去掉边框、统一 32×32 居中。带边框的方块在
              48px 宽的窄轨里会显得又挤又重，这也是它和 ChatGPT 观感差最多的地方。 */}
          <Tooltip title={t("chat.new_chat_shortcut", { n: `${MOD_KEY_LABEL} K` })} placement="right">
            <Button
              icon={sidebarCollapsed ? <RailNewChatIcon /> : <PlusOutlined />}
              type={sidebarCollapsed ? "text" : "default"}
              className={sidebarCollapsed ? "chat-rail-btn" : "chat-sidebar-new"}
              block={!sidebarCollapsed}
              onClick={handleNewChat}
              aria-label={t("chat.new_chat")}
            >
              {!sidebarCollapsed && t("chat.new_chat")}
            </Button>
          </Tooltip>
          {/* 搜索在收起态原本整个消失。这里给它一个入口：点开即展开并聚焦。
              显示条件与展开态的搜索框严格一致，否则会展开出一个没有搜索框的侧栏。 */}
          {sidebarCollapsed && sessions && sessions.length > 5 && (
            <Tooltip title={t("chat.search_sessions_label")} placement="right">
              <Button
                type="text"
                className="chat-rail-btn"
                icon={<RailSearchIcon />}
                onClick={handleRailSearch}
                aria-label={t("chat.search_sessions_label")}
              />
            </Tooltip>
          )}
          {/* 最近聊天：展开侧栏露出会话列表。与"展开侧栏"按钮动作相同、意图不同 ——
              一个是"开合面板"，一个是"我的旧对话在哪"。ChatGPT 同样两个都给。
              不设显示条件：一个会话都没有时展开出空列表，正好告诉新用户以后
              会话会出现在这里。 */}
          {sidebarCollapsed && (
            <Tooltip title={t("chat.recent_chats")} placement="right">
              <Button
                type="text"
                className="chat-rail-btn"
                icon={<RailChatsIcon />}
                onClick={() => setCollapsed(false)}
                aria-label={t("chat.recent_chats")}
              />
            </Tooltip>
          )}
          {!sidebarCollapsed && sessions && sessions.length > 5 && (
            // 与上方「新对话」同高同圆角（.chat-sidebar-search）。原先 size="small"
            // 只有 21px 高、12px 字，像一个裸输入框挂在 32px 按钮下面。
            <Input
              ref={sessionSearchRef}
              className="chat-sidebar-search"
              placeholder={t("chat.search_sessions")}
              aria-label={t("chat.search_sessions_label")}
              prefix={<RailSearchIcon />}
              allowClear
              value={sessionFilter}
              onChange={(e) => setSessionFilter(e.target.value)}
            />
          )}
          {!sidebarCollapsed && <div className="chat-session-list" style={{ flex: 1, overflow: "auto", marginTop: 8 }}>
            {groupedSessions.map((group) => (
              <div key={group.label}>
                <div style={{ fontSize: 11, color: "var(--fj-ink-muted)", opacity: 0.6, padding: "6px 12px 2px", fontWeight: 500 }}>
                  {t(group.label)}
                </div>
                {group.items.map((s) => (
                  <SessionRow
                    key={s.id}
                    s={s}
                    active={sessionId === s.id}
                    onSelect={loadSession}
                    onRename={handleOpenRename}
                    onTogglePin={handleTogglePin}
                    onDelete={handleDeleteSession}
                  />
                ))}
              </div>
            ))}
          </div>}
          {/* 收起态原本连 Key 状态一起消失了 —— 但「有没有配 Key」直接决定问答
              能不能用，是这条轨上唯一必须留住的状态。压成一个图标沉到底部。 */}
          {sidebarCollapsed && (
            <>
              <div style={{ flex: 1 }} />
              <Tooltip
                placement="right"
                title={keyStatus?.has_api_key
                  ? `${t("chat.key_configured")} (${keyStatus.provider})`
                  : t("chat.configure_key")}
              >
                <Button
                  type="text"
                  className="chat-rail-btn"
                  icon={<RailSettingsIcon />}
                  onClick={goConfigureKey}
                  aria-label={t("chat.configure_key")}
                />
              </Tooltip>
            </>
          )}
          {!sidebarCollapsed && (
            <div className="chat-sidebar-foot">
              <Button icon={<SettingOutlined />} block type="text" size="small"
                style={{ color: "var(--fj-ink-muted)", fontSize: 12 }}
                onClick={goConfigureKey}>
                {keyStatus?.has_api_key ? `${t("chat.key_configured")} (${keyStatus.provider})` : t("chat.configure_key")}
              </Button>
            </div>
          )}
        </div>}

        {/* Chat area */}
        <div className="chat-main-column" style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          {/* Chat header: mobile toggle + export */}
          <div style={{ display: "flex", marginBottom: 4 }}>
            <div className="chat-column-inner" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              {user ? (
                <Button
                  className="chat-mobile-toggle"
                  type="text"
                  icon={<MenuOutlined />}
                  onClick={() => setSidebarOpen(true)}
                >
                  {t("chat.session_list")}
                </Button>
              ) : <div />}
              {messages.length > 0 && (
                <Tooltip title={t("chat.export_tooltip")}>
                  <Button
                    type="text"
                    icon={<DownloadOutlined />}
                    onClick={handleExport}
                    style={{ color: "var(--fj-ink-muted)" }}
                  />
                </Tooltip>
              )}
            </div>
          </div>
          {/* fojin平台交流群邀请：只对服务器名单里的已登录用户出现（后端判定），其余人渲染为空 */}
          <CommunityInvite userId={user?.id ?? null} />
          {/* Messages */}
          {/* chat-msgs-scroll 只给手机空态的 CSS 用（global.css ≤768px 块）：那里外壳
              高度是 auto，下面 .chat-msgs-empty 的 min-height:100% 解析不出来，
              得让这个滚动容器自己当 flex 列把剩余高度交给 lead 撑高块。 */}
          <div
            ref={messagesScrollRef}
            className="chat-msgs-scroll"
            onScroll={handleMessagesScroll}
            style={{ flex: messages.length === 0 ? "1 1 auto" : 1, overflow: "auto", padding: "16px 0" }}
          >
            <div className={messages.length === 0 ? "chat-column-inner chat-msgs-empty" : "chat-column-inner"}>
            <div ref={messagesTopRef} />
            {messages.length === 0 && <div className="chat-hero-lead" />}
            {hasOlderMessages && (
              <div style={{ textAlign: "center", marginBottom: 12 }}>
                <Button size="small" type="text" loading={loadingOlder} onClick={loadOlderMessages}
                  style={{ color: "var(--fj-ink-muted)", fontSize: 12 }}>
                  {t("chat.load_older")}
                </Button>
              </div>
            )}
            {messages.length === 0 && (
              <div style={{ textAlign: "center", padding: "0 24px 14px", color: "var(--fj-ink-muted)" }}>
                {selectedMaster && (
                  <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
                    <MasterSeal text={Array.from(selectedMaster.name_zh).slice(0, 2).join("")} size={40} />
                  </div>
                )}
                <div className="chat-hero-title">
                  {t("chat.title")}
                </div>
                {/* 只留「可核对」这一句。原来上面还有一行「可以问我关于佛经内容、
                    佛教历史、经典翻译等问题」，那是第三次重复：下方四张卡片
                    （白话翻译/经文解读/对比辨析/佛教史话）把同样三个类目演示得更
                    具体、还可点，输入框 placeholder 也在轮播真实例题。而这一句是
                    整个首屏唯一说明「答案可以被核对」的地方 —— 它是差异点，
                    且措辞是「你可以核对」而非「我保证正确」。 */}
                <div style={{ fontSize: 13, lineHeight: 1.7 }}>
                  {t("chat.subtitle")}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <MessageBubble
                key={m.id}
                m={m}
                isStreaming={streamingId === m.id}
                sending={sending}
                isLast={i === messages.length - 1}
                expectedFirstTokenS={expectedFirstTokenS}
                regenerateModels={regenerateModels}
                user={user}
                markdownComponents={markdownComponents}
                onSuggestionClick={handleSendMessage}
                onShare={handleShareMessage}
                onRetry={handleRetryMessage}
                onContinue={handleContinueMessage}
                onRegenerate={handleRegenerateMessage}
                onDetail={handleDetailMessage}
                onFeedback={handleFeedbackMessage}
                onSourceClick={handleSourceClick}
                onOpenCitationPanel={handleOpenCitationPanel}
                question={m.role === "assistant" && messages[i - 1]?.role === "user" ? messages[i - 1].content : ""}
              />
            ))}
            {/* Streaming cursor is shown inline via ▌ in the message bubble */}
            <div ref={bottomRef} />
            {/* 「回到底部」：sticky + height:0 的锚点，贴在滚动视口下沿且不占布局
                空间 —— 不用给滚动容器套 position:relative 的外层包裹，避免扰动
                空状态那套「上下撑高块均分」的 flex 链。 */}
            <div className="chat-jump-anchor">
              {showJumpToBottom && (
                <button
                  type="button"
                  className="chat-jump-bottom"
                  aria-label={t("chat.jump_to_bottom")}
                  title={t("chat.jump_to_bottom")}
                  onClick={() => {
                    atBottomRef.current = true;
                    setShowJumpToBottom(false);
                    scrollToBottom(true);
                  }}
                >
                  <DownOutlined />
                </button>
              )}
            </div>
            </div>
          </div>

          {/* Input */}
          {/* 顶部横线必须画在 840px 的内列上，不能画在满宽外层：根容器改满宽后
              外层宽达 chat area 全宽（1920 屏上 1620px），横线会比它要分隔的对话列
              左右各悬空约 390px，成为一条两端不着地的孤线。 */}
          <div style={{ paddingBottom: 12 }}>
            <div
              className="chat-column-inner"
              style={{
                paddingTop: 12,
                borderTop: messages.length === 0 ? undefined : "1px solid rgba(217,208,193,0.5)",
              }}
            >
            {/* 游客转化钩子：拿到第一条成功回复后提示保存历史（可关闭，14 天
                静默）。固定在输入区上方而非消息流末尾：消息流尾部的 mount 受
                scrollToBottom 时序影响可能落在视口外，用户永远看不到。
                排除失败哨兵回复——在报错下面劝人"保存这段对话"很荒谬。

                它与游客配额说明合成**一条**横幅：两条说的是同一件事（去登录），
                只是理由不同；首答之后两条叠在一起，手机上约 130px 压缩消息区
                （2026-10-10 生产 390px 实测）。两者都该出现时，一行里同时给出
                剩余次数与「登录保存」；只有一方成立时显示那一方的原文案。
                出现条件沿用合并前的两条，唯一的增补是保存提示让位给下面的
                「登录状态已过期」（见 guestBannerSaveHint 的注释）——三条横幅
                （此条 / 过期 / 登录用户额度）由此两两互斥，输入区上方最多一条。 */}
            {guestBannerSaveHint || guestBannerQuota ? (
              <GuestNote
                warn={!!(guestBannerQuota && quota && quota.remaining <= 2)}
                text={[
                  guestBannerQuota && quota
                    ? quota.remaining <= 0
                      ? t("chat.guest_note_exhausted")
                      : t("chat.guest_note_quota", { n: quota.remaining })
                    : null,
                  guestBannerSaveHint ? t("chat.guest_note_unsaved") : null,
                ].filter(Boolean).join(" · ")}
                cta={guestBannerSaveHint ? t("chat.guest_save_hint_cta") : t("chat.guest_note_login")}
                onCta={guestBannerSaveHint ? goLoginKeepingTranscript : () => navigate("/login")}
                closeLabel={t("chat.guest_note_dismiss")}
                onClose={() => {
                  if (guestBannerSaveHint) dismissSaveHint();
                  if (guestBannerQuota) setGuestQuotaClosed(true);
                }}
              />
            ) : !user && !expired && quotaPending ? (
              /* 游客配额提示的占位：配额接口回来前提示不存在，回来后插进输入框上方，
                 把输入框和建议卡片往下推（2026-11-08 本地 360×641 游客实测 CLS 0.182）。
                 游客身份此刻已确定，先放一条同尺寸但不可见的提示占住高度。 */
              <GuestNote
                hidden
                text={t("chat.guest_note_quota", { n: 10 })}
                cta={t("chat.guest_note_login")}
                closeLabel={t("chat.guest_note_dismiss")}
              />
            ) : null}
            {/* 宗风 selector lives in the composer toolbar below (.chat-lineage-btn).
                It used to be a grey <Select> reading "通用助手" — the 15 master
                personas, this product's sharpest differentiator, hid inside it. It
                then became a full-width row to state the chosen lineage plainly;
                the toolbar control keeps that plain text label while giving the
                row's vertical space back to the first screen. Wording is
                "依此宗风解经", never "和祖师聊天" — you are choosing an
                interpretive lens, not a chat character. */}
            <DraggableModal
              open={galleryOpen}
              onCancel={() => setGalleryOpen(false)}
              width={880}
              title={t("chat.gallery_title")}
            >
              <MasterGallery
                selectedId={masterId}
                onSelect={(id) => {
                  setMasterId(id);
                  setGalleryOpen(false);
                  masterViaRef.current = id ? "gallery" : null;
                  if (typeof umami !== "undefined") {
                    umami.track("master_select", { master: id ?? "general" });
                  }
                }}
                onOpenSource={(textId, juan) =>
                  window.open(`/texts/${textId}/read?juan=${juan}`, "_blank", "noopener")
                }
              />
            </DraggableModal>
            {/* 「登录态是自己死的」这件事，只能靠标记传下来：401 拦截器会先
                logout() 把 user 清空，此后 user==null 与「从没登录过」完全一样。
                这里不能只判 user —— 实测那样横幅只在 401 到达前闪一下就没了。

                为什么必须说出来：/chat/quota 对过期 token 返回的是 200 + 游客
                数字（不是 401），而 /chat/stream 走同一套鉴权，过期后配额降为
                按 IP 共享的 10 次、会话不再存进账号。用户以为自己登着录，实际
                提问正被算作游客、历史正在丢。 */}
            {/* 判据只有一个：**服务端此刻说不认识这张票**。`expired` 标记只负责在
                这个前提下区分「你的登录刚死」和「你本来就是游客」，它自己没有
                宣布过期的权力——它存在 sessionStorage 里，活得过页面重载、也活得过
                浏览器「恢复上次标签页」，而全项目只有 setAuth/logout 会清它。让它
                单独驱动横幅，一条残留标记就能在一个完全有效的会话上长期说谎
                （2026-08-18 user 638 反复看到的正是这个）。 */}
            {sessionExpiredBanner && (
              <Alert
                message={
                  <span>
                    {t("chat.session_expired")}
                    {/* 复用游客 CTA 的那条路：先暂存当前对话再跳登录。过期期间
                        发出的消息本来就没进账号，直接 navigate 会当场销毁它们。
                        returnTo 也在同一个函数里写好（sessionStorage，见 LoginPage）。 */}
                    <a onClick={goLoginKeepingTranscript}>
                      {t("chat.session_expired_action")}
                    </a>
                  </span>
                }
                type="warning" showIcon closable
                style={{ marginBottom: 8, fontSize: 12 }}
              />
            )}
            {/* 登录用户此前在这里什么都看不到 —— 撞到上限是毫无预警的。
                remaining 对自带 Key 的用户是 -1，所以 >= 0 已经把他们排除掉了。
                authenticated 这一项不能省：token 过期时后端回的是匿名配额，
                少了它就会把游客的 10 次当成这位登录用户的余额报出去。 */}
            {user && quota && quota.authenticated && quota.remaining >= 0 && quota.remaining <= LOW_QUOTA_THRESHOLD && (
              <Alert
                message={
                  <span>
                    {t("chat.quota_low", { remaining: quota.remaining })}
                    <a onClick={goConfigureKey}>{t("chat.quota_low_action")}</a>
                  </span>
                }
                type={quota.remaining <= 3 ? "error" : "warning"} showIcon closable
                style={{ marginBottom: 8, fontSize: 12 }}
              />
            )}
            <div className="chat-input-shell">
              <Input.TextArea
                ref={(instance) => { inputRef.current = instance?.resizableTextArea?.textArea ?? null; }}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onPressEnter={(e) => {
                  if (e.shiftKey) return;
                  e.preventDefault();
                  handleSend();
                }}
                // 占位符固定一句「问问小津」。示例问题已经在首屏卡片和回答下方的「相关问题」里，
                // 再在输入框里轮播一遍只是噪音（Tab 轮换示例的功能随之撤掉）。
                placeholder={t("chat.input_placeholder")}
                // 生成中照样可以打字（首字常要等 20–60 秒，用户可以先写下一问）；
                // 只是发不出去 —— 回车在 handleSendMessage 里被 sending 挡下，草稿原样留着。
                autoSize={composerRows}
                variant="borderless"
                style={{ fontFamily: '"Noto Serif SC", serif', fontSize: 16, resize: "none" }}
              />
              {attachments.length > 0 && (
                <div className="chat-input-chips">
                  {attachments.map((a) => (
                    <Tag
                      key={a.id}
                      closable
                      onClose={() => handleRemoveAttachment(a.id)}
                      color="default"
                      style={{ margin: 0 }}
                    >
                      {a.filename} · {(a.size_bytes / 1024).toFixed(1)} KB
                    </Tag>
                  ))}
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept={ATTACHMENT_ACCEPT}
                onChange={handleFileChange}
                style={{ display: "none" }}
              />
              <div className="chat-input-toolbar">
                <Tooltip title={t("chat.attachment_tooltip")}>
                  <Button
                    type="text"
                    size="small"
                    icon={uploadingAttachment ? <Spin size="small" /> : <PlusOutlined />}
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploadingAttachment || attachments.length >= MAX_ATTACHMENTS}
                  />
                </Tooltip>
                <Tooltip title={t("chat.change_master")}>
                  <Button
                    type="text"
                    size="small"
                    className="chat-lineage-btn"
                    onClick={() => setGalleryOpen(true)}
                  >
                    {/* 不放印章：18px 的 MasterSeal 字号只有 6px（size*0.32），两个汉字
                        挤成一团认不出，而紧邻的文字标签已经把名号写明了。变化的文字
                        本身就是「已选宗风」的指示器。印章留在空状态 hero 里 —— 那里
                        它 40px、字号 13px 可读，且不与名号重复（hero 标题是产品名）。 */}
                    <span>{selectedMaster ? selectedMaster.name_zh : t("chat.general_assistant")}</span>
                    <DownOutlined style={{ fontSize: 10 }} />
                  </Button>
                </Tooltip>
                <ChatModelSelector value={modelId} onChange={handleModelChange} onConfigureKey={goConfigureKey} />
                <span className="chat-input-spacer" />
                {/* 发送与停止是同一位置的圆形图标钮（对标 ChatGPT / Claude）：
                    空输入时发送钮置灰；生成中原地变成 ■。不再用红色描边 —— 停止不是出错。
                    钮上没有文字，名字由 aria-label 给出。 */}
                {sending ? (
                  <Tooltip title={t("chat.stop_tooltip")}>
                    <Button
                      shape="circle"
                      className="chat-send-btn chat-send-btn--stop"
                      aria-label={t("chat.stop")}
                      aria-keyshortcuts="Escape"
                      icon={<span className="chat-stop-square" aria-hidden />}
                      onClick={handleCancel}
                    />
                  </Tooltip>
                ) : (
                  <Button
                    type="primary"
                    shape="circle"
                    className="chat-send-btn"
                    aria-label={t("chat.send", "发送")}
                    icon={<ArrowUpOutlined />}
                    onClick={handleSend}
                    disabled={!input.trim()}
                  />
                )}
              </div>
            </div>
              {selectedMaster && (
                <div className="mg-disclaimer" style={{ marginTop: 8 }}>
                  {t("chat.master_disclaimer")}
                </div>
              )}
              {/* 研读记忆「接着研读」：只给登录读者、普通问答（选了祖师时记忆不进提示词，入口也不出） */}
              {messages.length === 0 && token && !selectedMaster && <StudyContinueStrip />}
              {/* 建议卡片的占位。空态整组（标题/输入框/卡片）由 lead 与 trail 两个撑高块
                  上下均分剩余高度而居中，卡片却要等接口回来才渲染：卡片一出现整组变高，
                  居中点上移，输入框连同标题往上跳 113px（2026-11-08 真机 Chrome
                  360×641 实测 CLS 0.125 / 0.151，跳在打开后约 1.3s）。首次请求期间先按
                  真卡同结构摆出同样数量的空卡，把高度占住。
                  不用 .chat-hero-card 类名：点击逻辑与测试都按它找真卡。
                  只在「还没有数据」时出现；「换一批」重取时旧卡片还在，不需要占位。 */}
              {messages.length === 0 && welcomeCardsData === undefined && welcomeCardsLoading && (
                <div aria-hidden="true">
                  <div className="chat-hero-cards">
                    {Object.keys(HOT_QUESTION_CATEGORY_SLUGS).map((k) => (
                      <div key={k} className="chat-hero-card-skeleton">
                        <span className="chat-hero-card-tag">&nbsp;</span>
                        <span>&nbsp;</span>
                      </div>
                    ))}
                  </div>
                  {/* 与下方「换一批」那一行（marginTop 8 + small 按钮 24px）等高 */}
                  <div style={{ marginTop: 8, height: 24 }} />
                </div>
              )}
              {messages.length === 0 && (welcomeCardsData?.questions?.length ?? 0) > 0 && (
                <>
                  <div className="chat-hero-cards">
                    {(welcomeCardsData?.questions ?? []).map((card: HotQuestionCard) => (
                      <button
                        key={card.id}
                        type="button"
                        className="chat-hero-card"
                        onClick={() => handleSendMessage(card.display_text, { hotQuestionId: card.id })}
                      >
                        <span className="chat-hero-card-tag">
                          {t(`chat.hot_question_category_${HOT_QUESTION_CATEGORY_SLUGS[card.category]}`, card.category)}
                        </span>
                        <span>{card.display_text}</span>
                      </button>
                    ))}
                  </div>
                  <div style={{ textAlign: "center", marginTop: 8 }}>
                    <Button
                      size="small"
                      type="text"
                      className="tap-hit"
                      icon={<ReloadOutlined />}
                      loading={welcomeCardsLoading}
                      onClick={() => refetchWelcomeCards()}
                      style={{ color: "var(--fj-ink-muted)", fontSize: 12 }}
                    >
                      {t("chat.refresh_hot_questions", "换一批")}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
          {messages.length === 0 && <div className="chat-hero-trail" />}
        </div>

        {/* 引文边栏：默认收起，由回答下方的入口胶囊或点开引文展开；列表与原文对照
            复用同一列与同一宽度（citationPanelWidth），逻辑全在 CitationSidebar 里。 */}
        <CitationSidebar
          messages={messages}
          sending={sending}
          target={citationTarget}
          onTargetChange={setCitationTarget}
          request={citationPanelRequest}
          width={citationPanelWidth}
          onResizeStart={handleCitationDragStart}
        />
      </div>
      {shareTarget !== null && (
        <Suspense fallback={null}>
          <ShareCard
            open={shareTarget !== null}
            onClose={() => setShareTarget(null)}
            question={shareTarget.question}
            answer={shareTarget.answer}
            sources={shareTarget.sources}
          />
        </Suspense>
      )}
      <Modal
        open={renameTarget !== null}
        title={t("chat.rename_session_title")}
        okText={t("chat.save")}
        cancelText={t("chat.cancel")}
        confirmLoading={renameSaving}
        onOk={handleSubmitRename}
        onCancel={() => setRenameTarget(null)}
        destroyOnHidden
        width={400}
      >
        <Input
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onPressEnter={handleSubmitRename}
          placeholder={t("chat.rename_placeholder")}
          maxLength={200}
          autoFocus
        />
      </Modal>
      <ChatShortcutsHelp open={shortcutsHelpOpen} onClose={() => setShortcutsHelpOpen(false)} />
    </>
  );
}
