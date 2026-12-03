import { verifyQuote, type QuoteMatch } from "../api/client";

/**
 * 已逐字核验的引文：显示它在 CBETA 里的行首（如 T08n0251_p0848c09），可直接复制引用。
 * 对标 DILAbot 每条引文标到行（2026-12-03）。按需查开放核验接口（用回答参考经文里的 URN
 * 作出处提示），查不到行就什么也不显示，不影响原有「已逐字核验」。
 * 引文面板与回答正文里的内联引文（CitationPreview.tsx 的 InlineCitation）共用本模块的缓存与队列。
 *
 * 核验接口按 IP 限流 30 次/分钟（backend rate_limit_verify_quote），而打开一个历史会话可能有
 * 几十条已核验引文，所以三道闸：
 *  1. 滚动进视口才查（IntersectionObserver；环境里没有 IO 时立即查）；
 *  2. 全页同时最多 MAX_IN_FLIGHT 个请求在途，其余排队；
 *  3. 只缓存真实结果（含「查到了但没有行」）；网络错误 / 429 / 5xx 不缓存，下次挂载可重试。
 * 不用 react-query：引文面板在多处（含无 QueryClient 的测试）渲染，自带一个模块级缓存即可。
 */
export const MAX_IN_FLIGHT = 2;

const cache = new Map<string, Promise<QuoteMatch | null>>();
const waiting: Array<() => void> = [];
let inFlight = 0;

function runLimited<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      inFlight++;
      task()
        .then(resolve, reject)
        .finally(() => {
          inFlight--;
          waiting.shift()?.();
        });
    };
    if (inFlight < MAX_IN_FLIGHT) start();
    else waiting.push(start);
  });
}

/** 仅供测试：清空缓存与队列。 */
export function resetLineHeadLookupsForTests() {
  cache.clear();
  waiting.length = 0;
  inFlight = 0;
}

export function lookupLineHead(quote: string, textId: number, juanNum: number, urn?: string | null): Promise<QuoteMatch | null> {
  const key = `${textId}:${juanNum}:${quote}`;
  let p = cache.get(key);
  if (!p) {
    p = runLimited(() => verifyQuote(quote, { cite: urn ?? undefined, juan: juanNum }))
      .then((v) => v.matches.find((x) => x.text_id === textId && x.juan_num === juanNum && x.cbeta_line_head) ?? null)
      .catch(() => {
        // 失败（限流、断网、5xx）不进缓存：这次不显示，下次挂载再试。
        cache.delete(key);
        return null;
      });
    cache.set(key, p);
  }
  return p;
}

