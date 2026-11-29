import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import axios from "axios";
import { getVernacular, PARAGRAPH_QUOTA_CODE } from "../../api/client";
import { useAuthStore } from "../../stores/authStore";
import { chunkRequests, splitParagraph } from "./paragraphChunks";
import {
  CancelledError,
  claimQuotaNotice,
  markQuotaExhausted,
  schedule,
  useQuotaExhausted,
} from "./vernacularQueue";
import "./ParagraphVernacular.css";

export interface ParagraphVernacularProps {
  textId: number;
  /** 段落原文（阅读页 reflow 后的一个 prose 段） */
  paragraph: string;
  /** 段前文字（语境，取末尾 150 字） */
  before?: string;
  /** 段后文字（语境，取开头 150 字） */
  after?: string;
  /** 显示完整标签「AI 白话 · 仅供参考，以原文为准」；同一卷只给第一个段落传 true，其余显示小标签 */
  fullLabel?: boolean;
}

interface ChunkResult {
  /** 本块白话：para-v2 起按句返回、按序拼接（没有 sentences 的旧响应退回 translation） */
  translation: string;
  uncertain: boolean;
  cached: boolean;
}

type Status = "idle" | "loading" | "done" | "error" | "quota";

/** 提前一屏开始请求：根是视口，上下各外扩 100% 视口高 */
const ROOT_MARGIN = "100% 0px 100% 0px";

function track(event: string, data: Record<string, string | number>) {
  if (typeof umami !== "undefined") umami.track(event, data);
}

function isQuotaError(e: unknown): boolean {
  return (
    axios.isAxiosError(e) &&
    e.response?.status === 429 &&
    (e.response.data as { code?: string } | undefined)?.code === PARAGRAPH_QUOTA_CODE
  );
}

/** 进入（或接近）视口才为 true；不支持 IntersectionObserver 的环境直接当可见。 */
function useNearViewport(ref: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setNear(entry.isIntersecting);
      },
      { rootMargin: ROOT_MARGIN },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return near;
}

/**
 * 逐段白话对照：段落下方一块灰底的 AI 白话。
 * - 进入视口前一屏才请求；全页并发 ≤ 2（vernacularQueue）；滚出视口时撤掉尚未发出的块。
 * - 段落 > 200 字按句末标点切块逐块请求，按序拼接（paragraphChunks）；块内服务端再切句、逐句返回，
 *   句数对不上就报错（不会静默缺句），这里按序拼接各句。
 * - 失败只显示一行「白话暂不可用 · 重试」，不抛错、不挡正文；部分块成功也不显示半段译文。
 * - 今日额度用尽：全页停止后续请求，只由第一个撞上的段落提示一次。
 */
export default function ParagraphVernacular({
  textId,
  paragraph,
  before = "",
  after = "",
  fullLabel = false,
}: ParagraphVernacularProps) {
  const { t } = useTranslation();
  const user = useAuthStore((s) => s.user);
  const identity = user ? `user:${user.id}` : "guest";
  const quotaExhausted = useQuotaExhausted(identity);

  const requests = useMemo(
    () => chunkRequests(splitParagraph(paragraph), before, after),
    [paragraph, before, after],
  );
  const reqKey = `${textId}|${JSON.stringify(requests)}`;

  const ref = useRef<HTMLDivElement>(null);
  const near = useNearViewport(ref);

  // 结果与状态都挂在 reqKey 上：段落换了，旧结果自动作废
  const [state, setState] = useState<{ key: string; results: ChunkResult[]; status: Status; owner: boolean }>({
    key: reqKey,
    results: [],
    status: "idle",
    owner: false,
  });
  const current = state.key === reqKey ? state : { key: reqKey, results: [], status: "idle" as Status, owner: false };

  const doneCount = current.results.length;
  const finished = doneCount >= requests.length;
  const shouldRun =
    near && requests.length > 0 && !finished && !quotaExhausted && (current.status === "idle" || current.status === "loading");

  useEffect(() => {
    if (!shouldRun) return;
    let alive = true;
    let cancelCurrent: (() => void) | null = null;
    const results = [...current.results];

    (async () => {
      for (let i = results.length; i < requests.length; i++) {
        const req = requests[i];
        const handle = schedule(() =>
          getVernacular({ text_id: textId, sentence: req.sentence, before: req.before, after: req.after, mode: "paragraph" }),
        );
        cancelCurrent = handle.cancel;
        let res;
        try {
          res = await handle.promise;
        } catch (e) {
          if (!alive || e instanceof CancelledError) return;
          if (isQuotaError(e)) {
            markQuotaExhausted(identity);
            setState({ key: reqKey, results, status: "quota", owner: claimQuotaNotice(identity) });
          } else {
            setState({ key: reqKey, results, status: "error", owner: false });
          }
          return;
        }
        if (!alive) return;
        const translation = res.sentences ? res.sentences.join("") : res.translation;
        results.push({ translation, uncertain: res.uncertain, cached: res.cached });
        const done = results.length >= requests.length;
        setState({ key: reqKey, results: [...results], status: done ? "done" : "loading", owner: false });
        if (done) {
          track("reader_vernacular", {
            id: textId,
            cached: results.every((r) => r.cached) ? 1 : 0,
            surface: "reader",
            mode: "paragraph",
            chunks: results.length,
          });
        }
      }
    })();

    return () => {
      alive = false;
      cancelCurrent?.();
    };
    // current.results 只在启动时读一次（续跑已完成的块）；把它放进依赖会每块重启一轮
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldRun, reqKey, identity]);

  // 滚出视口时上面的 effect 被清理、队列里的块被撤回；已完成的块留在 state 里，回来从断点续跑
  let body: ReactNode = null;
  if (finished && requests.length > 0) {
    const text = current.results.map((r) => r.translation).join("");
    const uncertain = current.results.some((r) => r.uncertain);
    body = (
      <div className="pv-block" lang="zh">
        <div className={fullLabel ? "pv-label pv-label-full" : "pv-label"}>
          {fullLabel ? t("reader.paragraph_vernacular.label_full") : t("reader.paragraph_vernacular.label_short")}
        </div>
        <div className="pv-text">{text}</div>
        {uncertain && <div className="pv-uncertain">{t("reader.paragraph_vernacular.uncertain")}</div>}
      </div>
    );
  } else if (current.status === "quota" || (quotaExhausted && !finished)) {
    body = current.owner ? (
      <div className="pv-line pv-quota" role="status">
        {t("reader.paragraph_vernacular.quota")}
        {!user && (
          <>
            {" · "}
            <Link
              to="/login"
              onClick={() => {
                try {
                  sessionStorage.setItem("fojin.login.returnTo", window.location.pathname + window.location.search);
                } catch {
                  /* 隐私模式下 sessionStorage 不可用，登录后回首页即可 */
                }
              }}
            >
              {t("reader.paragraph_vernacular.quota_login")}
            </Link>
          </>
        )}
      </div>
    ) : null;
  } else if (current.status === "error") {
    body = (
      <div className="pv-line pv-failed">
        {t("reader.paragraph_vernacular.failed")}
        {" · "}
        <button
          type="button"
          className="pv-retry"
          onClick={() => {
            setState({ key: reqKey, results: current.results, status: "idle", owner: false });
          }}
        >
          {t("reader.paragraph_vernacular.retry")}
        </button>
      </div>
    );
  } else if (shouldRun) {
    body = <div className="pv-line pv-loading">{t("reader.paragraph_vernacular.loading")}</div>;
  }

  return (
    <div ref={ref} className="paragraph-vernacular" aria-live="polite">
      {body}
    </div>
  );
}
