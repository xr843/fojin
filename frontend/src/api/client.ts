import axios, { type AxiosError, type InternalAxiosRequestConfig } from "axios";
import { clearSessionExpired, markSessionExpired, useAuthStore } from "../stores/authStore";
import i18n from "../i18n";
import type {
  TextId,
  SourceId,
  ChatSessionId,
  UserId,
  DictEntryId,
  KGEntityId,
  AnnotationId,
  BookmarkId,
  NotificationId,
  IIIFManifestId,
} from "../types/branded";

export const api = axios.create({
  baseURL: "/api",
  timeout: 15000,
});

// Attach JWT token from localStorage (zustand persist)
api.interceptors.request.use((config) => {
  try {
    const raw = localStorage.getItem("fojin-auth");
    if (raw) {
      const { state } = JSON.parse(raw);
      if (state?.token) {
        config.headers.Authorization = `Bearer ${state.token}`;
      }
    }
  } catch {
    // ignore parse errors
  }
  return config;
});

// 401（/auth/ 以外）→ 令牌已死，清掉本地身份。但**不**在这里强制跳登录页。
//
// 曾经这里跟着一句 `window.location.href = "/login"`，后果是：JWT 只活 8 小时
// 且没有 refresh token，而 NotificationBell 在每次路由变化都会打一次
// /notifications/unread-count。隔夜回访的用户于是在首屏还没画出来的时候，就被
// 一个后台轮询打出的 401 硬跳走了 —— 他要去的地址当场丢失（这条路径不写
// returnTo），整页还白重载一次。Umami 30 天实测：282 个会话的**第一个**
// pageview 就是 /login（全站第二大入口页），到过 /chat 的 715 个会话里有 374
// 个撞到过它。
//
// 清掉身份之后交给路由自己判断：ProtectedRoute 见 user 为空会跳登录并顺手写
// returnTo；而 /texts、/dictionary、/chat 这些公开页原地降级成游客继续看。
// 令牌失效的意思是「我不再认识你」，不是「你不能待在这个页面」。
// 滑动续期：后端在 token 过半程时用 X-Renewed-Token 发回一张新的（见
// app/main.py TokenRenewalMiddleware）。这里换掉本地那张，活跃用户就不会再
// 每 8 小时被踢下线一次。只换 token 不动 user —— 身份没变，变的只是凭证。
// 收不到这个头是完全正常的（token 还在前半程 / 这次请求没认证），不是错误。
const RENEWED_TOKEN_HEADER = "x-renewed-token";

function adoptRenewedToken(headers: unknown): void {
  const fresh = (headers as Record<string, string> | undefined)?.[RENEWED_TOKEN_HEADER];
  if (!fresh) return;
  const { user } = useAuthStore.getState();
  // 没有 user 就不该有可续的会话；此时写 token 会造出一个半截身份。
  if (!user) return;
  useAuthStore.getState().setAuth(fresh, user);
}

// ---------- 读取类请求遇到网络抖动自动重试 ----------
// 2026-11-25 用户反馈「点开历史会话常弹『加载会话失败』，连着几次后又正常」。宿主 nginx 日志实测：
// 那一分钟里同一会话被请求 7 次、7 次都是 200 且整段发出（5,339 字节）——服务器没错，数据丢在
// Cloudflare→大陆浏览器这一段（与 11-04 查清的 /chat 断流同源）。前一天有 8 个大陆 IP 出现过
// 「1 分钟内同一会话被点 ≥3 次」，最多 12 次。GET 是幂等的，安静地再试两次即可。
// 只重试：没有收到任何响应的网络错误（不含超时、不含主动取消），以及 502/503/504。
// 超时默认不重试——15 秒再乘三，用户早就走了。个别请求可以声明 retryOnTimeout：第一次自己把
// 等待调短，超时后只再试一次，那次恢复默认的 15 秒（线路卡住时多一次机会；慢但能下完的照样下完）。
// 超时重试单独记，不因前面已有网络重试就放弃；总次数仍受 GET_RETRY_DELAYS_MS 限制。
const GET_RETRY_DELAYS_MS = [600, 1500];
type RetryConfig = InternalAxiosRequestConfig & { __retryCount?: number; __timeoutRetried?: boolean; retryOnTimeout?: boolean };

declare module "axios" {
  interface AxiosRequestConfig {
    /** 超时也重试一次。只给服务器端很快、卡住多半是线路问题的读取请求用，并把 timeout 一起调短 */
    retryOnTimeout?: boolean;
  }
}

const isTimeout = (error: AxiosError) => error.code === "ECONNABORTED" || error.code === "ETIMEDOUT";

export function isRetryableGetError(error: AxiosError): boolean {
  const cfg = error.config as RetryConfig | undefined;
  if (!cfg || (cfg.method ?? "get").toLowerCase() !== "get") return false;
  if ((cfg.__retryCount ?? 0) >= GET_RETRY_DELAYS_MS.length) return false;
  if (axios.isCancel(error)) return false;
  if (isTimeout(error)) return !!cfg.retryOnTimeout && !cfg.__timeoutRetried;
  if (!error.response) return true;
  return [502, 503, 504].includes(error.response.status);
}

/** 把 /chat/sessions/4659/messages 归成 /chat/sessions/:id/messages，埋点不按 id 打散 */
function retryPathKey(url: string | undefined): string {
  return (url ?? "").replace(/\?.*$/, "").replace(/\/\d+(?=\/|$)/g, "/:id");
}

function trackRetry(name: string, cfg: RetryConfig | undefined, extra: Record<string, string | number> = {}) {
  if (typeof umami === "undefined" || !cfg?.__retryCount) return;
  umami.track(name, { path: retryPathKey(cfg.url), retries: cfg.__retryCount, ...extra });
}

api.interceptors.response.use(
  (response) => {
    adoptRenewedToken(response.headers);
    trackRetry("api_get_retry_ok", response.config as RetryConfig);
    return response;
  },
  async (error: AxiosError) => {
    if (isRetryableGetError(error)) {
      const cfg = error.config as RetryConfig;
      const n = cfg.__retryCount ?? 0;
      await new Promise((r) => setTimeout(r, GET_RETRY_DELAYS_MS[n]));
      cfg.__retryCount = n + 1;
      if (isTimeout(error)) {
        cfg.__timeoutRetried = true;
        cfg.timeout = api.defaults.timeout;
      }
      return api.request(cfg);
    }
    trackRetry("api_get_retry_failed", error.config as RetryConfig, {
      kind: error.response ? `http_${error.response.status}` : error.code ?? "network",
    });
    // 4xx/5xx 上也可能带着续期头（比如一次 404）——照收，别浪费。
    adoptRenewedToken(error.response?.headers);
    // 票过期那一刻页面上常有好几个请求在飞。用户看到横幅、马上重新登录成功，
    // 而那些**用旧票发出去的**请求这时才陆续回 401 —— 不加判别地 logout()，会把
    // 她刚换到手的新会话当场清掉，再置位「登录状态已过期」，表现为「登录成功 →
    // 又被踢 → 再登」的循环（2026-08-18 user 638 实测 35 分钟内登录三次）。
    // 只有「这个请求带的票 ≠ 现在手里的票」才判定为陈旧；没带票的维持原行为。
    const sentAuth = error.config?.headers?.Authorization;
    const currentToken = useAuthStore.getState().token;
    const staleCredential =
      typeof sentAuth === "string" && !!currentToken && sentAuth !== `Bearer ${currentToken}`;

    if (
      error.response?.status === 401 &&
      !error.config?.url?.startsWith("/auth/") &&
      !staleCredential
    ) {
      // Mark *before* logout: logout() clears the flag (a deliberate sign-out is
      // not an expiry) and wipes `user`, after which nothing downstream can tell
      // "your session died" from "you were never signed in". /chat/quota answers
      // 200-with-guest-numbers rather than 401, so without this marker the chat
      // page silently shows a guest quota to someone who still believes they are
      // signed in — and their questions really are being counted as a guest's.
      useAuthStore.getState().logout();
      markSessionExpired();
    }
    return Promise.reject(error);
  },
);

export interface RelatedTranslation {
  id: TextId;
  title: string;
  lang: string;
  relation_type: string;
}

export interface SearchHit {
  id: TextId;
  taisho_id: string | null;
  cbeta_id: string;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
  category: string | null;
  cbeta_url: string | null;
  has_content: boolean;
  source_code: string | null;
  lang: string | null;
  score: number | null;
  highlight: Record<string, string[]> | null;
  related_translations: RelatedTranslation[];
}

/** 一个分面取值及其命中数（facets=true 时后端返回）。 */
export interface SearchFacetBucket {
  key: string;
  count: number;
}

/** 藏经 / 语言 / 朝代 / 部类四组分面；旧后端副本不返回（undefined / null）。 */
export type SearchFacets = Partial<Record<"canon" | "lang" | "dynasty" | "section", SearchFacetBucket[]>>;

/** 分面筛选参数：逗号分隔多选，空则不传。 */
export interface SearchFacetParams {
  canon?: string;
  dynasty?: string;
  section?: string;
}

export interface SearchResponse {
  total: number;
  page: number;
  size: number;
  results: SearchHit[];
  suggestion?: string | null;
  facets?: SearchFacets | null;
}

export interface CrossLanguageSearchHit {
  id: TextId;
  taisho_id: string | null;
  cbeta_id: string;
  title_zh: string;
  title_en: string | null;
  title_sa: string | null;
  title_pi: string | null;
  title_bo: string | null;
  translator: string | null;
  dynasty: string | null;
  category: string | null;
  cbeta_url: string | null;
  has_content: boolean;
  source_code: string | null;
  lang: string;
  score: number | null;
  highlight: Record<string, string[]> | null;
  related_translations: RelatedTranslation[];
}

export interface CrossLanguageSearchResponse {
  total: number;
  page: number;
  size: number;
  results: CrossLanguageSearchHit[];
  suggestion?: string | null;
}

export interface TextDetail {
  id: TextId;
  taisho_id: string | null;
  cbeta_id: string;
  title_zh: string;
  title_sa: string | null;
  title_bo: string | null;
  title_pi: string | null;
  translator: string | null;
  dynasty: string | null;
  fascicle_count: number | null;
  category: string | null;
  subcategory: string | null;
  cbeta_url: string | null;
  has_content: boolean;
  content_char_count: number;
  lang: string;
  created_at: string;
  // Goryeo (Tripitaka Koreana) cross-reference, null when no Goryeo parallel.
  goryeo_k?: string | null;
  kabc_url?: string | null;
  // 藏经名（大正藏 / 卍续藏 / 梵文 GRETIL …），后端 /texts/{id} 一直在返回。
  canon?: string | null;
  canon_label?: string | null;
}

export interface JuanInfo {
  juan_num: number;
  char_count: number;
}

export interface JuanListResponse {
  text_id: TextId;
  title_zh: string;
  total_juans: number;
  juans: JuanInfo[];
}

export interface JuanContentResponse {
  text_id: TextId;
  cbeta_id: string;
  title_zh: string;
  juan_num: number;
  total_juans: number;
  content: string;
  char_count: number;
  prev_juan: number | null;
  next_juan: number | null;
  /** 本卷有读诵音频才为 true；旧后端副本不带这个字段（滚动部署期间）→ 当 false。 */
  has_audio?: boolean;
  // Base-edition (底本) — derived from cbeta_id prefix by the backend.
  // canon is the machine code (taisho / xuzang / pali / kangyur / gretil);
  // canon_label is the Chinese display string (大正藏 / 卍续藏 / …).
  canon?: string | null;
  canon_label?: string | null;
}

export interface MatchedJuan {
  juan_num: number;
  highlight: string[];
  score: number;
}

export interface ContentSearchHit {
  text_id: TextId;
  cbeta_id: string;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
  juan_num: number;
  lang: string;
  source_code: string | null;
  highlight: string[];
  score: number;
  matched_juan_count: number;
  matched_juans: MatchedJuan[];
}

export interface ContentSearchResponse {
  total: number;
  /** phrase mode only: more texts may match than were verified — show `total` as a lower bound */
  total_capped?: boolean;
  total_juans: number;
  page: number;
  size: number;
  results: ContentSearchHit[];
  facets?: SearchFacets | null;
}

export interface BookmarkItem {
  id: BookmarkId;
  text_id: TextId;
  title_zh: string;
  cbeta_id: string;
  note: string | null;
  created_at: string;
}

export interface HistoryItem {
  id: number;
  text_id: TextId;
  title_zh: string;
  cbeta_id: string;
  juan_num: number;
  last_read_at: string;
}

export interface PaginatedResponse<T> {
  total: number;
  page: number;
  size: number;
  items: T[];
}

export interface Filters {
  dynasties: string[];
  categories: string[];
  languages: string[];
  languages_all: string[];
  sources: string[];
}

export interface Stats {
  total_texts: number;
  source_count: number;
}

export interface TextIdentifierInfo {
  id: number;
  source_id: SourceId;
  source_code: string;
  source_name: string;
  source_uid: string;
  source_url: string | null;
}

// --- Phase 2 Types ---

export interface SourceDistribution {
  id: number;
  source_id?: SourceId;
  source_code?: string;
  source_name?: string;
  code: string;
  name: string;
  channel_type: string;
  url: string;
  format: string | null;
  license_note: string | null;
  is_primary_ingest: boolean;
  priority: number;
  is_active: boolean;
  created_at: string;
}

export interface DataSource {
  id: SourceId;
  code: string;
  name_zh: string;
  name_en: string | null;
  base_url: string | null;
  description: string | null;
  access_type: "local" | "external" | "api";
  region: string | null;
  languages: string | null;
  research_fields: string | null;
  supports_search: boolean;
  supports_fulltext: boolean;
  has_local_fulltext: boolean;
  has_remote_fulltext: boolean;
  supports_iiif: boolean;
  supports_api: boolean;
  sort_order: number;
  is_active: boolean;
  /** Cron-updated reachability signal; independent of is_active. */
  health_status: "ok" | "degraded" | "cert_invalid" | "unreachable" | "moved";
  health_checked_at: string | null;
  /** Latest-probe context: redirect target for `moved`, failure reason otherwise, null when ok. */
  health_detail: string | null;
  /**
   * Whether the verdict holds beyond the prober's own vantage. The cron runs
   * from one VPS, where a timeout, a DNS miss or a CDN edge serving its default
   * certificate says more about the probe than about the site — so only `high`
   * may be shown to a reader as a fault of the source. See
   * `app/services/source_health.probe_confidence`.
   */
  health_confidence: "high" | "low";
  distributions: SourceDistribution[];
}

export interface RelatedTextInfo {
  text_id: TextId;
  cbeta_id: string;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
  lang: string;
  relation_type: string;
  confidence: number;
  note: string | null;
}

export interface TextRelationsResponse {
  text_id: TextId;
  title_zh: string;
  relations: RelatedTextInfo[];
}

export interface ParallelTextContent {
  text_id: TextId;
  cbeta_id: string;
  title_zh: string;
  translator: string | null;
  lang: string;
  juan_num: number;
  content: string;
}

export interface ParallelReadResponse {
  text_a: ParallelTextContent;
  text_b: ParallelTextContent;
}

export interface KGEntity {
  id: KGEntityId;
  entity_type: string;
  name_zh: string;
  name_sa: string | null;
  name_pi: string | null;
  name_bo: string | null;
  name_en: string | null;
  description: string | null;
  properties: Record<string, unknown> | null;
  text_id: TextId | null;
  external_ids: Record<string, string> | null;
  /** KG relation count — populated by search results, used for the degree badge. */
  relation_count?: number;
}

export interface EntityRelationItem {
  predicate: string;
  direction: string;
  target_id: KGEntityId;
  target_name: string;
  target_type: string;
  confidence: number;
  source: string | null;
}

export interface KGEntityDetail extends KGEntity {
  relations: EntityRelationItem[];
}

export interface KGSearchResponse {
  total: number;
  results: KGEntity[];
}

export interface KGGraphNode {
  id: KGEntityId;
  name: string;
  entity_type: string;
  description: string | null;
}

export interface KGGraphLink {
  source: KGEntityId;
  target: KGEntityId;
  predicate: string;
  confidence: number;
  provenance: string | null;
  evidence: string | null;
}

export interface KGGraphResponse {
  nodes: KGGraphNode[];
  links: KGGraphLink[];
  truncated: boolean;
}

export interface IIIFManifestInfo {
  id: IIIFManifestId;
  text_id: TextId;
  source_id: SourceId;
  label: string;
  manifest_url: string;
  thumbnail_url: string | null;
  provider: string;
  rights: string | null;
}

export async function searchTexts(params: SearchFacetParams & {
  q: string;
  page?: number;
  size?: number;
  dynasty?: string;
  category?: string;
  sources?: string;
  sort?: string;
  lang?: string;
  facets?: boolean;
}): Promise<SearchResponse> {
  const { data } = await api.get<SearchResponse>("/search", { params });
  return data;
}

export async function searchCrossLanguage(params: SearchFacetParams & {
  q: string;
  page?: number;
  size?: number;
  dynasty?: string;
  category?: string;
  sources?: string;
}): Promise<CrossLanguageSearchResponse> {
  const { data } = await api.get<CrossLanguageSearchResponse>("/search/cross-language", { params });
  return data;
}

// 语义搜索（智能搜索）
export interface SemanticSearchHit {
  text_id: TextId;
  juan_num: number;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
  category: string | null;
  source_code: string | null;
  cbeta_id: string | null;
  cbeta_url: string | null;
  has_content: boolean;
  snippet: string;
  similarity_score: number;
}

export interface SemanticSearchResponse {
  total: number;
  results: SemanticSearchHit[];
  error?: string;  // 服务异常时的错误提示
}

export async function searchSemantic(params: SearchFacetParams & {
  q: string;
  size?: number;
  dynasty?: string;
  category?: string;
  lang?: string;
  sources?: string;
}): Promise<SemanticSearchResponse> {
  const { data } = await api.get<SemanticSearchResponse>("/search/semantic", { params, timeout: 30000 });
  return data;
}

// 跨语对照搜索（MITRA 平行语料）: 输入中文短语，返回对齐的梵/藏语句及其汉文对照
export interface ParallelSentenceHit {
  zh_text: string;
  foreign_text: string;
  foreign_lang: string;
  taisho_id: string;
  text_id: TextId;
  title: string;
  juan_num: number | null;
  mitra_e_score: number | null;
  source: string;
  license: string;
}

export interface ParallelSentencesResponse {
  total: number;
  results: ParallelSentenceHit[];
  error?: string;
}

export async function searchParallelSentences(
  q: string,
  opts: { lang?: string; limit?: number } = {},
): Promise<ParallelSentencesResponse> {
  const { data } = await api.get<ParallelSentencesResponse>("/search/parallel-sentences", {
    params: { q, lang: opts.lang, limit: opts.limit },
    timeout: 30000,
  });
  return data;
}

export async function getSearchSuggestions(q: string): Promise<string[]> {
  const { data } = await api.get<{ suggestions: string[] }>("/search/suggest", { params: { q } });
  return data.suggestions;
}

export type SearchSuggestionType = "title" | "term" | "question";
export interface SearchSuggestionItem {
  value: string;
  type: SearchSuggestionType;
}
export interface SearchSuggestResponse {
  suggestions: string[];
  /** 带 type 的联想（首页分组用）。旧后端副本不带，消费方用 homeSuggest.itemsFromSuggestResponse 兜底。 */
  items?: SearchSuggestionItem[];
}
export async function getSearchSuggestItems(q: string): Promise<SearchSuggestResponse> {
  const { data } = await api.get<SearchSuggestResponse>("/search/suggest", { params: { q } });
  return data;
}

export interface CbetaRedirect {
  text_id: number;
  cbeta_id: string;
  redirect_to: string;
}

/**
 * Resolve a CBETA ID (e.g. "T0278") to a canonical /texts/{id} URL.
 * Returns null on 404 / non-CBETA input — callers should silently fall back
 * to the regular search results path.
 *
 * 用户在搜索栏输入 CBETA 编号时直跳经文页。
 */
/** fojin URN → 阅读器地址。行级 URN 没写卷号时后端按行号反查卷号（见 services/urn.py）。 */
export async function resolveUrn(urn: string): Promise<{ reader_url: string | null; exists: boolean } | null> {
  try {
    const { data } = await api.get<{ reader_url: string | null; exists: boolean }>("/urn/resolve", { params: { urn } });
    return data;
  } catch {
    return null;
  }
}

export async function getCbetaRedirect(cbetaId: string): Promise<CbetaRedirect | null> {
  try {
    const { data } = await api.get<CbetaRedirect>(
      `/cbeta/${encodeURIComponent(cbetaId)}`,
    );
    return data;
  } catch {
    return null;
  }
}

export interface UnifiedSearchSection {
  dictionary?: Array<{
    id: number;
    headword: string;
    reading?: string | null;
    definition: string;
    source?: string | null;
    url: string;
  }> | null;
  catalog?: { total: number; results: SearchHit[] } | null;
  content?: { total: number; total_juans?: number; results: ContentSearchHit[] } | null;
  semantic?: { total: number; results: SemanticSearchHit[] } | null;
}

export interface UnifiedSearchResponse {
  query: string;
  sections: UnifiedSearchSection;
  errors: Record<string, string>;
  /** facets=true 时：典籍（catalog）分区的分面计数 */
  facets?: SearchFacets | null;
}

export async function searchUnified(params: SearchFacetParams & {
  q: string;
  sources?: string;
  lang?: string;
  facets?: boolean;
}): Promise<UnifiedSearchResponse> {
  const { data } = await api.get<UnifiedSearchResponse>("/search/unified", { params, timeout: 30000 });
  return data;
}

export async function getTextDetail(id: number): Promise<TextDetail> {
  const { data } = await api.get<TextDetail>(`/texts/${id}`);
  return data;
}

export async function getFilters(): Promise<Filters> {
  const { data } = await api.get<Filters>("/filters");
  return data;
}

export async function getStats(): Promise<Stats> {
  const { data } = await api.get<Stats>("/stats");
  return data;
}

// Homepage dynamic showcase — live subtitle content for the hero feature cards.
// Every card key is nullable: a null card means "show the static fallback".
// Each card is a POOL (cached ~15min); the frontend picks one at random per page
// load so the card varies on every refresh without extra backend load.
export interface HomeShowcase {
  // names_i18n / questions_hant：后端按界面语言转好的文字（首页不加载 OpenCC）。
  // 旧缓存、滚动部署期间可能没有，都可选；取用见 pages/homeShowcase.ts。
  sources: {
    sources: number;
    texts: number;
    names?: string[];
    names_i18n?: { hans: string; hant: string; en: string }[];
  } | null;
  chat: { questions: string[]; questions_hant?: string[] } | null;
  // *_hans：后端用 OpenCC 转好的简体版（辞典释义、人名经名多是 CBETA 繁体）。旧缓存可能没有，可选。
  dictionary: { terms: { term: string; definition: string | null; definition_hans?: string | null }[] } | null;
  kg: {
    triples: { subject: string; predicate: string; object: string; subject_hans?: string; object_hans?: string }[];
  } | null;
  geo: { count: number; places: string[] } | null;
}

export async function getHomeShowcase(): Promise<HomeShowcase> {
  const { data } = await api.get<HomeShowcase>("/home/showcase");
  return data;
}

// Reader APIs
export async function getJuanList(textId: number): Promise<JuanListResponse> {
  const { data } = await api.get<JuanListResponse>(`/texts/${textId}/juans`);
  return data;
}

export async function getJuanContent(textId: number, juanNum: number, lang?: string): Promise<JuanContentResponse> {
  const params = lang ? { lang } : {};
  const { data } = await api.get<JuanContentResponse>(`/texts/${textId}/juans/${juanNum}`, { params });
  return data;
}

export interface JuanLanguagesResponse {
  text_id: TextId;
  juan_num: number;
  languages: string[];
  default_lang: string;
}

export async function getJuanLanguages(textId: number, juanNum: number): Promise<JuanLanguagesResponse> {
  const { data } = await api.get<JuanLanguagesResponse>(`/texts/${textId}/juans/${juanNum}/languages`);
  return data;
}

// Critical apparatus (校勘异文)
export interface ApparatusReadingItem {
  reading: string;
  witnesses: string[];
  resp: string | null;
  is_omission: boolean;
}

export interface ApparatusEntryItem {
  char_start: number;
  char_end: number;
  lemma: string;
  lemma_siglum: string | null;
  readings: ApparatusReadingItem[];
}

export interface JuanApparatusResponse {
  text_id: TextId;
  juan_num: number;
  entries: ApparatusEntryItem[];
}

export async function getJuanApparatus(textId: number, juanNum: number): Promise<JuanApparatusResponse> {
  const { data } = await api.get<JuanApparatusResponse>(`/texts/${textId}/juans/${juanNum}/apparatus`);
  return data;
}

// CBETA <lb> page-column-line anchors (校勘行锚 / 引用定位)
export interface LineAnchorItem {
  char_offset: number;
  line_ref: string;
}

export interface JuanLineAnchorsResponse {
  text_id: TextId;
  juan_num: number;
  anchors: LineAnchorItem[];
}

/** 夹注 / 双行小注（CBETA <note place="inline">）：不在正文 content 里，按位置插回阅读页。
 * char_offset 是 content 的 code-point 偏移，夹注跟在 content[char_offset-1] 之后。 */
export interface InlineNoteItem {
  char_offset: number;
  content: string;
}

export async function getJuanInlineNotes(textId: number, juanNum: number): Promise<{ notes: InlineNoteItem[] }> {
  const { data } = await api.get<{ notes: InlineNoteItem[] }>(`/texts/${textId}/juans/${juanNum}/notes`);
  return data;
}

/** 书前（或本卷前）的序、敘：不是经文，单独取、单独显示。line_ref 是序的起始行（如 0674a03）。 */
export interface PrefaceItem {
  title: string;
  content: string;
  line_ref: string | null;
}

export async function getJuanPrefaces(textId: number, juanNum: number): Promise<{ prefaces: PrefaceItem[] }> {
  const { data } = await api.get<{ prefaces: PrefaceItem[] }>(`/texts/${textId}/juans/${juanNum}/prefaces`);
  return data;
}

export async function getJuanLineAnchors(textId: number, juanNum: number): Promise<JuanLineAnchorsResponse> {
  const { data } = await api.get<JuanLineAnchorsResponse>(`/texts/${textId}/juans/${juanNum}/line-anchors`);
  return data;
}

export interface AudioCue {
  /** text_contents.content 的 code-point 偏移，与 apparatus / lineAnchors 同坐标系 */
  char_start: number;
  char_end: number;
  time_ms: number;
  /** "head" 经名 | "byline" 译者署名 | "juan" 卷题 | "prose" 正文 */
  kind: string;
}

export interface AudioCatalogJuan {
  juan_num: number;
  duration_ms: number;
  url: string;
}

export interface AudioCatalogItem {
  text_id: number;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
  taisho_id: string | null;
  /** "minimax" | "human" —— 标注必须跟着变，不能让人以为机器读的是法师读的 */
  engine: string;
  juan_count: number;
  total_duration_ms: number;
  juans: AudioCatalogJuan[];
}

export interface AudioCatalogResponse {
  total: number;
  items: AudioCatalogItem[];
}

/** 有读诵音频的经。总量按设计就很小，索引页与经典详情页共用同一份缓存。 */
export async function getAvailableAudio(): Promise<AudioCatalogResponse> {
  const { data } = await api.get<AudioCatalogResponse>("/audio/available");
  return data;
}

export interface TextAudioResponse {
  text_id: number;
  juan_num: number;
  /** 静态路径，由宿主机 nginx 直出，不经后端 */
  url: string;
  voice_id: string;
  /** "minimax" | "azure" | "human" —— 前端据此决定是否标「AI 合成朗读」 */
  engine: string;
  duration_ms: number;
  cues: AudioCue[];
}

/** 某卷的读诵音频。无音频的卷后端返回 404，调用方应容忍失败并隐藏读诵入口。 */
export async function getJuanAudio(textId: number, juanNum: number): Promise<TextAudioResponse> {
  const { data } = await api.get<TextAudioResponse>(`/texts/${textId}/juans/${juanNum}/audio`);
  return data;
}

// Content search
export async function searchContent(params: SearchFacetParams & {
  q: string;
  page?: number;
  size?: number;
  sources?: string;
  lang?: string;
  facets?: boolean;
  /** 出处模式：q 按空格/标点切句，每句短语匹配且全部命中（阅读器「全藏出处」） */
  phrase?: boolean;
}): Promise<ContentSearchResponse> {
  const { data } = await api.get<ContentSearchResponse>("/search/content", { params });
  return data;
}

// fojin平台交流群：站内定向邀请（名单与二维码只在服务器上，见 backend/app/services/community_invite.py）
export async function getCommunityInvite(): Promise<{ invited: boolean }> {
  const { data } = await api.get<{ invited: boolean }>("/community/invite");
  return data;
}

/** 开发者微信二维码。带登录凭证取图，返回 blob，由调用方转成 object URL。 */
export async function getCommunityInviteQr(): Promise<Blob> {
  const { data } = await api.get<Blob>("/community/invite/qr", { responseType: "blob" });
  return data;
}

export async function dismissCommunityInvite(): Promise<void> {
  await api.post("/community/invite/dismiss");
}

// Excerpts（个人摘录，仅本人可见）
export interface ExcerptItem {
  id: number;
  text_id: number;
  title_zh: string;
  cbeta_id: string;
  juan_num: number;
  line_ref: string | null;
  end_line_ref: string | null;
  quote: string;
  note: string | null;
  created_at: string;
}

export async function listExcerpts(params: {
  text_id?: number;
  juan_num?: number;
  page?: number;
  size?: number;
} = {}): Promise<PaginatedResponse<ExcerptItem>> {
  const { data } = await api.get<PaginatedResponse<ExcerptItem>>("/excerpts", { params });
  return data;
}

export async function createExcerpt(body: {
  text_id: number;
  juan_num: number;
  line_ref?: string | null;
  end_line_ref?: string | null;
  quote: string;
  note?: string | null;
}): Promise<ExcerptItem> {
  const { data } = await api.post<ExcerptItem>("/excerpts", body);
  return data;
}

export async function updateExcerptNote(id: number, note: string | null): Promise<ExcerptItem> {
  const { data } = await api.patch<ExcerptItem>(`/excerpts/${id}`, { note });
  return data;
}

export async function deleteExcerpt(id: number): Promise<void> {
  await api.delete(`/excerpts/${id}`);
}

// Study memory（研读记忆）：小津记得什么 + 读者自己写的回答偏好，只有本人可见
export interface StudyMemory {
  enabled: boolean;
  notes: string | null;
  reading: { text_id: number; title_zh: string; juan_num: number; last_read_at: string }[];
  topics: { session_id: number; title: string; last_at: string }[];
  excerpts: { text_id: number; title_zh: string; juan_num: number; quote: string }[];
  max_notes_chars: number;
  /** 记忆此刻是否进入作答（服务端总开关）。false 时不说「小津会参考」，也不显示偏好输入 */
  used_in_answers: boolean;
}

export async function getStudyMemory(): Promise<StudyMemory> {
  const { data } = await api.get<StudyMemory>("/study-memory");
  return data;
}

export async function saveStudyMemory(body: { enabled: boolean; notes: string | null }): Promise<StudyMemory> {
  const { data } = await api.put<StudyMemory>("/study-memory", body);
  return data;
}

// Bookmarks
export async function getBookmarks(page: number = 1, size: number = 20): Promise<PaginatedResponse<BookmarkItem>> {
  const { data } = await api.get<PaginatedResponse<BookmarkItem>>("/bookmarks", { params: { page, size } });
  return data;
}

export async function addBookmark(textId: number, note?: string): Promise<BookmarkItem> {
  const { data } = await api.post<BookmarkItem>("/bookmarks", { text_id: textId, note });
  return data;
}

export async function removeBookmark(textId: number): Promise<void> {
  await api.delete(`/bookmarks/${textId}`);
}

export async function checkBookmark(textId: number): Promise<boolean> {
  try {
    const { data } = await api.get<{ bookmarked: boolean }>(`/bookmarks/check/${textId}`);
    return data.bookmarked;
  } catch {
    return false;
  }
}

// Reading history
export async function getHistory(page: number = 1, size: number = 20): Promise<PaginatedResponse<HistoryItem>> {
  const { data } = await api.get<PaginatedResponse<HistoryItem>>("/history", { params: { page, size } });
  return data;
}

// --- Phase 2 APIs ---

// Data Sources
export async function getSources(): Promise<DataSource[]> {
  const { data } = await api.get<DataSource[]>("/sources");
  return data;
}

export async function getPrimaryIngestDistributions(): Promise<SourceDistribution[]> {
  const { data } = await api.get<SourceDistribution[]>("/sources/ingest/primary");
  return data;
}

export async function getTextIdentifiers(textId: number): Promise<TextIdentifierInfo[]> {
  const { data } = await api.get<TextIdentifierInfo[]>(`/sources/texts/${textId}/identifiers`);
  return data;
}

// Text Relations
export async function getTextRelations(textId: number): Promise<TextRelationsResponse> {
  const { data } = await api.get<TextRelationsResponse>(`/texts/${textId}/relations`);
  return data;
}

export async function getParallelRead(
  textId: number,
  compareId: number,
  juan: number = 1
): Promise<ParallelReadResponse> {
  const { data } = await api.get<ParallelReadResponse>(`/texts/${textId}/parallel-read`, {
    params: { compare: compareId, juan },
  });
  return data;
}

// Knowledge Graph
export async function searchKGEntities(
  q: string,
  entityType?: string,
  limit: number = 20,
  hasRelations?: boolean,
): Promise<KGSearchResponse> {
  const { data } = await api.get<KGSearchResponse>("/kg/entities", {
    params: { q, entity_type: entityType, limit, has_relations: hasRelations },
  });
  return data;
}

export async function getKGEntity(entityId: number): Promise<KGEntityDetail> {
  const { data } = await api.get<KGEntityDetail>(`/kg/entities/${entityId}`);
  return data;
}

export async function getKGEntityGraph(
  entityId: number,
  depth: number = 2,
  maxNodes: number = 150,
  predicates?: string[],
): Promise<KGGraphResponse> {
  const { data } = await api.get<KGGraphResponse>(`/kg/entities/${entityId}/graph`, {
    params: {
      depth,
      max_nodes: maxNodes,
      predicates: predicates?.length ? predicates.join(",") : undefined,
    },
  });
  return data;
}

export interface KGMentionItem {
  id: number;
  name_zh: string;
  entity_type: string;
  snippet?: string | null;
}

export interface KGMentionsResponse {
  mentions: KGMentionItem[];
}

export async function getKGEntityMentions(
  entityId: number,
  limit: number = 30,
): Promise<KGMentionsResponse> {
  const { data } = await api.get<KGMentionsResponse>(
    `/kg/entities/${entityId}/mentions`,
    { params: { limit } },
  );
  return data;
}

export interface KGStats {
  entities: Record<string, number>;
  relations: Record<string, number>;
  total_entities: number;
  total_relations: number;
}

export async function getKGStats(): Promise<KGStats> {
  const { data } = await api.get<KGStats>("/kg/stats");
  return data;
}

// /kg/geo is serialized with exclude_none (the payload is ~65k entities; emitting
// the mostly-null fields as explicit nulls cost ~5.5MB of raw JSON), so every
// nullable field may be ABSENT rather than null. Compare with `!= null`, never `!== null`.
export interface KGGeoEntity {
  id: number;
  entity_type: string;
  name_zh: string;
  name_en?: string | null;
  description?: string | null;
  latitude: number;
  longitude: number;
  year_start?: number | null;
  year_end?: number | null;
  province?: string | null;
  city?: string | null;
  district?: string | null;
}

export interface KGGeoResponse {
  entities: KGGeoEntity[];
  total: number;
}

export interface KGLineageArc {
  teacher_id: number;
  teacher_name: string;
  teacher_lat: number;
  teacher_lng: number;
  student_id: number;
  student_name: string;
  student_lat: number;
  student_lng: number;
  year: number | null;
  school: string | null;
}

export interface KGLineageArcsResponse {
  arcs: KGLineageArc[];
  total: number;
}

export async function getKGGeoEntities(params?: {
  entity_type?: string;
  year_start?: number;
  year_end?: number;
  south?: number;
  west?: number;
  north?: number;
  east?: number;
  limit?: number;
}): Promise<KGGeoResponse> {
  // Payload can exceed 16MB (65K+ entities); default 15s timeout trips on
  // typical networks and leaves the map stuck on "暂无地理数据".
  const { data } = await api.get<KGGeoResponse>("/kg/geo", {
    params,
    timeout: 120000,
  });
  return data;
}

export async function getKGLineageArcs(params?: {
  school?: string;
  year_start?: number;
  year_end?: number;
  limit?: number;
}): Promise<KGLineageArcsResponse> {
  const { data } = await api.get<KGLineageArcsResponse>("/kg/lineage-arcs", { params });
  return data;
}

export interface KGTimelineEntity {
  id: number;
  name_zh: string;
  entity_type: string;
  year_start: number;
  year_end: number | null;
}

export interface KGTimelineResponse {
  entities: KGTimelineEntity[];
  total: number;
}

export async function getKGTimeline(params?: {
  entity_type?: string;
  limit?: number;
}): Promise<KGTimelineResponse> {
  const { data } = await api.get<KGTimelineResponse>("/kg/timeline", { params });
  return data;
}

// Dictionary
export interface DictEntry {
  id: DictEntryId;
  headword: string;
  reading: string | null;
  definition: string;
  lang: string;
  source_code: string | null;
  source_name: string | null;
}

export interface DictSearchResponse {
  total: number;
  page: number;
  size: number;
  results: DictEntry[];
}

// --- Annotations ---

export interface AnnotationItem {
  id: AnnotationId;
  text_id: TextId;
  juan_num: number;
  start_pos: number;
  end_pos: number;
  annotation_type: string;
  content: string;
  user_id: UserId;
  status: string;
  created_at: string;
  updated_at: string;
}

export async function getAnnotations(textId: number, juanNum: number): Promise<AnnotationItem[]> {
  const { data } = await api.get<AnnotationItem[]>("/annotations", { params: { text_id: textId, juan_num: juanNum } });
  return data;
}

export async function createAnnotation(payload: {
  text_id: number;
  juan_num: number;
  start_pos: number;
  end_pos: number;
  annotation_type: string;
  content: string;
}): Promise<AnnotationItem> {
  const { data } = await api.post<AnnotationItem>("/annotations", payload);
  return data;
}

export async function deleteAnnotation(annotationId: number): Promise<void> {
  await api.delete(`/annotations/${annotationId}`);
}

export async function searchDictionary(params: {
  q: string;
  page?: number;
  size?: number;
  lang?: string;
  source?: string;
}): Promise<DictSearchResponse> {
  const { data } = await api.get<DictSearchResponse>("/dictionary/search", { params });
  return data;
}

// Dictionary Sources
export interface DictSourceInfo {
  id: number;
  code: string;
  name_zh: string;
  name_en: string | null;
  description?: string;
  entry_count: number;
  languages: string[];
  base_url: string | null;
}

export async function getDictionarySources(): Promise<DictSourceInfo[]> {
  const { data } = await api.get<DictSourceInfo[]>("/dictionary/sources");
  return data;
}

// Dictionary grouped search
export interface DictGroupedResult {
  source_code: string;
  source_name: string;
  total: number;
  entries: DictEntry[];
}

export interface DictGroupedSearchResponse {
  total: number;
  page: number | null;
  page_size: number | null;
  groups: DictGroupedResult[];
}

export async function searchDictionaryGrouped(params: {
  q: string;
  lang?: string;
  source?: string;
  page?: number;
}): Promise<DictGroupedSearchResponse> {
  const { data } = await api.get<DictGroupedSearchResponse>("/dictionary/search/grouped", { params });
  return data;
}

// Cross-lingual term concept (multilingual concept card)
export interface DictConcept {
  sanskrit: string | null;
  devanagari: string | null;
  pali: string | null;
  tibetan: string | null;
  chinese: string | null;
  english: string | null;
}

export interface DictConceptEntry {
  id: DictEntryId;
  headword: string;
  source_name: string | null;
  definition_preview: string;
}

export interface DictConceptLangGroup {
  lang: string;
  entries: DictConceptEntry[];
}

export interface DictConceptResponse {
  concept: DictConcept | null;
  entries_by_lang: DictConceptLangGroup[];
}

export async function getDictConcept(q: string): Promise<DictConceptResponse> {
  const { data } = await api.get<DictConceptResponse>("/dictionary/concept", { params: { q } });
  return data;
}

// Dictionary hot terms
export async function getDictionaryHot(): Promise<string[]> {
  const { data } = await api.get<{ terms: string[] }>("/dictionary/hot");
  return data.terms;
}

// IIIF Manifests
export async function getTextManifests(textId: number): Promise<IIIFManifestInfo[]> {
  const { data } = await api.get<IIIFManifestInfo[]>(`/iiif/texts/${textId}/manifests`);
  return data;
}

// Source Suggestions
export async function submitSourceSuggestion(payload: {
  name: string;
  url: string;
  description?: string;
}): Promise<{ id: number; name: string; url: string; status: string }> {
  const { data } = await api.post("/source-suggestions", payload);
  return data;
}

// Admin: Source Suggestions Management
export interface SourceSuggestionItem {
  id: number; // 暂不品牌化，使用频率低
  name: string;
  url: string;
  description: string | null;
  status: string;
  submitted_at: string | null;
}

export async function getSourceSuggestions(
  page: number = 1,
  size: number = 20,
  status?: string,
): Promise<PaginatedResponse<SourceSuggestionItem>> {
  const { data } = await api.get<PaginatedResponse<SourceSuggestionItem>>(
    "/source-suggestions",
    { params: { page, size, status: status || undefined } },
  );
  return data;
}

export async function updateSuggestionStatus(
  id: number,
  status: string,
): Promise<SourceSuggestionItem> {
  const { data } = await api.patch<SourceSuggestionItem>(
    `/source-suggestions/${id}`,
    { status },
  );
  return data;
}

export async function deleteSourceSuggestion(id: number): Promise<void> {
  await api.delete(`/source-suggestions/${id}`);
}

export async function reviewAnnotation(
  annotationId: number,
  payload: { action: string; comment?: string },
): Promise<void> {
  await api.post(`/annotations/${annotationId}/review`, payload);
}

// --- Notifications ---

export interface NotificationItem {
  id: NotificationId;
  type: string;
  title: string;
  content: string;
  is_read: boolean;
  created_at: string;
}

export async function getNotifications(page: number = 1, size: number = 20): Promise<{
  total: number;
  items: NotificationItem[];
}> {
  const { data } = await api.get("/notifications", { params: { page, size } });
  return data;
}

export async function getUnreadNotificationCount(): Promise<number> {
  const { data } = await api.get<{ count: number }>("/notifications/unread-count");
  return data.count;
}

export async function markNotificationRead(id: number): Promise<void> {
  await api.patch(`/notifications/${id}/read`);
}

export async function markAllNotificationsRead(): Promise<void> {
  await api.patch("/notifications/read-all");
}

// --- Reader: AI 白话 ---

export interface VernacularResponse {
  translation: string;
  /** 模型自认没把握 */
  uncertain: boolean;
  model: string;
  prompt_version: string;
  cached: boolean;
}

export async function getVernacular(payload: {
  text_id: number;
  sentence: string;
  before: string;
  after: string;
}): Promise<VernacularResponse> {
  const { data } = await api.post<VernacularResponse>("/reader/vernacular", payload, { timeout: 45000 });
  return data;
}

// --- Feedback ---

export async function submitFeedback(payload: {
  content: string;
  contact?: string;
}): Promise<{ id: number; content: string; status: string }> {
  const { data } = await api.post("/feedbacks", payload);
  return data;
}

export interface AdminFeedbackItem {
  id: number;
  user_id: UserId;
  username: string;
  content: string;
  contact: string | null;
  status: string;
  admin_reply: string | null;
  replied_at: string | null;
  created_at: string;
}

export async function getAdminFeedbacks(params: {
  page?: number;
  size?: number;
  status?: string;
}): Promise<PaginatedResponse<AdminFeedbackItem>> {
  const { data } = await api.get<PaginatedResponse<AdminFeedbackItem>>("/feedbacks", { params });
  return data;
}

export async function updateFeedbackStatus(
  id: number,
  status: string,
): Promise<void> {
  await api.patch(`/feedbacks/${id}`, { status });
}

export async function replyFeedback(id: number, reply: string): Promise<void> {
  await api.post(`/feedbacks/${id}/reply`, { reply });
}

// --- Admin Dashboard ---

export interface AdminOverview {
  total_users: number;
  new_users_today: number;
  new_users_yesterday: number;
  total_sessions: number;
  new_sessions_today: number;
  new_sessions_yesterday: number;
  total_messages: number;
  new_messages_today: number;
  new_messages_yesterday: number;
  pending_suggestions: number;
  pending_annotations: number;
  last_updated: string;
}

export interface DailyCount {
  date: string;
  count: number;
}

export interface AdminTrends {
  registrations: DailyCount[];
  messages: DailyCount[];
  /** 游客消息数（内容不落库，只记数）。可选：滚动部署期旧后端没有此字段。 */
  anonymous_messages?: DailyCount[];
  active_users: DailyCount[];
}

export interface ActiveUserDetail {
  user_id: UserId;
  username: string | null;
  display_name: string | null;
  email: string | null;
  role: string;
  chat_messages: number;
  texts_read: number;
  /** 网站统计里按登录代号数的浏览次数；null = 该日早于代号上报（11-28），无从统计。旧后端没有这些字段 */
  dict_views?: number | null;
  history_views?: number | null;
  search_views?: number | null;
  last_active_at: string | null;
  api_provider: string | null;
}

export interface ActiveUserDayDetail {
  date: string;
  total: number;
  users: ActiveUserDetail[];
  /** 当天游客提问条数 */
  guest_messages?: number;
  sections_tracked?: boolean;
  members_since?: string | null;
}

export interface AdminUserItem {
  id: UserId;
  username: string;
  display_name: string | null;
  email: string;
  role: string;
  is_active: boolean;
  created_at: string;
  last_active_at: string | null;
}

export interface AdminAnnotationItem {
  id: AnnotationId;
  text_id: TextId;
  juan_num: number;
  annotation_type: string;
  content: string;
  user_id: UserId;
  username: string;
  status: string;
  created_at: string;
}

export async function getAdminOverview(): Promise<AdminOverview> {
  const { data } = await api.get<AdminOverview>("/admin/stats/overview");
  return data;
}

export async function getAdminTrends(days: number = 30): Promise<AdminTrends> {
  const { data } = await api.get<AdminTrends>("/admin/stats/trends", { params: { days } });
  return data;
}

export async function getAdminActiveUsers(date: string): Promise<ActiveUserDayDetail> {
  const { data } = await api.get<ActiveUserDayDetail>("/admin/stats/active-users", { params: { date } });
  return data;
}

export async function getAdminUsers(params: {
  page?: number;
  size?: number;
  q?: string;
  sort_by?: string;
  sort_order?: string;
}): Promise<PaginatedResponse<AdminUserItem>> {
  const { data } = await api.get<PaginatedResponse<AdminUserItem>>("/admin/users", { params });
  return data;
}

export interface AdminResetLink {
  url: string;
  expires_in: number;
  username: string;
  email: string;
  email_verified: boolean;
}

/** 为忘记密码的用户生成一次性重置链接（24 小时、一次有效；再生成即作废旧的）。 */
export async function createAdminResetLink(id: number): Promise<AdminResetLink> {
  const { data } = await api.post<AdminResetLink>(`/admin/users/${id}/reset-link`);
  return data;
}

/** 登录页「忘记密码」申请：不论账号是否存在，后端都回同一句话。 */
export async function submitPasswordResetRequest(account: string, contact: string): Promise<void> {
  await api.post("/auth/reset-request", { account, contact });
}

/** 凭一次性链接里的令牌设新密码。 */
export async function resetPasswordWithToken(token: string, newPassword: string): Promise<void> {
  await api.post("/auth/reset-password", { token, new_password: newPassword });
}

export async function updateAdminUser(
  id: number,
  payload: { role?: string; is_active?: boolean },
): Promise<AdminUserItem> {
  const { data } = await api.patch<AdminUserItem>(`/admin/users/${id}`, payload);
  return data;
}

export async function getAdminAnnotations(params: {
  page?: number;
  size?: number;
  status?: string;
}): Promise<PaginatedResponse<AdminAnnotationItem>> {
  const { data } = await api.get<PaginatedResponse<AdminAnnotationItem>>("/admin/annotations", { params });
  return data;
}

export interface AdminAuditLogItem {
  id: number;
  actor_id: number | null;
  actor_username: string | null;
  action: string;
  target_type: string;
  target_id: number | null;
  detail: Record<string, unknown> | null;
  created_at: string;
}

export async function getAdminAuditLog(params: {
  page?: number;
  size?: number;
  action?: string;
}): Promise<PaginatedResponse<AdminAuditLogItem>> {
  const { data } = await api.get<PaginatedResponse<AdminAuditLogItem>>("/admin/audit-log", { params });
  return data;
}

// --- Admin Module Usage (Umami analytics) ---

export interface ModuleEventItem {
  event_name: string;
  label: string;
  count: number;
  /** 不同访客数（大致 = 设备），已排除站长本人 */
  users: number;
}

export interface KeywordItem {
  keyword: string;
  count: number;
}

export interface AnswerQuality {
  chat_questions: number;
  citation_click: number;
  chat_copy: number;
  chat_retry: number;
  citation_click_rate: number | null;
  copy_rate: number | null;
  retry_rate: number | null;
}

export interface SectionUsageItem {
  section: string;
  /** 本周期动手的人（不同访客）与次数 */
  users: number;
  count: number;
  prev_users: number;
  prev_count: number;
  /** 登录用户数（按代号，11-28 起） */
  members: number;
  /** 浏览次数（含爬虫，仅参考） */
  pageviews: number;
}

export interface AdminModuleUsage {
  days: number;
  events: ModuleEventItem[];
  sections?: SectionUsageItem[];
  members_since?: string | null;
  top_search_keywords: KeywordItem[];
  answer_quality: AnswerQuality;
  /** 被排除的站长本人 + 本机开发事件数 */
  excluded_staff_events?: number;
}

export async function getAdminModuleUsage(days: number = 7): Promise<AdminModuleUsage> {
  const { data } = await api.get<AdminModuleUsage>("/admin/stats/module-usage", {
    params: { days },
  });
  return data;
}

// --- Admin: Answer-Quality Queue ---

export interface AnswerQueueSource {
  text_id: number;
  juan_num: number;
  chunk_index: number;
  chunk_text: string;
  score: number | null;
  title_zh: string;
  lang: string;
}

export interface AnswerQueueItem {
  message_id: number;
  session_id: number;
  question: string;
  answer: string;
  sources: AnswerQueueSource[];
  reason_tags: string[];
  suspicion_score: number;
  feedback: string | null;
  created_at: string;
}

export interface ScoreDistribution {
  p10: number | null;
  p25: number | null;
  p50: number | null;
  p90: number | null;
}

export interface AnswerQueueResponse {
  total_unreviewed: number;
  score_distribution: ScoreDistribution;
  tag_distribution: Record<string, number>;
  items: AnswerQueueItem[];
}

export interface AnswerReviewStats {
  reviewed_total: number;
  good: number;
  bad: number;
  by_category: Record<string, number>;
  last_reviewed_at: string | null;
}

export async function getAnswerQualityQueue(params: {
  window?: number;
  min_suspicion?: number;
  category?: string;
  limit?: number;
  offset?: number;
}): Promise<AnswerQueueResponse> {
  const { data } = await api.get<AnswerQueueResponse>(
    "/admin/answer-quality/queue",
    { params },
  );
  return data;
}

export async function submitAnswerReview(payload: {
  message_id: number;
  verdict: "good" | "bad";
  failure_category?: string;
  note?: string;
}): Promise<{ ok: boolean; remaining_unreviewed: number }> {
  const { data } = await api.post("/admin/answer-quality/reviews", payload);
  return data;
}

export async function getAnswerReviewStats(
  params?: { window?: number },
): Promise<AnswerReviewStats> {
  const { data } = await api.get<AnswerReviewStats>(
    "/admin/answer-quality/reviews/stats",
    { params },
  );
  return data;
}

export interface AdminPendingSummary {
  answer_quality: number;
  alignment_candidates: number;
  suggestions: number;
  feedbacks: number;
  annotations: number;
}

/** 侧边栏角标的唯一数据源:一次请求拿全部待办计数(后端全部走 COUNT)。 */
export async function getAdminPendingSummary(): Promise<AdminPendingSummary> {
  const { data } = await api.get<AdminPendingSummary>("/admin/pending-summary");
  return data;
}

// --- Similar Passages ---

export interface SimilarPassageItem {
  text_id: TextId;
  juan_num: number;
  chunk_text: string;
  score: number;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
}


// --- Chat (AI Q&A) ---

export interface ParallelChunk {
  text_id: number;
  juan_num: number;
  chunk_index: number;
  chunk_text: string;
  lang: string;  // "lzh" | "pi" | "sa" | "bo" | "en"
  title?: string;
  confidence?: number;
}

export interface ChatSource {
  text_id: TextId;
  juan_num: number;
  chunk_index?: number;
  chunk_text: string;
  score: number;
  title_zh?: string;
  // Trilingual RAG additions
  lang?: string;
  source_id?: number;
  parallel_chunks?: ParallelChunk[];
  // Portable cross-canon citation id (fojin:cbeta/T0001.1 …), null when the
  // source has no round-trippable cbeta_id.
  urn?: string | null;
  /** 贴原文定位：用户贴的原文逐字见于这一块（后端 passage_locator）。
   *  逐字出现 ≠ 原始出处，展示时措辞须如实。旧消息/旧后端没有这些字段。 */
  located?: boolean;
  /** 命中的那一段，取语料自己的字（繁体、原标点、已去硬换行）。 */
  located_window?: string | null;
  /** 全藏含这段文字的典籍数（含本书）；>1 时写「另见于」。0/缺省 = 未知。 */
  located_texts?: number | null;
}

export interface ChunkContextItem {
  chunk_index: number;
  chunk_text: string;
  is_center: boolean;
}

// --- Alignment API (trilingual cross-canon parallels) ---

export interface ParallelPair {
  text_id: number;
  juan_num: number;
  chunk_index: number;
  chunk_text: string;
  lang: string;
  title: string;
  confidence: number;
  original_preview?: string | null;
  original_lang?: string | null;
  /** "fojin" (alignment_pairs, deep-linkable) | "mitra-parallel" (inline Skt/Tib, CC BY-SA 4.0, no deep-link). */
  source?: string;
}

export interface ChunkAlignmentResponse {
  source_text_id: number;
  source_juan_num: number;
  source_chunk_index: number;
  parallels: ParallelPair[];
}

export interface JuanAlignmentEntry {
  chunk_index: number;
  chunk_text: string;
  parallels: ParallelPair[];
}

export interface JuanAlignmentResponse {
  text_id: number;
  juan_num: number;
  total_chunks: number;
  chunks_with_parallels: number;
  entries: JuanAlignmentEntry[];
}

export async function getChunkAlignment(
  textId: number,
  juanNum: number,
  chunkIndex: number,
  limit: number = 5,
): Promise<ChunkAlignmentResponse> {
  const { data } = await api.get<ChunkAlignmentResponse>(
    `/alignment/chunks/${textId}/${juanNum}/${chunkIndex}`,
    { params: { limit } },
  );
  return data;
}

export async function getJuanAlignment(
  textId: number,
  juanNum: number,
): Promise<JuanAlignmentResponse> {
  const { data } = await api.get<JuanAlignmentResponse>(
    `/alignment/texts/${textId}/juans/${juanNum}`,
  );
  return data;
}

export interface AlignmentCatalogEntry {
  text_id: number;
  cbeta_id: string;
  title_zh: string;
  other_lang: string;
  pair_count: number;
  partner_count: number;
  avg_confidence: number | null;        // fojin-verified only; null for mitra-only
  sources: string[];                    // "fojin" (verified) / "mitra" (parallel)
  sample_juan: number;
  sample_partner_id: number | null;     // mitra coverage has no fojin partner
  sample_partner_title: string;
}

export interface AlignmentCatalogResponse {
  entries: AlignmentCatalogEntry[];
  total_pairs: number;
}

export async function getAlignmentCatalog(): Promise<AlignmentCatalogResponse> {
  const { data } = await api.get<AlignmentCatalogResponse>("/alignment/catalog");
  return data;
}

export interface CanonicalParallel {
  related_text_id: number;
  related_cbeta_id: string;
  related_title: string;
  related_lang: string;
  relation_type: string;
  note?: string | null;
  pali_preview?: string | null;
  english_preview?: string | null;
}

export interface CanonicalParallelsResponse {
  text_id: number;
  source_cbeta_id: string;
  source_title: string;
  total: number;
  parallels: CanonicalParallel[];
}

export async function getCanonicalParallels(textId: number): Promise<CanonicalParallelsResponse> {
  const { data } = await api.get<CanonicalParallelsResponse>(
    `/alignment/canonical/${textId}`,
  );
  return data;
}

export interface FullParallelContentResponse {
  text_id: number;
  cbeta_id: string;
  title: string;
  lang: string;
  pali_full?: string | null;
  english_full?: string | null;
  pali_chars: number;
  english_chars: number;
}

export async function getFullParallelContent(textId: number): Promise<FullParallelContentResponse> {
  const { data } = await api.get<FullParallelContentResponse>(
    `/alignment/canonical/full/${textId}`,
  );
  return data;
}

// --- Sentence-level alignment (逐句对读, P4-C frozen contract) ---
// GET /api/alignment/sentences/{text_id}/{juan_num} — side_a is always the
// requested text (current juan, Chinese side), side_b the counterpart foreign
// text (carries its own text_id/juan_num for future deep-linking). Ships dark:
// an empty sentence_alignments table (or the flag off) yields total=0 / pairs=[]
// and never errors.
export interface SentenceSideA {
  char_start: number;
  char_end: number;
  lang: string;
  text: string;
}

export interface SentenceSideB {
  text_id: number;
  juan_num: number;
  char_start: number;
  char_end: number;
  lang: string;
  title: string;
  text: string;
}

export interface SentencePair {
  side_a: SentenceSideA;
  side_b: SentenceSideB;
  similarity: number;
  align_type: "1-1" | "1-2" | "2-1";
  method: string;
  is_verified: boolean;
}

export interface SentenceAlignmentResponse {
  text_id: number;
  juan_num: number;
  total: number;
  pairs: SentencePair[];
}

export async function getSentenceParallels(
  textId: number,
  juanNum: number,
): Promise<SentenceAlignmentResponse> {
  const { data } = await api.get<SentenceAlignmentResponse>(
    `/alignment/sentences/${textId}/${juanNum}`,
  );
  return data;
}

export interface ChunkContextResponse {
  text_id: TextId;
  juan_num: number;
  title_zh: string;
  center_chunk_index: number;
  radius: number;
  chunks: ChunkContextItem[];
  has_more_before: boolean;
  has_more_after: boolean;
}

export async function getChunkContext(
  textId: TextId | number,
  juanNum: number,
  chunkIndex: number,
  radius: number = 2,
): Promise<ChunkContextResponse> {
  const { data } = await api.get<ChunkContextResponse>(
    `/texts/${textId}/juans/${juanNum}/chunks/${chunkIndex}/context`,
    { params: { radius } },
  );
  return data;
}

export interface ChatResponse {
  session_id: ChatSessionId;
  message: string;
  sources: ChatSource[];
  trust_status?: ChatTrustStatus | null;
}

export interface ChatSessionItem {
  id: ChatSessionId;
  title: string | null;
  // Optional, not `boolean`: during a rolling backend deploy a replica running
  // the pre-0174 code answers /chat/sessions without this field, and the new
  // bundle is already being served. Undefined must read as "not pinned".
  pinned?: boolean;
  created_at: string;
}

export type ChatTrustState =
  | "verified"
  | "citation_corrected"
  | "quote_relaxed"
  | "quote_unverified"
  | "sources_available"
  | "no_sources";

/** One quoted passage behind `quote_checked_count` — produced by the same scan
 *  that counts, over the served answer (failing quotes were already stripped to
 *  prose by the verifier, so every entry here passed the verbatim check). */
export interface ChatCheckedQuote {
  title: string;
  juan: number | null;
  quote: string;
}

export interface ChatTrustStatus {
  state: ChatTrustState;
  citation_count: number;
  source_count: number;
  citation_mutation_count: number;
  quote_mutation_count: number;
  /** How many 「…」 quotes were verbatim-checked against a source. null for
   *  historical answers reconstructed from a diagnostic (not stored there). */
  quote_checked_count?: number | null;
  /** The passages counted above, in answer order. Absent/null when the list is
   *  not known for certain (old backend replica, or a historical row whose
   *  recomputed list disagrees with the stored count) — show the count only. */
  checked_quotes?: ChatCheckedQuote[] | null;
  max_source_score?: number | null;
  min_source_score?: number | null;
}

// --- Research assistant (POST /api/research/query) ---

export interface ResearchStep {
  tool: string; // "corpus" | "dictionary" | "entity"
  query: string;
  aspect: string;
  num_sources: number;
}

export interface ResearchReference {
  kind: string; // "dictionary" | "entity"
  term: string;
  detail: string;
  source?: string | null;
}

export interface ResearchReport {
  question: string;
  plan: ResearchStep[];
  answer: string;
  sources: ChatSource[];
  references: ResearchReference[];
  trust_status?: ChatTrustStatus | null;
}

export async function runResearch(question: string, maxSteps = 3): Promise<ResearchReport> {
  // The agent fans out into a plan + several retrievals + a synthesis, all on a
  // (often reasoning-class) LLM, so a single call routinely runs 60-90s — far
  // past the 15s axios default. Give it a 3-minute ceiling so the client waits
  // instead of aborting with a spurious "research failed".
  const { data } = await api.post<ResearchReport>(
    "/research/query",
    { question, max_steps: maxSteps },
    { timeout: 180000 },
  );
  return data;
}

/** 检索完成、生成尚未开始时的轻量进度信息。只用于等待期提示，与答案下方的
 *  完整 `sources` 列表是两回事（后者仍在答案之后才发）。 */
/** retrieved.refs 的一条：等待期可点开原文的定位字段。没有 chunk_text —— 它不是 ChatSource。 */
export interface ChatRetrievalRef {
  text_id: number;
  juan_num: number;
  chunk_index?: number | null;
  title_zh?: string | null;
}

export interface ChatRetrieval {
  count: number;
  titles: string[];
  /** 旧后端副本（滚动部署期间）不带；缺席时前端退回纯文本经名。 */
  refs?: ChatRetrievalRef[];
  /** 贴原文定位命中时才有：让定位卡片在模型作答前就出现。 */
  located?: ChatRetrievalLocated | null;
}

export interface ChatRetrievalLocated {
  text_id: number;
  juan_num: number;
  chunk_index?: number | null;
  title_zh?: string | null;
  window?: string | null;
  texts?: number | null;
}

/** 推理模型思考阶段的进度帧（后端按约 4 帧/秒节流聚合，见
 *  REASONING_EMIT_INTERVAL_S；前端 ReasoningExcerpt 打字机再平滑成逐字流）。
 *
 *  `text` 是这一帧聚合的推理文本片段（后端单帧封顶、保尾弃头）。
 *  2026-08-13 决定发文本（推翻本文件更早「只发字数」的注释）：削推理档位换
 *  速度已被 90 题 eval 证否（low 档逐字保真度 −12.9pp），等待的 30-180 秒砍
 *  不掉，能改的只有等待的感受。原注释担心的「中间结论摆在答案位置」由三条
 *  护栏顶住：只渲染进等待区、带「非回答」标签、首个 token 一到整块销毁 ——
 *  **绝不写进 content**（空转兜底按哨兵身份判断，这条有承重测试）。
 *
 *  `chars` **仅作活性信号，不要当字数显示** —— 它跨 fallback 累加（主模型失败
 *  切备用模型时不重置），所以不等于「本次推理的字数」。text 同理跨 fallback
 *  相邻，但显示端是滚动活窗且随答案销毁，混排无害。 */
export interface ChatReasoning {
  chars: number;
  text?: string;
}

/** 详细回答准备阶段的一步检索（后端 search_step 帧，见 deep_retrieval）。 */
export interface ChatSearchStep {
  kind: "main" | "query" | "phrase" | "root" | "read" | "parallel" | "works" | "dict" | "review";
  q?: string;
  n?: number;
}

export interface ChatMessageItem {
  id: number;
  role: string;
  content: string;
  sources: ChatSource[] | null;
  trust_status?: ChatTrustStatus | null;
  feedback?: string | null;
  created_at: string;
  /** 仅存在于流式生成过程中；不持久化，历史消息读回来时为空。 */
  retrieval?: ChatRetrieval | null;
  /** 详细回答的检索过程（同样只在流式生成中存在）。 */
  searchSteps?: ChatSearchStep[] | null;
  /** 这条回答是「详细回答」生成的（不持久化；用于不再显示「详细回答」按钮） */
  detail?: boolean;
  /** 首个推理信号到达的时刻（epoch ms），用于渲染「已思考 N 秒」。同样不持久化。 */
  reasoningSince?: number | null;
  /** 等待期「思考过程片段」活窗的内容（保尾截断）。只在 content 仍是哨兵时
   *  渲染，首个 token 一到即清空 —— 绝不持久化、绝不混进 content。 */
  reasoningText?: string | null;
  /** 首个正文 token 到达时从 reasoningText 移过来的完整思考文本，只供回答上方的
   *  摘要条在用户**主动展开**时显示（带「非最终回答」标签）。同样不持久化、绝不混进 content。 */
  reasoningFinal?: string | null;
  /** 从按下发送到第一个正文字到达的毫秒数。等待的绝大部分花在这一段（生产实测
   *  24-180 秒），所以它和总耗时分开报。空回复（一个 token 都没来）时为 null。 */
  firstTokenMs?: number | null;
  /** 从按下发送到流结束的毫秒数。它的存在与否同时充当「这条是本次会话生成的」
   *  标记 —— 历史消息读回来时为空，不会显示一个没人计过的时间。 */
  totalMs?: number | null;
  /** 后端 truncated 帧：答案被 max_tokens 截断。只在本次会话内有效，不持久化 ——
   *  刷新后「继续写完」消失，与耗时同一口径。 */
  truncated?: boolean;
}

export interface SharedQA {
  id: string;
  question: string;
  answer: string;
  sources: ChatSource[] | null;
  view_count: number;
  created_at: string;
}

export interface SharedQACreated {
  id: string;
  url: string;
}

export async function createSharedQA(payload: {
  question: string;
  answer: string;
  sources: ChatSource[] | null;
}): Promise<SharedQACreated> {
  const { data } = await api.post<SharedQACreated>("/share/qa", payload);
  return data;
}

// ── 「这句经，佛真的说过吗？」 (/verify) ─────────────────────────────────

export type CanonClass =
  | "sutra" | "vinaya" | "treatise" | "commentary" | "school" | "history" | "apocrypha" | "later" | "unknown";

export interface ClaimSource {
  text_id: number;
  cbeta_id: string | null;
  title_zh: string | null;
  juan_num: number;
  reader_url: string | null;
  canon_class: CanonClass | null;
}

export interface ClaimClose {
  text_id: number;
  juan_num: number;
  reader_url: string | null;
  similarity: number;
  /** The canon's wording, in the matcher's normalised space (simplified, no punctuation). */
  window_normalised: string;
  cbeta_id: string | null;
  title_zh: string | null;
  canon_class: CanonClass | null;
}

export interface ClaimSegment {
  text: string;
  found: boolean;
  sources: ClaimSource[];
  similarity: number;
  /** Not verbatim, but the canon has it worded slightly differently. */
  close: ClaimClose | null;
  /** Occurs verbatim, but too short and standalone to say where a saying comes from. */
  weak?: boolean;
}

export interface ClaimVerdict {
  query: string;
  verdict: "sutra" | "not_sutra" | "variant" | "partial" | "absent";
  source_class: CanonClass | null;
  segments: ClaimSegment[];
}

/** One fascicle where /verify/quote confirmed the text verbatim; earliest in canon first. */
export interface QuoteMatch {
  text_id: number;
  cbeta_id: string | null;
  title_zh: string | null;
  juan_num: number;
  reader_url: string | null;
  canon_class: CanonClass | null;
  /** 前 3 条命中才定位到行；定位不到为空（见 backend machine_citation_api.enrich_verdict） */
  cbeta_line_head?: string | null;
  citation?: string | null;
}

/** Subset of the backend QuoteVerdict the search page uses. */
export interface QuoteVerdict {
  quote: string;
  verbatim: boolean;
  matches: QuoteMatch[];
  matches_capped: boolean;
}

export async function verifyQuote(q: string, hint?: { cite?: string; juan?: number }): Promise<QuoteVerdict> {
  const { data } = await api.get<QuoteVerdict>("/verify/quote", { params: { q, ...(hint ?? {}) } });
  return data;
}

export async function verifyClaim(q: string): Promise<ClaimVerdict> {
  const { data } = await api.get<ClaimVerdict>("/verify/claim", { params: { q } });
  return data;
}

/** Server-rendered result card (verdict recomputed server-side; only q + label language are sent). */
export function verifyCardUrl(q: string, lang: string): string {
  const params = new URLSearchParams({ q, lang: lang === "zh-Hant" || lang === "en" ? lang : "zh" });
  return `/api/og/verify?${params.toString()}`;
}

export async function getSharedQA(id: string): Promise<SharedQA> {
  const { data } = await api.get<SharedQA>(`/share/qa/${id}`);
  return data;
}

export async function sendChatMessage(
  message: string,
  sessionId?: number,
): Promise<ChatResponse> {
  const { data } = await api.post<ChatResponse>("/chat", {
    message,
    session_id: sessionId,
  }, { timeout: 300000 });
  return data;
}

export interface ChatQuota {
  limit: number;
  used: number;
  remaining: number;
  has_byok: boolean;
  /**
   * Whether the backend actually recognised a logged-in user for this request.
   * `false` covers both "no token sent" and "token sent but expired/invalid" —
   * the backend cannot tell those apart either, but the *client* can: if it
   * still holds a user in its persisted store and gets `false` back, the
   * session expired. Without this the expired case is indistinguishable from
   * being a guest, and the UI renders a logged-in banner around a guest quota.
   */
  authenticated: boolean;
}

export async function getChatQuota(): Promise<ChatQuota> {
  const { data } = await api.get<ChatQuota>("/chat/quota");
  // 服务端刚认下了当前这张票，本地那条「你的登录死了」到此就是被推翻的陈旧事实。
  // 这个自愈是必需的：标记存在 sessionStorage，活得过页面重载、也活得过浏览器
  // 「恢复上次标签页」，而全项目只有 setAuth/logout 会清它 —— 一条残留标记能在
  // 一个完全有效的会话上长期挂着假横幅，且在别的标签页重新登录也碰不到它。
  if (data.authenticated) clearSessionExpired();
  return data;
}

export async function getChatSessions(): Promise<ChatSessionItem[]> {
  const { data } = await api.get<ChatSessionItem[]>("/chat/sessions");
  return data;
}

export async function getChatSession(sessionId: number): Promise<{
  id: number;
  title: string | null;
  messages: ChatMessageItem[];
  created_at: string;
}> {
  const { data } = await api.get(`/chat/sessions/${sessionId}`);
  return data;
}

export async function getChatSessionMessages(
  sessionId: number,
  page: number = 1,
  size: number = 50,
): Promise<{ total: number; page: number; size: number; messages: ChatMessageItem[] }> {
  // 2026-12-18：近 30 天 90 次「加载会话超时」，全在大陆、集中在少数读者；数据库 15 毫秒、响应体压缩后
  // 几十 KB，卡在线路上（同 11-25 的结论）。第一次只等 7 秒，超时再试一次（那次等 15 秒）。
  const { data } = await api.get(`/chat/sessions/${sessionId}/messages`, { params: { page, size }, timeout: 7000, retryOnTimeout: true });
  return data;
}

export async function deleteChatSession(sessionId: number): Promise<void> {
  await api.delete(`/chat/sessions/${sessionId}`);
}

/** Rename and/or (un)pin a session. Omitted fields are left untouched. */
export async function updateChatSession(
  sessionId: number,
  patch: { title?: string; pinned?: boolean },
): Promise<ChatSessionItem> {
  const { data } = await api.patch<ChatSessionItem>(`/chat/sessions/${sessionId}`, patch);
  return data;
}

export async function updateChatMessageFeedback(
  messageId: number,
  feedback: "up" | "down" | null,
): Promise<void> {
  await api.put(`/chat/messages/${messageId}/feedback`, { feedback });
}

export interface HotQuestionsResponse {
  questions: string[];
}

export async function getHotQuestions(): Promise<HotQuestionsResponse> {
  const { data } = await api.get<HotQuestionsResponse>("/chat/hot-questions");
  return data;
}

export type HotQuestionCategory =
  | "白话翻译" // i18n-exempt — backend enum contract
  | "经文解读" // i18n-exempt — backend enum contract
  | "对比辨析" // i18n-exempt — backend enum contract
  | "佛教史话"; // i18n-exempt — backend enum contract

export interface HotQuestionCard {
  id: number;
  category: HotQuestionCategory;
  display_text: string;
}

export interface HotQuestionCardsResponse {
  questions: HotQuestionCard[];
}

export async function getRandomHotQuestions(
  excludeIds: number[] = [],
): Promise<HotQuestionCardsResponse> {
  const params = excludeIds.length
    ? { exclude_ids: excludeIds.join(",") }
    : undefined;
  const { data } = await api.get<HotQuestionCardsResponse>(
    "/chat/hot-questions/random",
    { params },
  );
  return data;
}

export interface StreamCallbacks {
  onToken: (content: string) => void;
  onSources: (sources: ChatSource[]) => void;
  onTrustStatus?: (trustStatus: ChatTrustStatus) => void;
  onSessionId: (sessionId: number) => void;
  onSearching?: (message: string) => void;
  /** 详细回答的多轮检索每做一步触发一次。 */
  onSearchStep?: (step: ChatSearchStep) => void;
  /** 检索完成、生成开始之前触发一次。用于把等待期的静态文案换成实际召回的经典。 */
  onRetrieved?: (retrieval: ChatRetrieval) => void;
  /** 答案被上游 max_tokens 截断（finish_reason=length / max_tokens）。流本身仍正常结束；
   *  消费方据此渲染「继续写完」。reason 原样透传，旧帧没带时为 "unknown"。 */
  onTruncated?: (reason: string) => void;
  /** 推理模型思考期间按约 1 次/秒触发。用于证明「仍在推进」而非卡死。 */
  onReasoning?: (reasoning: ChatReasoning) => void;
  /**
   * Backend has rewritten one or more 【《X》第N卷】 references in the
   * answer to anchor them to retrieved sources. The full corrected
   * answer is provided; the consumer should replace the visible
   * message body with this value so reload + the just-streamed view
   * stay consistent with what was persisted.
   */
  onCitationCorrection?: (correctedAnswer: string) => void;
  /**
   * Real chat_messages.id of the just-persisted assistant reply. Arrives
   * after the stream is otherwise complete (after sources/correction,
   * before done). Consumers must swap their in-flight Date.now()
   * placeholder id with this real id, so the feedback / share buttons
   * target the correct row.
   */
  onMessageId?: (assistantMessageId: number) => void;
  /**
   * @param message 给用户看的文案（会进气泡）。
   * @param code    给埋点用的稳定标识，白名单取值：服务端 error 帧里的 code
   *                （quota / upstream_timeout / empty_completion …），或本文件
   *                产生的 http_<status> / network / client_timeout / stalled（30 秒无数据，见
   *                STREAM_STALL_MS）/ cancelled。
   *                `cancelled` 是用户自己按的停止，**不是**故障 —— 消费方必须
   *                把它排除在失败率之外，否则「等不及推理模型、手动停止」会被
   *                当成断流计入分子。
   */
  onError: (message: string, code?: string) => void;
  /**
   * 断线后自动接上了（只在带 clientRequestId 时发生）：
   * - "resume"：服务器开始从头重放这次回答——调用方必须清掉已显示的半截内容，随后的帧会重新填满；
   * - "resend"：服务器没收到这次提问，已自动重发一次（此前一个字节都没收到，无需清理）。
   */
  onResume?: (kind: "resume" | "resend") => void;
  onDone: () => void;
  /**
   * 流结束时的诊断（在 onDone 之前调用）：收到多少字节、按顺序收到了哪些帧、HTTP 状态。
   * 只给「一个字都没收到」(silent_done) 埋点用——事后能分清是服务端没发、发了没解析，还是被截断。
   */
  onStreamStats?: (stats: StreamStats) => void;
}

export interface StreamStats {
  bytes: number;
  /** 收到的帧类型，按顺序、相邻去重，最多 12 个 */
  frames: string[];
  status: number;
}

export interface ReadingContext {
  text_id: number;
  juan_num: number;
  selected_text?: string;
  page_content?: string;
}

export interface ChatStreamOptions {
  signal?: AbortSignal;
  readingContext?: ReadingContext;
  hotQuestionId?: number | null;
  modelId?: string | null;
  attachmentIds?: number[] | null;
  /** 「重新生成」：后端把本会话最后一轮从上下文里去掉，新答案落库时替换旧的那对。 */
  regenerate?: boolean;
  /** 提问编号（32 位十六进制，浏览器随机生成）：断线续传凭它接着收；游客另可凭它取回整条答案（getGuestResult） */
  clientRequestId?: string | null;
  /** 「详细回答」：多读原文、结构化作答，慢但更充分（后端 ChatRequest.detail） */
  detail?: boolean;
}

/**
 * 多久一点数据都没收到就判定连接已死（2026-11-28）。
 *
 * 服务端在模型思考时约每 0.3 秒发一次进度帧、空闲时每 25 秒一次心跳；生产直连实测一次 98 秒的回答，
 * 相邻两帧最长只隔 1.9 秒。而断流时浏览器往往一个字节都收不到，此前要干等满 5 分钟超时才开始找回
 * （找回耗时中位约 150 秒，15/38 次超过 4 分钟）。30 秒是正常最长间隔的 15 倍以上；误判的代价
 * 只是提前去找一次答案。
 */
export const STREAM_STALL_MS = 30_000;

/** 一次提问最多续传几次（每次断了都从头重放，所以不怕多续；3 次还续不上就交给回库找回）。 */
export const STREAM_MAX_RESUMES = 3;
/** 断开后隔多久去续：给刚断的网络一点恢复时间，也避免紧贴着重连。 */
export const STREAM_RESUME_DELAY_MS = 1000;
/** 续传接口「没见过这个编号」时 404 响应里的 detail（后端 api/chat.py chat_stream_resume） */
export const STREAM_RESUME_UNKNOWN = "unknown request";

/** 判定连接已死：页面在前台、且距上次收到数据（或上次切回前台）已超过 STREAM_STALL_MS。 */
export function isStreamStalled(now: number, lastActivityAt: number, visible: boolean): boolean {
  return visible && now - lastActivityAt > STREAM_STALL_MS;
}

/** 游客断线后取回已生成的答案；还没生成完或已过期返回 null（取回即删，只能取一次）。 */
export async function getGuestResult(
  requestId: string,
): Promise<{ content: string; sources: ChatSource[]; trust_status?: ChatTrustStatus } | null> {
  try {
    const { data } = await api.get(`/chat/guest-result/${requestId}`);
    return data;
  } catch {
    return null;
  }
}

export function sendChatMessageStream(
  message: string,
  sessionId: number | undefined,
  masterId: string | null,
  callbacks: StreamCallbacks,
  options: ChatStreamOptions = {},
): Promise<void> {
  const {
    signal,
    readingContext,
    hotQuestionId,
    modelId,
    attachmentIds,
    regenerate,
    clientRequestId,
    detail,
  } = options;
  return new Promise<void>((resolve) => {
    // Get auth token from localStorage (same pattern as axios interceptor)
    let token = "";
    try {
      const raw = localStorage.getItem("fojin-auth");
      if (raw) {
        const { state } = JSON.parse(raw);
        if (state?.token) token = state.token;
      }
    } catch { /* ignore */ }

    // 断线续传（2026-12-09，后端 services/stream_buffer.py）：带了提问编号时，连接断了先凭编号接着收
    // （服务器从头重放已生成的帧并跟到结束），续不上才把错误交给调用方走原来的回库找回。
    // 服务器没见过这个编号（404）且一个字节都没收到过 = 请求没送到，自动重发一次。
    // 当前这条连接：首次提问、续传、重发各开一条，旧连接迟到的回调一律按 `x !== xhr` 忽略
    let xhr!: XMLHttpRequest;
    let lastIndex = 0;
    let buffer = "";
    let done = false;
    let aborted = false;
    let everReceived = false;
    let resumesLeft = clientRequestId ? STREAM_MAX_RESUMES : 0;
    let resent = false;
    let pendingReplay = false;
    let gotErrorFrame = false;
    const frames: string[] = [];
    const noteFrame = (type: string) => {
      if (frames.length < 12 && frames[frames.length - 1] !== type) frames.push(type);
    };
    const reportStats = () => {
      callbacks.onStreamStats?.({ bytes: xhr.responseText?.length ?? 0, frames: [...frames], status: xhr.status });
    };
    /** 收尾：只走一次。带 message 即报错（交给调用方回库找回 / 显示失败）。 */
    const finish = (message?: string, code?: string) => {
      if (done) return;
      done = true;
      stopWatch();
      if (message !== undefined) callbacks.onError(message, code);
      reportStats();
      callbacks.onDone();
      resolve();
    };
    /** 连接没了（断网 / 超时 / 30 秒无数据）：还能续就续，不能续才报错。 */
    const dropped = (message: string, code: string) => {
      if (done) return;
      // 服务端的 error 帧已经送到（额度用完、上游失败…），只差一个 done：错误已报过，直接收尾。
      // 去续的话重放会把同一个错误再报一遍。
      if (gotErrorFrame) {
        finish();
        return;
      }
      if (aborted || resumesLeft <= 0 || !clientRequestId) {
        finish(message, code);
        return;
      }
      resumesLeft -= 1;
      lastActivityAt = Date.now();
      window.setTimeout(() => {
        if (!done && !aborted) openResume(message, code);
      }, STREAM_RESUME_DELAY_MS);
    };

    // 断流监测：手机切到后台时浏览器会暂停收数据，切回来先重新计时，不能把这段当成断流。
    let lastActivityAt = Date.now();
    const onVisible = () => {
      if (document.visibilityState === "visible") lastActivityAt = Date.now();
    };
    document.addEventListener("visibilitychange", onVisible);
    const stallTimer = window.setInterval(() => {
      if (done) {
        stopWatch();
        return;
      }
      if (!isStreamStalled(Date.now(), lastActivityAt, document.visibilityState === "visible")) return;
      const dead = xhr;
      // 先换掉 onload/onerror 再 abort：这次断开由这里统一处理，别让 abort 触发的回调再处理一遍
      dead.onload = dead.onerror = dead.ontimeout = dead.onprogress = null;
      dead.abort();
      dropped(i18n.t("chat.stream.networkError"), "stalled");
    }, 1000);
    function stopWatch() {
      window.clearInterval(stallTimer);
      document.removeEventListener("visibilitychange", onVisible);
    }

    function processChunk(newText: string) {
      buffer += newText;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const payload = line.slice(6).trim();
        if (!payload) continue;
        try {
          const event = JSON.parse(payload);
          noteFrame(String(event.type));
          // 续传的第一帧到了才清掉半截回答：续传连上却一帧都没有时，已显示的字要留着
          if (pendingReplay) {
            pendingReplay = false;
            callbacks.onResume?.("resume");
          }
          switch (event.type) {
            case "token":
              callbacks.onToken(event.content);
              break;
            case "sources":
              callbacks.onSources(event.sources);
              break;
            case "reasoning":
              // 显式重建对象（不透传整个 event）：字段白名单在这里。text 旧后端
              // 没有 —— 滚动部署期间保持可选。
              callbacks?.onReasoning?.({
                chars: event.chars,
                text: typeof event.text === "string" ? event.text : undefined,
              });
              break;
            case "retrieved":
              callbacks?.onRetrieved?.({
                count: event.count,
                titles: Array.isArray(event.titles) ? event.titles : [],
                refs: Array.isArray(event.refs) ? event.refs : undefined,
                located:
                  event.located && typeof event.located === "object" && typeof event.located.text_id === "number"
                    ? event.located
                    : undefined,
              });
              break;
            case "truncated":
              callbacks?.onTruncated?.(typeof event.reason === "string" ? event.reason : "unknown");
              break;
            case "trust_status":
              callbacks?.onTrustStatus?.(event.trust_status);
              break;
            case "session_id":
              callbacks.onSessionId(event.session_id);
              break;
            case "searching":
              callbacks?.onSearching?.(event.message);
              break;
            case "search_step":
              callbacks?.onSearchStep?.({ kind: event.kind, q: event.q, n: event.n });
              break;
            case "citation_correction":
              callbacks?.onCitationCorrection?.(event.content);
              break;
            case "message_id":
              callbacks?.onMessageId?.(event.id);
              break;
            case "error":
              // code 是后端新加的字段。滚动部署期间（前端已换、后端还是旧副本）
              // 会收到没有 code 的帧，落到 "server" 而不是 undefined —— 分析时
              // 「旧后端」和「未知成因」是两件事，别混成一个空桶。
              gotErrorFrame = true;
              callbacks.onError(event.message, event.code ?? "server");
              break;
            case "done":
              finish();
              return;
          }
        } catch { /* skip malformed JSON */ }
      }
    }

    /** 读出 x 新到的数据并解析；x 已不是当前连接（被续传换掉）就忽略。 */
    function consume(x: XMLHttpRequest) {
      if (x !== xhr || done) return;
      lastActivityAt = Date.now();
      const newData = x.responseText.substring(lastIndex);
      lastIndex = x.responseText.length;
      if (newData) {
        everReceived = true;
        processChunk(newData);
      }
    }

    function openResume(message: string, code: string) {
      const x = new XMLHttpRequest();
      xhr = x;
      lastIndex = 0;
      buffer = "";
      pendingReplay = true;
      x.open("GET", `/api/chat/stream/resume/${clientRequestId}`);
      // 只有 200 才是重放的数据。404/503 的响应体浏览器也会先触发 progress，当成数据读就会把
      // everReceived 置真，「请求没送到 → 自动重发」永远不触发（12-09 审查实测 Chromium 事件顺序）。
      x.onprogress = () => {
        if (x.status === 200) consume(x);
      };
      x.onload = () => {
        if (x !== xhr || done) return;
        if (x.status === 404) {
          // 服务器没见过这次提问。一个字节都没收到过才重发（收到过说明请求到了、只是暂存已过期）。
          // 必须认续传接口自己的那句 detail：滚动部署时旧后端还没有这个接口，路由层的 404
          // （"Not Found"）不代表「没见过」，据此重发会让同一个问题生成两遍。
          let unknown = false;
          try { unknown = JSON.parse(x.responseText).detail === STREAM_RESUME_UNKNOWN; } catch { /* ignore */ }
          if (unknown && !everReceived && !resent) {
            resent = true;
            pendingReplay = false;
            callbacks.onResume?.("resend");
            openPost();
            return;
          }
          finish(message, code);
          return;
        }
        if (x.status !== 200) {
          dropped(message, code);
          return;
        }
        consume(x);
        if (done) return;
        // 200 却没等到 done 帧：生成任务没了（比如部署重启）。再续也是同样的结果，交给调用方
        // （服务端的错误已经报过就不再报第二次）。
        if (gotErrorFrame) finish();
        else finish(message, code);
      };
      x.onerror = () => {
        if (x === xhr) dropped(message, code);
      };
      x.ontimeout = x.onerror;
      x.timeout = 300000;
      x.send();
    }

    function openPost() {
      xhr = new XMLHttpRequest();
      const x = xhr;
      lastIndex = 0;
      buffer = "";
      x.open("POST", "/api/chat/stream");
      x.setRequestHeader("Content-Type", "application/json");
      if (token) x.setRequestHeader("Authorization", `Bearer ${token}`);

      x.onprogress = () => consume(x);

      x.onload = function () {
        if (x !== xhr || done) return;
        // Process any remaining data
        consume(x);
        if (done) return;
        if (x.status === 401) {
          // 登录态过期。这里曾经硬跳 /login，代价是把整段对话连同用户刚打完的
          // 那个问题一起清掉 —— 而 /chat 本来就是公开页，游客也能问。清掉身份、
          // 把原因说明白就够了：他可以直接重发（走游客配额），或者点页面上那个
          // 会先把对话暂存下来的登录入口（goLoginKeepingTranscript）。
          useAuthStore.getState().logout();
          // 同上：logout() 会清掉这个标记，所以必须在其后置位。下面那句
          // onError 只是一次性的行内提示，滚上去就看不见了；标记留下来，
          // 页面上的常驻横幅才能继续说明"你现在是游客身份"。
          markSessionExpired();
          finish(i18n.t("chat.stream.sessionExpired"), "unauthorized");
          return;
        }
        if (x.status !== 200) {
          let detail = i18n.t("chat.stream.sendFailed");
          try { detail = JSON.parse(x.responseText).detail || detail; } catch { /* ignore */ }
          finish(detail, `http_${x.status}`);
          return;
        }
        // 自动重发的那次若被服务器当作重复、改为重放第一次的流，却没等到 done（第一次的暂存断了）：
        // 回答多半仍在生成并会存库，按断网报给调用方去回库找，别悄悄显示「请求失败」。
        if (resent && !gotErrorFrame) finish(i18n.t("chat.stream.networkError"), "network");
        else finish();
      };

      x.onerror = function () {
        if (x === xhr) dropped(i18n.t("chat.stream.networkError"), "network");
      };

      x.ontimeout = function () {
        if (x === xhr) dropped(i18n.t("chat.stream.timeout"), "client_timeout");
      };

      // 5 min — must exceed the backend's per-LLM-call timeout (120s for
      // reader-mode page_content + retry/fallback chain) so a slow reasoning
      // model on a long passage doesn't get killed by the client mid-stream
      // and surface as the generic "请求失败，请重试". 90s was the original
      // cap and routinely tripped on DeepSeek V4 Pro + reader-mode juan.
      x.timeout = 300000;

      x.send(JSON.stringify({
      message,
      session_id: sessionId ?? null,
      master_id: masterId,
      ...(modelId ? { model_id: modelId } : {}),
      ...(hotQuestionId != null ? { hot_question_id: hotQuestionId } : {}),
      ...(regenerate ? { regenerate: true } : {}),
      ...(detail ? { detail: true } : {}),
      ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
      ...(attachmentIds && attachmentIds.length > 0
        ? { attachment_ids: attachmentIds }
        : {}),
      ...(readingContext ? {
        text_id: readingContext.text_id,
        juan_num: readingContext.juan_num,
        selected_text: readingContext.selected_text ?? null,
        page_content: readingContext.page_content ?? null,
      } : {}),
      }));
    }

    // AbortSignal support
    if (signal) {
      signal.addEventListener("abort", () => {
        aborted = true;
        const cur = xhr;
        cur.onload = cur.onerror = cur.ontimeout = cur.onprogress = null;
        cur.abort();
        finish(i18n.t("chat.stream.cancelled"), "cancelled");
      });
    }

    openPost();
  });
}

// --- BYOK (Bring Your Own Key) ---

export interface ApiKeyStatus {
  has_api_key: boolean;
  provider: string | null;
  model: string | null;
  key_preview: string | null;
}

export async function getApiKeyStatus(): Promise<ApiKeyStatus> {
  const { data } = await api.get<ApiKeyStatus>("/auth/api-key");
  return data;
}

export async function saveApiKey(payload: {
  api_key: string;
  provider: string;
  model?: string;
  custom_url?: string;
}): Promise<ApiKeyStatus> {
  const { data } = await api.put<ApiKeyStatus>("/auth/api-key", payload);
  return data;
}

export async function deleteApiKey(): Promise<void> {
  await api.delete("/auth/api-key");
}

export interface ChangePasswordResponse {
  access_token: string;
  token_type: string;
}

export async function changePassword(payload: {
  old_password: string;
  new_password: string;
}): Promise<ChangePasswordResponse> {
  const { data } = await api.post<ChangePasswordResponse>(
    "/auth/change-password",
    payload,
  );
  return data;
}

/**
 * Sign out of every device, and get back a token for this one.
 *
 * Tokens live 30 days and there is no server-side session store, so this is
 * the only way to end a session you can no longer reach (a library computer, a
 * phone you no longer have) short of changing your password. The backend bumps
 * ``password_version``, which 401s every outstanding token on its next call.
 * The returned token is minted at the new version — swap it in, or this device
 * logs itself out too.
 */
export async function logoutAllDevices(): Promise<ChangePasswordResponse> {
  const { data } = await api.post<ChangePasswordResponse>("/auth/logout-all");
  return data;
}

export default api;

// Text Versions (aggregated view)
export interface VersionTranslation {
  text_id: number;
  title_zh: string | null;
  title_en: string | null;
  translator: string | null;
  dynasty: string | null;
  lang: string | null;
  source_name: string | null;
  relation_type: string | null;
}

export interface VersionIIIF {
  id: number;
  label: string | null;
  manifest_url: string;
  thumbnail_url: string | null;
  provider: string | null;
}

export interface VersionSourceLink {
  source_name: string;
  source_url: string | null;
}

export interface TextVersionsResponse {
  text_id: number;
  title_zh: string | null;
  translations: VersionTranslation[];
  iiif_manifests: VersionIIIF[];
  source_links: VersionSourceLink[];
}

export async function getTextVersions(textId: number): Promise<TextVersionsResponse> {
  const { data } = await api.get<TextVersionsResponse>(`/texts/${textId}/versions`);
  return data;
}

// --- Work spine (FRBR Work witnesses) ---

/** 单个见证本（同一 FRBR Work 下的某一具体文本，可能跨语言/跨藏经）。 */
export interface WorkWitnessInfo {
  // 后端在 Work 接口返回纯数字 text_id，故不品牌化。
  text_id: number;
  cbeta_id: string;
  title: string | null;
  lang: string;
  canon: string | null;
  role: string;
  confidence: string;
  has_content: boolean;
}

/** GET /api/works/by-text/{text_id} 的响应：当前文本所属的 Work 及其全部见证本。 */
export interface WorkByText {
  slug: string;
  title_primary: string;
  title_sa: string | null;
  witness_count: number;
  witnesses: WorkWitnessInfo[];
}

/**
 * 取某文本所属 FRBR Work 及其全部见证本（跨语言/跨藏经的同一经的不同版本）。
 * 文本未挂任何 Work 时后端返回 404 —— 此处吞掉 404 返回 null，调用方据此不渲染。
 * 其他错误照常抛出。
 */
export async function getWorkByText(textId: number): Promise<WorkByText | null> {
  try {
    const { data } = await api.get<WorkByText>(`/works/by-text/${textId}`);
    return data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) {
      return null;
    }
    throw err;
  }
}

/** GET /api/works/{slug} 的响应：FRBR Work 详情（聚合元数据 + 见证本计数）。 */
export interface WorkDetail {
  id: number;
  slug: string;
  title_primary: string;
  title_sa: string | null;
  title_pi: string | null;
  sc_root_uid: string | null;
  toh_number: string | null;
  category: string | null;
  note: string | null;
  created_at: string;
  witness_count: number;
}

/** 取作品详情。404 时抛出（由调用方/路由处理）。 */
export async function getWork(slug: string): Promise<WorkDetail> {
  const { data } = await api.get<WorkDetail>(`/works/${encodeURIComponent(slug)}`);
  return data;
}

/** 取作品的全部见证本（root 优先，已富化标题/内容标志）。 */
export async function getWorkWitnesses(slug: string): Promise<WorkWitnessInfo[]> {
  const { data } = await api.get<WorkWitnessInfo[]>(
    `/works/${encodeURIComponent(slug)}/witnesses`,
  );
  return data;
}

// === V2 cross-canon AI difference analysis ===

export interface AiDiffChunkInput {
  text_id: number;
  juan_num: number;
  chunk_index: number;
  lang: string;
  text: string;
}

export interface AiDiffAnalysis {
  summary?: string;
  differences?: string[];
  doctrinal_notes?: string;
}

export interface AiDiffResponse {
  cached: boolean;
  prompt_version: string;
  model: string;
  analysis: AiDiffAnalysis;
}

export async function postAiDiff(chunks: AiDiffChunkInput[]): Promise<AiDiffResponse> {
  const { data } = await api.post<AiDiffResponse>("/alignment/ai-diff", { chunks });
  return data;
}

// --- Admin: cross-canon alignment coverage (ops view) ---

export interface AlignmentCoverageItem {
  text_id: number;
  title_zh: string;
  dynasty: string | null;
  pair_count: number;
  aligned_juans: number;
  total_juans: number;
  remaining_juans: number | null;
  coverage_pct: number | null;
  avg_confidence: number | null;
  partner_langs: string[];
}

export interface AlignmentCoverageResponse {
  items: AlignmentCoverageItem[];
  total: number;
}

export async function getAlignmentCoverage(
  limit = 200,
): Promise<AlignmentCoverageResponse> {
  const { data } = await api.get<AlignmentCoverageResponse>(
    "/admin/alignment-coverage",
    { params: { limit } },
  );
  return data;
}

// --- Admin: cross-canon alignment candidate review (flywheel) ---

export interface AlignmentCandidate {
  id: number;
  text_a_id: number;
  text_a_title: string | null;
  text_a_juan_num: number;
  text_a_lang: string;
  text_b_id: number;
  text_b_title: string | null;
  text_b_juan_num: number;
  text_b_lang: string;
  similarity: number;
  source: string;
  status: string;
}

export async function getAlignmentCandidates(
  limit = 50,
): Promise<AlignmentCandidate[]> {
  const { data } = await api.get<AlignmentCandidate[]>(
    "/admin/alignment-candidates",
    { params: { limit } },
  );
  return data;
}

export async function reviewAlignmentCandidate(
  id: number,
  accept: boolean,
): Promise<AlignmentCandidate> {
  const { data } = await api.post<AlignmentCandidate>(
    `/admin/alignment-candidates/${id}/review`,
    { accept },
  );
  return data;
}

// ── Buddhist master personas (祖师长廊) ───────────────────────────────────────

/** A representative line, quoted verbatim from a text FoJin hosts and checked
 *  against the master's OWN work. Null on the profile when our corpus holds none
 *  of the master's writing — we show that plainly rather than an unbacked line. */
export interface MasterEpigraph {
  quote: string;
  text_id: number;
  cbeta_id: string;
  title_zh: string;
  juan: number;
}

export interface MasterProfile {
  id: string;
  name_zh: string;
  name_en: string;
  tradition: string;
  dates: string;
  description: string;
  epigraph: MasterEpigraph | null;
}

export async function getMasters(): Promise<MasterProfile[]> {
  const { data } = await api.get<{ masters: MasterProfile[] }>("/chat/masters");
  return data.masters;
}

// --- 经注对读（Commentary） ---
//
// 抽屉用两条：corpus 说「哪些书有数据」（每条带 fojin text_id，所以判定在本地
// 做，不必为每条引文都试一次），source 回答「这段注在解释哪一句」。

export interface CommentaryCorpusSutra {
  base_work: string;
  base_title: string | null;
  commentary_count: number | null;
  line_coverage_pct: number | null;
  text_id: number | null;
  /** 包里带注疏全文，能给「注疏怎么讲这几句」片段。旧后端没有这个字段。 */
  excerpts?: boolean;
}

export interface CommentaryCorpusCommentary {
  cbeta_id: string | null;
  work: string;
  title: string | null;
  tier: string | null;
  anchors: number;
  base_work: string | null;
  base_title: string | null;
  text_id: number | null;
}

export interface CommentaryCorpus {
  sutras: CommentaryCorpusSutra[];
  commentaries: CommentaryCorpusCommentary[];
  caveats: string[];
}

export async function getCommentaryCorpus(): Promise<CommentaryCorpus> {
  const { data } = await api.get<CommentaryCorpus>("/commentary/corpus");
  return data;
}

/** 一家注疏讲这几句的那段原文（服务端截取，不改写）。 */
export interface CommentaryExcerpt {
  work: string;
  title: string | null;
  tier: string | null;
  text: string;
  line_from: string;
  line_to: string;
  anchor: string;
  truncated: boolean;
  urn: string | null;
  reader_url: string | null;
}

export interface CommentaryExcerptsResponse {
  query: string;
  matched: boolean;
  base_work: string | null;
  base_title: string | null;
  excerpts: CommentaryExcerpt[];
  caveats: string[];
}

export async function getCommentaryExcerpts(q: string): Promise<CommentaryExcerptsResponse> {
  const { data } = await api.get<CommentaryExcerptsResponse>("/commentary/excerpts", { params: { q } });
  return data;
}

export interface CommentarySourcePassage {
  base_line: string;
  base_text: string | null;
  note: string;
  anchor: string;
  score: number;
  urn: string | null;
  reader_url: string | null;
}

export interface CommentarySource {
  matched: boolean;
  text_id: number;
  juan: number;
  chunk_index: number | null;
  work: string | null;
  work_title: string | null;
  tier: string | null;
  line_from: string | null;
  line_to: string | null;
  base_work: string | null;
  base_title: string | null;
  passages: CommentarySourcePassage[];
  total: number;
  truncated: boolean;
  caveats: string[];
}

export async function getCommentarySource(
  textId: TextId | number,
  juanNum: number,
  chunkIndex: number,
): Promise<CommentarySource> {
  const { data } = await api.get<CommentarySource>("/commentary/source", {
    params: { text_id: textId, juan: juanNum, chunk_index: chunkIndex },
  });
  return data;
}

export interface TaishoBrowseItem {
  id: number;
  cbeta_id: string;
  title_zh: string;
  translator: string | null;
  dynasty: string | null;
  fascicle_count: number | null;
}

/** 读经页：大正藏某一编号区间（含两端）里有正文的经目。 */
export async function browseTaisho(fromNo: number, toNo: number, catalogOnly = false): Promise<TaishoBrowseItem[]> {
  const { data } = await api.get<TaishoBrowseItem[]>("/texts/browse/taisho", {
    // catalogOnly：只列没有正文的目录条目（第 56–84 册日本撰述，CBETA 未收）
    params: catalogOnly ? { from_no: fromNo, to_no: toNo, catalog_only: true } : { from_no: fromNo, to_no: toNo },
  });
  return data;
}

// 问答回答下方的「相关词条」卡片：只读辞典，与问答生成、引文核验无关。POST 让问题原文不进 URL。
export interface RelatedTermCard {
  id: number;
  headword: string;
  source_code: string;
  source_name: string;
  excerpt: string;
}

export interface RelatedTermsResponse {
  items: RelatedTermCard[];
  /** 卡片里出现的词头，及全部辞典（含外文）里收了它的部数 —— 给「查看全部 N 部辞典」入口 */
  headwords: { headword: string; dict_count: number }[];
}

export async function getRelatedTerms(q: string): Promise<RelatedTermsResponse> {
  const { data } = await api.post<RelatedTermsResponse>("/dictionary/related", { q });
  return data;
}
